import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { audit } from "../lib/audit.js";
import { authGuard } from "../plugins/auth.js";
import { env } from "../env.js";
import { aiConfigured } from "../lib/ai.js";
import { suggestPrice } from "../lib/pricecheck.js";
import { httpUrl, safeHttpUrl } from "../lib/urls.js";

// Preis-Check (Phase 2): Die API verwaltet eine Queue. Ein Host-Worker
// (browser4/AutoScout24, läuft auf dem VPS-Host) holt offene Fahrzeuge ab,
// ruft Vergleichsangebote ab und schickt sie zurück. Die API macht dann die
// KI-Analyse und speichert den Preisvorschlag. Interne Endpunkte sind durch
// einen gemeinsamen Service-Token (PRICECHECK_TOKEN) geschützt.

function requireServiceToken(req: FastifyRequest, reply: FastifyReply): boolean {
  const token = req.headers["x-service-token"];
  const expected = Buffer.from(env.PRICECHECK_TOKEN);
  const supplied = typeof token === "string" ? Buffer.from(token) : Buffer.alloc(0);
  if (!expected.length || supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) {
    reply.code(401).send({ error: "Ungültiger Service-Token." });
    return false;
  }
  return true;
}

const CompInput = z.object({
  title: z.string().min(1).max(300),
  price: z.number().nonnegative().max(10_000_000),
  year: z.number().int().min(1950).max(2100).nullable().optional(),
  mileageKm: z.number().int().nonnegative().nullable().optional(),
  color: z.string().max(60).nullable().optional(),
  equipment: z.array(z.string().max(80)).max(80).default([]),
  listingAgeDays: z.number().int().nonnegative().nullable().optional(),
  url: z.string().max(400).pipe(httpUrl).nullable().optional(),
});

export async function priceCheckRoutes(app: FastifyInstance): Promise<void> {
  // Händler stösst den Check an ( Fahrzeug in die Queue ).
  app.post("/vehicles/:id/price-check", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    if (!env.PRICECHECK_TOKEN) return reply.code(503).send({ error: "Der Preis-Check-Worker ist nicht konfiguriert." });
    const vehicle = await prisma.vehicle.findUnique({ where: { id }, select: { id: true } });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    await prisma.vehicle.update({ where: { id }, data: { priceCheckStatus: "OFFEN" } });
    await audit(req.user!.id, "PRICECHECK_QUEUE", "Vehicle", id);
    return { ok: true, status: "OFFEN", workerConfigured: Boolean(env.PRICECHECK_TOKEN) };
  });

  // Status + Vorschlag + Vergleichsdaten.
  app.get("/vehicles/:id/price-check", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const vehicle = await prisma.vehicle.findUnique({
      where: { id },
      include: { priceComps: { orderBy: { createdAt: "desc" }, take: 50 } },
    });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    return {
      status: vehicle.priceCheckStatus,
      suggestion: vehicle.priceSuggestion != null ? Number(vehicle.priceSuggestion) : null,
      low: vehicle.priceSuggestionLow != null ? Number(vehicle.priceSuggestionLow) : null,
      high: vehicle.priceSuggestionHigh != null ? Number(vehicle.priceSuggestionHigh) : null,
      rationale: vehicle.priceRationale,
      checkedAt: vehicle.priceCheckedAt,
      comps: vehicle.priceComps.map((c) => ({
        id: c.id,
        title: c.title,
        price: Number(c.price),
        year: c.year,
        mileageKm: c.mileageKm,
        color: c.color,
        listingAgeDays: c.listingAgeDays,
        url: safeHttpUrl(c.url),
      })),
    };
  });

  // ── Intern (Host-Worker via Service-Token) ───────────────────────────────

  // Worker: offene Fahrzeuge abholen.
  app.get("/internal/price-check/queue", async (req, reply) => {
    if (!requireServiceToken(req, reply)) return;
    const vehicles = await prisma.vehicle.findMany({
      where: { priceCheckStatus: { in: ["OFFEN", "LAEUFT"] } },
      select: {
        id: true,
        updatedAt: true,
        make: true,
        model: true,
        variant: true,
        firstRegistration: true,
        mileageKm: true,
        color: true,
        fuel: true,
        transmission: true,
        equipment: true,
        sellability: true,
        leasing: true,
      },
      orderBy: { updatedAt: "asc" },
      take: 20,
    });
    return { vehicles, aiConfigured: aiConfigured(), intervalMinutes: env.PRICECHECK_INTERVAL_MINUTES };
  });

  // Worker: Ergebnis (Vergleichsdaten) zurückschicken → KI-Analyse.
  app.post("/internal/price-check/result", async (req, reply) => {
    if (!requireServiceToken(req, reply)) return;
    const body = z
      .object({
        vehicleId: z.string().min(1),
        queuedVersion: z.iso.datetime().optional(),
        comps: z.array(CompInput).max(60).default([]),
        error: z.string().max(500).nullable().optional(),
      })
      .parse(req.body ?? {});
    const vehicle = await prisma.vehicle.findUnique({ where: { id: body.vehicleId } });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });
    if (body.queuedVersion && body.queuedVersion !== vehicle.updatedAt.toISOString()) {
      return reply.code(409).send({ error: "Die Fahrzeugdaten haben sich geändert. Bitte Queue erneut abrufen." });
    }

    if (vehicle.priceCheckStatus !== "OFFEN" && vehicle.priceCheckStatus !== "LAEUFT") {
      return reply.code(409).send({ error: "Für dieses Fahrzeug läuft kein Preis-Check." });
    }

    const aiEnabled = aiConfigured();
    let failure = body.error || (body.comps.length ? null : "Keine Vergleichsangebote gefunden.");
    let suggestion: Awaited<ReturnType<typeof suggestPrice>> | null = null;
    if (!failure && aiEnabled) {
      try {
        suggestion = await suggestPrice(vehicle, body.comps.map((c) => ({
          ...c, year: c.year ?? null, mileageKm: c.mileageKm ?? null, color: c.color ?? null,
          listingAgeDays: c.listingAgeDays ?? null,
        })));
      } catch {
        failure = "KI-Analyse fehlgeschlagen.";
      }
    }
    const status = failure ? "FEHLER" : "FERTIG";
    const saved = await prisma.$transaction(async (tx) => {
      const result = await tx.vehicle.updateMany({
        where: { id: body.vehicleId, updatedAt: vehicle.updatedAt, priceCheckStatus: vehicle.priceCheckStatus },
        data: {
          priceCheckStatus: status,
          priceCheckedAt: new Date(),
          priceRationale: failure ?? suggestion?.rationale ?? "KI ist nicht konfiguriert. Die Vergleichsdaten wurden gespeichert.",
          priceSuggestion: suggestion?.suggestion ?? null,
          priceSuggestionLow: suggestion?.low ?? null,
          priceSuggestionHigh: suggestion?.high ?? null,
        },
      });
      if (!result.count) return false;
      await tx.priceComp.deleteMany({ where: { vehicleId: body.vehicleId } });
      if (body.comps.length) await tx.priceComp.createMany({
        data: body.comps.map((c) => ({ ...c, vehicleId: body.vehicleId, source: "autoscout24" })),
      });
      return true;
    });
    if (!saved) return reply.code(409).send({ error: "Der Preis-Check wurde zwischenzeitlich geändert. Bitte Queue erneut abrufen." });
    await audit(null, "PRICECHECK_DONE", "Vehicle", body.vehicleId, { status, suggestion: suggestion?.suggestion });
    return { ok: true, status, suggestion, aiConfigured: aiEnabled };
  });
}
