import { bootMovedSite } from "./__fixtures__/movedSite.ts";

const [dir = "", mode = "", page = "", slug = ""] = process.argv.slice(2);

const site = await bootMovedSite({ dir, queued: mode === "queue", onRender: (path) => void (path === `/${slug}` && process.kill(process.pid, "SIGKILL")) });
await site.run("updatePage", { id: page, payload: { slug } });
await new Promise((resolve) => setTimeout(resolve, 5000));
await site.kestrel.stop();
