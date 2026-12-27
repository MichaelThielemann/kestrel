import { describe, expect, it } from "vitest";
import { createContext } from "@michaelthielemann/kestrel/context";
import { expectErr, expectOk } from "../testing/result.ts";
import { createAuthnFake } from "../testing/fakeAuthn.ts";
import {
  ACCOUNT_HEADER,
  accountHeaderValue,
  BACKGROUND_HEADER,
  clearedSessionCookie,
  isBackgroundRequest,
  NOT_AUTHENTICATED,
  OTHER_ACCOUNT_REASON,
  requestToken,
  sessionCookie,
  sessionCookieName,
  sessionStepDescriptions,
  sessionSteps,
} from "./session.ts";

describe("session cookie names", () => {
  it("uses the __Host- prefix whenever the cookie is Secure, and the plain name only without Secure", () => {
    expect(sessionCookieName(true)).toBe("__Host-kestrel_token");
    expect(sessionCookieName(false)).toBe("kestrel_token");
    expect(sessionCookie("t", { maxAgeSeconds: 60, secure: true })).toMatch(
      /^__Host-kestrel_token=t; Path=\/; Max-Age=60; HttpOnly; Secure; SameSite=Strict$/,
    );
    expect(sessionCookie("t", { maxAgeSeconds: 60, secure: false })).toMatch(
      /^kestrel_token=t; Path=\/; Max-Age=60; HttpOnly; SameSite=Strict$/,
    );
    expect(clearedSessionCookie({ secure: true })).toMatch(/^__Host-kestrel_token=;/);
  });

  it("reads only the cookie of the configured name", () => {
    expect(requestToken({ cookie: "kestrel_token=a; __Host-kestrel_token=b" })).toEqual({
      token: "b",
      source: "cookie",
    });
    expect(requestToken({ cookie: "kestrel_token=a" })).toBeUndefined();
    expect(requestToken({ cookie: "__Host-kestrel_token=b; kestrel_token=a" }, "kestrel_token")).toEqual({
      token: "a",
      source: "cookie",
    });
  });
});

describe("session steps", () => {
  const cookie = { maxAgeSeconds: 60, secure: false };
  const ctx = (name: string, headers: Record<string, string> = {}) =>
    createContext({ trigger: { kind: "http", name }, payload: {}, params: {}, headers });

  async function signedIn() {
    const authn = createAuthnFake("alice", "long-enough");
    const session = expectOk(await authn.login({ username: "alice", password: "long-enough" }));
    if (!session) throw new Error("the fake refused its own credentials");
    return { steps: sessionSteps(authn, () => cookie), token: session.token };
  }

  it("identify the caller by bearer token or by the cookie of the configured name, and require one where asked", async () => {
    const { steps, token } = await signedIn();
    expect(expectOk(await steps.identifyUser(ctx("GET /me"))).identity).toBeUndefined();
    expect(expectOk(await steps.identifyUser(ctx("GET /me", { authorization: `Bearer ${token}` }))).identity?.id).toBe(
      "alice",
    );
    expect(expectOk(await steps.requireUser(ctx("GET /me", { cookie: `kestrel_token=${token}` }))).token).toBe(token);
    expectErr(await steps.requireUser(ctx("GET /me", { cookie: `__Host-kestrel_token=${token}` })), "UNAUTHENTICATED");
    expectErr(await steps.requireUser(ctx("GET /me", { authorization: "Bearer unknown" })), "UNAUTHENTICATED");
    expect(
      expectOk(await steps.identifyUser(ctx("GET /me", { authorization: "Bearer unknown" }))).identity,
    ).toBeUndefined();
  });

  it("refuse a state-changing request authenticated by the cookie from another origin, but not one with a bearer token", async () => {
    const { steps, token } = await signedIn();
    const foreign = { cookie: `kestrel_token=${token}`, "sec-fetch-site": "cross-site" };
    expectErr(await steps.identifyUser(ctx("POST /pages", foreign)), "FORBIDDEN");
    expectErr(await steps.requireUser(ctx("POST /pages", foreign)), "FORBIDDEN");
    expectOk(
      await steps.requireUser(ctx("POST /pages", { authorization: `Bearer ${token}`, "sec-fetch-site": "cross-site" })),
    );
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
  const ctx = (headers: Record<string, string>) =>
    createContext({ trigger: { kind: "http", name: "GET /x" }, payload: {}, params: {}, headers });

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
    const steps = sessionSteps(createAuthnFake("alice", "long-enough"), () => ({
      secure: false,
      sameSite: "lax",
      maxAgeSeconds: 60,
    }));
    const bare = createContext({ trigger: { kind: "http", name: "t" } });
    for (const step of [steps.requireUser, steps.loadIdentity, steps.logout]) {
      const result = await step(bare);
      expect(result.ok ? null : result.error.message).toBe("authn: not authenticated, no valid session; sign in again");
    }
    expect(NOT_AUTHENTICATED).toBe("authn: not authenticated, no valid session; sign in again");
  });
});

describe("session steps with the account the page was loaded for", () => {
  const cookie = { maxAgeSeconds: 60, secure: false };
  const ctx = (name: string, headers: Record<string, string>) =>
    createContext({ trigger: { kind: "http", name }, payload: {}, params: {}, headers });
  const both = ["identifyUser", "requireUser"] as const;

  async function signedIn(tracks: boolean) {
    const fake = createAuthnFake("alice", "long-enough");
    const session = expectOk(await fake.login({ username: "alice", password: "long-enough" }));
    const calls: string[] = [];
    const resolve = (token: string) => (calls.push("activity"), fake.resolve(token));
    const logout = (token: string) => fake.logout(token);
    const quiet = (token: string) => (calls.push("quiet"), fake.resolve(token));
    const authn = tracks ? { resolve, logout, resolveWithoutActivity: quiet } : { resolve, logout };
    return {
      steps: sessionSteps(authn, () => cookie),
      calls,
      token: session?.token ?? "",
      bearer: { authorization: `Bearer ${session?.token ?? ""}` },
    };
  }

  it("is named x-kestrel-account", () => {
    expect(ACCOUNT_HEADER).toBe("x-kestrel-account");
    expect(OTHER_ACCOUNT_REASON).toBe("otherAccount");
  });

  it("passes a read and a write of the account the session belongs to", async () => {
    const { steps, token, bearer } = await signedIn(true);
    for (const step of both) {
      for (const [name, headers] of [
        ["GET /pages", bearer],
        ["PUT /pages", { cookie: `kestrel_token=${token}`, "sec-fetch-site": "same-origin" }],
      ] as const) {
        expect(expectOk(await steps[step](ctx(name, { ...headers, [ACCOUNT_HEADER]: "alice" }))).identity?.id).toBe(
          "alice",
        );
      }
    }
  });

  it("refuses a read and a write of another account as a conflict that names no account", async () => {
    const { steps, token, bearer } = await signedIn(true);
    for (const step of both) {
      for (const [name, headers] of [
        ["GET /pages", bearer],
        ["PUT /pages", { cookie: `kestrel_token=${token}`, "sec-fetch-site": "same-origin" }],
      ] as const) {
        const error = expectErr(
          await steps[step](ctx(name, { ...headers, [ACCOUNT_HEADER]: "mallory-9" })),
          "CONFLICT",
        );
        expect(error).toEqual({
          code: "CONFLICT",
          status: 409,
          retryable: false,
          message:
            "authn: request refused, the session belongs to another account than the one the page was loaded for",
          hint: "reload the page",
          details: { reason: OTHER_ACCOUNT_REASON },
        });
        expect(JSON.stringify(error)).not.toMatch(/alice|mallory/);
      }
    }
  });

  it("refuses a header sent twice or very long, even when it starts with the right account", async () => {
    const { steps, bearer } = await signedIn(true);
    for (const value of ["alice, alice", "alice, mallory-9", `alice${"x".repeat(100_000)}`]) {
      for (const step of both) {
        const error = expectErr(
          await steps[step](ctx("GET /pages", { ...bearer, [ACCOUNT_HEADER]: value })),
          "CONFLICT",
        );
        expect(JSON.stringify(error).length).toBeLessThan(300);
      }
    }
  });

  const ids = ["Łukasz", "admin ", "100%", "%41", "Doe, Jane", "eagle 🦅"];

  async function signedInAs(id: string) {
    const authn = createAuthnFake(id, "long-enough");
    const session = expectOk(await authn.login({ username: id, password: "long-enough" }));
    return { steps: sessionSteps(authn, () => cookie), bearer: { authorization: `Bearer ${session?.token ?? ""}` } };
  }

  it.each(ids)("passes the account %j named percent-encoded", async (id) => {
    const { steps, bearer } = await signedInAs(id);
    for (const step of both) {
      expect(
        expectOk(await steps[step](ctx("GET /pages", { ...bearer, [ACCOUNT_HEADER]: encodeURIComponent(id) }))).identity
          ?.id,
      ).toBe(id);
    }
  });

  it.each(ids)("encodes %j as a value a request can carry unchanged", (id) => {
    const value = accountHeaderValue(id);
    expect(new Headers({ [ACCOUNT_HEADER]: value }).get(ACCOUNT_HEADER)).toBe(value);
    expect(decodeURIComponent(value)).toBe(id);
  });

  it("takes a value that is not validly encoded for another account", async () => {
    for (const [id, value] of [
      ["%zz", "%zz"],
      ["alice", "%"],
      ["alice", "alice%E0%A4"],
    ] as const) {
      const { steps, bearer } = await signedInAs(id);
      for (const step of both) {
        const error = expectErr(
          await steps[step](ctx("GET /pages", { ...bearer, [ACCOUNT_HEADER]: value })),
          "CONFLICT",
        );
        expect(error.details).toEqual({ reason: OTHER_ACCOUNT_REASON });
      }
    }
  });

  it("answers 401 from both steps when a request with the header has no session", async () => {
    const { steps } = await signedIn(true);
    for (const step of both) {
      for (const headers of [{}, { authorization: "Bearer ended" }, { cookie: "kestrel_token=ended" }]) {
        const error = expectErr(
          await steps[step](ctx("GET /pages", { ...headers, [ACCOUNT_HEADER]: "alice" })),
          "UNAUTHENTICATED",
        );
        expect(error.message).toBe(NOT_AUTHENTICATED);
      }
    }
  });

  it("changes nothing without the header or with an empty one", async () => {
    for (const headers of [{}, { [ACCOUNT_HEADER]: "" }, { [ACCOUNT_HEADER]: "  " }]) {
      const { steps, bearer, calls } = await signedIn(true);
      expect(expectOk(await steps.identifyUser(ctx("GET /pages", headers))).identity).toBeUndefined();
      expect(
        expectOk(await steps.identifyUser(ctx("GET /pages", { ...headers, authorization: "Bearer ended" }))).identity,
      ).toBeUndefined();
      expectErr(await steps.requireUser(ctx("GET /pages", headers)), "UNAUTHENTICATED");
      calls.length = 0;
      expect(expectOk(await steps.requireUser(ctx("GET /pages", { ...bearer, ...headers }))).identity?.id).toBe(
        "alice",
      );
      expect(calls).toEqual(["activity"]);
    }
  });

  it("checks the origin before the account", async () => {
    const { steps, token, calls } = await signedIn(true);
    for (const step of both) {
      expectErr(
        await steps[step](
          ctx("PUT /pages", {
            cookie: `kestrel_token=${token}`,
            "sec-fetch-site": "cross-site",
            [ACCOUNT_HEADER]: "mallory-9",
          }),
        ),
        "FORBIDDEN",
      );
    }
    expect(calls).toEqual([]);
  });

  it("counts activity only for a request it lets pass that is not a background one", async () => {
    const { steps, bearer, calls } = await signedIn(true);
    expectErr(await steps.requireUser(ctx("GET /pages", { ...bearer, [ACCOUNT_HEADER]: "mallory-9" })), "CONFLICT");
    expect(calls).toEqual(["quiet"]);
    calls.length = 0;
    expectOk(await steps.requireUser(ctx("GET /pages", { ...bearer, [ACCOUNT_HEADER]: "alice" })));
    expect(calls).toEqual(["quiet", "activity"]);
    calls.length = 0;
    expectOk(
      await steps.requireUser(ctx("GET /pages", { ...bearer, [ACCOUNT_HEADER]: "alice", [BACKGROUND_HEADER]: "1" })),
    );
    expect(calls).toEqual(["quiet"]);
  });

  it("works with a module that does not track activity", async () => {
    const { steps, bearer, calls } = await signedIn(false);
    expectErr(await steps.requireUser(ctx("GET /pages", { ...bearer, [ACCOUNT_HEADER]: "mallory-9" })), "CONFLICT");
    calls.length = 0;
    expectOk(await steps.requireUser(ctx("GET /pages", { ...bearer, [ACCOUNT_HEADER]: "alice" })));
    expect(calls).toEqual(["activity"]);
  });

  it("names the new answers in the description of both steps", () => {
    for (const step of both) {
      expect(sessionStepDescriptions[step].summary).toContain(ACCOUNT_HEADER);
      expect(sessionStepDescriptions[step].errors?.[409]).toBe(
        "the session belongs to another account than the one the request names",
      );
      expect(sessionStepDescriptions[step].errors?.[401]).toBeDefined();
    }
  });
});
