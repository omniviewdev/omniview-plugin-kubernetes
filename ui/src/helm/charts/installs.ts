import { useEffect, useMemo, useRef, useState } from 'react';

import { OF_PLUGIN, type Subject } from '../operate';

import { homeIn, useChosenConnection } from '../host';
import { useHeld } from '../held';
import { listOf, plainOf, projection } from '../releases';
import { useAllowed } from '../source';

import { ask, nextTurn, PAUSES, type Charts } from './ask';
import { installedOf, type ChartVersions, type Installed } from './model';
import type { Picked } from './picks';

/** What came of one question for the releases, and which question it was. Without `now` it failed. */
export type Told = { readonly turn: number; readonly now?: Installed | undefined };
const newestOf = (told: readonly Told[]) => told.reduce<Told | undefined>((best, one) => best && best.turn > one.turn ? best : one, undefined);
/**
 * The one rule for what is known of the releases. It belongs to one answer whole: that to the newest question, in whatever order they come and however much an older one said.
 * Only that one can say that all are read. When a newer question failed, what was told last still stands, and nobody knows whether it is all.
 */
export function installedNow(told: readonly Told[]): Installed | undefined {
  const last = newestOf(told), answer = newestOf(told.filter(({ now }) => now)), now = answer?.now;
  return now && answer !== last && now.installs === 'known' ? { ...now, installs: 'partial' } : now;
}
const everywhere: readonly string[] = [];
/** Has the releases of a cluster read while a page says which charts are installed there. It joins the list that is open already, and the plugin reads each record once. */
export function useReleasesRead(plugin: string, connection: string | undefined) {
  const list = useMemo(() => listOf(plugin, connection, everywhere), [plugin, connection]), plain = useMemo(() => plainOf(plugin, connection), [plugin, connection]), home = homeIn(useChosenConnection(plugin, connection).chosen);
  useAllowed(useHeld(list) ?? plain, useMemo(() => home ? [home] : everywhere, [home]), projection, 'there');
}
/** Those that `installedNow` still needs. */
const needed = (told: readonly Told[]) => { const last = newestOf(told), answer = newestOf(told.filter(({ now }) => now)); return told.filter(one => one === last || one === answer); };
type ByChart = Readonly<Record<string, readonly Told[] | undefined>>;
const nothing: ByChart = {};

/** A chart with what is known of its releases by now. All else stays: the source told it, and it is not asked again. */
export function withInstalled(versions: ChartVersions, turn: number, told: readonly Told[] = []): ChartVersions {
  const now = installedNow([{ turn, now: versions }, ...told]);
  return !now || now === versions ? versions : { ...versions, installs: now.installs, releases: now.releases, items: versions.items.map(item => ({ ...item, installed: now.releases.filter(({ version }) => version === item.version).length })) };
}

/** The releases of a cluster are read by whoever lists them, and that can be after a page asked. This asks for them until all are read, ever more seldom, and begins again when a person comes back to the window. The plugin answers from what it holds: no source and no cluster is asked. `charts`: what the page itself was told. Answers what was told since, for `withInstalled`. */
export function useInstalled(plugin: string, { subject }: Charts, charts: readonly { readonly key: string; readonly pick: Picked; readonly versions: ChartVersions; readonly turn: number }[]): ByChart {
  const [held, hold] = useState<{ readonly subject: Subject | undefined; readonly told: ByChart }>(), told = held?.subject === subject ? held?.told ?? nothing : nothing, [round, setRound] = useState(0);
  const waiting = subject === undefined || subject === OF_PLUGIN ? [] : charts.filter(({ key, versions, turn }) => installedNow([{ turn, now: versions }, ...told[key] ?? []])?.installs !== 'known');
  // A page that asked anew begins anew.
  const wants = waiting.map(({ key, turn }) => `${key} ${turn}`).join('\n'), latest = useRef(waiting), tries = useRef({ wants, count: 0 });
  useEffect(() => { latest.current = waiting; });
  useEffect(() => {
    if (tries.current.wants !== wants) tries.current = { wants, count: 0 };
    const pause = PAUSES[tries.current.count];
    if (!wants || !subject || pause === undefined) return;
    const controller = new AbortController(), { signal } = controller, look = async () => {
      const found = await Promise.all(latest.current.map(async ({ key, pick: { source, name } }) => { const turn = nextTurn(); return { key, turn, now: await ask(plugin, subject, 'helm.charts.versions', { source, name, releasesOnly: true }, signal).then(installedOf, () => undefined) }; }));
      if (signal.aborted) return;
      tries.current = { wants, count: tries.current.count + 1 };
      hold(last => { const before = last?.subject === subject ? last?.told ?? nothing : nothing; return { subject, told: { ...before, ...Object.fromEntries(found.map(({ key, turn, now }) => [key, needed([...before[key] ?? [], { turn, now }])])) } }; });
      setRound(last => last + 1);
    };
    const next = setTimeout(() => { void look(); }, pause * 1000);
    return () => { clearTimeout(next); controller.abort(); };
  }, [plugin, subject, wants, round]);
  useEffect(() => {
    if (!wants) return;
    const back = () => { tries.current = { wants, count: 0 }; setRound(last => last + 1); };
    window.addEventListener('focus', back);
    return () => { window.removeEventListener('focus', back); };
  }, [wants]);
  return told;
}
