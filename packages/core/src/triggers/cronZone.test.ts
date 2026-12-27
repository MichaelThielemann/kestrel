import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { boot, checkBoot, type BootInput } from "../boot.ts";
import type { Context } from "../context.ts";
import { defineModule } from "../defineModule.ts";
import { definePipeline } from "../definePipeline.ts";
import { silentLogger } from "../logger.ts";
import { ok } from "../result.ts";
import type { Runner } from "../runner.ts";
import { createCronEntry, startCron } from "./cron.ts";
import { createCronClock, cronMatches, parseCron } from "./cronMatch.ts";

beforeEach(() => {
  vi.stubEnv("TZ", "UTC");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function matches(expression: string, zone: string | undefined, iso: string): boolean {
  return cronMatches(parseCron(expression), new Date(iso), createCronClock(zone));
}

function matchingMinutes(expression: string, zone: string, from: string, hours: number): string[] {
  const spec = parseCron(expression);
  const clock = createCronClock(zone);
  const found: string[] = [];
  for (let minute = 0; minute < hours * 60; minute++) {
    const date = new Date(Date.parse(from) + minute * 60_000);
    if (cronMatches(spec, date, clock)) found.push(date.toISOString());
  }
  return found;
}

describe("cron fields in a named time zone", () => {
  it.each([
    ["Europe/Berlin", "20 3 * * *", "2027-01-15T02:20:00Z"],
    ["Europe/Berlin", "20 3 * * *", "2027-07-15T01:20:00Z"],
    ["America/New_York", "20 3 * * *", "2027-01-15T08:20:00Z"],
    ["Asia/Kolkata", "20 3 * * *", "2027-01-14T21:50:00Z"],
  ])("reads hour and minute in %s", (zone, expression, iso) => {
    expect(matches(expression, zone, iso)).toBe(true);
    expect(matches(expression, undefined, iso)).toBe(false);
  });

  it("reads hour 0 as midnight", () => {
    expect(matches("0 0 * * *", "Europe/Berlin", "2027-01-14T23:00:00Z")).toBe(true);
  });

  it("reads day of month, month and weekday of the zone across a change of day and month", () => {
    expect(matches("30 0 1 2 1", "Europe/Berlin", "2027-01-31T23:30:00Z")).toBe(true);
    expect(matches("30 19 31 12 4", "America/New_York", "2027-01-01T00:30:00Z")).toBe(true);
    expect(matches("15 1 1 1 5", "Asia/Kolkata", "2026-12-31T19:45:00Z")).toBe(true);
  });

  it("reads the zone of the process without a zone name", () => {
    vi.stubEnv("TZ", "Asia/Kolkata");
    expect(matches("20 3 * * *", undefined, "2027-01-14T21:50:00Z")).toBe(true);
  });

  it("never matches a time the spring change skips", () => {
    expect(matchingMinutes("30 2 * * *", "Europe/Berlin", "2027-03-27T22:00:00Z", 24)).toEqual([]);
    expect(matchingMinutes("5 3 * * *", "Europe/Berlin", "2027-03-27T22:00:00Z", 24)).toEqual([
      "2027-03-28T01:05:00.000Z",
    ]);
  });

  it("matches a time the autumn change repeats twice", () => {
    expect(matchingMinutes("30 2 * * *", "Europe/Berlin", "2027-10-30T22:00:00Z", 24)).toEqual([
      "2027-10-31T00:30:00.000Z",
      "2027-10-31T01:30:00.000Z",
    ]);
    expect(matchingMinutes("5 3 * * *", "Europe/Berlin", "2027-10-30T22:00:00Z", 24)).toEqual([
      "2027-10-31T02:05:00.000Z",
    ]);
  });
});

describe("startCron with a time zone", () => {
  async function runs(from: string, hours: number): Promise<string[]> {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(from));
    const started: string[] = [];
    const run: Runner = async () => {
      started.push(new Date().toISOString());
      return { runId: "r", status: 200 };
    };
    const stop = startCron(
      [createCronEntry("30 2 * * *", "nightly")],
      run,
      silentLogger,
      undefined,
      undefined,
      "Europe/Berlin",
    );
    await vi.advanceTimersByTimeAsync(hours * 3_600_000);
    stop();
    return started;
  }

  it("runs nothing for the skipped hour", async () => {
    expect(await runs("2027-03-27T22:00:00Z", 6)).toEqual([]);
  });

  it("reads the clock once per tick, however many schedules there are", async () => {
    const reads = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-15T02:19:00Z"));
    const entries = ["a", "b", "c"].map((pipeline) => createCronEntry("0 0 1 1 *", pipeline));
    const stop = startCron(
      entries,
      async () => ({ runId: "r", status: 200 }),
      silentLogger,
      undefined,
      undefined,
      "Europe/Berlin",
    );
    await vi.advanceTimersByTimeAsync(120_000);
    stop();
    expect(reads).toHaveBeenCalledTimes(2);
    reads.mockRestore();
  });

  it("runs twice in the repeated hour", async () => {
    expect(await runs("2027-10-30T22:00:00Z", 6)).toEqual(["2027-10-31T00:30:00.000Z", "2027-10-31T01:30:00.000Z"]);
  });
});

const probe = defineModule({
  name: "probe/noop",
  provides: [],
  requires: [],
  configSchema: z.object({}).strict(),
  async setup() {
    return {};
  },
  steps: () => ({ noop: async (ctx: Context) => ok(ctx) }),
  describe: () => ({ noop: { summary: "does nothing", reads: [], writes: [] } }),
});

function input(cron?: { timezone?: string }): BootInput {
  return {
    config: {
      modules: [{ use: "./probe", config: {} }],
      triggers: [{ cron: "20 3 * * *", pipeline: "nightly" }],
      http: null,
      ...(cron === undefined ? {} : { cron }),
    },
    modules: { "./probe": probe },
    pipelines: [definePipeline({ name: "nightly", steps: ["probe.noop"] })],
    logger: silentLogger,
  };
}

describe("cron.timezone at boot", () => {
  const refusal =
    'cron.timezone: "Europe/Berln" is not an IANA time zone this runtime knows; fix: set a name such as "Europe/Berlin", or remove cron.timezone to use the time zone of the process';

  it("refuses an unknown zone name, naming the value, the cause and the fix", async () => {
    await expect(boot(input({ timezone: "Europe/Berln" }))).rejects.toMatchObject({
      code: "unknown-time-zone",
      reason: refusal,
    });
  });

  it("reports the unknown zone to a check", async () => {
    const check = await checkBoot(input({ timezone: "Europe/Berln" }), { setup: "none" });
    expect(check.errors).toEqual([expect.objectContaining({ code: "unknown-time-zone" })]);
  });

  it.each(["+01:00", "+0100", "\u221201:00"])(
    "refuses the fixed offset %s, which is no zone name",
    async (timezone) => {
      await expect(boot(input({ timezone }))).rejects.toMatchObject({ code: "unknown-time-zone" });
    },
  );

  it("names the configured zone beside the expression in the manifest", async () => {
    const kestrel = await boot(input({ timezone: "Europe/Berlin" }));
    expect(kestrel.describe().triggers.crons).toEqual([
      { expression: "20 3 * * *", pipeline: "nightly", timezone: "Europe/Berlin" },
    ]);
    await kestrel.stop();
  });

  it("names no zone when none is configured", async () => {
    const kestrel = await boot(input());
    expect(kestrel.describe().triggers.crons).toStrictEqual([{ expression: "20 3 * * *", pipeline: "nightly" }]);
    await kestrel.stop();
  });

  it("starts the scheduler in the configured zone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-15T02:19:00Z"));
    const kestrel = await boot(input({ timezone: "Europe/Berlin" }));
    const triggers: string[] = [];
    kestrel.observe({ runStart: (event) => triggers.push(event.trigger.name) });
    await kestrel.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(triggers).toEqual(["20 3 * * *"]);
    await kestrel.stop();
  });
});
