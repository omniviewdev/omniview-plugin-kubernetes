import { each, instant, members, textOf } from '../fields';

import { isRegistry, markOf, sourceLabel, learnAlone } from '../charts/model';

import { nobody, type HoldOf } from './holds';
import type { ChartRef } from './links';
import type { FleetRow, Homes } from './rows';

// What the sources have of the charts that run. Helm does not store where a chart came from, so a source is taken for the one of a release only when it has the installed version too. In every other case the person says which one it is.

const steps = { major: 'Major', minor: 'Minor', patch: 'Patch', current: 'Up to date', preRelease: 'Only pre-releases', unfit: 'Does not fit', unknown: 'Unknown' } as const;
export type Step = (typeof steps)[keyof typeof steps];
/** What one source has under the name of a chart. */
export type Offer = { readonly source: string; /** Tells its address, as a link carries it. A registry has its address in its id. */ readonly mark?: string | undefined; /** The source as a person knows it. */ readonly label: string; readonly newest?: string | undefined; /** The digest of the newest one, where the index states it. */ readonly digest?: string | undefined; readonly app?: string | undefined; readonly step: Step; readonly deprecated: boolean; /** It has a version of the same number. */ readonly has: boolean; /** That is the installed one, with the same version of the app where both state one. A registry never proves it. */ readonly listed: boolean };
export const isNewer = ({ step, newest }: Offer) => newest !== undefined && (step === 'Major' || step === 'Minor' || step === 'Patch');

export type Pair = { readonly name: string; readonly version: string; /** The version of the app that the installed chart states. */ readonly app?: string | undefined; /** The Kubernetes of its cluster: only a version that it allows is an update. */ readonly kube?: string | undefined };
export const pairKey = ({ name, version, app = '', kube }: Pair) => `${name} ${version} ${app}${kube ? ` ${kube}` : ''}`;
const pairIn = ({ chart, version, app, kube }: Installed): Pair | undefined => chart && version ? { name: chart, version, app, kube } : undefined;
type Installed = Pick<FleetRow, 'chart' | 'version' | 'app' | 'kube'>;
/** Every chart that runs, once for each version. */
export function pairsOf(rows: readonly Installed[]): readonly Pair[] {
  const pairs = new Map<string, Pair>();
  for (const row of rows) { const pair = pairIn(row); if (pair) pairs.set(pairKey(pair), pair); }
  return [...pairs].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, pair]) => pair);
}

export type Source = {
  /** `repo:<name>` or `oci:<host>/<path>`, as the parts of the module name a source to each other. */
  readonly id: string; readonly label: string; readonly address: string; /** Tells the whole address from another one, because another source can take the name. */ readonly mark: string;
  /** `registry`: it has no list of its charts, so only those are known whose versions somebody looked at. `none`: its index was never fetched. */
  readonly state: 'reading' | 'ready' | 'registry' | 'none' | 'failed';
  /** When its index was fetched. */
  readonly fetched?: string | undefined;
  /** What it has. A chart that was asked for and that it does not have is there without an offer. */
  readonly offers: ReadonlyMap<string, Offer | undefined>;
};

const statesOf: Readonly<Record<string, Source['state']>> = { ready: 'ready', reading: 'reading', notListed: 'registry', notFetched: 'none', unreadable: 'failed', tooLarge: 'failed' };
/** What every source answers to these charts. Undefined: it cannot be verified. */
export function sourcesIn(body: unknown, asked: readonly Pair[]): readonly Source[] | undefined {
  const all = members(body)?.sources;
  if (!Array.isArray(all)) return undefined;
  const found = each(all, (item): Source | undefined => {
    const id = textOf(item.id), state = statesOf[textOf(item.state) ?? ''];
    if (!id || !state || !Array.isArray(item.installed)) return undefined;
    learnAlone(id, item.chart);
    // What is asked for and not named is not there. Of a source that is not read, or of a registry, nobody can say that.
    const address = textOf(item.address) ?? '', mark = textOf(item.mark) ?? '', label = textOf(item.label) ?? sourceLabel(id), offers = new Map<string, Offer | undefined>(state === 'ready' ? asked.map(pair => [pairKey(pair), undefined]) : []);
    for (const one of item.installed) {
      const fields = members(one), pair = typeof fields?.at === 'number' ? asked[fields.at] : undefined, step = Object.entries(steps).find(([word]) => word === fields?.step)?.[1];
      if (!fields || !pair || pair.name !== fields.name || pair.version !== fields.version || !step) return undefined;
      offers.set(pairKey(pair), { source: id, mark: markOf(id, mark), label, newest: textOf(fields.newest), digest: textOf(fields.digest), app: textOf(fields.appVersion), step, deprecated: fields.deprecated === true, has: fields.has === true, listed: fields.listed === true });
    }
    return { id, label, address, mark, state, fetched: instant(item.fetched), offers };
  });
  return found.length === all.length ? found : undefined;
}
/** Two answers about other charts as one. A source that is in one of them alone is left out. */
export const mergedSources = (one: readonly Source[], other: readonly Source[]): readonly Source[] =>
  one.flatMap(source => { const more = other.find(({ id }) => id === source.id); return more ? [{ ...more, offers: new Map([...source.offers, ...more.offers]) }] : []; });

export const verdicts = ['Major', 'Minor', 'Patch', 'Several sources', 'Source?', 'Checking', 'Unknown', 'Only pre-releases', 'Does not fit', 'Not found', 'Held', 'Up to date'] as const;
export type Verdict = (typeof verdicts)[number];
export type Update = {
  readonly verdict: Verdict;
  /** What every source has under the name. */
  readonly offers: readonly Offer[];
  /** What the source of the release has. Undefined: nobody knows which one that is. */
  readonly from?: Offer | undefined;
  /** The person said which source it is. */
  readonly chosen: boolean; readonly deprecated: boolean;
};
type Asked = Pick<FleetRow, 'chart' | 'version' | 'app' | 'kube' | 'awaited'>;
/** What a choice is of: a source and its address, because another source can take the name. */
export const choiceId = ({ id, mark }: Pick<Source, 'id' | 'mark'>) => `${id} ${mark}`;
/** Stands before what nobody chose: Omniview took the chart of the release from there. A person's choice stands also when it is gone. This one then says nothing, and the versions decide. */
const TOOK = '~';
export const tookId = (source: Pick<Source, 'id' | 'mark'>) => TOOK + choiceId(source);
export const isByHand = (chosen: string | undefined) => chosen !== undefined && !chosen.startsWith(TOOK);
/** What a person chose for a release: what that source has, or `gone` when it is no longer there or has the chart no more. */
type Chosen = Offer | 'gone' | undefined;
function chosenIn(offers: readonly Offer[], sources: readonly Source[], chosen: string | undefined): Chosen {
  if (chosen === undefined) return undefined;
  const source = sources.find(item => choiceId(item) === chosen || tookId(item) === chosen);
  if (!source && !isByHand(chosen)) return undefined;
  return (source && offers.find(offer => offer.source === source.id)) ?? 'gone';
}
/** The sources that have the installed version. A registry tells only the number of it. */
const couldBe = (offers: readonly Offer[]) => offers.filter(({ source, listed, has }) => listed || (has && isRegistry(source)));
/** The source of a release, or why nobody can say. */
export type Home = { readonly from: Offer; readonly why?: undefined } | { readonly from?: undefined; readonly why: 'Several sources' | 'Source?' };
/**
 * The one rule for which source a release is from, on every page. The person's choice counts, and nothing takes its place when it is gone. Without a choice it is the only one that has the installed version.
 * Two that have it are never told apart by a guess, and a tag of a registry proves nothing, except to who looks at the chart of that registry: `here`.
 */
export function homeOf(offers: readonly Offer[], chosen: Chosen, here?: string): Home {
  if (chosen === 'gone') return { why: 'Source?' };
  if (chosen) return { from: chosen };
  const [one, ...others] = couldBe(offers);
  if (others.length) return { why: 'Several sources' };
  return one && (one.listed || one.source === here) ? { from: one } : { why: 'Source?' };
}
/** Whether a source that has an index did not answer yet for a chart. */
const waits = (pair: Pair, sources: readonly Source[]) => sources.some(({ state, offers }) => state === 'reading' || (state === 'ready' && !offers.has(pairKey(pair))));
const offersOf = (pair: Pair, sources: readonly Source[]) => { const key = pairKey(pair); return sources.flatMap(source => source.offers.get(key) ?? []); };
/** The sources that a release can be from: the one that the person chose, else each that has the installed version. */
export function homesOf(row: Asked, sources: readonly Source[], chosen?: string): readonly string[] {
  const pair = pairIn(row), offers = pair ? offersOf(pair, sources) : [], own = chosenIn(offers, sources, chosen);
  return own === 'gone' ? [] : own ? [own.source] : offers.filter(({ listed }) => listed).map(({ source }) => source);
}
/** The source of one release for who looks at a chart of the source `here`. Undefined: not every source answered yet. */
export function homeAt(pair: Pair, sources: readonly Source[], chosen: string | undefined, here: string): Home | undefined {
  if (waits(pair, sources)) return undefined;
  const offers = offersOf(pair, sources);
  return homeOf(offers, chosenIn(offers, sources, chosen), here);
}
/** `homesOf` for many releases: those with one chart in one version have one answer. */
export function homesIn(sources: readonly Source[], chosenFor: ChosenFor): Homes {
  const known = new Map<string, readonly string[]>();
  return row => {
    const chosen = chosenFor(row), key = `${row.chart ?? ''} ${row.version ?? ''} ${row.app ?? ''} ${row.kube ?? ''} ${chosen ?? ''}`, found = known.get(key) ?? homesOf(row, sources, chosen);
    known.set(key, found);
    return found;
  };
}
/** What the sources say together of one chart. `chosen`: the `choiceId` of the source that the person chose for the release. Only sources that all answered can say that nobody has it. */
export function updateOf(row: Asked, sources: readonly Source[], chosen?: string): Update {
  const pair = pairIn(row), none = { offers: [], chosen: false, deprecated: false };
  if (!pair) return { ...none, verdict: row.awaited ? 'Checking' : 'Unknown' };
  const asked = sources.filter(({ state }) => state !== 'registry'), offers = offersOf(pair, sources);
  if (waits(pair, sources)) return { ...none, offers, verdict: 'Checking' };
  const own = chosenIn(offers, sources, chosen), { from, why } = homeOf(offers, own), candidates = couldBe(offers);
  const deprecated = (from ? [from] : candidates).some(offer => offer.deprecated), silent = !asked.length || asked.some(({ state }) => state !== 'ready');
  const verdict = (): Verdict => {
    if (from) return from.step;
    // The chosen source is there and cannot be read at the moment: the choice stands.
    if (own === 'gone' && sources.some(source => source.state !== 'ready' && (choiceId(source) === chosen || tookId(source) === chosen))) return 'Unknown';
    if (why === 'Several sources') return candidates.some(isNewer) ? why : candidates.find(({ step }) => step !== 'Up to date')?.step ?? 'Up to date';
    return (own === 'gone' ? offers.length > 0 : offers.some(isNewer)) ? 'Source?' : silent || candidates.length ? 'Unknown' : 'Not found';
  };
  return { verdict: verdict(), offers, from, chosen: from !== undefined && from === own && isByHand(chosen), deprecated };
}
/** What is known of a chart in a registry that is no source: whether it has a tag of the installed version. */
export const taggedOffer = (source: string, has: boolean): Offer => ({ source, label: sourceLabel(source), step: 'Unknown', deprecated: false, has, listed: false });
export const refOf = (chart: string, { source, mark, newest, digest }: Offer): ChartRef | undefined => newest === undefined ? undefined : { source, mark, name: chart, version: newest, digest };

/** The newer chart of each of these releases, from its own source alone. Nothing where nobody knows which one that is, and nothing without an index on this machine. */
export function newerIn(sources: readonly Source[]) {
  const known = new Map<string, ChartRef | undefined>(), unread = sources.some(({ state }) => state === 'failed' || state === 'none');
  return (row: Asked, chosen: string | undefined): ChartRef | undefined => {
    // It can have the installed version too, and then nobody but the person knows which one it is from.
    if (unread && !chosen) return undefined;
    const key = `${row.chart ?? ''} ${row.version ?? ''} ${row.app ?? ''} ${row.kube ?? ''} ${chosen ?? ''}`;
    if (!known.has(key)) { const { from } = updateOf(row, sources, chosen); known.set(key, row.chart && from && isNewer(from) ? refOf(row.chart, from) : undefined); }
    return known.get(key);
  };
}

/** The source of a release with the chart and the version that run, under the same rule as `newerIn`, also where that one has nothing newer. */
export function sourceIn(row: Asked, sources: readonly Source[], chosen: string | undefined): (ChartRef & { readonly version: string }) | undefined {
  if (!row.chart || !row.version || (!chosen && sources.some(({ state }) => state === 'failed' || state === 'none'))) return undefined;
  const { from } = updateOf(row, sources, chosen);
  return from && (from.has || from.listed) ? { source: from.source, mark: from.mark, name: row.chart, version: row.version } : undefined;
}

export type UpdateRow = FleetRow & Update;
/** The source that a person chose for a release, as `choiceId` names it, else the one that Omniview took it from (`tookId`). */
export type ChosenFor = (row: Pick<FleetRow, 'cluster' | 'namespace' | 'name' | 'chart' | 'firstDeployed' | 'origin'> & { readonly revision?: number | undefined }) => string | undefined;
/** The releases that have something to say, the largest step first. */
export function updateRows(rows: readonly FleetRow[], sources: readonly Source[], chosenFor: ChosenFor, holdOf: HoldOf = nobody) {
  const answers = new Map<string, Update>();
  const of = (row: FleetRow) => {
    const chosen = chosenFor(row), key = `${row.chart ?? ''} ${row.version ?? ''} ${row.app ?? ''} ${row.kube ?? ''} ${chosen ?? ''} ${String(row.awaited === true)}`, known = answers.get(key) ?? updateOf(row, sources, chosen);
    answers.set(key, known);
    return known;
  };
  const all = rows.filter(({ status }) => status !== 'Uninstalled').map((row): UpdateRow => {
    const update = of(row), hold = update.verdict === 'Up to date' ? undefined : holdOf(row);
    // Nothing is offered for one that a person holds. It stays in sight, so that somebody can let it go.
    return { ...row, ...update, verdict: hold === 'unsure' ? 'Checking' : hold && update.verdict !== 'Checking' ? 'Held' : update.verdict };
  });
  const told = all.filter(({ verdict, deprecated }) => deprecated || (verdict !== 'Up to date' && verdict !== 'Checking'));
  const checking = all.reduce((sum, { verdict }) => sum + Number(verdict === 'Checking'), 0);
  return { rows: told, checking: checking > 0, current: all.length - told.length - checking, total: all.length };
}
export const countOf = (rows: readonly UpdateRow[], test: (row: UpdateRow) => boolean) => rows.reduce((sum, row) => sum + Number(test(row)), 0);

/** One step of one chart, and the releases that would take it. */
export type UpdateGroup = { readonly rows: readonly UpdateRow[]; readonly clusters: number; readonly open: boolean };
/** A line of the table: a group, or a release of one that is unfolded. */
export type UpdateLine = UpdateRow & { readonly group?: UpdateGroup | undefined };
const order = new Map<Verdict, number>(verdicts.map((word, index) => [word, index]));
/** The largest step first, then the one that the most releases wait for. */
export function groupLines(rows: readonly UpdateRow[], isOpen: (key: string) => boolean): readonly UpdateLine[] {
  const groups = new Map<string, UpdateRow[]>();
  for (const row of rows) {
    const { chart, version, verdict, from, offers, deprecated } = row, key = JSON.stringify([chart, version, verdict, from?.source, from?.newest, deprecated, from ? [] : offers.map(({ source }) => source)]);
    const group = groups.get(key);
    if (group) group.push(row); else groups.set(key, [row]);
  }
  return [...groups].sort(([a, one], [b, other]) => order.get(one[0].verdict)! - order.get(other[0].verdict)! || other.length - one.length || (a < b ? -1 : 1)).flatMap(([key, members]): readonly UpdateLine[] => {
    const open = isOpen(key), head: UpdateLine = { ...members[0], key, group: { rows: members, clusters: new Set(members.map(({ cluster }) => cluster)).size, open } };
    return open ? [head, ...members] : [head];
  });
}
