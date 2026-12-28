package kubeauth

import "k8s.io/client-go/rest"

// RunsLoginCommand says that the clients of config get their login from a command, which client-go runs before it sends a request. Nothing of the login is read.
func RunsLoginCommand(config *rest.Config) bool { return config != nil && config.ExecProvider != nil }
