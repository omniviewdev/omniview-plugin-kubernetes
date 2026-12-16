import type { ShellCount } from '@omniviewdev/runtime/ui/pages/v1';

// The scheduler of the sidebar's counts, with no React in it. The sidebar wants a count for each kind that is on screen, and the runtime has no hook that reads a number of them (a hook cannot run in a loop, and
// the number of kinds changes with the groups that are open), so the reads go through a small pool of slots: each slot is one hook (`useSidebarCounts`'s `useCountSlot`) that reads one kind at a time. This
// store says which kind each slot reads, from what is wanted, and takes what the reads answered.
//
// NOTHING HERE POLLS. No timer asks again for an answer because it is old: a count is read when its kind comes on screen, and again only when something says it changed. The one timer is the window in which the
// events of a burst are gathered (`invalidate`), which only an event starts and which ends by itself.
//
//   - What is wanted is a list of jobs in row order (the order of the sidebar): the kinds that are on screen. A job is due when it has no answer or its answer is not current.
//   - An answer is current from the moment its read starts, until its kind leaves what is wanted (its group is collapsed, its sidebar goes, its connection is not connected, its list takes the count over) or something
//     says the kind changed (`invalidate`). So a kind is read when it comes on screen, and not again while it stays there. It is read again when it comes back, and the number it had stays drawn meanwhile.
//   - At most SLOTS jobs are being read at once. `settle` records an answer and frees the slot, and the next due job of the list takes it.
//   - `want` replaces the list. A job that is no longer wanted is dropped from its slot, which cancels its read (the slot's hook stops asking for it); the same list again changes nothing and tells nobody.
//   - The answers of jobs that are no longer wanted are kept for MAX_ANSWER_AGE_MS from the time they stopped being wanted, and drawn meanwhile: a group that is opened again, or a sidebar that is mounted again, draws what it had
//     while the kinds are read again. They are forgotten after that. An answer of a job that is wanted is never forgotten: it is current until something says otherwise.
//   - `invalidate` says that what some keys count may have changed (a watch event, a catalog that changed). The answers stay drawn; each key that is wanted is read again, once. The events of a burst are gathered for
//     INVALIDATION_WINDOW_MS after the first, so a hundred events of a kind are one read of it, and the answers are never asked again faster than that.
//   - A refusal is final until the user asks again: a read the user may not make (`refuse`) is never asked again by an event, since a 403 asked again and again is noise in a cluster's audit log for exactly the users who
//     get one. The wish forgets it, at once, as soon as it no longer names the kind: so the kind is asked once more when its group is opened again, when the connection or the scope changed, or when its list was
//     visited, and not otherwise.
//   - The clock is injected. It dates the answers; it never starts a read.

/** How many count reads are in flight at once: the backend's `CountConcurrency` (`pkg/plugin/resource/clients/count_reads.go`), which runs at most this many of a connection's count reads at a time. */
export const SLOTS = 4;

/**
 * How long, in milliseconds, the events that say a kind changed are gathered before the kind is read again. The first event of a burst starts the window and the kinds it names are read once, at its end, whatever came in
 * it: a kind that changes all the time is read once in this time, at most, and never by the clock alone.
 */
export const INVALIDATION_WINDOW_MS = 5_000;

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
  /** The same object until a slot changes hands or an answer is recorded or forgotten. It holds no answer that nobody has wanted for MAX_ANSWER_AGE_MS, whether or not the store has planned since: what is drawn is what is kept. */
  getSnapshot: () => CountSnapshot<TJob>;
  /** Replaces what is wanted. A job that was not wanted before is read, unless its answer is current; a job that was wanted stays as it is. */
  want: (jobs: readonly TJob[]) => void;
  /** Retires the in-flight reads of `keys` and stops wanting them, when a list takes over their count. The answers they have are kept, and drawn while the list has no number to say; they are no longer current, so the keys are read when they are wanted again, unless a number is seeded. */
  cancel: (keys: ReadonlySet<string>) => void;
  /** Records a number for `key` that was not read: the count a list that went had said. It is current, as of now: `key` is not read because of it, and what the sidebar draws does not blank. */
  seed: (key: string, count: ShellCount) => void;
  /** The read of `key` in `slot` has answered. Ignored when `key` is not what that slot reads: the slot was handed on, or the read is the one of a store that has since been reset. */
  settle: (slot: number, key: string, count: ShellCount | null) => void;
  /** The read of `key` in `slot` was refused (the user may not make it): as `settle` with no count, and the key is not asked for again while the wish goes on naming it. It is asked for again when the wish drops it and names it again. */
  refuse: (slot: number, key: string) => void;
  /**
   * Says that what the keys `owns` names may have changed. It reads nothing at once: the keys that have an answer are gathered with those of the events that follow, and at the end of INVALIDATION_WINDOW_MS each of them that is wanted is read
   * again, once, whatever the number of events. The answers stay drawn until the new ones arrive. A key that was refused is not asked again.
   */
  invalidate: (owns: (key: string) => boolean) => void;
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
  /** The keys that have an answer that is not current: their kind left the wish or was said to have changed since the read that gave it began. */
  const stale = new Set<string>();
  /** When each answer that nobody wants began to be kept for MAX_ANSWER_AGE_MS. */
  const idleSince = new Map<string, number>();
  /** The keys the events of the window that is open named. */
  const gathered = new Set<string>();
  /** The earliest time an answer that nobody wants can be older than MAX_ANSWER_AGE_MS. An answer that is dropped does not move it: it is only a time to look again. */
  let expiry = Infinity;
  const timeOf = (key: string): number | undefined => answeredAt.get(key);
  let snapshot: CountSnapshot<TJob> = { slots, answers, at: timeOf };
  /** The timer of the window of `invalidate`, while one is open. */
  let gathering: ReturnType<typeof setTimeout> | undefined;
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

  /** Forgets the answers that nobody has wanted for MAX_ANSWER_AGE_MS. It does not tell the listeners. */
  function forgetOld(current: number): void {
    if (current < expiry) {
      return;
    }

    const old = [...idleSince].filter(([, since]) => since + MAX_ANSWER_AGE_MS <= current).map(([key]) => key);
    if (old.length > 0) {
      for (const key of old) {
        idleSince.delete(key);
        answeredAt.delete(key);
        stale.delete(key);
      }

      answers = new Map([...answers].filter(([key]) => !old.includes(key)));
    }

    expiry = Math.min(Infinity, ...[...idleSince.values()].map((since) => since + MAX_ANSWER_AGE_MS));
  }

  /** Starts the time an answer is kept for MAX_ANSWER_AGE_MS, when nobody wants it: it goes on from the first time it was started. */
  function keep(key: string): void {
    if (answers.has(key) && !idleSince.has(key)) {
      const current = now();
      idleSince.set(key, current);
      expiry = Math.min(expiry, current + MAX_ANSWER_AGE_MS);
    }
  }

  /** An answer that nobody wants is not current: it is kept to be drawn, and the key is read when it is wanted again. */
  function drop(key: string): void {
    if (answers.has(key)) {
      stale.add(key);
      keep(key);
    }
  }

  /**
   * Makes the slots what the wish says: a job that is not wanted leaves its slot, and the free slots take the jobs that are due, in the order of the wish. A job is due when it has no answer or its answer is not current; the clock
   * has no say. Forgets the answers nobody has wanted for MAX_ANSWER_AGE_MS, and the refusals that are no longer wanted at once. It does not tell the listeners; `publish` does.
   *
   * `held` is a key that does not take a slot now: the one whose read has just answered. The slot's hook reads by what it is asked, so a key handed the slot it has just left would be the same read, with its answer, and
   * never be read again; it is read again later (`answer`).
   */
  function plan(held?: string): void {
    const at = now();
    const keys = new Set(wanted.map((job) => job.key));

    const lapsed = [...refused].filter((key) => !keys.has(key));
    if (lapsed.length > 0) {
      for (const key of lapsed) {
        refused.delete(key);
        answeredAt.delete(key);
        stale.delete(key);
        idleSince.delete(key);
      }

      answers = new Map([...answers].filter(([key]) => !lapsed.includes(key)));
    }

    const next = slots.map((job) => (job !== undefined && keys.has(job.key) ? job : undefined));
    const busy = new Set(next.flatMap((job) => (job === undefined ? [] : [job.key])));
    for (const job of wanted) {
      if (job.key === held || busy.has(job.key) || refused.has(job.key) || (answers.has(job.key) && !stale.has(job.key))) {
        continue;
      }

      // A job that is due and finds no slot free waits: the next `settle` frees one and plans again.
      const free = next.indexOf(undefined);
      if (free !== -1) {
        next[free] = job;
        busy.add(job.key);
        // The read begins now, so what the key hears from here on is not in its answer: a change that comes while it is in flight makes it stale again.
        stale.delete(job.key);
      }
    }

    if (next.some((job, slot) => job !== slots[slot])) {
      slots = next;
    }

    forgetOld(at);
  }

  /** The window of `invalidate` has ended: each key it gathered that has an answer is no longer current, and the wanted ones are read. */
  function gather(): void {
    gathering = undefined;
    for (const key of gathered) {
      if (answers.has(key)) {
        stale.add(key);
      }
    }

    gathered.clear();
    plan();
    publish();
  }

  /**
   * Records what the read of `key` in `slot` answered, frees the slot and plans again. A refusal is marked before the plan, so that it is not asked again. A key that was said to have changed while it was read is read again, but
   * not at once: its slot's hook has to let go of the read that answered first, so the new read waits for the next window of events, which gathers it.
   */
  function answer(slot: number, key: string, count: ShellCount | null, refusal: boolean): void {
    if (slots[slot]?.key !== key) {
      return;
    }

    slots = slots.map((job, index) => (index === slot ? undefined : job));
    answers = new Map(answers).set(key, count);
    answeredAt.set(key, now());
    idleSince.delete(key);
    if (refusal) {
      refused.add(key);
    }

    if (stale.has(key) && !refusal) {
      gathered.add(key);
      gathering ??= setTimeout(gather, INVALIDATION_WINDOW_MS);
    }

    plan(key);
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
      // Answers that nobody has wanted for a long time are not part of the snapshot: a sidebar that is mounted again would draw one for a render, and blank it when its effect plans. Nobody is told, since nobody has to redraw: whoever reads next sees it.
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

      // A sidebar that comes on screen after none was: what it had is old, and everything it names is read again.
      const shown = wanted.length === 0 && unique.size > 0;
      wanted = [...unique.values()];
      for (const key of answers.keys()) {
        if (!unique.has(key)) {
          drop(key);
        } else {
          idleSince.delete(key);
          if (shown) {
            stale.add(key);
          }
        }
      }

      plan();
      publish();
    },

    cancel(keys) {
      if (wanted.some((job) => keys.has(job.key))) {
        wanted = wanted.filter((job) => !keys.has(job.key));
        for (const key of keys) {
          drop(key);
        }

        plan();
        publish();
      }
    },

    seed(key, count) {
      answers = new Map(answers).set(key, count);
      answeredAt.set(key, now());
      refused.delete(key);
      stale.delete(key);
      idleSince.delete(key);
      if (!wanted.some((job) => job.key === key)) {
        keep(key);
      }

      plan();
      publish();
    },

    settle(slot, key, count) {
      answer(slot, key, count, false);
    },

    refuse(slot, key) {
      answer(slot, key, null, true);
    },

    invalidate(owns) {
      let named = false;
      for (const key of new Set([...answers.keys(), ...wanted.map((job) => job.key)])) {
        if (owns(key)) {
          gathered.add(key);
          named = true;
        }
      }

      if (named && gathering === undefined) {
        gathering = setTimeout(gather, INVALIDATION_WINDOW_MS);
      }
    },

    reset(owns = () => true) {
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

      for (const key of [...stale]) {
        if (owns(key)) {
          stale.delete(key);
        }
      }

      for (const key of [...idleSince.keys()]) {
        if (owns(key)) {
          idleSince.delete(key);
        }
      }

      for (const key of [...gathered]) {
        if (owns(key)) {
          gathered.delete(key);
        }
      }

      if (gathered.size === 0 && gathering !== undefined) {
        clearTimeout(gathering);
        gathering = undefined;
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
