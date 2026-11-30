import { VehicleSelect } from "../components/VehicleSelect";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  ArrowLeft,
  ArrowRight,
  Camera,
  Check,
  CheckCircle2,
  FileText,
  Loader2,
  Mic,
  Printer,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { ApiError, api, apiDownload } from "../lib/api";
import {
  EQUIPMENT_CATALOG,
  SELLABILITY_LABELS,
  vehicleModelName,
  type AusweisExtract,
  type GeneratedDocumentInfo,
  type PurchasePaymentMethod,
  type Sellability,
  type VehicleDetail,
} from "../lib/types";
import { Alert, Button, Card, Field, Input, Select, Spinner } from "../components/ui";

// Mobile Schnell-Anlage am Fahrzeug: der Händler erledigt den ganzen Ankauf
// auf dem Handy — Fahrzeug + Fahrzeugausweis (KI liest aus), Fotos (automatisch
// hochgeladen), Ausstattung (diktierbar), Ankaufspreis — und drückt am Ende
// «Ankaufvertrag», der das PDF erzeugt und zum Drucken/Teilen freigibt.

const MAX_FILE_BYTES = 8 * 1024 * 1024;
const STEPS = ["Fahrzeug & Ausweis", "Fotos", "Ausstattung", "Ankauf & Vertrag"] as const;

type AusweisStatus = "idle" | "reading" | "done" | "unavailable" | "error";

/** Bild verkleinern (max. Kantenlänge), damit Uploads klein bleiben. */
async function downscaleImage(file: File, maxEdge: number): Promise<Blob> {
  if (!file.type.startsWith("image/")) return file;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
    if (scale >= 1) {
      bitmap.close();
      return file;
    }
    const w = Math.round(bitmap.width * scale);
    const h = Math.round(bitmap.height * scale);
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    ctx?.drawImage(bitmap, 0, 0, w, h);
    bitmap.close();
    if (!ctx) return file;
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.82));
    return blob ?? file;
  } catch {
    return file;
  }
}

export default function SchnellAnlage() {
  const navigate = useNavigate();

  // Formularzustand
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  const [make, setMake] = useState("");
  const [model, setModel] = useState("");
  const [trimLevel, setTrimLevel] = useState("");
  const [bodyStyle, setBodyStyle] = useState("");
  const [doorCount, setDoorCount] = useState("");
  const [mileageKm, setMileageKm] = useState("");
  const [firstRegistration, setFirstRegistration] = useState("");
  const [color, setColor] = useState("");
  const [fuel, setFuel] = useState("");
  const [transmission, setTransmission] = useState("");
  const [chassisNumber, setChassisNumber] = useState("");
  const [halter, setHalter] = useState("");
  const [leasing, setLeasing] = useState(false);
  const [sellability, setSellability] = useState<Sellability>("UNBEKANNT");
  const [equipment, setEquipment] = useState<string[]>([]);

  // Fahrzeugausweis
  const [ausweisFile, setAusweisFile] = useState<File | null>(null);
  const [storedAusweis, setStoredAusweis] = useState<File | null>(null);
  const [ausweisStatus, setAusweisStatus] = useState<AusweisStatus>("idle");
  const [ausweisInfo, setAusweisInfo] = useState<string | null>(null);
  const [extracted, setExtracted] = useState<AusweisExtract | null>(null);

  // Fotos
  const [photos, setPhotos] = useState<{ id: string; url: string }[]>([]);
  const photoUrls = useRef(new Set<string>());
  const [uploadingPhotos, setUploadingPhotos] = useState(false);

  // Ankauf
  const [sellerName, setSellerName] = useState("");
  const [sellerPhone, setSellerPhone] = useState("");
  const [purchasePrice, setPurchasePrice] = useState("");
  const [paymentMethod, setPaymentMethod] = useState<PurchasePaymentMethod>("UEBERWEISUNG");

  // Ergebnis
  const [vehicleId, setVehicleId] = useState<string | null>(null);
  const [dealId, setDealId] = useState<string | null>(null);
  const [sellerContactId, setSellerContactId] = useState<string | null>(null);
  const [contract, setContract] = useState<GeneratedDocumentInfo | null>(null);

  // Diktat (Web Speech API, wo verfügbar)
  const recognitionRef = useRef<{ stop: () => void } | null>(null);
  const [dictating, setDictating] = useState(false);
  const dictationSupported = useMemo(
    () => typeof window !== "undefined" && Boolean((window as unknown as Record<string, unknown>).SpeechRecognition || (window as unknown as Record<string, unknown>).webkitSpeechRecognition),
    [],
  );
  useEffect(() => {
    const urls = photoUrls.current;
    return () => {
      recognitionRef.current?.stop();
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
    };
  }, []);

  function applyExtract(e: AusweisExtract) {
    setExtracted(e);
    if (e.chassisNumber) setChassisNumber(e.chassisNumber);
    if (e.halter) setHalter(e.halter);
    if (e.make) setMake(e.make);
    if (e.model || e.variant) setModel((previous) => vehicleModelName(e.model || previous, e.variant));
    if (e.firstRegistration && /^\d{4}(?:-\d{2}-\d{2})?$/.test(e.firstRegistration)) {
      setFirstRegistration(e.firstRegistration.length === 4 ? `${e.firstRegistration}-01-01` : e.firstRegistration);
    }
    if (e.color) setColor(e.color);
    if (e.fuel) setFuel(e.fuel);
    if (e.transmission) setTransmission(e.transmission);
    if (e.mileageKm != null) setMileageKm(String(e.mileageKm));
    setLeasing(Boolean(e.leasing));
  }

  function onAusweisChosen(file: File | null) {
    if (!file) return;
    setPageError(null);
    if (file.size > MAX_FILE_BYTES) {
      setPageError("Der Fahrzeugausweis ist grösser als 8 MB.");
      return;
    }
    setAusweisFile(file);
    setAusweisStatus("idle");
    setAusweisInfo(null);
    setExtracted(null);
  }

  async function readAusweis() {
    if (!ausweisFile) return;
    setAusweisStatus("reading");
    setAusweisInfo(null);
    try {
      const blob = await downscaleImage(ausweisFile, 1280);
      const body = new FormData();
      body.append("ausweis", blob, "ausweis.jpg");
      const data = await api<AusweisExtract>("/ai/extract-ausweis", { method: "POST", body });
      applyExtract(data);
      setAusweisStatus("done");
      setAusweisInfo(`KI-Auslesung: ${Math.round(data.confidence * 100)} % sicher. Bitte prüfen.`);
    } catch (err) {
      if (err instanceof ApiError && err.status === 503) {
        setAusweisStatus("unavailable");
        setAusweisInfo("KI-Auslesung ist nicht konfiguriert (API-Key fehlt). Bitte die Felder selbst prüfen.");
      } else {
        setAusweisStatus("error");
        setAusweisInfo(err instanceof Error ? err.message : "Auslesung fehlgeschlagen.");
      }
    }
  }

  async function saveVehicle(): Promise<string> {
    const body = {
      make: make.trim(),
      model: model.trim(),
      trimLevel,
      bodyStyle,
      doorCount,
      chassisNumber: chassisNumber.trim() || null,
      firstRegistration: firstRegistration || null,
      mileageKm: mileageKm ? Number(mileageKm) : null,
      color: color.trim() || null,
      fuel: fuel.trim() || null,
      transmission: transmission.trim() || null,
      halter: halter.trim() || null,
      leasing,
      sellability,
      equipment,
    };
    const v = await api<VehicleDetail>(vehicleId ? `/vehicles/${vehicleId}` : "/vehicles", {
      method: vehicleId ? "PUT" : "POST", body: JSON.stringify(body),
    });
    setVehicleId(v.id);
    return v.id;
  }

  async function nextFromFahrzeug() {
    setPageError(null);
    if (!make.trim() || !model.trim()) {
      setPageError("Bitte Marke und Modell erfassen.");
      return;
    }
    setBusy(true);
    try {
      const id = await saveVehicle();
      if (ausweisFile && ausweisFile !== storedAusweis) {
        const body = new FormData();
        body.append("kind", "FAHRZEUGAUSWEIS");
        body.append("file", ausweisFile);
        await api(`/vehicles/${id}/documents`, { method: "POST", body });
        setStoredAusweis(ausweisFile);
      }
      setStep(1);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Anlegen fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  async function addPhotos(files: FileList | null) {
    if (!files?.length || !vehicleId) return;
    setUploadingPhotos(true);
    setPageError(null);
    try {
      for (const file of Array.from(files)) {
        if (file.size > MAX_FILE_BYTES) {
          setPageError(`«${file.name}» ist grösser als 8 MB.`);
          continue;
        }
        const blob = await downscaleImage(file, 1600);
        const body = new FormData();
        body.append("file", blob, blob === file ? file.name : file.name.replace(/\.[^.]+$/, "") + ".jpg");
        const photo = await api<{ id: string; filename: string }>(`/vehicles/${vehicleId}/photos`, { method: "POST", body });
        const url = URL.createObjectURL(blob);
        photoUrls.current.add(url);
        setPhotos((prev) => [...prev, { id: photo.id, url }]);
      }
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Upload fehlgeschlagen.");
    } finally {
      setUploadingPhotos(false);
    }
  }

  async function removePhoto(photo: { id: string; url: string }) {
    if (!vehicleId) return;
    setUploadingPhotos(true);
    setPageError(null);
    try {
      await api(`/vehicles/${vehicleId}/photos/${photo.id}`, { method: "DELETE" });
      URL.revokeObjectURL(photo.url);
      photoUrls.current.delete(photo.url);
      setPhotos((prev) => prev.filter((entry) => entry.id !== photo.id));
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Foto konnte nicht entfernt werden.");
    } finally {
      setUploadingPhotos(false);
    }
  }

  function toggleEquipment(item: string) {
    setEquipment((prev) => (prev.includes(item) ? prev.filter((e) => e !== item) : [...prev, item]));
  }

  function startDictation() {
    const SR = (window as unknown as Record<string, unknown>).SpeechRecognition || (window as unknown as Record<string, unknown>).webkitSpeechRecognition;
    if (!SR) return;
    const Ctor = SR as new () => {
      lang: string;
      continuous: boolean;
      interimResults: boolean;
      onresult: (ev: { results: { 0: { 0: { transcript: string } } } }) => void;
      onend: () => void;
      start: () => void;
      stop: () => void;
    };
    const rec = new Ctor();
    rec.lang = "de-CH";
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const text = ev.results[0][0].transcript.toLowerCase();
      const matches = EQUIPMENT_CATALOG.filter((item) => {
        const key = item.toLowerCase().split(/[\s(/]+/)[0] ?? "";
        return key.length >= 3 && text.includes(key);
      });
      if (matches.length) setEquipment((prev) => Array.from(new Set([...prev, ...matches])));
    };
    rec.onend = () => setDictating(false);
    recognitionRef.current = rec;
    rec.start();
    setDictating(true);
  }

  function stopDictation() {
    recognitionRef.current?.stop();
    setDictating(false);
  }

  async function saveDetailsAndContinue() {
    if (!vehicleId) return;
    if (dictating) stopDictation();
    setBusy(true);
    setPageError(null);
    try {
      await api(`/vehicles/${vehicleId}`, {
        method: "PUT",
        body: JSON.stringify({
          mileageKm: mileageKm ? Number(mileageKm) : null,
          color: color.trim() || null,
          fuel: fuel.trim() || null,
          transmission: transmission.trim() || null,
          equipment,
          sellability,
          halter: halter.trim() || null,
          leasing,
        }),
      });
      setStep(3);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Speichern fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  async function createContract() {
    if (!vehicleId) return;
    setPageError(null);
    if (!purchasePrice || Number(purchasePrice) <= 0) {
      setPageError("Bitte einen Ankaufspreis erfassen.");
      return;
    }
    if (!sellerName.trim()) {
      setPageError("Bitte den Namen der Verkäuferin oder des Verkäufers erfassen.");
      return;
    }
    setBusy(true);
    try {
      let sellerId = sellerContactId;
      if (!sellerId) {
        const contact = await api<{ id: string }>("/contacts", {
          method: "POST",
          body: JSON.stringify({
            type: "PRIVAT",
            firstName: sellerName.trim().split(/\s+/)[0] ?? sellerName.trim(),
            lastName: sellerName.trim().split(/\s+/).slice(1).join(" "),
            phone: sellerPhone.trim() || undefined,
          }),
        });
        sellerId = contact.id;
        setSellerContactId(sellerId);
      }
      const deal = await api<{ id: string }>(dealId ? `/purchases/${dealId}` : `/vehicles/${vehicleId}/purchase`, {
        method: dealId ? "PUT" : "POST",
        body: JSON.stringify({
          sellerId,
          channel: "PERSOENLICH",
          paymentMethod,
          purchasePrice: Number(purchasePrice),
        }),
      });
      setDealId(deal.id);
      const doc = await api<GeneratedDocumentInfo>(`/purchases/${deal.id}/contract-pdf`, { method: "POST" });
      await api(`/purchases/${deal.id}`, { method: "PUT", body: JSON.stringify({ status: "ABGESCHLOSSEN" }) });
      setContract(doc);
      await apiDownload(`/documents/${doc.id}`, `${doc.title}.pdf`);
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "Vertrag fehlgeschlagen.");
    } finally {
      setBusy(false);
    }
  }

  // ── Ergebnisansicht ──────────────────────────────────────────────────────
  if (contract && vehicleId) {
    return (
      <div className="mx-auto max-w-xl space-y-5">
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-6 text-center">
          <CheckCircle2 size={40} className="mx-auto text-emerald-600" />
          <h1 className="mt-3 text-xl font-semibold text-slate-900">Ankauf erfasst</h1>
          <p className="mt-2 text-sm text-slate-600">
            {make} {model} ist im System. Der Ankaufvertrag wurde erzeugt und zum Drucken/Teilen freigegeben.
          </p>
        </div>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Button onClick={() => apiDownload(`/documents/${contract.id}`, `${contract.title}.pdf`)}>
            <Printer size={16} /> Vertrag erneut drucken
          </Button>
          <Button variant="secondary" onClick={() => navigate(`/fahrzeuge/${vehicleId}`)}>
            <ArrowRight size={16} /> Fahrzeug öffnen
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-xl space-y-5 pb-10">
      <header className="flex items-center gap-2">
        <Link to="/" className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700" aria-label="Zurück">
          <ArrowLeft size={18} />
        </Link>
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Schnell-Anlage</h1>
          <p className="text-xs text-slate-500">Schritt {step + 1} von {STEPS.length} · {STEPS[step]}</p>
        </div>
      </header>

      {/* Fortschrittsbalken */}
      <div className="flex gap-1">
        {STEPS.map((_, i) => (
          <div key={i} className={`h-1.5 flex-1 rounded-full ${i <= step ? "bg-amber-400" : "bg-slate-200"}`} />
        ))}
      </div>

      {pageError ? <Alert kind="error">{pageError}</Alert> : null}

      {/* Schritt 0: Fahrzeug & Ausweis */}
      {step === 0 ? (
        <Card className="space-y-4 p-5">
          <Field label="Fahrzeugausweis fotografieren">
            <label className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-300 p-5 text-center hover:border-amber-400">
              {ausweisStatus === "reading" ? (
                <>
                  <Loader2 size={24} className="animate-spin text-amber-500" />
                  <span className="text-sm text-slate-600">KI liest den Ausweis aus …</span>
                </>
              ) : (
                <>
                  <Camera size={24} className="text-slate-400" />
                  <span className="text-sm font-medium text-slate-700">{ausweisFile ? "Ausweis erneut fotografieren" : "Ausweis fotografieren"}</span>
                  <span className="text-xs text-slate-500">{ausweisFile?.name ?? "Foto im Fahrzeugdossier ablegen"}</span>
                </>
              )}
              <input
                type="file"
                accept="image/*"
                capture="environment"
                disabled={busy || ausweisStatus === "reading"}
                className="hidden"
                onChange={(e) => {
                  void onAusweisChosen(e.target.files?.[0] ?? null);
                  e.target.value = "";
                }}
              />
            </label>
            {ausweisFile && ausweisStatus !== "done" ? (
              <div className="mt-2 space-y-1">
                <Button type="button" size="sm" variant="secondary" onClick={() => void readAusweis()} disabled={busy || ausweisStatus === "reading"}>
                  <Sparkles size={14} /> Mit KI auslesen
                </Button>
                <p className="text-xs text-slate-500">Für die Auslesung wird das Foto an den konfigurierten KI-Anbieter übertragen.</p>
              </div>
            ) : null}
            {ausweisInfo ? (
              <p className={`mt-2 text-xs ${ausweisStatus === "done" ? "text-emerald-700" : ausweisStatus === "unavailable" ? "text-amber-700" : "text-rose-600"}`}>
                {ausweisInfo}
              </p>
            ) : null}
          </Field>

          <div className="grid grid-cols-2 gap-3">
            <Field label="Marke *">
              <VehicleSelect field="make" value={make} onChange={(e) => setMake(e.target.value)} />
            </Field>
            <Field label="Modell *">
              <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder="Golf 1.5 eTSI Life" maxLength={240} />
            </Field>
            <Field label="Kilometerstand">
              <Input type="number" min={0} value={mileageKm} onChange={(e) => setMileageKm(e.target.value)} placeholder="45300" />
            </Field>
            <Field label="Erste Inverkehrtsetzung">
              <Input type="date" value={firstRegistration} onChange={(e) => setFirstRegistration(e.target.value)} />
            </Field>
            <Field label="Stammnummer (CHID)">
              <Input value={chassisNumber} onChange={(e) => setChassisNumber(e.target.value)} placeholder="WVGZZZ…" />
            </Field>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Field label="Ausstattungslinie">
              <Input value={trimLevel} onChange={(e) => setTrimLevel(e.target.value)} placeholder="Comfort" maxLength={120} />
            </Field>
            <Field label="Karosserieform">
              <VehicleSelect field="bodyStyle" value={bodyStyle} onChange={(e) => setBodyStyle(e.target.value)} />
            </Field>
            <Field label="Anzahl Türen">
              <VehicleSelect field="doorCount" value={doorCount} onChange={(e) => setDoorCount(e.target.value)} />
            </Field>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Field label="Halter">
              <Input value={halter} onChange={(e) => setHalter(e.target.value)} placeholder="Name / Firma" />
            </Field>
            <Field label="Leasing">
              <Select value={leasing ? "ja" : "nein"} onChange={(e) => setLeasing(e.target.value === "ja")}>
                <option value="nein">Nein</option>
                <option value="ja">Ja</option>
              </Select>
            </Field>
          </div>

          <Button className="w-full" onClick={nextFromFahrzeug} disabled={busy || ausweisStatus === "reading"}>
            {busy ? <Spinner label="Wird angelegt …" /> : <><ArrowRight size={16} /> Anlegen & weiter</>}
          </Button>
        </Card>
      ) : null}

      {/* Schritt 1: Fotos */}
      {step === 1 ? (
        <Card className="space-y-4 p-5">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium text-slate-700">Fotos schiessen</p>
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-slate-900 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-800">
              {uploadingPhotos ? <Loader2 size={14} className="animate-spin" /> : <Camera size={14} />} Kamera
              <input
                type="file"
                accept="image/*"
                capture="environment"
                multiple
                className="hidden"
                onChange={(e) => {
                  void addPhotos(e.target.files);
                  e.target.value = "";
                }}
              />
            </label>
          </div>
          {photos.length ? (
            <div className="grid grid-cols-3 gap-2">
              {photos.map((p, i) => (
                <div key={p.url} className="group relative">
                  <img src={p.url} alt={`Foto ${i + 1}`} className="aspect-square w-full rounded-lg object-cover ring-1 ring-slate-200" />
                  <button
                    type="button"
                    title="Entfernen"
                    disabled={uploadingPhotos}
                    onClick={() => void removePhoto(p)}
                    className="absolute right-1 top-1 rounded bg-slate-950/70 p-1 text-white"
                  >
                    <Trash2 size={12} />
                  </button>
                  <span className="absolute bottom-1 left-1 rounded bg-emerald-600/90 px-1.5 py-0.5 text-[0.625rem] font-semibold text-white">
                    <Check size={10} className="inline" /> im System
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-slate-500">Noch keine Fotos. Mit «Kamera» schiessen — sie werden sofort hochgeladen.</p>
          )}
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setStep(0)} disabled={busy}>
              <ArrowLeft size={16} /> Zurück
            </Button>
            <Button className="flex-1" onClick={() => setStep(2)} disabled={busy || uploadingPhotos}>
              <ArrowRight size={16} /> Weiter
            </Button>
          </div>
        </Card>
      ) : null}

      {/* Schritt 2: Ausstattung */}
      {step === 2 ? (
        <Card className="space-y-4 p-5">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium text-slate-700">Ausstattung</p>
            {dictationSupported ? (
              <Button size="sm" variant={dictating ? "danger" : "secondary"} onClick={dictating ? stopDictation : startDictation}>
                <Mic size={14} /> {dictating ? "Stopp" : "Diktieren"}
              </Button>
            ) : null}
          </div>
          {dictating ? <p className="text-xs text-amber-600">Diktat läuft … sprich Ausstattungsmerkmale deutlich.</p> : null}
          <div className="flex flex-wrap gap-1.5">
            {EQUIPMENT_CATALOG.map((item) => {
              const active = equipment.includes(item);
              return (
                <button
                  key={item}
                  type="button"
                  onClick={() => toggleEquipment(item)}
                  className={`rounded-full px-2.5 py-1 text-xs font-medium ring-1 transition-colors ${
                    active ? "bg-slate-900 text-white ring-slate-900" : "bg-white text-slate-600 ring-slate-200 hover:bg-slate-50"
                  }`}
                >
                  {item}
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <Field label="Farbe">
              <VehicleSelect field="color" value={color} onChange={(e) => setColor(e.target.value)} />
            </Field>
            <Field label="Treibstoff">
              <VehicleSelect field="fuel" value={fuel} onChange={(e) => setFuel(e.target.value)} />
            </Field>
            <Field label="Getriebe">
              <VehicleSelect field="transmission" value={transmission} onChange={(e) => setTransmission(e.target.value)} />
            </Field>
          </div>

          <Field label="Verkäuflichkeit (Erfahrung)">
            <Select value={sellability} onChange={(e) => setSellability(e.target.value as Sellability)}>
              {(Object.keys(SELLABILITY_LABELS) as Sellability[]).map((s) => (
                <option key={s} value={s}>{SELLABILITY_LABELS[s]}</option>
              ))}
            </Select>
          </Field>

          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setStep(1)} disabled={busy}>
              <ArrowLeft size={16} /> Zurück
            </Button>
            <Button className="flex-1" onClick={saveDetailsAndContinue} disabled={busy}>
              {busy ? <Spinner label="Speichert …" /> : <><ArrowRight size={16} /> Weiter</>}
            </Button>
          </div>
        </Card>
      ) : null}

      {/* Schritt 3: Ankauf & Vertrag */}
      {step === 3 ? (
        <Card className="space-y-4 p-5">
          <p className="text-sm font-medium text-slate-700">Ankauf abschliessen</p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Verkäufer/in (Name)">
              <Input value={sellerName} onChange={(e) => setSellerName(e.target.value)} placeholder="Vorname Nachname" />
            </Field>
            <Field label="Telefon Verkäufer/in">
              <Input type="tel" value={sellerPhone} onChange={(e) => setSellerPhone(e.target.value)} placeholder="079 …" />
            </Field>
          </div>
          <Field label="Ankaufspreis (CHF) *">
            <Input type="number" min={0} step={0.01} value={purchasePrice} onChange={(e) => setPurchasePrice(e.target.value)} placeholder="12000" />
          </Field>
          <Field label="Zahlungsart">
            <Select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value as PurchasePaymentMethod)}>
              <option value="UEBERWEISUNG">Banküberweisung</option>
              <option value="BAR">Barzahlung</option>
              <option value="EINTAUSCH">Eintausch / Verrechnung</option>
            </Select>
          </Field>

          {extracted ? (
            <div className="rounded-xl bg-slate-50 p-3 text-xs text-slate-600">
              <span className="inline-flex items-center gap-1 font-semibold text-slate-700"><Sparkles size={13} /> KI-Auslesung</span>
              <span className="ml-1">Stammnummer, Halter und Leasing wurden übernommen und können oben geprüft werden.</span>
            </div>
          ) : null}

          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => setStep(2)} disabled={busy}>
              <ArrowLeft size={16} /> Zurück
            </Button>
            <Button className="flex-1" onClick={createContract} disabled={busy}>
              {busy ? <Spinner label="Vertrag wird erstellt …" /> : <><FileText size={16} /> Ankaufvertrag</>}
            </Button>
          </div>
          <p className="flex items-center justify-center gap-1.5 text-xs text-slate-400">
            <Upload size={12} /> Fahrzeug, Fotos und Ausweis sind bereits im System.
          </p>
        </Card>
      ) : null}
    </div>
  );
}
