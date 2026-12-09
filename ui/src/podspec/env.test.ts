import { describe, expect, it } from 'vitest';

import { toPodDetail } from '../pod/data/object';

import { envModel, envReferences, filterEnv, type EnvModel, type ReferencedObjects } from './env';
import { podSpecOf, type ContainerSpec } from './object';
import { containerNamed, labConfigMapData, labPod, labSecretSizes } from './testing';

// The environment of a container as the kubelet makes it: the variables of `envFrom` in order, then those of `env`, a later definition of a name winning over an earlier one, so that one name is one row and the definitions it overrides
// are kept under it. A Secret's value is never in the page: its row has the key, the size, and the mask. The objects the variables are read from are the cluster's, and the model is held to the lab's real ones.

const POD = toPodDetail(labPod('showcase'));
const api = containerNamed(POD.spec, 'api');

const LAB: ReferencedObjects = {
  configMaps: { state: 'ready', objects: new Map(['app-config', 'flags', 'app-settings'].map((name) => [name, labConfigMapData(name)])) },
  secrets: { state: 'ready', objects: new Map(['app-db', 'api-tls'].map((name) => [name, labSecretSizes(name)])) },
};
const NONE: ReferencedObjects = { configMaps: { state: 'ready', objects: new Map() }, secrets: { state: 'ready', objects: new Map() } };

const spec = (container: Record<string, unknown>): ContainerSpec => containerNamed(podSpecOf({ containers: [{ name: 'c', ...container }] }), 'c');
const rowOf = (model: EnvModel, name: string) => model.rows.find((row) => row.name === name);
const text = (value: string) => ({ kind: 'text', text: value });

describe('the environment of the lab\'s container, read from its real Pod and the real objects', () => {
  const model = envModel({ container: api, pod: POD, objects: LAB });

  it('is one row for each name, sorted by name', () => {
    expect(model.rows.map((row) => row.name)).toEqual([
      'DATABASE_URL', 'DB_PASSWORD', 'DB_USER', 'DEFINED_AFTER', 'ESCAPED', 'FEATURES', 'FLAG_new-ui', 'GOMAXPROCS', 'LATER', 'LOG_LEVEL', 'POD_IP', 'POD_NAME', 'REGION', 'SETTINGS',
    ]);
    expect(model.count).toBe(14);
  });

  it('keeps the definition that a later one overrides under the row of the one that wins, nearest first, and says what overrides it', () => {
    const level = rowOf(model, 'LOG_LEVEL');
    expect(level).toMatchObject({ origin: { kind: 'inline' }, source: 'inline', value: { kind: 'text', segments: [text('debug')] } });
    expect(level?.shadowed).toMatchObject([{ origin: { kind: 'object', object: 'ConfigMap', name: 'app-config', key: 'LOG_LEVEL' }, value: { kind: 'text', segments: [text('info')] }, overriddenBy: 'env' }]);
    expect(rowOf(model, 'DATABASE_URL')?.shadowed).toHaveLength(1);
    expect(rowOf(model, 'REGION')?.shadowed).toEqual([]);
  });

  it('reads the references of a value as they stand when it is evaluated: one to a variable defined before it is defined, one to a variable defined after it is not, and $$ is text', () => {
    expect(rowOf(model, 'DATABASE_URL')?.value).toEqual({ kind: 'text', segments: [text('postgres://'), { kind: 'ref', name: 'DB_USER', defined: true }, text('@db:5432/shop')], lines: 1 });
    expect(rowOf(model, 'LATER')?.value).toEqual({ kind: 'text', segments: [{ kind: 'ref', name: 'DEFINED_AFTER', defined: false }], lines: 1 });
    expect(rowOf(model, 'ESCAPED')?.value).toEqual({ kind: 'text', segments: [text('$(NOT_A_REFERENCE)')], lines: 1 });
  });

  it('shows a ConfigMap\'s value and where it is from, with the prefix that envFrom gave its key', () => {
    expect(rowOf(model, 'REGION')).toMatchObject({ origin: { kind: 'object', object: 'ConfigMap', name: 'app-config', key: 'REGION' }, source: 'configMap:app-config', value: { kind: 'text', segments: [text('eu-west-1')] } });
    expect(rowOf(model, 'FLAG_new-ui')).toMatchObject({ origin: { kind: 'object', object: 'ConfigMap', name: 'flags', key: 'new-ui' }, source: 'configMap:flags', value: { kind: 'text', segments: [text('true')] } });
  });

  it('counts the lines of a value that has several, for the badge that opens the rest', () => {
    expect(rowOf(model, 'SETTINGS')?.value).toMatchObject({ kind: 'text', lines: 7 });
    expect(rowOf(model, 'REGION')?.value).toMatchObject({ lines: 1 });
  });

  it('never has the value of a Secret: the row has the key it is from, the size and the mask, in every field', () => {
    expect(rowOf(model, 'DB_USER')).toMatchObject({ origin: { kind: 'object', object: 'Secret', name: 'app-db', key: 'username' }, source: 'secret:app-db', value: { kind: 'masked', size: 18 } });
    expect(rowOf(model, 'DB_PASSWORD')?.value).toEqual({ kind: 'masked', size: 22 });
    expect(JSON.stringify(model)).not.toContain('sentinel');
  });

  it('resolves the fields of the Pod it can, and a resource of the container with the divisor it names, rounded up as the kubelet does', () => {
    expect(rowOf(model, 'POD_IP')).toMatchObject({ origin: { kind: 'field', path: 'status.podIP' }, source: 'pod', value: { kind: 'resolved', text: POD.status.podIP } });
    expect(rowOf(model, 'POD_NAME')?.value).toEqual({ kind: 'resolved', text: 'showcase' });
    expect(rowOf(model, 'GOMAXPROCS')).toMatchObject({ origin: { kind: 'resource', resource: 'limits.cpu' }, source: 'pod', value: { kind: 'resolved', text: '1' } });
  });

  it('keeps a reference to a key that is not there, and is optional, as a row that has no value, and not as an error', () => {
    expect(rowOf(model, 'FEATURES')).toMatchObject({ origin: { kind: 'object', object: 'ConfigMap', name: 'flags', key: 'features' }, value: { kind: 'absent', reason: 'optional' }, error: false });
  });

  it('has a source for each object it reads and for the rest, with the rows each has: the objects first, in the order they are first read, then the inline values and the Pod\'s', () => {
    expect(model.sources).toEqual([
      { id: 'configMap:app-config', label: 'app-config', count: 1, tone: undefined },
      { id: 'configMap:flags', label: 'flags', count: 2, tone: undefined },
      { id: 'secret:absent-secret', label: 'absent-secret', count: 0, tone: undefined },
      { id: 'secret:app-db', label: 'app-db', count: 2, tone: undefined },
      { id: 'configMap:app-settings', label: 'app-settings', count: 1, tone: undefined },
      { id: 'inline', label: 'Inline', count: 5, tone: undefined },
      { id: 'pod', label: 'Pod', count: 3, tone: undefined },
    ]);
    expect(model.sources.reduce((sum, source) => sum + (source.count ?? 0), 0)).toBe(model.count);
  });
});

describe('the precedence of the definitions of a name', () => {
  const objects: ReferencedObjects = {
    ...NONE,
    configMaps: { state: 'ready', objects: new Map([['first', new Map([['A', '1'], ['B', 'first']])], ['second', new Map([['B', 'second'], ['C', '3']])]]) },
  };

  it('is the order of envFrom among its objects, a later object winning, and `env` winning over every object', () => {
    const container = spec({
      envFrom: [{ configMapRef: { name: 'first' } }, { configMapRef: { name: 'second' } }],
      env: [{ name: 'C', value: 'inline' }],
    });
    const model = envModel({ container, pod: undefined, objects });
    expect(model.rows.map((row) => row.name)).toEqual(['A', 'B', 'C']);
    expect(rowOf(model, 'B')).toMatchObject({ origin: { kind: 'object', name: 'second' }, shadowed: [{ origin: { kind: 'object', name: 'first' }, overriddenBy: 'envFrom' }] });
    expect(rowOf(model, 'C')).toMatchObject({ origin: { kind: 'inline' }, shadowed: [{ origin: { kind: 'object', name: 'second' }, overriddenBy: 'env' }] });
  });

  it('is the order of `env` when a name is defined twice there, the last winning', () => {
    const model = envModel({ container: spec({ env: [{ name: 'X', value: 'one' }, { name: 'X', value: 'two' }, { name: 'X', value: 'three' }] }), pod: undefined, objects: NONE });
    expect(rowOf(model, 'X')?.value).toMatchObject({ segments: [text('three')] });
    expect(rowOf(model, 'X')?.shadowed.map((shadow) => shadow.value)).toMatchObject([{ segments: [text('two')] }, { segments: [text('one')] }]);
    expect(model.count).toBe(1);
  });

  it('puts the prefix before every key of an object, and leaves out a name that is not a name the platform accepts: one with a space, or one that starts with a digit', () => {
    const odd: ReferencedObjects = { ...NONE, configMaps: { state: 'ready', objects: new Map([['c', new Map([['ok', '1'], ['has space', '2'], ['1starts-with-digit', '3'], ['dotted.name-ok', '4']])]]) } };
    const prefixed = envModel({ container: spec({ envFrom: [{ prefix: 'APP_', configMapRef: { name: 'c' } }] }), pod: undefined, objects: odd });
    expect(prefixed.rows.map((row) => row.name)).toEqual(['APP_1starts-with-digit', 'APP_dotted.name-ok', 'APP_ok']);
    const bare = envModel({ container: spec({ envFrom: [{ configMapRef: { name: 'c' } }] }), pod: undefined, objects: odd });
    expect(bare.rows.map((row) => row.name)).toEqual(['dotted.name-ok', 'ok']);
  });

  it('lets a reference see the variables of envFrom and those of `env` before it, and none that follows', () => {
    const container = spec({ envFrom: [{ configMapRef: { name: 'first' } }], env: [{ name: 'X', value: '$(A)/$(Y)/$(X)' }, { name: 'Y', value: 'y' }] });
    expect(rowOf(envModel({ container, pod: undefined, objects }), 'X')?.value).toEqual({
      kind: 'text',
      segments: [{ kind: 'ref', name: 'A', defined: true }, text('/'), { kind: 'ref', name: 'Y', defined: false }, text('/'), { kind: 'ref', name: 'X', defined: false }],
      lines: 1,
    });
  });
});

describe('an object that is not there yet, is not there at all, or may not be read', () => {
  const refs = spec({
    env: [
      { name: 'FROM_MAP', valueFrom: { configMapKeyRef: { name: 'cm', key: 'k' } } },
      { name: 'FROM_SECRET', valueFrom: { secretKeyRef: { name: 'sec', key: 'k' } } },
    ],
    envFrom: [{ configMapRef: { name: 'cm' } }],
  });

  it('is pending while it is read, and never a zero or an empty value; the variables of an object that is being read are not known yet', () => {
    const model = envModel({ container: refs, pod: undefined, objects: { configMaps: { state: 'loading' }, secrets: { state: 'loading' } } });
    expect(model.rows.map((row) => [row.name, row.value])).toEqual([['FROM_MAP', { kind: 'pending' }], ['FROM_SECRET', { kind: 'pending' }]]);
    expect(model.sources.find((source) => source.id === 'configMap:cm')).toMatchObject({ count: undefined });
    expect(model.pending).toBe(true);
  });

  it('is an error where it is required and a muted dash where it is optional, on the row and on its source', () => {
    const model = envModel({ container: refs, pod: undefined, objects: NONE });
    expect(rowOf(model, 'FROM_MAP')).toMatchObject({ value: { kind: 'absent', reason: 'no-object' }, error: true });
    expect(rowOf(model, 'FROM_SECRET')).toMatchObject({ value: { kind: 'absent', reason: 'no-object' }, error: true });
    expect(model.sources.find((source) => source.id === 'configMap:cm')).toMatchObject({ tone: 'error', count: 1 });
    const optional = spec({ env: [{ name: 'A', valueFrom: { configMapKeyRef: { name: 'cm', key: 'k', optional: true } } }] });
    expect(rowOf(envModel({ container: optional, pod: undefined, objects: NONE }), 'A')).toMatchObject({ value: { kind: 'absent', reason: 'optional' }, error: false });
  });

  it('is an error for a key it has not, where the object is there', () => {
    const objects: ReferencedObjects = { ...NONE, configMaps: { state: 'ready', objects: new Map([['cm', new Map([['other', 'x']])]]) } };
    const model = envModel({ container: spec({ env: [{ name: 'A', valueFrom: { configMapKeyRef: { name: 'cm', key: 'k' } } }] }), pod: undefined, objects });
    expect(rowOf(model, 'A')).toMatchObject({ value: { kind: 'absent', reason: 'no-key' }, error: true });
    expect(model.sources.find((source) => source.id === 'configMap:cm')).toMatchObject({ tone: 'error' });
  });

  it('is not an error when the person may not read it: the key still comes from the spec, and the row says it is denied', () => {
    const model = envModel({ container: refs, pod: undefined, objects: { configMaps: { state: 'denied' }, secrets: { state: 'denied' } } });
    expect(rowOf(model, 'FROM_SECRET')).toMatchObject({ origin: { kind: 'object', object: 'Secret', name: 'sec', key: 'k' }, value: { kind: 'absent', reason: 'denied' }, error: false });
    expect(model.sources.find((source) => source.id === 'secret:sec')).toMatchObject({ tone: 'warning' });
  });

  it('is unread when the read failed for another reason', () => {
    const model = envModel({ container: refs, pod: undefined, objects: { configMaps: { state: 'failed' }, secrets: { state: 'failed' } } });
    expect(rowOf(model, 'FROM_MAP')?.value).toEqual({ kind: 'absent', reason: 'unread' });
  });

  it('is a Secret with a key and no size when the Secret does not say one, and the mask is all it shows', () => {
    const objects: ReferencedObjects = { ...NONE, secrets: { state: 'ready', objects: new Map([['sec', new Map([['k', undefined]])]]) } };
    expect(rowOf(envModel({ container: refs, pod: undefined, objects }), 'FROM_SECRET')?.value).toEqual({ kind: 'masked', size: undefined });
  });
});

describe('the fields of a Pod and the resources of a container', () => {
  const fields = spec({
    resources: { requests: { cpu: '250m', memory: '64Mi' }, limits: { memory: '128Mi', 'ephemeral-storage': '1Gi' } },
    env: [
      { name: 'NODE', valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } } },
      { name: 'NS', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } },
      { name: 'APP', valueFrom: { fieldRef: { fieldPath: "metadata.labels['app']" } } },
      { name: 'ABSENT_LABEL', valueFrom: { fieldRef: { fieldPath: "metadata.labels['nope']" } } },
      { name: 'IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } },
      { name: 'CPU_M', valueFrom: { resourceFieldRef: { resource: 'requests.cpu', divisor: '1m' } } },
      { name: 'CPU_CORES', valueFrom: { resourceFieldRef: { resource: 'requests.cpu' } } },
      { name: 'MEM_MI', valueFrom: { resourceFieldRef: { resource: 'limits.memory', divisor: '1Mi' } } },
      { name: 'MEM_BYTES', valueFrom: { resourceFieldRef: { resource: 'limits.memory' } } },
      { name: 'CPU_LIMIT', valueFrom: { resourceFieldRef: { resource: 'limits.cpu' } } },
      { name: 'MEM_REQUEST_NONE', valueFrom: { resourceFieldRef: { resource: 'requests.ephemeral-storage' } } },
      { name: 'STORAGE', valueFrom: { resourceFieldRef: { resource: 'limits.ephemeral-storage', divisor: '1Gi' } } },
    ],
  });
  const pod = toPodDetail({
    metadata: { name: 'p', namespace: 'ns', labels: { app: 'shop' } },
    spec: { nodeName: 'n1', containers: [] },
    status: { podIP: '10.1.2.3' },
  });

  it('are answered for a Pod from what it holds: its node, its namespace, its label, its address; a label that is not there is a row with no value', () => {
    const model = envModel({ container: fields, pod, objects: NONE });
    expect(model.rows.filter((row) => row.origin.kind === 'field').map((row) => [row.name, row.value])).toEqual([
      ['ABSENT_LABEL', { kind: 'absent', reason: 'unassigned' }],
      ['APP', { kind: 'resolved', text: 'shop' }],
      ['IP', { kind: 'resolved', text: '10.1.2.3' }],
      ['NODE', { kind: 'resolved', text: 'n1' }],
      ['NS', { kind: 'resolved', text: 'ns' }],
    ]);
  });

  it('are the path itself for the template of a workload, which has no Pod to answer', () => {
    const model = envModel({ container: fields, pod: undefined, objects: NONE });
    expect(rowOf(model, 'NODE')?.value).toEqual({ kind: 'path', text: 'spec.nodeName' });
    expect(rowOf(model, 'APP')?.value).toEqual({ kind: 'path', text: "metadata.labels['app']" });
  });

  it('are a field of a Pod that has not been given it yet: no value, which is not a zero', () => {
    const waiting = toPodDetail({ metadata: { name: 'p' }, spec: { containers: [] }, status: {} });
    expect(rowOf(envModel({ container: fields, pod: waiting, objects: NONE }), 'IP')?.value).toEqual({ kind: 'absent', reason: 'unassigned' });
  });

  it('are the quantity of the container divided by the divisor and rounded up, in the unit of the divisor', () => {
    const model = envModel({ container: fields, pod, objects: NONE });
    expect(rowOf(model, 'CPU_M')?.value).toEqual({ kind: 'resolved', text: '250' });
    expect(rowOf(model, 'CPU_CORES')?.value).toEqual({ kind: 'resolved', text: '1' });
    expect(rowOf(model, 'MEM_MI')?.value).toEqual({ kind: 'resolved', text: '128' });
    expect(rowOf(model, 'MEM_BYTES')?.value).toEqual({ kind: 'resolved', text: '134217728' });
    expect(rowOf(model, 'STORAGE')?.value).toEqual({ kind: 'resolved', text: '1' });
  });

  it('are the node\'s allocatable when a limit is not set, and 0 when a request is not', () => {
    const model = envModel({ container: fields, pod, objects: NONE });
    expect(rowOf(model, 'CPU_LIMIT')?.value).toEqual({ kind: 'resolved', text: 'Node allocatable' });
    expect(rowOf(model, 'MEM_REQUEST_NONE')?.value).toEqual({ kind: 'resolved', text: '0' });
  });
});

describe('the variables read from a file of a volume', () => {
  it('are rows of their own, from the file and the key, with no value the Pod page can read', () => {
    const model = envModel({ container: spec({ env: [{ name: 'F', valueFrom: { fileKeyRef: { volumeName: 'config', path: 'env', key: 'K', optional: true } } }] }), pod: undefined, objects: NONE });
    expect(rowOf(model, 'F')).toMatchObject({ origin: { kind: 'file', volume: 'config', path: 'env', key: 'K' }, source: 'file', value: { kind: 'absent', reason: 'unread' }, error: false });
    expect(model.sources.at(-1)).toMatchObject({ id: 'file', label: 'File', count: 1 });
  });
});

describe('what a template reads', () => {
  it('is the name of every ConfigMap and Secret that any of its containers reads a variable from, each once and in order', () => {
    const template = podSpecOf({
      initContainers: [{ name: 'i', env: [{ name: 'A', valueFrom: { secretKeyRef: { name: 'z-secret', key: 'k' } } }] }],
      containers: [
        { name: 'a', envFrom: [{ configMapRef: { name: 'b-map' } }, { secretRef: { name: 'a-secret' } }], env: [{ name: 'B', valueFrom: { configMapKeyRef: { name: 'a-map', key: 'k' } } }] },
        { name: 'b', envFrom: [{ configMapRef: { name: 'b-map' } }], env: [{ name: 'C', value: 'inline' }] },
      ],
      ephemeralContainers: [{ name: 'e', env: [{ name: 'D', valueFrom: { secretKeyRef: { name: 'a-secret', key: 'k' } } }] }],
    });
    expect(envReferences(template)).toEqual({ configMaps: ['a-map', 'b-map'], secrets: ['a-secret', 'z-secret'] });
  });

  it('is nothing for a template that reads no object', () => {
    expect(envReferences(podSpecOf({ containers: [{ name: 'a', env: [{ name: 'X', value: '1' }] }] }))).toEqual({ configMaps: [], secrets: [] });
    expect(envReferences(podSpecOf({}))).toEqual({ configMaps: [], secrets: [] });
  });
});

describe('the filter of the environment', () => {
  const model = envModel({ container: api, pod: POD, objects: LAB });

  it('keeps every row for no source and no query, with the count of each source', () => {
    const all = filterEnv(model, { source: null, query: '' });
    expect(all.rows).toHaveLength(14);
    expect(all.total).toBe(14);
    expect(all.counts.get('inline')).toBe(5);
  });

  it('keeps the rows of one source, with the shadowed definitions each of them has', () => {
    const inline = filterEnv(model, { source: 'inline', query: '' });
    expect(inline.rows.map((row) => row.name)).toEqual(['DATABASE_URL', 'DEFINED_AFTER', 'ESCAPED', 'LATER', 'LOG_LEVEL']);
    expect(filterEnv(model, { source: 'secret:app-db', query: '' }).rows.map((row) => row.name)).toEqual(['DB_PASSWORD', 'DB_USER']);
  });

  it('matches the names and the values that are shown, whatever their case, and the counts follow the match', () => {
    const found = filterEnv(model, { source: null, query: 'log' });
    expect(found.rows.map((row) => row.name)).toEqual(['LOG_LEVEL']);
    expect(found.total).toBe(1);
    expect(found.counts.get('inline')).toBe(1);
    expect(found.counts.get('secret:app-db')).toBe(0);
    expect(filterEnv(model, { source: null, query: 'EU-WEST' }).rows.map((row) => row.name)).toEqual(['REGION']);
  });

  it('never matches what is masked: a Secret\'s value is not searched, and no query finds the word of the mask', () => {
    expect(filterEnv(model, { source: null, query: 'sentinel' }).rows).toEqual([]);
    expect(filterEnv(model, { source: null, query: '••' }).rows).toEqual([]);
    expect(filterEnv(model, { source: null, query: 'password' }).rows.map((row) => row.name)).toEqual(['DB_PASSWORD']);
  });

  it('matches a value that is a reference by the name it refers to', () => {
    expect(filterEnv(model, { source: null, query: 'db_user' }).rows.map((row) => row.name)).toEqual(['DATABASE_URL', 'DB_USER']);
  });
});
