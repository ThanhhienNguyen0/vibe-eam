/**
 * #152 „Eigene löschen“: Welche Elemente hat die angemeldete Person selbst angelegt?
 * Grundlage ist die Liste des Servers (aus dem Audit-Protokoll) plus alles, was in dieser Sitzung neu
 * angelegt wurde. Die Oberfläche blendet damit nur aus – entschieden wird immer auf dem Server.
 */
const createdThisSession = new Set<string>();

export function rememberCreated(id: string | undefined): void {
  if (id) createdThisSession.add(id);
}

export function forgetSessionOwnership(): void {
  createdThisSession.clear();
}

export function isOwnedByMe(id: string, serverOwned: readonly string[] | undefined): boolean {
  return createdThisSession.has(id) || (serverOwned?.includes(id) ?? false);
}
