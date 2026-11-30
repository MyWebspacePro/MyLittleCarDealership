import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  API_PORT: z.coerce.number().default(3001),
  // Erlaubte Browser-Origins für CORS, kommagetrennt.
  // Bewusst KEIN "*" und keine automatische Spiegelung des Absenders:
  // sonst könnte jede Website credentialisierte Antworten mitlesen.
  CORS_ORIGINS: z
    .string()
    .default("https://mylittlecardealership.aiconso.eu,http://localhost:5173"),
  JWT_SECRET: z.string().min(10).default("dev-secret-change-me-in-production"),
  JWT_REFRESH_SECRET: z.string().min(10).default("dev-refresh-secret-change-me-too"),
  // Access-Token kurz (begrenzt den Schaden eines Diebstahls),
  // Refresh-Token lang, aber rotierbar und widerrufbar (Session-Tabelle).
  ACCESS_TOKEN_TTL: z.string().default("15m"),
  REFRESH_TOKEN_TTL: z.string().default("30d"),
  SMTP_HOST: z.string().default("localhost"),
  SMTP_PORT: z.coerce.number().default(1025),
  SMTP_USER: z.string().default(""),
  SMTP_PASSWORD: z.string().default(""),
  SMTP_FROM: z.string().default("MyLittleCarDealership <noreply@example.ch>"),
  // IMAP-Eingang (Posteingang-Automatik): ohne IMAP_HOST bleibt der Poller
  // deaktiviert — alle anderen Funktionen laufen weiter.
  IMAP_HOST: z.string().default(""),
  IMAP_PORT: z.coerce.number().default(993),
  IMAP_USER: z.string().default(""),
  IMAP_PASSWORD: z.string().default(""),
  IMAP_MAILBOX: z.string().default("INBOX"),
  IMAP_TLS: z
    .string()
    .default("true")
    .transform((v) => v !== "false"),
  IMAP_POLL_SECONDS: z.coerce.number().default(120),
  // ── KI (anbieter-agnostisch) ─────────────────────────────────────────────
  // Standard ist OpenRouter (ein Key → viele Modelle, inkl. Mistral/OpenAI).
  // Ohne Key bleibt die KI-Auslesung deaktiviert (Feature läuft mit Fallback).
  //   AI_PROVIDER: "openrouter" (Default) | "mistral"
  //   OPENROUTER_API_KEY / MISTRAL_API_KEY: der jeweilige Key
  //   AI_MODEL: z. B. "mistralai/mistral-small-3.1-24b-instruct" (OpenRouter)
  //             oder "mistral-small-latest" (direkt bei Mistral)
  AI_PROVIDER: z.enum(["openrouter", "mistral"]).default("openrouter"),
  OPENROUTER_API_KEY: z.string().default(""),
  OPENROUTER_BASE_URL: z.string().default("https://openrouter.ai/api/v1"),
  MISTRAL_API_KEY: z.string().default(""),
  MISTRAL_BASE_URL: z.string().default("https://api.mistral.ai/v1"),
  AI_MODEL: z.string().default("mistralai/mistral-small-3.1-24b-instruct"),
  AI_VISION_MAX_EDGE: z.coerce.number().int().min(256).max(2048).default(1280),
  // Host-Worker (browser4/AutoScout24) → API: gemeinsamer Service-Token.
  // Der Worker ruft die internen /internal/price-check-Endpunkte damit auf.
  PRICECHECK_TOKEN: z.string().default(""),
  PRICECHECK_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
});

export const env = schema.parse(process.env);