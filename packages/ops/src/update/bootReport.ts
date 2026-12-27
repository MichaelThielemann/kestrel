import { readFileSync } from "node:fs";
import type { NamedTables } from "@michaelthielemann/kestrel";

/** What the boot report of a local start tells besides its warnings. */
export interface ReportedStart {
  /** The tables the modules name. */
  named: NamedTables[];
  /** The names of the events that start raised and no consumer gets, since the release keeps them in memory only. */
  undelivered: string[];
}

const names = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((name) => typeof name === "string") : [];

function parsed(file: string): object {
  try {
    const report: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof report === "object" && report !== null ? report : {};
  } catch {
    return {};
  }
}

/** Reads {@link ReportedStart} from the boot report `file`; a report that is missing or tells nothing of it gives empty lists. */
export function reportedStart(file: string): ReportedStart {
  const report = parsed(file);
  const named: unknown = Reflect.get(report, "namedTables");
  const tables = (Array.isArray(named) ? named : []).flatMap((item: unknown) => {
    const module: unknown = Reflect.get(Object(item), "module");
    return typeof module === "string"
      ? [
          {
            module,
            instanceState: names(Reflect.get(Object(item), "instanceState")),
            settled: names(Reflect.get(Object(item), "settled")),
          },
        ]
      : [];
  });
  return { named: tables, undelivered: names(Reflect.get(report, "undelivered")) };
}
