"""Playwright-Regressionstest für Dialoge im lokalen Wegwerf-Stack mit Demo-Seed."""

import os
from base64 import b64decode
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


def login(page):
    page.goto(base + "/login")
    page.locator("input[type=email]").fill("chef@mylittlecardealership.ch")
    page.locator("input[type=password]").fill("changeme")
    page.get_by_role("button", name="Anmelden").click()
    page.wait_for_url(base + "/")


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


def enter_specs(form, trim, body, doors, door_label="Anzahl Türen"):
    form.get_by_label("Ausstattungslinie", exact=True).fill(trim)
    form.get_by_label("Karosserieform", exact=True).select_option(label=body)
    form.get_by_label(door_label, exact=True).select_option(label=doors)


def see_specs(page, trim, body, doors):
    for label, value in (("Ausstattungslinie", trim), ("Karosserieform", body), ("Anzahl Türen", doors)):
        field = page.locator("dt").filter(has_text=label).locator("xpath=../dd")
        expect(field).to_have_text(value)


with sync_playwright() as playwright:
    browser = playwright.chromium.launch()
    page = browser.new_page()
    login(page)
    page.goto(base + "/settings")
    manual = f"Manuell {suffix}"
    imported = f"Import {suffix}"
    page.get_by_label("Neue Fahrzeugmarke").fill(manual)
    page.get_by_role("button", name="Marke hinzufügen").click()
    makes = page.get_by_text(manual)
    expect(makes).to_be_visible()
    page.get_by_label("Marken aus CSV importieren").set_input_files({
        "name": "marken.csv", "mimeType": "text/csv",
        "buffer": f'Marke\r\n"{imported}"\r\n{imported.lower()}\r\n'.encode(),
    })
    expect(makes).to_contain_text(f"{manual}, {imported}")
    assert makes.inner_text().lower().split(", ").count(imported.lower()) == 1
    page.goto(base + "/ankauf")
    page.get_by_label("Marke *", exact=True).select_option(label=imported)
    enter_specs(page, "Sport", "Coupé", "2")
    page.get_by_label("Ihr Name *", exact=True).fill("QA Ankauf " + suffix)
    page.get_by_label("Telefon *", exact=True).fill("079 555 00 01")
    page.get_by_label("Modell *", exact=True).fill("Testmodell")
    page.get_by_role("checkbox").check()
    save(page, page.get_by_role("button", name="Anfrage senden"), "/api/public/leads")
    expect(page.get_by_role("heading", name="Danke, Anfrage eingegangen!")).to_be_visible()
    page.goto(base + "/posteingang")
    lead = page.get_by_role("button", name=f"QA Ankauf {suffix}")
    expect(lead).to_contain_text(f"{imported} Testmodell · Sport · Coupé · 2 Türen")
    lead.locator("xpath=..").get_by_role("button", name="Übernehmen", exact=True).click()
    conversion = page.get_by_role("dialog", name="Anfrage übernehmen")
    expect(conversion.get_by_label("Ausstattungslinie", exact=True)).to_have_value("Sport")
    expect(conversion.get_by_label("Karosserieform", exact=True)).to_have_value("COUPE")
    expect(conversion.get_by_label("Anzahl Türen", exact=True)).to_have_value("2")
    conversion.get_by_label("Verkaufspreis", exact=True).fill("12490.50")
    conversion.get_by_role("button", name="Fahrzeug anlegen").click()
    expect(page.get_by_role("heading", name=f"{imported} Testmodell", exact=True)).to_be_visible()
    see_specs(page, "Sport", "Coupé", "2")
    print("Öffentliche Anfrage erfasst und mit Fahrzeugmerkmalen aus dem Posteingang übernommen.")

    page.goto(base + "/posteingang")
    page.get_by_role("button", name="Anfrage erfassen", exact=True).first.click()
    internal_lead = page.get_by_role("dialog", name="Ankaufsanfrage erfassen")
    seller = f"QA Telefon {suffix}"
    internal_lead.get_by_label("Name Verkäufer/in", exact=True).fill(seller)
    internal_lead.get_by_label("Marke", exact=True).select_option(label=manual)
    internal_lead.get_by_label("Modell", exact=True).fill("Octavia 2.0 TDI")
    enter_specs(internal_lead, "Ambition", "Kombi", "5")
    internal_lead.get_by_role("button", name="Speichern", exact=True).click()
    expect(page.get_by_role("button", name=seller)).to_contain_text(f"{manual} Octavia 2.0 TDI · Ambition · Kombi · 5 Türen")
    print("Interne Ankaufsanfrage gespeichert und im Posteingang geprüft.")

    page.goto(base + "/schnell")
    page.get_by_label("Marke *", exact=True).select_option(label=manual)
    quick_model = f"Golf 1.5 eTSI Life {suffix}"
    page.get_by_label("Modell *", exact=True).fill(quick_model)
    enter_specs(page, "Comfort", "Schrägheck", "5")
    page.get_by_role("button", name="Anlegen & weiter", exact=True).click()
    page.get_by_role("button", name="Weiter", exact=True).click()
    page.get_by_label("Treibstoff", exact=True).select_option(label="Benzin")
    page.get_by_role("button", name="Weiter", exact=True).click()
    expect(page.get_by_text("Ankauf abschliessen", exact=True)).to_be_visible()
    page.goto(base + "/fahrzeuge")
    page.get_by_placeholder("Marke, Modell, Ausstattungslinie …").fill("Comfort")
    page.get_by_role("link", name=f"{manual} {quick_model}", exact=True).click()
    see_specs(page, "Comfort", "Schrägheck", "5")
    print("Schnell-Anlage gespeichert und über die Ausstattungslinie im Bestand gefunden.")

    page.goto(base + "/fahrzeuge")

    trigger = page.get_by_role("button", name="Neues Fahrzeug", exact=True).first
    trigger.click()
    dialog = page.get_by_role("dialog", name="Neues Fahrzeug")
    assert dialog.bounding_box()["width"] >= 700
    identity = [dialog.get_by_label(label, exact=True).locator("xpath=../label").bounding_box() for label in ("Marke *", "Modell *", "Ausstattungslinie", "Farbe")]
    assert max(field["y"] for field in identity) - min(field["y"] for field in identity) < 1
    assert max(field["height"] for field in identity) - min(field["height"] for field in identity) < 1
    assert identity[1]["width"] > identity[3]["width"]
    for label in ("1. Inv.", "Türen", "Kilometer", "Verkaufspreis", "Farbe"):
        assert dialog.get_by_label(label, exact=True).bounding_box()["width"] <= 145
    expect(dialog.get_by_label("Türen", exact=True).locator("option")).to_have_text(["–", "2", "3", "4", "5"])
    model = f"Yaris Fokus {suffix}"
    for label, choice in (("Marke *", imported), ("Treibstoff", "Elektro"), ("Getriebe", "Automat"), ("Farbe", "Blau")):
        field = dialog.get_by_label(label, exact=True)
        field.select_option(label=choice)
        expect(field).to_have_value(choice)
    dialog.get_by_label("Marke *", exact=True).focus()
    page.keyboard.press("Tab")
    expect(dialog.get_by_label("Modell *", exact=True)).to_be_focused()
    type_text(dialog.get_by_label("Modell *", exact=True), model)
    enter_specs(dialog, "Active", "Kombi", "5", door_label="Türen")
    dialog.get_by_label("1. Inv.", exact=True).fill("2020-05-06")
    dialog.get_by_label("Kilometer", exact=True).fill("129340")
    type_text(dialog.get_by_label("Verkaufspreis", exact=True), "12349.50")
    png = b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==")
    names = ("front.png", "heck.png")
    dialog.get_by_label("Fahrzeugfotos", exact=True).set_input_files([
        {"name": name, "mimeType": "image/png", "buffer": png} for name in names
    ])
    expect(dialog.get_by_text(", ".join(names), exact=True)).to_be_visible()
    create = dialog.get_by_role("button", name="Anlegen", exact=True)
    create.focus()
    page.keyboard.press("Tab")
    expect(dialog.get_by_role("button", name="Schliessen")).to_be_focused()
    page.keyboard.press("Shift+Tab")
    expect(create).to_be_focused()
    vehicle = save(page, create, "/api/vehicles")
    assert (vehicle["make"], vehicle["fuel"], vehicle["transmission"], vehicle["color"]) == (imported, "Elektro", "Automat", "Blau")
    assert vehicle["targetSalePrice"] == 12349.5
    assert vehicle["firstRegistration"].startswith("2020-05-06")
    assert vehicle["mileageKm"] == 129340
    expect(page.get_by_role("heading", name=f"{imported} {model}", exact=True)).to_be_visible()
    for name in names:
        expect(page.get_by_role("img", name=name, exact=True)).to_be_visible()
        page.wait_for_function("(name) => [...document.images].some(img => img.alt === name && img.naturalWidth > 0)", arg=name)
    see_specs(page, "Active", "Kombi", "5")
    page.set_viewport_size({"width": 960, "height": 600})
    page.get_by_role("button", name="Bearbeiten", exact=True).first.click()
    editing = page.get_by_role("dialog", name="Fahrzeugdaten bearbeiten")
    expect(editing.get_by_label("Marke *", exact=True)).to_have_value(imported)
    expect(editing.get_by_label("Treibstoff", exact=True)).to_have_value("Elektro")
    expect(editing.get_by_label("Getriebe", exact=True)).to_have_value("Automat")
    expect(editing.get_by_label("Farbe", exact=True)).to_have_value("Blau")
    expect(editing.get_by_label("Erste Inverkehrtsetzung", exact=True)).to_have_value("2020-05-06")
    expect(editing.get_by_label("Kilometer", exact=True)).to_have_value("129340")
    editing.get_by_label("Marke *", exact=True).select_option(label=manual)
    editing.get_by_label("Farbe", exact=True).select_option(label="Grün")
    enter_specs(editing, "Premium", "SUV / Geländewagen", "4")
    expect(editing.get_by_label("Kennzeichen", exact=True)).to_have_count(0)
    editing.get_by_role("button", name="Speichern", exact=True).click()
    expect(editing).not_to_be_visible()
    expect(page.get_by_role("heading", name=f"{manual} {model}", exact=True)).to_be_visible()
    expect(page.get_by_text("Grün", exact=True)).to_be_visible()
    page.reload()
    see_specs(page, "Premium", "SUV / Geländewagen", "4")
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

    phone = browser.new_page(viewport={"width": 320, "height": 640}, is_mobile=True, has_touch=True)
    login(phone)
    phone.goto(base + "/fahrzeuge")
    phone.get_by_role("button", name="Neues Fahrzeug", exact=True).first.tap()
    mobile_create = phone.get_by_role("dialog", name="Neues Fahrzeug")
    mobile_identity = [mobile_create.get_by_label(label, exact=True).bounding_box() for label in ("Marke *", "Modell *", "Ausstattungslinie", "Farbe")]
    assert all(field["width"] >= 270 for field in mobile_identity)
    assert all(first["y"] < second["y"] for first, second in zip(mobile_identity, mobile_identity[1:]))
    mobile_create.get_by_role("button", name="Schliessen").tap()
    phone.goto(base + f"/fahrzeuge/{vehicle['id']}")
    phone.get_by_role("button", name="Bearbeiten", exact=True).first.tap()
    mobile = phone.get_by_role("dialog", name="Fahrzeugdaten bearbeiten")
    assert mobile.bounding_box()["width"] == 320
    dropdown = mobile.get_by_label("Treibstoff", exact=True)
    dropdown.select_option(label="Plug-in-Hybrid (Benzin)")
    assert dropdown.bounding_box()["width"] >= 270
    assert mobile.locator(".modal-content").evaluate("(el) => el.scrollWidth <= el.clientWidth")
    price = mobile.get_by_label("Verkaufspreis", exact=True)
    price.tap()
    phone.set_viewport_size({"width": 320, "height": 380})
    expect(price).to_be_in_viewport(ratio=1)
    expect(mobile.get_by_role("button", name="Schliessen")).to_be_in_viewport(ratio=1)
    price.fill("12990")
    mobile.get_by_role("button", name="Speichern", exact=True).tap()
    expect(mobile).not_to_be_visible()
    expect(phone.get_by_text("Plug-in-Hybrid (Benzin)", exact=True)).to_be_visible()
    expect(phone.locator("dt").filter(has_text="Verkaufspreis").locator("xpath=../dd")).to_contain_text("990")
    print("Schmalen Handydialog ohne horizontales Scrollen geprüft, Eingaben per Touch gespeichert.")
    browser.close()
