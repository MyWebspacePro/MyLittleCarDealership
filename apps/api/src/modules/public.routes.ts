import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { sendMail } from "../lib/mailer.js";
import { vehicleModelSchema, vehicleSpecsSchema } from "../lib/vehicle-fields.js";
import { LEADS_DOCS_DIR, LEADS_PHOTOS_DIR, isPhotoMime, saveUpload, sanitizeOriginalName, UploadError, withUploadCleanup } from "../lib/uploads.js";

// Öffentliche Seite (Phase F): Fahrzeugbörse (Verkaufsfahrzeuge ohne
// Business-Daten) und das Ankaufsformular (Erstkontakt → PurchaseLead).
// Bewusst ohne authGuard; Missbrauchsschutz über Honeypot-Feld und
// einfaches IP-Rate-Limit (in-memory, genügt für einen kleinen Betrieb).

const MAX_LEAD_UPLOAD_BYTES = 19 * 1024 * 1024;

export async function publicRoutes(app: FastifyInstance): Promise<void> {
  app.get("/public/vehicle-makes", async () => {
    const settings = await prisma.setting.findUnique({ where: { id: 1 }, select: { vehicleMakes: true } });
    return settings?.vehicleMakes ?? [];
  });
  app.get("/public/company", async () => {
    return prisma.setting.findUnique({
      where: { id: 1 },
      select: { companyName: true, addressLine: true, zip: true, city: true, phone: true, email: true, vatNumber: true },
    });
  });
  // ── Fahrzeugbörse: Verkaufsfahrzeuge, anonymisiert ────────────────────────

  app.get("/public/board", async () => {
    const vehicles = await prisma.vehicle.findMany({
      where: { status: { in: ["VERKAUF", "AUFBEREITUNG"] } },
      orderBy: { updatedAt: "desc" },
      include: {
        photos: { orderBy: [{ sortOrder: "asc" as const }, { createdAt: "asc" as const }], take: 1 },
        purchaseLead: { select: { message: true } },
      },
    });
    // Kein Profit, kein Ankaufspreis, keine internen Notizen — nur das,
    // was ein Inserat braucht. VERKAUF zuerst (bereits aufbereitet).
    return vehicles
      .sort((a, b) => (a.status === "VERKAUF" ? -1 : 0) - (b.status === "VERKAUF" ? -1 : 0))
      .map((v) => ({
        id: v.id,
        title: `${v.make} ${v.model}${v.variant ? ` ${v.variant}` : ""}`,
        firstRegistration: v.firstRegistration,
        mileageKm: v.mileageKm,
        fuel: v.fuel,
        transmission: v.transmission,
        color: v.color,
        price: v.targetSalePrice == null ? null : Number(v.targetSalePrice),
        description: v.description === v.purchaseLead?.message ? null : v.description,
        equipment: v.equipment,
        coverPhoto: v.photos[0]?.filename ?? null,
        status: v.status,
      }));
  });

  // ── Ankaufsformular (Erstkontakt) ────────────────────────────────────────

  const leadSchema = z.object({
    ...vehicleSpecsSchema,
    sellerName: z.string().trim().min(2).max(120),
    sellerPhone: z.string().trim().min(6).max(50),
    sellerEmail: z.string().trim().max(200).pipe(z.email().or(z.literal(""))).optional(),
    make: z.string().trim().min(1).max(60),
    model: vehicleModelSchema,
    variant: z.string().trim().max(120).optional(),
    mileageKm: z.coerce.number().int().min(0).max(2_000_000).optional(),
    year: z.coerce.number().int().min(1950).max(new Date().getFullYear() + 1).optional(),
    askingPrice: z.coerce.number().min(0).max(5_000_000).optional(),
    message: z.string().trim().max(4000).optional(),
    consent: z.literal(true), // nDSG-Einwilligung zwingend
    honeypot: z.string().max(0).optional().default(""), // muss leer bleiben
  });

  app.post("/public/leads", { config: { rateLimit: { max: 5, timeWindow: "1 hour" } } }, async (req, reply) => {
    const parts = req.parts({ limits: { files: 9, fields: 14, fieldSize: 16 * 1024, parts: 24 } });
    const fields: Record<string, string> = Object.create(null);
    const photos: { buffer: Buffer; mimetype: string; filename: string }[] = [];
    let ausweis: { buffer: Buffer; mimetype: string; filename: string } | null = null;
    let bytes = 0;
    for await (const part of parts) {
      if (part.type === "file") {
        const buffer = await part.toBuffer();
        bytes += buffer.length;
        if (bytes > MAX_LEAD_UPLOAD_BYTES) return reply.code(413).send({ error: "Dateien sind zusammen zu gross (max. 19 MB)." });
        const file = { buffer, mimetype: part.mimetype, filename: part.filename };
        if (part.fieldname === "photos" && photos.length < 8) photos.push(file);
        else if (part.fieldname === "fahrzeugausweis" && !ausweis) ausweis = file;
        else throw new UploadError("Höchstens acht Fotos und ein Fahrzeugausweis sind erlaubt.");
      } else {
        if (part.valueTruncated) throw new UploadError("Ein Eingabefeld ist zu lang.");
        fields[part.fieldname] = String(part.value ?? "");
      }
    }

    let body;
    try {
      body = leadSchema.parse({
        ...fields,
        consent: fields.consent === "true",
        honeypot: fields.company ?? "",
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return reply.code(400).send({ error: "Bitte prüfe die Eingaben.", details: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`) });
      }
      throw err;
    }

    const lead = await withUploadCleanup(async (track) => {
      const files = [];
      for (const photo of photos) {
        const filename = track(LEADS_PHOTOS_DIR, await saveUpload(LEADS_PHOTOS_DIR, photo.buffer, photo.mimetype));
        files.push({ kind: "FOTO" as const, filename, originalName: sanitizeOriginalName(photo.filename) });
      }
      if (ausweis) {
        if (ausweis.mimetype !== "application/pdf" && !isPhotoMime(ausweis.mimetype)) {
          throw new UploadError("Bitte einen Fahrzeugausweis als Foto oder PDF auswählen.");
        }
        const filename = track(LEADS_DOCS_DIR, await saveUpload(LEADS_DOCS_DIR, ausweis.buffer, ausweis.mimetype));
        files.push({ kind: "FAHRZEUGAUSWEIS" as const, filename, originalName: sanitizeOriginalName(ausweis.filename) });
      }
      return prisma.purchaseLead.create({ data: {
        status: "NEU",
        channel: "WEBFORM",
        sellerName: body.sellerName,
        sellerPhone: body.sellerPhone,
        sellerEmail: body.sellerEmail || null,
        make: body.make,
        model: body.model,
        variant: body.variant || null,
        trimLevel: body.trimLevel,
        bodyStyle: body.bodyStyle,
        doorCount: body.doorCount,
        mileageKm: body.mileageKm ?? null,
        year: body.year ?? null,
        askingPrice: body.askingPrice ?? null,
        message: body.message || null,
        files: { create: files },
      } });
    });

    // Lead-Benachrichtigung an den Betrieb (SMTP konfiguriert? sonst still skippen —
    // die Anfrage ist trotzdem sicher im Posteingang).
    void (async () => {
      const settings = await prisma.setting.findUnique({ where: { id: 1 } });
      if (settings?.email) {
        await sendMail(
          settings.email,
          `Neue Ankaufsanfrage: ${body.make} ${body.model} (${body.sellerName})`,
          [
            `Name: ${body.sellerName}`,
            `Telefon: ${body.sellerPhone}`,
            body.sellerEmail ? `E-Mail: ${body.sellerEmail}` : "",
            `Fahrzeug: ${body.make} ${body.model}${body.variant ? ` ${body.variant}` : ""}`,
            body.trimLevel ? `Ausstattungslinie: ${body.trimLevel}` : "",
            body.year ? `Jahrgang: ${body.year}` : "",
            body.mileageKm ? `Kilometer: ${body.mileageKm.toLocaleString("de-CH")} km` : "",
            body.askingPrice ? `Preisvorstellung: ${body.askingPrice.toLocaleString("de-CH")} CHF` : "",
            "",
            body.message || "(keine Notiz)",
            "",
            `Im System prüfen: Posteingang → Lead ${lead.id}`,
          ]
            .filter(Boolean)
            .join("\n"),
        );
      }
    })().catch(() => {
      req.log.warn("Lead-Benachrichtigung konnte nicht gesendet werden (SMTP?)");
    });

    return reply.code(201).send({ ok: true, id: lead.id });
  });
}
