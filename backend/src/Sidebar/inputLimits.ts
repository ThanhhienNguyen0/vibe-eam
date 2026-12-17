import type { NextFunction, Request, Response } from "express";

/**
 * Grenzen für alles, was über die Sidebar-API geschrieben wird (LG-07/09/10/11 aus dem Testprotokoll vom 16.12.2026).
 * Greift für Komponenten, Verbindungen, Diagramme, Typen, Regeln, Viewpoints und Kataloge an einer Stelle.
 */
export const MAX_NAME_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 20_000;
const MAX_TEXT_LENGTH = 50_000;
const MAX_PROPERTY_VALUE_LENGTH = 2_000;
const MAX_DEPTH = 12;

const SHAPES = new Set(["box", "process", "event", "event-start", "event-end", "gateway", "gateway-xor", "gateway-and", "gateway-or", "datastore", "pool"]);
const LINE_STYLES = new Set(["solid", "dashed", "dotted"]);
const SEVERITIES = new Set(["error", "warning"]);
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const ICON = /^[a-z0-9][a-z0-9-]{0,39}$/i;

/** Steuerzeichen (inkl. NUL) und Richtungs-Overrides, die Namen anders anzeigen als gespeichert. */
function hasForbiddenCharacter(value: string, allowLineBreaks: boolean): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0) return true;
    if (allowLineBreaks && (code === 9 || code === 10 || code === 13)) continue;
    if (code < 32 || code === 127) return true;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
  }
  return false;
}

/** NUL kann PostgreSQL in JSON nicht speichern (sonst 500) – überall verboten, auch tief in Eigenschaften. */
function containsNul(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some((item) => containsNul(item, depth + 1));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).some(([key, item]) => key.includes("\u0000") || containsNul(item, depth + 1));
  }
  return false;
}

export function inputProblem(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (containsNul(body)) return "Die Eingabe enthält unzulässige Steuerzeichen.";
  const data = body as Record<string, unknown>;
  if (typeof data.name === "string") {
    if (data.name.trim().length > MAX_NAME_LENGTH) return `Der Name darf höchstens ${MAX_NAME_LENGTH} Zeichen lang sein.`;
    if (hasForbiddenCharacter(data.name, false)) return "Der Name enthält unzulässige Steuer- oder Richtungszeichen.";
  }
  for (const key of ["description", "rationale", "purpose", "message", "directionDescription"]) {
    const value = data[key];
    if (typeof value !== "string") continue;
    if (value.length > MAX_DESCRIPTION_LENGTH) return `Der Text darf höchstens ${MAX_DESCRIPTION_LENGTH.toLocaleString("de-DE")} Zeichen lang sein.`;
    if (hasForbiddenCharacter(value, true)) return "Der Text enthält unzulässige Steuerzeichen.";
  }
  if (data.color !== undefined && (typeof data.color !== "string" || !HEX_COLOR.test(data.color))) return "Die Farbe muss ein Hex-Wert wie #475569 sein.";
  if (data.icon !== undefined && (typeof data.icon !== "string" || !ICON.test(data.icon))) return "Das Symbol ist ungültig.";
  if (data.shape !== undefined && (typeof data.shape !== "string" || !SHAPES.has(data.shape))) return "Die Form ist ungültig.";
  if (data.lineStyle !== undefined && (typeof data.lineStyle !== "string" || !LINE_STYLES.has(data.lineStyle))) return "Die Linienart muss durchgezogen, gestrichelt oder gepunktet sein.";
  if (data.severity !== undefined && (typeof data.severity !== "string" || !SEVERITIES.has(data.severity))) return "Der Schweregrad muss „Fehler“ oder „Warnung“ sein.";
  for (const key of ["category", "layer", "stakeholderRole"]) {
    const value = data[key];
    if (typeof value === "string" && (value.length > MAX_NAME_LENGTH || hasForbiddenCharacter(value, false))) return "Kategorie oder Ebene ist zu lang oder enthält Steuerzeichen.";
  }
  if (data.properties !== undefined && data.properties !== null) {
    if (typeof data.properties !== "object" || Array.isArray(data.properties)) return "Eigenschaften müssen Schlüssel-Wert-Paare sein.";
    for (const [key, value] of Object.entries(data.properties as Record<string, unknown>)) {
      if (key.length > MAX_NAME_LENGTH || hasForbiddenCharacter(key, false)) return "Ein Eigenschaftsname ist zu lang oder enthält Steuerzeichen.";
      if (typeof value !== "string") return `Die Eigenschaft „${key}“ muss ein Text sein.`;
      if (value.length > MAX_PROPERTY_VALUE_LENGTH) return `Die Eigenschaft „${key}“ darf höchstens ${MAX_PROPERTY_VALUE_LENGTH} Zeichen lang sein.`;
    }
  }
  if (Array.isArray(data.customPropertyKeys) && data.customPropertyKeys.some((key) => typeof key !== "string" || !key.trim() || key.length > MAX_NAME_LENGTH || hasForbiddenCharacter(key, false))) {
    return "Eigenschaftsnamen müssen kurze Texte ohne Steuerzeichen sein.";
  }
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === "string" && value.length > MAX_TEXT_LENGTH) return `Das Feld „${key}“ ist zu lang.`;
  }
  return null;
}

/** Middleware: lehnt unzulässige Eingaben mit 400 ab, bevor eine Route sie verarbeitet. */
export function rejectInvalidInput(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== "POST" && req.method !== "PATCH" && req.method !== "PUT") return next();
  const problem = inputProblem(req.body);
  if (problem) {
    res.status(400).json({ error: problem, code: "INVALID_INPUT" });
    return;
  }
  next();
}
