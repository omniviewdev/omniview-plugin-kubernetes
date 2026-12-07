import {
  Link,
  MiddleEllipsis,
  MissingValue,
  ResourceGlyph,
  Status,
  compactAge,
  useAge,
  type LinkTarget,
} from '@omniviewdev/kit';
import { resourceVisualKey } from '@omniviewdev/runtime/ui/v1';
import { useState } from 'react';

import styles from './cells.module.css';
import {
  rowTarget,
  type Cell,
  type KindField,
  type KindRow,
  type KindDefinition,
  typeKeyOf,
} from './definition';
import type { ObjectRef } from './detail/overview';
import { spanSince } from './fields';

// What a row draws in its cells, from the closed vocabulary of cells a kind's definition answers (`text`, `status`, `age`, `elapsed`, `ref`, `none`) and kit atoms. The definition decides what a
// field says; this file decides how it is drawn, for every kind alike.

/**
 * The Name column: a glyph and a single-line name. The glyph is the visual the window's store holds for the object, else its type's, else the kind's tile. The name links to the object's page when its identity is complete and the kind has a detail page.
 * A generated name keeps its distinguishing end when cut; the kit part reads and copies the full name once.
 */
export function IdentityCell<TRow extends KindRow>({
  kind,
  row,
  target = rowTarget(kind.detail, row),
}: {
  readonly kind: KindDefinition<TRow>;
  readonly row: TRow;
  readonly target?: LinkTarget | undefined;
}) {
  const { tail } = kind.list.identity;
  const id = kind.kind.toLowerCase();
  const addressKey = kind.model.record?.(row)?.addressKey;
  const name = (
    <MiddleEllipsis data-testid={`${id}-name`} tail={tail(row)}>
      {row.name}
    </MiddleEllipsis>
  );
  return (
    <div className={styles.identity}>
      <ResourceGlyph visual={addressKey === undefined ? undefined : resourceVisualKey(addressKey)} type={typeKeyOf(kind)} fallback={kind.tile.icon} tone={kind.tile.tone} label={`${row.name} ${kind.kind}`} />
      <div className={styles.name}>
        {target === undefined ? name : <Link to={target}>{name}</Link>}
      </div>
    </div>
  );
}

/** A cell that does not read the clock. A cell that keeps time and comes here is drawn as the definition words it, still. */
function Plain({
  cell,
  resolve,
}: {
  readonly cell: Cell;
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
}) {
  switch (cell.kind) {
    case 'text':
      return (
        <span
          className={cell.mono === true ? styles.mono : styles.text}
          data-ov-tip={cell.tip ?? cell.text}
        >
          {cell.text}
        </span>
      );
    case 'ref': {
      // `data-ov-clip` is what makes the kit's link shrink to the text and stop at the cell's edge (the link's own rule), so the link is the text and not the whole cell.
      const text = (
        <span className={styles.text} data-ov-clip="" data-ov-tip={cell.tip ?? cell.text}>
          {cell.text}
        </span>
      );
      const target = resolve(cell.ref);
      return target === undefined ? text : <Link to={target}>{text}</Link>;
    }
    case 'status':
      // Work that waits to start is drawn with the clock, work under way with the loader (design 13 SR1; plan E8).
      return cell.role === 'progress' ? (
        <Status role="progress" queued={cell.raw === 'Pending'} data-ov-tip={cell.tip}>
          {cell.label}
        </Status>
      ) : (
        <Status role={cell.role} data-ov-tip={cell.tip}>
          {cell.label}
        </Status>
      );
    case 'none':
      return <MissingValue reason={cell.reason} />;
    case 'age':
    case 'elapsed':
      return cell.text;
  }
}

/**
 * The Age column: one unit, floored (`17d`), kept current by the page's one age clock; the instant and the span in words are the tip. The
 * tip is read at the moment the cell mounts: it is a reading aid, and the label beside it is the live one.
 */
function AgeCell<TRow extends KindRow>({
  field,
  row,
  createdAt,
}: {
  readonly field: KindField<TRow>;
  readonly row: TRow;
  readonly createdAt: number;
}) {
  const label = useAge(createdAt, compactAge);
  const [now] = useState(() => Date.now());
  const cell = field.display(row, now);
  return <span data-ov-tip={cell.kind === 'age' ? cell.long : undefined}>{label}</span>;
}

/** The time since a start that has not ended (a Job that is still running): `6 min 12 s`, kept current by the same clock. */
function ElapsedCell({ since }: { readonly since: number }) {
  return useAge(since, spanSince);
}

/**
 * One field of a row: what the kind's definition says of it, drawn. The row is read once without a clock; a cell that keeps time is handed to the one that does, so the cells that do
 * not (Ready, Status, Restarts) subscribe to nothing.
 */
export function FieldCell<TRow extends KindRow>({
  field,
  row,
  resolve,
}: {
  readonly field: KindField<TRow>;
  readonly row: TRow;
  readonly resolve: (ref: ObjectRef) => LinkTarget | undefined;
}) {
  const cell = field.display(row, 0);
  switch (cell.kind) {
    case 'age':
      return <AgeCell field={field} row={row} createdAt={cell.createdAt} />;
    case 'elapsed':
      return <ElapsedCell since={cell.since} />;
    default:
      return <Plain cell={cell} resolve={resolve} />;
  }
}
