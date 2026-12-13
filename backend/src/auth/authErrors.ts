/** HTTP-Fehler der Authentifizierung/Autorisierung (eigenes Modul, damit keine Importzyklen entstehen). */
export class AuthHttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}
