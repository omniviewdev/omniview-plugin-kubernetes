import { describe, expect, it } from 'vitest';

import { BY_NAME, CAPTURED, paramsOf, placeOf, scopeOf, type Place } from './place';

// The place of the page of all the connections as its route says it: what the sidebar's entries open the page with, what a reload comes back to, and what the strip and the facets move the tab to.

describe('the place a route says', () => {
  it('reads the state and the values of each facet from the parameters, writes only what is not the default (so that every connection is a route with none), and reads what it does not know as the default', () => {
    expect(placeOf({})).toEqual({ scope: null, platform: [], region: [] });
    expect(paramsOf(placeOf({}))).toEqual({});

    const said: Place = { scope: 'attention', platform: ['EKS', 'Docker Desktop'], region: ['us-east-1'] };
    expect(paramsOf(said)).toEqual({ state: 'attention', platform: 'EKS,Docker%20Desktop', region: 'us-east-1' });
    expect(placeOf(paramsOf(said))).toEqual(said);

    // A value is its own, whatever characters it has: a comma or a percent sign in one is not a second value or an escape.
    const odd: Place = { scope: 'connected', platform: ['a,b', '100%', ''], region: [] };
    expect(placeOf(paramsOf(odd)).platform).toEqual(['a,b', '100%']);

    // A route typed by hand: a state that is not one, empty values and an escape that is not valid are what a route with none says, or the text as it was written.
    expect(placeOf({ state: 'bogus', layout: 'grid', platform: ',,', region: '%E0%A4%A' })).toEqual({ scope: null, platform: [], region: ['%E0%A4%A'] });
  });
});

describe('the scopes of the person\'s own', () => {
  it('keeps Pinned and Recent in the route as it keeps the states, so that a reload comes back to them and Back returns to them, and leaves out a scope that is not one', () => {
    for (const scope of ['pinned', 'recent'] as const) {
      const place: Place = { scope, platform: ['EKS'], region: [] };
      expect(paramsOf(place)).toEqual({ state: scope, platform: 'EKS' });
      expect(placeOf(paramsOf(place))).toEqual(place);
    }
    expect(placeOf({ state: 'recent' }).scope).toBe('recent');
    expect(placeOf({ state: 'Recent' }).scope).toBeNull();
    expect(placeOf({ state: 'folder' }).scope).toBeNull();
    expect(scopeOf('pinned')).toBe('pinned');
    expect(scopeOf(null)).toBeNull();
    expect(scopeOf(undefined)).toBeNull();
  });
});

describe('the folder of the place', () => {
  it('is the route\'s `folder`, an id as text, written beside the state and the facets so that a reload and Back return to it; an empty one is no folder, and none is written for none', () => {
    const place: Place = { scope: 'pinned', folder: 'f-1', platform: ['EKS'], region: [] };
    expect(paramsOf(place)).toEqual({ state: 'pinned', folder: 'f-1', platform: 'EKS' });
    expect(placeOf(paramsOf(place))).toEqual(place);
    expect(placeOf({ folder: '' }).folder).toBeUndefined();
    expect(paramsOf(placeOf({ state: 'recent' }))).toEqual({ state: 'recent' });
  });
});

describe('the search, the presentation, the order and the view of the place', () => {
  const all: Place = { scope: 'attention', folder: 'f-1', platform: ['EKS'], region: ['us-east-1'], query: 'prod west', presentation: 'cards', sort: { column: 'status', direction: 'descending' }, view: 'v1' };

  it('are the route\'s `search`, `presentation`, `sort` and `view`, written only when they are not the default and always in one order, so that a place and its route are one another; what a route says wrongly (a presentation, a column or a direction that is not one) is the default', () => {
    expect(paramsOf(all)).toEqual({ state: 'attention', folder: 'f-1', search: 'prod west', platform: 'EKS', region: 'us-east-1', presentation: 'cards', sort: 'status:descending', view: 'v1' });
    expect(Object.keys(paramsOf(all))).toEqual(['state', 'folder', 'search', 'platform', 'region', 'presentation', 'sort', 'view']);
    expect(placeOf(paramsOf(all))).toEqual(all);
    expect(paramsOf({ scope: null, platform: [], region: [], query: '', presentation: undefined, sort: BY_NAME })).toEqual({});
    expect(placeOf({ search: '', presentation: 'table', sort: 'name:sideways', view: '' })).toEqual({ scope: null, platform: [], region: [] });
    expect(placeOf({ presentation: 'debug', sort: 'size:ascending' })).toEqual({ scope: null, platform: [], region: [] });
    // By name, ascending, is the default whichever way it is said; the other direction is a place.
    expect(placeOf({ sort: 'name:ascending' }).sort).toEqual(BY_NAME);
    expect(paramsOf({ scope: null, platform: [], region: [], sort: BY_NAME })).toEqual({});
    expect(paramsOf({ scope: null, platform: [], region: [], sort: { column: 'name', direction: 'descending' } })).toEqual({ sort: 'name:descending' });
  });

  it('hold the search as it was typed (a space, a comma or a percent sign in it is its own) and name every parameter a saved view holds: a parameter added to the place and not to `CAPTURED` would be left out of every view', () => {
    expect(placeOf(paramsOf({ scope: null, platform: [], region: [], query: ' a,b 100% ' })).query).toBe(' a,b 100% ');
    expect([...CAPTURED].sort()).toEqual(Object.keys(paramsOf({ ...all, view: undefined })).sort());
  });
});
