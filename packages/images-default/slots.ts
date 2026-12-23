/** The default for `renderConcurrency`: one picture at a time. */
export const DEFAULT_RENDER_CONCURRENCY = 1;

/** The right to render one picture, from loading its original to its last size. */
export interface Slot {
  /** Hands over work whose caller stopped waiting for it; the slot stays taken until that work has settled. */
  abandon(work: Promise<unknown>): void;
  /** Whether abandoned work still runs. */
  busy(): boolean;
  /** Resolves once abandoned work has settled, or after the time limit, which reports it and stops counting it. */
  settled(): Promise<void>;
  /** Gives the slot back, at once or when abandoned work has settled as `settled` says. */
  release(): void;
}

/** A place in the queue for a slot. */
export interface Place {
  /** The slot, or `null` when no more slots are given out. */
  readonly granted: Promise<Slot | null>;
  /** Moves it into the queue of the requests, behind those already there. */
  promote(): void;
}

export interface Slots {
  /** A slot when one is free and no run of this picture holds one, else `null`. */
  take(mediaId: string, request: boolean): Slot | null;
  /** Queues for a slot, among the requests or among everything else. While both queues have a picture that can start, they take turns. */
  wait(mediaId: string, request: boolean): Place;
  /** Gives out no more slots and ends every wait with `null`. A slot already given out stays valid. */
  stop(): void;
}

interface Waiter {
  mediaId: string;
  grant: (slot: Slot | null) => void;
}

/** Bounds the pictures that render at the same time to `limit`, over everything that shares the instance. One picture never holds two slots. */
export function createSlots(limit: number, abandonedLimitMs: number, onOverdue: (mediaId: string) => void): Slots {
  const active = new Set<string>();
  const requests: Waiter[] = [];
  const others: Waiter[] = [];
  let requestWentLast = false;
  let stopped = false;

  function open(mediaId: string): Slot {
    active.add(mediaId);
    const abandoned = new Set<Promise<void>>();
    let released = false;
    const settled = async (): Promise<void> => {
      if (abandoned.size === 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const overdue = new Promise<"overdue">((resolve) => {
        timer = setTimeout(() => resolve("overdue"), abandonedLimitMs);
        timer.unref();
      });
      const outcome = await Promise.race([Promise.all(abandoned), overdue]);
      clearTimeout(timer);
      if (outcome !== "overdue") return;
      abandoned.clear();
      onOverdue(mediaId);
    };
    const giveBack = (): void => {
      active.delete(mediaId);
      fill();
    };
    return {
      abandon: (work) => {
        const forget = (): void => {
          abandoned.delete(ending);
        };
        const ending: Promise<void> = work.then(forget, forget);
        abandoned.add(ending);
      },
      busy: () => abandoned.size > 0,
      settled,
      release: () => {
        if (released) return;
        released = true;
        if (abandoned.size === 0) giveBack();
        else void settled().then(giveBack);
      },
    };
  }

  function startable(queue: Waiter[]): number {
    return queue.findIndex((waiter) => !active.has(waiter.mediaId));
  }

  function fill(): void {
    while (!stopped && active.size < limit) {
      const request = startable(requests);
      const other = startable(others);
      if (request === -1 && other === -1) return;
      const fromRequests = request !== -1 && (other === -1 || !requestWentLast);
      const [waiter] = fromRequests ? requests.splice(request, 1) : others.splice(other, 1);
      if (waiter === undefined) return;
      requestWentLast = fromRequests;
      waiter.grant(open(waiter.mediaId));
    }
  }

  return {
    take: (mediaId, request) => {
      if (stopped || active.size >= limit || active.has(mediaId)) return null;
      requestWentLast = request;
      return open(mediaId);
    },
    wait: (mediaId, request) => {
      let grant: (slot: Slot | null) => void = () => {};
      const granted = new Promise<Slot | null>((resolve) => {
        grant = resolve;
      });
      const waiter: Waiter = { mediaId, grant };
      if (stopped) grant(null);
      else {
        (request ? requests : others).push(waiter);
        fill();
      }
      return {
        granted,
        promote: () => {
          const at = others.indexOf(waiter);
          if (at !== -1) requests.push(...others.splice(at, 1));
        },
      };
    },
    stop: () => {
      stopped = true;
      for (const waiter of [...requests.splice(0), ...others.splice(0)]) waiter.grant(null);
    },
  };
}
