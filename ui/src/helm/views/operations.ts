import type { ChartLook } from '../look';
import type { PageHeaderState, StatusRole } from '@omniviewdev/kit';
import type { StopRunResultV1, StopRunTargetV1 } from '@omniviewdev/runtime/ui/pages/v1';

import { idOf, type ObjectId, type ObjectRef, type Params, type ReleaseFacts, type ReleaseName, type Revision, type Shown } from './facts';
import { titleOf } from './objects';
import { clock, face, isPending, plural, rev, type Face, type HelmStatus } from './words';

// What the views know of a change of a release: the plan that a person reviews, the run that follows it, and the recovery of one that nobody ended.
// The backend decides all of it. Nothing here guesses what will happen or how a run ended.

/** The changes of a release. They share their review, their run and their words, and differ in what a person chooses. */
export type Operation = 'rollback' | 'upgrade' | 'install' | 'uninstall';
/** What takes a change back after it failed, as a noun. A rollback has none. */
export const undoOf = (operation: Operation) => operation === 'install' ? 'uninstall' : 'rollback';
export const capital = (word: string) => `${word[0].toUpperCase()}${word.slice(1)}`;

/** A stored revision, as a plan names it. */
export type Mark = { readonly revision: number; readonly status: HelmStatus; readonly chart?: string | undefined; readonly version?: string | undefined; readonly at?: string | undefined };
/** What a person chooses. `timeout` is in seconds, and holds for each wait. `removeCreated` is of a rollback alone, `rollback` of an upgrade, and `uninstall` of an install, as are the last two. `deletesData`: the loss of what the plan names was accepted, for that one plan. */
export type Options = {
  readonly wait: 'hooks' | 'workloads'; readonly timeout: number; readonly onFailure: 'leave' | 'removeCreated' | 'rollback' | 'uninstall'; readonly deletesData?: boolean | undefined;
  readonly createNamespace?: boolean | undefined; readonly skipCrds?: boolean | undefined;
  /** Of an install: the release that it is made after. */
  readonly copyOf?: (ReleaseName & { readonly cluster: string }) | undefined;
  /** Of an uninstall. */
  readonly keepHistory?: boolean | undefined; readonly skipHooks?: boolean | undefined;
  /** The checks that a person accepted, for that one plan. */
  readonly accept?: readonly string[] | undefined;
  /** What the new revision says of itself. It is stored in the release. */
  readonly note?: string | undefined;
};
/** The most characters that Helm stores as a note. */
export const NOTE_LIMIT = 256;
export const usual: Options = { wait: 'workloads', timeout: 300, onFailure: 'leave' };
/** `unknown` can block too: `blocks` says whether it is in the way. */
export type Check = {
  readonly id: string; readonly state: 'pass' | 'fail' | 'unknown';
  /** Nothing can start while it fails. */
  readonly blocks: boolean;
  /** What stands on the page. */
  readonly title: string;
  /** The whole sentence, for a tip. */
  readonly text: string;
  /** The permissions that are missing, for whoever can grant them. */
  readonly needs: readonly string[];
  /** What it is about. */
  readonly objects: readonly ObjectId[];
  /** What the cluster does not have. */
  readonly missing?: readonly ObjectId[] | undefined;
  /** It is about what the cluster has at the moment, which moves all the time: no two plans are compared by it. */
  readonly live?: boolean | undefined;
  /** Pods wait for it, as far as anybody can know. It stops nobody. */
  readonly grave?: boolean | undefined;
  /** The values that the schema of a chart refuses, and why. */
  readonly places?: readonly { readonly path: string; readonly text: string }[] | undefined;
  /** Where the text of the values is no YAML, counted from 1. */
  readonly line?: number | undefined;
  /** What a yes to it is, for these very objects: another object of the same name needs another yes. It goes back as it is. Without one the check cannot be accepted. */
  readonly accept?: string | undefined;
  /** The objects that get another name in each plan, so that no yes can hold for them. */
  readonly anew?: readonly ObjectId[] | undefined;
  /** From when on it passes by itself. */
  readonly until?: string | undefined;
};
export type Warning = { readonly id: string; readonly title: string; readonly text: string; readonly objects: readonly ObjectId[] };
/** What a plan and a recovery have in common. `execute` is what the backend takes back: no view reads or changes it. */
type Planned = {
  readonly id: string; readonly digest: string;
  /** What the plan was made of. Two plans with the same one are the same change, whatever the templates of its chart drew anew. */
  readonly basis: string; readonly made?: string | undefined; readonly expires: string;
  readonly deployed?: Mark | undefined;
  /** Whether it can start. */
  readonly ready: boolean;
  readonly checks: readonly Check[]; readonly warnings: readonly Warning[];
};

/** What happens to one field. `drift`: it differs from what Helm stored, and the change leaves it so. `order`: the same items in another order, and no side is told. `stays`: somebody added it and Helm never stored it, so a repair leaves it; `root` is what was added, such as a whole container. */
export type PlannedField = { readonly path: string; readonly change: 'changes' | 'drift' | 'order' | 'stays'; readonly root?: string | undefined; /** An autoscaler set the number that is live. It sets its own again after this, or the change deletes it. */ readonly scaled?: 'sets' | 'deleted' | undefined; /** A group of fields of which nothing but the difference is told. */ readonly whole?: boolean | undefined; readonly stored?: Shown | undefined; readonly live?: Shown | undefined; readonly after?: Shown | undefined };
/** `exists`: an install would make it, and it is there already. `notOurs`: an uninstall leaves it, because it belongs to something else. */
export type PlannedAction = 'create' | 'change' | 'same' | 'delete' | 'keep' | 'gone' | 'exists' | 'notOurs' | 'unknown';
export type PlannedObject = {
  readonly id: ObjectId; readonly ref: ObjectRef; readonly action: PlannedAction;
  /** The API server answered a dry run of it. Otherwise only the text of the target is known. */
  readonly tried: boolean;
  readonly fields: readonly PlannedField[]; readonly more: number; readonly reason?: string | undefined;
  /** The kind that a definition brings. */
  readonly defines?: string | undefined;
  /** The templates give another text for it each time. */
  readonly unsteady?: boolean | undefined;
  /** What will be stored of an object that no revision has yet, with its values hidden. */
  readonly text?: string | undefined;
  /** The revision that names it, where that can be another one than the newest. */
  readonly revision?: number | undefined;
};
export type PlannedHook = {
  readonly id: ObjectId; readonly ref: ObjectRef; readonly event: string; readonly weight: number; readonly policies: readonly string[];
  /** Compared with the newest revision. */
  readonly versus?: 'new' | 'changed' | 'same' | undefined;
  /** Its name in the revision before, where its template gave it another one. */
  readonly was?: string | undefined;
  readonly exists: boolean;
  /** Its text is another one in each render. */
  readonly unsteady?: boolean | undefined;
  readonly text?: string | undefined;
};
/** Something that the rollback leaves as it is, although a person could expect otherwise. */
export type Left =
  | { readonly kind: 'hook'; readonly name: string; readonly id?: ObjectId | undefined; readonly revision: number; readonly event?: string | undefined; readonly phase?: string | undefined; readonly started?: string | undefined }
  | { readonly kind: 'data' | 'kept'; readonly name: string; readonly id?: ObjectId | undefined };
/** What the plans of all changes have in common. An install has nothing before it. */
type Changing = Planned & {
  readonly head?: Mark | undefined;
  /** The revision that Helm compares with. The stored side of each field is of this one. */
  readonly from?: Mark | undefined;
  readonly result: number; readonly options: Options;
  readonly objects: readonly PlannedObject[]; readonly hooks: readonly PlannedHook[];
};
type Revising = Changing & { readonly head: Mark; readonly from: Mark };
const grants = {
  everything: 'All rights', admin: 'Admin role', escalate: 'Raises rights', impersonate: 'Acts as others', write: 'Writes any resource', bindings: 'Binds roles', secrets: 'Reads secrets', writesSecrets: 'Writes secrets', tokens: 'Makes tokens', exec: 'Enters Pods', proxy: 'Proxies to Pods', privileged: 'Privileged', unconfined: 'Unconfined', hostNamespaces: 'Host namespaces', hostPath: 'Host files', hostPorts: 'Host ports',
  nodes: 'Changes nodes', webhooks: 'Changes webhooks', apiServices: 'Changes APIs', certificates: 'Approves certs', volumes: 'Makes volumes', namespaces: 'Changes namespaces', networkPolicies: 'Network policies', workloads: 'Runs Pods', edit: 'Edit role', definitions: 'Changes CRDs', aggregated: 'Extends roles', configMaps: 'Writes ConfigMaps', capabilities: 'Extra capabilities', otherAccount: 'Other account', otherSecret: 'Other secret', otherConfigMap: 'Other ConfigMap', otherClaim: 'Other claim', chosenNode: 'Chosen node', namedSecret: 'Reads one secret',
  /** A right that this page has no word for. */
  other: 'Other rights',
} as const;
export type Grant = keyof typeof grants;
/** The heaviest first. */
export const grantIds = Object.keys(grants) as readonly Grant[];
export const grantWord = (grant: Grant) => grants[grant];
/** A role, a binding or something that makes Pods, with wide rights, and who gets them where the chart says so. */
export type Right = { readonly id: ObjectId; readonly clusterWide: boolean; readonly grants: readonly Grant[]; readonly to: readonly string[] };
/** An object whose rights nobody could judge, and what stood in the way. */
export type Unjudged = { readonly id: ObjectId; readonly why: 'role' | 'account' | 'operator' | 'other' };
/** How far a change reaches. Where there was something before, it has only what is new or grew. */
export type Reached = {
  /** The new objects that belong to no namespace, and those in another namespace than the release. */
  readonly cluster: readonly ObjectId[]; readonly others: readonly ObjectId[];
  readonly rights: readonly Right[]; readonly unknown: readonly Unjudged[];
};
type Reaching = { readonly reach?: Reached | undefined };
/** What the nodes have of one thing, and what a change asks for: thousandths of a core, or bytes. */
export type RoomOf = { readonly allocatable: number; /** Undefined where nobody could read the Pods. */ readonly requested?: number | undefined; /** The most that one node has free. */ readonly largest?: number | undefined; /** Below zero when it gives some back. */ readonly asks: number; /** Whether any Pod says how much it needs. */ readonly set: boolean };
export type Room = { readonly nodes: number; /** When the cluster was read: plans share that for half a minute. */ readonly read?: string | undefined; readonly cpu: RoomOf; readonly memory: RoomOf; /** Of the volumes that are made, in bytes. */ readonly storage: number };
export type RollbackPlan = Revising & Reaching & {
  readonly operation: 'rollback'; readonly target: Mark; readonly left: readonly Left[];
  /** How many more things stay than `left` names. */
  readonly moreLeft: number;
};

export const strategies = ['resetThenReuse', 'reset', 'reuse'] as const;
/** What happens to the values of the release: kept over the new defaults, dropped, or kept with the former defaults. */
export type Strategy = (typeof strategies)[number];
/** Who sets a value. `edit` is the text of the person. */
export type Setter = 'edit' | 'release' | 'chart' | 'formerChart' | 'none';
/** A value that the templates get another one for. No plan tells the text of a value. */
export type ValueChange = { readonly path: string; readonly change: 'added' | 'changes' | 'removed'; readonly before: Setter; readonly after: Setter; readonly beforeType?: string | undefined; readonly afterType?: string | undefined };
/** Under such a name a value can be a password. The name of a Secret is none. */
const secretName = /pass(word|wd|phrase|code)?$|pwd|token|jwt|cookie|licen[cs]e|webhook[-_.]?ur[il]|secret(?!.*(name|ref)$)|credential|key$|salt$|dsn$|connection[-_]?string/i, secretGroup = /password|secret|credential/i;
export const isSecretName = (parts: readonly string[]) => secretName.test(parts.at(-1) ?? '') || /(?:^|[-_])pin$|[a-z]Pin$/.test(parts.at(-1) ?? '') || secretGroup.test(parts.slice(0, -1).join('.'));
/** What Helm takes for a value that was left empty. */
export const placeWords = { chart: 'chart default', former: 'former value', nothing: 'no value' } as const;
export const emptyWord = ({ becomes }: ValueIssue) => becomes === 'nothing' ? 'Empty · no value' : becomes ? `Empty · ${placeWords[becomes]} applies` : 'Empty';
/** `auth.password: chart default` */
export const emptyLine = ({ path, becomes }: ValueIssue) => becomes ? `${path}: ${placeWords[becomes]}` : path;
export type ValueIssue = { readonly id: 'dropped' | 'empty' | 'type' | 'unknown'; readonly path: string; /** Of an empty value: what the templates get in its place. */ readonly becomes?: 'chart' | 'former' | 'nothing' | undefined; readonly is?: string | undefined; readonly wants?: string | undefined };
/** What a strategy does with the same text. The numbers are missing when the package could not be opened. */
export type StrategyCost = { readonly strategy: Strategy; readonly flag: string; readonly kept?: number | undefined; readonly dropped?: number | undefined; readonly changes?: number | undefined };
export type PlannedValues = {
  readonly edited: number; readonly kept: number; readonly dropped: number;
  readonly fields: readonly ValueChange[]; readonly moreFields: number; readonly issues: readonly ValueIssue[]; readonly moreIssues: number; readonly choices: readonly StrategyCost[];
  /** Helm does not store the defaults of subcharts, so what changes in them is not listed. */
  readonly partial: boolean;
};
/** `hub`: a chart that Artifact Hub names. Its repository is a source once the install starts. */
export type Source = 'release' | 'repository' | 'oci' | 'hub';
/** What is known of the signature of a package. None is verified. `unsigned`: a repository over HTTP has no provenance file of Helm. */
export type Signature = 'unsigned' | 'notVerified' | 'notChecked';
export const signatureWords: Readonly<Record<Signature, string>> = { unsigned: 'Not signed', notVerified: 'Signed, not verified', notChecked: 'Signature not checked' };
export type PlannedChart = {
  readonly source: Source; readonly origin?: string | undefined; readonly address?: string | undefined; readonly name: string; readonly version: string; readonly app?: string | undefined; readonly kube?: string | undefined; readonly deprecated: boolean;
  /** Of the package that was read, and of its manifest in a registry. A release holds the content and no package. */
  readonly digest?: string | undefined; readonly manifestDigest?: string | undefined;
  readonly signature: Signature;
  readonly from?: { readonly name: string; readonly version: string; readonly app?: string | undefined } | undefined;
  readonly dependencies: readonly { readonly name: string; readonly version?: string | undefined; readonly enabled: boolean; readonly included: boolean }[];
};
/** A definition of the chart's `crds` folder. Helm does not touch it in an upgrade. `action`: what an install does with it. */
export type Definition = {
  readonly name: string; readonly action?: 'create' | 'leave' | 'skip' | undefined; readonly state: 'missing' | 'same' | 'differs' | 'unknown'; readonly changedInChart: boolean;
  readonly versions: readonly string[]; readonly served: readonly string[]; readonly fields: readonly PlannedField[]; readonly more: number;
};
/** What takes the change back when it fails. Its loss of data is its own: the change makes these objects, and this takes them away. */
export type Fallback = { readonly hooks: readonly PlannedHook[]; readonly deletesData: readonly ObjectId[]; /** What nobody can tell whether it takes data with it. */ readonly open: readonly string[]; /** What it leaves. */ readonly stays: readonly string[] };
/** What a plan says of a chart. */
export type Charted = { readonly chart?: PlannedChart | undefined; readonly values?: PlannedValues | undefined; readonly crds: readonly Definition[]; readonly fallback?: Fallback | undefined };
export type UpgradePlan = Revising & Charted & Reaching & { readonly operation: 'upgrade'; readonly room?: Room | undefined };

export type InstallPlan = Changing & Charted & Reaching & {
  readonly operation: 'install'; readonly head?: undefined; readonly from?: undefined; readonly release: ReleaseName;
  /** The newest record of a release that has the name already. */
  readonly taken?: { readonly revision: number; readonly status: HelmStatus } | undefined;
  readonly space: 'exists' | 'missing' | 'terminating' | 'unknown';
  readonly room?: Room | undefined;
};
/** `result` is the newest revision: an uninstall makes none. */
export type UninstallPlan = Changing & {
  readonly operation: 'uninstall'; readonly head: Mark; readonly from?: undefined;
  /** How many the release has. */
  readonly revisions: number;
  /** It is uninstalled already, and only its history is left. */
  readonly historyOnly: boolean;
};
export type ChangePlan = RollbackPlan | UpgradePlan | InstallPlan | UninstallPlan;
export type RecoveryPlan = Planned & {
  readonly record: Mark;
  /** The name that the last client gave itself. */
  readonly writer?: string | undefined; readonly lastWrite?: string | undefined;
  readonly hooks: readonly { readonly id: ObjectId; readonly event: string; readonly state: string }[];
  /** What nobody can check, as sentences. */
  readonly safeWhen: readonly string[];
};

export type StepState = 'queued' | 'active' | 'passed' | 'failed' | 'skipped' | 'unknown';
export type Phase = 'check' | 'namespace' | 'record' | 'crds' | 'before' | 'apply' | 'wait' | 'after' | 'result';
export type RunStep = {
  readonly id: string; readonly phase: Phase; readonly kind: 'check' | 'namespace' | 'record' | 'definition' | 'hook' | 'object' | 'wait' | 'result';
  readonly object?: ObjectId | undefined; readonly name?: string | undefined; readonly planned?: string | undefined;
  readonly state: StepState; readonly result?: string | undefined; readonly started?: string | undefined; readonly ended?: string | undefined; readonly text?: string | undefined;
};
/** `unknown`: it is over, and nobody could find out what the store holds of it. It can turn into `succeeded` when the store can be read again. */
export type RunState = 'checking' | 'running' | 'stopping' | 'succeeded' | 'failed' | 'stopped' | 'refused' | 'unknown';
export type Outcome = {
  readonly code: string; readonly text: string; readonly applied: number; readonly notApplied: number; readonly unknown: number;
  /** Hooks that were started and whose end nobody saw. */
  readonly stillRunning: readonly ObjectId[]; readonly notReady: readonly ObjectId[];
  /** Names of what was deleted with its data. */
  readonly lostData: readonly string[];
  /** Why no rollback ran after the failure. */
  readonly rollbackReason?: string | undefined;
  /** Of an upgrade: how the rollback after its failure went. An upgrade that was rolled back is still one that failed. */
  readonly rolledBack?: Undone | undefined;
  /** Of an install: the same of the uninstall after its failure. */
  readonly uninstalled?: Undone | undefined; readonly uninstallReason?: string | undefined;
  /** The names of what an install made, or of what an uninstall was to delete, and what is still there. */
  readonly left: readonly string[];
  /** What nobody could look for at the end, so it may be left. */
  readonly unread: readonly string[];
};
export type Undone = 'no' | 'succeeded' | 'failed' | 'stopped' | 'refused' | 'unknown';
/** A Pod as a run saw it last. */
export type RolloutPod = {
  readonly uid: string; readonly name: string; readonly word: 'ready' | 'starting' | 'notReady' | 'failing' | 'stopping' | 'ended' | 'unknown';
  readonly created?: string | undefined; readonly node?: string | undefined; readonly restarts: number;
  /** Why, in the word of Kubernetes, and why its container ended the last time. */
  readonly reason?: string | undefined; readonly ended?: string | undefined;
  readonly container?: string | undefined; readonly exitCode?: number | undefined;
  /** It ended badly in this run and runs again. What it says of its cause is of that end, and it counts as failing. */
  readonly unstable?: boolean | undefined;
  /** The cause in a sentence of the plugin: `The registry has no such image`. */
  readonly why?: string | undefined;
};
/** The numbers are of all its Pods, and `items` has some of them, the bad ones first. */
export type RolloutSide = { readonly ready: number; readonly desired: number; readonly total: number; readonly failing: number; readonly causes: readonly { readonly reason: string; readonly count: number }[]; readonly items: readonly RolloutPod[] };
export type RolloutItem = {
  readonly id: ObjectId; readonly ref: ObjectRef;
  /** The event of the hook that made it: `pre-upgrade`. */
  readonly hook?: string | undefined; readonly attempts?: { readonly failed: number; readonly limit: number } | undefined;
  /** False: nobody can tell its new Pods from its old ones, and all of them are in `current`. */
  readonly sided: boolean; readonly current: RolloutSide; readonly previous?: RolloutSide | undefined;
};
/** The Pods of what a run waits for and of its hooks, as they are while it works, and as they were seen last after it. */
export type Rollout = { readonly at: string; readonly items: readonly RolloutItem[]; readonly more: number; /** The right that lacks to see all of it. */ readonly needs?: string | undefined; readonly partial: boolean };
/** A run that the plugin made and saw. */
export type LiveRun = {
  readonly source: 'live'; readonly id: string; readonly plan: string; readonly operation: Operation; readonly state: RunState; readonly text: string;
  /** An install failed, and what it made is being taken away again. The steps of the objects say so one by one. */
  readonly undoing?: boolean | undefined;
  /** An install and an uninstall have none. */
  readonly from?: number | undefined; readonly result: number; readonly options: Options; readonly started: string; readonly ended?: string | undefined;
  /** Of a rollback: the revision that it goes back to. */
  readonly to?: number | undefined;
  /** How the chart looks, for when no record of the release is left. None from a plugin that is older. */
  readonly look?: ChartLook | undefined;
  /** Of an upgrade: the revision that it starts from, its chart, and the rollback after its failure, which is a run of its own. Until that ends the upgrade is not over. */
  readonly base?: number | undefined; readonly chart?: { readonly name: string; readonly from?: string | undefined; readonly to: string; readonly origin?: string | undefined } | undefined; readonly rollback?: LiveRun | undefined;
  readonly waiting?: { readonly what: string; readonly objects: readonly ObjectId[]; readonly since: string; readonly until: string } | undefined;
  readonly stop: { readonly possible: boolean; readonly requested?: string | undefined; readonly reason?: string | undefined };
  readonly steps: readonly RunStep[];
  /** What was stored of the new revision. `settled`: with a result. */
  readonly record?: { readonly revision: number; readonly status: HelmStatus; readonly settled: boolean; readonly previous?: { readonly revision: number; readonly status: HelmStatus } | undefined } | undefined;
  readonly outcome?: Outcome | undefined; readonly recoverable: boolean;
  readonly rollout?: Rollout | undefined;
};
/** What the newest record says where no run is known, for example because the plugin was started again. */
export type StoredRun = { readonly source: 'storage'; readonly state: 'recorded' | 'unknown'; readonly text: string; readonly record: { readonly revision: number; readonly status: HelmStatus }; readonly recoverable: boolean };
export type Run = LiveRun | StoredRun;
export const isOver = ({ state }: LiveRun) => state !== 'checking' && state !== 'running' && state !== 'stopping';
export const isActive = (run: Run | undefined): run is LiveRun => run?.source === 'live' && !isOver(run);

/** What came of a call. `reading`: no answer yet. */
export type Refusal = { readonly code: string; readonly message: string; /** The field of the input that it is about: `/version`. */ readonly field?: string | undefined };
/** Why a call never began, although nobody declined it. The same plan or the same stop can be sent again. */
const unsent = { forbidden: 'not allowed', ending: 'Omniview or the connection was closing', window: 'needs the desktop app', questions: 'too many open questions', calls: 'too many running actions', runs: 'too many running changes', host: 'needs a newer Omniview' } as const;
export type Unsent = keyof typeof unsent;
export const unsentWhy = (reason: Unsent) => unsent[reason];
/** What a person was asked and how that ended. The outcome says only that the call ended: the run record says what happened. */
export type Sent = { readonly state: 'asked'; /** The host has its own question open. */ readonly byHost?: true | undefined } | { readonly state: 'over'; readonly at: string; readonly outcome: { readonly status: 'ok'; /** What a stop of it names, where the host keeps a record of it. */ readonly run?: StopRunTargetV1 | undefined } | { readonly status: 'cancelled' } | { /** What the host knows of a stop that it asked the person about. */ readonly status: 'stop'; readonly stands: StopRunResultV1 } | { readonly status: 'denied'; /** For how many seconds the host asks nobody about the same. */ readonly wait: number } | { readonly status: 'unsent'; readonly reason: Unsent } | ({ readonly status: 'error' } & Refusal) };
/** After a no the host answers the same request as declined for this long, and asks nobody. Another plan is another request. */
export const DECLINED_FOR = 30;
/** How many seconds are left of that. The clock of a page can be a moment behind the answer. */
export const restOf = (sent: Sent | undefined, now: string) => sent?.state === 'over' && sent.outcome.status === 'denied' ? Math.max(0, sent.outcome.wait - Math.max(0, Math.floor((Date.parse(now) - Date.parse(sent.at)) / 1000))) : 0;

/** The plugin or the host refused the call, so nothing began. Every other error leaves that open. */
export const isRefusal = (code: string) => ['CONFLICT', 'INVALID_INPUT', 'INVALID_REQUEST'].includes(code);
/** Whether the call reached the plugin, or can have reached it. */
export const isUsed = (sent: Sent | undefined): sent is Extract<Sent, { state: 'over' }> => sent?.state === 'over' && sent.outcome.status !== 'denied' && sent.outcome.status !== 'unsent';
/** A plan as it stands on a page. */
/** A plan that took the place of another one. `open`: nobody looked at it yet. */
export type News<T> = { readonly from: T; readonly said: readonly string[]; readonly open: boolean; readonly look: () => void };
export type Standing<T> = {
  readonly plan?: T | undefined; readonly making: boolean; readonly refused?: Refusal | undefined; readonly before?: T | undefined; readonly again: () => void;
  /** What came of the last time that this very plan was sent. */
  readonly sent?: Sent | undefined;
  /** The run of the release, whoever began it. */
  readonly run?: Run | undefined;
  /** The release changed after the plan was made. */
  readonly moved?: string | undefined;
  /** What the plan says that the one a person looked at did not. Nothing starts until they looked at it. */
  readonly news?: News<T> | undefined;
  /** Why the host would not take a call now. */
  readonly away?: string | undefined;
  readonly now: string;
};
type Stop = { /** Absent where the reason alone says it: a header shows the reason too. */ readonly face?: PageHeaderState | undefined; readonly reason: string };
const attention = (label: string, reason: string): Stop => ({ face: { role: 'attention', label }, reason });
/** Why the plan cannot start now. One reason at a time: the first that a person has to deal with. */
export function stopOf({ plan, making, refused, sent, moved, news, away, now }: Standing<Pick<Planned, 'ready' | 'expires' | 'checks'>>): Stop | undefined {
  if (sent?.state === 'asked') return { face: { role: 'progress', label: 'Starting', motion: 'still' }, reason: 'Already started' };
  if (refused) return attention('No plan', 'Plan again first');
  if (away) return attention(away, 'Connect first');
  if (making || !plan) return { face: { role: 'progress', label: 'Planning', motion: 'auto' }, reason: 'Plan not ready' };
  // A plan is used once, and nobody knows whether one without an answer was.
  if (isUsed(sent) && sent.outcome.status === 'ok') return { face: { role: 'info', label: 'Started' }, reason: 'Plan already used' };
  if (isUsed(sent)) return attention(sent.outcome.status === 'error' && isRefusal(sent.outcome.code) ? 'Refused' : 'Result unknown', 'Plan again first');
  if (moved) return attention('Out of date', 'Plan again first');
  if (Date.parse(now) >= Date.parse(plan.expires)) return attention('Expired', 'Plan again first');
  if (news?.open) return attention('Plan changed', 'Look at the change first');
  const [first] = blockers(plan.checks);
  // What a tick can solve comes last, so nothing else blocks here.
  if (first?.accept !== undefined) return { reason: 'Needs your yes' };
  if (first || !plan.ready) return attention('Blocked', 'Resolve the block first');
  const rest = restOf(sent, now);
  return rest ? { face: { role: 'info', label: 'Not approved' }, reason: `Ask again in ${rest} s` } : undefined;
}

// ---- Words ----

/** The object behind an id: `apps/Deployment//web`. */
export function refIn(id: ObjectId): ObjectRef | undefined {
  const [group, kind, namespace, name, ...rest] = id.split('/');
  return kind && name && !rest.length ? { group: group ?? '', kind, name, ...(namespace ? { namespace } : {}) } : undefined;
}
export const titleIn = (id: ObjectId) => { const ref = refIn(id); return ref ? titleOf(ref) : id; };
/** What a repair leaves, each once: the field, or the object where nothing is told of its fields. */
export const leftBy = ({ objects }: ChangePlan) => [...new Set(objects.flatMap(({ ref, fields }) => fields.flatMap(({ change, path, root = path }) => change !== 'stays' && change !== 'drift' ? [] : root === '*' ? titleOf(ref) : root.replace('spec.template.spec.', ''))))]
  // A container can do the most, and only the first ones have room.
  .sort((a, b) => Number(b.startsWith('containers[')) - Number(a.startsWith('containers[')));
/** `a, b and 3 more`. */
export function some(names: readonly string[], most = 3) {
  const shown = names.slice(0, most), more = names.length - shown.length;
  return more ? `${shown.join(', ')} and ${more} more` : shown.length < 2 ? shown.join('') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)!}`;
}
export const minutes = (seconds: number) => seconds % 60 ? `${seconds} s` : `${seconds / 60} min`;
/** `1:05`, for a time that moves. */
export const spent = (from: string, to: string) => { const seconds = Math.max(0, Math.floor((Date.parse(to) - Date.parse(from)) / 1000)); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; };
/** `r6 → r7`, or `r1` where nothing was before. */
export const revStep = (from: number | undefined, result: number) => from === undefined ? rev(result) : `${rev(from)} → ${rev(result)}`;
export const waitWords: Record<Options['wait'], string> = { hooks: 'Hooks only', workloads: 'Workloads and Jobs' };
/** The first sentence of a text of the plugin, without its full stop and without what follows from it. */
export const brief = (text: string) => (/^(.+?)\.(?:\s|$)/s.exec(text)?.[1] ?? text).split(', so ')[0].trim();

const runFaces: Record<RunState, Face> = {
  checking: face('progress', 'Checking'), running: face('progress', 'Running'), stopping: face('progress', 'Stopping'), succeeded: face('healthy', 'Deployed'),
  failed: face('error', 'Failed'), stopped: face('stopped', 'Stopped'), refused: face('attention', 'Refused'), unknown: face('attention', 'Result unknown'),
};
export const runFace = ({ state, undoing, operation }: LiveRun) => state === 'running' && (undoing || operation === 'uninstall') ? face('progress', 'Uninstalling') : state === 'succeeded' && operation === 'uninstall' ? face('healthy', 'Uninstalled') : runFaces[state];

// ---- A run after a restart ----

/** What tells the run of a page from every other one when only storage is left: its revision, and the time in that record, which no other record has. A page writes it to its address while it sees the run. */
export type PastRun = {
  readonly operation: Operation; readonly revision: number; readonly at: string;
  readonly from?: number | undefined; readonly to?: number | undefined;
  /** How it ended, when the page saw that. */
  readonly end?: 'succeeded' | 'failed' | 'stopped' | undefined;
};
type Stored = Pick<Revision, 'number' | 'status' | 'at' | 'version' | 'note'>;
const operations: readonly string[] = ['rollback', 'upgrade', 'install', 'uninstall'] satisfies readonly Operation[];
const endIn = (word: string | undefined) => word === 'succeeded' || word === 'failed' || word === 'stopped' ? word : undefined;
/** Undefined while the record of the run is not among the ones that were read. */
export function pastOf({ operation, record, started, ended, base, from, to, state }: LiveRun, revisions: readonly Stored[]): PastRun | undefined {
  const at = record && revisions.find(({ number }) => number === record.revision)?.at;
  if (!record || !at) return undefined;
  // Another release of this name can have the number as well. An uninstall makes no revision, so its record is older than it.
  const made = Math.floor(Date.parse(at) / 1000), began = Math.floor(Date.parse(started) / 1000);
  if (operation === 'uninstall' ? made > began : made < began || (ended !== undefined && Date.parse(at) > Date.parse(ended))) return undefined;
  return { operation, revision: record.revision, at, from: base ?? from, to, end: endIn(state) };
}
const numberIn = (word: string | undefined) => Number(/^r([1-9]\d{0,8})$/.exec(word ?? '')?.[1]) || undefined;
export function pastIn({ did, rev: revision, at, from, back, end }: Params): PastRun | undefined {
  const number = numberIn(revision), to = numberIn(back);
  if (!did || !operations.includes(did) || !number || !at || Number.isNaN(Date.parse(at)) || (did === 'rollback' && !to)) return undefined;
  return { operation: did as Operation, revision: number, at, from: numberIn(from), to, end: endIn(end) };
}
export const pastParams = ({ operation, revision, at, from, to, end }: PastRun): Params => ({ did: operation, rev: rev(revision), at, from: from ? rev(from) : undefined, back: to ? rev(to) : undefined, end });
export const noPast: Params = { did: undefined, rev: undefined, at: undefined, from: undefined, back: undefined, end: undefined };
/** The very record of the run, when storage still has it. */
export const storedOf = ({ revision, at }: PastRun, revisions: readonly Revision[]) => revisions.find(item => item.number === revision && item.at === at);
/** Why it failed, in Helm's sentence without the name of the change and of the release, which are the title of the page. */
export function pastCause({ operation }: PastRun, stored: Stored | undefined): string | undefined {
  const why = operation !== 'uninstall' && stored?.status === 'Failed' && stored.note ? brief(stored.note.replace(/^\w+ "[^"]*" failed: /, '')) : undefined;
  return why && capital(why);
}
/** How it ended, as the page saw it or as its record says. The record of an uninstall can have its status from before it. */
export function pastFace({ operation, end }: PastRun, stored: Stored | undefined): Face {
  const why = operation !== 'uninstall' && stored?.status === 'Failed' ? stored.note : undefined, cut = face('attention', 'Interrupted');
  if (why?.endsWith('the connection was closed in Omniview')) return cut;
  if (end) return end === 'succeeded' && operation === 'uninstall' ? face('healthy', 'Uninstalled') : runFaces[end];
  if (stored && isPending(stored.status)) return cut;
  if (stored && operation === 'uninstall') { if (stored.status === 'Uninstalled') return face('healthy', 'Uninstalled'); }
  else if (stored?.status === 'Deployed' || stored?.status === 'Superseded') return runFaces.succeeded;
  else if (stored?.status === 'Failed') return why?.endsWith('marked as failed in Omniview') ? cut : runFaces[why && / failed: stopped (?:in Omniview$|before it was ready)/.test(why) ? 'stopped' : 'failed'];
  return face('attention', 'Result unknown');
}

const stepWords: Record<StepState, Face> = {
  queued: face('progress', 'Queued'), active: face('progress', 'Running'), passed: face('healthy', 'Passed'), failed: face('error', 'Failed'), skipped: face('stopped', 'Not run'), unknown: face('attention', 'Unknown'),
};
const resultWords: Readonly<Record<string, string>> = {
  created: 'Created', changed: 'Changed', unchanged: 'Unchanged', deleted: 'Deleted', kept: 'Kept', gone: 'Already gone', notOurs: 'Not ours', removed: 'Removed again', notApplied: 'Not applied', succeeded: 'Succeeded', failed: 'Failed', timedOut: 'Timed out', stopped: 'Stopped', notRun: 'Not run', unknown: 'Unknown',
};
/** The state of a step in words. `lost`: nobody follows the run now, so work in progress is only the last that was seen. */
export function stepFace({ state, result, planned }: RunStep, run: LiveRun, lost: boolean): Face {
  const { role } = stepWords[state];
  // The plugin passes such a step without doing anything.
  if (planned === 'skip' && state !== 'queued') return face('stopped', 'Skipped');
  if (state === 'active' && lost) return face('attention', 'Was running');
  // What was under way when a person stopped the run did not fail by itself.
  if (state === 'failed' && (result === 'stopped' || (!result && run.state === 'stopped'))) return face('stopped', 'Stopped');
  if (result === 'removed' && run.operation === 'install') return face('healthy', 'Removed');
  if (result === 'notApplied' && run.operation === 'uninstall') return face(role, 'Not deleted');
  return face(result === 'unknown' ? 'attention' : role, (result && resultWords[result]) ?? stepWords[state].label);
}

const actionWords: Record<PlannedAction, string> = { create: 'Created', change: 'Changed', same: 'Unchanged', delete: 'Deleted', keep: 'Kept', gone: 'Already gone', exists: 'Exists already', notOurs: 'Not ours', unknown: 'Unknown' };
export const actionWord = (action: PlannedAction) => actionWords[action];
export const plannedWord = (planned: string) => Object.hasOwn(actionWords, planned) ? actionWords[planned as PlannedAction] : planned === 'run' ? 'Runs' : planned === 'leave' ? 'Kept' : planned === 'skip' ? 'Skipped' : planned;

export function checkFace({ state, blocks, grave }: Check): Face {
  return state === 'pass' ? face('healthy', 'Passed') : blocks ? face('error', 'Blocks') : grave ? face('error', 'Warning') : state === 'unknown' ? face('stopped', 'Unknown') : face('attention', 'Warning');
}
const roles: readonly StatusRole[] = ['error', 'attention', 'stopped', 'healthy'];
/** What blocks first, then what a person decides, then what nobody knows. */
export const byWeight = (checks: readonly Check[]) => [...checks].sort((a, b) => roles.indexOf(checkFace(a).role) - roles.indexOf(checkFace(b).role));
/** The check that is in the way until a person accepts that data is deleted, or can be. */
export const LOSS = 'deletesData';
const urgency = ({ id, accept }: Check) => id === 'access' ? 0 : !accept ? 1 : id === LOSS ? 3 : 2;
/** A missing permission comes first: the API server refuses the dry run for the same reason. What a person can accept comes last, and the loss of data after all: a yes helps only when nothing else blocks. */
export const blockers = (checks: readonly Check[]) => checks.filter(({ state, blocks }) => state !== 'pass' && blocks).sort((a, b) => urgency(a) - urgency(b));
/** What a change does to data. `sure`: it deletes the objects. Otherwise nobody can tell all that goes, and the objects are where to look. `later`: what only the rollback after a failed upgrade deletes. */
export type Loss = { readonly objects: readonly ObjectId[]; readonly later: readonly ObjectId[]; readonly sure: boolean };
export function lossIn(plan: Pick<Planned, 'checks'> & { readonly operation: Operation; readonly objects: readonly PlannedObject[]; readonly fallback?: Fallback | undefined }): Loss | undefined {
  const check = plan.checks.find(({ id }) => id === LOSS), later = plan.fallback?.deletesData ?? [];
  if (!check || (check.state === 'pass' && !check.objects.length && !later.length)) return undefined;
  // An install deletes nothing. What goes, goes with the uninstall after its failure.
  if (plan.operation === 'install') return { objects: [], later: [...new Set([...later, ...check.objects])], sure: check.state !== 'unknown' };
  // The check names both groups. What the upgrade itself deletes stays in the first, also when the rollback deletes it again.
  return { objects: check.objects.filter(id => !later.includes(id) || plan.objects.some(object => object.id === id && object.action === 'delete')), later, sure: check.state !== 'unknown' };
}
/** What a rollback leaves as it is. Data that it deletes does not stay. */
export function leftIn(plan: RollbackPlan): readonly { readonly name: string; readonly object?: ObjectRef | undefined; readonly meta: string }[] {
  const loss = lossIn(plan);
  return plan.left.filter(item => !(item.kind === 'data' && loss?.sure && item.id !== undefined && loss.objects.includes(item.id)))
    .map(item => ({ name: item.name.replace('/', ' '), object: item.id ? refIn(item.id) : undefined, meta: item.kind === 'hook' ? `Ran for ${rev(item.revision)}` : item.kind === 'data' ? 'Data' : 'Kept by policy' }));
}
/** The checks that a person accepted in this plan. */
export const acceptedIn = ({ checks, options }: Pick<Planned, 'checks'> & { readonly options: Options }) => checks.filter(({ accept }) => accept !== undefined && options.accept?.includes(accept));
/** What a check is about, beside its title: its objects, its place, or the template that failed. */
export function aboutOf({ id, objects, missing = [], line, places = [], text, until }: Check): string | undefined {
  if (until) return `until ${clock(until)}`;
  if (missing.length) return some(missing.map(titleIn), 2);
  if (objects.length) return some(objects.map(titleIn), 2);
  if (id === 'values') return line ? `line ${line}` : places.length ? plural(places.length, 'problem') : undefined;
  return id === 'render' ? /[\w./-]+\.(?:ya?ml|tpl|txt)(?:(?:, line |:)\d+)?/.exec(text)?.[0] : id === 'kubeVersion' ? /[<>=~^]+ ?v?[\d.]+\S*/.exec(text)?.[0].replace(/,$/, '') : undefined;
}
/** `Job web` for `Job/web`. */
const spaced = (text: string) => text.replace(/\b([A-Z]\w+)\/(?=[a-z0-9])/g, '$1 ');
/** Why nobody knows it, in one line. */
export const unknownLine = ({ state, text }: Check) => state === 'unknown' ? spaced(brief(text)) : undefined;
/** What blocks, and why, in one line. `about`: what the page knows of it beside the check, which then says enough. `needs`: every permission that lacks. */
export function blockLine(check: Check, needs: readonly string[], about: string | undefined): { readonly title: string; readonly why?: string | undefined } {
  if (check.needs.length) return { title: `Needs ${some(needs, 1)}` };
  // Both sentences count: why no yes can hold, and what a person can do.
  if (check.anew?.length) { const text = spaced(check.text), title = brief(text); return { title, why: text.slice(title.length + 1).trim().replace(/\.$/, '') || undefined }; }
  const why = about ? '' : spaced(brief(check.text)), known = about ?? (check.until || check.places?.length || !why ? aboutOf(check) : undefined);
  return { title: [check.title, known].filter(Boolean).join(' · '), why: why || undefined };
}

/** Without one of these there are no two manifests to compare, so the plan compares nothing. That is not the same as no change. */
const first = ['record', 'target', 'name', 'namespace', 'crds', 'served', 'base', 'chart', 'digest', 'dependencies', 'kubeVersion', 'limits', 'values', 'render', 'shape'];
export const isCompared = ({ checks }: Pick<Planned, 'checks'>) => !checks.some(({ id, state }) => state === 'fail' && first.includes(id));

const key = (object: { readonly ref: ObjectRef }) => idOf(object.ref);
/** The objects that a plan does something else with than the one before it. */
export function newIn(old: ChangePlan, now: ChangePlan): readonly PlannedObject[] {
  const before = new Map(old.objects.map(item => [key(item), JSON.stringify(item)]));
  return now.objects.filter(item => !item.unsteady && before.get(key(item)) !== JSON.stringify(item));
}
/** What differs between two recoveries of one record. */
export function movedRecord(old: RecoveryPlan, now: RecoveryPlan): readonly string[] {
  if (old.digest === now.digest) return [];
  const said = [
    old.record.revision !== now.record.revision ? `${rev(old.record.revision)} → ${rev(now.record.revision)}` : old.record.status !== now.record.status && `${rev(now.record.revision)} ${now.record.status.toLowerCase()}`,
    old.lastWrite !== now.lastWrite && 'last write', old.writer !== now.writer && 'client', JSON.stringify(old.hooks) !== JSON.stringify(now.hooks) && 'hooks',
  ].filter(text => typeof text === 'string');
  return said.length ? said : ['record'];
}
/** What differs between two plans of one change, in a few words each. Values that are hidden have no text, so a basis can differ where nothing else does. What a chart renders differently each time is no change by itself. Undefined: only what a person chose or accepted differs, which the page says elsewhere. */
export function movedBetween(old: ChangePlan, now: ChangePlan): readonly string[] | undefined {
  // The same yes for other objects is another one, also where they have the same names.
  const yeses = new Map(old.checks.map(({ id, accept }) => [id, accept])), other = now.checks.filter(({ id, accept }) => accept !== undefined && (yeses.get(id) ?? accept) !== accept);
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (old.basis === now.basis) return same(old.options, now.options) ? [] : undefined;
  const steady = <T extends { readonly unsteady?: boolean | undefined }>(items: readonly T[]) => items.filter(({ unsteady }) => !unsteady);
  const after = new Set(now.objects.map(key)), objects = [...newIn(old, now), ...steady(old.objects).filter(item => !after.has(key(item)))];
  const states = new Map(old.checks.map(({ id, state }) => [id, state]));
  const said = [
    old.head && now.head && (now.head.revision !== old.head.revision ? `${rev(old.head.revision)} → ${rev(now.head.revision)}` : now.head.status !== old.head.status && `${rev(now.head.revision)} ${now.head.status.toLowerCase()}`),
    objects.length > 0 && some(objects.map(({ ref }) => titleOf(ref)), 1),
    !same(steady(old.hooks), steady(now.hooks)) && 'hooks',
    ...('crds' in old && 'crds' in now ? [
      old.chart?.digest !== now.chart?.digest && 'chart package',
      !same(old.values, now.values) && 'values',
      !same(old.crds, now.crds) && 'CRDs',
      !same(old.fallback, now.fallback) && `${undoOf(now.operation)} on failure`,
    ] : []),
    ...(old.operation === 'install' && now.operation === 'install' ? [old.space !== now.space && 'namespace'] : []),
    ...(old.operation !== 'uninstall' && now.operation !== 'uninstall' ? [!same(old.reach, now.reach) && 'rights'] : []),
    ...(old.operation === 'uninstall' && now.operation === 'uninstall' ? [old.revisions !== now.revisions && 'revisions'] : []),
    ...now.checks.filter(check => !check.live && (other.includes(check) || (check.id !== LOSS && states.get(check.id) !== check.state && (check.accept === undefined || yeses.get(check.id) !== check.accept)))).map(({ id, title }) => id === LOSS ? 'loss of data' : title.toLowerCase()),
  ].filter(text => typeof text === 'string');
  return said.length ? said : ['a hidden value'];
}

// ---- What a run says of its release ----

/** An operation without a result, with what its run says of it: it goes on, it is over, or no run is known. The record alone would say that it runs. */
export function heardOf<T extends Pick<ReleaseFacts, 'head' | 'pending'>>(facts: T, run: Run | undefined): T {
  const { pending, head } = facts;
  if (!pending || !run) return facts;
  const alone = { ...facts, pending: { ...pending, alone: true } };
  if (run.source === 'storage') return run.state === 'unknown' ? alone : facts;
  if (!isOver(run)) return { ...facts, pending: { ...pending, stuck: false, run: { label: 'Omniview', seen: true } } };
  // An uninstall of another client works on the same revision, with a status of its own.
  const last = run.rollback ?? run, own = last.operation === 'uninstall' ? 'Uninstalling' : `Pending ${last.operation}`;
  return last.result !== head.number || own !== head.status ? alone : run.recoverable ? { ...facts, pending: { ...pending, stuck: true } } : facts;
}

// ---- The steps of a run ----

/** `Roll back web to r3`, `Upgrade web to 2.10.0`, `Install web`. An upgrade that keeps its chart changes values alone. */
export const titleOfRun = ({ operation, to, chart }: Pick<LiveRun, 'operation' | 'to' | 'chart'>, name: string) => operation === 'rollback' ? `Roll back ${name} to ${rev(to ?? 0)}` : operation === 'install' ? `Install ${name}` : operation === 'uninstall' ? `Uninstall ${name}` : `Upgrade ${name}${chart && chart.from !== chart.to ? ` to ${chart.to}` : ''}`;
export const nounOf = ({ operation, to }: LiveRun) => operation === 'rollback' ? `Rollback to ${rev(to ?? 0)}` : capital(operation);
/** Whether an object of the cluster is not what it was before the run, or may not be. What a hook did nobody knows. */
export const hasChanged = ({ steps, outcome }: LiveRun) => (outcome?.unknown ?? 0) > 0 || steps.some(({ kind, result }) => (kind === 'object' || kind === 'definition' || kind === 'namespace') && ['created', 'changed', 'deleted', 'removed', 'unknown'].includes(result ?? ''));
/** Whether a run left everything as it was: no object, no hook, no data and no revision. */
export const didNothing = (run: LiveRun) => !hasChanged(run) && !run.record && !run.rollback?.record && run.steps.every(({ kind, started }) => kind !== 'hook' || !started)
  && (!run.outcome || (run.outcome.applied === 0 && !run.outcome.lostData.length && !run.outcome.left.length && !run.outcome.stillRunning.length));
/** How the uninstall after a failed install went, or the rollback after a failed upgrade. */
export function undoneFace(run: LiveRun): Face | undefined {
  const { outcome, options, rollback, state } = run;
  if (!outcome) return undefined;
  switch (outcome.uninstalled) {
    case undefined: break;
    case 'no': return undefined;
    case 'succeeded': return face('healthy', 'Uninstalled');
    case 'unknown': return face('attention', 'Uninstall result unknown');
    default: { const why = outcome.uninstallReason ? `: ${brief(outcome.uninstallReason)}` : ''; return face(outcome.uninstalled === 'failed' ? 'error' : outcome.uninstalled === 'refused' ? 'attention' : 'stopped', `Uninstall ${outcome.uninstalled}${why}`); }
  }
  const to = rollback?.to === undefined ? '' : ` to ${rev(rollback.to)}`, because = rollback?.outcome?.text ?? outcome.rollbackReason, why = because ? `: ${brief(because)}` : '';
  switch (outcome.rolledBack) {
    case undefined: return undefined;
    case 'no': return options.onFailure !== 'rollback' || (state !== 'failed' && outcome.applied === 0) || outcome.code === 'deployed' ? undefined
      : face('stopped', state !== 'failed' || hasChanged(run) ? `No rollback${outcome.rollbackReason ? `: ${brief(outcome.rollbackReason)}` : ''}` : 'Rollback not needed');
    case 'succeeded': return face('healthy', `Rolled back${to}`);
    case 'failed': return face('error', `Rollback failed${why}`);
    case 'stopped': return face('stopped', 'Rollback stopped');
    case 'refused': return face('attention', `Rollback refused${why}`);
    case 'unknown': return face('attention', 'Rollback result unknown');
  }
}
export const nameOfStep = ({ kind, object, name }: RunStep, { result, operation }: LiveRun) =>
  kind === 'check' ? 'Check plan' : kind === 'record' ? `Store ${rev(result)} as ${operation === 'uninstall' ? 'uninstalling' : 'pending'}` : kind === 'wait' ? operation === 'uninstall' ? 'Removal' : 'Readiness' : kind === 'result' ? 'Record result' : object ? titleIn(object) : name ?? 'Step';
/** The step to look at first: the one that went wrong, then the one in progress, then the last that ended. */
export const focusOf = ({ steps }: LiveRun): RunStep | undefined => steps.find(({ state }) => state === 'failed') ?? steps.find(({ state }) => state === 'unknown') ?? steps.find(({ state }) => state === 'active') ?? steps.filter(({ state }) => state === 'passed').at(-1) ?? steps[0];
/** How many objects of a run are applied. The outcome has the totals of the record. Until there is one, each object is a step. `unlisted` have no step here. */
export function appliedIn({ steps, outcome, operation }: LiveRun) {
  // What an uninstall leaves is no work of it.
  const objects = steps.filter(({ kind, planned }) => kind === 'object' && (operation !== 'uninstall' || planned === 'delete'));
  const applied = outcome?.applied ?? objects.filter(({ state }) => state === 'passed').length;
  const total = outcome ? outcome.applied + outcome.notApplied + outcome.unknown : objects.length;
  return { applied, total, unlisted: Math.max(0, total - objects.length) };
}
