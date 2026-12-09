import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { mountsOf } from '../../mounts';

import { MountsSection } from './MountsSection';
import { containerOf, layOutTables, renderSection, resolve } from './testing';

// The mounts of a container: a row for each path, what it is of, and whether it can be written, with a mark for what the platform does not do as a person may expect.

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

const rowOf = (root: Element, path: string) => root.querySelector(`[data-mount="${path}"]`)?.closest('tr') ?? null;

describe('the mounts of a container', () => {
  it('are a row for each, in the order of their paths, the root file system first when it cannot be written', () => {
    draw({
      securityContext: { readOnlyRootFilesystem: true },
      volumeMounts: [{ name: 'scratch', mountPath: '/tmp' }, { name: 'config', mountPath: '/etc/app', readOnly: true }],
    });
    const rows = within(screen.getByRole('region', { name: 'Mounts' })).getAllByRole('row').slice(1);
    expect(rows.map((row) => (within(row).getAllByRole('cell')[0]?.textContent ?? '').split(/[\s›]/u)[0])).toEqual(['/', '/etc/app', '/tmp']);
  });

  it('say what each is of: a link to the object a volume reads, and whether it can be written', () => {
    const { container } = draw({ volumeMounts: [{ name: 'config', mountPath: '/etc/app', readOnly: true }, { name: 'scratch', mountPath: '/tmp' }] });
    expect(within(rowOf(container, '/etc/app')!).getByRole('link', { name: /app-config/ })).toHaveAttribute('href', '#/configmap?namespace=cv1&name=app-config');
    expect(rowOf(container, '/etc/app')).toHaveTextContent('Read only');
    expect(rowOf(container, '/tmp')).toHaveTextContent('Read and write');
  });

  it('mark a path inside a volume that the platform never updates while the container runs, and no other', () => {
    const { container } = draw({ volumeMounts: [{ name: 'tls', mountPath: '/etc/tls/tls.crt', subPath: 'tls.crt' }, { name: 'config', mountPath: '/etc/app' }] });
    expect(container.querySelector('[data-mount="/etc/tls/tls.crt"] [data-ov-tip="Not updated while running"]')).not.toBeNull();
    expect(container.querySelector('[data-mount="/etc/app"] [data-ov-tip]')).toBeNull();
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
