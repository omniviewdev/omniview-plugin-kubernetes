import { ColumnChooser, DataView, EmptyState, ErrorBody, KeyValue, LoadingBody, PageHeader, SectionCard, Stack, Status, WorkspaceToolbar, compactAge, useAge, type DataTableColumn } from '@omniviewdev/kit';
import type { CustomPageContextV1, CustomPageV1, DetailState } from '@omniviewdev/runtime/ui/pages/v1';
import { resourceVisualKey, useConnectionReadiness, type HostRecord, type ResourceType, type Value } from '@omniviewdev/runtime/ui/v2';
import { useEffect, useMemo } from 'react';

import { IGNORED, useColumnLayout } from '../columnLayout';
import { NO_CONNECTIONS_TEXT, useChosenConnection } from '../connection';
import { FieldCell, IdentityCell } from '../kinds/cells';
import { GENERIC_TILE, typeKeyOf, type KindDefinition, type KindDetail, type KindField, type KindRow } from '../kinds/definition';
import { detailState } from '../kinds/detail/useKindDetailPage';
import { useKindObject } from '../kinds/detail/useKindObject';
import { ageCell } from '../kinds/display';
import { resourceFilters } from '../kinds/resourceFilters';
import { identityOf, rowModel } from '../kinds/rows';
import { useKindPage } from '../kinds/useKindPage';
import { useRecordOpen } from '../landing/organization/recent';

import { DISCOVERED_PAGE, DISCOVERED_TITLE, discoveredApiGroup, discoveredDetail, discoveredListTarget, isDiscovered, useDiscoveredCatalog } from './catalog';

type ValueMap = Extract<Value, { kind: 'map' }>['value'];

const fields = (value: Value | undefined): ValueMap | undefined => (value?.kind === 'map' ? value.value : undefined);

const text = (value: Value | undefined): string | undefined => (value?.kind === 'string' ? value.value : undefined);

const list = (value: Value | undefined): readonly Value[] | undefined => (value?.kind === 'list' ? value.value : undefined);

const model = rowModel((record) => {
  const meta = fields(fields(record.record.body)?.metadata);
  const { id, scope } = record.record.reference.address;
  const namespace = scope.find((entry) => entry.dimension === 'namespace')?.value;
  const creationTimestamp = text(meta?.creationTimestamp);
  return identityOf(record, { metadata: { name: id, ...(namespace === undefined ? {} : { namespace }), ...(creationTimestamp === undefined ? {} : { creationTimestamp }) } }, false);
}, (row) => [row.name, row.namespace], true);

const filterCatalog = resourceFilters(model.record, []);

type DiscoveredKind = KindDefinition<KindRow> & { readonly detail: KindDetail };

function kindOf(resource: ResourceType): DiscoveredKind {
  const slash = resource.type.indexOf('/');
  const namespaced = resource.identityDimensions.some(({ name }) => name === 'namespace');
  return {
    kind: resource.displayName,
    type: resource.type,
    identity: { group: resource.type.slice(4, slash), resource: resource.type.slice(slash + 1), version: resource.defaultRepresentation?.split('/').at(-1) ?? '' },
    namespaced,
    nouns: { one: resource.displayName, other: resource.displayName },
    page: DISCOVERED_PAGE,
    tile: GENERIC_TILE,
    model,
    columns: [],
    fields: [{ id: 'name', sortValue: (row) => row.name, display: (row) => ({ kind: 'text', text: row.name }) }],
    list: { defaultSort: { id: 'name', direction: 'asc' }, identity: { tail: () => 0 }, filters: filterCatalog },
    detail: discoveredDetail(resource.type, namespaced),
  };
}

function stateOf(record: HostRecord | undefined) {
  const status = fields(fields(record?.record.body)?.status);
  for (const value of list(status?.conditions) ?? []) {
    const condition = fields(value);
    const name = text(condition?.type);
    if (name !== 'Ready' && name !== 'Available') continue;
    const state = text(condition?.status);
    if (state === 'True') return { label: name, role: 'healthy' } as const;
    if (state === 'False') return { label: name === 'Ready' ? 'Not ready' : 'Unavailable', role: 'attention' } as const;
  }
  const phase = text(status?.phase);
  return phase ? { label: phase, role: 'info' } as const : undefined;
}

/** The age of an object, as a kind list says it: one unit in the cell, the exact time in the tip. */
const AGE: KindField<KindRow> = {
  id: 'age',
  sortValue: (row) => row.createdAt,
  display: ({ createdAt }, now) => ageCell(createdAt, now, 'The object has no creation time.'),
};

/** An age says no reference to another object. */
const unlinked = (): undefined => undefined;

/** The columns of a discovered kind's table, all declared: the name leads and is not the person's to hide, and the rest are the ones they choose, in the order they give (`context.columns`). */
function discoveredColumns(kind: KindDefinition<KindRow>): readonly DataTableColumn<KindRow>[] {
  return [
    { id: 'name', header: 'Name', fit: 'id', required: true, lead: 28, text: (row) => row.name, cell: (row) => (
      <IdentityCell kind={kind} row={row} />
    ) },
    ...(kind.namespaced ? [{ id: 'namespace', header: 'Namespace', fit: 'fixed' as const, width: 124, cell: (row: KindRow) => row.namespace }] : []),
    { id: 'status', header: 'Status', fit: 'fixed', width: 104, cell: (row) => {
      const state = stateOf(model.record(row));
      return state === undefined ? null : <Status role={state.role}>{state.label}</Status>;
    } },
    { id: 'age', header: 'Age', fit: 'fixed', width: 59, cell: (row) => <FieldCell field={AGE} row={row} resolve={unlinked} /> },
  ];
}

/** The columns of a table whose choices the host has not read yet: none. The data view draws a table's header while its rows load, and the choice decides which columns that is, so the header is drawn once it is read and is never the defaults that the person's choice then changes. */
const UNREAD: readonly DataTableColumn<KindRow>[] = [];

function DiscoveredList({ kind, context }: { readonly kind: KindDefinition<KindRow>; readonly context: CustomPageContextV1 }) {
  // Custom pages draw their own table and do not have host list action surfaces.
  const { source } = useKindPage(kind, context, false);
  const columns = useMemo(() => discoveredColumns(kind), [kind]);
  // The columns the person chose for this kind of custom resource, filed under the key of its type as a kind list's are, so that every tab of it draws the same columns, in any connection.
  const choice = useColumnLayout(context.columns, typeKeyOf(kind));
  const state = choice.waiting ? { kind: 'loading' as const }
    : source.state.kind === 'failed' ? { kind: 'error' as const, message: source.state.message, onRetry: source.state.retry }
      : source.state.kind === 'loading' ? { kind: 'loading' as const }
        : source.complete && source.rows.length === 0 ? { kind: 'empty' as const } : { kind: 'ready' as const };
  return (
    <DataView
      label={kind.kind}
      state={state}
      header={<PageHeader title={kind.kind} tile={{ ...kind.tile, type: typeKeyOf(kind) }} commands={{ utility: { id: 'refresh', label: 'Refresh', busy: source.refreshing, onSelect: () => { void source.refresh(); } } }} />}
      toolbar={choice.kept ? (
        <WorkspaceToolbar label="Table options" end={<ColumnChooser label="Columns" columns={columns} layout={choice.layout} onLayoutChange={choice.onLayoutChange ?? IGNORED} disabledReason={choice.reason} />}>
          {null}
        </WorkspaceToolbar>
      ) : undefined}
      table={{ rows: source.rows, columns: choice.waiting ? UNREAD : columns, layout: choice.layout, onLayoutChange: choice.onLayoutChange, getRowKey: (row) => row.key, rowsAreImmutable: true, rowGlyph: 20 }}
      footer={{ shown: source.rows.length, total: source.complete ? { kind: 'exact', value: source.rows.length } : { kind: 'unknown' }, noun: 'resource', plural: 'resources' }}
    />
  );
}

function DiscoveredObject({ kind, context, connectionID, name }: {
  readonly kind: DiscoveredKind;
  readonly context: CustomPageContextV1;
  readonly connectionID: string | undefined;
  readonly name: string;
}) {
  const suppliedNamespace = context.route.params.namespace;
  const namespace = kind.namespaced ? suppliedNamespace : undefined;
  // The catalog may no longer describe the scope that the verified address named.
  const scopeMatches = suppliedNamespace !== '' && kind.namespaced === (suppliedNamespace !== undefined);
  const view = useKindObject(kind, { pluginID: context.plugin, connectionID: scopeMatches ? connectionID : undefined, name, namespace });
  const { connect } = view;
  const record = scopeMatches ? view.record : undefined;
  useEffect(() => {
    if (view.state.kind === 'disconnected') void connect();
  }, [view.state.kind, connect]);
  const state: DetailState = scopeMatches ? detailState(view, { kind: kind.kind, plural: kind.nouns.other, name, namespace }) : { kind: 'not-found' };
  const visual = state.kind === 'ready' && record !== undefined ? resourceVisualKey(record.addressKey) : undefined;
  const body = fields(record?.record.body);
  const age = useAge(text(fields(body?.metadata)?.creationTimestamp), compactAge);
  const kindFact = { text: kind.kind };
  const facts = [kindFact, ...(namespace ? [{ text: namespace }] : []), ...(age ? [{ text: age }] : [])];
  const goBack = context.openPage === undefined ? undefined : () => { context.openPage?.(discoveredListTarget(kind.type)); };
  const apiVersion = text(body?.apiVersion);
  return (
    <Stack gap={12}>
      <PageHeader title={name} path={[{ label: kind.kind, onSelect: goBack }, { label: name }]} tile={{ ...kind.tile, type: typeKeyOf(kind), visual }} state={stateOf(record)} facts={facts} commands={{ utility: { id: 'refresh', label: 'Refresh', busy: view.refreshing, onSelect: () => { void view.refresh(); } } }} />
      {state.kind === 'loading' ? <LoadingBody label={kind.kind} columns={2} /> : null}
      {state.kind === 'denied' || state.kind === 'failed' ? <ErrorBody title={`Couldn't load ${kind.kind}`} message={state.message} onRetry={state.kind === 'failed' ? state.retry : undefined} /> : null}
      {state.kind === 'not-found' ? <EmptyState icon={kind.tile.icon} title={state.title ?? 'Resource not found'} hint={state.message ?? ''} /> : null}
      {record !== undefined && apiVersion !== undefined ? <SectionCard title="Details" pad><KeyValue rows={[{ label: 'API version', value: apiVersion, mono: true }]} /></SectionCard> : null}
    </Stack>
  );
}

function DiscoveredBody({ context }: { readonly context: CustomPageContextV1 }) {
  // A page of a connection: it records that the connection was opened while it is on screen and connected, as every other page of a connection does through `recorded`.
  useRecordOpen(context);
  const { plugin, route } = context;
  const { chosen, pending } = useChosenConnection(plugin, route.connection, 'none');
  const connectionID = chosen?.id;
  const { phase, connect, retry, message } = useConnectionReadiness({ pluginID: plugin, connectionID: connectionID ?? '', enabled: connectionID !== undefined });
  useEffect(() => {
    if (phase === 'disconnected') void connect();
  }, [phase, connect]);
  const connected = phase === 'connected';
  const catalog = useDiscoveredCatalog(plugin, connected ? connectionID : undefined);
  const { type } = route.params;
  const descriptor = connected ? catalog.data?.find((candidate) => candidate.type === type) : undefined;
  const kind = useMemo(() => descriptor === undefined || !isDiscovered(descriptor) ? undefined : kindOf(descriptor), [descriptor]);
  const { refetch } = catalog;
  const missingType = connected && catalog.isSuccess && descriptor === undefined &&
    type !== undefined && discoveredApiGroup(type) !== undefined;
  useEffect(() => {
    // A newly discovered type can be verified by the host before the shared UI catalog sees it.
    if (missingType) void refetch({ cancelRefetch: false });
  }, [connectionID, type, missingType, refetch]);
  if (kind === undefined) {
    const loading = pending || (connectionID !== undefined && (
      phase === 'checking' || phase === 'disconnected' || phase === 'connecting' ||
      (connected && (catalog.isFetching || (catalog.data === undefined && catalog.error == null)))
    ));
    return (
      <Stack gap={12}>
        <PageHeader title={DISCOVERED_TITLE} tile={GENERIC_TILE} />
        {loading ? <LoadingBody label={DISCOVERED_TITLE} columns={3} />
          : connectionID === undefined ? <ErrorBody title={NO_CONNECTIONS_TEXT} />
            : !connected ? <ErrorBody title="Couldn't connect" message={message} onRetry={() => { void retry(); }} />
              : catalog.error != null ? <ErrorBody title="Couldn't load Custom resources" onRetry={() => { void catalog.refetch(); }} />
                : <EmptyState icon={GENERIC_TILE.icon} title="Resource not found" hint="" />}
      </Stack>
    );
  }
  const name = route.params.name;
  return name
    ? <DiscoveredObject key={kind.type} context={context} kind={kind} connectionID={connectionID} name={name} />
    : <DiscoveredList key={kind.type} context={context} kind={kind} />;
}

export const discoveredPage = { kind: 'custom', scope: 'connection', title: DISCOVERED_TITLE, icon: 'blocks', layout: 'pane', Body: DiscoveredBody } satisfies CustomPageV1;
