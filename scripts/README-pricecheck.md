# Preis-Check-Worker (Phase 2)

Der Worker läuft auf dem **VPS-Host** (wo `browser4` installiert ist) und verbindet
die App (Container) mit AutoScout24. Er ist eigenständig und fasst **keine**
bestehenden Dienste an.

## Ablauf
1. Der Händler klickt in der App (Fahrzeug → Ankauf) **„Preis vorschlagen"**.
   Die API setzt das Fahrzeug auf `OFFEN` (Queue).
2. Der Worker holt offene Fahrzeuge (`GET /internal/price-check/queue`),
   ruft je Fahrzeug AutoScout24 via `browser4` ab, parst die Angebote und
   schickt sie zurück (`POST /internal/price-check/result`).
3. Die API macht die **KI-Analyse** (OpenRouter/Mistral) und speichert den
   Preisvorschlag; die App zeigt ihn (Polling, solange `OFFEN`/`LAEUFT`).

## Einrichtung auf dem VPS
```bash
# 1. Token erzeugen und in App + Worker hinterlegen
TOKEN=$(openssl rand -hex 24)

# 2a. In die .env der App (dort steht auch OPENROUTER_API_KEY):
cd /opt/mylittlecardealership
grep -q '^PRICECHECK_TOKEN=' .env || echo "PRICECHECK_TOKEN=$TOKEN" >> .env
docker compose -f docker-compose.vps.yml up -d api   # api neu starten

# 2b. Worker-.env:
mkdir -p /opt/mylittlecardealership/scripts
cat > /opt/mylittlecardealership/scripts/.env <<EOF
PRICECHECK_TOKEN=$TOKEN
BROWSER4=/root/.local/bin/browser4-cli
INTERVAL_MINUTES=60
# API_BASE=http://172.18.0.5:3001   # optional, sonst Auto-Discovery
EOF

# 3. systemd-Dienst (isoliert, restart bei Absturz)
cat > /etc/systemd/system/mld-pricecheck.service <<EOF
[Unit]
Description=MyLittleCarDealership Preis-Check-Worker (browser4)
After=docker.service

[Service]
Type=simple
WorkingDirectory=/opt/mylittlecardealership/scripts
ExecStart=/usr/bin/xvfb-run -a /usr/bin/node /opt/mylittlecardealership/scripts/pricecheck-worker.mjs
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now mld-pricecheck
systemctl status mld-pricecheck --no-pager
```

## Hinweise
- Der Worker fährt browser4 im **menschlichen Modus**: benannte, persistente
  Session (`BROWSER4_SESSION`, Default `mld`), **headed** (sichtbar) mit Fallback
  auf headless (falls kein Display), kurze Verweildauer (`BROWSER4_SETTLE_SECONDS`,
  Default 9s) für die Cloudflare-JS-Challenge. Die Session wird wiederverwendet,
  damit eine einmal gelöste Herausforderung ~12h erhalten bleibt.
- Die AutoScout24-Extraktion ist **best-effort** und in `parseComps()` /
  `buildAutoscoutUrl()` / `runBrowser4()` gekapselt. Ändert AutoScout24 Layout
  oder blockt per Captcha, wird das Ergebnis leer/FEHLER — der Rest läuft weiter.
- Ohne `OPENROUTER_API_KEY` speichert die API nur die Vergleichsdaten
  (Status FERTIG, Rationale „KI nicht konfiguriert").
- Der Worker ist additiv; bestehende Server-Dienste (Coolify/Traefik, AppFlowy …)
  bleiben unberührt.