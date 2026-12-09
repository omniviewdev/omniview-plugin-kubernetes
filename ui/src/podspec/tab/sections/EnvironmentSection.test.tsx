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

describe('the rows of the environment', () => {
  const model = envModel({ container: api, spec: POD.spec, pod: POD, objects: LAB });

  it('are one for each name, sorted by name, and the count of them is in the title', () => {
    draw(model);
    expect(rows().filter((row) => row.querySelector('[data-shadowed]') === null).map((row) => row.querySelector('[data-env]')?.getAttribute('data-env'))).toEqual(model.rows.map((row) => row.name));
    expect(screen.getByRole('heading', { name: 'Environment' }).closest('[data-ov-part="section-card"]')).toHaveTextContent(String(model.count));
  });

  it('has a definition that a later one overrides as a row of its own under the one that wins, struck, with the list that overrides it in its tip', () => {
    draw(model, { filter: { source: null, query: 'LOG_LEVEL' } });
    const [winner, shadow] = rows();
    expect(winner).toHaveTextContent('debug');
    expect(shadow?.querySelector('[data-shadowed]')).not.toBeNull();
    expect(shadow).toHaveTextContent('info');
    expect(shadow?.querySelector('[data-ov-tip="Overridden by env"]')).not.toBeNull();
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

  it('is a button named for the variable when it is defined before the value, which asks for it', () => {
    const onVariable = vi.fn();
    draw(model, { onVariable });
    fireEvent.click(within(rowOf('URL')).getByRole('button', { name: 'DB_USER' }));
    expect(onVariable).toHaveBeenCalledWith('DB_USER');
  });

  it('is the text it is when the variable is defined after the value, which the platform leaves as written', () => {
    draw(model);
    expect(within(rowOf('URL')).getByText('$(LATER)')).toBeInTheDocument();
    expect(within(rowOf('URL')).queryByRole('button', { name: 'LATER' })).not.toBeInTheDocument();
  });
});

describe('a value of several lines', () => {
  it('is its first line, with the number of lines in a badge and the whole text in its tip', () => {
    draw(envModel({ container: api, spec: POD.spec, pod: POD, objects: LAB }));
    const row = rowOf('SETTINGS');
    expect(row).toHaveTextContent('↵ 7');
    const whole = row.querySelector('[data-ov-tip]')?.getAttribute('data-ov-tip') ?? '';
    expect(whole.split('\n').slice(0, 2)).toEqual(['server:', '  port: 8080']);
    expect(row.querySelector('[data-ov-tip]')?.textContent).toBe('↵ 7');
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

  it('has a filter for each source where there is more than one, with how many rows each has, and All', () => {
    draw(model);
    const strip = within(screen.getByRole('group', { name: 'Source' }));
    expect(strip.getByRole('button', { name: /^All/ })).toHaveTextContent(String(model.count));
    const source = model.sources[0]!;
    expect(strip.getByRole('button', { name: new RegExp(source.label) })).toHaveTextContent(String(source.count));
  });

  it('narrows the rows to a source when its filter is chosen, and back when All is', () => {
    draw(model);
    const strip = within(screen.getByRole('group', { name: 'Source' }));
    fireEvent.click(strip.getByRole('button', { name: /^app-db/ }));
    expect(rows().map((row) => row.querySelector('[data-env]')?.getAttribute('data-env'))).toEqual(['DB_PASSWORD', 'DB_USER']);
    fireEvent.click(strip.getByRole('button', { name: /^All/ }));
    expect(rows().length).toBeGreaterThan(2);
  });

  it('has no filter for the sources where there is one, and the search field still', () => {
    draw(modelOf({ env: [{ name: 'A', value: '1' }] }));
    expect(screen.queryByRole('group', { name: 'Source' })).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toBeInTheDocument();
  });
});

describe('a container with no variable', () => {
  it('is not there', () => {
    const { container } = draw(modelOf({}));
    expect(container).toBeEmptyDOMElement();
  });
});
