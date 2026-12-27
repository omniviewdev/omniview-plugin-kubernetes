import type { DetailKvRow } from '@omniviewdev/runtime/ui/pages/v1';

import { releaseTarget } from '../../helm';
import type { Resolve } from '../definition';

import { controllerOf, type DetailMeta } from './object';
import { cellFact, momentFact, refFact, textFact } from './overview';

// Who made an object and who keeps it, from what the object says of itself and nothing else: the owner that controls it (a link, where the plugin has a page for the kind), the tool that manages it (`app.kubernetes.io/managed-by`) and, for a
// Helm release, the release's name. A page that wants more of a release (a Secret that Helm keeps it in) reads its labels (`helmRelease`). Pure: the metadata is the object's own, and no other object is looked at.

const MANAGED_BY = 'app.kubernetes.io/managed-by';
const HELM_NAME = 'meta.helm.sh/release-name';
const HELM_NAMESPACE = 'meta.helm.sh/release-namespace';
const HELM_CHART = 'helm.sh/chart';

/** The row of an owner, as a reference to it: the namespace of the object is the owner's (an owner of a namespaced object lives in the same namespace). */
function ownerRow(owner: ReturnType<typeof controllerOf>, meta: DetailMeta, resolve: Resolve | undefined): DetailKvRow | undefined {
  // The group of its `apiVersion` (`apps/v1`; `v1` is the core group's): another group can have a kind of the same name.
  const group = owner?.apiVersion === undefined ? undefined : owner.apiVersion.slice(0, Math.max(owner.apiVersion.indexOf('/'), 0));
  return refFact('owner', 'Owner', owner === undefined ? undefined : { ...(group === undefined ? {} : { group }), kind: owner.kind, name: owner.name, ...(meta.namespace === undefined ? {} : { namespace: meta.namespace }) }, { resolve });
}

/** The owner that controls the object, or nothing: for a kind whose page says who runs it. */
export const controllerFact = (meta: DetailMeta, resolve: Resolve | undefined): DetailKvRow | undefined => ownerRow(controllerOf(meta.ownerReferences), meta, resolve);

/** The owner that controls the object, or else the first it names. Nothing for an object that has no owner. */
export function ownerFact(meta: DetailMeta, resolve: Resolve | undefined): DetailKvRow | undefined {
  return (
    controllerFact(meta, resolve) ??
    ownerRow(meta.ownerReferences.flatMap((reference) => (reference.kind !== undefined && reference.name !== undefined ? [{ ...reference, kind: reference.kind, name: reference.name }] : []))[0], meta, resolve)
  );
}

/** The tool that says it manages the object (`Helm`, `kustomize`), as it writes itself. */
export const managedByFact = (meta: DetailMeta): DetailKvRow | undefined => textFact('managedBy', 'Managed by', meta.labels[MANAGED_BY]);

/** The Helm release the object belongs to, when Helm says so in the annotations it writes (`meta.helm.sh/release-name`), with the chart and the release's namespace in the tip when it says them. It is a link to the release where both its names are there: the page then says whether Helm still stores it. */
export function helmReleaseFact(meta: DetailMeta): DetailKvRow | undefined {
  const name = meta.annotations[HELM_NAME];
  const chart = meta.labels[HELM_CHART];
  const namespace = meta.annotations[HELM_NAMESPACE];
  const tip = [chart === undefined ? undefined : `Chart ${chart}`, namespace === undefined ? undefined : `Release namespace ${namespace}`].filter((part): part is string => part !== undefined).join(' · ');
  if (name === undefined || name === '' || namespace === undefined || namespace === '') {
    return textFact('helmRelease', 'Helm release', name, tip === '' ? {} : { tip });
  }

  return cellFact('helmRelease', 'Helm release', { kind: 'ref', text: name, to: releaseTarget({ name, namespace }), ...(tip === '' ? {} : { tip }) });
}

/** What Helm writes of a release on the Secret it keeps the release in (`helm.sh/release.v1`): the release's name, its revision and its status are its labels, and the time it was last written, in seconds, is `modifiedAt`. */
export type HelmReleaseLabels = {
  readonly name: string;
  readonly revision: string | undefined;
  readonly status: string | undefined;
  /** Epoch milliseconds. */
  readonly modifiedAt: number | undefined;
};

/** The release a Secret of Helm's keeps, from its labels, or nothing for a Secret that is not one (`owner` is `helm` and the release has a name). */
export function helmRelease(meta: DetailMeta): HelmReleaseLabels | undefined {
  const { owner, name, version, status, modifiedAt } = meta.labels;
  if (owner !== 'helm' || name === undefined || name === '') {
    return undefined;
  }

  const seconds = modifiedAt === undefined || !/^\d{1,12}$/.test(modifiedAt) ? undefined : Number(modifiedAt) * 1000;
  return { name, revision: version, status, modifiedAt: seconds };
}

/** The rows of the card that says which release a Secret of Helm's keeps. */
export const helmReleaseFacts = (release: HelmReleaseLabels): ReadonlyArray<DetailKvRow | undefined> => [
  textFact('release', 'Release', release.name),
  textFact('revision', 'Revision', release.revision),
  textFact('status', 'Status', release.status),
  momentFact('updated', 'Last written', release.modifiedAt),
];
