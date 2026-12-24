import { describe, expect, it } from "vitest";
import { createHarness, PREFIXES, type Harness } from "./harness.fixture.ts";
import { MemoryBucket, memoryStore } from "./memoryStore.ts";
import { listGenerations } from "./replica.ts";

const PAGE = `INSERT INTO pages VALUES ('news', 'News', 'saved after the start')`;

async function sealedThenStarted(h: Harness): Promise<{ backup: string; sealed: string }> {
  await h.app.start();
  await h.app.seed();
  const backup = String((await h.run(["backup", "create", "--json"])).json.id);
  await h.app.stop();
  const newest = (await listGenerations(h.store, PREFIXES.replica)).at(-1);
  if (newest?.files["sealed.json"] === undefined) throw new Error("a sealed generation expected");
  h.app.options.syncs = 0;
  await h.app.start();
  h.app.run(PAGE);
  return { backup, sealed: newest.name };
}

function killAtStop(h: Harness): void {
  h.app.stop = async () => {
    h.app.kill();
    return { stoppedAt: Date.now() };
  };
}

async function withHarness(name: string, work: (h: Harness) => Promise<void>): Promise<void> {
  const h = createHarness({ store: memoryStore(new MemoryBucket(name)) });
  try {
    await work(h);
  } finally {
    await h.dispose();
  }
}

const commands: Array<[string, (backup: string) => string[]]> = [
  ["a frozen backup", () => ["backup", "create", "--freeze"]],
  ["restore --backup", (backup) => ["restore", "--backup", backup]],
  ["restore --at", () => ["restore", "--at", new Date().toISOString()]],
];

describe("the seal of an earlier stop, while the app that ran since has shipped nothing", () => {
  for (const [what, command] of commands) {
    it(`is no seal of the stop of ${what}, which asks unsealed-stop and says when that seal was written`, async () => {
      await withHarness("earlier-seal-asks", async (h) => {
        const { backup, sealed } = await sealedThenStarted(h);
        killAtStop(h);
        const refused = await h.run([...command(backup), "--yes", "--answers", h.answers({ "access-changes": "accept" })]);
        expect(refused.code, refused.stderr).toBe(1);
        expect(refused.stderr).toContain('"unsealed-stop" needs an answer');
        expect(refused.stderr).toMatch(new RegExp(`unsealed: generation ${sealed} carries a seal of \\d{4}-[^ ]+Z that was there before the stop; the app that was stopped left none`));
        expect(refused.stderr).not.toContain("has no seal");
      });
    });
  }

  it("stands as unsealed, without a time of the seal, in the manifest of a frozen backup that was taken all the same", async () => {
    await withHarness("earlier-seal-manifest", async (h) => {
      const { sealed } = await sealedThenStarted(h);
      killAtStop(h);
      const taken = await h.run(["backup", "create", "--freeze", "--yes", "--answers", h.answers({ "unsealed-stop": "accept" }), "--json"]);
      expect(taken.code, taken.stderr).toBe(0);
      expect(taken.json).toMatchObject({ manifest: { source: { generation: sealed, seal: "unsealed", sealAt: null } } });
    });
  });

  it("counts when the app was stopped already", async () => {
    await withHarness("earlier-seal-stopped", async (h) => {
      await h.app.start();
      await h.app.seed();
      await h.app.stop();
      const taken = await h.run(["backup", "create", "--freeze", "--yes", "--json"]);
      expect(taken.code, taken.stderr).toBe(0);
      expect(taken.json).toMatchObject({ manifest: { source: { seal: "sealed" } } });
    });
  });

  it("gives way to the seal of a stop with teardown, which ships what the app saved", async () => {
    await withHarness("earlier-seal-teardown", async (h) => {
      const { sealed } = await sealedThenStarted(h);
      const taken = await h.run(["backup", "create", "--freeze", "--yes", "--json"]);
      expect(taken.code, taken.stderr).toBe(0);
      expect(taken.json).toMatchObject({ manifest: { source: { seal: "sealed" } } });
      expect(taken.json).not.toMatchObject({ manifest: { source: { generation: sealed } } });
    });
  });
});
