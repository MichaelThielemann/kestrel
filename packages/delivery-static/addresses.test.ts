import { describe, expect, it } from "vitest";
import { expectErr, expectOk } from "@michaelthielemann/kestrel-contracts/testing/result";
import type { InstanceHealth, Introspection, ModuleProgress } from "@michaelthielemann/kestrel/defineModule";
import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import { createAddressWait, type AddressWait } from "./addresses.ts";

const INDEX: ModuleProgress = { what: "path index", done: 3, total: 9 };

function waiting(
  modules: Record<string, ModuleProgress | undefined>,
  limitMs?: number,
): { wait: AddressWait; lines: string[]; set: (module: string, progress: ModuleProgress | undefined) => void } {
  const lines: string[] = [];
  const state = new Map(Object.entries(modules));
  const provides: Record<string, string[]> = { "paths/any": ["site@1"], "index/any": ["references@1"] };
  const health = (): InstanceHealth => ({
    ok: true,
    restartRequired: false,
    modules: [...state].map(([module, progress]) => ({
      module,
      ok: true,
      ...(progress === undefined ? {} : { progress }),
    })),
  });
  const describe = () =>
    boundaryCast<ReturnType<Introspection["describe"]>>(
      { modules: Object.entries(provides).map(([name, contracts]) => ({ name, provides: contracts })) },
      "host",
    );
  const wait = createAddressWait(
    { describe, health },
    { ...silentLogger, info: (message) => void lines.push(message) },
    limitMs,
  );
  return { wait, lines, set: (module, progress) => void state.set(module, progress) };
}

describe("delivery/static: the wait for the addresses of the pages", () => {
  it("is over at once when they are up to date, whatever another module still builds", async () => {
    const { wait, lines } = waiting({ "paths/any": undefined, "index/any": INDEX });
    expectOk(await wait.complete("pages"));
    expect(lines).toEqual([]);
  });

  it.each<[string, ModuleProgress]>([
    ["computed", INDEX],
    ["compared", { what: "path index", done: 0, total: 0, checking: true }],
  ])("lasts while they are %s, and says so once", async (_name, progress) => {
    const { wait, lines, set } = waiting({ "paths/any": progress });
    let isOver = false;
    const complete = wait.complete("pages").then((result) => {
      isOver = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(isOver).toBe(false);
    set("paths/any", undefined);
    expectOk(await complete);
    expect(lines).toEqual([
      "delivery/static: rendering every entry of pages waits until the addresses of the pages are up to date",
    ]);
  });

  it("ends with the cause and the fix at its limit, after a failed attempt and when the process stops", async () => {
    const late = expectErr(await waiting({ "paths/any": INDEX }, 150).wait.complete("pages"), "TRANSIENT");
    expect(late).toMatchObject({
      retryable: true,
      details: { reason: "paths-building", retryAfterSeconds: 5 },
      hint: expect.stringContaining("run it again") as unknown,
    });
    expect(late.message).toContain("3 of 9 entries are done");

    const failed = expectErr(
      await waiting({ "paths/any": { ...INDEX, failed: true } }).wait.complete("pages"),
      "TRANSIENT",
    );
    expect(failed).toMatchObject({
      details: { reason: "paths-failed" },
      hint: expect.stringContaining("remove the cause") as unknown,
    });

    const { wait } = waiting({ "paths/any": INDEX });
    const stopped = wait.complete("pages");
    wait.end();
    expect(expectErr(await stopped, "TRANSIENT").details).toMatchObject({ reason: "paths-stopping" });
  });
});
