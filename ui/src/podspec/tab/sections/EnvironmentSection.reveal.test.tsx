import { readFileSync } from 'node:fs';
import path from 'node:path';

import { LinkProvider } from '@omniviewdev/kit';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toPodDetail } from '../../../pod/data/object';
import { envModel, type EnvFilter, type EnvModel, type ObjectFacts, type ReferencedObjects } from '../../env';
import { podSpecOf } from '../../object';
import type { ReadSecret } from '../../reveal';
import { containerNamed, labConfigMapData, labPod, labSecretSizes } from '../../testing';

import { EnvironmentSection } from './EnvironmentSection';
import styles from './sections.module.css';
import { handler, layOutTables, renderSection, resolve } from './testing';

// A value that a person asks to see, in the rows of the environment: a Secret's key, whose value the backend sends to nobody until a press, and an inline value whose name says it is a credential, which the Pod's own record holds. Both are covered
// by the kit's `SensitiveValue`: the mask and, for a Secret, the size; a Reveal that asks for nothing until it is pressed; the value in one field and nowhere else, covered again on Hide and whenever anything the read was made for changes; a reason
// instead of a failure for a person who may not read the Secret. What is under test is what the rows ask for and when, and that the value is in the page only between a press and what covers it.

layOutTables();

afterEach(cleanup);

const SENTINEL = 'sentinel-secret-7e1b';
const FORBIDDEN = Object.assign(new Error('forbidden'), { type: 'omniview:resource/forbidden', title: 'Forbidden', status: 403, code: 'FORBIDDEN', detail: 'no access' });
const UNAUTHORIZED = Object.assign(new Error('unauthorized'), { type: 'omniview:resource/unauthorized', title: 'Unauthorized', status: 401, code: 'UNAUTHORIZED', detail: 'credentials expired' });

const POD = toPodDetail(labPod('showcase'));
const api = containerNamed(POD.spec, 'api');

const facts = (name: string, version = '7', uid = `uid-${name}`): ObjectFacts => ({
  source: { route: { connection: 'kind-a' }, reference: { address: { provider: 'kubernetes', authority: 'local:a', type: 'k8s:/secrets', scope: [{ dimension: 'namespace', value: 'cv1' }], id: name }, incarnation: uid } },
  version,
  written: { all: undefined, keys: new Map() },
});

const objectsOf = (known: Record<string, ObjectFacts> | undefined): ReferencedObjects => ({
  configMaps: { state: 'ready', objects: new Map(['app-config', 'flags', 'app-settings'].map((name) => [name, labConfigMapData(name)])) },
  secrets: { state: 'ready', objects: new Map(['app-db', 'api-tls'].map((name) => [name, labSecretSizes(name)])), ...(known === undefined ? {} : { facts: new Map(Object.entries(known)) }) },
});

const READABLE = objectsOf({ 'app-db': facts('app-db'), 'api-tls': facts('api-tls') });
const lab = (objects: ReferencedObjects = READABLE): EnvModel => envModel({ container: api, spec: POD.spec, pod: POD, objects });

const modelOf = (container: Record<string, unknown>, objects: ReferencedObjects = READABLE): EnvModel => {
  const spec = podSpecOf({ containers: [{ name: 'c', ...container }] });
  return envModel({ container: containerNamed(spec, 'c'), spec, pod: undefined, objects });
};

const OPEN: EnvFilter = { source: null, query: '' };

function Held({ model, read, filter: initial = OPEN, container = 'api' }: { readonly model: EnvModel; readonly read?: ReadSecret | undefined; readonly filter?: EnvFilter; readonly container?: string }) {
  const [filter, setFilter] = useState<EnvFilter>(initial);
  return <EnvironmentSection model={model} resolve={resolve} namespace="cv1" container={container} filter={filter} onFilter={setFilter} onVariable={() => undefined} readSecret={read} />;
}

const readSecret = vi.fn<ReadSecret>();

beforeEach(() => {
  readSecret.mockReset();
  readSecret.mockImplementation(async () => btoa(SENTINEL));
});

const draw = (model: EnvModel, over: { readonly read?: ReadSecret | undefined; readonly filter?: EnvFilter; readonly container?: string } = {}) => {
  const props = { read: readSecret, ...over };
  const view = renderSection(<Held model={model} {...props} />);
  return { ...view, again: (next: EnvModel) => { view.rerender(<LinkProvider handler={handler}><Held model={next} {...props} /></LinkProvider>); } };
};

const table = () => screen.getByRole('region', { name: 'Environment variables' });
const rowOf = (name: string): HTMLElement => {
  const found = within(table()).getAllByRole('row').find((row) => row.querySelector(`[data-env="${name}"]`) !== null && row.querySelector('[data-shadowed]') === null);
  if (found === undefined) {
    throw new TypeError(`no row ${name}`);
  }

  return found;
};
const reveal = async (name: string) => {
  await act(async () => { fireEvent.click(within(rowOf(name)).getByRole('button', { name: `Reveal ${name}` })); });
};
const hide = async (name: string) => {
  await act(async () => { fireEvent.click(within(rowOf(name)).getByRole('button', { name: `Hide ${name}` })); });
};
const page = () => document.body.innerHTML;

describe('a Secret\'s key', () => {
  it('is the mask, the size and a Reveal that has asked for nothing: the page holds no value before the press, in any form', () => {
    draw(lab());
    expect(readSecret).not.toHaveBeenCalled();
    expect(within(rowOf('DB_PASSWORD')).getByRole('img', { name: 'DB_PASSWORD, hidden' })).toHaveTextContent('••••••••');
    expect(rowOf('DB_PASSWORD')).toHaveTextContent('22 B');
    expect(within(rowOf('DB_PASSWORD')).getByRole('button', { name: 'Reveal DB_PASSWORD' })).toBeInTheDocument();
    expect(within(rowOf('DB_USER')).getByRole('button', { name: 'Reveal DB_USER' })).toBeInTheDocument();
    expect(page()).not.toContain(SENTINEL);
    expect(page()).not.toContain(btoa(SENTINEL));
  });

  it('asks for that one key of that Secret when Reveal is pressed, once, with a signal that is live while the value is shown', async () => {
    draw(lab());
    await reveal('DB_PASSWORD');
    expect(readSecret).toHaveBeenCalledTimes(1);
    const [target, signal] = readSecret.mock.calls[0] ?? [];
    expect(target).toEqual({ kind: 'secret', route: { connection: 'kind-a' }, reference: facts('app-db').source?.reference, key: 'password', version: '7' });
    expect(signal?.aborted).toBe(false);
  });

  it('shows the value, decoded, in one field named for the variable, and offers Copy and Hide only while it does', async () => {
    draw(lab());
    expect(screen.queryByRole('button', { name: 'Copy DB_PASSWORD' })).not.toBeInTheDocument();
    await reveal('DB_PASSWORD');
    expect(within(rowOf('DB_PASSWORD')).getByRole('textbox', { name: 'DB_PASSWORD' })).toHaveTextContent(SENTINEL);
    expect(within(rowOf('DB_PASSWORD')).getByRole('button', { name: 'Copy DB_PASSWORD' })).toBeInTheDocument();
    expect(within(rowOf('DB_PASSWORD')).getByRole('button', { name: 'Hide DB_PASSWORD' })).toBeInTheDocument();
    // the other key of the Secret is still covered: a press shows one value
    expect(within(rowOf('DB_USER')).queryByRole('textbox')).not.toBeInTheDocument();
    expect(page().split(SENTINEL)).toHaveLength(2);
  });

  it('is covered again on Hide, and the call that asked for it is ended: the page holds no value, and a second press asks again', async () => {
    draw(lab());
    await reveal('DB_PASSWORD');
    const signal = readSecret.mock.calls[0]?.[1];
    await hide('DB_PASSWORD');
    expect(signal?.aborted).toBe(true);
    expect(page()).not.toContain(SENTINEL);
    expect(within(rowOf('DB_PASSWORD')).getByRole('img', { name: 'DB_PASSWORD, hidden' })).toBeInTheDocument();
    await reveal('DB_PASSWORD');
    expect(readSecret).toHaveBeenCalledTimes(2);
  });

  it('is covered again when the Secret is another version, whatever the row is: a value read for one version is not shown beside the size of another', async () => {
    const view = draw(lab());
    await reveal('DB_PASSWORD');
    view.again(lab(objectsOf({ 'app-db': facts('app-db', '8'), 'api-tls': facts('api-tls') })));
    expect(page()).not.toContain(SENTINEL);
    expect(within(rowOf('DB_PASSWORD')).getByRole('button', { name: 'Reveal DB_PASSWORD' })).toBeInTheDocument();
  });

  it('is covered again when the Secret is another incarnation: deleted and made again under its name', async () => {
    const view = draw(lab());
    await reveal('DB_PASSWORD');
    view.again(lab(objectsOf({ 'app-db': facts('app-db', '7', 'uid-app-db-again'), 'api-tls': facts('api-tls') })));
    expect(page()).not.toContain(SENTINEL);
  });

  it('is covered again when the key the variable reads is another key of the same Secret: the value of the old key does not stay beside the new source', async () => {
    const reading = (key: string) => modelOf({ env: [{ name: 'DB_PASSWORD', valueFrom: { secretKeyRef: { name: 'app-db', key } } }] });
    const view = draw(reading('password'));
    await reveal('DB_PASSWORD');
    expect(page()).toContain(SENTINEL);
    view.again(reading('username'));
    expect(page()).not.toContain(SENTINEL);
  });

  it('is covered again for another container, whatever else is the same', async () => {
    const view = draw(lab(), { container: 'api' });
    await reveal('DB_PASSWORD');
    view.rerender(<LinkProvider handler={handler}><Held model={lab()} read={readSecret} container="worker" /></LinkProvider>);
    expect(page()).not.toContain(SENTINEL);
  });

  it('is not found by a search for what it says: the rows that match are the rows of names and of text, and a row that stops being drawn covers its value', async () => {
    draw(lab());
    await reveal('DB_PASSWORD');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search variables' }), { target: { value: SENTINEL } });
    expect(within(table()).queryAllByRole('row')).toHaveLength(1);
    // the field that was typed in holds the query, which is the person's own; the table holds no value
    expect(table().innerHTML).not.toContain(SENTINEL);
  });

  it('says why, instead of that it failed, to a person who may not read the Secret: a lock, the reason, and no second call', async () => {
    readSecret.mockRejectedValue(FORBIDDEN);
    draw(lab());
    await reveal('DB_PASSWORD');
    const button = within(rowOf('DB_PASSWORD')).getByRole('button', { name: 'Reveal DB_PASSWORD' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAttribute('data-ov-tip', 'No access to Secret app-db');
    expect(button.querySelector('[data-ov-glyph="lock"]')).not.toBeNull();
    await act(async () => { fireEvent.click(button); });
    expect(readSecret).toHaveBeenCalledTimes(1);
    // the other Secret's key was not asked about: a refusal is of one Secret
    expect(within(rowOf('DB_USER')).getByRole('button', { name: 'Reveal DB_USER' })).toHaveAttribute('aria-disabled', 'true');
  });

  it('says that it failed and nothing of why for any other failure, and can be pressed again', async () => {
    readSecret.mockRejectedValueOnce(new Error(`could not read ${SENTINEL}`));
    draw(lab());
    await reveal('DB_PASSWORD');
    expect(within(rowOf('DB_PASSWORD')).getByRole('img', { name: 'Couldn’t reveal' })).toBeInTheDocument();
    expect(page()).not.toContain(SENTINEL);
    await reveal('DB_PASSWORD');
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(within(rowOf('DB_PASSWORD')).getByRole('textbox', { name: 'DB_PASSWORD' })).toHaveTextContent(SENTINEL);
  });

  it('is no refusal when the login has expired (the host\'s UNAUTHORIZED, a 401): the key says that it failed, no Secret is locked, and a press after signing in again reads it', async () => {
    readSecret.mockRejectedValueOnce(UNAUTHORIZED);
    draw(lab());
    await reveal('DB_PASSWORD');
    expect(within(rowOf('DB_PASSWORD')).getByRole('img', { name: 'Couldn’t reveal' })).toBeInTheDocument();
    expect(within(rowOf('DB_PASSWORD')).getByRole('button', { name: 'Reveal DB_PASSWORD' })).not.toHaveAttribute('aria-disabled', 'true');
    expect(within(rowOf('DB_USER')).getByRole('button', { name: 'Reveal DB_USER' })).not.toHaveAttribute('aria-disabled', 'true');
    await reveal('DB_USER');
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(within(rowOf('DB_USER')).getByRole('textbox', { name: 'DB_USER' })).toHaveTextContent(SENTINEL);
  });

  it('is the mask and the size and no Reveal where the page cannot name the Secret it read: nothing is offered that the action would refuse', () => {
    draw(lab(objectsOf(undefined)));
    expect(rowOf('DB_PASSWORD')).toHaveTextContent('22 B');
    expect(within(rowOf('DB_PASSWORD')).queryByRole('button')).not.toBeInTheDocument();
  });

  it('is the mask and the size and no Reveal where the section has nothing to ask with', () => {
    draw(lab(), { read: undefined });
    expect(rowOf('DB_PASSWORD')).toHaveTextContent('22 B');
    expect(within(rowOf('DB_PASSWORD')).queryByRole('button', { name: /^Reveal/ })).not.toBeInTheDocument();
  });

  it('has no Reveal on a definition that a later one overrides: it is not what the container runs with', () => {
    draw(modelOf({ env: [{ name: 'P', valueFrom: { secretKeyRef: { name: 'app-db', key: 'password' } } }, { name: 'P', value: 'inline' }] }));
    const shadow = within(table()).getAllByRole('row').find((row) => row.querySelector('[data-shadowed]') !== null);
    expect(shadow).toHaveTextContent('22 B');
    expect(within(shadow as HTMLElement).queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('an inline value whose name says it is a credential', () => {
  const inline = modelOf({ env: [{ name: 'API_TOKEN', value: SENTINEL }, { name: 'REGION', value: 'eu-west-1' }] });

  it('is the mask with no size, and the value is nowhere in the page before the press: the record holds it, and the page does not draw it', () => {
    draw(inline);
    expect(within(rowOf('API_TOKEN')).getByRole('img', { name: 'API_TOKEN, hidden' })).toHaveTextContent('••••••••');
    expect(rowOf('API_TOKEN')).not.toHaveTextContent(/\d+ B/);
    expect(within(rowOf('API_TOKEN')).getByRole('button', { name: 'Reveal API_TOKEN' })).toBeInTheDocument();
    expect(page()).not.toContain(SENTINEL);
    expect(rowOf('REGION')).toHaveTextContent('eu-west-1');
  });

  it('is shown on a press without asking the host for anything, and covered again on Hide', async () => {
    draw(inline);
    await reveal('API_TOKEN');
    expect(within(rowOf('API_TOKEN')).getByRole('textbox', { name: 'API_TOKEN' })).toHaveTextContent(SENTINEL);
    expect(readSecret).not.toHaveBeenCalled();
    await hide('API_TOKEN');
    expect(page()).not.toContain(SENTINEL);
  });

  it('is covered again when the record says another value for the variable', async () => {
    const view = draw(inline);
    await reveal('API_TOKEN');
    view.again(modelOf({ env: [{ name: 'API_TOKEN', value: 'sentinel-next-4410f' }] }));
    expect(page()).not.toContain(SENTINEL);
    expect(page()).not.toContain('sentinel-next-4410f');
  });

  it('is covered again when the record says another value that a digest of the first could not tell from it: the key is of the change of the text, which is compared', async () => {
    // the same length and the same 32-bit FNV-1a: the key of an earlier version was made of both, and held the first value shown under the second
    const view = draw(modelOf({ env: [{ name: 'API_TOKEN', value: '6tt7pubclu7r' }] }));
    await reveal('API_TOKEN');
    expect(within(rowOf('API_TOKEN')).getByRole('textbox', { name: 'API_TOKEN' })).toHaveTextContent('6tt7pubclu7r');
    view.again(modelOf({ env: [{ name: 'API_TOKEN', value: '1o8jv012k2v7' }] }));
    expect(page()).not.toContain('6tt7pubclu7r');
    expect(page()).not.toContain('1o8jv012k2v7');
    expect(within(rowOf('API_TOKEN')).getByRole('button', { name: 'Reveal API_TOKEN' })).toBeInTheDocument();
  });

  it('stays shown when the record is read again and says the same value: the page is given a Pod again whenever anything of it moves, and that is no change of the value', async () => {
    const view = draw(modelOf({ env: [{ name: 'API_TOKEN', value: SENTINEL }] }));
    await reveal('API_TOKEN');
    view.again(modelOf({ env: [{ name: 'API_TOKEN', value: SENTINEL }, { name: 'REGION', value: 'eu-west-1' }] }));
    expect(within(rowOf('API_TOKEN')).getByRole('textbox', { name: 'API_TOKEN' })).toHaveTextContent(SENTINEL);
  });

  it('is not found by a search for what it says, and is found by its name', () => {
    draw(inline, { filter: { source: null, query: SENTINEL } });
    expect(within(table()).queryAllByRole('row')).toHaveLength(1);
    cleanup();
    draw(inline, { filter: { source: null, query: 'token' } });
    expect(within(table()).getAllByRole('row')).toHaveLength(2);
  });
});

// What an object says of when a key was written is when its manager last changed anything it owns (a label it owns too, another key): the key may have changed at that time, and no more is known. The mark says that it may have.
describe('a value that may have moved after its container started', () => {
  const STARTED = Date.parse('2026-12-09T10:00:00Z');
  const after = Date.parse('2026-12-09T11:00:00Z');
  const before = Date.parse('2026-12-09T09:00:00Z');
  const MAY = 'May have changed after the container started';

  const model = (written: number) => {
    const known: ObjectFacts = { ...facts('app-config'), written: { all: written, keys: new Map() } };
    const objects: ReferencedObjects = { ...objectsOf(undefined), configMaps: { state: 'ready', objects: new Map([['app-config', new Map([['REGION', 'eu']])]]), facts: new Map([['app-config', known]]) } };
    const spec = podSpecOf({ containers: [{ name: 'c', env: [{ name: 'REGION', valueFrom: { configMapKeyRef: { name: 'app-config', key: 'REGION' } } }] }] });
    return envModel({ container: containerNamed(spec, 'c'), spec, pod: undefined, objects, startedAt: STARTED });
  };

  it('has a mark on its row, named for what it says (that it may have changed, not that it did), with the same words in its tip', () => {
    draw(model(after));
    const mark = within(rowOf('REGION')).getByRole('img', { name: MAY });
    expect(mark).toHaveAttribute('data-ov-tip', MAY);
    expect(within(rowOf('REGION')).queryByRole('img', { name: 'Changed after the container started' })).not.toBeInTheDocument();
  });

  it('has none for a value that was written before the container started', () => {
    draw(model(before));
    expect(within(rowOf('REGION')).queryByRole('img', { name: /after the container started/ })).not.toBeInTheDocument();
  });
});

// The table of the environment places its rows by the height of a plain one (24 px) and puts a row that is taller where it is not: the rows of a long list drift as it scrolls (the kit says so in `DataTable.module.css`). The part that covers a value is 24 px high,
// and the padding of its cell (4 px above and below) makes its row 32 px. The kit gives that padding back to a cell whose child is a button, and here the button is in the part, which is in the plugin's wrapper, so the wrapper gives it back: a rule of the plugin's
// stylesheet (the one layer a plugin may style in) written for the attribute the kit gives its part. The glyph that leads a name stands in a line of the code face, which Chromium makes 16.75 px for 16: a row of 24.75 where the table says 24 puts the rows out of place
// by 3 px at each step of the window, so the glyph is a box of its own, as the kit makes its own. jsdom has no layout, so this holds the stylesheet to the markup; the heights are the browser's to check (docs/status/CV2-k8s.md).
describe('a row of the environment is as high as the table says', () => {
  /** The rules of the plugin's stylesheet for these sections: each a selector, written for the elements of this page (the class names of a CSS module are hashed), and what it declares. */
  const rulesOf = (): ReadonlyArray<{ readonly selector: string; readonly declarations: string }> => {
    const css = readFileSync(path.join(import.meta.dirname, 'sections.module.css'), 'utf8').replaceAll(/\/\*[\s\S]*?\*\//gu, '');
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(([, selector = '', declarations = '']) => ({
      selector: selector.trim().replaceAll(/\.([A-Za-z][\w-]*)/gu, (_whole, name: string) => `.${styles[name] ?? name}`),
      declarations,
    }));
  };
  const GIVES_BACK = /margin-block:\s*calc\(\s*-1\s*\*\s*var\(--ov-row-pad\)\s*\)/u;
  const givesBack = (element: Element | null | undefined): boolean => rulesOf().some(({ selector, declarations }) => element?.matches(selector) === true && GIVES_BACK.test(declarations));
  const holdingThePart = (name: string): Element | null | undefined => rowOf(name).querySelector('[data-ov-part="sensitive-value"]')?.parentElement;

  it('has the padding of its cell given back by what holds the part, covered and shown, so that the row is as high as the table says', async () => {
    draw(modelOf({ env: [{ name: 'API_TOKEN', value: SENTINEL }] }));
    expect(holdingThePart('API_TOKEN')).not.toBeNull();
    expect(givesBack(holdingThePart('API_TOKEN'))).toBe(true);
    await reveal('API_TOKEN');
    expect(within(rowOf('API_TOKEN')).getByRole('textbox', { name: 'API_TOKEN' })).toBeInTheDocument();
    expect(givesBack(holdingThePart('API_TOKEN'))).toBe(true);
  });

  it('is the same for a key of a Secret, with its size', () => {
    draw(lab());
    expect(holdingThePart('DB_PASSWORD')).not.toBeNull();
    expect(givesBack(holdingThePart('DB_PASSWORD'))).toBe(true);
  });

  it('gives nothing back for a value that is text: its line is as high as the row already', () => {
    draw(modelOf({ env: [{ name: 'REGION', value: 'eu-west-1' }] }));
    const text = within(rowOf('REGION')).getByText('eu-west-1').closest('[data-ov-prose="data"]');
    expect(text).not.toBeNull();
    expect(givesBack(text)).toBe(false);
  });

  it('has the glyph that leads its name in a box of its own, whose line the face of the name cannot make taller', () => {
    draw(modelOf({ env: [{ name: 'REGION', value: 'eu-west-1' }] }));
    const glyph = rowOf('REGION').querySelector('[data-env] > span:first-child');
    expect(glyph).not.toBeNull();
    expect(rulesOf().some(({ selector, declarations }) => glyph?.matches(selector) === true && /display:\s*flex/u.test(declarations))).toBe(true);
  });
});
