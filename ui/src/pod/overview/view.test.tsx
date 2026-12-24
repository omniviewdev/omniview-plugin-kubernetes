import { readFileSync } from 'node:fs';
import path from 'node:path';

import { CellView, LinkProvider, type Cell } from '@omniviewdev/kit';
import type { DetailKvSection, DetailSection, DetailTagsSection, DetailView } from '@omniviewdev/runtime/ui/pages/v1';
import { admitCell } from '@omniviewdev/runtime/ui/testing';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { detailTarget } from '../../kinds';
import { blank } from '../../kinds/display';
import { hostRecord } from '../../kinds/testing';
import { imageTail } from '../../podspec/containers';
import { podDetail } from '../data/object';

import { podOverview } from './model';
import { MASK, podView } from './view';

// The Pod header and the full-width Overview, with metadata after operational details.

afterEach(cleanup);

type Capture = { readonly rows: ReadonlyArray<{ readonly object: { readonly metadata: { readonly name: string } } }> };

const rich: unknown = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/rich.json'), 'utf8'));
const pods: { readonly captures: readonly Capture[] } = JSON.parse(readFileSync(path.join(import.meta.dirname, '../../kinds/pods/fixtures/pods-table.json'), 'utf8'));

const logs = { onSelect: vi.fn(), disabledReason: undefined };
const shell = { button: { id: 'shell', label: 'Shell', onSelect: vi.fn() } };
const remove = { id: 'delete', label: 'Delete', onSelect: vi.fn(), disabledReason: 'This Pod is already terminating.' };
const inputs = { age: '10m', logs, shell, remove, forward: { entries: [] }, resolve: detailTarget };
const viewOf = (object: unknown, age = '10m'): DetailView =>
  podView(podOverview(podDetail(hostRecord(object))), { ...inputs, age });
const fixture = (name: string): unknown => {
  const found = pods.captures[1]?.rows.find(({ object }) => object.metadata.name === name);
  if (found === undefined) {
    throw new Error(`no ${name} in the fixtures`);
  }

  return found.object;
};

const overviewOf = (view: DetailView) => {
  const content = view.tabs.overview;
  if (content?.kind !== 'overview') {
    throw new Error('the Overview tab is not an overview');
  }

  return content;
};
const sectionsOf = (view: DetailView): readonly DetailSection[] => overviewOf(view).sections;
const section = (view: DetailView, id: string): DetailSection => {
  const found = sectionsOf(view).find((candidate) => candidate.id === id);
  if (found === undefined) {
    throw new Error(`no section ${id}`);
  }

  return found;
};
const tableOf = (view: DetailView, id: string): Extract<DetailSection, { readonly kind: 'table' }> => {
  const found = section(view, id);
  if (found.kind !== 'table') {
    throw new Error(`${id} is not a table`);
  }

  return found;
};
const tagsOf = (view: DetailView, id: string): DetailTagsSection => {
  const found = section(view, id);
  if (found.kind !== 'tags') {
    throw new Error(`${id} is not a set of tags`);
  }

  return found;
};
const detailsOf = (view: DetailView): DetailKvSection => {
  const found = section(view, 'details');
  if (found.kind !== 'kv') {
    throw new Error('details is not a list of facts');
  }

  return found;
};

/** A cell as the table draws it, rendered alone: the container of its own render, so each cell is read apart from the others. */
const draw = (cell: Cell): HTMLElement =>
  render(
    <LinkProvider handler={{ hrefOf: (target) => `#/${target.page}`, onOpen: vi.fn() }}>
      <div><CellView cell={cell} /></div>
    </LinkProvider>,
  ).container;

/** The cells of one row of a table, by column. */
function cellsOf(view: DetailView, id: string, row: number): Record<string, Cell> {
  const table = tableOf(view, id);
  const data: unknown = table.rows[row];
  if (data === undefined) {
    throw new Error(`no row ${String(row)} in ${id}`);
  }

  return Object.fromEntries(table.columns.map((column) => [column.id, column.cell(data)]));
}

describe('the header', () => {
  it('says the state with the role of its word: Running is running, an error word is an error', () => {
    expect(viewOf(rich).state).toEqual({ role: 'running', label: 'Running' });
    expect(viewOf(fixture('crashloop')).state).toEqual({ role: 'error', label: 'CrashLoopBackOff' });
  });

  it('draws work that waits to start with the clock (Pending), and work under way with the loader (Terminating)', () => {
    expect(viewOf(fixture('unschedulable')).state).toEqual({ role: 'progress', label: 'Pending', queued: true });
    expect(viewOf(fixture('terminating')).state).toEqual({ role: 'progress', label: 'Terminating', queued: false });
  });

  it('gives a word the table has no role for the neutral role, with its spelling kept; a Pod with no phase has no chip', () => {
    const odd = { metadata: { name: 'odd', namespace: 'n' }, spec: {}, status: { phase: 'Weird' } };
    expect(viewOf(odd).state).toEqual({ role: 'info', label: 'Weird' });
    expect(viewOf({ metadata: { name: 'bare', namespace: 'n' } }).state).toBeUndefined();
  });

  it('has the namespace, the node and the age as its facts, in that order, and leaves out a fact it has no word for', () => {
    expect(viewOf(rich, '11m').facts).toEqual([{ text: 'checkout' }, { text: 'd1b-pod-detail-control-plane' }, { text: '11m' }]);
    // A Pod that was never scheduled has no node.
    expect(viewOf(fixture('unschedulable'), '8m').facts).toEqual([{ text: 'checkout' }, { text: '8m' }]);
    expect(viewOf(fixture('unschedulable'), '').facts).toEqual([{ text: 'checkout' }]);
  });

  it('has the Logs and Shell commands the page gave it and the reason Delete is unavailable', () => {
    const { commands } = viewOf(rich);
    expect(commands?.primary).toMatchObject({ id: 'logs', label: 'Logs', onSelect: logs.onSelect });
    expect(commands?.primary).not.toHaveProperty('disabledReason', expect.any(String));
    expect(commands?.secondary?.[0]).toBe(shell.button);
    expect(commands?.danger).toMatchObject({
      id: 'delete',
      label: 'Delete',
      disabledReason: remove.disabledReason,
    });
  });

  it('carries the menus the page gave the Logs and Shell buttons, so each offers its containers itself, and the overflow menu holds none of them', () => {
    const logsMenu = [{ kind: 'action', id: 'logs:all', label: 'All containers', onSelect: vi.fn() }] as const;
    const shellMenu = [{ kind: 'group', id: 'shell:containers', label: 'Containers', items: [{ kind: 'action', id: 'shell:app', label: 'app', onSelect: vi.fn() }] }] as const;
    const view = podView(podOverview(podDetail(hostRecord(rich))), {
      ...inputs,
      logs: { onSelect: vi.fn(), menu: logsMenu },
      shell: { button: { ...shell.button, menu: shellMenu } },
    });
    expect(view.commands?.primary?.menu).toBe(logsMenu);
    expect(view.commands?.secondary?.[0]?.menu).toBe(shellMenu);
    expect(view.commands?.menu).toBeUndefined();
  });

  it('gives the header the Forward port entries the page gave, and the operation the forward is at, and says nothing of an operation when there is none', () => {
    const entries = [{ id: 'forward-port:0', label: 'Forward port 8080 (http)', onSelect: vi.fn(), disabled: false }];
    const operation = { title: 'Forward port 8080 of rich', state: 'running', text: 'Forwarding port 8080 of rich', progress: 'indeterminate' } as const;
    const forwarding = podView(podOverview(podDetail(hostRecord(rich))), { ...inputs, forward: { entries, operation } });
    expect(forwarding.commands?.menu?.[0]).toBe(entries[0]);
    expect(forwarding.operation).toBe(operation);
    const resting = viewOf(rich);
    expect(resting).not.toHaveProperty('operation');
    expect(resting.commands?.menu).toBeUndefined();
  });
});

describe('the Overview', () => {
  const view = viewOf(rich);

  it('opens with sections only: the summary line is gone, and the restarts it said are the Details card\'s Restarts row', () => {
    expect(overviewOf(view)).not.toHaveProperty('summary');
    expect(detailsOf(view).rows.find((row) => row.id === 'restarts')).toMatchObject({ label: 'Restarts', cell: { kind: 'text', text: '0' } });
  });

  it('is one tab, the Overview, with no count, when the page gives no Containers tab, and has the sections that have something to say, in the order of the design', () => {
    expect(Object.keys(view.tabs)).toEqual(['overview']);
    expect(view.counts).toBeUndefined();
    const inOrder = (kinds: ReadonlyArray<DetailSection['kind']>) =>
      [...sectionsOf(view)]
        .filter((candidate) => kinds.includes(candidate.kind))
        .sort((a, b) => (a.priority ?? 50) - (b.priority ?? 50))
        .map((candidate) => candidate.id);
    expect(inOrder(['kv', 'list'])).toEqual(['details', 'conditions']);
    expect(inOrder(['kv', 'table', 'tags'])).toEqual(['details', 'containers', 'init-containers', 'volumes', 'labels', 'annotations']);
  });

  it('keeps the full width for operational tables by placing metadata in the main column', () => {
    expect(tagsOf(view, 'labels').placement).toBeUndefined();
    expect(tagsOf(view, 'annotations').placement).toBeUndefined();
    expect(detailsOf(view).placement).toBeUndefined();
    for (const id of ['containers', 'init-containers', 'volumes']) {
      expect(tableOf(view, id).placement, id).toBeUndefined();
    }
  });

  it('draws the Details card in two columns, with a stable key for each row, and a value too long for half a card last, on a line of its own', () => {
    const details = detailsOf(view);
    expect(details).toMatchObject({ kind: 'kv', title: 'Details', columns: 2 });
    expect(details.rows.map((row) => row.id)).toEqual(['podIP', 'hostIP', 'qos', 'serviceAccount', 'created', 'restarts', 'node']);
    expect(details.rows.find((row) => row.id === 'podIP')).toMatchObject({ label: 'Pod IP', cell: { kind: 'text', text: '10.244.0.20', mono: true } });
  });

  it('counts the labels and the annotations, and shows ten of the one and six of the other before "Show all"', () => {
    expect(tagsOf(view, 'labels')).toMatchObject({ title: 'Labels', count: 12, visible: 10 });
    expect(tagsOf(view, 'annotations')).toMatchObject({ title: 'Annotations', count: 5, visible: 6 });
  });

  it('shows a protected annotation as its key and a mask, and a plain one as its key and value; the value of a protected one is in no section', () => {
    const { items } = tagsOf(view, 'annotations');
    expect(items.find((item) => item.key === 'example.io/api-token')).toEqual({ key: 'example.io/api-token', value: MASK });
    expect(items.find((item) => item.key === 'example.io/owner-team')).toEqual({ key: 'example.io/owner-team', value: 'payments' });
    expect(MASK).toBe('••••••••');
    expect(JSON.stringify(items)).not.toContain('do-not-show-this-token');
  });

  it('has no section for what a Pod does not have: a Pod with nothing but its token volume and no labels has no Volumes and no Labels', () => {
    expect(sectionsOf(viewOf(fixture('crashloop'))).map((candidate) => candidate.id)).toEqual(['details', 'conditions', 'containers', 'annotations']);
  });

  it('draws a Pod with nothing to say as no section at all', () => {
    const bare = viewOf({ metadata: { name: 'bare', namespace: 'n' } });
    expect(sectionsOf(bare)).toEqual([]);
  });
});

describe('the tables', () => {
  const view = viewOf(rich);
  const columnIds = (of: DetailView, id: string) => tableOf(of, id).columns.map((column: { readonly id: string }) => column.id);

  it('makes the state, the quantities and the restarts of the containers as wide as their longest words, so that a long state is not cut', () => {
    const widthIn = (of: DetailView, id: string) => tableOf(of, 'containers').columns.find((column: { readonly id: string }) => column.id === id)?.width ?? 0;
    const crashing = viewOf(fixture('crashloop'));
    const state = cellsOf(crashing, 'containers', 0).state;
    const word = state?.kind === 'status' ? state.label : '';
    expect(word.length).toBeGreaterThan('Running'.length);
    expect(widthIn(crashing, 'state')).toBeGreaterThan(widthIn(view, 'state'));
    expect(widthIn(crashing, 'state')).toBeGreaterThanOrEqual(word.length * 6.5 + 22 + 20);
  });

  it('has, for the containers, the Ports and Resources columns only when some container has something in them', () => {
    expect(columnIds(view, 'containers')).toEqual(['name', 'image', 'ports', 'resources', 'state', 'ready', 'restarts']);
    expect(columnIds(viewOf(fixture('crashloop')), 'containers')).toEqual(['name', 'image', 'state', 'ready', 'restarts']);
    // One container with a quantity and none with ports.
    expect(columnIds(viewOf(fixture('oom')), 'containers')).toEqual(['name', 'image', 'resources', 'state', 'ready', 'restarts']);
  });

  it('has no Ready for an init container: it has no readiness to report', () => {
    expect(columnIds(view, 'init-containers')).toEqual(['name', 'image', 'state', 'restarts']);
  });

  it('gives the same columns, by identity, to every render of the same kind of table: a table keeps its columns across renders', () => {
    expect(tableOf(viewOf(rich), 'containers').columns).toBe(tableOf(view, 'containers').columns);
  });

  it('keys each row by what it is, so a live update never remounts the others', () => {
    const containers = tableOf(view, 'containers');
    expect(containers.rows.map((row: unknown) => containers.getRowKey(row))).toEqual(['regular:app', 'regular:sidecar']);
    const volumes = tableOf(view, 'volumes');
    expect(volumes.rows.map((row: unknown) => volumes.getRowKey(row))).toEqual([
      'config#regular:app:/etc/app',
      'work#regular:app:/work',
      'work#init:init-config:/work',
      'cache#regular:app:/cache',
      'creds#regular:sidecar:/etc/creds',
    ]);
  });

  it('calls the sections of the three kinds of container what the Logs menu calls their groups', () => {
    const debugged = {
      metadata: { name: 'debugged', namespace: 'n' },
      spec: { containers: [{ name: 'app' }], initContainers: [{ name: 'setup' }], ephemeralContainers: [{ name: 'debugger' }] },
      status: { phase: 'Running' },
    };
    const view = viewOf(debugged);
    expect(['containers', 'init-containers', 'ephemeral-containers'].map((id) => section(view, id).title)).toEqual(['Containers', 'Init containers', 'Debug containers']);
  });
});

describe('the cells of the containers table', () => {
  it('draws the state with the glyph of its role and what the platform said in the tip; the ready count and the restarts as words', () => {
    const cells = cellsOf(viewOf(fixture('crashloop')), 'containers', 0);
    const state = draw(cells.state);
    expect(state).toHaveTextContent('CrashLoopBackOff');
    expect(state.querySelector('[data-ov-role="error"]')).not.toBeNull();
    expect(state.querySelector('[data-ov-tip]')?.getAttribute('data-ov-tip')).toMatch(/^back-off 5m0s restarting failed container=app/);
    expect(draw(cells.ready)).toHaveTextContent('No');
    const restarts = draw(cells.restarts);
    expect(restarts).toHaveTextContent('6 · Error');
    expect(restarts.querySelector('[data-ov-tip]')?.getAttribute('data-ov-tip')).toBe('Last exit code 2 at 2026-11-17 02:07 UTC');
  });

  it('draws a Pod that has not started as dashes that say what is missing: no readiness, no restarts', () => {
    const cells = cellsOf(viewOf(fixture('unschedulable')), 'containers', 0);
    expect(cells.ready).toEqual({ kind: 'none', reason: 'No readiness' });
    expect(cells.restarts).toEqual({ kind: 'none', reason: 'No restarts' });
    const state = draw(cells.state);
    expect(state).toHaveTextContent('Pending');
    expect(state.querySelector('[data-ov-role="progress"]')).not.toBeNull();
  });

  it('says the image in the code face, each port as a chip of its own, and the quantities as words', () => {
    const cells = cellsOf(viewOf(rich), 'containers', 0);
    expect(cells.image).toEqual({ kind: 'text', text: 'busybox:1.37.0', mono: true });
    expect(cells.ports).toEqual({ kind: 'tags', items: [{ text: 'http 8080/TCP' }, { text: '9090/UDP' }] });
    expect(draw(cells.resources)).toHaveTextContent('100–500 mCPU · 64–128 MiB');
  });

  it('keeps the tag of an image and the end of a mount path whole when the host cuts them in the middle', () => {
    const view = viewOf(rich);
    const image = tableOf(view, 'containers').columns.find((column) => column.id === 'image');
    const row: unknown = tableOf(view, 'containers').rows[0];
    expect(image?.keepEnd?.(row as never)).toBe(imageTail('busybox:1.37.0'));
    expect(tableOf(view, 'volumes').columns.find((column) => column.id === 'path')?.keepEnd?.(undefined as never)).toBe(20);
  });

  it('draws a container with no ports as a dash, not as an empty cell', () => {
    const cells = cellsOf(viewOf(rich), 'containers', 1);
    expect(cells.ports).toEqual({ kind: 'none', reason: 'No ports' });
    expect(cells.resources).toEqual({ kind: 'none', reason: 'No resources' });
  });

  it('draws a waiting container whose reason the table has no role for as work under way, as the mock does', () => {
    const odd = {
      metadata: { name: 'odd', namespace: 'n' },
      spec: { containers: [{ name: 'c', image: 'i' }] },
      status: { phase: 'Running', containerStatuses: [{ name: 'c', ready: false, restartCount: 0, state: { waiting: { reason: 'SomethingNew' } } }] },
    };
    const state = draw(cellsOf(viewOf(odd), 'containers', 0).state);
    expect(state).toHaveTextContent('SomethingNew');
    expect(state.querySelector('[data-ov-role="progress"]')).not.toBeNull();
  });

  it('draws a terminated container whose reason the table has no role for as healthy when it exited 0, and as an error when it did not', () => {
    const ended = (exitCode: number) => ({
      metadata: { name: 'ended', namespace: 'n' },
      spec: { containers: [{ name: 'c', image: 'i' }] },
      status: { phase: 'Failed', containerStatuses: [{ name: 'c', ready: false, restartCount: 0, state: { terminated: { exitCode, reason: 'SomethingElse' } } }] },
    });
    expect(draw(cellsOf(viewOf(ended(0)), 'containers', 0).state).querySelector('[data-ov-role="healthy"]')).not.toBeNull();
    expect(draw(cellsOf(viewOf(ended(1)), 'containers', 0).state).querySelector('[data-ov-role="error"]')).not.toBeNull();
  });
});

describe('the cells of the volumes table and the conditions list', () => {
  const volumeCells = (view: DetailView, row: number) => cellsOf(view, 'volumes', row);

  it('has one line for each mount: the container column only when the Pod has several containers, and the access in a column of its own', () => {
    const columnIds = (of: DetailView) => tableOf(of, 'volumes').columns.map((column: { readonly id: string }) => column.id);
    expect(columnIds(viewOf(rich))).toEqual(['name', 'type', 'source', 'container', 'path', 'access']);
    const single = { metadata: { name: 's', namespace: 'n' }, spec: { containers: [{ name: 'c', volumeMounts: [{ name: 'v', mountPath: '/v' }] }], volumes: [{ name: 'v', emptyDir: {} }] } };
    expect(columnIds(viewOf(single))).toEqual(['name', 'type', 'source', 'path', 'access']);
    expect(tableOf(viewOf(rich), 'volumes').rows).toHaveLength(5);
  });

  it('says the kind of a volume as one compact word with its glyph', () => {
    const claim = { metadata: { name: 'c', namespace: 'n' }, spec: { containers: [{ name: 'c', volumeMounts: [{ name: 'd', mountPath: '/d' }] }], volumes: [{ name: 'd', persistentVolumeClaim: { claimName: 'data' } }] } };
    expect(volumeCells(viewOf(claim), 0).type).toEqual({ kind: 'tags', items: [{ text: 'PVC', icon: 'hard-drive-download' }] });
  });

  it('draws what a source names as chips, and a link only where the plugin has a page for the kind: a ConfigMap is one, and so is a Secret', () => {
    const view = viewOf(rich);
    const config = volumeCells(view, 0).source;
    expect(config).toMatchObject({ kind: 'tags', items: [{ text: expect.stringContaining('rich-config'), to: { page: 'configmap' } }] });
    const secret = volumeCells(view, 4).source;
    expect(secret).toMatchObject({ kind: 'tags', items: [{ text: expect.stringContaining('rich-secret'), to: { page: 'secret' } }] });
  });

  it('says a medium and a limit in the tags of the source, with no destination: they are facts and not things', () => {
    const cache = volumeCells(viewOf(rich), 3).source;
    if (cache.kind !== 'tags') throw new Error('a source is tags');
    expect(cache.items.map((item) => item.text).join(' ')).toContain('Memory');
    expect(cache.items.map((item) => item.text).join(' ')).toContain('64 MiB limit');
    expect(cache.items.every((item) => item.to === undefined)).toBe(true);
  });

  it('draws the source of a volume that is a path as text, with its type in the tip, and where it is mounted', () => {
    const host = {
      metadata: { name: 'h', namespace: 'n' },
      spec: { containers: [{ name: 'c', volumeMounts: [{ name: 'h', mountPath: '/h' }] }], volumes: [{ name: 'h', hostPath: { path: '/var/log', type: 'Directory' } }] },
    };
    const cells = volumeCells(viewOf(host), 0);
    expect(cells.source).toMatchObject({ kind: 'tags', items: [{ text: expect.stringContaining('/var/log') }, { text: 'Type Directory' }] });
    expect(cells.path).toEqual({ kind: 'text', text: '/h', mono: true });
    expect(cells.type).toMatchObject({ kind: 'tags', items: [{ text: 'HostPath' }] });
  });

  it('draws each mount as a container, a path in the code face and an access: read only with a lock in words a screen reader reads, and read and write', () => {
    const view = viewOf(rich);
    const first = volumeCells(view, 0);
    expect(first.container).toMatchObject({ kind: 'text', text: 'app' });
    expect(first.path).toEqual({ kind: 'text', text: '/etc/app', mono: true });
    expect(first.access).toEqual({ kind: 'tags', items: [{ text: 'RO', icon: 'lock' }] });
    expect(volumeCells(view, 1).access).toEqual({ kind: 'tags', items: [{ text: 'RW' }] });
    // an init container says so in the tip of its name
    expect(volumeCells(view, 2).container).toMatchObject({ tip: 'Init container' });
  });

  it('draws the path inside the volume that a mount takes as a muted suffix, with its words for a screen reader', () => {
    const sub = { metadata: { name: 's', namespace: 'n' }, spec: { containers: [{ name: 'c', volumeMounts: [{ name: 'd', mountPath: '/var/lib/db', subPath: 'pgdata' }] }], volumes: [{ name: 'd', emptyDir: {} }] } };
    expect(volumeCells(viewOf(sub), 0).path).toEqual({ kind: 'text', text: '/var/lib/db \u203a pgdata', mono: true, tip: 'Sub path pgdata' });
  });

  it('says a second mount of a volume with the name in the muted colour and without its type and its source, which the first row says', () => {
    const second = volumeCells(viewOf(rich), 2);
    expect(second.name).toEqual({ kind: 'text', text: '\u21b3 work' });
    expect(second.type).toEqual(blank);
    expect(second.source).toEqual(blank);
    expect(volumeCells(viewOf(rich), 1).name).toEqual({ kind: 'text', text: 'work' });
  });

  it('draws a volume that nothing mounts as one row with a dash for its mount', () => {
    const idle = { metadata: { name: 'i', namespace: 'n' }, spec: { containers: [{ name: 'c' }], volumes: [{ name: 'idle', emptyDir: {} }] } };
    const cells = volumeCells(viewOf(idle), 0);
    expect(cells.path).toEqual({ kind: 'none', reason: 'Not mounted' });
    expect(cells.access).toEqual(blank);
  });

  it('says a condition that is not as it should be with its role, its status and reason, when it changed, and its message in the open', () => {
    const conditions = sectionsOf(viewOf(fixture('unschedulable'))).find((section) => section.id === 'conditions');
    const row = conditions?.kind === 'list' ? conditions.rows[0] : undefined;
    expect(row).toMatchObject({
      lead: { kind: 'status', label: 'PodScheduled', role: 'attention' },
      title: { kind: 'text', text: 'False \u00b7 Unschedulable' },
      meta: { kind: 'age' },
    });
    expect(row?.detail).toEqual(expect.stringContaining('nodes are available'));
  });
});

describe('the host admits every cell of the page', () => {
  const everyCell = (view: DetailView): readonly Cell[] =>
    sectionsOf(view).flatMap((candidate) => {
      if (candidate.kind === 'kv') {
        return candidate.rows.map((row) => row.cell);
      }

      if (candidate.kind === 'table') {
        return candidate.rows.flatMap((row: unknown) => candidate.columns.map((column) => (column.cell as (row: unknown) => Cell)(row)));
      }

      return [];
    });

  it('has no cell the vocabulary refuses, for a Pod with every table and for ones that crash, wait and end', () => {
    for (const object of [rich, fixture('crashloop'), fixture('unschedulable'), fixture('terminating')]) {
      const cells = everyCell(viewOf(object));
      expect(cells.length).toBeGreaterThan(0);
      for (const cell of cells) {
        expect(admitCell(cell), JSON.stringify(cell)).toEqual(cell);
      }
    }
  });

  it('admits the mark of none the continuation rows of the Volumes table draw as nothing', () => {
    expect(admitCell(blank)).toEqual(blank);
  });

  it('says what a source says beyond its name as chips of their own: the type of a host path, the audience of a token, the access a claim asks for', () => {
    const pod = {
      metadata: { name: 's', namespace: 'n' },
      spec: {
        containers: [{ name: 'c', volumeMounts: [{ name: 'h', mountPath: '/h' }, { name: 't', mountPath: '/t' }] }],
        volumes: [
          { name: 'h', hostPath: { path: '/var/log', type: 'Directory' } },
          { name: 't', projected: { sources: [{ serviceAccountToken: { audience: 'vault', path: 'token' } }] } },
        ],
      },
    };
    const source = (row: number) => {
      const cell = cellsOf(viewOf(pod), 'volumes', row).source;
      return cell.kind === 'tags' ? cell.items.map((item) => item.text) : [];
    };
    expect(source(0)).toEqual(['/var/log', 'Type Directory']);
    expect(source(1)).toContain('Audience vault');
  });

  it('draws an image reference of 160 characters, whole, with its tag kept when the host cuts it in the middle', () => {
    const imageOf = (length: number) => `registry.example.com/${'x'.repeat(length - 'registry.example.com/'.length - ':1.0'.length)}:1.0`;
    const podOf = (image: string) => ({ metadata: { name: 'long', namespace: 'n' }, spec: { containers: [{ name: 'c', image }] } });
    const image = imageOf(160);
    expect(image).toHaveLength(160);
    const view = viewOf(podOf(image));
    const cell = cellsOf(view, 'containers', 0).image;
    expect(cell).toEqual({ kind: 'text', text: image, mono: true });
    expect(admitCell(cell)).toEqual(cell);
    const column = tableOf(view, 'containers').columns.find((candidate) => candidate.id === 'image');
    expect(column?.keepEnd?.(tableOf(view, 'containers').rows[0] as never)).toBe(imageTail(image));
  });
});

describe('a view is a function of the Pod and its age', () => {
  it('is the same for the same Pod, and says the age it is given', () => {
    expect(JSON.stringify(viewOf(rich, '5m').facts)).toBe(JSON.stringify(viewOf(rich, '5m').facts));
    expect(viewOf(rich, '6m').facts?.at(-1)).toEqual({ text: '6m' });
  });
});

describe('the annotations of a Pod whose keys name a credential in other spellings', () => {
  const view = viewOf({ metadata: { name: 'p', namespace: 'n', annotations: { 'example.io/api_key': 'one', 'example.io/private_key': 'two', 'example.io/access_key': 'three', 'example.io/author': 'four' } }, status: {} });

  it('draws the mask where each value would be, and the value of no credential is in any section', () => {
    const { items } = tagsOf(view, 'annotations');
    for (const key of ['example.io/api_key', 'example.io/private_key', 'example.io/access_key']) {
      expect(items.find((item) => item.key === key), key).toEqual({ key, value: MASK });
    }

    expect(items.find((item) => item.key === 'example.io/author')).toEqual({ key: 'example.io/author', value: 'four' });
    expect(JSON.stringify(sectionsOf(view).map((candidate) => (candidate.kind === 'tags' ? candidate.items : [])))).not.toMatch(/"(one|two|three)"/);
  });
});
