import { describe, expect, it } from "vitest";
import { createSlots, type Slot, type Place } from "./slots.ts";

const quiet = (): void => {};
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function order(places: Record<string, Place>): { granted: string[]; slots: Map<string, Slot | null> } {
  const granted: string[] = [];
  const slots = new Map<string, Slot | null>();
  for (const [name, place] of Object.entries(places)) {
    void place.granted.then((slot) => {
      granted.push(name);
      slots.set(name, slot);
    });
  }
  return { granted, slots };
}

async function drain(seen: ReturnType<typeof order>, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await settle();
    seen.slots.get(seen.granted[i]!)?.release();
  }
}

describe("render slots", () => {
  it.each([1, 2, 5])("are never more than the limit of %i, and every wait gets one", async (limit) => {
    const slots = createSlots(limit, 1000, quiet);
    let active = 0;
    let most = 0;
    const run = async (i: number): Promise<void> => {
      const id = `m${i % 12}`;
      const slot = slots.take(id, i % 3 === 0) ?? (await slots.wait(id, i % 3 === 0).granted);
      active += 1;
      most = Math.max(most, active);
      for (let turn = 0; turn < i % 4; turn += 1) await settle();
      active -= 1;
      slot!.release();
    };
    await Promise.all(Array.from({ length: 60 }, (_, i) => run(i)));
    expect(most).toBe(limit);
    expect(active).toBe(0);
  });

  it("take turns between the requests and the others while both wait, each in the order of arrival", async () => {
    const slots = createSlots(1, 1000, quiet);
    const running = slots.take("running", false)!;
    const seen = order({
      q1: slots.wait("q1", false),
      q2: slots.wait("q2", false),
      q3: slots.wait("q3", false),
      c1: slots.wait("c1", true),
      c2: slots.wait("c2", true),
    });
    running.release();
    await drain(seen, 5);
    expect(seen.granted).toEqual(["c1", "q1", "c2", "q2", "q3"]);
  });

  it.each([
    [true, ["q", "c"]],
    [false, ["c", "q"]],
  ])("count a slot taken without a wait as a turn (by a request: %s)", async (request, expected) => {
    const slots = createSlots(1, 1000, quiet);
    slots.take("before", !request)!.release();
    const running = slots.take("running", request)!;
    const seen = order({ c: slots.wait("c", true), q: slots.wait("q", false) });
    running.release();
    await drain(seen, 2);
    expect(seen.granted).toEqual(expected);
  });

  it("go to a waiting picture that moves to the requests in their turn", async () => {
    const slots = createSlots(1, 1000, quiet);
    const running = slots.take("running", false)!;
    const last = slots.wait("q3", false);
    const places = { q1: slots.wait("q1", false), q2: slots.wait("q2", false), q3: last };
    const seen = order(places);
    last.promote();
    last.promote();
    running.release();
    await drain(seen, 3);
    expect(seen.granted).toEqual(["q3", "q1", "q2"]);
  });

  it("are given to one run of a picture at a time, and its next run holds up no other picture", async () => {
    const slots = createSlots(2, 1000, quiet);
    const first = slots.take("a", false)!;
    expect(slots.take("a", true)).toBeNull();
    const seen = order({ again: slots.wait("a", false), other: slots.wait("b", false) });
    await settle();
    expect(seen.granted).toEqual(["other"]);
    first.release();
    await settle();
    expect(seen.granted).toEqual(["other", "again"]);
  });

  it("are given back once, however often a run releases its slot", async () => {
    const slots = createSlots(1, 1000, quiet);
    const first = slots.take("a", false)!;
    const seen = order({ b: slots.wait("b", false), c: slots.wait("c", false) });
    first.release();
    first.release();
    await settle();
    expect(seen.granted).toEqual(["b"]);
  });

  it("end every wait with nothing once they are stopped, also a later one, and leave a held slot valid", async () => {
    const slots = createSlots(1, 1000, quiet);
    const running = slots.take("a", false)!;
    const waits = [slots.wait("b", true), slots.wait("c", false)];
    slots.stop();
    expect(await Promise.all([...waits, slots.wait("d", true)].map((place) => place.granted))).toEqual([
      null,
      null,
      null,
    ]);
    running.release();
    expect(slots.take("e", true)).toBeNull();
  });

  it("stay taken until abandoned work has settled", async () => {
    const overdue: string[] = [];
    const slots = createSlots(1, 10_000, (id) => overdue.push(id));
    const slot = slots.take("a", false)!;
    let finish = (): void => {};
    slot.abandon(
      new Promise<void>((_resolve, reject) => {
        finish = () => reject(new Error("stopped"));
      }),
    );
    expect(slot.busy()).toBe(true);
    slot.release();
    const seen = order({ b: slots.wait("b", false) });
    await settle();
    expect(seen.granted).toEqual([]);
    finish();
    await settle();
    expect(seen.granted).toEqual(["b"]);
    expect(overdue).toEqual([]);
  });

  it("are given back after the time limit when abandoned work never settles, naming the picture once", async () => {
    const overdue: string[] = [];
    const slots = createSlots(1, 20, (id) => overdue.push(id));
    const slot = slots.take("a", false)!;
    slot.abandon(new Promise(() => {}));
    slot.release();
    expect(overdue).toEqual([]);
    expect(await slots.wait("b", false).granted).not.toBeNull();
    expect(overdue).toEqual(["a"]);
  });

  it("stop counting abandoned work that went past the time limit, so the run goes on and gives its slot back at once", async () => {
    const overdue: string[] = [];
    const slots = createSlots(1, 20, (id) => overdue.push(id));
    const slot = slots.take("a", false)!;
    slot.abandon(new Promise(() => {}));
    await slot.settled();
    expect(slot.busy()).toBe(false);
    slot.release();
    expect(slots.take("b", false)).not.toBeNull();
    expect(overdue).toEqual(["a"]);
  });
});
