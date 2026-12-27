import { expiredUsedFileFindings } from "./dataExpiredUsedFiles.ts";
import { mediaLengthFindings } from "./dataMediaLength.ts";
import type { Finding } from "./report.ts";

/** What the `data` command finds in the items of `media-default`, whose config is `mediaConfig`. */
export const mediaFindings = (file: string, mediaConfig: unknown): Finding[] => [
  ...mediaLengthFindings(file),
  ...expiredUsedFileFindings(file, mediaConfig),
];
