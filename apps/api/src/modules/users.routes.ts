import type { FastifyInstance } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import type { Role } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { audit } from "../lib/audit.js";
import { authGuard, requireRole } from "../plugins/auth.js";
import { passwordSchema } from "./auth.routes.js";

const roleSchema = z.enum(["ADMIN", "SALES", "FINANCE"]);
const publicUser = {
  id: true,
  email: true,
  name: true,
  jobTitle: true,
  role: true,
  active: true,
  createdAt: true,
} as const;

const createSchema = z.object({
  email: z.string().email(),
  name: z.string().trim().min(1).max(120),
  password: passwordSchema,
  role: roleSchema.default("SALES"),
  jobTitle: z.string().max(120).optional(),
});

const updateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  email: z.string().email().optional(),
  role: roleSchema.optional(),
  jobTitle: z.string().max(120).nullable().optional(),
  active: z.boolean().optional(),
  password: passwordSchema.optional(),
});

export async function userRoutes(app: FastifyInstance): Promise<void> {
  // Team-Liste: fuer alle eingeloggten Benutzer sichtbar (Dashboard, Zuweisungen).
  // Schreibende Operationen sind strikt ADMIN.
  app.get("/users", { preHandler: authGuard }, async () => {
    return prisma.user.findMany({ orderBy: { name: "asc" }, select: publicUser });
  });

  app.post("/users", { preHandler: [authGuard, requireRole("ADMIN")] }, async (req, reply) => {
    const body = createSchema.parse(req.body);
    const email = body.email.toLowerCase();
    if (await prisma.user.findUnique({ where: { email } })) {
      return reply.code(409).send({ error: "E-Mail ist bereits vergeben" });
    }
    const user = await prisma.user.create({
      data: {
        email,
        name: body.name,
        passwordHash: await bcrypt.hash(body.password, 10),
        role: body.role,
        jobTitle: body.jobTitle || null,
      },
      select: publicUser,
    });
    await audit(req.user!.id, "CREATE", "User", user.id, { email });
    return reply.code(201).send(user);
  });

  app.put("/users/:id", { preHandler: [authGuard, requireRole("ADMIN")] }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    const body = updateSchema.parse(req.body);
    if (body.active === false && id === req.user!.id) {
      return reply.code(400).send({ error: "Das eigene Konto kann nicht deaktiviert werden" });
    }

    if (body.email) {
      const email = body.email.toLowerCase();
      const clash = await prisma.user.findUnique({ where: { email } });
      if (clash && clash.id !== id) {
        return reply.code(409).send({ error: "E-Mail ist bereits vergeben" });
      }
    }

    const data: {
      name?: string;
      email?: string;
      role?: Role;
      jobTitle?: string | null;
      active?: boolean;
      passwordHash?: string;
    } = {};
    if (body.name !== undefined) data.name = body.name;
    if (body.email !== undefined) data.email = body.email.toLowerCase();
    if (body.role !== undefined) data.role = body.role;
    if (body.jobTitle !== undefined) data.jobTitle = body.jobTitle || null;
    if (body.active !== undefined) data.active = body.active;
    if (body.password) data.passwordHash = await bcrypt.hash(body.password, 10);

    const user = await prisma.$transaction(async (tx) => {
      const target = await tx.user.findUnique({ where: { id }, select: { active: true, role: true } });
      if (!target) return null;
      const losesAdmin = target.active && target.role === "ADMIN" && (body.active === false || (body.role && body.role !== "ADMIN"));
      if (losesAdmin && await tx.user.count({ where: { role: "ADMIN", active: true } }) <= 1) return false;
      const updated = await tx.user.update({ where: { id }, data, select: publicUser });
      if (body.active === false || body.password) {
        await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
      }
      return updated;
    }, { isolationLevel: "Serializable" });
    if (user === null) return reply.code(404).send({ error: "Benutzer nicht gefunden" });
    if (user === false) return reply.code(400).send({ error: "Der letzte aktive Administrator muss erhalten bleiben" });
    await audit(req.user!.id, "UPDATE", "User", id, { fields: Object.keys(data) });
    return user;
  });

  app.delete("/users/:id", { preHandler: [authGuard, requireRole("ADMIN")] }, async (req, reply) => {
    const { id } = z.object({ id: z.string().min(1) }).parse(req.params);
    if (id === req.user!.id) {
      return reply.code(400).send({ error: "Das eigene Konto kann nicht deaktiviert werden" });
    }
    const deactivated = await prisma.$transaction(async (tx) => {
      const target = await tx.user.findUnique({ where: { id }, select: { active: true, role: true } });
      if (!target) return null;
      if (target.active && target.role === "ADMIN" && await tx.user.count({ where: { role: "ADMIN", active: true } }) <= 1) return false;
      await tx.user.update({ where: { id }, data: { active: false } });
      await tx.session.updateMany({ where: { userId: id, revokedAt: null }, data: { revokedAt: new Date() } });
      return true;
    }, { isolationLevel: "Serializable" });
    if (deactivated === null) return reply.code(404).send({ error: "Benutzer nicht gefunden" });
    if (!deactivated) return reply.code(400).send({ error: "Der letzte aktive Administrator kann nicht deaktiviert werden" });
    await audit(req.user!.id, "DEACTIVATE", "User", id);
    return { ok: true };
  });
}
