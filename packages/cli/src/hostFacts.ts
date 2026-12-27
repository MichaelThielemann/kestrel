import { loadHostPlugins, refusalMessage, scanHosts, selectHostPlugin } from "@michaelthielemann/kestrel-upgrade/hosts";
import {
  PLUGIN_API_VERSION,
  type OpsFacts,
  type OutdatedHost,
  type UpgradePlugin,
} from "@michaelthielemann/kestrel-upgrade/plugin";
import { cliVersion } from "./usage.ts";

/** The facts a project's host plugin contributes to the operations commands. */
export type HostFacts = Pick<
  OpsFacts,
  | "localBootEnv"
  | "requiredEnv"
  | "secretEnvNames"
  | "storedDataSecretEnvNames"
  | "contentMigrations"
  | "instanceStateTables"
  | "blobAreas"
  | "blobAreasProblem"
> & {
  /** Why a host plugin of the project gave no facts. */
  unavailable?: string;
};

async function inDirectory<T>(dir: string, body: () => Promise<T>): Promise<T> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    return await body();
  } finally {
    process.chdir(previous);
  }
}

/** The ops facts of the host plugin active for the project at `root`: none when the project has no host plugin, a message when a host plugin is refused or ambiguous. A host plugin built for another kestrel-cli is never loaded and contributes no facts; it is listed in `outdated`. `plugin` is that plugin. */
export async function hostFacts(
  root: string,
): Promise<
  { ok: true; facts: HostFacts; outdated: OutdatedHost[]; plugin?: UpgradePlugin } | { ok: false; message: string }
> {
  const version = cliVersion();
  const hosts = scanHosts(root, { cliVersion: version });
  if (hosts.refused.length > 0) return { ok: false, message: hosts.refused.map(refusalMessage).join("\n") };
  return inDirectory(root, async () => {
    const { loaded, refused } = await loadHostPlugins(hosts.loadable, {
      pluginApiVersion: PLUGIN_API_VERSION,
      cliVersion: version,
    });
    if (refused.length > 0) return { ok: false as const, message: refused.map(refusalMessage).join("\n") };
    const selection = await selectHostPlugin(loaded, root);
    if (!selection.ok) return selection;
    const facts = (await selection.active?.plugin.ops?.(root)) ?? {};
    const {
      localBootEnv,
      requiredEnv,
      secretEnvNames,
      storedDataSecretEnvNames,
      contentMigrations,
      instanceStateTables,
      blobAreas,
      blobAreasProblem,
    } = facts;
    const plugin = selection.active?.plugin;
    return {
      ok: true as const,
      outdated: hosts.outdated,
      ...(plugin === undefined ? {} : { plugin }),
      facts: {
        ...(localBootEnv === undefined ? {} : { localBootEnv }),
        ...(requiredEnv === undefined ? {} : { requiredEnv }),
        ...(secretEnvNames === undefined ? {} : { secretEnvNames }),
        ...(storedDataSecretEnvNames === undefined ? {} : { storedDataSecretEnvNames }),
        ...(contentMigrations === undefined ? {} : { contentMigrations }),
        ...(instanceStateTables === undefined ? {} : { instanceStateTables }),
        ...(blobAreas === undefined ? {} : { blobAreas }),
        ...(blobAreasProblem === undefined ? {} : { blobAreasProblem }),
        ...(hosts.outdated.length === 0 ? {} : { unavailable: hosts.outdated.map((host) => host.message).join("; ") }),
      },
    };
  });
}
