import { describe, expect, it } from 'vitest';

import { BY_NAME, CAPTURED, paramsOf, placeOf, type Place } from './place';

// The place of the page of all the connections as its route says it: what the sidebar's entries open the page with, what a reload comes back to, and what the strip and the facets move the tab to.

describe('the place a route says', () => {
  it('reads the state and the values of each facet from the parameters, writes only what is not the default (so that every connection is a route with none), and reads what it does not know as the default', () => {
    expect(placeOf({})).toEqual({ states: [], platform: [], region: [], environment: [] });
    expect(paramsOf(placeOf({}))).toEqual({});

    const said: Place = { states: ['attention'], platform: ['EKS', 'Docker Desktop'], region: ['us-east-1'], environment: ['production', 'staging'] };
    expect(paramsOf(said)).toEqual({ state: 'attention', platform: 'EKS,Docker%20Desktop', region: 'us-east-1', environment: 'production,staging' });
    expect(placeOf(paramsOf(said))).toEqual(said);

    // A value is its own, whatever characters it has: a comma or a percent sign in one is not a second value or an escape.
    const odd: Place = { states: ['connected'], platform: ['a,b', '100%', ''], region: [], environment: [] };
    expect(placeOf(paramsOf(odd)).platform).toEqual(['a,b', '100%']);

    // A route typed by hand: a state that is not one, empty values and an escape that is not valid are what a route with none says, or the text as it was written.
    expect(placeOf({ state: 'bogus', layout: 'grid', platform: ',,', region: '%E0%A4%A' })).toEqual({ states: [], platform: [], region: ['%E0%A4%A'], environment: [] });
  });
});

describe('the scopes of the person\'s own', () => {
  it('keeps Pinned and Recent in the route as it keeps the states, so that a reload comes back to them and Back returns to them, and leaves out a scope that is not one', () => {
    for (const scope of ['pinned', 'recent'] as const) {
      const place: Place = { states: [scope], platform: ['EKS'], region: [], environment: [] };
      expect(paramsOf(place)).toEqual({ state: scope, platform: 'EKS' });
      expect(placeOf(paramsOf(place))).toEqual(place);
    }
    expect(placeOf({ state: 'recent' }).states).toEqual(['recent']);
    expect(placeOf({ state: 'Recent' }).states).toEqual([]);
    expect(placeOf({ state: 'folder' }).states).toEqual([]);
    // Several values of the one filter, in the filter's order, each once; what is not one is left out.
    expect(placeOf({ state: 'recent,bogus,connected,recent' }).states).toEqual(['connected', 'recent']);
    expect(paramsOf(placeOf({ state: 'pinned,attention' }))).toEqual({ state: 'attention,pinned' });
  });
});

describe('the folder of the place', () => {
  it('is the route\'s `folder`, an id as text, written beside the state and the facets so that a reload and Back return to it; an empty one is no folder, and none is written for none', () => {
    const place: Place = { states: ['pinned'], folder: 'f-1', platform: ['EKS'], region: [], environment: [] };
    expect(paramsOf(place)).toEqual({ state: 'pinned', folder: 'f-1', platform: 'EKS' });
    expect(placeOf(paramsOf(place))).toEqual(place);
    expect(placeOf({ folder: '' }).folder).toBeUndefined();
    expect(paramsOf(placeOf({ state: 'recent' }))).toEqual({ state: 'recent' });
  });
});

describe('the search, the presentation, the order and the view of the place', () => {
  const all: Place = { states: ['attention'], folder: 'f-1', platform: ['EKS'], region: ['us-east-1'], environment: ['testing'], query: 'prod west', presentation: 'cards', sort: { column: 'status', direction: 'descending' }, view: 'v1' };

  it('are the route\'s `search`, `presentation`, `sort` and `view`, written only when they are not the default, so that a place and its route are one another; what a route says wrongly (a presentation, a column or a direction that is not one) is the default', () => {
    expect(paramsOf(all)).toEqual({ state: 'attention', folder: 'f-1', search: 'prod west', platform: 'EKS', region: 'us-east-1', environment: 'testing', presentation: 'cards', sort: 'status:descending', view: 'v1' });
    expect(placeOf(paramsOf(all))).toEqual(all);
    expect(placeOf({ search: '', presentation: 'table', sort: 'name:sideways', view: '' })).toEqual({ states: [], platform: [], region: [], environment: [] });
    expect(placeOf({ presentation: 'debug', sort: 'size:ascending' })).toEqual({ states: [], platform: [], region: [], environment: [] });
    // By name, ascending, is the default and is not written; the other direction is a place.
    expect(paramsOf({ states: [], platform: [], region: [], environment: [], sort: BY_NAME })).toEqual({});
    expect(paramsOf({ states: [], platform: [], region: [], environment: [], sort: { column: 'name', direction: 'descending' } })).toEqual({ sort: 'name:descending' });
  });

  it('hold the search as it was typed (a space, a comma or a percent sign in it is its own) and name every parameter a saved view holds: a parameter added to the place and not to `CAPTURED` would be left out of every view', () => {
    expect(placeOf(paramsOf({ states: [], platform: [], region: [], environment: [], query: ' a,b 100% ' })).query).toBe(' a,b 100% ');
    expect([...CAPTURED].sort()).toEqual(Object.keys(paramsOf({ ...all, view: undefined })).sort());
  });
});
