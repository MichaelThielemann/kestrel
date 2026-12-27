import { failure } from "@michaelthielemann/kestrel-contracts/errors";
import { JSON_DEPTH_LIMIT } from "@michaelthielemann/kestrel-contracts/helpers/json-depth";
import {
  incompleteCause,
  incompleteHint,
  type Incomplete,
} from "@michaelthielemann/kestrel-contracts/helpers/completeness";
import { UNDECLARED_ANSWER, UNDECLARED_RESTORED } from "@michaelthielemann/kestrel-contracts/helpers/declared";
import { REPLACED_ANSWER, REPLACED_CHOICES } from "@michaelthielemann/kestrel-contracts/helpers/trash-restore";
import { isKept, keptFailure } from "@michaelthielemann/kestrel-contracts/helpers/kept-fields";
import { parseStepArgument } from "@michaelthielemann/kestrel-contracts/helpers/step-argument";
import "@michaelthielemann/kestrel-contracts/importGaps";
import "@michaelthielemann/kestrel-contracts/revisions";
import "@michaelthielemann/kestrel-contracts/transferContext";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import type { JsonSchema } from "@michaelthielemann/kestrel/defineModule";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import { NEVER_STORED } from "./impl.ts";
import { tooDeepRefusal } from "./keeping.ts";
import {
  addressOf,
  completeArgument,
  createJudge,
  judged,
  refusedEntry,
  refuseArgument,
  restoredAs,
  type Judge,
  type Judgement,
  type JudgingInstance,
  type Save,
  type Status,
} from "./complete.judge.ts";
import type { ContentReason } from "./reasons.ts";
import { expectedOf, localeOf, writtenOf } from "./request.ts";

declare global {
  namespace Kestrel {
    interface ContextExtensions {
      /** The empty required places `content.complete` found in an entry that comes back from the trash; `content.dropTrash` adds them to the answer. */
      incompleteRestore?: Incomplete;
    }
  }
}

const STEP = "content.complete";
/** What an answer says of gaps in fields alone that its caller may not see: that there are some, and none by name. */
export const NOT_NAMED: Incomplete = { gaps: [], total: 0 };
const ORIGINS = ["new", "trash", "revision", "import"] as const;
const KEEPS_OFFLINE: readonly string[] = ["trash", "import"];

function judgeImported(
  judge: Judge,
  status: Status | undefined,
  inFile: Save,
  { offline, fileState, keepsState }: { offline: boolean; fileState: unknown; keepsState: boolean },
): Judgement | "offline" {
  if (status?.initial === undefined) return judge.judge(inFile);
  const { field, live, initial } = status;
  const before = inFile.stored?.(inFile.saved) ?? null;
  const guarded =
    !keepsState && (before?.[field] ?? null) === null && inFile.given[field] === initial && fileState === live;
  const given = guarded ? { ...inFile.given, [field]: live } : inFile.given;
  const judged = judge.judge({ ...inFile, given });
  if ((judged.incomplete === null && !(offline && given[field] === live)) || judge.isLive(before)) return judged;
  const held = judge.judge({ ...inFile, given: { ...given, [field]: initial } });
  return held.incomplete === null ? "offline" : held;
}

/**
 * The step `content.complete:<type>[?<field>=<live>&initial=<state>]`: refuses the run when a required field would hold
 * nothing in a document that stands live after the write behind it. With `origin=trash` it refuses nothing: the entry
 * comes back in the state `initial`, or as it was where the type has no state of its own to fall back to, and
 * `content.dropTrash` names the gaps in the answer; `address=<slug field>` counts as a gap what keeps a routed document
 * from standing live under its address. With `origin=revision` the refusal says what became of the revision.
 * With `origin=new` it judges the request alone, whatever `params.id` names. With `origin=import` an entry of a transfer
 * file that is not live yet is written in the state `initial`, which the report of the entry names, and one that would
 * put a gap into live content is refused. Where the languages share the state, the others are judged as they are stored,
 * so a document goes live with the entry that fills its last gap.
 */
export function completeStep(content: JudgingInstance) {
  const model = content.model();
  return stepFactory((arg: string) => {
    const { type, status, extra } = completeArgument(model, STEP, arg, ["origin", "address"]);
    const origin = ORIGINS.find((candidate) => candidate === extra.origin);
    if (extra.origin !== undefined && origin === undefined)
      return refuseArgument(
        STEP,
        arg,
        `origin must be ${ORIGINS.slice(0, -1).join(", ")} or ${ORIGINS.slice(-1).join("")}`,
      );
    if (origin !== undefined && KEEPS_OFFLINE.includes(origin) && status !== undefined && status.initial === undefined)
      return refuseArgument(
        STEP,
        arg,
        `origin=${origin} needs initial, the state an entry with an empty required field comes in`,
      );
    if (extra.address !== undefined && origin !== "trash")
      return refuseArgument(
        STEP,
        arg,
        "address needs origin=trash; site.indexPath judges the address of every other write",
      );
    const address =
      extra.address === undefined
        ? undefined
        : addressOf(model, type, extra.address, (cause) => refuseArgument(STEP, arg, cause));
    const judge = createJudge(content, { type, ...(status === undefined ? {} : { status }), address });

    return async (ctx: Context) => {
      const given = writtenOf(ctx, model, type);
      if (isErr(given)) return given;
      const id = judge.single || origin === "new" ? undefined : ctx.params.id;
      const saved = judge.savedLocale(localeOf(ctx).locale);
      if (isErr(saved)) return ctx.fail(saved.error);
      const found = judge.single || id !== undefined ? await content.stored(type, id) : ok(null);
      if (isErr(found)) return ctx.fail(found.error);
      const stored = found.value;
      if (stored === null && id !== undefined && (origin === undefined || !KEEPS_OFFLINE.includes(origin)))
        return ok(ctx);
      const expected = expectedOf(ctx);
      if (isErr(expected)) return expected;
      const current = stored?.().updatedAt ?? NEVER_STORED;
      if ((stored !== null || judge.single) && (expected.value.expectedUpdatedAt ?? current) !== current)
        return ok(ctx);

      const save = {
        saved: saved.value,
        stored,
        given: given.value,
        keeps: origin === "import",
        keptFields: ctx.keptFields,
      };
      const tooDeep = tooDeepRefusal(type, save.given, ctx.keptFields, origin === "trash");
      if (tooDeep !== undefined) return ctx.fail(tooDeep);
      const name = judge.single ? type : id === undefined ? `a new ${type} entry` : `${type}/${id}`;
      const unstated = status !== undefined && isKept(ctx.keptFields, status.field);
      const imported = {
        offline: ctx.importedDocument?.offline === true,
        fileState: status === undefined ? undefined : ctx.body[status.field],
        keepsState: ctx.transferJob?.mode === "migration",
      };
      const judgement = judged(
        () => (origin === "import" ? judgeImported(judge, status, save, imported) : judge.judge(save)),
        { ...(origin === "trash" ? {} : { name, unstated }), keptFields: ctx.keptFields },
      );
      if (isErr(judgement)) return ctx.fail(judgement.error);
      if (judgement.value === "offline") {
        if (status?.initial === undefined) return ok(ctx);
        ctx.transferJob?.report({
          reason: "incomplete" satisfies ContentReason,
          document: id ?? stored?.().id ?? type,
          ...(saved.value === undefined ? {} : { locale: saved.value }),
          field: status.field,
          value: status.live,
          written: status.initial,
        });
        return ok({ ...ctx, payload: { ...ctx.payload, [status.field]: status.initial } });
      }
      const { incomplete, shown, hidden, kept } = judgement.value;
      if (incomplete === null) return ok(ctx);

      if (origin === "trash") {
        const state = restoredAs(status, stored);
        return ok({
          ...ctx,
          ...(status === undefined || state === undefined
            ? {}
            : { payload: { ...ctx.payload, [status.field]: state } }),
          incompleteRestore: shown ?? NOT_NAMED,
        });
      }
      const outcome =
        origin === "import"
          ? "; the entry was not imported"
          : origin === "revision" && ctx.revisionParent !== undefined
            ? `; nothing was restored, revision ${ctx.revisionParent} stays in the history`
            : "";
      if (shown === null || hidden.length > 0)
        return ctx.fail(
          keptFailure("kept-required", `content/default: ${refusedEntry(name, unstated)}`, hidden, { outcome }),
        );
      return ctx.fail(
        failure("VALIDATION", `content/default: ${refusedEntry(name, unstated)}: ${incompleteCause(shown)}${outcome}`, {
          details: { reason: "incomplete" satisfies ContentReason, ...shown },
          hint: incompleteHint(shown, kept),
        }),
      );
    };
  });
}

/** The member of the answer of a restore that names the translations of the document that are still in the trash. */
export const LEFT_ANSWER = "_translationsInTrash";

const GAPS_SCHEMA: JsonSchema = {
  type: "array",
  items: {
    type: "object",
    properties: {
      locale: { type: "string" },
      paths: {
        type: "array",
        items: { type: "string" },
        description: "JSON Pointers into the document, such as /title or /body/2/props/title",
      },
      total: { type: "number" },
    },
    required: ["paths", "total"],
  },
};
const GAP_LIST_SCHEMA = { locale: { type: "string" }, gaps: GAPS_SCHEMA, total: { type: "number" } };
/** What `content.dropTrash` adds to the answer for an entry that came back with empty required fields, with values its choices do not offer, with another choice than it had or with parts the site no longer declares. */
export const INCOMPLETE_OUTPUT: JsonSchema = {
  type: "object",
  properties: {
    [LEFT_ANSWER]: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string", description: "the trash entry" },
          locale: { type: ["string", "null"] },
          expiresAt: { type: "number", description: "when it is removed for good" },
        },
        required: ["id", "locale", "expiresAt"],
      },
      description: "the translations of the restored document that are still in the trash; missing when there is none",
    },
    _incomplete: {
      type: "object",
      description:
        "the empty required fields the restored entry has, one entry of gaps per language; missing when it has none or did not stand live, and without gaps when only fields are empty that the caller may not see",
      properties: GAP_LIST_SCHEMA,
      required: ["gaps", "total"],
    },
    _unoffered: {
      type: "object",
      description:
        "where the restored entry holds a value its choice does not offer, in the form of _incomplete; the next save of the field refuses it; missing when there is none",
      properties: GAP_LIST_SCHEMA,
      required: ["gaps", "total"],
    },
    [REPLACED_ANSWER]: REPLACED_CHOICES,
    [UNDECLARED_ANSWER]: UNDECLARED_RESTORED,
  },
  required: [],
};

const UNREAD = `a text in HTML that a rule of its field cannot read (\`details.reason\` \`markup-too-deep\`, \`frames-too-complex\`, \`formatting-too-complex\`), a \`json\` field with more than ${JSON_DEPTH_LIMIT} lists and objects inside each other (\`value-too-deep\`)`;

/** What `content.complete` does for one argument, and why it answers 400, for its description. */
export function completeTexts(arg: string): { origin: string | undefined; summary: string; refusal: string } {
  const { target, raw } = parseStepArgument(arg);
  if (raw.origin === "import") {
    return {
      origin: raw.origin,
      summary: `Judge a ${target} entry of a transfer file: one that would go live with an empty required field is written in the state ${raw.initial ?? "it had"}, which the report names, and one that would put such a gap into live content is refused`,
      refusal: `the entry would leave a required field of a live document empty (\`details.reason\` \`incomplete\`, the places in \`details.gaps\`), ${UNREAD}, or an unknown locale`,
    };
  }
  if (raw.origin !== "trash") {
    return {
      origin: raw.origin,
      summary: `Refuse a write of ${target} after which a document stands live with an empty required field, its own or one inside a field; a draft and a document taken offline pass`,
      refusal: `a required field of a live document is empty (\`details.reason\` \`incomplete\`, the places in \`details.gaps\`), ${UNREAD}, or an unknown locale`,
    };
  }
  return {
    origin: raw.origin,
    summary: `Judge a ${target} entry that comes back from the trash and refuse nothing: one that would stand live with an empty required field comes back in the state ${raw.initial ?? "it had"}, and content.dropTrash names the empty fields in the answer`,
    refusal: `unknown locale, or ${UNREAD}`,
  };
}
