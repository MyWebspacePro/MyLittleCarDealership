import { createReadStream } from "node:fs";
import { stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { audit } from "../lib/audit.js";
import { authGuard, requireRole } from "../plugins/auth.js";
import {
  DOCS_DIR,
  MAX_FILE_BYTES,
  PHOTOS_DIR,
  isSafeFilename,
  mimeForFilename,
  sanitizeOriginalName,
  saveUpload,
  withUploadCleanup,
} from "../lib/uploads.js";
import { contactDisplayName } from "./contacts.routes.js";
import { httpUrl, safeHttpUrl } from "../lib/urls.js";
import { vehicleModelSchema, vehicleSpecsSchema } from "../lib/vehicle-fields.js";

const VEHICLE_STATUSES = [
  "ANGEFRAGT",
  "KALKULATION",
  "ANGEBOT",
  "GEKAUFT",
  "AUFBEREITUNG",
  "VERKAUF",
  "VERKAUFT",
  "ABGESCHLOSSEN",
  "ABGELEHNT",
] as const;
const DOCUMENT_KINDS = ["FAHRZEUGAUSWEIS", "SERVICEHEFT", "BERICHT", "SONSTIGES"] as const;
const SELLABILITIES = ["UNBEKANNT", "LEICHT", "PAAR_WOCHEN", "LAENGER"] as const;

const idParams = z.object({ id: z.string().min(1) });

// Leere Formularfelder konsequent zu null machen (nicht 0 / Invalid Date).
const nullableInt = z.preprocess(
  (v) => (v === "" || v === null ? null : v),
  z.coerce.number().int().min(0).max(2_000_000).nullable().optional(),
);
const nullablePrice = z.preprocess(
  (v) => (v === "" || v === null ? null : v),
  z.coerce.number().min(0).max(9_999_999_999.99).nullable().optional(),
);
const nullableDate = z.preprocess(
  (v) => (v === "" || v === null ? null : v),
  z.coerce.date().nullable().optional(),
);
const nullableText = z.preprocess(
  (v) => (v === "" || v === null ? null : v),
  z.string().max(8000).nullable().optional(),
);

const vehicleFieldsSchema = {
  ...vehicleSpecsSchema,
  variant: nullableText,
  chassisNumber: nullableText,
  firstRegistration: nullableDate,
  mileageKm: nullableInt,
  fuel: nullableText,
  transmission: nullableText,
  color: nullableText,
  plates: nullableText,
  mfkUntil: nullableDate,
  hasServiceBook: z.boolean().optional(),
  targetSalePrice: nullablePrice,
  description: nullableText,
  equipment: z.array(z.string().max(80)).max(200).optional(),
  halter: nullableText,
  leasing: z.boolean().optional(),
  sellability: z.enum(SELLABILITIES).optional(),
  as24Url: z.preprocess(
    (v) => (v === "" || v === null ? null : v),
    z.string().max(300).pipe(httpUrl).nullable().optional(),
  ),
};

const vehicleCreateSchema = z.object({
  make: z.string().trim().min(1, "Marke fehlt").max(80),
  model: vehicleModelSchema,
  status: z.enum(VEHICLE_STATUSES).optional(),
  ...vehicleFieldsSchema,
});

const vehicleUpdateSchema = z.object({
  make: z.string().trim().min(1).max(80).optional(),
  model: vehicleModelSchema.optional(),
  status: z.enum(VEHICLE_STATUSES).optional(),
  ...vehicleFieldsSchema,
});

const vehicleListInclude = {
  photos: { orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }] },
  purchase: {
    select: {
      id: true,
      status: true,
      channel: true,
      purchasePrice: true,
      recommendedPrice: true,
      estimatedSalePrice: true,
      paymentMethod: true,
      seller: { select: { type: true, firstName: true, lastName: true, companyName: true } },
    },
  },
  sale: {
    select: {
      id: true,
      status: true,
      salePrice: true,
      paymentMethod: true,
      buyer: { select: { type: true, firstName: true, lastName: true, companyName: true } },
      tradeInCredit: true,
      addons: { select: { price: true } },
      payments: { select: { direction: true, amount: true } },
    },
  },
} satisfies Prisma.VehicleInclude;

type VehicleListRow = Prisma.VehicleGetPayload<{ include: typeof vehicleListInclude }>;

const vehicleDetailInclude = {
  photos: { orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }] },
  documents: { orderBy: { createdAt: "desc" as const } },
  purchase: {
    include: {
      valuationItems: { orderBy: { id: "asc" as const } },
      seller: { select: { type: true, firstName: true, lastName: true, companyName: true } },
    },
  },
  sale: {
    include: {
      buyer: { select: { type: true, firstName: true, lastName: true, companyName: true, street: true, zip: true, city: true, email: true, phone: true, mobile: true } },
      addons: { orderBy: { createdAt: "asc" as const } },
      payments: { orderBy: { paidAt: "desc" as const } },
      invoices: { orderBy: { createdAt: "desc" as const } },
    },
  },
  workOrders: {
    orderBy: { createdAt: "desc" as const },
    include: { provider: { select: { id: true, name: true, providerType: true } } },
  },
  inquiries: {
    orderBy: { createdAt: "desc" as const },
    include: {
      contact: { select: { id: true, type: true, firstName: true, lastName: true, companyName: true, phone: true, mobile: true, email: true } },
    },
  },
  appointments: {
    orderBy: { startsAt: "desc" as const },
    include: {
      contact: { select: { id: true, type: true, firstName: true, lastName: true, companyName: true, phone: true, mobile: true, email: true } },
    },
  },
  generatedDocuments: { orderBy: { createdAt: "desc" as const } },
} satisfies Prisma.VehicleInclude;

type VehicleDetailRow = Prisma.VehicleGetPayload<{ include: typeof vehicleDetailInclude }>;

function daysInStatus(statusChangedAt: Date): number {
  return Math.max(0, Math.floor((Date.now() - statusChangedAt.getTime()) / 86_400_000));
}

const n = (v: Prisma.Decimal | null | undefined): number | null => (v == null ? null : Number(v));

function serializeVehicleList(v: VehicleListRow) {
  return {
    id: v.id,
    status: v.status,
    statusChangedAt: v.statusChangedAt,
    daysInStatus: daysInStatus(v.statusChangedAt),
    make: v.make,
    model: v.model,
    variant: v.variant,
    trimLevel: v.trimLevel,
    bodyStyle: v.bodyStyle,
    doorCount: v.doorCount,
    chassisNumber: v.chassisNumber,
    firstRegistration: v.firstRegistration,
    mileageKm: v.mileageKm,
    fuel: v.fuel,
    transmission: v.transmission,
    color: v.color,
    plates: v.plates,
    mfkUntil: v.mfkUntil,
    hasServiceBook: v.hasServiceBook,
    targetSalePrice: n(v.targetSalePrice),
    halter: v.halter,
    leasing: v.leasing,
    sellability: v.sellability,
    priceCheckStatus: v.priceCheckStatus,
    priceSuggestion: n(v.priceSuggestion),
    priceSuggestionLow: n(v.priceSuggestionLow),
    priceSuggestionHigh: n(v.priceSuggestionHigh),
    priceRationale: v.priceRationale,
    priceCheckedAt: v.priceCheckedAt,
    as24Url: safeHttpUrl(v.as24Url),
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
    coverPhoto: v.photos[0]?.filename ?? null,
    photosCount: v.photos.length,
    purchase: v.purchase
      ? {
          id: v.purchase.id,
          status: v.purchase.status,
          channel: v.purchase.channel,
          purchasePrice: n(v.purchase.purchasePrice),
          recommendedPrice: n(v.purchase.recommendedPrice),
          estimatedSalePrice: n(v.purchase.estimatedSalePrice),
          paymentMethod: v.purchase.paymentMethod,
          sellerName: v.purchase.seller ? contactDisplayName(v.purchase.seller) : null,
        }
      : null,
    sale: v.sale ? serializeSaleSummary(v.sale) : null,
  };
}

/**
 * Offener Betrag eines Verkaufsvorgangs: Verkaufspreis + Zusatzleistungen
 * − Eintausch-Abzug − eingegangene Zahlungen. Damit meldet das System nach
 * einer Anzahlung, wie viel noch fehlt (ohne dass eine Rechnung nötig ist).
 */
function openAmountOf(sale: {
  salePrice: unknown;
  tradeInCredit: unknown;
  addons: { price: unknown }[];
  payments: { direction: string; amount: unknown }[];
}): number | null {
  const salePrice = sale.salePrice != null ? Number(sale.salePrice) : null;
  if (salePrice == null) return null;
  const addons = sale.addons.reduce((sum, a) => sum + Number(a.price ?? 0), 0);
  const tradeIn = sale.tradeInCredit != null ? Number(sale.tradeInCredit) : 0;
  const paid = sale.payments
    .filter((p) => p.direction === "EINGANG")
    .reduce((sum, p) => sum + Number(p.amount), 0);
  return Math.max(0, Math.round((salePrice + addons - tradeIn - paid) * 100) / 100);
}

function serializeSaleSummary(sale: {
  id: string;
  status: string;
  salePrice: Prisma.Decimal | null;
  paymentMethod: string;
  buyer: { type: "PRIVAT" | "FIRMA"; firstName: string | null; lastName: string | null; companyName: string | null } | null;
  tradeInCredit: unknown;
  addons: { price: unknown }[];
  payments: { direction: string; amount: unknown }[];
}) {
  return {
    id: sale.id,
    status: sale.status,
    salePrice: n(sale.salePrice),
    paymentMethod: sale.paymentMethod,
    buyerName: sale.buyer ? contactDisplayName(sale.buyer) : null,
    openAmount: openAmountOf(sale),
  };
}

function serializeVehicleDetail(v: VehicleDetailRow) {
  const base = serializeVehicleList(v) as Record<string, unknown>;
  const p = v.purchase;
  const s = v.sale;
  return {
    ...base,
    description: v.description,
    equipment: v.equipment,
    photos: v.photos,
    documents: v.documents,
    purchase: p
      ? {
          id: p.id,
          vehicleId: p.vehicleId,
          sellerId: p.sellerId,
          sellerName: p.seller ? contactDisplayName(p.seller) : null,
          status: p.status,
          channel: p.channel,
          paymentMethod: p.paymentMethod,
          purchasePrice: n(p.purchasePrice),
          recommendedPrice: n(p.recommendedPrice),
          targetProfit: n(p.targetProfit),
          estimatedSalePrice: n(p.estimatedSalePrice),
          paymentDueDate: p.paymentDueDate,
          purchasedAt: p.purchasedAt,
          notes: p.notes,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
          costsTotal: p.valuationItems.reduce((sum, item) => sum + Number(item.amount), 0),
          valuationItems: p.valuationItems.map((item) => ({
            id: item.id,
            kind: item.kind,
            description: item.description,
            amount: Number(item.amount),
          })),
        }
      : null,
    sale: s
      ? {
          ...serializeSaleSummary(s),
          vehicleId: s.vehicleId,
          buyerId: s.buyerId,
          status: s.status,
          salePrice: n(s.salePrice),
          paymentMethod: s.paymentMethod,
          leasingPartner: s.leasingPartner,
          leasingMonthlyRate: n(s.leasingMonthlyRate),
          leasingTermMonths: s.leasingTermMonths,
          leasingDownPayment: n(s.leasingDownPayment),
          tradeInCredit: n(s.tradeInCredit),
          tradeInDescription: s.tradeInDescription,
          soldAt: s.soldAt,
          notes: s.notes,
          addons: s.addons.map((a) => ({
            id: a.id,
            name: a.name,
            provider: a.provider,
            price: n(a.price),
          })),
          payments: s.payments.map((p) => ({
            id: p.id,
            direction: p.direction,
            amount: Number(p.amount),
            method: p.method,
            paidAt: p.paidAt,
            notes: p.notes,
            gwgIdentifiedAt: p.gwgIdentifiedAt,
            gwgIdDocument: p.gwgIdDocument,
          })),
          invoices: s.invoices.map((i) => ({
            id: i.id,
            number: i.number,
            status: i.status,
            subject: i.subject,
            isCredit: i.isCredit,
            reason: i.reason,
            totalAmount: n(i.totalAmount),
            vatAmount: n(i.vatAmount),
            issuedAt: i.issuedAt,
            dueAt: i.dueAt,
            reminderLevel: i.reminderLevel,
            reminderDueAt: i.reminderDueAt,
            qrReference: i.qrReference,
            createdAt: i.createdAt,
          })),
        }
      : null,
    workOrders: v.workOrders.map((w) => ({
      id: w.id,
      vehicleId: w.vehicleId,
      type: w.type,
      providerType: w.providerType,
      providerId: w.providerId,
      provider: w.provider ? { id: w.provider.id, name: w.provider.name } : null,
      providerName: w.providerName ?? w.provider?.name ?? null,
      description: w.description,
      status: w.status,
      costEstimate: n(w.costEstimate),
      costActual: n(w.costActual),
      plannedFor: w.plannedFor,
      completedAt: w.completedAt,
      notes: w.notes,
      createdAt: w.createdAt,
    })),
    inquiries: v.inquiries.map((i) => ({
      id: i.id,
      vehicleId: i.vehicleId,
      contactId: i.contactId,
      contact: i.contact
        ? {
            id: i.contact.id,
            displayName: contactDisplayName(i.contact),
            phone: i.contact.phone,
            mobile: i.contact.mobile,
            email: i.contact.email,
          }
        : null,
      contactName: i.contactName,
      channel: i.channel,
      subject: i.subject,
      summary: i.summary,
      nextFollowUpAt: i.nextFollowUpAt,
      resolvedAt: i.resolvedAt,
      createdAt: i.createdAt,
    })),
    appointments: v.appointments.map((a) => ({
      id: a.id,
      vehicleId: a.vehicleId,
      contactId: a.contactId,
      contact: a.contact
        ? {
            id: a.contact.id,
            displayName: contactDisplayName(a.contact),
            phone: a.contact.phone,
            mobile: a.contact.mobile,
            email: a.contact.email,
          }
        : null,
      type: a.type,
      title: a.title,
      startsAt: a.startsAt,
      endsAt: a.endsAt,
      status: a.status,
      notes: a.notes,
    })),
    generatedDocuments: v.generatedDocuments.map((d) => ({
      id: d.id,
      vehicleId: d.vehicleId,
      documentType: d.documentType,
      title: d.title,
      createdAt: d.createdAt,
    })),
  };
}

async function fileExists(full: string): Promise<boolean> {
  try {
    return (await stat(full)).isFile();
  } catch {
    return false;
  }
}

export async function vehicleRoutes(app: FastifyInstance): Promise<void> {
  app.get("/vehicles", { preHandler: authGuard }, async (req) => {
    const { q, status } = z
      .object({ q: z.string().max(120).optional(), status: z.enum(VEHICLE_STATUSES).optional() })
      .parse(req.query);

    const where = {
      ...(status ? { status } : {}),
      ...(q
        ? {
            OR: [
              { make: { contains: q, mode: "insensitive" as const } },
              { model: { contains: q, mode: "insensitive" as const } },
              { variant: { contains: q, mode: "insensitive" as const } },
              { trimLevel: { contains: q, mode: "insensitive" as const } },
              { chassisNumber: { contains: q, mode: "insensitive" as const } },
              { plates: { contains: q, mode: "insensitive" as const } },
            ],
          }
        : {}),
    };

    const vehicles = await prisma.vehicle.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      include: vehicleListInclude,
    });
    return vehicles.map(serializeVehicleList);
  });

  app.get("/vehicles/:id", { preHandler: authGuard }, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const vehicle = await prisma.vehicle.findUnique({ where: { id }, include: vehicleDetailInclude });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    return serializeVehicleDetail(vehicle);
  });

  app.post("/vehicles", { preHandler: authGuard }, async (req, reply) => {
    const body = vehicleCreateSchema.parse(req.body);
    if (body.chassisNumber) {
      const clash = await prisma.vehicle.findUnique({ where: { chassisNumber: body.chassisNumber } });
      if (clash) return reply.code(409).send({ error: "Stammnummer ist bereits erfasst" });
    }
    const vehicle = await prisma.vehicle.create({
      data: {
        make: body.make.trim(),
        model: body.model.trim(),
        ...(body.status ? { status: body.status } : {}),
        variant: body.variant ?? null,
        trimLevel: body.trimLevel ?? null,
        bodyStyle: body.bodyStyle ?? null,
        doorCount: body.doorCount ?? null,
        chassisNumber: body.chassisNumber ?? null,
        firstRegistration: body.firstRegistration ?? null,
        mileageKm: body.mileageKm ?? null,
        fuel: body.fuel ?? null,
        transmission: body.transmission ?? null,
        color: body.color ?? null,
        plates: body.plates ?? null,
        mfkUntil: body.mfkUntil ?? null,
        hasServiceBook: body.hasServiceBook ?? false,
        targetSalePrice: body.targetSalePrice ?? null,
        description: body.description ?? null,
        equipment: body.equipment ?? [],
        halter: body.halter ?? null,
        leasing: body.leasing ?? false,
        sellability: body.sellability ?? "UNBEKANNT",
        as24Url: body.as24Url ?? null,
      },
    });
    await audit(req.user!.id, "CREATE", "Vehicle", vehicle.id, { title: `${vehicle.make} ${vehicle.model}` });
    return reply.code(201).send({ ...vehicle, targetSalePrice: n(vehicle.targetSalePrice),
      priceSuggestion: n(vehicle.priceSuggestion), priceSuggestionLow: n(vehicle.priceSuggestionLow), priceSuggestionHigh: n(vehicle.priceSuggestionHigh),
    });
  });

  app.put("/vehicles/:id", { preHandler: authGuard }, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const body = vehicleUpdateSchema.parse(req.body);
    const existing = await prisma.vehicle.findUnique({ where: { id }, select: { id: true } });
    if (!existing) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    if (body.chassisNumber) {
      const clash = await prisma.vehicle.findUnique({ where: { chassisNumber: body.chassisNumber } });
      if (clash && clash.id !== id) return reply.code(409).send({ error: "Stammnummer ist bereits erfasst" });
    }

    const data: Record<string, unknown> = {};
    if (body.make !== undefined) data.make = body.make.trim();
    if (body.model !== undefined) data.model = body.model.trim();
    for (const f of ["variant", "trimLevel", "bodyStyle", "doorCount", "chassisNumber", "fuel", "transmission", "color", "plates", "description", "as24Url"] as const) {
      if (body[f] !== undefined) data[f] = body[f] ?? null;
    }
    for (const f of ["firstRegistration", "mfkUntil"] as const) {
      if (body[f] !== undefined) data[f] = body[f] ?? null;
    }
    if (body.mileageKm !== undefined) data.mileageKm = body.mileageKm ?? null;
    if (body.targetSalePrice !== undefined) data.targetSalePrice = body.targetSalePrice ?? null;
    if (body.hasServiceBook !== undefined) data.hasServiceBook = body.hasServiceBook;
    if (body.equipment !== undefined) data.equipment = body.equipment;
    if (body.halter !== undefined) data.halter = body.halter ?? null;
    if (body.leasing !== undefined) data.leasing = body.leasing;
    if (body.sellability !== undefined) data.sellability = body.sellability;
    // Status hier NICHT setzen: er laeuft ausschliesslich ueber /status,
    // damit statusChangedAt (Standtage) sauber mitgefuehrt wird.
    if (body.status !== undefined) {
      return reply.code(400).send({ error: "Status bitte über den Status-Wechsel ändern" });
    }

    const vehicle = await prisma.vehicle.update({ where: { id }, data, include: vehicleDetailInclude });
    await audit(req.user!.id, "UPDATE", "Vehicle", id, { fields: Object.keys(data) });
    return serializeVehicleDetail(vehicle);
  });

  // Statuswechsel der Pipeline (alle Rollen: Alltagsarbeit). statusChangedAt
  // wird neu gesetzt -> Standtage laufen pro Status.
  app.patch("/vehicles/:id/status", { preHandler: authGuard }, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const { status } = z.object({ status: z.enum(VEHICLE_STATUSES) }).parse(req.body);
    const vehicle = await prisma.vehicle.findUnique({ where: { id }, select: { id: true, status: true, statusChangedAt: true } });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    if (vehicle.status === status) {
      return { id, status, statusChangedAt: vehicle.statusChangedAt, daysInStatus: daysInStatus(vehicle.statusChangedAt) };
    }
    const updated = await prisma.vehicle.update({
      where: { id },
      data: { status, statusChangedAt: new Date() },
    });
    await audit(req.user!.id, "STATUS", "Vehicle", id, { from: vehicle.status, to: status });
    return { id: updated.id, status: updated.status, statusChangedAt: updated.statusChangedAt, daysInStatus: 0 };
  });

  app.delete("/vehicles/:id", { preHandler: [authGuard, requireRole("ADMIN")] }, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const vehicle = await prisma.$transaction(async (tx) => {
      const existing = await tx.vehicle.findUnique({
        where: { id },
        select: { sale: { select: { id: true } }, purchase: { select: { status: true, _count: { select: { payments: true } } } } },
      });
      if (!existing) return null;
      if (existing.sale || existing.purchase?.status === "ABGESCHLOSSEN" || existing.purchase?._count.payments) return false;
      return tx.vehicle.delete({ where: { id }, include: { photos: true, documents: true } });
    }, { isolationLevel: "Serializable" });
    if (vehicle === null) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    if (vehicle === false) return reply.code(409).send({ error: "Fahrzeuge mit abgeschlossenen Ankäufen, Zahlungen oder Verkaufsvorgängen bleiben im Archiv." });
    await Promise.allSettled([
      ...vehicle.photos.filter((photo) => isSafeFilename(photo.filename)).map((photo) => unlink(path.join(PHOTOS_DIR, photo.filename))),
      ...vehicle.documents.filter((doc) => isSafeFilename(doc.filename)).map((doc) => unlink(path.join(DOCS_DIR, doc.filename))),
    ]);
    await audit(req.user!.id, "DELETE", "Vehicle", id, { title: `${vehicle.make} ${vehicle.model}` });
    return { ok: true };
  });

  // ── Fotos ────────────────────────────────────────────────────────────────

  app.post("/vehicles/:id/photos", { preHandler: authGuard }, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const vehicle = await prisma.vehicle.findUnique({ where: { id }, select: { id: true } });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    const file = await req.file({ limits: { fileSize: MAX_FILE_BYTES } });
    if (!file) return reply.code(400).send({ error: "Keine Bilddatei erhalten" });
    const buffer = await file.toBuffer();
    const photo = await withUploadCleanup(async (track) => {
      const filename = track(PHOTOS_DIR, await saveUpload(PHOTOS_DIR, buffer, file.mimetype));
      return prisma.$transaction(async (tx) => {
        const max = await tx.vehiclePhoto.aggregate({ where: { vehicleId: id }, _max: { sortOrder: true } });
        return tx.vehiclePhoto.create({
          data: { vehicleId: id, filename, originalName: sanitizeOriginalName(file.filename), sortOrder: (max._max.sortOrder ?? -1) + 1 },
        });
      }, { isolationLevel: "Serializable" });
    });
    await audit(req.user!.id, "UPLOAD", "VehiclePhoto", photo.id, { vehicleId: id });
    return reply.code(201).send(photo);
  });

  app.put("/vehicles/:id/photos/order", { preHandler: authGuard }, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const { ids } = z.object({ ids: z.array(z.string().min(1)).min(1).max(200).refine((list) => new Set(list).size === list.length) }).parse(req.body);
    const changed = await prisma.$transaction(async (tx) => {
      const existing = await tx.vehiclePhoto.findMany({ where: { vehicleId: id }, select: { id: true } });
      const included = new Set(ids);
      if (existing.length !== ids.length || existing.some((photo) => !included.has(photo.id))) return false;
      await Promise.all(ids.map((photoId, index) =>
        tx.vehiclePhoto.update({ where: { id: photoId, vehicleId: id }, data: { sortOrder: index } }),
      ));
      return true;
    }, { isolationLevel: "Serializable" });
    if (!changed) return reply.code(409).send({ error: "Die Fotos haben sich geändert. Bitte lade das Fahrzeug neu." });
    await audit(req.user!.id, "REORDER", "VehiclePhoto", id);
    return { ok: true };
  });

  app.delete("/vehicles/:id/photos/:photoId", { preHandler: authGuard }, async (req, reply) => {
    const { id, photoId } = z.object({ id: z.string().min(1), photoId: z.string().min(1) }).parse(req.params);
    const photo = await prisma.vehiclePhoto.findFirst({ where: { id: photoId, vehicleId: id } });
    if (!photo) return reply.code(404).send({ error: "Foto nicht gefunden" });
    await prisma.vehiclePhoto.delete({ where: { id: photo.id } });
    await unlink(path.join(PHOTOS_DIR, photo.filename)).catch(() => undefined);
    await audit(req.user!.id, "DELETE", "VehiclePhoto", photo.id, { vehicleId: id });
    return { ok: true };
  });

  // ── Verwaltungs-Dokumente (privat, nur über authentifizierte Route) ─────

  app.post("/vehicles/:id/documents", { preHandler: authGuard }, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const vehicle = await prisma.vehicle.findUnique({ where: { id }, select: { id: true } });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });

    let kind: string = "SONSTIGES";
    // Wichtig: Datei-Parts IMMER sofort in der Schleife einlesen (toBuffer),
    // sonst hält Busboy den Stream an und der Upload hängt bei Dateien
    // grösser ~1 MB endlos (Deadlock zwischen Client und Server).
    let upload: { buffer: Buffer; mimetype: string; filename: string } | null = null;
    for await (const part of req.parts({ limits: { files: 1, fields: 4 } })) {
      if (part.type === "file") {
        upload = { buffer: await part.toBuffer(), mimetype: part.mimetype, filename: part.filename ?? "datei" };
      } else if (part.fieldname === "kind") {
        kind = String(part.value);
      }
    }
    if (!upload) return reply.code(400).send({ error: "Keine Datei erhalten" });
    const docKind = z.enum(DOCUMENT_KINDS).parse(kind);
    const file = upload;
    const doc = await withUploadCleanup(async (track) => {
      const filename = track(DOCS_DIR, await saveUpload(DOCS_DIR, file.buffer, file.mimetype));
      return prisma.vehicleDocument.create({
        data: { vehicleId: id, kind: docKind, filename, originalName: sanitizeOriginalName(file.filename) },
      });
    });
    await audit(req.user!.id, "UPLOAD", "VehicleDocument", doc.id, { vehicleId: id, kind: doc.kind });
    return reply.code(201).send(doc);
  });

  app.get("/vehicles/:id/documents/:docId", { preHandler: authGuard }, async (req, reply) => {
    const { id, docId } = z.object({ id: z.string().min(1), docId: z.string().min(1) }).parse(req.params);
    const { inline } = z.object({ inline: z.stringbool().default(false) }).parse(req.query);
    const doc = await prisma.vehicleDocument.findFirst({ where: { id: docId, vehicleId: id } });
    if (!doc) return reply.code(404).send({ error: "Dokument nicht gefunden" });
    const full = path.join(DOCS_DIR, doc.filename);
    if (!isSafeFilename(doc.filename) || !(await fileExists(full))) {
      return reply.code(404).send({ error: "Datei nicht gefunden" });
    }
    reply.header("Content-Type", mimeForFilename(doc.filename) ?? "application/octet-stream");
    const name = doc.originalName ?? doc.filename;
    // inline=true: Browser zeigt PDF/Bild direkt an (Ansehen); sonst Download.
    reply.header(
      "Content-Disposition",
      `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
    );
    return reply.send(createReadStream(full));
  });

  app.delete("/vehicles/:id/documents/:docId", { preHandler: authGuard }, async (req, reply) => {
    const { id, docId } = z.object({ id: z.string().min(1), docId: z.string().min(1) }).parse(req.params);
    const doc = await prisma.vehicleDocument.findFirst({ where: { id: docId, vehicleId: id } });
    if (!doc) return reply.code(404).send({ error: "Dokument nicht gefunden" });
    await prisma.vehicleDocument.delete({ where: { id: doc.id } });
    await unlink(path.join(DOCS_DIR, doc.filename)).catch(() => undefined);
    await audit(req.user!.id, "DELETE", "VehicleDocument", doc.id, { vehicleId: id });
    return { ok: true };
  });
}
