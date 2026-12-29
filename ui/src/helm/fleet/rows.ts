import type { ConnectionV1 } from '@omniviewdev/runtime/ui/pages/v1';

import { connectionName } from '../host';
import { graspOf, type Grasp } from '../grasp';
import type { ReleaseRow } from '../views/facts';
import { chartOf, markStuck, standing } from '../views/listing';
import { attentionRank, isPending, rev } from '../views/words';

import type { HoldOf } from './holds';
import { compareVersions, isPreRelease, versionOf } from './semver';

// What several clusters have together. Everything here is made of rows that were read already.

/** What came of the read of one connected cluster. */
export type Reading = {
  /** The Kubernetes that the cluster has, where it is known. */ readonly kube?: string | undefined; readonly state: 'reading' | 'live' | 'read' | 'stale' | 'failed' | 'denied';
  readonly rows: readonly ReleaseRow[];
  /** When the rows were read as a whole. */
  readonly at?: string | undefined;
  /** It was refused for its login, and not for a right. */
  readonly login?: boolean | undefined;
  /** Why there are none, or none that are of now. */
  readonly why?: string | undefined;
  /** The one namespace that was read, because all of them are refused. */
  readonly only?: string | undefined;
  /** Not every release that was asked for is there. */
  readonly partial?: boolean | undefined;
  /** What the cluster says that it is. */ readonly identity?: string | undefined;
  /** Whether that was read from what the connection reaches now. Undefined: it is not known yet. */
  readonly identified?: boolean | undefined;
};
/** `away`: nothing is read of it, because it is not connected. Its rows are the last ones that this window read. */
export type Cluster = Omit<Reading, 'state'> & { readonly id: string; readonly label: string; readonly state: Reading['state'] | 'away'; readonly connection: ConnectionV1; /** Nobody vouches for the rows now. */ readonly old: boolean };

/** The last rows of a cluster that this window read, and when. */
export type Kept = Pick<Reading, 'identity' | 'identified'> & { readonly rows: readonly ReleaseRow[]; readonly at: string };
/** Whether the person may still see what was read before: not once the login or the right to it is gone. */
export const mayKeep = ({ state }: Pick<ConnectionV1, 'state'>) => state !== 'unauthorized' && state !== 'forbidden';

export function clustersOf(connections: readonly ConnectionV1[], readings: ReadonlyMap<string, Reading>, kept: ReadonlyMap<string, Kept>): readonly Cluster[] {
  return connections.map((connection): Cluster => {
    const { key: id } = connection, label = connectionName(connection, connections), last = mayKeep(connection) ? kept.get(id) : undefined;
    const reading = connection.state === 'connected' ? readings.get(id) ?? { state: 'reading', rows: [] } : { state: 'away' as const, rows: [], why: connection.reason };
    const bare = reading.rows.length === 0 && reading.state !== 'live' && reading.state !== 'read' && reading.state !== 'denied';
    // Rows that come in while the first read still goes on are of now.
    return { ...reading, ...(bare && last ? last : {}), id, label, connection, old: bare || (reading.state !== 'live' && reading.state !== 'read' && reading.state !== 'reading') };
  });
}

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
/** How a cluster stands. Each word asks for something else: a login, a right, a look at the network, or a press on Connect. */
export type Stand = 'live' | 'reading' | 'notLive' | 'incomplete' | 'noAccess' | 'signIn' | 'lost' | 'noAnswer' | 'notConnected';
export function standOf({ state, at, login, only, partial, connection }: Pick<Cluster, 'state' | 'at' | 'login' | 'only' | 'partial' | 'connection'>): Stand {
  // Only a cluster that answered before can be lost.
  const silent = at === undefined ? 'noAnswer' : 'lost';
  if (state === 'away') return connection.state === 'forbidden' ? 'noAccess' : connection.state === 'unauthorized' ? 'signIn' : connection.state === 'disconnected' || connection.state === 'connecting' || connection.state === 'connected' ? 'notConnected' : silent;
  if (state === 'denied') return login ? 'signIn' : 'noAccess';
  if (state === 'failed' || state === 'stale') return silent;
  return state === 'reading' ? state : only !== undefined || partial === true ? 'incomplete' : state === 'read' ? 'notLive' : 'live';
}

/** Whether a cluster was read as a whole and nothing of it is old. Only then is a release that is not there not installed. */
export const isKnown = ({ state, old, partial, only }: Pick<Cluster, 'state' | 'old' | 'partial' | 'only'>, namespace?: string) =>
  !old && (state === 'live' || state === 'read') && !partial && (only === undefined || (namespace !== undefined && only.split(', ').includes(namespace)));

/** What is known of the releases of the clusters that are connected. One that is not is no part of the answer, and the page says so. */
export const graspIn = (clusters: readonly Pick<Cluster, 'state' | 'login' | 'old' | 'partial' | 'only' | 'rows'>[]): Grasp => graspOf(clusters.filter(({ state }) => state !== 'away').map((cluster): Grasp =>
  cluster.state === 'denied' ? cluster.login ? 'unread' : 'denied' : cluster.state === 'reading' ? 'reading' : isKnown(cluster) ? 'known' : cluster.rows.length > 0 || cluster.state === 'live' || cluster.state === 'read' ? 'partly' : 'unread'));

export type FleetRow = ReleaseRow & Pick<Reading, 'identity' | 'identified'> & {
  /** The Kubernetes of its cluster. */
  readonly kube?: string | undefined;
  readonly cluster: string; readonly clusterLabel: string; /** What stands for the cluster beside its name. */ readonly tile: ConnectionV1['identity'];
  /** When its cluster was last read, where nobody follows it now. */
  readonly since?: string | undefined;
  /** Its cluster stopped answering, which is not the same as one that a person disconnected. */
  readonly lost?: boolean | undefined;
  /** What a search looks through, in small letters. */
  readonly search: string; readonly rank: number; readonly time: number;
};
const rowIn = (row: ReleaseRow, cluster: Cluster, old: boolean): FleetRow => { const { id, label, at } = cluster; return {
  ...row, key: `${id}/${row.key}`, cluster: id, clusterLabel: label, tile: cluster.connection.identity, kube: cluster.kube, identity: cluster.identity, identified: cluster.identified, since: old ? at : undefined, lost: old && standOf(cluster) === 'lost',
  search: [row.name, row.namespace, row.installedIn, label, row.status, rev(row.revision), chartOf(row), row.app, row.note].join(' ').toLowerCase(),
  // Of two that need the same look, the one that is known to need it now comes first.
  rank: attentionRank(standing(row)) * 2 + (old ? 1 : 0), time: row.updated ? Date.parse(row.updated) : 0,
}; };
/** One cluster that says something new makes no rows of the others again. */
const made = new WeakMap<readonly ReleaseRow[], { readonly of: string; readonly rows: readonly FleetRow[] }>();
const waits = new WeakMap<readonly ReleaseRow[], boolean>();
function rowsIn(cluster: Cluster, now: string): readonly FleetRow[] {
  // Only an operation without an end can become stuck as time passes.
  const pending = waits.get(cluster.rows) ?? cluster.rows.some(({ status }) => isPending(status));
  waits.set(cluster.rows, pending);
  const marked = pending ? markStuck(cluster.rows, now) : cluster.rows, { old } = cluster, of = JSON.stringify([cluster.id, cluster.label, cluster.kube, cluster.identity, cluster.identified, old && cluster.at, old && standOf(cluster)]);
  const known = made.get(marked);
  if (known?.of === of) return known.rows;
  const rows = marked.map(row => rowIn(row, cluster, old)).sort(byNeed);
  made.set(marked, { of, rows });
  return rows;
}
const byNeed = (a: FleetRow, b: FleetRow) => a.rank - b.rank || b.time - a.time || compareText(a.key, b.key);
function merged(a: readonly FleetRow[], b: readonly FleetRow[]): readonly FleetRow[] {
  if (!a.length || !b.length) return a.length ? a : b;
  const out: FleetRow[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) out.push(byNeed(a[i], b[j]) <= 0 ? a[i++] : b[j++]);
  while (i < a.length) out.push(a[i++]);
  while (j < b.length) out.push(b[j++]);
  return out;
}
/** What was merged of the same two lists before. A cluster that says something new changes only the lists on the way from it to the whole. */
const pairs = new WeakMap<readonly FleetRow[], WeakMap<readonly FleetRow[], readonly FleetRow[]>>();
function mergedOnce(a: readonly FleetRow[], b: readonly FleetRow[]): readonly FleetRow[] {
  const known = pairs.get(a) ?? new WeakMap<readonly FleetRow[], readonly FleetRow[]>(), rows = known.get(b) ?? merged(a, b);
  pairs.set(a, known.set(b, rows));
  return rows;
}
/** Every release of every cluster, attention first, then the newest. */
export function fleetRows(clusters: readonly Cluster[], now: string): readonly FleetRow[] {
  let lists = clusters.map(cluster => rowsIn(cluster, now));
  while (lists.length > 1) lists = lists.flatMap((list, at) => at % 2 ? [] : [at + 1 < lists.length ? mergedOnce(list, lists[at + 1]) : list]);
  return lists[0] ?? [];
}

export const groupings = ['cluster', 'chart', 'namespace'] as const;
export type Grouping = (typeof groupings)[number];
export const groupingIn = (word: string | undefined): Grouping | undefined => groupings.find(item => item === word);
export const groupOf = (row: FleetRow, by: Grouping): string => by === 'cluster' ? row.clusterLabel : by === 'namespace' ? row.namespace : row.chart ?? 'Unknown';
/** The same rows with those of a group together. The group with the row that needs a look most comes first, and the order in a group stays. */
export function grouped(rows: readonly FleetRow[], by: Grouping): readonly FleetRow[] {
  const groups = new Map<string, { readonly rank: number; readonly rows: FleetRow[] }>();
  for (const row of rows) {
    const key = groupOf(row, by), group = groups.get(key);
    if (group) group.rows.push(row); else groups.set(key, { rank: row.rank, rows: [row] });
  }
  return [...groups].sort(([a, one], [b, other]) => one.rank - other.rank || compareText(a, b)).flatMap(([, group]) => group.rows);
}

// ---- One chart in all clusters ----

export type ChartCell = { readonly version: string; /** The newest version of the same chart that runs, where that is a newer one. */ readonly behind: string | undefined; /** A person holds these. */ readonly held?: boolean | undefined; /** The releases that have it. */ readonly releases: readonly string[] };
export type ChartLine = {
  readonly chart: string;
  /** The key of the visual of one of its releases, which has the logo of the chart. */
  readonly visual?: string | undefined;
  /** More than one version runs. */
  readonly differs: boolean;
  /** By cluster, the oldest version first. */
  readonly cells: ReadonlyMap<string, readonly ChartCell[]>;
};
/** The sources that a release can be from. Two releases of one name are of one chart only when a source has both. */
export type Homes = (row: FleetRow) => readonly string[];
type Running = { readonly version: string; readonly homes: readonly string[]; readonly held?: ReturnType<HoldOf> };
/** The newest version that a release could take: a release leads to a release, and a pre-release to either. Nobody can order a text that is no version. */
function newerOf({ version, homes }: Running, all: readonly Running[]): string | undefined {
  if (!homes.length || !versionOf(version)) return undefined;
  return all.filter(other => other.homes.some(home => homes.includes(home)) && (!isPreRelease(other.version) || isPreRelease(version)) && compareVersions(version, other.version) < 0)
    .map(other => other.version).sort(compareVersions).at(-1);
}
/** The charts with more than one version first, then by name. */
export function chartLines(rows: readonly FleetRow[], homesOf: Homes, holdOf: HoldOf = () => undefined): readonly ChartLine[] {
  const charts = new Map<string, { readonly visual: string | undefined; readonly running: Map<string, Running>; readonly clusters: Map<string, Map<string, { readonly of: string; readonly releases: string[] }>> }>();
  for (const row of rows) {
    const { chart, version, cluster, namespace, name, status } = row;
    if (!chart || !version || status === 'Uninstalled') continue;
    const line = charts.get(chart) ?? { visual: row.visual, running: new Map<string, Running>(), clusters: new Map<string, Map<string, { readonly of: string; readonly releases: string[] }>>() }, homes = homesOf(row), held = holdOf(row), of = [version, held ?? '', ...homes].join(' ');
    charts.set(chart, line);
    if (!line.running.has(of)) line.running.set(of, { version, homes, held });
    const cells = line.clusters.get(cluster) ?? new Map<string, { readonly of: string; readonly releases: string[] }>(), cell = cells.get(of) ?? { of, releases: [] };
    cell.releases.push(`${namespace}/${name}`);
    line.clusters.set(cluster, cells.set(of, cell));
  }
  return [...charts].map(([chart, { visual, running, clusters }]): ChartLine => {
    const all = [...running.values()], newer = new Map([...running].map(([of, item]) => [of, item.held ? undefined : newerOf(item, all)]));
    return {
      chart, visual, differs: new Set(all.map(({ version }) => version.replace(/^v(?=\d)/, ''))).size > 1,
      cells: new Map([...clusters].map(([cluster, cells]) => [cluster, [...cells.values()].map(({ of, releases }): ChartCell => ({ version: running.get(of)!.version, behind: newer.get(of), held: running.get(of)!.held === 'held' || undefined, releases: releases.sort() })).sort((a, b) => compareVersions(a.version, b.version))])),
    };
  }).sort((a, b) => Number(b.differs) - Number(a.differs) || compareText(a.chart, b.chart));
}
/** One app in all clusters: the release of one name in one namespace. */
export type AppCell = { readonly row: FleetRow; readonly chart: string; readonly version: string; /** The newest version of its chart that the app has elsewhere, where that is a newer one and nobody holds this release. */ readonly behind: string | undefined; readonly held: boolean };
/** `charts`: more than one where different charts have this name in different clusters. */
export type AppLine = { readonly app: string; /** The key of the visual of one of its releases, which has the logo of the chart. */ readonly visual?: string | undefined; readonly charts: readonly string[]; readonly differs: boolean; readonly cells: ReadonlyMap<string, AppCell> };
type AppRow = { readonly row: FleetRow; readonly running: Running; readonly of: string };
/** The apps with more than one version first, then by name. */
export function appsIn(rows: readonly FleetRow[], homesOf: Homes, holdOf: HoldOf): ReadonlyMap<string, AppLine> {
  const apps = new Map<string, AppRow[]>();
  for (const row of rows) {
    if (!row.chart || !row.version || row.status === 'Uninstalled') continue;
    const app = `${row.namespace}/${row.name}`, own = apps.get(app), homes = homesOf(row), one = { row, running: { version: row.version, homes, held: holdOf(row) }, of: [row.chart, row.version, ...homes].join(' ') };
    if (own) own.push(one); else apps.set(app, [one]);
  }
  const lines = [...apps].map(([app, own]): AppLine => {
    // What runs in many clusters is compared once.
    const kinds = new Map(own.map(({ row, running, of }) => [of, { chart: row.chart!, running }])), all = [...kinds.values()];
    const newer = new Map([...kinds].map(([of, { chart, running }]) => [of, newerOf(running, all.filter(other => other.chart === chart).map(other => other.running))]));
    return {
      app, visual: own[0].row.visual, charts: [...new Set(all.map(({ chart }) => chart))].sort(), differs: new Set(all.map(({ chart, running: { version } }) => `${chart} ${version.replace(/^v(?=\d)/, '')}`)).size > 1,
      cells: new Map(own.map(({ row, running, of }): [string, AppCell] => [row.cluster, { row, chart: row.chart!, version: running.version, held: running.held === 'held', behind: running.held === undefined ? newer.get(of) : undefined }])),
    };
  }).sort((a, b) => Number(b.differs) - Number(a.differs) || compareText(a.app, b.app));
  return new Map(lines.map(line => [line.app, line]));
}

/** What a page of the versions draws. */
export function chartsIn(rows: readonly FleetRow[], homesOf: Homes, holdOf?: HoldOf) {
  const lines = chartLines(rows, homesOf, holdOf);
  return { lines, byChart: new Map(lines.map(line => [line.chart, line])), behind: behindIn(lines), differ: lines.filter(line => line.differs).length };
}
/** In how many charts each cluster has a version that is older than another one of the same chart that runs. */
export function behindIn(lines: readonly ChartLine[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const { cells } of lines) for (const [cluster, versions] of cells) if (versions.some(({ behind }) => behind)) counts.set(cluster, (counts.get(cluster) ?? 0) + 1);
  return counts;
}
