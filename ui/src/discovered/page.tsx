import { EmptyState, ErrorBody, KeyValue, LoadingBody, PageHeader, SectionCard, Stack, compactAge, useAge } from '@omniviewdev/kit';
import { resourceVisualKey, useConnectionReadiness, type ResourceType, type Value } from '@omniviewdev/runtime/ui/v1';
import { useEffect, useMemo } from 'react';

import { NO_CONNECTIONS_TEXT, useChosenConnection } from '../connection';
import type { CustomPageContextV1, CustomPageV1, DetailState } from '../contract/v1';
import { DISCOVERED_RESOURCE } from '../discovery/catalog';
import { Instances } from '../discovery/Instances';
import { discoveredStatus } from '../discovery/status';
import { GENERIC_TILE, typeKeyOf, type KindDetail } from '../kinds/definition';
import { detailState } from '../kinds/detail/useKindDetailPage';
import { useKindObject } from '../kinds/detail/useKindObject';
import { useRecordOpen } from '../landing/organization/recent';

import { DISCOVERED_PAGE, DISCOVERED_TITLE, isDiscovered, useDiscoveredCatalog } from './catalog';

type ValueMap = Extract<Value, { kind: 'map' }>['value'];

const fields = (value: Value | undefined): ValueMap | undefined => (value?.kind === 'map' ? value.value : undefined);

const text = (value: Value | undefined): string | undefined => (value?.kind === 'string' ? value.value : undefined);

type DiscoveredKind = {
  readonly kind: string;
  readonly type: string;
  readonly namespaced: boolean;
  readonly detail: Pick<KindDetail, 'identity'>;
};

function kindOf(resource: ResourceType): DiscoveredKind {
  const namespaced = resource.identityDimensions.some(({ name }) => name === 'namespace');
  return {
    kind: resource.displayName,
    type: resource.type,
    namespaced,
    detail: { identity: namespaced ? ['namespace', 'name'] : ['name'] },
  };
}

function DiscoveredObject({ kind, context, connectionID, name }: {
  readonly kind: DiscoveredKind;
  readonly context: CustomPageContextV1;
  readonly connectionID: string | undefined;
  readonly name: string;
}) {
  const namespace = kind.namespaced ? context.route.params.namespace ?? '' : undefined;
  const view = useKindObject(kind, { pluginID: context.plugin, connectionID, name, namespace });
  const { connect, record } = view;
  useEffect(() => {
    if (view.state.kind === 'disconnected') void connect();
  }, [view.state.kind, connect]);
  const state: DetailState = namespace === '' ? { kind: 'not-found' } : detailState(view, { kind: kind.kind, plural: 'this resource type', name, namespace });
  const visual = state.kind === 'ready' && record !== undefined ? resourceVisualKey(record.addressKey) : undefined;
  const body = fields(record?.record.body);
  const age = useAge(text(fields(body?.metadata)?.creationTimestamp), compactAge);
  const kindFact = { text: kind.kind };
  const facts = [kindFact, ...(namespace ? [{ text: namespace }] : []), ...(age ? [{ text: age }] : [])];
  const goBack = context.openPage === undefined ? undefined : () => { context.openPage?.({ page: DISCOVERED_PAGE, params: { type: kind.type } }); };
  const apiVersion = text(body?.apiVersion);
  return (
    <Stack gap={12}>
      <PageHeader title={name} path={[{ label: kind.kind, onSelect: goBack }, { label: name }]} tile={{ ...GENERIC_TILE, type: typeKeyOf(kind), visual }} state={discoveredStatus(record?.record.body)} facts={facts} commands={{
        utility: { id: 'refresh', label: 'Refresh', busy: view.refreshing, onSelect: () => { void view.refresh(); } },
        ...(state.kind === 'ready' && context.openPage !== undefined ? {
          primary: { id: 'open-editor', label: 'Open Editor', onSelect: () => { context.openPage?.({ page: DISCOVERED_RESOURCE, params: { type: kind.type, name, ...(namespace === undefined ? {} : { namespace }) } }); } },
        } : {}),
      }} />
      {state.kind === 'loading' ? <LoadingBody label={kind.kind} columns={2} /> : null}
      {state.kind === 'denied' || state.kind === 'failed' ? <ErrorBody title={`Couldn't load ${kind.kind}`} message={state.message} onRetry={state.kind === 'failed' ? state.retry : undefined} /> : null}
      {state.kind === 'not-found' ? <EmptyState icon={GENERIC_TILE.icon} title={state.title ?? 'Resource not found'} hint={state.message ?? ''} /> : null}
      {record !== undefined && apiVersion !== undefined ? <SectionCard title="Details" pad><KeyValue rows={[{ label: 'API version', value: apiVersion, mono: true }]} /></SectionCard> : null}
    </Stack>
  );
}

function DiscoveredLookup({ context, name }: { readonly context: CustomPageContextV1; readonly name: string }) {
  // A page of a connection: it records that the connection was opened while it is on screen and connected, as every other page of a connection does through `recorded`.
  useRecordOpen(context);
  const { plugin, route } = context;
  const { chosen, pending } = useChosenConnection(plugin, route.connection);
  const connectionID = chosen?.id === route.connection ? route.connection : undefined;
  const { phase, connect, retry, message } = useConnectionReadiness({ pluginID: plugin, connectionID: connectionID ?? '', enabled: connectionID !== undefined });
  useEffect(() => {
    if (phase === 'disconnected') void connect();
  }, [phase, connect]);
  const connected = phase === 'connected';
  const catalog = useDiscoveredCatalog(plugin, connected ? connectionID : undefined);
  const descriptor = connected ? catalog.data?.find((type) => type.type === route.params.type && isDiscovered(type)) : undefined;
  const kind = useMemo(() => descriptor === undefined ? undefined : kindOf(descriptor), [descriptor]);
  if (kind === undefined) {
    const loading = pending || (connectionID !== undefined && (
      phase === 'checking' || phase === 'disconnected' || phase === 'connecting' ||
      (connected && catalog.data === undefined && catalog.error == null)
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
  return <DiscoveredObject key={kind.type} context={context} kind={kind} connectionID={connectionID} name={name} />;
}

function DiscoveredBody({ context }: { readonly context: CustomPageContextV1 }) {
  const name = context.route.params.name;
  return name ? <DiscoveredLookup context={context} name={name} /> : <Instances context={context} />;
}

export const discoveredPage = { kind: 'custom', scope: 'connection', title: DISCOVERED_TITLE, icon: 'blocks', layout: 'pane', Body: DiscoveredBody } satisfies CustomPageV1;
