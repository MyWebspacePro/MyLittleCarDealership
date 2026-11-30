import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";

interface PublicCompany {
  companyName: string;
  addressLine: string;
  zip: string;
  city: string;
  phone: string;
  email: string;
  vatNumber: string;
}

function usePublicCompany() {
  return useQuery({
    queryKey: ["public-company"],
    queryFn: () => api<PublicCompany | null>("/public/company"),
  });
}

export function Impressum() {
  const { data: company, isPending } = usePublicCompany();
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold text-slate-900">Impressum</h1>
      <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-6 text-sm leading-relaxed text-slate-600">
        <div>
          <h2 className="font-semibold text-slate-900">Verantwortlich</h2>
          <p>
            {company?.companyName ?? (isPending ? "Betriebsangaben werden geladen …" : "Betriebsangaben derzeit nicht verfügbar")}
            {company?.addressLine ? <><br />{company.addressLine}</> : null}
            {company?.city ? <><br />{[company.zip, company.city].filter(Boolean).join(" ")}<br />Schweiz</> : null}
          </p>
        </div>
        <div>
          <h2 className="font-semibold text-slate-900">Kontakt</h2>
          <p>
            {company?.phone ? <span className="block">{company.phone}</span> : null}
            {company?.email ? <a href={`mailto:${company.email}`}>{company.email}</a> : null}
          </p>
        </div>
        {company?.vatNumber ? (
          <div>
            <h2 className="font-semibold text-slate-900">UID/MWST-Nummer</h2>
            <p>{company.vatNumber}</p>
          </div>
        ) : null}
        <div>
          <h2 className="font-semibold text-slate-900">Haftungshinweis</h2>
          <p>
            Alle Angaben auf dieser Website ohne Gewähr; Irrtümer und Zwischenverkauf vorbehalten.
            Massgeblich sind ausschliesslich die Vertragsunterlagen.
          </p>
        </div>
      </div>
    </div>
  );
}

export function Datenschutz() {
  const { data: company, isPending } = usePublicCompany();
  return (
    <div className="mx-auto max-w-2xl space-y-4">
      <h1 className="text-2xl font-semibold text-slate-900">Datenschutzerklärung</h1>
      <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-6 text-sm leading-relaxed text-slate-600">
        <div>
          <h2 className="font-semibold text-slate-900">1. Verantwortliche Stelle</h2>
          <p>
            {[company?.companyName, company?.addressLine, [company?.zip, company?.city].filter(Boolean).join(" "), company?.email]
              .filter(Boolean).join(", ") || (isPending ? "Betriebsangaben werden geladen …" : "Betriebsangaben derzeit nicht verfügbar")}
          </p>
        </div>
        <div>
          <h2 className="font-semibold text-slate-900">2. Welche Daten wir bearbeiten</h2>
          <p>
            Beim Ausfüllen des Ankauffsformulars bearbeiten wir die von Ihnen angegebenen Kontaktdaten,
            Fahrzeugangaben sowie die hochgeladenen Fotos und Dokumente (z. B. Fahrzeugausweis). Diese Daten
            verwenden wir ausschliesslich zur Bearbeitung Ihrer Anfrage und zur Vorbereitung eines allfälligen
            Ankaufs (Art. 6 Abs. 1 lit. b/f DSGVO bzw. Art. 6 Abs. 1 lit. a, Art. 30 f. nDSG für den
            Verwendungszweck der Einwilligung).
          </p>
        </div>
        <div>
          <h2 className="font-semibold text-slate-900">3. Speicherdauer</h2>
          <p>
            Anfragen, die nicht zu einem Ankauf führen, löschen wir nach angemessener Frist. Bei einem
            Ankauf bewahren wir die Vertrags- und Belegunterlagen gemäss gesetzlichen Aufbewahrungspflichten
            (10 Jahre) auf.
          </p>
        </div>
        <div>
          <h2 className="font-semibold text-slate-900">4. Ihre Rechte</h2>
          <p>
            Sie haben Anspruch auf Auskunft, Berichtigung, Löschung und Datenhergabe (Datenportabilität).
            Die Einwilligung im Formular können Sie jederzeit widerrufen; bereits verarbeitete Daten bleiben
            davon unberührt, soweit eine gesetzliche Grundlage besteht.
          </p>
        </div>
        <div>
          <h2 className="font-semibold text-slate-900">5. Hosting & Cookies</h2>
          <p>Die Sitzungsverwaltung für den internen Bereich verwendet ein technisch notwendiges Cookie.</p>
        </div>
        <div>
          <h2 className="font-semibold text-slate-900">6. GwG-Hinweis</h2>
          <p>
            Für Barzahlungen ab insgesamt CHF 100'000 sieht unser Ablauf eine Identitätsprüfung und Dokumentation vor.
          </p>
        </div>
      </div>
    </div>
  );
}
