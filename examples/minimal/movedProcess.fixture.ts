import { bootMovedSite, staticAnswer } from "./__fixtures__/movedSite.ts";

const [dir = "", mode = "", page = "", slug = "", at = ""] = process.argv.slice(2);
const LONGER_THAN_THE_PROCESS_MS = 60_000;
const kill = () => process.kill(process.pid, "SIGKILL");

const site = await bootMovedSite({
  dir,
  queued: mode === "queue",
  onRender: (path) =>
    void ((at === "render" && path === `/${slug}`) || (at === "linking" && path === "/linking") ? kill() : undefined),
  ...(at === "delivered" ? { delayMs: LONGER_THAN_THE_PROCESS_MS } : {}),
});
await site.run("updatePage", { id: page, payload: { slug } });
const isMoved = () => staticAnswer(dir, `/${slug}`).status === 200 && staticAnswer(dir, "/old").status === 404;
for (let i = 0; i < 100; i++) {
  if (at === "delivered" && isMoved()) kill();
  await new Promise((resolve) => setTimeout(resolve, 50));
}
await site.kestrel.stop();
