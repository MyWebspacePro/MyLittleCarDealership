import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

// Bestehende Benutzer und Stammdaten bleiben bei erneutem Start erhalten.
const prisma = new PrismaClient();

const DEMO_PASSWORD = "changeme";

const users = [
  { email: "chef@mylittlecardealership.ch", name: "Geschäftsleitung", jobTitle: "Inhaber", role: "ADMIN" as const },
  { email: "verkauf@mylittlecardealership.ch", name: "Verkauf", jobTitle: "Verkaufsberater", role: "SALES" as const },
  { email: "buchhaltung@mylittlecardealership.ch", name: "Buchhaltung", jobTitle: "Buchhaltung", role: "FINANCE" as const },
];

async function main() {
  if (process.env.REQUIRE_SECURE_CONFIG === "true") {
    if (await prisma.user.count({ where: { role: "ADMIN", active: true } })) {
      console.log("Aktiver Administrator vorhanden.");
      return;
    }
    const email = process.env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
    const password = process.env.BOOTSTRAP_ADMIN_PASSWORD;
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !password || password.length < 16 || Buffer.byteLength(password) > 72) {
      throw new Error("Für die Ersteinrichtung BOOTSTRAP_ADMIN_EMAIL und ein Passwort mit mindestens 16 Zeichen und höchstens 72 UTF-8-Bytes setzen.");
    }
    const passwordHash = await bcrypt.hash(password, 10);
    await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { email, name: "Geschäftsleitung", passwordHash, role: "ADMIN" } });
      await tx.auditLog.create({ data: { userId: user.id, entity: "User", entityId: user.id, action: "BOOTSTRAP_ADMIN" } });
    }, { isolationLevel: "Serializable" });
    console.log("Administrator für die Ersteinrichtung angelegt.");
    return;
  }

  await prisma.setting.upsert({
    where: { id: 1 },
    create: {
      id: 1,
      companyName: "MyLittleCarDealership Muster AG",
      addressLine: "Musterstrasse 1",
      zip: "8000",
      city: "Zürich",
      phone: "044 000 00 00",
      email: "info@mylittlecardealership.ch",
      website: "https://mylittlecardealership.aiconso.eu",
      vatNumber: "CHE-123.456.789 MWST",
      iban: "CH00 0000 0000 0000 0000 0",
      bankName: "Musterbank",
      paymentDays: 30,
    },
    update: {},
  });

  const passwordHash = await bcrypt.hash(DEMO_PASSWORD, 10);

  for (const u of users) {
    await prisma.user.upsert({
      where: { email: u.email },
      create: { ...u, passwordHash },
      update: {},
    });
  }

  const count = await prisma.user.count();
  console.log(`Seed fertig: ${count} Benutzer, Einstellungen angelegt.`);
  console.log(`Demo-Login: ${users.map((u) => u.email).join(", ")} / ${DEMO_PASSWORD}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
