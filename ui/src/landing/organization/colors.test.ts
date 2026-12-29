import type { KindTileTone } from '@omniviewdev/kit';
import type { ConnectionsHostV1, ConnectionVerbResultV1 } from '@omniviewdev/runtime/ui/pages/v1';
import { describe, expect, it, vi } from 'vitest';

import { connectionOf, hostOf, viewOf } from '../testing';

import { handOver, TONES } from './colors';
import { change, COLORS, edit } from './identities';
import { diskOf } from './testing';

// The colors a person gave connections in this plugin before the host kept them: each is offered to the host once, which takes it where the person chose none there.

const DONE: ConnectionVerbResultV1 = { ok: true };
const REFUSED: ConnectionVerbResultV1 = { ok: false, reason: 'Kubernetes is restarting; try again in a moment.' };

/** The host's own record of the tones: it keeps the first, as `offerTone` promises, and refuses the keys a test names. */
function hostWith(chosen: Record<string, KindTileTone> = {}, refuses: ReadonlySet<string> = new Set()) {
  const offerTone = vi.fn<NonNullable<ConnectionsHostV1['offerTone']>>(async (key, tone) => {
    await Promise.resolve();
    if (refuses.has(key)) {
      return REFUSED;
    }

    chosen[key] ??= tone;
    return DONE;
  });
  return { offerTone, chosen };
}

const listed = (...keys: readonly string[]) => hostOf(viewOf(...keys.map((key) => connectionOf(key, 'disconnected')))).connections;
const entries = (value: unknown) => (value as { entries: unknown }).entries;

describe('handOver', () => {
  it('offers each color in the host\'s word for it and keeps it where it was, marked, so that an earlier version still reads it', async () => {
    const all = Object.fromEntries(COLORS.map((color) => [color, { color }]));
    const disk = diskOf({ version: 1, later: 'x', entries: { ...all, plain: { tags: ['a'] } } });
    const { offerTone, chosen } = hostWith();
    await handOver(disk.window(), { ...listed(...COLORS, 'plain'), offerTone });
    expect(chosen).toEqual({ blue: 'blue', green: 'green', amber: 'orange', red: 'red', purple: 'purple', cyan: 'teal', gray: 'neutral' });
    expect(Object.keys(TONES).sort()).toEqual([...COLORS].sort());
    expect(disk.stored()).toEqual({ version: 1, later: 'x', entries: { ...Object.fromEntries(COLORS.map((color) => [color, { color, offered: color }])), plain: { tags: ['a'] } } });
    expect(disk.writes()).toBe(1);
  });

  it('never offers one twice: not again in this window, not in another, and not after the person took the color away in the host', async () => {
    const disk = diskOf({ version: 1, entries: { a: { color: 'red' } } });
    const { offerTone, chosen } = hostWith();
    const window = disk.window();
    const connections = { ...listed('a'), offerTone };
    await Promise.all([handOver(window, connections), handOver(window, connections)]);
    delete chosen.a;
    await handOver(window, connections);
    await handOver(disk.window(), connections);
    expect(offerTone).toHaveBeenCalledTimes(1);
    expect(chosen).toEqual({});
    expect(disk.writes()).toBe(1);
  });

  it('leaves what the person chose in the host', async () => {
    const disk = diskOf({ version: 1, entries: { a: { color: 'red' } } });
    const { offerTone, chosen } = hostWith({ a: 'pink' });
    await handOver(disk.window(), { ...listed('a'), offerTone });
    expect(chosen).toEqual({ a: 'pink' });
    expect(entries(disk.stored())).toEqual({ a: { color: 'red', offered: 'red' } });
  });

  it('offers a refused one again the next time, and only that one', async () => {
    const disk = diskOf({ version: 1, entries: { a: { color: 'red' }, b: { color: 'cyan' } } });
    const refuses = new Set(['a']);
    const { offerTone, chosen } = hostWith({}, refuses);
    const window = disk.window();
    const connections = { ...listed('a', 'b'), offerTone };
    await handOver(window, connections);
    expect(entries(disk.stored())).toEqual({ a: { color: 'red' }, b: { color: 'cyan', offered: 'cyan' } });
    refuses.clear();
    await handOver(window, connections);
    expect(offerTone.mock.calls).toEqual([['a', 'red'], ['b', 'teal'], ['a', 'red']]);
    expect(chosen).toEqual({ a: 'red', b: 'teal' });
    expect(entries(disk.stored())).toEqual({ a: { color: 'red', offered: 'red' }, b: { color: 'cyan', offered: 'cyan' } });
  });

  it('does not offer again what the host took when the mark could not be saved, and saves the mark the next time', async () => {
    const disk = diskOf({ version: 1, entries: { a: { color: 'red' } } });
    const { offerTone } = hostWith();
    const window = disk.window();
    vi.spyOn(window, 'swap').mockResolvedValueOnce({ kind: 'failed', error: new Error('no answer') });
    const connections = { ...listed('a'), offerTone };
    await handOver(window, connections);
    expect(disk.writes()).toBe(0);
    await handOver(window, connections);
    expect(offerTone).toHaveBeenCalledTimes(1);
    expect(entries(disk.stored())).toEqual({ a: { color: 'red', offered: 'red' } });
  });

  it('offers another color that an earlier version was given since, and does not mark one that changed while it was offered', async () => {
    const disk = diskOf({ version: 1, entries: { a: { color: 'green', offered: 'red' } } });
    const window = disk.window();
    const offerTone = vi.fn<NonNullable<ConnectionsHostV1['offerTone']>>(async () => {
      if (offerTone.mock.calls.length === 1) {
        await change(disk.window(), edit('a', { color: 'blue' }));
      }

      return DONE;
    });
    const connections = { ...listed('a'), offerTone };
    await handOver(window, connections);
    expect(entries(disk.stored())).toEqual({ a: { color: 'blue', offered: 'red' } });
    await handOver(window, connections);
    expect(offerTone.mock.calls).toEqual([['a', 'green'], ['a', 'blue']]);
    expect(entries(disk.stored())).toEqual({ a: { color: 'blue', offered: 'blue' } });
  });

  it('offers nothing of a connection that is not listed, of a color this version does not know, or of a document or an entry it cannot read, and writes over none', async () => {
    const { offerTone } = hostWith();
    for (const stored of [undefined, { version: 2, entries: { a: { color: 'red' } } }, { version: 1, entries: { away: { color: 'red' }, a: { color: 'magenta' }, b: { color: 'red', tags: 'broken' } } }]) {
      const disk = diskOf(stored);
      await handOver(disk.window(), { ...listed('a', 'b'), offerTone });
      expect(disk.stored()).toEqual(stored);
      expect(disk.writes()).toBe(0);
    }

    expect(offerTone).not.toHaveBeenCalled();
  });
});
