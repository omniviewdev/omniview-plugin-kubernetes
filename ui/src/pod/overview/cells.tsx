import { MissingValue, compactAge, useAge } from '@omniviewdev/kit';

import { utcStamp } from './model';

// What a Pod's own tables draw that no other page draws. The cells of the tables of its template (its containers and its volumes), which a workload's page draws too, are in `../../podspec/cells.tsx`.

/** How long ago a condition changed, kept current by the page's one age clock; the instant is the tip. */
export function Since({ at }: { readonly at: number | undefined }) {
  const label = useAge(at, compactAge);
  if (at === undefined) {
    return <MissingValue name="No change time" />;
  }

  return <span data-ov-tip={utcStamp(new Date(at).toISOString())}>{label}</span>;
}
