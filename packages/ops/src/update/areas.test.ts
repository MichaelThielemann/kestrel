import { afterEach, describe, expect, it } from "vitest";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { BlobArea } from "../areas.ts";
import { deniedStore, type DeniedCall } from "../deniedStore.fixture.ts";
import { fromJsonl, keys, parseJsonOrNull, type Manifest } from "../layout.ts";
import { MemoryBucket, memoryStore } from "../memoryStore.ts";
import type { ObjectStore } from "../store.ts";
import {
  CloudFoundryRun,
  RUN_LOCATION,
  RUN_PREFIXES,
  RUN_SETTINGS,
  type CommandRun,
} from "./cloudFoundryRun.fixture.ts";
import { UPDATE_EXIT, type HostFacts } from "./types.ts";

const AREAS: BlobArea[] = [
  { prefix: RUN_PREFIXES.replica, role: "replica", module: "replication/sqlite" },
  { prefix: RUN_PREFIXES.media, role: "originals", module: "media/default" },
  { prefix: RUN_PREFIXES.delivery, role: "delivery", module: "delivery/static" },
  { prefix: RUN_PREFIXES.derived, role: "derived", module: "images/default" },
];
const NAMED: HostFacts = { blobAreas: AREAS };
const MOVED: HostFacts = {
  blobAreas: AREAS.map((area) => (area.role === "originals" ? { ...area, prefix: "uploads/" } : area)),
};
const BROKEN: HostFacts = { blobAreasProblem: "the configuration does not load" };

const DENIED: unknown = expect.stringContaining("access");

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

  async function deployed(
    app: Record<string, unknown>,
    host: HostFacts,
  ): Promise<{ s: CloudFoundryRun; runId: string }> {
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
    expect([
      await textOf(s, "inbox/kept.txt"),
      await textOf(s, "inbox/changed.txt"),
      await textOf(s, "inbox/gone.txt"),
      await textOf(s, "inbox/later.txt"),
    ]).toEqual(["kept", "changed by the new release", "gone", "later"]);
    expect(await textOf(s, `${RUN_PREFIXES.delivery}later/index.html`)).toBeNull();
    expect(rolled.stderr).toContain("1 stored file(s) changed since backup");
  };

  it("records at the gate what the modules named, and rolls back from the journal while the project no longer loads", async () => {
    const { s, runId } = await deployed({}, NAMED);
    expect((await s.run(runId)).areas).toMatchObject({
      replica: RUN_PREFIXES.replica,
      originals: RUN_PREFIXES.media,
      delivery: RUN_PREFIXES.delivery,
      derived: [{ prefix: RUN_PREFIXES.derived }],
    });
    const status = await s.update(["status"], { app: {}, host: BROKEN });
    expect(status.code, status.stderr).toBe(0);
    await expectRolledBack(
      s,
      await s.update(["rollback"], { app: {}, host: BROKEN, answers: { "rollback-accepted": "accept" } }),
    );
    const restored = (await s.run(runId)).records.find((r) => r.step === "restore-delivery" && r.state === "done");
    expect(restored?.data).toMatchObject({ stored: { written: 1, kept: ["inbox/changed.txt"] } });
  });

  it("rolls back from the journal although the settings and the modules name other places by then", async () => {
    const { s } = await deployed({}, NAMED);
    await expectRolledBack(
      s,
      await s.update(["rollback"], {
        app: { ...RUN_SETTINGS, mediaPrefix: "elsewhere/", deliveryPrefix: "inbox/" },
        host: MOVED,
      }),
    );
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
    expect(refused.stderr).toContain(
      "app.replicaPrefix is missing, and the modules could not name it: this command does not ask them, and the journal names no place",
    );
    expect((await s.run(runId)).state).toBe("verified");
  });

  it("accepts and cleans up from the journal, and deletes no file outside the originals", async () => {
    const { s, runId } = await deployed({}, NAMED);
    s.app?.run(`DELETE FROM media_items WHERE "id" = 'm1'`);
    await s.app?.sync();
    const outside = (await s.store.list("inbox/")).map((info) => info.key);
    const accepted = await s.update(["accept"], { app: {}, host: BROKEN });
    expect(accepted.code, accepted.stderr).toBe(0);
    const cleaned = await s.update(["cleanup"], {
      app: {},
      host: BROKEN,
      update: { cleanupAfterDays: 0 },
      answers: { "cleanup-delete": "accept" },
    });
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
    const deploy = await deployRelease(
      s,
      {},
      { blobAreas: AREAS.map((area) => (area.role === "delivery" ? { ...area, prefix: "public/" } : area)) },
    );
    const cutover = (await s.run(runIdOf(deploy))).cutoverBackup ?? "";
    const stored = fromJsonl((await s.store.get(RUN_LOCATION + keys.stored(cutover))) ?? new Uint8Array()).map(
      (entry) => String(Reflect.get(Object(entry), "key")),
    );
    expect(stored).toEqual(expect.arrayContaining(pages));
    for (const page of pages) await s.store.delete(page);
    await s.store.put("public/index.html", encode("rendered by the new release"));
    const rolled = await s.update(["rollback"], { app: {} });
    expect(rolled.code, rolled.stderr).toBe(0);
    expect((await s.store.list(RUN_PREFIXES.delivery)).map((info) => info.key)).toEqual(expect.arrayContaining(pages));
    expect(await textOf(s, "public/index.html")).toBeNull();
  });

  const denying = (denies: (call: DeniedCall) => boolean, name?: string) => ({
    store: (inner: ObjectStore): ObjectStore => deniedStore(inner, denies, name),
  });
  const cutoverOf = async (s: CloudFoundryRun, runId: string): Promise<string> =>
    (await s.run(runId)).cutoverBackup ?? "";
  const deliveryRecord = async (s: CloudFoundryRun, runId: string): Promise<unknown> =>
    (await s.run(runId)).records.find((r) => r.step === "restore-delivery" && r.state === "done")?.data;
  const safetyManifest = async (s: CloudFoundryRun, runId: string): Promise<Manifest> => {
    const id = (await s.run(runId)).records.find((r) => r.step === "rollback-guard" && r.state === "done")?.data
      .backupId;
    return boundaryCast<Manifest>(
      parseJsonOrNull((await s.store.get(RUN_LOCATION + keys.manifest(String(id)))) ?? new Uint8Array()),
      "json",
    );
  };

  it("refuses a rollback before anything stops when the cutover backup's list of stored files is damaged", async () => {
    const { s, runId } = await deployed({}, NAMED);
    await s.store.put(RUN_LOCATION + keys.stored(await cutoverOf(s, runId)), encode('{"key":'));
    const refused = await s.update(["rollback"], { app: {} });
    expect(refused.code).not.toBe(0);
    expect(refused.json.message).toMatch(
      /stored\.jsonl of the cutover backup .* is damaged: .*nothing was stopped or changed/,
    );
    expect([s.current().version, (await s.run(runId)).state]).toEqual(["6.0.1", "verified"]);
  });

  it("goes on after the stop without the stored files when their list can no longer be read", async () => {
    const { s, runId } = await deployed({}, NAMED);
    const list = RUN_LOCATION + keys.stored(await cutoverOf(s, runId));
    let reads = 0;
    const rolled = await s.update(["rollback"], {
      app: {},
      ...denying(({ call, key }) => call === "get" && key === list && ++reads > 1),
    });
    expect(rolled.code, rolled.stderr).toBe(0);
    expect(s.current().version).toBe("6.0.0");
    expect(rolled.stderr).toContain("1 stored file(s) could not be compared or put back");
    expect(await deliveryRecord(s, runId)).toMatchObject({
      stored: { written: 0, kept: [], failed: [{ key: list, reason: DENIED }] },
    });
    expect(await textOf(s, "inbox/gone.txt")).toBeNull();
  });

  it("goes on when a stored file cannot be put back, names it in a warning and the journal, and puts back the others", async () => {
    const { s, runId } = await deployed({}, NAMED);
    await s.store.delete("inbox/kept.txt");
    const rolled = await s.update(["rollback"], {
      app: {},
      ...denying(({ call, target }) => call === "copy" && target === "inbox/gone.txt"),
    });
    expect(rolled.code, rolled.stderr).toBe(0);
    expect(s.current().version).toBe("6.0.0");
    expect(rolled.stderr).toMatch(/warning: 1 stored file\(s\) could not be compared or put back.*inbox\/gone\.txt/);
    expect(await deliveryRecord(s, runId)).toMatchObject({
      stored: { written: 1, kept: ["inbox/changed.txt"], failed: [{ key: "inbox/gone.txt" }] },
    });
    const status = (await s.update(["status"], { app: {}, json: false })).stdout;
    expect(status).toMatch(
      /1 stored file\(s\) the rollback could not compare or put back: inbox\/gone\.txt \(.*access/,
    );
    expect(status).toContain("1 stored file(s) changed since the cutover backup and stay: inbox/changed.txt");
    expect((await s.update(["status"], { app: {} })).json).toMatchObject({
      run: { report: { stored: { kept: ["inbox/changed.txt"], failed: [{ key: "inbox/gone.txt", reason: DENIED }] } } },
    });
    expect([await textOf(s, "inbox/kept.txt"), await textOf(s, "inbox/gone.txt")]).toEqual(["kept", null]);
  });

  it("takes the pre-restore backup without a stored file nobody can read, and names it in the manifest", async () => {
    const { s, runId } = await deployed({}, NAMED);
    const rolled = await s.update(["rollback"], {
      app: {},
      ...denying(({ call, key }) => call === "copy" && key === "inbox/later.txt"),
    });
    await expectRolledBack(s, rolled);
    expect(rolled.stderr).toMatch(
      /warning: 1 stored file\(s\) could not be copied, so the backup lacks them.*inbox\/later\.txt/,
    );
    const { stored } = await safetyManifest(s, runId);
    expect(stored).toMatchObject({ count: 2, unreadable: [{ key: "inbox/later.txt", reason: DENIED }] });
  });

  it("takes the pre-restore backup from the named places when the whole store cannot be listed", async () => {
    const { s, runId } = await deployed({}, NAMED);
    const rolled = await s.update(["rollback"], {
      app: {},
      ...denying(({ call, key }) => call === "list" && key === "", "SlowDown"),
    });
    expect(rolled.code, rolled.stderr).toBe(0);
    expect(s.current().version).toBe("6.0.0");
    expect(rolled.stderr).toContain("the whole store could not be listed");
    expect(await safetyManifest(s, runId)).toMatchObject({
      stored: { count: 0, incomplete: expect.stringContaining("list") as unknown },
    });
    expect([await textOf(s, "inbox/gone.txt"), await textOf(s, "inbox/changed.txt")]).toEqual([
      "gone",
      "changed by the new release",
    ]);
  });

  it("puts back a file the cutover backup holds although kestrel.environments.json gives its place to another system by now, and backs up nothing there", async () => {
    const { s, runId } = await deployed({}, NAMED);
    const rolled = await s.update(["rollback"], {
      app: { foreignPrefixes: ["inbox/"] },
      ...denying(({ call, key }) => call === "copy" && key.startsWith("inbox/")),
    });
    expect(rolled.code, rolled.stderr).toBe(0);
    expect(await safetyManifest(s, runId)).toMatchObject({
      stored: { count: 0, groups: [] },
      areas: { originals: RUN_PREFIXES.media, foreign: ["inbox/"] },
    });
    expect([await textOf(s, "inbox/gone.txt"), await textOf(s, "inbox/changed.txt")]).toEqual([
      "gone",
      "changed by the new release",
    ]);
    expect(await deliveryRecord(s, runId)).toMatchObject({
      stored: { written: 1, kept: ["inbox/changed.txt"], failed: [], left: [] },
    });
    expect(rolled.stderr).not.toContain("are not put back");
  });

  it("goes on when the files the app writes again cannot be compared", async () => {
    const { s, runId } = await deployed({}, NAMED);
    const rolled = await s.update(["rollback"], {
      app: {},
      ...denying(({ call, key }) => call === "list" && key === RUN_PREFIXES.derived),
    });
    await expectRolledBack(s, rolled);
    expect(rolled.stderr).toContain("could not be compared with the cutover backup");
    expect(await deliveryRecord(s, runId)).toMatchObject({ derived: { problem: DENIED } });
    expect((await s.update(["status"], { app: {}, json: false })).stdout).toContain(
      "derived keys after the rollback: not compared, ",
    );
  });

  it("says before the stop which stored files the cutover backup lacks, once, with all of them in the journal", async () => {
    const { s, runId } = await deployed({}, NAMED);
    const key = RUN_LOCATION + keys.manifest(await cutoverOf(s, runId));
    const manifest = boundaryCast<Manifest>(parseJsonOrNull((await s.store.get(key)) ?? new Uint8Array()), "json");
    const changing = Array.from({ length: 7 }, (_, i) => `inbox/busy-${i}.txt`);
    if (manifest.stored === undefined) throw new Error("the cutover backup records no stored files");
    await s.store.put(key, encode(JSON.stringify({ ...manifest, stored: { ...manifest.stored, changing } })));
    const rolled = await s.update(["rollback"], { app: {} });
    await expectRolledBack(s, rolled);
    expect(
      rolled.stderr.split(
        `backup ${manifest.id} lacks 7 stored file(s), so the rollback does not bring them back: ${changing.slice(0, 5).join(", ")}, …`,
      ),
    ).toHaveLength(2);
    const { records } = await s.run(runId);
    const lacks = changing.map((element) => ({ element }));
    expect(records.find((r) => r.step === "rollback-guard" && r.state === "started")?.data).toMatchObject({ lacks });
    expect(records.find((r) => r.step === "rollback" && r.state === "started")?.data).toMatchObject({ lacks });
  });

  it("says so as well when a deploy goes back before the new release started", async () => {
    const s = await CloudFoundryRun.create(memoryStore(new MemoryBucket("kestrel-test")), { version: "6.0.0" });
    runs.push(s);
    s.addRelease({ version: "6.0.1" });
    expect((await s.update(["prepare"], { app: {}, host: NAMED })).code).toBe(0);
    let refused = 0;
    const deploy = await s.update(["deploy"], {
      app: {},
      host: NAMED,
      ...denying(
        ({ call, key }) =>
          (call === "list" && key === "") ||
          (call === "put" && key.startsWith(`${RUN_PREFIXES.replica}gen/`) && refused++ === 0),
      ),
    });
    expect(deploy.code, deploy.stderr).toBe(UPDATE_EXIT.rolledBack);
    const { records, cutoverBackup } = await s.run(runIdOf(deploy));
    expect(records.some((r) => r.step === "rollback-guard")).toBe(false);
    expect(
      deploy.stderr.split(`the whole store could not be listed when backup ${cutoverBackup ?? ""} was taken`),
    ).toHaveLength(2);
    expect(records.find((r) => r.step === "rollback" && r.state === "started")?.data).toMatchObject({
      lacks: [{ element: "stored.jsonl" }],
    });
  });

  it("starts the previous release again when the store stops answering for the stored files after the stop of a deploy", async () => {
    const s = await CloudFoundryRun.create(memoryStore(new MemoryBucket("kestrel-test")), { version: "6.0.0" });
    runs.push(s);
    s.addRelease({ version: "6.0.1" });
    await s.store.put("inbox/kept.txt", encode("kept"));
    expect((await s.update(["prepare"], { app: {}, host: NAMED })).code).toBe(0);
    const stopped = (): boolean =>
      s.cf.actions.some(({ action }) => action === "stop") && !s.cf.actions.some(({ action }) => action === "start");
    const deploy = await s.update(["deploy"], {
      app: {},
      host: NAMED,
      ...denying(({ call, key }) => call === "list" && key === "" && stopped(), "SlowDown"),
    });
    expect(deploy.code, deploy.stderr).toBe(UPDATE_EXIT.rolledBack);
    expect([s.current().version, s.cf.actions.at(-1)?.action, (await s.run(runIdOf(deploy))).state]).toEqual([
      "6.0.0",
      "start",
      "rolled-back",
    ]);
    expect(await textOf(s, "inbox/kept.txt")).toBe("kept");
  });

  it("rolls back, accepts and cleans up although the prefixes of the settings lie inside each other by then", async () => {
    const overlapping = { ...RUN_SETTINGS, mediaPrefix: `${RUN_PREFIXES.delivery}media/` };
    const rolledBack = await deployed({}, NAMED);
    await expectRolledBack(rolledBack.s, await rolledBack.s.update(["rollback"], { app: overlapping }));
    const { s } = await deployed({}, NAMED);
    const accepted = await s.update(["accept"], { app: overlapping });
    expect(accepted.code, accepted.stderr).toBe(0);
    const cleaned = await s.update(["cleanup"], {
      app: overlapping,
      update: { cleanupAfterDays: 0 },
      answers: { "cleanup-delete": "accept" },
    });
    expect(cleaned.code, cleaned.stderr).toBe(0);
    expect((await s.update(["prepare"], { app: overlapping })).code).toBe(UPDATE_EXIT.usage);
  });
});
