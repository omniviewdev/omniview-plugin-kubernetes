import { jsonToValue, valueToJSON } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { withoutValues } from './manifest';

const shown = (body: object) => valueToJSON(withoutValues(jsonToValue(body)));

describe('the YAML of a Secret', () => {
  it('names each key and its size, and holds no value', () => {
    expect(shown({
      type: 'Opaque', immutable: false,
      metadata: { name: 'login', namespace: 'shop', uid: 'u', resourceVersion: '7', labels: { team: 'a' } },
      data: { password: { size: 19 } },
    })).toEqual({
      apiVersion: 'v1', kind: 'Secret', type: 'Opaque', immutable: false,
      metadata: { name: 'login', namespace: 'shop', uid: 'u', resourceVersion: 7n.toString(), labels: { team: 'a' } },
      data: { password: '<hidden: 19 bytes>' },
    });
  });

  it('copies nothing of a value a record should not hold, nor of an annotation that can hold one', () => {
    const text = JSON.stringify(shown({
      metadata: {
        name: 'login', namespace: 'shop',
        annotations: { 'kubectl.kubernetes.io/last-applied-configuration': 'canary-1', 'example.com/api-token': 'canary-2', note: 'kept' },
      },
      data: { password: 'canary-3', other: { size: 'canary-4', value: 'canary-5' } },
      stringData: { plain: 'canary-6' },
      extra: 'canary-7',
    }));
    expect(text).not.toContain('canary');
    expect(text).toContain('"note":"kept"');
    expect(text).toContain('"password":"<hidden>"');
    expect(text).toContain('"other":"<hidden>"');
  });
});
