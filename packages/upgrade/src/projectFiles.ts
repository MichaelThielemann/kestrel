import { readdirSync } from "node:fs";
import { join } from "node:path";

const SOURCE_EXTENSIONS = [".ts", ".mts", ".js", ".mjs", ".vue"];
const EXCLUDED_DIRS = new Set(["node_modules", "dist"]);

/** Every `.ts`, `.mts`, `.js`, `.mjs` and `.vue` file below `root`, outside hidden directories, `node_modules` and `dist`. */
export function projectSourceFiles(root: string): string[] {
  return projectFiles(root, (name) => SOURCE_EXTENSIONS.some((ext) => name.endsWith(ext)));
}

function projectFiles(root: string, accept: (name: string) => boolean): string[] {
  const out: string[] = [];
  const walkDir = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || EXCLUDED_DIRS.has(entry.name)) continue;
        walkDir(path);
        continue;
      }
      if (entry.isFile() && accept(entry.name)) out.push(path);
    }
  };
  walkDir(root);
  return out;
}
