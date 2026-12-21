import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireInstanceLock } from "../helpers/instance-lock.ts";
import { endForeignLocks, holdForeignLock } from "./foreignLock.ts";

let dir: string;
let file: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "kestrel-foreign-lock-")));
  file = join(dir, "app.db");
});

afterEach(async () => {
  await endForeignLocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("holdForeignLock", () => {
  it("holds the lock in another process that this process is refused by, naming its host and pid", async () => {
    const holder = await holdForeignLock(file);

    expect(holder.pid).not.toBe(process.pid);
    expect(() => acquireInstanceLock(file, { module: "store/sqlite" })).toThrow(`host "${holder.host}", pid ${holder.pid}`);
  });

  it("gives the lock up on release and removes its files", async () => {
    const holder = await holdForeignLock(file);
    await holder.release();

    expect(readdirSync(dir)).toEqual([]);
    acquireInstanceLock(file, { module: "store/sqlite" }).release();
  });

  it("leaves the lock files behind when it is killed, and the lock is free at once", async () => {
    const holder = await holdForeignLock(file);
    await holder.kill();

    expect(readdirSync(dir).sort()).toEqual(["app.db.instance-lock", "app.db.instance-lock.info"]);
    const lock = acquireInstanceLock(file, { module: "store/sqlite" });
    expect(existsSync(join(dir, "app.db.instance-lock"))).toBe(true);
    lock.release();
  });

  it("ends every holder it started when asked to", async () => {
    const holder = await holdForeignLock(file);
    await endForeignLocks();

    acquireInstanceLock(file, { module: "store/sqlite" }).release();
    expect(holder.pid).toBeGreaterThan(0);
  });
});
