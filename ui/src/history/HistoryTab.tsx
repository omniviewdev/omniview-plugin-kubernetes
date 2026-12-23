import { Badge, DiffView, HistoryList, KeyValue, TagList, type HistoryRow } from '@omniviewdev/kit';
import type { ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useState } from 'react';

import { MASK } from '../kinds/detail/metadata';

import { HistoryGuide } from './guides';
import styles from './history.module.css';
import { HistoryActions } from './HistoryActions';
import { historyBanner, historyMarks } from './marks';
import type { PageGraph } from './pageGraph';
import { BannerView, Clearing, Marks, Moment, NotLive, OpenInGraph, Waiting } from './parts';
import type { Followed } from './recording';
import { useVersions, type VersionsRead } from './useVersions';
import { comparisonOf, factRows, labelRows, rowsOf, type Chosen, type Rows } from './versions';
import { HISTORY, MARKS } from './words';

// The History tab of an object's page: the versions the history holds of it, newest first, with the stretches nobody observed kept in their places; the one that is chosen, what was recorded in it and what changed against the version
// before it; and the way to the Graph page. It draws what the history answered and how far to trust it with marks and not with sentences (a hatched divider for time nobody observed, a `~` for a time known only as a stretch, a start tick, a
// shield for a kind that records identity only, a half-filled dot for a record that is partial, a plus for a list that was cut, the kit's stale mark for a tab the host does not tell of changes), and the words of each are its tip and the rows of
// the guide at the end of the toolbar. It reads when it is shown and again when the host says that the history changed, and on no other cause. A kind that records identity and relationships only draws no fact it does not have. The page gives it the
// handle and the object, and offers it only where the host follows the object's kind.

export type HistoryTabProps = {
  readonly graph: PageGraph;
  readonly reference: ResourceReference;
  /** What the host records of the object's kind. */
  readonly followed: Followed;
  /** The object's name, for the words that name the list and the comparison. */
  readonly name: string;
};

/** The list of versions in each of its states: being read, starting, failed, with nothing recorded, or the rows. */
function Versions({ read, model, name, selectedId, onSelect, onRetry, onMore }: { readonly read: VersionsRead; readonly model: Rows | undefined; readonly name: string; readonly selectedId: string | undefined; readonly onSelect: (id: string) => void; readonly onRetry: () => void; readonly onMore: () => void }) {
  const label = HISTORY.listLabel(name);
  if (read.kind === 'loading') {
    return <HistoryList state="loading" aria-label={label} />;
  }

  if (read.kind === 'starting') {
    return <Waiting mark={MARKS.starting} />;
  }

  if (read.kind === 'failed') {
    return <HistoryList state="failed" aria-label={label} onRetry={onRetry} />;
  }

  if (model === undefined || model.rows.length === 0) {
    const beforeStart = read.coverage.beforeHistoryStart;
    return <HistoryList state="empty" aria-label={label} why={beforeStart ? 'before-start' : 'not-observed'} title={beforeStart ? HISTORY.empty.beforeStart : HISTORY.empty.notObserved} />;
  }

  const rows: readonly HistoryRow[] = model.rows;
  // A list that holds part of what exists says so with the plus of its count: the host has more pages, or it stopped at a bound and has no more to give.
  const cut = read.next !== '' || read.truncation.truncated;
  return (
    <HistoryList
      state="ready"
      aria-label={label}
      noun={HISTORY.noun}
      plural={HISTORY.plural}
      rows={rows}
      selectedId={selectedId}
      onSelect={onSelect}
      truncated={cut ? { atLeast: read.versions.length + 1, ...(read.next === '' ? {} : { onLoadMore: onMore, loadingMore: read.more === 'loading' }) } : undefined}
    />
  );
}

/** What was recorded in a version, and what changed against the one before it. A kind that records identity only has nothing of either, and a version with nothing before it to compare with draws no comparison. */
function Recorded({ entry, complete, name }: { readonly entry: Chosen['entry']; readonly complete: boolean; readonly name: string }) {
  const { version } = entry;
  const facts = factRows(version);
  const labels = labelRows(version);
  const comparison = comparisonOf(entry, false, complete);
  const nameOnly = labels.filter(({ value }) => value === undefined).length;
  return (
    <>
      {facts.length === 0 ? null : (
        <section className={styles.section} aria-label={HISTORY.detail.facts}>
          <h4 className={styles.sectionTitle}>{HISTORY.detail.facts}</h4>
          <KeyValue
            rows={facts.map(({ label, value, lastKnown }) => ({
              label,
              value: lastKnown ? (
                <span className={styles.value}>
                  {value}
                  <Badge icon="circle-half" label={MARKS.partial.label} detail={HISTORY.detail.lastKnown(label)} />
                </span>
              ) : (
                value
              ),
            }))}
          />
        </section>
      )}
      {labels.length === 0 ? null : (
        <section className={styles.section} aria-label={HISTORY.detail.labels}>
          <div className={styles.sectionHead}>
            <h4 className={styles.sectionTitle}>{HISTORY.detail.labels}</h4>
            {nameOnly === 0 ? null : <Badge icon="lock" count={nameOnly} label={MARKS.nameOnly.label} detail={MARKS.nameOnly.detail} />}
          </div>
          <TagList label={HISTORY.detail.labels} items={labels.map(({ key, value }) => ({ key, value: value ?? MASK }))} />
        </section>
      )}
      {comparison.kind === 'none' ? null : (
        <section className={styles.section} aria-label={HISTORY.diff.label(name)}>
          <DiffView state="ready" aria-label={HISTORY.diff.label(name)} before={comparison.before} after={comparison.after} groups={comparison.groups} />
        </section>
      )}
    </>
  );
}

/** The version that is chosen: what it is called, when it began (or when the object was removed), what was recorded in it and what changed against the one before. */
function VersionDetail({ chosen, title, sensitive, complete, name }: { readonly chosen: Chosen; readonly title: string; readonly sensitive: boolean; readonly complete: boolean; readonly name: string }) {
  const { entry, kind } = chosen;
  const { version } = entry;
  const removed = kind === 'removed';
  return (
    <>
      <div className={styles.head}>
        <h3 className={styles.title}>{title}</h3>
        <p className={styles.when}>{removed ? <Moment at={version.to} gap={version.toGap} after={HISTORY.detail.removedAfterGap} /> : <Moment at={version.from} gap={version.fromGap} after={HISTORY.detail.foundAfterGap} />}</p>
      </div>
      {removed || sensitive ? null : <Recorded entry={entry} complete={complete} name={name} />}
    </>
  );
}

function HistoryBody({ graph, reference, followed, name }: HistoryTabProps) {
  const { read, live, retry, loadMore } = useVersions(graph, reference);
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const sensitive = followed.details === 'sensitive';
  const complete = read.kind === 'ready' && read.next === '';
  const model = read.kind === 'ready' ? rowsOf({ versions: read.versions, gaps: read.gaps, historyStart: read.coverage.historyStart, complete, sensitive }) : undefined;
  const selectedId = picked !== undefined && model?.chosen.has(picked) === true ? picked : model?.first;
  const chosen = selectedId === undefined ? undefined : model?.chosen.get(selectedId);
  const title = selectedId === undefined ? undefined : model?.rows.find((row) => row.id === selectedId && row.kind === 'change');
  const banner = historyBanner(read, loadMore);
  const listed = model !== undefined && model.rows.length > 0;
  const runs = reference.incarnation !== undefined && reference.incarnation !== '';
  const split = listed || runs;

  const open = (): void => {
    if (chosen === undefined) {
      return;
    }

    // The newest version is the object as it is now; any other is the object as it was when that version began.
    const at = chosen.kind === 'version' && selectedId === model?.first ? undefined : chosen.entry.version.from;
    const result = graph.host.show({ target: { pluginID: graph.pluginID, route: graph.route, reference }, ...(at === undefined ? {} : { at }) });
    setFailure(result.ok ? undefined : result.reason);
  };

  return (
    <div className={styles.tab}>
      <div className={styles.toolbar}>
        <NotLive live={live} />
        <Marks marks={historyMarks(followed, read)} />
        <div className={styles.actions}>
          {chosen === undefined ? null : <OpenInGraph onOpen={open} failure={failure} />}
          <HistoryGuide />
        </div>
      </div>
      {banner === undefined ? null : <BannerView banner={banner} />}
      <div className={split ? styles.split : styles.list}>
        <div className={styles.list}>
          <Versions
            read={read}
            model={model}
            name={name}
            selectedId={selectedId}
            onSelect={(id) => {
              setPicked(id);
              setFailure(undefined);
            }}
            onRetry={retry}
            onMore={loadMore}
          />
        </div>
        {split ? (
          <div className={styles.detail}>
            {chosen === undefined || title?.kind !== 'change' ? null : (
              <VersionDetail chosen={chosen} title={title.title} sensitive={sensitive} complete={complete} name={name} />
            )}
            {runs ? <HistoryActions graph={graph} reference={reference} /> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The History tab. While the host is clearing the connection's history nothing is read from it and the tab says so, with the glyph and the word the Graph page uses; the body that reads is another component, so that it begins its reads when the
 * clearing ends, and not before.
 */
export function HistoryTab(props: HistoryTabProps) {
  return props.followed.state === 'clearing' ? <Clearing guide={<HistoryGuide />} /> : <HistoryBody {...props} />;
}
