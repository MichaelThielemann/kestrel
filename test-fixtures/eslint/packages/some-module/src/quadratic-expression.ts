export const withoutSlashes = (path: string): string => path.replace(/\/+$/, "");
export const words = (line: string): string | undefined => /^\s*(.*?)\s*$/.exec(line)?.[1];
