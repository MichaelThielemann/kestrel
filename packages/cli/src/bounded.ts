/** How long the command waits for one module call before it gives up on it. */
export const WAIT_SECONDS = 5;

/** Resolved by `within` for a promise that did not settle in time. */
export const LATE = Symbol("late");

/** `work`, or `LATE` once it has taken `seconds`; the timer also keeps the process alive while `work` holds nothing. */
export async function within<T>(work: Promise<T>, seconds: number = WAIT_SECONDS): Promise<T | typeof LATE> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof LATE>((resolve) => {
    timer = setTimeout(() => resolve(LATE), seconds * 1000);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
