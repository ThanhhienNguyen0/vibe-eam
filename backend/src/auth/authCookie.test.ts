import { describe, expect, it } from "vitest";
import { cookieSecure, readCookie, sessionCookie, violatesCsrfProtection } from "./authCookie.js";

describe("#131 session cookie helpers", () => {
  it("reads the session cookie among others", () => {
    expect(readCookie("a=1; eam_session=abc.def; b=2", "eam_session")).toBe("abc.def");
    expect(readCookie("other=1", "eam_session")).toBeNull();
    expect(readCookie(undefined, "eam_session")).toBeNull();
  });

  it("is Secure in staging/production and follows the protocol locally", () => {
    expect(cookieSecure({ secure: false }, "true")).toBe(true);
    expect(cookieSecure({ secure: true }, "false")).toBe(false);
    expect(cookieSecure({ secure: true }, undefined)).toBe(true);
    expect(cookieSecure({ secure: false }, undefined)).toBe(false);
    expect(sessionCookie("t", true)).toContain("; Secure");
  });

  it("requires the CSRF header only for writing requests", () => {
    expect(violatesCsrfProtection("GET", undefined)).toBe(false);
    expect(violatesCsrfProtection("POST", undefined)).toBe(true);
    expect(violatesCsrfProtection("DELETE", "0")).toBe(true);
    expect(violatesCsrfProtection("PATCH", "1")).toBe(false);
  });
});
