import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma, type TransactionClient } from "../lib/prisma.js";
import { audit } from "../lib/audit.js";
import { env } from "../env.js";
import {
  REFRESH_COOKIE,
  authGuard,
  hashToken,
  refreshExpiry,
  signAccessToken,
  signRefreshToken,
  ttlToMs,
  verifyRefreshToken,
} from "../plugins/auth.js";

const loginSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(1024),
});

export const passwordSchema = z.string().min(8, "Passwort: mindestens 8 Zeichen")
  .refine((password) => Buffer.byteLength(password) <= 72, "Passwort: höchstens 72 UTF-8-Bytes");

// Fester bcrypt-Hash (cost 10) fuer den Vergleich bei unbekannten oder inaktiven
// Konten. Verhindert, dass die Antwortzeit verraet, welche E-Mail-Adressen
// existieren (User-Enumeration).
const DUMMY_PASSWORD_HASH = "$2a$10$r2MWaF8cGCRkxo9TIscNnuzXgi0ReIFi2rpb/3icwOfdHXpdIurdS";

/**
 * Refresh-Token als httpOnly-Cookie. httpOnly -> fuer JavaScript (und damit bei
 * XSS) nicht lesbar. SameSite=strict -> wird bei fremden Seiten nicht
 * mitgeschickt, das verhindert CSRF. secure automatisch, sobald TLS vor der App endet.
 */
function setRefreshCookie(reply: FastifyReply, token: string, req: FastifyRequest): void {
  reply.setCookie(REFRESH_COOKIE, token, {
    httpOnly: true,
    secure: env.COOKIE_SECURE || req.protocol === "https",
    sameSite: "strict",
    path: "/api/auth",
    maxAge: Math.floor(ttlToMs(env.REFRESH_TOKEN_TTL) / 1000),
  });
}

function clearRefreshCookie(reply: FastifyReply, req: FastifyRequest): void {
  reply.clearCookie(REFRESH_COOKIE, {
    httpOnly: true,
    secure: env.COOKIE_SECURE || req.protocol === "https",
    sameSite: "strict",
    path: "/api/auth",
  });
}

function meta(req: FastifyRequest): { userAgent: string | null; ip: string } {
  return {
    userAgent: (req.headers["user-agent"] ?? "").slice(0, 255) || null,
    ip: req.ip,
  };
}

/** Neue Session + passenden Refresh-Token erzeugen und in der DB ablegen. */
async function createSession(tx: TransactionClient, userId: string, req: FastifyRequest): Promise<{ sid: string; token: string }> {
  const sid = crypto.randomUUID();
  const token = signRefreshToken(sid);
  const { userAgent, ip } = meta(req);
  await tx.session.create({
    data: { id: sid, userId, tokenHash: hashToken(token), userAgent, ip, expiresAt: refreshExpiry() },
  });
  return { sid, token };
}

/** Alle noch offenen Sessions eines Users sperren (Notfall bei Diebstahl-Verdacht). */
async function revokeAllSessions(userId: string): Promise<number> {
  const r = await prisma.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  return r.count;
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // Brute-Force-Bremse: 5 Fehlversuche pro Minute und E-Mail, dann 429.
  // Key = E-Mail statt IP: die ist nicht faelschbar (X-Forwarded-For-Spoofing
  // wuerde sonst das Limit aushebeln). Kein Treffer -> IP als Fallback.
  const loginRateLimit = {
    max: 5,
    timeWindow: "1 minute",
    keyGenerator: (req: { body?: unknown; ip: string }) => {
      const email = (req.body as { email?: unknown } | undefined)?.email;
      return typeof email === "string" && email.length <= 254 ? email.trim().toLowerCase() : req.ip;
    },
  };

  const loginIpLimit = app.createRateLimit({ max: 40, timeWindow: "1 minute" });
  app.post("/login", { config: { rateLimit: loginRateLimit } }, async (req, reply) => {
    const limit = await loginIpLimit(req);
    if (!limit.isAllowed && limit.isExceeded) {
      return reply.code(429).send({ error: "Zu viele Anmeldeversuche" });
    }
    const body = loginSchema.parse(req.body);
    const user = await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } });
    // Immer vergleichen — auch bei unbekanntem Konto (Dummy-Hash), damit die
    // Antwortzeit nicht zwischen "gibt es" und "gibt es nicht" unterscheidet.
    const passwordOk = await bcrypt.compare(body.password, user?.passwordHash ?? DUMMY_PASSWORD_HASH);
    if (!user || !user.active || !passwordOk) {
      return reply.code(401).send({ error: "E-Mail oder Passwort falsch" });
    }
    const session = await prisma.$transaction(async (tx) => {
      const stillValid = await tx.user.findFirst({
        where: { id: user.id, active: true, passwordHash: user.passwordHash },
        select: { id: true, email: true, name: true, role: true },
      });
      if (!stillValid) return null;
      return { user: stillValid, ...await createSession(tx, user.id, req) };
    }, { isolationLevel: "Serializable" });
    if (!session) return reply.code(401).send({ error: "E-Mail oder Passwort falsch" });
    const { sid, token, user: tokenUser } = session;
    setRefreshCookie(reply, token, req);
    await audit(user.id, "LOGIN", "User", user.id, undefined, req.ip);
    // Refresh-Token nur im Cookie, nie im JSON.
    return { accessToken: signAccessToken(tokenUser, sid), user: tokenUser };
  });

  app.post("/refresh", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (req, reply) => {
    const token = req.cookies[REFRESH_COOKIE];
    if (!token) return reply.code(401).send({ error: "Keine Sitzung vorhanden" });

    let sid: string;
    try {
      sid = verifyRefreshToken(token).sid;
    } catch {
      clearRefreshCookie(reply, req);
      return reply.code(401).send({ error: "Sitzung abgelaufen, bitte neu einloggen" });
    }

    const session = await prisma.session.findUnique({ where: { id: sid } });
    if (!session) {
      clearRefreshCookie(reply, req);
      return reply.code(401).send({ error: "Sitzung abgelaufen, bitte neu einloggen" });
    }

    const now = new Date();
    if (session.revokedAt || session.expiresAt <= now) {
      clearRefreshCookie(reply, req);
      return reply.code(401).send({ error: "Sitzung abgelaufen, bitte neu einloggen" });
    }

    const tokenHash = hashToken(token);
    if (session.tokenHash !== tokenHash) {
      // Parallel eingetroffene Refreshes dürfen das gültige Browser-Cookie nicht löschen.
      if (now.getTime() - session.lastUsedAt.getTime() < 5_000) {
        return reply.code(409).send({ error: "Sitzung wurde gerade erneuert" });
      }
      await revokeAllSessions(session.userId);
      await audit(session.userId, "SESSION_REUSE_DETECTED", "Session", session.id);
      clearRefreshCookie(reply, req);
      return reply.code(401).send({ error: "Sitzung aus Sicherheitsgruenden beendet" });
    }

    const user = await prisma.user.findUnique({ where: { id: session.userId } });
    if (!user || !user.active) {
      clearRefreshCookie(reply, req);
      return reply.code(401).send({ error: "Konto inaktiv" });
    }

    const tokenUser = { id: user.id, email: user.email, name: user.name, role: user.role };
    const nextToken = signRefreshToken(sid);
    const rotated = await prisma.session.updateMany({
      where: { id: sid, tokenHash, revokedAt: null, expiresAt: { gt: now }, user: { active: true } },
      data: { tokenHash: hashToken(nextToken), lastUsedAt: now, expiresAt: refreshExpiry() },
    });
    if (!rotated.count) return reply.code(409).send({ error: "Sitzung wurde gerade erneuert" });
    setRefreshCookie(reply, nextToken, req);
    return { accessToken: signAccessToken(tokenUser, sid), user: tokenUser };
  });

  app.post("/logout", async (req, reply) => {
    const token = req.cookies[REFRESH_COOKIE];
    if (token) {
      let sid: string | undefined;
      try { sid = verifyRefreshToken(token).sid; } catch { /* Cookie trotzdem entfernen. */ }
      if (sid) await prisma.session.updateMany({ where: { id: sid, revokedAt: null }, data: { revokedAt: new Date() } });
    }
    clearRefreshCookie(reply, req);
    return { ok: true };
  });

  app.get("/me", { preHandler: authGuard }, async (req) => {
    const { id, email, name, role } = req.user!;
    return { id, email, name, role };
  });

  app.put("/password", {
    preHandler: authGuard,
    config: { rateLimit: { max: 5, timeWindow: "1 minute", keyGenerator: (req) => req.user?.id ?? req.ip } },
  }, async (req, reply) => {
    const body = z
      .object({
        currentPassword: z.string().min(1).max(1024),
        newPassword: passwordSchema,
      })
      .parse(req.body);
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user || !(await bcrypt.compare(body.currentPassword, user.passwordHash))) {
      return reply.code(400).send({ error: "Aktuelles Passwort ist falsch" });
    }
    const passwordHash = await bcrypt.hash(body.newPassword, 10);
    await prisma.$transaction([
      prisma.user.update({ where: { id: user.id, passwordHash: user.passwordHash }, data: { passwordHash } }),
      prisma.session.updateMany({
        where: { userId: user.id, revokedAt: null, NOT: { id: req.user!.sid } },
        data: { revokedAt: new Date() },
      }),
    ]);
    await audit(user.id, "PASSWORD_CHANGE", "User", user.id);
    return { ok: true };
  });
}
