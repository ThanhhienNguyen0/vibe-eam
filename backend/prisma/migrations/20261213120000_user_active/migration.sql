-- #155: Nutzer deaktivieren statt löschen – Audit-Einträge bleiben der Person zugeordnet.
ALTER TABLE "User" ADD COLUMN "active" BOOLEAN NOT NULL DEFAULT true;
