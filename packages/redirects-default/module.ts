import { z } from "zod";
import { BLOBSTORE } from "@michaelthielemann/kestrel-contracts/blobstore";
import { CONTENT } from "@michaelthielemann/kestrel-contracts/content";
import "@michaelthielemann/kestrel-contracts/deliveredPaths";
import { EVENTS } from "@michaelthielemann/kestrel-contracts/events";
import { PERSISTENCE } from "@michaelthielemann/kestrel-contracts/persistence2";
import { maskedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.masked";
import { refusedKept } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import "@michaelthielemann/kestrel-contracts/keptFields";
import {
  noteCorrections,
  NOTES_CORRECTIONS,
  pointerTo,
  unmergedCorrections,
} from "@michaelthielemann/kestrel-contracts/helpers/corrections";
import { ownedPersistence } from "@michaelthielemann/kestrel-contracts/helpers/persistence.owned";
import type { Context } from "@michaelthielemann/kestrel/context";
import { defineModule } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { correctedRules, refuseOnlySlashes } from "./corrections.ts";
import {
  AUTO_REDIRECT_LEFT_OUT,
  AUTO_REDIRECT_WAITS,
  COLLECTIONS,
  createRedirects,
  REDIRECTS_STALE,
  requestPath,
  type Move,
  type Redirects,
} from "./impl.ts";
import { DEFAULT_RESERVED_PATHS, MAX_MATCH_PATHS, REDIRECT_RULE_REASONS, RedirectRuleError } from "./rules.ts";
import { checkListWiring, checkRefreshWiring } from "./wiring.ts";
import { isRecord } from "@michaelthielemann/kestrel-contracts/helpers/guards";

export const configSchema = z
  .object({
    type: z.string().min(1).default("redirects"),
    field: z.string().min(1).default("rules"),
    prefix: z.string().default(""),
    key: z.string().min(1).default("redirects.json"),
    reservedPaths: z
      .array(z.string().regex(/^(\/[A-Za-z0-9._-]+)+$/))
      .default([...DEFAULT_RESERVED_PATHS])
      .describe(
        "Path prefixes no redirect source may match, each the path itself and everything below it; a rule already stored under one is left out of the published list with a log line",
      ),
    waitForDelivery: z
      .boolean()
      .default(false)
      .describe(
        "Publishes an automatic redirect only to an address the delivery serves the page at, so that the old address goes on answering while the render at the new one fails; needs a step that writes `deliveredPaths`, such as `delivery.deliveredPaths`, in front of `redirects.export`, `redirects.skipCurrent`, `redirects.render` and `redirects.listAuto`",
      ),
    autoMaxAge: z
      .union([z.number().int().nonnegative(), z.literal(false)])
      .default(3600)
      .describe(
        "Seconds a browser may keep an automatic redirect, so that a page moved back is not looped between a kept redirect and the new one; `redirects.lookup` and the published list say it as `maxAge` on automatic redirects only, never on the rules of an editor. 0 lets a browser keep nothing, `false` says nothing",
      ),
  })
  .strict();

/** A part of the blob store the module writes, by the prefix of its keys, and what the files there are to a backup. */
export interface BlobArea {
  prefix: string;
  /** `delivery`: files of the public site. */
  role: "delivery";
}

/** The parts of the blob store redirects/default writes with `input` as its config: the published redirect list. A host names them in `blobAreas` of its `ops` hook. */
export function blobAreas(input: unknown): BlobArea[] {
  const config = z.object({ prefix: configSchema.shape.prefix, key: configSchema.shape.key }).parse(input);
  return [{ prefix: `${config.prefix}${config.key}`, role: "delivery" }];
}

const RULE_SCHEMA = {
  type: "object",
  properties: {
    from: { type: "string" },
    pattern: { type: "string" },
    target: { type: "string" },
    status: { type: "integer", enum: [301, 302, 307, 308] },
    maxAge: { type: "integer" },
  },
  required: ["from", "pattern", "target", "status"],
};
const ROW_SCHEMA = {
  type: "object",
  properties: { from: { type: "string" }, to: { type: "string" }, status: { type: ["string", "number"] } },
};
const SKIPPED_RULE_SCHEMA = {
  type: "object",
  properties: {
    row: { type: "integer" },
    field: { type: "string", enum: ["from", "to", "status"] },
    reason: { type: "string", enum: [...REDIRECT_RULE_REASONS] },
    path: { type: "string" },
  },
  required: ["row", "reason"],
};
const MATCH_SCHEMA = {
  type: "object",
  properties: {
    row: { type: "integer" },
    from: { type: "string" },
    to: { type: "string" },
    status: { type: "integer", enum: [301, 302, 307, 308] },
  },
  required: ["row", "from", "to", "status"],
};
const MOVE_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string" },
    id: { type: "string" },
    locale: { type: "string" },
    from: { type: ["string", "null"] },
    to: { type: ["string", "null"] },
    seq: { type: "number" },
  },
  required: ["type", "id", "locale", "from", "to", "seq"],
};
const AUTO_REDIRECT_SCHEMA = {
  type: "object",
  properties: {
    from: { type: "string" },
    to: { type: "string" },
    type: { type: "string" },
    docId: { type: "string" },
    locale: { type: "string" },
    seq: { type: "number" },
    leftOut: { type: "string", enum: [...AUTO_REDIRECT_LEFT_OUT] },
    rule: { type: "string" },
    waiting: { type: "string", enum: [...AUTO_REDIRECT_WAITS] },
    leadsTo: { type: "string" },
  },
  required: ["from", "to", "type", "docId", "locale", "seq"],
};

function isMove(value: unknown): value is Move {
  if (!isRecord(value)) return false;
  return (
    typeof value.type === "string" &&
    value.type !== "" &&
    typeof value.id === "string" &&
    value.id !== "" &&
    typeof value.locale === "string" &&
    (value.from === null || typeof value.from === "string") &&
    (value.to === null || typeof value.to === "string") &&
    typeof value.seq === "number" &&
    Number.isFinite(value.seq)
  );
}

function parseMoves(raw: unknown): Move[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.every(isMove) ? raw : null;
}

export default defineModule({
  name: "redirects/default",
  provides: [],
  requires: [CONTENT, BLOBSTORE, PERSISTENCE],
  optional: [EVENTS],
  emits: [REDIRECTS_STALE],
  configSchema,

  async setup(config, deps): Promise<Redirects & { type: string; field: string; waitForDelivery: boolean }> {
    const db = ownedPersistence(maskedPersistence(deps.get(PERSISTENCE)), "redirects/default", COLLECTIONS);
    const redirects = await createRedirects(config, {
      content: deps.get(CONTENT),
      blobs: deps.get(BLOBSTORE),
      db,
      events: deps.find(EVENTS),
      logger: deps.logger,
    });
    return { ...redirects, type: config.type, field: config.field, waitForDelivery: config.waitForDelivery };
  },

  attach: (redirects, kestrel) => {
    for (const warning of unmergedCorrections(kestrel.describe(), "redirects/default")) kestrel.warn?.(warning);
    checkListWiring(kestrel, redirects.waitForDelivery);
    return checkRefreshWiring(kestrel);
  },

  steps: (redirects) => ({
    correct: async (ctx: Context) => {
      const sent = ctx.payload[redirects.field];
      if (sent === undefined || sent === null) return ok(ctx);
      const corrected = await redirects.correct(sent);
      if (isErr(corrected)) return ctx.fail(corrected.error);
      return ok({ ...ctx, payload: { ...ctx.payload, [redirects.field]: corrected.value } });
    },
    validate: async (ctx: Context) => {
      const sent = ctx.payload[redirects.field];
      if (sent === undefined || sent === null) return ok(ctx);
      try {
        const { rules, corrections } = correctedRules(sent, redirects.field);
        refuseOnlySlashes(rules);
        const validated = await redirects.validate(rules);
        if (isErr(validated))
          return ctx.fail(
            refusedKept(ctx, redirects.type, [redirects.field], validated.error.message) ?? validated.error,
          );
        if (corrections.length === 0) return ok(ctx);
        return ok({
          ...noteCorrections(ctx, corrections, redirects.type),
          payload: { ...ctx.payload, [redirects.field]: rules },
        });
      } catch (e) {
        if (!(e instanceof RedirectRuleError)) throw e;
        const kept = refusedKept(ctx, redirects.type, [redirects.field], e.message);
        if (kept !== undefined) return ctx.fail(kept);
        const details = e.toDetails();
        const place =
          details.row === undefined ? [] : [details.row - 1, ...(details.field === undefined ? [] : [details.field])];
        return ctx.fail("VALIDATION", `redirects: ${e.message}`, {
          ...details,
          fields: [{ field: redirects.field, path: pointerTo(redirects.field, ...place), message: e.message }],
        });
      }
    },
    recordMoves: async (ctx: Context) => {
      const moves = parseMoves(ctx.payload.moves);
      if (moves === null)
        return ctx.fail("VALIDATION", "redirects: payload.moves must be a list of { type, id, locale, from, to, seq }");
      const recorded = await redirects.recordMoves(moves);
      if (isErr(recorded)) return ctx.fail(recorded.error);
      const previous = isRecord(ctx.result) ? ctx.result : {};
      return ok({ ...ctx, result: { ...previous, autoRedirects: { recorded: recorded.value.recorded } } });
    },
    lookup: async (ctx: Context) => {
      const hit = await redirects.lookup(requestPath(ctx.params.path ?? ""));
      if (isErr(hit)) return ctx.fail(hit.error);
      return hit.value ? ctx.done({ redirect: hit.value }) : ok(ctx);
    },
    match: async (ctx: Context) => {
      const paths = ctx.payload.paths;
      if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === "string"))
        return ctx.fail("VALIDATION", "redirects: payload.paths must be a list of strings");
      if (paths.length > MAX_MATCH_PATHS)
        return ctx.fail("VALIDATION", `redirects: at most ${MAX_MATCH_PATHS} paths per call, got ${paths.length}`);
      try {
        const matched = await redirects.match(paths, ctx.payload[redirects.field]);
        if (isErr(matched)) return ctx.fail(matched.error);
        return ok({ ...ctx, result: matched.value });
      } catch (e) {
        if (!(e instanceof RedirectRuleError)) throw e;
        return ctx.fail("VALIDATION", `redirects: ${e.message}`, { ...e.toDetails() });
      }
    },
    coveredPaths: async (ctx: Context) => {
      const given = ctx.payload.paths;
      const paths: unknown = given ?? (isRecord(ctx.result) ? ctx.result.paths : undefined);
      if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === "string"))
        return ctx.fail("VALIDATION", "redirects: payload.paths or result.paths must be a list of strings");
      if (given !== undefined && paths.length > MAX_MATCH_PATHS)
        return ctx.fail("VALIDATION", `redirects: at most ${MAX_MATCH_PATHS} paths per call, got ${paths.length}`);
      const matched = await redirects.match(paths);
      if (isErr(matched)) return ctx.fail(matched.error);
      return ok({
        ...ctx,
        result: { paths: matched.value.matches.filter((match) => match.rule !== null).map((match) => match.path) },
      });
    },
    export: async (ctx: Context) => {
      const previous = isRecord(ctx.result) ? ctx.result : {};
      const exported = await redirects.export(ctx.runId, ctx.deliveredPaths);
      if (isErr(exported)) return ctx.fail(exported.error);
      return ok({ ...ctx, result: { ...previous, redirects: exported.value } });
    },
    requestRefresh: async (ctx: Context) => {
      const requested = await redirects.requestRefresh();
      if (isErr(requested)) return ctx.fail(requested.error);
      return ok(ctx);
    },
    skipCurrent: async (ctx: Context) => {
      const current = await redirects.isCurrent(ctx.runId, ctx.deliveredPaths);
      if (isErr(current)) return ctx.fail(current.error);
      return current.value ? ctx.done({ skipped: "current" }) : ok(ctx);
    },
    render: async (ctx: Context) => {
      const rendered = await redirects.render(ctx.deliveredPaths);
      if (isErr(rendered)) return ctx.fail(rendered.error);
      return ok({ ...ctx, result: rendered.value });
    },
    listAuto: async (ctx: Context) => {
      const list = await redirects.listAuto(ctx.deliveredPaths);
      if (isErr(list)) return ctx.fail(list.error);
      return ok({ ...ctx, result: list.value });
    },
    removeAuto: async (ctx: Context) => {
      if (ctx.params.path === undefined) return ctx.fail("VALIDATION", "redirects: missing path");
      const removed = await redirects.removeAuto(ctx.params.path);
      if (isErr(removed)) return ctx.fail(removed.error);
      return ok(ctx);
    },
  }),

  describe: (redirects) => ({
    correct: {
      effect: "read",
      summary:
        "Correct the from and to of the redirect rules in the payload as redirects.validate does, except those the stored list holds at the same place as sent, so that a comparison with the stored list finds a real change only; refuses nothing and notes nothing. For the check pass of an import",
      reads: [],
      writes: ["payload?"],
      input: { type: "object", additionalProperties: true },
      errors: { 503: "the stored list could not be read" },
    },
    validate: {
      effect: "read",
      summary:
        "Correct the from and to of the redirect rules in the payload (control characters, white space at the edges, the slash at the start and at the end), note each correction for the answer of the write, and compile the rules; VALIDATION names the offending row, also for a rule that redirects into an active automatic redirect and for rules that redirect in a loop",
      reads: [],
      writes: ["payload?", NOTES_CORRECTIONS],
      input: {
        type: "object",
        properties: { [redirects.field]: { type: "array", items: ROW_SCHEMA } },
        additionalProperties: false,
      },
      errors: {
        400: "Row N: <reason>; details carries { row, field, reason, path?, fields }, fields naming the list field and the JSON Pointer to the value refused",
      },
    },
    recordMoves: {
      effect: "write",
      summary:
        "Apply site.pathsMoved moves to the automatic-redirect state: per document the highest seq wins, a tie inside one run favours the destination path",
      reads: ["payload"],
      writes: ["result.autoRedirects"],
      input: {
        type: "object",
        properties: { moves: { type: "array", items: MOVE_SCHEMA } },
        additionalProperties: true,
      },
      extendsOutput: {
        type: "object",
        properties: {
          autoRedirects: { type: "object", properties: { recorded: { type: "integer" } }, required: ["recorded"] },
        },
        required: ["autoRedirects"],
      },
      errors: { 400: "payload.moves is missing or malformed" },
    },
    lookup: {
      effect: "read",
      summary:
        "End the pipeline with { redirect: { to, status, maxAge? } } on an editor rule or an automatic redirect (a moved document's old path); maxAge is on automatic ones only; pass through otherwise",
      reads: ["params.path"],
      writes: ["result?"],
      terminalOutput: {
        type: "object",
        properties: {
          redirect: {
            type: "object",
            properties: {
              to: { type: "string" },
              status: { type: "integer", enum: [301, 302, 307, 308] },
              maxAge: { type: "integer" },
            },
            required: ["to", "status"],
            additionalProperties: false,
          },
        },
        required: ["redirect"],
        additionalProperties: false,
      },
    },
    match: {
      effect: "read",
      summary:
        "Answer { matches, skippedRules }: per path in payload.paths the editor rule that redirects it, or null; tests the rules in the payload when it carries them, the stored rules otherwise, and applies the reserved paths, the skipped rows and the matching of redirects.lookup",
      reads: ["payload"],
      writes: ["result"],
      input: {
        type: "object",
        properties: {
          paths: { type: "array", items: { type: "string" }, maxItems: MAX_MATCH_PATHS },
          [redirects.field]: { type: "array", items: ROW_SCHEMA },
        },
        required: ["paths"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          matches: {
            type: "array",
            items: {
              type: "object",
              properties: { path: { type: "string" }, rule: { anyOf: [MATCH_SCHEMA, { type: "null" }] } },
              required: ["path", "rule"],
            },
          },
          skippedRules: { type: "array", items: SKIPPED_RULE_SCHEMA },
        },
        required: ["matches", "skippedRules"],
      },
      errors: {
        400: "payload.paths is missing, not a list of strings or longer than 1000; the rules in the payload are not a list",
      },
    },
    coveredPaths: {
      effect: "read",
      summary:
        "Answer the paths a stored editor rule redirects, out of payload.paths or else out of result.paths, as result.paths; matches as redirects.match does",
      reads: ["payload", "result.paths?"],
      writes: ["result"],
      input: {
        type: "object",
        properties: { paths: { type: "array", items: { type: "string" }, maxItems: MAX_MATCH_PATHS } },
        additionalProperties: true,
      },
      output: {
        type: "object",
        properties: { paths: { type: "array", items: { type: "string" } } },
        required: ["paths"],
      },
      errors: {
        400: "neither payload.paths nor result.paths is a list of strings, or payload.paths is longer than 1000",
      },
    },
    export: {
      effect: "write",
      summary:
        "Write redirects.json to the blobstore: editor rules first, then automatic ones (adds `redirects: { rules, skipped, skippedRules }` to the result); with waitForDelivery an automatic redirect leads to the address its page is delivered at, and stays out while there is none or it is the old one",
      reads: redirects.waitForDelivery ? ["deliveredPaths?"] : [],
      writes: ["result.redirects"],
      extendsOutput: {
        type: "object",
        properties: {
          redirects: {
            type: "object",
            properties: {
              rules: { type: "integer" },
              skipped: { type: "array", items: { type: "string" } },
              skippedRules: { type: "array", items: SKIPPED_RULE_SCHEMA },
            },
            required: ["rules", "skipped", "skippedRules"],
          },
        },
        required: ["redirects"],
      },
      errors: {
        503: "the stored rules, the automatic redirects or the delivered addresses could not be read, or the file could not be written; the file stays as it is",
      },
    },
    requestRefresh: {
      effect: "write",
      summary: `Ask for an export of redirects.json: raises ${REDIRECTS_STALE}; requests that wait in a queue become one run`,
      reads: [],
      writes: [],
      errors: { 503: "the request could not be stored" },
    },
    skipCurrent: {
      effect: "read",
      summary:
        'End the pipeline with { skipped: "current" } while redirects.json holds the list an export would write, so no later step runs, events.emit included; goes on when the file is missing or differs, on the first check of a process, when an automatic redirect changed since the last run with redirects.export after this step, and when another run exported the change',
      reads: redirects.waitForDelivery ? ["deliveredPaths?"] : [],
      writes: ["result?"],
      terminalOutput: {
        type: "object",
        properties: { skipped: { type: "string", enum: ["current"] } },
        required: ["skipped"],
        additionalProperties: false,
      },
      errors: { 503: "redirects.json, the automatic redirects or the delivered addresses could not be read" },
    },
    render: {
      effect: "read",
      summary: "The compiled redirect list (same content as redirects.json)",
      reads: redirects.waitForDelivery ? ["deliveredPaths?"] : [],
      writes: ["result"],
      output: { type: "array", items: RULE_SCHEMA },
      errors: { 503: "the stored rules, the automatic redirects or the delivered addresses could not be read" },
    },
    listAuto: {
      effect: "read",
      summary:
        "Automatic redirects (a moved document's old path, sorted by from); each names in `leftOut` why the published list does not hold it, with the editor rule in the way as `rule`, and with waitForDelivery in `waiting` why the list does not hold it yet, or in `leadsTo` where the list leads it while its page is delivered at an earlier address than `to`",
      reads: redirects.waitForDelivery ? ["deliveredPaths?"] : [],
      writes: ["result"],
      output: { type: "array", items: AUTO_REDIRECT_SCHEMA },
      errors: { 503: "the stored rules, the automatic redirects or the delivered addresses could not be read" },
    },
    removeAuto: {
      effect: "write",
      summary:
        "Turn the automatic redirect at params.path into a removed tombstone; a replay of the move that created it cannot restore it",
      reads: ["params.path"],
      writes: [],
      errors: { 400: "missing path", 404: "no automatic redirect at that path" },
    },
  }),
});
