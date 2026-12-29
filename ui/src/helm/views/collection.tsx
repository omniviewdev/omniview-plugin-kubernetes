import { DataView, FilterList, ListFilterInspector, SearchField, type DataTableColumn, type DataTableLayout, type DataTableProps, type DataViewState, type FilterListItem, type LinkTarget, useTheme } from '@omniviewdev/kit';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type PointerEvent, type ReactNode } from 'react';

import { chosenIn, conditionOf, sortIn, sortParam } from './conditions';
import type { Params } from './facts';
import { countWord, type Grasp } from '../grasp';
import styles from './views.module.css';
import { amount } from './words';

/** One field that a list can be narrowed by. Its values stand in the parameters of the page under `id`, so a condition is a link like any other. */
export type Facet<T> = {
  readonly id: string; readonly label: string; /** More than one where a value is a part of another: a row is counted for each of its values. */ readonly read: (row: T) => string | readonly string[] | undefined; readonly aliases?: readonly string[];
  /** Values to offer although no row has them now, and values that cannot be chosen. */
  readonly known?: readonly string[] | undefined; readonly more?: readonly FilterListItem[] | undefined;
};

const valuesOf = <T,>({ read }: Facet<T>, row: T): readonly string[] => { const value = read(row) ?? 'None'; return typeof value === 'string' ? [value] : value; };

type Holding<T> = {
  /** What the rows are of. Rows of another scope never hold their place in this one. */
  readonly scope: string;
  /** The row of something that went away, so that nothing moves up under the pointer. Absent where that cannot be known. */
  readonly gone?: ((row: T) => T) | undefined;
};
const menuIsOpen = () => document.querySelector('[role="menu"]') !== null;
/** Whether a person is at the rows: with the pointer, with the keyboard, or in a menu that one of them opened. */
function useAtRows() {
  const [over, setOver] = useState(false), [focused, setFocused] = useState(false), [menu, setMenu] = useState(false);
  useEffect(() => {
    if (!menu) return;
    // A menu stands outside the table, so its end is not an event of the rows.
    const observer = new MutationObserver(() => { if (!menuIsOpen()) setMenu(false); });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => { observer.disconnect(); };
  }, [menu]);
  const inRows = (target: EventTarget | null) => target instanceof Element && target.closest('tbody') !== null;
  const left = () => { if (menuIsOpen()) setMenu(true); };
  return {
    held: over || focused || menu,
    watch: {
      onPointerOver: ({ target }: PointerEvent) => { setOver(inRows(target)); },
      onPointerLeave: () => { left(); setOver(false); },
      onFocus: ({ target }: FocusEvent) => { setFocused(inRows(target)); },
      onBlur: ({ relatedTarget }: FocusEvent) => { if (!inRows(relatedTarget)) { left(); setFocused(false); } },
    },
  };
}
/**
 * Live rows, still while a person is at them: a row that changes stays where it is, a new one waits at the end, and one that went away
 * keeps its place. The order of the moment comes back when the person leaves the rows.
 */
function useSteady<T>(rows: readonly T[], columns: readonly DataTableColumn<T>[], keyOf: (row: T) => string, holding: Holding<T> | undefined) {
  const { held: at, watch } = useAtRows();
  const [held, setHeld] = useState<{ readonly rows: readonly T[]; readonly scope: string }>();
  const wanted = at && holding !== undefined && rows.length > 0;
  if (wanted ? held?.scope !== holding.scope : held) setHeld(wanted ? { rows, scope: holding.scope } : undefined);
  const gone = holding?.gone;
  const before = wanted && held?.scope === holding.scope && held.rows !== rows ? held.rows : undefined;
  const steady = useMemo(() => {
    if (!before) return undefined;
    const was = new Map(before.map(row => [keyOf(row), row] as const)), now = new Map(rows.map(row => [keyOf(row), row] as const));
    const kept = before.flatMap(row => { const same = now.get(keyOf(row)) ?? gone?.(row); return same === undefined ? [] : [same]; });
    const added = rows.filter(row => !was.has(keyOf(row)));
    return {
      rows: [...kept, ...added], added: added.length, was: (row: T) => was.get(keyOf(row)) ?? row,
      // The table puts a row without a key last, in either direction.
      columns: columns.map((column): DataTableColumn<T> => { const { sortKey } = column; return sortKey ? { ...column, sortKey: row => { const same = was.get(keyOf(row)); return same === undefined ? undefined : sortKey(same); } } : column; }),
    };
  }, [before, rows, columns, keyOf, gone]);
  return { rows: steady?.rows ?? rows, columns: steady?.columns ?? columns, was: steady?.was, word: steady && (steady.added > 0 ? `${amount(steady.added)} new` : ''), watch };
}

/** The columns a person chose, where the owner of the page can keep them. */
export type ColumnChoice = { readonly value: DataTableLayout | undefined; readonly onChange: (next: DataTableLayout) => void; /** Why a choice cannot be kept now. */ readonly fixed?: string | undefined };

type CollectionProps<T> = {
  readonly label: string; readonly noun: string; readonly plural: string; readonly searchLabel: string;
  readonly params: Params; readonly setParams: (next: Params) => void;
  readonly rows: readonly T[]; readonly facets: readonly Facet<T>[]; readonly pinned: readonly string[]; readonly text: (row: T) => string;
  readonly table: Omit<DataTableProps<T>, 'label' | 'rows' | 'sort' | 'onSortChange'>;
  /** Makes the lines of the table from the rows that match, such as one line for a group of them. The counts stay those of the rows. */
  readonly arrange?: ((rows: readonly T[]) => readonly T[]) | undefined;
  /** What the table draws one line of, where that is not a row. The footer counts these, and says how many rows they are. */
  readonly lines?: { readonly noun: string; readonly plural: string; readonly count: (rows: readonly T[]) => number } | undefined;
  /** Columns that give way while a panel is open and there is no room for them, the first one first. */
  readonly yields: readonly string[];
  /** The columns as they are while one of them, `without`, gave way: another says then what it said. */
  readonly instead?: { readonly without: string; readonly columns: readonly DataTableColumn<T>[] } | undefined;
  readonly end?: ReactNode; readonly status: string;
  /** What the body says while there are no rows at all. */
  readonly empty?: DataViewState | undefined;
  /** False while more rows may exist than were read: the footer then says how many are loaded, not how many there are. */
  readonly complete: boolean;
  /** How much is known of the rows. The footer says none only where all is known; else it says why there is no number. */
  readonly grasp?: Grasp | undefined;
  /** The rows are live. */
  readonly holding?: Holding<T> | undefined;
  /** What the panel beside the rows shows. The filters take the same place, one at a time. */
  readonly panel?: { readonly label: string; readonly content: ReactNode; readonly close: () => void } | undefined;
};

/** A list, its conditions and one docked panel. The rows stay in sight beside the filters and beside the thing that is inspected. It fills the box it is given. */
export function Collection<T>({ label, noun, plural, searchLabel, params, setParams, rows: live, facets, pinned: defaults, text, table, arrange, lines, yields, instead, end, status, empty, complete, grasp = 'known', holding, panel }: CollectionProps<T>) {
  const [filtering, setFiltering] = useState(false), filterOpen = filtering && !panel, beside = filterOpen || panel !== undefined, [frame, width] = useWidth();
  const gone = beside ? givingWay(table.columns, yields, table.layout, width) : [];
  const { rows, columns, was, word, watch } = useSteady(live, instead && gone.includes(instead.without) ? instead.columns : table.columns, table.getRowKey, holding);
  const [pinned, setPinned] = useState(defaults);
  const [dock, setDock] = useState<HTMLElement | null>(null);
  const region = useRef<HTMLElement>(null);
  const search = params.q ?? '';
  const needle = search.trim().toLowerCase();
  const matches = (row: T, except?: string) => text(row).toLowerCase().includes(needle)
    && facets.every(facet => { const { id } = facet; if (id === except || !params[id]) return true; const chosen = chosenIn(params, id); return valuesOf(facet, row).some(value => chosen.includes(value)); });
  // While the rows are held a condition asks them as they were, so that no row leaves from under a person. The numbers are of now.
  const shown = rows.filter(row => matches(was?.(row) ?? row));
  const counted = was ? live.filter(row => matches(row)).length : shown.length;
  const clear = () => { setParams({ q: undefined, ...Object.fromEntries(facets.map(({ id }) => [id, undefined])) }); };
  const inspecting = panel !== undefined;
  const none = grasp !== 'known' && live.length === 0;
  useEffect(() => {
    if (!inspecting) return;
    const opener = document.activeElement;
    const place = region.current;
    place?.focus({ preventScroll: true });
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true }); };
  }, [inspecting]);
  const close = panel?.close;
  useEffect(() => {
    const place = region.current;
    if (!close || !place) return;
    const leave = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); close(); } };
    place.addEventListener('keydown', leave);
    return () => { place.removeEventListener('keydown', leave); };
  }, [close]);
  return <div className={styles.docked}>
    <div ref={frame} className={styles.list} {...watch}>
      <DataView label={label} toolbarLayout="compact" toolbar={
        <ListFilterInspector label={`Filter ${plural}`} container={dock} open={filterOpen} onOpen={() => { panel?.close(); setFiltering(true); }} onClose={() => { setFiltering(false); }}
          search={<SearchField label={searchLabel} placeholder={`Search ${plural}`} value={search} onValueChange={q => { setParams({ q: q || undefined }); }} />}
          fields={facets.map(({ id, label, aliases }) => ({ id, label, ...(aliases ? { aliases } : {}),
            ...(params[id] ? { readSelection: () => ({ rules: [{ op: 'anyOf' as const, values: chosenIn(params, id).map(label => ({ label })) }] }) } : {}) }))}
          pinned={pinned} onPinnedChange={setPinned} onRemoveField={id => { setParams({ [id]: undefined }); }} onClear={clear}
          renderEditor={key => {
            const facet = facets.find(item => item.id === key)!, { id, label, known = [], more = [] } = facet;
            const selected = chosenIn(params, id);
            const counts = new Map<string, number>([...known, ...selected].map(value => [value, 0]));
            for (const row of live) for (const value of valuesOf(facet, row)) counts.set(value, (counts.get(value) ?? 0) + Number(matches(row, id)));
            return <FilterList label={label} onChange={(_, value, checked) => { setParams({ [id]: conditionOf(...(checked ? [...selected, value] : selected.filter(item => item !== value))) }); }}
              groups={[{ id, label: 'Is any of', items: [...Array.from(counts, ([value, count]) => ({ id: value, label: value, count, checked: selected.includes(value) })), ...more] }]} />;
          }}
          summary={counted === live.length ? undefined : `${amount(counted)} of ${amount(live.length)} ${plural}`} end={end} />
      } table={{ ...table, columns, rows: arrange ? arrange(shown) : shown, sort: sortIn(params), onSortChange: sort => { setParams(sortParam(sort)); },
        ...(beside ? { layout: without(table.columns, gone, table.layout), onLayoutChange: undefined } : {}) }}
        state={shown.length ? undefined : rows.length === 0 && empty ? empty : { kind: 'empty', title: `No matching ${plural}`, action: { label: 'Clear filters', onSelect: clear } }}
        // Nobody counted anything where nothing was read.
        hideFooter={!complete && live.length === 0 && empty?.kind !== 'loading'}
        footer={lines ? { shown: lines.count(shown), total: { kind: 'exact', value: lines.count(live) }, noun: lines.noun, plural: lines.plural, withoutCount: none, status: { text: [!none && `${amount(counted)} ${counted === 1 ? noun : plural}${complete ? '' : ' loaded'}`, word, status].filter(Boolean).join(' · ') } }
          : { shown: counted, total: complete ? { kind: 'exact', value: live.length } : { kind: 'unknown', loaded: live.length }, noun, plural, withoutCount: none, status: { text: [none && countWord(grasp, 0, noun, plural), word, status].filter(Boolean).join(' · ') } }} />
    </div>
    {panel && <aside ref={region} tabIndex={-1} aria-label={panel.label} className={styles.panel}>{panel.content}</aside>}
    <aside ref={setDock} aria-label="Filters" className={styles.panel} hidden={!filterOpen} />
  </div>;
}

/** What of a list needs a look, as facts of the page's header: each count leads to the condition it counts. The footer has the total; with nothing to look at there is no fact. */
export const attentionFacts = (items: readonly { readonly count: number; readonly label: string; readonly to: LinkTarget }[]) =>
  items.filter(item => item.count > 0).map(({ count, label, to }) => ({ id: label, text: `${amount(count)} ${label}`, to }));

/** How much larger than at 100 % text is drawn (Settings, Appearance). */
export const useTextScale = () => Number(useTheme().textSize) / 100;

/** The width of the list, once it is drawn. */
export function useWidth() {
  const frame = useRef<HTMLDivElement>(null), [width, setWidth] = useState<number>();
  useLayoutEffect(() => {
    const place = frame.current;
    if (!place) return;
    const measure = () => { setWidth(place.clientWidth); }, seen = new ResizeObserver(measure);
    measure();
    seen.observe(place);
    return () => { seen.disconnect(); };
  }, []);
  return [frame, width] as const;
}
type Sized = { readonly id: string; readonly width: number; readonly defaultHidden?: true | undefined };
export const isDrawn = ({ id, defaultHidden }: Pick<Sized, 'id' | 'defaultHidden'>, layout: DataTableLayout | undefined) => !layout?.hidden?.includes(id) && (!defaultHidden || layout?.order?.includes(id) === true);
/** What these columns take, those of them that are drawn and as wide as a person made them. */
export const takenBy = (columns: readonly Sized[], layout: DataTableLayout | undefined) => columns.reduce((sum, column) => sum + (isDrawn(column, layout) ? layout?.widths?.[column.id] ?? column.width : 0), 0);
const NAME = 150, TEXT = 120;
/** Which columns have to go before the others have room. */
export function givingWay<T>(columns: readonly DataTableColumn<T>[], yields: readonly string[], layout: DataTableLayout | undefined, width: number | undefined): readonly string[] {
  if (width === undefined) return yields;
  const drawn = columns.filter(column => isDrawn(column, layout));
  let need = drawn.reduce((sum, column) => sum + (layout?.widths?.[column.id] ?? column.width ?? (column.fit === 'id' ? NAME : TEXT)), 0);
  return yields.filter(id => {
    const column = drawn.find(item => item.id === id);
    if (!column || need <= width) return false;
    need -= layout?.widths?.[id] ?? column.width ?? TEXT;
    return true;
  });
}
/** The columns that a panel already shows give their room to the rest while it is open. What the person chose for the table stays as it was. */
const without = <T,>(columns: readonly DataTableColumn<T>[], ids: readonly string[], layout: DataTableLayout = {}): DataTableLayout => ({
  ...layout, order: [...new Set([...layout.order ?? [], ...columns.map(column => column.id)])],
  hidden: [...layout.hidden ?? [], ...ids, ...columns.filter(column => column.defaultHidden && !layout.order?.includes(column.id)).map(column => column.id)],
});
