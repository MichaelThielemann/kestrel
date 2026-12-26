import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packages = resolve(dirname(fileURLToPath(import.meta.url)), "../packages");

const STORES_AS_GIVEN: Readonly<Record<string, string>> = {
  "authn-multi": "account names are corrected and their author told; ids are UUIDs, and the reset links and recoveries hold what the server made",
  "content-default": "the fields of a document are corrected and their author told; slugs, locales and ids have a pattern",
  "events-queue": "the store itself only says whether it is exclusive; the rows go through the view",
  "images-default": "the check of the storage layout reads the store itself; the rows go through the view",
  "media-default": "texts, tool and model are corrected and their author told; file names and folders have a pattern",
  "mfa-totp": "the id of an account and what the server made",
  "migrations-default": "the ids of migrations, which stand in the code",
  "site-default": "the store is optional; the rows go through the view",
};

function modulesWithStore(): Map<string, string> {
  const files = readdirSync(packages).map((name): [string, string] => [name, join(packages, name, "module.ts")]);
  return new Map(files.filter(([, file]) => existsSync(file)).map(([name, file]): [string, string] => [name, readFileSync(file, "utf8")]).filter(([, text]) => /\.(?:get|find)\(PERSISTENCE\)/.test(text)));
}

describe("a module that writes to the store", () => {
  it("writes through the view that masks what no text column holds, or says why it needs none", () => {
    const direct = [...modulesWithStore()].filter(([, text]) => /(?<!maskedPersistence\()\bdeps\.(?:get|find)\(PERSISTENCE\)/.test(text)).map(([name]) => name);
    expect(direct.sort()).toEqual(Object.keys(STORES_AS_GIVEN).sort());
  });
});
