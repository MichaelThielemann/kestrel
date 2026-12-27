import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { RunResult } from "@michaelthielemann/kestrel/runner";
import type { Corrections } from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { longPathSite, type Json, type LongPathSite } from "./__fixtures__/longPathSite.ts";

const [dir = "", kind = "", size = "0"] = process.argv.slice(2);
const bytes = Number(size);
const PLACE = '"\\u0000",'.length;

const underLongName = (length: number, places: number): Json => ({
  ["k".repeat(length)]: Array.from({ length: places }, () => "\u0000"),
});

function manyMembers(members: number): Json {
  const each = Math.floor(bytes / members / 2);
  return Object.fromEntries(
    Array.from({ length: members }, (_, i) => [`member${i}`, underLongName(each, Math.floor(each / PLACE))]),
  );
}

function entriesOf(entry: unknown): unknown {
  const text = JSON.stringify(entry);
  return JSON.parse(`[${Array.from({ length: Math.floor(bytes / (text.length + 1)) }, () => text).join(",")}]`);
}

const file = {
  field: "file",
  filename: "note.pdf",
  contentType: "application/pdf",
  data: new TextEncoder().encode("%PDF-1.4\n%%EOF"),
};

const WORK: Record<string, (site: LongPathSite) => Promise<() => Promise<RunResult>>> = {
  async copy({ run }) {
    const created = await run("createUnchecked", { body: { title: "a" } });
    const { id, updatedAt } = boundaryCast<{ id: string; updatedAt: number }>(created.result, "json");
    return () =>
      run("saveNoteCopy", {
        params: { id },
        query: { expectedUpdatedAt: String(updatedAt) },
        body: { title: "c", ...manyMembers(60) },
      });
  },
  async provenance({ run }) {
    const provenance = { origin: "human", note: underLongName(bytes / 2, Math.floor(bytes / 2 / PLACE)) };
    return () => run("uploadMedia", { files: [file], body: { provenance: JSON.stringify(provenance) } });
  },
  async field({ run }) {
    return () =>
      run("createUnchecked", { body: { title: "a", seo: underLongName(bytes / 2, Math.floor(bytes / 2 / PLACE)) } });
  },
  async objects({ run }) {
    const seo = entriesOf({ a: "\u0000" });
    return () => run("createUnchecked", { body: { title: "a", seo } });
  },
  async lists({ run }) {
    const seo = entriesOf([["\u0000"]]);
    return () => run("createUnchecked", { body: { title: "a", seo } });
  },
};

const site = await longPathSite(dir);
const work = await WORK[kind]?.(site);
if (work === undefined) throw new Error(`no work named "${kind}"`);
globalThis.gc?.();
const heap = process.memoryUsage().heapUsed;
const start = process.cpuUsage();
const { status, error, result } = await work();
const { user, system } = process.cpuUsage(start);
const megabytes = Math.round((process.memoryUsage().heapUsed - heap) / 1e6);
const { _corrected: corrected } = boundaryCast<{ _corrected?: Corrections }>(result ?? {}, "json");
const longestPath = Math.max(0, ...(corrected?.corrections ?? []).map(({ path }) => path.length));
process.stdout.write(
  `${JSON.stringify({ status, error, ms: Math.round((user + system) / 1000), megabytes, total: corrected?.total, named: corrected?.corrections.length, longestPath })}\n`,
);
await site.kestrel.stop();
