import type { StatusRole } from '@omniviewdev/kit';

import type { ContainerSpec, PodSpecDetail } from './object';
import { resourcesText } from './quantity';
import { containerVisualKey } from './visual';

// The containers of a template, as plain data: what each runs, what it exposes and what it asks for. A Pod's page adds what the platform says of each one now (its state, readiness and restarts: `pod/overview/model.ts`); a workload's template runs
// nothing, so its rows have none of them and its table has no columns for them (`sections.tsx`).

export type ContainerKind = 'regular' | 'init' | 'ephemeral';

/** What names a container's entry in the Containers tab: its kind and its name, which the spec keeps unique among the containers of one kind. */
export const entryIdOf = (kind: ContainerKind, name: string): string => `${kind}:${name}`;

/** The containers of a spec in the order of the list of the tab (the init containers, the containers, the debug containers), each with the id of its entry. */
export function entriesOf(spec: PodSpecDetail): ReadonlyArray<{ readonly id: string; readonly kind: ContainerKind; readonly container: ContainerSpec }> {
  const lists: ReadonlyArray<readonly [ContainerKind, readonly ContainerSpec[] | undefined]> = [['init', spec.initContainers], ['regular', spec.containers], ['ephemeral', spec.ephemeralContainers]];
  return lists.flatMap(([kind, containers]) => (containers ?? []).map((container) => ({ id: entryIdOf(kind, container.name), kind, container })));
}

/** What each kind of container is called where the containers are listed: the title of its section of the Overview, and of its group in the menu of the Logs button. */
export const CONTAINER_KIND_TITLES: Readonly<Record<ContainerKind, string>> = { regular: 'Containers', init: 'Init containers', ephemeral: 'Debug containers' };

/**
 * A state a container is in: its word, spelled as the platform spells it, the role that draws it, and what the platform said about it. The mock gives every container state a role: a
 * waiting one that the table does not know is work under way, a terminated one is healthy when it exited 0 and an error when it did not.
 */
export type ContainerState = {
  readonly word: string;
  readonly role: StatusRole;
  readonly tip: string | undefined;
};

export type ContainerRow = {
  readonly key: string;
  readonly kind: ContainerKind;
  /** The key of the container's visual in the window's store: its object's, the Pod's or the workload's, with the container's part. Absent until the page has read the object. */
  readonly visual?: string | undefined;
  readonly name: string;
  readonly image: string | undefined;
  /** Trailing characters of the image kept whole when it is cut: its name and tag, or the end of its digest. */
  readonly imageTail: number;
  /** Each port in words (`dns 53/UDP`), in the order of the spec; undefined for none. */
  readonly ports: readonly string[] | undefined;
  readonly resources: string | undefined;
  /** Undefined for a template: it runs nothing. */
  readonly state: ContainerState | undefined;
  /** Undefined when the container has no status yet, for kinds that have no Ready (init and debug containers), and for a template. */
  readonly ready: boolean | undefined;
  readonly restarts: { readonly text: string; readonly tip: string | undefined } | undefined;
};

/** A container image keeps its name and tag when a cell has to cut it ("busybox:1.37.0" of "docker.io/library/busybox:1.37.0"), or the end of its digest: the registry and the path give way first. */
export function imageTail(image: string | undefined): number {
  const value = image ?? '';
  const name = value.slice(value.lastIndexOf('/') + 1);
  return /@[^@]+$/.test(value) ? 12 : Math.min(name.length, 32);
}

const portText = (port: ContainerSpec['ports'][number]): string[] =>
  port.containerPort === undefined ? [] : [`${port.name === undefined || port.name === '' ? '' : `${port.name} `}${port.containerPort}/${port.protocol ?? 'TCP'}`];

/** The row a container's spec makes: what it runs, what it exposes and what it asks for, and nothing of how it is doing. `addressKey` is that of the object that holds the container, once the page has read it. */
export function containerRowOf(spec: ContainerSpec, kind: ContainerKind, addressKey?: string): ContainerRow {
  const ports = spec.ports.flatMap(portText);
  const visual = containerVisualKey(addressKey, kind, spec.name);
  return {
    key: `${kind}:${spec.name}`,
    kind,
    ...(visual === undefined ? {} : { visual }),
    name: spec.name,
    image: spec.image === undefined || spec.image === '' ? undefined : spec.image,
    imageTail: imageTail(spec.image),
    ports: ports.length === 0 ? undefined : ports,
    resources: resourcesText(spec.requests, spec.limits),
    state: undefined,
    ready: undefined,
    restarts: undefined,
  };
}

/** The rows of a template's containers of one kind, in the spec's order. */
export function containerRowsOf(specs: readonly ContainerSpec[] | undefined, kind: ContainerKind, addressKey?: string): readonly ContainerRow[] {
  return (specs ?? []).map((spec) => containerRowOf(spec, kind, addressKey));
}
