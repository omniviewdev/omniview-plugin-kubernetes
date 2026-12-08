// The words of the History and Topology tabs of an object's page: every sentence, label and word the tabs say, in one place. The kit's parts say their own words (a row's sign, a gap's hatching, the strip's readout); what is here is
// what the plugin adds: the headline of a version, a fact's name, a notice, an empty or failed state. No tab draws a zero, a dash or "None" for what was not read or not recorded: unknown, partial, cut and failed each have a sentence.

/** The tabs the page offers besides its definition's (`DetailView.extraTabs`). */
export const TABS = {
  history: { id: 'history', label: 'History', icon: 'history' },
  topology: { id: 'topology', label: 'Topology', icon: 'network' },
} as const;

// ---- The facts the plugin's backend follows, in its own words ----

const FACT_WORDS: Readonly<Record<string, string>> = {
  phase: 'Status',
  restarts: 'Restarts',
  desiredReplicas: 'Replicas',
  readyReplicas: 'Ready',
  ready: 'Ready',
  primaryImage: 'Image',
  images: 'All images',
  image: 'Image name',
};

/** The order facts are listed in: what a person looks for first. A fact the plugin adds later is listed after these, by name. */
export const FACT_ORDER: readonly string[] = ['phase', 'restarts', 'desiredReplicas', 'readyReplicas', 'ready', 'primaryImage', 'images', 'image'];

/** A fact's name as the plugin's tables say it; a fact it has no word for keeps its name. */
export const factWord = (name: string): string => FACT_WORDS[name] ?? name;

/** A fact's value as text: a flag is Yes or No, a list is its items, a number or a text is itself. */
export function factValue(value: unknown): string {
  if (typeof value === 'boolean') {
    return value ? 'Yes' : 'No';
  }

  if (typeof value === 'string' || typeof value === 'number') {
    return String(value);
  }

  if (Array.isArray(value)) {
    return value.map(factValue).join(', ');
  }

  return JSON.stringify(value) ?? '';
}

/** The facts whose recorded value is the one the version began with, not the one it ended with: said under the facts. */
export const LAST_KNOWN: Readonly<Record<string, true>> = { restarts: true };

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
  gap: 'Nothing was recorded then.',
  start: 'The history starts here: nothing earlier was recorded.',
  /** The start of a history whose first listing of the object's kind took a moment: the stretch before it is said here and is not a row of its own. `span` is how long it was, in words. */
  startAfterGap: (span: string) => `The history starts here: nothing was observed in its first ${span}.`,
  /** The message of a list that could not be read. */
  failed: 'The versions could not be read.',
  empty: {
    notObserved: { title: 'Nothing is recorded of this object yet', text: 'The history has not seen it. Recording may have only just started, and a read of this kind has not come back yet.' },
    beforeStart: { title: 'This object is older than the history', text: 'The history holds nothing from before it started, and has seen no change of this object since.' },
  },
  retry: 'Retry',
  openInGraph: 'Open in Graph',
  openFailed: (reason: string) => `The Graph page could not be opened. ${reason}`,
  noneSelected: { title: 'Choose a version', hint: 'Its facts and what changed in it are shown here.' },
  detail: {
    recorded: 'Recorded in this version',
    noFacts: 'No facts were recorded in this version.',
    factsNotRecorded: 'Facts are not recorded for this kind.',
    labels: 'Labels',
    noLabels: 'This version had no labels.',
    labelsNotRecorded: 'Labels are not recorded for this kind.',
    nameOnly: 'The value of a label that is recorded by name only is not kept.',
    lastKnown: (name: string) => `${name} is the count when this version began.`,
    removedAt: 'The object was removed. The last version it had is the one under this row.',
    began: (moment: string) => `Began ${moment}`,
    foundAfterGap: (from: string, to: string) => `Began some time between ${from} and ${to}. When is not known.`,
    removedWhen: (moment: string) => `Removed ${moment}`,
    removedBetween: (from: string, to: string) => `Removed some time between ${from} and ${to}. When is not known.`,
    first: 'This is the first version in the history, so there is nothing before it to compare with.',
    older: 'The version before it has not been loaded.',
    recreated: 'A new object has this name: the one before it was removed, so the two are not compared.',
    sensitive: 'Nothing of this kind is compared: only its identity and its relationships are recorded.',
  },
  diff: {
    label: (name: string) => `Changes made to ${name} in this version`,
    before: 'Previous version',
    after: 'This version',
    facts: 'Facts',
    labels: 'Labels',
    nameOnly: 'Recorded by name only',
    unknownWhen: (from: string, to: string) => `Changed some time between ${from} and ${to}. When is not known.`,
  },
  more: { failed: 'More versions could not be read.' },
} as const;

/** The notices above the list: each is something that makes the versions less than the whole truth, said as such. */
export const NOTICE = {
  sensitive: { title: 'Recorded by name only', text: 'This kind can hold credentials, so only its identity and its relationships are recorded: no labels and no facts.' },
  undeclared: { title: 'Facts are kept as last known', text: 'This kind does not say which of its facts to follow, so only a change of labels or of relationships makes a version.' },
  unobserved: {
    title: 'Not watched all the time',
    /** `count` is how many stretches the list marks. */
    text: (count: number) => (count === 1 ? 'A stretch in which nobody was watching is marked in the list. Whatever changed in it is not recorded: it is unknown, not absent.' : `${count} stretches in which nobody was watching are marked in the list. Whatever changed in them is not recorded: it is unknown, not absent.`),
  },
  interrupted: { title: 'Recording was interrupted', text: 'This kind is not being followed right now, so changes since are not recorded.' },
  starting: { title: 'Recording is starting', text: 'This kind has only just begun to be followed, so older versions may be missing.' },
  disconnected: { title: 'Not connected', text: 'The connection is not connected, so nothing is observed now.' },
  gaps: { title: 'Gaps could not be read', text: 'Only the stretches next to a change are shown. Other stretches in which nobody was watching may be missing.' },
  cut: { title: 'Not all of it is shown', text: 'The read stopped at a limit, so older versions may be missing.' },
  beforeStart: { title: 'The history is shorter than the object', text: 'The history holds nothing from before it started, so versions of this object before then are not shown.' },
} as const;

// ---- The Topology tab ----

const LINES: Readonly<Record<string, string>> = { owns: 'owns', runs_on: 'runs on', uses: 'uses', exposes: 'exposes', manages: 'manages', member_of: 'member of', selects: 'selects' };

/** A relationship as a word on the line: `owns`, `runs on`. A relationship the plugin has no word for keeps its name, without underscores. */
export const relationshipWord = (type: string): string => LINES[type] ?? type.replaceAll('_', ' ');

export const TOPOLOGY = {
  canvas: (name: string) => `Resources around ${name}`,
  canvasPast: (name: string, moment: string) => `Resources around ${name} as of ${moment}`,
  nodes: { noun: 'resource', plural: 'resources' },
  edges: { noun: 'relationship', plural: 'relationships' },
  key: 'Key',
  keyExists: 'Exists',
  keyRemoved: 'Removed',
  keyLastSeen: 'Not observed: last known state',
  loadingFailed: { title: 'The relationships could not be read', message: 'The history could not be read, so nothing is drawn.' },
  empty: {
    title: 'No relationship is recorded around this object',
    hint: 'The history has seen nothing related to it at this time.',
    partial: 'The history has seen nothing related to it at this time, but part of it was not observed, so there may be.',
  },
  axis: {
    label: 'History range',
    following: 'Refreshed every 30 seconds.',
    notRead: 'The history of the connection could not be read, so the strip cannot say what was observed.',
  },
  banners: {
    past: { title: 'Showing the past', text: (moment: string) => `This is the state of the relationships as of ${moment}.`, live: 'Back to live' },
    gap: { title: 'Nobody was watching then', text: (moment: string) => `Nothing was recorded at ${moment}. What is drawn is the last state that was recorded before.`, live: 'Back to live' },
    partial: { title: 'Partly observed', text: 'Part of what surrounds this object was not observed at this time, so relationships may be missing.' },
    scopes: { title: 'Listed one scope at a time', text: 'This kind is listed scope by scope, so what is in a scope that was never listed is not in this graph.' },
    cut: { title: 'Not all of it is shown', text: 'The read stopped at a limit, so some resources and relationships around this object are left out.' },
    depth: { title: 'Two steps are shown', text: 'There is more beyond them. Open the Graph page to follow it further.' },
    changes: { title: 'The changes could not be read', text: 'The bars of the strip and the step to the next change are not available.' },
    retry: 'Retry',
  },
  state: {
    sublabel: (state: 'live' | 'historical' | 'removed', unobserved: boolean): string => (unobserved ? 'not observed' : state === 'historical' ? 'replaced since' : 'removed since'),
    label: (state: 'live' | 'historical' | 'removed', unobserved: boolean): string => {
      if (unobserved) {
        return state === 'live' ? 'Not observed at this time: this is the last state that was recorded' : 'Not observed at this time: this is the last state that was recorded. It has been removed since';
      }

      return state === 'historical' ? 'Replaced since: the name is another object now' : 'No longer exists';
    },
  },
  status: (resources: number, relationships: number) => `${String(resources)} ${resources === 1 ? 'resource' : 'resources'}, ${String(relationships)} ${relationships === 1 ? 'relationship' : 'relationships'}`,
} as const;
