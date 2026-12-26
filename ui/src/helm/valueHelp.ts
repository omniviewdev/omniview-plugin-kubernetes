import { CodeEditor, type CodeEditorProps } from '@omniviewdev/kit';
import { useMemo } from 'react';

import { readyIn, useAnswer, useCharts, type Charts } from './charts/ask';
import { contentsOf, type Contents, type ValueField } from './charts/model';
import { useTypeIn } from './connected';
import { members, texts } from './fields';
import { OF_PLUGIN } from './operate';
import type { Choice } from './views/choice';
import { isSecretName } from './views/operations';

// What the editor of the values knows of a chart: the names it takes, with their type, default, allowed values and comment. The editor reads it as a schema, in a worker of this window,
// so nothing that is typed goes anywhere. It marks only what Helm refuses, and leaves the rest to the check of the plan. What is guessed from a default, and the names of the cluster, are offered and refuse nothing.

type Schema = Record<string, unknown>;
type Node = { schema: Schema; names?: Map<string, Node>; items?: Node };
/** The names in a cluster that a chart can ask for. */
export type Names = { readonly storageClasses: readonly string[]; readonly ingressClasses: readonly string[]; readonly secrets: readonly string[] };

/** The types that the editor and Helm read alike. Helm takes `yes` for a truth and `1_000` for a number, and the editor does not, so it says nothing of those. */
const alike = new Set(['string', 'object', 'array']);
/** An address with a login in it, whatever its name is, also when it was cut before its host, and a line of a file or an argument that sets a password. */
const login = /:\/\/[^/\s]*@|:\/\/[^/\s@]*:(?!\d+[/?#])[^/\s@]*…|(?:pass(?:word|wd|phrase|code)?|pwd|token|secret|credentials?|api[-_]?key)["']?\s*[:=]\s*["']?[^\s"']|--?[\w-]*(?:pass(?:word|wd|phrase|code)?|pwd|token|secret|credentials?|api[-_]?key)\s+[^\s-]/i;
/** Whether a default is neither offered nor told. A truth and a number are no secret under any name, and nothing is hidden by hiding an empty text. */
function isSecret(parts: readonly string[], value: unknown): boolean {
  // `--requirepass`, and then the password itself.
  if (Array.isArray(value)) return value.some((item: unknown, index) => isSecret(parts, item) || (typeof item === 'string' && item.startsWith('-') && index + 1 < value.length && isSecretName([item])));
  if (typeof value === 'object' && value !== null) {
    // A variable of a container has its name beside its value.
    const { name: own } = value as { readonly name?: unknown };
    return Object.entries(value).some(([name, inner]) => isSecret([...parts, name], inner) || (name === 'value' && typeof own === 'string' && isSecret([own], inner)));
  }
  return typeof value === 'string' && value !== '' && (login.test(value) || isSecretName(parts));
}
/** A path as the plugin writes it: `a.b`, `a[name.with.dots]`, and `a[]` for the items of a list. */
const partsOf = (path: string) => [...path.matchAll(/\[([^\]]*)\]|[^.[\]]+/g)].map(([part, inside]) => inside ?? part);
/** A default or a choice, as the JSON that it is told in. One that was cut is none. */
function valueOf(text: string): { readonly value: unknown } | undefined {
  try { return { value: JSON.parse(text) as unknown }; } catch { return undefined; }
}
function namesFor(parts: readonly string[], names: Names | undefined): readonly string[] {
  const last = parts.at(-1)?.toLowerCase() ?? '', inside = parts.slice(0, -1).join('.').toLowerCase();
  return !names ? [] : last === 'storageclass' || last === 'storageclassname' ? names.storageClasses : last === 'ingressclass' || last === 'ingressclassname' || (last === 'classname' && inside.includes('ingress')) ? names.ingressClasses
    : /^existing.*secret|secretname$|secretref$/.test(last) ? names.secrets : [];
}

function describe({ type, typed, only, about, value, choices, required }: ValueField, parts: readonly string[], names: Names | undefined): Schema {
  const types = (type ?? '').split(' | '), known = value === undefined ? undefined : valueOf(value)?.value,
    // Nobody can look through a list or a group that was cut.
    secret = value !== undefined && known === undefined && /^[[{]/.test(value) || isSecret(parts, known ?? (value === 'null' ? null : value));
  const facts = [type && (typed ? `Type: ${type}` : `Default is of type ${type}`), value !== undefined && (secret ? 'Default set' : `Default: ${value}`), required && 'Required'].filter(Boolean).join(' · ');
  // One of the choices of a password is its default.
  const held = secret || isSecretName(parts), allowed = choices.flatMap(choice => valueOf(choice)?.value ?? []).filter(choice => !held || typeof choice !== 'string'), listed = only && allowed.length === choices.length;
  const offered = new Set([...(secret || known === undefined || typeof known === 'object' ? [] : [known]), ...(only ? [] : allowed), ...namesFor(parts, names), ...(type === 'boolean' ? [true, false] : [])]);
  return {
    ...(about || facts ? { description: [about, facts].filter(Boolean).join('\n\n') } : {}),
    // Helm takes a null for any value: it removes the default, and the schema of the chart never sees it.
    ...(typed && types.every(one => alike.has(one)) ? { type: [...types, 'null'] } : {}),
    ...(listed ? { enum: [...allowed, null] } : {}),
    ...(offered.size && !only ? { examples: [...offered] } : {}),
    // A name that is chosen is written as it is. With one value to offer the editor would write that one too, and with these two it has more than one. They have no text, so nobody sees them.
    defaultSnippets: [{}, {}],
  };
}

/** The fields of a chart as a schema that the editor can read. A mark in the text names the chart as what forbids it. */
export function valueSchema({ name, version, fields, closed }: Pick<Contents, 'name' | 'version' | 'fields' | 'closed'>, names?: Names): NonNullable<CodeEditorProps['schema']> {
  const root: Node = { schema: { title: `${name} ${version}` } };
  const at = (parts: readonly string[]) => {
    let node = root;
    for (const part of parts) {
      if (part === '') { node = node.items ??= { schema: {} }; continue; }
      const inside = node.names ??= new Map<string, Node>();
      let next = inside.get(part);
      if (!next) inside.set(part, next = { schema: {} });
      node = next;
    }
    return node;
  };
  for (const field of fields) { const parts = partsOf(field.path); at(parts).schema = describe(field, parts, names); }
  for (const path of closed) at(partsOf(path)).schema.additionalProperties = false;
  const drawn = ({ schema, names, items }: Node): Schema => ({ ...schema, ...(names ? { properties: Object.fromEntries([...names].map(([name, node]) => [name, drawn(node)])) } : {}), ...(items ? { items: drawn(items) } : {}) });
  return drawn(root);
}

const nothing = {};
const namesOf = (body: unknown): Names | undefined => {
  const fields = members(body);
  return fields && { storageClasses: texts(fields.storageClasses), ingressClasses: texts(fields.ingressClasses), secrets: texts(fields.secrets) };
};
const none: Charts = {};
/** What the editor offers for this chart. The chart and the names are read once for a chart and a namespace. Without an answer the editor is a plain one, and so it is where the connection cannot be reached: a page of a connection asks the plugin by way of it alone. The record of a release holds no comments and no package, so its own chart gets no help. Nor is there any in an older host: its editor marks the first row, and Enter would write a value that nobody chose. */
export function useValueHelp(plugin: string, connection: string | undefined, choice: Choice | undefined, namespace: string | undefined) {
  const asked = CodeEditor.supportsChosenSuggestions === true && choice && choice.source !== 'release' ? choice : undefined, charts = useCharts(plugin, { id: connection, pending: !asked });
  const input = useMemo(() => {
    if (!asked) return undefined;
    const { source, repository, mark, chart, version, reference, tag, digest } = asked;
    const cut = reference.lastIndexOf('/');
    return source === 'oci' ? { source: `oci:${reference.slice('oci://'.length, cut)}`, name: reference.slice(cut + 1), version: tag, ...(digest ? { digest } : {}) }
      : { source: `${source === 'hub' ? 'hub' : 'repo'}:${repository}`, name: chart, version, ...(mark ? { mark } : {}), ...(digest ? { digest } : {}) };
  }, [asked]);
  const { answer } = useAnswer(plugin, asked && charts.subject !== OF_PLUGIN ? charts : none, 'helm.charts.read', input, contentsOf), contents = readyIn(answer);
  // The names are of one namespace in one cluster, and none of them is offered in another.
  const about = JSON.stringify([connection, namespace]);
  const { subject } = useTypeIn(plugin, connection, asked ? namespace : undefined);
  const { answer: found } = useAnswer(plugin, useMemo(() => ({ subject, about }), [subject, about]), 'helm.release.choices', asked ? nothing : undefined, namesOf), names = readyIn(found);
  return useMemo(() => contents && (contents.fields.length > 0 || contents.closed.length > 0) ? valueSchema(contents, names) : undefined, [contents, names]);
}
