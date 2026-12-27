import { bootRedirectSite } from "./__fixtures__/redirectSite.ts";

/**
 * Where the process ends after a page moved: with the move recorded and no request raised, with the request raised
 * and not run, in the refresh before it announces the change, or before it writes the file.
 */
export type RefreshDeath = "recorded" | "requested" | "checked" | "announced";

const BEFORE: Partial<Record<string, string>> = {
  recorded: "redirects.requestRefresh",
  checked: "events.emit:redirects.autoRecorded",
  announced: "redirects.export",
};

const [dir = "", mode = "", death = "", page = ""] = process.argv.slice(2);
const die = () => process.kill(process.pid, "SIGKILL");

const site = await bootRedirectSite({ dir, queued: mode === "queue" });
site.kestrel.observe({
  stepStart: ({ step }) => void (step === BEFORE[death] && die()),
  stepEnd: ({ step }) => void (death === "requested" && step === "redirects.requestRefresh" && die()),
});
await site.run("updatePage", { id: page, payload: { slug: "new" } });
await new Promise((resolve) => setTimeout(resolve, 5000));
await site.kestrel.stop();
