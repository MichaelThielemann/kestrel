import { describe, expect, it } from "vitest";
import { createFakePersistence } from "@michaelthielemann/kestrel-contracts/testing/fakePersistence";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { definePipeline } from "@michaelthielemann/kestrel/definePipeline";
import { runPipeline } from "@michaelthielemann/kestrel/testing/runPipeline";
import { SESSIONS, createAuthnMulti, sessionId, type AuthnMulti, type OwnSession } from "./impl.ts";
import module, { configSchema } from "./module.ts";

const listPipeline = definePipeline({ name: "listSessions", steps: ["authn.requireUser", "authn.listSessions"] });
const endPipeline = definePipeline({ name: "endSession", steps: ["authn.requireUser", "authn.endSession"] });
const endOthersPipeline = definePipeline({
  name: "endOtherSessions",
  steps: ["authn.requireUser", "authn.endOtherSessions"],
});
const loginPipeline = definePipeline({ name: "login", steps: ["authn.login"] });
const createUserPipeline = definePipeline({ name: "createUser", steps: ["authn.createUser"] });

async function setup(idleTimeoutSeconds?: number) {
  const clock = { t: 1_000_000 };
  const db = createFakePersistence();
  const config = configSchema.parse({
    minPasswordLength: 8,
    ...(idleTimeoutSeconds === undefined ? {} : { idleTimeoutSeconds }),
  });
  const instance: AuthnMulti = await createAuthnMulti(config, db, () => clock.t);
  const modules = [{ module, instance }];
  for (const username of ["bob", "carol"])
    await runPipeline(createUserPipeline, { body: { username, password: "long-enough" } }, { modules });
  const signIn = async (username: string): Promise<string> => {
    const res = await runPipeline(loginPipeline, { body: { username, password: "long-enough" } }, { modules });
    return boundaryCast<{ token: string }>(res.result, "json").token;
  };
  const as = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });
  const list = async (token: string): Promise<OwnSession[]> =>
    boundaryCast<OwnSession[]>((await runPipeline(listPipeline, as(token), { modules })).result, "json");
  return { clock, db, instance, modules, signIn, as, list };
}

describe("authn/multi own sessions", () => {
  it("lists the caller's live sessions newest first and marks the current one, without a token", async () => {
    const { clock, signIn, list } = await setup(900);
    const first = await signIn("bob");
    clock.t += 5_000;
    const second = await signIn("bob");
    await signIn("carol");
    clock.t += 7_000;
    const sessions = await list(second);
    expect(sessions).toEqual([
      { id: sessionId(second), createdAt: 1_005_000, lastSeenAt: 1_005_000, current: true },
      { id: sessionId(first), createdAt: 1_000_000, lastSeenAt: 1_000_000, current: false },
    ]);
    expect(JSON.stringify(sessions)).not.toContain(first);
    expect(JSON.stringify(sessions)).not.toContain(second);
  });

  it("reports no last request time while no idle limit is set", async () => {
    const { signIn, list } = await setup();
    await signIn("bob");
    const token = await signIn("bob");
    const sessions = await list(token);
    expect(sessions).toHaveLength(2);
    expect(sessions.every((session) => session.lastSeenAt === null)).toBe(true);
  });

  it("leaves out a session whose idle limit has passed", async () => {
    const { clock, signIn, list } = await setup(120);
    await signIn("bob");
    clock.t += 60_000;
    const current = await signIn("bob");
    clock.t += 100_000;
    expect((await list(current)).map((session) => session.id)).toEqual([sessionId(current)]);
  });

  it("ends one session of the caller, and answers 404 for a handle of another user or an unknown one", async () => {
    const { signIn, as, list, modules } = await setup();
    const mine = await signIn("bob");
    const other = await signIn("bob");
    const theirs = await signIn("carol");
    const refused = await runPipeline(endPipeline, { ...as(mine), params: { id: sessionId(theirs) } }, { modules });
    expect(refused.status).toBe(404);
    expect((await runPipeline(endPipeline, { ...as(mine), params: { id: "nothing" } }, { modules })).status).toBe(404);
    expect((await runPipeline(listPipeline, as(theirs), { modules })).status).toBe(200);
    const ended = await runPipeline(endPipeline, { ...as(mine), params: { id: sessionId(other) } }, { modules });
    expect(ended.status).toBe(200);
    expect(ended.result).toEqual({ ok: true, current: false });
    expect(ended.headers).toBeUndefined();
    expect((await list(mine)).map((session) => session.id)).toEqual([sessionId(mine)]);
    expect((await runPipeline(listPipeline, as(other), { modules })).status).toBe(401);
  });

  it("removes the cookie when the caller ends the current session", async () => {
    const { signIn, as, modules } = await setup();
    const token = await signIn("bob");
    const res = await runPipeline(endPipeline, { ...as(token), params: { id: sessionId(token) } }, { modules });
    expect(res.result).toEqual({ ok: true, current: true });
    expect(res.headers?.["set-cookie"]).toContain("Max-Age=0");
    expect((await runPipeline(listPipeline, as(token), { modules })).status).toBe(401);
  });

  it("ends every other session of the caller and keeps the current one and other users' sessions", async () => {
    const { signIn, as, list, modules } = await setup();
    const keep = await signIn("bob");
    const gone = await signIn("bob");
    const theirs = await signIn("carol");
    const res = await runPipeline(endOthersPipeline, as(keep), { modules });
    expect(res.result).toEqual({ ok: true, ended: 1 });
    expect((await list(keep)).map((session) => session.id)).toEqual([sessionId(keep)]);
    expect((await runPipeline(listPipeline, as(gone), { modules })).status).toBe(401);
    expect((await list(theirs)).length).toBe(1);
    expect((await runPipeline(endOthersPipeline, as(keep), { modules })).result).toEqual({ ok: true, ended: 0 });
  });

  it("refuses all three steps without a session", async () => {
    const { modules } = await setup();
    for (const pipeline of [listPipeline, endPipeline, endOthersPipeline])
      expect((await runPipeline(pipeline, { params: { id: "x" } }, { modules })).status).toBe(401);
  });

  it("never reports a start later than now when the lifetime was shortened after the session began", async () => {
    const { clock, db, signIn } = await setup();
    const token = await signIn("bob");
    const shorter = await createAuthnMulti(
      configSchema.parse({ minPasswordLength: 8, sessionTtlSeconds: 3600 }),
      db,
      () => clock.t,
    );
    const user = await shorter.listUsers();
    const id = user.ok ? (user.value.find((u) => u.username === "bob")?.id ?? "") : "";
    const listed = await shorter.listSessions(id, token);
    expect(listed.ok ? listed.value.map((session) => session.createdAt) : []).toEqual([clock.t]);
  });

  it("stores no session field beyond the ones it already had", async () => {
    const { db, signIn } = await setup(900);
    const token = await signIn("bob");
    const row = await db.findOne(SESSIONS, { id: sessionId(token) });
    const fields = row.ok && row.value ? Object.keys(row.value).sort() : [];
    expect(fields).toEqual(["authTime", "expiresAt", "id", "lastSeenAt", "userId"]);
  });
});
