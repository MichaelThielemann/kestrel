/** The environment variable a tool sets for a start of the release on a copy of the data, which a host reads with {@link localStartRequested} and hands to `start()` as `localStart`. */
export const LOCAL_START_ENV = "KESTREL_LOCAL_START";

/** Whether `env` asks for a local start: the variable {@link LOCAL_START_ENV} is `1`. */
export function localStartRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[LOCAL_START_ENV] === "1";
}
