import { extname } from "node:path";
import { EXTENSION_BY_TYPE, NEUTRAL_EXTENSION } from "@michaelthielemann/kestrel-contracts/helpers/mediaType";

const IMAGES = ["jpeg", "jpe", "jfif", "tiff", "dib", "apng", "jp2", "jxl", "svgz", "psd", "eps", "dng", "cr2", "cr3", "nef", "arw", "orf", "rw2", "raf", "xcf", "cdr", "indd"];
const AUDIO_AND_VIDEO = ["m4v", "mpeg", "mpg", "avi", "mkv", "wmv", "flv", "3gp", "m2ts", "mts", "oga", "opus", "flac", "aac", "aif", "aiff", "wma", "mid", "midi", "m4b", "m3u8"];
const DOCUMENTS = ["dot", "dotx", "docm", "dotm", "xlsm", "xlsb", "xltx", "pps", "ppsx", "pptm", "potx", "odg", "ott", "epub", "mobi", "xps", "tex", "msg", "eml", "ics", "vcf", "srt", "vtt"];
const TEXT_AND_CODE = ["md", "log", "tsv", "htm", "html", "xhtml", "mht", "mhtml", "xml", "xsl", "xsd", "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "css", "scss", "php", "py", "java", "sh", "bat", "cmd", "ps1", "sql", "yaml", "yml", "toml", "ini", "cfg", "geojson", "gpx", "kml", "wasm"];
const ARCHIVES_AND_PROGRAMS = ["gz", "tgz", "bz2", "xz", "zst", "iso", "dmg", "exe", "msi", "dll", "apk", "jar", "deb", "rpm", "sqlite", "ttf", "otf", "woff", "woff2", "eot", "dwg", "dxf", "stl", "3mf"];

const KNOWN: ReadonlySet<string> = new Set([...Object.values(EXTENSION_BY_TYPE), NEUTRAL_EXTENSION, ...IMAGES, ...AUDIO_AND_VIDEO, ...DOCUMENTS, ...TEXT_AND_CODE, ...ARCHIVES_AND_PROGRAMS]);

/** The file extension `name` ends in, with its dot, or `""` when what stands behind the last dot is no known extension and so belongs to the name. */
export function extensionIn(name: string): string {
  const ending = extname(name);
  return KNOWN.has(ending.slice(1).toLowerCase()) ? ending : "";
}
