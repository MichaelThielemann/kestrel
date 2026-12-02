import { hasArrayHole, parseTs } from "./ast.ts";

const YAML_FILE = /\.ya?ml$/;

/** Whether `text` (a file's content after applying edits) is still syntactically sound: valid JSON for a `.json` file, a YAML file (`.yaml`, `.yml`) as long as no line is indented with a tab, otherwise a TS/JS source with no array hole (`[a, , b]`) an edit can leave behind. An edit that fails this never gets written; the finding falls back to manual instead. */
export function verifiesAfterEdit(file: string, text: string): boolean {
  if (YAML_FILE.test(file)) return !/^ *\t/m.test(text);
  if (file.endsWith(".json")) {
    try {
      JSON.parse(text);
      return true;
    } catch {
      return false;
    }
  }
  try {
    return !hasArrayHole(parseTs(text));
  } catch {
    return false;
  }
}
