-- Folders in the navigation tree (additive): one versioned folder tree per company.
ALTER TABLE "Company" ADD COLUMN "folderTree" JSONB;
ALTER TABLE "Company" ADD COLUMN "folderTreeVersion" INTEGER NOT NULL DEFAULT 1;
