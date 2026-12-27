package resource

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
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
