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
			ExecAuth{Method: "eks", ClusterName: "c1", Region: "eu-west-1", Profile: "prod", Role: "arn:aws:iam::111122223333:role/r", Whole: true},
		},
		"another aws command": {
			&clientcmdapi.ExecConfig{Command: "aws", Args: []string{"sts", "get-session-token"}}, ExecAuth{Method: "aws"},
		},
		"aws-iam-authenticator": {
			&clientcmdapi.ExecConfig{
				Command: "aws-iam-authenticator", Args: []string{"token", "-i", "c1", "-r", "role-a"},
				Env: env("AWS_DEFAULT_REGION", "us-west-2", "AWS_REGION", "us-east-1"),
			},
			ExecAuth{Method: "eks", ClusterName: "c1", Role: "role-a", Region: "us-east-1", Whole: true},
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

// signsItself says whether the plugin signs for a user that runs the command, or leaves the block to client-go.
func signsItself(t *testing.T, exec *clientcmdapi.ExecConfig) bool {
	t.Helper()
	exec.APIVersion = "client.authentication.k8s.io/v1beta1"
	path := writeTestKubeconfig(t, &clientcmdapi.AuthInfo{Exec: exec})
	strategy, err := DetectAuthStrategy(path, "test-context")
	require.NoError(t, err)
	switch found := strategy.(type) {
	case *EKSAuthStrategy:
		return true
	case *DefaultAuthStrategy:
		assert.True(t, found.exec, "client-go runs the block")
	default:
		t.Fatalf("unexpected strategy %T", strategy)
	}
	return false
}

// awsExec is the block of the AWS CLI with these arguments before and after `eks get-token --cluster-name c1`, and this environment.
func awsExec(before, after []string, env ...string) *clientcmdapi.ExecConfig {
	args := append(append(append([]string{}, before...), "eks", "get-token", "--cluster-name", "c1"), after...)
	return &clientcmdapi.ExecConfig{Command: "aws", Args: args, Env: execEnv(env...)}
}

func execEnv(pairs ...string) []clientcmdapi.ExecEnvVar {
	entries := make([]clientcmdapi.ExecEnvVar, 0, len(pairs)/2)
	for i := range len(pairs) / 2 {
		entries = append(entries, clientcmdapi.ExecEnvVar{Name: pairs[2*i], Value: pairs[2*i+1]})
	}
	return entries
}

func authenticatorExec(args []string, env ...string) *clientcmdapi.ExecConfig {
	return &clientcmdapi.ExecConfig{Command: "aws-iam-authenticator", Args: args, Env: execEnv(env...)}
}

// Signing with less than the whole block could sign as another identity, so anything the plugin does not read is left to client-go.
func TestABlockThePluginDoesNotWhollyReadIsLeftToClientGo(t *testing.T) {
	role := "arn:aws:iam::111122223333:role/r"
	token := []string{"token", "-i", "c1"}
	for name, exec := range map[string]*clientcmdapi.ExecConfig{
		"a config file":                  awsExec([]string{"--profile", "prod"}, nil, "AWS_CONFIG_FILE", "/work/aws/config"),
		"a shared credentials file":      awsExec([]string{"--profile", "prod"}, nil, "AWS_SHARED_CREDENTIALS_FILE", "/work/aws/credentials"),
		"static keys":                    awsExec(nil, nil, "AWS_ACCESS_KEY_ID", "AKIAEXAMPLE", "AWS_SECRET_ACCESS_KEY", "example"),
		"a role of the environment":      awsExec(nil, nil, "AWS_ROLE_ARN", role),
		"a web identity":                 awsExec(nil, nil, "AWS_WEB_IDENTITY_TOKEN_FILE", "/var/run/token"),
		"legacy regional endpoints":      awsExec(nil, nil, "AWS_STS_REGIONAL_ENDPOINTS", "legacy"),
		"another home":                   awsExec(nil, nil, "HOME", "/work"),
		"an empty profile":               awsExec(nil, nil, "AWS_PROFILE", ""),
		"an attached short flag":         awsExec(nil, []string{"-r" + role}),
		"arguments after --":             awsExec(nil, []string{"--", "--role-arn", role}),
		"a flag as a flag's value":       awsExec([]string{"--profile", "--region"}, nil),
		"a flag without its value":       awsExec(nil, []string{"--role-arn"}),
		"the cluster id":                 awsExec(nil, []string{"--cluster-id", "c2"}),
		"--role of the AWS CLI":          awsExec(nil, []string{"--role", role}),
		"an unknown flag":                awsExec([]string{"--endpoint-url", "https://sts.invalid"}, nil),
		"output client-go cannot read":   awsExec(nil, []string{"--output", "text"}),
		"an unknown word":                awsExec(nil, []string{"extra"}),
		"an authenticator's external id": authenticatorExec(append([]string{"-e", "x"}, token...)),
		"an authenticator's profile":     authenticatorExec(append([]string{"--profile", "prod"}, token...)),
	} {
		t.Run(name, func(t *testing.T) {
			assert.False(t, signsItself(t, exec))
		})
	}
}

// The blocks `aws eks update-kubeconfig` and eksctl write are still signed by the plugin.
func TestTheOrdinaryBlocksAreStillSignedByThePlugin(t *testing.T) {
	for name, exec := range map[string]*clientcmdapi.ExecConfig{
		"update-kubeconfig": {Command: "aws", Args: []string{"--region", "eu-west-1", "eks", "get-token", "--cluster-name", "c1", "--output", "json"}},
		"update-kubeconfig with a profile": {
			Command: "aws", Args: []string{"--region", "eu-west-1", "eks", "get-token", "--cluster-name", "c1", "--output", "json"},
			Env: execEnv("AWS_PROFILE", "prod"),
		},
		"an older update-kubeconfig": {Command: "aws", Args: []string{"eks", "get-token", "--cluster-name", "c1", "--region", "eu-west-1"}},
		"a role by its ARN":          awsExec(nil, []string{"--role-arn", "arn:aws:iam::111122223333:role/r"}),
		"eksctl with the AWS CLI": {
			Command: "aws", Args: []string{"eks", "get-token", "--output", "json", "--cluster-name", "c1", "--region", "eu-west-1"},
			Env: execEnv("AWS_STS_REGIONAL_ENDPOINTS", "regional"),
		},
		"eksctl with the authenticator": authenticatorExec([]string{"token", "-i", "c1"},
			"AWS_STS_REGIONAL_ENDPOINTS", "regional", "AWS_DEFAULT_REGION", "eu-west-1"),
		"the authenticator with a role": authenticatorExec([]string{"token", "--cluster-id=c1", "-r", "arn:aws:iam::111122223333:role/r", "--region", "eu-west-1"}),
	} {
		t.Run(name, func(t *testing.T) {
			assert.True(t, signsItself(t, exec))
		})
	}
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
	// It is left to client-go, which runs it.
	assert.NotPanics(t, func() {
		strategy := builtEKSStrategy(t, &clientcmdapi.ExecConfig{Command: "aws"})
		assert.Empty(t, strategy.clusterName)
	})
}
