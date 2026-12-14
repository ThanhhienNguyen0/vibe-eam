-- #152: vierte Systemrolle „Modellierer“ (anlegen und bearbeiten, nicht löschen).
-- Eigene Migration: PostgreSQL darf einen neuen Enum-Wert erst nach dem Commit verwenden.
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'Modeler' BEFORE 'Viewer';
