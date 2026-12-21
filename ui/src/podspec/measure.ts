import type { VolumeSource } from './volumes';

// What a source's chip takes in the Mounts section's row. A module of its own: a file of components exports components only (fast refresh).

/** What a chip takes beyond its words, in px: its edge and its padding (14), and the glyph it wears and the gap after it (30 in all): the kit's small chip. A fact is text: it takes nothing. */
const CHIP = 14;
const CHIP_WITH_GLYPH = 30;

export const chromeOf = (source: VolumeSource): number => (source.as === 'fact' ? 0 : source.icon === undefined ? CHIP : CHIP_WITH_GLYPH);
