import { chipRowRun, type TextRun } from '@omniviewdev/kit';

import type { VolumeRow, VolumeSource } from './volumes';

// What the table of volumes measures for its Source column, and what a source's chip is drawn with. A module of its own: a file of components exports components only (fast refresh).

/** What a chip takes beyond its words, in px: its edge and its padding (14), and the glyph it wears and the gap after it (30 in all): the kit's small chip. A fact is text: it takes nothing. */
const CHIP = 14;
const CHIP_WITH_GLYPH = 30;

export const chromeOf = (source: VolumeSource): number => (source.as === 'fact' ? 0 : source.icon === undefined ? CHIP : CHIP_WITH_GLYPH);

/** What the sources of a row take, for the table's measure of the column: the words of its chips and facts, and the room the edges, the glyphs and the gaps take. A row that is not the first of its volume says nothing of its source. */
export function sourceRun(row: VolumeRow): TextRun {
  return chipRowRun(row.first ? row.sources.map((source) => ({ label: source.text, chrome: chromeOf(source) })) : []);
}
