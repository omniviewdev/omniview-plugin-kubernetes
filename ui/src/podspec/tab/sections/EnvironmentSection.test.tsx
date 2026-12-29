import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { toPodDetail } from '../../../pod/data/object';
import { envModel, type EnvFilter, type EnvModel, type ReferencedObjects } from '../../env';
import { podSpecOf } from '../../object';
import { containerNamed, labConfigMapData, labPod, labSecretSizes } from '../../testing';

import { EnvironmentSection } from './EnvironmentSection';
import { layOutTables, renderSection, resolve } from './testing';

// The variables a container runs with, one row for each name: where each is from, what it says, and what it cannot say. The table is a data table of its own; a search field is always there, and a filter for each source where there is more than one. A
// Secret's value is never in the page: the row has the mask and the size. The filter is the caller's, so that a reference in the command line can set it.

layOutTables();

afterEach(cleanup);

const POD = toPodDetail(labPod('showcase'));
const api = containerNamed(POD.spec, 'api');

const LAB: ReferencedObjects = {
  configMaps: { state: 'ready', objects: new Map(['app-config', 'flags', 'app-settings'].map((name) => [name, labConfigMapData(name)])) },
  secrets: { state: 'ready', objects: new Map(['app-db', 'api-tls'].map((name) => [name, labSecretSizes(name)])) },
};
const NONE: ReferencedObjects = { configMaps: { state: 'ready', objects: new Map() }, secrets: { state: 'ready', objects: new Map() } };

const modelOf = (container: Record<string, unknown>, objects: ReferencedObjects = NONE): EnvModel => {
  const spec = podSpecOf({ containers: [{ name: 'c', ...container }] });
  return envModel({ container: containerNamed(spec, 'c'), spec, pod: undefined, objects });
};
const OPEN: EnvFilter = { source: null, query: '' };

type Probe = { readonly onFilter?: (filter: EnvFilter) => void; readonly onVariable?: (name: string) => void; readonly filter?: EnvFilter };

/** The section with its filter held the way a panel holds it. */
function Held({ model, probe = {} }: { readonly model: EnvModel; readonly probe?: Probe }) {
  const [filter, setFilter] = useState<EnvFilter>(probe.filter ?? OPEN);
  return (
    <EnvironmentSection
      model={model}
      resolve={resolve}
      namespace="cv1"
      container="api"
      filter={filter}
      onFilter={(next) => {
        probe.onFilter?.(next);
        setFilter(next);
      }}
      onVariable={probe.onVariable ?? (() => undefined)}
    />
  );
}

const draw = (model: EnvModel, probe?: Probe) => renderSection(<Held model={model} probe={probe} />);
const table = () => screen.getByRole('region', { name: 'Environment variables' });
const rows = () => within(table()).getAllByRole('row').slice(1);
const rowOf = (name: string): HTMLElement => {
  const found = rows().find((row) => row.querySelector(`[data-env="${name}"]`) !== null && row.querySelector(`[data-shadowed]`) === null);
  if (found === undefined) {
    throw new TypeError(`no row ${name}`);
  }

  return found;
};

describe('the room of the columns in a narrow table', () => {
  /** The drawn widths of one row of text and one of a Secret's key, in a table of `width` px. */
  const widthsIn = (width: number): number[] => {
    // jsdom measures no text: eight px a character, in every face.
    const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({ font: '', measureText: (text: string) => ({ width: text.length * 8 }) })) as never);
    const region = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function narrow(this: HTMLElement) { return this.getAttribute('role') === 'region' ? width : 0; });
    draw(modelOf({ env: [{ name: 'MODE', value: 'on' }, { name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'app-db', key: 'password' } } }] }, LAB));
    const widths = Array.from(table().querySelectorAll('col'), (col) => parseFloat(col.style.getPropertyValue('--_width')));
    canvas.mockRestore();
    region.mockRestore();
    return widths;
  };

  it('holds the Reveal, mask and size of a covered value where every other value is short', () => {
    // Reveal 24, a gap of 4, the mask's eight dots, a gap of 8, the size in its smaller face, and the cell's insets of 10.
    expect(widthsIn(420)[1]).toBeGreaterThanOrEqual(24 + 4 + 8 * 8 + 8 + 4 * 6 + 20);
  });

  it('keeps the name of the object a value is from readable, and scrolls sideways rather than cut it away', () => {
    // Twelve characters beside an ellipsis, a start of 24, and the cell's insets of 10.
    expect(widthsIn(300)[2]).toBeGreaterThanOrEqual(12 * 8 + 8 + 24 + 20);
  });
});

describe('the rows of the environment', () => {
  const model = envModel({ container: api, spec: POD.spec, pod: POD, objects: LAB });

  it('are one for each name, sorted by name, and the count of them is in the title', () => {
    draw(model);
    expect(rows().filter((row) => row.querySelector('[data-shadowed]') === null).map((row) => row.querySelector('[data-env]')?.getAttribute('data-env'))).toEqual(model.rows.map((row) => row.name));
    expect(screen.getByRole('heading', { name: 'Environment' }).closest('[data-ov-part="lane"]')?.querySelector('[data-ov-part="count-box"]')).toHaveTextContent(String(model.count));
  });

  it('has a definition that a later one overrides as a row of its own under the one that wins, struck, with the list that overrides it in its tip', () => {
    draw(model, { filter: { source: null, query: 'LOG_LEVEL' } });
    const [winner, shadow] = rows();
    expect(winner).toHaveTextContent('debug');
    expect(shadow?.querySelector('[data-shadowed]')).not.toBeNull();
    expect(shadow).toHaveTextContent('info');
    expect(shadow?.querySelector('[data-ov-tip="Overridden by env"]')).not.toBeNull();
    // A screen reader reads two rows of one name, and says which of them is the one that is overridden.
    expect(within(shadow as HTMLElement).getByText('Overridden by env')).toBeInTheDocument();
    expect(within(winner as HTMLElement).queryByText(/Overridden/)).not.toBeInTheDocument();
  });

  it('is from the object a variable is read from, as a link to it with the key, and says nothing for an inline value', () => {
    draw(model);
    expect(within(rowOf('REGION')).getByRole('link', { name: /app-config/ })).toHaveAttribute('href', '#/configmap?namespace=cv1&name=app-config');
    expect(rowOf('REGION')).toHaveTextContent('REGION');
    expect(within(rowOf('LOG_LEVEL')).queryByRole('link')).not.toBeInTheDocument();
  });

  it('say a field of the Pod and a resource of the container as they resolve, and the path they are from', () => {
    draw(model);
    expect(rowOf('POD_NAME')).toHaveTextContent('showcase');
    expect(rowOf('POD_NAME')).toHaveTextContent('metadata.name');
    expect(rowOf('GOMAXPROCS')).toHaveTextContent('limits.cpu');
  });
});

describe('a reference to another variable', () => {
  it('says what the variable comes to, in place of the reference, as the button that shows that variable alone', () => {
    const onVariable = vi.fn();
    draw(modelOf({ env: [{ name: 'HOST', value: 'db' }, { name: 'URL', value: 'http://$(HOST):80/' }] }), { onVariable });
    const url = rowOf('URL');
    expect(url).toHaveTextContent('http://db:80/');
    expect(url).not.toHaveTextContent('$(HOST)');
    fireEvent.click(within(url).getByRole('button', { name: /HOST/ }));
    expect(onVariable).toHaveBeenCalledWith('HOST');
  });

  it('says what a field of the Pod comes to, through the variable that holds it', () => {
    draw(envModel({ container: api, spec: POD.spec, pod: POD, objects: LAB }), { filter: { source: null, query: 'POD_IP' } });
    expect(rowOf('POD_IP')).toHaveTextContent(/\d+\.\d+\.\d+\.\d+/);
  });

  it('is the variable\'s name where what it comes to is not known (a Secret\'s key, which is not in the page), and still the button that shows it', () => {
    draw(modelOf({ env: [{ name: 'DB_USER', valueFrom: { secretKeyRef: { name: 'app-db', key: 'username' } } }, { name: 'URL', value: 'postgres://$(DB_USER)@db' }] }, LAB));
    const url = rowOf('URL');
    expect(url).toHaveTextContent('postgres://⟨DB_USER⟩@db');
    expect(within(url).getByRole('button', { name: 'DB_USER' })).toBeInTheDocument();
  });
});

describe('a field that only a Pod answers, in the template of a workload', () => {
  it('has no value of its own, in a muted dash that says it is each Pod\'s, and the path in the column it is from', () => {
    draw(modelOf({ env: [{ name: 'POD_IP', valueFrom: { fieldRef: { fieldPath: 'status.podIP' } } }] }));
    const [, value, from] = within(rowOf('POD_IP')).getAllByRole('cell');
    expect(within(value as HTMLElement).getByRole('img', { name: /Per Pod/ })).toBeInTheDocument();
    expect(value).not.toHaveTextContent('status.podIP');
    expect(from).toHaveTextContent('status.podIP');
  });
});

describe('a Secret in the environment', () => {
  it('is the mask and the size of the value, and the value is nowhere in the page', () => {
    const { container } = draw(envModel({ container: api, spec: POD.spec, pod: POD, objects: LAB }));
    expect(rowOf('DB_USER')).toHaveTextContent('••••••••');
    expect(rowOf('DB_USER')).toHaveTextContent('18 B');
    expect(rowOf('DB_PASSWORD')).toHaveTextContent('22 B');
    expect(container.innerHTML).not.toContain('sentinel');
  });

  it('is not found by a query for what its value might be: the mask says nothing a query could find', () => {
    draw(envModel({ container: api, spec: POD.spec, pod: POD, objects: LAB }), { filter: { source: null, query: '••••' } });
    expect(screen.queryAllByRole('row')).toHaveLength(1);
  });
});

describe('a value that is not there', () => {
  const REFS = {
    env: [
      { name: 'REQUIRED_KEY', valueFrom: { configMapKeyRef: { name: 'cm', key: 'missing' } } },
      { name: 'OPTIONAL_KEY', valueFrom: { configMapKeyRef: { name: 'cm', key: 'missing', optional: true } } },
      { name: 'NO_OBJECT', valueFrom: { secretKeyRef: { name: 'gone', key: 'k' } } },
    ],
  };
  const READ: ReferencedObjects = { configMaps: { state: 'ready', objects: new Map([['cm', new Map([['present', '1']])]]) }, secrets: { state: 'ready', objects: new Map() } };

  it('is an error that names what is missing in its tip where the container cannot start without it, and a muted dash where the spec says it may be absent', () => {
    draw(modelOf(REFS, READ));
    expect(within(rowOf('REQUIRED_KEY')).getByRole('img', { name: 'ConfigMap cm has no key missing' })).toBeInTheDocument();
    expect(within(rowOf('NO_OBJECT')).getByRole('img', { name: 'Secret gone not found' })).toBeInTheDocument();
    expect(within(rowOf('OPTIONAL_KEY')).getByRole('img', { name: /Optional/ })).toBeInTheDocument();
    expect(within(rowOf('OPTIONAL_KEY')).queryByText('Optional')).not.toBeInTheDocument();
  });

  it('is a lock that says what the person may not read, and the key names still come from the spec', () => {
    draw(modelOf({ env: [{ name: 'PASSWORD', valueFrom: { secretKeyRef: { name: 'app-db', key: 'password' } } }] }, { configMaps: READ.configMaps, secrets: { state: 'denied' } }));
    expect(within(rowOf('PASSWORD')).getByRole('img', { name: 'No access to Secret app-db' })).toBeInTheDocument();
  });

  it('is a placeholder while the object is read, and never a zero or an empty value', () => {
    draw(modelOf({ env: [{ name: 'X', valueFrom: { configMapKeyRef: { name: 'cm', key: 'k' } } }] }, { configMaps: { state: 'loading' }, secrets: NONE.secrets }));
    expect(within(rowOf('X')).getByRole('img', { name: 'Loading' })).toBeInTheDocument();
  });
});

describe('a reference to another variable', () => {
  const model = modelOf({ env: [{ name: 'DB_USER', value: 'app' }, { name: 'URL', value: 'postgres://$(DB_USER)@$(LATER)/shop' }, { name: 'LATER', value: 'x' }] });

  it('is a button named for the variable and for what it holds when it is defined before the value, which asks for it', () => {
    const onVariable = vi.fn();
    draw(model, { onVariable });
    fireEvent.click(within(rowOf('URL')).getByRole('button', { name: 'DB_USER: app' }));
    expect(onVariable).toHaveBeenCalledWith('DB_USER');
  });

  it('is the text it is when the variable is defined after the value, which the platform leaves as written', () => {
    draw(model);
    expect(within(rowOf('URL')).getByText('$(LATER)')).toBeInTheDocument();
    expect(within(rowOf('URL')).queryByRole('button', { name: 'LATER' })).not.toBeInTheDocument();
  });
});

describe('a reference to a variable that the platform sets', () => {
  it('is the text it is, with no button and without the mark of a name that is not defined: the kubelet reads it, and the page cannot', () => {
    draw(modelOf({ env: [{ name: 'URL', value: 'http://$(KUBERNETES_SERVICE_HOST):$(KUBERNETES_SERVICE_PORT)/$(NOWHERE)' }] }));
    const row = rowOf('URL');
    expect(row).toHaveTextContent('http://$(KUBERNETES_SERVICE_HOST):$(KUBERNETES_SERVICE_PORT)/$(NOWHERE)');
    expect(within(row).queryByRole('button')).not.toBeInTheDocument();
    expect(row.querySelectorAll('[data-ov-tip="Not yet defined"]')).toHaveLength(1);
    expect(within(row).getByText('$(NOWHERE)')).toHaveAttribute('data-ov-tip', 'Not yet defined');
  });
});

describe('a value of several lines', () => {
  const settings = () => envModel({ container: api, spec: POD.spec, pod: POD, objects: LAB });

  it('is its first line, with the number of lines on a button that is named for the variable', () => {
    draw(settings());
    const row = rowOf('SETTINGS');
    const more = within(row).getByRole('button', { name: 'SETTINGS' });
    expect(more).toHaveTextContent('↵ 7');
    expect(more).toHaveAccessibleDescription('7 lines');
  });

  it('opens the rest of the value in a panel that a keyboard reaches, which is a stop of the Tab order and not a tip', () => {
    draw(settings());
    fireEvent.click(within(rowOf('SETTINGS')).getByRole('button', { name: 'SETTINGS' }));
    const panel = screen.getByRole('dialog', { name: 'SETTINGS' });
    expect(panel.textContent?.split('\n').slice(0, 2)).toEqual(['server:', '  port: 8080']);
  });

  it('holds a text that is bounded: a value of many lines is not drawn whole', () => {
    draw(modelOf({ env: [{ name: 'BIG', value: `${'x'.repeat(1500)}\n${'y'.repeat(1500)}` }] }));
    fireEvent.click(within(rowOf('BIG')).getByRole('button', { name: 'BIG' }));
    expect(screen.getByRole('dialog', { name: 'BIG' }).textContent).toHaveLength(2000);
  });
});

describe('the filter', () => {
  const model = envModel({ container: api, spec: POD.spec, pod: POD, objects: LAB });

  it('has a search field that narrows the rows by their names and by the values drawn, and says how many it found', () => {
    const onFilter = vi.fn();
    draw(model, { onFilter });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'eu-west' } });
    expect(onFilter).toHaveBeenLastCalledWith({ source: null, query: 'eu-west' });
    expect(rows().map((row) => row.querySelector('[data-env]')?.getAttribute('data-env'))).toEqual(['REGION']);
  });

  const select = () => screen.getByRole<HTMLSelectElement>('combobox', { name: 'Source' });
  const words = () => [...select().options].map((option) => option.text);

  it('is on the heading line of the section, in the lane with its title and its count: the search field and one choice of source, and no strip of chips above the table', () => {
    draw(model);
    const lane = screen.getByRole('heading', { name: 'Environment' }).closest('[data-ov-part="lane"]') as HTMLElement;
    expect(within(lane).getByRole('searchbox', { name: 'Search variables' })).toBeInTheDocument();
    expect(within(lane).getByRole('combobox', { name: 'Source' })).toBeInTheDocument();
    expect(lane.querySelector('[data-ov-part="count-box"]')).toHaveTextContent(String(model.count));
    expect(screen.queryByRole('group', { name: 'Source' })).not.toBeInTheDocument();
  });

  it('offers each source where there is more than one, with how many rows each has, and all of them first', () => {
    draw(model);
    expect(words()[0]).toBe(`All sources (${String(model.count)})`);
    const source = model.sources[0]!;
    expect(words()).toContain(`${source.label} (${String(source.count)})`);
  });

  it('narrows the rows to the source that is chosen, and shows all again for all sources', () => {
    draw(model);
    const source = model.sources.find((candidate) => candidate.label === 'app-db')!;
    fireEvent.change(select(), { target: { value: source.id } });
    expect(rows().map((row) => row.querySelector('[data-env]')?.getAttribute('data-env'))).toEqual(['DB_PASSWORD', 'DB_USER']);
    fireEvent.change(select(), { target: { value: '' } });
    expect(rows().length).toBeGreaterThan(2);
  });

  it('has no filter for the sources where there is one, and the search field still', () => {
    draw(modelOf({ env: [{ name: 'A', value: '1' }] }));
    expect(screen.queryByRole('combobox', { name: 'Source' })).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toBeInTheDocument();
  });

  it('has the one variable a reference was pressed for, and not those whose names or values hold its name; typing gives the query back to the person', () => {
    const onFilter = vi.fn();
    draw(model, { onFilter, filter: { source: null, query: 'DB_USER', name: 'DB_USER' } });
    expect(rows().map((row) => row.querySelector('[data-env]')?.getAttribute('data-env'))).toEqual(['DB_USER']);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'DB_USERS' } });
    expect(onFilter.mock.lastCall?.[0]).toStrictEqual({ source: null, query: 'DB_USERS' });
  });

  it('keeps in the rows of a source the rows it gave a definition that was overridden: the ConfigMap of three variables shows three, and says three', () => {
    draw(model);
    const configured = model.sources.find((source) => source.label === 'app-config')!;
    expect(words()).toContain('app-config (3)');
    fireEvent.change(select(), { target: { value: configured.id } });
    const winners = rows().filter((row) => row.querySelector('[data-shadowed]') === null);
    expect(winners.map((row) => row.querySelector('[data-env]')?.getAttribute('data-env'))).toEqual(['DATABASE_URL', 'LOG_LEVEL', 'REGION']);
  });
});

describe('a container with no variable', () => {
  it('is not there', () => {
    const { container } = draw(modelOf({}));
    expect(container).toBeEmptyDOMElement();
  });
});

describe('a container whose variables all come from objects that are not there, may not be read, or are being read', () => {
  const only = (kind: 'configMapRef' | 'secretRef', optional?: boolean) => ({ envFrom: [{ [kind]: { name: 'wanted', ...(optional === undefined ? {} : { optional }) } }] });
  const chipOf = () => screen.getByText('wanted').closest('[data-ov-shape="static"]');

  it('has the section, with the object that is not there as a chip of the state it is in and no row: the reason the container does not start is on the page', () => {
    draw(modelOf(only('configMapRef')));
    expect(screen.getByRole('heading', { name: 'Environment' })).toBeInTheDocument();
    expect(chipOf()).toHaveAttribute('data-ov-tone', 'error');
    expect(chipOf()).toHaveAttribute('data-ov-tip', 'ConfigMap wanted not found');
    expect(chipOf()?.querySelector('[data-ov-glyph="triangle-alert"]')).not.toBeNull();
    expect(rows()).toHaveLength(0);
  });

  it('has the object that the person may not read as a chip of the warning it is, and the section does not move when it can be', () => {
    draw(modelOf(only('secretRef'), { configMaps: NONE.configMaps, secrets: { state: 'denied' } }));
    expect(chipOf()).toHaveAttribute('data-ov-tone', 'warning');
    expect(chipOf()).toHaveAttribute('data-ov-tip', 'Secret wanted not read');
  });

  it('is there while the keys are being read, so that what is under it does not move when they arrive', () => {
    draw(modelOf(only('configMapRef'), { configMaps: { state: 'loading' }, secrets: NONE.secrets }));
    expect(screen.getByRole('heading', { name: 'Environment' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Environment variables' })).toBeInTheDocument();
  });

  it('is nothing to say of an object the container may do without: no section, no chip of a state', () => {
    const { container } = draw(modelOf(only('configMapRef', true)));
    expect(container).toBeEmptyDOMElement();
  });

  it('is not there for a container that reads no object and defines no variable', () => {
    const { container } = draw(modelOf({}));
    expect(container).toBeEmptyDOMElement();
  });
});
