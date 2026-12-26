# sanitize/svg
Sanitizes uploaded SVG files against an allowlist of shape/text/gradient/filter tags and
presentation, filter primitive and marker attributes (`stdDeviation`, `in`, `result`, `markerWidth`, `refX`, …). Config: `maxBytes` (default 2 MiB). Step `sanitize.svg` before
`media.upload`: rejects an oversize file with `PAYLOAD_TOO_LARGE` (413) and invalid markup with
`VALIDATION` (400), replaces the file's bytes with the cleaned SVG (`image/svg+xml`); non-SVG
files pass through untouched. A file counts as SVG when it is declared `image/svg+xml` or when it is
declared as another image type (or PDF) and its bytes are SVG markup (`verifiedMediaType`). Removed:
`<script>`, `<style>`, `<foreignObject>` with its text, `<image>`, `on*` handlers, `animate*`/`set`, and any
`href`/`xlink:href` that is not an internal `#...` reference, and any attribute holding a `url(...)`
that does not point to a `#fragment` of the same file (`fill="url(http://…)"` goes, `fill="url(#g)"`
stays). The same goes for an attribute other than `font-family` that quotes a string outside a `url(#…)`, calls an
image function (`image-set()`, `-webkit-image-set()`, `cross-fade()`, `element()`, `image()`, `src()`) or uses a CSS
escape: `mask="image-set('http://…' 1x)"` goes. The text of a CDATA section (`<![CDATA[A > B]]>`) is kept, written as
`A &gt; B`. Serve a sanitized SVG with `Content-Security-Policy: default-src 'none'; sandbox`, as the
Node origin does, so that nothing in the file can load a resource. Inline delivery of sanitized SVGs
still needs `image/svg+xml` in core's `http.inlineTypes` – and the other way round: that entry
without this module (or another one registering `sanitize.svg`) fails the boot. `media-default`
publishes an SVG as `image/svg+xml` only when this step ran before `media.upload` in the same
pipeline, with no step in between that declares a write to `files`.

**Styles become presentation attributes.** Before the allowlist applies, the declarations of each element's
`style` attribute and of the `<style>` rules that match its `class` are set as attributes of the element, so the
usual export of drawing programs keeps its colours: Illustrator writes `<style>.cls-1{fill:#0a5}</style>` and
`class="cls-1"`, Inkscape writes `style="fill:#0a5;stroke:#333"`, and both come out as `fill="#0a5"` (and
`stroke="#333"`). A declaration overrides the element's own attribute, a class rule overrides one earlier in the file,
the `style` attribute overrides both, and an `!important` declaration wins over one without. Each declaration is
checked on its own, the same way as the attribute it becomes: `fill:url(#g)` stays, `fill:url(http://…)` goes, and a
quoted `font-family:'Open Sans'` stays. A declaration that also holds a CSS escape (`\75rl(`), a character
reference left after decoding, `!` other than `!important`, `expression(` or `javascript:` goes as well. The output
contains neither `style` attributes nor `<style>` elements.

What is still dropped:

- Rules whose selector list holds anything but plain class selectors (`.a`, `.a, .b`): type, id, attribute,
  universal, descendant, child, compound (`.a.b`) and pseudo-class selectors, and nested rules.
- Every @-rule with its content: `@import`, `@media`, `@font-face`, `@supports`, … .
- Properties without a presentation attribute on the allowlist, such as `line-height`, `white-space`,
  `mix-blend-mode`, `shape-inside`, custom properties (`--brand`, which `var()` therefore cannot use), the
  shorthands `font` and `marker`, the vendor properties Inkscape adds (`-inkscape-font-specification`), Illustrator's
  `enable-background`. A `d` declaration goes too, since its CSS form `path("…")` is not the attribute's syntax.
- A `<style>` element whose `type` is not `text/css`, and a whole stylesheet or `style` attribute that does not parse
  as CSS, such as one with an unclosed block or bracket.

A file whose look depends on any of these differs once uploaded; compare the uploaded file with the original. To
keep such a file as it is, export it with presentation attributes, such as `fill="#0a5"`: in Illustrator choose
"Presentation Attributes" under Styling in the SVG export options; in Inkscape save as "Optimized SVG" with "Convert
CSS attributes to XML attributes"; or run the file through `svgo` with the `inlineStyles` and `convertStyleToAttrs`
plugins.

**Limits.** A file over one of them is refused and nothing of it is stored; `details` has the `reason`, the `field` of the form,
the `path` `/files/<n>` and the numbers.

| Limit | Refusal | `details` | What to do |
|---|---|---|---|
| `maxBytes`, 2 MiB by default, for the file | 413 | – | send a smaller file or raise `maxBytes` |
| 100,000 rules, declarations and comments in one `<style>` element or `style` attribute, a fixed number | 400 | `reason: "style-too-complex"`, `parts`, `limit` | simplify the drawing, or export it with presentation attributes |
| `maxBytes` for what the class rules take once they are copied to the elements that use them | 413 | `reason: "copied-styles-too-large"`, `limit` | set the style on a group instead of on each element in it, or raise `maxBytes` |
| 512 elements inside each other, a fixed number that counts removed elements as well | 400 | `reason: "markup-too-deep"`, `depth`, `limit` | ungroup the drawing, or export it again |

None of them concerns a drawing as a program exports it. Of 22,045 SVG files of a Linux desktop none has more than 65 such parts in one
style or more than 16 elements inside each other, and copying the styles makes none of them more than 4 % larger. `depth` is the first
level that was not read, see [Nesting limit](../../docs/api.md#nesting-limit).

**The answer of the upload names what was removed**, in `_corrected` with the path `/files/<n>` of the file: the elements and
attributes with their number, never what they held (see [Removed markup](../../docs/api.md#removed-markup)). A `style`
attribute or a `<style>` element is named only when a part of it was not carried over. Most drawing programs write elements and attributes of their
own, such as `metadata`, `sodipodi:namedview` or `data-name`, which no browser needs; a file with them is named as well.

Not included: deciding whether SVG uploads are allowed at all, storage, naming and serving of the
file (`media-default`'s `allowedTypes`/`deniedTypes` and the pipeline order that makes an upload
count as sanitized); full XML well-formedness or schema validation – a tag or attribute outside the
allowlist is dropped, not rejected, and the file only fails when no `<svg>` root element survives
that; reading width/height or any other rasterization (`media-default` reads image dimensions from
the file header, not from this module).

<!-- kestrel-docs:start -->
## Generated from the manifest
`@michaelthielemann/kestrel-sanitize-svg` – module `sanitize/svg`: provides no contract.

| Config | Type | Required | Default |
|---|---|---|---|
| `maxBytes` | integer | no | `2097152` |

| Step | Summary | Reads | Writes | Input | Output | Errors | Portable | Atomic-safe |
|---|---|---|---|---|---|---|---|---|
| `sanitize.svg` | Sanitize uploaded SVG files, also SVG content declared as another image type (scripts, handlers, external references removed) | `files` | `files`, `corrections?` | – | – | 400 invalid svg, or one whose style holds too many rules or whose elements nest too deep (`details.reason` `style-too-complex`, `markup-too-deep`); 413 svg too large, or its styles once they are copied to the elements (`details.reason` `copied-styles-too-large`) | – | no |

Pipelines in `examples/minimal` using these steps:

- **uploadMedia** (POST /media): `authn.requireUser` → `authz.requireRole` → `authz.require:media.write` → **`sanitize.svg`** → `media.upload` → `events.emit:media.uploaded` → `events.relay`

<!-- kestrel-docs:end -->

## Reasons

`SVG_REASONS` lists the values that stand in `details.reason` for the styles of a file, and `MARKUP_REASONS` of
`@michaelthielemann/kestrel-contracts/helpers/markup` the ones for its elements. A value is never renamed, a minor release
may add some.

| Reason | Situation |
|---|---|
| `style-too-complex` | one style of the file has more rules, declarations and comments than are read |
| `copied-styles-too-large` | the styles of the file are over the size limit once they are copied to the elements |
| `markup-too-deep` | the file has more elements inside each other than are read |
