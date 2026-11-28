import { PrismaClient } from "@prisma/client";

// Marken kurzfassend anzeigen — wir schreiben "Volkswagen" nicht aus.
// Zentral beim Lesen gekürzt (Result-Extension greift auch bei verschachtelten
// Includes), damit Liste, Detail, Börse, Kalender, PDFs und E-Mails
// konsistent "VW" zeigen. Gespeichert wird unverändert der echte Name.
const MAKE_SHORT: Record<string, string> = {
  Volkswagen: "VW",
};

// Eine Instanz pro Prozess. Bei jedem Import neu anzulegen wuerde in Tests und
// in der Watch-Pipeline unzaehlige Verbindungspools aufmachen.
export const prisma = new PrismaClient().$extends({
  result: {
    vehicle: {
      make: { compute: (v) => MAKE_SHORT[v.make] ?? v.make },
    },
  },
});
