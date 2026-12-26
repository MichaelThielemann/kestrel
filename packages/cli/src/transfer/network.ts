const CAUSES: Readonly<Record<string, string>> = {
  ECONNREFUSED: "nothing accepts connections there",
  ENOTFOUND: "the host name does not resolve",
  EAI_AGAIN: "the host name could not be looked up",
  ECONNRESET: "the connection was closed before the answer",
  UND_ERR_SOCKET: "the connection was closed before the answer",
  EPIPE: "the connection was closed before the answer",
  ETIMEDOUT: "no answer in time",
  UND_ERR_CONNECT_TIMEOUT: "no answer in time",
  UND_ERR_HEADERS_TIMEOUT: "no answer in time",
  UND_ERR_BODY_TIMEOUT: "the answer stopped arriving",
  EHOSTUNREACH: "no route to the host",
  ENETUNREACH: "no route to the host",
};
const CERTIFICATE = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)/;

/** Why `fetch` got no answer, from the cause it wraps: a known code in words with the code behind it, otherwise the texts it holds. */
export function networkCause(error: unknown): string {
  const inner: unknown = error instanceof Error ? (error.cause ?? error) : error;
  const code: unknown = typeof inner === "object" && inner !== null ? Reflect.get(inner, "code") : undefined;
  if (typeof code === "string") {
    const text = CAUSES[code] ?? (CERTIFICATE.test(code) ? "the certificate of the server is not accepted" : undefined);
    if (text !== undefined) return `${text} (${code})`;
  }
  return `cause unknown (${withoutCredentials(inner instanceof Error ? inner.message : String(inner))})`;
}

/** `text` without the user and the password of an address it quotes: everything from the first `://` to the last `@` after it is left out. */
export function withoutCredentials(text: string): string {
  const start = text.indexOf("://") + 3;
  const end = text.lastIndexOf("@") + 1;
  return start < 3 || end <= start ? text : text.slice(0, start) + text.slice(end);
}

const ADDRESS_START = /^(?:https?:\/*|[a-z][a-z\d+.-]*:\/\/|\/\/)/i;

/** The address of `url` for a message, without credentials and query, also when it is mistyped or lacks its scheme; a file name stays as it is. */
export function shownUrl(url: string): string {
  if (url.includes("://") && URL.canParse(url)) {
    const { protocol, host, pathname } = new URL(url);
    return `${protocol}//${host}${pathname}`;
  }
  const start = ADDRESS_START.exec(url)?.[0] ?? "";
  const rest = url.slice(start.length);
  const at = rest.lastIndexOf("@");
  if (start === "" && !rest.slice(0, Math.max(at, 0)).includes(":")) return url;
  return start + rest.slice(at + 1).replace(/[?#].*/s, "");
}
