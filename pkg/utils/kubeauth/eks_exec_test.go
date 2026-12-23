package kubeauth

import (
	"context"
	"strings"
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
				Env:     env("AWS_PROFILE", "prod"),
			},
			ExecAuth{Method: "eks", ClusterName: "c1", Region: "eu-west-1", Profile: "prod", Role: "arn:aws:iam::111122223333:role/r", Whole: true},
		},
		"a block that names a config file": {
			&clientcmdapi.ExecConfig{
				Command: "aws", Args: []string{"eks", "get-token", "--cluster-name", "c1"}, Env: env("AWS_CONFIG_FILE", "/x/config"),
			},
			ExecAuth{Method: "eks", ClusterName: "c1", ConfigFile: "/x/config", Whole: true},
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
		args := []string{first, second}
		switch command {
		case "aws":
			args = append([]string{"eks", "get-token", "--cluster-name", "c1"}, args...)
		case "aws-iam-authenticator":
			args = append([]string{"token", "-i", "c1"}, args...)
		}
		auth := Classify(&clientcmdapi.ExecConfig{Command: command, Args: args, Env: []clientcmdapi.ExecEnvVar{{Name: name, Value: value}}})
		if !auth.Whole {
			return
		}
		assert.NotEmpty(t, auth.ClusterName)
		assert.Contains(t, []string{"AWS_PROFILE", "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_STS_REGIONAL_ENDPOINTS"}, name)
		known := awsFlags
		if command == "aws-iam-authenticator" {
			known = authenticatorFlags
		}
		for _, arg := range args {
			if flag, _, _ := strings.Cut(arg, "="); strings.HasPrefix(arg, "-") {
				assert.Contains(t, known, flag, "a whole block has no flag that nothing reads")
			}
		}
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

func TestWhatTheEnvironmentAndTheFlagsSayTogether(t *testing.T) {
	for name, test := range map[string]struct {
		exec *clientcmdapi.ExecConfig
		read func(ExecAuth) string
		want string
	}{
		"AWS_REGION over AWS_DEFAULT_REGION": {
			awsExec(nil, nil, "AWS_DEFAULT_REGION", "us-west-2", "AWS_REGION", "us-east-1"),
			func(a ExecAuth) string { return a.Region }, "us-east-1",
		},
		"the authenticator's region flag over the environment": {
			authenticatorExec([]string{"token", "-i", "c1", "--region", "eu-west-1"}, "AWS_REGION", "us-east-1"),
			func(a ExecAuth) string { return a.Region }, "eu-west-1",
		},
		"the authenticator's profile": {
			authenticatorExec([]string{"token", "-i", "c1"}, "AWS_PROFILE", "prod"), func(a ExecAuth) string { return a.Profile }, "prod",
		},
		"gcloud's project flag over the environment": {
			&clientcmdapi.ExecConfig{Command: "gcloud", Args: []string{"--project", "p1"}, Env: execEnv("CLOUDSDK_CORE_PROJECT", "p2")},
			func(a ExecAuth) string { return a.Project }, "p1",
		},
	} {
		assert.Equal(t, test.want, test.read(Classify(test.exec)), name)
	}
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
		"no cluster name":                {Command: "aws", Args: []string{"eks", "get-token", "--region", "eu-west-1"}},
		"an authenticator's config file": authenticatorExec(token, "AWS_CONFIG_FILE", "/work/aws/config"),
		"an authenticator's long id":     authenticatorExec(append([]string{"--external-id=x"}, token...)),
		"an authenticator's extra word":  authenticatorExec(append([]string{"extra"}, token...)),
		"an authenticator without -i":    authenticatorExec([]string{"token"}),
		"a program named eks":            {Command: "eks", Args: []string{"token"}},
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

// The AWS CLI writes `--role` itself (`aws eks update-kubeconfig --role-arn`) and reads it as `--role-arn`. The plugin signs such a block with the role.
func TestEitherFlagOfTheRoleIsSignedWith(t *testing.T) {
	role, other := "arn:aws:iam::111122223333:role/r", "arn:aws:iam::111122223333:role/other"
	for name, args := range map[string][]string{
		"--role":            {"--role", role},
		"--role=":           {"--role=" + role},
		"both, the last":    {"--role-arn", other, "--role", role},
		"both, in the turn": {"--role", other, "--role-arn=" + role},
	} {
		t.Run(name, func(t *testing.T) {
			strategy := builtEKSStrategy(t, awsExec(nil, args))

			assert.Equal(t, role, strategy.roleArn)
		})
	}
}

// A program that merely has the name of the method is some other program.
func TestAProgramNamedEKSIsNotEKS(t *testing.T) {
	assert.False(t, IsEKSAuth(&clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{Command: "eks", Args: []string{"token"}}}))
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
