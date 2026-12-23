package kubeauth

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func TestClassifyReadsEachCommandsExecBlock(t *testing.T) {
	env := func(pairs ...string) []clientcmdapi.ExecEnvVar {
		entries := make([]clientcmdapi.ExecEnvVar, 0, len(pairs)/2)
		for i := range len(pairs) / 2 {
			entries = append(entries, clientcmdapi.ExecEnvVar{Name: pairs[2*i], Value: pairs[2*i+1]})
		}
		return entries
	}
	for name, test := range map[string]struct {
		exec *clientcmdapi.ExecConfig
		want ExecAuth
	}{
		"no exec block": {nil, ExecAuth{}},
		"aws eks get-token": {
			&clientcmdapi.ExecConfig{
				Command: "aws",
				Args:    []string{"--region", "eu-west-1", "eks", "get-token", "--cluster-name", "c1", "--role-arn=arn:aws:iam::111122223333:role/r"},
				Env:     env("AWS_PROFILE", "prod", "AWS_CONFIG_FILE", "/x/config"),
			},
			ExecAuth{Method: "eks", ClusterName: "c1", Region: "eu-west-1", Profile: "prod", Role: "arn:aws:iam::111122223333:role/r", ConfigFile: "/x/config"},
		},
		"another aws command": {
			&clientcmdapi.ExecConfig{Command: "aws", Args: []string{"sts", "get-session-token"}}, ExecAuth{Method: "aws"},
		},
		"aws-iam-authenticator": {
			&clientcmdapi.ExecConfig{
				Command: "aws-iam-authenticator", Args: []string{"token", "-i", "c1", "-r", "role-a"},
				Env: env("AWS_DEFAULT_REGION", "us-west-2", "AWS_REGION", "us-east-1"),
			},
			ExecAuth{Method: "eks", ClusterName: "c1", Role: "role-a", Region: "us-east-1"},
		},
		"a flag given twice, and one with no value": {
			&clientcmdapi.ExecConfig{Command: "aws", Args: []string{"eks", "get-token", "--profile", "a", "--profile", "b", "--cluster-name"}},
			ExecAuth{Method: "eks", Profile: "b"},
		},
		"gke-gcloud-auth-plugin": {
			&clientcmdapi.ExecConfig{Command: "gke-gcloud-auth-plugin"}, ExecAuth{Method: "gke-gcloud-auth-plugin"},
		},
		"gcloud": {
			&clientcmdapi.ExecConfig{Command: "gcloud", Args: []string{"--zone", "z1", "--region=r1"}, Env: env("CLOUDSDK_CORE_PROJECT", "p1")},
			ExecAuth{Method: "gke", Project: "p1", Zone: "z1", Region: "r1"},
		},
		"az": {
			&clientcmdapi.ExecConfig{Command: "az", Args: []string{"--subscription", "s1", "--resource-group", "g1"}},
			ExecAuth{Method: "aks", Subscription: "s1", ResourceGroup: "g1"},
		},
		"kubelogin": {
			&clientcmdapi.ExecConfig{Command: "kubelogin", Args: []string{"get-token", "--server-id", "x"}}, ExecAuth{Method: "kubelogin"},
		},
		"a Vault command": {
			&clientcmdapi.ExecConfig{Command: "vault", Args: []string{"read", "-field=token", "kubernetes/creds/r"}, Env: env("AWS_PROFILE", "prod")},
			ExecAuth{Method: "vault"},
		},
		"an unknown command": {&clientcmdapi.ExecConfig{Command: "custom-auth-tool"}, ExecAuth{Method: "custom-auth-tool"}},
	} {
		t.Run(name, func(t *testing.T) {
			assert.Equal(t, test.want, Classify(test.exec))
		})
	}
}

func FuzzClassify(f *testing.F) {
	f.Add("aws", "eks", "--profile", "AWS_REGION", "x")
	f.Add("aws-iam-authenticator", "-i", "-i=", "", "")
	f.Fuzz(func(t *testing.T, command, first, second, name, value string) {
		auth := Classify(&clientcmdapi.ExecConfig{Command: command, Args: []string{first, second}, Env: []clientcmdapi.ExecEnvVar{{Name: name, Value: value}}})
		assert.NotContains(t, auth.ClusterName, "--cluster-name=")
	})
}

// builtEKSStrategy builds the configuration of a context whose user runs the given command, and returns what the strategy signs with.
func builtEKSStrategy(t *testing.T, exec *clientcmdapi.ExecConfig) *EKSAuthStrategy {
	t.Helper()
	exec.APIVersion = "client.authentication.k8s.io/v1beta1"
	path := writeTestKubeconfig(t, &clientcmdapi.AuthInfo{Exec: exec})
	strategy := &EKSAuthStrategy{}
	_, err := strategy.BuildRestConfig(context.Background(), path, "test-context")
	require.NoError(t, err)
	return strategy
}

func TestTheExecsProfileIsTheOneSignedWith(t *testing.T) {
	for name, args := range map[string][]string{
		"as two arguments": {"--profile", "prod", "eks", "get-token", "--cluster-name", "c1"},
		"as one argument":  {"eks", "get-token", "--profile=prod", "--cluster-name=c1"},
	} {
		t.Run(name, func(t *testing.T) {
			strategy := builtEKSStrategy(t, &clientcmdapi.ExecConfig{
				Command: "aws", Args: args, Env: []clientcmdapi.ExecEnvVar{{Name: "AWS_PROFILE", Value: "other"}},
			})

			assert.Equal(t, "prod", strategy.profile, "the argument beats the environment, as in the AWS CLI")
			assert.Equal(t, "c1", strategy.clusterName)
		})
	}
}

func TestTheExecsRegionArgumentBeatsItsEnvironment(t *testing.T) {
	strategy := builtEKSStrategy(t, &clientcmdapi.ExecConfig{
		Command: "aws", Args: []string{"eks", "get-token", "--region", "eu-west-1", "--cluster-name", "c1"},
		Env: []clientcmdapi.ExecEnvVar{{Name: "AWS_DEFAULT_REGION", Value: "us-west-2"}, {Name: "AWS_REGION", Value: "us-east-1"}},
	})

	assert.Equal(t, "eu-west-1", strategy.region)
}

func TestAnExecWithNoArgumentsBuildsWithoutPanicking(t *testing.T) {
	assert.NotPanics(t, func() {
		strategy := builtEKSStrategy(t, &clientcmdapi.ExecConfig{Command: "aws"})
		assert.Empty(t, strategy.clusterName)
	})
}
