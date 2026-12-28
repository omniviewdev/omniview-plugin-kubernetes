// The words of the History and Topology tabs of an object's page. A main surface of the tabs carries names, values, numbers, times and labels of at most three words, and no sentence: what a mark means is its name and its detail, which are the tip and the
// accessible name of a `Badge` (or of a control), and the rows of each tab's `Guide`, the one details popover of the surface. The sentences are here, and only the places named above read them. The kit's parts say their own words (a row's sign, a
// gap's hatching, the strip's readout); what is here is what the plugin adds: the headline of a version, a fact's name, the name and the explanation of a mark. No tab draws a zero, a dash or "None" for what was not read or not recorded:
// unknown, partial, cut and failed each have a mark, and the sentence is one hover away.

import { momentText } from './format';

/** The tabs the page offers besides its definition's (`DetailView.extraTabs`). */
export const TABS = {
  history: { id: 'history', label: 'History', icon: 'history' },
  topology: { id: 'topology', label: 'Topology', icon: 'network' },
} as const;

// ---- The facts the plugin's backend follows, in its own words ----
// Two facts of one object never share a word: the comparison is keyed by it.

const FACT_WORDS: Readonly<Record<string, string>> = {
  status: 'Status',
  statusRole: 'Health',
  phase: 'Phase',
  restarts: 'Restarts',
  desiredReplicas: 'Replicas',
  readyReplicas: 'Ready',
  ready: 'Ready',
  primaryImage: 'Image',
  images: 'All images',
  imageReferences: 'Image versions',
  image: 'Image name',
  podReady: 'Pod ready',
  chart: 'Chart',
  chartVersion: 'Chart version',
  subjects: 'Subjects',
  subjectCount: 'Subject count',
  subjectsCut: 'Subjects cut',
  createdAt: 'Created',
  startedAt: 'Started',
  dataChangedAt: 'Data changed',
};

/** The facts that are a time, in Unix milliseconds. */
const TIMES: ReadonlySet<string> = new Set(['createdAt', 'startedAt', 'dataChangedAt']);

/** The role of a state, which the backend names for the color it is drawn in: each that it gives (`TestTheHistoryHasAWordForEveryRole`). */
const ROLES: Readonly<Record<string, string>> = { healthy: 'Healthy', running: 'Running', progress: 'In progress', attention: 'Needs attention', error: 'Error', stopped: 'Stopped' };

/** The order facts are listed in: what a person looks for first. A fact the plugin adds later is listed after these, by name. */
export const FACT_ORDER: readonly string[] = ['status', 'statusRole', 'phase', 'restarts', 'desiredReplicas', 'readyReplicas', 'ready', 'primaryImage', 'images', 'imageReferences', 'image', 'createdAt', 'startedAt'];

/** A fact's name as the plugin's tables say it; a fact it has no word for keeps its name. */
export const factWord = (name: string): string => FACT_WORDS[name] ?? name;

/** A fact's value as text: a time is a date, a role its word, a flag Yes or No, a list its items, and a number or a text is itself. */
export function factValue(name: string, value: unknown, timeZone?: string): string {
  if (TIMES.has(name) && typeof value === 'number') {
    return momentText(String(value * 1000), timeZone);
  }

  if (name === 'statusRole' && typeof value === 'string') {
    return ROLES[value] ?? value;
  }

  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }

  if (typeof value === 'string' || typeof value === 'number') {
    return String(value);
  }

  if (Array.isArray(value)) {
    return value.map((item) => factValue(name, item, timeZone)).join(', ');
  }

  return JSON.stringify(value) ?? '';
}

/** The facts whose recorded value is the one the version began with, not the one it ended with: they carry the mark of a partial record. */
export const LAST_KNOWN: Readonly<Record<string, true>> = { restarts: true };

// ---- What a mark is called, and what it says: the name is the accessible name and the first line of the tip, the detail is the second line and the description ----

/** A mark with a name and one sentence of explanation. */
export type Mark = { readonly label: string; readonly detail: string };

/** The marks both tabs draw: the same glyph for the same meaning on every surface. */
export const MARKS = {
  sensitive: { label: 'Sensitive', detail: 'Only identity and relationships are recorded.' },
  nameOnly: { label: 'Recorded by name only', detail: 'The value of this label is not kept.' },
  notObserved: { label: 'Not observed', detail: 'What changed then is unknown, not absent.' },
  starting: { label: 'Starting', detail: 'Recording has begun, so older versions may be missing.' },
  /** The history is being cleared: the same glyph as a history that is starting, and the one word the host's Graph page says for it. */
  clearing: { label: 'Clearing', detail: 'The history of this connection is being cleared. Nothing is read from it until that is done.' },
  /** A tab that the host does not tell of changes: the kit's stale mark says what the host's pages say, as its name and its tip. It is never drawn. */
  notLive: { label: 'Not live. Changes are not arriving, so what is shown may be out of date.' },
  partial: { label: 'Partial' },
  failed: { label: 'Failed' },
} as const;

// ---- The History tab ----

export const HISTORY = {
  listLabel: (name: string) => `Versions of ${name}`,
  noun: 'version',
  plural: 'versions',
  titles: {
    recreated: 'Recreated',
    removed: 'Removed',
    recorded: 'Recorded',
    updated: 'Updated',
    restarted: 'Restarted',
    labels: 'Labels changed',
    image: 'Image changed',
    scaled: (count: string) => `Scaled to ${count}`,
    ready: (count: string) => `${count} ready`,
  },
  /** The reason the start of the history gives when the first listing of the object's kind took a moment: the stretch before it is not a row of its own. `span` is how long it was, in words. */
  startAfterGap: (span: string) => `Nothing was observed in its first ${span}.`,
  /** The titles of a list with no row: what it is not, in a few words. The glyph of each is the list's own. */
  empty: { notObserved: 'Not recorded yet', beforeStart: 'Older than history' },
  retry: 'Retry',
  openInGraph: 'Open in Graph',
  /** The Graph page did not open: the name of the failed command, and the host's own reason as the tip. */
  openFailed: "Couldn't open",
  notices: {
    /** The one banner of the tab: the next page of versions could not be read. */
    more: "Couldn't load more",
  },
  /** What the marks of the toolbar say about the kind that is followed and the read that was made. A mark that has two causes says both, as two sentences. */
  state: {
    undeclared: 'This kind does not say which of its facts to follow, so they are kept as last known and only a change of labels or of relationships makes a version.',
    gaps: 'The stretches nobody observed could not be read in full, so only those next to a change are marked.',
    scopes: 'This kind is listed scope by scope, so what is in a scope that was never listed is not here.',
    interrupted: 'This kind is not being followed right now, so changes since are not recorded.',
    disconnected: 'The connection is not connected, so nothing is observed now.',
    incomplete: 'The plugin could list only part of this kind, so what is recorded of it is read once a listing is complete.',
    skipped: 'Part of what this connection may read was not read, so versions may be missing. That is unknown, not absent.',
  },
  detail: {
    facts: 'Facts',
    labels: 'Labels',
    /** A fact that holds the value it had when the version began. */
    lastKnown: (name: string) => `${name} is the count when this version began.`,
    /** The time of a version that is known only as a stretch: the words of the tip of its `~`. */
    between: (from: string, to: string) => `Between ${from} and ${to}`,
    foundAfterGap: 'Found after a gap.',
    removedAfterGap: 'Removed after a gap.',
  },
  diff: {
    label: (name: string) => `Changes made to ${name} in this version`,
    before: 'Previous version',
    after: 'This version',
    facts: 'Facts',
    labels: 'Labels',
    /** The words of a label the history holds the key of and not the value. */
    nameOnly: 'Recorded by name only',
    /** The tip of the `~` of a fact that changed in a stretch nobody observed. */
    unknownWhen: (from: string, to: string) => `Changed some time between ${from} and ${to}. When is not known.`,
  },
  guide: {
    label: 'About the history',
    time: 'Time',
    notObserved: 'Not observed: nobody was watching, so what changed then is unknown, not absent.',
    range: 'Found after a gap: only the stretch it began in is known, and the time is the latest it can be.',
    start: 'History starts here. Nothing earlier was recorded.',
    recording: 'Recording',
    nameOnly: 'Recorded by name only: the value of the label is not kept.',
    sensitive: 'Sensitive: only identity and relationships are recorded, with no label and no fact.',
    partial: 'Partial: a fact is as it was when the version began, the record is not complete, or part of what the connection may read was not read.',
    starting: 'Starting: recording has begun, so older versions may be missing.',
    unobserved: 'Not observed now: the kind is not being followed or the connection is down, so changes since are not recorded.',
    clearing: 'Clearing: the history of this connection is being cleared. Nothing is read from it until that is done.',
    notLive: 'Not live: changes are not arriving, so what is shown may be out of date.',
    counts: 'Counts',
    atLeast: 'A count with a plus is a lower bound: more exist than are shown.',
    unchanged: 'The unchanged facts are counted: press the count to list them.',
  },
} as const;

export const ACTIONS = {
  title: 'Actions',
  loading: 'Loading actions',
  refreshing: 'Refreshing actions',
  changed: 'History changed',
  refresh: 'Refresh actions',
  empty: 'No recorded actions',
  failed: 'Couldn’t load actions',
  refreshFailed: 'Couldn’t refresh actions',
  retryRefresh: 'Retry refresh',
  moreFailed: 'Couldn’t load more actions',
  more: 'Load more actions',
  person: 'Person',
  agent: (label: string) => `Agent ${label}`,
  affected: 'Affected',
  uncertain: 'Uncertain effect',
  incomplete: 'Incomplete record',
  notOffered: (actionID: string) => `${actionID} (no longer offered)`,
  skipped: 'Part of what this connection may read was not read, so actions may be missing. That is unknown, not absent.',
  outcomes: {
    succeeded: 'Succeeded',
    failed: 'Failed',
    cancelled: 'Cancelled',
    denied: 'Denied',
    unknown: 'Unknown',
    skipped: 'Skipped',
  },
} as const;

// ---- The Topology tab ----

const LINES: Readonly<Record<string, string>> = { owns: 'owns', runs_on: 'runs on', uses: 'uses', exposes: 'exposes', manages: 'manages', member_of: 'member of', selects: 'selects' };

/** A relationship as a word on the line: `owns`, `runs on`. A relationship the plugin has no word for keeps its name, without underscores. */
export const relationshipWord = (type: string): string => LINES[type] ?? type.replaceAll('_', ' ');

export const TOPOLOGY = {
  canvas: (name: string) => `Resources around ${name}`,
  canvasPast: (name: string, moment: string) => `Resources around ${name} as of ${moment}`,
  view: 'View',
  grouping: { default: 'Lens default', none: 'None', scope: 'Scope', kind: 'Kind' },
  nodes: { noun: 'resource', plural: 'resources' },
  edges: { noun: 'relationship', plural: 'relationships' },
  key: 'Key',
  keyExists: 'Exists',
  keyRemoved: 'Removed',
  keyLastSeen: 'Not observed',
  /** The titles of the canvas when it has nothing to draw: what it is not, in a few words. */
  loadingFailed: "Couldn't read relationships",
  empty: 'No relationships',
  beforeStart: 'Before history starts',
  axis: { label: 'History range' },
  banners: {
    live: 'Back to live',
    changes: 'Changes not read',
    retry: 'Retry',
    /** The sentence of the banner over a graph of a time in the past, off the page: its description and its tip. */
    past: 'The relationships as they were at this time.',
  },
  /** What the marks of the toolbar say about the read, and what the banner says that its few words do not. A mark that has two causes says both, as two sentences. */
  reasons: {
    partial: 'Part of what surrounds this object was not observed at this time, so relationships may be missing.',
    skipped: 'Part of what this connection may read was not read, so relationships may be missing. That is unknown, not absent.',
    scopes: 'This kind is listed scope by scope, so what is in a scope that was never listed is not in this graph.',
    gap: 'Nobody was watching then, so what is drawn is the last state that was recorded before.',
    beforeStart: 'This time is before the history starts, so nothing was recorded then.',
    changes: 'The bars of the strip and the step to the next change are not available.',
  },
  counts: {
    resources: { label: 'Resources', cut: 'The read stopped at a limit, so some resources and relationships around this object are left out.', depth: 'There is more beyond the steps shown. Open the Graph page to follow it further.' },
    relationships: { label: 'Relationships' },
  },
  /** What a node says of its state in the list and to a screen reader: a few words, since the canvas draws the state (a dashed ring, a hatched fill with a clock, a dotted ring with a question mark). */
  state: {
    label: (state: 'live' | 'historical' | 'removed', unobserved: boolean, unresolved: boolean): string => {
      if (unresolved) {
        return 'Not recorded';
      }

      if (unobserved) {
        return state === 'live' ? 'Not observed' : 'Not observed, removed';
      }

      return state === 'historical' ? 'Replaced' : 'Removed';
    },
  },
  guide: {
    label: 'About the graph',
    time: 'Time',
    gap: 'Not observed: nobody was watching, so the last state that was recorded before is drawn.',
    partial: 'Partial: part of what surrounds this object was not observed at this time, so relationships may be missing.',
    scopes: 'This kind is listed scope by scope, so what is in a scope that was never listed is not in this graph.',
    recording: 'Recording',
    clearing: 'Clearing: the history of this connection is being cleared. Nothing is read from it until that is done.',
    notLive: 'Not live: changes are not arriving, so what is shown may be out of date.',
    counts: 'Counts',
    atLeast: 'A count with a plus is a lower bound: the read stopped at a limit, so more exist than are shown.',
    depth: 'Two steps around the object are shown. Open the Graph page to follow it further.',
  },
} as const;
