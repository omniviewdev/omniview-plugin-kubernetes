import type { StatusRole } from '@omniviewdev/kit';

// The one list of words, faces and ranks for releases. Helm status, workload health and
// container state are three vocabularies: a word from one never stands for another.

export type Face = { readonly role: Exclude<StatusRole, 'progress'>; readonly label: string } | { readonly role: 'progress'; readonly label: string; readonly motion: 'still' };
export const face = (role: StatusRole, label: string): Face => role === 'progress' ? { role, label, motion: 'still' } : { role, label };
/** Props for `Status` from a face or from a bare role. A snapshot never animates: only a run does. */
export const statusProps = ({ role }: { readonly role: StatusRole }) => role === 'progress' ? { role, motion: 'still' as const } : { role };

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
/** An attempt that did not deploy, in half a line beside the revision that did: `r43 pending`. */
export const attemptWord = (status: HelmStatus) => status.startsWith('Pending') ? 'pending' : status.toLowerCase();
/** `r42`, everywhere. */
export const rev = (number: number) => `r${number}`;
/** `r41`, or `r41 to r42` when several revisions have the same template. */
export const revRange = ([first, last]: readonly [number, number]) => first === last ? rev(first) : `${rev(first)} to ${rev(last)}`;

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
type Concern = 'degraded' | 'failed' | 'doubt' | 'pending' | 'unobserved' | 'none';
type ReleaseState = { readonly status: HelmStatus; readonly health: HealthFact };
export function concernOf({ status, health }: ReleaseState): Concern {
  if (health.word === 'Degraded' || health.word === 'Missing') return 'degraded';
  if (status === 'Failed') return 'failed';
  // A latest revision that is superseded means that no newer one was recorded: an operation was interrupted.
  if (helm[status].role === 'attention' || status === 'Superseded') return 'doubt';
  if (isPending(status) || health.word === 'Progressing') return 'pending';
  return health.word === 'Unknown' && status === 'Deployed' ? 'unobserved' : 'none';
}
const concernRanks: Record<Concern, number> = { degraded: 0, failed: 2, doubt: 3, pending: 4, unobserved: 5, none: 6 };
/** Attention first. A change that waits on a named problem comes before one that only failed in the past. */
export const attentionRank = (release: ReleaseState) => {
  const concern = concernOf(release);
  return concern === 'pending' && release.health.problem ? 1 : concernRanks[concern];
};

/** The container or Pod word, spelled as Kubernetes spells it. */
export const podFace = ({ ready, status, failing }: { readonly ready: boolean; readonly status: string; readonly failing: boolean }) =>
  face(ready ? 'healthy' : failing ? 'error' : 'progress', status);

export type HookStatus = 'Succeeded' | 'Failed' | 'Running' | 'Not run' | 'No record' | 'Unknown';
const hookRoles: Record<HookStatus, StatusRole> = {
  Succeeded: 'healthy', Failed: 'error', Running: 'progress', 'Not run': 'stopped', 'No record': 'stopped', Unknown: 'attention',
};
export const hookFace = (status: HookStatus) => face(hookRoles[status], status);
/** Helm's phase of a hook. The record of one that has not run has none. */
export const hookStatusOf = (phase: string | undefined): HookStatus =>
  phase === undefined ? 'No record' : phase === 'Succeeded' || phase === 'Failed' || phase === 'Running' ? phase : 'Unknown';

/** What is said of a live object that has no state to show. */
export const unseen = { denied: face('attention', 'No access'), absent: face('stopped', 'Not found'), missing: face('error', 'Missing'), unknown: face('stopped', 'Unknown') } as const;
/** Somebody asked for an object and got no usable answer. */
export const unanswered = (word: string) => face('attention', word);
/** Of a release that left the list while somebody looked at it. */
export const removedFace = face('stopped', 'Removed');
export const lastSeen = (label: string) => face('attention', `Was ${label}`);
export const managers = { flux: 'Flux', 'none-found': 'None found', unread: 'Unknown' } as const;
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

// ---- Times: every one names its zone and can state its age ----

const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const here = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' });
/** The same moment on the clock of this computer, for a tip. */
export const local = (iso: string) => here.format(Date.parse(iso));
export const plus = (iso: string, seconds: number) => new Date(Date.parse(iso) + seconds * 1000).toISOString();
/** `14:08 UTC`, or `14:08:00 UTC` with seconds. */
export const clock = (iso: string, seconds = false) => `${new Date(iso).toISOString().slice(11, seconds ? 19 : 16)} UTC`;
/** `22 min`, `3 days`. The largest whole unit; never rounded up. */
export function age(iso: string, now: string) {
  const seconds = Math.max(0, Math.floor((Date.parse(now) - Date.parse(iso)) / 1000));
  const minutes = Math.floor(seconds / 60);
  // A no-break space keeps the number with its unit in a narrow cell.
  if (seconds < 60) return `${seconds}\u00a0s`;
  if (minutes < 60) return `${minutes}\u00a0min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}\u00a0${hours === 1 ? 'hour' : 'hours'}`;
  return `${Math.floor(hours / 24)}\u00a0days`;
}
/** `14:08 UTC`, or `13 Dec 2026, 09:14 UTC` on another day. */
export const absolute = (iso: string, now: string) =>
  new Date(iso).toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? clock(iso) : `${day.format(Date.parse(iso))}, ${clock(iso)}`;
/** The default for a time: `14:08 UTC · 30 min ago`. */
export const when = (iso: string, now: string) => `${absolute(iso, now)} · ${age(iso, now)} ago`;
/** For data that is no longer live: since when. */
export const staleSince = (since: string, now: string) => `Stale · ${absolute(since, now)}`;
/** An interval: `14:08:03 – 14:08:20 UTC`, with the day before it when that is not today. */
export function interval(from: string, to: string, now = from) {
  const times = `${clock(from, true).slice(0, 8)} – ${clock(to, true)}`;
  return from.slice(0, 10) === now.slice(0, 10) ? times : `${day.format(Date.parse(from))}, ${times}`;
}

export const nouns = { node: { noun: 'resource', plural: 'resources' }, edge: { noun: 'connection', plural: 'connections' } };
