package operate

// titles are the names of the checks, four words at most. Their text says the rest.
var titles = map[string]string{
	"crds": "Definitions", "deletesData": "Deletes data", "hooks": "Hooks",
	"access": "Permissions", "base": "Starting revision", "chart": "Chart", "dependencies": "Subcharts", "digest": "Package digest", "dryRun": "Dry run",
	"immutable": "Fixed fields", "kubeVersion": "Kubernetes version", "limits": "Chart limits", "manager": "Field owner", "ownership": "Object owner",
	"pending": "Pending operation", "quiet": "Recent writes", "read": "Cluster objects", "record": "Stored record", "render": "Templates", "rollback": "Rollback on failure",
	"run": "Running change", "served": "Served kinds", "signature": "Signature", "storage": "Record access", "target": "Target revision", "values": "Values",
	"storageClass": "Storage class", "ingressClass": "Ingress class", "named": "Secrets and ConfigMaps", "pods": "Pod admission", "room": "Room",
	"otherStore": "Other release store", "hookObjects": "Hook objects", "unmarked": "Unmarked objects",
	"exists": "Existing objects", "shape": "Object shapes", "size": "Object too large", "name": "Release name", "namespace": "Namespace",
}

// warningTitles are the names of the warnings.
var warningTitles = map[string]string{
	"clusterWide": "Cluster objects", "definitions": "Installs definitions", "definitionsDiffer": "Definitions differ", "definitionsSkipped": "Definitions skipped",
	"uninstallDeletesData": "Uninstall deletes data", "wideRights": "Wide rights",

	"otherNamespaces": "Other namespaces", "notJudged": "Rights not judged",

	"notOurs": "Not this release's", "stays": "Left in place", "added": "Stays", "additions": "Additions not known", "hooksSkipped": "Hooks skipped",

	"deletesData": "Deletes data", "becomesHook": "Becomes a hook", "hookObjects": "Replaces existing objects", "hooks": "Hooks", "noDeployed": "Nothing deployed",

	"crds": "Definitions not upgraded", "deprecated": "Deprecated chart", "downgrade": "Older chart version", "drift": "Changed in cluster", "gitops": "Managed by GitOps",
	"leftBehind": "Left after failure", "noWait": "Does not wait", "notDeployed": "Base not deployed", "otherChart": "Another chart", "reads": "Reads while rendering", "renders": "Renders differently",
	"rollbackDeletesData": "Rollback deletes data", "valuesDropped": "Values dropped", "valuesEmpty": "Empty values", "valuesType": "Value types differ", "valuesUnknown": "Unknown values",
}
