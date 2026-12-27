import type { KindStatus } from './status';
import type { Cell, IconName, KindTileTone, LinkTarget, MenuItem, PageOperation, MeterReference } from '@omniviewdev/kit';
import type { ListFilterCatalog, MenuOutlet, ConnectionSettingsV1, DetailSection, DetailTab, DetailView, PanelHostV1, RouteV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { typeVisualKey, type FindingsHostV1, type HostRecord, type ResolvedResourceTarget, type ResourceReference } from '@omniviewdev/runtime/ui/v2';
import type { ComponentType, ReactNode } from 'react';

import type { ObjectPlacement } from '../extensions/details';
import type { LocatedObject } from '../extensions/object';
import type { PageGraph } from '../history/pageGraph';
import type { Resource } from '../metrics/words';
import type { TemplateSubject } from '../podspec/subject';
import type { KindUsedBy } from '../related/plan';

import type { DataSpec } from './data/spec';
import type { KindReadOnly } from './detail/editor/readOnly';
import type { KindOverview, ObjectRef } from './detail/overview';

// What a kind of Kubernetes object is, to the plugin's list pages: the shape of the mock's definition record (docs/ui-next/slices/1a-pods-list.md 2.4; MOCK k8s-resource-definitions.js:1053-1086;
// ch17 K60 and K61). ONE generic list page (`list.tsx`) draws any kind from its definition and reads it through ONE data hook (`useKindRows.ts`); the page and the hook know no kind, and a
// kind is added by writing its definition, not by branching in them (the plugin's CLAUDE.md: composition, never a branch on a kind in a generic component).

/** A count over a total: Ready on a Pod (containers), a Deployment (replicas) or a Job (completions). */
export type Ratio = {
  readonly ready: number;
  readonly total: number;
};

/** Where a reference to another object goes, or undefined when the plugin has no page for its kind. */
export type Resolve = (ref: ObjectRef) => LinkTarget | undefined;

/** What every row of every kind holds: the identity the list shows and keys rows by. */
export type KindRow = {
  /** When the object was asked to go, for a kind that says no word of its own for that: its `status` is then `Deleting` (`leaving.ts`). */
  readonly leaving?: number | undefined;
  /** The status the object reports of itself, on a row that is `leaving`: what every sum reads (`leaving.ts` `reportOf`). */
  readonly reported?: KindStatus | undefined;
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
  /** `resolve` says where a reference goes; a reference is plain text without it. A cell that keeps time holds its instant, and the kit's one age clock keeps it current. */
  readonly display: (row: TRow, resolve?: Resolve) => Cell;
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
  /**
   * The short names kubectl accepts for the kind (`kubectl get po`), which the API server's discovery says for the resource (`shortNames`): the sidebar gives them to the palette as the entry's keywords. They are held here
   * and not read from the catalog because the sidebar needs them before any connection exists. A kind that has none says `[]`. At most eight, each of 1 to 16 lower-case letters or digits, none twice.
   */
  readonly shortNames: readonly string[];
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
  /**
   * The fields of an object that the list reads, beside those that every list reads (`listReads`): what its rows, its search, its filters, a row's menu and the conditions of a row's actions are made of. They are JSON pointers in which a `*` stands for
   * each element of a list, and the host sends the list nothing else of an object. A field that is read and not named here looks like one that the object does not have: `reads.test.tsx` holds each kind to its own.
   */
  readonly reads: readonly string[];
  readonly columns: readonly KindColumn[];
  readonly fields: ReadonlyArray<KindField<TRow>>;
  /** CPU and Memory columns (`../metrics/`): the column they stand before, and what a row's usage is measured against. */
  readonly metrics?: {
    readonly before: string;
    readonly references: (row: TRow, resource: Resource) => readonly MeterReference[];
  };
  readonly list: {
    /** The plugin's own items of a row's context menu (the contract's `rowMenu`), made when the menu opens. */
    readonly rowMenu?: (row: TRow) => readonly MenuItem[];
    /** The items of `rowMenu` a person can add to the rows as buttons (the contract's `rowActions`). */
    readonly rowActions?: ReadonlyArray<{ readonly id: string; readonly label: string; readonly icon: string }>;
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

/** What the list of every kind reads of an object, whatever the kind: its identity, its age, whether it is going away, and its labels and annotations, which each list filters by. */
const EVERY_LIST_READS = [
  '/apiVersion',
  '/kind',
  '/metadata/name',
  '/metadata/namespace',
  '/metadata/uid',
  '/metadata/creationTimestamp',
  '/metadata/deletionTimestamp',
  '/metadata/labels',
  '/metadata/annotations',
];

/** All that the list of a kind reads of an object, each field once: the host refuses a list that names one twice, and one that names more than 64. */
export const listReads = ({ reads }: Pick<KindDefinition<KindRow>, 'reads'>): readonly string[] => [...new Set([...EVERY_LIST_READS, ...reads])];

/** Slots for the page's typed panel sessions. The host projects provider actions separately from these controls. */
export type KindSessions = {
  readonly commands?: Pick<NonNullable<DetailView['commands']>, 'primary' | 'secondary' | 'menu'> | undefined;
  /** A session confirmation, mounted inside the Details card. */
  readonly dialog?: ReactNode;
  readonly operation?: PageOperation | undefined;
};

/** Context for a user-initiated panel session, with a record only while the page can verify it is current. */
export type KindSessionInput = {
  readonly name: string;
  readonly panel: PanelHostV1 | undefined;
  readonly settings: ConnectionSettingsV1 | undefined;
  readonly record: HostRecord | undefined;
  readonly plugin: string;
  readonly route: RouteV1;
  readonly namespace: string | undefined;
  readonly scope: string;
};

/**
 * What a kind's `useSections` is given. `record` and `target` are both present or both absent: the object's current version, for a read that is bound to it. `shown` is the record the page draws, which stays while the object is read again; a section that is
 * only a way of reading that record (a table of its rules) takes it, so that it does not leave the page and come back with each refresh.
 */
export type KindSectionsInput = {
  /** The graph of the connection the page is read in, when it has one: what a section that follows other objects reads and follows (`../history/`). Absent otherwise: such a section says what it cannot tell. */
  readonly graph: PageGraph | undefined;
  /** What the plugin's checks found, as the host gives it to the page (`ContextV1.findings`); absent on a host that has no such handle. */
  readonly findings?: FindingsHostV1 | undefined;
  readonly pluginID: string;
  readonly shown: HostRecord | undefined;
  readonly record: HostRecord | undefined;
  readonly target: ResolvedResourceTarget | undefined;
  /** Where an object's page is: a section that names another object makes its cell a link where this answers, and plain text where it does not. */
  readonly resolve?: Resolve | undefined;
  /**
   * Subscribes `listener` to the person's Refresh of the page, which it calls each time Refresh is pressed, and returns what unsubscribes it. A section whose read nothing follows asks the host to read it again with the object: the page's Refresh
   * reads the object's collection, and a read of the backend that nothing follows would stay as it was read.
   */
  readonly onRefresh?: ((listener: () => void | Promise<void>) => () => void) | undefined;
};

/** What a kind's `useSections` answers: the sections it adds (the contract's, with cells for rows) and the sheet or dialog they open, which the page mounts once in its layer. */
export type KindSections = {
  readonly sections: readonly DetailSection[];
  readonly layer?: ReactNode;
  /** When the oldest read of these sections that nothing keeps current was answered, in epoch milliseconds; the host says it in the page's header. Left out while all of them are followed. */
  readonly readAt?: number | undefined;
};

export type DetailTabContribution = {
  readonly tab: DetailTab;
  /** The body owns its scrolling and fills the space under the detail tab strip. Documents leave this off. */
  readonly fill?: boolean;
  readonly Body: ComponentType<{ readonly pluginID: string; readonly record: HostRecord; readonly target: ResolvedResourceTarget }>;
};

/**
 * What a kind says of its page of one object: the page's id, the route parameters that name an object, and the overview of its record.
 * ONE generic page (`detail/page.ts`) draws any kind that has an `overview`; a kind that has none has a page of its own (the Pod's, `ui/src/pod/`), which the plugin contributes itself.
 */
export type KindDetail = {
  /** The id of the detail page of the kind: the key of `contributionV1.pages` and the `page` of the link to it. */
  readonly page: string;
  /** The route names an object by name and, for namespaced kinds, by namespace. */
  readonly identity: readonly ['namespace', 'name'] | readonly ['name'];
  /** What the page says of the object the record holds: its header, Details rows, Conditions, Labels and Annotations. A pure function of the record. */
  readonly overview?: (record: HostRecord, resolve?: Resolve) => KindOverview;
  /** An object-specific first tab. Only its selected, current version may feed the component; the Overview remains available beside it. */
  readonly primaryTab?: DetailTabContribution;
  /** A selected, current-object tab that follows Overview and any template content. */
  readonly secondaryTab?: DetailTabContribution;
  /**
   * The object holds data that a person reads and edits a key at a time (a ConfigMap, a Secret): the page has the Data tab, drawn from this (`data/`), with a draft of its own beside the Editor's. The Editor of a kind whose record holds
   * no value (`covered`) only reads it (`data/manifest.ts`).
   */
  readonly data?: DataSpec;
  /** What only this kind knows of which of its objects the Editor only reads; what an object says of itself (`detail/editor/readOnly.ts`) holds for every kind without this. */
  readonly readOnly?: KindReadOnly;
  /**
   * What the object says of the Pods it makes: the template of its spec, with the labels and annotations its Pods are made with and the namespace they are made in. A pure function of the record, read once for each record object
   * (`detail/template.ts`). A kind that has it has the Containers tab on its page, which the definition of the page says before any data is read; no other kind has the tab, and the generic page never asks which kind it is drawing.
   */
  readonly podTemplate?: (record: HostRecord) => TemplateSubject;
  /**
   * Sections the page adds to its Overview that no record holds: what the BACKEND says of the object (an action or a getter of the plugin's Go side) and keeps current. The same hook runs on every render of the page, whether it has anything to add or not;
   * `record` and `target` are undefined until the page has read the object and can name its current version (the same fence as a tab's). A kind never reads a list of other objects here: a fact about other objects is the backend's or the host history's to
   * state. What the hook returns is drawn after the kind's own sections, by the one generic view.
   */
  readonly useSections?: (input: KindSectionsInput) => KindSections;
  /** This page places the host's confirmed Delete control in the danger slot. */
  readonly hostDelete?: true;
  /**
   * The page has the Used by card: what uses the object, read from the host's history of the connection (`../related/`). For a kind that other objects refer to (a ConfigMap, a Secret, a ServiceAccount, a claim); the card is drawn only where the page
   * has the history and the host follows the kind, so a kind that says it here is not promised the card in every window.
   */
  readonly usedBy?: true | KindUsedBy;
  /** The owning kind's session controls, called with the same hook for the life of the page. */
  readonly useSessions?: (input: KindSessionInput) => KindSessions;
  /**
   * Optional owner outlets on the detail page, built only after verifying the current namespaced object: its place on the object (the scope key), the strip of its tabs and the menu of its header. `capabilities` is what the object's cluster serves when that is
   * known (`extensions/capabilities.ts`: undefined is not known, and the facts leave it out).
   */
  readonly placeExtensions?: (
    object: LocatedObject,
    capabilities: readonly string[] | undefined,
  ) => ObjectPlacement | undefined;
  /**
   * The local IDs of the owner's detail-tab points that the page places (`DetailView.tabOutlet`), stated ahead of its data (the contract's `DetailPageDefinition.tabPoints`). A kind that states them also gives its rows the target a row's menu opens a
   * tab of (`rowDetail`): the page and the list say it from this one place. The page must name the object's uid as its `extensionScopeKey`, which is the key of that target.
   */
  readonly tabPoints?: readonly string[];
};

/**
 * Where an object opens: the name cell, row menu, and palette use the same identity and destination.
 */
export function rowTarget(
  detail: KindDetail | undefined,
  { name, namespace }: { readonly name: string; readonly namespace?: string | undefined },
): { readonly page: string; readonly params: Readonly<Record<string, string>> } | undefined {
  if (detail === undefined || name === '') return undefined;

  if (detail.identity.length === 1) {
    return { page: detail.page, params: { name } };
  }

  return namespace === undefined || namespace === ''
    ? undefined
    : { page: detail.page, params: { namespace, name } };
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
