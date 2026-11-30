import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

// Uploads-Ordner. Im Container via UPLOADS_DIR gesetzt (Docker-Volume),
// lokal liegt er neben dem API-Verzeichnis. Fotos werden öffentlich über
// /uploads/photos/<datei> ausgeliefert (später auch für die Fahrzeugbörse),
// Verwaltungs-Dokumente (Fahrzeugausweis …) nur über authentifizierte Route.
export const UPLOADS_DIR = process.env.UPLOADS_DIR ?? path.resolve(process.cwd(), "uploads");
export const PHOTOS_DIR = path.join(UPLOADS_DIR, "photos");
export const DOCS_DIR = path.join(UPLOADS_DIR, "docs");
// Dateien im Lead-Posteingang sind privat.
export const LEADS_PHOTOS_DIR = path.join(UPLOADS_DIR, "leads", "photos");
export const LEADS_DOCS_DIR = path.join(UPLOADS_DIR, "leads", "docs");
// Server-generierte PDFs (Angebote, Verträge, Rechnungen, Tafeln …) — privat.
export const DOCUMENTS_DIR = path.join(UPLOADS_DIR, "documents");
// Anhänge eingehender E-Mails (IMAP-Posteingang) — privat, nur authentifiziert.
export const EMAIL_ATTACHMENTS_DIR = path.join(UPLOADS_DIR, "email-attachments");

export const MAX_FILE_BYTES = 8 * 1024 * 1024; // 8 MB pro Datei

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/heic": ".heic", // iPhone-Foto; Anzeige je nach Browser
  "image/heif": ".heif",
  "application/pdf": ".pdf",
  // Office-Formate für Verwaltungs-Dokumente (Angebote, Scans, Listen …)
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/zip": ".zip",
  "text/plain": ".txt",
  "text/csv": ".csv",
};

const MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".heif": "image/heif",
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".zip": "application/zip",
  ".txt": "text/plain",
  ".csv": "text/csv",
};

export class UploadError extends Error {
  statusCode = 400;
}

export function isPhotoMime(mime: string): boolean {
  return ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"].includes(mime);
}

export async function withUploadCleanup<T>(operation: (track: (dir: string, filename: string) => string) => Promise<T>): Promise<T> {
  const saved: string[] = [];
  try {
    return await operation((dir, filename) => {
      saved.push(path.join(dir, filename));
      return filename;
    });
  } catch (err) {
    await Promise.allSettled(saved.map((file) => unlink(file)));
    throw err;
  }
}

export async function saveUpload(
  dir: string,
  buffer: Buffer,
  mimetype: string,
): Promise<string> {
  const ext = Object.hasOwn(EXT_BY_MIME, mimetype) ? EXT_BY_MIME[mimetype] : undefined;
  if (!ext) throw new UploadError("Dateityp nicht erlaubt (JPG, PNG, WebP, HEIC, PDF, Word, Excel, ZIP oder TXT)");
  if (!buffer.length || buffer.length > MAX_FILE_BYTES) throw new UploadError("Datei ist leer oder zu gross (max. 8 MB)");
  if (dir === PHOTOS_DIR || dir === LEADS_PHOTOS_DIR) {
    const photoType = buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ? "image/jpeg"
      : buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? "image/png"
      : buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP" ? "image/webp"
      : buffer.toString("ascii", 4, 8) === "ftyp" && /^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/.test(buffer.toString("ascii", 8, 12))
        && (mimetype === "image/heic" || mimetype === "image/heif") ? mimetype : null;
    if (photoType !== mimetype) throw new UploadError("Bitte ein gültiges JPG-, PNG-, WebP- oder HEIC-Bild auswählen");
  }
  return saveGeneratedFile(dir, buffer, ext);
}

/** Server-generierte Datei (z. B. PDF) mit fester Endung ablegen. */
export async function saveGeneratedFile(dir: string, buffer: Buffer, ext = ".pdf"): Promise<string> {
  await mkdir(dir, { recursive: true });
  const filename = `${Date.now().toString(36)}-${randomUUID()}${ext}`;
  await writeFile(path.join(dir, filename), buffer, { flag: "wx", mode: 0o600 });
  return filename;
}

/** Client-Dateinamen strikt prüfen — kein Pfad-Traversal, keine Sonderzeichen. */
export function isSafeFilename(filename: string): boolean {
  return /^[a-z0-9][a-z0-9._-]*$/i.test(filename) && !filename.includes("..");
}

export function mimeForFilename(filename: string): string | undefined {
  return MIME_BY_EXT[path.extname(filename).toLowerCase()];
}

/** Originalname ohne Verzeichnisanteile und gekürzt speichern. */
export function sanitizeOriginalName(name: string | undefined): string | null {
  if (!name) return null;
  const base = name.split(/[\\/]/).pop() ?? "";
  return base ? base.slice(0, 200) : null;
}
