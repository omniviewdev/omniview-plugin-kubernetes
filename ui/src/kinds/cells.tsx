import { CellView, Link, MiddleEllipsis, ResourceGlyph } from '@omniviewdev/kit';
import { resourceVisualKey } from '@omniviewdev/runtime/ui/v2';

import styles from './cells.module.css';
import { statusCell } from './display';
import type { KindStatus } from './status';
import {
  rowTarget,
  type KindField,
  type KindRow,
  type KindDefinition,
  type Resolve,
  typeKeyOf,
} from './definition';

// What a row draws in its cells, from the kit's closed cell vocabulary (`CellView`) that a kind's definition answers. The definition decides what a
// field says; this file decides how it is drawn, for every kind alike.

/**
 * The Name column: a glyph and a single-line name. The glyph is the visual the window's store holds for the object, else its type's, else the kind's tile. The name links to the object's page when its identity is complete and the kind has a detail page.
 * A generated name keeps its distinguishing end when cut; the kit part reads and copies the full name once.
 */
export function IdentityCell<TRow extends KindRow>({
  kind,
  row,
}: {
  readonly kind: KindDefinition<TRow>;
  readonly row: TRow;
}) {
  const target = rowTarget(kind.detail, row);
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
      {/* A list with no status column says it here, or nowhere. */}
      {row.leaving === undefined || kind.columns.some((column) => column.id === 'status') ? null : <CellView cell={statusCell((row as { readonly status?: KindStatus }).status, '')} />}
    </div>
  );
}

/** One field of a row: what the kind's definition says of it, drawn by the kit's one cell vocabulary. The cells that keep time (an age, a Job still running) subscribe to the page's one age clock; the others subscribe to nothing. */
export function FieldCell<TRow extends KindRow>({
  field,
  row,
  resolve,
}: {
  readonly field: KindField<TRow>;
  readonly row: TRow;
  readonly resolve: Resolve;
}) {
  return <CellView cell={field.display(row, resolve)} />;
}
