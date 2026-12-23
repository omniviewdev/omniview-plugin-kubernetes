package kubeauth

import (
	"slices"
	"strings"

	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const (
	methodEKS = "eks"
	methodGKE = "gke"
	methodAKS = "aks"

	gcloudCommand   = "gcloud"
	azureCliCommand = "az"
)

// ExecAuth is what the exec block of a kubeconfig user states about how it signs in. A field the block does not state is empty:
// nothing is taken from the environment of this process, and nothing is guessed.
type ExecAuth struct {
	// Method is "eks", "gke" or "aks" for the commands of those clouds, else the command itself.
	Method string

	Profile     string
	Role        string
	Region      string
	ClusterName string
	// ConfigFile is the AWS configuration file the block names, as written.
	ConfigFile string

	Project       string
	Zone          string
	Subscription  string
	ResourceGroup string
}

// Classify reads the exec block of a kubeconfig user. It is the only reader of its arguments and environment.
//
// A flag is read as `--x value` and as `--x=value`, and the last of a repeated flag wins. An argument beats the environment:
// --profile over AWS_PROFILE, and --region over AWS_REGION over AWS_DEFAULT_REGION.
func Classify(exec *clientcmdapi.ExecConfig) ExecAuth {
	if exec == nil {
		return ExecAuth{}
	}
	auth := ExecAuth{Method: exec.Command}
	env := make(map[string]string, len(exec.Env))
	for _, entry := range exec.Env {
		env[entry.Name] = entry.Value
	}
	switch exec.Command {
	case awsCliCommand:
		if slices.Contains(exec.Args, "eks") {
			auth.Method = methodEKS
		}
		auth.ClusterName = flagValue(exec.Args, "--cluster-name")
		auth.Role = flagValue(exec.Args, "--role-arn", "--role")
		auth.readAWS(exec.Args, env)
	case awsIamAuthenticatorCommand:
		auth.Method = methodEKS
		auth.ClusterName = flagValue(exec.Args, "--cluster-id", "-i")
		auth.Role = flagValue(exec.Args, "--role", "-r")
		auth.readAWS(exec.Args, env)
	case gcloudCommand:
		auth.Method = methodGKE
		auth.Project = flagValue(exec.Args, "--project")
		if auth.Project == "" {
			auth.Project = env["CLOUDSDK_CORE_PROJECT"]
		}
		auth.Zone = flagValue(exec.Args, "--zone")
		auth.Region = flagValue(exec.Args, "--region")
	case azureCliCommand:
		auth.Method = methodAKS
		auth.Subscription = flagValue(exec.Args, "--subscription")
		auth.ResourceGroup = flagValue(exec.Args, "--resource-group")
	}
	return auth
}

// readAWS reads what the AWS CLI and the authenticator read alike.
func (a *ExecAuth) readAWS(args []string, env map[string]string) {
	a.Profile = firstOf(flagValue(args, "--profile"), env["AWS_PROFILE"])
	a.Region = firstOf(flagValue(args, "--region"), env["AWS_REGION"], env["AWS_DEFAULT_REGION"])
	a.ConfigFile = env["AWS_CONFIG_FILE"]
}

// flagValue is the value the arguments give the last of the named flags: "" where none has one.
func flagValue(args []string, names ...string) string {
	value := ""
	for i := 0; i < len(args); i++ {
		name, joined, hasValue := strings.Cut(args[i], "=")
		if !slices.Contains(names, name) {
			continue
		}
		switch {
		case hasValue:
			value = joined
		case i+1 < len(args):
			i++
			value = args[i]
		}
	}
	return value
}

func firstOf(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}
