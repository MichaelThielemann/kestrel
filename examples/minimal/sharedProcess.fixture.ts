import { bootMovedSite } from "./__fixtures__/movedSite.ts";

const [dir = "", mode = ""] = process.argv.slice(2);
const site = await bootMovedSite({ dir, queued: mode === "queue", shared: true });
type Request = { id: number; pipeline: string; input: { id?: string; payload?: Record<string, unknown> } } | "stop";

const handle = async (message: Request): Promise<void> => {
  if (message === "stop") {
    await site.kestrel.stop();
    process.disconnect();
    return;
  }
  const { status, error } = await site.attempt(message.pipeline, message.input);
  process.send?.({ id: message.id, status, error });
};
process.on("message", (message: Request) => void handle(message));
process.send?.("ready");
