import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type { CodeEditorProps } from '@omniviewdev/kit';
import { describe, expect, it } from 'vitest';

import { contentsOf } from './charts/model';
import { valueSchema, type Names } from './valueHelp';

// The editor and Helm read the same texts. The engine of the plugin says which of them Helm takes, and the clients of Helm 3 and 4 agree (marks_test.go). Here they go through the very worker of the editor.
const testdata = path.resolve(import.meta.dirname, '../../../pkg/plugin/helmreleases/internal/operate/testdata');
type Told = Readonly<Record<string, { readonly fields: readonly object[]; readonly closed: readonly string[]; readonly takes: Readonly<Record<string, boolean>> }>>;
const told = JSON.parse(readFileSync(path.join(testdata, 'values-told.json'), 'utf8')) as Told;

type Item = { readonly label: string; readonly insertText?: string; readonly textEdit?: { readonly newText: string } };
type Service = { readonly doValidation: (uri: string) => Promise<readonly { readonly message: string }[]>; readonly doComplete: (uri: string, at: { readonly line: number; readonly character: number }) => Promise<{ readonly items: readonly Item[] } | null>; readonly doHover: (uri: string, at: object) => Promise<{ readonly contents: { readonly value: string } } | null> };
type Make = (context: object, options: object) => Service;
/** The worker keeps how it makes its service to itself, so the test asks for it at the place where it is handed over. */
const make = (() => {
  const files = path.resolve(import.meta.dirname, '../../node_modules/@omniviewdev/kit/dist/editor/assets'), file = readdirSync(files).find(name => name.startsWith('yaml.worker'))!;
  const text = readFileSync(path.join(files, file), 'utf8'), handed = text.replace(/function (\w+)\((\w+)\)\{self\.onmessage=/, 'function $1($2){self.made=$2;self.onmessage=');
  expect(handed).not.toBe(text);
  const scope = { made: undefined as Make | undefined, postMessage() {}, addEventListener() {}, onmessage: undefined };
  // The worker is a script and no module.
  new Function('self', 'globalThis', handed)(scope, Object.assign(Object.create(globalThis) as object, scope));
  return scope.made!;
})();
let version = 0;
function editor(schema: CodeEditorProps['schema'], text: string) {
  const uri = 'file:///values.yaml';
  version += 1;
  const context = { getMirrorModels: () => [{ uri, version, getValue: () => text }] };
  return { uri, service: make(context, { enableSchemaRequest: false, completion: true, hover: true, validate: true, yamlVersion: '1.2', format: { enable: false }, schemas: [{ uri: 'inmemory://chart', fileMatch: ['*'], schema }] }) };
}
const read = (name: string) => contentsOf({ name: 'x', version: '1.0.0', trust: { digest: 'sha256:a' }, fields: told[name]!.fields, closed: told[name]!.closed })!;

describe('the marks of the editor', () => {
  it.each(Object.keys(told))('stand on no text of %s that Helm takes', async name => {
    const schema = valueSchema(read(name)), wrong: string[] = [];
    for (const [text, takes] of Object.entries(told[name]!.takes)) {
      const { service, uri } = editor(schema, text), marks = await service.doValidation(uri);
      if (takes && marks.length) wrong.push(`${text}: ${marks.map(({ message }) => message).join(', ')}`);
    }
    expect(wrong).toEqual([]);
  });

  it('stand on a name and a value that Helm refuses', async () => {
    for (const [name, text] of [['closed', 'other: 1\n'], ['choices', 'mode: other\n'], ['shapes', 'list: a\n']] as const) {
      expect(told[name]!.takes[text]).toBe(false);
      const { service, uri } = editor(valueSchema(read(name)), text);
      expect(await service.doValidation(uri), text).toHaveLength(1);
    }
  });
});

describe('a name that is chosen', () => {
  const field = (at: string, type: string, value?: string, more: object = {}) => ({ path: at, type, default: value, enum: [], from: 'values', ...more });
  const contents = contentsOf({ name: 'x', version: '1.0.0', trust: { digest: 'sha256:a' }, closed: [], fields: [
    field('password', 'string', '"changeme"'), field('existingSecret', 'string', '""'), field('storageClass', 'string'), field('replicas', 'integer', '2'), field('count', 'integer'), field('on', 'boolean', 'true'), field('mode', 'string', '"a"', { enum: ['"a"'], only: true, typed: true }), field('image.tag', 'string', '"1"'), field('image.pull', 'boolean', 'true', { typed: true, from: 'schema' }), field('labels', 'object', '{}'), field('hosts', 'array', '[]'), field('plain', ''),
  ] })!;
  const names: Names = { storageClasses: ['the-only-class'], ingressClasses: [], secrets: ['the-only-secret'] };
  const offers = async (text: string, line: number, character: number) => {
    const { service, uri } = editor(valueSchema(contents, names), text);
    return ((await service.doComplete(uri, { line, character }))?.items ?? []).map(({ label, insertText, textEdit }) => [label, (textEdit?.newText ?? insertText)!.replace(/\$\{?\d+(?::[^}]*)?\}?/g, at => at.includes(':') ? at : '')]);
  };

  it('writes the name and nothing that was not shown', async () => {
    const written = Object.fromEntries(await offers('', 0, 0));
    expect(written).toEqual({ ...Object.fromEntries(['password', 'existingSecret', 'storageClass', 'replicas', 'count', 'on', 'mode', 'labels', 'hosts', 'plain'].map(name => [name, `${name}: `])), on: '"on": ', image: 'image:\n  ' });
  });

  it('leads to values that a person sees before one is written, and to no password', async () => {
    const labels = async (text: string) => (await offers(text, 0, text.length)).map(([label]) => label);
    expect(await labels('existingSecret: ')).toEqual(['""', 'the-only-secret']);
    expect(await labels('storageClass: ')).toEqual(['the-only-class']);
    expect(await labels('password: ')).toEqual([]);
    expect(await labels('on: ')).toEqual(['true', 'false']);
    const { service, uri } = editor(valueSchema(contents, names), 'password: x\n');
    const hover = (await service.doHover(uri, { line: 0, character: 2 }))!.contents.value;
    expect(hover).toContain('Default set');
    expect(hover).not.toContain('changeme');
  });
});
