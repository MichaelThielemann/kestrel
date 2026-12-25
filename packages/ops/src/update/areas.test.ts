import { afterEach, describe, expect, it } from "vitest";
import type { BlobArea } from "../areas.ts";
import { fromJsonl, keys, parseJsonOrNull } from "../layout.ts";
import { MemoryBucket, memoryStore } from "../memoryStore.ts";
import { CloudFoundryRun, RUN_LOCATION, RUN_PREFIXES, RUN_SETTINGS, type CommandRun } from "./cloudFoundryRun.fixture.ts";
import { UPDATE_EXIT, type HostFacts } from "./types.ts";

const AREAS: BlobArea[] = [
  { prefix: RUN_PREFIXES.replica, role: "replica", module: "replication/sqlite" },
  { prefix: RUN_PREFIXES.media, role: "originals", module: "media/default" },
  { prefix: RUN_PREFIXES.delivery, role: "delivery", module: "delivery/static" },
  { prefix: RUN_PREFIXES.derived, role: "derived", module: "images/default" },
];
const NAMED: HostFacts = { blobAreas: AREAS };
const MOVED: HostFacts = { blobAreas: AREAS.map((area) => (area.role === "originals" ? { ...area, prefix: "uploads/" } : area)) };
const BROKEN: HostFacts = { blobAreasProblem: "the configuration does not load" };

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("the places of the files during an update", { timeout: 120_000 }, () => {
  const runs: CloudFoundryRun[] = [];
  afterEach(async () => {
    for (const run of runs.splice(0)) await run.dispose();
  });

  const textOf = async (s: CloudFoundryRun, key: string): Promise<string | null> => {
    const data = await s.store.get(key);
    return data === null ? null : new TextDecoder().decode(data);
  };
  const runIdOf = (command: CommandRun): string => String(command.json.runId);

  async function deployRelease(s: CloudFoundryRun, app: Record<string, unknown>, host: HostFacts): Promise<CommandRun> {
    const prepared = await s.update(["prepare"], { app, host });
    expect(prepared.code, prepared.stderr).toBe(0);
    const deploy = await s.update(["deploy"], { app, host });
    expect(deploy.code, deploy.stderr).toBe(0);
    return deploy;
  }

  async function deployed(app: Record<string, unknown>, host: HostFacts): Promise<{ s: CloudFoundryRun; runId: string }> {
    const s = await CloudFoundryRun.create(memoryStore(new MemoryBucket("kestrel-test")), { version: "6.0.0" });
    runs.push(s);
    s.addRelease({ version: "6.0.1" });
    for (const name of ["kept", "changed", "gone"]) await s.store.put(`inbox/${name}.txt`, encode(name));
    const deploy = await deployRelease(s, app, host);
    await s.store.put("inbox/changed.txt", encode("changed by the new release"));
    await s.store.delete("inbox/gone.txt");
    await s.store.put("inbox/later.txt", encode("later"));
    await s.store.put(`${RUN_PREFIXES.delivery}later/index.html`, encode("a page of the new release"));
    return { s, runId: runIdOf(deploy) };
  }

  async function withoutAreas(s: CloudFoundryRun, runId: string): Promise<void> {
    const gate = (await s.run(runId)).records.find((r) => r.step === "gate" && r.state === "started");
    if (gate === undefined) throw new Error("the run has no gate record");
    const key = RUN_LOCATION + keys.journal(runId, gate.seq, "gate", "started");
    const entry: unknown = parseJsonOrNull((await s.store.get(key)) ?? new Uint8Array());
    await s.store.put(key, encode(JSON.stringify({ ...Object(entry), data: { phase: "deploy" } })));
    expect((await s.run(runId)).areas).toBeNull();
  }

  const expectRolledBack = async (s: CloudFoundryRun, rolled: CommandRun): Promise<void> => {
    expect(rolled.code, rolled.stderr).toBe(0);
    expect(s.current().version).toBe("6.0.0");
    expect([await textOf(s, "inbox/kept.txt"), await textOf(s, "inbox/changed.txt"), await textOf(s, "inbox/gone.txt"), await textOf(s, "inbox/later.txt")]).toEqual(["kept", "changed by the new release", "gone", "later"]);
    expect(await textOf(s, `${RUN_PREFIXES.delivery}later/index.html`)).toBeNull();
    expect(rolled.stderr).toContain("1 stored file(s) changed since backup");
  };

  it("records at the gate what the modules named, and rolls back from the journal while the project no longer loads", async () => {
    const { s, runId } = await deployed({}, NAMED);
    expect((await s.run(runId)).areas).toMatchObject({ replica: RUN_PREFIXES.replica, originals: RUN_PREFIXES.media, delivery: RUN_PREFIXES.delivery, derived: [RUN_PREFIXES.derived] });
    const status = await s.update(["status"], { app: {}, host: BROKEN });
    expect(status.code, status.stderr).toBe(0);
    await expectRolledBack(s, await s.update(["rollback"], { app: {}, host: BROKEN, answers: { "rollback-accepted": "accept" } }));
    const restored = (await s.run(runId)).records.find((r) => r.step === "restore-delivery" && r.state === "done");
    expect(restored?.data).toMatchObject({ stored: { written: 1, kept: 1 } });
  });

  it("rolls back from the journal although the settings and the modules name other places by then", async () => {
    const { s } = await deployed({}, NAMED);
    await expectRolledBack(s, await s.update(["rollback"], { app: { ...RUN_SETTINGS, mediaPrefix: "elsewhere/", deliveryPrefix: "inbox/" }, host: MOVED }));
  });

  it("rolls back a run whose journal names no places with the settings, whatever the modules name", async () => {
    const { s, runId } = await deployed(RUN_SETTINGS, {});
    await withoutAreas(s, runId);
    await expectRolledBack(s, await s.update(["rollback"], { app: RUN_SETTINGS, host: MOVED }));
  });

  it("names the missing setting when neither the journal nor the settings know a place", async () => {
    const { s, runId } = await deployed(RUN_SETTINGS, {});
    await withoutAreas(s, runId);
    const refused = await s.update(["rollback"], { app: { ...RUN_SETTINGS, replicaPrefix: undefined } });
    expect(refused.code).toBe(UPDATE_EXIT.usage);
    expect(refused.stderr).toContain("app.replicaPrefix is missing, and the modules could not name it: this command does not ask them, and the journal names no place");
    expect((await s.run(runId)).state).toBe("verified");
  });

  it("accepts and cleans up from the journal, and deletes no file outside the originals", async () => {
    const { s, runId } = await deployed({}, NAMED);
    s.app?.run(`DELETE FROM media_items WHERE "id" = 'm1'`);
    await s.app?.sync();
    const outside = (await s.store.list("inbox/")).map((info) => info.key);
    const accepted = await s.update(["accept"], { app: {}, host: BROKEN });
    expect(accepted.code, accepted.stderr).toBe(0);
    const cleaned = await s.update(["cleanup"], { app: {}, host: BROKEN, update: { cleanupAfterDays: 0 }, answers: { "cleanup-delete": "accept" } });
    expect(cleaned.code, cleaned.stderr).toBe(0);
    const record = (await s.run(runId)).records.find((r) => r.step === "cleanup-delete" && r.state === "done");
    expect(record?.data.deleted).toEqual([expect.stringMatching(new RegExp(`^${RUN_PREFIXES.media}m1/`))]);
    expect((await s.store.list("inbox/")).map((info) => info.key)).toEqual(outside);
  });

  it("refuses a deploy with exit 2 before it opens a run when the settings and the modules differ", async () => {
    const s = await CloudFoundryRun.create(memoryStore(new MemoryBucket("kestrel-test")), { version: "6.0.0" });
    runs.push(s);
    s.addRelease({ version: "6.0.1" });
    expect((await s.update(["status"], { app: {} })).code).toBe(0);
    for (const command of ["prepare", "deploy"]) {
      const refused = await s.update([command], { host: MOVED });
      expect(refused.code, command).toBe(UPDATE_EXIT.usage);
      expect(refused.json).toMatchObject({ ok: false, code: "area-differs", element: "app.mediaPrefix" });
    }
    expect(await s.store.list(`${RUN_LOCATION}runs/`)).toEqual([]);
    expect(s.cf.actions).toEqual([]);
  });

  it("keeps the files of the running release when the new one renders under another prefix, and brings them back in a rollback", async () => {
    const s = await CloudFoundryRun.create(memoryStore(new MemoryBucket("kestrel-test")), { version: "6.0.0" });
    runs.push(s);
    s.addRelease({ version: "6.0.1" });
    const pages = (await s.store.list(RUN_PREFIXES.delivery)).map((info) => info.key);
    const deploy = await deployRelease(s, {}, { blobAreas: AREAS.map((area) => (area.role === "delivery" ? { ...area, prefix: "public/" } : area)) });
    const cutover = (await s.run(runIdOf(deploy))).cutoverBackup ?? "";
    const stored = fromJsonl((await s.store.get(RUN_LOCATION + keys.stored(cutover))) ?? new Uint8Array()).map((entry) => String(Reflect.get(Object(entry), "key")));
    expect(stored).toEqual(expect.arrayContaining(pages));
    for (const page of pages) await s.store.delete(page);
    await s.store.put("public/index.html", encode("rendered by the new release"));
    const rolled = await s.update(["rollback"], { app: {} });
    expect(rolled.code, rolled.stderr).toBe(0);
    expect((await s.store.list(RUN_PREFIXES.delivery)).map((info) => info.key)).toEqual(expect.arrayContaining(pages));
    expect(await textOf(s, "public/index.html")).toBeNull();
  });
});
