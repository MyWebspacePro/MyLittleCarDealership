import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Invoice } from "@prisma/client";
import { prisma, type TransactionClient } from "../lib/prisma.js";
import { audit } from "../lib/audit.js";
import { authGuard } from "../plugins/auth.js";
import {
  PdfBuilder,
  formatDateDe,
  formatChf,
  renderPdf,
  type PdfCompany,
} from "../lib/pdf.js";
import { renderInvoicePdf } from "../lib/invoicePdf.js";
import { buildQrReference, formatInvoiceNumber, isQrIban } from "../lib/qrr.js";
import { sendMail } from "../lib/mailer.js";
import { DOCUMENTS_DIR, isSafeFilename, mimeForFilename, saveGeneratedFile, withUploadCleanup } from "../lib/uploads.js";
import { contactDisplayName } from "./contacts.routes.js";

// Verkaufs-Abschluss (Phase E): Verkaufsvorgang, Kaufvertrag (OR 197/210),
// Schweizer QR-Rechnung, Zahlungen inkl. GwG-Check, Mahnwesen, Gutschrift,
// Leasing-Dossier und Zusammenfassungs-PDF fürs Offline-Archiv.
//
// MWST-Modell: Verkaufspreise sind Bruttopreise inkl. MWST (üblich bei
// Occasionen) — auf der Rechnung wird die im Preis enthaltene MWST
// ausgewiesen (Art. 38 MWSTG). Nicht MWST-pflichtige Abgaben (z. B.
// Kontrollscheine des Strassenverkehrsamts) werden separat ausgewiesen.

const GWG_CASH_THRESHOLD = 100_000; // Betriebliche Prüfschwelle gemäss Barzahlungs-Workflow.
const VAT_RATE_FALLBACK = 8.1;

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  BAR: "Barzahlung",
  UEBERWEISUNG: "Banküberweisung",
  LEASING: "Leasing",
  FINANZIERUNG: "Finanzierung",
  EINTAUSCH: "Eintausch / Verrechnung",
};

const REMINDER_LABELS: Record<number, string> = {
  1: "Zahlungserinnerung",
  2: "1. Mahnung",
  3: "2. Mahnung",
};
const REMINDER_DAYS = 10;

// Reihenfolge der Fahrzeug-Pipeline für die forward-only-Synchronisation.
const PIPELINE = [
  "ANGEFRAGT",
  "KALKULATION",
  "ANGEBOT",
  "GEKAUFT",
  "AUFBEREITUNG",
  "VERKAUF",
  "VERKAUFT",
  "ABGESCHLOSSEN",
] as const;

function canAdvance(from: string, to: string): boolean {
  return PIPELINE.indexOf(to as (typeof PIPELINE)[number]) >= PIPELINE.indexOf(from as (typeof PIPELINE)[number]);
}

async function company(): Promise<PdfCompany & { iban: string; bankName: string; qrIban: string }> {
  const s = await prisma.setting.findUnique({ where: { id: 1 } });
  return {
    companyName: s?.companyName ?? "Mein Händlerbetrieb",
    addressLine: s?.addressLine ?? "",
    zip: s?.zip ?? "",
    city: s?.city ?? "",
    phone: s?.phone ?? "",
    email: s?.email ?? "",
    website: s?.website ?? "",
    vatNumber: s?.vatNumber ?? "",
    iban: s?.iban ?? "",
    bankName: s?.bankName ?? "",
    qrIban: s?.qrIban ?? "",
  };
}

function vehicleTitle(v: { make: string; model: string; variant: string | null }): string {
  return `${v.make} ${v.model}${v.variant ? ` ${v.variant}` : ""}`;
}

/** Empfänger-Zeilen aus einem Kontakt. */
function debtorLines(c: {
  type: "PRIVAT" | "FIRMA";
  salutation?: "FRAU" | "HERR" | null;
  firstName: string | null;
  lastName: string | null;
  companyName: string | null;
  contactPerson?: string | null;
  street: string | null;
  addressExtra?: string | null;
  zip: string | null;
  city: string | null;
}): string[] {
  const name = contactDisplayName(c);
  const anrede = c.salutation === "FRAU" ? "Frau" : c.salutation === "HERR" ? "Herr" : null;
  return [
    name,
    c.type === "FIRMA" && c.companyName && name !== c.companyName ? c.companyName : "",
    c.type === "FIRMA" && c.contactPerson ? `z. Hd. ${c.contactPerson}` : "",
    ...(c.type === "PRIVAT" && anrede ? [anrede] : []),
    c.street ?? "",
    c.addressExtra ?? "",
    [c.zip, c.city].filter(Boolean).join(" "),
  ].filter(Boolean);
}

const round2 = (v: number) => Math.round(v * 100) / 100;

function serializeInvoiceAmounts(invoice: Invoice) {
  return {
    ...invoice,
    netAmount: invoice.netAmount === null ? null : Number(invoice.netAmount),
    vatRate: invoice.vatRate === null ? null : Number(invoice.vatRate),
    vatAmount: invoice.vatAmount === null ? null : Number(invoice.vatAmount),
    feesAmount: invoice.feesAmount === null ? null : Number(invoice.feesAmount),
    totalAmount: invoice.totalAmount === null ? null : Number(invoice.totalAmount),
  };
}

interface Totals {
  subtotalGross: number;
  netAmount: number;
  vatAmount: number;
  feesTotal: number;
  total: number;
}

/**
 * Beträge einer Verkaufsrechnung: Bruttopreis inkl. MWST als Basis,
 * Abzugsposten (Eintausch) vermindern den MWST-pflichtigen Betrag,
 * Abgaben kommen MWST-frei oben drauf.
 */
function computeTotals(salePrice: number, addonSum: number, deduction: number, fees: number, vatRate: number): Totals {
  const subtotalGross = Math.max(0, round2(salePrice + addonSum - deduction));
  const netAmount = round2(subtotalGross / (1 + vatRate / 100));
  const vatAmount = round2(subtotalGross - netAmount);
  return { subtotalGross, netAmount, vatAmount, feesTotal: round2(fees), total: round2(subtotalGross + fees) };
}

/**
 * Nächste freie Rechnungsnummer (Jahrespräfix) + QRR aus dem Zähler.
 *
 * Der Zähler wird atomar per DB-Increment hochgezählt (nicht read-then-write):
 * Postgres serialisiert das `col = col + 1` pro Zeile, damit bekommen zwei
 * gleichzeitig erstellte Rechnungen garantiert unterschiedliche Nummern —
 * der `@unique`-Constraint auf Invoice.number kann so nicht mehr verletzt
 * werden. Der zurückgegebene Wert ist der bereits inkrementierte Stand,
 * die vergebene Nummer ist folglich `counter - 1`.
 */
async function allocateInvoiceIdentity(tx: TransactionClient, qrIban: string): Promise<{ number: string; qrReference: string | null }> {
  const year = new Date().getFullYear();
  const updated = await tx.setting.upsert({
    where: { id: 1 },
    create: { id: 1, companyName: "Mein Betrieb", invoiceCounter: 2, qrrCounter: qrIban ? 2 : 1 },
    update: { invoiceCounter: { increment: 1 }, ...(qrIban ? { qrrCounter: { increment: 1 } } : {}) },
  });
  const number = formatInvoiceNumber(year, updated.invoiceCounter - 1);
  const qrReference = qrIban ? buildQrReference(qrIban, updated.qrrCounter - 1) : null;
  return { number, qrReference };
}

async function saveVehicleDocument(vehicleId: string, documentType: string, title: string, buffer: Buffer) {
  const filename = await saveGeneratedFile(DOCUMENTS_DIR, buffer);
  return prisma.generatedDocument.create({
    data: { vehicleId, documentType: documentType as never, title, filePath: filename },
  });
}

/** Offener Betrag einer Rechnung: Total − eingegangene EINGANG-Zahlungen. */
function paymentBalance(payments: { direction: string; amount: unknown }[]): number {
  return round2(payments.reduce((sum, p) => sum + (p.direction === "EINGANG" ? Number(p.amount) : -Number(p.amount)), 0));
}

function paymentStatus(total: number, paid: number, issuedAt: Date | null) {
  return paid >= total ? "BEZAHLT" : paid > 0 ? "TEILZAHLUNG" : issuedAt ? "VERSANDT" : "ENTWURF";
}

async function syncInvoicePaymentStatus(tx: TransactionClient, saleDealId: string) {
  const invoice = await tx.invoice.findFirst({
    where: { saleDealId, status: { not: "STORNIERT" }, isCredit: false },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    include: { saleDeal: { select: { payments: { select: { direction: true, amount: true } } } } },
  });
  if (invoice) {
    const status = paymentStatus(Number(invoice.totalAmount ?? 0), paymentBalance(invoice.saleDeal?.payments ?? []), invoice.issuedAt);
    if (status !== invoice.status) await tx.invoice.update({ where: { id: invoice.id }, data: { status } });
  }
}

async function loadSaleFull(vehicleId: string) {
  return prisma.saleDeal.findUnique({
    where: { vehicleId },
    include: {
      vehicle: true,
      buyer: {
        select: {
          type: true,
          salutation: true,
          firstName: true,
          lastName: true,
          companyName: true,
          contactPerson: true,
          street: true,
          addressExtra: true,
          zip: true,
          city: true,
          email: true,
        },
      },
      addons: { orderBy: { createdAt: "asc" as const } },
      payments: { orderBy: { paidAt: "asc" as const } },
    },
  });
}

/** Bausteine der Rechnungs-Positionen aus Verkaufsvorgang + Zusatzleistungen. */
function invoicePositions(
  vehicleTitleText: string,
  salePrice: number,
  addons: { name: string; price: unknown }[],
): { description: string; amount: number }[] {
  const positions = [{ description: vehicleTitleText, amount: salePrice }];
  for (const addon of addons) {
    positions.push({ description: addon.name, amount: Number(addon.price ?? 0) });
  }
  return positions;
}

export async function salesRoutes(app: FastifyInstance): Promise<void> {
  // ── Verkaufsvorgang (upsert) ─────────────────────────────────────────────

  const saleBody = z.object({
    buyerId: z.string().min(1).nullish(),
    status: z.enum(["VERKAUFT", "ABGESCHLOSSEN"]).default("VERKAUFT"),
    salePrice: z.number().nonnegative().nullish(),
    paymentMethod: z.enum(["BAR", "UEBERWEISUNG", "LEASING", "FINANZIERUNG"]).default("UEBERWEISUNG"),
    leasingPartner: z.string().trim().max(120).nullish(),
    leasingMonthlyRate: z.number().nonnegative().nullish(),
    leasingTermMonths: z.number().int().positive().max(240).nullish(),
    leasingDownPayment: z.number().nonnegative().nullish(),
    tradeInCredit: z.number().nonnegative().nullish(),
    tradeInDescription: z.string().trim().max(200).nullish(),
    soldAt: z.string().pipe(z.coerce.date()).nullish(),
    notes: z.string().max(4000).nullish(),
  });

  app.put("/vehicles/:id/sale", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const body = saleBody.parse(req.body ?? {});
    const vehicle = await prisma.vehicle.findUnique({ where: { id } });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });

    const data = {
      buyerId: body.buyerId ?? null,
      status: body.status,
      salePrice: body.salePrice ?? null,
      paymentMethod: body.paymentMethod,
      leasingPartner: body.leasingPartner ?? null,
      leasingMonthlyRate: body.leasingMonthlyRate ?? null,
      leasingTermMonths: body.leasingTermMonths ?? null,
      leasingDownPayment: body.leasingDownPayment ?? null,
      tradeInCredit: body.tradeInCredit ?? null,
      tradeInDescription: body.tradeInDescription ?? null,
      ...(body.soldAt ? { soldAt: body.soldAt } : {}),
      notes: body.notes ?? null,
    };
    const sale = await prisma.$transaction(async (tx) => {
      const updated = await tx.saleDeal.upsert({
        where: { vehicleId: id },
        create: { ...data, soldAt: body.soldAt ?? new Date(), vehicleId: id },
        update: data,
      });
      await tx.vehicle.updateMany({
        where: { id, status: { in: PIPELINE.filter((status) => status !== body.status && canAdvance(status, body.status)) } },
        data: { status: body.status, statusChangedAt: new Date() },
      });
      return updated;
    });
    await audit(req.user!.id, "SALE_UPSERT", "SaleDeal", sale.id, { vehicleId: id, status: body.status });
    return {
      ...sale,
      salePrice: sale.salePrice === null ? null : Number(sale.salePrice),
      leasingMonthlyRate: sale.leasingMonthlyRate === null ? null : Number(sale.leasingMonthlyRate),
      leasingDownPayment: sale.leasingDownPayment === null ? null : Number(sale.leasingDownPayment),
      tradeInCredit: sale.tradeInCredit === null ? null : Number(sale.tradeInCredit),
    };
  });

  // ── Zusatzleistungen (Occasionsgarantie, Pneus, …) ───────────────────────

  const addonBody = z.object({
    name: z.string().trim().min(1).max(120),
    provider: z.string().trim().max(120).nullish(),
    price: z.number().nonnegative().nullish(),
  });

  app.post("/vehicles/:id/addons", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const body = addonBody.parse(req.body ?? {});
    const sale = await prisma.saleDeal.findUnique({ where: { vehicleId: id } });
    if (!sale) return reply.code(400).send({ error: "Zuerst einen Verkaufsvorgang erfassen." });
    const addon = await prisma.saleAddon.create({
      data: { saleDealId: sale.id, name: body.name, provider: body.provider ?? null, price: body.price ?? null },
    });
    await audit(req.user!.id, "SALE_ADDON_CREATE", "SaleAddon", addon.id, { vehicleId: id });
    return addon;
  });

  app.delete("/sale-addons/:id", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    await prisma.saleAddon.delete({ where: { id } });
    await audit(req.user!.id, "SALE_ADDON_DELETE", "SaleAddon", id);
    return reply.code(204).send();
  });

  // ── Kaufvertrag (OR 197 ff., Art. 210 OR) ────────────────────────────────

  app.post("/vehicles/:id/kaufvertrag-pdf", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const vehicle = await prisma.vehicle.findUnique({ where: { id } });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    const sale = await loadSaleFull(id);
    if (!sale) return reply.code(400).send({ error: "Zuerst einen Verkaufsvorgang erfassen (Käufer, Preis)." });
    if (!sale.salePrice) return reply.code(400).send({ error: "Zuerst einen Verkaufspreis erfassen." });
    if (!sale.buyer) return reply.code(400).send({ error: "Zuerst einen Käufer (Kontakt) zuordnen." });
    const buyer = sale.buyer;

    const c = await company();
    const setting = await prisma.setting.findUnique({ where: { id: 1 } });
    const warrantyText =
      setting?.warrantyText?.trim() ||
      "Das Fahrzeug wird im Zustand «wie besichtigt und probefahren» verkauft. Eine Gewährleistung wird ausdrücklich ausgeschlossen, soweit dies rechtlich zulässig ist. Haftung bleibt vorbehalten für verheimlichte oder zugesicherte Mängel.";
    const now = new Date();
    const tradeIn = sale.tradeInCredit;
    const footerNote =
      setting?.contractFooterNote?.trim() ||
      "Erstellt automatisch mit MyLittleCarDealership. Standardvorlage — keine Rechtsberatung; individuelle Klauseln pflegen Sie in den Einstellungen.";

    const buffer = await renderPdf((doc) => {
      const b = new PdfBuilder(doc);
      b.header(c, "Kaufvertrag", now);
      b.addressBlock(debtorLines(buyer));
      b.paragraph(
        `zwischen ${c.companyName}, ${c.addressLine}, ${c.zip} ${c.city} (Verkäufer) und ${debtorLines(buyer).join(", ")} (Käufer) wird folgender Kaufvertrag abgeschlossen:`,
      );

      b.sectionTitle("§ 1 Vertragsgegenstand");
      b.keyValues([
        ["Marke / Modell / Typ", vehicleTitle(vehicle)],
        ["Stammnummer (CHID)", vehicle.chassisNumber ?? "—"],
        ["Erste Inverkehrtsetzung", vehicle.firstRegistration ? formatDateDe(vehicle.firstRegistration) : "—"],
        ["Kilometerstand bei Übergabe", vehicle.mileageKm != null ? `${vehicle.mileageKm.toLocaleString("de-CH")} km` : "—"],
        ["Kennzeichen", vehicle.plates ?? "—"],
        ["Letzte MFK", vehicle.mfkUntil ? formatDateDe(vehicle.mfkUntil) : "—"],
        ["Serviceheft", vehicle.hasServiceBook ? "vorhanden" : "nicht vorhanden"],
        ...(vehicle.description ? ([["Zustand/Bemerkungen", vehicle.description]] as [string, string][]) : []),
      ]);

      b.sectionTitle("§ 2 Kaufpreis und Zahlung");
      const addonSum = sale.addons.reduce((sum, a) => sum + Number(a.price ?? 0), 0);
      const total = Math.max(0, Number(sale.salePrice) + addonSum - Number(tradeIn ?? 0));
      b.keyValues([
        ["Kaufpreis (inkl. MWST)", formatChf(Number(sale.salePrice))],
        ...(sale.addons.length ? sale.addons.map((a) => [a.name, formatChf(Number(a.price ?? 0))] as [string, string]) : []),
        ...(tradeIn ? ([["Abzugsposten Eintausch", `− ${formatChf(Number(tradeIn))}`]] as [string, string][]) : []),
        ["Total", formatChf(total)],
        ["Zahlungsart", PAYMENT_METHOD_LABELS[sale.paymentMethod] ?? sale.paymentMethod],
        ...(sale.paymentMethod === "LEASING" && sale.leasingPartner
          ? ([
              ["Leasingpartner", sale.leasingPartner],
              ...(sale.leasingMonthlyRate ? ([["Monatsrate", formatChf(Number(sale.leasingMonthlyRate))]] as [string, string][]) : []),
              ...(sale.leasingTermMonths ? ([["Vertragsdauer", `${sale.leasingTermMonths} Monate`]] as [string, string][]) : []),
              ...(sale.leasingDownPayment ? ([["Anzahlung", formatChf(Number(sale.leasingDownPayment))]] as [string, string][]) : []),
            ] as [string, string][])
          : []),
        ...(c.iban ? ([["Bankverbindung", `${c.iban}${c.bankName ? ` (${c.bankName})` : ""}`]] as [string, string][]) : []),
      ]);
      b.paragraph(
        "Der Kaufpreis ist bei Vertragsabschluss fällig. Übergabe und Zahlung sind zu dokumentieren.",
      );

      b.sectionTitle("§ 3 Übergabe");
      b.bulletList([
        "Das Fahrzeug wird mit dem Fahrzeugausweis (Doppel) übergeben.",
        "Serviceheft und sämtliche Schlüssel werden übergeben (Zuständigkeit: siehe Übergabeprotokoll).",
        "Die Übertragung des Fahrzeugs wird vom Verkäufer am zuständigen Strassenverkehrsamt vorgenommen; die Gebühr trägt der Käufer.",
        "Der Käufer übernimmt das Fahrzeug am heutigen Tag im besichtigen Zustand und bestätigt die ordnungsgemässe Übergabe mit seiner Unterschrift.",
      ]);

      b.sectionTitle("§ 4 Zustand und Gewährleistung");
      b.paragraph(warrantyText);

      b.sectionTitle("§ 5 Schlussbestimmungen");
      b.paragraph(
        "Die Verjährung der Gewährleistungsansprüche richtet sich nach Art. 210 OR und den wirksam vereinbarten Vertragsbedingungen. Mit Unterzeichnung bestätigen beide Parteien, dass die Vereinbarungen in diesem Vertrag festgehalten sind.",
      );
      const handoverPage = doc.y + 208 > doc.page.height - doc.page.margins.bottom;
      if (handoverPage) {
        doc.addPage();
        b.header(c, `Übergabe · ${vehicleTitle(vehicle)}`, now);
      }
      b.sectionTitle("Übergabe-Checkliste");
      b.bulletList([
        "Fahrzeugausweis (Doppel) — übergeben: [ ]  fehlt: [ ]",
        "Serviceheft — übergeben: [ ]  fehlt: [ ]",
        "Sämtliche Schlüssel (Anzahl: ______) — übergeben: [ ]",
        "Kontrollscheibe / Abmeldung vorbereitet: [ ]",
        "MFK gültig bis " + (vehicle.mfkUntil ? formatDateDe(vehicle.mfkUntil) : "—") + ": [ ]",
        "Leasing-/Finanzierungsdossier übergeben (falls zutreffend): [ ]",
      ]);

      b.signatures(c.companyName, contactDisplayName(buyer), !handoverPage);
      b.footerNote(footerNote);
    });

    const document = await saveVehicleDocument(id, "KAUFVERTRAG", `Kaufvertrag ${vehicleTitle(vehicle)}`, buffer);
    await audit(req.user!.id, "PDF_KAUFVERTRAG", "Vehicle", id, { documentId: document.id });
    return document;
  });

  // ── Rechnung mit Schweizer QR-Teil ───────────────────────────────────────

  const invoiceBody = z.object({
    subject: z.string().trim().max(200).nullish(),
    fees: z.array(z.object({ description: z.string().trim().min(1).max(200), amount: z.number().nonnegative().max(999_999_999.99).multipleOf(0.01) })).max(30).default([]),
    notes: z.array(z.string().max(300)).max(10).nullish(),
  });

  async function buildInvoiceRenderInput(vehicleId: string) {
    const sale = await loadSaleFull(vehicleId);
    if (!sale || !sale.salePrice) return null;
    const c = await company();
    const setting = await prisma.setting.findUnique({ where: { id: 1 } });
    const vatRate = Number(setting?.vatRateStandard ?? VAT_RATE_FALLBACK);
    const addonSum = sale.addons.reduce((sum, a) => sum + Number(a.price ?? 0), 0);
    const fees = 0; // Abgaben werden beim Rechnungserstellen übergeben und in der Invoice gespeichert
    const totals = computeTotals(
      Number(sale.salePrice),
      addonSum,
      Number(sale.tradeInCredit ?? 0),
      fees,
      vatRate,
    );
    return { sale, c, vatRate, addonSum, totals, setting };
  }

  app.post("/vehicles/:id/invoice", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const body = invoiceBody.parse(req.body ?? {});
    const vehicle = await prisma.vehicle.findUnique({ where: { id } });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    const ctx = await buildInvoiceRenderInput(id);
    if (!ctx) return reply.code(400).send({ error: "Zuerst einen Verkaufsvorgang mit Verkaufspreis erfassen." });
    if (!ctx.sale.buyer) return reply.code(400).send({ error: "Zuerst einen Käufer (Kontakt) zuordnen." });
    const feesTotal = body.fees.reduce((sum, f) => sum + f.amount, 0);
    const totals = computeTotals(
      Number(ctx.sale.salePrice),
      ctx.addonSum,
      Number(ctx.sale.tradeInCredit ?? 0),
      feesTotal,
      ctx.vatRate,
    );
    const buyer = ctx.sale.buyer;
    if (ctx.c.qrIban && (!isQrIban(ctx.c.qrIban) || !ctx.c.addressLine.trim() || !ctx.c.zip.trim() || !ctx.c.city.trim() || ctx.c.companyName.length > 70 || ctx.c.addressLine.length > 70 || ctx.c.zip.length > 16)) {
      return reply.code(400).send({ error: "Bitte QR-IBAN und vollständige Betriebsadresse in den Einstellungen prüfen." });
    }
    if (totals.total <= 0 || totals.total >= 10_000_000_000 || Number(ctx.sale.tradeInCredit ?? 0) > Number(ctx.sale.salePrice) + ctx.addonSum) {
      return reply.code(400).send({ error: "Bitte Verkaufspreis, Zusatzleistungen, Abgaben und Eintauschbetrag prüfen." });
    }
    if (ctx.c.qrIban && totals.total > 999_999_999.99) return reply.code(400).send({ error: "Der Betrag ist für eine QR-Rechnung zu hoch." });
    const result = await withUploadCleanup((track) => prisma.$transaction(async (tx) => {
      const existing = await tx.invoice.findFirst({ where: { saleDealId: ctx.sale.id, status: { not: "STORNIERT" }, isCredit: false } });
      if (existing) return { existing: existing.number };
      const { number, qrReference } = await allocateInvoiceIdentity(tx, ctx.c.qrIban);
      const issuedAt = new Date();
      const dueAt = new Date(issuedAt.getTime() + (ctx.setting?.paymentDays ?? 30) * 86_400_000);
      const payments = await tx.payment.findMany({ where: { saleDealId: ctx.sale.id }, select: { direction: true, amount: true } });
      const buffer = await renderInvoicePdf(
        {
          company: ctx.c,
          invoiceNumber: number,
          qrReference,
          issuedAt,
          dueAt,
          debtorLines: debtorLines(buyer),
          debtorAddress: buyer,
          subject: body.subject ?? `Occasion ${vehicleTitle(vehicle)} — Verkaufsrechnung`,
          positions: invoicePositions(vehicleTitle(vehicle), Number(ctx.sale.salePrice), ctx.sale.addons),
          fees: body.fees,
          deductions: ctx.sale.tradeInCredit
            ? [{ description: `Abzugsposten Eintausch${ctx.sale.tradeInDescription ? ` (${ctx.sale.tradeInDescription})` : ""}`, amount: Number(ctx.sale.tradeInCredit) }]
            : [],
          vatRate: ctx.vatRate,
          subtotalGross: totals.subtotalGross,
          vatAmount: totals.vatAmount,
          netAmount: totals.netAmount,
          feesTotal: totals.feesTotal,
          total: totals.total,
          notes: body.notes ?? undefined,
        },
        { withQr: true },
      );
      const filename = track(DOCUMENTS_DIR, await saveGeneratedFile(DOCUMENTS_DIR, buffer));
      const invoice = await tx.invoice.create({
        data: {
          number,
          saleDealId: ctx.sale.id,
          subject: body.subject ?? `Occasion ${vehicleTitle(vehicle)}`,
          status: paymentStatus(totals.total, paymentBalance(payments), issuedAt),
          netAmount: totals.netAmount,
          vatRate: ctx.vatRate,
          vatAmount: totals.vatAmount,
          feesAmount: round2(feesTotal),
          feesDescription: body.fees.map((f) => f.description).join("; ") || null,
          totalAmount: totals.total,
          issuedAt,
          dueAt,
          qrReference,
          pdfPath: filename,
        },
      });
      const document = await tx.generatedDocument.create({
        data: { vehicleId: id, documentType: "RECHNUNG", title: `Rechnung ${number} — ${vehicleTitle(vehicle)}`, filePath: filename },
      });
      return { invoice, documentId: document.id };
    }, { isolationLevel: "Serializable" }));
    if ("existing" in result) return reply.code(409).send({ error: `Es besteht bereits eine Rechnung (${result.existing}).` });
    await audit(req.user!.id, "INVOICE_CREATE", "Invoice", result.invoice.id, { vehicleId: id, number: result.invoice.number, total: totals.total });
    return { invoice: serializeInvoiceAmounts(result.invoice), documentId: result.documentId };
  });

  // ── Rechnungsliste + Detail ──────────────────────────────────────────────

  app.get("/invoices", { preHandler: authGuard }, async () => {
    const invoices = await prisma.invoice.findMany({
      orderBy: { createdAt: "desc" },
      include: {
        saleDeal: {
          include: {
            vehicle: { select: { make: true, model: true, variant: true } },
            buyer: { select: { type: true, firstName: true, lastName: true, companyName: true } },
          },
        },
      },
    });
    return invoices.map((inv) => ({
      id: inv.id,
      number: inv.number,
      status: inv.status,
      subject: inv.subject,
      isCredit: inv.isCredit,
      totalAmount: inv.totalAmount != null ? Number(inv.totalAmount) : null,
      vatAmount: inv.vatAmount != null ? Number(inv.vatAmount) : null,
      issuedAt: inv.issuedAt,
      dueAt: inv.dueAt,
      reminderLevel: inv.reminderLevel,
      reminderDueAt: inv.reminderDueAt,
      qrReference: inv.qrReference,
      saleDealId: inv.saleDealId,
      vehicleTitle: inv.saleDeal ? vehicleTitle(inv.saleDeal.vehicle) : null,
      buyerName: inv.saleDeal?.buyer ? contactDisplayName(inv.saleDeal.buyer) : null,
      createdAt: inv.createdAt,
    }));
  });

  // ── Rechnungs-PDF sicherstellen (archiviertes Exemplar, ggf. on demand) ──

  /**
   * Liefert den Pfad zum Rechnungs-PDF. Fehlt die Datei (nachträglich erfasst
   * oder verloren), wird sie aus den Vorgangsdaten erzeugt und gespeichert.
   */
  async function ensureInvoicePdf(invoice: Awaited<ReturnType<typeof prisma.invoice.findUnique>>): Promise<string | null> {
    if (!invoice) return null;
    let pdfPath = invoice.pdfPath && isSafeFilename(invoice.pdfPath) ? invoice.pdfPath : null;
    const storedOk = pdfPath
      ? await stat(path.join(DOCUMENTS_DIR, pdfPath))
          .then((s2) => s2.isFile())
          .catch(() => false)
      : false;
    if (pdfPath && storedOk) return pdfPath;
    if (pdfPath) return null;
    if (invoice.isCredit) {
      const archived = await prisma.generatedDocument.findFirst({
        where: { documentType: "RECHNUNG", title: { startsWith: `Gutschrift ${invoice.number} — ` } },
        select: { filePath: true },
      });
      return archived && isSafeFilename(archived.filePath)
        && await stat(path.join(DOCUMENTS_DIR, archived.filePath)).then((s) => s.isFile()).catch(() => false)
        ? archived.filePath : null;
    }

    const sale = invoice.saleDealId
      ? await prisma.saleDeal.findUnique({
          where: { id: invoice.saleDealId },
          include: {
            vehicle: true,
            addons: true,
            buyer: { select: { type: true, salutation: true, firstName: true, lastName: true, companyName: true, contactPerson: true, street: true, addressExtra: true, zip: true, city: true } },
          },
        })
      : null;
    if (!sale?.vehicle || !sale.buyer) return null;
    const c = await company();
    const netAmount = Number(invoice.netAmount ?? 0);
    const vatAmount = Number(invoice.vatAmount ?? 0);
    const feesTotal = Number(invoice.feesAmount ?? 0);
    const total = Number(invoice.totalAmount ?? round2(netAmount + vatAmount + feesTotal));
    const buffer = await renderInvoicePdf(
      {
        company: c,
        invoiceNumber: invoice.number,
        qrReference: invoice.qrReference,
        issuedAt: invoice.issuedAt ?? new Date(),
        dueAt: invoice.dueAt ?? new Date(),
        debtorLines: debtorLines(sale.buyer),
        debtorAddress: sale.buyer,
        subject: invoice.subject ?? `Occasion ${vehicleTitle(sale.vehicle)} — Verkaufsrechnung`,
        positions: invoicePositions(vehicleTitle(sale.vehicle), Number(sale.salePrice), sale.addons),
        fees: invoice.feesAmount ? [{ description: invoice.feesDescription ?? "Abgaben", amount: Number(invoice.feesAmount) }] : [],
        deductions: sale.tradeInCredit
          ? [{ description: `Abzugsposten Eintausch${sale.tradeInDescription ? ` (${sale.tradeInDescription})` : ""}`, amount: Number(sale.tradeInCredit) }]
          : [],
        vatRate: invoice.vatRate != null ? Number(invoice.vatRate) : 8.1,
        subtotalGross: round2(netAmount + vatAmount),
        vatAmount,
        netAmount,
        feesTotal,
        total,
      },
      { withQr: Boolean(invoice.qrReference) },
    );
    pdfPath = await saveGeneratedFile(DOCUMENTS_DIR, buffer);
    await prisma.invoice.update({ where: { id: invoice.id }, data: { pdfPath } });
    return pdfPath;
  }

  // ── Rechnungs-PDF herunterladen (archiviertes Exemplar) ─────────────────

  app.get("/invoices/:id/pdf", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const invoice = await prisma.invoice.findUnique({ where: { id } });
    if (!invoice) return reply.code(404).send({ error: "Rechnung nicht gefunden" });

    const pdfPath = await ensureInvoicePdf(invoice);
    if (!pdfPath) return reply.code(404).send({ error: "Für diese Rechnung wurde noch kein PDF erzeugt." });

    const full = path.join(DOCUMENTS_DIR, pdfPath);
    reply.header("Content-Type", mimeForFilename(pdfPath) ?? "application/pdf");
    reply.header("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(`${invoice.number}.pdf`)}`);
    return reply.send(createReadStream(full));
  });

  // ── Rechnung per E-Mail versenden ───────────────────────────────────────

  app.post("/invoices/:id/email", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const { to, subject, message } = z
      .object({
        to: z.string().email(),
        subject: z.string().trim().max(200).nullish(),
        message: z.string().trim().max(2000).nullish(),
      })
      .parse(req.body ?? {});
    const invoice = await prisma.invoice.findUnique({ where: { id } });
    if (!invoice) return reply.code(404).send({ error: "Rechnung nicht gefunden" });
    const pdfPath = await ensureInvoicePdf(invoice);
    if (!pdfPath) return reply.code(404).send({ error: "Für diese Rechnung wurde noch kein PDF erzeugt." });
    const full = path.join(DOCUMENTS_DIR, pdfPath);
    const settings = await prisma.setting.findUnique({ where: { id: 1 } });
    await sendMail(
      to,
      subject?.trim() || `${invoice.isCredit ? "Gutschrift" : "Rechnung"} ${invoice.number}`,
      [
        message?.trim() || `Anbei das Dokument «${invoice.isCredit ? "Gutschrift" : "Rechnung"} ${invoice.number}».`,
        "",
        "Freundliche Grüsse",
        settings?.companyName ?? "",
      ].join("\n"),
      [{ filename: `${invoice.number}.pdf`, path: full }],
    );
    await audit(req.user!.id, "INVOICE_EMAILED", "Invoice", id, { to });
    return { ok: true };
  });

  // ── Mahnwesen: Zahlungserinnerung / 1. / 2. Mahnung als PDF ─────────────

  app.post("/invoices/:id/reminder", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const { level } = z.object({ level: z.union([z.literal(1), z.literal(2), z.literal(3)]) }).parse(req.body ?? {});
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: {
        saleDeal: { include: { vehicle: true, buyer: { select: { type: true, salutation: true, firstName: true, lastName: true, companyName: true, contactPerson: true, street: true, addressExtra: true, zip: true, city: true } }, addons: true, payments: true } },
      },
    });
    if (!invoice) return reply.code(404).send({ error: "Rechnung nicht gefunden" });
    if (invoice.isCredit) return reply.code(400).send({ error: "Für eine Gutschrift gibt es kein Mahnwesen." });
    if (invoice.status === "BEZAHLT" || invoice.status === "STORNIERT") {
      return reply.code(400).send({ error: "Rechnung ist bezahlt bzw. storniert — kein Mahnwesen nötig." });
    }
    if (level !== invoice.reminderLevel + 1) {
      return reply.code(400).send({ error: `Nächste Stufe wäre ${invoice.reminderLevel + 1} (aktuell: Stufe ${invoice.reminderLevel}).` });
    }
    const due = invoice.reminderDueAt ?? invoice.dueAt;
    if (due && due > new Date()) return reply.code(400).send({ error: "Die Zahlungsfrist läuft noch." });
    const c = await company();
    const sale = invoice.saleDeal;
    if (!sale) return reply.code(400).send({ error: "Rechnung ist keinem Fahrzeug zugeordnet." });

    const paid = paymentBalance(sale.payments);
    const open = round2(Number(invoice.totalAmount ?? 0) - paid);
    if (open <= 0) return reply.code(400).send({ error: "Für diese Rechnung ist kein Betrag mehr offen." });
    const reminderDueAt = new Date(Date.now() + REMINDER_DAYS * 86_400_000);

    const buffer = await renderInvoicePdf(
      {
        company: c,
        invoiceNumber: invoice.number,
        qrReference: invoice.qrReference,
        issuedAt: new Date(),
        dueAt: reminderDueAt,
        debtorLines: sale.buyer ? debtorLines(sale.buyer) : ["Käufer/in (Adresse nachtragen)"],
        debtorAddress: sale.buyer,
        subject: `${REMINDER_LABELS[level]} — Rechnung ${invoice.number}`,
        positions: [
          { description: `Rechnung ${invoice.number} — ${sale.vehicle ? vehicleTitle(sale.vehicle) : ""}`, amount: Number(invoice.totalAmount ?? 0) },
          ...(paid > 0 ? [{ description: "Eingegangene Zahlungen", amount: -round2(paid) }] : []),
        ],
        fees: [],
        deductions: [],
        vatRate: Number(invoice.vatRate ?? VAT_RATE_FALLBACK),
        subtotalGross: Number(invoice.totalAmount ?? 0),
        vatAmount: Number(invoice.vatAmount ?? 0),
        netAmount: Number(invoice.netAmount ?? 0),
        feesTotal: Number(invoice.feesAmount ?? 0),
        total: open,
        notes: [`Offener Betrag zum Fälligkeitsdatum ${invoice.dueAt ? formatDateDe(invoice.dueAt) : "—"}: ${formatChf(open)}.`],
        reminder: {
          label: REMINDER_LABELS[level] ?? "Zahlungserinnerung",
          openAmount: open,
          fristDays: REMINDER_DAYS,
          legalNote: level >= 3,
          originalNumber: invoice.number,
          originalDate: invoice.issuedAt ?? invoice.createdAt,
        },
      },
      { withQr: true },
    );

    const result = await withUploadCleanup((track) => prisma.$transaction(async (tx) => {
      const updated = await tx.invoice.update({
        where: { id, reminderLevel: invoice.reminderLevel, status: invoice.status, updatedAt: invoice.updatedAt },
        data: {
          reminderLevel: level,
          lastReminderAt: new Date(),
          reminderDueAt,
          status: invoice.status === "ENTWURF" ? "VERSANDT" : invoice.status,
          issuedAt: invoice.issuedAt ?? new Date(),
        },
      });
      const filename = track(DOCUMENTS_DIR, await saveGeneratedFile(DOCUMENTS_DIR, buffer));
      const document = await tx.generatedDocument.create({
        data: { vehicleId: sale.vehicleId, documentType: "MAHNUNG", title: `${REMINDER_LABELS[level]} Rechnung ${invoice.number}`, filePath: filename },
      });
      return { invoice: updated, documentId: document.id };
    }));
    await audit(req.user!.id, "INVOICE_REMINDER", "Invoice", id, { level, open });
    return { ...result, invoice: serializeInvoiceAmounts(result.invoice) };
  });

  // ── Gutschrift / Storno ──────────────────────────────────────────────────

  app.post("/invoices/:id/credit-note", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().min(3).max(300) }).parse(req.body ?? {});
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: { saleDeal: { include: { vehicle: true, buyer: { select: { type: true, salutation: true, firstName: true, lastName: true, companyName: true, contactPerson: true, street: true, addressExtra: true, zip: true, city: true } }, addons: true } } },
    });
    if (!invoice) return reply.code(404).send({ error: "Rechnung nicht gefunden" });
    if (invoice.isCredit) return reply.code(400).send({ error: "Eine Gutschrift kann nicht selbst storniert werden." });
    if (invoice.status === "STORNIERT") return reply.code(409).send({ error: "Diese Rechnung wurde bereits storniert." });
    const c = await company();
    const creditBuyer = invoice.saleDeal?.buyer ?? null;
    const total = Number(invoice.totalAmount ?? 0);
    const result = await withUploadCleanup((track) => prisma.$transaction(async (tx) => {
      const cancelled = await tx.invoice.updateMany({ where: { id, status: { not: "STORNIERT" } }, data: { status: "STORNIERT" } });
      if (!cancelled.count) return null;
      const { number } = await allocateInvoiceIdentity(tx, "");
      const buffer = await renderPdf((doc) => {
        const b = new PdfBuilder(doc);
        b.header(c, `Gutschrift ${number}`, new Date());
        b.addressBlock(creditBuyer ? debtorLines(creditBuyer) : ["Käufer/in (Adresse nachtragen)"]);
        b.paragraph(`Gutschrift zur Rechnung ${invoice.number} vom ${invoice.issuedAt ? formatDateDe(invoice.issuedAt) : "—"}.`);
        b.keyValues([
          ["Grund", reason],
          ["Betrag", formatChf(total)],
          ["davon MWST", formatChf(Number(invoice.vatAmount ?? 0))],
        ]);
        b.paragraph(
          "Der gutgeschriebene Betrag wird auf dem Zahlungsweg der ursprünglichen Rechnung zurückerstattet bzw. mit offenen Beträgen verrechnet. Mit dieser Gutschrift ist die oben genannte Rechnung storniert.",
        );
        b.footerNote(`MWST-Nr. ${c.vatNumber} · Erstellt automatisch mit MyLittleCarDealership.`);
      });
      const filename = track(DOCUMENTS_DIR, await saveGeneratedFile(DOCUMENTS_DIR, buffer));
      const credit = await tx.invoice.create({
        data: {
          number,
          saleDealId: invoice.saleDealId,
          subject: `Gutschrift zu Rechnung ${invoice.number}`,
          status: "VERSANDT",
          netAmount: invoice.netAmount?.negated(),
          vatRate: invoice.vatRate,
          vatAmount: invoice.vatAmount?.negated(),
          feesAmount: invoice.feesAmount?.negated(),
          feesDescription: invoice.feesDescription,
          totalAmount: -total,
          issuedAt: new Date(),
          dueAt: new Date(),
          isCredit: true,
          reason,
          creditForId: invoice.id,
          pdfPath: filename,
        },
      });
      const document = await tx.generatedDocument.create({
        data: {
          vehicleId: invoice.saleDeal?.vehicleId ?? null,
          documentType: "RECHNUNG",
          title: `Gutschrift ${number} — ${invoice.saleDeal?.vehicle ? vehicleTitle(invoice.saleDeal.vehicle) : invoice.number}`,
          filePath: filename,
        },
      });
      return { invoice: credit, documentId: document.id };
    }));
    if (!result) return reply.code(409).send({ error: "Diese Rechnung wurde bereits storniert." });
    await audit(req.user!.id, "INVOICE_CREDIT", "Invoice", result.invoice.id, { creditFor: invoice.id, total: -total, reason });
    return { ...result, invoice: serializeInvoiceAmounts(result.invoice) };
  });

  // ── Zahlungen (GwG-Check bei Bar ab CHF 100'000) ────────────────────────

  const paymentBody = z.object({
    direction: z.enum(["EINGANG", "AUSGANG"]).default("EINGANG"),
    saleDealId: z.string().min(1).nullish(),
    purchaseDealId: z.string().min(1).nullish(),
    amount: z.number().min(0.01).max(9_999_999_999.99).multipleOf(0.01),
    method: z.enum(["BAR", "UEBERWEISUNG", "LEASING", "SONSTIGES"]).default("UEBERWEISUNG"),
    paidAt: z.string().pipe(z.coerce.date()).nullish(),
    notes: z.string().max(500).nullish(),
    gwgIdentifiedAt: z.string().pipe(z.coerce.date()).nullish(),
    gwgIdDocument: z.string().trim().max(120).nullish(),
    gwgNotes: z.string().max(500).nullish(),
  }).refine((body) => Boolean(body.saleDealId) !== Boolean(body.purchaseDealId), {
    path: ["saleDealId"], message: "Eine Zahlung muss genau einem Verkaufs- oder Ankaufsvorgang zugeordnet sein.",
  });

  app.post("/payments", { preHandler: authGuard }, async (req, reply) => {
    const body = paymentBody.parse(req.body ?? {});
    const paidAt = body.paidAt ?? new Date();
    if (body.gwgIdentifiedAt && body.gwgIdentifiedAt > paidAt) {
      return reply.code(400).send({ error: "Die Identitätsprüfung muss spätestens am Zahlungsdatum erfolgt sein." });
    }
    const result = await prisma.$transaction(async (tx) => {
      if (body.method === "BAR" && body.direction === "EINGANG") {
        const { _sum } = await tx.payment.aggregate({
          where: {
            direction: "EINGANG", method: "BAR",
            ...(body.saleDealId ? { saleDealId: body.saleDealId } : { purchaseDealId: body.purchaseDealId }),
          },
          _sum: { amount: true },
        });
        if (round2(body.amount + Number(_sum.amount ?? 0)) >= GWG_CASH_THRESHOLD && (!body.gwgIdentifiedAt || !body.gwgIdDocument)) {
          return null;
        }
      }
      const payment = await tx.payment.create({ data: { ...body, paidAt } });
      if (payment.saleDealId) await syncInvoicePaymentStatus(tx, payment.saleDealId);
      return payment;
    }, { isolationLevel: "Serializable" });
    if (!result) {
      return reply.code(400).send({ error: "Barzahlungen ab insgesamt CHF 100'000 für diesen Vorgang erfordern Datum und Dokument der Identitätsprüfung." });
    }
    await audit(req.user!.id, "PAYMENT_CREATE", "Payment", result.id, {
      direction: body.direction, amount: body.amount, method: body.method, gwg: Boolean(body.gwgIdentifiedAt),
    });
    return { ...result, amount: Number(result.amount) };
  });

  app.delete("/payments/:id", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    await prisma.$transaction(async (tx) => {
      const payment = await tx.payment.delete({ where: { id } });
      if (payment.saleDealId) await syncInvoicePaymentStatus(tx, payment.saleDealId);
    }, { isolationLevel: "Serializable" });
    await audit(req.user!.id, "PAYMENT_DELETE", "Payment", id);
    return reply.code(204).send();
  });

  // ── Leasing-Dossier ─────────────────────────────────────────────────────

  app.post("/vehicles/:id/leasing-dossier-pdf", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const vehicle = await prisma.vehicle.findUnique({ where: { id } });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    const sale = await loadSaleFull(id);
    if (!sale) return reply.code(400).send({ error: "Zuerst einen Verkaufsvorgang erfassen." });
    if (sale.paymentMethod !== "LEASING") return reply.code(400).send({ error: "Verkaufsvorgang ist nicht als Leasing erfasst." });
    if (!sale.leasingPartner || sale.leasingMonthlyRate == null || !sale.leasingTermMonths) {
      return reply.code(400).send({
        error: "Für das Leasing-Dossier bitte Leasingpartner, Monatsrate und Vertragsdauer erfassen.",
      });
    }
    const c = await company();
    const partner = sale.leasingPartner!;
    const monthlyRate = Number(sale.leasingMonthlyRate);
    const termMonths = sale.leasingTermMonths!;
    const downPayment = sale.leasingDownPayment;
    const buffer = await renderPdf((doc) => {
      const b = new PdfBuilder(doc);
      b.header(c, "Leasing-Dossier", new Date());
      if (sale.buyer) b.addressBlock(debtorLines(sale.buyer));
      b.paragraph(
        `Dossier zur Leasing-Finanzierung des Fahrzeugs ${vehicleTitle(vehicle)} bei ${sale.leasingPartner}. Der Händler reicht die Unterlagen beim Leasingpartner ein; die Auszahlung erfolgt nach Vertragsunterzeichnung direkt an uns.`,
      );
      b.sectionTitle("Fahrzeug");
      b.keyValues([
        ["Fahrzeug", vehicleTitle(vehicle)],
        ["Stammnummer", vehicle.chassisNumber ?? "—"],
        ["Verkaufspreis (inkl. MWST)", sale.salePrice != null ? formatChf(Number(sale.salePrice)) : "—"],
      ]);
      b.sectionTitle("Leasing-Konditionen");
      b.keyValues([
        ["Leasingpartner", partner],
        ["Monatsrate", formatChf(monthlyRate)],
        ["Vertragsdauer", `${termMonths} Monate`],
        ...(downPayment != null ? ([["Anzahlung", formatChf(Number(downPayment))]] as [string, string][]) : []),
        ["Totalkosten der Laufzeit", formatChf(monthlyRate * termMonths + Number(downPayment ?? 0))],
      ]);
      b.sectionTitle("Ablauf");
      b.bulletList([
        "Kaufvertrag unterschreiben (Käufer, Händler).",
        "Leasingantrag mit Fahrzeugdaten und Kaufvertrag beim Leasingpartner einreichen.",
        "Nach Bonitätsfreigabe: Leasingvertrag durch den Leasingpartner und den Käufer unterschreiben.",
        "Auszahlung des Verkaufspreises an uns (Kaufpreis financing: method LEASING); das Fahrzeug wird bei der Leasinggesellschaft als Halterin/Halter eingetragen.",
        "Kontrollscheine: Halterwechsel am Strassenverkehrsamt mit Eintragung des Leasingnehmers als Halter.",
      ]);
      b.footerNote("Erstellt automatisch mit MyLittleCarDealership. Standarddossier — keine Rechtsberatung.");
    });
    const document = await saveVehicleDocument(id, "LEASING_DOSSIER", `Leasing-Dossier ${vehicleTitle(vehicle)}`, buffer);
    await audit(req.user!.id, "PDF_LEASING_DOSSIER", "Vehicle", id, { documentId: document.id });
    return document;
  });

  // ── Zusammenfassungs-PDF (Archiv 10 Jahre) ──────────────────────────────

  app.post("/vehicles/:id/zusammenfassung-pdf", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const vehicle = await prisma.vehicle.findUnique({
      where: { id },
      include: {
        purchase: { include: { seller: { select: { type: true, salutation: true, firstName: true, lastName: true, companyName: true, contactPerson: true, street: true, addressExtra: true, zip: true, city: true } }, valuationItems: true } },
        sale: { include: { buyer: true, addons: true, payments: true, invoices: true } },
        workOrders: { include: { provider: { select: { name: true } } } },
      },
    });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    const c = await company();
    const purchase = vehicle.purchase;
    const sale = vehicle.sale;
    const istCosts = vehicle.workOrders.reduce((sum, w) => sum + Number(w.costActual ?? w.costEstimate ?? 0), 0);
    const purchasePrice = purchase?.purchasePrice != null ? Number(purchase.purchasePrice) : null;
    const salePrice = sale?.salePrice != null ? Number(sale.salePrice) : null;
    const margin = salePrice != null && purchasePrice != null ? round2(salePrice - purchasePrice - istCosts) : null;

    const buffer = await renderPdf((doc) => {
      const b = new PdfBuilder(doc);
      b.header(c, "Verkaufszusammenfassung (Archiv)", new Date());
      b.paragraph(
        `Zusammenfassung des gesamten Ablaufs von Ankauf bis Verkauf — Basis für das Offline-Archiv (Aufbewahrung 10 Jahre gem. Obligationenrecht/GeWG).`,
      );
      b.sectionTitle("Fahrzeug");
      b.keyValues([
        ["Fahrzeug", vehicleTitle(vehicle)],
        ["Stammnummer", vehicle.chassisNumber ?? "—"],
        ["Status", vehicle.status],
        ["Im Bestand seit", vehicle.createdAt ? formatDateDe(vehicle.createdAt) : "—"],
      ]);

      b.sectionTitle("1. Ankauf");
      if (purchase) {
        b.keyValues([
          ["Verkäufer/in", purchase.seller ? contactDisplayName(purchase.seller) : "—"],
          ["Kanal", purchase.channel],
          ["Ankaufdatum", purchase.purchasedAt ? formatDateDe(purchase.purchasedAt) : "—"],
          ["Ankaufspreis", purchasePrice != null ? formatChf(purchasePrice) : "—"],
          ["Zahlungsart", PAYMENT_METHOD_LABELS[purchase.paymentMethod] ?? purchase.paymentMethod],
        ]);
        if (purchase.valuationItems.length) {
          b.bulletList(purchase.valuationItems.map((v) => `${v.description}: ${formatChf(Number(v.amount))} (erwartet)`));
        }
      } else {
        b.paragraph("Kein Ankaufsvorgang erfasst.");
      }

      b.sectionTitle("2. Aufbereitung");
      if (vehicle.workOrders.length) {
        b.bulletList(
          vehicle.workOrders.map((w) => {
            const provider = w.providerName ?? w.provider?.name ?? w.providerType;
            return `${w.description} (${w.type}, ${provider}, ${w.status}): Soll ${w.costEstimate != null ? formatChf(Number(w.costEstimate)) : "—"}, Ist ${w.costActual != null ? formatChf(Number(w.costActual)) : "—"}`;
          }),
        );
        b.keyValues([["Total Aufbereitung (Ist)", formatChf(istCosts)]]);
      } else {
        b.paragraph("Keine Aufträge erfasst.");
      }

      b.sectionTitle("3. Verkauf");
      if (sale) {
        b.keyValues([
          ["Käufer/in", sale.buyer ? contactDisplayName(sale.buyer) : "—"],
          ["Verkaufsdatum", sale.soldAt ? formatDateDe(sale.soldAt) : "—"],
          ["Verkaufspreis", salePrice != null ? formatChf(salePrice) : "—"],
          ["Zahlungsart", PAYMENT_METHOD_LABELS[sale.paymentMethod] ?? sale.paymentMethod],
          ...(sale.paymentMethod === "LEASING" && sale.leasingPartner ? ([["Leasingpartner", sale.leasingPartner]] as [string, string][]) : []),
          ...(sale.tradeInCredit ? ([["Eintausch-Verrechnung", `− ${formatChf(Number(sale.tradeInCredit))} (${sale.tradeInDescription ?? ""})`]] as [string, string][]) : []),
        ]);
        if (sale.addons.length) {
          b.bulletList(sale.addons.map((a) => `${a.name}: ${a.price != null ? formatChf(Number(a.price)) : "—"}${a.provider ? ` (${a.provider})` : ""}`));
        }
        if (sale.invoices.length) {
          b.sectionTitle("Rechnungen");
          b.bulletList(
            sale.invoices.map(
              (inv) =>
                `${inv.isCredit ? "Gutschrift" : "Rechnung"} ${inv.number} — ${inv.totalAmount != null ? formatChf(Number(inv.totalAmount)) : "—"} (${inv.status}${inv.reminderLevel ? `, Mahnstufe ${inv.reminderLevel}` : ""})`,
            ),
          );
        }
      } else {
        b.paragraph("Kein Verkaufsvorgang erfasst.");
      }

      b.sectionTitle("4. Zahlungen");
      if (sale?.payments.length || purchase) {
        const rows: [string, string][] = [
          ...(sale?.payments ?? []).map(
            (p) =>
              [
                `${p.paidAt ? formatDateDe(p.paidAt) : "—"} · ${PAYMENT_METHOD_LABELS[p.method ?? ""] ?? p.method ?? "—"}${p.gwgIdentifiedAt ? " (GwG identifiziert)" : ""}`,
                `${p.direction === "EINGANG" ? "+" : "−"} ${formatChf(Number(p.amount))}`,
              ] as [string, string],
          ),
          ...(purchase && purchase.paymentMethod !== "EINTAUSCH"
            ? ([["Auszahlung an Verkäufer/in (geplant)", purchasePrice != null ? `− ${formatChf(purchasePrice)}` : "—"]] as [string, string][])
            : []),
        ];
        if (rows.length) b.keyValues(rows);
      } else {
        b.paragraph("Keine Zahlungen erfasst.");
      }

      b.sectionTitle("5. Ergebnis");
      b.keyValues([
        ["Ankaufspreis", purchasePrice != null ? formatChf(purchasePrice) : "—"],
        ["Aufbereitung (Ist)", formatChf(istCosts)],
        ["Verkaufspreis", salePrice != null ? formatChf(salePrice) : "—"],
        ...(margin != null ? ([["Deckungsbeitrag", formatChf(margin)]] as [string, string][]) : []),
      ]);
      b.footerNote("Archivdokument — Aufbewahrung 10 Jahre. Erstellt automatisch mit MyLittleCarDealership.");
    });
    const document = await saveVehicleDocument(id, "ZUSAMMENFASSUNG", `Zusammenfassung ${vehicleTitle(vehicle)}`, buffer);
    await audit(req.user!.id, "PDF_ZUSAMMENFASSUNG", "Vehicle", id, { documentId: document.id });
    return document;
  });

  // ── Auswertungen (Deckungsbeitrag, Bestandswert, Umsatz) ────────────────

  app.get("/reports", { preHandler: authGuard }, async (req) => {
    const q = z
      .object({ year: z.coerce.number().int().min(2000).max(2100).optional() })
      .parse(req.query ?? {});
    const year = q.year ?? new Date().getFullYear();

    const vehicles = await prisma.vehicle.findMany({
      where: { status: { in: ["GEKAUFT", "AUFBEREITUNG", "VERKAUF", "VERKAUFT", "ABGESCHLOSSEN"] } },
      include: {
        purchase: { select: { purchasePrice: true, purchasedAt: true } },
        sale: { select: { salePrice: true, soldAt: true, status: true } },
        workOrders: { select: { costActual: true, costEstimate: true, status: true } },
      },
    });

    let bestandswert = 0;
    let umsatz = 0;
    const deckungsbeitrag: {
      vehicleId: string;
      vehicleTitle: string;
      purchasePrice: number | null;
      prepCosts: number;
      salePrice: number | null;
      margin: number | null;
      soldAt: string | null;
    }[] = [];

    for (const v of vehicles) {
      const istCosts = v.workOrders.reduce((sum, w) => sum + Number(w.costActual ?? 0), 0);
      const purchasePrice = v.purchase?.purchasePrice != null ? Number(v.purchase.purchasePrice) : null;
      const salePrice = v.sale?.salePrice != null ? Number(v.sale.salePrice) : null;
      if (["GEKAUFT", "AUFBEREITUNG", "VERKAUF"].includes(v.status)) {
        bestandswert += (purchasePrice ?? 0) + istCosts;
      }
      const soldAt = v.sale?.soldAt;
      if (soldAt && soldAt.getFullYear() === year && salePrice != null) {
        umsatz += salePrice;
      }
      if (soldAt?.getFullYear() === year) {
        deckungsbeitrag.push({
          vehicleId: v.id,
          vehicleTitle: vehicleTitle(v),
          purchasePrice,
          prepCosts: istCosts,
          salePrice,
          margin: salePrice != null && purchasePrice != null ? round2(salePrice - purchasePrice - istCosts) : null,
          soldAt: v.sale?.soldAt?.toISOString() ?? null,
        });
      }
    }
    return { year, bestandswert: round2(bestandswert), umsatz: round2(umsatz), deckungsbeitrag };
  });

  // ── Buchhaltungsexport CSV ──────────────────────────────────────────────

  app.get("/reports/buchhaltung.csv", { preHandler: authGuard }, async (_req, reply) => {
    const vehicles = await prisma.vehicle.findMany({
      where: { status: { in: ["VERKAUFT", "ABGESCHLOSSEN", "GEKAUFT", "AUFBEREITUNG", "VERKAUF"] } },
      include: {
        purchase: { include: { valuationItems: true, seller: { select: { type: true, firstName: true, lastName: true, companyName: true } } } },
        sale: { include: { buyer: { select: { type: true, firstName: true, lastName: true, companyName: true } }, invoices: { orderBy: [{ createdAt: "desc" }, { id: "desc" }] }, payments: true, addons: true } },
        workOrders: true,
      },
      orderBy: { createdAt: "asc" },
    });

    const esc = (v: unknown): string => {
      const text = v == null ? "" : String(v);
      const safe = typeof v === "string" && /^(?:[\t\r\n]|\s*[=+@-])/.test(text) ? `'${text}` : text;
      return /[;"\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };
    const num = (v: unknown): number | null => (v == null ? null : round2(Number(v)));
    const iso = (d: Date | null | undefined): string => (d ? d.toISOString().slice(0, 10) : "");

    const lines: string[] = [
      // Excel-freundlich: Semikolon, Dezimalpunkt, BOM wird beim Senden gesetzt.
      "CHID;Marke;Modell;Typ;Ankaufdatum;Ankaufspreis;Verkaeufer;AufbereitungSoll;AufbereitungIst;Verkaufsdatum;Verkaufspreis;Kaeufer;RechnungsNr;RechnungStatus;RechnungTotal;MWST;Deckungsbeitrag;ZahlungenEingang;Ausstattungslinie;Karosserieform;AnzahlTueren",
    ];
    for (const v of vehicles) {
      const purchasePrice = v.purchase?.purchasePrice != null ? Number(v.purchase.purchasePrice) : null;
      const istCosts = v.workOrders.reduce((sum, w) => sum + Number(w.costActual ?? 0), 0);
      const sollCosts = v.workOrders.reduce((sum, w) => sum + Number(w.costEstimate ?? 0), 0);
      const salePrice = v.sale?.salePrice != null ? Number(v.sale.salePrice) : null;
      const margin = salePrice != null && purchasePrice != null ? round2(salePrice - purchasePrice - istCosts) : null;
      const paid = (v.sale?.payments ?? [])
        .filter((p) => p.direction === "EINGANG")
        .reduce((sum, p) => sum + Number(p.amount), 0);
      const invoice = v.sale?.invoices.find((i) => !i.isCredit && i.status !== "STORNIERT") ?? v.sale?.invoices[0];
      const vat = invoice?.vatAmount != null ? Number(invoice.vatAmount) : salePrice != null ? round2(salePrice * 0.081 / 1.081) : null;
      lines.push(
        [
          v.chassisNumber ?? "",
          v.make,
          v.model,
          v.variant ?? "",
          iso(v.purchase?.purchasedAt),
          num(purchasePrice),
          v.purchase?.seller ? contactDisplayName(v.purchase.seller) : "",
          num(sollCosts),
          num(istCosts),
          iso(v.sale?.soldAt),
          num(salePrice),
          v.sale?.buyer ? contactDisplayName(v.sale.buyer) : "",
          invoice?.number ?? "",
          invoice?.status ?? "",
          invoice?.totalAmount != null ? num(invoice.totalAmount) : "",
          vat != null ? num(vat) : "",
          margin != null ? num(margin) : "",
          num(paid),
          v.trimLevel ?? "",
          v.bodyStyle ?? "",
          v.doorCount ?? "",
        ].map(esc).join(";"),
      );
    }
    reply.header("Content-Type", "text/csv; charset=utf-8");
    reply.header("Content-Disposition", `attachment; filename="buchhaltung-${new Date().toISOString().slice(0, 10)}.csv"`);
    return "\uFEFF" + lines.join("\n");
  });
}
