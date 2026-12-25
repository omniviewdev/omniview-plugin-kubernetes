import { each, instant, members, textOf } from '../fields';

import type { ChartRef } from './links';
import type { FleetRow, Homes } from './rows';

// What the sources have of the charts that run. Helm does not store where a chart came from, so a source is taken for the one of a release only when it has the installed version too. In every other case the person says which one it is.

const steps = { major: 'Major', minor: 'Minor', patch: 'Patch', current: 'Up to date', preRelease: 'Only pre-releases', unknown: 'Unknown' } as const;
export type Step = (typeof steps)[keyof typeof steps];
/** What one source has under the name of a chart. */
export type Offer = { readonly source: string; readonly newest?: string | undefined; readonly app?: string | undefined; readonly step: Step; readonly deprecated: boolean; /** It has a version of the same number. */ readonly has: boolean; /** That is the installed one, with the same version of the app where both state one. A registry never proves it. */ readonly listed: boolean };
export const isNewer = ({ step, newest }: Offer) => newest !== undefined && (step === 'Major' || step === 'Minor' || step === 'Patch');

export type Pair = { readonly name: string; readonly version: string; /** The version of the app that the installed chart states. */ readonly app?: string | undefined };
export const pairKey = ({ name, version, app = '' }: Pair) => `${name} ${version} ${app}`;
const pairIn = ({ chart, version, app }: Pick<FleetRow, 'chart' | 'version' | 'app'>): Pair | undefined => chart && version ? { name: chart, version, app } : undefined;
/** Every chart that runs, once for each version. */
export function pairsOf(rows: readonly FleetRow[]): readonly Pair[] {
  const pairs = new Map<string, Pair>();
  for (const row of rows) { const pair = pairIn(row); if (pair) pairs.set(pairKey(pair), pair); }
  return [...pairs].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, pair]) => pair);
}

export type Source = {
  /** `repo:<name>` or `oci:<host>/<path>`, as the parts of the module name a source to each other. */
  readonly id: string; readonly address: string;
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
    // What is asked for and not named is not there. Of a source that is not read, or of a registry, nobody can say that.
    const offers = new Map<string, Offer | undefined>(state === 'ready' ? asked.map(pair => [pairKey(pair), undefined]) : []);
    for (const one of item.installed) {
      const fields = members(one), pair = typeof fields?.at === 'number' ? asked[fields.at] : undefined, step = Object.entries(steps).find(([word]) => word === fields?.step)?.[1];
      if (!fields || !pair || pair.name !== fields.name || pair.version !== fields.version || !step) return undefined;
      offers.set(pairKey(pair), { source: id, newest: textOf(fields.newest), app: textOf(fields.appVersion), step, deprecated: fields.deprecated === true, has: fields.has === true, listed: fields.listed === true });
    }
    return { id, address: textOf(item.address) ?? '', state, fetched: instant(item.fetched), offers };
  });
  return found.length === all.length ? found : undefined;
}
/** Two answers about other charts as one. A source that is in one of them alone is left out. */
export const mergedSources = (one: readonly Source[], other: readonly Source[]): readonly Source[] =>
  one.flatMap(source => { const more = other.find(({ id }) => id === source.id); return more ? [{ ...more, offers: new Map([...source.offers, ...more.offers]) }] : []; });

export const verdicts = ['Major', 'Minor', 'Patch', 'Several sources', 'Source?', 'Checking', 'Unknown', 'Only pre-releases', 'Not found', 'Up to date'] as const;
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
type Asked = Pick<FleetRow, 'chart' | 'version' | 'app' | 'awaited'>;
/** A short hash (FNV-1a, 64 bits) that tells one address from another without showing it: a path can hold a key. The host gives no login or query with an address. */
export function addressMark(address: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(address)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return hash.toString(16).padStart(16, '0');
}
/** What a choice is of: a source and its address, because another source can take the name. */
export const choiceId = ({ id, address }: Pick<Source, 'id' | 'address'>) => `${id} ${addressMark(address)}`;
/** What the source that the person chose has. */
function chosenIn(offers: readonly Offer[], sources: readonly Source[], chosen: string | undefined): Offer | undefined {
  const source = chosen === undefined ? undefined : sources.find(item => choiceId(item) === chosen);
  return source && offers.find(offer => offer.source === source.id);
}
const offersOf = (pair: Pair, sources: readonly Source[]) => { const key = pairKey(pair); return sources.flatMap(source => source.offers.get(key) ?? []); };
/** The sources that a release can be from: the one that the person chose, else each that has the installed version. */
export function homesOf(row: Asked, sources: readonly Source[], chosen?: string): readonly string[] {
  const pair = pairIn(row), offers = pair ? offersOf(pair, sources) : [], own = chosenIn(offers, sources, chosen);
  return own ? [own.source] : offers.filter(({ listed }) => listed).map(({ source }) => source);
}
/** `homesOf` for many releases: those with one chart in one version have one answer. */
export function homesIn(sources: readonly Source[], chosenFor: ChosenFor): Homes {
  const known = new Map<string, readonly string[]>();
  return row => {
    const chosen = chosenFor(row), key = `${row.chart ?? ''} ${row.version ?? ''} ${row.app ?? ''} ${chosen ?? ''}`, found = known.get(key) ?? homesOf(row, sources, chosen);
    known.set(key, found);
    return found;
  };
}
/** What the sources say together of one chart. `chosen`: the `choiceId` of the source that the person chose for the release. Only sources that all answered can say that nobody has it. */
export function updateOf(row: Asked, sources: readonly Source[], chosen?: string): Update {
  const pair = pairIn(row), none = { offers: [], chosen: false, deprecated: false };
  if (!pair) return { ...none, verdict: row.awaited ? 'Checking' : 'Unknown' };
  const key = pairKey(pair), asked = sources.filter(({ state }) => state !== 'registry'), offers = offersOf(pair, sources);
  if (asked.some(source => source.state === 'reading' || (source.state === 'ready' && !source.offers.has(key)))) return { ...none, offers, verdict: 'Checking' };
  const own = chosenIn(offers, sources, chosen), listed = offers.filter(offer => offer.listed), from = own ?? (listed.length === 1 ? listed[0] : undefined);
  const deprecated = (from ? [from] : listed).some(offer => offer.deprecated);
  const silent = !asked.length || asked.some(({ state }) => state !== 'ready');
  const verdict = from ? from.step : listed.length ? listed.some(isNewer) ? 'Several sources' : listed.find(({ step }) => step !== 'Up to date')?.step ?? 'Up to date'
    : offers.some(isNewer) ? 'Source?' : silent ? 'Unknown' : 'Not found';
  return { verdict, offers, from, chosen: own !== undefined, deprecated };
}
export const refOf = (chart: string, { source, newest }: Offer): ChartRef | undefined => newest === undefined ? undefined : { source, name: chart, version: newest };

export type UpdateRow = FleetRow & Update;
/** The source that a person chose for a release, as `choiceId` names it. */
export type ChosenFor = (row: Pick<FleetRow, 'cluster' | 'namespace' | 'name' | 'chart'>) => string | undefined;
/** The releases that have something to say, the largest step first. */
export function updateRows(rows: readonly FleetRow[], sources: readonly Source[], chosenFor: ChosenFor) {
  const answers = new Map<string, Update>();
  const of = (row: FleetRow) => {
    const chosen = chosenFor(row), key = `${row.chart ?? ''} ${row.version ?? ''} ${row.app ?? ''} ${chosen ?? ''} ${String(row.awaited === true)}`, known = answers.get(key) ?? updateOf(row, sources, chosen);
    answers.set(key, known);
    return known;
  };
  const all = rows.filter(({ status }) => status !== 'Uninstalled').map((row): UpdateRow => ({ ...row, ...of(row) }));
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
