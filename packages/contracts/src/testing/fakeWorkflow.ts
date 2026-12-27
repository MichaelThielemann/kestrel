import { randomUUID } from "node:crypto";
import type { Content, ContentDocument } from "../content.ts";
import { err, failure, ok, type Result } from "../errors.ts";
import type {
  HistoryEntry,
  Workflow,
  WorkflowActor,
  WorkflowDefinition,
  WorkflowError,
  WorkflowSchedule,
  WorkflowStatus,
  WorkflowTarget,
} from "../workflow.ts";

export interface FakeWorkflowOptions {
  content: Content;
  definitions: Readonly<Record<string, WorkflowDefinition>>;
  now?: () => number;
  /** The `name` of the actor a schedule runs as. Default `"schedule"`. */
  scheduleMarker?: string;
}

/** An in-memory `workflow@1` without conditions, plus the drivers the contract suite uses in place of its steps. */
export interface FakeWorkflow {
  workflow: Workflow;
  /** Runs a transition as `workflow.apply` would, permission assumed. */
  transition(
    target: WorkflowTarget,
    transition: string,
    actor: WorkflowActor,
    comment?: string,
  ): Promise<Result<HistoryEntry, WorkflowError>>;
  /** Runs every due schedule once, as `workflow.emitDue` and `workflow.applyScheduled` would. */
  runDue(): Promise<void>;
}

type Located = { definition: WorkflowDefinition; target: WorkflowTarget; localized: boolean };

const keyOf = (target: WorkflowTarget): string => JSON.stringify([target.collection, target.documentId, target.locale]);

/** In-memory `workflow@1` over the given `content@1`, for tests of packages that read a workflow; history and schedules live in memory. */
export function createFakeWorkflow(options: FakeWorkflowOptions): FakeWorkflow {
  const { content, definitions } = options;
  const now = options.now ?? Date.now;
  const marker = options.scheduleMarker ?? "schedule";
  const history: HistoryEntry[] = [];
  const schedules: WorkflowSchedule[] = [];

  const locate = (target: WorkflowTarget): Located | null => {
    const definition = Object.hasOwn(definitions, target.collection) ? definitions[target.collection] : undefined;
    if (definition === undefined) return null;
    const model = content.model();
    if (model.locales !== undefined && !model.locales.includes(target.locale)) return null;
    const field = model.types[target.collection]?.fields[definition.field];
    const localized = typeof field === "object" && field.localized === true;
    const locale = localized ? target.locale : (model.defaultLocale ?? target.locale);
    return { definition, target: { ...target, locale }, localized };
  };

  const documentOf = async (located: Located): Promise<Result<ContentDocument | null, WorkflowError>> => {
    const read = await content.get(located.target.collection, located.target.documentId, {
      locale: located.target.locale,
      fallback: false,
    });
    if (!read.ok) return err(failure("TRANSIENT", read.error.message));
    return ok(read.value);
  };

  const stateOf = (document: ContentDocument, definition: WorkflowDefinition): string | null => {
    const value = document[definition.field];
    return typeof value === "string" ? value : null;
  };

  const run = async (
    target: WorkflowTarget,
    name: string,
    actor: WorkflowActor,
    scheduledBy: WorkflowActor | null,
    comment?: string,
  ): Promise<Result<HistoryEntry, WorkflowError>> => {
    const located = locate(target);
    if (located === null) return err(failure("NOT_FOUND", `no workflow target ${keyOf(target)}`));
    const transition = located.definition.transitions[name];
    if (transition === undefined) return err(failure("VALIDATION", `unknown transition "${name}"`));
    const read = await documentOf(located);
    if (!read.ok) return read;
    if (read.value === null) return err(failure("NOT_FOUND", `no document ${keyOf(located.target)}`));
    const from = stateOf(read.value, located.definition);
    if (from === null || !transition.from.includes(from))
      return err(
        failure("CONFLICT", `"${name}" does not start from "${String(from)}"`, {
          details: { reason: "state", state: from },
        }),
      );
    const written = await content.update(
      located.target.collection,
      located.target.documentId,
      { [located.definition.field]: transition.to },
      located.localized ? { locale: located.target.locale } : {},
    );
    if (!written.ok) return err(failure("TRANSIENT", written.error.message));
    const entry: HistoryEntry = {
      ...located.target,
      id: randomUUID(),
      transition: name,
      from,
      to: transition.to,
      actor,
      scheduledBy,
      comment: comment ?? null,
      at: now(),
    };
    history.push(entry);
    return ok(entry);
  };

  const workflow: Workflow = {
    definitions: () => definitions,

    async status(target) {
      const located = locate(target);
      if (located === null) return ok(null);
      const read = await documentOf(located);
      if (!read.ok) return read;
      if (read.value === null) return ok(null);
      const state = stateOf(read.value, located.definition);
      const options = Object.entries(located.definition.transitions)
        .filter(([, transition]) => state !== null && transition.from.includes(state))
        .map(([name, transition]) => ({ transition: name, to: transition.to, blocked: null }));
      const key = keyOf(located.target);
      const planned = schedules
        .filter((s) => keyOf(s) === key)
        .sort((a, b) => a.at - b.at)
        .map((s) => ({ ...s }));
      const status: WorkflowStatus = { ...located.target, state, options, schedules: planned };
      return ok(status);
    },

    async history(target, page = {}) {
      const located = locate(target);
      const key = located === null ? null : keyOf(located.target);
      const items = [...history]
        .reverse()
        .filter((entry) => keyOf(entry) === key)
        .sort((a, b) => b.at - a.at);
      const offset = page.offset ?? 0;
      return ok({
        items: items.slice(offset, page.limit === undefined ? undefined : offset + page.limit),
        total: items.length,
      });
    },

    async schedule(target, name, at, by) {
      const located = locate(target);
      if (located === null) return err(failure("NOT_FOUND", `no workflow target ${keyOf(target)}`));
      const transition = located.definition.transitions[name];
      if (transition === undefined || !transition.schedulable)
        return err(failure("VALIDATION", `"${name}" cannot be scheduled`));
      if (at <= now()) return err(failure("VALIDATION", "a schedule must lie in the future"));
      const read = await documentOf(located);
      if (!read.ok) return read;
      if (read.value === null) return err(failure("NOT_FOUND", `no document ${keyOf(located.target)}`));
      const key = keyOf(located.target);
      const reachable = new Set([
        stateOf(read.value, located.definition),
        ...schedules
          .filter((s) => keyOf(s) === key && s.state === "pending" && s.transition !== name && s.at < at)
          .map((s) => located.definition.transitions[s.transition]?.to),
      ]);
      if (!transition.from.some((state) => reachable.has(state)))
        return err(
          failure("CONFLICT", `"${name}" does not start from the planned state`, { details: { reason: "state" } }),
        );
      const kept = schedules.filter((s) => !(keyOf(s) === key && s.transition === name));
      schedules.length = 0;
      schedules.push(...kept);
      const entry: WorkflowSchedule = {
        ...located.target,
        id: randomUUID(),
        transition: name,
        at,
        by,
        createdAt: now(),
        state: "pending",
        blocked: null,
      };
      schedules.push(entry);
      return ok({ ...entry });
    },

    async unschedule(target, name) {
      const located = locate(target);
      if (located === null) return ok(false);
      const key = keyOf(located.target);
      const index = schedules.findIndex((s) => keyOf(s) === key && s.transition === name);
      if (index === -1) return ok(false);
      schedules.splice(index, 1);
      return ok(true);
    },
  };

  const runDue = async (): Promise<void> => {
    const due = schedules.filter((s) => s.state === "pending" && s.at <= now()).sort((a, b) => a.at - b.at);
    for (const schedule of due) {
      const ran = await run(schedule, schedule.transition, { id: null, name: marker }, schedule.by);
      const index = schedules.indexOf(schedule);
      if (ran.ok) schedules.splice(index, 1);
      else if (ran.error.code === "NOT_FOUND")
        schedules[index] = { ...schedule, state: "missed", blocked: { code: "gone" } };
      else if (ran.error.code === "CONFLICT")
        schedules[index] = { ...schedule, state: "missed", blocked: { code: "state" } };
    }
  };

  return { workflow, transition: (target, name, actor, comment) => run(target, name, actor, null, comment), runDue };
}
