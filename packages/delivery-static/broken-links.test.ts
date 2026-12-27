import { describe, expect, it } from "vitest";
import { withoutBrokenLinks } from "./broken-links.ts";

describe("withoutBrokenLinks", () => {
  it.each([
    [
      "a marked link",
      '<p>See <a href="#" data-kestrel-broken="pages:p1">the <b>plan</b></a>.</p>',
      "<p>See the <b>plan</b>.</p>",
    ],
    [
      "two beside a link that leads somewhere",
      '<a data-kestrel-broken="pages:p1">1</a><a href="/b">2</a><a class="x" data-kestrel-broken="pages:p2" title="y">3</a>',
      '1<a href="/b">2</a>3',
    ],
    [
      "another element with the marker",
      '<abbr data-kestrel-broken="x">y</abbr>',
      '<abbr data-kestrel-broken="x">y</abbr>',
    ],
    ["a link that is not closed", '<a data-kestrel-broken="x">open', '<a data-kestrel-broken="x">open'],
  ])("takes the element of %s and keeps its content", (_case, html, expected) => {
    expect(withoutBrokenLinks(html)).toBe(expected);
  });

  it("reads 1 MiB of unclosed links in the time its length takes", () => {
    const html = '<a data-kestrel-broken="">'.repeat(40_000);
    const before = process.cpuUsage();
    expect(withoutBrokenLinks(html)).toBe(html);
    expect(process.cpuUsage(before).user / 1000).toBeLessThan(1000);
  });
});
