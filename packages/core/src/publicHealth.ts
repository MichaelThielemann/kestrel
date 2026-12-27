import type { InstanceHealth } from "./defineModule.ts";

/** One piece of background work as anyone may see it: how far it is, never of how many entries. */
export interface PublicProgress {
  /** The {@link ModuleProgress.what} of the work. */
  what: string;
  /** Whole percent, 99 at most, since work that is done is not listed. */
  percent: number;
  /** The last attempt failed, and another one follows. */
  failed?: true;
}

/** What {@link publicHealth} reads of an {@link InstanceHealth}. */
export type HealthReading = Pick<InstanceHealth, "ok" | "restartRequired"> & Partial<Pick<InstanceHealth, "modules">>;

/** The background work of `modules` that may refuse requests, for an answer that needs no sign-in: the counts stay out, since they tell how many entries the store holds. */
export function publicProgress(modules: InstanceHealth["modules"]): PublicProgress[] {
  return modules.flatMap((module) => {
    if (!module.ok || module.progress === undefined || module.progress.checking === true) return [];
    const { what, done, total, failed } = module.progress;
    const percent = total > 0 ? Math.min(99, Math.max(0, Math.floor((done / total) * 100))) : 0;
    return [{ what, percent, ...(failed === true ? { failed } : {}) }];
  });
}

/** The status and the body of `http.healthPath`: `ok`, `restartRequired`, and `progress` while a module works on something in the background. */
export function publicHealth(
  { ok, restartRequired, modules = [] }: HealthReading = { ok: true, restartRequired: false },
): [status: number, body: Record<string, unknown>] {
  const progress = publicProgress(modules);
  return [restartRequired ? 503 : 200, { ok, restartRequired, ...(progress.length === 0 ? {} : { progress }) }];
}
