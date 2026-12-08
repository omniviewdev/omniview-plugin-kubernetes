import { adjacentChange, Button, GraphCanvas, isRangePresetValue, Notice, TimeAxis, type GraphLegend, type GraphTime, type GraphView, type TimeBand } from '@omniviewdev/kit';
import type { HistoryHostV1, ResourceReference } from '@omniviewdev/runtime/ui/v1';
import { useState } from 'react';

import { whereAt } from './axis';
import { bannersOf } from './banners';
import { momentText } from './format';
import styles from './history.module.css';
import { kindNameOf } from './kindNames';
import type { Followed } from './recording';
import { useTopology, type Topology } from './useTopology';
import { HISTORY, TOPOLOGY } from './words';

// The Topology tab of an object's page: the resources around it and the relationships between them, drawn on the kit's canvas, with a small time strip under it to look at the past. The graph is live (it follows the history every thirty
// seconds) or as of an instant, and says which; a time in which nothing was observed draws the last state that was recorded and says so. A read that failed, was cut or reaches into time nobody observed says it on the page, and a resource the
// history could not see at that time is drawn as the last state it was seen in, never as present.

export type TopologyTabProps = {
  readonly history: HistoryHostV1;
  readonly reference: ResourceReference;
  /** What the host records of the object's kind: the page says when the kind is only partly observed. */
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

function Canvas({ topology, name, time, selected, view, onSelect, onView }: { readonly topology: Topology; readonly name: string; readonly time: GraphTime; readonly selected: string | undefined; readonly view: GraphView; readonly onSelect: (id: string | undefined) => void; readonly onView: (view: GraphView) => void }) {
  const { graph } = topology;
  const label = topology.at === 'live' ? TOPOLOGY.canvas(name) : TOPOLOGY.canvasPast(name, momentText(topology.at));
  if (graph.kind === 'loading') {
    return <GraphCanvas state="loading" label={label} time={time} />;
  }

  if (graph.kind === 'failed') {
    return <GraphCanvas state="failed" label={label} time={time} title={TOPOLOGY.loadingFailed.title} message={TOPOLOGY.loadingFailed.message} onRetry={topology.retryGraph} />;
  }

  const { scene, neighbourhood } = graph;
  if (scene.nodes.length <= 1 && scene.edges.length === 0) {
    return <GraphCanvas state="empty" label={label} time={time} title={TOPOLOGY.empty.title} hint={neighbourhood.coverage.partial ? TOPOLOGY.empty.partial : TOPOLOGY.empty.hint} />;
  }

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
      steps={scene.steps}
      fit={`${topology.at}:${String(scene.nodes.length)}`}
      legend={LEGEND}
      view={view}
      onSelect={onSelect}
      onViewChange={onView}
    />
  );
}

export function TopologyTab({ history, reference, followed, name, historyStart }: TopologyTabProps) {
  const topology = useTopology({ history, reference, historyStart, kindName: kindNameOf });
  const [selected, setSelected] = useState<string | undefined>(undefined);
  const [view, setView] = useState<GraphView>('graph');
  const [failure, setFailure] = useState<string | undefined>(undefined);
  const { axis, at } = topology;
  const bands = bandsOfAxis(topology);
  const where = at === 'live' ? 'observed' : whereAt(bands, at);
  const time: GraphTime = at === 'live' ? 'live' : where === 'not-observed' ? 'gap' : 'past';
  const banners = bannersOf(topology, followed, where);
  const changes = axis.changes;
  const scene = topology.graph.kind === 'ready' ? topology.graph.scene : undefined;

  const open = (): void => {
    const result = history.show({ reference, ...(at === 'live' ? {} : { at }) });
    setFailure(result.ok ? undefined : result.reason);
  };

  return (
    <div className={styles.tab}>
      <div className={styles.toolbar}>
        <Button icon="network" onClick={open}>
          {HISTORY.openInGraph}
        </Button>
      </div>
      {banners.length === 0 && failure === undefined ? null : (
        <div className={styles.notices}>
          {failure === undefined ? null : <Notice tone="warning">{HISTORY.openFailed(failure)}</Notice>}
          {banners.map((banner) => (
            <Notice
              key={banner.id}
              tone={banner.tone}
              title={banner.title}
              actions={
                banner.action === undefined ? undefined : (
                  <Button size="row" onClick={banner.action.run}>
                    {banner.action.label}
                  </Button>
                )
              }
            >
              {banner.text}
            </Notice>
          ))}
        </div>
      )}
      <div className={styles.canvas}>
        <Canvas topology={topology} name={name} time={time} selected={selected} view={view} onSelect={setSelected} onView={setView} />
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
          loading={(axis.coverage.kind === 'loading' && bands === undefined) || changes.kind === 'loading'}
          note={topology.following ? TOPOLOGY.axis.following : undefined}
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
      {scene === undefined ? null : <p className={styles.status}>{TOPOLOGY.status(scene.nodes.length, scene.edges.length)}</p>}
    </div>
  );
}
