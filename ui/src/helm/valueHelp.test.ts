import { describe, expect, it } from 'vitest';

import type { ValueField } from './charts/model';
import { valueSchema } from './valueHelp';

const field = (path: string, more: Partial<ValueField> = {}): ValueField => ({ path, type: undefined, about: '', required: false, value: undefined, choices: [], line: undefined, schema: false, typed: false, only: false, ...more });
const chart = { name: 'web', version: '1.0.0' }, title = 'web 1.0.0';
const names = { storageClasses: ['fast'], ingressClasses: ['nginx'], secrets: ['login'] };
const only = (one: ValueField) => valueSchema({ ...chart, fields: [one], closed: [] }, names) as { readonly properties: Record<string, unknown> };

describe('the schema of the values of a chart', () => {
  const pad = { defaultSnippets: [{}, {}] };

  it('is a tree of the paths, with the items of lists and names that have dots', () => {
    expect(valueSchema({ ...chart, fields: [field('a'), field('a.b', { about: 'Inner.' }), field('list[].port'), field('notes[example.com/x]'), field('[d.e]')], closed: [] })).toEqual({
      title, properties: { a: { ...pad, properties: { b: { ...pad, description: 'Inner.' } } }, list: { items: { properties: { port: pad } } }, notes: { properties: { 'example.com/x': pad } }, 'd.e': pad },
    });
  });

  it('refuses nothing that is only guessed from a default', () => {
    expect(only(field('on', { type: 'boolean', value: 'false' })).properties.on).toEqual({ ...pad, description: 'Default is of type boolean · Default: false', examples: [false, true] });
    expect(only(field('n', { type: 'integer | string', choices: ['1'] })).properties.n).toMatchObject({ examples: [1] });
  });

  it('refuses what Helm does, takes a null, which removes a default, and leaves out what the editor reads in another way', () => {
    expect(only(field('n', { type: 'string | object', typed: true, only: true, choices: ['"a"'] })).properties.n).toMatchObject({ type: ['string', 'object', 'null'], enum: ['a', null] });
    for (const type of ['boolean', 'integer', 'number | string']) expect(only(field('n', { type, typed: true })).properties.n).not.toHaveProperty('type');
    expect(valueSchema({ ...chart, fields: [field('a.b')], closed: ['', 'a'] })).toEqual({ title, additionalProperties: false, properties: { a: { additionalProperties: false, properties: { b: pad } } } });
  });

  it.each(['password', 'auth.rootPassword', 'apiKey', 'token', 'db.secret', 'privateKey', 'credentials.value', 'secretKey', 'auth.jwt', 'license', 'session.cookie', 'alerts.webhookUrl', 'auth.passcode', 'auth.pin', 'sim.userPin'])('tells no default of %s', path => {
    const told = JSON.stringify(only(field(path, { type: 'string', value: '"changeme"' })));
    expect(told).toContain('Default set');
    expect(told).not.toContain('changeme');
  });

  it.each([['database.url', '"postgres://u:changeme@db/x"'], ['config', '{"auth":{"password":"changeme"}}'], ['urls', '["redis://:changeme@r"]'], ['password', '"changeme and more…'], ['url', '"postgres://admin:changeme-and-mo…'], ['config', '"server:\\n  password: changeme"'], ['env', '[{"name":"DB_PASSWORD","value":"changeme"}]'], ['args', '["--requirepass","changeme"]'], ['args', '["--password=changeme"]'], ['env', '[{"name":"DB_PASSWORD","value":"changeme"},{"na…'], ['settings', '{"a":"changeme","b…'], ['command', '["sh","-c","redis-server --requirepass changeme"]'], ['command', '"app --api-key changeme"']])('tells no default of %s, which holds a login', (path, value) => {
    const told = JSON.stringify(only(field(path, { value })));
    expect(told).toContain('Default set');
    expect(told).not.toContain('changeme');
  });

  it('offers no choice of a password, and still those of other names', () => {
    const choices = ['"changeme"', '"other"'];
    for (const more of [{ only: true, typed: true }, {}]) {
      expect(JSON.stringify(only(field('auth.password', { type: 'string', value: '"changeme"', choices, ...more })))).not.toMatch(/changeme|other/);
      expect(JSON.stringify(only(field('mode', { type: 'string', choices, ...more })))).toContain('other');
    }
  });

  it.each([['shipping', '"fast"', 'fast'], ['args', '["--port","8080"]', '8080'], ['command', '["sh","-c","serve --port 8080"]', '8080'], ['about', '"a long text that was cut…', 'was cut'], ['env', '[{"name":"MODE","value":"fast"}]', 'fast'], ['url', '"http://web:8080/a…', 'web:8080'], ['auth.password', '""', 'Default: '], ['automountServiceAccountToken', 'true', 'Default: true'], ['tokenTTL', '3600', 'Default: 3600'], ['home', '"https://example.com/a@b"', 'example.com'], ['tls.secretName', '"web-tls"', 'web-tls'], ['image.tag', '"1.2"', '1.2']])('tells the default of %s, which is no password', (path, value, text) => {
    expect(JSON.stringify(only(field(path, { type: 'string', value })))).toContain(text);
  });

  it.each([['persistence.storageClass', 'fast'], ['ingress.className', 'nginx'], ['ingress.ingressClassName', 'nginx'], ['auth.existingSecret', 'login'], ['tls.secretName', 'login'], ['className', undefined], ['priorityClassName', undefined]])('offers for %s the names of the cluster', (path, name) => {
    let at = only(field(path)) as { readonly properties?: Record<string, unknown>; readonly examples?: unknown };
    for (const part of path.split('.')) at = at.properties![part] as typeof at;
    expect(at.examples).toEqual(name && [name]);
  });
});
