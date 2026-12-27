import { describe, expect, it } from "vitest";
import type { Manifest } from "@michaelthielemann/kestrel";
import { boundaryCast } from "@michaelthielemann/kestrel/cast";
import type { StepDescription } from "@michaelthielemann/kestrel/defineModule";
import { bootProblems, reassignsExisting, unevenComments, wiredByHalves } from "./checks.ts";
import type { ExpandedWorkflow } from "./definitions.ts";

const WORKFLOWS = boundaryCast<Record<string, ExpandedWorkflow>>(
  { pages: { definition: { transitions: {} } } },
  "host",
);

function manifestWith(description: StepDescription): Manifest {
  return boundaryCast<Manifest>(
    {
      modules: [{ name: "content/custom", provides: ["content@1"] }],
      triggers: { http: [] },
      pipelines: [
        {
          name: "savePage",
          steps: [{ spec: "content.save:pages", name: "content.save", module: "content/custom", description }],
        },
      ],
    },
    "host",
  );
}

const STORES = {
  summary: "Store a page",
  reads: [],
  writes: ["result"],
  input: { type: "object" },
} satisfies StepDescription;

describe("workflow/default write detection", () => {
  it("takes a step that declares effect write and stores a document as a write of the collection", () => {
    expect(bootProblems(manifestWith({ ...STORES, effect: "write" }), WORKFLOWS, true)).toEqual([
      expect.stringContaining('writes "pages" with content.save:pages without workflow.guard:pages before it'),
    ]);
  });

  it("takes a step that declares storesDocument false as no write, whatever else its description says", () => {
    expect(
      bootProblems(
        manifestWith({ ...STORES, effect: "write", errors: { 409: "stale" }, storesDocument: false }),
        WORKFLOWS,
        true,
      ),
    ).toEqual([]);
  });

  it("takes a step that declares effect read or none as no write, whatever else its description says", () => {
    expect(bootProblems(manifestWith({ ...STORES, effect: "read" }), WORKFLOWS, true)).toEqual([]);
    expect(
      bootProblems(manifestWith({ ...STORES, effect: "none", errors: { 409: "taken" } }), WORKFLOWS, true),
    ).toEqual([]);
  });

  it("derives a write from the description of a step that declares no effect", () => {
    expect(bootProblems(manifestWith(STORES), WORKFLOWS, true)).toHaveLength(1);
    expect(
      bootProblems(
        manifestWith({ summary: "Refusable write", reads: [], writes: ["result"], errors: { 409: "stale" } }),
        WORKFLOWS,
        true,
      ),
    ).toHaveLength(1);
    expect(
      bootProblems(manifestWith({ summary: "Read a page", reads: [], writes: ["result"] }), WORKFLOWS, true),
    ).toEqual([]);
  });

  it("keeps a delete, which declares effect write but stores no document, outside the guard check", () => {
    expect(
      bootProblems(
        manifestWith({
          effect: "write",
          summary: "Delete a page",
          reads: ["params.id"],
          writes: ["result"],
          errors: { 400: "missing id" },
        }),
        WORKFLOWS,
        true,
      ),
    ).toEqual([]);
  });
});

describe("workflow/default transitions and the user who runs them", () => {
  const PUBLISH = boundaryCast<Record<string, ExpandedWorkflow>>(
    { pages: { definition: { transitions: { publish: { permission: "pages.publish" } } } } },
    "host",
  );
  const behind = (identifies: string, triggers: { http?: boolean; event?: boolean }): string[] => {
    const specs = [identifies, "authz.require:pages.publish", "workflow.apply:pages?transition=publish"];
    const steps = specs.map((spec) => ({
      spec,
      name: spec.split(":")[0],
      module: "test/steps",
      atomic: spec.startsWith("workflow.") ? 1 : undefined,
      description: { effect: "read", summary: spec, reads: [], writes: [] },
    }));
    const started = {
      http: triggers.http === true ? [{ pipeline: "publishPage" }] : [],
      events: triggers.event === true ? [{ event: "page.due", pipeline: "publishPage" }] : [],
      crons: [],
    };
    return bootProblems(
      boundaryCast<Manifest>({ modules: [], triggers: started, pipelines: [{ name: "publishPage", steps }] }, "host"),
      PUBLISH,
      true,
    );
  };
  const without = (step: string): string[] => [
    `workflow/default: pipeline "publishPage" runs workflow.apply:pages?transition=publish without ${step} before it`,
  ];

  it("takes the step that refuses a request without a caller, or a run an event starts without the user it acts for", () => {
    expect(behind("authn.requireUser", { http: true })).toEqual([]);
    expect(behind("authn.identifyActor", { event: true })).toEqual([]);
    expect(behind("authn.requireUser", { event: true })).toEqual([]);
    expect(behind("authn.requireUser", {})).toEqual([]);
  });

  it("asks for the caller of a request behind a route, where the step for event runs refuses every request", () => {
    expect(behind("authn.identifyActor", { http: true })).toEqual(without("authn.requireUser"));
    expect(behind("authn.identifyActor", { http: true, event: true })).toEqual(without("authn.requireUser"));
  });

  it("names the step that fits the trigger when a run without a user would pass", () => {
    expect(behind("authn.loadIdentity", { http: true })).toEqual(without("authn.requireUser"));
    expect(behind("authn.loadIdentity", { event: true })).toEqual(without("authn.identifyActor"));
    expect(behind("authn.loadIdentity", {})).toEqual(without("authn.requireUser"));
  });
});

describe("workflow/default restore from the trash", () => {
  const CREATES = {
    effect: "write",
    summary: "Create a page under a given id",
    reads: ["params.id", "body"],
    writes: ["result"],
    input: { type: "object" },
  } satisfies StepDescription;

  function restoreManifest(steps: readonly string[]): Manifest {
    return boundaryCast<Manifest>(
      {
        modules: [{ name: "content/custom", provides: ["content@1"] }],
        triggers: { http: [] },
        pipelines: [
          {
            name: "restorePageFromTrash",
            steps: steps.map((spec) => ({
              spec,
              name: spec.split(":")[0],
              module: "content/custom",
              atomic: 1,
              description: spec.startsWith("content.createWithId")
                ? CREATES
                : { effect: "read", summary: "Read", reads: [], writes: [] },
            })),
          },
        ],
      },
      "host",
    );
  }

  it("names a restore that writes the page with createWithId and has no guard before it", () => {
    expect(
      bootProblems(
        restoreManifest(["content.loadTrash:pages", "content.createWithId:pages", "content.dropTrash:pages"]),
        WORKFLOWS,
        true,
      ),
    ).toEqual([
      expect.stringContaining(
        'writes "pages" with content.createWithId:pages without workflow.guard:pages before it in the same atomic group',
      ),
    ]);
  });

  it("accepts the same restore once workflow.guard sits before the write in its atomic group", () => {
    expect(
      bootProblems(
        restoreManifest([
          "content.loadTrash:pages",
          "workflow.guard:pages",
          "content.createWithId:pages",
          "content.dropTrash:pages",
        ]),
        WORKFLOWS,
        true,
      ),
    ).toEqual([]);
  });
});

describe("workflow/default reports of missed schedules", () => {
  function reporting(spec: string, http: boolean): Manifest {
    return boundaryCast<Manifest>(
      {
        modules: [],
        triggers: { http: http ? [{ method: "POST", path: "/cron", pipeline: "report" }] : [] },
        pipelines: [
          {
            name: "report",
            steps: [
              {
                spec,
                name: spec.split(":")[0],
                module: "workflow/default",
                description: { effect: "read", summary: "Report", reads: [], writes: [] },
              },
            ],
          },
        ],
      },
      "host",
    );
  }

  it("names a cron pipeline that raises them without a provider of events@1", () => {
    expect(bootProblems(reporting("workflow.emitMissed", false), WORKFLOWS, false)).toEqual([
      'workflow/default: pipeline "report" runs workflow.emitMissed, which raises workflow.missed through events@1, and no module provides it',
    ]);
    expect(bootProblems(reporting("workflow.emitMissed", false), WORKFLOWS, true)).toEqual([]);
  });

  it("names an HTTP trigger on a pipeline that raises or loads them", () => {
    for (const spec of ["workflow.emitMissed", "workflow.loadMissed:pages"]) {
      expect(bootProblems(reporting(spec, true), WORKFLOWS, true)).toEqual([
        `workflow/default: pipeline "report" runs ${spec} and has an HTTP trigger; it may run only from a cron or an event`,
      ]);
      expect(bootProblems(reporting(spec, false), WORKFLOWS, true)).toEqual([]);
    }
  });
});

describe("workflow/default schedules wired by halves", () => {
  const wired = (pipelines: Record<string, string[]>, triggers: Array<[event: string, pipeline: string]>): Manifest =>
    boundaryCast<Manifest>(
      {
        triggers: { events: triggers.map(([event, pipeline]) => ({ event, pipeline })) },
        pipelines: Object.entries(pipelines).map(([name, specs]) => ({
          name,
          steps: specs.map((spec) => ({ spec, name: spec.split(":")[0] })),
        })),
      },
      "host",
    );
  const PAGES = {
    cron: ["workflow.emitDue", "workflow.emitMissed"],
    planPage: ["authn.requireUser", "workflow.schedule:pages?transition=publish"],
    runPages: ["workflow.applyScheduled:pages", "events.emit:page.updated"],
    notifyPages: ["workflow.loadMissed:pages"],
  };
  const ON_PAGES: Array<[string, string]> = [
    ["workflow.due", "runPages"],
    ["workflow.missed", "notifyPages"],
  ];
  const NEWS = {
    planNews: ["workflow.schedule:news?transition=publish", "workflow.unschedule:news?transition=publish"],
  };

  it("warns of a raised event no trigger listens to, and leaves room for a module that subscribes itself", () => {
    expect(wiredByHalves(wired(PAGES, []))).toEqual([
      {
        check: "schedule-event-without-trigger",
        pipeline: "cron",
        message:
          'pipeline "cron" runs workflow.emitDue, but no trigger listens to workflow.due, so no pipeline runs a planned transition; only a module that subscribes with events.on hears the event',
        hint: "add a trigger on workflow.due to a pipeline that runs workflow.applyScheduled:<collection>",
      },
      {
        check: "schedule-event-without-trigger",
        pipeline: "cron",
        message:
          'pipeline "cron" runs workflow.emitMissed, but no trigger listens to workflow.missed, so only a module that subscribes with events.on hears of a missed schedule, and it counts as reported',
        hint: "add a trigger on workflow.missed to a pipeline that runs workflow.loadMissed:<collection>, or remove workflow.emitMissed if no module subscribes",
      },
    ]);
  });

  it("warns of each collection a pipeline plans for that no trigger takes the event of", () => {
    expect(wiredByHalves(wired({ ...PAGES, ...NEWS, notifyNews: ["workflow.loadMissed:news"] }, ON_PAGES))).toEqual([
      {
        check: "schedule-event-without-trigger",
        pipeline: "cron",
        message:
          'pipeline "cron" runs workflow.emitDue, but no trigger on workflow.due runs workflow.applyScheduled:news, so no pipeline runs a planned transition of "news"; only a module that subscribes with events.on hears the event',
        hint: "add a trigger on workflow.due to a pipeline that runs workflow.applyScheduled:news",
      },
      {
        check: "schedule-event-without-trigger",
        pipeline: "cron",
        message:
          'pipeline "cron" runs workflow.emitMissed, but no trigger on workflow.missed runs workflow.loadMissed:news, so only a module that subscribes with events.on hears of a missed schedule of "news", and it counts as reported',
        hint: "add a trigger on workflow.missed to a pipeline that runs workflow.loadMissed:news",
      },
    ]);
  });

  it("is silent about collections when a triggered pipeline takes the event with a step of its own", () => {
    expect(
      wiredByHalves(
        wired({ ...PAGES, ...NEWS, runAll: ["site.runPlanned"], notifyAll: ["site.tellPlanner"] }, [
          ...ON_PAGES,
          ["workflow.due", "runAll"],
          ["workflow.missed", "notifyAll"],
        ]),
      ),
    ).toEqual([]);
  });

  it("warns of a pipeline that waits for an event no pipeline raises", () => {
    expect(wiredByHalves(wired({ ...PAGES, cron: ["workflow.emitDue"] }, ON_PAGES))).toEqual([
      {
        check: "missed-schedules-not-reported",
        pipeline: "notifyPages",
        message:
          'pipeline "notifyPages" runs workflow.loadMissed:pages, but no pipeline runs workflow.emitMissed, so no missed schedule reaches it',
        hint: "add workflow.emitMissed behind workflow.emitDue in the cron pipeline",
      },
    ]);
  });

  it("is silent for complete wiring and for a site that reports nothing", () => {
    expect(wiredByHalves(wired(PAGES, ON_PAGES))).toEqual([]);
    expect(
      wiredByHalves(wired({ ...PAGES, cron: ["workflow.emitDue"], notifyPages: [] }, [["workflow.due", "runPages"]])),
    ).toEqual([]);
    expect(wiredByHalves(wired({}, []))).toEqual([]);
  });
});

describe("workflow/default transitions that disagree on a comment", () => {
  const COMMENTS = boundaryCast<Record<string, ExpandedWorkflow>>(
    {
      news: {
        definition: {
          transitions: Object.fromEntries(
            (["required", "optional", "none"] as const).map((comment) => [
              comment,
              { permission: "news.publish", comment },
            ]),
          ),
        },
      },
    },
    "host",
  );
  const running = (...specs: string[]): Manifest =>
    boundaryCast<Manifest>(
      {
        modules: [],
        triggers: { http: [{ pipeline: "publishNews" }], events: [], crons: [] },
        pipelines: [
          {
            name: "publishNews",
            steps: ["authn.requireUser", "authz.require:news.publish", ...specs].map((spec, index) => ({
              spec,
              name: spec.split(":")[0],
              module: "test/steps",
              atomic: spec.startsWith("workflow.") ? index : undefined,
              description: { effect: "read", summary: spec, reads: [], writes: spec === "test.fill" ? ["body"] : [] },
            })),
          },
        ],
      },
      "host",
    );
  const run = (transition: string): string => `workflow.apply:news?transition=${transition}`;

  it("names a pipeline no request can satisfy, since one transition needs a comment and another takes none", () => {
    const problem = `workflow/default: pipeline "publishNews" runs ${run("required")}, which needs a comment, and ${run("none")}, which takes none, on the same body, so it refuses every request; set comment to "optional" for "none" in the workflow of "news"`;
    expect(bootProblems(running(run("required"), run("none")), COMMENTS, true)).toEqual([problem]);
    expect(bootProblems(running(run("none"), run("required")), COMMENTS, true)).toEqual([problem]);
    expect(unevenComments(running(run("required"), run("none")), COMMENTS)).toEqual([]);
  });

  it("warns of a pipeline that refuses a comment one of its transitions takes", () => {
    expect(bootProblems(running(run("optional"), run("none")), COMMENTS, true)).toEqual([]);
    expect(unevenComments(running(run("optional"), run("none")), COMMENTS)).toEqual([
      {
        check: "comment-taken-by-some",
        pipeline: "publishNews",
        message: `pipeline "publishNews" runs ${run("optional")}, which takes a comment, and ${run("none")}, which takes none, on the same body, so it refuses every request with a comment`,
        hint: 'set comment to "optional" for "none" in the workflow of "news"',
      },
    ]);
  });

  it("is silent where the transitions agree, or where a step between them puts another body in place", () => {
    for (const specs of [
      [run("required"), run("optional")],
      [run("none"), run("none")],
      [run("none")],
      [run("required"), "test.fill", run("none")],
      [run("optional"), "test.fill", run("none")],
    ]) {
      expect(bootProblems(running(...specs), COMMENTS, true)).toEqual([]);
      expect(unevenComments(running(...specs), COMMENTS)).toEqual([]);
    }
  });
});

describe("workflow/default pipelines that replace an account in the history", () => {
  const retry = (...steps: string[]): Manifest =>
    boundaryCast<Manifest>(
      {
        triggers: {
          http: [{ method: "POST", path: "/retry", pipeline: "retry" }],
          events: [{ event: "user.deleted", pipeline: "onDeleted" }],
        },
        pipelines: [
          ["retry", steps],
          ["onDeleted", ["authn.verifyUser:reassignTo", "workflow.reassignActor"]],
        ].map(([name, specs]) => ({
          name,
          steps: [...(specs ?? [])].map((spec) => ({ spec, name: spec.split(":")[0] })),
        })),
      },
      "host",
    );

  it("are named when a request starts them while the account may still exist", () => {
    expect(
      reassignsExisting(retry("authn.requireUser", "authn.verifyUser:reassignTo", "workflow.reassignActor")),
    ).toMatchObject([
      {
        check: "reassigns-existing-account",
        pipeline: "retry",
        hint: "run authn.requireAbsentUser before workflow.reassignActor",
      },
    ]);
    expect(
      reassignsExisting(
        retry("authn.requireUser", "authn.requireAbsentUser", "authn.verifyUser:reassignTo", "workflow.reassignActor"),
      ),
    ).toEqual([]);
    expect(reassignsExisting(retry("authn.requireUser"))).toEqual([]);
  });
});
