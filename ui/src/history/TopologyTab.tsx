import { adjacentChange, GraphCanvas, GraphViewToggle, isRangePresetValue, TimeAxis, type GraphLegend, type GraphTime, type GraphView, type TimeBand } from '@omniviewdev/kit';
import type { ResourceReference } from '@omniviewdev/runtime/ui/v2';
import { useMemo, useState } from 'react';

import { whereAt } from './axis';
import { momentText } from './format';
import { TopologyGuide } from './guides';
import styles from './history.module.css';
import { kindNameOf } from './kindNames';
import { topologyBanner, topologyCounts, topologyMarks } from './marks';
import type { PageGraph } from './pageGraph';
import { BannerView, Clearing, Marks, NotLive, OpenInGraph, Waiting } from './parts';
import type { Followed } from './recording';
import { lastKnown } from './topology';
import { DEPTH, useTopology, type Topology, type TopologyView } from './useTopology';
import { MARKS, TOPOLOGY } from './words';

// The Topology tab of an object's page: the resources around it and the relationships between them, drawn on the kit's canvas, with a small time strip under it to look at the past. The graph is live (it is read again when the host says the history
// changed, and on no other cause, and the strip says so with its live mark) or as of an instant, and the one banner over the tab is that instant with the way back. Rings and Structure draw the same read, and a refresh does not ask the canvas to fit
// again. What makes the graph less than the whole truth is a mark and not a sentence (a half-filled dot for what was not observed, the plus of a count that was cut, the hatching of a time
// nobody watched, the kit's stale mark for a tab the host does not tell of changes), and a resource the history could not see at that time is drawn as the last state it was seen in, never as present. The words of each mark are its tip and the rows of
// the guide at the end of the toolbar.

export type TopologyTabProps = {
  readonly page: PageGraph;
  readonly reference: ResourceReference;
  /** What the host records of the object's kind: the tab marks a kind that is only partly observed. */
  readonly followed: Followed;
  /** The object's name, for the words that name the canvas. */
  readonly name: string;
  /** The instant the history begins at, from what the host recorded of the connection: empty when it is not known. */
  readonly historyStart: string;
};

const LEGEND: GraphLegend = {
  title: TOPOLOGY.key,
  entries: [
    { kind: 'node', state: 'present', label: TOPOLOGY.keyExists },
    { kind: 'node', state: 'removed', label: TOPOLOGY.keyRemoved },
    { kind: 'node', state: 'last-seen', label: TOPOLOGY.keyLastSeen },
  ],
};

function bandsOfAxis(topology: Topology): readonly TimeBand[] | undefined {
  return topology.axis.coverage.kind === 'ready' ? topology.axis.coverage.bands : undefined;
}

type Empty = 'early' | 'unobserved' | 'empty';

/** What a read that holds nothing but the object says. Before the history starts nothing is known, and an object that was not observed has no relationships known to be absent: neither says "No relationships". What of the surroundings was not observed is a mark of the toolbar. */
function emptyOf({ graph }: Topology, early: boolean, lastSeen: boolean): Empty | undefined {
  if (graph.kind !== 'ready' || graph.scene.nodes.length > 1 || graph.scene.edges.length > 0) {
    return undefined;
  }

  if (early) {
    return 'early';
  }

  const centre = graph.scene.nodes[0];
  return lastSeen || centre?.state === 'unknown' || centre?.state === 'last-seen' ? 'unobserved' : 'empty';
}

function Canvas({ topology, name, time, empty, lastSeen, view, onView }: { readonly topology: TopologyView; readonly name: string; readonly time: GraphTime; readonly empty: Empty | undefined; readonly lastSeen: boolean; readonly view: GraphView; readonly onView: (view: GraphView) => void }) {
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const { graph: read, structure, direction, onDirectionChange, onCollapse, fit } = topology;
  const graph = useMemo(() => (read.kind === 'ready' && lastSeen ? { ...read, scene: lastKnown(read.scene) } : read), [read, lastSeen]);
  const label = topology.at === 'live' ? TOPOLOGY.canvas(name) : TOPOLOGY.canvasPast(name, momentText(topology.at));
  if (graph.kind === 'loading') {
    return <GraphCanvas state="loading" label={label} time={time} />;
  }

  if (graph.kind === 'starting') {
    return <Waiting mark={MARKS.starting} />;
  }

  if (graph.kind === 'failed') {
    return <GraphCanvas state="failed" label={label} time={time} title={TOPOLOGY.loadingFailed} onRetry={topology.retryGraph} />;
  }

  if (empty !== undefined) {
    return empty === 'early' ? <GraphCanvas state="empty" label={label} time={time} icon="history" title={TOPOLOGY.beforeStart} /> : <GraphCanvas state="empty" label={label} time={time} title={empty === 'unobserved' ? MARKS.notObserved.label : TOPOLOGY.empty} />;
  }

  const { scene } = graph;
  const flow = structure.layout === 'flow';

  return (
    <GraphCanvas
      state="ready"
      label={label}
      time={time}
      nodes={scene.nodes}
      edges={scene.edges}
      kinds={scene.kinds}
      nouns={{ node: TOPOLOGY.nodes, edge: TOPOLOGY.edges }}
      centreId={scene.centreId}
      selectedId={selected}
      layout={structure.layout}
      groups={scene.groups}
      boundaries={scene.boundaries}
      lanes={scene.lanes}
      spine={scene.spine}
      direction={flow ? direction : undefined}
      onDirectionChange={flow ? onDirectionChange : undefined}
      onCollapse={flow ? onCollapse : undefined}
      steps={DEPTH}
      fit={fit}
      legend={LEGEND}
      view={view}
      viewToggle="external"
      onSelect={setSelected}
      onViewChange={onView}
    />
  );
}

function TopologyBody({ page, reference, followed, name, historyStart }: TopologyTabProps) {
  const topology = useTopology({ page, reference, historyStart, kindName: kindNameOf });
  const [view, setView] = useState<GraphView>('graph');
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const { axis, at } = topology;
  const bands = bandsOfAxis(topology);
  const where = at === 'live' ? 'observed' : whereAt(bands, at);
  const banner = topologyBanner(topology, where);
  const early = banner?.id === 'before-start';
  const time: GraphTime = at === 'live' ? 'live' : banner?.id === 'gap' || early ? 'gap' : 'past';
  const lastSeen = time === 'gap' || (time === 'live' && (!followed.connected || followed.state === 'interrupted'));
  const empty = emptyOf(topology, early, lastSeen);
  const changes = axis.changes;
  const counts = empty === 'early' || empty === 'unobserved' ? [] : topologyCounts(topology);

  const open = (): void => {
    const result = page.host.show({ target: { pluginID: page.pluginID, route: page.route, reference }, ...(at === 'live' ? {} : { at }) });
    setFailure(result.ok ? undefined : result.reason);
  };

  return (
    <div className={styles.tab}>
      <div className={styles.toolbar}>
        {topology.graph.kind === 'ready' && empty === undefined ? <GraphViewToggle label={TOPOLOGY.view} view={view} onViewChange={setView} structure={topology.structure} /> : null}
        <NotLive live={topology.live} />
        <Marks marks={topologyMarks(topology, followed, banner)} />
        <div className={styles.actions}>
          <OpenInGraph onOpen={open} failure={failure} />
          <TopologyGuide />
        </div>
      </div>
      {banner === undefined ? null : <BannerView banner={banner} />}
      <div className={styles.canvas}>
        <Canvas topology={topology} name={name} time={time} empty={empty} lastSeen={lastSeen} view={view} onView={setView} />
      </div>
      <div className={styles.axis}>
        <TimeAxis
          size="compact"
          label={TOPOLOGY.axis.label}
          range={topology.range}
          bands={bands}
          density={changes.kind === 'ready' ? changes.density : undefined}
          bucketMinutes={topology.bucketMinutes}
          value={at === 'live' ? 'live' : at}
          now={topology.now}
          zone={topology.zone}
          busy={topology.busy}
          loading={((axis.coverage.kind === 'loading' || axis.coverage.kind === 'starting') && bands === undefined) || changes.kind === 'loading' || changes.kind === 'starting'}
          changeAt={changes.kind === 'ready' ? (from, direction) => adjacentChange(changes.times, from, direction) : undefined}
          rangePreset={topology.preset}
          onRangeChange={(preset) => {
            if (isRangePresetValue(preset)) {
              topology.setPreset(preset);
            }
          }}
          onZoneChange={topology.setZone}
          onRetry={topology.retryAxis}
          onCommit={(_end, instant) => {
            topology.setAt(instant);
          }}
        />
      </div>
      {counts.length === 0 ? null : (
        <div className={styles.status}>
          <Marks marks={counts} />
        </div>
      )}
    </div>
  );
}

/**
 * The Topology tab. While the host is clearing the connection's history nothing is read from it and the tab says so, with the glyph and the word the Graph page uses; the body that reads is another component, so that it begins its reads when the
 * clearing ends, and not before.
 */
export function TopologyTab(props: TopologyTabProps) {
  return props.followed.state === 'clearing' ? <Clearing guide={<TopologyGuide />} /> : <TopologyBody {...props} />;
}
