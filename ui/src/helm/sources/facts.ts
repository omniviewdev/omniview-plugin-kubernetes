import { count, amountOf, each, instant, members, textOf } from '../fields';
import { face, type Face } from '../views/words';

// What the plugin says of the places that charts come from, and the short words for it. A login is in none of it.

export const SOURCES_PAGE = 'helm-sources';

const kinds = { repository: 'Repository', registry: 'Registry', hub: 'Catalog' } as const;
export type Kind = keyof typeof kinds;
export const kindWord = (kind: Kind) => kinds[kind];
/** The list of the sources that installed charts are compared with: all but Artifact Hub. */
export const comparedSources = { page: SOURCES_PAGE, params: { kind: [kinds.repository, kinds.registry].join(',') } } as const;
const isKind = (value: unknown): value is Kind => value === 'repository' || value === 'registry' || value === 'hub';

export type Login = {
  readonly state: 'none' | 'stored' | 'helper' | 'refused' | 'unknown';
  /** It stands readable in a file. */
  readonly plain: boolean;
  readonly place: string; readonly helper: string;
  /** Where a new login goes, in the words that the host shows when it asks. */
  readonly store: string; readonly storePlain: boolean;
  /** Other sources that have the same login. */
  readonly shared: number;
  /** Docker has the same login, or nobody can tell. */
  readonly docker: boolean;
  /** Another address that asked for the login and did not get it. */
  readonly heldBack?: string | undefined;
  /** Other addresses that get it. */
  readonly allowed: readonly string[];
};
export type Source = {
  readonly id: string; readonly kind: Kind; readonly name: string; readonly host: string;
  /** Without anything that can be a token. This one is copied and sent. */
  readonly address: string;
  /** A part of the address only can be a token, so the person can see it. */
  readonly masked: boolean;
  /** The address for the person, once it was asked for. */
  readonly clear?: string | undefined;
  readonly state: 'never' | 'ok' | 'stale' | 'failing'; readonly cause: string;
  readonly checked?: string | undefined; readonly fetched?: string | undefined; readonly charts?: number | undefined;
  readonly login: Login;
  readonly tls: { readonly insecure: boolean; readonly plainHttp: boolean; readonly ca: boolean; readonly clientCertificate: boolean; readonly allHosts: boolean };
  /** Another source or a well-known one whose name this one has or resembles. */
  readonly imitates?: string | undefined;
  readonly keptIn: 'helm' | 'omniview'; readonly revision: string;
};
/** Artifact Hub has nothing to refresh or to change. */
export const isFixed = ({ kind }: Source) => kind === 'hub';
/** A repository that Helm does not have is one of an installed public chart, and has no login. */
export const takesLogin = ({ kind, keptIn }: Source) => kind === 'registry' || (kind === 'repository' && keptIn === 'helm');

const states: readonly Source['state'][] = ['never', 'ok', 'stale', 'failing'], logins: readonly Login['state'][] = ['none', 'stored', 'helper', 'refused', 'unknown'];
/** A source out of a record, or nothing when it is not one. */
export function sourceIn(body: unknown): Source | undefined {
  const fields = members(body), login = members(fields?.login), tls = members(fields?.tls);
  const id = textOf(fields?.id), name = textOf(fields?.name), state = states.find(item => item === fields?.state), signed = logins.find(item => item === login?.state);
  if (!fields || !login || !tls || !id || !name || !state || !signed || !isKind(fields.kind)) return undefined;
  return {
    id, name, state, kind: fields.kind, address: textOf(fields.address) ?? '', masked: fields.masked === true, host: textOf(fields.host) ?? '', cause: textOf(fields.cause) ?? '',
    checked: instant(fields.checkedAt), fetched: instant(fields.fetchedAt), charts: amountOf(fields.charts), imitates: textOf(fields.imitates),
    keptIn: fields.keptIn === 'omniview' ? 'omniview' : 'helm', revision: textOf(fields.revision) ?? '',
    login: { state: signed, plain: login.plain === true, place: textOf(login.place) ?? '', helper: textOf(login.helper) ?? '', store: textOf(login.store) ?? '', storePlain: login.storePlain === true, shared: count(login.shared),
      docker: login.docker === true, heldBack: textOf(login.heldBack) || undefined, allowed: Array.isArray(login.allowed) ? login.allowed.filter(item => typeof item === 'string') : [] },
    tls: { insecure: tls.insecure === true, plainHttp: tls.plainHttp === true, ca: tls.ca === true, clientCertificate: tls.clientCertificate === true, allHosts: tls.allHosts === true },
  };
}

/** Every source, in the order of the files that name them. */
export function sourcesIn(body: unknown): readonly Source[] | undefined {
  const list = members(body)?.sources;
  return Array.isArray(list) ? each(list, sourceIn) : undefined;
}

export const seen = ({ address, clear }: Source) => clear ?? address;
/** The addresses for the person, by the id of a source. */
export function addressesIn(body: unknown): ReadonlyMap<string, string> | undefined {
  const all = members(members(body)?.addresses);
  return all && new Map(Object.entries(all).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}
/** An address as a change takes it, with the word for what is masked. */
export function takenIn(body: unknown): { readonly address: string; readonly place?: string | undefined } | undefined {
  const fields = members(body), address = textOf(fields?.address);
  return address ? { address, place: textOf(fields?.place) } : undefined;
}

/** What came of a request. The plugin has these words for a cause, and one that is not here is only a failure. */
const causes: Readonly<Record<string, string>> = {
  login: 'Login needed', refused: 'Login refused', helper: 'Credential helper failed', certificate: 'Certificate not trusted', clientCertificate: 'Certificate file not read',
  timeout: 'Timed out', unreachable: 'Not reachable', private: 'Leads to private address', linkLocal: 'Link-local address', redirect: 'Unsafe redirect',
  notFound: 'Nothing at this address', notSource: 'Not a chart source', tooLarge: 'Index too large', server: 'Server error', files: 'Cache not writable', stopped: 'Stopped', plain: 'Login needs encryption', open: 'No login needed', reader: 'Index not read', browser: 'Needs a browser login', elsewhere: 'Login needed at another server',
};
export const causeWord = (cause: string) => causes[cause] ?? 'Failed';
/** With the other server that wants the login, where one does. */
export const causeText = (cause: string, at?: string) => cause === 'elsewhere' && at ? `Login needed at ${at}` : causeWord(cause);
/** Another login can help. */
export const wantsLogin = (cause: string) => cause === 'login' || cause === 'refused' || cause === 'browser';
export const causeFace = (cause: string) => face(cause === 'stopped' ? 'stopped' : cause === 'login' ? 'attention' : 'error', causeWord(cause));

/** How far a refresh of one source is: `waiting`, `running`, `ok` or a cause. */
export type Progress = { readonly running: boolean; readonly total: number; readonly waiting: number; readonly of: ReadonlyMap<string, string> };
export function progressIn(body: unknown): Progress | undefined {
  const fields = members(body), sources = members(fields?.sources);
  if (!fields || !sources) return undefined;
  return { running: fields.running === true, total: count(fields.total), waiting: count(fields.waiting), of: new Map(Object.entries(sources).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) };
}
export function faceOf({ state, kind, cause }: Source, going?: string): Face {
  if (going === 'running') return { role: 'progress', label: 'Refreshing', motion: 'auto' };
  if (state === 'failing') return causeFace(cause);
  if (state === 'stale') return face('attention', 'Out of date');
  if (state === 'ok') return face('healthy', kind === 'registry' ? 'Reachable' : 'Up to date');
  return kind === 'hub' ? face('stopped', 'Asked on search') : face('stopped', kind === 'registry' ? 'Not checked' : 'Not fetched');
}
export const stateRank = ({ state, cause }: Source) => state === 'failing' ? (cause === 'login' ? 1 : 0) : state === 'stale' ? 2 : state === 'never' ? 3 : 4;
export const loginWord = ({ state, helper }: Login) => state === 'none' ? 'None' : state === 'refused' ? 'Refused' : state === 'unknown' ? 'Unknown' : state === 'helper' ? helper || 'Helper' : 'Stored';

export type Mark = { readonly id: string; readonly label: string; readonly icon: 'shield-off' | 'shield-alert' | 'copy' | 'globe' };
/** What a person should see before they trust a source. */
export const marksOf = ({ tls, imitates, login }: Source): readonly Mark[] => [
  ...(tls.insecure ? [{ id: 'insecure', label: 'Certificate not verified', icon: 'shield-off' } as const] : []),
  ...(tls.plainHttp ? [{ id: 'plain', label: 'No encryption', icon: 'shield-alert' } as const] : []),
  ...(tls.allHosts && login.state !== 'none' ? [{ id: 'hosts', label: 'Login sent to all hosts', icon: 'globe' } as const] : []),
  ...(login.heldBack ? [{ id: 'held', label: 'Login not sent: other address', icon: 'shield-alert' } as const] : []),
  ...(imitates ? [{ id: 'imitates', label: `Not the known ${imitates}`, icon: 'copy' } as const] : []),
];

/** What is at an address that a person typed. */
export type Found = {
  readonly kind: Kind; readonly address: string; /** The address for the person. */ readonly clear: string; readonly name: string; readonly cause: string; readonly charts?: number | undefined; /** The one chart that this address is. */ readonly chart?: string | undefined; /** The version that stood behind the address. */ readonly version?: string | undefined; readonly exists?: string | undefined; readonly imitates?: string | undefined;
  readonly plainHttp: boolean; readonly store: string; readonly storePlain: boolean;
  /** Stands for a login that was tried. It is not the login. */
  readonly check?: string | undefined;
  /** Stands for the whole address, when a token in it is not shown. */
  readonly place?: string | undefined;
  /** A login was typed, and the server asks for none. */
  readonly open: boolean;
  /** A registry that gives nothing without a login, which says too little: one with public charts answers so too. */
  readonly unsure: boolean;
  /** Another server that it led to and that wants a login. */
  readonly at?: string | undefined;
};
export function foundIn(body: unknown): Found | undefined {
  const fields = members(body), address = textOf(fields?.address);
  if (!fields || !address || !isKind(fields.kind)) return undefined;
  return { kind: fields.kind, address, clear: textOf(fields.clear) ?? address, name: textOf(fields.name) ?? '', cause: textOf(fields.cause) ?? '', charts: amountOf(fields.charts), chart: textOf(fields.chart) || undefined, version: textOf(fields.version) || undefined, exists: textOf(fields.exists), imitates: textOf(fields.imitates), plainHttp: fields.plainHttp === true, store: textOf(fields.store) ?? '', storePlain: fields.storePlain === true, check: textOf(fields.check), place: textOf(fields.place), open: fields.open === true, unsure: fields.unsure === true, at: textOf(fields.at) };
}
export type Tried = { readonly cause: string; readonly address: string; readonly store: string; readonly check?: string | undefined; readonly at?: string | undefined };
export function triedIn(body: unknown): Tried | undefined {
  const fields = members(body), address = textOf(fields?.address);
  return fields && address ? { cause: textOf(fields.cause) ?? '', address, store: textOf(fields.store) ?? '', check: textOf(fields.check), at: textOf(fields.at) } : undefined;
}
export type Suggestion = { readonly name: string; readonly address: string; readonly about: string };
export const suggestionsIn = (body: unknown): readonly Suggestion[] => each(members(body)?.suggestions, item => {
  const name = textOf(item.name), address = textOf(item.address);
  return name && address ? { name, address, about: textOf(item.about) ?? '' } : undefined;
});
