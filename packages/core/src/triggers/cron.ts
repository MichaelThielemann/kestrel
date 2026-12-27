import { errorData } from "../errorData.ts";
import { logWarn, type Logger } from "../logger.ts";
import type { RunResult, Runner } from "../runner.ts";
import { createCronClock, cronMatches, parseCron, type CronSpec } from "./cronMatch.ts";

export interface CronEntry {
  expression: string;
  spec: CronSpec;
  pipeline: string;
}

export function createCronEntry(expression: string, pipeline: string): CronEntry {
  return { expression, spec: parseCron(expression), pipeline };
}

function refusalData(pipeline: string, res: RunResult): Record<string, unknown> {
  const { runId, step, error, code } = res;
  const reason = res.details?.reason;
  return {
    runId,
    pipeline,
    ...(step === undefined ? {} : { step }),
    error,
    code,
    ...(typeof reason === "string" ? { reason } : {}),
  };
}

/** Starts the scheduler and returns its stop function. It logs a run that was refused (status 400 to 499); a run that failed with 500 or above has the line of the runner. */
export function startCron(
  entries: readonly CronEntry[],
  run: Runner,
  logger: Logger,
  now: () => Date = () => new Date(),
  longRunThresholdMs = Number.POSITIVE_INFINITY,
  timeZone?: string,
): () => void {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const clock = createCronClock(timeZone);

  const running = new Map<string, number>();
  let lastMinute = Math.floor(now().getTime() / 60_000);

  const tick = () => {
    const date = now();
    const minute = Math.floor(date.getTime() / 60_000);
    if (minute === lastMinute) {
      schedule();
      return;
    }
    const minuteIso = (m: number) => new Date(m * 60_000).toISOString();
    if (minute < lastMinute) {
      logWarn(
        logger,
        `cron: the clock stepped back from ${minuteIso(lastMinute)} to ${minuteIso(minute)}; evaluating ${minuteIso(minute)}`,
        { from: minuteIso(lastMinute), to: minuteIso(minute) },
      );
    } else if (minute > lastMinute + 1) {
      const skippedMinutes = minute - lastMinute - 1;
      const from = minuteIso(lastMinute + 1);
      const to = minuteIso(minute - 1);
      logWarn(
        logger,
        `cron: skipped ${skippedMinutes} minute${skippedMinutes === 1 ? "" : "s"} from ${from} to ${to}; they are not made up`,
        { skippedMinutes, from, to },
      );
    }
    lastMinute = minute;
    const wallClock = clock(date);
    for (const entry of entries) {
      if (!cronMatches(entry.spec, date, () => wallClock)) continue;
      const startedAt = running.get(entry.pipeline);
      if (startedAt !== undefined) {
        const runningMs = date.getTime() - startedAt;
        const data = { cron: entry.expression, pipeline: entry.pipeline, runningMs };
        if (runningMs >= longRunThresholdMs)
          logger.error(
            `cron "${entry.expression}" skipped: pipeline "${entry.pipeline}" has been running for ${Math.floor(runningMs / 1000)} s`,
            data,
          );
        else logWarn(logger, `cron "${entry.expression}" skipped: pipeline "${entry.pipeline}" is still running`, data);
        continue;
      }
      running.set(entry.pipeline, date.getTime());
      void run(entry.pipeline, { trigger: { kind: "cron", name: entry.expression } })
        .then(
          (res) => {
            if (res.status >= 400 && res.status < 500)
              logger.error(
                `cron "${entry.expression}" pipeline "${entry.pipeline}" ended with ${res.status}`,
                refusalData(entry.pipeline, res),
              );
          },
          (err: unknown) => {
            logger.error(`cron "${entry.expression}" pipeline "${entry.pipeline}" threw`, {
              pipeline: entry.pipeline,
              ...errorData(err),
            });
          },
        )
        .finally(() => running.delete(entry.pipeline));
    }
    schedule();
  };
  const schedule = () => {
    if (stopped) return;
    const ms = 60_000 - (now().getTime() % 60_000);
    timer = setTimeout(tick, ms);
    timer.unref();
  };

  schedule();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
