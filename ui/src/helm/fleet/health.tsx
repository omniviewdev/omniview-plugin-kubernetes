import { callAction, jsonToValue, parseAppError, useResolvedResourceTarget, valueToJSON, type QueryScope } from '@omniviewdev/runtime/ui/v2';
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { each, instant, members, textOf } from '../fields';
import { healthIn } from '../live';
import { requestFor } from '../operate';
import { RELEASE_TYPE } from '../releases';
import { valueOf, type Known } from '../views/facts';
import { amount, type HealthFact } from '../views/words';

import { isKnown, standOf, type Cluster, type FleetRow } from './rows';

// The health of the releases of all clusters, read once when a person asks for it. Nothing is followed: it is of the moment of the press, and says so. Leaving the page ends a read that goes on.

export type Checked = {
  /** `slow`: it is still asked, and has not answered for long. `partial`: something of it gave no answer or is refused, so not every release was judged. */
  readonly state: 'reading' | 'slow' | 'ready' | 'partial' | 'failed'; readonly at?: string | undefined; readonly why?: string | undefined;
  /** By namespace and name, with the revision that it was judged for. */
  readonly releases: ReadonlyMap<string, { readonly revision: number; readonly health: Known<HealthFact> }>;
};
const none: Checked['releases'] = new Map();
/** The answer of one cluster. Undefined: it cannot be verified. */
export function checkedIn(body: unknown): Checked | undefined {
  const fields = members(body), at = instant(fields?.at);
  if (!at || !Array.isArray(fields?.releases)) return undefined;
  const releases = new Map<string, { readonly revision: number; readonly health: Known<HealthFact> }>();
  for (const item of each(fields.releases, item => item)) {
    const namespace = textOf(item.namespace), name = textOf(item.name);
    if (namespace && name && typeof item.revision === 'number') releases.set(`${namespace}/${name}`, { revision: item.revision, health: healthIn(item.health) });
  }
  // What was refused or gave no answer must not look like a cluster that is well.
  const whole = Array.isArray(fields.silent) && !fields.silent.length && !textOf(fields.missed) && [...releases.values()].every(({ health }) => valueOf(health) !== undefined);
  return { state: whole ? 'ready' : 'partial', at, releases };
}

type Tell = (id: string, turn: number, checked: Checked) => void;
const Checker = memo(function Checker({ plugin, id, only, names, turn, tell }: { readonly plugin: string; readonly id: string; readonly only?: string | undefined; readonly names?: string | undefined; readonly turn: number; readonly tell: Tell }): ReactNode {
  const scope = useMemo((): QueryScope => [only === undefined ? { dimension: 'namespace', match: 'any' } : { dimension: 'namespace', match: 'oneOf', values: only.split(', ') }, names === undefined ? { dimension: 'name', match: 'any' } : { dimension: 'name', match: 'oneOf', values: names.split(', ') }], [only, names]);
  const { data, error } = useResolvedResourceTarget({ pluginID: plugin, route: { connection: id }, type: RELEASE_TYPE, scope, enabled: true });
  useEffect(() => {
    if (error) tell(id, turn, { state: 'failed', why: parseAppError(error).detail, releases: none });
    if (error || !data) return;
    const controller = new AbortController(), { signal } = controller, { route, provider, authority, type, scope: of } = data.target;
    const end = (checked: Checked) => { if (!signal.aborted) tell(id, turn, checked); };
    callAction({ ...requestFor(plugin, { route, typeTarget: { provider, authority, type, scope: of } }, 'helm.releases.health', jsonToValue({})), signal }).then(
      answer => { end(checkedIn(valueToJSON(answer)) ?? { state: 'failed', why: 'Answer not verified', releases: none }); },
      (fault: unknown) => { end({ state: 'failed', why: parseAppError(fault).detail, releases: none }); });
    return () => { controller.abort(); };
  }, [plugin, id, turn, tell, data, error]);
  return null;
});

export type HealthCheck = {
  readonly check: () => void; readonly checking: boolean; /** Somebody pressed already. */ readonly asked: boolean;
  /** What came of the last press for each cluster. */
  readonly found: ReadonlyMap<string, Checked>;
  /** Has to be on the page: it reads. */
  readonly readers: ReactNode;
};
/** A cluster whose health is asked. `names`: only of the releases of these names. */
export type Checkable = Cluster & { readonly names?: string | undefined };
/** Whether something can be asked of a cluster now. What was read of one whose login is gone is not shown any more. */
const answers = ({ state }: Cluster) => state !== 'away' && state !== 'denied' && state !== 'failed';
/** Clusters that answer at the same time are told together, as their releases are. */
const TOGETHER = 100;
/** Who is asked for this long has not answered. The read goes on. */
const SLOW = 10_000;
type Told = ReadonlyMap<string, Checked & { readonly turn: number }>;
export function useHealthCheck(plugin: string, clusters: readonly Checkable[], shown: boolean): HealthCheck {
  const [asked, ask] = useState<{ readonly turn: number; readonly of: readonly string[]; /** What each of them was at the press. */ readonly identities: ReadonlyMap<string, string | undefined> }>({ turn: 0, of: [], identities: new Map() }), [told, set] = useState<Told>(() => new Map()), [slow, setSlow] = useState(0);
  const waits = useRef(new Map<string, Checked & { readonly turn: number }>()), timer = useRef<number>(undefined);
  const tell = useCallback<Tell>((id, turn, checked) => {
    waits.current.set(id, { ...checked, turn });
    timer.current ??= window.setTimeout(() => {
      const news = waits.current;
      waits.current = new Map();
      timer.current = undefined;
      set(last => new Map([...last, ...news]));
    }, TOGETHER);
  }, []);
  useEffect(() => () => { window.clearTimeout(timer.current); timer.current = undefined; }, []);
  useEffect(() => {
    if (!asked.turn) return;
    const late = window.setTimeout(() => { setSlow(asked.turn); }, SLOW);
    return () => { window.clearTimeout(late); };
  }, [asked.turn]);
  const check = useCallback(() => { const of = clusters.filter(answers); ask(({ turn }) => ({ turn: turn + 1, of: of.map(({ id }) => id), identities: new Map(of.map(({ id, identity }) => [id, identity])) })); }, [clusters]);
  const here = useMemo(() => new Map(clusters.filter(answers).map(cluster => [cluster.id, cluster])), [clusters]);
  // One whose contact is lost while it is read gave nothing. When it is back, only another press reads it.
  const lost = asked.of.filter(id => !here.has(id) && told.get(id)?.turn !== asked.turn);
  if (lost.length) set(new Map([...told, ...lost.map((id): [string, Checked & { readonly turn: number }] => [id, { state: 'failed', why: 'Lost contact', releases: none, turn: asked.turn }])]));
  // What is not on the page any more is not read for it.
  if (!shown && asked.of.some(id => told.get(id)?.turn !== asked.turn)) ask({ ...asked, of: asked.of.filter(id => told.get(id)?.turn === asked.turn) });
  const late = slow === asked.turn;
  const found = useMemo(() => new Map(asked.of.flatMap((id): [string, Checked][] => {
    const cluster = here.get(id), then = asked.identities.get(id);
    // A context that is pointed at another cluster since has releases of the same names.
    if (!cluster || (then && cluster.identity && then !== cluster.identity)) return [];
    const last = told.get(id);
    // The last answer stays for as long as another one can be on its way.
    return [[id, last?.turn === asked.turn ? last : late ? { state: 'slow', releases: none } : { ...(last ?? { releases: none }), state: 'reading' }]];
  })), [asked, here, told, late]);
  const waiting = asked.of.filter(id => { const state = found.get(id)?.state; return state === 'reading' || state === 'slow'; });
  return { check, checking: waiting.length > 0, asked: asked.turn > 0, found, readers: waiting.map(id => <Checker key={`${id} ${asked.turn}`} plugin={plugin} id={id} only={here.get(id)?.only} names={here.get(id)?.names} turn={asked.turn} tell={tell} />) };
}
/** Of how many clusters with releases on the page the health is not known, or not of all of them. */
export const uncheckedIn = (found: HealthCheck['found'], clusters: readonly Cluster[]) => clusters.filter(({ id, rows }) => rows.length > 0 && found.get(id)?.state !== 'ready').length;
/** Of how many releases nobody knows the health: not read, not judged, or of another revision by now. `more`: there can be others that are not on the page. */
export function unknownIn(found: HealthCheck['found'], rows: readonly FleetRow[], clusters: readonly Cluster[]): { readonly count: number; readonly more: boolean } {
  let count = 0;
  for (const row of rows) if (row.status !== 'Uninstalled' && (healthAt(found, row) ?? unknown).word === 'Unknown') count += 1;
  return { count, more: clusters.some(cluster => standOf(cluster) !== 'notConnected' && !isKnown(cluster)) };
}
/** `2 not known`. Nothing where all of them are known. */
export const unknownWord = ({ count, more }: ReturnType<typeof unknownIn>) => count ? `${amount(count)}${more ? '+' : ''} not known` : more ? 'some not known' : undefined;
const unknown: HealthFact = { word: 'Unknown' };
/** The health of a release at the last press. Of another revision than the one that runs now it says nothing. */
export function healthAt(found: HealthCheck['found'], { cluster, namespace, name, revision }: Pick<FleetRow, 'cluster' | 'namespace' | 'name' | 'revision'>): HealthFact | undefined {
  const checked = found.get(cluster)?.releases.get(`${namespace}/${name}`);
  return checked?.revision === revision ? valueOf(checked.health) ?? unknown : undefined;
}
