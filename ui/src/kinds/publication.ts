import type { HostRecord } from '@omniviewdev/runtime/ui/v2';

// The host's `asOf` is when its SESSION last read its source to the end. A view that is built again (a window that could not be reached, a panel that was shown after its pause) is told every member the session holds in a new snapshot, and the
// session confirmed nothing again, so the time did not move: it cannot say that a snapshot is new. What the host does give a snapshot of its own is the array of records: one array for each publication, whatever reader asks, and another for the next.
// A publication is a snapshot, and the changes that follow it while the host keeps vouching for it; the next snapshot is a publication of its own.
//
// What the host would have to expose to say it outright: a `resources` binding's `useBinding` result (or its `DataState`) carries no marker of the publication, and the store has one that it keeps for exactly this, `SourceViewSnapshot.readableGeneration`
// ("the generation whose current records were settled at a readable boundary": set at an accepted snapshot, cleared by a reset, a resync, a lapse of access and a status that is not following). Exposed as `BindingResult.generation` it would replace
// the array and the rule that reads a snapshot off the states around it (`useKindRows`: a new array that is ready after the plugin saw the host await a snapshot, or hold none).

/** The publication each array of records belongs to. An array is held only for as long as the host holds it. */
const named = new WeakMap<readonly HostRecord[], string>();
/** Tells this bundle's names from those of a bundle that was loaded before it: the receipts of the filter authority outlive a bundle, and a name that was issued before must not mean this one's. */
const bundle = Math.random().toString(36).slice(2, 10);
let issued = 0;

/**
 * The name of the publication that `records` is of, the same for every reader of the array. A new array is of the publication its reader held before it (`inherited`), which is how the changes that follow a snapshot stay in it; a reader that knows of
 * none, or that was told a snapshot, names a publication of its own.
 */
export function publicationOf(records: readonly HostRecord[], inherited: string | undefined): string {
  let name = named.get(records);
  if (name === undefined) {
    name = inherited ?? `${bundle}.${String(++issued)}`;
    named.set(records, name);
  }

  return name;
}
