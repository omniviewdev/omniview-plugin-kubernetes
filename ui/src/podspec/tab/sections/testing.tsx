import { LinkProvider, type LinkHandler } from '@omniviewdev/kit';
import { render, type RenderResult } from '@testing-library/react';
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
