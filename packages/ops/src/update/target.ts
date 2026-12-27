import type { Target } from "../target.ts";

/** The release an update deploys: the directory a target stages, relative to the environments file. */
export interface ReleaseSource {
  /** Absolute path of the directory the target stages, from `update.release.dir`. */
  dir: string;
}

/** A droplet staged from a release while the app kept running. */
export interface StagedDroplet {
  /** The platform's id of the staged code. */
  droplet: string;
  /** The id of the uploaded package it was staged from, or null when the platform has none. */
  package: string | null;
  /** When staging ended, by this machine's clock. */
  stagedAt: number;
}

/** One staged code version of the app as the platform lists it. */
export interface DropletInfo {
  guid: string;
  /** Epoch milliseconds. */
  createdAt: number;
  /** True for the droplet the app starts from. */
  current: boolean;
}

/** One recorded deployment of the app that the platform can roll back to; it names the droplet it starts. */
export interface RevisionInfo {
  guid: string;
  version: number;
  /** Null when the platform does not say, or the droplet is gone. */
  droplet: string | null;
  /** Epoch milliseconds. */
  createdAt: number;
}

/**
 * The answer of the app's readiness check: `ready` (200), `starting` (503 with a JSON body whose `state` or `code` is
 * `"booting"`: the release runs and has not finished its boot, so verification keeps waiting and halts without a
 * rollback when its window ends first), `not-ready` (any other 503, a body with `ready: false`, or another 5xx
 * answer: the release runs and reports itself broken, which rolls back), and `unverifiable` (403, 401, 404, a
 * timeout or no connection: the check cannot tell, which halts without a rollback). `note` on a `ready` probe says that
 * the 200 answer's body could not be read as JSON, for instance because a proxy cut it; the verdict still follows the
 * status, and verification warns with the note. `unanswered` is set on an
 * `unverifiable` probe whose request to the readiness URL was made and ended without an HTTP answer; it is absent for
 * an HTTP answer and when no instance runs.
 */
export type ReadyProbe =
  | { outcome: "ready"; status: number; note?: string }
  | { outcome: "starting"; status: number }
  | { outcome: "not-ready"; status: number }
  | { outcome: "unverifiable"; status: number | null; reason: string; unanswered?: true };

/** A crash or failed start the platform recorded for the app. */
export interface CrashEvent {
  /** Epoch milliseconds. */
  at: number;
  type: string;
  /** The platform's reason, such as an exit description; never raw log output. */
  reason: string | null;
}

/** One environment variable as a recorded configuration keeps it: the value of a plain one, a salted sha256 of a secret one. */
export type RecordedValue = { value: string } | { fingerprint: string };

/**
 * The app's configuration before an update changed it, written once into the backup location. Plain values are kept
 * verbatim; a secret value only as `sha256(salt + value)` in hex. A value is secret when its name is one the host or
 * `update.secretEnvNames` lists, or contains `SECRET`, `TOKEN`, `PASSWORD`, `KEY` or `HASH` in any case, or when the
 * target fills it from a credential source or it holds a credential of the tool. Every other value stays in the
 * backup location as the app has it, until the run is closed and nothing pins it.
 */
export interface RecordedConfiguration {
  schema: "kestrel-ops/configuration@1";
  recordedAt: number;
  droplet: string | null;
  revision: { guid: string; version: number } | null;
  /** Random hex mixed into every fingerprint of this record. */
  salt: string;
  env: Record<string, RecordedValue>;
  healthCheck: {
    type: string;
    endpoint: string | null;
    timeoutSeconds: number | null;
    invocationTimeoutSeconds: number | null;
  };
  memoryMb: number | null;
  diskMb: number | null;
  /** The start command, or null for the one the platform detects. */
  command: string | null;
  instances: number;
}

/** What restoring a recorded configuration did. */
export interface ConfigurationRestore {
  /** Plain variables set back to their recorded value. */
  set: string[];
  /** Variables the update added, removed again. */
  removed: string[];
  /** Secret variables whose current value matches the recorded fingerprint, left as they are. */
  unchanged: string[];
  /** Secret variables whose current value does not match the recorded fingerprint; their old value is unknown and was not restored. */
  unrestorable: string[];
}

/** The secret variables of a recorded fingerprint set, sorted by whether the app still holds the value that was fingerprinted. */
export interface SecretComparison {
  /** Variables whose current value matches the fingerprint. */
  unchanged: string[];
  /** Variables whose current value does not match the fingerprint, or that the app no longer has. */
  differing: string[];
}

/** What a target reports before an update touches it, read without refusing. */
export interface TargetPreflight {
  /** The desired instance count of the app's process; an update needs 1. */
  instances: number;
  /** Instances that are not down. */
  running: number;
  /** A deployment the platform is running, such as a rolling push, or null. */
  activeDeployment: string | null;
  /** The configured health check type, such as `http` or `process`. */
  healthCheck: string;
  /**
   * False when {@link UpdateTarget.probeReady} cannot check the release's readiness and answers `ready` for any running
   * instance, such as a target without a readiness URL; prepare and the gate of a deploy refuse it with exit 2. Absent
   * counts as checked.
   */
  readinessChecked?: boolean;
}

/**
 * A {@link Target} an update can drive: stage new code while the app runs, swap it in while it is stopped, record and
 * restore its configuration, probe its readiness and list and delete old droplets. Every method that changes the app
 * refuses unless the app is stopped, except {@link UpdateTarget.stage}, which never changes the running app.
 */
export interface UpdateTarget extends Target {
  readonly transport: "promote";
  /**
   * Facts the gate decides on; it reports a second instance or an active deployment instead of throwing. It may throw
   * an `OpsError`, such as for a read the platform does not answer; prepare and the gate end with its exit code.
   */
  preflight(): Promise<TargetPreflight>;
  /** Uploads and stages `release` into a droplet while the app keeps running; a failure leaves the app as it was. */
  stage(release: ReleaseSource): Promise<StagedDroplet>;
  /** The droplet the app starts from, or null. */
  currentDroplet(): Promise<string | null>;
  /** Makes `droplet` current; refuses unless the app is stopped. */
  setDroplet(droplet: string): Promise<void>;
  /** Reads the app's configuration; `secretNames` and the names the target fills from credential sources are fingerprinted. */
  readConfiguration(secretNames: ReadonlySet<string>): Promise<RecordedConfiguration>;
  /** Applies the configuration the release brings (its manifest and variables); refuses unless the app is stopped. */
  applyReleaseConfiguration(release: ReleaseSource): Promise<void>;
  /**
   * Checks the configuration {@link UpdateTarget.applyReleaseConfiguration} would apply, without changing the app or
   * keeping a value: every placeholder has a source and, with `resolveSources`, every source resolves. Rejects with
   * exit 2 for a configuration error. Resolves to a fingerprint of the configuration that changes with its text and
   * its sources but not with their values, or null when the target applies no configuration of the release. `env` names
   * the environment variables that configuration sets, true for one that then has a value and false for one that is
   * then empty or gone; a target that leaves it out does not tell, and the gate then only warns about a missing variable.
   */
  checkReleaseConfiguration?(
    release: ReleaseSource,
    options: { resolveSources: boolean },
  ): Promise<{ fingerprint: string | null; env?: Readonly<Record<string, boolean>> }>;
  /**
   * Compares the app's current variables with `fingerprints`, each a hex sha256 of `salt` followed by the value of the
   * variable of that name, without changing the app. A target without it leaves a restore unable to check the secret
   * variables of a backup.
   */
  compareSecrets?(salt: string, fingerprints: Readonly<Record<string, string>>): Promise<SecretComparison>;
  /** Puts a recorded configuration back verbatim, without asking; refuses unless the app is stopped. */
  restoreConfiguration(recorded: RecordedConfiguration): Promise<ConfigurationRestore>;
  /** One readiness check of the running app. */
  probeReady(): Promise<ReadyProbe>;
  /** Crashes and failed starts recorded at or after `since` (epoch milliseconds). */
  crashEvents(since: number): Promise<CrashEvent[]>;
  listDroplets(): Promise<DropletInfo[]>;
  listRevisions(): Promise<RevisionInfo[]>;
  /** Deletes a droplet that is not current; a revision that names it can no longer be rolled back to. */
  deleteDroplet(guid: string): Promise<void>;
  /** Writes the bits of `guid` to `file`; false when the platform does not hand them out, a rejection when it could but the download failed. */
  saveDroplet?(guid: string, file: string): Promise<boolean>;
  /** Uploads droplet bits saved by {@link UpdateTarget.saveDroplet} and resolves to the new droplet's id. */
  restoreDroplet?(file: string): Promise<string>;
}

const UPDATE_METHODS = [
  "preflight",
  "stage",
  "currentDroplet",
  "setDroplet",
  "readConfiguration",
  "applyReleaseConfiguration",
  "restoreConfiguration",
  "probeReady",
  "crashEvents",
  "listDroplets",
  "listRevisions",
  "deleteDroplet",
] as const;

/** True for a target that implements every required method of {@link UpdateTarget}. */
export function isUpdateTarget(target: Target): target is UpdateTarget {
  return (
    target.transport === "promote" && UPDATE_METHODS.every((name) => typeof Reflect.get(target, name) === "function")
  );
}
