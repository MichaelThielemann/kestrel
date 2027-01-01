import "@michaelthielemann/kestrel-contracts/accounts";
import { stepFactory, type Context } from "@michaelthielemann/kestrel/context";
import { KestrelBootError } from "@michaelthielemann/kestrel/errors";
import { isErr, ok } from "@michaelthielemann/kestrel/result";
import type { Scheduler } from "./jobs.ts";

const RECORDED: readonly string[] = ["importCheck", "foundRefs", "importLoss", "importGaps", "accountState"];

/** `transfer.recordWrite`. */
export function recordWriteStep(transfer: { scheduler: Pick<Scheduler, "recordWrite"> }) {
  return async (ctx: Context) => {
    const recorded = await transfer.scheduler.recordWrite(ctx.runId, ctx.result);
    if (isErr(recorded)) return ctx.fail(recorded.error);
    return ok(
      ctx.query.expectedUpdatedAt === undefined
        ? ctx
        : { ...ctx, query: { ...ctx.query, expectedUpdatedAt: recorded.value } },
    );
  };
}

/** `transfer.recordAccount`. */
export function recordAccountStep(transfer: { scheduler: Pick<Scheduler, "recordAccount"> }) {
  return async (ctx: Context) => {
    const recorded = await transfer.scheduler.recordAccount(ctx.runId, ctx.accountState);
    if (isErr(recorded)) return ctx.fail(recorded.error);
    return ok({ ...ctx, expectedAccountState: recorded.value });
  };
}

/** `transfer.recordCheck:<keys>`. */
export function recordCheckStep(transfer: { scheduler: Pick<Scheduler, "recordCheck"> }) {
  return stepFactory((arg: string) => {
    const keys = arg.split(",");
    const unknown = keys.some((key) => !RECORDED.includes(key)) || !keys.includes("importCheck");
    if (unknown)
      throw new KestrelBootError(
        "transfer/default",
        `transfer.recordCheck:${arg}: the argument lists what the check steps before it write, importCheck and any of foundRefs, importLoss, importGaps and accountState, separated by commas; deriveTransferPipelines writes it`,
        "step-argument",
      );
    return async (ctx: Context) => {
      const recorded = await transfer.scheduler.recordCheck(ctx.runId, {
        check: ctx.importCheck,
        loss: keys.includes("importLoss") ? ctx.importLoss : undefined,
        refs: keys.includes("foundRefs") ? ctx.foundRefs : undefined,
        gaps: keys.includes("importGaps") ? ctx.importGaps : undefined,
        account: keys.includes("accountState") ? ctx.accountState : undefined,
      });
      if (isErr(recorded)) return ctx.fail(recorded.error);
      return ok(ctx);
    };
  });
}
