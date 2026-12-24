import { Button, EmptyState, EventList, Link, Notice, SegmentedControl, Text } from '@omniviewdev/kit';
import { useSignalEvents, type HostRecord, type SignalEventRow, type SignalEvents } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState, type ReactNode } from 'react';

import styles from './events.module.css';
import { followed } from './state';

// The events of one object, as the plugin's `events` signal reads them: of this object alone (the server selects them), newest first, live, and only while the tab is shown. The list is the kit's, which mounts a
// screenful of however many there are; the message of a chosen event is under it, whole.

type Filter = 'all' | 'warnings' | 'normal';

const EMPTY: Readonly<Record<Filter, string>> = { all: 'No events.', warnings: 'No warnings.', normal: 'No Info events.' };

/** What the page says in place of the list, or beside it, of a read that gave nothing or stopped. The source's own words are not shown. */
function problem({ phase, error, refresh }: SignalEvents): ReactNode {
  if (phase === 'error') {
    return error?.code === 'FORBIDDEN'
      ? <EmptyState compact icon="lock" title="You do not have permission to read events here" />
      : <EmptyState compact icon="activity" title="Events could not be read" action={{ label: 'Try again', onSelect: refresh }} />;
  }

  return undefined;
}

interface Props {
  readonly pluginID: string;
  readonly record: HostRecord;
  /** The object makes Pods: their events are not in this list, and the tab says where they are. */
  readonly makesPods?: boolean;
}

/**
 * An event as the object's own page lists it: the page is the object, so its name is not said on each row. An event of one of its containers says which: the backend writes the container in the row's id, on a line of its own
 * (`pkg/plugin/signals/events.go`, `containerOf`), because the host's rows of events have no place for it.
 */
function onItsPage(event: SignalEventRow, name: string): SignalEventRow {
  const container = event.id.split('\n')[1];
  const subject = container === undefined ? (event.subject === name ? undefined : event.subject) : `container ${container}`;
  return subject === event.subject ? event : { ...event, subject };
}

function EventsBody({ pluginID, record, makesPods = false }: Props) {
  const read = useSignalEvents({ subject: { pluginId: pluginID, route: record.route, reference: record.record.reference }, signal: 'events' });
  const { phase, incomplete, refresh } = read;
  const name = record.record.reference.address.id;
  const { events: heard, stopped } = useMemo(() => followed(read.events), [read.events]);
  const events = useMemo(() => heard.map((event) => onItsPage(event, name)), [heard, name]);
  const [filter, setFilter] = useState<Filter>('all');
  const [chosen, choose] = useState<string | undefined>(undefined);
  const warnings = useMemo(() => events.filter((event) => event.severity === 'warning'), [events]);
  const shown = useMemo(() => {
    if (filter === 'all') {
      return events;
    }

    return filter === 'warnings' ? warnings : events.filter((event) => event.severity !== 'warning');
  }, [events, warnings, filter]);
  const selected = chosen === undefined ? undefined : shown.find((event) => event.id === chosen);
  const failed = problem(read);

  return (
    <div className={styles.tab}>
      {makesPods ? (
        <Text tone="muted">
          Only the events of this object are listed. What it makes (Pods, and ReplicaSets or Jobs) has events of its own, such as why a Pod could not be made: open
          {' '}<Link to={{ page: 'pods' }}>Pods</Link>, <Link to={{ page: 'replicasets' }}>ReplicaSets</Link> or <Link to={{ page: 'jobs' }}>Jobs</Link>.
        </Text>
      ) : null}
      {failed ?? (
        <>
          <div>
            <SegmentedControl
              label="Type of events"
              value={filter}
              onValueChange={setFilter}
              options={[{ value: 'all', label: 'All' }, { value: 'warnings', label: `Warnings (${warnings.length.toLocaleString('en-US')})` }, { value: 'normal', label: 'Info' }]}
            />
          </div>
          {stopped ? <Notice tone="warning" live="status">New events are not being followed. Trying again.</Notice> : null}
          {incomplete ? <Notice tone="warning" live="status">Some events are not listed.</Notice> : null}
          {phase === 'ended' ? <Notice tone="info" title="New events are no longer followed." actions={<Button size="compact" onClick={refresh}>Try again</Button>} /> : null}
          <div className={styles.list}>
            <EventList aria-label="Events" events={shown} selectedId={selected?.id} onSelect={choose} emptyText={phase === 'loading' ? 'Loading events.' : EMPTY[filter]} />
          </div>
          {selected === undefined ? null : (
            <div className={styles.chosen}>
              <Text tone="muted">{selected.reason}</Text>
              <Text selectable>{selected.message}</Text>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function ObjectEvents({ pluginID, record }: Pick<Props, 'pluginID' | 'record'>) {
  return <EventsBody pluginID={pluginID} record={record} />;
}

export function WorkloadEvents({ pluginID, record }: Pick<Props, 'pluginID' | 'record'>) {
  return <EventsBody pluginID={pluginID} record={record} makesPods />;
}
