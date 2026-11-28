import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { CONTACT_TYPE_LABELS, type Contact, type ContactType } from "../lib/types";
import { Alert, Button, Field, Input, Modal } from "./ui";

// Kontakt-Stammformular (anlegen/bearbeiten) — von Kunden.tsx und
// Kundendetail.tsx geteilt genutzt, damit Notizen, Nummern und Adresse
// überall gleich gepflegt werden können.

export interface ContactFormValues {
  type: ContactType;
  firstName: string;
  lastName: string;
  companyName: string;
  email: string;
  phone: string;
  mobile: string;
  street: string;
  zip: string;
  city: string;
  notes: string;
}

const emptyForm: ContactFormValues = {
  type: "PRIVAT",
  firstName: "",
  lastName: "",
  companyName: "",
  email: "",
  phone: "",
  mobile: "",
  street: "",
  zip: "",
  city: "",
  notes: "",
};

function toForm(c: Contact): ContactFormValues {
  return {
    type: c.type,
    firstName: c.firstName ?? "",
    lastName: c.lastName ?? "",
    companyName: c.companyName ?? "",
    email: c.email ?? "",
    phone: c.phone ?? "",
    mobile: c.mobile ?? "",
    street: c.street ?? "",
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
    onSubmit(form);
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
          <Field label="Firmenname *">
            <Input value={form.companyName} onChange={(e) => setForm({ ...form, companyName: e.target.value })} required />
          </Field>
        ) : (
          <div className="grid grid-cols-2 gap-3">
            <Field label="Vorname *">
              <Input value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} required />
            </Field>
            <Field label="Nachname *">
              <Input value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} required />
            </Field>
          </div>
        )}
        <div className="grid grid-cols-3 gap-3">
          <Field label="Mobil">
            <Input value={form.mobile} onChange={(e) => setForm({ ...form, mobile: e.target.value })} />
          </Field>
          <Field label="Telefon">
            <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
          </Field>
          <Field label="E-Mail">
            <Input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </Field>
        </div>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Strasse">
            <Input value={form.street} onChange={(e) => setForm({ ...form, street: e.target.value })} />
          </Field>
          <Field label="PLZ">
            <Input value={form.zip} onChange={(e) => setForm({ ...form, zip: e.target.value })} />
          </Field>
          <Field label="Ort">
            <Input value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} />
          </Field>
        </div>
        <Field label="Notizen" hint="Freitext, der auf der Kundendetail-Karte erscheint — z. B. Kaufhistorie oder Vereinbarungen.">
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
