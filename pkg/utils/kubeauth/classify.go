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

	// Whole says, of an EKS block, that every argument and entry of its environment is one read here, so that the fields
	// above are the whole of how it signs in. Of a block that is not whole they are a part, and the part could be another
	// identity. The plugin signs for a whole block that names no configuration file (see signsEKS).
	Whole bool
}

// The flags of each command, by the name they are read under.
var (
	awsFlags = map[string]string{
		"--cluster-name": "cluster", "--role-arn": "role", "--profile": "profile", "--region": "region", "--output": "output",
		// What `aws eks update-kubeconfig --role-arn` writes, and the CLI reads as --role-arn.
		"--role": "role",
	}
	authenticatorFlags = map[string]string{
		"--cluster-id": "cluster", "-i": "cluster", "--role": "role", "-r": "role", "--region": "region",
	}
	gcloudFlags = map[string]string{"--project": "project", "--zone": "zone", "--region": "region"}
	azureFlags  = map[string]string{"--subscription": "subscription", "--resource-group": "resourceGroup"}
)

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
		words, values, known := readArgs(exec.Args, awsFlags)
		auth.ClusterName, auth.Role = values["cluster"], values["role"]
		auth.Profile = firstOf(values["profile"], env["AWS_PROFILE"])
		auth.Region = firstOf(values["region"], env["AWS_REGION"], env["AWS_DEFAULT_REGION"])
		auth.ConfigFile = env["AWS_CONFIG_FILE"]
		// client-go reads a token only as JSON, which is also what the CLI writes when no output is named.
		auth.Whole = known && readsWhole(env) && slices.Equal(words, []string{"eks", "get-token"}) &&
			(values["output"] == "" || values["output"] == "json") && auth.ClusterName != ""
	case awsIamAuthenticatorCommand:
		auth.Method = methodEKS
		words, values, known := readArgs(exec.Args, authenticatorFlags)
		auth.ClusterName, auth.Role = values["cluster"], values["role"]
		auth.Profile = env["AWS_PROFILE"]
		auth.Region = firstOf(values["region"], env["AWS_REGION"], env["AWS_DEFAULT_REGION"])
		auth.ConfigFile = env["AWS_CONFIG_FILE"]
		auth.Whole = known && readsWhole(env) && slices.Equal(words, []string{"token"}) && auth.ClusterName != ""
	case gcloudCommand:
		auth.Method = methodGKE
		_, values, _ := readArgs(exec.Args, gcloudFlags)
		auth.Project = firstOf(values["project"], env["CLOUDSDK_CORE_PROJECT"])
		auth.Zone, auth.Region = values["zone"], values["region"]
	case azureCliCommand:
		auth.Method = methodAKS
		_, values, _ := readArgs(exec.Args, azureFlags)
		auth.Subscription, auth.ResourceGroup = values["subscription"], values["resourceGroup"]
	}
	return auth
}

// readsWhole says whether every entry of the environment of an AWS block is one that signing honours. An empty value is
// not: the command would read it as unset, where this process's own value would stand.
func readsWhole(env map[string]string) bool {
	for name, value := range env {
		switch name {
		case "AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_CONFIG_FILE":
			if value == "" {
				return false
			}
		case "AWS_STS_REGIONAL_ENDPOINTS":
			// What eksctl writes. The token is signed for the region's endpoint.
			if value != "regional" {
				return false
			}
		default:
			return false
		}
	}
	return true
}

// readArgs reads the arguments: the words that are no flag, in order, and the last value of each flag of known, under the
// name known gives it. whole is false when a flag is not of known, or has no value: a value is never another flag.
func readArgs(args []string, known map[string]string) (words []string, values map[string]string, whole bool) {
	values, whole = make(map[string]string, len(known)), true
	for i := 0; i < len(args); i++ {
		if !strings.HasPrefix(args[i], "-") {
			words = append(words, args[i])
			continue
		}
		flag, value, joined := strings.Cut(args[i], "=")
		name, isKnown := known[flag]
		if isKnown && !joined && i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
			i++
			value = args[i]
		}
		if !isKnown || value == "" {
			whole = false
			continue
		}
		values[name] = value
	}
	return words, values, whole
}

func firstOf(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}
