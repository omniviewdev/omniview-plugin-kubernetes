import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useState } from 'react';

import { FRAME } from './excerpt';
import { openPodExcerpt } from './target';

// The last thing a stopped container said, one line of it, for a page that names several Pods. A trace ends in frames, so the last line that is no frame is taken. The sessions are read once and follow nothing; what is
// read is drawn and not kept: a log can hold a secret.

export type LastLineSubject = {
  /** Names what was read: another end of the container has another. */
  readonly key: string;
  readonly record: HostRecord;
  readonly name: string;
  readonly container: string;
  readonly previous: boolean;
};

const MOST = 1000;
const NONE: ReadonlyMap<string, string> = new Map();

export function useLastLines(plugin: string, subjects: readonly LastLineSubject[]): ReadonlyMap<string, string> {
  const wanted = subjects.map(({ key }) => key).join('\n');
  // The sessions are opened for another set of ends, and not for another version of the same Pods.
  const [asked, setAsked] = useState({ wanted, subjects });
  if (asked.wanted !== wanted) {
    setAsked({ wanted, subjects });
  }

  const [lines, setLines] = useState(NONE);
  useEffect(() => {
    const closes = asked.subjects.map(({ key, record, name, container, previous }) => {
      const session = openPodExcerpt({ plugin, record, name, container, previous, follow: false });
      let said: string | undefined;
      let framed: string | undefined;
      const take = () => {
        for (let batch = session.read(MOST); ; batch = session.read(MOST)) {
          for (const { origin, text } of batch.lines) {
            if (origin === 'system' || text.trim() === '') {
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
          setLines((held) => (held.get(key) === last ? held : new Map(held).set(key, last)));
        }
      };
      const leave = session.subscribe(take);
      take();
      return () => {
        leave();
        void session.close().catch(() => undefined);
      };
    });
    return () => {
      closes.forEach((close) => {
        close();
      });
    };
  }, [asked, plugin]);
  return lines;
}
