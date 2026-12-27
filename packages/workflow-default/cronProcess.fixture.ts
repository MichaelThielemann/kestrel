import { writeFileSync, existsSync } from "node:fs";
import { SCHEDULES } from "./impl.ts";
import module from "./module.ts";
import { bootSite, type Tampering } from "./__fixtures__/site.ts";

/** Where a process ends before or after the event of a missed schedule: once it is marked, once its report is claimed, or once its event was delivered. */
export type CronDeath = "marked" | "claimed" | "delivered" | "never";

const [file = "", at = "", death = "never", ready = "", go = ""] = process.argv.slice(2);
const now = Number(at);
Date.now = () => now;
const die = () => process.kill(process.pid, "SIGKILL");

const tampering: Tampering = {
  persistence: (db) => {
    const updateMany = db.updateMany.bind(db);
    db.updateMany = async (collection, filter, patch) => {
      if (
        collection === SCHEDULES &&
        filter.announced === false &&
        death === (patch.announced === true ? "delivered" : "marked")
      )
        die();
      return updateMany(collection, filter, patch);
    };
  },
  events: (events) => {
    const emit = events.emit.bind(events);
    events.emit = async (name, data) => {
      if (death === "claimed" && name === "workflow.missed") die();
      return emit(name, data);
    };
  },
};

const site = await bootSite(module, { file, shared: true, tampering });
if (ready !== "") {
  writeFileSync(ready, "");
  while (!existsSync(go)) await new Promise((resolve) => setTimeout(resolve, 1));
}
const passes = [await site.cron(), await site.cron()];
process.stdout.write(JSON.stringify({ passes, raised: site.missed.map(({ eventId }) => eventId) }));
await site.kestrel.stop();
