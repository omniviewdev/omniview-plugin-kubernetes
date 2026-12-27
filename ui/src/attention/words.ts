import type { Mark } from './model';

// The words of what the host says was not checked (`ConnectionFindingsV1`): of the whole connection (`why`), and of a type (`notChecked`). Short and true, one set for each; a word that a later host adds is said as it is.

type Whole = { readonly mark: Mark; readonly title: string; readonly detail: { readonly text: string } };
type OfType = { readonly mark: Mark; readonly said: string; readonly detail: string };

const whole = (title: string, text: string, mark: Mark = 'unchecked'): Whole => ({ mark, title, detail: { text } });
const unchecked = (text: string, said = 'not checked', mark: Mark = 'unchecked'): OfType => ({ mark, said, detail: text });

const WHOLE = new Map<string, Whole>([
  ['off', whole('Not checked', 'Checks are off')],
  ['no-check', whole('Not checked', 'No checks are installed')],
  ['nothing-checked', whole('Not checked', 'No check that is on applies')],
  ['not-loaded', whole('Partly checked', 'A check did not load')],
  ['left-out', whole('Partly listed', 'Too many findings to list')],
  ['bad-scope', whole('Not checked', 'Too many namespaces chosen')],
  ['not-yet', whole('Still checking', 'Results are not in yet', 'checking')],
  ['waiting', whole('Not checked yet', 'The cluster is still being read', 'checking')],
  ['denied', whole('Not checked', 'Access denied')],
  ['unavailable', whole('Not checked', 'The cluster could not be read')],
  ['unsupported', whole('Not checked', 'The host does not follow this connection')],
  ['over-limit', whole('Not checked', 'Background read limit reached')],
  ['incomplete', whole('Partly checked', 'Only partly listed')],
  ['no-body', whole('Not checked', 'Content is not read')],
  ['withheld-labels', whole('Not checked', 'Labels are withheld')],
  ['turned-off', whole('Not checked', 'Checks are off')],
  ['no-provider', whole('Not checked', 'The plugin serves no data here')],
  ['not-connected', whole('Not checked', 'Not connected')],
]);

export const wholeWords = (why: string): Whole => WHOLE.get(why) ?? whole('Not checked', why);

const OF_TYPE = new Map<string, OfType>([
  ['waiting', unchecked('Not listed yet', 'not checked yet', 'checking')],
  ['not-yet', unchecked('Results are not in yet', 'still being checked', 'checking')],
  ['denied', unchecked('Access denied')],
  ['unavailable', unchecked('Could not be read')],
  ['unsupported', unchecked('The host does not follow this type')],
  ['over-limit', unchecked('Background read limit reached')],
  ['no-body', unchecked('Content is not read')],
  ['withheld-labels', unchecked('Labels are withheld')],
  ['turned-off', unchecked('Checks are off')],
  ['could-not-judge', unchecked('The checks could not decide')],
  ['incomplete', unchecked('Only partly listed', 'partly checked')],
  ['quarantined', unchecked('A check was stopped', 'partly checked')],
  ['undecided', unchecked('Some objects could not be decided', 'partly checked')],
]);

export const typeWords = (why: string): OfType => OF_TYPE.get(why) ?? unchecked(why);

/** The types the checks read, by the word for their objects. A type that is not here is said by its resource's name. */
const NOUNS = new Map([
  ['k8s:/pods', 'Pods'],
  ['k8s:apps/deployments', 'Deployments'],
  ['k8s:apps/statefulsets', 'StatefulSets'],
  ['k8s:apps/daemonsets', 'DaemonSets'],
  ['k8s:batch/jobs', 'Jobs'],
  ['k8s:batch/cronjobs', 'CronJobs'],
  ['k8s:/nodes', 'Nodes'],
  ['k8s:/namespaces', 'Namespaces'],
  ['k8s:/persistentvolumeclaims', 'PersistentVolumeClaims'],
  ['k8s:/services', 'Services'],
  ['k8s:/secrets', 'Secrets'],
  ['k8s:/resourcequotas', 'ResourceQuotas'],
  ['k8s:policy/poddisruptionbudgets', 'PodDisruptionBudgets'],
  ['k8s:autoscaling/horizontalpodautoscalers', 'Autoscalers'],
  ['k8s:apiregistration.k8s.io/apiservices', 'APIServices'],
  ['k8s:rbac.authorization.k8s.io/clusterrolebindings', 'ClusterRoleBindings'],
]);

export const nounOf = (type: string): string => NOUNS.get(type) ?? type.slice(type.lastIndexOf('/') + 1);

/** The word after a count of objects of a type; `objects` for one that is not here, or not known. */
export const countedNoun = (type: string | undefined): string => (type === undefined ? undefined : NOUNS.get(type)) ?? 'objects';

/** The types whose objects are in no namespace, which a choice of namespaces does not narrow. */
export const CLUSTER_WIDE: ReadonlySet<string> = new Set(['k8s:/nodes', 'k8s:/namespaces', 'k8s:apiregistration.k8s.io/apiservices', 'k8s:rbac.authorization.k8s.io/clusterrolebindings', 'k8s:cert-manager.io/clusterissuers']);
