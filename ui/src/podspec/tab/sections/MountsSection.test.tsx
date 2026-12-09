import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { mountsOf } from '../../mounts';

import { MountsSection } from './MountsSection';
import { containerOf, layOutTables, renderSection, resolve } from './testing';

// The mounts of a container, as a tree of their paths: a line for each path, the directory that two of them share a line of its own, the kind of volume before the path and, at the end of the line, what it is of, and whether it can be written, with a mark for what the
// platform does not do as a person may expect.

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
  ],
};

const draw = (container: Record<string, unknown>, rest: Record<string, unknown> = SPEC) => {
  const { spec, container: one } = containerOf(container, rest);
  return renderSection(<MountsSection model={mountsOf(spec, one, 'regular', 'cv1')} resolve={resolve} />);
};

const list = () => screen.getByRole('list', { name: 'Mounts' });
const rowOf = (root: Element, path: string) => root.querySelector(`[data-mount="${path}"]`)?.closest('[data-ov-part="row"]') ?? null;
const labels = (selector: string) => [...list().querySelectorAll(selector)].map((label) => label.textContent);

describe('the mounts of a container', () => {
  it('are a line for each path, in the order of the paths, the root file system first when it cannot be written, in a list and not in a table', () => {
    const { container } = draw({
      securityContext: { readOnlyRootFilesystem: true },
      volumeMounts: [{ name: 'scratch', mountPath: '/tmp' }, { name: 'config', mountPath: '/etc/app', readOnly: true }],
    });
    expect([...container.querySelectorAll('[data-mount]')].map((mount) => mount.getAttribute('data-mount'))).toEqual(['/', '/etc/app', '/tmp']);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('nest the paths that share a directory under a line of its own, and cut each to what is left of the path from the line above, whole in its tip', () => {
    const { container } = draw({
      volumeMounts: [{ name: 'config', mountPath: '/etc/app', readOnly: true }, { name: 'tls', mountPath: '/etc/tls/tls.crt', subPath: 'tls.crt' }, { name: 'scratch', mountPath: '/tmp' }],
    });
    expect(labels('[data-ov-part="label"]')).toEqual(['/etc', 'app', 'tls/tls.crt', '/tmp']);
    expect(labels('[data-ov-structural="true"] [data-ov-part="label"]')).toEqual(['/etc']);
    expect(rowOf(container, '/etc/tls/tls.crt')?.querySelector('[data-ov-part="label"] [data-ov-tip]')).toHaveAttribute('data-ov-tip', '/etc/tls/tls.crt');
  });

  it('say the kind of volume before the path, and what each is of at the end of the line: a link to the object a volume reads, and whether it can be written', () => {
    const { container } = draw({ volumeMounts: [{ name: 'config', mountPath: '/etc/app', readOnly: true }, { name: 'scratch', mountPath: '/tmp' }] });
    const config = rowOf(container, '/etc/app') as HTMLElement;
    expect(within(config.querySelector('[data-ov-part="lead"]') as HTMLElement).getByText('ConfigMap')).toBeInTheDocument();
    expect(within(config.querySelector('[data-ov-part="trail"]') as HTMLElement).getByRole('link', { name: /app-config/ })).toHaveAttribute('href', '#/configmap?namespace=cv1&name=app-config');
    expect(config).toHaveTextContent('Read only');
    const scratch = rowOf(container, '/tmp') as HTMLElement;
    expect(within(scratch.querySelector('[data-ov-part="lead"]') as HTMLElement).getByText('EmptyDir')).toBeInTheDocument();
    expect(scratch).toHaveTextContent('Read and write');
  });

  it('say the path inside a volume that is mounted as a quiet suffix of the line, after the path, with its words in the tip', () => {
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
    expect(rowOf(container, '/mnt')?.querySelector('[data-ov-tip="Bidirectional propagation"]')).not.toBeNull();
  });

  it('say a mark of a path as an image that has a name, which a screen reader reads where the glyph is not', () => {
    const { container } = draw({ volumeDevices: [{ name: 'raw', devicePath: '/dev/xvdb' }], volumeMounts: [{ name: 'tls', mountPath: '/etc/tls/tls.crt', subPath: 'tls.crt' }, { name: 'host', mountPath: '/mnt', mountPropagation: 'Bidirectional' }] });
    expect(within(rowOf(container, '/etc/tls/tls.crt') as HTMLElement).getByRole('img', { name: 'Not updated while running' })).toBeInTheDocument();
    expect(within(rowOf(container, '/mnt') as HTMLElement).getByRole('img', { name: 'Bidirectional propagation' })).toBeInTheDocument();
  });

  it('are not there for a container that mounts nothing', () => {
    const { container } = draw({});
    expect(container).toBeEmptyDOMElement();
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
    expect(screen.getByText('3')).toBeInTheDocument();
  });

  it('say on each line what a line of the tree says, in its order: the kind of volume, the path, and after it the path inside the volume, what the volume is of and whether it can be written', () => {
    const { container } = draw({ volumeMounts: WINDOWS });
    const [kind, path, end] = Array.from(lineOf(container, 'C:\\data\\config').children) as [HTMLElement, HTMLElement, HTMLElement];
    expect(kind).toHaveTextContent('ConfigMap');
    expect(path).toHaveTextContent('C:\\data\\config');
    expect(within(end).getByRole('link', { name: /app-config/ })).toHaveAttribute('href', '#/configmap?namespace=cv1&name=app-config');
    expect(end.querySelector('[data-ov-tip="Sub path cfg"]')).toHaveTextContent('cfg');
    expect(end).toHaveTextContent('Read only');
    const [logsKind, , logsEnd] = Array.from(lineOf(container, 'C:\\data\\logs').children) as [HTMLElement, HTMLElement, HTMLElement];
    expect(logsKind).toHaveTextContent('EmptyDir');
    expect(logsEnd).toHaveTextContent('Read and write');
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
