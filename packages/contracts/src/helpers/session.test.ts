import { describe, expect, it } from "vitest";
import { createContext } from "@michaelthielemann/kestrel/context";
import { expectErr, expectOk } from "../testing/result.ts";
import { createAuthnFake } from "../testing/fakeAuthn.ts";
import { BACKGROUND_HEADER, clearedSessionCookie, isBackgroundRequest, NOT_AUTHENTICATED, requestToken, sessionCookie, sessionCookieName, sessionStepDescriptions, sessionSteps } from "./session.ts";

describe("session cookie names", () => {
  it("uses the __Host- prefix whenever the cookie is Secure, and the plain name only without Secure", () => {
    expect(sessionCookieName(true)).toBe("__Host-kestrel_token");
    expect(sessionCookieName(false)).toBe("kestrel_token");
    expect(sessionCookie("t", { maxAgeSeconds: 60, secure: true })).toMatch(/^__Host-kestrel_token=t; Path=\/; Max-Age=60; HttpOnly; Secure; SameSite=Strict$/);
    expect(sessionCookie("t", { maxAgeSeconds: 60, secure: false })).toMatch(/^kestrel_token=t; Path=\/; Max-Age=60; HttpOnly; SameSite=Strict$/);
    expect(clearedSessionCookie({ secure: true })).toMatch(/^__Host-kestrel_token=;/);
  });

  it("reads only the cookie of the configured name", () => {
    expect(requestToken({ cookie: "kestrel_token=a; __Host-kestrel_token=b" })).toEqual({ token: "b", source: "cookie" });
    expect(requestToken({ cookie: "kestrel_token=a" })).toBeUndefined();
    expect(requestToken({ cookie: "__Host-kestrel_token=b; kestrel_token=a" }, "kestrel_token")).toEqual({ token: "a", source: "cookie" });
  });
});

describe("session steps", () => {
  const cookie = { maxAgeSeconds: 60, secure: false };
  const ctx = (name: string, headers: Record<string, string> = {}) => createContext({ trigger: { kind: "http", name }, payload: {}, params: {}, headers });

  async function signedIn() {
    const authn = createAuthnFake("alice", "long-enough");
    const session = expectOk(await authn.login({ username: "alice", password: "long-enough" }));
    if (!session) throw new Error("the fake refused its own credentials");
    return { steps: sessionSteps(authn, () => cookie), token: session.token };
  }

  it("identify the caller by bearer token or by the cookie of the configured name, and require one where asked", async () => {
    const { steps, token } = await signedIn();
    expect(expectOk(await steps.identifyUser(ctx("GET /me"))).identity).toBeUndefined();
    expect(expectOk(await steps.identifyUser(ctx("GET /me", { authorization: `Bearer ${token}` }))).identity?.id).toBe("alice");
    expect(expectOk(await steps.requireUser(ctx("GET /me", { cookie: `kestrel_token=${token}` }))).token).toBe(token);
    expectErr(await steps.requireUser(ctx("GET /me", { cookie: `__Host-kestrel_token=${token}` })), "UNAUTHENTICATED");
    expectErr(await steps.requireUser(ctx("GET /me", { authorization: "Bearer unknown" })), "UNAUTHENTICATED");
    expect(expectOk(await steps.identifyUser(ctx("GET /me", { authorization: "Bearer unknown" }))).identity).toBeUndefined();
  });

  it("refuse a state-changing request authenticated by the cookie from another origin, but not one with a bearer token", async () => {
    const { steps, token } = await signedIn();
    const foreign = { cookie: `kestrel_token=${token}`, "sec-fetch-site": "cross-site" };
    expectErr(await steps.identifyUser(ctx("POST /pages", foreign)), "FORBIDDEN");
    expectErr(await steps.requireUser(ctx("POST /pages", foreign)), "FORBIDDEN");
    expectOk(await steps.requireUser(ctx("POST /pages", { authorization: `Bearer ${token}`, "sec-fetch-site": "cross-site" })));
  });

  it("answer the identity, and end the session with a cleared cookie", async () => {
    const { steps, token } = await signedIn();
    expectErr(await steps.loadIdentity(ctx("GET /me")), "UNAUTHENTICATED");
    const identified = expectOk(await steps.requireUser(ctx("POST /logout", { authorization: `Bearer ${token}` })));
    expect(expectOk(await steps.loadIdentity(identified)).result).toEqual({ id: "alice", claims: {} });
    expectErr(await steps.logout(ctx("POST /logout")), "UNAUTHENTICATED");
    const out = expectOk(await steps.logout(identified));
    expect(out.responseHeaders).toEqual({ "set-cookie": clearedSessionCookie(cookie) });
    expect(out.result).toEqual({ ok: true });
    expectErr(await steps.requireUser(ctx("GET /me", { authorization: `Bearer ${token}` })), "UNAUTHENTICATED");
  });

  it("describe exactly the steps they build", () => {
    expect(Object.keys(sessionStepDescriptions)).toEqual(Object.keys(sessionSteps(createAuthnFake(), () => cookie)));
    expect(sessionStepDescriptions.requireUser).toMatchObject({ writes: ["token", "identity"], security: "required" });
  });
});

describe("background requests", () => {
  const cookie = { maxAgeSeconds: 60, secure: false };
  const ctx = (headers: Record<string, string>) => createContext({ trigger: { kind: "http", name: "GET /x" }, payload: {}, params: {}, headers });

  it("counts a request as background only with a non-empty header value", () => {
    expect(isBackgroundRequest({ [BACKGROUND_HEADER]: "1" })).toBe(true);
    expect(isBackgroundRequest({ [BACKGROUND_HEADER]: "  " })).toBe(false);
    expect(isBackgroundRequest({})).toBe(false);
  });

  it("resolves a background request through resolveWithoutActivity when the module has it, and through resolve otherwise", async () => {
    const authn = createAuthnFake("alice", "long-enough");
    const session = expectOk(await authn.login({ username: "alice", password: "long-enough" }));
    const headers = { authorization: `Bearer ${session?.token ?? ""}` };
    const calls: string[] = [];
    const tracking = {
      resolve: (token: string) => (calls.push("resolve"), authn.resolve(token)),
      resolveWithoutActivity: (token: string) => (calls.push("quiet"), authn.resolve(token)),
      logout: (token: string) => authn.logout(token),
    };
    const steps = sessionSteps(tracking, () => cookie);
    expectOk(await steps.requireUser(ctx({ ...headers, [BACKGROUND_HEADER]: "1" })));
    expectOk(await steps.identifyUser(ctx({ ...headers, [BACKGROUND_HEADER]: "1" })));
    expectOk(await steps.requireUser(ctx(headers)));
    expect(calls).toEqual(["quiet", "quiet", "resolve"]);
    const plain = sessionSteps({ resolve: tracking.resolve, logout: tracking.logout }, () => cookie);
    expectOk(await plain.requireUser(ctx({ ...headers, [BACKGROUND_HEADER]: "1" })));
    expect(calls).toEqual(["quiet", "quiet", "resolve", "resolve"]);
  });
});

describe("session steps without a session", () => {
  it("say that no valid session is present and what to do", async () => {
    const steps = sessionSteps(createAuthnFake("alice", "long-enough"), () => ({ secure: false, sameSite: "lax", maxAgeSeconds: 60 }));
    const bare = createContext({ trigger: { kind: "http", name: "t" } });
    for (const step of [steps.requireUser, steps.loadIdentity, steps.logout]) {
      const result = await step(bare);
      expect(result.ok ? null : result.error.message).toBe("authn: not authenticated, no valid session; sign in again");
    }
    expect(NOT_AUTHENTICATED).toBe("authn: not authenticated, no valid session; sign in again");
  });
});
