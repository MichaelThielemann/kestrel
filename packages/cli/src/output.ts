import { describedLines, describeThrown } from "./thrown.ts";

/**
 * Keeps this process running when a write to stdout or stderr fails; what could not be written is lost. A pipe whose
 * reader has gone is no failure. A `command` whose stdout could not be written for another reason, such as a full
 * volume, says so on stderr and ends with 1 where it would end with 0; the output of `start` is its log, so it ends
 * with its own code.
 */
export function keepOutputErrors(command: string | undefined): void {
  const serves = command === undefined || command === "start";
  let incomplete = false;
  process.stderr.on("error", () => {});
  process.stdout.on("error", (error: Error) => {
    if (serves || incomplete || Reflect.get(error, "code") === "EPIPE") return;
    incomplete = true;
    process.stderr.write(`kestrel: ${describedLines(describeThrown("writing the output", error))}`);
  });
  process.once("exit", (code) => {
    if (incomplete && code === 0) process.exitCode = 1;
  });
}
