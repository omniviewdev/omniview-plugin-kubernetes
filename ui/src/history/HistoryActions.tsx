import { Badge, Button, Notice } from '@omniviewdev/kit';
import { ErrorTypes, parseAppError, type GraphPageActionRun, type GraphPageActionRunsResult, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useRef, useState } from 'react';

import { momentText } from './format';
import styles from './history.module.css';
import { useMoves, type PageGraph } from './pageGraph';
import { ACTIONS, HISTORY, MARKS } from './words';

type Phase = 'idle' | 'loading' | 'failed';
type Ready = {
  readonly kind: 'ready';
  readonly page: GraphPageActionRunsResult;
  readonly generation: number;
  readonly browsing: boolean;
  readonly more: Phase;
  readonly refresh: Phase | 'deferred';
};
type Read = Ready | { readonly kind: 'loading' | 'failed' };
type Commands = {
  readonly more: (shownGeneration: number) => void;
  readonly refresh: () => void;
  /** The history around the object changed, or with `recording` what is recorded of it. */
  readonly changed: (recording: boolean) => void;
  readonly live: (live: boolean) => void;
};

const LOADING = { kind: 'loading' } as const;
const FAILED = { kind: 'failed' } as const;
const REFUSED = new Set<string>([
  ErrorTypes.RESOURCE_UNAUTHORIZED,
  ErrorTypes.RESOURCE_FORBIDDEN,
  ErrorTypes.RESOURCE_NOT_FOUND,
  ErrorTypes.RESOURCE_RESET_REQUIRED,
  ErrorTypes.CONNECTION_FAILED,
]);

function invalidatesAccess(error: unknown): boolean {
  const { type, status } = parseAppError(error);
  return status === 401 || status === 403 || REFUSED.has(type);
}

function appendPage(previous: GraphPageActionRunsResult, answer: GraphPageActionRunsResult): GraphPageActionRunsResult {
  if (previous.runs.length === 0) {
    return answer;
  }
  return { runs: answer.runs.length === 0 ? previous.runs : [...previous.runs, ...answer.runs], next: answer.next, skipped: previous.skipped.length > 0 ? previous.skipped : answer.skipped };
}

function Run({ run }: { readonly run: GraphPageActionRun }) {
  const effect = run.role !== 'affected' ? undefined : run.disposition === 'uncertain' ? ACTIONS.uncertain : ACTIONS.affected;
  return (
    <li className={styles.run}>
      <strong className={styles.runName}>{run.title ?? (run.removed ? ACTIONS.notOffered(run.actionID) : run.actionID)}</strong>
      <div className={`${styles.when} ${styles.runFacts}`}>
        <span>{run.actorKind === 'agent' ? ACTIONS.agent(run.sessionLabel) : ACTIONS.person}</span>
        <span>{momentText(run.finished)}</span>
        <span>{ACTIONS.outcomes[run.outcome]}</span>
        {effect === undefined ? null : <span>{effect}</span>}
        {run.incomplete ? <span>{ACTIONS.incomplete}</span> : null}
      </div>
    </li>
  );
}

/** Action runs belong to the resource incarnation, not to a picked version or its time. */
export function HistoryActions({ graph, reference }: { readonly graph: PageGraph; readonly reference: ResourceReference }) {
  const [read, setRead] = useState<Read>(LOADING);
  const generation = useRef(0);
  const commands = useRef<Commands | undefined>(undefined);
  const moves = useMoves(graph, reference);
  const seen = useRef(moves);

  useEffect(() => {
    let live = false;
    let visible: Ready | undefined;
    let active: AbortController | undefined;
    let queuedRefresh: 'none' | 'auto' | 'manual' = 'manual';
    let queuedMore = false;

    const publish = (next: Read) => {
      visible = next.kind === 'ready' ? next : undefined;
      setRead(next);
    };

    const cancel = () => {
      const previous = active;
      active = undefined;
      previous?.abort();
    };

    // Serialize the reads. A click waiting on page one uses its new cursor and goes
    // before any background refresh. Commits cannot abort accepted page requests.
    function drain() {
      if (active !== undefined) {
        return;
      }
      if (queuedMore) {
        queuedMore = false;
        if (visible !== undefined && visible.page.next !== '') {
          void request(visible);
          return;
        }
      }
      if (queuedRefresh === 'manual' || (queuedRefresh === 'auto' && live && visible?.browsing !== true)) {
        queuedRefresh = 'none';
        void request();
      }
    }

    async function request(append?: Ready) {
      const mine = new AbortController();
      active = mine;
      if (append === undefined) {
        if (visible === undefined) {
          publish(LOADING);
        } else if (visible.refresh !== 'loading') {
          publish({ ...visible, refresh: 'loading' });
        }
      }
      try {
        const target = { pluginID: graph.pluginID, route: graph.route, reference };
        const answer = await graph.host.actionRuns(append === undefined ? { target } : { target, cursor: append.page.next }, { signal: mine.signal });
        if (!mine.signal.aborted) {
          const page = append === undefined ? answer : appendPage(append.page, answer);
          const browsing = append !== undefined;
          publish({
            kind: 'ready',
            page,
            generation: ++generation.current,
            browsing,
            more: queuedMore && page.next !== '' ? 'loading' : 'idle',
            refresh: browsing && queuedRefresh === 'auto' ? 'deferred' : queuedRefresh !== 'none' ? 'loading' : append?.refresh ?? 'idle',
          });
        }
      } catch (error) {
        if (!mine.signal.aborted) {
          const revoked = invalidatesAccess(error);
          if (visible !== undefined && !revoked) {
            publish(append === undefined ? { ...visible, refresh: 'failed' } : { ...visible, more: 'failed' });
          } else {
            generation.current += 1;
            queuedMore = false;
            if (revoked) {
              queuedRefresh = 'none';
            }
            publish(FAILED);
          }
        }
      } finally {
        if (active === mine) {
          active = undefined;
          drain();
        }
      }
    }

    commands.current = {
      more: (shownGeneration) => {
        if (shownGeneration !== generation.current || visible === undefined || visible.more === 'loading' || visible.page.next === '') {
          return;
        }
        queuedMore = true;
        publish({ ...visible, more: 'loading' });
        drain();
      },
      refresh: () => {
        queuedRefresh = 'manual';
        if (visible !== undefined && visible.refresh !== 'loading') {
          publish({ ...visible, refresh: 'loading' });
        }
        drain();
      },
      changed: (revoked) => {
        // Fence clicks against old renders immediately. Only a change of what is
        // recorded revokes already authorized rows and aborts in-flight reads.
        const refreshed = ++generation.current;
        if (revoked) {
          cancel();
          // Read at once, whether or not the page is told of changes: there is nothing left to show.
          queuedRefresh = 'manual';
          queuedMore = false;
          publish(LOADING);
        } else {
          if (queuedRefresh !== 'manual') {
            queuedRefresh = 'auto';
          }
          if (visible !== undefined) {
            // A background first page would replace the older pages under the reader.
            const defer = visible.browsing && visible.refresh !== 'loading';
            publish({ ...visible, generation: refreshed, refresh: defer ? 'deferred' : 'loading' });
          }
        }
        drain();
      },
      live: (told) => {
        live = told;
        drain();
      },
    };

    live = seen.current.live;
    drain();
    return () => {
      commands.current = undefined;
      cancel();
      generation.current += 1;
    };
  }, [graph, reference]);

  useEffect(() => {
    const before = seen.current;
    seen.current = { ...moves, recorded: moves.recorded ?? before.recorded };
    if (before.live !== moves.live) {
      commands.current?.live(moves.live);
    }

    // The first answer is what there was when the rows were read, not a change of it.
    const revoked = before.recorded !== undefined && moves.recorded !== undefined && before.recorded !== moves.recorded;
    if (revoked || before.data !== moves.data) {
      commands.current?.changed(revoked);
    }
  });

  return (
    <section className={styles.section} aria-label={ACTIONS.title}>
      <div className={styles.sectionHead}>
        <h3 className={styles.sectionTitle}>{ACTIONS.title}</h3>
        {read.kind === 'ready' && read.page.skipped.length > 0 ? <Badge icon="circle-half" tone="warning" label={MARKS.partial.label} detail={ACTIONS.skipped} /> : null}
      </div>
      {read.kind === 'loading' ? <p className={styles.when} role="status">{ACTIONS.loading}</p> : null}
      {read.kind === 'failed' ? (
        <Notice tone="error" title={ACTIONS.failed} live="alert" actions={<Button size="compact" onClick={() => commands.current?.refresh()}>{HISTORY.retry}</Button>} />
      ) : null}
      {read.kind === 'ready' ? (
        <>
          {read.page.runs.length > 0 ? (
            <ul className={styles.runList}>
              {read.page.runs.map((run) => <Run key={run.runID} run={run} />)}
            </ul>
          ) : read.page.next === '' ? <p className={styles.when}>{ACTIONS.empty}</p> : null}
          {read.refresh === 'loading' ? (
            <p className={styles.when} role="status">{ACTIONS.refreshing}</p>
          ) : read.refresh === 'failed' ? (
            <Notice tone="error" title={ACTIONS.refreshFailed} live="alert" actions={<Button size="compact" onClick={() => commands.current?.refresh()}>{ACTIONS.retryRefresh}</Button>} />
          ) : read.refresh === 'deferred' ? (
            <Notice title={ACTIONS.changed} live="status" actions={<Button size="compact" onClick={() => commands.current?.refresh()}>{ACTIONS.refresh}</Button>} />
          ) : null}
          {read.more === 'failed' ? (
            <Notice tone="error" title={ACTIONS.moreFailed} live="alert" actions={<Button size="compact" onClick={() => commands.current?.more(read.generation)}>{HISTORY.retry}</Button>} />
          ) : read.page.next !== '' ? (
            <div className={styles.runFooter}>
              <Button size="compact" icon="chevron-down" busy={read.more === 'loading'} onClick={() => commands.current?.more(read.generation)}>{ACTIONS.more}</Button>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
