import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { AuthPrincipal } from "../tenant.js";
import type { AuthRepository, AuthResult, PublicUser, StoredUser } from "./authTypes.js";
import { isRole } from "./policy.js";
import { publicUser } from "./access.js";

export { publicUser };

const MAX_EMAIL_LENGTH = 254;
const MAX_EMAIL_LOCAL_PART_LENGTH = 64;
const PASSWORD_ROUNDS = 12;

export { AuthHttpError } from "./authErrors.js";
import { AuthHttpError } from "./authErrors.js";

export function requireJwtSecret(environment: NodeJS.ProcessEnv = process.env): string {
  const secret = environment.JWT_SECRET?.trim();
  if (!secret) throw new Error("JWT_SECRET is required. Set a strong secret before starting the backend.");
  if (secret.length < 32) throw new Error("JWT_SECRET must contain at least 32 characters.");
  return secret;
}

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidEmail(value: string): boolean {
  if (!value || value.length > MAX_EMAIL_LENGTH) return false;

  const separator = value.indexOf("@");
  if (
    separator <= 0 ||
    separator > MAX_EMAIL_LOCAL_PART_LENGTH ||
    separator !== value.lastIndexOf("@") ||
    separator === value.length - 1
  ) {
    return false;
  }

  const domain = value.slice(separator + 1);
  if (!domain.includes(".") || domain.startsWith(".") || domain.endsWith(".")) return false;

  for (const character of value) {
    if (character.trim() === "") return false;
  }
  return true;
}


export class AuthService {
  constructor(
    private readonly repository: AuthRepository,
    private readonly jwtSecret: string
  ) {}

  private tokenFor(user: StoredUser): string {
    return jwt.sign(
      {},
      this.jwtSecret,
      { subject: user.id, expiresIn: "8h", issuer: "eam-tool", audience: "eam-tool" }
    );
  }

  async register(input: { email?: unknown; password?: unknown; companyName?: unknown; name?: unknown }): Promise<AuthResult> {
    const email = normalizeEmail(typeof input.email === "string" ? input.email : "");
    const password = typeof input.password === "string" ? input.password : "";
    const companyName = typeof input.companyName === "string" ? input.companyName.trim() : "";
    const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : null;

    if (!isValidEmail(email)) throw new AuthHttpError(400, "A valid email is required.");
    validatePassword(password);
    if (!companyName) throw new AuthHttpError(400, "companyName is required.");
    if (await this.repository.findUserByEmail(email)) throw new AuthHttpError(409, "An account with this email already exists.");

    const passwordHash = await hashLocalPassword(password);
    let user: StoredUser;
    try {
      user = await this.repository.createCompanyUser({ email, passwordHash, name, companyName });
    } catch (error) {
      if (error instanceof Error && /unique|already exists/i.test(error.message)) {
        throw new AuthHttpError(409, "An account with this email already exists.");
      }
      throw error;
    }
    return { token: this.tokenFor(user), user: publicUser(user) };
  }

  async login(input: { email?: unknown; password?: unknown }): Promise<AuthResult> {
    const email = normalizeEmail(typeof input.email === "string" ? input.email : "");
    const password = typeof input.password === "string" ? input.password : "";
    if (!email || !password) throw new AuthHttpError(400, "email and password are required.");

    const user = await this.repository.findUserByEmail(email);
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      throw new AuthHttpError(401, "Invalid email or password.");
    }
    if (!isRole(user.role)) throw new AuthHttpError(403, "No valid role assigned.");
    if (user.active === false) throw new AuthHttpError(403, "Dieses Konto ist deaktiviert. Wende dich an einen Admin.");
    return { token: this.tokenFor(user), user: publicUser(user) };
  }

  async me(principal: AuthPrincipal): Promise<PublicUser> {
    const user = await this.repository.findUserById(principal.userId);
    if (!user || user.companyId !== principal.companyId) throw new AuthHttpError(401, "Authentication is no longer valid.");
    return publicUser(user);
  }

}

/** SEC-01: häufige oder triviale Passwörter (Auszug der meistgenutzten), unabhängig von Groß-/Kleinschreibung. */
const COMMON_PASSWORDS = new Set([
  "password", "passwort", "password1", "password123", "passwort1", "passwort123", "12345678", "123456789", "1234567890",
  "qwertz123", "qwerty123", "qwertzuiop", "qwertyuiop", "asdfghjkl", "11111111", "00000000", "iloveyou", "sunshine1",
  "letmein1", "welcome1", "willkommen", "willkommen1", "hallo123", "admin123", "administrator", "changeme", "abc12345",
  "geheim123", "test1234", "testtest", "football", "baseball", "superman", "trustno1", "master123", "eam12345"
]);

export function validatePassword(password: string): void {
  if (password.length < 8) throw new AuthHttpError(400, "Password must contain at least 8 characters.");
  if (Buffer.byteLength(password, "utf8") > 72) throw new AuthHttpError(400, "Password must not exceed 72 UTF-8 bytes.");
  if (new Set(password).size < 4 || COMMON_PASSWORDS.has(password.toLowerCase())) {
    throw new AuthHttpError(400, "Dieses Passwort ist zu leicht zu erraten. Bitte ein weniger verbreitetes Passwort mit mindestens 4 verschiedenen Zeichen wählen.");
  }
}

export function hashLocalPassword(password: string): Promise<string> {
  validatePassword(password);
  return bcrypt.hash(password, PASSWORD_ROUNDS);
}

export function validateLocalUser(input: { email?: unknown; password?: unknown; name?: unknown }) {
  const email = normalizeEmail(typeof input.email === "string" ? input.email : "");
  const password = typeof input.password === "string" ? input.password : "";
  if (!isValidEmail(email)) throw new AuthHttpError(400, "A valid email is required.");
  validatePassword(password);
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : null;
  return { email, password, name };
}
