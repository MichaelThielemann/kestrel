const ANCHOR_START = /<a\b/g;
const MARKER = /\sdata-kestrel-broken="[^"]*"/;
const ANCHOR_END = "</a>";

/** `html` with each link that `site@1` marked as leading nowhere replaced by its content, so that the public file names no id of what is not published. */
export function withoutBrokenLinks(html: string): string {
  let kept = "";
  let copied = 0;
  for (const { index } of html.matchAll(ANCHOR_START)) {
    if (index < copied) continue;
    const content = html.indexOf(">", index) + 1;
    if (content === 0) break;
    if (!MARKER.test(html.slice(index, content))) continue;
    const end = html.indexOf(ANCHOR_END, content);
    if (end === -1) break;
    kept += html.slice(copied, index) + html.slice(content, end);
    copied = end + ANCHOR_END.length;
  }
  return kept + html.slice(copied);
}
