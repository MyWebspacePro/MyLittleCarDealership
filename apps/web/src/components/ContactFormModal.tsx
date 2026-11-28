import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { CONTACT_TYPE_LABELS, SALUTATION_LABELS, type Contact, type ContactSalutation, type ContactType } from "../lib/types";
import { Alert, Button, Field, Input, Modal, Select } from "./ui";

// Kontakt-Stammformular (anlegen/bearbeiten) — von Kunden.tsx und
// Kundendetail.tsx geteilt genutzt. Feldreihenfolge wie auf der
// Kontakt-Karte: Anrede/Name bzw. Firma/Ansprechpartner, Adresse,
// Telefon/Mobil (mit WhatsApp-Flag)/E-Mail, Notizen.

export interface ContactFormValues {
  type: ContactType;
  salutation: ContactSalutation | "";
  firstName: string;
  lastName: string;
  companyName: string;
  contactPerson: string;
  email: string;
  phone: string;
  mobile: string;
  whatsapp: boolean;
  street: string;
  addressExtra: string;
  zip: string;
  city: string;
  notes: string;
}

const emptyForm: ContactFormValues = {
  type: "PRIVAT",
  salutation: "",
  firstName: "",
  lastName: "",
  companyName: "",
  contactPerson: "",
  email: "",
  phone: "",
  mobile: "",
  whatsapp: false,
  street: "",
  addressExtra: "",
  zip: "",
  city: "",
  notes: "",
};

function toForm(c: Contact): ContactFormValues {
  return {
    type: c.type,
    salutation: c.salutation ?? "",
    firstName: c.firstName ?? "",
    lastName: c.lastName ?? "",
    companyName: c.companyName ?? "",
    contactPerson: c.contactPerson ?? "",
    email: c.email ?? "",
    phone: c.phone ?? "",
    mobile: c.mobile ?? "",
    whatsapp: c.whatsapp ?? false,
    street: c.street ?? "",
    addressExtra: c.addressExtra ?? "",
    zip: c.zip ?? "",
    city: c.city ?? "",
    notes: c.notes ?? "",
  };
}

interface Props {
  open: boolean;
  /** null = neuen Kunden anlegen, sonst bearbeiten (vorausgefüllt) */
  contact: Contact | null;
  pending?: boolean;
  error?: string | null;
  onClose: () => void;
  onSubmit: (values: ContactFormValues) => void;
}

export default function ContactFormModal({ open, contact, pending, error, onClose, onSubmit }: Props) {
  const [form, setForm] = useState<ContactFormValues>(emptyForm);

  // Beim Öffnen zurücksetzen bzw. aus dem Kontakt vorausfüllen.
  useEffect(() => {
    if (open) setForm(contact ? toForm(contact) : emptyForm);
  }, [open, contact]);

  function submit(event: FormEvent) {
    event.preventDefault();
    onSubmit({
      ...form,
      salutation: form.type === "PRIVAT" && form.salutation ? form.salutation : "",
    });
  }

  return (
    <Modal
      open={open}
      title={contact ? "Kontakt bearbeiten" : "Neuer Kunde"}
      description={contact ? undefined : "Privatkunde oder Firma — beide erscheinen bei An- und Verkäufen."}
      onClose={onClose}
    >
      <form onSubmit={submit} className="space-y-4">
        {error ? <Alert>{error}</Alert> : null}
        <div className="flex gap-2">
          {(["PRIVAT", "FIRMA"] as ContactType[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setForm({ ...form, type: t })}
              className={`flex-1 rounded-xl border px-3 py-2 text-sm font-medium transition-colors ${
                form.type === t ? "border-slate-900 bg-slate-900 text-white" : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              {CONTACT_TYPE_LABELS[t]}
            </button>
          ))}
        </div>
        {form.type === "FIRMA" ? (
          <>
            <Field label="Firmenname *">
              <Input value={form.companyName} onChange={(e) => setForm({ ...form, companyName: e.target.value })} required />
            </Field>
            <Field label="Ansprechpartner">
              <Input value={form.contactPerson} onChange={(e) => setForm({ ...form, contactPerson: e.target.value })} placeholder="z. B. R. Keller" />
            </Field>
          </>
        ) : (
          <div className="grid grid-cols-3 gap-3">
            <Field label="Anrede">
              <Select value={form.salutation} onChange={(e) => setForm({ ...form, salutation: e.target.value as ContactSalutation | "" })}>
                <option value="">– Keine –</option>
                {(Object.keys(SALUTATION_LABELS) as ContactSalutation[]).map((s) => (
                  <option key={s} value={s}>{SALUTATION_LABELS[s]}</option>
                ))}
              </Select>
            </Field>
            <Field label="Vorname *">
              <Input value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} required />
            </Field>
            <Field label="Nachname *">
              <Input value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} required />
            </Field>
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Strasse">
            <Input value={form.street} onChange={(e) => setForm({ ...form, street: e.target.value })} />
          </Field>
          <Field label="Adresszusatz" hint="z. B. c/o oder Stockwerk">
            <Input value={form.addressExtra} onChange={(e) => setForm({ ...form, addressExtra: e.target.value })} />
          </Field>
          <Field label="PLZ">
            <Input value={form.zip} onChange={(e) => setForm({ ...form, zip: e.target.value })} />
          </Field>
          <Field label="Ort">
            <Input value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} />
          </Field>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Festnetztelefon">
            <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
          </Field>
          <Field label="Mobiltelefon">
            <Input value={form.mobile} onChange={(e) => setForm({ ...form, mobile: e.target.value })} />
            <label className="mt-1 flex items-center gap-1.5 text-xs text-slate-600">
              <input
                type="checkbox"
                checked={form.whatsapp}
                onChange={(e) => setForm({ ...form, whatsapp: e.target.checked })}
                className="h-3.5 w-3.5 rounded border-slate-300 accent-slate-900"
              />
              WhatsApp-fähig
            </label>
          </Field>
          <Field label="E-Mail-Adresse">
            <Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </Field>
        </div>
        <Field label="Notizen">
          <textarea
            value={form.notes}
            onChange={(e) => setForm({ ...form, notes: e.target.value })}
            rows={3}
            className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm focus:border-slate-500 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
          />
        </Field>
        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Abbrechen
          </Button>
          <Button type="submit" disabled={pending}>
            {pending ? "Speichern …" : "Speichern"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
