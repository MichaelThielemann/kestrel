import { afterEach, describe, expect, it } from "vitest";
import { bootSite, stopSites, type Site } from "./__fixtures__/site.ts";
import { provesObjectBinding } from "../../scripts/objectBinding.globalSetup.ts";

afterEach(stopSites);

const statuses = (site: Site, pages: ReadonlyArray<{ id: string }>): Promise<unknown[]> =>
  Promise.all(pages.map(async ({ id }) => (await site.page(id))?.status));

describe.each(["direct", "queue"] as const)("the account behind a bulk job with events-%s", (delivery) => {
  it("acts with the rights it has when an entry runs: a right withdrawn meanwhile stops the job, and the rest stays as it was", async () => {
    const site = await bootSite({ delivery, bulk: { raiseAhead: 1 } });
    const ada = await site.addUser("ada", ["editor"]);
    const pages = await site.addPages(["One", "Two", "Three"]);
    site.hooks.after = async (entry) => {
      if (entry === pages[0]?.id)
        await site.answered("updateUser", "owner", { params: { id: ada }, body: { roles: ["reader"] } });
    };
    const { id } = await site.start("startPublishPages", "ada", pages);
    const job = await site.until("ada", id, "stopped");
    expect(job).toMatchObject({
      done: 1,
      failed: 0,
      open: 2,
      left: { items: [pages[1]?.id, pages[2]?.id], total: 2 },
      expiresAt: expect.any(Number) as unknown,
    });
    expect(job.stop).toEqual({
      code: "right-withdrawn",
      message: expect.stringContaining("pages.publish") as unknown,
      fix: "give the account the right again, then continue the job",
    });
    expect(await statuses(site, pages)).toEqual(["published", "draft", "draft"]);
    const finished = () => site.delivered.filter(({ name }) => name === "bulk.finished").map(({ data }) => data);
    await expect.poll(finished).toMatchObject([{ jobId: id, userId: ada, state: "stopped", failed: 0 }]);
    await site.answered("updateUser", "owner", { params: { id: ada }, body: { roles: ["editor"] } });
    const again = await site.answered("retryBulkJob", "ada", { params: { id } });
    expect(again).toMatchObject({ state: "running" });
    expect(again).not.toHaveProperty("stop");
    expect(await site.until("ada", id, "finished")).toMatchObject({ done: 3, open: 0 });
  });

  it("stops the job once it is deactivated and lets it go on after it is active again", async () => {
    const site = await bootSite({ delivery, bulk: { raiseAhead: 1 } });
    const ada = await site.addUser("ada", ["editor"]);
    const pages = await site.addPages(["One", "Two"]);
    site.hooks.after = async (entry) => {
      if (entry === pages[0]?.id) await site.answered("deactivateUser", "owner", { params: { id: ada } });
    };
    const { id } = await site.start("startPublishPages", "ada", pages);
    await expect.poll(async () => (await site.jobRows())[0]?.phase).toBe("stopped");
    await site.answered("activateUser", "owner", { params: { id: ada } });
    const job = await site.job("ada", id);
    expect(job).toMatchObject({ state: "stopped", stop: { code: "account-blocked" }, done: 1, failed: 0, open: 1 });
    expect((await site.entryRows(id)).map((entry) => [entry.state, entry.attempts])).toEqual([
      ["done", 1],
      ["pending", 0],
    ]);
    await site.answered("retryBulkJob", "ada", { params: { id } });
    expect(await site.until("ada", id, "finished")).toMatchObject({ done: 2 });
  });

  it("takes its jobs along when it is deleted, also one under way", async () => {
    const site = await bootSite({ delivery, bulk: { raiseAhead: 1 } });
    const ada = await site.addUser("ada", ["editor"]);
    const pages = await site.addPages(["One", "Two", "Three"]);
    site.hooks.after = async (entry) => {
      if (entry === pages[0]?.id) await site.answered("deleteUser", "owner", { params: { id: ada } });
    };
    const kept = await site.start("startPublishPages", "owner", await site.addPages(["Kept"]));
    const { id } = await site.start("startPublishPages", "ada", pages);
    await expect.poll(async () => (await site.jobRows()).map((job) => job.id)).toEqual([kept.id]);
    await site.until("owner", kept.id, "finished");
    expect(await site.entryRows(id)).toEqual([]);
    expect(await statuses(site, pages)).toEqual(["published", "draft", "draft"]);
  });
});

describe("a bulk job of another user", () => {
  it("does not exist for anyone else, an administrator included, and stays as it was", async () => {
    const site = await bootSite();
    await site.addUser("ada", ["editor"]);
    const { id } = await site.start("startPublishPages", "ada", await site.addPages(["One"]));
    const before = await site.until("ada", id, "finished");
    const unknown = await site.run("bulkJob", "owner", { params: { id: "unknown" } });
    for (const pipeline of ["bulkJob", "cancelBulkJob", "retryBulkJob", "removeBulkJob"]) {
      const refused = await site.run(pipeline, "owner", { params: { id } });
      expect(refused).toMatchObject({ status: 404, code: "NOT_FOUND" });
      expect(refused.error).toBe(unknown.error?.replace("unknown", id));
    }
    expect(await site.answered("bulkJobs", "owner")).toEqual({ items: [], total: 0 });
    expect(await site.job("ada", id)).toEqual(before);
    provesObjectBinding("bulk/default", "job");
  });

  it("is listed for its own user, the newest first, a page at a time", async () => {
    const site = await bootSite();
    const jobs = [];
    for (const title of ["One", "Two", "Three"]) {
      jobs.push(await site.start("startPublishPages", "owner", await site.addPages([title])));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const ids = async (query: Record<string, string>) =>
      (await site.answered<{ items: Array<{ id: string }> }>("bulkJobs", "owner", { query })).items.map(
        (job) => job.id,
      );
    expect(await ids({})).toEqual([jobs[2]?.id, jobs[1]?.id, jobs[0]?.id]);
    expect(await ids({ limit: "1", offset: "1" })).toEqual([jobs[1]?.id]);
    expect(await site.answered("bulkJobs", "owner", { query: { limit: "1" } })).toMatchObject({ total: 3 });
    expect(await site.run("bulkJobs", "owner", { query: { limit: "0" } })).toMatchObject({ status: 400 });
  });

  it("answers no time of its start, of its end or of an entry, only when it is removed", async () => {
    const site = await bootSite();
    const pages = await site.addPages(["One", "Two"]);
    await site.answered("publishPage", "owner", { params: { id: pages[0]?.id ?? "" } });
    const started = await site.start("startPublishPages", "owner", pages);
    const job = await site.until("owner", started.id, "finished");
    const numbers = (value: unknown, path = ""): string[] => {
      if (typeof value === "object" && value !== null)
        return Object.entries(value).flatMap(([key, member]) => numbers(member, `${path}.${key}`));
      return typeof value === "number" && value > 1_000_000 ? [path] : [];
    };
    expect(job.failed).toBe(1);
    expect(numbers(started)).toEqual([]);
    expect(numbers(job).filter((path) => !path.startsWith(".failures.items.0.details."))).toEqual([".expiresAt"]);
    expect(numbers(await site.answered("bulkJobs", "owner"))).toEqual([".items.0.expiresAt"]);
    for (const entry of await site.entryRows(started.id))
      expect(numbers({ ...entry, version: null, failure: null })).toEqual([]);
  });
});
