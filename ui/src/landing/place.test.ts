import { describe, expect, it } from 'vitest';

import { paramsOf, placeOf, scopeOf, type Place } from './place';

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
    expect(placeOf({ state: 'bogus', view: 'grid', platform: ',,', region: '%E0%A4%A' })).toEqual({ scope: null, platform: [], region: ['%E0%A4%A'] });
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
