import { describe, it, expect } from "vitest";
import { z } from "zod";
import { defineContract, type Contract } from "./defineContract.ts";
import { defineModule } from "./defineModule.ts";
import { KestrelBootError } from "./errors.ts";
import { sortModules } from "./sort.ts";

const C: Record<string, Contract<unknown>> = {};
const c = (name: string) => (C[name] ??= defineContract<{ x(): void }>()(name, ["x"]));
const mod = (name: string, provides: string[], requires: string[]) =>
  defineModule({
    name,
    provides: provides.map(c),
    requires: requires.map(c),
    configSchema: z.object({}),
    setup: async () => ({}),
  });
const modOpt = (name: string, provides: string[], requires: string[], optional: string[]) =>
  defineModule({
    name,
    provides: provides.map(c),
    requires: requires.map(c),
    optional: optional.map(c),
    configSchema: z.object({}),
    setup: async () => ({}),
  });

describe("sortModules", () => {
  it("reports a missing provider with module and contract", () => {
    const authn = mod("authn/multi", ["authn@1"], ["persistence@2"]);
    expect(() => sortModules([authn])).toThrow(
      new KestrelBootError(
        "authn/multi",
        'requires "persistence@2" but no active module provides it',
        "missing-provider",
      ),
    );
  });

  it("names the provided major when a module requires another major of the same contract", () => {
    const store = mod("persistence/a", ["persistence@2"], []);
    const stale = mod("authn/old", ["authn@1"], ["persistence@1"]);
    expect(() => sortModules([store, stale])).toThrow(
      new KestrelBootError(
        "authn/old",
        'requires "persistence@1" but no active module provides it; persistence/a provides "persistence@2", another major of the same contract; change authn/old to use "persistence@2" or install a version of it that does',
        "missing-provider",
      ),
    );
  });

  it("names the provider as the one to update when it provides an older major than a module requires", () => {
    const store = mod("persistence/a", ["persistence@9"], []);
    const ahead = mod("authn/new", ["authn@1"], ["persistence@10"]);
    expect(() => sortModules([store, ahead])).toThrow(
      new KestrelBootError(
        "authn/new",
        'requires "persistence@10" but no active module provides it; persistence/a provides "persistence@9", another major of the same contract; install a version of persistence/a that provides "persistence@10"',
        "missing-provider",
      ),
    );
  });

  it("does not match another contract whose name only starts alike", () => {
    const other = mod("persistence/a", ["persistence-extra@1"], []);
    const stale = mod("authn/old", ["authn@1"], ["persistence@1"]);
    expect(() => sortModules([other, stale])).toThrow(
      new KestrelBootError(
        "authn/old",
        'requires "persistence@1" but no active module provides it',
        "missing-provider",
      ),
    );
  });

  it("names the provided major when a module optionally uses another major of the same contract", () => {
    const store = mod("persistence/a", ["persistence@2"], []);
    const stale = modOpt("authn/old", ["authn@1"], [], ["persistence@1"]);
    expect(() => sortModules([store, stale])).toThrow(
      new KestrelBootError(
        "authn/old",
        'optionally uses "persistence@1" but no active module provides it; persistence/a provides "persistence@2", another major of the same contract; change authn/old to use "persistence@2" or install a version of it that does',
        "missing-provider",
      ),
    );
  });

  it("boots a module that optionally uses two majors of a contract when one is provided", () => {
    const store = mod("persistence/a", ["persistence@2"], []);
    const both = modOpt("authn/both", ["authn@1"], [], ["persistence@1", "persistence@2"]);
    expect(() => sortModules([store, both])).not.toThrow();
  });

  it("boots a module whose optional contract has no provider in any major", () => {
    const lone = modOpt("authn/old", ["authn@1"], [], ["persistence@1"]);
    expect(() => sortModules([lone])).not.toThrow();
  });

  it("reports duplicate providers", () => {
    expect(() =>
      sortModules([mod("persistence/a", ["persistence@2"], []), mod("persistence/b", ["persistence@2"], [])]),
    ).toThrow(/already provided by persistence\/a/);
  });

  it("reports cycles", () => {
    const a = mod("a/x", ["authn@1"], ["authz@1"]);
    const b = mod("b/x", ["authz@1"], ["authn@1"]);
    expect(() => sortModules([a, b])).toThrow(/dependency cycle: a\/x -> b\/x -> a\/x/);
  });

  it("optionally depending on a contract it provides itself is an error", () => {
    const authn = modOpt("authn/multi", ["authn@1"], [], ["authn@1"]);
    expect(() => sortModules([authn])).toThrow(
      new KestrelBootError("authn/multi", 'optional "authn@1" which it provides itself', "provides-itself"),
    );
  });
});
