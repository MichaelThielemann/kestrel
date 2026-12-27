import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { definePipeline } from "../../packages/core/src/definePipeline.ts";
import { boot, isKestrelBootError, loadConfig, loadModules, silentLogger } from "../../packages/core/src/index.ts";
import { LENGTH_LIMITS } from "../../packages/contracts/src/helpers/length-limits.ts";
import { hashPassword } from "../../packages/contracts/src/helpers/password.ts";
import type { InputField } from "../../packages/contracts/src/testing/inputFields.ts";
import type { Answer, Json, Site } from "./site.ts";
import { bodyWith, idOf, itemsOf, memberAt, type Way, type Ways } from "./way.ts";

const EXAMPLE = resolve(fileURLToPath(import.meta.url), "../../../examples/minimal");
const PASSWORD = "long-enough";
const FIRST_PASSWORD = "another-password";
const ALICE = { username: "alice", password: PASSWORD, roles: ["editor"] };

async function withoutAccounts(site: Site): Promise<void> {
  for (const account of itemsOf(await site.ask("GET", "/users")))
    if (account.username !== "admin") await site.ask("DELETE", `/users/${idOf(account)}`);
}

async function created(site: Site, body: Json): Promise<Answer> {
  await withoutAccounts(site);
  return site.write("POST", "/users", body);
}

function stored(path: string, pointer: string): Ways {
  const read: Way["read"] = async (site, written) =>
    memberAt(await site.ask("GET", `/users/${idOf(written)}`), pointer);
  return {
    [`authn/multi authn.createUser ${path}`]: {
      pointer,
      read,
      write: (site, value) => created(site, bodyWith(pointer, value, ALICE)),
    },
    [`authn/multi authn.updateUser ${path}`]: {
      pointer,
      read,
      write: async (site, value) => {
        await withoutAccounts(site);
        const { id } = await site.ask("POST", "/users", { ...ALICE, username: "before", roles: ["admin"] });
        return site.write("PATCH", `/users/${String(id)}`, bodyWith(pointer, value));
      },
    },
    [`authn/multi authn.importUser ${path}`]: {
      pointer,
      read,
      write: async (site, value) => {
        await withoutAccounts(site);
        return site.write(
          "POST",
          `/import/users/${randomUUID()}`,
          bodyWith(pointer, value, { username: ALICE.username, roles: ALICE.roles }),
        );
      },
    },
  };
}

async function openingPassword(site: Site, sent: unknown): Promise<unknown> {
  if (typeof sent !== "string") return undefined;
  const forms = new Set([
    sent.trim(),
    sent.normalize("NFC"),
    sent.toLowerCase(),
    sent.replaceAll("\r\n", "\n"),
    sent.replaceAll(/\p{Cc}/gu, ""),
  ]);
  forms.delete(sent);
  for (const form of forms) if ((await site.signIn(ALICE.username, form)) !== undefined) return form;
  return (await site.signIn(ALICE.username, sent)) === undefined ? undefined : sent;
}

function password(pointer: string, write: Way["write"]): Way {
  let sent: unknown;
  return {
    pointer,
    answered: null,
    write: (site, value) => {
      sent = value;
      return write(site, value);
    },
    read: (site) => openingPassword(site, sent),
  };
}

/** The field no schema of a step declares: the first account, which the configuration names. */
export const CONFIGURED_NAME: InputField = {
  id: "authn/multi configuration bootstrap.username",
  source: "configuration",
  kind: "account name",
  required: true,
  maxLength: LENGTH_LIMITS.accountName,
  types: ["string"],
  sample: ALICE.username,
};

const passwordHash = hashPassword(PASSWORD);

async function bootWith(bootstrap: Json): Promise<Answer> {
  const modules = [
    { use: "@michaelthielemann/kestrel-persistence-sqlite", config: { file: ":memory:" } },
    { use: "@michaelthielemann/kestrel-authn-multi", config: { bootstrap } },
  ];
  try {
    const kestrel = await boot({
      config: { modules, triggers: [], http: null },
      modules: await loadModules(EXAMPLE, { ...(await loadConfig(join(EXAMPLE, "kestrel.config.ts"))), modules }),
      pipelines: [definePipeline({ name: "accounts", steps: ["authn.listUsers"] })],
      logger: silentLogger,
    });
    const { status, result } = await kestrel.run("accounts", { trigger: { kind: "http", name: "stored inputs" } });
    const corrected = kestrel.warnings.some((warning) => "check" in warning && warning.check === "bootstrap-corrected");
    await kestrel.stop();
    if (status !== 200) throw new Error(`the accounts could not be read: ${status}`);
    return {
      json: { ...itemsOf(result)[0], ...(corrected ? { _corrected: { corrections: [{ path: "/username" }] } } : {}) },
    };
  } catch (error) {
    if (isKestrelBootError(error) && error.module === "authn/multi") return { refused: true };
    throw error;
  }
}

/** The names, roles and passwords of accounts, on every way an account gets one. */
export const ACCOUNT_WAYS: Ways = {
  ...stored("$.username", "/username"),
  ...stored("$.roles[]", "/roles/0"),
  [CONFIGURED_NAME.id]: {
    pointer: "/username",
    write: (_site, value) => bootWith(bodyWith("/username", value, { passwordHash })),
    read: (_site, { username }) => Promise.resolve(username),
  },
  "authn/multi authn.createUser $.password": password("/password", (site, value) =>
    created(site, bodyWith("/password", value, ALICE)),
  ),
  "authn/multi authn.setPassword $.password": password("/password", async (site, value) => {
    await withoutAccounts(site);
    const { id } = await site.ask("POST", "/users", { ...ALICE, password: FIRST_PASSWORD });
    return site.write("PUT", `/users/${String(id)}/password`, bodyWith("/password", value));
  }),
  "authn/multi authn.changePassword $.newPassword": password("/newPassword", async (site, value) => {
    await withoutAccounts(site);
    await site.ask("POST", "/users", { ...ALICE, password: FIRST_PASSWORD });
    return site.write(
      "POST",
      "/me/password",
      bodyWith("/newPassword", value, { currentPassword: FIRST_PASSWORD }),
      await site.signIn(ALICE.username, FIRST_PASSWORD),
    );
  }),
};

/** Creates an account under each name, and signs in with it as it was typed. Gives the ones that do, and the ones that do not though the account is there. */
export async function signInsAsTyped(
  site: Site,
  names: ReadonlyMap<string, string>,
): Promise<{ signedIn: string[]; turnedAway: string[] }> {
  const signedIn: string[] = [];
  const turnedAway: string[] = [];
  for (const [probe, username] of names) {
    if (!("json" in (await created(site, { ...ALICE, username })))) continue;
    ((await site.signIn(username, PASSWORD)) === undefined ? turnedAway : signedIn).push(probe);
  }
  return { signedIn, turnedAway };
}
