#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { dispatch } from "./dispatch.ts";
import { keepOutputErrors } from "./output.ts";
import { describedLines, describeThrown } from "./thrown.ts";

keepOutputErrors(process.argv[2]);
try {
  const code = await dispatch(process.argv.slice(2));
  if (code !== undefined) process.exitCode = code;
} catch (err) {
  process.stderr.write(`kestrel: ${describedLines(describeThrown(process.argv[2] ?? "start", err))}`);
  process.exitCode = 2;
}
