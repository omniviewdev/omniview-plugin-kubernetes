import type { DataTableSort } from '@omniviewdev/kit';

import type { Params } from './facts';

// A value can hold a comma, so it is written as another text before they are joined.
export const chosenIn = (params: Params, id: string) => params[id]?.split(',').map(value => value.replaceAll('%2C', ',').replaceAll('%25', '%')).filter(Boolean) ?? [];

export const conditionOf = (...values: readonly string[]) => values.map(value => value.replaceAll('%', '%25').replaceAll(',', '%2C')).join(',') || undefined;

/** `column` or `column:descending`, as a parameter of the page, so that Back and a restored tab keep it. */
export function sortIn(params: Params): DataTableSort | undefined {
  const [column, direction] = params.sort?.split(':') ?? [];
  return column ? { column, direction: direction === 'descending' ? direction : 'ascending' } : undefined;
}

export const sortParam = ({ column, direction }: DataTableSort) => ({ sort: direction === 'descending' ? `${column}:descending` : column });
