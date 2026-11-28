#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { runStorageCheck } from "./storageLock.ts";

const report = await runStorageCheck({ write: process.argv.includes("--write") });
for (const line of report.lines) (report.ok ? process.stdout : process.stderr).write(`${line}\n`);
process.exitCode = report.ok ? 0 : 1;
