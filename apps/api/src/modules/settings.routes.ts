import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Setting } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { audit } from "../lib/audit.js";
import { authGuard, requireRole } from "../plugins/auth.js";
import { isQrIban } from "../lib/qrr.js";
import { httpUrl, safeHttpUrl } from "../lib/urls.js";

const settingSchema = z.object({
  companyName: z.string().trim().min(1, "Firmenname fehlt").max(120),
  addressLine: z.string().max(200).default(""),
  zip: z.string().max(20).default(""),
  city: z.string().max(100).default(""),
  phone: z.string().max(50).default(""),
  email: z.string().trim().max(200).pipe(z.email().or(z.literal(""))).default(""),
  website: z.string().max(200).default(""),
  vatNumber: z.string().max(50).default(""),
  vatRateStandard: z.coerce.number().min(0).max(100),
  vatRateReduced: z.coerce.number().min(0).max(100),
  iban: z.string().max(50).default(""),
  bankName: z.string().max(100).default(""),
  paymentDays: z.coerce.number().int().min(0).max(365).default(30),
  // QR-Rechnung (SIX), AS24-Händlerportal, Gewährleistungs-Text und
  // Standard-Zielgewinn (Ankaufsempfehlung).
  qrIban: z.string().max(34).transform((value) => value.replace(/\s/g, "").toUpperCase())
    .refine((value) => !value || isQrIban(value), "Ungültige Schweizer QR-IBAN").default(""),
  as24PortalUrl: z.string().max(300).pipe(httpUrl).or(z.literal("")).default(""),
  warrantyText: z.string().max(4000).default(""),
  contractFooterNote: z.string().max(500).default(""),
  targetProfitDefault: z.coerce.number().min(0).max(9_999_999_999.99).default(0),
});

// Decimal aus Prisma als Zahl ausliefern (JSON wuerde sonst Strings erzeugen).
function serialize(s: Setting) {
  return {
    ...s,
    as24PortalUrl: safeHttpUrl(s.as24PortalUrl) ?? "",
    vatRateStandard: Number(s.vatRateStandard),
    vatRateReduced: Number(s.vatRateReduced),
    targetProfitDefault: Number(s.targetProfitDefault),
  };
}

export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  app.get("/settings", { preHandler: authGuard }, async () => {
    const s = await prisma.setting.upsert({ where: { id: 1 }, create: { id: 1, companyName: "Mein Betrieb" }, update: {} });
    return serialize(s);
  });

  app.post("/settings/vehicle-makes", { preHandler: [authGuard, requireRole("ADMIN")] }, async (req) => {
    const { makes } = z.object({
      makes: z.array(z.string().trim().min(1).max(80)).min(1).max(1000),
    }).parse(req.body);
    const result = await prisma.$transaction(async (tx) => {
      const current = await tx.setting.upsert({ where: { id: 1 }, create: { id: 1, companyName: "Mein Betrieb" }, update: {} });
      const names = new Map(current.vehicleMakes.map((make) => [make.toLocaleLowerCase("de-CH"), make]));
      for (const make of makes) {
        const key = make.toLocaleLowerCase("de-CH");
        if (!names.has(key)) names.set(key, make);
      }
      return tx.setting.update({ where: { id: 1 }, data: { vehicleMakes: [...names.values()] } });
    }, { isolationLevel: "Serializable" });
    await audit(req.user!.id, "UPDATE", "Setting", "1", { field: "vehicleMakes", submitted: makes.length });
    return serialize(result);
  });

  app.put("/settings", { preHandler: [authGuard, requireRole("ADMIN")] }, async (req) => {
    const body = settingSchema.parse(req.body);
    const s = await prisma.setting.upsert({
      where: { id: 1 },
      create: { id: 1, ...body },
      update: body,
    });
    await audit(req.user!.id, "UPDATE", "Setting", "1");
    return serialize(s);
  });
}
