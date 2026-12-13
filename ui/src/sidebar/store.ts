import type { ShellCount } from '@omniviewdev/runtime/ui/pages/v1';

// The scheduler of the sidebar's counts, with no React in it. The sidebar wants a count for each kind that is on screen, and the runtime has no hook that reads a number of them (a hook cannot run in a loop, and
// the number of kinds changes with the groups that are open), so the reads go through a small pool of slots: each slot is one hook (`useSidebarCounts`'s `useCountSlot`) that reads one kind at a time. This
// store says which kind each slot reads, from what is wanted, and takes what the reads answered.
//
//   - What is wanted is a list of jobs in row order (the order of the sidebar). A job is due when it has no answer or its answer is older than REFRESH_MS.
//   - At most SLOTS jobs are being read at once. `settle` records an answer and frees the slot, and the next due job of the list takes it.
//   - `want` replaces the list. A job that is no longer wanted is dropped from its slot, which cancels its read (the slot's hook stops asking for it); the same list again changes nothing and tells nobody.
//   - The answers of jobs that are no longer wanted are kept for MAX_ANSWER_AGE_MS: a group that is opened again within REFRESH_MS asks for nothing, one that is opened again after it asks again and draws the old number meanwhile, and a sidebar that
//     is mounted again draws what it had. They are forgotten after that.
//   - A refusal is final until the user asks again: a read the user may not make (`refuse`) is never due by the clock, since a 403 asked again every minute is noise in a cluster's audit log for exactly the users who
//     get one. The wish forgets it, at once, as soon as it no longer names the kind: so the kind is asked once more when its group is opened again, when the connection or the scope changed, or when its list was
//     visited, and not otherwise.
//   - A timer asks again at the earliest time an answer falls due. The clock is injected.

/** How many count reads are in flight at once: the backend's `CountConcurrency` (`pkg/plugin/resource/clients/count_reads.go`), which runs at most this many of a connection's count reads at a time. */
export const SLOTS = 4;

/**
 * How old an answer is, in milliseconds, before its kind is read again. The backend keeps an answer 30 s (`CountStaleness`) and answers a read inside that time from it, so a shorter interval would be
 * asking for what it already has; a count is read again, at most, once in this time.
 */
export const REFRESH_MS = 60_000;

/** How long the answer of a job that is no longer wanted is kept, and drawn, before it is forgotten. The number of a kind is not blanked while it is read again, however long its group was closed or its sidebar was gone, within this time. */
export const MAX_ANSWER_AGE_MS = 600_000;

/** What the store needs of a job: the key that says which read it is. It carries what the slot's read asks for beside it. */
export type Keyed = { readonly key: string };

export type CountSnapshot<TJob extends Keyed> = {
  /** The job each slot reads, by slot; undefined while the slot is free. The job is the object that was wanted when the slot took it. */
  readonly slots: ReadonlyArray<TJob | undefined>;
  /** What the last read of each key said: a number, an approximate number, or `null` (it draws nothing). A read that failed, or was refused, says `null`. */
  readonly answers: ReadonlyMap<string, ShellCount | null>;
  /** When the answer of a key was recorded, in the store's clock; undefined for a key with none. One function for every snapshot, which reads what the store holds now: ask it of the answers of the same snapshot. */
  readonly at: (key: string) => number | undefined;
};

export type CountStore<TJob extends Keyed> = {
  subscribe: (listener: () => void) => () => void;
  /** The same object until a slot changes hands or an answer is recorded or forgotten. It holds no answer older than MAX_ANSWER_AGE_MS, whether or not the store has planned since: what is drawn is what is kept. */
  getSnapshot: () => CountSnapshot<TJob>;
  /** Replaces what is wanted. */
  want: (jobs: readonly TJob[]) => void;
  /** Retires the in-flight reads of `keys` and stops wanting them, when a list takes over their count. The answers they have are kept: the sidebar goes on drawing them while the list has no number to say. */
  cancel: (keys: ReadonlySet<string>) => void;
  /** Records a number for `key` that was not read: the count a list that went had said. It is as old as now, so `key` is not read again before REFRESH_MS, and what the sidebar draws does not blank. */
  seed: (key: string, count: ShellCount) => void;
  /** The read of `key` in `slot` has answered. Ignored when `key` is not what that slot reads: the slot was handed on, or the read is the one of a store that has since been reset. */
  settle: (slot: number, key: string, count: ShellCount | null) => void;
  /** The read of `key` in `slot` was refused (the user may not make it): as `settle` with no count, and the key is not asked for again while the wish goes on naming it. It is asked for again when the wish drops it and names it again. */
  refuse: (slot: number, key: string) => void;
  /** Forgets what is wanted, what the slots read and what was answered, of the keys `owns` says (every key when it is not given). For a connection that is not the one the answers were read from. */
  reset: (owns?: (key: string) => boolean) => void;
};

export function createCountStore<TJob extends Keyed>(now: () => number): CountStore<TJob> {
  let wanted: readonly TJob[] = [];
  let slots: ReadonlyArray<TJob | undefined> = Array.from({ length: SLOTS }, () => undefined);
  let answers: ReadonlyMap<string, ShellCount | null> = new Map();
  /** When each answer was recorded. */
  const answeredAt = new Map<string, number>();
  /** The keys whose last read was refused: they fall due only when they have left the wish. */
  const refused = new Set<string>();
  /** The earliest time an answer can be older than MAX_ANSWER_AGE_MS. An answer that is dropped does not move it: it is only a time to look again. */
  let expiry = Infinity;
  const timeOf = (key: string): number | undefined => answeredAt.get(key);
  let snapshot: CountSnapshot<TJob> = { slots, answers, at: timeOf };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  /** Tells the listeners, if a slot or an answer is not what the snapshot holds. */
  function publish(): void {
    if (snapshot.slots !== slots || snapshot.answers !== answers) {
      snapshot = { slots, answers, at: timeOf };
      for (const listener of [...listeners]) {
        listener();
      }
    }
  }

  /** Forgets the answers older than MAX_ANSWER_AGE_MS. It does not tell the listeners. */
  function forgetOld(current: number): void {
    if (current < expiry) {
      return;
    }

    const old = [...answeredAt].filter(([, answered]) => answered + MAX_ANSWER_AGE_MS <= current).map(([key]) => key);
    if (old.length > 0) {
      for (const key of old) {
        answeredAt.delete(key);
      }

      answers = new Map([...answers].filter(([key]) => !old.includes(key)));
    }

    expiry = Math.min(Infinity, ...[...answeredAt.values()].map((answered) => answered + MAX_ANSWER_AGE_MS));
  }

  /** Records the time of an answer. */
  function stamp(key: string): void {
    const current = now();
    answeredAt.set(key, current);
    expiry = Math.min(expiry, current + MAX_ANSWER_AGE_MS);
  }

  function stop(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  /**
   * Makes the slots what the wish and the clock say: a job that is not wanted leaves its slot, and the free slots take the jobs that are due, in the order of the wish. Forgets the answers older than MAX_ANSWER_AGE_MS, and
   * the refusals that are no longer wanted at once. Sets the timer for the earliest answer that will fall due. It does not tell the listeners; `publish` does.
   */
  function plan(): void {
    const at = now();
    const keys = new Set(wanted.map((job) => job.key));

    const lapsed = [...refused].filter((key) => !keys.has(key));
    if (lapsed.length > 0) {
      for (const key of lapsed) {
        refused.delete(key);
        answeredAt.delete(key);
      }

      answers = new Map([...answers].filter(([key]) => !lapsed.includes(key)));
    }

    const next = slots.map((job) => (job !== undefined && keys.has(job.key) ? job : undefined));
    const busy = new Set(next.flatMap((job) => (job === undefined ? [] : [job.key])));
    let soonest = Infinity;
    for (const job of wanted) {
      if (busy.has(job.key) || refused.has(job.key)) {
        continue;
      }

      const answered = answeredAt.get(job.key);
      const due = answered === undefined ? at : answered + REFRESH_MS;
      if (due > at) {
        soonest = Math.min(soonest, due);
        continue;
      }

      // A job that is due and finds no slot free waits: the next `settle` frees one and plans again.
      const free = next.indexOf(undefined);
      if (free !== -1) {
        next[free] = job;
        busy.add(job.key);
      }
    }

    if (next.some((job, slot) => job !== slots[slot])) {
      slots = next;
    }

    forgetOld(at);

    stop();
    if (soonest !== Infinity) {
      timer = setTimeout(() => {
        timer = undefined;
        plan();
        publish();
      }, soonest - at);
    }
  }

  /** Records what the read of `key` in `slot` answered, frees the slot and plans again. A refusal is marked before the plan, so that no timer is set for it. */
  function answer(slot: number, key: string, count: ShellCount | null, refusal: boolean): void {
    if (slots[slot]?.key !== key) {
      return;
    }

    slots = slots.map((job, index) => (index === slot ? undefined : job));
    answers = new Map(answers).set(key, count);
    stamp(key);
    if (refusal) {
      refused.add(key);
    }

    plan();
    publish();
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot() {
      // Answers that have grown old since the store planned are not part of the snapshot: a sidebar that is mounted again would draw one for a render, and blank it when its effect plans. Nobody is told, since nobody has to redraw: whoever reads next sees it.
      forgetOld(now());
      if (snapshot.answers !== answers) {
        snapshot = { slots, answers, at: timeOf };
      }

      return snapshot;
    },

    want(jobs) {
      const unique = new Map<string, TJob>();
      for (const job of jobs) {
        if (!unique.has(job.key)) {
          unique.set(job.key, job);
        }
      }

      wanted = [...unique.values()];
      plan();
      publish();
    },

    cancel(keys) {
      if (wanted.some((job) => keys.has(job.key))) {
        wanted = wanted.filter((job) => !keys.has(job.key));
        plan();
        publish();
      }
    },

    seed(key, count) {
      answers = new Map(answers).set(key, count);
      stamp(key);
      refused.delete(key);
      plan();
      publish();
    },

    settle(slot, key, count) {
      answer(slot, key, count, false);
    },

    refuse(slot, key) {
      answer(slot, key, null, true);
    },

    reset(owns = () => true) {
      stop();
      wanted = wanted.filter((job) => !owns(job.key));
      for (const key of [...answeredAt.keys()]) {
        if (owns(key)) {
          answeredAt.delete(key);
        }
      }

      for (const key of [...refused]) {
        if (owns(key)) {
          refused.delete(key);
        }
      }

      if (slots.some((job) => job !== undefined && owns(job.key))) {
        slots = slots.map((job) => (job !== undefined && owns(job.key) ? undefined : job));
      }

      if ([...answers.keys()].some(owns)) {
        answers = new Map([...answers].filter(([key]) => !owns(key)));
      }

      plan();
      publish();
    },
  };
}
