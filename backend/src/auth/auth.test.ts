import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../server.js";
import { requireJwtSecret } from "./authService.js";
import type { AuthRepository, StoredUser } from "./authTypes.js";

const SECRET = "test-jwt-secret-with-at-least-thirty-two-characters";

class MemoryAuthRepository implements AuthRepository {
  users: StoredUser[] = [];

  async createCompanyUser(input: {
    email: string;
    passwordHash: string;
    name: string | null;
    companyName: string;
  }): Promise<StoredUser> {
    const user: StoredUser = {
      id: `user-${this.users.length + 1}`,
      email: input.email,
      passwordHash: input.passwordHash,
      name: input.name,
      companyId: `company-${this.users.length + 1}`,
      companyName: input.companyName,
      role: "Admin"
    };
    this.users.push(user);
    return structuredClone(user);
  }

  async findUserByEmail(email: string): Promise<StoredUser | null> {
    return structuredClone(this.users.find((user) => user.email === email) ?? null);
  }

  async findUserById(userId: string): Promise<StoredUser | null> {
    return structuredClone(this.users.find((user) => user.id === userId) ?? null);
  }
}

async function register(app: ReturnType<typeof createApp>, email = "USER@Example.com") {
  return request(app).post("/api/auth/register").send({
    email,
    password: "correct horse battery staple",
    companyName: "Example GmbH",
    name: "Example User"
  });
}

describe("application authentication", () => {
  it("refuses to start without a sufficiently strong JWT_SECRET", () => {
    expect(() => requireJwtSecret({})).toThrow(/JWT_SECRET is required/);
    expect(() => requireJwtSecret({ JWT_SECRET: "too-short" })).toThrow(/at least 32/);
  });

  it("registers a company user with a normalized email and never stores or returns the plain password", async () => {
    const repository = new MemoryAuthRepository();
    const response = await register(createApp({ jwtSecret: SECRET, authRepository: repository }));

    expect(response.status).toBe(201);
    expect(repository.users[0].email).toBe("user@example.com");
    expect(repository.users[0].passwordHash).not.toContain("correct horse battery staple");
    expect(repository.users[0].passwordHash).toMatch(/^\$2[aby]\$/);
    expect(JSON.stringify(response.body)).not.toContain("passwordHash");
    expect(JSON.stringify(response.body)).not.toContain("correct horse battery staple");
  });

  it("logs in with the correct password", async () => {
    const repository = new MemoryAuthRepository();
    const app = createApp({ jwtSecret: SECRET, authRepository: repository });
    await register(app);
    const response = await request(app).post("/api/auth/login").send({ email: "user@example.com", password: "correct horse battery staple" });
    expect(response.status).toBe(200);
    expect(response.body.token).toEqual(expect.any(String));
    expect(response.body.user.companyId).toBe("company-1");
  });

  it("rejects a wrong password", async () => {
    const repository = new MemoryAuthRepository();
    const app = createApp({ jwtSecret: SECRET, authRepository: repository });
    await register(app);
    const response = await request(app).post("/api/auth/login").send({ email: "user@example.com", password: "wrong-password" });
    expect(response.status).toBe(401);
  });

  it("rate-limits repeated failed login attempts", async () => {
    const app = createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() });
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const response = await request(app)
        .post("/api/auth/login")
        .set("X-Forwarded-For", `198.51.100.${attempt + 1}, 203.0.113.10`)
        .send({ email: "missing@example.com", password: "wrong-password" });
      expect(response.status).toBe(401);
    }
    const blocked = await request(app)
      .post("/api/auth/login")
      .set("X-Forwarded-For", "198.51.100.250, 203.0.113.10")
      .send({ email: "missing@example.com", password: "wrong-password" });
    expect(blocked.status).toBe(429);
  });

  it("counts successful registrations against their dedicated limit", async () => {
    const app = createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() });
    const created = await request(app)
      .post("/api/auth/register")
      .set("X-Forwarded-For", "198.51.100.1, 203.0.113.11")
      .send({
        email: "first@example.com",
        password: "correct horse battery staple",
        companyName: "Example GmbH",
        name: "Example User"
      });
    expect(created.status).toBe(201);

    for (let attempt = 0; attempt < 9; attempt += 1) {
      const rejected = await request(app)
        .post("/api/auth/register")
        .set("X-Forwarded-For", `198.51.100.${attempt + 1}, 203.0.113.11`)
        .send({ email: "invalid", password: "long-enough", companyName: "Example" });
      expect(rejected.status).toBe(400);
    }

    const blocked = await request(app)
      .post("/api/auth/register")
      .set("X-Forwarded-For", "198.51.100.250, 203.0.113.11")
      .send({ email: "invalid", password: "long-enough", companyName: "Example" });
    expect(blocked.status).toBe(429);
  });

  it("rejects /api/auth/me without a bearer token", async () => {
    const response = await request(createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() })).get("/api/auth/me");
    expect(response.status).toBe(401);
  });

  it("protects the EAM sidebar without invoking its persistence layer", async () => {
    const response = await request(createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() })).get("/api/sidebar/");
    expect(response.status).toBe(401);
  });

  it("returns the authenticated user without passwordHash", async () => {
    const repository = new MemoryAuthRepository();
    const app = createApp({ jwtSecret: SECRET, authRepository: repository });
    const registration = await register(app);
    const response = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${registration.body.token}`);
    expect(response.status).toBe(200);
    expect(response.body.email).toBe("user@example.com");
    expect(response.body).not.toHaveProperty("passwordHash");
  });

  it("issues distinct company principals for separately registered companies", async () => {
    const repository = new MemoryAuthRepository();
    const app = createApp({ jwtSecret: SECRET, authRepository: repository });
    const first = await register(app, "a@example.com");
    const second = await register(app, "b@example.com");
    expect(first.body.user.companyId).not.toBe(second.body.user.companyId);
  });

  it("requires passwords with at least eight characters", async () => {
    const response = await request(createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() }))
      .post("/api/auth/register")
      .send({ email: "short@example.com", password: "short", companyName: "Example" });
    expect(response.status).toBe(400);
  });

  it("rejects malformed and oversized email addresses without regular-expression backtracking", async () => {
    const app = createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() });
    for (const email of ["missing-at.example.com", "a@@example.com", `a@${"a.".repeat(200)}com`]) {
      const response = await register(app, email);
      expect(response.status).toBe(400);
    }
  });
});

describe("#131 browser session in an httpOnly cookie", () => {
  const cookieOf = (response: request.Response) => String(response.headers["set-cookie"] ?? "");

  it("sets a httpOnly, SameSite=Strict session cookie on login and register", async () => {
    const app = createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() });
    const registered = await register(app);
    expect(cookieOf(registered)).toMatch(/^eam_session=[^;]+; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=28800/);
    const login = await request(app).post("/api/auth/login").send({ email: "user@example.com", password: "correct horse battery staple" });
    expect(cookieOf(login)).toContain("HttpOnly");
    // Lokal über http: kein Secure-Flag, damit die Anmeldung auf localhost funktioniert.
    expect(cookieOf(login)).not.toContain("Secure");
  });

  it("authenticates with the cookie alone, without a token in the browser", async () => {
    const app = createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() });
    const session = cookieOf(await register(app)).split(";")[0];
    const me = await request(app).get("/api/auth/me").set("Cookie", session);
    expect(me.status).toBe(200);
    expect(me.body.email).toBe("user@example.com");
  });

  it("rejects writing requests with the cookie but without the CSRF header", async () => {
    const app = createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() });
    const session = cookieOf(await register(app)).split(";")[0];
    const forged = await request(app).post("/api/sidebar/components").set("Cookie", session).send({ name: "Fremd" });
    expect(forged.status).toBe(403);
    expect(forged.body.error).toContain("CSRF");
    const ownApp = await request(app).post("/api/sidebar/components").set("Cookie", session).set("X-EAM-CSRF", "1").send({});
    expect(ownApp.body.error ?? "").not.toContain("CSRF");
  });

  it("keeps the bearer token for scripts (no CSRF header needed)", async () => {
    const app = createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() });
    const { token } = (await register(app)).body as { token: string };
    const me = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${token}`);
    expect(me.status).toBe(200);
  });

  it("clears the cookie on logout, even when the session already expired", async () => {
    const app = createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() });
    const logout = await request(app).post("/api/auth/logout").set("Cookie", "eam_session=expired-or-invalid");
    expect(logout.status).toBe(204);
    expect(cookieOf(logout)).toMatch(/^eam_session=; Path=\/api; HttpOnly; SameSite=Strict; Max-Age=0/);
  });

  it("does not reveal the server technology", async () => {
    const response = await request(createApp({ jwtSecret: SECRET, authRepository: new MemoryAuthRepository() })).get("/api/health");
    expect(response.headers["x-powered-by"]).toBeUndefined();
  });
});
