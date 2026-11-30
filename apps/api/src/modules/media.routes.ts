import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { PHOTOS_DIR, isSafeFilename, isPhotoMime, mimeForFilename } from "../lib/uploads.js";
import { prisma } from "../lib/prisma.js";
import { authGuard } from "../plugins/auth.js";

/**
 * Öffentliche Foto-Auslieferung (ohne Login): ausschliesslich Fahrzeugfotos,
 * die als Marketing-Material ohnehin auf der öffentlichen Fahrzeugbörse
 * erscheinen. Lead-Fotos aus dem Ankaufsformular (Erstkontakt) werden
 * bewusst NICHT öffentlich ausgeliefert — sie laufen nur über die
 * authentifizierte Route GET /leads/:id/files/:fileId.
 * Die Freigabe hängt vom aktuellen Fahrzeugstatus ab.
 */
async function servePhoto(filename: string, reply: import("fastify").FastifyReply, publishedOnly: boolean) {
  const mime = mimeForFilename(filename);
  if (!mime || !isPhotoMime(mime)) return reply.code(404).send({ error: "Foto nicht gefunden" });
  const photo = await prisma.vehiclePhoto.findUnique({
    where: { filename, ...(publishedOnly ? { vehicle: { status: { in: ["VERKAUF", "AUFBEREITUNG"] } } } : {}) },
    select: { id: true },
  });
  if (!photo) return reply.code(404).send({ error: "Foto nicht gefunden" });
  const full = path.join(PHOTOS_DIR, filename);
  try {
    if (!(await stat(full)).isFile()) throw new Error("not a file");
  } catch {
    return reply.code(404).send({ error: "Nicht gefunden" });
  }
  reply.header("Content-Type", mime);
  reply.header("Cache-Control", "private, no-store");
  return reply.send(createReadStream(full));
}

export async function mediaRoutes(app: FastifyInstance): Promise<void> {
  const filenameSchema = z.object({ filename: z.string().refine(isSafeFilename, "Ungültiger Dateiname") });

  app.get("/uploads/photos/:filename", async (req, reply) => {
    const { filename } = filenameSchema.parse(req.params);
    return servePhoto(filename, reply, true);
  });
  app.get("/api/photos/:filename", { preHandler: authGuard }, async (req, reply) => {
    const { filename } = filenameSchema.parse(req.params);
    return servePhoto(filename, reply, false);
  });
}
