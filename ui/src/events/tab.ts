import type { DetailTabContribution } from '../kinds/definition';

import { ObjectEvents, WorkloadEvents } from './ObjectEvents';

// The Events tab of the page of one object. Every object page has it: the generic page takes the one of an object that makes Pods from its kind's `podTemplate`, so no kind is named here or there.
export const eventsTab = { tab: { id: 'events', label: 'Events' }, Body: ObjectEvents, fill: true } satisfies DetailTabContribution;

export const workloadEventsTab = { ...eventsTab, Body: WorkloadEvents } satisfies DetailTabContribution;
