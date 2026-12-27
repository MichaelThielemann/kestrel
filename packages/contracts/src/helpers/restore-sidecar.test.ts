import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  fileBirthMs,
  freshnessOf,
  markRestoredThisBoot,
  readRestoreSidecar,
  reportedRestoreAt,
  restoredThisBoot,
  restoreSidecar,
} from "./restore-sidecar.ts";
import { tempDir } from "../../../../test-fixtures/tempDir.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function databaseFile(): string {
  const dir = tempDir("kestrel-restore-sidecar-");
  dirs.push(dir);
  return join(dir, "kestrel.db");
}

describe("restore sidecar format", () => {
  it("writes the plain form as one JSON object on the sidecar next to the file", () => {
    const file = databaseFile();
    markRestoredThisBoot(file, 1700000000000);
    expect(restoreSidecar(file)).toBe(`${file}.restored-at`);
    expect(readFileSync(restoreSidecar(file), "utf8")).toBe('{"restoredAtBootStartedAt":1700000000000}');
  });

  it("writes the reported form and the placed form byte for byte", () => {
    const file = databaseFile();
    markRestoredThisBoot(file, 1700000000000, true);
    expect(readFileSync(restoreSidecar(file), "utf8")).toBe(
      '{"restoredAtBootStartedAt":1700000000000,"reported":true}',
    );
    markRestoredThisBoot(file, 1700000000000, true, {
      generation: "20260101T000000Z",
      nonce: null,
      origin: "origin-content",
    });
    expect(readFileSync(restoreSidecar(file), "utf8")).toBe(
      '{"restoredAtBootStartedAt":1700000000000,"reported":true,"placed":{"generation":"20260101T000000Z","nonce":null,"origin":"origin-content"}}',
    );
  });

  it("drops placed from a restore that is not reported", () => {
    const file = databaseFile();
    markRestoredThisBoot(file, 5, false, { generation: "g", nonce: "n", origin: "o" });
    expect(readFileSync(restoreSidecar(file), "utf8")).toBe('{"restoredAtBootStartedAt":5}');
  });

  it("leaves no temporary file behind", () => {
    const file = databaseFile();
    markRestoredThisBoot(file, 5, true);
    expect(() => readFileSync(`${restoreSidecar(file)}.tmp`)).toThrow();
  });
});

describe("restore sidecar reading", () => {
  it("reads a sidecar as an older release wrote it, with and without reported and placed", () => {
    const file = databaseFile();
    writeFileSync(restoreSidecar(file), '{"restoredAtBootStartedAt":42}');
    expect(readRestoreSidecar(file)).toEqual({ restoredAtBootStartedAt: 42 });
    expect(restoredThisBoot(file, 42)).toBe(true);
    expect(restoredThisBoot(file, 43)).toBe(false);
    expect(reportedRestoreAt(file)).toBeNull();

    writeFileSync(restoreSidecar(file), '{"restoredAtBootStartedAt":42,"reported":true}');
    expect(reportedRestoreAt(file)).toBe(42);

    writeFileSync(
      restoreSidecar(file),
      '{"restoredAtBootStartedAt":42,"reported":true,"placed":{"generation":"g","nonce":"n","origin":"o"}}',
    );
    expect(reportedRestoreAt(file)).toBe(42);
    expect(readRestoreSidecar(file).placed).toEqual({ generation: "g", nonce: "n", origin: "o" });
  });

  it("answers nothing for a missing, empty or malformed sidecar", () => {
    const file = databaseFile();
    expect(readRestoreSidecar(file)).toEqual({});
    expect(reportedRestoreAt(file)).toBeNull();
    writeFileSync(restoreSidecar(file), "");
    expect(readRestoreSidecar(file)).toEqual({});
    writeFileSync(restoreSidecar(file), "{not json");
    expect(restoredThisBoot(file, 1)).toBe(false);
  });

  it("does not report a restore whose time is not a number", () => {
    const file = databaseFile();
    writeFileSync(restoreSidecar(file), '{"restoredAtBootStartedAt":"42","reported":true}');
    expect(reportedRestoreAt(file)).toBeNull();
  });
});

describe("file freshness", () => {
  it("reads no birth time where it equals the change time", () => {
    expect(fileBirthMs("x", () => ({ birthtimeNs: 5_000_000n, ctimeNs: 5_000_000n }))).toBe(0);
    expect(fileBirthMs("x", () => ({ birthtimeNs: 5_000_000n, ctimeNs: 6_000_000n }))).toBe(5);
  });

  it("calls a birth time before the boot old, at or after it fresh, and a missing or future one unknown", () => {
    const now = Date.now();
    expect(freshnessOf(now - 10_000, now - 1_000)).toBe("old");
    expect(freshnessOf(now - 500, now - 1_000)).toBe("fresh");
    expect(freshnessOf(0, now)).toBe("unknown");
    expect(freshnessOf(now + 60_000, now)).toBe("unknown");
  });
});
