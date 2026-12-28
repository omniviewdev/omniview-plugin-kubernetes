import type { PodSpecDetail } from './object';

/**
 * Makes a function of a spec work once for each spec object: asked again for the same spec it answers the same object, and a spec that is read again from the cluster is another object and is worked out again. The panel of every container of a Pod asks for
 * the same standards and the same scales, so switching from one container to another reads them and does not make them again. The answers are objects.
 */
export function perSpec<T extends object>(make: (spec: PodSpecDetail) => T): (spec: PodSpecDetail) => T {
  const made = new WeakMap<PodSpecDetail, T>();
  return (spec) => {
    const found = made.get(spec);
    if (found !== undefined) {
      return found;
    }

    const next = make(spec);
    made.set(spec, next);
    return next;
  };
}
