#!/usr/bin/env node
// Host-Worker für den Preis-Check (Phase 2).
//
// Läuft auf dem VPS-HOST (dort, wo browser4 installiert ist), NICHT in einem
// Container. Er holt sich offene Fahrzeuge aus der API-Queue, ruft pro Fahrzeug
// AutoScout24 über browser4 ab, parst die Vergleichsangebote und schickt sie an
// die API zurück, die dann die KI-Analyse macht.
//
// Wichtig: Die AutoScout24-Extraktion ist bewusst best-effort und in EINER
// Funktion (fetchComps) gekapselt, damit sie ohne Code-Änderungen am Rest
// angepasst werden kann (Layout/Captcha von AutoScout24 ändern sich).
//
// Konfiguration (Env oder .env-Datei neben diesem Skript):
//   PRICECHECK_TOKEN   Pflicht: gemeinsamer Service-Token mit der API.
//   API_BASE           Optional: z. B. http://172.18.0.5:3001 (sonst Auto-Discovery).
//   API_CONTAINER      Optional: Container-Name für Auto-Discovery (Default s.u.).
//   BROWSER4           Pfad zu browser4-cli (Default /root/.local/bin/browser4-cli).
//   INTERVAL_MINUTES   Abruf-Intervall (Default 60).
//   BROWSER4_HEADLESS  "1" = headless (Default), "0" = sichtbar.

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// .env neben dem Skript laden (falls vorhanden).
const envPath = join(__dirname, ".env");
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}

const TOKEN = process.env.PRICECHECK_TOKEN || "";
const BROWSER4 = process.env.BROWSER4 || "/root/.local/bin/browser4-cli";
const CONTAINER = process.env.API_CONTAINER || "mylittlecardealership-api-1";
// Headed (sichtbar, wie ein Mensch) ist Default; BROWSER4_HEADLESS=1 schaltet auf headless.
const HEADLESS = process.env.BROWSER4_HEADLESS === "1";
// Benannte, persistente Session: gelöste Cloudflare-Challenge bleibt ~12h erhalten.
const SESSION = process.env.BROWSER4_SESSION || "mld";
// Verweildauer nach dem Laden, dann pollen bis echte Inhalte da sind.
// "Verification successful. Waiting for …" ist ein Übergangszustand — die
// Inserate erscheinen erst nach weiteren Sekunden.
const SETTLE_SECONDS = Number(process.env.BROWSER4_SETTLE_SECONDS || 12);
const POLL_TRIES = Number(process.env.BROWSER4_POLL_TRIES || 8);
const POLL_GAP_SECONDS = Number(process.env.BROWSER4_POLL_GAP_SECONDS || 8);
const INTERVAL_MS = Number(process.env.INTERVAL_MINUTES || 60) * 60_000;

if (!TOKEN) {
  console.error("PRICECHECK_TOKEN fehlt. Bitte setzen (gemeinsamer Token mit der API).");
  process.exit(1);
}

/** API-Basis-URL ermitteln (Auto-Discovery über docker inspect). */
function resolveApiBase() {
  if (process.env.API_BASE) return process.env.API_BASE;
  try {
    const out = execFileSync("docker", [
      "inspect",
      "-f",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}",
      CONTAINER,
    ]).toString().trim();
    const ip = out.split(/\s+/).find(Boolean);
    if (ip) return `http://${ip}:3001`;
  } catch {
    /* ignore */
  }
  return "http://127.0.0.1:3001";
}

const API_BASE = resolveApiBase();
let apiBase = API_BASE;

async function api(path, opts = {}) {
  const res = await fetch(`${apiBase}${path}`, {
    ...opts,
    headers: {
      "Content-Type": "application/json",
      "x-service-token": TOKEN,
      ...(opts.headers || {}),
    },
  });
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

/** AutoScout24-Such-URL für ein Fahrzeug bauen. */
function buildAutoscoutUrl(v) {
  const year = v.firstRegistration ? new Date(v.firstRegistration).getFullYear() : null;
  const params = new URLSearchParams({
    make: v.make,
    model: v.model,
    customer: "private",
    sort: "price",
    cph: "1",
  });
  if (year) {
    params.set("min_year", String(year - 1));
    params.set("max_year", String(year + 1));
  }
  if (v.mileageKm) params.set("max_mileage", String(Math.round(v.mileageKm * 1.3)));
  return `https://www.autoscout24.ch/de/auto/gebraucht?${params.toString()}`;
}

/**
 * browser4 im menschlichen Modus fahren: benannte, persistente Session,
 * headed (sichtbar) laden, kurz verweilen (Cloudflare-JS-Challenge),
 * dann die Seite als Markdown/Text dumpen. Die Session wird wiederverwendet,
 * damit eine einmal gelöste Herausforderung erhalten bleibt.
 */
function gotoWithFallback(url) {
  // Modus (headless/headed) wird beim `open` gesetzt (goto kennt es nicht).
  // Zuerst headed (wie ein Mensch); scheitert das (z. B. kein Display auf dem
  // Server), fallback auf headless mit derselben persistenten Session.
  const modes = HEADLESS ? [true] : [false, true];
  let lastErr;
  for (const headless of modes) {
    try {
      execFileSync(BROWSER4, ["-s", SESSION, "open", headless ? "--headless" : "--headed", url], {
        stdio: "ignore",
        timeout: 120_000,
      });
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("browser4 open fehlgeschlagen.");
}

/** Übergangs-/Challenge-Seiten erkennen (noch nicht die echten Inserate). */
function isChallengePage(text) {
  const t = text.toLowerCase();
  return (
    t.includes("just a moment") ||
    t.includes("not a robot") ||
    t.includes("waiting for") ||
    t.includes("enable javascript and cookies") ||
    t.includes("cf-chl") ||
    t.length < 200
  );
}

function scrapeOnce() {
  const attempts = [
    ["-s", SESSION, "scrape", "--formats", "markdown"],
    ["-s", SESSION, "htmlsnapshot", "get", "all", "text", "body"],
    ["-s", SESSION, "snapshot"],
  ];
  for (const args of attempts) {
    try {
      return execFileSync(BROWSER4, args, { encoding: "utf8", timeout: 90_000 });
    } catch {
      /* nächstes Format versuchen */
    }
  }
  return "";
}

function runBrowser4(url) {
  gotoWithFallback(url);
  // Erste Verweildauer, dann pollen: "Verification successful. Waiting …" ist
  // ein Übergangszustand; die Inserate erscheinen erst nach weiteren Sekunden.
  execFileSync("sleep", [String(SETTLE_SECONDS)], { timeout: (SETTLE_SECONDS + 5) * 1000 });
  let text = scrapeOnce();
  for (let i = 0; i < POLL_TRIES && isChallengePage(text); i++) {
    execFileSync("sleep", [String(POLL_GAP_SECONDS)], { timeout: (POLL_GAP_SECONDS + 5) * 1000 });
    text = scrapeOnce();
  }
  if (!text) throw new Error("browser4 konnte den Seiteninhalt nicht liefern.");
  return text;
}

/**
 * Vergleichsangebote aus dem Seitentext parsen (best-effort).
 * AutoScout24 zeigt Preis und Titel pro Inserat; wir ziehen "Titel … <Preis> CHF".
 * Bei Layout-Änderungen hier anpassen — der Rest des Systems bleibt unberührt.
 */
function parseComps(text) {
  const comps = [];
  const seen = new Set();
  // Preis-Muster: 1'234 CHF / 12.345 CHF / 12345 CHF
  const priceRe = /([0-9][0-9'.,]{2,})\s*CHF/gi;
  const lines = text.split(/\n+/).map((l) => l.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const pm = priceRe.exec(line);
    priceRe.lastIndex = 0;
    if (!pm) continue;
    const price = Number(pm[1].replace(/['.,]/g, ""));
    if (!Number.isFinite(price) || price < 500 || price > 2_000_000) continue;
    // Titel = Zeile ohne Preis (oder Nachbarzeile), mind. 8 Zeichen.
    const title = line.replace(pm[0], "").replace(/[·|].*$/, "").trim();
    const candidate = (title.length >= 8 ? title : lines[i - 1] || "").slice(0, 300);
    if (!candidate || seen.has(candidate + price)) continue;
    seen.add(candidate + price);
    const yearM = /(19|20)\d{2}/.exec(candidate);
    const kmM = /([0-9][0-9'.,]*)\s*(km|km\.)/i.exec(line);
    comps.push({
      title: candidate,
      price,
      year: yearM ? Number(yearM[0]) : null,
      mileageKm: kmM ? Number(kmM[1].replace(/['.,]/g, "")) : null,
      color: null,
      equipment: [],
      listingAgeDays: null,
      url: null,
    });
    if (comps.length >= 40) break;
  }
  return comps;
}

async function processOne(v) {
  const url = buildAutoscoutUrl(v);
  let comps = [];
  let error = null;
  try {
    const text = runBrowser4(url);
    comps = parseComps(text);
    if (!comps.length) error = "Keine Vergleichsangebote erkannt (Layout/Captcha?).";
  } catch (err) {
    error = `browser4-Fehler: ${(err.message || String(err)).slice(0, 300)}`;
  }
  await api("/api/internal/price-check/result", {
    method: "POST",
    body: JSON.stringify({ vehicleId: v.id, queuedVersion: v.updatedAt, comps, error }),
  });
  console.log(`[${new Date().toISOString()}] ${v.make} ${v.model}: ${comps.length} Comps${error ? " · " + error : ""}`);
}

async function tick() {
  try {
    // API-IP pro Tick neu ermitteln (Container kann bei Deploy neu starten).
    apiBase = resolveApiBase();
    const { vehicles } = await api("/api/internal/price-check/queue");
    console.log(`Queue: ${vehicles.length} offen · API ${apiBase}`);
    for (const v of vehicles) {
      try {
        await processOne(v);
      } catch (err) {
        console.error(`Preis-Check für ${v.make} ${v.model} fehlgeschlagen:`, err.message || err);
      }
    }
  } catch (err) {
    console.error("tick fehlgeschlagen:", err.message || err);
  }
}

console.log(`Preis-Check-Worker gestartet. API=${API_BASE} · Intervall=${INTERVAL_MS / 60000}min · browser4=${BROWSER4}`);
async function run() {
  await tick();
  setTimeout(run, INTERVAL_MS);
}
await run();
