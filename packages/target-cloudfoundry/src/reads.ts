import { z } from "zod";
import { cfTimestamp, type CfSession } from "./session.ts";

/** One `GET` of the v3 API with the schema its answer must have. */
export interface CfRead<T> {
  readonly path: string;
  readonly schema: z.ZodType<T>;
}

/** Makes `read` through the session's retrying `GET`. */
export const get = <T>(session: Pick<CfSession, "api">, read: CfRead<T>): Promise<T> =>
  session.api(read.path, read.schema);

const read = <T>(path: string, schema: z.ZodType<T>): CfRead<T> => ({ path, schema });

/** A droplet as the platform describes it. */
export const dropletSchema = z.object({
  guid: z.string(),
  state: z.string(),
  created_at: z.string(),
  process_types: z.record(z.string(), z.string()).nullish(),
  image: z.string().nullish(),
  error: z.string().nullish(),
});

/** One page of a list of the v3 API with the link to the next one. */
export const pageSchema = <T extends z.ZodType>(item: T) =>
  z.object({
    pagination: z.object({ next: z.object({ href: z.string() }).nullish() }).nullish(),
    resources: z.array(item),
  });

const deploymentsSchema = z.object({
  resources: z.array(z.object({ guid: z.string(), strategy: z.string().nullish() })),
});
const processSchema = z.object({ instances: z.number().int(), health_check: z.object({ type: z.string() }).nullish() });
const processConfigurationSchema = z.object({
  guid: z.string(),
  command: z.string().nullish(),
  instances: z.number().int(),
  memory_in_mb: z.number().nullish(),
  disk_in_mb: z.number().nullish(),
  health_check: z.object({
    type: z.string(),
    data: z
      .object({
        timeout: z.number().nullish(),
        invocation_timeout: z.number().nullish(),
        endpoint: z.string().nullish(),
      })
      .nullish(),
  }),
});
const statsSchema = z.object({ resources: z.array(z.object({ state: z.string() })) });
const appSchema = z.object({ state: z.string() });
const currentDropletSchema = z.object({ guid: z.string() });
const newestRevisionSchema = z.object({
  resources: z.array(z.object({ guid: z.string(), version: z.number().int() })),
});
const revisionSchema = z.object({
  guid: z.string(),
  version: z.number().int(),
  created_at: z.string(),
  droplet: z.object({ guid: z.string() }).nullish(),
});
const variablesSchema = z.object({ var: z.record(z.string(), z.unknown()).nullish() });
const eventsSchema = z.object({
  resources: z.array(
    z.object({ type: z.string(), created_at: z.string(), data: z.record(z.string(), z.unknown()).nullish() }),
  ),
});

/** How many instances of a process's stats run or are about to; one that is down or crashed writes nothing. */
export const runningInstances = (stats: z.infer<typeof statsSchema>): number =>
  stats.resources.filter((r) => r.state !== "DOWN" && r.state !== "CRASHED").length;

/**
 * The reads of the v3 API that the update steps make for the app `guid`, each with the schema its caller parses the
 * answer with. A caller and the preflight take path and schema from here, so the preflight asks the platform exactly
 * what the later step asks.
 */
export const reads = {
  activeDeployments: (guid: string) =>
    read(`/v3/deployments?app_guids=${guid}&status_values=ACTIVE`, deploymentsSchema),
  webProcess: (guid: string) => read(`/v3/apps/${guid}/processes/web`, processSchema),
  webProcessConfiguration: (guid: string) => read(`/v3/apps/${guid}/processes/web`, processConfigurationSchema),
  webStats: (guid: string) => read(`/v3/apps/${guid}/processes/web/stats`, statsSchema),
  app: (guid: string) => read(`/v3/apps/${guid}`, appSchema),
  currentDroplet: (guid: string) => read(`/v3/apps/${guid}/droplets/current`, currentDropletSchema),
  newestRevision: (guid: string) =>
    read(`/v3/apps/${guid}/revisions?order_by=-created_at&per_page=1`, newestRevisionSchema),
  environmentVariables: (guid: string) => read(`/v3/apps/${guid}/environment_variables`, variablesSchema),
  droplets: (guid: string) => read(`/v3/apps/${guid}/droplets?per_page=100`, pageSchema(dropletSchema)),
  revisions: (guid: string) => read(`/v3/apps/${guid}/revisions?per_page=100`, pageSchema(revisionSchema)),
  /** The audit events of the app at or after `since`, in milliseconds since the epoch, newest first. */
  events: (guid: string, since: number) =>
    read(
      `/v3/audit_events?target_guids=${guid}&created_ats[gte]=${cfTimestamp(since)}&order_by=-created_at&per_page=100`,
      eventsSchema,
    ),
};
