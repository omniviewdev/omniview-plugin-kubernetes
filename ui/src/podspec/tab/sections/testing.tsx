import { readFileSync } from 'node:fs';

import { LinkProvider, type LinkHandler } from '@omniviewdev/kit';
import { act, render, within, type RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import { vi } from 'vitest';

import { detailTarget } from '../../../kinds';
import { toPodDetail } from '../../../pod/data/object';
import type { ContainerSpec, PodSpecDetail } from '../../object';
import { podSpecOf } from '../../object';
import type { PaneAction } from '../actions';

// Test support only: the sections as a person meets one, drawn through the kit's own parts, on the plugin's one answer for where a link goes. A spec is given as a Pod of its own: what a test says of one thing, and nothing else.

export const resolve = detailTarget;

export const handler: LinkHandler = { hrefOf: ({ page, params }) => `#/${page}?${new URLSearchParams(params).toString()}`, onOpen: vi.fn() };

/** jsdom lays nothing out and draws nothing: a table's scroll region is given the size a window would give it, so that the rows the table draws are the rows in view, and a canvas has no context to measure a text with (the kit measures with one, and goes without when it has none). The one module of the helpers of the tests of the tab, which `../testing` re-exports. */
export function layOutTables(): void {
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, value: () => null });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: function get(this: HTMLElement) { return this.getAttribute('role') === 'region' ? 600 : 0; } });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: function get(this: HTMLElement) { return this.getAttribute('role') === 'region' ? 900 : 0; } });
}

export const renderSection = (element: ReactElement): RenderResult => render(<LinkProvider handler={handler}>{element}</LinkProvider>);

/** A spec with the containers a test says, each named by its position (`c0`, `c1`). */
export const specOf = (containers: ReadonlyArray<Record<string, unknown>>, rest: Record<string, unknown> = {}): PodSpecDetail =>
  podSpecOf({ containers: containers.map((container, index) => ({ name: `c${String(index)}`, ...container })), ...rest });

/** The first container of a spec of one. */
export const containerOf = (container: Record<string, unknown>, rest: Record<string, unknown> = {}): { readonly spec: PodSpecDetail; readonly container: ContainerSpec } => {
  const spec = specOf([container], rest);
  return { spec, container: spec.containers?.[0] as ContainerSpec };
};

/** A Pod of a spec and a status, as the page reads it. */
export const podOf = (spec: Record<string, unknown>, status: Record<string, unknown> = {}, metadata: Record<string, unknown> = {}) => toPodDetail({ metadata: { name: 'probe', namespace: 'cv1', ...metadata }, spec, status });

export const action = (over: Partial<PaneAction> = {}): PaneAction => ({ onSelect: vi.fn(), ...over });

/** The table of a matrix, by its name (the kit draws a region and a table of the one name). */
export const matrixOf = (name: string): HTMLElement => within(document.body).getByRole('table', { name });

/** The cell where a row of a matrix meets a column of it, by the names of both: its cells are the columns after the corner, left to right. */
export function matrixCell(table: HTMLElement, row: string, column: string): HTMLElement {
  const columns = within(table).getAllByRole('columnheader').slice(1).map((head) => head.textContent);
  const header = within(table).getAllByRole('rowheader').find((candidate) => candidate.textContent === row);
  const line = header?.closest('tr');
  const cell = line === null || line === undefined ? undefined : within(line).getAllByRole('cell')[columns.indexOf(column)];
  if (cell === undefined) {
    throw new TypeError(`no cell of ${row} and ${column}`);
  }

  return cell;
}

/** Lets seconds pass as they do: a second at a time, and the page draws between two of them, since a clock arms its next reading only after the page has drawn the last. Fake timers must be on. */
export function pass(seconds: number): void {
  for (let at = 0; at < seconds; at += 1) {
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
  }
}

/** The rules of a stylesheet of the plugin: each a selector, written for the elements of a page (the class names of a CSS module are hashed, so each is said by the names the module gives), and what it declares. The stylesheet is the one layer a plugin may style the kit in, and a test holds it to the kit's markup. */
export const rulesOf = (file: string, names: Readonly<Record<string, string>>): ReadonlyArray<{ readonly selector: string; readonly declarations: string }> => {
  const css = readFileSync(file, 'utf8').replaceAll(/\/\*[\s\S]*?\*\//gu, '');
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(([, selector = '', declarations = '']) => ({
    selector: selector.trim().replaceAll(/\.([A-Za-z][\w-]*)/gu, (_whole, name: string) => `.${names[name] ?? name}`),
    declarations,
  }));
};
