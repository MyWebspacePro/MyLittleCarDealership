import { z } from "zod";
import { extractJson } from "./ai.js";

// KI-Preisvorschlag: kombiniert AutoScout24-Vergleichsdaten (vom Host-Worker
// per browser4 geliefert) mit Fahrzeugdaten, Ausstattung, Farbe und der
// Verkäuflichkeits-Einschätzung des Händlers. Anbieter-agnostisch (OpenRouter/
// Mistral). Liefert einen empfohlenen Verkaufspreis + Bandbreite + Begründung.

export interface PriceCheckVehicle {
  make: string;
  model: string;
  variant: string | null;
  firstRegistration: Date | null;
  mileageKm: number | null;
  color: string | null;
  fuel: string | null;
  transmission: string | null;
  equipment: string[];
  sellability: string;
  leasing: boolean;
}

export interface PriceCompInput {
  title: string;
  price: number;
  year: number | null;
  mileageKm: number | null;
  color: string | null;
  listingAgeDays: number | null;
}

const Suggestion = z.object({
  suggestion: z.number().nonnegative().max(10_000_000),
  low: z.number().nonnegative().max(10_000_000),
  high: z.number().nonnegative().max(10_000_000),
  demand: z.enum(["hoch", "mittel", "niedrig"]),
  rationale: z.string().max(2000),
}).refine((v) => v.low <= v.suggestion && v.suggestion <= v.high);

export interface PriceSuggestion {
  suggestion: number;
  low: number;
  high: number;
  demand: "hoch" | "mittel" | "niedrig";
  rationale: string;
}

const SYSTEM = `Du bist ein erfahrener Occasion-Händler und Preis-Spezialist für den Schweizer Automarkt.
Du bekommst ein Fahrzeug und eine Liste aktueller Vergleichsangebote (AutoScout24).
Schätze einen Verkaufspreis (CHF), der einen SCHNELLEN Wiederverkauf begünstigt — nicht den maximal möglichen.
Berücksichtige: Nachfrage (Inseratsalter als Proxy), Ausstattung, Farbe, Kilometer, Zustand der Verkäuflichkeit.
Gib AUSSCHLIESSLICH ein JSON-Objekt zurück:
{"suggestion": number, "low": number, "high": number, "demand": "hoch"|"mittel"|"niedrig", "rationale": string}
rationale: kurze deutsche Begründung (2-4 Sätze) mit den wichtigsten Einflussfaktoren. Erfinde keine Vergleichsdaten.`;

export async function suggestPrice(vehicle: PriceCheckVehicle, comps: PriceCompInput[]): Promise<PriceSuggestion> {
  const compLines = comps
    .slice(0, 40)
    .map(
      (c) =>
        `- ${c.title} | ${c.price} CHF | ${c.year ?? "?"} | ${c.mileageKm ?? "?"} km | ${c.color ?? "?"} | Inserat ${c.listingAgeDays ?? "?"} Tage`,
    )
    .join("\n");
  const userText = `Fahrzeug:
Marke/Modell/Typ: ${vehicle.make} ${vehicle.model} ${vehicle.variant ?? ""}
Erste Inverkehrtsetzung: ${vehicle.firstRegistration?.toISOString().slice(0, 10) ?? "?"}
Kilometer: ${vehicle.mileageKm ?? "?"}
Farbe: ${vehicle.color ?? "?"} · Treibstoff: ${vehicle.fuel ?? "?"} · Getriebe: ${vehicle.transmission ?? "?"}
Ausstattung: ${vehicle.equipment.join(", ") || "keine Angaben"}
Verkäuflichkeit (Händler): ${vehicle.sellability}
Leasing: ${vehicle.leasing ? "ja" : "nein"}

Vergleichsangebote (AutoScout24):
${compLines || "keine Vergleichsdaten vorhanden — stütze dich auf Erfahrung und nenne das in der Begründung."}`;

  const raw = await extractJson<unknown>({ system: SYSTEM, userText, maxTokens: 700 });
  const parsed = Suggestion.safeParse(raw);
  if (!parsed.success) throw new Error("KI-Preisvorschlag hatte ein unerwartetes Format.");
  return parsed.data;
}