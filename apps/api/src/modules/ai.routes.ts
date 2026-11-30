import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authGuard } from "../plugins/auth.js";
import { AIError, aiConfigured, extractJson } from "../lib/ai.js";
import { UploadError } from "../lib/uploads.js";

// KI-Auslesung Fahrzeugausweis (Schweizer "Fahrzeugausweis" = Führerschein/
// Fahrzeugschein). Nimmt ein Foto/PDF des Ausweises und liefert strukturierte
// Felder, die der Händler in der mobilen Schnell-Anlage bestätigt. Anbieter-
// agnostisch (OpenRouter-Default, Mistral optional); ohne Key → 503.

const ExtractedAusweis = z.object({
  chassisNumber: z.string().max(40).nullable(),
  halter: z.string().max(160).nullable(),
  make: z.string().max(80).nullable(),
  model: z.string().max(80).nullable(),
  variant: z.string().max(120).nullable(),
  firstRegistration: z.string().max(40).nullable(), // ISO-Datum oder Jahr, vom Modell geliefert
  color: z.string().max(60).nullable(),
  fuel: z.string().max(60).nullable(),
  transmission: z.string().max(60).nullable(),
  mileageKm: z.number().int().nonnegative().nullable(),
  mfkUntil: z.string().max(40).nullable(),
  leasing: z.boolean(),
  confidence: z.number().min(0).max(1),
});

type ExtractedAusweis = z.infer<typeof ExtractedAusweis>;

const SYSTEM_PROMPT = `Du bist ein präziser OCR-/Datenextraktions-Assistent für Schweizer Fahrzeugausweise.
Lies alle erkennbaren Felder aus dem Bild und gib AUSSCHLIESSLICH ein JSON-Objekt zurück (keine Erklärung, kein Markdown) mit genau diesen Schlüsseln:
{
  "chassisNumber": string|null,   // Stammnummer / CHID (17-stellig), ggf. mit Bindestrichen
  "halter": string|null,          // Name der Halterin/des Halters (Person oder Firma)
  "make": string|null,            // Marke
  "model": string|null,           // Modell
  "variant": string|null,         // Typ/Ausführung
  "firstRegistration": string|null, // erste Inverkehrtsetzung, ISO "YYYY-MM-DD" wenn möglich, sonst "YYYY"
  "color": string|null,
  "fuel": string|null,            // Treibstoff
  "transmission": string|null,    // Getriebe
  "mileageKm": number|null,       // Kilometerstand (Zahl, nur Ziffern)
  "mfkUntil": string|null,        // MFK gültig bis, ISO "YYYY-MM-DD" wenn möglich
  "leasing": boolean,             // true, wenn der Ausweis auf eine Leasinggesellschaft als Halter hindeutet oder "Leasing" genannt wird
  "confidence": number            // 0..1, deine Sicherheit
}
Wenn ein Feld nicht lesbar ist, null. Erfinde keine Werte. Gib nur das JSON-Objekt aus.`;

export async function aiRoutes(app: FastifyInstance): Promise<void> {
  // Auslesen ohne Fahrzeugbezug — wird in der Schnell-Anlage vor dem Anlegen
  // aufgerufen, um das Formular vorzubefüllen.
  app.post("/ai/extract-ausweis", { preHandler: authGuard }, async (req, reply) => {
    if (!aiConfigured()) {
      return reply.code(503).send({ error: "KI-Auslesung ist nicht konfiguriert (API-Key fehlt)." });
    }
    // Datei-Parts SOFORT einlesen (sonst Busboy-Deadlock bei >1 MB).
    let upload: { buffer: Buffer; mimetype: string } | null = null;
    try {
      for await (const part of req.parts()) {
        if (part.type === "file") {
          upload = { buffer: await part.toBuffer(), mimetype: part.mimetype };
          break;
        }
      }
    } catch (err) {
      if (err instanceof UploadError) return reply.code(400).send({ error: err.message });
      throw err;
    }
    if (!upload) return reply.code(400).send({ error: "Kein Bild erhalten." });
    if (!upload.mimetype.startsWith("image/")) {
      return reply.code(400).send({ error: "Bitte ein Bild des Fahrzeugausweises hochladen." });
    }
    const dataUrl = `data:${upload.mimetype};base64,${upload.buffer.toString("base64")}`;
    try {
      const raw = await extractJson<unknown>({
        system: SYSTEM_PROMPT,
        userText: "Extrahiere die Fahrzeugdaten aus diesem Fahrzeugausweis.",
        imageDataUrl: dataUrl,
        maxTokens: 800,
      });
      const parsed = ExtractedAusweis.safeParse(raw);
      if (!parsed.success) {
        return reply.code(502).send({ error: "KI-Antwort hatte ein unerwartetes Format.", details: parsed.error.issues });
      }
      return parsed.data satisfies ExtractedAusweis;
    } catch (err) {
      if (err instanceof AIError) return reply.code(err.status).send({ error: err.message });
      req.log.error(err);
      return reply.code(500).send({ error: "Auslesung fehlgeschlagen." });
    }
  });
}