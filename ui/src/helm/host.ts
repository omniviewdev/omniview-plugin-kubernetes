// All that this module takes from the rest of the plugin: which connection a page reads and which Kubernetes it has, what the person chose of its namespaces, who serves the types, and what one Pod says of itself.
// No other file of the module may import from outside it, and the rest of the plugin imports the module's index alone (boundary.test.ts).

export { copyLater, NoClipboard } from '../clipboard';
export { connectionName, homeIn, useChosenConnection } from '../connection';
export { PROVIDER } from '../kinds/definition';
export { bytesText } from '../kinds/fields';
export { quantityOf } from '../kinds/quantity';
export { lacksPermission } from '../kinds/saveOutcome';
export { environmentWord, isEnvironment } from '../landing/organization/environments';
export { useIdentities } from '../landing/organization/identities';
export { isLandingPage } from '../landing/entry';
export { useRecordOpen } from '../landing/organization/recent';
export { bytesOf, readRecordDocument } from '../landing/organization/schema';
export { changeIn, useStored, type Kind } from '../landing/organization/store';
export type { SecretKeysProps } from '../kinds/secrets/SecretKeys';
export { amount as usageText, currentRead, lastRead, OFF, RESOURCES, SIGNALS, UNREAD } from '../metrics/words';
export type { ObjectTaskProps } from '../kinds/objectTask';
export type { PodEvidenceOptions, PodEvidenceRead } from '../pod/logs/evidence';
export { feedOf } from '../pod/logs/excerpt';
export { useClusterIdentity, useServerVersion } from '../serverVersion';
export { ALL_NAMESPACES, MAX_NAMESPACE_READS, namespacesOf, type NamespaceScope } from '../sidebar/scope';
export { useNamespaceScope } from '../sidebar/useNamespaceScope';
export { usePageGraph, type PageGraph } from '../history/pageGraph';
export { useRecording } from '../history/useRecording';
