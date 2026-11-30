import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { ImapFlow } from "imapflow";
import { simpleParser, type ParsedMail } from "mailparser";
import { prisma } from "./prisma.js";
import { env } from "../env.js";
import { saveUpload, EMAIL_ATTACHMENTS_DIR, withUploadCleanup } from "./uploads.js";
import { sendMail } from "./mailer.js";

// E-Mail-Eingang (Phase H): ungelesene Mails aus dem IMAP-Postfach werden
// geholt, als EmailLog gespeichert (Dedupe über Message-ID), der Absender
// gegen die Kontakte gematcht (ohne Treffer: neuer Kontakt) und die
// Kommunikation in der CRM-Historie des Kunden vermerkt. WhatsApp und
// Telefon bleiben bewusst manuell — nur E-Mail und Webformular sind Automatik.

export interface IncomingEmail {
  messageId: string;
  fromName: string | null;
  fromEmail: string;
  subject: string | null;
  body: string | null;
  receivedAt: Date;
  attachments: { filename: string; buffer: Buffer; mimetype: string }[];
}

export function imapConfigured(): boolean {
  return Boolean(env.IMAP_HOST);
}

/**
 * Namen aus dem From-Header in Vor-/Nachname zerlegen. Letztes Token ist der
 * Nachname; "van der"-artige Präfixe bleiben beim Nachnamen (z. B.
 * "Anna van der Berg" -> Anna / van der Berg). Einteilige Namen -> nur Vorname.
 */
function splitName(name: string | null): { firstName: string | null; lastName: string | null } {
  const trimmed = name?.trim();
  if (!trimmed) return { firstName: null, lastName: null };
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (parts.length === 1) return { firstName: parts[0] ?? null, lastName: null };
  const lastNameParts: string[] = [];
  while (parts.length > 1 && /^(van|von|der|den|de|di|da|la|le)$/i.test(parts[parts.length - 2] ?? "")) {
    lastNameParts.unshift(parts.pop()!);
  }
  if (parts.length > 1) lastNameParts.unshift(parts.pop()!);
  return { firstName: parts.join(" ") || null, lastName: lastNameParts.join(" ") || null };
}

/** Eine eingehende E-Mail verarbeiten: Dedupe → Kontakt-Match → EmailLog + CRM-Eintrag. */
export async function processIncomingEmail(email: IncomingEmail): Promise<{ emailLogId: string; isNewContact: boolean }> {
  const existing = await prisma.emailLog.findUnique({ where: { messageId: email.messageId } });
  if (existing) return { emailLogId: existing.id, isNewContact: false };

  const result = await withUploadCleanup(async (track) => {
    const attachments: string[] = [];
    for (const attachment of email.attachments.slice(0, 9)) {
      try {
        attachments.push(track(EMAIL_ATTACHMENTS_DIR, await saveUpload(EMAIL_ATTACHMENTS_DIR, attachment.buffer, attachment.mimetype)));
      } catch {
        // Die Nachricht bleibt auch ohne nicht unterstützten Anhang erhalten.
      }
    }
    return prisma.$transaction(async (tx) => {
      let contact = email.fromEmail
        ? await tx.contact.findFirst({ where: { email: { equals: email.fromEmail, mode: "insensitive" } } })
        : null;
      const isNewContact = !contact;
      if (!contact) {
        const { firstName, lastName } = splitName(email.fromName);
        contact = await tx.contact.create({
          data: { type: "PRIVAT", firstName, lastName, email: email.fromEmail || null },
        });
      }
      const emailLog = await tx.emailLog.create({
        data: {
          messageId: email.messageId,
          fromName: email.fromName,
          fromEmail: email.fromEmail,
          subject: email.subject,
          body: email.body,
          receivedAt: email.receivedAt,
          contactId: contact.id,
          isNewContact,
          attachments,
        },
      });
      await tx.communicationLog.create({
        data: {
          contactId: contact.id, channel: "EMAIL", direction: "EINGANG", subject: email.subject,
          body: email.body, occurredAt: email.receivedAt, source: "EMAIL", emailLogId: emailLog.id,
        },
      });
      return { emailLogId: emailLog.id, isNewContact, attachmentCount: attachments.length };
    });
  }).catch(async (err: unknown) => {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") throw err;
    const duplicate = await prisma.emailLog.findUnique({ where: { messageId: email.messageId }, select: { id: true } });
    if (!duplicate) throw err;
    return { emailLogId: duplicate.id, isNewContact: false, attachmentCount: null };
  });
  if (result.attachmentCount === null) return result;

  // Betrieb benachrichtigen (sofern SMTP + Betriebs-E-Mail konfiguriert).
  void (async () => {
    const settings = await prisma.setting.findUnique({ where: { id: 1 } });
    if (settings?.email) {
      await sendMail(
        settings.email,
        `Neue E-Mail von ${email.fromName ?? email.fromEmail}: ${email.subject ?? "(kein Betreff)"}`.slice(0, 190),
        [
          `Von: ${email.fromName ?? ""} <${email.fromEmail}>`,
          `Betreff: ${email.subject ?? "—"}`,
          "",
          email.body?.slice(0, 2000) || "(kein Text)",
          "",
          `Im System: Posteingang → E-Mails (${result.attachmentCount} Anhang/Anhänge)`,
        ].join("\n"),
      );
    }
  })().catch(() => console.warn("E-Mail-Benachrichtigung konnte nicht gesendet werden."));
  return result;
}

/** ParsedMail in unser Format überführen. */
function fromParsed(parsed: ParsedMail, fallbackId: string): IncomingEmail {
  const messageId = parsed.messageId || fallbackId;
  const address = parsed.from?.value?.[0];
  return {
    messageId,
    fromName: address?.name?.trim() || null,
    fromEmail: address?.address ?? "",
    subject: parsed.subject ?? null,
    body: parsed.text ?? null,
    receivedAt: parsed.date ?? new Date(),
    attachments: (parsed.attachments ?? [])
      .filter((a) => a.content && a.content.length > 0)
      .map((a) => ({
        filename: a.filename ?? "anhang",
        buffer: a.content,
        mimetype: a.contentType ?? "application/octet-stream",
      })),
  };
}

let pollInFlight: ReturnType<typeof importUnreadMessages> | null = null;

export function pollImap() {
  pollInFlight ??= importUnreadMessages().finally(() => { pollInFlight = null; });
  return pollInFlight;
}

/** Ungelesene Mails einzeln holen, damit IMAP-Kommandos sich nicht gegenseitig blockieren. */
async function importUnreadMessages(): Promise<{ imported: number; skipped?: string; errors: number }> {
  if (!imapConfigured()) {
    return { imported: 0, skipped: "IMAP nicht konfiguriert (IMAP_HOST fehlt)", errors: 0 };
  }
  const client = new ImapFlow({
    host: env.IMAP_HOST,
    port: env.IMAP_PORT,
    secure: env.IMAP_TLS,
    doSTARTTLS: env.IMAP_TLS ? undefined : true,
    auth: { user: env.IMAP_USER, pass: env.IMAP_PASSWORD },
    logger: false,
  });
  let imported = 0;
  let errors = 0;
  await client.connect();
  try {
    const lock = await client.getMailboxLock(env.IMAP_MAILBOX);
    try {
      const uids = await client.search({ seen: false }, { uid: true });
      for (const uid of uids || []) {
        try {
          const metadata = await client.fetchOne(String(uid), { size: true }, { uid: true });
          if (!metadata || !metadata.size || metadata.size > 24 * 1024 * 1024) {
            errors += 1;
            continue;
          }
          const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (!message || !message.source) continue;
          const parsed = await simpleParser(message.source, { skipImageLinks: true });
          const hash = createHash("sha256").update(message.source).digest("hex");
          await processIncomingEmail(fromParsed(parsed, `sha256:${hash}`));
          await client.messageFlagsAdd({ uid }, ["\\Seen"], { uid: true });
          imported += 1;
        } catch {
          errors += 1;
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return { imported, errors };
}
