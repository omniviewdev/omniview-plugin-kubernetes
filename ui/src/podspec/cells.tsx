import { ChipRow, KindLabel, MiddleEllipsis, MissingValue, ResourceChip, tip, type ChipRowItem, type LinkTarget } from '@omniviewdev/kit';

import type { ObjectRef } from '../kinds/detail/overview';

import styles from './cells.module.css';
import { chromeOf } from './measure';
import { useObjectVisual, type ObjectVisualOf } from './objectVisual';
import type { VolumeRow, VolumeSource } from './volumes';

// What the Mounts section of the Containers tab draws for a volume's type and source, from the kit's atoms. (The tables of the Overview say the same in cells: `sections.tsx`.)

/** Where a reference to another object goes, or undefined when the plugin has no page for its kind. */
type Resolve = (ref: ObjectRef) => LinkTarget | undefined;

/** The kind of a volume, as its glyph and one compact word, on the first row of it. */
export function VolumeTypeCell({ row }: { readonly row: VolumeRow }) {
  if (!row.first) {
    return null;
  }

  const { icon, word, name } = row.mark;
  return (
    <KindLabel icon={icon} name={name}>
      {word}
    </KindLabel>
  );
}

/** What the row draws for one thing a source says: a chip for a thing (a link when the plugin has a page for its kind), muted text for a fact, which is not a thing. */
function sourceItem(source: VolumeSource, resolve: Resolve, visualOf: ObjectVisualOf): ChipRowItem {
  if (source.as === 'fact') {
    return {
      key: source.key,
      label: source.text,
      chrome: chromeOf(source),
      node: (
        <span className={source.mono ? `${styles.fact} ${styles.mono}` : styles.fact}>
          <MiddleEllipsis path={source.path} {...tip(source.tip)}>
            {source.text}
          </MiddleEllipsis>
        </span>
      ),
    };
  }

  return {
    key: source.key,
    label: source.text,
    chrome: chromeOf(source),
    node: (
      <ResourceChip kind={source.kind} icon={source.icon} type={source.type} visual={source.ref === undefined ? undefined : visualOf(source.ref.kind, source.ref.name)} cut={source.cut} mono={source.mono} to={source.ref === undefined ? undefined : resolve(source.ref)} tip={source.tip}>
        {source.text}
      </ResourceChip>
    ),
  };
}

/**
 * What a volume's source names, in one line, on the first row of it: chips for the objects it names (a link when the plugin has a page for the kind: `resolve` is the plugin's one answer, the same that every other page
 * uses, and plain text when it has none) and muted text for its facts. Each keeps the width it has, and what the column has no room for is a `+N` chip that lists the rest. A volume whose source says nothing is a dash.
 */
export function VolumeSourceCell({ row, resolve }: { readonly row: VolumeRow; readonly resolve: Resolve }) {
  const visualOf = useObjectVisual();
  if (!row.first) {
    return null;
  }

  if (row.sources.length === 0) {
    return <MissingValue name="No source" />;
  }

  return <ChipRow items={row.sources.map((source) => sourceItem(source, resolve, visualOf))} />;
}
