import { existsSync, writeFileSync } from "node:fs";
import module from "./module.ts";
import { bootSite } from "./__fixtures__/site.ts";

const [file = "", page = "", at = "", signals = ""] = process.argv.slice(2);

const site = await bootSite(module, { file, shared: true });
await site.inbox("owner");
writeFileSync(`${signals}.ready`, "");
while (!existsSync(`${signals}.go`)) await new Promise((resolve) => setTimeout(resolve, 1));
writeFileSync(`${signals}.planning`, "");
await site.plan("owner", page, Number(at));
await site.kestrel.stop();
