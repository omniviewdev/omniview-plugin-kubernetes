import { sidebarTools } from '@omniviewdev/kubernetes-extension-points';
import type { ContributionV1 } from '@omniviewdev/runtime/ui/pages/v1';

import { helmPages, helmPane } from './helm';
import { kustomizePages, kustomizePane } from './kustomize';
import { KIND_PALETTE, kindPages, objectTarget, objectVisual, sidebarNodes } from './kinds';
import { SecretKeys } from './kinds/secrets/SecretKeys';
import { ObjectTask } from './kinds/objectTask';
import { LANDING_PAGE } from './landing/entry';
import { recorded, recordedEach } from './landing/organization/recent';
import { landingPages } from './landing/pages';
import { logsCard } from './logs/card';
import { OVERVIEW_PAGE } from './overview/entry';
import { overviewPage } from './overview/page';
import { podPage } from './pod';
import { PodEvidence } from './pod/logs/evidence';
import { usePodTerminalMenu } from './pod/terminal/menu';
import { NAMESPACE_SCOPE } from './sidebar/scope';
import { useSidebarFacts } from './sidebar/useSidebarFacts';
import { useSidebarNodes } from './sidebar/useSidebarNodes';

// Match whole native type keys only. Discovered types must never supply telemetry labels.
export const resourceTelemetryKinds = {
  'k8s:/pods': 'pod',
  'k8s:/services': 'service',
  'k8s:/namespaces': 'namespace',
  'k8s:/nodes': 'node',
  'k8s:apps/deployments': 'deployment',
  'k8s:apps/statefulsets': 'statefulset',
  'k8s:apps/daemonsets': 'daemonset',
  'k8s:apps/replicasets': 'replicaset',
  'k8s:batch/jobs': 'job',
  'k8s:batch/cronjobs': 'cronjob',
} as const;

// What this plugin contributes to the new shell (contribution contract, version 1). The host loads `assets/entry.js`, reads this
// value and builds the frame from it; the plugin never imports the shell. The plugin is opened at its LANDING (`landing/`): the plugin's home page, and the page of all its connections one link from it, which the
// plugin draws itself from the kit and which are read in no connection. Its sidebar there is the navigator its `useNodes` answers (`landing/navigator.ts`: the home, the state filters of the connections' page and the
// connections), headed `Connections` (`pluginScope`: the one tree of the resources of a connection is headed `Resources`). The window opens a connection on its Overview (`home`: the cluster overview, `overview/`), which is also the first entry of the sidebar. The
// sidebar is a static skeleton that draws before any data is read: the Overview, the mock's top level (Nodes, Namespaces) and its groups (Workloads, Config, Network, Storage, Access control), and in them the kinds
// the plugin lists (`kinds/index.ts`), each with the slot of its count held (`count: null`, which a host that predates the slot refuses by name at admission, so the bundle is never drawn wrong there). `useNodes`
// fills the counts in (`sidebar/`) once it knows the connection, for the kinds that are on screen only. Helm has a tree of its own under it (`panes`, `helm/pane.ts`); a host from before the panes gets a group of the main tree instead. Each kind's page carries its own definition and its one data hook, and so does the page of one Pod, which has
// no sidebar entry (it needs an object): the Pods list's name cell links to it. Every page of a connection records that the connection was opened while it is on screen and connected (`useRecordOpen`, `landing/organization/recent.ts`: a page runs its data hook through `recorded`), which is what the
// landing's Recent filter and Home's order read. The plugin brings no tool to the bottom panel: the Logs command of a Pod and of a Deployment, a StatefulSet, a DaemonSet, a ReplicaSet and a Job opens a session in the host's Logs tool
// (`pod/logs`, `logs/workload`), and the plugin says how the card of that session reads (where the resource is, and its Kind for a workload: `logs/card.ts`). It declares ONE dimension a person narrows a connection by, the namespace
// (`scopes`, SC1): the host draws the control in the scope lane where a page places a face of that dimension (the lists, and the overview), keeps the choice for the connection, reads the namespaces from the plugin's backend and hands
// every hook the choice (`ContextV1.scope`); the plugin draws no picker and keeps no choice.
export const contributionV1 = {
  plugin: { name: 'Kubernetes', accent: 'blue' },
  rail: true,
  sidebar: {
    label: 'Kubernetes resources',
    title: 'Resources',
    outlet: sidebarTools.id,
    pluginScope: { title: 'Connections', label: 'Kubernetes connections' },
    nodes: sidebarNodes(),
    useNodes: useSidebarNodes,
    panes: [helmPane, kustomizePane],
    useOutletContext: useSidebarFacts,
  },
  pages: { [OVERVIEW_PAGE]: recorded(overviewPage), ...recordedEach(kindPages()), pod: recorded(podPage), ...helmPages(objectTarget, objectVisual, PodEvidence, ObjectTask, SecretKeys), ...kustomizePages, ...landingPages },
  home: OVERVIEW_PAGE,
  landing: LANDING_PAGE,
  palette: KIND_PALETTE,
  panel: {
    sessions: { logs: { card: logsCard }, terminal: { useMenuOutlet: usePodTerminalMenu } },
  },
  scopes: [NAMESPACE_SCOPE],
} satisfies ContributionV1;
