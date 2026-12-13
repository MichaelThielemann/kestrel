#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkApiSurface } from "./apiSurfaceDiff.ts";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const report = checkApiSurface(repo);
for (const line of report.notices) process.stdout.write(`note: ${line}\n`);
if (report.accepted !== null) {
  for (const line of report.incompatible) process.stdout.write(`${line} since ${report.tag ?? ""}\n`);
  process.stdout.write(`api surface: ${report.incompatible.length} incompatible change(s) since ${report.tag ?? ""} are accepted: ${report.accepted}\n`);
}
for (const line of report.errors) process.stderr.write(`${line}\n`);
if (report.errors.length === 0 && report.accepted === null) process.stdout.write(`api surface: no incompatible change since ${report.tag ?? "the start"}\n`);
process.exitCode = report.errors.length === 0 ? 0 : 1;
