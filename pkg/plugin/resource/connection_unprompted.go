package resource

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"

	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniviewdev/plugin-sdk/pkg/utils"
)

// Which connections share a sign-in that asks nobody (types.Connection.UnpromptedSignIn): a host starts such a
// connection by itself once another with the same value is proven good, so a value is stated only where the
// configuration proves that a start opens no browser and runs nothing that could prompt. What is not proven states
// nothing: a login program of any other kind (interactiveMode Never keeps a program from the terminal, not from a
// browser), and a client certificate or a static token, which are no sign-in at all.

const gkeAuthPlugin = "gke-gcloud-auth-plugin"

// unpromptedSignInOf is the value of the user of a context, or nothing. It reads files and runs nothing.
func unpromptedSignInOf(user *clientcmdapi.AuthInfo) string {
	if user == nil || user.Exec == nil {
		return ""
	}
	if user.Exec.Command == gkeAuthPlugin {
		return gkeSignInOf(user.Exec)
	}
	// The plugin signs for such a block itself, with the AWS SDK: no program of the block runs.
	if !kubeauth.SignsEKS(user) {
		return ""
	}
	return awsSSOSignInOf(kubeauth.Classify(user.Exec).Profile)
}

// gkeSignInOf is the sign-in of gcloud, which its plugin reads and, with no terminal, does not ask a person to renew. A block that names
// anything else of its environment or its arguments could read another, and states nothing.
func gkeSignInOf(exec *clientcmdapi.ExecConfig) string {
	switch {
	// A Google login may then run a program of its own.
	case os.Getenv("GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES") != "":
		return ""
	case len(exec.Env) != 0:
		return ""
	case len(exec.Args) == 0:
		return signInDigest("gcloud")
	case len(exec.Args) == 1 && exec.Args[0] == "--use_application_default_credentials":
		return signInDigest("gcloud-application-default")
	}
	return ""
}

// awsSSOSignInOf is the IAM Identity Center sign-in that a profile rests on: the profiles of one session use one
// token. It states nothing where a profile of the chain runs a program or asks for a code.
func awsSSOSignInOf(profile string) string {
	if profile == "" {
		return ""
	}
	files := awsProfileFiles()
	if len(files) != 2 {
		return ""
	}
	shared, err := awsconfig.LoadSharedConfigProfile(context.Background(), profile, func(o *awsconfig.LoadSharedConfigOptions) {
		o.ConfigFiles, o.CredentialsFiles = files[:1], files[1:]
	})
	if err != nil {
		return ""
	}
	// The SDK follows source_profile before it looks at what a profile says of single sign-on itself, so only the last
	// profile of the chain says whose sign-in it is, and every profile of it may run a program.
	link := &shared
	for ; link.Source != nil; link = link.Source {
		if link.CredentialProcess != "" || link.MFASerial != "" {
			return ""
		}
	}
	// What the SDK takes before single sign-on: nobody signs in for it, or it is not the sign-in the profile names.
	if link.CredentialProcess != "" || link.MFASerial != "" || link.CredentialSource != "" || link.WebIdentityTokenFile != "" ||
		link.Credentials.HasKeys() {
		return ""
	}
	if link.SSOSessionName != "" {
		return signInDigest("aws-sso-session\x00" + link.SSOSessionName)
	}
	if link.SSOStartURL != "" {
		return signInDigest("aws-sso-url\x00" + link.SSOStartURL)
	}
	return ""
}

// awsProfileFiles are the files that say how a profile signs in: the configuration, then the credentials. They are
// watched with the kubeconfigs, so that a profile changed to run a program is not still said to ask nobody.
func awsProfileFiles() []string {
	var files []string
	for _, path := range []string{
		cmp.Or(os.Getenv("AWS_CONFIG_FILE"), defaultAWSConfig),
		cmp.Or(os.Getenv("AWS_SHARED_CREDENTIALS_FILE"), "~/.aws/credentials"),
	} {
		if expanded, err := utils.ExpandTilde(path); err == nil {
			// As the watcher reports it.
			files = append(files, filepath.Clean(expanded))
		}
	}
	return files
}

func signInDigest(of string) string {
	digest := sha256.Sum256([]byte(of))
	return "sha256:" + hex.EncodeToString(digest[:])
}
