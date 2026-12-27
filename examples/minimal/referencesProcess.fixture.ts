import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import type { Result } from "@michaelthielemann/kestrel-contracts/errors";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createReferencesDefault } from "@michaelthielemann/kestrel-references-default/impl";

const MISSING = `
  SELECT id FROM pages
  WHERE NOT EXISTS (SELECT 1 FROM references_index WHERE fromId = pages.id AND field = 'parent' AND toId = pages.parent)
`;
const MODEL: ContentModel = {
  types: { pages: { kind: "multi", fields: { title: "text", parent: { type: "ref", to: "pages" }, body: "json" } } },
};
const IMAGE = { plain: { type: "string" }, marked: { type: "string", "x-kestrel-ref": "files" } };

function need<T>(result: Result<T, unknown>): T {
  if (result.ok) return result.value;
  throw new Error(JSON.stringify(result.error));
}

const [file = "", name = "", peers = "", image = "plain"] = process.argv.slice(2);
const db = createPersistenceSqlite({ file });
const content = await createContentDefault(MODEL, db);
const schema = { type: "object", properties: { image: image === "marked" ? IMAGE.marked : IMAGE.plain } };
const refs = createReferencesDefault(
  { targets: { pages: { content: "pages" }, files: { collection: "files" } }, schemas: { "pages.body": { schema } } },
  content,
  db,
);
need(await refs.reconcile());
const ids = need(await content.list("pages", {}, { sort: { id: "asc" } })).items.map(({ id }) => id);

const saves = { least: 3000, done: `${file}.saves-done` };
const enough = `${file}.${name}-has-worked`;
const others = peers.split(",").filter((peer) => peer !== name);
const every = (sign: string): boolean => others.every((peer) => existsSync(`${file}.${peer}-${sign}`));
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

writeFileSync(`${file}.${name}-is-ready`, "");
while (!every("is-ready")) await pause(5);

let [runs, missing, refused] = [0, 0, 0];

async function ask(): Promise<void> {
  runs += 1;
  const found = await refs.referrers("files", "kept");
  if (found.ok) missing += found.value.length === ids.length ? 0 : 1;
  else {
    refused += 1;
    need(await refs.reconcile());
  }
  if (runs === 50) writeFileSync(enough, "");
}

async function save(asked: StatementSync): Promise<void> {
  const id = ids[runs % ids.length] ?? "";
  const parent = ids[Math.floor(Math.random() * ids.length)] ?? "";
  runs += 1;
  const outcome = await db.scope({ pipeline: "save", group: 1 }, async () => {
    need(await content.update("pages", id, { parent }));
    need(await refs.index("pages", id));
    return "commit";
  });
  if (outcome.kind !== "settled") throw new Error(JSON.stringify(outcome));
  missing += asked.all().length;
}

if (name === "save") {
  const stored = new DatabaseSync(file, { readOnly: true });
  const asked = stored.prepare(MISSING);
  while (runs < saves.least || !every("has-worked")) {
    await save(asked);
    if (runs > saves.least / 2 && runs % 5 === 0) await pause(1);
  }
  stored.close();
  writeFileSync(saves.done, "");
} else if (name === "ask") {
  while (!existsSync(saves.done)) await ask();
  await ask();
  need(await refs.reconcile());
} else {
  for (; !existsSync(saves.done); runs++) {
    need(await refs.rebuild());
    if (runs === 25) writeFileSync(enough, "");
  }
}
const last = await refs.referrers("files", "kept");
db.close();
process.stdout.write(JSON.stringify({ runs, missing, refused, users: last.ok ? last.value.length : null }));
