import * as runtime from '@omniviewdev/runtime/ui/v2';
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { podPageDefinition } from '../pod';

import { rowLabel, rowTarget } from './definition';
import { deploymentDefinition } from './deployments/definition';
import { listDefinition } from './list';
import { podDefinition } from './pods/definition';
import { serviceDefinition } from './services/definition';
import { hostRecord } from './testing';

import { KINDS, detailTarget, kindPages } from './index';

// What the lists call a row in selection and command labels, and the identity of a detail page opened from the row's menu.

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** A record the way the list holds it: in a connection, with the incarnation the native record gives its object. */
function record(object: unknown, type: string, connection = 'west', incarnation: string | null = 'uid') {
  const made = hostRecord(object, undefined, type);
  made.route.connection = connection;
  if (incarnation !== null) {
    made.record.reference.incarnation = incarnation;
  }

  return made;
}
describe('what selection and row commands call an object', () => {
  it('keeps namespace-qualified labels, without exposing a key or UID', () => {
    for (const kind of KINDS) {
      const { rowLabel: label } = listDefinition(kind, detailTarget);
      for (const namespace of kind.namespaced ? ['shop', 'ops'] : ['']) {
        const row = kind.model.row(record({ kind: kind.kind, metadata: { name: 'one', namespace, uid: 'uid-x' } }, kind.type, 'west', 'uid-x'));
        const shown = label?.(row);
        expect(shown, kind.kind).toBe(namespace === '' ? 'one' : `${namespace}/one`);
        expect(shown, kind.kind).not.toContain(row.key);
        expect(shown, kind.kind).not.toContain('uid-x');
      }
    }
  });

  it('is the bare name of an object that lives in no namespace, nothing for a row that names no object, and never longer than the host takes of a name', () => {
    expect(rowLabel({ name: 'node-a', namespace: '' })).toBe('node-a');
    expect(rowLabel({ name: '', namespace: 'shop' })).toBeUndefined();
    const long = rowLabel({ name: 'n'.repeat(253), namespace: 'x'.repeat(63) });
    expect(long).toHaveLength(256);
    expect(long?.startsWith(`${'x'.repeat(63)}/n`)).toBe(true);
    expect(rowLabel({ name: 'n'.repeat(192), namespace: 'x'.repeat(63) })).toHaveLength(256);
  });

  it('is the object\'s own name in the heading of a page of one object, which the host takes from the route\'s parameter the page names its object by', () => {
    // The host's heading is the route parameter named by the definition's `identity.name` (`headingOf`), and the link of a row's name, which is the route that opens the page, carries the object's name under it.
    const pages = kindPages();
    for (const kind of KINDS.filter((candidate) => candidate.detail !== undefined)) {
      const found = kind === podDefinition ? { definition: podPageDefinition } : pages[kind.detail?.page ?? ''];
      const definition = found && 'definition' in found ? found.definition : undefined;
      expect(definition?.identity.name, kind.kind).toBe('name');
      const row = { key: 'row-key', name: 'one', namespace: kind.namespaced ? 'shop' : '', nameTail: 0, createdAt: undefined };
      expect(rowTarget(kind.detail, row)?.params[definition?.identity.name ?? ''], kind.kind).toBe('one');
    }
  });
});

describe('where a row\'s own page is, for a menu that opens one of its tabs', () => {
  const rowOf = (kind: typeof podDefinition | typeof deploymentDefinition | typeof serviceDefinition) =>
    (object: unknown, connection = 'west', incarnation: string | null = 'uid-x') =>
      kind.model.row(record(object, kind.type, connection, incarnation));
  const object = (kind: string, name: string) => ({
    apiVersion: 'v1',
    kind,
    metadata: { name, namespace: 'shop', uid: 'uid-x' },
  });

  it('names the page by the link the row\'s name makes and the key by the object\'s uid, for the Pod, the Deployment and the Service', () => {
    const cases = [
      [podDefinition, 'Pod', 'pod'],
      [deploymentDefinition, 'Deployment', 'deployment'],
      [serviceDefinition, 'Service', 'service'],
    ] as const;
    for (const [kind, noun, page] of cases) {
      const { rowDetail } = listDefinition(kind, detailTarget);
      const row = rowOf(kind)(object(noun, 'one'));
      expect(rowDetail?.(row), noun).toEqual({
        page,
        params: { namespace: 'shop', name: 'one' },
        key: 'uid-x',
      });
    }
  });

  it('has no target for a row whose record names no incarnation or one that no page could name its object by', () => {
    for (const kind of [podDefinition, deploymentDefinition, serviceDefinition]) {
      const { rowDetail } = listDefinition(kind, detailTarget);
      const row = rowOf(kind);
      expect(rowDetail?.(row(object('X', 'one'), 'west', null)), kind.kind).toBeUndefined();
      expect(rowDetail?.(row(object('X', 'one'), 'west', '')), kind.kind).toBeUndefined();
      expect(rowDetail?.(row(object('X', 'one'), 'west', 'u'.repeat(256))), kind.kind).toBeDefined();
      expect(rowDetail?.(row(object('X', 'one'), 'west', 'u'.repeat(257))), kind.kind).toBeUndefined();
      expect(rowDetail?.({ ...row(object('X', 'one')) }), kind.kind).toBeUndefined();
    }
  });

  // What another plugin adds to an object is on every row too: a row with no page to open offers no item that opens a tab.
  it('states no tab points on any page, and every list of a kind with a page says where a row\'s page is', () => {
    for (const [id, found] of Object.entries(kindPages())) {
      if (found.kind === 'detail') expect(found.definition, id).not.toHaveProperty('tabPoints');
    }
    const without = KINDS.filter((kind) => {
      if (kind.detail === undefined) return false;
      const row = kind.model.row(record({ apiVersion: 'v1', kind: kind.kind, metadata: { name: 'one', uid: 'uid-x', ...(kind.namespaced ? { namespace: 'shop' } : {}) } }, kind.type, 'west', 'uid-x'));
      return listDefinition(kind, detailTarget).rowDetail?.(row)?.key !== 'uid-x';
    });
    expect(without.map((kind) => kind.kind)).toEqual([]);
    expect(listDefinition(podDefinition, detailTarget)).not.toHaveProperty('rowOutlet');
  });
});
