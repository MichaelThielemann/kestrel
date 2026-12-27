import { isConverted, serving, type Json } from "./__fixtures__/emptyTextSite.ts";

const [dataDir = "", name = "", first = "0", count = "0"] = process.argv.slice(2);
const RETRY_MS = 20;

const config = (use: string, own: Json): Json => {
  if (use === "persistence-sqlite") return { ...own, allowConcurrentProcesses: true };
  return use === "replication-sqlite" ? { ...own, file: `${String(own.file)}-${name}` } : own;
};
const site = await serving(dataDir, { config });

let savedMeanwhile = 0;
for (let n = Number(first); n < Number(first) + Number(count); n++) {
  if (!isConverted(dataDir)) savedMeanwhile += 1;
  const path = `/pages/00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  for (;;) {
    const { status, json } = await site.request("PATCH", path, {
      title: `${name} ${n}`,
      slug: `${name}-${n}`,
      seo: { title: name, description: "" },
    });
    if (status === 200) break;
    if (status !== 409 && status !== 503) throw new Error(`${path} answered ${status}: ${JSON.stringify(json)}`);
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}
await site.settled();
await site.stop();
process.stdout.write(`${JSON.stringify({ savedMeanwhile, warned: site.warned })}\n`);
