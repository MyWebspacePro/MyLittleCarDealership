import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ArrowLeftSquare, ArrowRightSquare, Mail, MessageCircle, Pencil, Phone, Plus, Trash2 } from "lucide-react";
import { api, apiBlob } from "../lib/api";
import {
  chf,
  formatDate,
  formatDateTime,
  whatsappLink,
  CONTACT_TYPE_LABELS,
  COMMUNICATION_DIRECTION_LABELS,
  COMMUNICATION_DIRECTION_STYLES,
  COMMUNICATION_SOURCE_LABELS,
  INVOICE_STATUS_LABELS,
  INVOICE_STATUS_STYLES,
  PAYMENT_METHOD_LABELS,
  formatPhone,
  PURCHASE_CHANNEL_LABELS,
  REMINDER_LEVEL_LABELS,
  SALUTATION_LABELS,
  toLocalDateInput,
  type CommunicationDirection,
  type CommunicationEntry,
  type ContactDetail,
  type CustomerInvoiceInfo,
} from "../lib/types";
import { Alert, Badge, BadgeGroup, Button, Card, CardHeader, EmptyState, Field, Input, Modal, Select, Spinner } from "../components/ui";
import ContactFormModal, { type ContactFormValues } from "../components/ContactFormModal";

// CRM-Kundendetail (Phase H): Stammdaten mit klickbaren Nummern (tel: —
// am Handy Direktwahl, am Mac via Apple Continuity), An-/Verkäufe,
// Rechnungshistorie und die Kommunikations-Timeline.

interface EntryForm {
  channel: string;
  direction: CommunicationDirection;
  subject: string;
  body: string;
  vehicleId: string;
  occurredAt: string;
}

const emptyEntry: EntryForm = { channel: "TELEFON", direction: "AUSGANG", subject: "", body: "", vehicleId: "", occurredAt: "" };

export default function Kundendetail() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [entryModalOpen, setEntryModalOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState<CommunicationEntry | null>(null);
  const [entryForm, setEntryForm] = useState<EntryForm>(emptyEntry);
  const [contactModalOpen, setContactModalOpen] = useState(false);
  const [contactError, setContactError] = useState<string | null>(null);
  const [invoiceView, setInvoiceView] = useState<{ name: string; url: string } | null>(null);
  // Object-URL der Rechnungs-Vorschau beim Ersetzen/Schliessen/Unmount freigeben.
  useEffect(() => {
    return () => {
      if (invoiceView) URL.revokeObjectURL(invoiceView.url);
    };
  }, [invoiceView]);
  const [pageError, setPageError] = useState<string | null>(null);

  const { data: contact, isLoading, isError, error } = useQuery({
    queryKey: ["contact", id],
    queryFn: () => api<ContactDetail>(`/contacts/${id}`),
    enabled: !!id,
  });

  const { data: communications, isLoading: communicationsLoading } = useQuery({
    queryKey: ["communications", id],
    queryFn: () => api<CommunicationEntry[]>(`/contacts/${id}/communications`),
    enabled: !!id,
  });

  const { data: vehicles } = useQuery({
    queryKey: ["vehicles"],
    queryFn: () => api<{ id: string; make: string; model: string; status: string }[]>("/vehicles"),
  });

  function invalidate() {
    void queryClient.invalidateQueries({ queryKey: ["contact", id] });
    void queryClient.invalidateQueries({ queryKey: ["communications", id] });
    void queryClient.invalidateQueries({ queryKey: ["contacts"] });
    void queryClient.invalidateQueries({ queryKey: ["invoices"] });
  }

  const saveEntryMutation = useMutation({
    mutationFn: () => {
      const payload = JSON.stringify({
        channel: entryForm.channel,
        direction: entryForm.direction,
        subject: entryForm.subject || null,
        body: entryForm.body || null,
        vehicleId: entryForm.vehicleId || null,
        occurredAt: entryForm.occurredAt || null,
      });
      return editingEntry
        ? api(`/communications/${editingEntry.id}`, { method: "PUT", body: payload })
        : api(`/contacts/${id}/communications`, { method: "POST", body: payload });
    },
    onSuccess: () => {
      setEntryModalOpen(false);
      setEditingEntry(null);
      setEntryForm(emptyEntry);
      invalidate();
    },
    onError: (err: Error) => setPageError(err.message),
  });

  const deleteEntryMutation = useMutation({
    mutationFn: (entryId: string) => api(`/communications/${entryId}`, { method: "DELETE" }),
    onSuccess: invalidate,
    onError: (err: Error) => setPageError(err.message),
  });

  const saveContactMutation = useMutation({
    mutationFn: (values: ContactFormValues) => api(`/contacts/${id}`, { method: "PUT", body: JSON.stringify(values) }),
    onSuccess: () => {
      setContactModalOpen(false);
      invalidate();
    },
    onError: (err: Error) => setContactError(err.message),
  });

  function openCreateEntry() {
    setPageError(null);
    setEditingEntry(null);
    setEntryForm(emptyEntry);
    setEntryModalOpen(true);
  }

  function openEditEntry(entry: CommunicationEntry) {
    setPageError(null);
    setEditingEntry(entry);
    setEntryForm({
      channel: entry.channel,
      direction: entry.direction,
      subject: entry.subject ?? "",
      body: entry.body ?? "",
      vehicleId: entry.vehicleId ?? "",
      occurredAt: toLocalDateInput(entry.occurredAt),
    });
    setEntryModalOpen(true);
  }

  function submitEntry(event: FormEvent) {
    event.preventDefault();
    setPageError(null);
    saveEntryMutation.mutate();
  }

  /** Zahlungen (EINGANG) zu einer Rechnung — Rechnungen hängen am selben Verkaufsvorgang. */
  function paymentsOf(invoice: CustomerInvoiceInfo) {
    return (contact?.payments ?? []).filter((p) => p.saleId === invoice.saleId && p.direction === "EINGANG");
  }

  /** Klick auf die Rechnung: die komplette Rechnung als PDF in der App öffnen. */
  async function openInvoicePdf(invoice: CustomerInvoiceInfo) {
    try {
      const blob = await apiBlob(`/invoices/${invoice.id}/pdf`);
      setInvoiceView({ name: `${invoice.isCredit ? "Gutschrift" : "Rechnung"}-${invoice.number}.pdf`, url: URL.createObjectURL(blob) });
    } catch (err) {
      setPageError(err instanceof Error ? err.message : "PDF konnte nicht geladen werden");
    }
  }

  if (isLoading) {
    return (
      <div className="grid min-h-[40vh] place-items-center">
        <Spinner label="Kunde wird geladen …" />
      </div>
    );
  }

  if (isError || !contact) {
    return (
      <div className="space-y-4">
        <Link to="/kunden" className="inline-flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-800">
          <ArrowLeft size={15} /> Zurück zu Kunden
        </Link>
        <Alert kind="error">
          Kunde konnte nicht geladen werden: {error instanceof Error ? error.message : "Nicht gefunden"}.
        </Alert>
      </div>
    );
  }

  const phone = contact.phone ? `tel:${formatPhone(contact.phone).replace(/\s/g, "")}` : null;
  const mobile = contact.mobile ? `tel:${formatPhone(contact.mobile).replace(/\s/g, "")}` : null;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <button type="button" onClick={() => navigate("/kunden")} className="mb-1 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-slate-800">
            <ArrowLeft size={14} /> Kunden
          </button>
          <h1 className="text-2xl font-semibold text-slate-900">{contact.displayName}</h1>
          <p className="mt-0.5 text-sm text-slate-500">
            {CONTACT_TYPE_LABELS[contact.type]} · Kunde seit {formatDate(contact.createdAt)}
          </p>
        </div>
        <Button onClick={openCreateEntry}>
          <Plus size={16} /> Kommunikation erfassen
        </Button>
      </div>

      {pageError ? <Alert>{pageError}</Alert> : null}

      <div className="grid gap-4 lg:grid-cols-3">
        {/* Stammdaten + Klick-Kontakte */}
        <Card>
          <CardHeader
            title="Kontakt"
            description="Direkt klickbar: Anrufen, E-Mail, WhatsApp."
            actions={
              <button
                type="button"
                onClick={() => {
                  setContactError(null);
                  setContactModalOpen(true);
                }}
                title="Kontaktdaten bearbeiten"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <Pencil size={15} />
              </button>
            }
          />
          <div className="mt-2 space-y-4 px-5 pb-5 text-sm">
            {/* Adresse */}
            <div className="space-y-1.5">
              {contact.type === "FIRMA" ? (
                <div>
                  <p className="font-semibold text-slate-900">{contact.displayName}</p>
                  {contact.contactPerson ? <p className="text-slate-600">Ansprechpartner: {contact.contactPerson}</p> : null}
                </div>
              ) : (
                <div>
                  {contact.salutation ? <p className="text-xs text-slate-500">{SALUTATION_LABELS[contact.salutation]}</p> : null}
                  <p className="font-semibold text-slate-900">{contact.displayName}</p>
                </div>
              )}
              {contact.street ? <p className="text-slate-600">{contact.street}</p> : null}
              {contact.addressExtra ? <p className="text-slate-600">{contact.addressExtra}</p> : null}
              {contact.zip || contact.city ? (
                <p className="text-slate-600">{[contact.zip, contact.city].filter(Boolean).join(" ")}</p>
              ) : null}
            </div>
            {/* Telefon / E-Mail */}
            <div className="space-y-1.5">
              {contact.phone ? (
                <p className="flex items-center gap-2">
                  <span className="flex w-5 shrink-0 justify-center">
                    <Phone size={15} className="text-slate-400" />
                  </span>
                  <a href={phone ?? "#"} className="text-slate-800 hover:underline">{formatPhone(contact.phone)}</a>
                </p>
              ) : null}
              {contact.mobile ? (
                <p className="flex items-center gap-2">
                  <span className="flex w-5 shrink-0 justify-center">
                    <MessageCircle size={15} className="text-emerald-500" />
                  </span>
                  <a href={mobile ?? "#"} className="text-slate-800 hover:underline">{formatPhone(contact.mobile)}</a>
                  {contact.whatsapp ? (
                    <a href={whatsappLink(formatPhone(contact.mobile))} target="_blank" rel="noreferrer" className="text-xs text-emerald-600 hover:underline">
                      WhatsApp
                    </a>
                  ) : null}
                </p>
              ) : null}
              {contact.email ? (
                <p className="flex items-center gap-2">
                  <span className="flex w-5 shrink-0 justify-center">
                    <Mail size={15} className="text-slate-400" />
                  </span>
                  <a href={`mailto:${contact.email}`} className="text-slate-800 hover:underline">{contact.email}</a>
                </p>
              ) : null}
              {!contact.email && !contact.mobile && !contact.phone ? <p className="text-slate-400">Keine Kontaktdaten erfasst.</p> : null}
            </div>
            {contact.notes ? <p className="whitespace-pre-line rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">{contact.notes}</p> : null}
          </div>
        </Card>

        {/* An-/Verkäufe */}
        <Card>
          <CardHeader title="An-/Verkäufe" description={`${contact.dealCount} Vorgänge`} />
          <div className="mt-2 space-y-1.5 px-5 pb-5 text-sm">
            {contact.purchasesAsSeller.map((purchase) => (
              <Link key={purchase.id} to={`/fahrzeuge/${purchase.vehicle?.id ?? ""}`} className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-slate-50">
                <span className="flex items-center gap-2 text-slate-700">
                  <Badge className="w-28 shrink-0 justify-center bg-amber-50 text-amber-700 ring-amber-200">Ankauf</Badge>
                  <span className="min-w-0 flex-1 truncate">
                    {purchase.vehicle ? `${purchase.vehicle.make} ${purchase.vehicle.model}` : "—"}
                  </span>
                </span>
                <span className="shrink-0 text-slate-500">{chf(purchase.purchasePrice)}</span>
              </Link>
            ))}
            {contact.salesAsBuyer.map((sale) => (
              <Link key={sale.id} to={`/fahrzeuge/${sale.vehicle?.id ?? ""}`} className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-slate-50">
                <span className="flex items-center gap-2 text-slate-700">
                  <Badge className="w-28 shrink-0 justify-center bg-sky-50 text-sky-700 ring-sky-200">Verkauf</Badge>
                  <span className="min-w-0 flex-1 truncate">
                    {sale.vehicle ? `${sale.vehicle.make} ${sale.vehicle.model}` : "—"}
                  </span>
                  {sale.status === "ABGESCHLOSSEN" ? (
                    <Badge className="w-28 shrink-0 justify-center bg-slate-100 text-slate-600 ring-slate-200">Abgeschlossen</Badge>
                  ) : null}
                </span>
                <span className="shrink-0 text-slate-500">{chf(sale.salePrice)}</span>
              </Link>
            ))}
            {contact.dealCount === 0 ? <p className="text-slate-400">Noch keine Vorgänge.</p> : null}
          </div>
        </Card>

        {/* Rechnungshistorie */}
        <Card>
          <CardHeader title="Rechnungen & Zahlungen" description="Klick auf eine Rechnung öffnet sie als PDF." />
          <div className="mt-2 space-y-3 px-5 pb-5 text-sm">
            {contact.invoices.length === 0 ? (
              <p className="text-slate-400">Noch keine Rechnungen.</p>
            ) : (
              contact.invoices.map((invoice) => {
                const payments = paymentsOf(invoice);
                const paid = payments.reduce((sum, p) => sum + p.amount, 0);
                const open = invoice.isCredit || invoice.totalAmount == null ? null : Math.max(0, invoice.totalAmount - paid);
                return (
                  <div key={invoice.id} className="rounded-lg border border-slate-100">
                    <button
                      type="button"
                      onClick={() => openInvoicePdf(invoice)}
                      title="Rechnung als PDF öffnen"
                      className="flex w-full items-center justify-between gap-2 px-3 pt-2 text-left"
                    >
                      <span className="font-medium text-slate-800">
                        {invoice.isCredit ? "Gutschrift" : "Rechnung"} {invoice.number}
                      </span>
                      <Badge className={`${INVOICE_STATUS_STYLES[invoice.status]} ring-slate-200`}>{INVOICE_STATUS_LABELS[invoice.status]}</Badge>
                    </button>
                    <p className="px-3 text-xs text-slate-500">
                      {formatDate(invoice.issuedAt)} gestellt · Total {chf(invoice.totalAmount)}
                    </p>
                    {payments.length ? (
                      <div className="mt-1.5 space-y-0.5 px-3">
                        {payments.map((p) => (
                          <p key={p.id} className="flex items-center gap-2 pl-7 text-xs text-slate-600">
                            <span className="shrink-0">·</span>
                            {formatDate(p.paidAt)}: + {chf(p.amount)} ({PAYMENT_METHOD_LABELS[p.method ?? ""] ?? p.method})
                          </p>
                        ))}
                      </div>
                    ) : null}
                    <p className={`px-3 pb-2 pt-1 text-xs font-semibold ${open != null && open > 0 ? "text-amber-700" : "text-emerald-600"}`}>
                      {!invoice.isCredit && open != null
                        ? open > 0
                          ? `Offen: ${chf(open)}`
                          : "Voll bezahlt"
                        : invoice.reminderLevel
                          ? `Mahnstufe ${REMINDER_LEVEL_LABELS[invoice.reminderLevel]}`
                          : ""}
                    </p>
                  </div>
                );
              })
            )}
          </div>
        </Card>
      </div>

      {/* Kommunikations-Timeline */}
      <Card>
        <CardHeader
          title="Kommunikations-Historie"
          description="Alles zu diesem Kunden: E-Mails, Web-Formular, Anrufe/WhatsApp (manuell protokolliert) und Fahrzeug-Anfragen."
        />
        {communicationsLoading ? (
          <div className="px-5 py-8">
            <Spinner label="Historie wird geladen …" />
          </div>
        ) : (communications ?? []).length === 0 ? (
          <EmptyState
            title="Noch keine Kommunikation"
            description="Manuelle Einträge, eingehende E-Mails und Anfragen landen automatisch in dieser Timeline."
            action={
              <Button size="sm" onClick={openCreateEntry}>
                <Plus size={14} /> Ersten Eintrag erfassen
              </Button>
            }
          />
        ) : (
          <ol className="relative border-l border-slate-200 ml-8 mr-5 py-4">
            {(communications ?? []).map((entry) => (
              <li key={entry.id} className="mb-5 ml-6">
                <span
                  className={`absolute -left-[9px] mt-1.5 grid h-[17px] w-[17px] place-items-center rounded-full ring-2 ring-white ${
                    entry.direction === "EINGANG" ? "bg-sky-500" : entry.direction === "AUSGANG" ? "bg-indigo-500" : "bg-slate-400"
                  }`}
                >
                  {entry.direction === "EINGANG" ? (
                    <ArrowLeftSquare size={10} className="text-white" />
                  ) : entry.direction === "AUSGANG" ? (
                    <ArrowRightSquare size={10} className="text-white" />
                  ) : null}
                </span>
                <div className="rounded-xl border border-slate-100 bg-white px-4 py-3 shadow-sm">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-[0.6875rem] font-medium text-slate-400">{formatDateTime(entry.occurredAt)}</p>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <BadgeGroup>
                          <Badge className={COMMUNICATION_DIRECTION_STYLES[entry.direction]}>{COMMUNICATION_DIRECTION_LABELS[entry.direction]}</Badge>
                          <Badge className="bg-slate-100 text-slate-600 ring-slate-200">{PURCHASE_CHANNEL_LABELS[entry.channel]}</Badge>
                          <Badge className="bg-white text-slate-400 ring-slate-200">{COMMUNICATION_SOURCE_LABELS[entry.source]}</Badge>
                        </BadgeGroup>
                        {entry.vehicleTitle ? (
                          <Link to={`/fahrzeuge/${entry.vehicleId}`} className="text-xs text-slate-500 hover:underline">
                            {entry.vehicleTitle}
                          </Link>
                        ) : null}
                      </div>
                      {entry.subject ? <p className="mt-1 text-sm font-semibold text-slate-800">{entry.subject}</p> : null}
                    </div>
                    <div className="flex shrink-0 gap-1">
                      <button
                        type="button"
                        onClick={() => openEditEntry(entry)}
                        title="Eintrag bearbeiten"
                        className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                      >
                        <Pencil size={16} />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (window.confirm("Kommunikationseintrag wirklich löschen?")) deleteEntryMutation.mutate(entry.id);
                        }}
                        title="Eintrag löschen"
                        className="rounded-lg p-1.5 text-slate-500 hover:bg-rose-50 hover:text-rose-600"
                      >
                        <Trash2 size={16} />
                      </button>
                    </div>
                  </div>
                  {entry.body ? <p className="mt-1.5 whitespace-pre-line text-sm text-slate-600">{entry.body}</p> : null}
                </div>
              </li>
            ))}
          </ol>
        )}
      </Card>

      {/* Kommunikation erfassen */}
      <Modal
        open={entryModalOpen}
        title={editingEntry ? "Kommunikation bearbeiten" : "Kommunikation erfassen"}
        description="Anruf, WhatsApp, Gesprächsnotiz — was mit dem Kunden besprochen wurde."
        onClose={() => setEntryModalOpen(false)}
      >
        <form onSubmit={submitEntry} className="space-y-4">
          <div className="grid grid-cols-3 gap-3">
            <Field label="Kanal">
              <Select value={entryForm.channel} onChange={(e) => setEntryForm({ ...entryForm, channel: e.target.value })}>
                {Object.entries(PURCHASE_CHANNEL_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </Select>
            </Field>
            <Field label="Richtung">
              <Select value={entryForm.direction} onChange={(e) => setEntryForm({ ...entryForm, direction: e.target.value as CommunicationDirection })}>
                {Object.entries(COMMUNICATION_DIRECTION_LABELS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </Select>
            </Field>
            <Field label="Datum">
              <Input type="date" value={entryForm.occurredAt} onChange={(e) => setEntryForm({ ...entryForm, occurredAt: e.target.value })} />
            </Field>
          </div>
          <Field label="Betreff">
            <Input value={entryForm.subject} onChange={(e) => setEntryForm({ ...entryForm, subject: e.target.value })} placeholder="z. B. Telefonat: Preis verhandelt" />
          </Field>
          <Field label="Notiz">
            <textarea
              rows={3}
              value={entryForm.body}
              onChange={(e) => setEntryForm({ ...entryForm, body: e.target.value })}
              placeholder="Was wurde besprochen / ausgemacht?"
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm focus:border-slate-500 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
            />
          </Field>
          <Field label="Fahrzeug (optional)">
            <Select value={entryForm.vehicleId} onChange={(e) => setEntryForm({ ...entryForm, vehicleId: e.target.value })}>
              <option value="">– Kein Fahrzeugbezug –</option>
              {(vehicles ?? []).map((v) => (
                <option key={v.id} value={v.id}>{v.make} {v.model}</option>
              ))}
            </Select>
          </Field>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" onClick={() => setEntryModalOpen(false)}>
              Abbrechen
            </Button>
            <Button type="submit" disabled={saveEntryMutation.isPending}>
              <Pencil size={14} /> {saveEntryMutation.isPending ? "Speichern …" : "Speichern"}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Rechnungs-PDF in der App ansehen */}
      <Modal open={invoiceView != null} wide title={invoiceView?.name ?? "Rechnung"} onClose={() => {
        if (invoiceView) URL.revokeObjectURL(invoiceView.url);
        setInvoiceView(null);
      }}>
        {invoiceView ? <iframe src={invoiceView.url} className="h-[70vh] w-full rounded-lg border border-slate-200" title={invoiceView.name} /> : null}
      </Modal>

      {/* Kontaktdaten bearbeiten */}
      <ContactFormModal
        open={contactModalOpen}
        contact={contact}
        pending={saveContactMutation.isPending}
        error={contactError}
        onClose={() => setContactModalOpen(false)}
        onSubmit={(values) => saveContactMutation.mutate(values)}
      />
    </div>
  );
}
