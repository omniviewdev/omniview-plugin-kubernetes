package kubeauth

import "k8s.io/client-go/rest"

// client-go logs the Warning headers of an API server word for word. An admission webhook or a policy writes them as
// it likes and can quote an object, or a value of a Secret, so no client logs them. The default covers every client
// of the plugin's process that names no handler of its own, and none of the plugin's names one: the clients of this
// package, and those Helm and the metrics client build for themselves.
func init() {
	rest.SetDefaultWarningHandler(rest.NoWarnings{})
}
