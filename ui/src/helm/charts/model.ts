import { count, each, instant, members, textOf, texts } from '../fields';
import type { ChartLook } from '../look';
import { INSTALL_PAGE } from '../releases';
import { compareVersions } from '../fleet/semver';
import type { Choice } from '../views/choice';
import type { Params } from '../views/facts';

// A chart by its one identity, the pages about it, and what the plugin answers of it. An answer that is not what was asked for is none.

export const CHARTS_PAGE = 'helm-charts', CHART_PAGE = 'helm-chart';
/** The name that the plugin's catalog gives the type. */
export const CHART_TYPE = 'helm:charts';

/** One chart everywhere. `source`: `repo:<name>` or `oci:<host>/<path>`. */
export type ChartRef = { readonly source: string; /** Which address the repository has that is meant. */ readonly mark?: string | undefined; readonly name: string; readonly version?: string | undefined; readonly digest?: string | undefined; /** The cluster that its page says something of, in a link to it. */ readonly cluster?: string | undefined };
const REGISTRY = 'oci:';
export const isRegistry = (source: string) => source.startsWith(REGISTRY);
/** A part of the path of a registry can be a token. Then `***` stands for it, and a hash at the end of the id tells two apart that are shown alike. */
const masked = /^oci:.*~[0-9a-f]{12}$/;
export const isMasked = (source: string) => masked.test(source);
const placeOf = (source: string) => source.replace(/^(repo|oci):/, '');
export const sourceLabel = (source: string) => placeOf(isMasked(source) ? source.slice(0, -13) : source);
const filled = (params: Readonly<Record<string, string | undefined>>) => Object.fromEntries(Object.entries(params).filter((entry): entry is [string, string] => !!entry[1]));
/** What a link says of the address of a source. A registry has it in its id. */
export const markOf = (source: string, mark: string | undefined) => isRegistry(source) ? undefined : mark || undefined;
export const chartTarget = ({ source, mark, name, version, cluster }: ChartRef, more: Params = {}) => ({ page: CHART_PAGE, params: filled({ source, mark, name, version, cluster, ...more }) });
const addressOf = ({ source, name }: ChartRef) => isRegistry(source) ? `oci://${placeOf(source)}/${name}` : `${placeOf(source)}/${name}`;
/** The arguments of the Helm client for this chart. */
export const helmArguments = (ref: ChartRef) => `${addressOf(ref)}${ref.version ? ` --version ${ref.version}` : ''}`;
/** The install with this chart chosen. The digest is that of the package which a person looked at. */
export const installTarget = (ref: ChartRef) => ({ page: INSTALL_PAGE, params: filled({ ...(isRegistry(ref.source) ? { reference: addressOf(ref) } : { repository: sourceLabel(ref.source), mark: ref.mark, chart: ref.name }), version: ref.version, digest: ref.digest }) });
/** What an address chose, with what a person picked instead. The digest of the address is that of its chart alone. */
export function withPicked(given: Choice, picked: Partial<Choice>): Choice {
  const other = (['source', 'repository', 'mark', 'chart', 'version', 'reference', 'tag'] as const).some(key => picked[key] !== undefined && picked[key] !== given[key]);
  return { ...given, ...(other ? { digest: '' } : {}), ...picked };
}
/** The chart that an address chose for an install. A name without the mark of its address says nothing: the person chooses the repository. */
export function choiceIn(params: Params, picked: Partial<Choice>): Choice {
  const { reference = '', mark = '', chart = '', version = '', digest = '' } = params, repository = mark ? params.repository ?? '' : '';
  return withPicked({ source: reference ? 'oci' : 'repository', repository, mark, chart, version: reference ? '' : version, reference, tag: reference ? version : '', digest }, picked);
}

const oneOf = <T extends string>(field: unknown, ...words: readonly T[]) => words.find(word => word === field);
const yes = (field: unknown) => field === true;

// ---- Search ----

const states = ['ready', 'reading', 'notFetched', 'unreadable', 'tooLarge', 'notListed', 'notFound', 'denied', 'unreachable'] as const;
/** What is known of a source, or of the versions of a chart in it. `notListed`: a registry that does not say what it has. */
export type SourceState = (typeof states)[number];
export const stateWords: Readonly<Record<Exclude<SourceState, 'ready'>, string>> = {
  reading: 'Reading', notFetched: 'Not fetched', unreadable: 'Index unreadable', tooLarge: 'Index too large', notListed: 'No listing', notFound: 'Not found', denied: 'Login refused', unreachable: 'Not responding',
};
/** Whether a person can do something about it. That a registry lists nothing is how registries are. */
export const isFault = (state: SourceState) => state !== 'ready' && state !== 'reading' && state !== 'notListed';

export type Installs = 'known' | 'partial' | 'unknown';
export type CatalogSource = { readonly id: string; readonly label: string; readonly state: SourceState; readonly charts: number; readonly matched: number; readonly fetched?: string | undefined };
export type CatalogChart = ChartLook & {
  readonly key: string; readonly source: string; readonly mark?: string | undefined; /** The source as a person knows it. */ readonly label: string; readonly name: string; readonly version: string; readonly app?: string | undefined; readonly about?: string | undefined; readonly library: boolean; readonly deprecated: boolean;
  readonly created?: string | undefined; readonly versions: number; readonly installed: number; readonly update: boolean;
};
export type CatalogPage = { readonly charts: readonly CatalogChart[]; readonly matched: number; readonly total: number; readonly next?: number | undefined; readonly snapshot: string; readonly installs: Installs; readonly sources: readonly CatalogSource[] };

export function catalogOf(body: unknown): CatalogPage | undefined {
  const fields = members(body), snapshot = textOf(fields?.snapshot), installs = oneOf(fields?.installs, 'known', 'partial', 'unknown');
  if (!fields || !snapshot || !installs || !Array.isArray(fields.charts)) return undefined;
  const known = new Map(each(fields.sources, item => ({ id: textOf(item.id), label: textOf(item.label), mark: textOf(item.mark) })).map(item => [item.id, item]));
  const next = fields.next === undefined ? undefined : count(fields.next);
  return {
    snapshot, installs, matched: count(fields.matched), total: count(fields.total), next: next || undefined,
    charts: each(fields.charts, item => {
      const source = textOf(item.source), name = textOf(item.name), version = textOf(item.version);
      return source && name && version ? { key: `${source}/${name}`, source, mark: markOf(source, known.get(source)?.mark), label: known.get(source)?.label ?? sourceLabel(source), name, version, app: textOf(item.appVersion), about: textOf(item.description), library: item.type === 'library', deprecated: yes(item.deprecated),
        created: instant(item.created), versions: count(item.versions), installed: count(item.installed), update: yes(item.update), icon: textOf(item.icon), sources: texts(item.sources) } : undefined;
    }),
    sources: each(fields.sources, item => {
      const id = textOf(item.id), state = oneOf(item.state, ...states);
      return id && state ? { id, label: textOf(item.label) ?? sourceLabel(id), state, charts: count(item.charts), matched: count(item.matched), fetched: instant(item.fetched) } : undefined;
    }),
  };
}

// ---- Versions ----

/** Whether a chart allows the Kubernetes of the cluster. `unstated`: it names no range. */
export type Fits = 'yes' | 'no' | 'unstated' | 'unknown';
const fitsOf = (field: unknown): Fits => oneOf(field, 'yes', 'no', 'unstated') ?? 'unknown';
export type ChartVersion = { readonly version: string; readonly app?: string | undefined; readonly kube?: string | undefined; readonly fits: Fits; readonly created?: string | undefined; readonly deprecated: boolean; readonly installed: number };
/** A release of a chart of this name. Which source it is from is another question (`homeOf`). */
export type InstalledRelease = { readonly namespace: string; readonly name: string; readonly version: string; readonly app?: string | undefined };
export type ChartVersions = { readonly state: SourceState; /** What the newest version says of itself. */ readonly icon?: string | undefined; readonly sources: readonly string[]; readonly items: readonly ChartVersion[]; readonly total: number; /** The registry stopped before the end of its list. */ readonly partial: boolean; readonly installs: Installs; readonly releases: readonly InstalledRelease[]; /** Those of the source, to show. */ readonly address: string; readonly mark: string; readonly label?: string | undefined };
export function versionsOf(body: unknown): ChartVersions | undefined {
  const fields = members(body), state = oneOf(fields?.state, ...states), installs = oneOf(fields?.installs, 'known', 'partial', 'unknown');
  if (!fields || !state || !installs) return undefined;
  return {
    state, installs, address: textOf(fields.address) ?? '', mark: textOf(fields.mark) ?? '', label: textOf(fields.label), icon: textOf(fields.icon), sources: texts(fields.sources), total: count(fields.total), partial: yes(fields.partial),
    items: each(fields.versions, item => { const version = textOf(item.version); return version ? { version, app: textOf(item.appVersion), kube: textOf(item.kubeVersion), fits: fitsOf(item.fits), created: instant(item.created), deprecated: yes(item.deprecated), installed: count(item.installed) } : undefined; }),
    releases: each(fields.releases, item => { const namespace = textOf(item.namespace), name = textOf(item.name), version = textOf(item.version); return namespace && name && version ? { namespace, name, version, app: textOf(item.appVersion) } : undefined; }),
  };
}
export const byName = (a: InstalledRelease, b: InstalledRelease) => a.name.localeCompare(b.name) || a.namespace.localeCompare(b.namespace);
export const isOlder = ({ version }: InstalledRelease, next: string) => compareVersions(version, next) < 0;
const isRelease = ({ version }: ChartVersion) => !version.split('+')[0].includes('-');
/** The version that a page shows when its address names none: the newest that a person can take here, else the newest release. */
export const newestIn = (items: readonly ChartVersion[]) => (items.find(item => isRelease(item) && !item.deprecated && item.fits !== 'no') ?? items.find(isRelease) ?? items[0])?.version;

// ---- Contents ----

export type Dependency = { readonly id: string; readonly name: string; readonly alias?: string | undefined; readonly version?: string | undefined; readonly locked?: string | undefined; readonly repository?: string | undefined; readonly condition?: string | undefined; readonly included: boolean };
export type Definition = { readonly id: string; readonly name: string; readonly kind?: string | undefined; readonly versions: readonly string[]; readonly path: string };
export type ChartImage = { readonly image: string; readonly path: string };
export type ValueField = { readonly path: string; readonly type?: string | undefined; readonly about?: string | undefined; readonly value?: string | undefined; readonly choices: readonly string[]; readonly required: boolean; readonly line: number; /** The schema says so, and not the defaults alone. */ readonly schema: boolean };
const kinds = ['chart', 'values', 'schema', 'readme', 'notes', 'template', 'crd', 'licence', 'subchart', 'other'] as const;
export type FileKind = (typeof kinds)[number];
export type PackageFile = { readonly path: string; readonly kind: FileKind; readonly size: number; readonly state: 'text' | 'binary' | 'large' };
export type Contents = {
  readonly name: string; readonly version: string; readonly app?: string | undefined; readonly about?: string | undefined; readonly library: boolean; readonly deprecated: boolean;
  readonly kube?: string | undefined; readonly fits: Fits; readonly cluster?: string | undefined; readonly home?: string | undefined; readonly icon?: string | undefined; readonly sources: readonly string[]; readonly maintainers: readonly { readonly name: string; readonly email?: string | undefined }[];
  readonly licence?: string | undefined; readonly licenceFile?: string | undefined;
  readonly dependencies: readonly Dependency[]; readonly crds: readonly Definition[]; readonly images: readonly ChartImage[]; readonly fields: readonly ValueField[]; readonly remoteSchema: boolean; readonly files: readonly PackageFile[];
  /** How many of a list were left out, by its name. */
  readonly more: Readonly<Record<string, number>>;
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
    fields: each(fields.fields, item => { const path = textOf(item.path); return path ? { path, type: textOf(item.type), about: textOf(item.description), value: textOf(item.default), choices: texts(item.enum), required: yes(item.required), line: count(item.line), schema: item.from === 'schema' } : undefined; }),
    remoteSchema: yes(fields.remoteSchema),
    files: each(fields.files, item => { const path = textOf(item.path), state = oneOf(item.state, 'text', 'binary', 'large'); return path && state ? { path, state, kind: oneOf(item.kind, ...kinds) ?? 'other', size: count(item.size) } : undefined; }),
    more: Object.fromEntries(Object.entries(more).map(([name, field]) => [name, count(field)])),
    digest, stated: trust.stated === 'matches', manifestDigest: textOf(trust.manifestDigest), provenance: oneOf(trust.provenance, 'unsigned', 'notVerified') ?? 'notChecked',
  };
}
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
