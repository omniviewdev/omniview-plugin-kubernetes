import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ObjectFacts, ReferencedObjects } from '../../env';
import type { MountReading } from '../../mountFiles';
import { mountsOf } from '../../mounts';
import type { ReadSecret } from '../../reveal';
import { labConfigMapData, labSecretSizes } from '../../testing';

import { MountsSection } from './MountsSection';
import { containerOf, layOutTables, renderSection, resolve } from './testing';

// The mounts of a container, as a tree of their paths like the file system they are: a line for each segment of each path, nested, the kind of volume after the name and, at the end of the line in columns that line up (what it is of, and whether it can be
// written), with a mark for what the platform does not do as a person may expect. A mount of a volume that holds files of the API opens to the files and what is in them: the text of a key of a ConfigMap, a key of a Secret covered until it is asked for, the
// fields of the Pod a downward API volume writes.

// A chip row measures its chips with a canvas, which jsdom has none of.
layOutTables();

afterEach(cleanup);

const SPEC = {
  volumes: [
    { name: 'config', configMap: { name: 'app-config' } },
    { name: 'tls', secret: { secretName: 'api-tls' } },
    { name: 'scratch', emptyDir: {} },
    { name: 'raw', persistentVolumeClaim: { claimName: 'raw-block' } },
    { name: 'host', hostPath: { path: '/mnt' } },
    { name: 'info', downwardAPI: { items: [{ path: 'ns', fieldRef: { fieldPath: 'metadata.namespace' } }, { path: 'podip', fieldRef: { fieldPath: 'status.podIP' } }] } },
  ],
};

const SENTINEL = 'sentinel-secret-7e1b';

const facts = (name: string): ObjectFacts => ({
  source: { route: { connection: 'kind-a' }, reference: { address: { provider: 'kubernetes', authority: 'local:a', type: 'k8s:/secrets', scope: [{ dimension: 'namespace', value: 'cv1' }], id: name }, incarnation: `uid-${name}` } },
  version: '7',
  written: { all: undefined, keys: new Map() },
  addressKey: undefined,
});

const objectsOf = (known: Record<string, ObjectFacts> | undefined): ReferencedObjects => ({
  configMaps: { state: 'ready', objects: new Map(['app-config', 'flags', 'app-settings'].map((name) => [name, labConfigMapData(name)])) },
  secrets: { state: 'ready', objects: new Map(['app-db', 'api-tls'].map((name) => [name, labSecretSizes(name)])), ...(known === undefined ? {} : { facts: new Map(Object.entries(known)) }) },
});

const OBJECTS = objectsOf(undefined);

const draw = (container: Record<string, unknown>, rest: Record<string, unknown> = SPEC, over: { readonly objects?: ReferencedObjects; readonly read?: ReadSecret } = {}) => {
  const { spec, container: one } = containerOf(container, rest);
  const reading: MountReading = { objects: over.objects ?? OBJECTS, referent: { mode: 'template', spec, namespace: 'cv1', labels: {}, annotations: {} } };
  return renderSection(<MountsSection model={mountsOf(spec, one, 'regular', 'cv1', reading)} resolve={resolve} namespace="cv1" container="c" readSecret={over.read} />);
};

const list = () => screen.getByRole('list', { name: 'Mounts' });
const rowOf = (root: Element, path: string): HTMLElement => {
  const found = root.querySelector(`[data-mount="${path}"]`)?.closest<HTMLElement>('[data-ov-part="row"]');
  if (found === null || found === undefined) {
    throw new TypeError(`no line of ${path}`);
  }

  return found;
};
const labels = (selector: string) => [...list().querySelectorAll(selector)].map((label) => label.textContent);
const cellOf = (row: HTMLElement, column: string) => row.querySelector<HTMLElement>(`[data-ov-part="cell"][data-ov-column="${column}"]`);
const detailsOf = (row: HTMLElement) => row.closest('li')?.querySelector<HTMLElement>('[data-ov-part="details"]') ?? null;
const toggleOf = (row: HTMLElement) => row.querySelector<HTMLButtonElement>('[data-ov-part="toggle"]');
const open = (root: Element, path: string) => {
  const toggle = toggleOf(rowOf(root, path));
  if (toggle === null) {
    throw new TypeError(`${path} does not open`);
  }

  fireEvent.click(toggle);
};

describe('the mounts of a container', () => {
  it('are a line for each segment of each path, nested like the file system, in the order of the paths, the root file system first when it cannot be written, in a list and not in a table', () => {
    const { container } = draw({
      securityContext: { readOnlyRootFilesystem: true },
      volumeMounts: [{ name: 'scratch', mountPath: '/tmp' }, { name: 'config', mountPath: '/etc/app', readOnly: true }],
    });
    expect([...container.querySelectorAll('[data-mount]')].map((mount) => mount.getAttribute('data-mount'))).toEqual(['/', '/etc/app', '/tmp']);
    expect(labels('[data-ov-part="label"]')).toEqual(['/', 'etc', 'app', 'tmp']);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('nest the paths that share a directory under a line of its own, which only leads on and is muted, and say the whole path of each in its tip, with the volume', () => {
    const { container } = draw({
      volumeMounts: [{ name: 'config', mountPath: '/etc/app', readOnly: true }, { name: 'tls', mountPath: '/etc/tls/tls.crt', subPath: 'tls.crt' }, { name: 'scratch', mountPath: '/tmp' }],
    });
    expect(labels('[data-ov-part="label"]')).toEqual(['etc', 'app', 'tls', 'tls.crt', 'tmp']);
    expect(labels('[data-ov-structural="true"] [data-ov-part="label"]')).toEqual(['etc', 'tls']);
    expect(rowOf(container, '/etc/tls/tls.crt').querySelector('[data-ov-part="label"] [data-ov-tip]')).toHaveAttribute('data-ov-tip', '/etc/tls/tls.crt\nVolume tls');
  });

  it('say the kind of volume after the name of the path, and nothing of a directory that only leads on', () => {
    const { container } = draw({ volumeMounts: [{ name: 'config', mountPath: '/etc/app', readOnly: true }, { name: 'scratch', mountPath: '/tmp' }] });
    const config = rowOf(container, '/etc/app');
    expect(config.querySelector('[data-ov-part="label"]')?.compareDocumentPosition(config.querySelector('[data-ov-part="type"]') as Element)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(within(config.querySelector('[data-ov-part="type"]') as HTMLElement).getByText('ConfigMap')).toBeInTheDocument();
    expect(within(rowOf(container, '/tmp').querySelector('[data-ov-part="type"]') as HTMLElement).getByText('EmptyDir')).toBeInTheDocument();
    expect(container.querySelector('[data-ov-structural="true"] [data-ov-part="type"]')).toBeNull();
  });

  it('say what each is of and whether it can be written at the end of the line, each in a column of its own that is one track for the whole tree', () => {
    const { container } = draw({ volumeMounts: [{ name: 'config', mountPath: '/etc/app', readOnly: true }, { name: 'scratch', mountPath: '/tmp' }] });
    const config = rowOf(container, '/etc/app');
    expect(within(within(config).getByRole('group', { name: 'Source' })).getByRole('link', { name: /app-config/ })).toHaveAttribute('href', '#/configmap?namespace=cv1&name=app-config');
    expect(cellOf(config, 'access')).toHaveAttribute('aria-label', 'Access');
    expect(cellOf(rowOf(container, '/tmp'), 'source')).toHaveTextContent('Node disk');
    expect([...container.querySelectorAll('[data-ov-part="cell"]')].map((cell) => cell.getAttribute('data-ov-column'))).toEqual(['source', 'access', 'source', 'access']);
  });

  it('say the access as the Overview\'s table of volumes does, with the kit\'s access chip: read-only with a lock, read and write', () => {
    const { container } = draw({ volumeMounts: [{ name: 'config', mountPath: '/etc/app', readOnly: true }, { name: 'scratch', mountPath: '/tmp' }] });
    const readOnly = cellOf(rowOf(container, '/etc/app'), 'access')?.querySelector('[data-ov-part="access-chip"]');
    expect(readOnly).toHaveAttribute('data-ov-mode', 'read-only');
    expect(readOnly).toHaveAccessibleName('Read-only');
    const writable = cellOf(rowOf(container, '/tmp'), 'access')?.querySelector('[data-ov-part="access-chip"]');
    expect(writable).toHaveAttribute('data-ov-mode', 'read-write');
    expect(writable).toHaveAccessibleName('Read and write');
  });

  it('say the path inside a volume that is mounted as a quiet suffix of the line, after the kind of volume, with its words in the tip', () => {
    const { container } = draw({ volumeMounts: [{ name: 'tls', mountPath: '/etc/tls/tls.crt', subPath: 'tls.crt' }, { name: 'config', mountPath: '/etc/app' }] });
    const suffix = container.querySelector('[data-mount="/etc/tls/tls.crt"] [data-ov-tip="Sub path tls.crt"]');
    expect(suffix).toHaveTextContent('tls.crt');
    expect(container.querySelector('[data-mount="/etc/app"] [data-ov-tip^="Sub path"]')).toBeNull();
  });

  it('mark a path inside a volume that the platform never updates while the container runs, and no other', () => {
    const { container } = draw({ volumeMounts: [{ name: 'tls', mountPath: '/etc/tls/tls.crt', subPath: 'tls.crt' }, { name: 'config', mountPath: '/etc/app' }] });
    expect(container.querySelector('[data-mount="/etc/tls/tls.crt"] [data-ov-tip="Not updated while running"]')).not.toBeNull();
    expect(container.querySelector('[data-mount="/etc/app"] [data-ov-tip="Not updated while running"]')).toBeNull();
  });

  it('say a device a container uses, and a propagation that reaches the node', () => {
    const { container } = draw({ volumeDevices: [{ name: 'raw', devicePath: '/dev/xvdb' }], volumeMounts: [{ name: 'host', mountPath: '/mnt', mountPropagation: 'Bidirectional' }] });
    expect(rowOf(container, '/dev/xvdb')).toHaveTextContent('Device');
    expect(rowOf(container, '/mnt').querySelector('[data-ov-tip="Bidirectional propagation"]')).not.toBeNull();
  });

  it('say a mark of a path as an image that has a name, which a screen reader reads where the glyph is not', () => {
    const { container } = draw({ volumeDevices: [{ name: 'raw', devicePath: '/dev/xvdb' }], volumeMounts: [{ name: 'tls', mountPath: '/etc/tls/tls.crt', subPath: 'tls.crt' }, { name: 'host', mountPath: '/mnt', mountPropagation: 'Bidirectional' }] });
    expect(within(rowOf(container, '/etc/tls/tls.crt')).getByRole('img', { name: 'Not updated while running' })).toBeInTheDocument();
    expect(within(rowOf(container, '/mnt')).getByRole('img', { name: 'Bidirectional propagation' })).toBeInTheDocument();
  });

  it('are counted in the count box of the heading, a mount of the container for each', () => {
    draw({ securityContext: { readOnlyRootFilesystem: true }, volumeMounts: [{ name: 'scratch', mountPath: '/tmp' }, { name: 'config', mountPath: '/etc/app', readOnly: true }] });
    const heading = screen.getByRole('heading', { name: 'Mounts' });
    expect(heading.closest('[data-ov-part="lane"]')?.querySelector('[data-ov-part="count-box"]')).toHaveTextContent('3');
  });

  it('are not there for a container that mounts nothing', () => {
    const { container } = draw({});
    expect(container).toBeEmptyDOMElement();
  });
});

describe('what a mount holds, which opens from its line', () => {
  const READABLE = objectsOf({ 'api-tls': facts('api-tls'), 'app-db': facts('app-db') });

  it('has a toggle on the line of a volume that holds files, closed to begin with and with nothing of the files in the page, and none on the line of a volume that holds none', () => {
    const { container } = draw({ volumeMounts: [{ name: 'config', mountPath: '/etc/app', readOnly: true }, { name: 'scratch', mountPath: '/tmp' }] });
    const toggle = toggleOf(rowOf(container, '/etc/app'));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(detailsOf(rowOf(container, '/etc/app'))).toBeNull();
    expect(container).not.toHaveTextContent('eu-west-1');
    expect(toggleOf(rowOf(container, '/tmp'))).toBeNull();
  });

  it('says each key of a ConfigMap as a file named by the key with its text, once the line is opened, and closes again', () => {
    const { container } = draw({ volumeMounts: [{ name: 'config', mountPath: '/etc/app', readOnly: true }] });
    open(container, '/etc/app');
    const details = detailsOf(rowOf(container, '/etc/app')) as HTMLElement;
    expect(toggleOf(rowOf(container, '/etc/app'))).toHaveAttribute('aria-expanded', 'true');
    const files = within(details).getAllByRole('listitem');
    expect(files.map((file) => file.getAttribute('data-file'))).toEqual(['DATABASE_URL', 'LOG_LEVEL', 'REGION']);
    expect(files[1]).toHaveTextContent('info');
    expect(files[2]).toHaveTextContent('eu-west-1');
    open(container, '/etc/app');
    expect(detailsOf(rowOf(container, '/etc/app'))).toBeNull();
  });

  it('says a text of several lines whole, in the code face, and not the first line of it', () => {
    const { container } = draw({ volumeMounts: [{ name: 'settings', mountPath: '/etc/settings', subPath: 'config.yaml' }] }, { volumes: [{ name: 'settings', configMap: { name: 'app-settings' } }] });
    open(container, '/etc/settings');
    const text = within(detailsOf(rowOf(container, '/etc/settings')) as HTMLElement).getByText(/cache:/);
    expect(text.tagName).toBe('PRE');
    expect(text.textContent).toBe(labConfigMapData('app-settings').get('config.yaml'));
  });

  it('says the file of a mount of one key as the key alone, with no name of its own', () => {
    const { container } = draw({ volumeMounts: [{ name: 'settings', mountPath: '/etc/settings.yaml', subPath: 'config.yaml' }] }, { volumes: [{ name: 'settings', configMap: { name: 'app-settings' } }] });
    open(container, '/etc/settings.yaml');
    const [file] = within(detailsOf(rowOf(container, '/etc/settings.yaml')) as HTMLElement).getAllByRole('listitem');
    expect(file).toHaveAttribute('data-file', '');
    expect(file).toHaveTextContent('port: 8080');
  });

  it('covers the key of a Secret with its size and a Reveal that asks for nothing until it is pressed, and shows the value only between a press and what covers it again', async () => {
    const read = vi.fn<ReadSecret>(async () => btoa(SENTINEL));
    const { container } = draw({ volumeMounts: [{ name: 'tls', mountPath: '/etc/tls/tls.crt', subPath: 'tls.crt' }] }, SPEC, { objects: READABLE, read });
    open(container, '/etc/tls/tls.crt');
    const details = detailsOf(rowOf(container, '/etc/tls/tls.crt')) as HTMLElement;
    expect(within(details).getByRole('img', { name: 'tls.crt, hidden' })).toHaveTextContent('••••••••');
    expect(details).toHaveTextContent('25 B');
    expect(read).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toContain(SENTINEL);
    await act(async () => {
      fireEvent.click(within(details).getByRole('button', { name: 'Reveal tls.crt' }));
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toMatchObject({ kind: 'secret', route: { connection: 'kind-a' }, key: 'tls.crt', version: '7' });
    expect(await within(details).findByText(SENTINEL)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(within(details).getByRole('button', { name: 'Hide tls.crt' }));
    });
    expect(document.body.innerHTML).not.toContain(SENTINEL);
  });

  it('has the key of a Secret as the mask and its size alone where the page does not know the Secret by its incarnation: there is nothing to ask for', () => {
    const { container } = draw({ volumeMounts: [{ name: 'tls', mountPath: '/etc/tls/tls.crt', subPath: 'tls.crt' }] });
    open(container, '/etc/tls/tls.crt');
    const details = detailsOf(rowOf(container, '/etc/tls/tls.crt')) as HTMLElement;
    expect(details).toHaveTextContent('••••••••');
    expect(within(details).queryByRole('button', { name: /Reveal/ })).toBeNull();
  });

  it('says the fields of the Pod that a downward API volume writes, with the one the template cannot know muted, and the field each came from', () => {
    const { container } = draw({ volumeMounts: [{ name: 'info', mountPath: '/etc/podinfo' }] });
    open(container, '/etc/podinfo');
    const files = within(detailsOf(rowOf(container, '/etc/podinfo')) as HTMLElement).getAllByRole('listitem');
    expect(files.map((file) => file.getAttribute('data-file'))).toEqual(['ns', 'podip']);
    expect(files[0]).toHaveTextContent('metadata.namespace');
    expect(files[0]).toHaveTextContent('cv1');
    expect(within(files[1] as HTMLElement).getByRole('img', { name: /^Per Pod/ })).toBeInTheDocument();
  });

  it('says the object a file comes from only where the volume is made of several, which a projected volume is: the keys of one object are the object the line says', () => {
    const projected = { volumes: [{ name: 'all', projected: { sources: [{ configMap: { name: 'app-config' } }, { configMap: { name: 'flags' } }] } }] };
    const { container } = draw({ volumeMounts: [{ name: 'all', mountPath: '/etc/all' }] }, projected);
    open(container, '/etc/all');
    const files = within(detailsOf(rowOf(container, '/etc/all')) as HTMLElement).getAllByRole('listitem');
    expect(files.map((file) => file.getAttribute('data-file'))).toEqual(['DATABASE_URL', 'LOG_LEVEL', 'REGION', 'new-ui']);
    expect(within(files[0] as HTMLElement).getByRole('link', { name: /app-config/ })).toBeInTheDocument();
    expect(within(files[3] as HTMLElement).getByRole('link', { name: /flags/ })).toBeInTheDocument();
    cleanup();
    const { container: plain } = draw({ volumeMounts: [{ name: 'config', mountPath: '/etc/app' }] });
    open(plain, '/etc/app');
    expect(within(detailsOf(rowOf(plain, '/etc/app')) as HTMLElement).queryByRole('link')).toBeNull();
  });

  it('says why there is nothing to show, as the environment says it of a variable', () => {
    const { container } = draw({ volumeMounts: [{ name: 'config', mountPath: '/etc/app' }] }, SPEC, { objects: { ...OBJECTS, configMaps: { state: 'denied' } } });
    open(container, '/etc/app');
    expect(within(detailsOf(rowOf(container, '/etc/app')) as HTMLElement).getByRole('img', { name: 'No access to ConfigMap app-config' })).toBeInTheDocument();
  });

  it('does not open a mount that has mounts below it, which would hide them: they are the lines under it, and it has no toggle of its own for its files', () => {
    const { container } = draw({ volumeMounts: [{ name: 'config', mountPath: '/etc/app' }, { name: 'scratch', mountPath: '/etc/app/cache' }] });
    expect(toggleOf(rowOf(container, '/etc/app'))).toHaveAttribute('aria-expanded', 'true');
    expect(container.querySelector('[data-mount="/etc/app/cache"]')).not.toBeNull();
    expect(detailsOf(rowOf(container, '/etc/app'))).toBeNull();
  });
});

// A tree holds absolute paths with slashes, and says every path as one (`PathTree` would say `/C:\data` of `C:\data`, as a path from the root). A Windows container mounts at `C:\data` and at `\\.\pipe\name`, and the API accepts both: such a path is said as it was
// written, in a line of its own that has the same cells as a line of the tree, and where one of the paths of the container is such a path none is in a tree, since a tree would have to say the others differently from the way they are said there.
describe('the mounts of a container that has a path that is not an absolute path with slashes', () => {
  const WINDOWS = [
    { name: 'scratch', mountPath: 'C:\\data\\logs' },
    { name: 'config', mountPath: 'C:\\data\\config', readOnly: true, subPath: 'cfg' },
    { name: 'tls', mountPath: '\\\\.\\pipe\\docker_engine', readOnly: true },
  ];
  const lineOf = (root: Element, path: string): HTMLElement => {
    const line = [...root.querySelectorAll('[data-mount]')].find((mount) => mount.getAttribute('data-mount') === path)?.closest('li');
    if (!(line instanceof HTMLElement)) {
      throw new TypeError(`no line of ${path}`);
    }

    return line;
  };

  it('say each path as it was written, and not as a path from the root: no tree is drawn', () => {
    const { container } = draw({ volumeMounts: WINDOWS });
    for (const path of ['C:\\data\\logs', 'C:\\data\\config', '\\\\.\\pipe\\docker_engine']) {
      expect(within(list()).getByText(path)).toBeInTheDocument();
    }

    expect(list()).not.toHaveTextContent('/C:');
    expect(list()).not.toHaveTextContent('/\\\\');
    expect(container.querySelector('[data-ov-part="path-tree"]')).toBeNull();
  });

  it('are a line for each path, in the order of the paths, in a list that is named as the tree is', () => {
    const { container } = draw({ volumeMounts: WINDOWS });
    expect(within(list()).getAllByRole('listitem')).toHaveLength(3);
    expect([...container.querySelectorAll('[data-mount]')].map((mount) => mount.getAttribute('data-mount'))).toEqual(['C:\\data\\config', 'C:\\data\\logs', '\\\\.\\pipe\\docker_engine']);
    expect(screen.getByRole('heading', { name: 'Mounts' }).closest('[data-ov-part="lane"]')?.querySelector('[data-ov-part="count-box"]')).toHaveTextContent('3');
  });

  it('say on each line what a line of the tree says, in its order: the path, the kind of volume and the path inside the volume after it, then what the volume is of and whether it can be written', () => {
    const { container } = draw({ volumeMounts: WINDOWS });
    const [path, kind, ...cells] = Array.from(lineOf(container, 'C:\\data\\config').children) as HTMLElement[];
    expect(path).toHaveTextContent('C:\\data\\config');
    expect(kind).toHaveTextContent('ConfigMap');
    expect(kind.querySelector('[data-ov-tip="Sub path cfg"]')).toHaveTextContent('cfg');
    expect(within(cells[0] as HTMLElement).getByRole('link', { name: /app-config/ })).toHaveAttribute('href', '#/configmap?namespace=cv1&name=app-config');
    expect(within(cells[1] as HTMLElement).getByRole('img', { name: 'Read-only' })).toBeInTheDocument();
    const [, logsKind, , logsAccess] = Array.from(lineOf(container, 'C:\\data\\logs').children) as HTMLElement[];
    expect(logsKind).toHaveTextContent('EmptyDir');
    expect(within(logsAccess as HTMLElement).getByRole('img', { name: 'Read and write' })).toBeInTheDocument();
  });

  it('are lines for every path of the container where one of them is not a path with slashes: the others are said as they were written too', () => {
    const { container } = draw({ volumeMounts: [{ name: 'scratch', mountPath: '/tmp' }, { name: 'config', mountPath: '/etc/app' }, { name: 'tls', mountPath: 'C:\\data' }] });
    expect(container.querySelector('[data-ov-part="path-tree"]')).toBeNull();
    for (const path of ['/etc/app', '/tmp', 'C:\\data']) {
      expect(within(list()).getByText(path)).toBeInTheDocument();
    }
  });

  it('are a tree for a container whose paths all have slashes, as they were', () => {
    const { container } = draw({ volumeMounts: [{ name: 'scratch', mountPath: '/tmp' }, { name: 'config', mountPath: '/etc/app' }] });
    expect(container.querySelector('[data-ov-part="path-tree"]')).not.toBeNull();
  });
});
