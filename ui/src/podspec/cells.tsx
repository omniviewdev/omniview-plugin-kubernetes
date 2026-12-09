import {
  AccessChip,
  ChipRow,
  KindLabel,
  MiddleEllipsis,
  MissingValue,
  ResourceChip,
  ResourceGlyph,
  Stack,
  Status,
  tip,
  type ChipRowItem,
  type LinkTarget,
} from '@omniviewdev/kit';

import type { ObjectRef } from '../kinds/detail/overview';

import styles from './cells.module.css';
import type { ContainerKind, ContainerRow, ContainerState } from './containers';
import { chromeOf } from './measure';
import { useObjectVisual, type ObjectVisualOf } from './objectVisual';
import type { VolumeRow, VolumeSource } from './volumes';

// What the cells of the tables of a template draw: the containers' and the volumes'. `sections.tsx` chooses the cell for a column; this file decides how it is drawn, from the kit's atoms.

/** Where a reference to another object goes, or undefined when the plugin has no page for its kind. */
type Resolve = (ref: ObjectRef) => LinkTarget | undefined;

/** A state with the glyph of its role and the platform's word. The tip is what the platform said about it (a message, an exit code). */
export function StateCell({ state, name }: { readonly state: ContainerState | undefined; readonly name: string }) {
  if (state === undefined) {
    return <MissingValue name={name} />;
  }

  const { word, role, tip: said } = state;
  // Work that waits to start is drawn with the clock, work under way with the loader (design 13 SR1).
  const drawn = role === 'progress' ? <Status role="progress" queued={word === 'Pending'}>{word}</Status> : <Status role={role}>{word}</Status>;
  return said === undefined ? drawn : <span data-ov-tip={said}>{drawn}</span>;
}

/** A run of text that may be longer than its column: one line, whole in the tip. A missing one is the dash, named for what is missing. */
export function Run({ text, name, mono = false, tip: said = text }: { readonly text: string | undefined; readonly name: string; readonly mono?: boolean; readonly tip?: string | undefined }) {
  if (text === undefined) {
    return <MissingValue name={name} />;
  }

  return (
    <span className={mono ? `${styles.clip} ${styles.mono}` : styles.clip} data-ov-tip={said}>
      {text}
    </span>
  );
}

/** A container's name after its glyph: the visual the window's store holds for it (its image's project, say), else the generic container glyph. */
export function ContainerNameCell({ row }: { readonly row: ContainerRow }) {
  return (
    <Stack direction="row" gap={6} align="center">
      <ResourceGlyph visual={row.visual} fallback="box" size={16} label={`${row.name} container`} />
      <MiddleEllipsis>{row.name}</MiddleEllipsis>
    </Stack>
  );
}

/** The image in the code face, cut in the middle: its name and tag stay whole, the registry and the path give way first. */
export function ImageCell({ row }: { readonly row: ContainerRow }) {
  if (row.image === undefined) {
    return <MissingValue name="No image" />;
  }

  return (
    <div className={styles.mono}>
      <MiddleEllipsis tail={row.imageTail}>{row.image}</MiddleEllipsis>
    </div>
  );
}

export function ReadyCell({ ready }: { readonly ready: boolean | undefined }) {
  // A bare Yes or No is a plain word, never a state (design 13 SR2).
  return ready === undefined ? <MissingValue name="No readiness" /> : ready ? 'Yes' : 'No';
}

// --- the volumes ------------------------------------------------------------------------------------------------------------------------------------------------------

/** What an init or a debug container is called in the tip of its name: a regular one says nothing. */
const CONTAINER_WORDS: Readonly<Partial<Record<ContainerKind, string>>> = { init: 'Init container', ephemeral: 'Debug container' };


/**
 * The name of a volume. The first row of a volume says it as the name of the row; the row of another mount of the same volume says it again in the muted colour, so a row that scrolls into view alone still says whose
 * mount it is, and a screen reader reads each row whole.
 */
export function VolumeNameCell({ row }: { readonly row: VolumeRow }) {
  // The mark says "the same volume as the row above" without the colour: in a theme where muted text is hardly different from plain text, the repeated name would read as the first row of another volume.
  return row.first ? (
    row.volume
  ) : (
    <span className={styles.continued}>
      <span aria-hidden="true">{'\u21b3 '}</span>
      {row.volume}
    </span>
  );
}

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

/** The container that mounts the volume here. An init or a debug container says so in the tip of its name. */
export function MountContainerCell({ row }: { readonly row: VolumeRow }) {
  const { mount } = row;
  if (mount === undefined) {
    return null;
  }

  return <MiddleEllipsis {...tip(CONTAINER_WORDS[mount.kind])}>{mount.container}</MiddleEllipsis>;
}

/**
 * Where the container mounts it, in the code face. A long path gives way in the middle of its start, and what stays whole is its last segments, never part of a word. The path inside the volume that is mounted (`subPath`) is
 * a muted suffix that stays whole, after a mark that is not the one the facts use, with its words for a screen reader; a volume that nothing mounts says so with a dash.
 */
export function MountPathCell({ row }: { readonly row: VolumeRow }) {
  const { mount } = row;
  if (mount === undefined) {
    return <MissingValue name="Not mounted" />;
  }

  return (
    <div className={`${styles.mono} ${styles.pathline}`}>
      <MiddleEllipsis path>{mount.path}</MiddleEllipsis>
      {mount.subPath === undefined ? null : (
        <span className={styles.suffix} {...tip(`Sub path ${mount.subPath}`)}>
          <span aria-hidden="true">{'\u203a '}</span>
          <span className={styles.hidden}>sub path </span>
          {mount.subPath}
        </span>
      )}
    </div>
  );
}

/** How the container mounts it: read only with a lock, or read and write. */
export function MountAccessCell({ row }: { readonly row: VolumeRow }) {
  const { mount } = row;
  return mount === undefined ? null : <AccessChip mode={mount.readOnly ? 'read-only' : 'read-write'} />;
}
