import { Avatar, Button, Chip, IconButton, Popover, SearchInput, Stack, Text } from '@omniviewdev/base-ui';
import { CapacityBar, MetricDetails, MetricDisplayPicker, MetricPanel, MetricValue, TimeRangeControl, TimeSeriesChart, type CapacityBound, type MetricReference, type MetricDetailsProps, type MetricPanelState, type TimeSelection } from '@omniviewdev/base-ui/metrics';
import { parseAppError, useMetricBindings, useMetricCatalog, useMetricObservation, useMetricSourcePresentation, useMetricViewPreferences, useMetricViewSourceSelection, type PreparedMetricResult, type UseMetricObservationOptions, type ResourceMetricTarget, type ResourceReference, type AccessRoute } from '@omniviewdev/runtime';
import { useMemo, useState, type ReactNode } from 'react';
import { LuLayoutGrid, LuPlus, LuRefreshCw, LuRows2, LuX } from 'react-icons/lu';

import Icon from './Icon';
import MetricSourcePicker from './MetricSourcePicker';
import styles from './ResourceMetricPanels.module.css';

import { PLUGIN_ID } from '@/pluginId';

const METRIC_COLORS = ['series-1', 'series-2', 'series-3', 'series-4', 'series-5', 'series-6', 'series-7', 'series-8'] as const;
/** One range request resolves about 250 points across its span, never finer than 15 s. */
const rangeStepMs = (spanMs: number) => Math.max(15000, Math.ceil(spanMs / 250));
/**
 * Neighbouring samples sit one step apart and a missing one leaves two; source timestamp
 * rounding stays far below half a step. One and a half steps joins neighbours and splits
 * at an unloaded gap.
 */
const maxGapForStep = (stepMs: number) => Math.ceil(stepMs * 1.5);

export interface ResourceMetricPanelsProps extends Pick<UseMetricObservationOptions, 'bindingID' | 'source'> {
  connectionID: string;
  resourceKey: string;
  resourceID?: string;
  defaultMetricIDs?: readonly string[];
  targets?: ResourceMetricTarget[];
  reference?: ResourceReference;
  route?: AccessRoute;
  presentation?: Readonly<Record<string, { bound?: CapacityBound; references?: readonly MetricReference[] }>>;
  identityLabels?: (result: PreparedMetricResult | undefined, publicScope: Readonly<Record<string, string | undefined>>) => Readonly<Record<string, string>>;
}

function metricError(error: unknown) {
  const parsed = parseAppError(error);
  const detail = parsed.detail || parsed.title;
  return { code: parsed.code, detail, label: detail.length > 180 ? `${detail.slice(0, 177)}…` : detail };
}
function MetricProvenanceDetails({ source, ...props }: Omit<MetricDetailsProps, 'source'> & Pick<ResourceMetricPanelsProps, 'source'>) {
  const presentation = useMetricSourcePresentation(source);
  const label = presentation?.label ?? (source?.native ? 'Native' : 'Unknown');
  const icon = presentation?.providerIcon;
  return <MetricDetails {...props} source={label} sourceIcon={icon
    ? /^(https?:|data:|\/)/.test(icon)
      ? <Avatar size="sm" src={icon} alt="" name={presentation?.providerName ?? ''} />
      : <Icon name={icon} size={14} aria-hidden />
    : undefined} />;
}


/** Source routing belongs to owner settings; presentation belongs to the resource kind. */
export default function ResourceMetricPanels(props: ResourceMetricPanelsProps) {
  const selection = useMetricViewSourceSelection(PLUGIN_ID, props.connectionID, props.resourceKey);
  const source = props.source ?? (selection.selection?.mode === 'external' ? selection.selection.source
    : selection.selection?.mode === 'native' ? { plugin_id: PLUGIN_ID, connection_id: props.connectionID, native: true, datasource_uid: '', datasource_kind: '' } : undefined);
  const ready = !selection.isLoading && !selection.error;
  const scope = { ownerPluginID: PLUGIN_ID, ownerConnectionID: props.connectionID, resourceKey: props.resourceKey, bindingID: props.bindingID, source, enabled: ready };
  const catalog = useMetricCatalog(scope);
  const sourceControl = <MetricSourcePicker ownerPluginID={PLUGIN_ID} ownerConnectionID={props.connectionID} resourceKey={props.resourceKey} resolvedSource={catalog.data?.source} />;
  if (!ready || !catalog.data) return <Stack direction="column" spacing={2}>{sourceControl}
    <Text role={selection.error || catalog.error ? 'alert' : 'status'} tone={selection.error || catalog.error ? 'danger' : 'muted'}>{selection.error || catalog.error ? metricError(selection.error ?? catalog.error).label : 'Loading metrics…'}</Text>
  </Stack>;
  return <SelectedMetricPanels {...props} source={source} catalog={catalog.data} catalogError={catalog.error} sourceControl={sourceControl} />;
}

type SelectedMetricPanelsProps = ResourceMetricPanelsProps & {
  catalog: {
    source: UseMetricObservationOptions['source'];
    metrics: readonly { id: string; name: string; description: string; shapes: readonly string[] }[];
  };
  catalogError: Error | null;
  sourceControl: ReactNode;
};

function SelectedMetricPanels({ catalog, catalogError, sourceControl, ...props }: SelectedMetricPanelsProps) {
  const scope = { ownerPluginID: PLUGIN_ID, ownerConnectionID: props.connectionID, resourceKey: props.resourceKey, bindingID: props.bindingID, source: props.source };
  const bindings = useMetricBindings(PLUGIN_ID, props.connectionID);
  // Match the host's owner binding admission order; source connection never supplies owner identity.
  const binding = bindings.data?.find(candidate => candidate.resource_plugin_id === PLUGIN_ID
    && candidate.resource_connection_id === props.connectionID && (!props.bindingID || candidate.id === props.bindingID));
  const admittedSource = catalog.source;
  const publicScope = binding?.signal === 'metrics' && admittedSource && !admittedSource.native
    ? binding.public_scope : {};
  const initial = { metric_ids: (props.defaultMetricIDs ?? []).filter(id => catalog.metrics.some(metric => metric.id === id)) };
  const view = useMetricViewPreferences(PLUGIN_ID, props.resourceKey, initial);
  const { preferences } = view;
  const update = (patch: Parameters<typeof view.update>[0]) => view.update(patch).catch(() => undefined);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [search, setSearch] = useState('');
  const targets = props.targets ?? (props.reference && props.route && props.resourceID
    ? [{ token: props.resourceID, reference: props.reference, route: props.route }] : []);
  const descriptors = catalog.metrics;
  const ordered = preferences.metric_ids.flatMap(id => descriptors.filter(metric => metric.id === id));
  const colors = useMemo(() => new Map(preferences.metric_ids.map((id, index) =>
    [id, METRIC_COLORS[index % METRIC_COLORS.length]] as const)), [preferences.metric_ids]);
  const rangeIDs = ordered.filter(metric => metric.shapes.includes('range')).map(metric => metric.id);
  const currentIDs = ordered.filter(metric => metric.shapes.includes('current')).map(metric => metric.id);
  const range = rangeIDs.length > 0;
  const time: TimeSelection = preferences.time_mode === 'absolute'
    ? { mode: 'absolute', domain: { startMs: preferences.start_ms, endMs: preferences.end_ms } }
    : { mode: 'relative', durationMs: preferences.duration_ms };
  const enabled = !catalogError && !view.isLoading;
  const currentObservation = useMetricObservation({ ...scope, targets, metricIDs: currentIDs,
    shape: 'current', intervalMs: 15000, enabled: enabled && currentIDs.length > 0 });
  const requestedStepMs = rangeStepMs(time.mode === 'relative' ? time.durationMs : time.domain.endMs - time.domain.startMs);
  const rangeObservation = useMetricObservation({ ...scope, targets, metricIDs: rangeIDs, shape: 'range',
    durationMs: time.mode === 'relative' ? time.durationMs : undefined,
    startTime: time.mode === 'absolute' ? new Date(time.domain.startMs).toISOString() : undefined,
    endTime: time.mode === 'absolute' ? new Date(time.domain.endMs).toISOString() : undefined,
    stepMs: requestedStepMs, intervalMs: 15000, enabled: enabled && rangeIDs.length > 0 });
  // Displayed history keeps the resolution it was requested with until a newer frame replaces it.
  const maxGapMs = maxGapForStep(rangeObservation.stepMs ?? requestedStepMs);
  const refresh = () => Promise.all([
    ...(currentIDs.length ? [currentObservation.refresh()] : []),
    ...(rangeIDs.length ? [rangeObservation.refresh()] : []),
  ]);
  const refreshing = currentObservation.isFetching || rangeObservation.isFetching;
  return <Stack direction="column" spacing={2}>
    <div className={styles.toolbar}>
      {sourceControl}
      <div className={styles.timeControls}>
        {range && <TimeRangeControl value={time} onChange={value => { void update(value.mode === 'relative'
          ? { time_mode: 'relative', duration_ms: value.durationMs }
          : { time_mode: 'absolute', start_ms: value.domain.startMs, end_ms: value.domain.endMs }); }}
          onRefresh={() => { void refresh(); }} refreshing={refreshing} />}
        {!range && <IconButton size="sm" aria-label="Refresh metrics" onClick={() => { void refresh(); }}><LuRefreshCw /></IconButton>}
        <IconButton size="sm" aria-label="Toggle metric layout" onClick={() => { void update(current => ({ layout: current.layout === 'stack' ? 'grid' : 'stack' })); }}>
          {preferences.layout === 'stack' ? <LuLayoutGrid /> : <LuRows2 />}
        </IconButton>
      </div>
    </div>
      <div className={styles.selection}>
        {preferences.metric_ids.map(id => <Chip key={id} size="lg" variant="outline" clickable
          aria-label={`Remove ${descriptors.find(metric => metric.id === id)?.name ?? id}`}
          startDecorator={<span aria-hidden className={styles.swatch} style={{ backgroundColor: `var(--ov-color-chart-${colors.get(id)})` }} />}
          endDecorator={<LuX />}
          onClick={() => { void update(current => ({ metric_ids: current.metric_ids.filter(value => value !== id) })); }}>
          {descriptors.find(metric => metric.id === id)?.name ?? `${id} · unavailable`}
        </Chip>)}
        <Popover.Root size="sm" open={browserOpen} onOpenChange={setBrowserOpen}>
          <Popover.Trigger render={<Button size="sm" variant="outline"><LuPlus />Add metric</Button>} />
          <Popover.Portal><Popover.Positioner side="bottom" align="start" sideOffset={8}>
            <Popover.Popup size="md">
              <SearchInput aria-label="Search metrics" placeholder="Search metrics…" size="sm" value={search} onValueChange={setSearch} />
              <div className={styles.options}>
                {descriptors.filter(metric => `${metric.name} ${metric.description}`.toLowerCase().includes(search.toLowerCase())).map(metric =>
                  <Button key={metric.id} variant="ghost" size="sm" className={styles.option}
                    disabled={preferences.metric_ids.includes(metric.id)} onClick={() => {
                      void update(current => ({ metric_ids: [...current.metric_ids, metric.id] }));
                      setBrowserOpen(false); setSearch('');
                    }}>{metric.name}<LuPlus size={12} /></Button>)}
                {!descriptors.some(metric => `${metric.name} ${metric.description}`.toLowerCase().includes(search.toLowerCase())) &&
                  <Text size="xs" tone="muted">No matching metrics</Text>}
              </div>
            </Popover.Popup>
          </Popover.Positioner></Popover.Portal>
        </Popover.Root>
      </div>
    {(catalogError || view.error) && <Text role="alert" tone="danger">{metricError(catalogError ?? view.error).label}</Text>}
    <div style={{ display: 'grid', alignItems: 'start', gap: 8, gridTemplateColumns: preferences.layout === 'stack' ? '1fr' : 'repeat(auto-fit, minmax(280px, 1fr))' }}>
      {ordered.map(metric => {
        const color = colors.get(metric.id);
        const history = metric.shapes.includes('range');
        const observation = history ? rangeObservation : currentObservation;
        const historyResults = history ? rangeObservation.results.filter(result => result.metricID === metric.id && (!props.resourceID || result.resourceToken === props.resourceID)) : [];
        const currentResults = metric.shapes.includes('current') ? currentObservation.results.filter(result => result.metricID === metric.id && (!props.resourceID || result.resourceToken === props.resourceID)) : [];
        const results = [...currentResults, ...historyResults];
        const valueResults = [...new Set(results.map(result => result.resourceToken))].map(token =>
          currentResults.find(result => result.resourceToken === token && result.status === 'ok' && result.value != null)
          ?? historyResults.find(result => result.resourceToken === token && result.status === 'ok')
          ?? results.find(result => result.resourceToken === token)!);
        const result = valueResults[0];
        const failedResult = results.find(sample => sample.status === 'failed' || sample.status === 'ambiguous' ||
          sample.status === 'invalid_context' || sample.status === 'invalid_mapping');
        const failure = (observation.error || (metric.shapes.includes('current') && currentObservation.error)) ? metricError(observation.error ?? currentObservation.error) : failedResult ? metricError({
          type: 'metrics', title: 'Metric query failed', status: 502,
          code: failedResult.status.toUpperCase(), detail: failedResult.message || 'Metric query failed.',
        }) : null;
        const savedDisplay = preferences.displays[metric.id];
        const display = !history && savedDisplay === 'capacity' && props.presentation?.[metric.id] ? 'capacity'
          : history && savedDisplay !== 'value'
            ? savedDisplay === 'line' || savedDisplay === 'sample-bars' ? savedDisplay : 'area'
            : 'stat';
        // A host still collecting publishes incomplete frames that omit the pairs it has not reached.
        // Omission there is pending, never proof of no sample; completeness describes the whole frame.
        const rangePartial = history && rangeObservation.isPartial;
        const currentPartial = metric.shapes.includes('current') && currentObservation.isPartial;
        const omittedHistory = rangePartial && !historyResults.length;
        const omittedCurrent = currentPartial && !currentResults.length;
        const state: MetricPanelState = results.some(result => result.status === 'ok')
          ? { kind: 'data', updating: observation.isFetching || (metric.shapes.includes('current') && currentObservation.isFetching), freshness: results.some(sample => sample.freshness === 'delayed') ? 'delayed' : undefined,
            completeness: (rangePartial || currentPartial) ? 'partial' : undefined,
            notice: failure ? { tone: 'warning', label: failure.label } : undefined }
          : failure ? { kind: failure.code === 'DENIED' || failure.code === 'FORBIDDEN' || failure.code === 'UNAUTHORIZED' ? 'denied' : failure.code === 'UNSUPPORTED' ? 'unsupported' : 'error', message: failure.label }
          : observation.isLoading ? { kind: 'initial' }
          : result?.status === 'denied' ? { kind: 'denied' }
          : result?.status === 'unsupported' ? { kind: 'unsupported' }
          : (omittedHistory && rangeObservation.isFetching) || (omittedCurrent && currentObservation.isFetching) ? { kind: 'initial' }
          : omittedHistory || omittedCurrent ? { kind: 'data', completeness: 'partial' }
          : { kind: 'empty', message: 'No sample' };
        const unit = result?.unit ?? { kind: 'number' as const };
        const chartDomain = rangeObservation.domain?.startMs != null && rangeObservation.domain.endMs != null
          ? { startMs: rangeObservation.domain.startMs, endMs: rangeObservation.domain.endMs } : time.mode === 'absolute' ? time.domain : null;
        return <MetricPanel key={metric.id} title={metric.name} state={state}
          loadingChart={history && display !== 'stat' && rangeObservation.isLoading}
          actions={<Stack direction="row" spacing={1}>
            {(history || props.presentation?.[metric.id]) && <MetricDisplayPicker value={display} label={`${metric.name} display`}
              options={[...(history ? [
                { value: 'area' as const, label: 'Area' }, { value: 'line' as const, label: 'Line' },
                { value: 'sample-bars' as const, label: 'Bars' },
              ] : props.presentation?.[metric.id] ? [{ value: 'capacity' as const, label: 'Capacity' }] : []),
              { value: 'stat', label: 'Value' }]}
              onChange={value => { void update({ displays: { [metric.id]: value === 'stat' ? 'value' : value } }); }} />}
          </Stack>}
          details={{ color, open: preferences.details[metric.id] ?? false, onOpenChange: open => { void update({ details: { [metric.id]: open } }); },
            content: <MetricProvenanceDetails source={result?.source ?? catalog.source} labels={{ ...result?.dimensions, ...props.identityLabels?.(result, publicScope) }}
              samples={[...currentResults.map(sample => ({ sample, history: false })), ...historyResults.map(sample => ({ sample, history: true }))].map(({ sample, history: historical }) => ({
                id: `${historical ? 'history' : 'current'}:${sample.id}`, label: `${props.targets ? `${sample.resourceToken} · ` : ''}${historical ? 'History' : 'Current'}`,
                status: sample.status !== 'ok' ? 'error' : historical ? 'ok' : sample.freshness === 'delayed' ? 'delayed' : sample.observedAt == null ? 'unknown' : 'ok',
                updatedAtMs: sample.observedAt ?? sample.points.at(-1)?.timeMs, validUntilMs: historical ? undefined : sample.freshUntilMs ?? undefined }))}
              items={[{ id: 'identity', label: 'Attribution', value: result?.identityScope === 'incarnation' ? 'UID verified' : 'Name scoped', advanced: true },
                ...(result && result.windowMs > 0 ? [{ id: 'window', label: 'Measurement window', value: `${result.windowMs / 1000} s`, advanced: true }] : []),
                ...(failure ? [{ id: 'diagnostic', label: failure.code || 'Diagnostic', value: failure.detail, advanced: true }] : [])]} /> }}
          value={<Stack direction="column" spacing={2}>
            {valueResults.map(sample => <div key={sample.id}>
              {props.targets && <Text size="xs">{sample.resourceToken}</Text>}
              <MetricValue size="lg" color={color} unit={sample.unit ?? unit} value={sample.status === 'ok' ? sample.value ?? sample.points.at(-1)?.value ?? null : null}
                references={display === 'stat' ? props.presentation?.[metric.id]?.references : undefined} />
              {display === 'capacity' && <CapacityBar label={metric.name} color={color} unit={unit} value={sample.status === 'ok' ? sample.value : null}
                references={props.presentation?.[metric.id]?.references}
                bound={props.presentation?.[metric.id]?.bound} showValue={false} />}
            </div>)}
            {!valueResults.length && <MetricValue size="lg" unit={unit} value={null}
              references={display === 'stat' ? props.presentation?.[metric.id]?.references : undefined} />}
          </Stack>}>
            {history && (display === 'area' || display === 'line' || display === 'sample-bars') && chartDomain && <TimeSeriesChart label={`${metric.name} history`} unit={unit} domain={chartDomain} mode={display}
              maxGapMs={maxGapMs} references={props.presentation?.[metric.id]?.references}
              series={historyResults.map(series => ({ id: series.id, color: props.targets ? undefined : color, label: props.targets ? series.resourceToken : metric.name, points: series.points }))} />}
        </MetricPanel>;
      })}
    </div>
  </Stack>;
}
