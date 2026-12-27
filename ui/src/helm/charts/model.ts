import { count, each, instant, members, textOf, texts } from '../fields';
import type { ChartLook } from '../look';
import { INSTALL_PAGE } from '../releases';
import { compareVersions } from '../fleet/semver';
import { nameIn, type Choice } from '../views/choice';
import { originOf } from '../record';
import type { Params, ReleaseRow } from '../views/facts';
import { grantIds, type Grant } from '../views/operations';

// A chart by its one identity, the pages about it, and what the plugin answers of it. An answer that is not what was asked for is none.

export const CHARTS_PAGE = 'helm-charts', CHART_PAGE = 'helm-chart';
/** The same pages in a cluster that a person has open. The host keeps the tab, the tree and the name of the cluster for them, and an install from there asks for none. */
export const CLUSTER_CHARTS_PAGE = 'helm-cluster-charts', CLUSTER_CHART_PAGE = 'helm-cluster-chart';
/** Where a page about charts stands. `here`: in the cluster of its tab. Else `cluster` is the one that it says something of. */
export type Where = { readonly cluster?: string | undefined; readonly here?: boolean | undefined };
/** The name that the plugin's catalog gives the type. */
export const CHART_TYPE = 'helm:charts';

/** One chart everywhere. `source`: `repo:<name>`, `oci:<host>/<path>`, or `hub:<name>` for a repository on Artifact Hub. */
export type ChartRef = { readonly source: string; /** Which address the repository has that is meant. */ readonly mark?: string | undefined; readonly name: string; readonly version?: string | undefined; readonly digest?: string | undefined } & Where;
const REGISTRY = 'oci:';
export const isRegistry = (source: string) => source.startsWith(REGISTRY);
/** Artifact Hub as one source, and what the id of each repository there begins with. */
export const HUB = 'hub', HUB_NAME = 'Artifact Hub';
export const isHub = (source: string) => source === HUB || source.startsWith('hub:');
/** A part of the path of a registry can be a token. Then `***` stands for it, and a hash at the end of the id tells two apart that are shown alike. */
const masked = /^oci:.*~[0-9a-f]{12}$/;
export const isMasked = (source: string) => masked.test(source);
const placeOf = (source: string) => source.replace(/^(repo|oci):/, '');
/** A repository of the plugin's own list has a part of the mark of its address at the end of its name, because Helm can have the same name. */
const kept = /^repo:.*~hub[0-9a-f]{12}$/;
export const isKept = (source: string) => kept.test(source);
export const sourceLabel = (source: string) => isHub(source) ? HUB_NAME : nameIn(placeOf(isMasked(source) ? source.slice(0, -13) : isKept(source) ? source.slice(0, -16) : source), isRegistry(source) || undefined);
const filled = (params: Readonly<Record<string, string | undefined>>) => Object.fromEntries(Object.entries(params).filter((entry): entry is [string, string] => !!entry[1]));
/** What a link says of the address of a source. A registry has it in its id. */
export const markOf = (source: string, mark: string | undefined) => isRegistry(source) || isHub(source) ? undefined : mark || undefined;
const placed = (page: string, own: string, { cluster, here }: Where, params: Params) => here ? { page: own, params: filled(params) } : { page, params: filled({ cluster, ...params }) };
export const chartTarget = ({ source, mark, name, version, ...where }: ChartRef, more: Params = {}) => placed(CHART_PAGE, CLUSTER_CHART_PAGE, where, { source, mark, name, version, ...more });
/** The catalog that a page about charts came from. */
export const catalogTarget = (where: Where, params: Params = {}) => placed(CHARTS_PAGE, CLUSTER_CHARTS_PAGE, where, params);
/** The sources that are themselves one chart, with its name, as the plugin says beside what a page draws of them. */
const alone = new Map<string, string>();
export function learnAlone(source: unknown, chart: unknown) { if (typeof source === 'string' && isRegistry(source)) { if (typeof chart === 'string' && chart) alone.set(source, chart); else alone.delete(source); } }
/** The registry behind which the name of a chart stands. That of a source that is itself the chart ends before the name. Links have this one, because another window did not read what the source is. */
export const registryOf = ({ source, name }: Pick<ChartRef, 'source' | 'name'>) => alone.get(source) === name && source.endsWith(`/${name}`) ? source.slice(0, -name.length - 1) : source;
const addressOf = (ref: ChartRef) => isRegistry(ref.source) ? `oci://${placeOf(registryOf(ref))}/${ref.name}` : `${placeOf(ref.source)}/${ref.name}`;
/** Words of a command as a person pastes them. Whatever a shell could take for something else is quoted. */
const command = (...words: readonly string[]) => words.map(word => /^[A-Za-z0-9@%+=:,./_-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`).join(' ');
const versionArguments = ({ version }: ChartRef) => version ? ['--version', version] : [];
/** The arguments of the Helm client for this chart. */
export const helmArguments = (ref: ChartRef) => command(addressOf(ref), ...versionArguments(ref));
/** The same for a chart that Artifact Hub names, by the address of its publisher. */
export const publicArguments = (address: string, ref: ChartRef) => command(...(address.startsWith('oci://') ? [address] : [ref.name, '--repo', address]), ...versionArguments(ref));
/** The install with this chart chosen. The digest is that of the package which a person looked at. */
export const installTarget = (ref: ChartRef) => ({ page: INSTALL_PAGE, params: filled({ ...(isRegistry(ref.source) ? { reference: addressOf(ref) } : isHub(ref.source) ? { hub: ref.source.slice(4), chart: ref.name } : { repository: placeOf(ref.source), mark: ref.mark, chart: ref.name }), version: ref.version, digest: ref.digest }) });
/** What an address chose, with what a person picked instead. The digest of the address is that of its chart alone. */
export function withPicked(given: Choice, picked: Partial<Choice>): Choice {
  const other = (['source', 'repository', 'mark', 'chart', 'version', 'reference', 'tag'] as const).some(key => picked[key] !== undefined && picked[key] !== given[key]);
  // The name of a repository on Artifact Hub is none of Helm's.
  const left = given.source === 'hub' && picked.source !== undefined && picked.source !== 'hub' ? { repository: '', chart: '', version: '' } : {};
  return { ...given, ...(other ? { digest: '' } : {}), ...left, ...picked };
}
/** The chart that an address chose for an install. A name without the mark of its address says nothing: the person chooses the repository. */
export function choiceIn(params: Params, picked: Partial<Choice>): Choice {
  const { reference = '', mark = '', chart = '', version = '', digest = '', hub = '' } = params, repository = hub || (mark ? params.repository ?? '' : '');
  return withPicked({ source: hub ? 'hub' : reference ? 'oci' : 'repository', repository, mark, chart, version: reference ? '' : version, reference, tag: reference ? version : '', digest }, picked);
}

const oneOf = <T extends string>(field: unknown, ...words: readonly T[]) => words.find(word => word === field);
const yes = (field: unknown) => field === true;

// ---- Search ----

const states = ['ready', 'reading', 'notFetched', 'unreadable', 'tooLarge', 'notListed', 'notFound', 'login', 'denied', 'unreachable', 'paused'] as const;
/** What is known of a source, or of the versions of a chart in it. `notListed`: a registry that does not say what it has. */
export type SourceState = (typeof states)[number];
export const stateWords: Readonly<Record<Exclude<SourceState, 'ready'>, string>> = {
  reading: 'Reading', notFetched: 'Not fetched', unreadable: 'Index unreadable', tooLarge: 'Index too large', notListed: 'No listing', notFound: 'Not found', login: 'Login needed', denied: 'Login refused', unreachable: 'Not responding', paused: 'Paused',
};
/** Whether a person can do something about it. That a registry lists nothing is how registries are. */
export const isFault = (state: SourceState) => state !== 'ready' && state !== 'reading' && state !== 'notListed';

export type Installs = 'known' | 'partial' | 'unknown';
export type CatalogSource = { readonly id: string; readonly label: string; readonly state: SourceState; readonly charts: number; readonly matched: number; readonly fetched?: string | undefined; /** The one chart that a registry is itself. */ readonly chart?: string | undefined };
/** What Artifact Hub says of a chart. */
export type HubFacts = { /** What the publisher calls itself. Anybody can take any name. */ readonly publisher: string; /** The name of its repository there, which only one has, and the host of that. */ readonly repository: string; readonly host: string; readonly verified: boolean; readonly official: boolean; readonly stars: number; readonly signed: boolean; /** The address of its logo. */ readonly icon?: string | undefined };
const hubFactsOf = (field: unknown): HubFacts | undefined => { const fields = members(field), publisher = textOf(fields?.publisher), repository = textOf(fields?.repository); return fields && publisher && repository ? { publisher, repository, host: textOf(fields.host) ?? '', verified: yes(fields.verified), official: yes(fields.official), stars: count(fields.stars), signed: yes(fields.signed), icon: textOf(fields.icon) } : undefined; };
export type CatalogChart = ChartLook & {
  readonly key: string; readonly source: string; readonly mark?: string | undefined; /** The source as a person knows it, and its host. */ readonly label: string; readonly host?: string | undefined; readonly name: string; /** Empty: Artifact Hub names only a pre-release here. */ readonly version: string; readonly app?: string | undefined; readonly about?: string | undefined; readonly library: boolean; readonly deprecated: boolean;
  readonly created?: string | undefined; readonly versions: number; readonly installed: number; readonly update: boolean; /** It is from Artifact Hub, and no source has it. */ readonly hub?: HubFacts | undefined;
};
/** A chart that many people use, as the plugin lists it. */
export type KnownChart = { readonly source: string; readonly name: string; readonly about?: string | undefined };
export type CatalogPage = { /** Artifact Hub is one of the sources. */ readonly hub: boolean; readonly known: readonly KnownChart[]; readonly charts: readonly CatalogChart[]; readonly matched: number; readonly total: number; readonly next?: number | undefined; readonly snapshot: string; readonly installs: Installs; readonly sources: readonly CatalogSource[] };

export function catalogOf(body: unknown): CatalogPage | undefined {
  const fields = members(body), snapshot = textOf(fields?.snapshot), installs = oneOf(fields?.installs, 'known', 'partial', 'unknown');
  if (!fields || !snapshot || !installs || !Array.isArray(fields.charts)) return undefined;
  const known = new Map(each(fields.sources, item => ({ id: textOf(item.id), label: textOf(item.label), host: textOf(item.host), mark: textOf(item.mark) })).map(item => [item.id, item]));
  const next = fields.next === undefined ? undefined : count(fields.next);
  return {
    snapshot, installs, hub: yes(fields.hub), known: each(fields.wellKnown, item => { const source = textOf(item.source), name = textOf(item.name); return source && isHub(source) && name ? { source, name, about: textOf(item.description) } : undefined; }), matched: count(fields.matched), total: count(fields.total), next: next || undefined,
    charts: each(fields.charts, item => {
      const source = textOf(item.source), name = textOf(item.name), version = textOf(item.version);
      return source && name && version ? { key: `${source}/${name}`, source, mark: markOf(source, known.get(source)?.mark), label: known.get(source)?.label ?? sourceLabel(source), host: known.get(source)?.host, name, version, app: textOf(item.appVersion), about: textOf(item.description), library: item.type === 'library', deprecated: yes(item.deprecated),
        created: instant(item.created), versions: count(item.versions), installed: count(item.installed), update: yes(item.update), icon: textOf(item.icon), sources: texts(item.sources) } : undefined;
    }),
    sources: each(fields.sources, item => {
      const id = textOf(item.id), state = oneOf(item.state, ...states);
      learnAlone(id, item.chart);
      return id && state ? { id, label: textOf(item.label) ?? sourceLabel(id), state, charts: count(item.charts), matched: count(item.matched), fetched: instant(item.fetched), chart: textOf(item.chart) || undefined } : undefined;
    }),
  };
}
/** The same without what it says of a cluster. */
export const plainCharts = (charts: readonly CatalogChart[]): readonly CatalogChart[] => charts.map(chart => chart.installed || chart.update ? { ...chart, installed: 0, update: false } : chart);

export type HubPage = { readonly state: 'ready'; readonly charts: readonly CatalogChart[]; readonly total: number; readonly next?: number | undefined } | { readonly state: 'paused'; readonly seconds: number } | { readonly state: 'unreachable' | 'unreadable' | 'stale' };
/** What Artifact Hub answered. A chart that a source of this computer has too is that of the source. */
export function hubPageOf(body: unknown): HubPage | undefined {
  const fields = members(body), state = oneOf(fields?.state, 'ready', 'paused', 'unreachable', 'unreadable', 'stale');
  if (!fields || !state) return undefined;
  if (state === 'paused') return { state, seconds: count(fields.seconds) };
  if (state !== 'ready') return { state };
  if (!Array.isArray(fields.charts)) return undefined;
  return { state, total: count(fields.total), next: count(fields.next) || undefined, charts: each(fields.charts, item => {
    const from = textOf(item.source), name = textOf(item.name), version = textOf(item.version) ?? '', hub = hubFactsOf(item), own = members(item.own), kept = textOf(own?.source), source = kept ?? from;
    return source && from && isHub(from) && name && hub ? { key: `${source}/${name}`, source, mark: kept ? markOf(kept, textOf(own?.mark)) : undefined, label: kept ? textOf(own?.label) ?? sourceLabel(kept) : HUB_NAME, name, version, app: textOf(item.appVersion), about: textOf(item.description), library: false,
      deprecated: yes(item.deprecated), created: instant(item.created), icon: textOf(item.icon), sources: texts(item.sources), versions: 0, installed: 0, update: false, hub: kept ? undefined : hub } : undefined;
  }) };
}

// ---- Versions ----

/** Whether a chart allows the Kubernetes of the cluster. `unstated`: it names no range. */
export type Fits = 'yes' | 'no' | 'unstated' | 'unknown';
const fitsOf = (field: unknown): Fits => oneOf(field, 'yes', 'no', 'unstated') ?? 'unknown';
export type ChartVersion = { readonly version: string; readonly app?: string | undefined; readonly kube?: string | undefined; readonly fits: Fits; readonly created?: string | undefined; readonly deprecated: boolean; readonly installed: number };
/** A release of a chart of this name. Which source it is from is another question (`homeOf`). */
export type InstalledRelease = Pick<ReleaseRow, 'firstDeployed' | 'origin'> & { readonly namespace: string; readonly name: string; readonly version: string; readonly app?: string | undefined; readonly revision?: number | undefined };
export type ChartVersions = { readonly state: SourceState; readonly hub?: HubFacts | undefined; /** What the newest version says of itself. */ readonly icon?: string | undefined; readonly sources: readonly string[]; readonly items: readonly ChartVersion[]; readonly total: number; /** The registry stopped before the end of its list. */ readonly partial: boolean; readonly installs: Installs; readonly releases: readonly InstalledRelease[]; /** Those of the source, to show. */ readonly address: string; readonly mark: string; readonly label?: string | undefined };
const releaseIn = (item: Readonly<Record<string, unknown>>): InstalledRelease | undefined => { const namespace = textOf(item.namespace), name = textOf(item.name), version = textOf(item.version); return namespace && name && version ? { namespace, name, version, app: textOf(item.appVersion), revision: count(item.revision) || undefined, firstDeployed: instant(item.firstDeployed), origin: originOf(item.from) } : undefined; };
export function versionsOf(body: unknown): ChartVersions | undefined {
  const fields = members(body), state = oneOf(fields?.state, ...states), installs = oneOf(fields?.installs, 'known', 'partial', 'unknown');
  if (!fields || !state || !installs) return undefined;
  learnAlone(fields.source, fields.chart);
  return {
    state, installs, hub: hubFactsOf(fields.hub), address: textOf(fields.address) ?? '', mark: textOf(fields.mark) ?? '', label: textOf(fields.label), icon: textOf(fields.icon), sources: texts(fields.sources), total: count(fields.total), partial: yes(fields.partial),
    items: each(fields.versions, item => { const version = textOf(item.version); return version ? { version, app: textOf(item.appVersion), kube: textOf(item.kubeVersion), fits: fitsOf(item.fits), created: instant(item.created), deprecated: yes(item.deprecated), installed: count(item.installed) } : undefined; }),
    releases: each(fields.releases, releaseIn),
  };
}
/** The same without what it says of a cluster: which releases are there, and what that one takes. */
export const plainVersions = (versions: ChartVersions): ChartVersions => ({ ...versions, installs: 'unknown', releases: [], items: versions.items.map(item => ({ ...item, fits: 'unknown', installed: 0 })) });
/** Which releases have a chart, as far as the plugin read them. */
export type Installed = Pick<ChartVersions, 'installs' | 'releases'>;
export function installedOf(body: unknown): Installed | undefined {
  const fields = members(body), installs = oneOf(fields?.installs, 'known', 'partial', 'unknown');
  return fields && installs ? { installs, releases: each(fields.releases, releaseIn) } : undefined;
}
export const byName = (a: InstalledRelease, b: InstalledRelease) => a.name.localeCompare(b.name) || a.namespace.localeCompare(b.namespace);
export const isOlder = ({ version }: InstalledRelease, next: string) => compareVersions(version, next) < 0;
const isRelease = ({ version }: ChartVersion) => !version.split('+')[0].includes('-');
/** The version that a page shows when its address names none: the newest that a person can take here, else the newest release. */
export const newestIn = (items: readonly ChartVersion[]) => (items.find(item => isRelease(item) && !item.deprecated && item.fits !== 'no') ?? items.find(isRelease) ?? items[0])?.version;
/** Whether a cluster said of any of them that it takes it or not. */
export const isJudged = (items: readonly ChartVersion[]) => items.some(({ fits }) => fits === 'yes' || fits === 'no');
/** The version that a page shows when its address names none. `taken`: what it was when a cluster last judged them. The page stays with it until one does again. */
export const versionIn = (items: readonly ChartVersion[], taken: string | undefined) => !isJudged(items) && items.some(({ version }) => version === taken) ? taken : newestIn(items);

// ---- Contents ----

export type Dependency = { readonly id: string; readonly name: string; readonly alias?: string | undefined; readonly version?: string | undefined; readonly locked?: string | undefined; readonly repository?: string | undefined; readonly condition?: string | undefined; readonly included: boolean };
export type Definition = { readonly id: string; readonly name: string; readonly kind?: string | undefined; readonly versions: readonly string[]; readonly path: string };
export type ChartImage = { readonly image: string; readonly path: string };
export type ValueField = { readonly path: string; readonly type?: string | undefined; readonly about?: string | undefined; readonly value?: string | undefined; readonly choices: readonly string[]; readonly required: boolean; readonly line: number; /** The schema says so, and not the defaults alone. */ readonly schema: boolean; /** Helm refuses every other type. */ readonly typed: boolean; /** Helm refuses every other value than the choices. */ readonly only: boolean };
const kinds = ['chart', 'values', 'schema', 'readme', 'notes', 'template', 'crd', 'licence', 'subchart', 'other'] as const;
export type FileKind = (typeof kinds)[number];
export type PackageFile = { readonly path: string; readonly kind: FileKind; readonly size: number; readonly state: 'text' | 'binary' | 'large' };
export type Contents = {
  readonly name: string; readonly version: string; readonly app?: string | undefined; readonly about?: string | undefined; readonly library: boolean; readonly deprecated: boolean;
  readonly kube?: string | undefined; readonly fits: Fits; readonly cluster?: string | undefined; readonly home?: string | undefined; readonly icon?: string | undefined; readonly sources: readonly string[]; readonly maintainers: readonly { readonly name: string; readonly email?: string | undefined }[];
  readonly licence?: string | undefined; readonly licenceFile?: string | undefined;
  readonly dependencies: readonly Dependency[]; readonly crds: readonly Definition[]; readonly images: readonly ChartImage[]; readonly fields: readonly ValueField[]; /** The objects that take no other names than those of their fields; the empty path is all of the values. */ readonly closed: readonly string[]; readonly remoteSchema: boolean; readonly files: readonly PackageFile[];
  /** How many of a list were left out, by its name. */
  readonly more: Readonly<Record<string, number>>;
  /** The host of the source. */
  readonly host?: string | undefined;
  readonly digest: string; /** The source states the same digest. Otherwise it states none. */ readonly stated: boolean; readonly manifestDigest?: string | undefined; readonly provenance: 'unsigned' | 'notVerified' | 'notChecked';
};
export function contentsOf(body: unknown): Contents | undefined {
  const fields = members(body), name = textOf(fields?.name), version = textOf(fields?.version), trust = members(fields?.trust), digest = textOf(trust?.digest);
  if (!fields || !name || !version || !trust || !digest) return undefined;
  const licence = members(fields.licence), more = members(fields.more) ?? {};
  return {
    name, version, app: textOf(fields.appVersion), about: textOf(fields.description), library: fields.type === 'library', deprecated: yes(fields.deprecated), kube: textOf(fields.kubeVersion), fits: fitsOf(fields.fits), cluster: textOf(fields.cluster),
    home: textOf(fields.home), icon: textOf(fields.icon), sources: texts(fields.sources), maintainers: each(fields.maintainers, item => { const name = textOf(item.name); return name ? { name, email: textOf(item.email) } : undefined; }), licence: textOf(licence?.text), licenceFile: textOf(licence?.path),
    dependencies: each(fields.dependencies, item => { const name = textOf(item.name), alias = textOf(item.alias); return name ? { id: alias ?? name, name, alias, version: textOf(item.version), locked: textOf(item.locked), repository: textOf(item.repository), condition: textOf(item.condition), included: yes(item.included) } : undefined; }),
    crds: each(fields.crds, item => { const name = textOf(item.name), path = textOf(item.path); return name && path ? { id: `${path}/${name}`, name, kind: textOf(item.kind), versions: texts(item.versions), path } : undefined; }),
    images: each(fields.images, item => { const image = textOf(item.image), path = textOf(item.path); return image && path ? { image, path } : undefined; }),
    fields: each(fields.fields, item => { const path = textOf(item.path); return path ? { path, type: textOf(item.type), about: textOf(item.description), value: textOf(item.default), choices: texts(item.enum), required: yes(item.required), line: count(item.line), schema: item.from === 'schema', typed: item.typed === true, only: item.only === true } : undefined; }),
    closed: texts(fields.closed),
    remoteSchema: yes(fields.remoteSchema),
    files: each(fields.files, item => { const path = textOf(item.path), state = oneOf(item.state, 'text', 'binary', 'large'); return path && state ? { path, state, kind: oneOf(item.kind, ...kinds) ?? 'other', size: count(item.size) } : undefined; }),
    more: Object.fromEntries(Object.entries(more).map(([name, field]) => [name, count(field)])),
    host: textOf(fields.host), digest, stated: trust.stated === 'matches', manifestDigest: textOf(trust.manifestDigest), provenance: oneOf(trust.provenance, 'unsigned', 'notVerified') ?? 'notChecked',
  };
}
/** The same without what it says of a cluster. */
export const plainContents = (contents: Contents): Contents => ({ ...contents, fits: 'unknown', cluster: undefined });
export function fileTextOf(body: unknown, path: string): string | undefined {
  const fields = members(body);
  return fields?.path === path && typeof fields.text === 'string' ? fields.text : undefined;
}

// ---- Two versions ----

export type Change = { readonly path: string; readonly change: 'added' | 'removed' | 'changed'; readonly before?: string | undefined; readonly after?: string | undefined };
export type Changes = { readonly items: readonly Change[]; readonly more: number };
export type Comparison = { readonly values: Changes; readonly schema: Changes; readonly templates: Changes; readonly images: Changes; readonly dependencies: Changes };
function changesOf(field: unknown): Changes | undefined {
  const fields = members(field);
  if (!fields || !Array.isArray(fields.items)) return undefined;
  return { more: count(fields.more), items: each(fields.items, item => { const path = textOf(item.path), change = oneOf(item.change, 'added', 'removed', 'changed'); return path && change ? { path, change, before: textOf(item.before), after: textOf(item.after) } : undefined; }) };
}
export function comparisonOf(body: unknown): Comparison | undefined {
  const fields = members(body), values = changesOf(fields?.values), schema = changesOf(fields?.schema), templates = changesOf(fields?.templates), images = changesOf(fields?.images), dependencies = changesOf(fields?.dependencies);
  return values && schema && templates && images && dependencies ? { values, schema, templates, images, dependencies } : undefined;
}

// ---- What a chart makes ----

export type OutlineKind = { readonly kind: string; readonly group: string; readonly count: number; /** The first file that makes one. */ readonly file: string };
const dataPlaces = ['claims', 'existing', 'server', 'node', 'unknown', 'temporary'] as const;
export type DataPlace = (typeof dataPlaces)[number];
/** What a chart makes with its own values, rendered for a version of Kubernetes. */
export type Outline = {
  readonly state: 'ready' | 'needsValues' | 'failed'; /** The template that did not render. */ readonly where?: string | undefined; /** Why nobody tried to the end. Time can also be the fault of a busy machine. */ readonly limit?: 'size' | 'time' | undefined; /** The values that the chart asks for. */ readonly needs: readonly string[];
  readonly app?: string | undefined; /** The versions of Kubernetes that the chart allows. */ readonly allows?: string | undefined;
  readonly kube: string; readonly objects: number; readonly kinds: readonly OutlineKind[]; readonly images: readonly string[];
  /** `places`: all where the app has data. `unknown`: also where nobody can say it. */
  readonly data: { readonly places: readonly DataPlace[]; readonly claims: number; readonly bytes: number; readonly unsized: number; readonly kept: number };
  /** Of the Pods that keep running, in thousandths of a CPU and in bytes. `bare`: the containers that ask for nothing. */
  readonly requests: { readonly cpu: number; readonly memory: number; readonly nodeCpu: number; readonly nodeMemory: number; readonly containers: number; readonly bare: number; /** There are Pods that end. */ readonly jobs: boolean };
  /** How many objects are in no namespace, which other ones the chart names, what the rights open, whether a role is named that the chart does not bring, and the kinds of which nobody knows where they reach. */
  readonly cluster: number; readonly others: readonly { readonly name: string; readonly count: number }[]; readonly strange: readonly string[]; readonly grants: readonly Grant[]; readonly unknown: boolean;
  /** Its templates look something up in the cluster, so what they make can differ there. */ readonly looks: boolean;
  /** What an upgrade to it does, where that was asked. */ readonly change?: UpgradeChange | undefined;
};
export type Loss = { readonly kind: string; readonly name: string; /** So many claims of a StatefulSet. 0: all. */ readonly claims: number; /** The templates look it up in the cluster. Without a name: all of the kind. */ readonly asks?: boolean };
export type Losses = { readonly count: number; readonly items: readonly Loss[] };
export type KindChange = { readonly kind: string; readonly group: string; readonly file: string; readonly added: number; readonly gone: number; readonly names: readonly string[] };
/** What an upgrade from one version to another does. `partial`: there are too many objects to say it. `same`: the facts that are known and the same as a whole. */
export type UpgradeChange = {
  readonly partial: boolean; readonly kinds: readonly KindChange[]; /** Objects that both have, and that say something else. */ readonly changed: number; readonly same: readonly string[];
  /** What goes with its data, what goes and nobody knows whether data goes with it, and what stays without the release. */ readonly deleted: Losses; readonly unknown: Losses; readonly left: Losses;
  /** An upgrade fails at them, because nobody can change these parts. `loses`: its claims go when somebody deletes it. */ readonly fixed: { readonly count: number; readonly items: readonly { readonly kind: string; readonly name: string; readonly parts: readonly string[]; readonly loses: boolean }[] };
  /** Definitions outside of the templates, which an upgrade does not touch. */ readonly notInstalled: number; readonly notUpdated: number;
  /** The templates look something up that nobody knows here. */ readonly asks: boolean;
  /** What it does to a release called like the chart, where that is something else. */ readonly own?: { readonly name: string; readonly change: UpgradeChange } | undefined;
  /** What the version before does not give. */ readonly rights: readonly { readonly grant: Grant; readonly where: string; readonly who: string }[];
};
function upgradeChangeOf(body: unknown): UpgradeChange | undefined {
  const fields = members(body);
  if (!fields) return undefined;
  const lossOf = (item: Readonly<Record<string, unknown>>): Loss | undefined => { const kind = textOf(item.kind), name = textOf(item.name); return (kind && name) ?? item.asks ? { kind: kind ?? '', name: name ?? '', claims: count(item.claims), asks: yes(item.asks) } : undefined; };
  const losses = (value: unknown): Losses => { const told = members(value); return { count: count(told?.count), items: each(told?.items, lossOf) }; };
  const own = members(fields.own), ownName = textOf(own?.name), ownChange = ownName ? upgradeChangeOf(own?.change) : undefined;
  return {
    notInstalled: count(fields.notInstalled), notUpdated: count(fields.notUpdated), asks: yes(fields.asks), own: ownName && ownChange ? { name: ownName, change: ownChange } : undefined,
    partial: yes(fields.partial), changed: count(fields.changed), same: texts(fields.same), deleted: losses(fields.deleted), unknown: losses(fields.unknown), left: losses(fields.left),
    kinds: each(fields.kinds, item => { const kind = textOf(item.kind), file = textOf(item.file); return kind && file ? { kind, file, group: textOf(item.group) ?? '', added: count(item.added), gone: count(item.gone), names: texts(item.names) } : undefined; }),
    fixed: { count: count(fields.fixedCount), items: each(fields.fixed, item => { const loss = lossOf(item); return loss ? { kind: loss.kind, name: loss.name, parts: texts(item.parts), loses: yes(item.loses) } : undefined; }) },
    rights: each(fields.rights, item => { const grant = textOf(item.grant); return grant ? { grant: grantIds.find(id => id === grant) ?? 'other', where: textOf(item.where) ?? '', who: textOf(item.who) ?? '' } : undefined; }),
  };
}
export function outlineOf(body: unknown): Outline | undefined {
  const fields = members(body), state = oneOf(fields?.state, 'ready', 'needsValues', 'failed'), data = members(fields?.data) ?? {}, requests = members(fields?.requests) ?? {};
  if (!fields || !state) return undefined;
  return {
    state, change: upgradeChangeOf(fields.change), app: textOf(fields.appVersion), allows: textOf(fields.kubeVersion), where: textOf(fields.where), limit: oneOf(fields.limit, 'size', 'time'), needs: texts(fields.needs), kube: textOf(fields.kube) ?? '', objects: count(fields.objects), images: texts(fields.images), cluster: count(fields.cluster), unknown: yes(fields.unknown), looks: yes(fields.looks), strange: texts(fields.strange), others: each(fields.others, item => { const name = textOf(item.name); return name ? { name, count: count(item.count) } : undefined; }),
    kinds: each(fields.kinds, item => { const kind = textOf(item.kind), file = textOf(item.file); return kind && file ? { kind, file, group: textOf(item.group) ?? '', count: count(item.count) } : undefined; }),
    data: { places: Array.isArray(data.places) ? [...new Set(texts(data.places).map(place => oneOf(place, ...dataPlaces) ?? 'unknown'))] : ['unknown'], claims: count(data.claims), bytes: count(data.bytes), unsized: count(data.unsized), kept: count(data.kept) },
    requests: { cpu: count(requests.cpu), memory: count(requests.memory), nodeCpu: count(requests.nodeCpu), nodeMemory: count(requests.nodeMemory), containers: count(requests.containers), bare: count(requests.bare), jobs: yes(requests.jobs) },
    grants: grantIds.filter(grant => { const told = texts(fields.grants); return grant === 'other' ? told.some(word => !(grantIds as readonly string[]).includes(word)) : told.includes(grant); }),
  };
}
