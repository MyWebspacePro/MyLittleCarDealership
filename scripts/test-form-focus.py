"""Playwright-Regressionstest für Dialoge im lokalen Wegwerf-Stack mit Demo-Seed."""

import os
from datetime import datetime, timedelta
from urllib.parse import urlsplit
from uuid import uuid4

from playwright.sync_api import expect, sync_playwright

base = os.environ.get("SMOKE_BASE_URL", "http://127.0.0.1:8080").rstrip("/")
if os.environ.get("SMOKE_ALLOW_DATA_CHANGES") != "1" or urlsplit(base).hostname not in {
    "localhost", "127.0.0.1", "::1",
}:
    raise SystemExit("Einen lokalen Wegwerf-Stack mit SMOKE_ALLOW_DATA_CHANGES=1 verwenden.")

suffix = uuid4().hex[:8]


def type_text(field, value):
    field.click()
    field.press_sequentially(value, delay=25)
    expect(field).to_have_value(value)
    expect(field).to_be_focused()


def save(page, button, route):
    with page.expect_response(lambda response: response.url == base + route and response.request.method == "POST") as result:
        button.press("Enter")
    assert result.value.status == 201, result.value.text()
    return result.value.json()


with sync_playwright() as playwright:
    browser = playwright.chromium.launch()
    page = browser.new_page()
    page.goto(base + "/login")
    page.locator("input[type=email]").fill("chef@mylittlecardealership.ch")
    page.locator("input[type=password]").fill("changeme")
    page.get_by_role("button", name="Anmelden").click()
    page.wait_for_url(base + "/")
    page.goto(base + "/settings")
    manual = f"Manuell {suffix}"
    imported = f"Import {suffix}"
    page.get_by_label("Neue Fahrzeugmarke").fill(manual)
    page.get_by_role("button", name="Marke hinzufügen").click()
    expect(page.get_by_text(manual, exact=True)).to_be_visible()
    page.get_by_label("Marken aus CSV importieren").set_input_files({
        "name": "marken.csv", "mimeType": "text/csv",
        "buffer": f'Marke\r\n"{imported}"\r\n{imported.lower()}\r\n'.encode(),
    })
    expect(page.get_by_text(f"{manual}, {imported}", exact=True)).to_be_visible()
    page.goto(base + "/ankauf")
    page.get_by_label("Marke *", exact=True).select_option(label=imported)
    page.get_by_label("Karosserieform", exact=True).select_option(label="Coupé")
    page.get_by_label("Anzahl Türen", exact=True).select_option(label="2")
    page.get_by_label("Ihr Name *", exact=True).fill("QA Ankauf " + suffix)
    page.get_by_label("Telefon *", exact=True).fill("079 555 00 01")
    page.get_by_label("Modell *", exact=True).fill("Testmodell")
    page.get_by_role("checkbox").check()
    save(page, page.get_by_role("button", name="Anfrage senden"), "/api/public/leads")
    expect(page.get_by_role("heading", name="Danke, Anfrage eingegangen!")).to_be_visible()
    page.goto(base + "/schnell")
    page.get_by_label("Marke *", exact=True).select_option(label=manual)
    page.goto(base + "/fahrzeuge")

    trigger = page.get_by_role("button", name="Neues Fahrzeug", exact=True).first
    trigger.click()
    dialog = page.get_by_role("dialog", name="Neues Fahrzeug")
    model = f"Yaris Fokus {suffix}"
    for label, choice in (("Marke *", imported), ("Treibstoff", "Elektro"), ("Getriebe", "Automat"), ("Farbe", "Blau")):
        field = dialog.get_by_label(label, exact=True)
        field.select_option(label=choice)
        expect(field).to_have_value(choice)
    dialog.get_by_label("Marke *", exact=True).focus()
    page.keyboard.press("Tab")
    expect(dialog.get_by_label("Modell *", exact=True)).to_be_focused()
    type_text(dialog.get_by_label("Modell *", exact=True), model)
    type_text(dialog.get_by_label("Zielverkaufspreis (CHF)", exact=True), "12300")
    create = dialog.get_by_role("button", name="Anlegen", exact=True)
    create.focus()
    page.keyboard.press("Tab")
    expect(dialog.get_by_role("button", name="Schliessen")).to_be_focused()
    page.keyboard.press("Shift+Tab")
    expect(create).to_be_focused()
    vehicle = save(page, create, "/api/vehicles")
    assert (vehicle["make"], vehicle["fuel"], vehicle["transmission"], vehicle["color"]) == (imported, "Elektro", "Automat", "Blau")
    expect(page.get_by_role("heading", name=f"{imported} {model}", exact=True)).to_be_visible()
    page.set_viewport_size({"width": 960, "height": 600})
    page.get_by_role("button", name="Bearbeiten", exact=True).first.click()
    editing = page.get_by_role("dialog", name="Fahrzeugdaten bearbeiten")
    expect(editing.get_by_label("Marke *", exact=True)).to_have_value(imported)
    expect(editing.get_by_label("Treibstoff", exact=True)).to_have_value("Elektro")
    expect(editing.get_by_label("Getriebe", exact=True)).to_have_value("Automat")
    expect(editing.get_by_label("Farbe", exact=True)).to_have_value("Blau")
    editing.get_by_label("Marke *", exact=True).select_option(label=manual)
    editing.get_by_label("Farbe", exact=True).select_option(label="Grün")
    editing.get_by_role("button", name="Speichern", exact=True).click()
    expect(editing).not_to_be_visible()
    expect(page.get_by_role("heading", name=f"{manual} {model}", exact=True)).to_be_visible()
    expect(page.get_by_text("Grün", exact=True)).to_be_visible()
    page.set_viewport_size({"width": 1280, "height": 720})
    print("Fahrzeug angelegt und im niedrigen Browserfenster per Klick bearbeitet und gespeichert.")

    page.goto(base + "/fahrzeuge")
    trigger.click()
    page.keyboard.press("Escape")
    expect(dialog).not_to_be_visible()
    expect(trigger).to_be_focused()
    print("Tab-Führung, Escape und Fokusrückgabe geprüft.")

    page.goto(base + "/kunden")
    page.get_by_role("button", name="Neuer Kunde", exact=True).first.click()
    dialog = page.get_by_role("dialog", name="Neuer Kunde")
    last_name = f"Fokus {suffix}"
    type_text(dialog.get_by_label("Vorname *", exact=True), "Anna")
    type_text(dialog.get_by_label("Nachname *", exact=True), last_name)
    type_text(dialog.get_by_label("Notizen", exact=True), "Mehrere Zeichen im Notizfeld.")
    contact = save(page, dialog.get_by_role("button", name="Speichern"), "/api/contacts")
    assert contact["salutation"] is None
    expect(page.get_by_role("link", name=f"Anna {last_name}", exact=True)).to_be_visible()
    print("Kunde eingegeben, gespeichert und in der Liste gefunden.")

    page.goto(base + "/kalender")
    page.get_by_role("button", name="Termin anlegen", exact=True).first.click()
    dialog = page.get_by_role("dialog", name="Termin anlegen")
    title = f"Probefahrt Fokus {suffix}"
    type_text(dialog.get_by_placeholder("z. B. Probefahrt Golf (Familie Hofer)"), title)
    tomorrow = (datetime.now() + timedelta(days=1)).replace(hour=14, minute=0)
    dialog.get_by_label("Start", exact=True).fill(tomorrow.strftime("%Y-%m-%dT%H:%M"))
    type_text(dialog.get_by_label("Notizen", exact=True), "Schlüssel bereitlegen.")
    save(page, dialog.get_by_role("button", name="Speichern"), "/api/appointments")
    expect(page.get_by_text(title, exact=True)).to_be_visible()
    print("Termin eingegeben, gespeichert und im Kalender gefunden.")
    browser.close()
