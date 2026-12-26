import { DatabaseSync } from "node:sqlite";
import { createContentDefault } from "@michaelthielemann/kestrel-content-default/impl";
import type { ContentModel } from "@michaelthielemann/kestrel-contracts/content";
import type { Result } from "@michaelthielemann/kestrel-contracts/errors";
import { createPersistenceSqlite } from "@michaelthielemann/kestrel-persistence-sqlite/impl";
import { createReferencesDefault } from "@michaelthielemann/kestrel-references-default/impl";

const MISSING = `
  SELECT id FROM pages
  WHERE NOT EXISTS (SELECT 1 FROM references_index WHERE fromId = pages.id AND field = 'parent' AND toId = pages.parent)
`;
const MODEL: ContentModel = { types: { pages: { kind: "multi", fields: { title: "text", parent: { type: "ref", to: "pages" } } } } };

function need<T>(result: Result<T, unknown>): T {
  if (result.ok) return result.value;
  throw new Error(JSON.stringify(result.error));
}

const [file = "", role = "", ms = "0"] = process.argv.slice(2);
const db = createPersistenceSqlite({ file });
const content = await createContentDefault(MODEL, db);
const refs = createReferencesDefault({ targets: { pages: { content: "pages" } } }, content, db);
need(await refs.reconcile());
const ids = need(await content.list("pages", {}, { sort: { id: "asc" } })).items.map(({ id }) => id);

const until = performance.now() + Number(ms);
let [runs, missing] = [0, 0];
if (role === "save") {
  const stored = new DatabaseSync(file, { readOnly: true });
  const asked = stored.prepare(MISSING);
  for (; performance.now() < until; runs++) {
    const id = ids[runs % ids.length] ?? "";
    const parent = ids[Math.floor(Math.random() * ids.length)] ?? "";
    const outcome = await db.scope({ pipeline: "save", group: 1 }, async () => {
      need(await content.update("pages", id, { parent }));
      need(await refs.index("pages", id));
      return "commit";
    });
    if (outcome.kind !== "settled") throw new Error(JSON.stringify(outcome));
    missing += asked.all().length;
  }
  stored.close();
} else {
  for (; performance.now() < until; runs++) need(await refs.rebuild());
}
db.close();
process.stdout.write(JSON.stringify({ runs, missing }));
