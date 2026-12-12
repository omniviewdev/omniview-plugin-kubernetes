import type { IconName, KindTileTone, MenuItem, PageHeaderMenuItem, PageOperation } from '@omniviewdev/kit';
import { typeVisualKey, type HostRecord, type ResolvedResourceTarget, type ResourceReference } from '@omniviewdev/runtime/ui/v1';
import type { ComponentType, ReactNode } from 'react';

import type { ListFilterCatalog, MenuOutlet } from '../contract/page';
import type { ConnectionSettingsV1, DetailTab, DetailView, PanelHostV1, RouteV1 } from '../contract/v1';
import type { LocatedObject } from '../extensions/object';
import type { TemplateSubject } from '../podspec/subject';

import type { KindOverview, ObjectRef } from './detail/overview';
import type { StateRole } from './status';

// What a kind of Kubernetes object is, to the plugin's list pages: the shape of the mock's definition record (docs/ui-next/slices/1a-pods-list.md 2.4; MOCK k8s-resource-definitions.js:1053-1086;
// ch17 K60 and K61). ONE generic list page (`list.tsx`) draws any kind from its definition and reads it through ONE data hook (`useKindRows.ts`); the page and the hook know no kind, and a
// kind is added by writing its definition, not by branching in them (the plugin's CLAUDE.md: composition, never a branch on a kind in a generic component).

/** A count over a total: Ready on a Pod (containers), a Deployment (replicas) or a Job (completions). */
export type Ratio = {
  readonly ready: number;
  readonly total: number;
};

/** The closed vocabulary of cells a page draws. */
export type Cell =
  /** `tip` says what the cell cuts or abbreviates: the whole list behind `a, b, c +2`, the whole version behind `v1.31.4`. */
  | { readonly kind: 'text'; readonly text: string; readonly mono?: true; readonly tip?: string }
  /** A state: the glyph of its role beside the word. `tip` explains a state the word alone does not (Ready `1/2` on a Deployment: "1 of 2 ready"). */
  | {
      readonly kind: 'status';
      readonly raw: string;
      readonly label: string;
      readonly role: StateRole;
      readonly tip?: string;
    }
  /** The time since an instant: `text` is the one unit at the moment of reading and the page's age clock keeps it current; `long` is the tip. The instant is the creation of an object, or when a CronJob last ran. */
  | {
      readonly kind: 'age';
      readonly createdAt: number;
      readonly text: string;
      readonly long: string;
    }
  /** The time since a start, still running: `text` is the span at the moment of reading and the page's age clock keeps it current (a Job that has not finished). */
  | { readonly kind: 'elapsed'; readonly since: number; readonly text: string }
  /** A reference to another object: a link to its page when the plugin has one for its kind, plain text when it has none. `tip` is the whole text when it is cut. */
  | { readonly kind: 'ref'; readonly ref: ObjectRef; readonly text: string; readonly tip?: string }
  | { readonly kind: 'none'; readonly reason: string };

/** What every row of every kind holds: the identity the list shows and keys rows by. */
export type KindRow = {
  /** `HostRecord.key`, the host's identity of the record. Neither the name nor any field mints one. */
  readonly key: string;
  /** The observed address and UID, without its resource body. */
  readonly resourceReference?: ResourceReference | undefined;
  readonly name: string;
  /** Empty when the object has none. */
  readonly namespace: string;
  /** Trailing characters of the name kept whole when it is cut. */
  readonly nameTail: number;
  /** Epoch milliseconds. */
  readonly createdAt: number | undefined;
};

/** How a column compares (MOCK k8s-resources.js `compareBy`): ascending is the natural order, oldest first for time, unhealthiest first for a ratio. */
export type SortKind = 'text' | 'number' | 'ratio' | 'time';

export type SortValue = string | number | Ratio | undefined;

export type KindSort = {
  readonly id: string;
  readonly direction: 'asc' | 'desc';
};

export type KindColumn = {
  readonly id: string;
  readonly label: string;
  /** `id` is the identity column; `fixed` has the width of its format; `flex` takes what is left, measured on a sample (R9). */
  readonly fit: 'id' | 'fixed' | 'flex';
  /** Pixels: the mock's fitted width for a fixed column, the floor for a flex one. */
  readonly width: number;
  readonly align: 'left' | 'right';
  readonly sort: SortKind;
  /** In the Columns chooser, not in the list until chosen. */
  readonly defaultHidden: boolean;
  readonly required?: true;
};

/** What a column says and compares by: one per column, matched by `id`. */
export type KindField<TRow> = {
  readonly id: string;
  /** What the column sorts by. Undefined is a missing value, which is last whatever the direction. */
  readonly sortValue: (row: TRow) => SortValue;
  /** `now` is the clock the age is read against, in epoch milliseconds. */
  readonly display: (row: TRow, now: number) => Cell;
};

/** What a kind's rows are made from: one row per record object, computed once and never in render, and what a person can read in a row for the search. */
export type RowModel<TRow> = {
  readonly row: (record: HostRecord) => TRow;
  /** The rows of a page of records, in the order of the records. The same array in gives the same array out. */
  readonly rows: (records: readonly HostRecord[]) => readonly TRow[];
  /** Everything a person can read in the row, in lower case, built the first time a search asks for it. */
  readonly searchText: (row: TRow) => string;
  /** The record a row was made from, for a kind that adds to a row's menu or opens a row's own page (`rowModel`'s `keepRecord`). Absent for a model built by hand, and answers nothing for a row it did not make. */
  readonly record?: (row: TRow) => HostRecord | undefined;
};

export type KindDefinition<TRow extends KindRow> = {
  /** The Kubernetes API's own naming of what the list reads: the group (empty for the core group), the preferred version, and the resource (the plural, lower case). */
  readonly identity: {
    readonly group: string;
    readonly version: string;
    readonly resource: string;
  };
  /** The name the plugin's catalog gives the type: `k8s:<group>/<resource>`. It is what the data hook looks for in the catalog. */
  readonly type: string;
  /** Whether objects of this kind live in a namespace. */
  readonly namespaced: boolean;
  /** The Kubernetes Kind, singular as the API spells it ("Pod"). */
  readonly kind: string;
  /** What the user calls one and many of them (K61.1): the page's heading, its tab and its sidebar entry, the footer's count. */
  readonly nouns: { readonly one: string; readonly other: string };
  /** The id of the list page that shows the kind: the key of `contributionV1.pages` and the id of its sidebar entry. */
  readonly page: string;
  /**
   * The kind's tile, before the name in each row, and its glyph in the sidebar and the tab. The kit's registry is closed: a glyph the registry lacks is the kit's to add, and a kind that waits for
   * one wears the generic tile (`GENERIC_TILE`) rather than the glyph of another kind.
   */
  readonly tile: { readonly icon: IconName; readonly tone: KindTileTone };
  readonly model: RowModel<TRow>;
  readonly columns: readonly KindColumn[];
  readonly fields: ReadonlyArray<KindField<TRow>>;
  readonly list: {
    readonly defaultSort: KindSort;
    readonly filters: ListFilterCatalog<TRow>;
    readonly identity: {
      /** Trailing characters of the name a cell keeps whole when it cuts the name. */
      readonly tail: (row: TRow) => number;
    };
    /** The extension point of a row's context menu and the facts it publishes for that row (the contract's `rowOutlet`): the page registers ONE menu for the table, the host calls this when a row's menu opens, with the row already in memory, and nothing is read or made before. */
    readonly rowOutlet?: (row: TRow) => MenuOutlet | undefined;
    /**
     * What the rows' facts need of the connection the list is read in, for a kind that has a `rowOutlet`: a hook the page calls on every render, with the plugin it is installed as, the connection it reads and whether that connection is
     * connected. It publishes what it learns to wherever `rowOutlet` reads it (a row's menu is made outside React, from the row alone). The same hook for the life of the page.
     */
    readonly useRowFacts?: (list: { readonly plugin: string; readonly connection: string | undefined; readonly ready: boolean }) => void;
  };
  /** The page of ONE object of the kind, when the plugin has one: the name in the list links to it, and so does every object that refers to one of the kind. A kind with none has rows that do not navigate. */
  readonly detail?: KindDetail;
};

/**
 * Which parameters of a route name one object of a kind: a kind that lives in a namespace says its namespace and its name, in that order (the order of the link's address), and a kind that lives in no
 * namespace says its name. The page reads the object by them (`detail/useKindObject.ts`), and the link to it carries them (`detailParams`).
 */
export type ObjectIdentity = readonly ['namespace', 'name'] | readonly ['name'];

/** One command of an object's header: the id it is known by, and its verb in sentence case. */
export type KindCommand = { readonly id: string; readonly label: string };

/** An item of the overflow menu: a command, and, for one that cannot be used for the kind at all, the reason it says so with (the kit's menu item is disabled with a reason, shown as its tip). */
export type KindMenuItem = KindCommand & { readonly disabledReason?: string | undefined };

/**
 * The commands of an object's header in the one order the design allows and the mock's order for the kind (MOCK k8s-resource.js `LAYOUT`; K59): the primary one, at most two secondaries, the danger one,
 * then the items of the overflow menu. A kind's page offers them as the kit's pattern for a command that cannot be used yet (a reason, no action), except those the kind has `KindActions` for (the items of the menu: `KindPageActions.menu`).
 */
export type KindCommands = {
  readonly primary?: KindCommand;
  readonly secondary?: readonly KindCommand[];
  readonly danger?: KindCommand;
  readonly menu?: readonly KindMenuItem[];
};

/**
 * What the commands that have a backend do, by command id: what runs, or why it cannot and, for a button that acts on one of several targets, the targets (the kit's `PageHeaderCommand.menu`: the button then opens them, and its own `onSelect` is
 * what it does without them).
 */
export type KindActions = Readonly<Record<string, { readonly onSelect: () => void; readonly disabledReason?: string | undefined; readonly menu?: readonly MenuItem[] | undefined }>>;

/**
 * What a kind's hook of real commands answers: the actions, the entries it makes for items of the layout's overflow menu, the dialog the actions ask in (drawn inside the Details card: the page has no place of its own for one) and the operation a
 * failed one leaves. `menu` is by the id of the layout's item and replaces the unavailable item the layout makes for it with what the hook gives: an entry that runs, or one that opens a submenu. An id the hook gives no entry for keeps its unavailable item.
 */
export type KindPageActions = {
  readonly actions: KindActions;
  readonly menu?: Readonly<Record<string, readonly PageHeaderMenuItem[]>>;
  readonly dialog?: ReactNode;
  readonly operation?: PageOperation;
};

/**
 * What the page tells that hook: the page's id, the object's name, the window's panel, the plugin's per-connection settings where the host has them and the connection the page is read in, and the object's record only while it is the
 * verified, current one of this page; and what a command that opens something of the object needs of the page: the id the plugin is installed under, the page's route, the object's namespace (undefined for a kind that lives in none) and what
 * the frame calls the connection (the qualifier of a tab).
 */
export type KindActionsInput = {
  readonly page: string;
  readonly name: string;
  readonly panel: PanelHostV1 | undefined;
  readonly settings: ConnectionSettingsV1 | undefined;
  readonly connection: string | undefined;
  readonly record: HostRecord | undefined;
  readonly plugin: string;
  readonly route: RouteV1;
  readonly namespace: string | undefined;
  readonly scope: string;
};

export type DetailTabContribution = {
  readonly tab: DetailTab;
  /** The body owns its scrolling and fills the space under the detail tab strip. Documents leave this off. */
  readonly fill?: boolean;
  readonly Body: ComponentType<{ readonly pluginID: string; readonly record: HostRecord; readonly target: ResolvedResourceTarget }>;
};

/**
 * What a kind says of its page of one object, as data (the mock's `overview(record)` and `LAYOUT`): the page's id, the route parameters that name an object, and the overview of the record of one.
 * ONE generic page (`detail/page.ts`) draws any kind that has an `overview`; a kind that has none has a page of its own (the Pod's, `ui/src/pod/`), which the plugin contributes itself.
 */
export type KindDetail = {
  /** The id of the detail page of the kind: the key of `contributionV1.pages` and the `page` of the link to it. */
  readonly page: string;
  readonly identity: ObjectIdentity;
  /** Fixed route parameters of a detail page shared by more than one kind. */
  readonly params?: Readonly<Record<string, string>>;
  /** What the page says of the object the record holds: its header, summary, Details rows, Conditions, Labels and Annotations. A pure function of the record. */
  readonly overview?: (record: HostRecord) => KindOverview;
  /** An object-specific first tab. Only its selected, current version may feed the component; the Overview remains available beside it. */
  readonly primaryTab?: DetailTabContribution;
  /** A selected, current-object tab that follows Overview and any template content. */
  readonly secondaryTab?: DetailTabContribution;
  /**
   * What the object says of the Pods it makes: the template of its spec, with the labels and annotations its Pods are made with and the namespace they are made in. A pure function of the record, read once for each record object
   * (`detail/template.ts`). A kind that has it has the Containers tab on its page, which the definition of the page says before any data is read; no other kind has the tab, and the generic page never asks which kind it is drawing.
   */
  readonly podTemplate?: (record: HostRecord) => TemplateSubject;
  /** The commands of the header, as the mock lays them out for the kind. A function of the record, because some labels follow the object's state: Pause rollout or Resume rollout, Cordon or Uncordon. */
  readonly commands?: (record: HostRecord) => KindCommands;
  /** The hook of the commands that do something, which the page calls on every render: the same hook for the life of the page. */
  readonly useActions?: (input: KindActionsInput) => KindPageActions;
  /**
   * Optional owner outlets on the detail page, built only after verifying the current namespaced object: its place on the object (the scope key), the strip of its tabs and the menu of its header. `capabilities` is what the object's cluster serves when that is
   * known (`extensions/capabilities.ts`: undefined is not known, and the facts leave it out).
   */
  readonly placeExtensions?: (
    object: LocatedObject,
    capabilities: readonly string[] | undefined,
  ) => Pick<DetailView, 'extensionScopeKey' | 'tabOutlet' | 'headerMenuOutlet' | 'extensionRoot'> | undefined;
  /**
   * The local IDs of the owner's detail-tab points that the page places (`DetailView.tabOutlet`), stated ahead of its data (the contract's `DetailPageDefinition.tabPoints`). A kind that states them also gives its rows the target a row's menu opens a
   * tab of (`rowDetail`): the page and the list say it from this one place. The page must name the object's uid as its `extensionScopeKey`, which is the key of that target.
   */
  readonly tabPoints?: readonly string[];
};

/** The route parameters that name an object, or undefined when the object cannot be named: a kind that lives in a namespace, and an object with none to say. */
function detailParams(
  identity: ObjectIdentity,
  object: { readonly namespace?: string | undefined; readonly name: string },
): Readonly<Record<string, string>> | undefined {
  if (object.name === '') {
    return undefined;
  }

  if (identity.length === 1) {
    return { name: object.name };
  }

  return object.namespace === undefined || object.namespace === ''
    ? undefined
    : { namespace: object.namespace, name: object.name };
}

/**
 * Where an object opens: the name cell, row menu, and palette use the same identity and destination.
 */
export function rowTarget(
  detail: KindDetail | undefined,
  row: { readonly name: string; readonly namespace?: string | undefined },
): { readonly page: string; readonly params: Readonly<Record<string, string>> } | undefined {
  const params = detail === undefined ? undefined : detailParams(detail.identity, row);
  return detail === undefined || params === undefined
    ? undefined
    : { page: detail.page, params: detail.params === undefined ? params : { ...detail.params, ...params } };
}

/** The longest name the host takes of a row (`ListPageDefinition.rowLabel`). */
const MAX_LABEL = 256;

/**
 * The object's name for a selection checkbox or row menu command (`ListPageDefinition.rowLabel`), qualified by its namespace (`shop/api-7d9c6b5f4-x2x8q`) when it lives in one.
 * Two rows of one list can have one name. A row's key and an object's uid are identities and never names, and are never said. A row that names no object
 * has no label, and a person is then told no row. The page of ONE object says its heading, which is the object's name alone (the route's `name`: the host asks nothing of the plugin for it): a list holds many namespaces and a page holds one.
 * The host takes at most 256 characters of a name and says one line of 80 of them, so a name past the bound is cut here and not made the plugin's error.
 */
export function rowLabel(row: Pick<KindRow, 'name' | 'namespace'>): string | undefined {
  if (row.name === '') {
    return undefined;
  }

  const label = row.namespace === '' ? row.name : `${row.namespace}/${row.name}`;
  return label.length <= MAX_LABEL ? label : label.slice(0, MAX_LABEL);
}

/** The resource provider the plugin's backend serves its types under: the `provider` of every address and type key. */
export const PROVIDER = 'kubernetes';

/** The name the plugin's catalog gives a type: the token the Kubernetes provider derives from its group and resource. */
export function typeOf({ group, resource }: KindDefinition<KindRow>['identity']): string {
  return `k8s:${group}/${resource}`;
}

/** The key of the kind's type in the window's visual store: what a type rule draws every object of the kind as, before a rule of its own. */
export function typeKeyOf(kind: Pick<KindDefinition<KindRow>, 'type'>): string {
  return typeVisualKey(PROVIDER, kind.type);
}

/**
 * The tile of a kind whose glyph in the mock the kit's registry still lacks (the mock gives each kind its own: a card for a Role, a link for a RoleBinding). The registry's
 * `box` is the mock's own fallback for a kind with no glyph of its own (`kindIcon`), and no other kind's glyph is taken for the missing one, so a tile never says a kind it is not. A kind wears
 * this tile until the kit has its glyph, and then names it.
 */
export const GENERIC_TILE = {
  icon: 'box',
  tone: 'blue',
} as const satisfies KindDefinition<KindRow>['tile'];

/** A column of the mock's definition record: its words, how it takes width, its width, its side and how it sorts. */
export const column = (
  id: string,
  label: string,
  fit: KindColumn['fit'],
  width: number,
  align: KindColumn['align'],
  sort: SortKind,
  rest: Partial<Pick<KindColumn, 'defaultHidden' | 'required'>> = {},
): KindColumn => ({ id, label, fit, width, align, sort, defaultHidden: false, ...rest });
