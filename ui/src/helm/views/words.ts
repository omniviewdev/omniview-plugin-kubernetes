import type { StatusRole } from '@omniviewdev/kit';

import type { Known } from './facts';

// The one list of words, faces and ranks for releases. Helm status, workload health and
// container state are three vocabularies: a word from one never stands for another.

export type Face = { readonly role: Exclude<StatusRole, 'progress'>; readonly label: string } | { readonly role: 'progress'; readonly label: string; readonly motion: 'still' | 'auto' };
export const face = (role: StatusRole, label: string): Face => role === 'progress' ? { role, label, motion: 'still' } : { role, label };
/** Props for `Status` from a face or from a bare role. A snapshot never animates: only what runs now does. */
export const statusProps = ({ role, motion = 'still' }: { readonly role: StatusRole; readonly motion?: 'still' | 'auto' | undefined }) => role === 'progress' ? { role, motion } : { role };

// ---- What Helm stored ----

// Each word with the state it stands for in storage, its role and its rank, attention first.
// Deployed is a stored fact, so it takes the quiet role: neither the green of a verdict nor the blue of a message.
const helm = {
  Failed: { stored: 'failed', role: 'error', rank: 0 },
  Unreadable: { stored: 'unreadable', role: 'attention', rank: 1 },
  'Unknown state': { stored: 'unknown', role: 'attention', rank: 1 },
  'Pending install': { stored: 'pending-install', role: 'progress', rank: 2 },
  'Pending upgrade': { stored: 'pending-upgrade', role: 'progress', rank: 2 },
  'Pending rollback': { stored: 'pending-rollback', role: 'progress', rank: 2 },
  Uninstalling: { stored: 'uninstalling', role: 'progress', rank: 2 },
  Deployed: { stored: 'deployed', role: 'stopped', rank: 3 },
  Superseded: { stored: 'superseded', role: 'stopped', rank: 1 },
  Uninstalled: { stored: 'uninstalled', role: 'stopped', rank: 4 },
  'Not read': { stored: 'unread', role: 'stopped', rank: 4 },
} as const satisfies Record<string, { stored: string; role: StatusRole; rank: number }>;
export type HelmStatus = keyof typeof helm;
export const helmStatuses = Object.keys(helm) as readonly HelmStatus[];
const byStored = new Map<string, HelmStatus>(helmStatuses.map(word => [helm[word].stored, word]));
/** The word for a state as Helm stores it. A word from a later Helm is an unknown state, never a guess. */
export const helmStatusOf = (stored: string): HelmStatus => byStored.get(stored) ?? 'Unknown state';
export const helmFace = (status: HelmStatus) => face(helm[status].role, status);
/** Attention first: a failure, then what cannot be read, then what has no result yet, then the records. */
export const helmRank = (status: HelmStatus): number => helm[status].rank;
/** Helm began it and did not record its end: it may be running, or it may have been interrupted. */
export const isPending = (status: HelmStatus) => helm[status].role === 'progress';
const works: Partial<Record<HelmStatus, { readonly doing: string; readonly to: string; readonly noun: string }>> = {
  'Pending install': { doing: 'Installing', to: '', noun: 'Install' }, 'Pending upgrade': { doing: 'Upgrading', to: 'to', noun: 'Upgrade' }, 'Pending rollback': { doing: 'Rolling back', to: 'as', noun: 'Rollback' }, Uninstalling: { doing: 'Uninstalling', to: '', noun: 'Uninstall' },
};
/** The operation behind a status without a result. */
export const workOf = (status: HelmStatus) => works[status];
/** Why nothing else can start beside it: `Upgrade running`. */
export const runningWord = (status: HelmStatus) => `${workOf(status)?.noun ?? 'Operation'} running`;
/** The same rule as the recovery of the backend has: before that long without a trace, a client can still be at work. */
export const QUIET_MS = 10 * 60_000;
/** When an operation has been quiet for that long. `traces` are the moments at which something was still done for it. */
export function quietAt(traces: readonly (string | undefined)[]): string | undefined {
  const last = Math.max(...traces.flatMap(at => at ? [Date.parse(at)] : []));
  return Number.isFinite(last) ? new Date(last + QUIET_MS).toISOString() : undefined;
}
/** Whether an operation without a result has stopped. Without any trace nobody can say so, and then it is not called stuck. While Pods are seen to move without a problem it goes on. */
export function isStuck({ status, health, traces }: { readonly status: HelmStatus; readonly health: Known<HealthFact>; readonly traces: readonly (string | undefined)[] }, now: string): boolean {
  const quiet = quietAt(traces);
  return isPending(status) && quiet !== undefined && now !== '' && Date.parse(now) >= Date.parse(quiet) && !(health.state === 'known' && health.value.word === 'Progressing' && !health.value.problem);
}
/** Helm's status for the eye. One without a result says what is being done, or asks for a look once nothing is done any more. */
export const standingFace = (status: HelmStatus, stuck: boolean): Face => { const work = workOf(status); return !work ? helmFace(status) : stuck ? face('attention', status) : { role: 'progress', label: work.doing, motion: 'auto' }; };
/** An attempt that did not deploy, in half a line beside the revision that did: `r43 pending`. */
export const attemptWord = (status: HelmStatus) => status.startsWith('Pending') ? 'pending' : status.toLowerCase();
/** The program that wrote a field, as the cluster keeps its name. Each way of Omniview to change an object has a name of its own. */
export const writerWord = (name: string) => name === 'omniview' || name === 'omniview-kubernetes' ? 'Omniview' : name;
/** The client that stored a revision, by the name that it gave itself. Those that everybody knows have their own. */
export const makerWord = (manager: string) => ({ 'helm-controller': 'Flux', helm: 'Helm' } as Partial<Record<string, string>>)[manager] ?? manager;
/** `r42`, everywhere. */
export const rev = (number: number) => `r${number}`;

// ---- What the workloads do now ----

export type HealthWord = 'Ready' | 'Progressing' | 'Degraded' | 'Missing' | 'Scaled to zero' | 'No matching nodes' | 'Unknown' | 'Not created' | 'No workloads';
export type HealthFact = {
  readonly word: HealthWord; readonly ready?: number | undefined; readonly desired?: number | undefined;
  /** A named condition, not ordinary waiting: only this raises Progressing to attention. */
  readonly problem?: boolean | undefined;
};
const healthRoles: Record<HealthWord, StatusRole> = {
  Ready: 'healthy', Progressing: 'progress', Degraded: 'error', Missing: 'error', 'Scaled to zero': 'stopped', 'No matching nodes': 'stopped', Unknown: 'stopped', 'Not created': 'stopped', 'No workloads': 'stopped',
};
const counted: readonly HealthWord[] = ['Ready', 'Progressing', 'Degraded'];
/** `Degraded 2/3`. The count is part of the word, so a partial result never looks like a whole one. */
export function healthFace({ word, ready, desired, problem }: HealthFact) {
  const label = ready === undefined || desired === undefined || !counted.includes(word) ? word : `${word} ${ready}/${desired}`;
  return face(word === 'Progressing' && problem ? 'attention' : healthRoles[word], label);
}
/** Attention first. Use for the default order of a list. */
export const healthRank = ({ word, problem }: HealthFact) =>
  word === 'Degraded' || word === 'Missing' ? 0 : word === 'Progressing' ? (problem ? 1 : 2) : word === 'Unknown' ? 3 : 4;

/** The worst thing known about a release, over both facts. */
type Concern = 'degraded' | 'held' | 'failed' | 'doubt' | 'stuck' | 'running' | 'unobserved' | 'none';
type ReleaseState = { readonly status: HelmStatus; readonly health: HealthFact; /** Its operation has stopped without a result. */ readonly stuck?: boolean | undefined };
/** `held`: its Pods wait on a named problem. `running`: an operation or a rollout goes on as it should. */
export function concernOf({ status, health, stuck }: ReleaseState): Concern {
  if (health.word === 'Degraded' || health.word === 'Missing') return 'degraded';
  if (status === 'Failed') return 'failed';
  // A latest revision that is superseded means that no newer one was recorded: an operation was interrupted.
  if (helm[status].role === 'attention' || status === 'Superseded') return 'doubt';
  if (health.word === 'Progressing' && health.problem) return 'held';
  if (stuck) return 'stuck';
  if (isPending(status) || health.word === 'Progressing') return 'running';
  return health.word === 'Unknown' && status === 'Deployed' ? 'unobserved' : 'none';
}
/** Attention first. A change that waits on a named problem comes before one that only failed in the past. */
const concernRanks: Record<Concern, number> = { degraded: 0, held: 1, failed: 2, doubt: 3, stuck: 4, running: 5, unobserved: 6, none: 7 };
export const attentionRank = (release: ReleaseState) => concernRanks[concernOf(release)];

/** The container or Pod word, spelled as Kubernetes spells it. */
export const podFace = ({ ready, status, failing }: { readonly ready: boolean; readonly status: string; readonly failing: boolean }) =>
  face(ready ? 'healthy' : failing ? 'error' : 'progress', status);

export type HookStatus = 'Succeeded' | 'Failed' | 'Running' | 'Not run' | 'No record' | 'Unknown';
const hookRoles: Record<HookStatus, StatusRole> = {
  Succeeded: 'healthy', Failed: 'error', Running: 'progress', 'Not run': 'stopped', 'No record': 'stopped', Unknown: 'attention',
};
export const hookFace = (status: HookStatus) => face(hookRoles[status], status);
/** Helm's phase of a hook. The record of one that has not run has none, and a test runs only when somebody asks for it. */
export const hookStatusOf = (phase: string | undefined, events: readonly string[]): HookStatus =>
  phase === undefined ? events.length === 1 && events[0] === 'test' ? 'Not run' : 'No record' : phase === 'Succeeded' || phase === 'Failed' || phase === 'Running' ? phase : 'Unknown';

/** Whether Helm's message says that a hook itself failed, or could not be made. Helm stores the phase `Failed` also where only its wait ended: at a limit, after a stop, or with its client. The Job can still run then. */
export const sawFail = (message: string | undefined) => message !== undefined && /status: Failed\b|\b(?:job|pod) \S+ failed\b|\bjob is failed\b|\bwarning: Hook \S+ \S+ failed: /i.test(message);

/** What is said of a live object that has no state to show. */
export const unseen = { denied: face('attention', 'No access'), absent: face('stopped', 'Not found'), missing: face('error', 'Missing'), unknown: face('stopped', 'Unknown') } as const;
/** The word of what is being read for the first time. It asks for no look. */
export const LOADING = 'Loading';
/** Somebody asked for an object and got no usable answer. */
export const unanswered = (word: string) => face(word === LOADING ? 'stopped' : 'attention', word);
/** Of a release that left the list while somebody looked at it. */
export const removedFace = face('stopped', 'Removed');
export const lastSeen = (label: string) => face('attention', `Was ${label}`);
export const managers = { flux: 'Flux', argo: 'Argo CD' } as const;
export const differences = { added: 'Added', removed: 'Removed', differs: 'Differs' } as const;

export const relations = { manifest: 'In manifest', controller: 'Controller', hook: 'Hook' } as const;

// ---- Counts ----

const digits = new Intl.NumberFormat('en-US');
/** `1,000`, as the window writes it. */
export const amount = (count: number) => digits.format(count);
export const plural = (count: number, one: string, other = `${one}s`) => `${amount(count)} ${count === 1 ? one : other}`;

// ---- Permissions ----

/** Text for whoever can grant a permission. The reason says what stops without it, so that it can be ranked. */
export const accessRequest = (connection: string, needs: string, reason: string) => `Cluster ${connection}: please grant "${needs}" to my account. ${reason}`;
export const writeRequest = (connection: string, release: string, needs: string, what = 'A rollback or an upgrade') =>
  accessRequest(connection, needs, `${what} of ${release} is blocked without it, because Helm reads each object before it changes it.`);

// ---- Times: each is one of this computer, as the log dock of the window has them, and has the same in UTC in its tip ----

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const dayInUtc = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
/** The same moment in UTC, for a tip: `13 Dec 2026, 09:14:05 UTC`. */
export const utc = (iso: string) => `${dayInUtc.format(Date.parse(iso))}, ${new Date(iso).toISOString().slice(11, 19)} UTC`;
export const plus = (iso: string, seconds: number) => new Date(Date.parse(iso) + seconds * 1000).toISOString();
/** `14:08`, or `14:08:00` with seconds. */
export const clock = (iso: string, seconds = false) => time.format(Date.parse(iso)).slice(0, seconds ? 8 : 5);
/** `22 min`, `3 days`, `4 years`. The largest whole unit; never rounded up. */
export function age(iso: string, now: string) {
  const seconds = Math.max(0, Math.floor((Date.parse(now) - Date.parse(iso)) / 1000));
  const minutes = Math.floor(seconds / 60);
  // A no-break space keeps the number with its unit in a narrow cell.
  if (seconds < 60) return `${seconds}\u00a0s`;
  if (minutes < 60) return `${minutes}\u00a0min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}\u00a0${hours === 1 ? 'hour' : 'hours'}`;
  const days = Math.floor(hours / 24), years = Math.floor(days / 365);
  return years ? `${years}\u00a0${years === 1 ? 'year' : 'years'}` : `${days}\u00a0days`;
}
const isSameDay = (one: string, other: string) => day.format(Date.parse(one)) === day.format(Date.parse(other));
/** `14:08`, or `13 Dec 2026, 09:14` on another day. */
export const absolute = (iso: string, now: string) => isSameDay(iso, now) ? clock(iso) : `${day.format(Date.parse(iso))}, ${clock(iso)}`;
/** The default for a time: `14:08 · 30 min ago`. */
export const when = (iso: string, now: string) => `${absolute(iso, now)} · ${age(iso, now)} ago`;
/** For data that is no longer live: since when. */
export const staleSince = (since: string, now: string) => `Stale · ${absolute(since, now)}`;
/** An interval: `14:08:03 – 14:08:20`, with the day before it when that is not today. */
export function interval(from: string, to: string, now = from) {
  const times = `${clock(from, true)} – ${clock(to, true)}`;
  return isSameDay(from, now) ? times : `${day.format(Date.parse(from))}, ${times}`;
}
