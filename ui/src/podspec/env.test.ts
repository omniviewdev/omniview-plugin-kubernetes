import { describe, expect, it } from 'vitest';

import { MASK } from '../kinds/detail/metadata';
import { toPodDetail, type PodDetail } from '../pod/data/object';

import { tokensOf } from './command';
import { envModel, envReferences, filterEnv, type EnvInput, type EnvModel, type ReferencedObjects } from './env';
import { podSpecOf } from './object';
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

/** The model of a container of one, in a spec of its own: what a test says of one thing, and nothing else. `more` is the rest of the spec. */
const envOf = (
  container: Record<string, unknown>,
  objects: ReferencedObjects = NONE,
  over: { readonly pod?: PodDetail; readonly template?: EnvInput['template']; readonly more?: Record<string, unknown> } = {},
): EnvModel => {
  const { containers: others = [], ...rest } = over.more ?? {};
  const spec = podSpecOf({ ...rest, containers: [{ name: 'c', ...container }, ...(others as readonly unknown[])] });
  return envModel({ container: containerNamed(spec, 'c'), spec, pod: over.pod, template: over.template, objects });
};
const rowOf = (model: EnvModel, name: string) => model.rows.find((row) => row.name === name);
const text = (value: string) => ({ kind: 'text', text: value });
const configMaps = (entries: Record<string, Record<string, string>>): ReferencedObjects => ({
  ...NONE,
  configMaps: { state: 'ready', objects: new Map(Object.entries(entries).map(([name, data]) => [name, new Map(Object.entries(data))])) },
});

describe('the environment of the lab\'s container, read from its real Pod and the real objects', () => {
  const model = envModel({ container: api, spec: POD.spec, pod: POD, objects: LAB });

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
    expect(rowOf(model, 'DATABASE_URL')?.value).toEqual({ kind: 'text', segments: [text('postgres://'), { kind: 'ref', name: 'DB_USER', defined: true, platform: false }, text('@db:5432/shop')], lines: 1 });
    expect(rowOf(model, 'LATER')?.value).toEqual({ kind: 'text', segments: [{ kind: 'ref', name: 'DEFINED_AFTER', defined: false, platform: false }], lines: 1 });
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

  it('has a source for each object it reads and for the rest, with the rows each is in, as the one that wins or as one that is overridden: the objects first, in the order they are first read, then the inline values and the Pod\'s', () => {
    expect(model.sources).toEqual([
      { id: 'configMap:app-config', label: 'app-config', count: 3, tone: undefined },
      { id: 'configMap:flags', label: 'flags', count: 2, tone: undefined },
      { id: 'secret:absent-secret', label: 'absent-secret', count: 0, tone: undefined },
      { id: 'secret:app-db', label: 'app-db', count: 2, tone: undefined },
      { id: 'configMap:app-settings', label: 'app-settings', count: 1, tone: undefined },
      { id: 'inline', label: 'Inline', count: 5, tone: undefined },
      { id: 'pod', label: 'Pod', count: 3, tone: undefined },
    ]);
  });
});

describe('the precedence of the definitions of a name', () => {
  const objects = configMaps({ first: { A: '1', B: 'first' }, second: { B: 'second', C: '3' } });

  it('is the order of envFrom among its objects, a later object winning, and `env` winning over every object', () => {
    const model = envOf({ envFrom: [{ configMapRef: { name: 'first' } }, { configMapRef: { name: 'second' } }], env: [{ name: 'C', value: 'inline' }] }, objects);
    expect(model.rows.map((row) => row.name)).toEqual(['A', 'B', 'C']);
    expect(rowOf(model, 'B')).toMatchObject({ origin: { kind: 'object', name: 'second' }, shadowed: [{ origin: { kind: 'object', name: 'first' }, overriddenBy: 'envFrom' }] });
    expect(rowOf(model, 'C')).toMatchObject({ origin: { kind: 'inline' }, shadowed: [{ origin: { kind: 'object', name: 'second' }, overriddenBy: 'env' }] });
  });

  it('is the order of `env` when a name is defined twice there, the last winning', () => {
    const model = envOf({ env: [{ name: 'X', value: 'one' }, { name: 'X', value: 'two' }, { name: 'X', value: 'three' }] });
    expect(rowOf(model, 'X')?.value).toMatchObject({ segments: [text('three')] });
    expect(rowOf(model, 'X')?.shadowed.map((shadow) => shadow.value)).toMatchObject([{ segments: [text('two')] }, { segments: [text('one')] }]);
    expect(model.count).toBe(1);
  });

  it('puts the prefix before every key of an object, and keeps every key, whatever it starts with, as the kubelet exports it', () => {
    const odd = configMaps({ c: { ok: '1', '1password-token': '2', 'dotted.name-ok': '3', '-dash': '4' } });
    const prefixed = envOf({ envFrom: [{ prefix: 'APP_', configMapRef: { name: 'c' } }] }, odd);
    expect(prefixed.rows.map((row) => row.name)).toEqual(['APP_-dash', 'APP_1password-token', 'APP_dotted.name-ok', 'APP_ok']);
    const bare = envOf({ envFrom: [{ configMapRef: { name: 'c' } }] }, odd);
    expect(bare.rows.map((row) => row.name)).toEqual(['-dash', '1password-token', 'dotted.name-ok', 'ok']);
    expect(bare.sources.find((source) => source.id === 'configMap:c')?.count).toBe(4);
  });

  it('lets a reference see the variables of envFrom and those of `env` before it, and none that follows', () => {
    const model = envOf({ envFrom: [{ configMapRef: { name: 'first' } }], env: [{ name: 'X', value: '$(A)/$(Y)/$(X)' }, { name: 'Y', value: 'y' }] }, objects);
    expect(rowOf(model, 'X')?.value).toEqual({
      kind: 'text',
      segments: [
        { kind: 'ref', name: 'A', defined: true, platform: false, resolved: '1' },
        text('/'),
        { kind: 'ref', name: 'Y', defined: false, platform: false },
        text('/'),
        { kind: 'ref', name: 'X', defined: false, platform: false },
      ],
      lines: 1,
    });
  });
});

describe('the references of a value to the variables before it, resolved in place', () => {
  const objects = configMaps({ first: { A: '1', MULTI: 'one\ntwo' } });
  const refs = (value: unknown) => (value as { readonly segments: ReadonlyArray<{ readonly kind: string; readonly resolved?: string }> }).segments.filter((segment) => segment.kind === 'ref').map((segment) => segment.resolved);
  const pod = toPodDetail({ metadata: { name: 'p', namespace: 'ns' }, spec: { containers: [] }, status: { podIP: '10.1.2.3' } });

  it('say what the variable they name holds where it is known: an inline value, a key of a ConfigMap, a field of the Pod, a resource of the container', () => {
    const model = envOf(
      {
        resources: { limits: { memory: '128Mi' } },
        envFrom: [{ configMapRef: { name: 'first' } }],
        env: [
          { name: 'HOST', value: 'db' },
          { name: 'POD_IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } },
          { name: 'MEM', valueFrom: { resourceFieldRef: { resource: 'limits.memory', divisor: '1Mi' } } },
          { name: 'URL', value: 'http://$(HOST):$(A)/$(POD_IP)/$(MEM)' },
        ],
      },
      objects,
      { pod },
    );
    expect(refs(rowOf(model, 'URL')?.value)).toEqual(['db', '1', '10.1.2.3', '128']);
  });

  it('say it through the variables that refer in turn: a value is what it comes to, and the next value sees that', () => {
    const model = envOf({ env: [{ name: 'A', value: 'a' }, { name: 'B', value: '$(A)-b' }, { name: 'C', value: '[$(B)]' }] });
    expect(refs(rowOf(model, 'C')?.value)).toEqual(['a-b']);
  });

  it('are left as references where the variable is a key of a Secret, whose value is not in the page, and so is every value that refers to a value that refers to one', () => {
    const model = envOf({ env: [{ name: 'DB_USER', valueFrom: { secretKeyRef: { name: 'app-db', key: 'username' } } }, { name: 'URL', value: 'postgres://$(DB_USER)@db' }, { name: 'DSN', value: '$(URL)/shop' }] }, {
      ...NONE,
      secrets: { state: 'ready', objects: new Map([['app-db', new Map([['username', 18]])]]) },
    });
    expect(refs(rowOf(model, 'URL')?.value)).toEqual([undefined]);
    expect(rowOf(model, 'URL')?.value).toMatchObject({ segments: [text('postgres://'), { kind: 'ref', name: 'DB_USER', defined: true, resolved: undefined }, text('@db')] });
    expect(refs(rowOf(model, 'DSN')?.value)).toEqual([undefined]);
  });

  it('are left as references where the variable is a field that only a Pod can answer, in a template', () => {
    const model = envOf({ env: [{ name: 'POD_IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } }, { name: 'URL', value: 'http://$(POD_IP):3000/' }] }, NONE, { template: { namespace: 'ns', labels: {}, annotations: {} } });
    expect(refs(rowOf(model, 'URL')?.value)).toEqual([undefined]);
    expect(rowOf(model, 'URL')?.value).toMatchObject({ segments: [text('http://'), { kind: 'ref', name: 'POD_IP', defined: true }, text(':3000/')] });
  });

  it('are resolved in a template from what the template says', () => {
    const model = envOf({ env: [{ name: 'NS', valueFrom: { fieldRef: { fieldPath: 'metadata.namespace' } } }, { name: 'URL', value: 'http://svc.$(NS).svc:80' }] }, NONE, { template: { namespace: 'shop', labels: {}, annotations: {} } });
    expect(refs(rowOf(model, 'URL')?.value)).toEqual(['shop']);
  });

  it('are found by a search for what they come to, and are searched as they stand where they come to nothing known', () => {
    const model = envOf({ env: [{ name: 'HOST', value: 'db' }, { name: 'URL', value: 'http://$(HOST):80' }, { name: 'OTHER', value: 'x$(LATER)' }] });
    expect(filterEnv(model, { source: null, query: 'http://db' }).rows.map((row) => row.name)).toEqual(['URL']);
    expect(filterEnv(model, { source: null, query: '$(LATER)' }).rows.map((row) => row.name)).toEqual(['OTHER']);
  });

  it('count the lines of what the value comes to, so a reference to a value of several lines makes one of several', () => {
    const model = envOf({ envFrom: [{ configMapRef: { name: 'first' } }], env: [{ name: 'COPY', value: 'a=$(MULTI)' }] }, objects);
    expect(rowOf(model, 'COPY')?.value).toMatchObject({ kind: 'text', lines: 2 });
  });
});

describe('an optional reference that resolves to nothing', () => {
  // The kubelet skips the variable: it hits `continue` before it sets the name, so the container runs with what an earlier definition gave it.
  const objects = configMaps({ 'app-config': { LOG_LEVEL: 'info' }, overrides: { OTHER: 'x' } });
  const absentOverride = { name: 'LOG_LEVEL', valueFrom: { configMapKeyRef: { name: 'overrides', key: 'LOG_LEVEL', optional: true } } };

  it('defines nothing: the definition an earlier list made is the one that is live, and is not overridden', () => {
    const model = envOf({ envFrom: [{ configMapRef: { name: 'app-config' } }], env: [absentOverride] }, objects);
    expect(rowOf(model, 'LOG_LEVEL')).toMatchObject({ origin: { kind: 'object', object: 'ConfigMap', name: 'app-config', key: 'LOG_LEVEL' }, value: { kind: 'text', segments: [text('info')] }, error: false, shadowed: [] });
  });

  it('defines nothing for an optional object that is not there either, and for a Secret key that is not there', () => {
    const missing = { name: 'LOG_LEVEL', valueFrom: { configMapKeyRef: { name: 'gone', key: 'LOG_LEVEL', optional: true } } };
    expect(rowOf(envOf({ envFrom: [{ configMapRef: { name: 'app-config' } }], env: [missing] }, objects), 'LOG_LEVEL')?.value).toMatchObject({ kind: 'text', segments: [text('info')] });
    const secret = { name: 'LOG_LEVEL', valueFrom: { secretKeyRef: { name: 'gone', key: 'k', optional: true } } };
    expect(rowOf(envOf({ envFrom: [{ configMapRef: { name: 'app-config' } }], env: [secret] }, objects), 'LOG_LEVEL')?.value).toMatchObject({ kind: 'text', segments: [text('info')] });
  });

  it('is not a variable a later reference can see: it stays as written, and is not drawn as one that resolves', () => {
    const model = envOf({ env: [{ name: 'GONE', valueFrom: { configMapKeyRef: { name: 'overrides', key: 'GONE', optional: true } } }, { name: 'URL', value: 'http://$(GONE)/' }] }, objects);
    expect(rowOf(model, 'URL')?.value).toMatchObject({ segments: [text('http://'), { kind: 'ref', name: 'GONE', defined: false }, text('/')] });
  });

  it('is a row with no value, and not an error, when nothing else defines the name', () => {
    const model = envOf({ env: [absentOverride] }, objects);
    expect(rowOf(model, 'LOG_LEVEL')).toMatchObject({ value: { kind: 'absent', reason: 'optional' }, error: false, shadowed: [] });
  });

  it('gives way to a definition that follows it, which does not show it as overridden', () => {
    const model = envOf({ env: [absentOverride, { name: 'LOG_LEVEL', value: 'live' }] }, objects);
    expect(rowOf(model, 'LOG_LEVEL')).toMatchObject({ value: { kind: 'text', segments: [text('live')] }, shadowed: [] });
  });
});

describe('a reference in a value to a variable that the platform sets', () => {
  const ref = (more: Record<string, unknown>, value: string, env: ReadonlyArray<Record<string, unknown>> = []) => {
    const value_ = rowOf(envOf({ env: [...env, { name: 'URL', value }] }, NONE, { more }), 'URL')?.value;
    return value_?.kind === 'text' ? value_.segments : [];
  };

  it.each(['KUBERNETES_SERVICE_HOST', 'KUBERNETES_SERVICE_PORT', 'KUBERNETES_SERVICE_PORT_HTTPS', 'KUBERNETES_PORT', 'KUBERNETES_PORT_443_TCP', 'KUBERNETES_PORT_443_TCP_ADDR'])('is %s, which every container is given, whether the Pod links services or not', (name) => {
    expect(ref({}, `$(${name})`)).toEqual([{ kind: 'ref', name, defined: false, platform: true }]);
    expect(ref({ enableServiceLinks: false }, `$(${name})`)).toEqual([{ kind: 'ref', name, defined: false, platform: true }]);
  });

  it('is the variable of a service of the namespace while the Pod links services, which the page cannot see, and is nothing the platform sets when it does not', () => {
    expect(ref({}, '$(DB_SERVICE_HOST):$(DB_SERVICE_PORT)/$(DB_SERVICE_PORT_METRICS)')).toMatchObject([{ name: 'DB_SERVICE_HOST', platform: true }, {}, { name: 'DB_SERVICE_PORT', platform: true }, {}, { name: 'DB_SERVICE_PORT_METRICS', platform: true }]);
    expect(ref({ enableServiceLinks: false }, '$(DB_SERVICE_HOST)')).toEqual([{ kind: 'ref', name: 'DB_SERVICE_HOST', defined: false, platform: false }]);
  });

  it('is not one for a name that no service makes: it stays as written', () => {
    expect(ref({}, '$(FORGOTTEN)')).toEqual([{ kind: 'ref', name: 'FORGOTTEN', defined: false, platform: false }]);
    expect(ref({}, '$(DB_USER_PORT)')).toEqual([{ kind: 'ref', name: 'DB_USER_PORT', defined: false, platform: false }]);
  });

  it('is the container\'s own variable when the container defines the name, which wins over the platform\'s', () => {
    expect(ref({}, '$(KUBERNETES_SERVICE_HOST)', [{ name: 'KUBERNETES_SERVICE_HOST', value: 'mine' }])).toEqual([{ kind: 'ref', name: 'KUBERNETES_SERVICE_HOST', defined: true, platform: false, resolved: 'mine' }]);
  });
});

describe('the syntax of a reference', () => {
  it.each(['$(A)', '$$(A)', '$()', '$(', '$(A', 'cost $5 and $$ and $', '$$$(A)', '$(A)$(B)', 'x$(A)y$$z', '$((A)', '$)'])('is read as the command line reads it, for %j', (value) => {
    const row = rowOf(envOf({ env: [{ name: 'X', value }] }), 'X');
    const segments = row?.value.kind === 'text' ? row.value.segments : [];
    expect(segments.map((segment) => (segment.kind === 'ref' ? { kind: 'ref', name: segment.name } : segment))).toEqual(tokensOf(value));
  });
});

describe('an object that is not there yet, is not there at all, or may not be read', () => {
  const refs = {
    env: [
      { name: 'FROM_MAP', valueFrom: { configMapKeyRef: { name: 'cm', key: 'k' } } },
      { name: 'FROM_SECRET', valueFrom: { secretKeyRef: { name: 'sec', key: 'k' } } },
    ],
    envFrom: [{ configMapRef: { name: 'cm' } }],
  };

  it('is pending while it is read, and never a zero or an empty value; the variables of an object that is being read are not known yet', () => {
    const model = envOf(refs, { configMaps: { state: 'loading' }, secrets: { state: 'loading' } });
    expect(model.rows.map((row) => [row.name, row.value])).toEqual([['FROM_MAP', { kind: 'pending' }], ['FROM_SECRET', { kind: 'pending' }]]);
    expect(model.sources.find((source) => source.id === 'configMap:cm')).toMatchObject({ count: undefined });
    expect(model.pending).toBe(true);
  });

  it('is an error where it is required and a muted dash where it is optional, on the row and on its source', () => {
    const model = envOf(refs, NONE);
    expect(rowOf(model, 'FROM_MAP')).toMatchObject({ value: { kind: 'absent', reason: 'no-object' }, error: true });
    expect(rowOf(model, 'FROM_SECRET')).toMatchObject({ value: { kind: 'absent', reason: 'no-object' }, error: true });
    expect(model.sources.find((source) => source.id === 'configMap:cm')).toMatchObject({ tone: 'error', count: 1 });
    const optional = { env: [{ name: 'A', valueFrom: { configMapKeyRef: { name: 'cm', key: 'k', optional: true } } }] };
    expect(rowOf(envOf(optional, NONE), 'A')).toMatchObject({ value: { kind: 'absent', reason: 'optional' }, error: false });
  });

  it('is an error for a key it has not, where the object is there', () => {
    const model = envOf({ env: [{ name: 'A', valueFrom: { configMapKeyRef: { name: 'cm', key: 'k' } } }] }, configMaps({ cm: { other: 'x' } }));
    expect(rowOf(model, 'A')).toMatchObject({ value: { kind: 'absent', reason: 'no-key' }, error: true });
    expect(model.sources.find((source) => source.id === 'configMap:cm')).toMatchObject({ tone: 'error' });
  });

  it('is not an error when the person may not read it: the key still comes from the spec, and the row says it is denied', () => {
    const model = envOf(refs, { configMaps: { state: 'denied' }, secrets: { state: 'denied' } });
    expect(rowOf(model, 'FROM_SECRET')).toMatchObject({ origin: { kind: 'object', object: 'Secret', name: 'sec', key: 'k' }, value: { kind: 'absent', reason: 'denied' }, error: false });
    expect(model.sources.find((source) => source.id === 'secret:sec')).toMatchObject({ tone: 'warning' });
  });

  it('is unread when the read failed for another reason', () => {
    const model = envOf(refs, { configMaps: { state: 'failed' }, secrets: { state: 'failed' } });
    expect(rowOf(model, 'FROM_MAP')?.value).toEqual({ kind: 'absent', reason: 'unread' });
  });

  it('is a Secret with a key and no size when the Secret does not say one, and the mask is all it shows', () => {
    const objects: ReferencedObjects = { ...NONE, secrets: { state: 'ready', objects: new Map([['sec', new Map([['k', undefined]])]]) } };
    expect(rowOf(envOf(refs, objects), 'FROM_SECRET')?.value).toEqual({ kind: 'masked', size: undefined });
  });

  it('is a source of its own that says what is wrong with it, for a container whose only variables come from an object that is not there', () => {
    const model = envOf({ envFrom: [{ configMapRef: { name: 'gone' } }] }, NONE);
    expect(model.count).toBe(0);
    expect(model.sources).toEqual([{ id: 'configMap:gone', label: 'gone', count: 0, tone: 'error' }]);
  });
});

describe('the fields of a Pod and the resources of a container', () => {
  const fields = {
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
      { name: 'HUGE_REQUEST_NONE', valueFrom: { resourceFieldRef: { resource: 'requests.hugepages-2Mi' } } },
      { name: 'STORAGE', valueFrom: { resourceFieldRef: { resource: 'limits.ephemeral-storage', divisor: '1Gi' } } },
    ],
  };
  const pod = toPodDetail({
    metadata: { name: 'p', namespace: 'ns', labels: { app: 'shop' } },
    spec: { nodeName: 'n1', containers: [] },
    status: { podIP: '10.1.2.3' },
  });

  it('are answered for a Pod from what it holds: its node, its namespace, its label, its address; a label that is not there is a row with no value', () => {
    const model = envOf(fields, NONE, { pod });
    expect(model.rows.filter((row) => row.origin.kind === 'field').map((row) => [row.name, row.value])).toEqual([
      ['ABSENT_LABEL', { kind: 'absent', reason: 'unassigned' }],
      ['APP', { kind: 'resolved', text: 'shop' }],
      ['IP', { kind: 'resolved', text: '10.1.2.3' }],
      ['NODE', { kind: 'resolved', text: 'n1' }],
      ['NS', { kind: 'resolved', text: 'ns' }],
    ]);
  });

  it('are answered for the template of a workload from what the template says, which every Pod it makes is given, and are each Pod\'s own, with no value, for the rest: the template has no Pod to answer', () => {
    const model = envOf(fields, NONE, { template: { namespace: 'ns', labels: { app: 'shop' }, annotations: {} } });
    expect(model.rows.filter((row) => row.origin.kind === 'field').map((row) => [row.name, row.value])).toEqual([
      ['ABSENT_LABEL', { kind: 'absent', reason: 'per-pod' }],
      ['APP', { kind: 'resolved', text: 'shop' }],
      ['IP', { kind: 'absent', reason: 'per-pod' }],
      ['NODE', { kind: 'absent', reason: 'per-pod' }],
      ['NS', { kind: 'resolved', text: 'ns' }],
    ]);
  });

  it('are the same quantities for a template as for a Pod: they are of the container\'s own resources', () => {
    const model = envOf(fields, NONE, { template: { namespace: 'ns', labels: {}, annotations: {} } });
    expect(rowOf(model, 'CPU_M')?.value).toEqual({ kind: 'resolved', text: '250' });
    expect(rowOf(model, 'MEM_MI')?.value).toEqual({ kind: 'resolved', text: '128' });
    expect(rowOf(model, 'CPU_LIMIT')?.value).toEqual({ kind: 'resolved', text: 'Node allocatable' });
  });

  it('are a field of a Pod that has not been given it yet: no value, which is not a zero', () => {
    const waiting = toPodDetail({ metadata: { name: 'p' }, spec: { containers: [] }, status: {} });
    expect(rowOf(envOf(fields, NONE, { pod: waiting }), 'IP')?.value).toEqual({ kind: 'absent', reason: 'unassigned' });
  });

  it('are the quantity of the container divided by the divisor and rounded up, in the unit of the divisor', () => {
    const model = envOf(fields, NONE, { pod });
    expect(rowOf(model, 'CPU_M')?.value).toEqual({ kind: 'resolved', text: '250' });
    expect(rowOf(model, 'CPU_CORES')?.value).toEqual({ kind: 'resolved', text: '1' });
    expect(rowOf(model, 'MEM_MI')?.value).toEqual({ kind: 'resolved', text: '128' });
    expect(rowOf(model, 'MEM_BYTES')?.value).toEqual({ kind: 'resolved', text: '134217728' });
    expect(rowOf(model, 'STORAGE')?.value).toEqual({ kind: 'resolved', text: '1' });
  });

  it('are the node\'s allocatable when a limit is not set, and 0 when a request is not', () => {
    const model = envOf(fields, NONE, { pod });
    expect(rowOf(model, 'CPU_LIMIT')?.value).toEqual({ kind: 'resolved', text: 'Node allocatable' });
    expect(rowOf(model, 'HUGE_REQUEST_NONE')?.value).toEqual({ kind: 'resolved', text: '0' });
  });

  it('are the container\'s limit for a request it does not state, which is what the API server gives every Pod made from a template', () => {
    const limited = { resources: { limits: { memory: '64Mi', cpu: '500m' } }, env: [{ name: 'REQ_MEM', valueFrom: { resourceFieldRef: { resource: 'requests.memory', divisor: '1Mi' } } }, { name: 'REQ_CPU', valueFrom: { resourceFieldRef: { resource: 'requests.cpu', divisor: '1m' } } }] };
    const model = envOf(limited);
    expect(rowOf(model, 'REQ_MEM')?.value).toEqual({ kind: 'resolved', text: '64' });
    expect(rowOf(model, 'REQ_CPU')?.value).toEqual({ kind: 'resolved', text: '500' });
  });

  describe('of another container', () => {
    const named = (containerName: string, resource = 'limits.memory') => ({ name: 'V', valueFrom: { resourceFieldRef: { containerName, resource, divisor: '1Mi' } } });
    const more = {
      initContainers: [{ name: 'setup', resources: { limits: { memory: '256Mi' } } }],
      containers: [{ name: 'other', resources: { requests: { cpu: '250m' }, limits: { cpu: '500m', memory: '32Mi' } } }],
    };
    const of = (env: Record<string, unknown>) => rowOf(envOf({ resources: { limits: { memory: '64Mi' } }, env: [env] }, NONE, { more }), 'V')?.value;

    it('are those of the container the reference names, and not those of the container it is in', () => {
      expect(of(named('other'))).toEqual({ kind: 'resolved', text: '32' });
      expect(of(named('c'))).toEqual({ kind: 'resolved', text: '64' });
    });

    it('are those of an init container when it is the one that is named', () => {
      expect(of(named('setup'))).toEqual({ kind: 'resolved', text: '256' });
    });

    it('are the request of the container named, and its limit for one it does not state', () => {
      expect(of({ name: 'V', valueFrom: { resourceFieldRef: { containerName: 'other', resource: 'requests.cpu', divisor: '1m' } } })).toEqual({ kind: 'resolved', text: '250' });
      expect(of(named('setup', 'requests.memory'))).toEqual({ kind: 'resolved', text: '256' });
    });

    it('are the reference as written when no container has the name, which the kubelet refuses', () => {
      expect(of(named('nobody'))).toEqual({ kind: 'path', text: 'limits.memory' });
    });
  });
});

describe('a field of the Pod that holds an annotation', () => {
  const annotations = { 'cv1/owner': 'shop', 'cv1/api-token': 'sentinel-annotation-0004', 'kubectl.kubernetes.io/last-applied-configuration': '{"sentinel":"whole manifest"}', 'cv1/db-password': 'sentinel-password' };
  const pod = toPodDetail({ metadata: { name: 'p', namespace: 'ns', annotations }, spec: { containers: [] }, status: {} });
  const refs = {
    env: [
      { name: 'OWNER', valueFrom: { fieldRef: { fieldPath: "metadata.annotations['cv1/owner']" } } },
      { name: 'TOKEN', valueFrom: { fieldRef: { fieldPath: "metadata.annotations['cv1/api-token']" } } },
      { name: 'APPLIED', valueFrom: { fieldRef: { fieldPath: "metadata.annotations['kubectl.kubernetes.io/last-applied-configuration']" } } },
      { name: 'ALL', valueFrom: { fieldRef: { fieldPath: 'metadata.annotations' } } },
    ],
  };
  const model = envOf(refs, NONE, { pod });

  it('is the value of an annotation that holds none of a credential', () => {
    expect(rowOf(model, 'OWNER')?.value).toEqual({ kind: 'resolved', text: 'shop' });
  });

  it('is the mask, and never the value, for an annotation that is protected, as every page of the plugin keeps it', () => {
    expect(rowOf(model, 'TOKEN')?.value).toEqual({ kind: 'masked', size: undefined });
    expect(rowOf(model, 'APPLIED')?.value).toEqual({ kind: 'masked', size: undefined });
  });

  it('is every annotation with the value of the protected ones masked, when the field is all of them', () => {
    expect(rowOf(model, 'ALL')?.value).toEqual({
      kind: 'resolved',
      text: [`cv1/api-token="${MASK}"`, `cv1/db-password="${MASK}"`, 'cv1/owner="shop"', `kubectl.kubernetes.io/last-applied-configuration="${MASK}"`].join('\n'),
    });
  });

  it('is nowhere in the model, and no query finds it', () => {
    expect(JSON.stringify(model)).not.toContain('sentinel');
    expect(filterEnv(model, { source: null, query: 'sentinel' }).rows).toEqual([]);
    expect(filterEnv(model, { source: null, query: 'whole manifest' }).rows).toEqual([]);
  });
});

describe('the variables read from a file of a volume', () => {
  it('are rows of their own, from the file and the key, with no value the Pod page can read', () => {
    const model = envOf({ env: [{ name: 'F', valueFrom: { fileKeyRef: { volumeName: 'config', path: 'env', key: 'K', optional: true } } }] });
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
  const model = envModel({ container: api, spec: POD.spec, pod: POD, objects: LAB });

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

  it('keeps a row of a source that it overrides: the ConfigMap that gave DATABASE_URL and LOG_LEVEL a definition that `env` then overrode is still in the rows of that ConfigMap', () => {
    const chosen = filterEnv(model, { source: 'configMap:app-config', query: '' });
    expect(chosen.rows.map((row) => row.name)).toEqual(['DATABASE_URL', 'LOG_LEVEL', 'REGION']);
    expect(chosen.counts.get('configMap:app-config')).toBe(3);
  });

  it('matches the names and the values that are shown, whatever their case, and the counts follow the match', () => {
    const found = filterEnv(model, { source: null, query: 'log' });
    expect(found.rows.map((row) => row.name)).toEqual(['LOG_LEVEL']);
    expect(found.total).toBe(1);
    expect(found.counts.get('inline')).toBe(1);
    expect(found.counts.get('configMap:app-config')).toBe(1);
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

  it('keeps the one variable a reference was pressed for, and not the variables whose names or values hold its name', () => {
    expect(filterEnv(model, { source: null, query: 'DB_USER', name: 'DB_USER' }).rows.map((row) => row.name)).toEqual(['DB_USER']);
    expect(filterEnv(model, { source: null, query: 'DB_USER', name: 'DB_USER' }).total).toBe(1);
    expect(filterEnv(model, { source: null, query: 'LOG_LEVEL', name: 'LOG_LEVEL' }).rows.map((row) => row.shadowed.length)).toEqual([1]);
  });
});
