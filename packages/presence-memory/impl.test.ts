import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPresenceMemory } from "./impl.ts";

const config = { ttlSeconds: 90, maxEntries: 100 };

describe("presence/memory table", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lists the others present on a record and never the caller", () => {
    const presence = createPresenceMemory(config);
    expect(presence.touch("page-1", "u1", "Ada")).toEqual([]);
    expect(presence.touch("page-1", "u2", "Grace")).toEqual(["Ada"]);
    expect(presence.touch("page-1", "u1", "Ada")).toEqual(["Grace"]);
    expect(presence.touch("page-1", "u3", "Alan")).toEqual(["Ada", "Grace"]);
  });

  it("keeps two identities with the same name apart", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Sam");
    presence.touch("page-1", "u2", "Sam");
    expect(presence.touch("page-1", "u3", "Kim")).toEqual(["Sam", "Sam"]);
  });

  it("keeps the records apart", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Ada");
    presence.touch("page-2", "u2", "Grace");
    expect(presence.touch("page-1", "u3", "Alan")).toEqual(["Ada"]);
    expect(presence.touch("page-2", "u3", "Alan")).toEqual(["Grace"]);
    expect(presence.touch("page-3", "u3", "Alan")).toEqual([]);
  });

  it("ends an entry 90 seconds after its last touch", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Ada");
    vi.advanceTimersByTime(89_999);
    expect(presence.touch("page-1", "u2", "Grace")).toEqual(["Ada"]);
    vi.advanceTimersByTime(1);
    expect(presence.touch("page-1", "u2", "Grace")).toEqual([]);
  });

  it("counts the 90 seconds on a monotonic clock, whatever the wall clock does", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Ada");
    vi.setSystemTime(new Date("2029-12-31T23:00:00Z"));
    vi.advanceTimersByTime(90_000);
    expect(presence.touch("page-1", "u2", "Grace")).toEqual([]);
    vi.setSystemTime(new Date("2030-01-01T05:00:00Z"));
    expect(presence.touch("page-1", "u3", "Alan")).toEqual(["Grace"]);
  });

  it("restarts the 90 seconds with every touch", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Ada");
    vi.advanceTimersByTime(60_000);
    presence.touch("page-1", "u1", "Ada");
    vi.advanceTimersByTime(60_000);
    expect(presence.touch("page-1", "u2", "Grace")).toEqual(["Ada"]);
  });

  it("drops expired entries of every record at the next touch", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Ada");
    presence.touch("page-2", "u2", "Grace");
    vi.advanceTimersByTime(90_000);
    presence.touch("page-3", "u3", "Alan");
    expect(presence.size()).toBe(1);
  });

  it("removes the caller's entry at once on leave and leaves the others", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Ada");
    presence.touch("page-1", "u2", "Grace");
    presence.touch("page-2", "u1", "Ada");
    expect(presence.leave("page-1", "u1")).toBe(true);
    expect(presence.leave("page-1", "u1")).toBe(false);
    expect(presence.touch("page-1", "u3", "Alan")).toEqual(["Grace"]);
    expect(presence.touch("page-2", "u3", "Alan")).toEqual(["Ada"]);
  });

  it("removes every entry of the caller on leaveAll", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Ada");
    presence.touch("page-2", "u1", "Ada");
    presence.touch("page-2", "u2", "Grace");
    expect(presence.leaveAll("u1")).toBe(2);
    expect(presence.touch("page-1", "u3", "Alan")).toEqual([]);
    expect(presence.touch("page-2", "u3", "Alan")).toEqual(["Grace"]);
  });

  it("holds at most maxEntries and pushes out the entries touched longest ago", () => {
    const presence = createPresenceMemory({ ttlSeconds: 90, maxEntries: 3 });
    presence.touch("page-1", "u1", "Ada");
    vi.advanceTimersByTime(1000);
    presence.touch("page-1", "u2", "Grace");
    vi.advanceTimersByTime(1000);
    presence.touch("page-1", "u3", "Alan");
    vi.advanceTimersByTime(1000);
    presence.touch("page-1", "u1", "Ada");
    expect(presence.touch("page-2", "u4", "Linus")).toEqual([]);
    expect(presence.size()).toBe(3);
    expect(presence.touch("page-1", "u4", "Linus")).toEqual(["Ada"]);
    expect(presence.size()).toBe(3);
  });

  it("drops expired entries before it pushes out a live one", () => {
    const presence = createPresenceMemory({ ttlSeconds: 90, maxEntries: 2 });
    presence.touch("page-1", "u1", "Ada");
    vi.advanceTimersByTime(60_000);
    presence.touch("page-1", "u2", "Grace");
    vi.advanceTimersByTime(30_000);
    expect(presence.touch("page-1", "u3", "Alan")).toEqual(["Grace"]);
    expect(presence.size()).toBe(2);
  });

  it("forgets everything on clear", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Ada");
    presence.clear();
    expect(presence.size()).toBe(0);
    expect(presence.touch("page-1", "u2", "Grace")).toEqual([]);
  });

  it("peeks at the others present on a record without marking the caller", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Ada");
    presence.touch("page-1", "u2", "Grace");
    expect(presence.peek("page-1", "u1")).toEqual(["Grace"]);
    expect(presence.peek("page-1", "u3")).toEqual(["Ada", "Grace"]);
    expect(presence.peek("page-2", "u3")).toEqual([]);
    expect(presence.size()).toBe(2);
    expect(presence.touch("page-1", "u1", "Ada")).toEqual(["Grace"]);
  });

  it("peeks past an expired entry and extends none", () => {
    const presence = createPresenceMemory(config);
    presence.touch("page-1", "u1", "Ada");
    vi.advanceTimersByTime(89_999);
    expect(presence.peek("page-1", "u1")).toEqual([]);
    expect(presence.peek("page-1", "u2")).toEqual(["Ada"]);
    vi.advanceTimersByTime(1);
    expect(presence.peek("page-1", "u2")).toEqual([]);
  });

  it("keeps the order of eviction when a record is peeked at", () => {
    const presence = createPresenceMemory({ ttlSeconds: 90, maxEntries: 2 });
    presence.touch("page-1", "u1", "Ada");
    presence.touch("page-2", "u2", "Grace");
    presence.peek("page-1", "u1");
    presence.peek("page-1", "u3");
    presence.touch("page-3", "u3", "Alan");
    expect(presence.peek("page-1", "u4")).toEqual([]);
    expect(presence.peek("page-2", "u4")).toEqual(["Grace"]);
  });
});
