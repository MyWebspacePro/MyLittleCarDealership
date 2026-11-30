import { env } from "../env.js";

// Anbieter-agnostische KI-Schicht (serverseitig). Standard ist OpenRouter
// (ein Key → viele Modelle, inkl. Mistral/OpenAI); alternativ direkt Mistral.
// Beide sprechen das OpenAI-kompatible /chat/completions-Format. Ohne Key ist
// die KI deaktiviert (aiConfigured() === false), der Rest der App läuft weiter.

export class AIError extends Error {
  status: number;
  constructor(message: string, status = 502) {
    super(message);
    this.status = status;
  }
}

export function aiConfigured(): boolean {
  return env.AI_PROVIDER === "mistral" ? Boolean(env.MISTRAL_API_KEY) : Boolean(env.OPENROUTER_API_KEY);
}

interface ChatMessage {
  role: "system" | "user";
  content: string | Array<Record<string, unknown>>;
}

interface ProviderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  extraHeaders: Record<string, string>;
}

function providerConfig(): ProviderConfig {
  if (env.AI_PROVIDER === "mistral") {
    return {
      baseUrl: env.MISTRAL_BASE_URL,
      apiKey: env.MISTRAL_API_KEY,
      model: env.AI_MODEL,
      extraHeaders: {},
    };
  }
  return {
    baseUrl: env.OPENROUTER_BASE_URL,
    apiKey: env.OPENROUTER_API_KEY,
    model: env.AI_MODEL,
    extraHeaders: {
      "HTTP-Referer": env.CORS_ORIGINS.split(",")[0]?.trim() || "https://localhost",
      "X-Title": "MyLittleCarDealership",
    },
  };
}

/** Rohe Chat-Completion (Text + optional ein Bild als Data-URL). */
async function chat(messages: ChatMessage[], opts: { temperature?: number; maxTokens?: number } = {}): Promise<string> {
  if (!aiConfigured()) throw new AIError("KI ist nicht konfiguriert (API-Key fehlt).", 503);
  const cfg = providerConfig();
  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${cfg.apiKey}`,
      ...cfg.extraHeaders,
    },
    body: JSON.stringify({
      model: cfg.model,
      messages,
      temperature: opts.temperature ?? 0.1,
      max_tokens: opts.maxTokens ?? 1024,
    }),
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new AIError(`KI-Anbieter-Fehler (${res.status}).`, 502);
  }
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new AIError("KI-Antwort war leer.", 502);
  return content;
}

/** JSON aus einer Modellantwort ziehen (Code-Fences/Prosa tolerant). */
function parseJson<T>(raw: string): T {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const body = (fenced?.[1] ?? raw).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  const slice = start >= 0 && end > start ? body.slice(start, end + 1) : body;
  try {
    return JSON.parse(slice) as T;
  } catch {
    throw new AIError("KI-Antwort war kein gültiges JSON.", 502);
  }
}

/**
 * Strukturierte JSON-Antwort aus Text-Prompt + optional einem Bild.
 * `imageBase64` ist ein Daten-URL-String (data:image/...;base64,...) oder null.
 */
export async function extractJson<T>(params: {
  system: string;
  userText: string;
  imageDataUrl?: string | null;
  maxTokens?: number;
}): Promise<T> {
  const userContent: ChatMessage["content"] = params.imageDataUrl
    ? [
        { type: "text", text: params.userText },
        { type: "image_url", image_url: { url: params.imageDataUrl } },
      ]
    : params.userText;
  const raw = await chat(
    [
      { role: "system", content: params.system },
      { role: "user", content: userContent },
    ],
    { maxTokens: params.maxTokens },
  );
  return parseJson<T>(raw);
}
