import nodemailer from "nodemailer";
import type { Transporter } from "nodemailer";
import { env } from "../env.js";

// SMTP erst beim ersten Senden verbinden -> die App startet auch ohne Mailserver.
let transporter: Transporter | null = null;

function getTransporter(): Transporter {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      requireTLS: Boolean(env.SMTP_USER) && env.SMTP_PORT !== 465,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 30_000,
      disableUrlAccess: true,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined,
    });
  }
  return transporter;
}

export interface MailAttachment {
  filename: string;
  path: string;
}

/** E-Mail senden; PDFs/Belege optional als Anhang (Rechnung, Mahnung …). */
export async function sendMail(
  to: string,
  subject: string,
  text: string,
  attachments?: MailAttachment[],
): Promise<void> {
  await getTransporter().sendMail({ from: env.SMTP_FROM, to, subject, text, attachments });
}
