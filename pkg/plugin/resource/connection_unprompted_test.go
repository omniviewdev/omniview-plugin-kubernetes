package resource

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const unpromptedProfiles = `
[profile work]
sso_session = corp
sso_account_id = 111122223333
sso_role_name = Dev
[profile other]
sso_session = corp
sso_account_id = 444455556666
sso_role_name = Dev
[sso-session corp]
sso_start_url = https://corp.awsapps.com/start
sso_region = us-east-1
[profile legacy]
sso_start_url = https://legacy.awsapps.com/start
sso_region = us-east-1
sso_account_id = 111122223333
sso_role_name = Dev
[profile chained]
role_arn = arn:aws:iam::111122223333:role/ops
source_profile = work
[profile program]
credential_process = aws-vault exec work --json
[profile overprogram]
role_arn = arn:aws:iam::111122223333:role/ops
source_profile = program
[profile owningprogram]
role_arn = arn:aws:iam::111122223333:role/ops
source_profile = program
sso_session = corp
[profile owningother]
role_arn = arn:aws:iam::111122223333:role/ops
source_profile = work
sso_session = elsewhere
[sso-session elsewhere]
sso_start_url = https://elsewhere.awsapps.com/start
sso_region = us-east-1
[profile coded]
role_arn = arn:aws:iam::111122223333:role/ops
source_profile = work
mfa_serial = arn:aws:iam::111122223333:mfa/dev
[profile keys]
aws_access_key_id = AKIAEXAMPLE
aws_secret_access_key = secret
`

func eksUser(profile string, more ...string) *clientcmdapi.AuthInfo {
	args := append([]string{"eks", "get-token", "--cluster-name", "c", "--region", "us-east-1", "--profile", profile}, more...)
	return &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{Command: "aws", Args: args}}
}

func TestASignInIsStatedOnlyWhereNoStartCanAsk(t *testing.T) {
	file := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(file, []byte(unpromptedProfiles), 0o600))
	t.Setenv("AWS_CONFIG_FILE", file)
	t.Setenv("AWS_SHARED_CREDENTIALS_FILE", filepath.Join(filepath.Dir(file), "credentials"))

	work := unpromptedSignInOf(eksUser("work"))
	assert.NotEmpty(t, work)
	assert.NotContains(t, work, "corp")
	assert.Equal(t, work, unpromptedSignInOf(eksUser("other")), "one session is one sign-in")
	assert.Equal(t, work, unpromptedSignInOf(eksUser("chained")))
	legacy := unpromptedSignInOf(eksUser("legacy"))
	assert.NotEmpty(t, legacy)
	assert.NotEqual(t, work, legacy)
	assert.Equal(t, work, unpromptedSignInOf(eksUser("owningother")), "the source signs in, not the profile's own session")
	for _, profile := range []string{"program", "overprogram", "owningprogram", "coded", "keys", "missing"} {
		assert.Empty(t, unpromptedSignInOf(eksUser(profile)), profile)
	}
	assert.Empty(t, unpromptedSignInOf(eksUser("work", "--unknown", "x")), "the CLI itself would run")

	gke := func(command string, args ...string) string {
		return unpromptedSignInOf(&clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{Command: command, Args: args}})
	}
	assert.NotEmpty(t, gke("gke-gcloud-auth-plugin"))
	assert.NotEqual(t, gke("gke-gcloud-auth-plugin"), gke("gke-gcloud-auth-plugin", "--use_application_default_credentials"))
	assert.Empty(t, gke("gke-gcloud-auth-plugin", "--something"))
	assert.Empty(t, gke("/tmp/gke-gcloud-auth-plugin"))
	assert.Empty(t, unpromptedSignInOf(&clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{Command: "kubelogin", InteractiveMode: clientcmdapi.NeverExecInteractiveMode}}))
	t.Setenv("GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES", "1")
	assert.Empty(t, gke("gke-gcloud-auth-plugin"))
	assert.Empty(t, unpromptedSignInOf(&clientcmdapi.AuthInfo{Token: "static"}))
	assert.Empty(t, unpromptedSignInOf(&clientcmdapi.AuthInfo{ClientCertificate: "/c"}))
}

// A profile that is changed to run a program while the app is open is listed anew, without its old word.
func TestAChangedAWSProfileIsReadAgain(t *testing.T) {
	// The name in the variable, and the file that is then written.
	for name, files := range map[string]func(t *testing.T, awsDir string) (named, written string){
		"a path that is not in its clean form": func(_ *testing.T, awsDir string) (string, string) {
			return awsDir + string(filepath.Separator) + string(filepath.Separator) + "config", filepath.Join(awsDir, "config")
		},
		"a link to another file of its folder": func(t *testing.T, awsDir string) (string, string) {
			named, written := filepath.Join(awsDir, "config"), filepath.Join(awsDir, "config.work")
			require.NoError(t, os.WriteFile(written, nil, 0o600))
			require.NoError(t, os.Symlink(written, named))
			return named, written
		},
	} {
		t.Run(name, func(t *testing.T) { changedProfileIsReadAgain(t, files) })
	}
}

func changedProfileIsReadAgain(t *testing.T, files func(t *testing.T, awsDir string) (named, written string)) {
	dir := t.TempDir()
	awsDir := filepath.Join(dir, "aws")
	require.NoError(t, os.MkdirAll(awsDir, 0o700))
	named, profiles := files(t, awsDir)
	require.NoError(t, os.WriteFile(profiles, []byte(unpromptedProfiles), 0o600))
	t.Setenv("AWS_CONFIG_FILE", named)
	t.Setenv("AWS_SHARED_CREDENTIALS_FILE", filepath.Join(awsDir, "credentials"))
	kubeconfig := filepath.Join(dir, "kube", "config")
	require.NoError(t, clientcmd.WriteToFile(clientcmdapi.Config{
		Clusters:  map[string]*clientcmdapi.Cluster{"c": {Server: "https://127.0.0.1:1"}},
		AuthInfos: map[string]*clientcmdapi.AuthInfo{"u": eksUser("work")},
		Contexts:  map[string]*clientcmdapi.Context{"x": {Cluster: "c", AuthInfo: "u"}},
	}, kubeconfig))

	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	provider := &kubeConnectionProvider{logger: zap.S()}
	updates, err := provider.WatchConnections(connectionTestSession(ctx, kubeconfig))
	require.NoError(t, err)
	said := func() string {
		select {
		case connections := <-updates:
			require.Len(t, connections, 1)
			return connections[0].UnpromptedSignIn
		case <-ctx.Done():
			t.Fatal("the connections were not listed again")
			return ""
		}
	}
	require.NotEmpty(t, said())

	require.NoError(t, os.WriteFile(profiles, []byte("[profile work]\ncredential_process = aws-vault exec work --json\n"), 0o600))
	require.Empty(t, said())
}

// No ~/.aws when the app starts: the profiles that are made there later are read without a restart.
func TestAWSProfilesMadeLaterAreRead(t *testing.T) {
	dir := t.TempDir()
	profiles := filepath.Join(dir, "aws", "config")
	t.Setenv("AWS_CONFIG_FILE", profiles)
	t.Setenv("AWS_SHARED_CREDENTIALS_FILE", filepath.Join(dir, "aws", "credentials"))
	kubeconfig := filepath.Join(dir, "kube", "config")
	require.NoError(t, clientcmd.WriteToFile(clientcmdapi.Config{
		Clusters:  map[string]*clientcmdapi.Cluster{"c": {Server: "https://127.0.0.1:1"}},
		AuthInfos: map[string]*clientcmdapi.AuthInfo{"u": eksUser("work")},
		Contexts:  map[string]*clientcmdapi.Context{"x": {Cluster: "c", AuthInfo: "u"}},
	}, kubeconfig))

	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	provider := &kubeConnectionProvider{logger: zap.S(), profileLook: 20 * time.Millisecond}
	updates, err := provider.WatchConnections(connectionTestSession(ctx, kubeconfig))
	require.NoError(t, err)
	said := func() string {
		select {
		case connections := <-updates:
			require.Len(t, connections, 1)
			return connections[0].UnpromptedSignIn
		case <-ctx.Done():
			t.Fatal("the connections were not listed again")
			return ""
		}
	}
	require.Empty(t, said())

	require.NoError(t, os.MkdirAll(filepath.Dir(profiles), 0o700))
	require.NoError(t, os.WriteFile(profiles, []byte(unpromptedProfiles), 0o600))
	// A list may be of the directory alone, before the profile stands in it.
	for said() == "" {
	}
}

// A profile file may stand in a folder that others write all the time: that holds back no list of a changed kubeconfig.
func TestABusyFolderOfTheAWSProfilesHoldsNothingBack(t *testing.T) {
	dir := t.TempDir()
	busy := filepath.Join(dir, "busy")
	require.NoError(t, os.MkdirAll(busy, 0o700))
	t.Setenv("AWS_CONFIG_FILE", filepath.Join(busy, "config"))
	t.Setenv("AWS_SHARED_CREDENTIALS_FILE", filepath.Join(busy, "credentials"))
	kubeconfig := filepath.Join(dir, "kube", "config")
	config := clientcmdapi.Config{
		Clusters:  map[string]*clientcmdapi.Cluster{"c": {Server: "https://127.0.0.1:1"}},
		AuthInfos: map[string]*clientcmdapi.AuthInfo{"u": eksUser("work")},
		Contexts:  map[string]*clientcmdapi.Context{"x": {Cluster: "c", AuthInfo: "u"}},
	}
	require.NoError(t, clientcmd.WriteToFile(config, kubeconfig))

	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	provider := &kubeConnectionProvider{logger: zap.S()}
	updates, err := provider.WatchConnections(connectionTestSession(ctx, kubeconfig))
	require.NoError(t, err)
	<-updates

	written := make(chan struct{})
	defer func() { <-written }()
	defer cancel()
	go func() {
		defer close(written)
		for ctx.Err() == nil {
			assert.NoError(t, os.WriteFile(filepath.Join(busy, "other"), []byte(time.Now().String()), 0o600))
			time.Sleep(20 * time.Millisecond)
		}
	}()
	config.Contexts["y"] = &clientcmdapi.Context{Cluster: "c", AuthInfo: "u"}
	require.NoError(t, clientcmd.WriteToFile(config, kubeconfig))
	for {
		select {
		case connections := <-updates:
			if len(connections) == 2 {
				return
			}
		case <-ctx.Done():
			t.Fatal("the changed kubeconfig was not listed")
		}
	}
}
