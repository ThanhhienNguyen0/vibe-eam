import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * Verschlüsselt Zugangsdaten für Fremdsysteme (#157) mit AES-256-GCM.
 * Der Schlüssel wird per HKDF aus INTEGRATION_SECRET_KEY abgeleitet, ohne diesen aus dem JWT-Secret.
 * Wird das Ausgangsgeheimnis geändert, lassen sich gespeicherte Passwörter nicht mehr lesen und
 * müssen neu eingegeben werden – das ist gewollt (kein stiller Rückfall auf Klartext).
 */
const VERSION = "v1";
const INFO = "vibe-eam integration credentials";

export class SecretUnreadableError extends Error {
  constructor() {
    super("Das gespeicherte Passwort kann nicht mehr entschlüsselt werden. Bitte neu eingeben.");
  }
}

export interface SecretBox {
  seal(plain: string): string;
  open(sealed: string): string;
}

export function createSecretBox(secret: string): SecretBox {
  if (secret.length < 16) throw new Error("Integration secret must be at least 16 characters.");
  const key = Buffer.from(hkdfSync("sha256", secret, "vibe-eam", INFO, 32));
  return {
    seal(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return [VERSION, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
    },
    open(sealed) {
      const [version, iv, tag, body] = sealed.split(".");
      if (version !== VERSION || !iv || !tag || body === undefined) throw new SecretUnreadableError();
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
        decipher.setAuthTag(Buffer.from(tag, "base64url"));
        return Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8");
      } catch {
        throw new SecretUnreadableError();
      }
    }
  };
}

export function integrationSecret(jwtSecret: string, environment: NodeJS.ProcessEnv = process.env): string {
  return environment.INTEGRATION_SECRET_KEY?.trim() || jwtSecret;
}
