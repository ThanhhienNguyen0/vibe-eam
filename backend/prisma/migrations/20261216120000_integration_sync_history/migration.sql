-- #157: Verlauf der ServiceNow-Abgleiche (neueste zuerst, höchstens 20 Einträge).
ALTER TABLE "IntegrationConnection" ADD COLUMN "syncHistory" JSONB NOT NULL DEFAULT '[]';
