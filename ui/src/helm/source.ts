import type { IdentityRef } from '@omniviewdev/kit';
import { detailStateOf, useBinding, useConnectionReadiness, valueToJSON, type BindingProjection, type ConnectionReadinessPhase, type DataState, type HostRecord, type ReadBinding } from '@omniviewdev/runtime/ui/v2';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { oldestRead } from './live';
import { runOf } from './operations';
import { OLD_AFTER } from './record';
import { follows, inNamespaces, once, oneIn, openingOf, RELEASE_VISUAL, releasesOf, type ReleaseBinding } from './releases';
import { isBroken, readingOf, type Snapshot } from './snapshot';
import { denied, known, unknown, type Asked, type Connection, type Known, type ReleaseRow, valueOf } from './views/facts';

const empty: readonly ReleaseRow[] = [];

const storedElsewhere = 'Not supported: HELM_DRIVER=sql';

const LOGIN_EXPIRED = 'Login expired';
/** The cluster refused the login itself. No other right and no narrower read helps. */
const isExpired = ({ phase, error }: DataState): boolean => phase === 'denied' && error?.code === 'UNAUTHORIZED';
/** The person may not know it any more, or it was of something else. */
export const withdrawn = ({ phase }: DataState): boolean => phase === 'denied' || phase === 'not-found' || phase === 'replaced';

const NOT_RESPONDING = 'Not responding', NOT_RUNNING = 'Plugin not running';
const faults: ReadonlyMap<string, string> = new Map([
  ['UNAVAILABLE', NOT_RESPONDING], ['TIMEOUT', NOT_RESPONDING], ['CONNECTION_ERROR', NOT_RESPONDING], ['OWNER_UNAVAILABLE', NOT_RUNNING],
  ['CERTIFICATE_ERROR', 'Certificate problem'], ['CONNECTION_NOT_STARTED', 'Not connected'], ['UNSUPPORTED', 'Not supported'],
]);
/** Why nobody vouches for what a read holds, in a word or two. Undefined: nothing is wrong, or it is a right that is missing. */
export function faultOf(state: DataState): string | undefined {
  if (isExpired(state)) return LOGIN_EXPIRED;
  if (state.phase !== 'failed' && state.phase !== 'unavailable') return undefined;
  return faults.get(state.error?.code ?? '') ?? 'Read failed';
}
/** The same as a sentence about `what`. The runtime has one for each reason that it knows, and one that names neither what nor why. */
function whyOf(state: DataState, what: string): string {
  const fault = faultOf(state);
  if (fault === NOT_RESPONDING) return 'Cluster not responding';
  if (fault === NOT_RUNNING) return fault;
  const told = detailStateOf(state), message = 'message' in told ? told.message?.replace(/\.$/, '') : undefined;
  return !message || message === 'This data could not be read' ? `${what} could not be read` : message;
}

// `rows` is what the host last answered, or undefined when it does not verify. Rows stay
// on screen while the host reads again or after a read fails, and never after a denial.
export function snapshotOf(state: DataState, rows: readonly ReleaseRow[] | undefined, needs: string, problem?: string): Snapshot {
  const held = { rows: rows && !withdrawn(state) ? rows : empty, complete: false, partial: false, silent: false };
  if (problem === LOGIN_EXPIRED || (!problem && isExpired(state))) return { ...held, state: { kind: 'failed', message: LOGIN_EXPIRED, login: true } };
  if (problem || (state.phase === 'ready' && !rows)) {
    return { ...held, state: { kind: 'failed', message: problem ?? 'Could not be verified' } };
  }
  switch (state.phase) {
    case 'ready': {
      // The host follows a source that no longer knows whether it is whole: the cluster behind it went quiet, and the backend asks again.
      const silent = state.freshness === 'live' && state.coverage === 'unknown';
      return { ...held, complete: state.coverage === 'complete' && !state.truncated, partial: state.coverage !== 'complete' && !silent, silent, state: { kind: 'ready' } };
    }
    case 'idle': case 'loading': return { ...held, state: { kind: held.rows.length ? 'ready' : 'loading' } };
    case 'denied': return { ...held, state: { kind: 'denied', needs, message: 'No access' } };
    default: {
      // The host keeps the code of a failure and not its text. A list of releases has one reason for this code.
      if (state.error?.code === 'UNSUPPORTED') return { ...held, state: { kind: 'failed', message: storedElsewhere } };
      return { ...held, state: { kind: 'failed', message: whyOf(state, 'The releases') } };
    }
  }
}

/** `away`: the connection does not answer, so the host holds nothing for it. `revoked`: the login or the right to it is gone. */
export type Reach = 'there' | 'away' | 'revoked';
function reachOf(phase: ConnectionReadinessPhase): Reach {
  return phase === 'checking' || phase === 'connecting' || phase === 'connected' ? 'there' : phase === 'disconnected' || phase === 'error' ? 'away' : 'revoked';
}

/** Reading the same again does not change these. */
const lasting: readonly string[] = ['UNSUPPORTED', 'RESOURCE_LIMIT', 'INVALID_REQUEST', 'INVALID_INPUT'];
const FIRST_PAUSE = 2000, LONGEST_PAUSE = 60_000;
/**
 * Reads a source again after it failed. The host opens one again by itself only when its stream was cut; one that ended with an error waits for somebody to ask.
 * The pause grows, and starts from the beginning when the source has held for as long as the longest one.
 */
function useReopened({ phase, error }: DataState, reach: Reach, refresh: () => Promise<void>) {
  const read = useRef(refresh), tries = useRef(0);
  useEffect(() => { read.current = refresh; }, [refresh]);
  const [asked, setAsked] = useState(0);
  const broken = reach === 'there' && (phase === 'failed' || phase === 'unavailable') && !lasting.includes(error?.code ?? '');
  useEffect(() => {
    if (phase !== 'ready') return;
    const timer = window.setTimeout(() => { tries.current = 0; }, LONGEST_PAUSE);
    return () => { window.clearTimeout(timer); };
  }, [phase]);
  useEffect(() => {
    if (!broken) return;
    const timer = window.setTimeout(() => {
      tries.current += 1;
      const settled = () => { setAsked(count => count + 1); };
      read.current().then(settled, settled);
    }, Math.min(FIRST_PAUSE * 2 ** tries.current, LONGEST_PAUSE));
    return () => { window.clearTimeout(timer); };
  }, [broken, asked]);
}

// The runtime keeps a binding's records through a denial. Forget them until the host
// delivers again, so that a later read in progress cannot bring them back on screen.
// It drops them with a connection that went away. Those are kept: they are the last that was read, and the page says so.
function useAnswer(binding: ReleaseBinding | undefined, fields: BindingProjection | undefined, reach: Reach) {
  const { data, state, generation, refresh } = useBinding(binding, fields);
  useReopened(state, reach, refresh);
  // A binding that ends is a key of its own, so what was lost under the last one stays with that one.
  const key = JSON.stringify(binding) ?? '';
  const [lost, setLost] = useState<{ key: string; generation: number }>();
  const [last, setLast] = useState<{ key: string; data: readonly HostRecord[] }>();
  const gone = withdrawn(state) || reach === 'revoked';
  if (gone && (lost?.key !== key || lost.generation !== generation)) setLost({ key, generation });
  const held = generation > 0 && !gone && (lost?.key !== key || generation > lost.generation);
  const answer = held ? data : undefined;
  if (gone ? last : binding && answer && state.phase === 'ready' && (last?.data !== answer || last.key !== key)) setLast(gone ? undefined : { key, data: answer! });
  const waits = reach === 'away' || state.phase === 'loading' || state.phase === 'idle' || state.phase === 'failed' || state.phase === 'unavailable';
  return { records: waits && !answer?.length && !gone && last?.key === key ? last.data : answer, state, refresh };
}

/** The clock of a page, for ages. It moves twice a minute, and each second while the newest of what is shown is younger than a minute. It is never behind that. `counting`: it moves each second in any case. */
export function useNow(newest?: string, counting = false): string {
  const [now, setNow] = useState(() => new Date().toISOString());
  const young = counting || (newest !== undefined && Date.parse(now) - Date.parse(newest) < 60_000);
  useEffect(() => {
    const tick = () => { setNow(new Date().toISOString()); }, timer = window.setInterval(tick, young ? 1000 : 30_000);
    // A tab that is hidden has no clock, and begins this again when it is shown.
    const shown = window.setTimeout(tick, 0);
    window.addEventListener('focus', tick);
    return () => { window.clearInterval(timer); window.clearTimeout(shown); window.removeEventListener('focus', tick); };
  }, [young]);
  return newest && Date.parse(newest) > Date.parse(now) ? newest : now;
}
/** The latest of some moments. */
export const newestOf = (moments: readonly (string | undefined)[]) => moments.reduce((last, at) => at && (!last || Date.parse(at) > Date.parse(last)) ? at : last, undefined);

const placesOf = (binding: ReleaseBinding | undefined): string => {
  const names = binding?.scope[0].match === 'oneOf' ? binding.scope[0].values : [];
  return names.length ? names.join(', ') : 'every namespace';
};

/** The first of these reads that is not refused. A read that follows is refused as a whole where only the watch is, so the same one is asked for once before a narrower one. */
export function useAllowed(wide: ReleaseBinding | undefined, instead: readonly string[], fields: BindingProjection | undefined, reach: Reach) {
  const first = useAnswer(wide, fields, reach);
  const refused = first.state.phase === 'denied' && !isExpired(first.state);
  const again = useMemo(() => wide && refused && follows(wide) ? once(wide) : undefined, [wide, refused]);
  const second = useAnswer(again, fields, reach);
  const none = refused && (!again || (second.state.phase === 'denied' && !isExpired(second.state)));
  const narrow = none && wide?.scope[0].match === 'any' && instead.length ? instead : undefined;
  const own = useMemo(() => wide && narrow ? inNamespaces(wide, narrow) : undefined, [wide, narrow]);
  const third = useAnswer(own, fields, reach);
  const ownRefused = third.state.phase === 'denied' && !isExpired(third.state);
  const ownAgain = useMemo(() => own && ownRefused && follows(own) ? once(own) : undefined, [own, ownRefused]);
  const fourth = useAnswer(ownAgain, fields, reach);
  return ownAgain ? { ...fourth, binding: ownAgain, narrow } : own ? { ...third, binding: own, narrow } : again ? { ...second, binding: again, narrow } : { ...first, binding: wide, narrow };
}

/** Since when a source follows nothing, as one of its rows says. A window learns the coverage of a source when it opens it and not when that changes, so the row is what counts afterwards. */
const quietSince = (rows: readonly ReleaseRow[] | undefined) => rows?.find(row => row.quiet)?.quiet;
/** Whether that was said of this read and is over. */
function useAwake(quiet: string | undefined, key: string): boolean {
  const [seen, setSeen] = useState<string>();
  if (quiet && seen !== key) setSeen(key);
  return !quiet && seen === key;
}

const moment = () => new Date().toISOString();
/** Since when nobody vouches for the last answer. A sound one ends it, and the host reading again does not. */
function useLost(broken: boolean, answered: boolean, key: string): string | undefined {
  const sound = answered && !broken;
  const [lost, setLost] = useState<{ readonly key: string; readonly since: string }>();
  if (broken ? lost?.key !== key : sound && lost) setLost(broken ? { key, since: moment() } : undefined);
  return lost?.key === key && !sound ? lost.since : undefined;
}

/** When the host stopped following what it followed until then. Undefined while it does, and where it never did. */
function useLeft(live: boolean, key: string): string | undefined {
  const [seen, see] = useState<{ readonly key: string; readonly until?: string }>(), own = seen?.key === key ? seen : undefined;
  if (live ? !own || own.until !== undefined : own && own.until === undefined) see(live ? { key } : { key, until: moment() });
  return live ? undefined : own?.until;
}

/** The connection that a page reads: its key, and its name for a person. `home`: the namespace of its context. */
export type PageConnection = { readonly id: string | undefined; readonly label: string; readonly identity?: IdentityRef | undefined; readonly home?: string | undefined; /** The connections of the plugin are on their way. */ readonly pending: boolean; /** What to say where the list has no connection for this page. */ readonly unchosen?: string | undefined };
type Asking = {
  readonly fields?: BindingProjection;
  /** The namespaces to read when every namespace is refused. Without them it is the one of the context, as with Helm. */
  readonly instead?: readonly string[] | undefined;
};
/** Whether a connection answers. One that is stopped when the page opens is started once, as every page of the plugin does. One that a person stops afterwards stays stopped. */
export function useReach(plugin: string, connection: string | undefined, enabled: boolean) {
  const readiness = useConnectionReadiness({ pluginID: plugin, connectionID: connection ?? '', enabled });
  const { phase, connect } = readiness;
  const [started, setStarted] = useState(false);
  if (!started && phase !== 'disconnected' && phase !== 'checking') setStarted(true);
  const starting = !started && phase === 'disconnected';
  useEffect(() => { if (starting) void connect(); }, [starting, connect]);
  // A press alone begins a login again that was refused. A host before that has no word of its own for one.
  const { retryByPress: press = connect } = readiness as typeof readiness & { readonly retryByPress?: () => Promise<void> };
  return { readiness, press, reach: starting ? 'there' as const : reachOf(phase) };
}
/** Reads releases, and says how far to trust them. */
export function useRows(plugin: string, { id: connection, label, identity, pending, unchosen }: PageConnection, wide: ReleaseBinding | undefined, { fields, instead }: Asking = {}) {
  const { readiness, press, reach } = useReach(plugin, connection, !!wide), { phase } = readiness;
  const configured: unknown = readiness.connection?.data.namespace;
  const home = typeof configured === 'string' ? configured : '';
  const others = useMemo(() => instead ?? (home ? [home] : []), [instead, home]);
  const { records, state, refresh: refreshView, binding, narrow } = useAllowed(wide, others, fields, reach);
  const rows = useMemo(() => binding && records ? releasesOf(records, binding) : undefined, [binding, records]);

  const quiet = quietSince(rows), awake = useAwake(quiet, JSON.stringify(binding) ?? '') && state.coverage === 'unknown';
  // It is followed again. Whether it is whole comes with the next read of all of it.
  useEffect(() => { if (awake) void refreshView().catch(() => undefined); }, [awake, refreshView]);

  // A check of a connection that is not there starts nothing, and a person who asks again wants it there.
  const expired = phase === 'unauthorized' || isExpired(state), start = useCallback(async () => { await press(); await refreshView(); }, [press, refreshView]);
  const { refresh, asking, failed } = useRefresh(expired || phase !== 'connected' ? start : refreshView);
  let problem: string | undefined;
  if (!connection) problem = pending ? undefined : unchosen ?? 'Connection not found';
  else if (reach === 'away' && phase === 'disconnected') problem = 'Disconnected';
  else if (expired) problem = LOGIN_EXPIRED;
  else if (reach !== 'there') problem = readiness.message || 'Connection unavailable';
  else if (failed) problem = 'Refresh failed';

  const needs = `list secrets in ${placesOf(wide)}`;
  const snapshot = useMemo(() => snapshotOf(quiet ? { ...state, coverage: 'unknown' } : state, reach === 'revoked' ? undefined : rows, `list secrets in ${placesOf(binding)}`, problem), [state, reach, rows, quiet, binding, problem]);
  const lost = useLost(isBroken(snapshot), state.phase === 'ready', JSON.stringify(binding) ?? '');
  const newest = useMemo(() => newestOf(rows?.flatMap(row => [row.updated, valueOf(row.health)?.since]) ?? []), [rows]);
  const now = useNow(newest);
  // The clock of the page can be behind the answer that just came, and behind the moment that the source was lost.
  const latest = [now, lost ?? '', state.asOf ? new Date(state.asOf).toISOString() : ''].sort().at(-1)!;
  const live = state.phase === 'ready' && state.freshness === 'live' && !!binding && follows(binding);
  // What was followed until a moment ago is known up to then, and not only up to the read that began it.
  const left = useLeft(live, JSON.stringify(binding) ?? '');
  const at = state.asOf ? [new Date(state.asOf).toISOString(), left ?? ''].sort().at(-1)! : latest;
  const watch = binding && wide && follows(wide) && !follows(binding) ? `watch secrets in ${placesOf(binding)}` : undefined;
  const reading = useMemo(() => readingOf(snapshot, { now: latest, at, lost, live, needs: watch }), [snapshot, latest, at, lost, live, watch]);
  const id = connection ?? '';
  const named = useMemo((): Connection => ({ id, label, identity, releaseVisual: RELEASE_VISUAL }), [id, label, identity]);
  return {
    records, binding, snapshot, narrow, now: latest, reading, needs, connection: named, reach,
    refresh: binding ? refresh : undefined,
    refreshing: asking || (snapshot.rows.length > 0 && state.phase === 'loading'),
  };
}

/** Has a health that was refused asked for again: when the list is opened, and at a press. The backend knows by a read of one such release that somebody looks. Undefined: nothing is refused. */
export function useRefused(binding: ReleaseBinding | undefined, rows: readonly ReleaseRow[]): (() => void) | undefined {
  const refused = rows.find(row => row.refused || row.health.state === 'denied'), key = JSON.stringify(binding) ?? '';
  const [asked, ask] = useState<{ readonly key: string; readonly of: ReleaseBinding }>();
  if (binding && refused && asked?.key !== key) ask({ key, of: once(oneIn(binding, refused)) });
  const { refresh } = useBinding(asked?.key === key ? asked.of : undefined);
  return refused && (() => { void refresh().catch(() => undefined); });
}

/** One press of Refresh: whether it is on its way, and whether the host refused it. */
function useRefresh(read: () => Promise<void>) {
  const [request, setRequest] = useState<{ read: () => Promise<void>; failed: boolean }>();
  async function ask() {
    const current = { read, failed: false };
    setRequest(current);
    try {
      await read();
      setRequest(active => active === current ? undefined : active);
    } catch {
      setRequest(active => active === current ? { read, failed: true } : active);
    }
  }
  const own = request?.read === read ? request : undefined;
  return { refresh: () => { void ask(); }, asking: own?.failed === false, failed: own?.failed === true };
}

/** A read that is not older than this is not asked for again. */
const RECENT = 10_000;

/**
 * The live objects of one release, and whether they are of now: the host follows them. Where only following them is refused they are read once. Then a person can ask for them again,
 * and a page that comes back into sight asks by itself when what it shows is old.
 */
export function useLive(binding: ReleaseBinding | undefined, reach: Reach) {
  const { records, state, refresh: read } = useAnswer(binding, undefined, reach);
  const { refresh, asking, failed } = useRefresh(read);
  const rows = useMemo(() => binding && records ? releasesOf(records, binding) : undefined, [binding, records]);
  const { asOf } = state;
  const wanted = !!binding && follows(binding), live = state.phase === 'ready' && state.freshness === 'live';
  const quiet = quietSince(rows), key = JSON.stringify(binding) ?? '', awake = useAwake(quiet, key);
  // The backend follows the releases that were opened last. An older one stays as it was until somebody reads it: the window that a person is at does that.
  const lapsed = wanted && state.phase === 'ready' && (quiet !== undefined || state.coverage === 'unknown');
  const [reviving, setReviving] = useState(false);
  if (reviving && !lapsed) setReviving(false);
  // The host keeps a source open for a while after its page is closed. What no watch tells about is as old as that then, and a read of the release has the backend look at it again.
  const [doubted, setDoubted] = useState(false), opened = useRef<string>(undefined);
  useEffect(() => {
    if (!wanted || !rows?.length || opened.current === key) return;
    opened.current = key;
    const at = oldestRead(records?.[0]?.record.body);
    setDoubted(at !== undefined && Date.now() - Date.parse(at) >= RECENT);
  }, [wanted, rows, records, key]);
  useBinding(useMemo(() => doubted && binding ? openingOf(binding) : undefined, [doubted, binding]));
  const [pressed, setPressed] = useState(false);
  const { refresh: revive, state: revival } = useAnswer(useMemo(() => (reviving || pressed) && binding ? once(binding) : undefined, [reviving, pressed, binding]), undefined, reach);
  const resting = lapsed && (quiet !== undefined || !(awake || (reviving && revival.phase === 'ready')));
  const broken = failed || reach !== 'there' || state.phase === 'failed' || state.phase === 'unavailable' || (wanted && state.phase === 'ready' && (state.freshness === 'stale' || resting));
  const lost = useLost(broken, state.phase === 'ready', key);
  const answer = useMemo((): Known<unknown> => {
    const why = whyOf(state, 'The live state');
    if (rows?.length) { const { body } = records![0].record; return broken || lost ? { state: 'stale', value: body, since: lost ?? '' } : known(body); }
    if (isExpired(state)) return { ...unknown('The cluster did not accept the login'), word: LOGIN_EXPIRED };
    if (state.phase === 'denied') return denied('read access to the objects of the release');
    return broken ? unknown(why) : { ...unknown('The state of the workloads is not read yet'), word: 'Loading' };
  }, [rows, records, state, broken, lost]);
  useEffect(() => {
    if (!resting) return;
    // The read runs when its binding opens, and again each time that a person comes back to the window.
    const look = () => { if (document.hasFocus()) setReviving(true); };
    const again = () => { look(); if (document.hasFocus()) void revive().catch(() => undefined); };
    const timer = window.setTimeout(again, 0);
    window.addEventListener('focus', again);
    return () => { window.clearTimeout(timer); window.removeEventListener('focus', again); };
  }, [resting, revive]);
  const old = !wanted && binding !== undefined && asOf !== undefined;
  useEffect(() => {
    if (!old) return;
    const look = () => { if (document.visibilityState === 'visible' && Date.now() - new Date(asOf).getTime() > OLD_AFTER) refresh(); };
    window.addEventListener('focus', look);
    document.addEventListener('visibilitychange', look);
    return () => { window.removeEventListener('focus', look); document.removeEventListener('visibilitychange', look); };
  }, [old, asOf, refresh]);
  // What is followed comes by itself. A right that was refused does not, so a press asks for that.
  const lookAgain = useCallback(() => { setPressed(true); void revive().catch(() => undefined); }, [revive]), followed = wanted && live && !resting;
  return { answer, followed, refresh: followed ? lookAgain : refresh, refreshing: asking || (rows !== undefined && rows.length > 0 && state.phase === 'loading') };
}

/** One question that a person asked. `read` finds the answer, and says when it is about something else. */
export const useAsked = <T>(binding: ReadBinding | undefined, needs: string, read: (body: unknown) => Known<T> | undefined): Asked<T> => useAskedAgain(binding, needs, read).answer;
/** The same, for an answer that can be another one a moment later. */
export function useAskedAgain<T>(binding: ReadBinding | undefined, needs: string, read: (body: unknown, at?: string) => Known<T> | undefined): { readonly answer: Asked<T>; readonly again: () => void } {
  const { data, state, refresh } = useBinding(binding);
  const again = useCallback(() => { void refresh().catch(() => undefined); }, [refresh]);
  const answer = useMemo((): Asked<T> => {
    switch (state.phase) {
      case 'idle': case 'loading': return { state: 'reading' };
      case 'ready': return data === undefined ? { state: 'reading' } : read(valueToJSON(data), state.asOf ? new Date(state.asOf).toISOString() : undefined) ?? unknown('The answer could not be verified');
      case 'denied': return isExpired(state) ? unknown(LOGIN_EXPIRED) : denied(needs);
      case 'not-found': return { state: 'absent', reason: 'Helm no longer stores it' };
      default: {
        const { code } = state.error ?? {};
        return unknown(code === 'UNSUPPORTED' ? 'The stored record cannot be read' : code === 'RESOURCE_LIMIT' ? 'The stored record is too large to look into' : whyOf(state, 'The stored record'));
      }
    }
  }, [data, state, needs, read]);
  return { answer, again };
}

/** What is known of a run, and how far to trust it. `none`: the source answered, and it has nothing. `lost`: nobody follows it now, and `run` is the last that was seen. */
export type RunReading = { readonly state: 'reading' | 'live' | 'none' } | { readonly state: 'lost'; readonly since?: string | undefined; readonly reason: string } | { readonly state: 'denied' };
/** The run of one release as it goes. */
export function useRun(binding: ReleaseBinding | undefined, reach: Reach) {
  const { records, state, refresh: readAgain } = useAnswer(binding, undefined, reach);
  const { refresh } = useRefresh(readAgain);
  const [namespaces, names] = binding?.scope ?? [], namespace = namespaces?.match === 'oneOf' ? namespaces.values[0] : undefined, name = names?.match === 'oneOf' ? names.values[0] : undefined;
  // While the host follows more runs than this one, its answer can hold those of other releases too, and in any order.
  const record = records?.find(({ record: { reference: { address } } }) => address.id === name && address.scope[0]?.value === namespace);
  const read = useMemo(() => record && namespace !== undefined && name !== undefined ? runOf(record.record.body, { namespace, name }) : undefined, [namespace, name, record]);
  const broken = reach !== 'there' || state.phase === 'failed' || state.phase === 'unavailable' || (state.phase === 'ready' && (state.freshness === 'stale' || (record !== undefined && !read)));
  const since = useLost(broken, state.phase === 'ready', JSON.stringify(binding) ?? '');
  const reading = useMemo((): RunReading => {
    if (isExpired(state)) return { state: 'lost', since, reason: LOGIN_EXPIRED };
    if (state.phase === 'denied') return { state: 'denied' };
    if (broken || since) {
      return { state: 'lost', since, reason: reach !== 'there' ? 'The connection is not open' : record && !read ? 'The answer about the run could not be verified' : faultOf(state) ? whyOf(state, 'The run') : 'The run is not followed now' };
    }
    return { state: state.phase !== 'ready' && !read ? 'reading' : read ? 'live' : 'none' };
  }, [state, broken, since, reach, record, read]);
  return { run: read, record, reading, refresh };
}
