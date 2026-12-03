import type { Value } from '@omniviewdev/runtime/ui/v1';
import { describe, expect, it, vi } from 'vitest';

import { resourceFilters } from './resourceFilters';
import { identityOf, rowModel } from './rows';
import { hostRecord } from './testing';

type MapBody = Extract<Value, { kind: 'map' }>;
const model = rowModel((host) => identityOf(host, {}, false), () => [], true);

describe('Kubernetes resource facets', () => {
  it('only calls a scalar reader when its exact dependencies are known', () => {
    const host = hostRecord({ spec: { ports: [{ 'backend/name~': 'HTTPS' }] } });
    const read = vi.fn((body: MapBody) => {
      const spec = body.value.spec;
      const ports = spec?.kind === 'map' ? spec.value.ports : undefined;
      const port = ports?.kind === 'list' ? ports.value[0] : undefined;
      const name = port?.kind === 'map' ? port.value['backend/name~'] : undefined;
      return name?.kind === 'string' ? name.value : undefined;
    });
    const declaration = {
      id: 'backend', label: 'Backend', kind: 'string', suggest: 'observed',
      paths: ['/spec/ports/*/backend~1name~0'], read: (_row: unknown, body: MapBody) => read(body),
      policy: 'owner only',
    } as const;
    const [field] = resourceFilters(model.record, [declaration]).fields;
    if (field?.kind !== 'string') throw new Error('Expected an observed string facet');
    expect(field).not.toHaveProperty('paths');
    expect(field).not.toHaveProperty('policy');

    const limited = (paths: readonly string[]) => model.row({
      ...host, record: { ...host.record, coverage: { kind: 'partial', paths } },
    });
    for (const path of [
      '/spec/ports',
      '/spec/ports/0',
      '/spec/ports/0/backend~1name~0',
      '/spec/ports/10/backend~1name~0/child',
      '/other/invalid~2pointer',
    ]) {
      expect(field.read(limited([path])), path).toBeNull();
    }
    expect(field.read({ ...model.row(host) })).toBeNull();
    expect(read).not.toHaveBeenCalled();

    expect(field.read(limited([
      '/spec/ports/01/backend~1name~0',
      '/spec/ports/*/backend~1name~0',
      '/spec/ports/0/backend~01name~0',
      '/spec/ports/0/backend~1name~0-other',
    ]))).toBe('HTTPS');
    expect(field.read(model.row(hostRecord({})))).toBeUndefined();
  });

  it('never discovers a denied annotation, even on a record marked complete', () => {
    const denied = 'kubectl.kubernetes.io/last-applied-configuration';
    const entries = {
      get [denied](): never { throw new Error('Denied annotation value was read'); },
      get note(): never { throw new Error('Annotation value was read'); },
    };
    const host = hostRecord({}, 'secret-record', 'k8s:/secrets');
    const body: MapBody = {
      kind: 'map', value: {
        metadata: { kind: 'map', value: { annotations: { kind: 'map', value: entries } } },
        get data(): never { throw new Error('Secret data was read'); },
        get stringData(): never { throw new Error('Secret stringData was read'); },
      },
    };
    const row = model.row({ ...host, record: { ...host.record, body } });
    const catalog = resourceFilters(model.record, [], { hiddenAnnotationKeys: [denied] });
    const annotations = catalog.fields.find(({ id }) => id === 'annotations');
    if (annotations?.kind !== 'keyed') throw new Error('Expected a keyed annotation facet');
    const keys = annotations.keys(row);
    expect(keys?.complete).toBe(true);
    expect(keys && Array.from(keys.names)).toEqual(['note']);
    expect(annotations.keyMode(denied)).toBe('hidden');
    expect(annotations.read(row, denied)).toBeNull();
    expect(annotations.read(row, 'note')).toBe(true);
    expect(annotations.read(row, 'missing')).toBeUndefined();
  });
});
