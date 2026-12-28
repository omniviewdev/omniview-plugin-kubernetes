import { jsonToValue } from '@omniviewdev/runtime/ui/v2';
import { describe, expect, it } from 'vitest';

import { findManagedFieldsFold, hasFieldManagerEvidence, indexFieldOwnership, mapFieldOwnership, type FieldOwnershipMapping } from './ownership';
import { printSource } from './source';

const apiVersion = 'apps/v1';
const kind = 'Deployment';
const metadata = { name: 'cart', namespace: 'checkout', uid: 'opening-uid' };
const header = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: cart
  namespace: checkout
  uid: opening-uid
`;

function entry(manager: string, fieldsV1: unknown, overrides: Record<string, unknown> = {}) {
  return { manager, operation: 'Apply', apiVersion, fieldsType: 'FieldsV1', fieldsV1, ...overrides };
}

function cells(text: string, { marks }: FieldOwnershipMapping) {
  const rows = text.split(/\r?\n/);
  return marks.map(({ range, claims, changed }) => ({
    row: rows[range.startLineNumber - 1].trim(),
    anchor: rows[range.startLineNumber - 1].slice(range.startColumn - 1, range.endColumn - 1),
    claims,
    changed,
  }));
}

const ports = [
  { port: 80, protocol: 'TCP', name: 'web' },
  { port: 80, protocol: 'UDP', name: 'dns' },
  { port: '80', protocol: 'TCP', name: 'string' },
];

it('keeps actual co-owners, status evidence, literal field names, and exact container claims', () => {
  const fields = {
    'f:metadata': { 'f:labels': { 'f:app.kubernetes.io/name': {} } },
    'f:spec': { '.': {}, 'f:selector': {} },
  };
  const status = { 'f:status': { 'f:readyReplicas': {} } };
  const statusUpdate = { operation: 'Update', subresource: 'status' };
  const baseline = jsonToValue({
    apiVersion, kind,
    metadata: {
      ...metadata,
      labels: { 'app.kubernetes.io/name': 'cart', 'example.net/team': 'checkout' },
      managedFields: [
        entry('deployer', fields),
        entry('operator', fields),
        entry('operator', status, statusUpdate),
        entry('operator', status, statusUpdate),
        entry('operator', status),
      ],
    },
    spec: { selector: { matchLabels: { app: 'cart' } }, newField: true },
    status: { readyReplicas: 3, replicas: 5 },
  });
  const index = indexFieldOwnership(baseline);
  const text = printSource(baseline);
  const mapped = mapFieldOwnership(text, index);
  const annotations = cells(text, mapped);
  expect(index.managers).toEqual(['deployer', 'operator']);
  expect(mapped.partial).toBe(false);
  expect(annotations.map(({ anchor }) => anchor)).toEqual(['app.kubernetes.io/name', 'spec', 'selector', 'readyReplicas']);
  const apply = { manager: 'operator', operation: 'Apply', apiVersion, subresource: '' };
  expect(annotations[0].claims).toEqual([{ ...apply, manager: 'deployer' }, apply]);
  expect(annotations[3].claims).toEqual([{ ...apply, operation: 'Update', subresource: 'status' }, apply]);
  expect(annotations.map(({ changed }) => changed)).toEqual([false, false, false, false]);
});

it('re-anchors full typed multi-key selectors after reorder, with local changes but no draft evidence', () => {
  const baseline = jsonToValue({
    apiVersion, kind,
    metadata: { ...metadata, managedFields: [
      entry('deployer', { 'f:spec': { 'f:ports': { 'k:{"port":80,"protocol":"TCP"}': { 'f:name': {} } } } }),
      entry('operator', { 'f:spec': { 'f:ports': { 'k:{"protocol":"TCP","port":80.0}': { 'f:name': {} } } } }),
    ] },
    spec: { ports },
  });
  const text = `${header}  managedFields:
    - manager: draft-only
      operation: Apply
      apiVersion: apps/v1
      fieldsType: FieldsV1
      fieldsV1: {f:spec: {}}
spec:
  ports:
    - port: '80'
      protocol: TCP
      name: string
    - port: 80
      protocol: UDP
      name: dns
    - name: local
      port: 81
      protocol: TCP
    - protocol: TCP
      port: 80
      name: web-edited
`;
  const mapped = mapFieldOwnership(text, indexFieldOwnership(baseline));
  const annotations = cells(text, mapped);
  expect(mapped.partial).toBe(false);
  expect(annotations).toEqual([{
    row: 'name: web-edited', anchor: 'name', changed: true,
    claims: [
      { manager: 'deployer', operation: 'Apply', apiVersion, subresource: '' },
      { manager: 'operator', operation: 'Apply', apiVersion, subresource: '' },
    ],
  }]);
});

it.each(['baseline', 'draft'])('never chooses a duplicate selector in the %s', (duplicateIn) => {
  const baseline = jsonToValue({
    apiVersion, kind,
    metadata: { ...metadata, managedFields: [entry('operator', {
      'f:spec': { 'f:ports': { 'k:{"port":80,"protocol":"TCP"}': { 'f:name': {} } }, 'f:replicas': {} },
    })] },
    spec: { ports: duplicateIn === 'baseline' ? [ports[0], { ...ports[0], name: 'twin' }] : ports, replicas: 2 },
  });
  const text = `${header}spec:
  ports:
    - port: 80
      protocol: TCP
      name: web
${duplicateIn === 'draft' ? '    - port: 80\n      protocol: TCP\n      name: twin\n' : ''}  replicas: 2
`;
  const mapped = mapFieldOwnership(text, indexFieldOwnership(baseline));
  expect(mapped.partial).toBe(true);
  expect(cells(text, mapped).map(({ row }) => row)).toEqual(['replicas: 2']);
});

it('matches structural set values and lossless wide numbers without choosing close neighbors', () => {
  const max = 9223372036854775807n;
  const baseline = jsonToValue({
    apiVersion, kind,
    metadata: { ...metadata, managedFields: [entry('operator', { 'f:spec': {
      'f:members': { 'v:{"id":9223372036854775807,"state":[true,"ready"]}': {} },
      'f:items': { 'k:{"id":9223372036854775807}': { 'f:message': {} } },
    } })] },
    spec: {
      members: [{ id: max, state: [true, 'ready'] }, { id: max - 1n, state: [true, 'ready'] }, { id: max, state: ['ready', true] }],
      items: [{ id: max - 1n, message: 'neighbor' }, { id: max, message: 'match' }],
    },
  });
  const text = `${header}spec:
  members:
    - {state: [true, ready], id: 9223372036854775806}
    - {state: [ready, true], id: 9223372036854775807}
    - {state: [true, ready], id: 0x7FFFFFFFFFFFFFFF}
  items:
    - id: 9223372036854775807
      message: match
    - id: 9223372036854775806
      message: neighbor
`;
  const mapped = mapFieldOwnership(text, indexFieldOwnership(baseline));
  expect(mapped.partial).toBe(false);
  expect(cells(text, mapped).map(({ row, anchor, changed }) => ({ row, anchor, changed }))).toEqual([
    { row: '- {state: [true, ready], id: 0x7FFFFFFFFFFFFFFF}', anchor: '-', changed: false },
    { row: 'message: match', anchor: 'message', changed: false },
  ]);
});

it('anchors a positional claim only while the baseline list is structurally unchanged', () => {
  const baseline = jsonToValue({
    apiVersion, kind,
    metadata: { ...metadata, managedFields: [entry('operator', { 'f:spec': { 'f:args': { 'i:1': {} } } })] },
    spec: { args: ['alpha', 'beta'] },
  });
  const index = indexFieldOwnership(baseline);
  const unchanged = `# Moved by a comment\n${header}spec:\n  args:\n    - alpha\n    - beta\n`;
  const mapped = mapFieldOwnership(unchanged, index);
  expect(mapped.partial).toBe(false);
  expect(cells(unchanged, mapped).map(({ row }) => row)).toEqual(['- beta']);
  expect(mapFieldOwnership(`${header}spec:\n  args:\n    - beta\n    - alpha\n`, index)).toMatchObject({ marks: [], partial: true });
});

it('does not attribute the first field of a positional item to its item-presence claim', () => {
  const baseline = jsonToValue({
    apiVersion, kind, metadata: { ...metadata, managedFields: [entry('operator', {
      'f:spec': { 'f:items': { 'i:0': { '.': {}, 'f:owned': {} } } },
    })] },
    spec: { items: [{ unowned: 1, owned: 2 }] },
  });
  const text = `${header}spec:\n  items:\n    - unowned: 1\n      owned: 2\n`;
  const mapped = mapFieldOwnership(text, indexFieldOwnership(baseline));
  expect(mapped.partial).toBe(true);
  expect(cells(text, mapped).map(({ row }) => row)).toEqual(['owned: 2']);
});

it('keeps distinct key shapes and structural values separate in a list index', () => {
  const baseline = jsonToValue({
    apiVersion, kind, metadata: { ...metadata, managedFields: [entry('operator', { 'f:spec': { 'f:ports': {
      'k:{"name":"web"}': { 'f:name': {} },
      'k:{"port":80,"protocol":"UDP"}': { 'f:name': {} },
      'v:{"name":"string","port":"80","protocol":"TCP"}': {},
    } } })] },
    spec: { ports },
  });
  const text = `${header}spec:
  ports:
    - port: 80
      protocol: UDP
      name: dns
    - {protocol: TCP, port: '80', name: string}
    - port: 80
      protocol: TCP
      name: web
`;
  const index = indexFieldOwnership(baseline);
  const mapped = mapFieldOwnership(text, index);
  expect(mapped.partial).toBe(false);
  expect(cells(text, mapped).map(({ row }) => row)).toEqual(['name: dns', "- {protocol: TCP, port: '80', name: string}", 'name: web']);

  const duplicate = text.replace("    - {protocol: TCP, port: '80', name: string}\n",
    "    - {protocol: TCP, port: '80', name: string}\n    - {name: string, port: '80', protocol: TCP}\n");
  const ambiguous = mapFieldOwnership(duplicate, index);
  expect(ambiguous.partial).toBe(true);
  expect(cells(duplicate, ambiguous).map(({ row }) => row)).toEqual(['name: dns', 'name: web']);
});

it('preserves proven paths despite unsupported records, unavailable branches, and invalid selector JSON', () => {
  const baseline = jsonToValue({
    apiVersion, kind,
    metadata: { ...metadata, managedFields: [
      entry('deployer', { 'f:spec': {
        'f:replicas': {},
        'f:ports': {
          'k:{"port":80,"\\u0070ort":80}': { 'f:name': {} },
          'k:{port:80}': { 'f:name': {} },
          'k:{}': {},
          'x:future': {},
          'i:-1': {},
          'i:1': {},
        },
        'f:malformed': [],
        'f:localOnly': {},
      } }),
      entry('older', { 'f:spec': { 'f:replicas': {} } }, { apiVersion: 'apps/v1beta1' }),
      entry('unsupported', { 'f:spec': { 'f:replicas': {} } }, { fieldsType: 'FieldsV2' }),
      { manager: 'incomplete', operation: 'Apply', apiVersion, fieldsType: 'FieldsV1' },
      { operation: 'Apply', fieldsType: 'FieldsV1' },
    ] },
    spec: { replicas: 2, ports: [ports[0]], malformed: true },
  });
  const text = `${header}spec:\n  replicas: 2\n  ports:\n    - port: 80\n      name: web\n  malformed: true\n  localOnly: true\n`;
  const index = indexFieldOwnership(baseline);
  const mapped = mapFieldOwnership(text, index);
  expect(hasFieldManagerEvidence(baseline)).toBe(true);
  expect(index.managers).toEqual(['deployer', 'incomplete', 'older', 'unsupported']);
  expect(mapped.partial).toBe(true);
  expect(cells(text, mapped).map(({ row, claims }) => [row, claims.map(({ manager }) => manager)])).toEqual([['replicas: 2', ['deployer']]]);
});

it('distinguishes unavailable ownership data from a present empty record', () => {
  const absent = jsonToValue({ apiVersion, kind, metadata });
  const empty = jsonToValue({ apiVersion, kind, metadata: { ...metadata, managedFields: [] } });
  for (const record of [absent, empty]) expect(hasFieldManagerEvidence(record)).toBe(false);
  expect(indexFieldOwnership(absent)).toMatchObject({ managers: [], partial: true });
  expect(indexFieldOwnership(empty)).toMatchObject({ managers: [], partial: false });
});

it.each([
  ['apps/v1', 'apps/v2'], ['Deployment', 'StatefulSet'], ['name: cart', 'name: other'],
  ['namespace: checkout', 'namespace: platform'], ['uid: opening-uid', 'uid: other-uid'],
])('does not map an opening record onto changed resource identity (%s)', (before, after) => {
  const baseline = jsonToValue({
    apiVersion, kind, metadata: { ...metadata, managedFields: [entry('operator', { 'f:spec': { 'f:replicas': {} } })] },
    spec: { replicas: 2 },
  });
  const text = `${header.replace(before, after)}spec:\n  replicas: 2\n`;
  expect(mapFieldOwnership(text, indexFieldOwnership(baseline))).toMatchObject({ marks: [], partial: true });
});

it.each(['  replicas: [\n', '  replicas: 2\n  replicas: 3\n'])('clears marks for invalid YAML (%s)', (spec) => {
  const baseline = jsonToValue({
    apiVersion, kind, metadata: { ...metadata, managedFields: [entry('operator', { 'f:spec': { 'f:replicas': {} } })] },
    spec: { replicas: 2 },
  });
  expect(mapFieldOwnership(`${header}spec:\n${spec}`, indexFieldOwnership(baseline))).toMatchObject({ marks: [], partial: true });
});

it('skips aliases that could introduce a second list match', () => {
  const baseline = jsonToValue({
    apiVersion, kind, metadata: { ...metadata, managedFields: [entry('operator', {
      'f:spec': { 'f:ports': { 'k:{"port":80}': { 'f:name': {} } } },
    })] },
    spec: { ports: [ports[0]] },
  });
  const text = `${header}spec:\n  ports:\n    - &web\n      port: 80\n      name: web\n    - *web\n`;
  expect(mapFieldOwnership(text, indexFieldOwnership(baseline))).toMatchObject({ marks: [], partial: true });
});

it('skips opaque YAML keys in field lookups and selectors without clearing independent paths', () => {
  const baseline = jsonToValue({
    apiVersion, kind, metadata: { ...metadata, managedFields: [entry('operator', { 'f:spec': {
      'f:containers': { 'k:{"name":"app"}': { 'f:image': {} } },
      'f:labels': { 'f:owned': {} },
      'f:replicas': {},
    } })] },
    spec: { containers: [{ name: 'app', image: 'saved' }], labels: { owned: 'saved' }, replicas: 2 },
  });
  const text = `${header}spec:
  containers:
    - &n name: app
      image: saved
    - *n : app
      image: shadow
  labels:
    &label owned: saved
    *label : shadow
  replicas: 2
`;
  const mapped = mapFieldOwnership(text, indexFieldOwnership(baseline));
  expect(mapped.partial).toBe(true);
  expect(cells(text, mapped).map(({ row }) => row)).toEqual(['replicas: 2']);
});

it('keeps isolated flow fields without attributing an inline sibling to a claimed field', () => {
  const baseline = jsonToValue({
    apiVersion, kind, metadata: { ...metadata, managedFields: [entry('operator', { 'f:spec': {
      'f:ports': {}, 'f:labels': { 'f:owned': {}, 'f:isolated': {} }, 'f:inline': { 'f:owned': {} },
    } })] },
    spec: { ports: [80, 81], labels: { unclaimed: 'a', owned: 'b', isolated: 'c' }, inline: { owned: 'a', unclaimed: 'b' } },
  });
  const text = `${header}spec:
  ports: [80, 81]
  labels: {
    unclaimed: a, owned: b,
    isolated: c
  }
  inline: {owned: a, unclaimed: b}
`;
  const mapped = mapFieldOwnership(text, indexFieldOwnership(baseline));
  expect(mapped.partial).toBe(true);
  expect(cells(text, mapped).map(({ anchor }) => anchor)).toEqual(['isolated']);
  const blockPorts = text.replace('ports: [80, 81]', 'ports:\n    - 80\n    - 81');
  expect(cells(blockPorts, mapFieldOwnership(blockPorts, indexFieldOwnership(baseline))).map(({ anchor }) => anchor)).toEqual(['ports', 'isolated']);
});

it.each(['different', 'unrecorded', 'same'])('uses one inline map rail only when every child has the same evidence (%s)', (environment) => {
  const evidence = [
    entry('operator', { 'f:metadata': { 'f:labels': { '.': {}, 'f:app': {}, ...(environment === 'same' ? { 'f:env': {} } : {}) } } }),
    ...(environment === 'different' ? [entry('deployer', { 'f:metadata': { 'f:labels': { 'f:env': {} } } })] : []),
  ];
  const baseline = jsonToValue({
    apiVersion, kind, metadata: { ...metadata, labels: { app: 'api', env: 'prod' }, managedFields: evidence },
  });
  const index = indexFieldOwnership(baseline);
  const inline = `${header}  labels: {app: api, env: prod}\n`;
  const mapped = mapFieldOwnership(inline, index);
  if (environment === 'same') {
    expect(mapped.partial).toBe(false);
    expect(cells(inline, mapped).map(({ anchor, claims }) => [anchor, claims.map(({ manager }) => manager)])).toEqual([['labels', ['operator']]]);
  } else expect(mapped).toMatchObject({ marks: [], partial: true });

  const separate = `${header}  labels:\n    app: api\n    env: prod\n`;
  const rows = cells(separate, mapFieldOwnership(separate, index)).map(({ anchor, claims }) => [anchor, claims[0].manager]);
  expect(rows).toEqual([
    ['labels', 'operator'], ['app', 'operator'],
    ...(environment === 'unrecorded' ? [] : [['env', environment === 'same' ? 'operator' : 'deployer']]),
  ]);
});

it('does not infer that a container leaf owns a new inline child', () => {
  const baseline = jsonToValue({
    apiVersion, kind, metadata: { ...metadata, labels: { app: 'api' }, managedFields: [
      entry('operator', { 'f:metadata': { 'f:labels': {} } }),
      entry('deployer', { 'f:metadata': { 'f:labels': { 'f:app': {} } } }),
    ] },
  });
  const index = indexFieldOwnership(baseline);
  const inline = `${header}  labels: {new: local}\n`;
  expect(mapFieldOwnership(inline, index)).toMatchObject({ marks: [], partial: true });
  const block = `${header}  labels:\n    new: local\n`;
  expect(cells(block, mapFieldOwnership(block, index)).map(({ anchor, changed }) => [anchor, changed])).toEqual([['labels', true]]);
});

it('does not re-anchor string-keyed ownership onto a plain value Kubernetes reads as a boolean', () => {
  const baseline = jsonToValue({
    apiVersion, kind, metadata: { ...metadata, managedFields: [
      entry('operator', { 'f:spec': { 'f:env': { 'k:{"name":"yes"}': { 'f:value': {} } } } }),
    ] },
    spec: { env: [{ name: 'yes', value: 'saved' }] },
  });
  const index = indexFieldOwnership(baseline);
  const quoted = `${header}spec:\n  env:\n    - name: "yes"\n      value: saved\n`;
  expect(cells(quoted, mapFieldOwnership(quoted, index)).map(({ anchor }) => anchor)).toEqual(['value']);
  expect(mapFieldOwnership(quoted.replace('"yes"', 'yes'), index)).toMatchObject({ marks: [], partial: true });
});

it('suppresses conflicting rails when an item claim and its first field share one line', () => {
  const baseline = jsonToValue({
    apiVersion, kind,
    metadata: { ...metadata, managedFields: [
      entry('deployer', { 'f:spec': { 'f:ports': { 'k:{"port":80}': { '.': {}, 'f:name': {} } } } }),
      entry('operator', { 'f:spec': { 'f:ports': { 'k:{"port":80}': { 'f:port': {} } } } }),
    ] },
    spec: { ports: [ports[0]] },
  });
  const index = indexFieldOwnership(baseline);
  const inline = `${header}spec:\n  ports:\n    - port: 80\n      protocol: TCP\n      name: web\n`;
  const separate = inline.replace('- port: 80', '-\n      port: 80');
  const mapped = mapFieldOwnership(inline, index);
  expect(mapped.partial).toBe(true);
  expect(cells(inline, mapped).map(({ anchor }) => anchor)).toEqual(['name']);
  const isolated = mapFieldOwnership(separate, index);
  expect(isolated.partial).toBe(false);
  expect(cells(separate, isolated).map(({ anchor }) => anchor)).toEqual(['-', 'port', 'name']);
});

it('does not show a keyed membership claim on an unclaimed inline field', () => {
  const opening = (itemFields: Record<string, object>) => jsonToValue({
    apiVersion, kind, metadata: { ...metadata, managedFields: [entry('operator', {
      'f:spec': { 'f:containers': { 'k:{"name":"app"}': itemFields } },
    })] },
    spec: { containers: [{ name: 'app', image: 'saved' }] },
  });
  const index = indexFieldOwnership(opening({ '.': {} }));
  const inline = `${header}spec:\n  containers:\n    - image: draft\n      name: app\n`;
  expect(mapFieldOwnership(inline, index)).toMatchObject({ marks: [], partial: true });

  const separate = inline.replace('- image: draft', '-\n      image: draft');
  const standalone = mapFieldOwnership(separate, index);
  expect(standalone.partial).toBe(false);
  expect(cells(separate, standalone).map(({ anchor, changed }) => [anchor, changed])).toEqual([['-', true]]);

  const proven = mapFieldOwnership(inline, indexFieldOwnership(opening({ '.': {}, 'f:image': {} })));
  expect(proven.partial).toBe(false);
  expect(cells(inline, proven).map(({ row, changed }) => [row, changed])).toEqual([['- image: draft', true]]);
});

describe('initial managed fields fold', () => {
  it('counts the printed lines, ignoring scalar and nested lookalikes before the metadata list', () => {
    const text = printSource(jsonToValue({
      example: 'managedFields:\n  - manager: example',
      spec: { metadata: { managedFields: [{ manager: 'nested' }] } },
      metadata: {
        annotations: { note: 'some text\nmanagedFields:\n  - manager: note' },
        managedFields: [{ manager: 'apply', fieldsV1: { 'f:metadata': {} } }, { manager: 'controller' }],
        name: 'cart',
      },
      status: { ready: true },
    }));
    const fold = findManagedFieldsFold(text, 'printed');
    expect(fold).toEqual(findManagedFieldsFold(text));
    expect(text.split('\n').slice(fold?.startLineNumber, fold?.endLineNumber)).toEqual([
      '    - manager: apply', '      fieldsV1:', '        f:metadata: {}', '    - manager: controller',
    ]);
  });

  it.each([
    { metadata: { managedFields: [{}] } },
    { metadata: { managedFields: [{ manager: 'apply' }] }, spec: { replicas: 3 } },
    { metadata: { managedFields: [{ manager: 'first\n\nlast\n\n' }], name: 'cart' } },
    { metadata: { managedFields: { manager: 'not a list' } } },
    { metadata: { managedFields: [] } },
    { metadata: { managedFields: null } },
    { spec: { metadata: { managedFields: [{ manager: 'nested' }] } } },
  ])('matches the parsed extent for printed %j', (body) => {
    const text = printSource(jsonToValue(body));
    expect(findManagedFieldsFold(text, 'printed')).toEqual(findManagedFieldsFold(text));
  });

  it('folds exactly the complete metadata value, not nested lookalikes or trailing siblings', () => {
    const text = `# header
metadata:
  "managedFields": # the key remains visible
  # evidence starts here
  - manager: apply
    fieldsV1:
      f:metadata: {}
  - manager: controller
    fieldsV1: {}
  # trailing metadata comment
  name: cart
spec:
  metadata:
    managedFields:
      - manager: nested
`.replaceAll('\n', '\r\n');
    expect(findManagedFieldsFold(text)).toEqual({ startLineNumber: 3, endLineNumber: 9 });
  });

  it('includes a separate flow closing delimiter but never hides other fields on that line', () => {
    expect(findManagedFieldsFold('metadata:\n  managedFields: [\n    {manager: apply}\n  ] # inside\n  name: cart\n'))
      .toEqual({ startLineNumber: 2, endLineNumber: 4 });
    expect(findManagedFieldsFold('metadata: {\n  managedFields: [\n    {manager: apply}\n  ], name: cart\n}\n')).toBeUndefined();
  });

  it.each([
    'metadata:\n  managedFields: []\n',
    'metadata:\n  managedFields:\n    - manager: one\n  managedFields:\n    - manager: two\n',
    'metadata:\n  managedFields: [\n    {manager: apply}\n',
    'spec:\n  metadata:\n    managedFields:\n      - manager: nested\n',
  ])('skips absent, inline, or ambiguous values', (text) => {
    expect(findManagedFieldsFold(text)).toBeUndefined();
  });
});
