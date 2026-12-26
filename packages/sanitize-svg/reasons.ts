/** The values `details.reason` takes for a file whose styles are over a limit, with the situation each one stands for. */
export const SVG_REASONS = {
  "style-too-complex": "one style of the file has more rules, declarations and comments than are read",
  "copied-styles-too-large": "the styles of the file are over the size limit once they are copied to the elements",
} as const;

export type SvgReason = keyof typeof SVG_REASONS;
