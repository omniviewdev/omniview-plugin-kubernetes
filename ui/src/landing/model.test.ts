import type { ConnectionStateV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { describe, expect, it } from 'vitest';

import { allowedOf, homeOrder, lineOf, narrowed as narrowedBy, primaryOf, rowsOf, SCOPES, scopeCounts, standingOf, summaryOf, type ConnectionRow, type Narrowing } from './model';
import type { Folder } from './organization/folders';
import { queryOf } from './query';
import { connectionOf, folderOf, WORDS } from './testing';

/** The rows a search leaves, from its text. */
const narrowed = (rows: readonly ConnectionRow[], narrowing: Narrowing, query: string) => narrowedBy(rows, narrowing, queryOf(query)).rows;

// What the landing's pages say of the connections, as data: how they stand, which action each is offered, what the menu allows, and what a filter, the facets and a search leave. The pages draw these answers
// (`pages.test.tsx`).

const row = (key: string, state: ConnectionStateV1, over: Partial<ConnectionRow> = {}): ConnectionRow => ({
  key,
  name: key,
  description: undefined,
  state,
  word: WORDS[state][0],
  role: WORDS[state][1],
  reason: undefined,
  busy: undefined,
  platform: undefined,
  region: undefined,
  pinned: false,
  opened: undefined,
  tags: [],
  note: undefined,
  color: undefined,
  folders: [],
  automatic: [],
  ...over,
});

const STATES = Object.keys(WORDS) as ConnectionStateV1[];

describe('a connection the host refused on its credential', () => {
  it('is a row that says so, and is offered a retry and never the sign-in: signing in does not end it', () => {
    const [refused, plain] = rowsOf([connectionOf('north', 'failed', { reason: 'Its credential is not valid for this server.', credentialRefused: true }), connectionOf('south', 'failed')]);

    expect(refused).toMatchObject({ state: 'failed', reason: 'Its credential is not valid for this server.', credentialRefused: true });
    expect(plain).not.toHaveProperty('credentialRefused');
    expect(primaryOf(refused!).label).toBe('Retry');
  });
});

describe('the facts line of the home page', () => {
  it('says how many connections there are and how they stand, and leaves out every part that is zero but the count: a start under way, a stopped connection and a failure other than a sign-in are all not connected', () => {
    const all = ['connected', 'connected', 'unauthorized', 'connecting', 'disconnected', 'failed'].map((state, index) => row(`c${String(index)}`, state as ConnectionStateV1));

    expect(summaryOf(all)).toEqual(['6 connections', '2 connected', '1 needs sign-in', '3 not connected']);
    expect(summaryOf([...all, row('d', 'unauthorized')]).slice(2, 3)).toEqual(['2 need sign-in']);
    expect(summaryOf([row('a', 'connected'), row('b', 'connected')])).toEqual(['2 connections', '2 connected']);
    expect(summaryOf([row('a', 'disconnected')])).toEqual(['1 connection', '1 not connected']);
    expect(summaryOf([])).toEqual(['0 connections']);
  });
});

describe('the action a connection is offered first', () => {
  it('is Open for one that can be used and for one that has not been started, the sign-in (the one filled button) for one that needs it, and a retry for one that was refused, whose certificate is not trusted, does not answer or did not start; the button is busy while the host is doing something to the connection', () => {
    const offered = STATES.map((state) => [state, primaryOf({ state, busy: undefined })] as const);

    expect(offered).toEqual([
      ['connected', { label: 'Open', prominent: false, busy: false }],
      ['connecting', { label: 'Open', prominent: false, busy: true }],
      ['disconnected', { label: 'Open', prominent: false, busy: false }],
      ['unauthorized', { label: 'Sign in', prominent: true, busy: false }],
      ['forbidden', { label: 'Retry', prominent: false, busy: false }],
      ['certificate', { label: 'Retry', prominent: false, busy: false }],
      ['unreachable', { label: 'Retry', prominent: false, busy: false }],
      ['failed', { label: 'Retry', prominent: false, busy: false }],
    ]);
    expect(primaryOf({ state: 'connected', busy: 'checking' })).toEqual({ label: 'Open', prominent: false, busy: true });
    expect(primaryOf({ state: 'certificate', busy: 'connecting' })).toEqual({ label: 'Retry', prominent: false, busy: true });
  });
});

describe('what the menu of a connection allows', () => {
  it('offers Connect only to one that is not connected, Check and Disconnect only to one that is, and nothing but the name\'s copy while the host is doing something to it, which it would refuse; each verb that is not offered says why, in the word the row says for what the host is doing', () => {
    const allowed = (state: ConnectionStateV1, busy?: ConnectionRow['busy']) => allowedOf({ state, busy });

    expect(allowed('connected')).toEqual({ open: undefined, connect: 'Already connected.', check: undefined, disconnect: undefined, remove: undefined });
    expect(allowed('disconnected')).toEqual({ open: undefined, connect: undefined, check: 'Not connected.', disconnect: 'Already disconnected.', remove: undefined });
    expect(allowed('certificate')).toMatchObject({ open: undefined, connect: undefined, disconnect: 'Not connected.' });

    // The host's own stop waits behind a start that does not end, so a connection that is connecting is not checked, disconnected or removed, and one that a verb holds takes no second verb.
    for (const [refused, word] of [[allowed('connecting'), 'Connecting…'], [allowed('connected', 'checking'), 'Checking…'], [allowed('disconnected', 'removing'), 'Removing…']] as const) {
      expect(Object.values(refused)).toEqual([word, word, word, word, word]);
    }
    expect(allowed('connected', 'disconnecting').remove).toBe('Disconnecting…');

    // What a row says of where the connection stands: the host's word, until the host is doing something to it.
    expect(standingOf(row('a', 'connected'))).toEqual({ word: 'Connected', role: 'healthy' });
    expect(standingOf(row('a', 'connected', { busy: 'checking' }))).toEqual({ word: 'Checking…', role: 'progress' });
    expect(standingOf(row('a', 'certificate'))).toEqual({ word: 'Certificate problem', role: 'error' });
  });
});

describe('the connections a filter, the facets and a search leave', () => {
  const rows = [
    row('north', 'connected', { name: 'north', description: 'EKS · us-east-1 · 111122223333', platform: 'EKS', region: 'us-east-1' }),
    row('south', 'unauthorized', { name: 'south', reason: 'The connection needs you to sign in.', platform: 'EKS', region: 'us-east-2' }),
    row('east', 'unreachable', { name: 'East Coast', description: 'EKS · us-east-2 · 111122223333', reason: 'The server did not answer.', platform: 'GKE' }),
    row('west', 'disconnected', { name: 'west', platform: 'kind' }),
    row('lab', 'connecting', { name: 'lab' }),
  ];
  const all: Narrowing = { states: [], platform: [], region: [], environment: [] };
  const keys = (narrowing: Narrowing, query = '') => narrowed(rows, narrowing, query).map((kept) => kept.key);

  it('counts Connected and Needs attention among all of them, whatever is searched for (a connection that is stopped or starting needs no attention), and keeps what a filter, a value of a facet and a plain search leave in order: every word of the search, in any case, over the name, the plugin\'s text and why a start failed', () => {
    expect(scopeCounts(rows)).toEqual({ connected: 1, attention: 2, pinned: 0, recent: 0 });
    expect(keys(all)).toEqual(['north', 'south', 'east', 'west', 'lab']);
    expect(keys({ ...all, states: ['connected'] })).toEqual(['north']);
    expect(keys({ ...all, states: ['attention'] })).toEqual(['south', 'east']);
    expect(keys(all, 'EAST coast')).toEqual(['east']);
    expect(keys(all, 'eks 111122223333')).toEqual(['north', 'east']);
    expect(keys(all, 'did not answer')).toEqual(['east']);
    expect(keys({ ...all, states: ['attention'] }, 'eks')).toEqual(['east']);
    expect(keys({ ...all, states: ['connected'] }, 'south')).toEqual([]);

    // A facet with values leaves the connections whose fact is one of them, and the ones that state none are in no value; two facets narrow together, and with the filter and the search.
    expect(keys({ ...all, platform: ['EKS'] })).toEqual(['north', 'south']);
    expect(keys({ ...all, platform: ['GKE', 'kind'] })).toEqual(['east', 'west']);
    expect(keys({ ...all, platform: ['EKS'], region: ['us-east-2'] })).toEqual(['south']);
    expect(keys({ ...all, states: ['attention'], platform: ['EKS'] })).toEqual(['south']);
    expect(keys({ ...all, region: ['us-east-1', 'us-east-2'] }, 'sign in')).toEqual(['south']);
  });
});

describe('what the person pinned and opened lately', () => {
  const rows = [
    row('alpha', 'disconnected'),
    row('bravo', 'connected', { opened: 100 }),
    row('charlie', 'disconnected', { pinned: true }),
    row('delta', 'connected', { pinned: true, opened: 300 }),
    row('echo', 'unreachable', { opened: 200 }),
    row('foxtrot', 'disconnected', { opened: 200 }),
  ];
  const all: Narrowing = { states: [], platform: [], region: [], environment: [] };

  it('says the home page\'s order as the mock does: the pinned first in the order they were pinned, then the ones opened lately, the most recent first (the same moment stays in the host\'s order), then the rest by name; a connection that is pinned AND recent is there once, under the pinned; a pin that no connection has is left out', () => {
    expect(homeOrder(rows, ['delta', 'charlie']).map((entry) => entry.key)).toEqual(['delta', 'charlie', 'echo', 'foxtrot', 'bravo', 'alpha']);
    expect(homeOrder(rows, ['charlie', 'delta', 'away']).map((entry) => entry.key)).toEqual(['charlie', 'delta', 'echo', 'foxtrot', 'bravo', 'alpha']);
    // No pin: the recent lead; nothing pinned or opened: the host's order as it was given.
    expect(homeOrder(rows, []).map((entry) => entry.key)).toEqual(['delta', 'echo', 'foxtrot', 'bravo', 'alpha', 'charlie']);
    expect(homeOrder(rows.map((entry) => ({ ...entry, pinned: false, opened: undefined })), []).map((entry) => entry.key)).toEqual(rows.map((entry) => entry.key));
  });

  it('makes the rows from the pins and the times: a connection is pinned when its key is, and was opened when it has a time; what no connection has is no row', () => {
    const made = rowsOf([connectionOf('alpha', 'connected'), connectionOf('bravo', 'disconnected')], ['bravo', 'away'], new Map([['alpha', 5], ['away', 9]]));
    expect(made.map(({ key, pinned, opened }) => [key, pinned, opened])).toEqual([['alpha', false, 5], ['bravo', true, undefined]]);
    expect(rowsOf([connectionOf('alpha', 'connected')]).map(({ pinned, opened }) => [pinned, opened])).toEqual([[false, undefined]]);
  });

  it('counts them among all the connections, and leaves the pinned and the recent as filters, together with the facets and a search', () => {
    expect(SCOPES).toEqual(['connected', 'attention', 'pinned', 'recent']);
    expect(scopeCounts(rows)).toEqual({ connected: 2, attention: 1, pinned: 2, recent: 4 });
    expect(narrowed(rows, { ...all, states: ['pinned'] }, '').map((entry) => entry.key)).toEqual(['charlie', 'delta']);
    expect(narrowed(rows, { ...all, states: ['recent'] }, '').map((entry) => entry.key)).toEqual(['bravo', 'delta', 'echo', 'foxtrot']);
    expect(narrowed(rows, { ...all, states: ['recent'] }, 'o').map((entry) => entry.key)).toEqual(['bravo', 'echo', 'foxtrot']);
  });
});

describe('what the person wrote of the connections', () => {
  const identities = new Map([
    ['alpha', { tags: ['Prod', 'team-payments'], note: 'Payments production', color: 'purple' as const }],
    ['bravo', { tags: ['eu'], note: undefined, color: undefined }],
    ['away', { tags: ['prod'], note: undefined, color: 'red' as const }],
  ]);
  const all: Narrowing = { states: [], platform: [], region: [], environment: [] };
  const rows = rowsOf([connectionOf('alpha', 'connected', { description: 'EKS · us-east-1' }), connectionOf('bravo', 'disconnected'), connectionOf('charlie', 'disconnected')], [], undefined, identities);
  const found = (query: string) => narrowed(rows, all, query).map(({ key, why }) => [key, why]);

  it('makes the rows from what the person wrote, by key: the tags in their order and the note; none where a connection has none, and what no connection has is no row', () => {
    expect(rows.map(({ key, tags, note, identity }) => [key, tags, note, identity?.visual])).toEqual([
      ['alpha', ['Prod', 'team-payments'], 'Payments production', 'conn:kubernetes/alpha'],
      ['bravo', ['eu'], undefined, 'conn:kubernetes/bravo'],
      ['charlie', [], undefined, 'conn:kubernetes/charlie'],
    ]);
  });

  it('finds a connection by its tags and its note as plain text: any part, in any case, every word of the search somewhere among its name, its text, its tags and its note', () => {
    expect(found('PAYM').map(([key]) => key)).toEqual(['alpha']);
    expect(found('team-payments production').map(([key]) => key)).toEqual(['alpha']);
    expect(found('prod eu')).toEqual([]);
    expect(found('nobody')).toEqual([]);
    expect(narrowed(rows, { ...all, states: ['connected'] }, 'eu')).toEqual([]);
  });

  it('says why a row is there when only what the person wrote holds the words its name and text do not: the first tag that holds one, else the note; a row its name or text found says nothing', () => {
    expect(found('payments')).toEqual([['alpha', 'Tag: team-payments']]);
    expect(found('production')).toEqual([['alpha', 'Note matches']]);
    expect(found('eu')).toEqual([['bravo', 'Tag: eu']]);
    expect(found('alpha payments')).toEqual([['alpha', 'Tag: team-payments']]);
    expect(found('alpha')).toEqual([['alpha', undefined]]);
    expect(found('eks')).toEqual([['alpha', undefined]]);
    expect(found('')).toEqual([['alpha', undefined], ['bravo', undefined], ['charlie', undefined]]);

    // The second line says why the row is there before it says why the start failed, and that before what the plugin says of the connection.
    expect(lineOf({ why: 'Tag: eu', reason: 'It did not answer.', description: 'EKS' })).toBe('Tag: eu');
    expect(lineOf({ why: undefined, reason: 'It did not answer.', description: 'EKS' })).toBe('It did not answer.');
  });
});

describe('the tokens of a search', () => {
  const labelled = (key: string, state: ConnectionStateV1, labels: Record<string, string>) => connectionOf(key, state, { labels });
  const connections = [
    labelled('eks-east', 'connected', { 'kubernetes.platform': 'eks', 'cloud.region': 'us-east-1' }),
    labelled('eks-eu', 'disconnected', { 'kubernetes.platform': 'eks', 'cloud.region': 'eu-west-1' }),
    labelled('gke-east', 'disconnected', { 'kubernetes.platform': 'gke', 'cloud.region': 'us-east1' }),
    labelled('eks-quiet', 'disconnected', { 'kubernetes.platform': 'eks' }),
    labelled('plain', 'disconnected', {}),
  ];
  const written = new Map([['eks-east', { tags: ['Prod', 'team a'], note: undefined, color: undefined }], ['eks-eu', { tags: ['Café'], note: undefined, color: undefined }]]);
  const all: Narrowing = { states: [], platform: [], region: [], environment: [] };
  /** The keys a search leaves, and how many connections it left out only because a fact is not known. */
  const found = (query: string, narrowing = all, rows = rowsOf(connections, [], undefined, written)) => {
    const { rows: kept, unknown } = narrowedBy(rows, narrowing, queryOf(query));
    return [kept.map(({ key }) => key), unknown];
  };

  it('narrows by each token as a folder\'s rule does (contains, in any case and spelling of an accent; the status equals) and by all of them with the free text; a connection whose fact is not known is neither listed nor dropped silently, a negative token\'s too: it is counted, once the rest of the search and the filters would have left it', () => {
    expect(found('platform:EKS')).toEqual([['eks-east', 'eks-eu', 'eks-quiet'], 1]);
    expect(found('region:east')).toEqual([['eks-east', 'gke-east'], 2]);
    expect(found('platform:eks region:east')).toEqual([['eks-east'], 2]);
    expect(found('platform:eks -region:us-east-1')).toEqual([['eks-eu'], 2]);
    expect(found('platform:eks platform:gke -region:us-east-1')).toEqual([['eks-eu', 'gke-east'], 2]);
    expect(found('-region:us-east-1 quiet')).toEqual([[], 1]);
    expect(found('platform:eks', { ...all, states: ['connected'] })).toEqual([['eks-east'], 0]);

    // The tags: any tag says a positive token and none a negative one, and a connection with none is known to have none; the negative tokens all hold.
    expect(found('tag:PROD')).toEqual([['eks-east'], 0]);
    expect(found('-tag:team')).toEqual([['eks-eu', 'gke-east', 'eks-quiet', 'plain'], 0]);
    expect(found('-tag:caf -tag:team')).toEqual([['gke-east', 'eks-quiet', 'plain'], 0]);
    expect(found('tag:cafe\u0301')).toEqual([['eks-eu'], 0]);
    expect(found('status:connected')).toEqual([['eks-east'], 0]);

    // Until the tags are read none is known, so no token on them (a negative one too) says a connection is in or out.
    const unread = rowsOf(connections);
    expect(found('-tag:prod', all, unread)).toEqual([[], 5]);
    expect(found('platform:gke -tag:prod', all, unread)).toEqual([[], 2]);
  });
});

describe('the environment the person chose', () => {
  const entry = (environment: string) => ({ tags: [], note: undefined, color: undefined, environment });
  const written = new Map([['prod-a', entry('production')], ['prod-b', entry('production')], ['stage', entry('staging')], ['later', entry('preproduction')]]);
  const connections = ['prod-a', 'prod-b', 'stage', 'later', 'plain'].map((key) => connectionOf(key, 'disconnected'));
  const all: Narrowing = { states: [], platform: [], region: [], environment: [] };
  /** The keys a search leaves, and how many connections it left out only because a fact is not known. */
  const found = (query: string, rows = rowsOf(connections, [], undefined, written)) => {
    const { rows: kept, unknown } = narrowedBy(rows, all, queryOf(query));
    return [kept.map(({ key }) => key), unknown];
  };

  it('is on the row as the id is stored, whether this build knows it or not, and in front of what else the second line says; none for a connection that has none', () => {
    expect(rowsOf(connections, [], undefined, written).map(({ environment }) => environment)).toEqual(['production', 'production', 'staging', 'preproduction', undefined]);
    const none = { why: undefined, reason: undefined, description: undefined };
    expect([
      lineOf({ ...none, environment: 'production', why: 'Tag: eu', reason: 'No.', description: 'EKS' }),
      lineOf({ ...none, environment: 'preproduction' }),
      lineOf({ ...none, description: 'EKS' }),
      lineOf(none),
    ]).toEqual(['Production · Tag: eu', 'Unavailable environment', 'EKS', undefined]);
  });

  it('narrows by env: as a closed choice, true, false or not known: a connection with none set, one with an id of a later build and every one while the key is not read are left out of the positive token and of the negative one alike, and counted', () => {
    expect(found('env:production')).toEqual([['prod-a', 'prod-b'], 2]);
    expect(found('-env:production')).toEqual([['stage'], 2]);
    expect(found('ENV:Staging environment:production')).toEqual([['prod-a', 'prod-b', 'stage'], 2]);
    expect(found('env:production', rowsOf(connections))).toEqual([[], 5]);
    // The facet is two-valued, as the platform's is: a connection with none, or with an id of a later build, is in no value of it.
    expect(narrowed(rowsOf(connections, [], undefined, written), { ...all, environment: ['production', 'staging'] }, '').map(({ key }) => key)).toEqual(['prod-a', 'prod-b', 'stage']);
  });
});

describe('what the person put in folders', () => {
  const rows = rowsOf([connectionOf('alpha', 'connected'), connectionOf('bravo', 'disconnected'), connectionOf('charlie', 'disconnected')], [], undefined, undefined, [folderOf('f1', 'Production', 'alpha', 'charlie', 'away'), folderOf('f2', 'Dev', 'bravo')]);
  const all: Narrowing = { states: [], platform: [], region: [], environment: [] };
  const ruled = (id: string, rules: readonly unknown[], ...keys: string[]): Folder => ({ ...folderOf(id, id, ...keys), rules });

  it('gives each row the folders it is in, by id (a member that no connection is has no row), and narrows to one folder\'s members together with a filter and a search; a folder that is not there leaves nothing', () => {
    expect(rows.map((entry) => entry.folders)).toEqual([['f1'], ['f2'], ['f1']]);
    expect(narrowed(rows, { ...all, folder: 'f1' }, '').map((entry) => entry.key)).toEqual(['alpha', 'charlie']);
    expect(narrowed(rows, { ...all, folder: 'f1', states: ['connected'] }, '').map((entry) => entry.key)).toEqual(['alpha']);
    expect(narrowed(rows, { ...all, folder: 'f1' }, 'char').map((entry) => entry.key)).toEqual(['charlie']);
    expect(narrowed(rows, { ...all, folder: 'gone' }, '')).toEqual([]);
  });

  it('puts a connection in the folders its rules say as well as the ones it was put in (the union, computed and never stored) and marks those it is in by a rule, by hand too or not: every rule must hold, and a fact that is not known puts it in by no rule, a negative one too, as a rule it cannot read puts none', () => {
    const labelled = (key: string, labels: Record<string, string>) => connectionOf(key, 'connected', { labels });
    const connections = [labelled('eks-east', { 'kubernetes.platform': 'eks', 'cloud.region': 'us-east-1' }), labelled('eks-eu', { 'kubernetes.platform': 'eks', 'cloud.region': 'eu-west-1' }), labelled('gke-east', { 'kubernetes.platform': 'gke', 'cloud.region': 'us-east-1' }), labelled('plain', {}), labelled('no-region', { 'kubernetes.platform': 'eks' })];
    const eks = { field: 'platform', op: 'equals', value: 'eks' };
    const abroad = { field: 'region', op: 'not-equals', value: 'US-EAST-1' };
    const filed = rowsOf(connections, [], undefined, undefined, [ruled('eks', [eks], 'plain', 'eks-eu'), ruled('abroad', [abroad]), ruled('both', [eks, abroad]), ruled('none', []), ruled('odd', [eks, { field: 'version', op: 'equals', value: 'x' }]), ruled('strict', [{ ...abroad, caseSensitive: true }])]);
    expect(filed.map((entry) => [entry.key, entry.folders, entry.automatic])).toEqual([
      ['eks-east', ['eks'], ['eks']],
      ['eks-eu', ['eks', 'abroad', 'both'], ['eks', 'abroad', 'both']],
      ['gke-east', [], []],
      ['plain', ['eks'], []],
      ['no-region', ['eks'], ['eks']],
    ]);
    expect(narrowed(filed, { ...all, folder: 'both' }, '').map((entry) => entry.key)).toEqual(['eks-eu']);
  });

  it('reads the tags only once they are known: with no identities read, no rule (a negative one too) says a tag is there or is not; with them, any tag says a positive rule and no tag a negative one; name and status read the row as the page shows it', () => {
    const connections = [connectionOf('alpha', 'connected'), connectionOf('bravo', 'disconnected'), connectionOf('charlie', 'disconnected')];
    const item = (field: string, op: string, value: string) => ({ field, op, value });
    const folders = [ruled('prod', [item('tag', 'contains', 'PROD')]), ruled('quiet', [item('tag', 'not-contains', 'prod')]), ruled('up', [item('status', 'equals', 'connected')]), ruled('rav', [item('name', 'contains', 'RAV')])];
    const written = new Map([['alpha', { tags: ['Production', 'eu'], note: undefined, color: undefined }], ['bravo', { tags: [], note: undefined, color: undefined }]]);
    expect(rowsOf(connections, [], undefined, undefined, folders).map((entry) => entry.folders)).toEqual([['up'], ['rav'], []]);
    expect(rowsOf(connections, [], undefined, written, folders).map((entry) => entry.folders)).toEqual([['prod', 'up'], ['quiet', 'rav'], ['quiet']]);
  });

  it('puts a connection in a folder by its environment as a closed choice: Equals and Does not equal take in only a connection whose environment is one of the ids, and a connection with none, one of a later build and every one while the key is not read are in by neither; a rule that names an id of a later build puts none in', () => {
    const connections = ['prod-a', 'stage', 'later', 'plain'].map((key) => connectionOf(key, 'disconnected'));
    const item = (op: string, value: string) => ({ field: 'environment', op, value });
    const folders = [ruled('prod', [item('equals', 'production')]), ruled('else', [item('not-equals', 'production')]), ruled('next', [item('equals', 'preproduction')])];
    const entry = (environment: string) => ({ tags: [], note: undefined, color: undefined, environment });
    const written = new Map([['prod-a', entry('production')], ['stage', entry('staging')], ['later', entry('preproduction')]]);
    expect(rowsOf(connections, [], undefined, written, folders).map((one) => one.folders)).toEqual([['prod'], ['else'], [], []]);
    expect(rowsOf(connections, [], undefined, undefined, folders).map((one) => one.folders)).toEqual([[], [], [], []]);
  });
});
