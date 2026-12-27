import { createContext } from "@michaelthielemann/kestrel/context";
import { correctSentTexts } from "@michaelthielemann/kestrel-contracts/helpers/corrections.texts";
import { createValidator } from "./impl.ts";

const NAMES = Array.from({ length: 30 }, (_, i) => `member${i}`);
const list = (items: object) => ({ type: "object", additionalProperties: { type: "array", items } });

const KINDS: Record<string, { item: unknown; items: object }> = {
  correction: { item: "a\u0000", items: { type: "string" } },
  missing: { item: {}, items: { type: "object", required: NAMES } },
  type: { item: "x", items: { type: "integer" } },
  gap: {
    item: {},
    items: {
      type: "object",
      "x-kestrel-filled": NAMES,
      properties: Object.fromEntries(NAMES.map((name) => [name, { type: "string" }])),
    },
  },
  html: { item: "<p onclick=x>a</p>", items: { type: "string", format: "html" } },
};

const silent = { info() {}, warn() {}, error() {}, step() {} };
const validator = await createValidator(
  {
    schemas: Object.fromEntries(Object.entries(KINDS).map(([kind, { items }]) => [`pages.${kind}`, list(items)])),
    maxDepth: 32,
    maxNodes: 20_000,
    watch: false,
  },
  "/",
  silent,
);

const collect = (): void => void globalThis.gc?.();

function measured(cell: string, work: () => unknown): void {
  collect();
  const heap = process.memoryUsage().heapUsed;
  const start = process.cpuUsage();
  try {
    work();
  } catch (refused) {
    if (!(refused instanceof Error || typeof refused === "object")) throw refused;
  }
  const used = process.cpuUsage(start);
  process.stdout.write(
    `${JSON.stringify({ cell, ms: Math.round((used.user + used.system) / 1000), megabytes: Math.round((process.memoryUsage().heapUsed - heap) / 1e6) })}\n`,
  );
}

const [kind = "", length = "", places = ""] = process.argv.slice(2);
const { item } = KINDS[kind] ?? { item: null };
const value = {
  ["k".repeat(Number(length))]: Array.from({ length: Number(places) }, () =>
    typeof item === "object" && item !== null ? { ...item } : item,
  ),
};
const target = `pages.${kind}`;
const cell = (step: string): string => `${kind}, name of ${length}, ${places} places: ${step}`;

measured(cell("request texts"), () => {
  const ctx = createContext({
    trigger: { kind: "http", name: "test" },
    payload: { meta: value },
    body: { meta: value },
  });
  correctSentTexts(ctx);
});
measured(cell("inspect"), () => validator.inspect(target, value));
measured(cell("check"), () => validator.check(target, value));
measured(cell("restore"), () => validator.restoredInspector(target, "trash")(value));
measured(cell("sanitize"), () => validator.sanitize(target, value, () => {}));
measured(cell("addresses"), () => validator.correctAddresses(target, value));
measured(cell("gaps"), () => validator.gaps(target, value, 100));
measured(cell("empty texts"), () => validator.withoutEmptyTexts(target, value));
measured(cell("undeclared"), () => validator.undeclared(target, value, 100));
measured(cell("without undeclared"), () => validator.withoutUndeclared(target, value));
