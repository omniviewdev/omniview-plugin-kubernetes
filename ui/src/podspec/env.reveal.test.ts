import { describe, expect, it } from 'vitest';

import { envModel, filterEnv, type EnvModel, type ObjectFacts, type ReferencedObjects } from './env';
import { podSpecOf } from './object';
import { containerNamed } from './testing';

// What the environment says of a value that must not be in the page until a person asks for it: a Secret's key, whose value the backend sends to nobody but a press, and an inline value whose name says it is a credential, which the Pod's own record
// holds. Both are masked, with their size, and a row that can be revealed says what a reveal names (the Secret as the host holds it, and the key). And what the model says of a value that moved after its container started: a ConfigMap or a Secret that was
// written after the run that reads it began.

const route = { connection: 'kind-a' };
const facts = (name: string, over: Partial<ObjectFacts> = {}): ObjectFacts => ({
  source: { route, reference: { address: { provider: 'kubernetes', authority: 'local:a', type: 'k8s:/secrets', scope: [{ dimension: 'namespace', value: 'cv1' }], id: name }, incarnation: `uid-${name}` } },
  version: '7',
  written: { all: undefined, keys: new Map() },
  addressKey: undefined,
  ...over,
});

const secrets = (entries: Record<string, Record<string, number | undefined>>, known: Record<string, ObjectFacts> = {}): ReferencedObjects => ({
  configMaps: { state: 'ready', objects: new Map() },
  secrets: { state: 'ready', objects: new Map(Object.entries(entries).map(([name, keys]) => [name, new Map(Object.entries(keys))])), facts: new Map(Object.entries(known)) },
});

const configMaps = (entries: Record<string, Record<string, string>>, known: Record<string, ObjectFacts> = {}): ReferencedObjects => ({
  configMaps: { state: 'ready', objects: new Map(Object.entries(entries).map(([name, data]) => [name, new Map(Object.entries(data))])), facts: new Map(Object.entries(known)) },
  secrets: { state: 'ready', objects: new Map() },
});

const NONE = secrets({});

const envOf = (container: Record<string, unknown>, objects: ReferencedObjects = NONE, startedAt?: number): EnvModel => {
  const spec = podSpecOf({ containers: [{ name: 'c', ...container }] });
  return envModel({ container: containerNamed(spec, 'c'), spec, pod: undefined, objects, startedAt });
};
const rowOf = (model: EnvModel, name: string) => model.rows.find((row) => row.name === name);

describe('a Secret\'s key that a person may ask to see', () => {
  const refs = { env: [{ name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'app-db', key: 'password' } } }], envFrom: [{ prefix: 'TLS_', secretRef: { name: 'api-tls' } }] };
  const objects = secrets({ 'app-db': { password: 22 }, 'api-tls': { 'tls.crt': 1204 } }, { 'app-db': facts('app-db'), 'api-tls': facts('api-tls', { version: '9' }) });

  it('says what a reveal asks the host for: the Secret as the host holds it (where it was read and its reference, incarnation and all) and the key, which is the Secret\'s and not the name of the variable', () => {
    const model = envOf(refs, objects);
    expect(rowOf(model, 'DB_PASSWORD')?.value).toEqual({ kind: 'masked', size: 22, reveal: { kind: 'secret', route, reference: facts('app-db').source?.reference, key: 'password', version: '7' } });
    expect(rowOf(model, 'TLS_tls.crt')?.value).toEqual({ kind: 'masked', size: 1204, reveal: { kind: 'secret', route, reference: facts('api-tls').source?.reference, key: 'tls.crt', version: '9' } });
  });

  it('has the mask and the size and nothing to ask for when the page does not know the Secret by its incarnation: the action would refuse a request without one', () => {
    const noIncarnation = facts('app-db', { source: undefined });
    expect(rowOf(envOf(refs, secrets({ 'app-db': { password: 22 } }, { 'app-db': noIncarnation })), 'DB_PASSWORD')?.value).toEqual({ kind: 'masked', size: 22 });
    expect(rowOf(envOf(refs, secrets({ 'app-db': { password: 22 } })), 'DB_PASSWORD')?.value).toEqual({ kind: 'masked', size: 22 });
  });

  it('is never in the model as a value: whatever a reveal asks for, the row holds no value of the Secret', () => {
    expect(JSON.stringify(envOf(refs, objects))).not.toMatch(/sentinel/);
  });

  it('has nothing to ask for on a definition that a later one overrides: an overridden value is not what the container runs with', () => {
    const model = envOf({ env: [{ name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'app-db', key: 'password' } } }, { name: 'DB_PASSWORD', value: 'literal' }] }, objects);
    expect(rowOf(model, 'DB_PASSWORD')?.shadowed).toMatchObject([{ value: { kind: 'masked', size: 22 } }]);
    expect(rowOf(model, 'DB_PASSWORD')?.shadowed[0]?.value).not.toHaveProperty('reveal');
  });
});

describe('an inline value whose name says it is a credential', () => {
  it.each(['DB_PASSWORD', 'API_KEY', 'api-key', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'PGPASSWD', 'SERVICE_CREDENTIALS', 'PRIVATE_KEY', 'DB_PASS', 'PASS', 'smtp-pass', 'DOCKER_AUTH_CONFIG', 'GPG_PASSPHRASE', 'MYSQL_PWD', 'DB_PWD', 'db-pwd', 'ENCRYPTION_KEY', 'SIGNING_KEY', 'JWT_KEY', 'SSH_KEY', 'MASTER_KEY', 'masterkey'])('is masked by default: %s has the mask, and the value only to ask for', (name) => {
    const model = envOf({ env: [{ name, value: 'sentinel-inline-9c41' }] });
    expect(rowOf(model, name)?.value).toEqual({ kind: 'masked', size: undefined, reveal: { kind: 'inline', text: 'sentinel-inline-9c41' } });
  });

  it.each(['LOG_LEVEL', 'DATABASE_URL', 'KEYCLOAK_URL', 'COMPASS', 'PASSENGER', 'REGION', 'BYPASS', 'SSL_PASSTHROUGH', 'AUTH_CONFIG_FILE', 'OLDPWD', 'TURKEY', 'HOCKEY_STICK'])('is not one that a name that only holds a part of a word of it makes: %s is text', (name) => {
    expect(rowOf(envOf({ env: [{ name, value: 'sentinel-inline-9c41' }] }), name)?.value).toMatchObject({ kind: 'text' });
  });

  it('does not say how long it is: the page already holds the value, so the mask is all that covers it, and a length would be a part of it', () => {
    const value = rowOf(envOf({ env: [{ name: 'API_TOKEN', value: 'sentinel-inline-9c41' }] }), 'API_TOKEN')?.value;
    expect(value).toMatchObject({ kind: 'masked' });
    expect(value?.kind === 'masked' ? value.size : 'not masked').toBeUndefined();
  });

  it('has nothing to hide when the value is empty: it is the empty value it is', () => {
    expect(rowOf(envOf({ env: [{ name: 'API_TOKEN', value: '' }] }), 'API_TOKEN')?.value).toMatchObject({ kind: 'text' });
  });

  it('is not what a value of another name from a field, a resource or an object is: those are not inline', () => {
    const model = envOf({ env: [{ name: 'API_TOKEN', valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } }] });
    expect(rowOf(model, 'API_TOKEN')?.value).toMatchObject({ kind: 'absent', reason: 'per-pod' });
  });

  it('is not searched by its value, and is by its name: the mask says nothing a query could find', () => {
    const model = envOf({ env: [{ name: 'API_TOKEN', value: 'sentinel-inline-9c41' }, { name: 'REGION', value: 'sentinel-inline-9c41' }] });
    expect(filterEnv(model, { source: null, query: 'sentinel' }).rows.map((row) => row.name)).toEqual(['REGION']);
    expect(filterEnv(model, { source: null, query: 'token' }).rows.map((row) => row.name)).toEqual(['API_TOKEN']);
  });

  it('is kept out of the definition that a later one overrides, which has the mask and no value to ask for', () => {
    const model = envOf({ env: [{ name: 'API_TOKEN', value: 'sentinel-inline-9c41' }, { name: 'API_TOKEN', value: 'next-one-000000000' }] });
    expect(rowOf(model, 'API_TOKEN')?.shadowed[0]?.value).toEqual({ kind: 'masked', size: undefined });
    expect(JSON.stringify(rowOf(model, 'API_TOKEN')?.shadowed)).not.toContain('sentinel');
  });

  it('is a reference like any other where another value names the variable: the value of a variable is not copied into the one that reads it', () => {
    const model = envOf({ env: [{ name: 'API_TOKEN', value: 'sentinel-inline-9c41' }, { name: 'AUTH', value: 'Bearer $(API_TOKEN)' }] });
    expect(rowOf(model, 'AUTH')?.value).toMatchObject({ kind: 'text', segments: [{ kind: 'text', text: 'Bearer ' }, { kind: 'ref', name: 'API_TOKEN', defined: true }] });
  });
});

describe('a value that moved after its container started', () => {
  const STARTED = Date.parse('2026-12-09T10:00:00Z');
  const before = Date.parse('2026-12-09T09:00:00Z');
  const after = Date.parse('2026-12-09T11:00:00Z');
  const key = { env: [{ name: 'REGION', valueFrom: { configMapKeyRef: { name: 'app-config', key: 'REGION' } } }, { name: 'LEVEL', valueFrom: { configMapKeyRef: { name: 'app-config', key: 'LEVEL' } } }] };
  const data = { 'app-config': { REGION: 'eu', LEVEL: 'info' } };

  it('is a drift when the last write of its key is after the run began, and not when it is before', () => {
    const objects = configMaps(data, { 'app-config': facts('app-config', { written: { all: after, keys: new Map([['REGION', after], ['LEVEL', before]]) } }) });
    const model = envOf(key, objects, STARTED);
    expect(rowOf(model, 'REGION')?.drift).toBe(true);
    expect(rowOf(model, 'LEVEL')?.drift).toBe(false);
  });

  it('is read from the last write of the object when the key has none of its own', () => {
    const objects = configMaps(data, { 'app-config': facts('app-config', { written: { all: after, keys: new Map() } }) });
    expect(rowOf(envOf(key, objects, STARTED), 'REGION')?.drift).toBe(true);
    const earlier = configMaps(data, { 'app-config': facts('app-config', { written: { all: before, keys: new Map() } }) });
    expect(rowOf(envOf(key, earlier, STARTED), 'REGION')?.drift).toBe(false);
  });

  it('is a drift of every key an envFrom reads, and of a Secret\'s key as of a ConfigMap\'s', () => {
    const objects: ReferencedObjects = {
      configMaps: { state: 'ready', objects: new Map([['app-config', new Map([['REGION', 'eu']])]]), facts: new Map([['app-config', facts('app-config', { written: { all: after, keys: new Map() } })]]) },
      secrets: { state: 'ready', objects: new Map([['app-db', new Map([['password', 22]])]]), facts: new Map([['app-db', facts('app-db', { written: { all: after, keys: new Map([['password', after]]) } })]]) },
    };
    const model = envOf({ envFrom: [{ configMapRef: { name: 'app-config' } }], env: [{ name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'app-db', key: 'password' } } }] }, objects, STARTED);
    expect(model.rows.map((row) => [row.name, row.drift])).toEqual([['DB_PASSWORD', true], ['REGION', true]]);
  });

  it('is not said where it is not known: no run that began (a template, a container that is waiting), no write that was recorded', () => {
    const objects = configMaps(data, { 'app-config': facts('app-config', { written: { all: after, keys: new Map() } }) });
    expect(rowOf(envOf(key, objects, undefined), 'REGION')?.drift).toBe(false);
    expect(rowOf(envOf(key, configMaps(data, { 'app-config': facts('app-config') }), STARTED), 'REGION')?.drift).toBe(false);
    expect(rowOf(envOf(key, configMaps(data), STARTED), 'REGION')?.drift).toBe(false);
  });

  it('is never of an inline value, of a field or a resource, or of a definition that a later one overrides', () => {
    const objects = configMaps(data, { 'app-config': facts('app-config', { written: { all: after, keys: new Map() } }) });
    const model = envOf({ env: [{ name: 'REGION', valueFrom: { configMapKeyRef: { name: 'app-config', key: 'REGION' } } }, { name: 'REGION', value: 'inline' }, { name: 'NODE', valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } } }] }, objects, STARTED);
    expect(rowOf(model, 'REGION')?.drift).toBe(false);
    expect(rowOf(model, 'NODE')?.drift).toBe(false);
  });
});
