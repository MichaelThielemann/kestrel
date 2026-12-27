import { z } from "zod";
import { bodyBudgetProblem } from "./triggers/bodyBudget.ts";
import { DEFAULT_MAX_BODY_BYTES, DEFAULT_MAX_JSON_BODY_BYTES } from "./triggers/bodyRead.ts";

const triggerSchema = z.union([
  z
    .object({
      http: z.string().regex(/^(GET|POST|PUT|PATCH|DELETE) \/\S*$/, 'expected e.g. "GET /pages/:id"'),
      pipeline: z.string().min(1),
    })
    .strict(),
  z.object({ event: z.string().min(1), pipeline: z.string().min(1) }).strict(),
  z.object({ cron: z.string().min(1), pipeline: z.string().min(1) }).strict(),
]);

export const configSchema = z
  .object({
    modules: z.array(
      z
        .object({
          use: z.string().min(1),
          config: z.unknown().optional(),
          defaults: z
            .object({ from: z.string().min(1), values: z.record(z.string(), z.unknown()) })
            .strict()
            .optional(),
        })
        .strict(),
    ),
    triggers: z.array(triggerSchema),
    http: z
      .union([
        z.null(),
        z
          .object({
            port: z.number().int().min(0).max(65535).default(3000),
            host: z.string().default("127.0.0.1"),
            corsOrigin: z.string().min(1).optional(),
            maxBodyBytes: z.number().int().positive().default(DEFAULT_MAX_BODY_BYTES),
            maxJsonBodyBytes: z.number().int().positive().default(DEFAULT_MAX_JSON_BODY_BYTES),
            maxBufferedBodyBytes: z.number().int().positive().optional(),
            multipart: z
              .object({
                maxParts: z.number().int().positive().default(120),
                maxFiles: z.number().int().nonnegative().default(20),
                maxFields: z.number().int().nonnegative().default(100),
              })
              .strict()
              .prefault({}),
            trustProxy: z.boolean().default(false),
            proxyHops: z.number().int().positive().default(1),
            trustedHeader: z.string().min(1).optional(),
            trustedProxies: z.array(z.string().min(1)).default(["127.0.0.0/8", "::1"]),
            allow: z.array(z.string().min(1)).default([]),
            healthPath: z
              .string()
              .regex(/^\/\S*$/)
              .nullable()
              .default("/health"),
            inlineTypes: z.array(z.string().min(1)).default([]),
            timeouts: z
              .object({
                requestMs: z.number().int().nonnegative().default(30_000),
                headersMs: z.number().int().nonnegative().default(10_000),
                keepAliveMs: z.number().int().nonnegative().default(5_000),
              })
              .strict()
              .prefault({}),
          })
          .strict()
          .superRefine((http, ctx) => {
            const problem = bodyBudgetProblem(http);
            if (problem !== undefined)
              ctx.addIssue({ code: "custom", path: ["maxBufferedBodyBytes"], message: problem });
          }),
      ])
      .prefault({}),
    cron: z
      .object({ timezone: z.string().min(1).optional() })
      .strict()
      .optional(),
    pipelinesDir: z.string().default("./pipelines"),
    shutdownTimeoutMs: z.number().int().nonnegative().default(30_000),
    longRunThresholdMs: z.number().int().positive().default(300_000),
    stepLog: z.enum(["all", "errors", "off"]).default("all"),
  })
  .strict();

export type KestrelConfig = z.output<typeof configSchema>;
export type KestrelConfigInput = z.input<typeof configSchema>;
export type TriggerConfig = KestrelConfig["triggers"][number];

export function defineConfig(config: KestrelConfigInput): KestrelConfigInput {
  return config;
}
