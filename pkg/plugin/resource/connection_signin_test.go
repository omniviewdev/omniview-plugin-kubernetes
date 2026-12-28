package resource

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniviewdev/plugin-sdk/pkg/link"
)

const signInRole = "arn:aws:iam::111122223333:role/deploy"

// signInsOfExec is what the connection of a context states of how it signs in, when its user runs the command: read as the list of a kubeconfig is, and admitted as the SDK admits it.
func signInsOfExec(t *testing.T, exec *clientcmdapi.ExecConfig) link.SignIns {
	t.Helper()
	config := clientcmdapi.NewConfig()
	config.Clusters["c"] = &clientcmdapi.Cluster{Server: "https://cluster.invalid"}
	exec.APIVersion = "client.authentication.k8s.io/v1beta1"
	config.AuthInfos["u"] = &clientcmdapi.AuthInfo{Exec: exec}
	config.Contexts["ctx"] = &clientcmdapi.Context{Cluster: "c", AuthInfo: "u"}
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	connections, _, err := connectionsFromKubeconfig(path)
	require.NoError(t, err)
	require.Len(t, connections, 1)
	requireListAdmitted(t, connections)
	return connections[0].SignIn
}

// getToken is the exec block that `aws eks update-kubeconfig` writes, with more arguments and environment.
func getToken(args []string, env ...string) *clientcmdapi.ExecConfig {
	exec := &clientcmdapi.ExecConfig{Command: "aws", Args: append([]string{"eks", "get-token"}, args...)}
	for i := range len(env) / 2 {
		exec.Env = append(exec.Env, clientcmdapi.ExecEnvVar{Name: env[2*i], Value: env[2*i+1]})
	}
	return exec
}

func profileSignIn(t *testing.T, file string, parameters map[string]string) link.SignIn {
	t.Helper()
	value, ok := link.ProfileValue("prod", file)
	require.True(t, ok)
	return link.SignIn{Kind: link.KindAWSProfile, Value: value, Parameters: parameters}
}

func TestAnEKSContextThatNamesAProfileStatesHowItSignsIn(t *testing.T) {
	file := filepath.Join(t.TempDir(), "aws-config")
	full := []string{"--cluster-name", "c1", "--region", "eu-west-1", "--profile", "prod"}

	assert.Equal(t, link.SignIns{profileSignIn(t, file, map[string]string{"cluster": "c1", "region": "eu-west-1"})},
		signInsOfExec(t, getToken(full, "AWS_CONFIG_FILE", file)))
	assert.Equal(t, link.SignIns{
		profileSignIn(t, file, map[string]string{"cluster": "c1", "region": "eu-west-1", "role": signInRole}),
		{Kind: link.KindAWSARN, Value: signInRole, Parameters: nil},
	}, signInsOfExec(t, getToken(append([]string{"--role-arn", signInRole}, full...), "AWS_CONFIG_FILE", file)))
}

// `aws eks update-kubeconfig --role-arn` writes `--role`.
func TestABlockWithAProfileAndRoleStatesItsRole(t *testing.T) {
	file := filepath.Join(t.TempDir(), "aws-config")

	assert.Equal(t, link.SignIns{
		profileSignIn(t, file, map[string]string{"cluster": "c1", "region": "eu-west-1", "role": signInRole}),
		{Kind: link.KindAWSARN, Value: signInRole, Parameters: nil},
	}, signInsOfExec(t, getToken([]string{"--cluster-name", "c1", "--region", "eu-west-1", "--profile", "prod", "--role", signInRole}, "AWS_CONFIG_FILE", file)))
}

func TestTheProfilesFileIsTheExecsThenTheProcesssThenTheDefault(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	args := []string{"--cluster-name", "c1", "--region", "eu-west-1", "--profile", "prod"}
	parameters := map[string]string{"cluster": "c1", "region": "eu-west-1"}
	processFile := filepath.Join(home, "of-the-process")

	t.Setenv("AWS_CONFIG_FILE", "")
	assert.Equal(t, link.SignIns{profileSignIn(t, filepath.Join(home, ".aws", "config"), parameters)}, signInsOfExec(t, getToken(args)))
	t.Setenv("AWS_CONFIG_FILE", processFile)
	assert.Equal(t, link.SignIns{profileSignIn(t, processFile, parameters)}, signInsOfExec(t, getToken(args)))
	assert.Equal(t, link.SignIns{profileSignIn(t, filepath.Join(home, "of-the-exec"), parameters)},
		signInsOfExec(t, getToken(args, "AWS_CONFIG_FILE", "~/of-the-exec")))
}

func TestAContextThatDoesNotSayEnoughStatesNoSignIn(t *testing.T) {
	t.Setenv("AWS_PROFILE", "of-the-process")
	for name, exec := range map[string]*clientcmdapi.ExecConfig{
		"no profile": getToken([]string{"--cluster-name", "c1", "--region", "eu-west-1"}),
		"no cluster": getToken([]string{"--region", "eu-west-1", "--profile", "prod"}),
		// What the block also sets could make the profile another identity than the one a host would sign in as.
		"keys of its own":           getToken([]string{"--cluster-name", "c1", "--region", "eu-west-1", "--profile", "prod"}, "AWS_ACCESS_KEY_ID", "AKIAEXAMPLE"),
		"another credentials file":  getToken([]string{"--cluster-name", "c1", "--region", "eu-west-1", "--profile", "prod"}, "AWS_SHARED_CREDENTIALS_FILE", "/work/credentials"),
		"an argument nothing reads": getToken([]string{"--cluster-name", "c1", "--region", "eu-west-1", "--profile", "prod", "--endpoint-url", "https://sts.invalid"}),
		"not an EKS command": {
			Command: "gcloud", Args: []string{"--cluster-name", "c1", "--region", "r", "--profile", "prod"},
		},
	} {
		assert.Empty(t, signInsOfExec(t, exec), name)
	}
}

// The role's own link needs no region: it says which role the profile takes.
func TestARoleIsStatedWithoutARegionToo(t *testing.T) {
	assert.Equal(t, link.SignIns{{Kind: link.KindAWSARN, Value: signInRole, Parameters: nil}},
		signInsOfExec(t, getToken([]string{"--cluster-name", "c1", "--profile", "prod", "--role-arn", signInRole})))
}

// What the SDK would refuse is left out entry by entry, because a list with one refused connection is refused whole.
func TestASignInTheSDKRefusesIsLeftOutAndTheListStillLoads(t *testing.T) {
	file := filepath.Join(t.TempDir(), "aws-config")
	args := func(profile, region, role string) []string {
		return []string{"--cluster-name", "c1", "--region", region, "--profile", profile, "--role-arn", role}
	}
	for name, test := range map[string]struct {
		args []string
		env  []string
		kept []string
	}{
		"a region of two lines":       {args("prod", "eu\nwest", signInRole), []string{"AWS_CONFIG_FILE", file}, []string{link.KindAWSARN}},
		"a role that is no ARN":       {args("prod", "eu-west-1", "deploy"), []string{"AWS_CONFIG_FILE", file}, []string{link.KindAWSProfile}},
		"a profile name too long":     {args(strings.Repeat("p", 4096), "eu-west-1", signInRole), []string{"AWS_CONFIG_FILE", file}, []string{link.KindAWSARN}},
		"a relative file of profiles": {args("prod", "eu-west-1", signInRole), []string{"AWS_CONFIG_FILE", "relative/config"}, []string{link.KindAWSARN}},
	} {
		var kinds []string
		for _, entry := range signInsOfExec(t, getToken(test.args, test.env...)) {
			kinds = append(kinds, entry.Kind)
		}
		assert.Equal(t, test.kept, kinds, name)
	}
}
