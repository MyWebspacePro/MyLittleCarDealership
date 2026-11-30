import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { audit } from "../lib/audit.js";
import { authGuard } from "../plugins/auth.js";
import { env } from "../env.js";
import { aiConfigured } from "../lib/ai.js";
import { suggestPrice, type PriceCompInput } from "../lib/pricecheck.js";

// Preis-Check (Phase 2): Die API verwaltet eine Queue. Ein Host-Worker
// (browser4/AutoScout24, läuft auf dem VPS-Host) holt offene Fahrzeuge ab,
// ruft Vergleichsangebote ab und schickt sie zurück. Die API macht dann die
// KI-Analyse und speichert den Preisvorschlag. Interne Endpunkte sind durch
// einen gemeinsamen Service-Token (PRICECHECK_TOKEN) geschützt.

function requireServiceToken(req: FastifyRequest, reply: FastifyReply): boolean {
  const token = req.headers["x-service-token"];
  if (!env.PRICECHECK_TOKEN || token !== env.PRICECHECK_TOKEN) {
    reply.code(401).send({ error: "Ungültiger Service-Token." });
    return false;
  }
  return true;
}

const CompInput = z.object({
  title: z.string().min(1).max(300),
  price: z.number().nonnegative(),
  year: z.number().int().min(1950).max(2100).nullable().optional(),
  mileageKm: z.number().int().nonnegative().nullable().optional(),
  color: z.string().max(60).nullable().optional(),
  equipment: z.array(z.string().max(80)).default([]),
  listingAgeDays: z.number().int().nonnegative().nullable().optional(),
  url: z.string().max(400).nullable().optional(),
});

export async function priceCheckRoutes(app: FastifyInstance): Promise<void> {
  // Händler stösst den Check an ( Fahrzeug in die Queue ).
  app.post("/vehicles/:id/price-check", { preHandler: authGuard }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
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
        url: c.url,
      })),
    };
  });

  // ── Intern (Host-Worker via Service-Token) ───────────────────────────────

  // Worker: offene Fahrzeuge abholen.
  app.get("/internal/price-check/queue", async (req, reply) => {
    if (!requireServiceToken(req, reply)) return;
    const vehicles = await prisma.vehicle.findMany({
      where: { priceCheckStatus: "OFFEN" },
      select: {
        id: true,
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
        halter: true,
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
        comps: z.array(CompInput).max(60).default([]),
        error: z.string().max(500).nullable().optional(),
      })
      .parse(req.body ?? {});
    const vehicle = await prisma.vehicle.findUnique({ where: { id: body.vehicleId } });
    if (!vehicle) return reply.code(404).send({ error: "Fahrzeug nicht gefunden" });

    // Mark as running → speichere Comps (ersetzen).
    await prisma.vehicle.update({ where: { id: body.vehicleId }, data: { priceCheckStatus: "LAEUFT" } });
    await prisma.priceComp.deleteMany({ where: { vehicleId: body.vehicleId } });
    if (body.comps.length) {
      await prisma.priceComp.createMany({
        data: body.comps.map((c) => ({
          vehicleId: body.vehicleId,
          source: "autoscout24",
          title: c.title,
          price: c.price,
          year: c.year ?? null,
          mileageKm: c.mileageKm ?? null,
          color: c.color ?? null,
          equipment: c.equipment,
          listingAgeDays: c.listingAgeDays ?? null,
          url: c.url ?? null,
        })),
      });
    }

    if (body.error) {
      await prisma.vehicle.update({ where: { id: body.vehicleId }, data: { priceCheckStatus: "FEHLER", priceRationale: body.error } });
      return { ok: true, status: "FEHLER" };
    }
    if (!aiConfigured()) {
      await prisma.vehicle.update({
        where: { id: body.vehicleId },
        data: { priceCheckStatus: "FERTIG", priceRationale: "KI ist nicht konfiguriert — Vergleichsdaten wurden gespeichert." },
      });
      return { ok: true, status: "FERTIG", aiConfigured: false };
    }

    try {
      const suggestion = await suggestPrice(
        {
          make: vehicle.make,
          model: vehicle.model,
          variant: vehicle.variant,
          firstRegistration: vehicle.firstRegistration,
          mileageKm: vehicle.mileageKm,
          color: vehicle.color,
          fuel: vehicle.fuel,
          transmission: vehicle.transmission,
          equipment: vehicle.equipment,
          sellability: vehicle.sellability,
          halter: vehicle.halter,
          leasing: vehicle.leasing,
        },
        body.comps as PriceCompInput[],
      );
      await prisma.vehicle.update({
        where: { id: body.vehicleId },
        data: {
          priceCheckStatus: "FERTIG",
          priceSuggestion: suggestion.suggestion,
          priceSuggestionLow: suggestion.low,
          priceSuggestionHigh: suggestion.high,
          priceRationale: suggestion.rationale,
          priceCheckedAt: new Date(),
        },
      });
      await audit(null, "PRICECHECK_DONE", "Vehicle", body.vehicleId, { suggestion: suggestion.suggestion, demand: suggestion.demand });
      return { ok: true, status: "FERTIG", suggestion };
    } catch (err) {
      await prisma.vehicle.update({
        where: { id: body.vehicleId },
        data: { priceCheckStatus: "FEHLER", priceRationale: (err as Error).message.slice(0, 500) },
      });
      return reply.code(502).send({ error: "KI-Analyse fehlgeschlagen." });
    }
  });
}