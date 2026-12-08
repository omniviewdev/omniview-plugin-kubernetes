import { Button, DiffView, EmptyState, HistoryList, KeyValue, Notice, TagList, type HistoryRow } from '@omniviewdev/kit';
import type { HistoryHostV1, ResourceReference } from '@omniviewdev/runtime/ui/v1';
import { useState } from 'react';

import { MASK } from '../kinds/detail/metadata';

import { momentText } from './format';
import styles from './history.module.css';
import type { Followed } from './recording';
import { useVersions, type VersionsRead } from './useVersions';
import { comparisonOf, factRows, factsOf, labelRows, rowsOf, type Chosen, type Rows } from './versions';
import { HISTORY, LAST_KNOWN, NOTICE, factWord } from './words';

// The History tab of an object's page: the versions the history holds of it, newest first, with the stretches nobody observed kept in their places; the one that is chosen, what was recorded in it and what changed against the version
// before it; and the way to the Graph page. It draws what the history answered and says how far to trust it (partly observed, cut, before the history starts, gaps that could not be read), and a kind that records identity and
// relationships only says so and draws no fact it does not have. The page gives it the handle and the object, and offers it only where the host follows the object's kind.

export type HistoryTabProps = {
  readonly history: HistoryHostV1;
  readonly reference: ResourceReference;
  /** What the host records of the object's kind. */
  readonly followed: Followed;
  /** The object's name, for the words that name the list and the comparison. */
  readonly name: string;
};

type Note = { readonly id: string; readonly tone: 'info' | 'warning'; readonly title?: string | undefined; readonly text: string };

/**
 * What makes the versions less than the whole truth, each as its own notice. Time nobody observed is said where it is, in the list, and the notice says how many such stretches are marked there: those of this object's own population in the
 * versions shown, and nothing else. What the host says of other populations, of a kind it lists scope by scope, or of a moment at the start of the history before the object's kind was first listed, is not a stretch of this object's history.
 */
function notesOf(followed: Followed, read: VersionsRead, stretches: number): readonly Note[] {
  const notes: Note[] = [];
  if (followed.details === 'sensitive') {
    notes.push({ id: 'sensitive', tone: 'info', ...NOTICE.sensitive });
  }

  if (followed.details === 'undeclared') {
    notes.push({ id: 'undeclared', tone: 'info', ...NOTICE.undeclared });
  }

  if (followed.state === 'interrupted') {
    notes.push({ id: 'interrupted', tone: 'warning', ...NOTICE.interrupted });
  }

  if (followed.state === 'starting') {
    notes.push({ id: 'starting', tone: 'info', ...NOTICE.starting });
  }

  if (!followed.connected) {
    notes.push({ id: 'disconnected', tone: 'warning', ...NOTICE.disconnected });
  }

  if (read.kind !== 'ready') {
    return notes;
  }

  if (stretches > 0) {
    notes.push({ id: 'unobserved', tone: 'info', title: NOTICE.unobserved.title, text: NOTICE.unobserved.text(stretches) });
  }

  if (read.coverage.beforeHistoryStart) {
    notes.push({ id: 'before-start', tone: 'info', ...NOTICE.beforeStart });
  }

  if (read.gapsRead !== 'ready') {
    notes.push({ id: 'gaps', tone: 'warning', ...NOTICE.gaps });
  }

  if (read.truncation.truncated) {
    notes.push({ id: 'cut', tone: 'warning', ...NOTICE.cut });
  }

  if (read.more === 'failed') {
    notes.push({ id: 'more', tone: 'warning', text: HISTORY.more.failed });
  }

  return notes;
}

/** The list of versions in each of its states: being read, failed, with nothing recorded, or the rows. */
function Versions({ read, model, name, selectedId, onSelect, onRetry, onMore }: { readonly read: VersionsRead; readonly model: Rows | undefined; readonly name: string; readonly selectedId: string | undefined; readonly onSelect: (id: string) => void; readonly onRetry: () => void; readonly onMore: () => void }) {
  const label = HISTORY.listLabel(name);
  if (read.kind === 'loading') {
    return <HistoryList state="loading" aria-label={label} />;
  }

  if (read.kind === 'failed') {
    return <HistoryList state="failed" aria-label={label} message={HISTORY.failed} onRetry={onRetry} />;
  }

  if (model === undefined || model.rows.length === 0) {
    const reason = read.coverage.beforeHistoryStart ? HISTORY.empty.beforeStart : HISTORY.empty.notObserved;
    return <HistoryList state="empty" aria-label={label} why={read.coverage.beforeHistoryStart ? 'before-start' : 'not-observed'} title={reason.title} text={reason.text} />;
  }

  const rows: readonly HistoryRow[] = model.rows;
  return (
    <HistoryList
      state="ready"
      aria-label={label}
      noun={HISTORY.noun}
      plural={HISTORY.plural}
      rows={rows}
      selectedId={selectedId}
      onSelect={onSelect}
      truncated={read.next === '' ? undefined : { atLeast: read.versions.length + 1, onLoadMore: onMore, loadingMore: read.more === 'loading' }}
    />
  );
}

/** The version that is chosen: when, what was recorded in it, and what changed against the one before. */
function VersionDetail({ chosen, title, sensitive, complete, name, onOpen, failure }: { readonly chosen: Chosen; readonly title: string; readonly sensitive: boolean; readonly complete: boolean; readonly name: string; readonly onOpen: () => void; readonly failure: string | undefined }) {
  const { entry, kind } = chosen;
  const { version } = entry;
  const removed = kind === 'removed';
  const when = removed
    ? version.toGap === ''
      ? HISTORY.detail.removedWhen(momentText(version.to))
      : HISTORY.detail.removedBetween(momentText(version.toGap), momentText(version.to))
    : version.fromGap === ''
      ? HISTORY.detail.began(momentText(version.from))
      : HISTORY.detail.foundAfterGap(momentText(version.fromGap), momentText(version.from));
  return (
    <>
      <div className={styles.head}>
        <div className={styles.heading}>
          <h3 className={styles.title}>{title}</h3>
          <p className={styles.when}>{when}</p>
        </div>
        <Button icon="network" onClick={onOpen}>
          {HISTORY.openInGraph}
        </Button>
      </div>
      {failure === undefined ? null : <Notice tone="warning">{HISTORY.openFailed(failure)}</Notice>}
      {removed ? <p className={styles.note}>{HISTORY.detail.removedAt}</p> : <Recorded entry={entry} sensitive={sensitive} complete={complete} name={name} />}
    </>
  );
}

function Recorded({ entry, sensitive, complete, name }: { readonly entry: Chosen['entry']; readonly sensitive: boolean; readonly complete: boolean; readonly name: string }) {
  const { version } = entry;
  const facts = factRows(version);
  const labels = labelRows(version);
  const comparison = comparisonOf(entry, sensitive, complete);
  const lastKnown = Object.keys(LAST_KNOWN).filter((fact) => Object.hasOwn(factsOf(version), fact));
  return (
    <>
      <section className={styles.section} aria-label={HISTORY.detail.recorded}>
        <h4 className={styles.sectionTitle}>{HISTORY.detail.recorded}</h4>
        {sensitive ? (
          <p className={styles.note}>{HISTORY.detail.factsNotRecorded}</p>
        ) : facts.length === 0 ? (
          <p className={styles.note}>{HISTORY.detail.noFacts}</p>
        ) : (
          <KeyValue rows={facts.map(({ label, value }) => ({ label, value }))} />
        )}
        {lastKnown.map((fact) => (
          <p key={fact} className={styles.note}>
            {HISTORY.detail.lastKnown(factWord(fact))}
          </p>
        ))}
      </section>
      <section className={styles.section} aria-label={HISTORY.detail.labels}>
        {sensitive ? (
          <>
            <h4 className={styles.sectionTitle}>{HISTORY.detail.labels}</h4>
            <p className={styles.note}>{HISTORY.detail.labelsNotRecorded}</p>
          </>
        ) : labels.length === 0 ? (
          <>
            <h4 className={styles.sectionTitle}>{HISTORY.detail.labels}</h4>
            <p className={styles.note}>{HISTORY.detail.noLabels}</p>
          </>
        ) : (
          <>
            <h4 className={styles.sectionTitle}>{HISTORY.detail.labels}</h4>
            <TagList label={HISTORY.detail.labels} items={labels.map(({ key, value }) => ({ key, value: value ?? MASK }))} />
            {labels.some(({ value }) => value === undefined) ? <p className={styles.note}>{HISTORY.detail.nameOnly}</p> : null}
          </>
        )}
      </section>
      <section className={styles.section} aria-label={HISTORY.diff.label(name)}>
        {comparison.kind === 'none' ? (
          <p className={styles.note}>{HISTORY.detail[comparison.why]}</p>
        ) : (
          <DiffView state="ready" aria-label={HISTORY.diff.label(name)} before={comparison.before} after={comparison.after} groups={comparison.groups} />
        )}
      </section>
    </>
  );
}

export function HistoryTab({ history, reference, followed, name }: HistoryTabProps) {
  const { read, retry, loadMore } = useVersions(history, reference);
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const sensitive = followed.details === 'sensitive';
  const complete = read.kind === 'ready' && read.next === '';
  const model = read.kind === 'ready' ? rowsOf({ versions: read.versions, gaps: read.gaps, historyStart: read.coverage.historyStart, complete, sensitive }) : undefined;
  const selectedId = picked !== undefined && model?.chosen.has(picked) === true ? picked : model?.first;
  const chosen = selectedId === undefined ? undefined : model?.chosen.get(selectedId);
  const title = selectedId === undefined ? undefined : model?.rows.find((row) => row.id === selectedId && row.kind === 'change');
  const notes = notesOf(followed, read, model === undefined ? 0 : model.rows.filter((row) => row.kind === 'gap').length);

  const open = (): void => {
    if (chosen === undefined) {
      return;
    }

    // The newest version is the object as it is now; any other is the object as it was when that version began.
    const at = chosen.kind === 'version' && selectedId === model?.first ? undefined : chosen.entry.version.from;
    const result = history.show({ reference, ...(at === undefined ? {} : { at }) });
    setFailure(result.ok ? undefined : result.reason);
  };

  return (
    <div className={styles.tab}>
      {notes.length === 0 ? null : (
        <div className={styles.notices}>
          {notes.map(({ id, tone, title: heading, text }) => (
            <Notice key={id} tone={tone} title={heading}>
              {text}
            </Notice>
          ))}
        </div>
      )}
      <div className={read.kind === 'ready' ? styles.split : styles.list}>
        <div className={styles.list}>
          <Versions read={read} model={model} name={name} selectedId={selectedId} onSelect={setPicked} onRetry={retry} onMore={loadMore} />
        </div>
        {read.kind !== 'ready' ? null : (
          <div className={styles.detail}>
            {chosen === undefined || title === undefined || title.kind !== 'change' ? (
              <EmptyState icon="history" title={HISTORY.noneSelected.title} hint={HISTORY.noneSelected.hint} compact />
            ) : (
              <VersionDetail chosen={chosen} title={title.title} sensitive={sensitive} complete={complete} name={name} onOpen={open} failure={failure} />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
