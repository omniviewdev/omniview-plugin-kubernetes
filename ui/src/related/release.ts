import type { DetailKvRow } from '@omniviewdev/runtime/ui/pages/v1';
import type { GraphNeighbourhood, ResourceReference } from '@omniviewdev/runtime/ui/v2';

import { RELEASE_TYPE, releasesNamed, releaseTarget } from '../helm';
import { kindNameOf } from '../history/kindNames';
import { cellFact } from '../kinds/detail/overview';

import { OWNS } from './usedBy';

// Which Helm release a Pod belongs to. Helm writes its annotations on the objects of a chart and not on the Pods that a controller makes of them, so a Pod is of a release when what makes it is: by UID up to the object at the top (`owns`), which
// the stored manifest of the release names (`member_of`). Both are links of the host's graph of the connection. A label of the Pod is a name that anybody can write, so it is only ever said as one. Pure.

/** The relationship that says an object is rendered by a release. */
export const MEMBER_OF = 'member_of';

export type PodRelease = {
  readonly name: string;
  readonly namespace: string;
  /** `Deployment web`: the object of the chart that makes the Pod. */
  readonly through: string;
};

/** What makes the object that a read is of, at the top of the chain, or the object itself when nothing does. */
export function topOwner({ nodes, edges }: GraphNeighbourhood): ResourceReference | undefined {
  let at = 0;
  for (const seen = new Set<number>(); !seen.has(at);) {
    seen.add(at);
    at = edges.find(({ type, source, target }) => type === OWNS && target === at && source !== at)?.source ?? at;
  }

  return nodes[at]?.resource.reference;
}

/** The one release that a read around that object names. Two that claim one object prove neither. */
export function releaseIn({ nodes, edges }: GraphNeighbourhood): PodRelease | undefined {
  const owner = nodes[0]?.resource.reference.address;
  const found = new Set(edges.flatMap(({ type, source, target }) => (type !== MEMBER_OF ? [] : source === 0 ? [target] : target === 0 ? [source] : [])));
  const releases = [...found].flatMap((index) => nodes[index]?.resource.reference.address ?? []).filter(({ type }) => type === RELEASE_TYPE);
  const [release] = releases;
  const namespace = release?.scope.find(({ dimension }) => dimension === 'namespace')?.value;
  return owner === undefined || release === undefined || releases.length > 1 || namespace === undefined ? undefined : { name: release.id, namespace, through: `${kindNameOf(owner.type)} ${owner.id}` };
}

const MANAGED_BY = 'app.kubernetes.io/managed-by';
const INSTANCE = 'app.kubernetes.io/instance';
/** A name that a release can have. */
const RELEASE_NAME = /^[a-z0-9](?:[a-z0-9.-]{0,51}[a-z0-9])?$/;

/** The row of the Details card: the release that is proven, else the name that a label gives, which leads to a search and never to a release. */
export function releaseFact(proven: PodRelease | undefined, labels: Readonly<Record<string, string>>): DetailKvRow | undefined {
  if (proven !== undefined) {
    return cellFact('helmRelease', 'Helm release', { kind: 'ref', text: proven.name, to: releaseTarget(proven), tip: `Through ${proven.through} · Release namespace ${proven.namespace}` });
  }

  const instance = labels[INSTANCE] ?? '';
  return labels[MANAGED_BY] === 'Helm' && RELEASE_NAME.test(instance)
    ? cellFact('instance', 'Instance label', { kind: 'ref', text: instance, to: releasesNamed(instance), tip: 'A label does not prove which release made the Pod. This looks for releases of the name.' })
    : undefined;
}
