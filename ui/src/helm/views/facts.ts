import type { IconName, IdentityRef, LinkTarget } from '@omniviewdev/kit';
import type { ReactNode } from 'react';

import { amount, healthFace, lastSeen, managers, plural, type Face, type HealthFact, type HelmStatus, type HookStatus } from './words';

// Everything a release view may know. What the backend answers is made into these types in one place (`../record.ts`),
// and a view has an answer for every state of them. It imports nothing of the plugin, so it can be drawn from any source of facts.

/** A fact, or why there is none. Where the reason matters a view reads it with `match`, which asks for a branch for each state. `valueOf` is for the places that say nothing when there is no value. */
export type Known<T> =
  | { readonly state: 'known'; readonly value: T }
  /** The last value that was read. Nothing vouches for it now. */
  | { readonly state: 'stale'; readonly value: T; readonly since: string }
  /** The API refused the read. A fact about our reader, never about the object. */
  | { readonly state: 'denied'; readonly needs: string }
  /** The API answered that there is no such thing. A fact about the object. `expected`: the stored record says that it should be there. */
  | { readonly state: 'absent'; readonly reason?: string | undefined; readonly expected?: boolean | undefined }
  /** Nobody asked, or there was no usable answer. The reason is a sentence without its full stop. `word` is short for an answer that did not help: somebody did ask. */
  | { readonly state: 'unknown'; readonly reason: string; readonly word?: string | undefined };
export const known = <T>(value: T): Known<T> => ({ state: 'known', value });
export const denied = (needs: string) => ({ state: 'denied', needs }) as const;
export const absent = { state: 'absent' } as const;
export const unknown = (reason: string) => ({ state: 'unknown', reason }) as const;
/** Every way to have no value. */
export type Unanswered = Exclude<Known<never>, { state: 'known' | 'stale' }>;
export function match<T, R>(fact: Known<T>, on: {
  readonly known: (value: T) => R; readonly stale: (value: T, since: string) => R; readonly denied: (needs: string) => R;
  readonly absent: (about: Extract<Known<T>, { state: 'absent' }>) => R; readonly unknown: (reason: string, word: string | undefined) => R;
}): R {
  switch (fact.state) {
    case 'known': return on.known(fact.value);
    case 'stale': return on.stale(fact.value, fact.since);
    case 'denied': return on.denied(fact.needs);
    case 'absent': return on.absent(fact);
    case 'unknown': return on.unknown(fact.reason, fact.word);
  }
}
/** A read that a person asked for, and that is not back yet. */
export type Asked<T> = Known<T> | { readonly state: 'reading' };
export const valueOf = <T>(fact: Known<T>): T | undefined => fact.state === 'known' || fact.state === 'stale' ? fact.value : undefined;

/** A value that may be printed. One that is masked has no place to keep its text, so a view cannot leak it. */
export type Shown = { readonly text: string; readonly masked?: never } | { readonly masked: true; readonly text?: never };
export const text = (value: string): Shown => ({ text: value });
export const masked: Shown = { masked: true };

/** The key of the look of an object's kind in the window's store, and the glyph that stands until the store has one. */
export type ObjectGlyph = (object: Pick<ObjectRef, 'group' | 'kind'>) => { readonly type?: string | undefined; readonly fallback: IconName };
/** Where the facts come from. Opaque: whose connection it is, and what it points to, is not a view's business. */
export type Connection = {
  readonly id: string; readonly label: string;
  /** What stands for it beside its name. */
  readonly identity?: IdentityRef | undefined;
  /** The key of the look that every release has in the window's store. */
  readonly releaseVisual: string;
  /** How an object's kind looks. */
  readonly objectGlyph?: ObjectGlyph | undefined;
  /** Whether objects of a kind lie in a namespace, where that is known. */
  readonly isNamespaced?: ((object: Pick<ObjectRef, 'group' | 'kind'>) => boolean | undefined) | undefined;
  /** The key of the look of one workload: the logo of what it runs. */
  readonly logo?: ((object: ObjectRef) => string | undefined) | undefined;
};
/** How the facts were read. Only an open and healthy watch is live. */
export type Reading =
  | { readonly state: 'live'; readonly at: string }
  /** Read once. `needs` is the permission without which nobody can follow it. */
  | { readonly state: 'read'; readonly at: string; readonly needs?: string | undefined }
  /** `trying`: the reader asks again by itself. */
  | { readonly state: 'stale'; readonly since: string; readonly trying?: boolean | undefined };

/** `group/Kind/namespace/name`: one release can hold ten objects of a kind, and the same name in two namespaces. */
export type ObjectId = string;
export type ObjectRef = {
  readonly group: string; readonly version?: string | undefined; readonly kind: string;
  /** Absent: not in the manifest, so the object is in the namespace of the release or in none. */
  readonly namespace?: string | undefined; readonly name: string;
};
/** `apps/v1`, as a manifest writes it. */
export const apiVersionOf = ({ group, version }: ObjectRef) => [group, version].filter(Boolean).join('/');
export const idOf = ({ group, kind, namespace = '', name }: ObjectRef): ObjectId => `${group}/${kind}/${namespace}/${name}`;

/** One fact of an object in the words of its kind: `Minimum` `2`, `Address` `Assigned`. */
type Fact = { readonly label: string; readonly value: string; readonly mono?: boolean | undefined };
export type Amounts = { readonly cpu?: number | undefined; readonly memory?: number | undefined };
/** One value of now: it is on its way, or there is none and why. */
export type Used = { readonly state: 'pending' } | { readonly state: 'none'; readonly reason: string } | { readonly state: 'value'; readonly value: number; /** When it was read, where that is long ago. */ readonly age?: string | undefined };
/** What the Pods of a release use now. It is there only where something measures them. */
export type Usage = {
  readonly of: (pod: ObjectId) => { readonly cpu: Used; readonly memory: Used } | undefined;
  /** What the measured ones use together, and how many of all they are. */
  readonly together?: { readonly cpu: number; readonly memory: number; readonly pods: number } | undefined;
  readonly format: (amount: number, of: keyof Amounts) => string;
};
export type LiveObject = {
  /** The role `info` is a fact without a verdict, such as `ClusterIP · 8443`. */
  readonly state: Face;
  /** Kubernetes gives another one to an object that takes the place of this one. */
  readonly uid?: string | undefined;
  /** Its marks say that it is of this release. Absent where nobody read them. */
  readonly owned?: boolean | undefined;
  /** What is wrong, in words, with the message as it was reported. */
  readonly problem?: { readonly title: string; /** The same for a narrow row that has the word of the state beside it. */ readonly brief?: string | undefined; readonly message?: string | undefined; readonly since?: string | undefined } | undefined;
  /** Of a ReplicaSet of a workload that has more than one: whether it is the one that the rollout goes to. */
  readonly rollout?: 'current' | 'previous' | undefined;
  /** Set where the object is read once and nobody follows it, beside others that are followed. */
  readonly readAt?: string | undefined;
  readonly created?: string | undefined;
  readonly replicas?: { readonly ready: number; readonly desired: number } | undefined;
  /** Of a workload: what its containers run. */
  readonly images?: readonly string[] | undefined;
  /** Of a workload: what it is made of now was fully there once, by the record of the cluster. */
  readonly served?: boolean | undefined;
  readonly pod?: {
    readonly ready: boolean; /** It has not been ready once since it was made. */ readonly neverReady?: boolean | undefined; readonly node?: string | undefined; readonly restarts?: number | undefined;
    /** Needs its own cluster-wide read of nodes, so it is often missing. */
    readonly zone?: string | undefined;
    /** What bounds its CPU in cores and its memory in bytes, where every container says it. */
    readonly requests?: Amounts | undefined; readonly limits?: Amounts | undefined;
  } | undefined;
  /** Of a Service: how many Pods stand behind it, and how many of them it offers no traffic. */
  readonly endpoints?: { readonly ready: number; readonly notReady: number } | undefined;
  /** Of a Service: its type. */
  readonly type?: string | undefined;
  /** Of a Service that is a name in the DNS: where it leads. It has no endpoints. */
  readonly elsewhere?: string | undefined;
  /** Of a Service: how many of its Pods the release did not bring. */
  readonly others?: number | undefined;
  /** Of a disruption budget: how many Pods it keeps. */
  readonly keeps?: string | undefined;
  readonly facts?: readonly Fact[] | undefined;
  /** What the cluster reported of it. Kubernetes drops an event after a time, so an empty list says nothing about a cause. */
  readonly events?: Known<readonly { readonly at: string; readonly reason: string; readonly message?: string | undefined }[]> | undefined;
};

export type HookRun = {
  /** The stages it is of, such as `pre-upgrade`, and `test`. */
  readonly events: readonly string[]; readonly weight: number; readonly deletePolicy?: string | undefined; readonly status: HookStatus;
  readonly from?: string | undefined; readonly to?: string | undefined;
  /** The run is of the operation that made the revision or ended it, or of a test after it. */
  readonly own?: boolean | undefined;
  /** What is proven of each stage. `last`: the run was there, and `status` says how it went. */
  readonly stages?: Readonly<Record<string, 'passed' | 'notRun' | 'last' | 'unknown'>> | undefined;
  readonly reason?: string | undefined; readonly message?: string | undefined; readonly exitCode?: number | undefined; readonly attempts?: number | undefined;
  readonly logs: Known<string>;
};
type MemberBase = {
  readonly id: ObjectId; readonly ref: ObjectRef;
  readonly live: Known<LiveObject>;
  /** The namespace where the cluster has it, or would: empty for one of the whole cluster. Undefined until the cluster said so. */
  readonly space?: string | undefined;
};
/** An object of the release: rendered, made by a controller, or run as a hook. */
export type Member = MemberBase & (
  /** `file` is the template that rendered it. */
  | { readonly relation: 'manifest'; readonly file?: string | undefined; /** Of a Secret: it has keys that look like a login, or only machines read it, by its type and the names of its keys. */ readonly use?: 'login' | 'secret' | 'other' | undefined }
  /** `owner` is proven by UID. `template` names the one Helm revision whose stored Pod template it has. */
  | { readonly relation: 'controller'; readonly owner: ObjectId; readonly template?: number | undefined }
  /** For a hook, `live` says whether its object is still there. */
  | { readonly relation: 'hook'; readonly revision: number; readonly hook: HookRun }
);
export type Relation = Member['relation'];
export type HookMember = Extract<Member, { relation: 'hook' }>;
export type Edge = {
  readonly from: ObjectId; readonly to: ObjectId; readonly kind: 'routes' | 'selects' | 'needs';
  /** No field declares it: the text of a variable is the address of the Service. */
  readonly named?: boolean | undefined;
  /** The field that says so: `spec.rules[0]`. */
  readonly field: string;
  /** Why nothing gets through: `Port 8081 missing`. */
  readonly fault?: string | undefined;
};
/** A part that has no answer. `namespace` is set where others of its kind have one. */
export type Gap = { readonly namespace?: string | undefined; readonly why: Unanswered; /** What nobody knows, where that is one kind. */ readonly kind?: string | undefined };
/** An object that the release does not bring, and that leads to one of its own or is needed by one. */
export type Neighbour = MemberBase & { readonly relation: 'neighbour'; /** The release that it belongs to, where its marks name one. */ readonly of?: string | undefined };

/** Where an Ingress leads from. `base` is the address without its path. */
export type Entry = { readonly namespace: string; readonly name: string; readonly at: { readonly host: string; readonly service: string; readonly port: string }; readonly base: string };
/** `whole`: it is an address as it stands, and no pattern of many. */
export type EntryAddress = { readonly address: string; readonly whole: boolean };
/** One address of a release, as an Ingress or a Service states it. Nobody asked whether it answers. */
export type Way = {
  readonly id: string; readonly address: string; readonly to: string;
  /** What a person can paste elsewhere. */
  readonly copies?: string | undefined;
  /** How many paths lead there, when it is more than one. A path can hold the secret of a webhook: `entry` says which Ingress to read for them, at a press. */
  readonly paths?: number | undefined;
  readonly entry?: Entry | undefined;
  /** The Ingress names a certificate for the host. */
  readonly secure?: boolean | undefined;
  /** The Pods behind it, or why nobody knows. */
  readonly state?: Face | undefined; readonly unread?: string | undefined;
  readonly forward?: { readonly namespace: string; readonly name: string; readonly port: number } | undefined;
};
/** `gap`: what could not be read beside them. */
export type Access = { readonly ways: readonly Way[]; readonly more: number; readonly gap?: Unanswered | undefined };

export type Difference = 'added' | 'removed' | 'differs';
/** One place that differs between two stored revisions. A place that is masked says only that it changed. A side without a value is absent. */
export type Place = { readonly path: string; readonly change: Difference | 'order'; readonly from?: Shown | undefined; readonly to?: Shown | undefined };
/** An object whose stored manifests differ. `places` is known only of a comparison that looked into it, and `more` counts the ones it does not list. */
export type ChangedObject = { readonly id: ObjectId; readonly ref: ObjectRef; /** `kept`: a chart dropped it and Helm left it in the cluster. `mayRemain`: nobody knows whether it is still there. */ readonly change: Difference | 'kept' | 'mayRemain'; readonly hook: boolean; readonly was?: string | undefined; readonly places?: readonly Place[] | undefined; readonly more?: number | undefined };
/** One typed field that moved. Supplied values never come here: nothing says which of them are secret. */
export type FieldChange = { readonly field: 'chart' | 'app' | 'image' | 'replicas' | 'port'; readonly label: string; readonly from: Shown; readonly to: Shown; /** The objects in which it moved so. */ readonly in?: readonly ObjectId[] | undefined };
export type ChangeSet = {
  /** The older revision of the two. In a history it is the last one that finished. */
  readonly against: number;
  readonly fields: readonly FieldChange[];
  /** Images and counts that differ too, and that the answer only counts. */
  readonly unlisted?: number | undefined;
  /** Supplied values that differ: counted, and named as far as a name may be told. `settings` covers the ones without a name. */
  readonly values: Known<{ readonly settings: number; readonly names: readonly { readonly name: string; readonly settings: number }[]; readonly places?: readonly Place[] | undefined }>;
  /** Objects whose stored manifests differ. `listed` can be shorter than the counts. */
  readonly objects?: Known<{
    readonly added: number; readonly removed: number; readonly differs: number; /** Not counted with the others: nothing became of them. */ readonly kept?: number | undefined; readonly mayRemain?: number | undefined;
    /** What failed revisions made since `against` and that neither of the two has. `listed` can be shorter than `count`. */
    readonly behind?: { readonly count: number; readonly of: readonly number[]; readonly listed: readonly ObjectRef[] } | undefined;
    /** Some documents name no object, so they were not compared. */
    readonly unidentified: boolean; /** Those of the hooks, which are no objects of the release. */ readonly hooks?: { readonly added: number; readonly removed: number; readonly differs: number } | undefined;
    readonly listed: readonly ChangedObject[];
  }> | undefined;
  /** The release notes differ. Their text is not compared. */
  readonly notes?: boolean | undefined;
  /** Why no value is told at all, as a sentence. */
  readonly withheld?: string | undefined;
  readonly unchanged?: readonly { readonly label: string; readonly value: Shown }[] | undefined;
};
/** What is proven of an operation. `stoppedAt`: the hooks before or after the objects at which it stopped. Without `operation` the record allows more than one. */
export type Operation = { readonly operation?: 'install' | 'upgrade' | 'rollback' | 'delete' | undefined; readonly finished?: boolean | undefined; readonly stoppedAt?: 'before' | 'after' | undefined };
/** `origin`: the source that Omniview took the chart of this very revision from. */
type Origins = { readonly origin?: { readonly id: string; readonly mark: string } | undefined };
export type Revision = Origins & {
  readonly number: number; readonly status: HelmStatus; readonly at?: string | undefined;
  readonly chart?: string | undefined; readonly version?: string | undefined; readonly app?: string | undefined;
  /** Helm's own sentence about it. */
  readonly note?: string | undefined;
  /** What a person wrote about it in Omniview. */
  readonly comment?: string | undefined;
  /** Why its record was not read. Then the chart, the times and the note are not known, which is not the same as not there. */
  readonly unread?: string | undefined;
  /** What the plugin proves of the operation that made it, or that ended the release. */
  readonly operation?: Operation['operation']; readonly finished?: Operation['finished']; readonly stoppedAt?: Operation['stoppedAt'];
  /** Compared with the last one before it that finished. Absent: there is none, so all of it is new. */
  readonly change: Known<ChangeSet>;
  /** Why it cannot be rolled back to, when that is known. */
  readonly unusable?: string | undefined;
  /** The client that stored its record first, by the name that it gave itself. Helm stores no person. */
  readonly by?: string | undefined;
};

/** An image that cannot be pulled, a container that ends, one that takes too much memory, a Secret, ConfigMap or key that is not there, and no node that fits. */
export type CauseKind = 'image' | 'exit' | 'memory' | 'config' | 'place';
export type Health = HealthFact & {
  /** The cause in a few words, else what is wrong: `Image not pulled: web:1`. */
  readonly title: string;
  /** The whole of it, for a description. */
  readonly detail?: string | undefined;
  readonly since?: string | undefined;
  /** What kind of cause it is, where the cluster named one that leads somewhere. */
  readonly cause?: CauseKind | undefined;
  /** What to open first. */
  readonly failing: readonly ObjectId[];
  /** What this judgment leaves out: `2 workloads unknown`. */
  readonly gaps?: string | undefined;
};
/** The Pods of a release. `more` were found and are not listed, `gap` says why those of some workloads are not known at all. */
export type PodsRead = { /** Pods that ended and that Kubernetes still keeps, such as evicted ones. They are not in `total`. */ readonly ended?: number | undefined; readonly total: number; readonly ready: number; readonly more: number; readonly gap?: Unanswered | undefined };
/** A tool that marked objects of a release, and how many. */
export type MarkingTool = { readonly kind: 'flux' | 'argo'; /** The object of the tool. */ readonly object: { readonly kind: string; readonly namespace?: string | undefined; readonly name: string }; readonly objects: number };
/** The marks that tools wrote on the objects of a release. Anybody can write one, so it is a claim and is never called verified. `tools` marked most of the `of` objects that count, and `stray` fewer. */
export type Manager = { readonly tools: readonly MarkingTool[]; readonly stray: readonly MarkingTool[]; readonly of: number };
/** One object of a stored manifest, by what the record calls it. */
export type StoredObject = { readonly id: ObjectId; readonly ref: ObjectRef; readonly hook: boolean; /** The name of a hook in the older revision, where its template gave it another one. */ readonly was?: string | undefined };
/** The stored text of one object. `hidden` counts the places that are covered. `cut`: only its first part. */
export type StoredText = { readonly text: string; readonly hidden: number; readonly cut: boolean; readonly withheld?: string | undefined };
export type Coverage = {
  /** The revision whose stored manifest the members are from. */
  readonly revision: number;
  /** Objects in the stored manifest, listed or not. */
  readonly manifest: number;
  /** How many of them the cluster answered for. Undefined while nobody asked. */
  readonly observed?: number | undefined;
  readonly denied: readonly ObjectId[];
  /** Objects and hooks beyond what one release may list, documents that name no object, and a manifest that was not read to its end. */
  readonly moreObjects: number; readonly moreHooks: number; readonly unidentified: number; readonly cut: boolean;
};
/** `namespace` is where Helm keeps the record, which is the address of the release. `installedIn` is set when its objects go to another one, as Flux can do. */
export type ReleaseName = { readonly namespace: string; readonly name: string; readonly installedIn?: string | undefined };
/** Where an object is whose manifest names no namespace. */
export const homeOf = ({ namespace, installedIn }: ReleaseName) => installedIn ?? namespace;
export const nameOf = ({ namespace, name }: ReleaseName) => `${namespace}/${name}`;

/** One version of a chart in one source, as a review of an upgrade is opened with it. */
export type Newer = { readonly version: string; readonly name: string; readonly source: string; readonly mark?: string | undefined; readonly digest?: string | undefined };

export type ReleaseFacts = {
  readonly connection: Connection; readonly release: ReleaseName;
  /** The key of this release's own visual in the window's store. */
  readonly visual?: string | undefined;
  readonly now: string; readonly reading: Reading;
  /** When the live state of the objects was read, where that is not followed as the record is, or when a right to some of it was last refused. */
  readonly observedAt?: string | undefined;
  /** A part of the live state is refused, and says so itself. The rest is of now. */
  readonly partRefused?: boolean | undefined;
  /** The newest stored revision, and the last one that Helm records as deployed. They differ during and after a failed attempt. */
  readonly head: Revision; readonly deployed?: Revision | undefined;
  /** Newest first. `missing` are ranges that storage no longer holds, `omitted` counts older records that were not read. */
  readonly revisions: { readonly items: readonly Revision[]; readonly missing: readonly string[]; readonly omitted: number };
  readonly health: Known<Health>;
  readonly members: readonly Member[];
  readonly coverage: Coverage;
  /** How many Pods run it. The ones that are listed are members. */
  readonly pods: Known<PodsRead>;
  /** Who leads to what: from an entry to a Service, to a workload, and to what its Pods need. */
  readonly path: Known<readonly Edge[]>;
  /** Why nobody knows a part of it, when the rest is known. No connection is drawn there, which is not the same as none. */
  readonly routes: readonly Gap[]; readonly services: readonly Gap[]; readonly needs: readonly Gap[];
  readonly neighbours: readonly Neighbour[];
  readonly access: Known<Access>;
  readonly usage?: Usage | undefined;
  /** The claims that hold its data. Undefined: nobody asked. */
  readonly volumes?: Known<Volumes> | undefined;
  readonly drift: readonly { readonly object: ObjectId; readonly path: string; readonly stored: Shown; readonly live: Shown }[];
  readonly manager: Known<Manager>;
  /** The newest revision has no result yet. Helm accepts no other write until it has one. */
  readonly pending?: {
    readonly run?: { readonly label: string; readonly seen: boolean } | undefined;
    /** Only its record speaks for it: no run of this plugin is known, so nobody can say that it goes on. */
    readonly alone?: boolean | undefined;
    /** The run of Omniview is over, or nothing was heard of it for so long that its client may be gone. Only then is a recovery offered. */
    readonly stuck: boolean; readonly since?: string | undefined;
    /** When that is so, if nothing more is heard of it. */
    readonly quietAt?: string | undefined;
  } | undefined;
  /** The revision to offer first in a rollback review. */
  readonly rollback?: { readonly to: number } | undefined;
  /** A newer version of the same chart, from the source that is proven to be its own or that the person chose. */
  readonly newer?: Newer | undefined;
  /** That a person keeps it at a version, or that nobody can say so. It stops no upgrade. */
  readonly held?: string | undefined;
  /** Of a first install that failed: what was observed, oldest first. */
  readonly steps?: readonly { readonly at: string; readonly face: Face }[] | undefined;
  readonly record: {
    readonly storage: string; readonly also?: Twin | undefined; readonly firstDeployed?: string | undefined; readonly deleted?: string | undefined;
    /** The hooks at which an operation without a good end stopped: those before its objects, or after them. Absent: the record allows more than one answer. */
    readonly stoppedAt?: 'before' | 'after' | undefined;
    /** The operation that made the newest revision, or that ended the release. Absent: the record allows more than one. */
    readonly operation?: 'install' | 'upgrade' | 'rollback' | 'delete' | undefined;
    /** It came to a good end. */
    readonly finished?: boolean | undefined;
    readonly description?: string | undefined; readonly deprecated?: boolean | undefined;
    /** Plain text by the author of the chart. `hidden` counts the values that the reader covered in it. */
    readonly notes: Known<{ readonly text: string; readonly cut: boolean; readonly hidden: number }>;
    readonly more?: readonly Fact[] | undefined;
  };
};

// ---- What a person can do. A callback that is absent draws no control. ----

export type Params = Readonly<Record<string, string | undefined>>;
export const releaseTabs = [
  { id: 'overview', label: 'Overview' }, { id: 'resources', label: 'Resources' }, { id: 'topology', label: 'Topology' }, { id: 'history', label: 'History' },
] as const;
export type ReleaseTab = (typeof releaseTabs)[number]['id'];
export const releaseSheets = ['record', 'notes', 'manifest'] as const;
export type ReleaseSheet = (typeof releaseSheets)[number];
/** `usedBy`: what of the release has it, such as `StatefulSet/db`. */
export type Volume = { readonly ref: ObjectRef; readonly state: Face; readonly size?: string | undefined; readonly storageClass?: string | undefined; readonly usedBy?: string | undefined };
/** `gaps`: where nobody knows of any, beside those that are known. */
export type Volumes = { readonly items: readonly Volume[]; readonly more: number; readonly gaps: readonly Gap[] };
export type ReleaseAct = {
  readonly link: {
    readonly tab: (tab: ReleaseTab, params?: Params) => LinkTarget;
    readonly object?: ((object: Member | Neighbour) => LinkTarget | undefined) | undefined;
    readonly chart?: ((version: string) => LinkTarget) | undefined;
  };
  readonly openTab: (tab: ReleaseTab, params?: Params) => void;
  /** Changes parameters of this page. The ones it does not name stay. */
  readonly setParams: (next: Params) => void;
  readonly openReleases: () => void;
  readonly copy: (text: string) => Promise<void>;
  readonly refresh?: (() => void) | undefined;
  readonly openObject?: ((object: Member | Neighbour) => void) | undefined;
  readonly openRun?: (() => void) | undefined;
  /** Opens the logs of a workload, or restarts it. `working`: a press is not done yet. */
  readonly logs?: ((member: Member) => void) | undefined;
  readonly restart?: ((member: Member) => void) | undefined;
  readonly working?: 'logs' | 'restart' | 'forward' | 'paths' | undefined;
  /** Reads the paths of an Ingress, and copies the address or lists the several. */
  readonly copyEntry?: ((entry: Entry) => void) | undefined;
  /** The entry whose address was copied last. */
  readonly copied?: Entry | undefined;
  /** Opens the dialog that forwards a port of a Service. */
  readonly forward?: ((at: NonNullable<Way['forward']>) => void) | undefined;
  /** Draws the keys of a Secret of the release. */
  readonly secret?: ((member: Member) => ReactNode) | undefined;
  /** `first`: the object to look at. */
  readonly compareLive?: ((first?: ObjectId) => void) | undefined;
  /** Opens the review of an upgrade, with this version filled in. */
  readonly upgrade?: ((to?: Newer) => void) | undefined;
  /** `repair`: only while this revision is the deployed one. */
  readonly rollback?: ((to: number, repair?: boolean) => void) | undefined;
  /** Opens the review of the recovery of an operation that has no result. */
  readonly recover?: (() => void) | undefined;
  readonly install?: (() => void) | undefined;
  readonly uninstall?: (() => void) | undefined;
  /** Puts another release beside this one. */
  readonly compareWith?: (() => void) | undefined;
  /** Makes a new release after this one, here or in another cluster. */
  readonly copyTo?: (() => void) | undefined;
  /** Shows the stored text of one object of the newest manifest. With `changed`, of both revisions that the history compares. */
  readonly openManifest?: ((id: ObjectId, changed?: boolean) => void) | undefined;
};
export type ReleaseViewProps = { readonly facts: ReleaseFacts; readonly act: ReleaseAct; readonly params: Params };

// ---- The list ----

/** Another release under the same name and namespace, in the other kind of object that Helm can store releases in. */
export type Twin = { readonly storage: string; readonly revision: number; readonly status: HelmStatus };
export type ReleaseRow = ReleaseName & Origins & {
  /** Something of it was refused, also where its health is known. */
  readonly refused?: boolean | undefined;
  readonly storage?: string | undefined; readonly also?: Twin | undefined;
  readonly key: string; readonly visual?: string | undefined;
  readonly revision: number; readonly status: HelmStatus; readonly note?: string | undefined; readonly updated?: string | undefined;
  /** When this installation began. Another one under the same name has another time. */
  readonly firstDeployed?: string | undefined;
  /** Set when the newest revision is not the deployed one and that is known. */
  readonly lastDeployed?: number | undefined;
  readonly chart?: string | undefined; readonly version?: string | undefined; readonly app?: string | undefined;
  /** Why its record was not read. `awaited`: it is on its way, and nobody has to ask for it. */
  readonly unread?: string | undefined; readonly awaited?: boolean | undefined;
  /** Since when its source follows nothing. One row says it for the whole answer. */
  readonly quiet?: string | undefined;
  /** The run of Omniview that began its operation ended, and stored no result. */
  readonly over?: boolean | undefined;
  /** Its operation has no result, and that run is over or nothing was heard of it for long. */
  readonly stuck?: boolean | undefined;
  /** It was here a moment ago, and storage no longer has it. */
  readonly removed?: boolean | undefined;
  readonly health: Known<HealthFact & { readonly title?: string | undefined; readonly detail?: string | undefined; readonly gaps?: string | undefined; readonly since?: string | undefined }>;
  readonly manager: Known<Manager>;
  /** As for the release itself. */
  readonly newer?: Newer | undefined;
};
export type ReleaseListFacts = {
  readonly connection: Connection; readonly now: string; readonly storage: string;
  /** `failed` with rows means that they are the last ones read. */
  readonly state: { readonly kind: 'loading' | 'ready' } | { readonly kind: 'failed'; readonly message: string; /** Only a new login helps. */ readonly login?: true | undefined } | { readonly kind: 'denied'; readonly needs: string; readonly message: string };
  readonly reading?: Reading | undefined;
  readonly rows: readonly ReleaseRow[];
  /** False while more releases may exist than `rows` holds. */
  readonly complete: boolean;
  readonly namespaces: {
    /** The namespaces whose releases were listed. Undefined: all of them, in one read. */
    readonly listed?: readonly string[] | undefined;
    /** The one namespace that was read instead of all of them, and the permission that all of them need. */
    readonly narrowed?: { readonly to: string; readonly needs: string } | undefined;
    /** Something that was asked for has not answered. What it was is not known at once: the rights that are missing, and what gave no answer. */
    readonly gaps?: { readonly silent: readonly string[]; readonly needs: readonly string[] } | undefined;
    readonly limited: readonly { readonly name: string; readonly access: 'by-name' | 'denied'; readonly needs: string }[];
  };
};
/** What a change of a release is about. Before an install and after an uninstall only the name is there. */
export type ChangeFacts = Pick<ReleaseFacts, 'release' | 'connection'> & Partial<Pick<ReleaseFacts, 'visual' | 'head' | 'deployed' | 'record' | 'pending' | 'revisions'>>;
export type ReleaseListAct = {
  readonly link: (release: ReleaseRow) => LinkTarget;
  readonly open: (release: ReleaseRow, tab?: ReleaseTab) => void;
  /** A link to this list with these conditions. */
  readonly where: (params: Params) => LinkTarget;
  readonly setParams: (next: Params) => void;
  readonly copy: (text: string) => Promise<void>;
  readonly refresh?: (() => void) | undefined;
  readonly install?: (() => void) | undefined;
  readonly openRun?: ((release: ReleaseRow) => (() => void) | undefined) | undefined;
  readonly upgrade?: ((release: ReleaseRow) => void) | undefined;
  readonly uninstall?: ((release: ReleaseRow) => void) | undefined;
  /** Reads one release by its exact name where listing is not allowed. */
  readonly lookup?: ((namespace: string, name: string) => Known<{ readonly revision: number; readonly status: HelmStatus; readonly chart: string }>) | undefined;
};

// ---- Readings that several views share ----

/** For a rank, a count or a filter. A health that nobody could read is `Unknown`, whatever the reason. */
export const healthOf = (health: Known<HealthFact>): HealthFact => valueOf(health) ?? { word: health.state === 'absent' ? 'No workloads' : 'Unknown' };
/** For the eye. The last health that was read is not the health of now. */
export const healthFaceOf = (health: Known<HealthFact>): Face => match(health, {
  known: healthFace, stale: value => lastSeen(healthFace(value).label), denied: () => healthFace(healthOf(health)), absent: () => healthFace(healthOf(health)), unknown: () => healthFace(healthOf(health)),
});
/** Why there is no value, as a sentence without its full stop. */
export const whyNot = (fact: Unanswered) => match(fact, { known: () => '', stale: () => '', denied: needs => `Needs ${needs}`, absent: ({ reason }) => reason ?? 'None', unknown: reason => reason });
export const isUnanswered = (fact: Known<unknown>): fact is Unanswered => fact.state !== 'known' && fact.state !== 'stale';
/** `Flux`, `Flux and Argo CD`, for a filter. */
export const managerWord = (manager: Known<Manager>) => { const value = valueOf(manager); return !value ? 'Unknown' : value.tools.map(({ kind }) => managers[kind]).join(' and ') || 'None found'; };
/** The one tool that works on a release by itself, or nothing where none or several marked it, or nobody looked. */
export const toolOf = (manager: Known<Manager>) => { const tools = valueOf(manager)?.tools; return tools?.length === 1 ? tools[0] : undefined; };
const markLine = ({ kind, object }: MarkingTool) => `${managers[kind]} ${[object.namespace, object.name].filter(Boolean).join('/')}`;
/** `Flux apps/checkout`. */
export const managerLine = (manager: Known<Manager>): string | undefined => valueOf(manager)?.tools.map(markLine).join(' and ') || undefined;
/** `Argo CD shop on 1 of 500 objects`: too few to say anything of the release. */
export const strayLine = (manager: Known<Manager>): string | undefined => { const value = valueOf(manager); return value?.stray.map(mark => `${markLine(mark)} on ${mark.objects} of ${plural(value.of, 'object')}`).join(', ') || undefined; };
/** The moment that the live state is from. */
export const stateReadAt = ({ observedAt, reading }: ReleaseFacts) => observedAt ?? (reading.state === 'stale' ? reading.since : reading.at);
export const noPods: PodsRead = { total: 0, ready: 0, more: 0 };
/** What is not as it should be with the objects of the manifest: more than are listed, missing, refused, unknown. Nothing where all of them were seen. */
export function coverageLine({ coverage, members }: ReleaseFacts) {
  const { manifest, denied: refused, moreObjects, moreHooks, unidentified, cut } = coverage;
  const shown = manifest - moreObjects;
  const count = (test: (live: Member['live']) => boolean) => members.filter(item => item.relation === 'manifest' && test(item.live)).length;
  const missing = count(live => live.state === 'absent' && live.expected === true), silent = count(live => live.state === 'unknown' && live.word !== undefined);
  return [
    moreObjects > 0 && `${amount(shown)} listed`, moreHooks > 0 && `${plural(moreHooks, 'hook')} not listed`,
    missing > 0 && `${amount(missing)} missing`, refused.length > 0 && `${refused.length} no access`, silent > 0 && `${silent} unknown`, unidentified > 0 && `${plural(unidentified, 'document')} not identified`, cut && 'Truncated',
  ].filter(Boolean).join(' · ');
}
