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

  it('accepts a served nonpreferred API version but refuses mismatched native representations', () => {
    const host = hostRecord({
      apiVersion: 'autoscaling/v1', metadata: { labels: { tier: 'API' } },
    }, undefined, 'k8s:autoscaling/horizontalpodautoscalers');
    const [labels] = resourceFilters(model.record, []).fields;
    if (labels?.kind !== 'keyed') throw new Error('Expected a keyed Labels facet');
    expect(labels.read(model.row(host), 'tier')).toBe('API');

    for (const id of [
      'kubernetes.object.v1/v1',
      'kubernetes.object.v1/apps/v1',
      'kubernetes.object.v1/autoscaling/v2',
      'kubernetes.object.v1/autoscaling/v1/extra',
      'kubernetes.unknown.v1/autoscaling/v1',
    ]) {
      const row = model.row({ ...host, record: { ...host.record, representation: { id, revision: id } } });
      expect(labels.read(row, 'tier'), id).toBeNull();
    }
    const wrongType = model.row({ ...host, record: {
      ...host.record,
      reference: { ...host.record.reference, address: { ...host.record.reference.address, type: 'k8s:apps/deployments' } },
    } });
    expect(labels.read(wrongType, 'tier')).toBeNull();
    const stale = model.row({ ...host, record: {
      ...host.record, representation: { ...host.record.representation, revision: 'kubernetes.model.v1/autoscaling/v1' },
    } });
    expect(labels.read(stale, 'tier')).toBeNull();
  });

  it('keeps valid choices readable alongside rows that report an undeclared choice', () => {
    const [field] = resourceFilters(model.record, [{
      id: 'type', label: 'Type', kind: 'choice', options: [{ value: 'ClusterIP', label: 'ClusterIP' }],
      paths: ['/spec/type'],
      read: (_row, body) => {
        const spec = body.value.spec;
        const type = spec?.kind === 'map' ? spec.value.type : undefined;
        return type?.kind === 'string' ? type.value : undefined;
      },
    }]).fields;
    if (field?.kind !== 'choice') throw new Error('Expected a choice facet');
    const row = (spec: object) => model.row(hostRecord({ spec }, undefined, 'k8s:/services'));
    expect(field.read(row({ type: 'FutureType' }))).toBeNull();
    expect(field.read(row({ type: '' }))).toBeNull();
    expect(field.read(row({ type: 'ClusterIP' }))).toBe('ClusterIP');
    expect(field.read(row({}))).toBeUndefined();
  });

  it('does not expose a denied annotation or count its redaction against completeness', () => {
    const denied = 'kubectl.kubernetes.io/last-applied-configuration';
    const entries = {
      get [denied](): never { throw new Error('Denied annotation value was read'); },
      get 'example.com/extra'(): never { throw new Error('Withheld annotation value was read'); },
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
    const record = { ...host.record, body };
    const row = model.row({ ...host, record });
    const deniedPath = '/metadata/annotations/kubectl.kubernetes.io~1last-applied-configuration';
    const projected = (...paths: string[]) => model.row({
      ...host, record: { ...record, coverage: { kind: 'partial', paths } },
    });
    const catalog = resourceFilters(model.record, [], { hiddenAnnotationKeys: [denied] });
    const annotations = catalog.fields.find(({ id }) => id === 'annotations');
    if (annotations?.kind !== 'keyed') throw new Error('Expected a keyed annotation facet');
    for (const target of [row, projected(deniedPath), projected(`${deniedPath}/child`)]) {
      const keys = annotations.keys(target);
      expect(keys?.complete).toBe(true);
      expect(keys && Array.from(keys.names)).toEqual(['example.com/extra', 'note']);
      expect(annotations.read(target, denied)).toBeNull();
      expect(annotations.read(target, 'note')).toBe(true);
      expect(annotations.read(target, 'missing')).toBeUndefined();
    }
    expect(annotations.keyMode(denied)).toBe('hidden');
    const partial = projected(deniedPath, '/metadata/annotations/example.com~1extra');
    const keys = annotations.keys(partial);
    expect(keys?.complete).toBe(false);
    expect(keys && Array.from(keys.names)).toEqual(['note']);
    expect(annotations.read(partial, 'example.com/extra')).toBeNull();
  });
});
