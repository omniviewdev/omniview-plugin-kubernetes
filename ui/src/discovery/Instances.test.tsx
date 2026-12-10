import { LinkProvider, type LinkHandler } from '@omniviewdev/kit';
import * as runtime from '@omniviewdev/runtime/ui/v1';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { CustomPageContextV1 } from '../contract/v1';
import { DISCOVERED_PAGE } from '../discovered/catalog';
import { discoveredPage } from '../discovered/page';
import { hostRecord } from '../kinds/testing';
import { hostOf, viewOf } from '../landing/testing';

import { DISCOVERED_INSTANCES } from './catalog';
import { Instances } from './Instances';

vi.mock('@omniviewdev/runtime/ui/v1', async (original) => ({
  ...await original<typeof runtime>(),
  pluginData: undefined,
  useConnections: vi.fn(),
  useConnectionReadiness: vi.fn(),
  useResourceTypes: vi.fn(),
  useResolvedResourceTarget: vi.fn(),
  useResources: vi.fn(),
}));

const type = 'k8s:discovery.fixture/widgets';
const representation = 'kubernetes.model.v1/discovery.fixture/v1';
const connection = 'kind-test';
const context: CustomPageContextV1 = {
  plugin: 'kubernetes', route: { page: DISCOVERED_INSTANCES, connection, params: { type } },
  connections: hostOf(viewOf()).connections, setParams: vi.fn(),
};
const settle = async () => undefined;
const resolve = vi.fn(settle);
const refresh = vi.fn(settle);
const initial = 'local:initial';
const replacement = 'local:replacement';

function admission(authority: string, targetId: string): runtime.ResolvedResourceTarget {
  return {
    targetId, catalogRevision: 'catalog-1', authority: { continuity: 'connectionLocal', limitations: [] },
    target: { provider: 'kubernetes', authority, route: { connection }, type, representation, scope: [] },
  };
}

function widget(name: string, authority: string, targetId: string): runtime.HostRecord {
  const host = hostRecord({ metadata: { name }, status: { conditions: [{ type: 'Ready', status: 'True' }] } }, name, type);
  const { reference } = host.record;
  return {
    ...host, targetId,
    record: { ...host.record, reference: { ...reference, address: { ...reference.address, authority, scope: [] } }, representation: { id: representation, revision: representation } },
  };
}

function publish(records: readonly runtime.HostRecord[], enumeration?: runtime.SourceCoverage['enumeration'], error?: runtime.HostSourceStatus['error'], snapshotOnly = records) {
  const view: NonNullable<runtime.ResourceView['view']> = {
    continuity: 'notApplicable', count: { kind: 'exact', value: String(records.length) },
    viewGeneration: 'generation', readableGeneration: 'generation',
    ...(enumeration === undefined ? {} : { coverage: { enumeration, consistency: 'bestEffort', limitations: [] } }),
  };
  vi.mocked(runtime.useResources).mockImplementation(({ request, live }) => {
    const data = request === undefined ? undefined : { records: live ? records : snapshotOnly, view };
    return {
      resources: { data, error: null, refetch: refresh },
      acquired: data === undefined ? undefined : { page: data }, view, isSynced: true, isAcquiredRequestCurrent: true,
      source: { state: error !== undefined ? 'failed' : live ? 'following' : 'finished', error },
    } as never;
  });
}

const links: LinkHandler = { hrefOf: (target) => `#${target.page}`, onOpen: vi.fn() };
function Page({ sidebar = false }: { sidebar?: boolean }) {
  const content = sidebar
    ? <discoveredPage.Body context={{ ...context, route: { ...context.route, page: DISCOVERED_PAGE } }} />
    : <Instances context={context} />;
  return <LinkProvider handler={links}>{content}</LinkProvider>;
}

beforeEach(() => {
  vi.clearAllMocks();
  // Give the virtual table's scroll region a viewport in JSDOM.
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    return this.getAttribute('role') === 'region' ? 360 : 0;
  });
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
    return this.getAttribute('role') === 'region' ? 800 : 0;
  });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  resolve.mockImplementation(settle);
  vi.mocked(runtime.useConnections).mockReturnValue({ connections: { data: [{ id: connection, name: 'Fixture' }], isPending: false } } as never);
  vi.mocked(runtime.useConnectionReadiness).mockReturnValue({ phase: 'connected', connect: settle, retry: settle });
  vi.mocked(runtime.useResourceTypes).mockReturnValue({ resourceTypes: { data: [{
    type, displayName: 'Widget', identityDimensions: [], queryDimensions: [], modelRepresentation: representation,
    capabilities: [{ operation: 'enumerate', scope: [] }],
  }] } } as never);
  vi.mocked(runtime.useResolvedResourceTarget).mockReturnValue({ data: admission(initial, 'target-1'), refetch: resolve } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

it('re-resolves a published inventory rebound behind the old target instead of saying it is empty', () => {
  publish([widget('before-rebind', initial, 'target-1')], 'exhausted');
  const page = render(<Page />);
  expect(screen.getByRole('link', { name: 'before-rebind' })).toBeVisible();

  resolve.mockImplementation(async () => {
    vi.mocked(runtime.useResolvedResourceTarget).mockReturnValue({ data: admission(replacement, 'target-2'), refetch: resolve } as never);
    publish([widget('after-rebind', replacement, 'target-2')], 'exhausted');
  });
  publish([widget('after-rebind', replacement, 'target-1')], 'exhausted');
  page.rerender(<Page />);
  expect(screen.queryByText('No instances')).not.toBeInTheDocument();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  expect(resolve).toHaveBeenCalledTimes(1);

  page.rerender(<Page />);
  expect(screen.getByRole('link', { name: 'after-rebind' })).toBeVisible();
  expect(screen.getByText('1 instance')).toBeVisible();
});

it('does not repeatedly re-resolve a still mismatched inventory, but lets the user retry its binding', () => {
  publish([widget('mismatched', replacement, 'target-1')], 'exhausted');
  const page = render(<Page />);
  expect(resolve).toHaveBeenCalledTimes(1);

  vi.mocked(runtime.useResolvedResourceTarget).mockReturnValue({ data: admission(initial, 'target-2'), refetch: resolve } as never);
  publish([widget('mismatched', replacement, 'target-2')], 'exhausted');
  page.rerender(<Page />);
  expect(screen.queryByRole('link', { name: 'mismatched' })).not.toBeInTheDocument();
  expect(resolve).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(resolve).toHaveBeenCalledTimes(2);
  expect(refresh).not.toHaveBeenCalled();
});

it('recovers when the collection rejects a target before publishing any snapshot', () => {
  vi.mocked(runtime.useResources).mockReturnValue({
    resources: { error: { code: 'RESET_REQUIRED', title: 'Source reset', message: 'Source binding changed.' }, refetch: refresh },
  } as never);
  const page = render(<Page />);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('No instances')).not.toBeInTheDocument();

  resolve.mockImplementationOnce(async () => {
    vi.mocked(runtime.useResolvedResourceTarget).mockReturnValue({ data: admission(replacement, 'target-2'), refetch: resolve } as never);
    publish([widget('after-reset', replacement, 'target-2')], 'exhausted');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(refresh).not.toHaveBeenCalled();
  page.rerender(<Page />);
  expect(screen.getByRole('link', { name: 'after-reset' })).toBeVisible();
});

it('hides the retained rows when the source reports a reset and resolves the binding only once', () => {
  const rows = [widget('previous', initial, 'target-1')];
  publish(rows, 'exhausted');
  const page = render(<Page />);
  expect(screen.getByRole('link', { name: 'previous' })).toBeVisible();

  publish(rows, 'exhausted', { code: 'RESET_REQUIRED', title: 'Source reset', message: 'Source binding changed.' });
  page.rerender(<Page />);
  expect(screen.queryByRole('link', { name: 'previous' })).not.toBeInTheDocument();
  expect(screen.queryByText('No instances')).not.toBeInTheDocument();
  expect(resolve).toHaveBeenCalledTimes(1);
  page.rerender(<Page />);
  expect(resolve).toHaveBeenCalledTimes(1);
});

it('reports a loaded count for partial rows and reserves absence for an exhausted set', () => {
  publish([widget('known', initial, 'target-1')], 'partial');
  const page = render(<Page />);
  expect(screen.getByRole('link', { name: 'known' })).toBeVisible();
  expect(screen.getByText('Ready')).toBeVisible();
  expect(screen.getByText('1 instance loaded')).toBeVisible();
  expect(screen.queryByText('1 instance')).not.toBeInTheDocument();

  for (const enumeration of ['partial', undefined] as const) {
    publish([], enumeration);
    page.rerender(<Page />);
    expect(screen.getByText('Inventory incomplete')).toBeVisible();
    expect(screen.queryByText('No instances')).not.toBeInTheDocument();
  }

  publish([], 'exhausted');
  page.rerender(<Page />);
  expect(screen.getByText('No instances')).toBeVisible();
  expect(screen.getByText('0 instances')).toBeVisible();
});

it('keeps existing sidebar inventories following additions and removals when the kind offers updates', () => {
  vi.mocked(runtime.useResourceTypes).mockReturnValue({ resourceTypes: { data: [{
    type, displayName: 'Widget', identityDimensions: [], queryDimensions: [], modelRepresentation: representation,
    capabilities: [{ operation: 'enumerate', scope: [] }, { operation: 'sourceUpdates', scope: [] }],
  }] } } as never);
  const initialRows = [widget('older', initial, 'target-1')];
  publish(initialRows, 'exhausted');
  const page = render(<Page sidebar />);
  expect(screen.getByRole('link', { name: 'older' })).toBeVisible();
  publish([widget('added', initial, 'target-1')], 'exhausted', undefined, initialRows);
  page.rerender(<Page sidebar />);
  expect(screen.getByRole('link', { name: 'added' })).toBeVisible();
  expect(screen.queryByRole('link', { name: 'older' })).not.toBeInTheDocument();
  expect(refresh).not.toHaveBeenCalled();
});

it('shows the credential refusal and retries the connection without treating it as a denied list', () => {
  const retryConnection = vi.fn(settle);
  vi.mocked(runtime.useConnectionReadiness).mockReturnValue({
    phase: 'forbidden', message: 'The credential lease was refused by the host.', connect: settle, retry: retryConnection,
  });
  publish([], 'exhausted');
  render(<Page sidebar />);
  expect(screen.getByRole('alert')).toHaveTextContent('The credential lease was refused by the host.');
  expect(screen.queryByText(/permission to list/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(retryConnection).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
});

it('does not offer Retry for an actual resource-level denial', () => {
  publish([], undefined, { code: 'FORBIDDEN', title: 'Denied', message: 'List was refused.' });
  render(<Page sidebar />);
  expect(screen.getByRole('alert')).toHaveTextContent('You do not have permission to list this resource in this cluster.');
  expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
});
