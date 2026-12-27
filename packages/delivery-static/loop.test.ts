import { silentLogger } from "@michaelthielemann/kestrel/logger";
import { describe, expect, it } from "vitest";
import { createBackgroundLoop } from "./loop.ts";

describe("the background loop", () => {
  it("sleeps through a time longer than a timer holds", async () => {
    let passes = 0;
    const loop = createBackgroundLoop(
      async () => {
        passes += 1;
        return { busy: false, sleepMs: 30 * 24 * 60 * 60 * 1000 };
      },
      silentLogger,
      "test",
    );
    loop.wake();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await loop.stop();
    expect(passes).toBe(1);
  });
});
