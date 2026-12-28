import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useRef, useState } from 'react';

import type { Problem } from '../../kinds/detail/problemSection';
import { readable } from '../../podspec/command';
import { podDetail } from '../data/object';
import { saidIn, type PodProblems } from '../overview/problems';

import { FRAME, stateOf } from './excerpt';
import { openPodExcerpt } from './target';

// The last thing a stopped container said, one line of it, in the row of its problem: the same words on the Pod's page and on the page of its workload. Where the Pod's status has words of its own (a termination
// message), those are said and no log is read. A trace ends in frames, so the last line that is no frame is taken. The sessions are read once and follow nothing; what is read is drawn and not kept: a log can hold
// a secret.

type LastLineSubject = {
  /** Names the container whose line it is. */
  readonly key: string;
  /** Which run of it crashed: after another the log is read again, and until it is, what was read before stands. */
  readonly end: string | number | undefined;
  readonly record: HostRecord;
  readonly name: string;
  readonly container: string;
  readonly previous: boolean;
  /** Whether the log of the run before may hold the same run, and is asked when this one cannot be read. */
  readonly instead: boolean;
};

const MOST = 1000;
const NONE: ReadonlyMap<string, string> = new Map();
const DENIED = 'You may not read the logs of this Pod.';
const UNREAD = 'The last log line could not be read.';

/** A Pod as a page holds it, and what is wrong with it (`podProblems`). */
export type WrongPod = { readonly record: HostRecord; readonly found: PodProblems };

/** The log that says why the container stopped, where its row has no words yet. */
function subjectOf({ record, found }: WrongPod): LastLineSubject | undefined {
  const { status, metadata } = podDetail(record);
  const container = found.crashed;
  const stopped = [...(status.initContainerStatuses ?? []), ...(status.containerStatuses ?? [])].find((each) => each.name === container);
  if (container === undefined || stopped === undefined || found.problems.some(({ key, detail }) => key === container && detail !== undefined)) {
    return undefined;
  }

  // Once it runs again, the run that crashed is the one before. Until then its log is the current one; not every cluster serves a previous log, and a node collects them.
  const previous = stopped.state?.running !== undefined;
  const instead = !previous && stopped.state?.terminated === undefined && stopped.lastState?.terminated !== undefined;
  // Not the restart count: a run counts its restart when it starts, so it and its own crash say the same one.
  const run = (stopped.state?.terminated ?? stopped.lastState?.terminated)?.finishedAt ?? stopped.restartCount;
  return { key: JSON.stringify([metadata.uid, container]), end: run, record, name: metadata.name ?? '', container, previous, instead };
}

/** The problems of each Pod, with what its stopped container wrote last in that container's row once it is read. */
export function useCrashWords(plugin: string, pods: readonly WrongPod[]): readonly (readonly Problem[])[] {
  const lines = useLastLines(plugin, pods.flatMap((pod) => subjectOf(pod) ?? []));
  return pods.map((pod) => {
    const subject = subjectOf(pod);
    const line = subject === undefined ? undefined : lines.get(subject.key);
    if (line === undefined) {
      return pod.found.problems;
    }

    const detail = saidIn(line);
    return pod.found.problems.map((problem) => (problem.key === subject!.container ? { ...problem, detail, ...(detail === line ? {} : { note: line }) } : problem));
  });
}

/** Reads the last line of one container and tells it, until it is closed. */
function lastLine(plugin: string, { record, name, container, previous, instead }: LastLineSubject, tell: (line: string) => void): () => void {
  const closes: (() => void)[] = [];
  const read = (before: boolean, unread: boolean) => {
    const session = openPodExcerpt({ plugin, record, name, container, previous: before, follow: false });
    let said: string | undefined;
    let framed: string | undefined;
    let missed = false;
    const take = () => {
      for (let batch = session.read(MOST); ; batch = session.read(MOST)) {
        for (const line of batch.lines) {
          const text = readable(line.text);
          if (line.origin === 'system' || text.trim() === '') {
            continue;
          }

          framed = text;
          if (!FRAME.test(text)) {
            said = text;
          }
        }

        if (batch.held === 0) break;
      }

      const last = said ?? framed;
      if (last !== undefined) {
        tell(last);
        return;
      }

      const snapshot = session.getSnapshot();
      const state = stateOf(snapshot, false);
      if (state === 'denied') {
        tell(DENIED);
      } else if (!missed && (state === 'failed' || (unread && snapshot.state === 'ended'))) {
        missed = true;
        if (instead && !before) {
          read(true, true);
        } else {
          tell(UNREAD);
        }
      }
    };
    const leave = session.subscribe(take);
    closes.push(() => {
      leave();
      void session.close().catch(() => undefined);
    });
    take();
  };
  read(previous, false);
  return () => {
    for (const close of closes) {
      close();
    }
  };
}

function useLastLines(plugin: string, subjects: readonly LastLineSubject[]): ReadonlyMap<string, string> {
  const wanted = subjects.map(({ key, end }) => `${key}${String(end)}`).join('\n');
  // The sessions are looked at again for another set of ends, and not for another version of the same Pods.
  const [asked, setAsked] = useState({ wanted, subjects });
  if (asked.wanted !== wanted) {
    setAsked({ wanted, subjects });
  }

  const [lines, setLines] = useState(NONE);
  // What is open, by the end of the container it reads: an end that is read already is not read again when another changes.
  const open = useRef(new Map<string, () => void>());
  useEffect(() => {
    const ends = new Map(asked.subjects.map((subject) => [`${subject.key}${String(subject.end)}`, subject]));
    for (const [end, close] of open.current) {
      if (!ends.has(end)) {
        close();
        open.current.delete(end);
      }
    }

    for (const [end, subject] of ends) {
      if (!open.current.has(end)) {
        open.current.set(end, lastLine(plugin, subject, (line) => {
          setLines((held) => (held.get(subject.key) === line ? held : new Map(held).set(subject.key, line)));
        }));
      }
    }
  }, [asked, plugin]);
  useEffect(() => {
    const reads = open.current;
    return () => {
      for (const close of reads.values()) {
        close();
      }

      reads.clear();
    };
  }, []);
  return lines;
}
