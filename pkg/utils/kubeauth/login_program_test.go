package kubeauth

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// The name of a login program comes from a file, and is shown to a person.
func TestTheNameOfALoginProgramIsOneShortPlainWord(t *testing.T) {
	for command, want := range map[string]string{
		"kubelogin":                            "kubelogin",
		"/Users/somebody/bin/kubelogin":        "kubelogin",
		"../bin/kubectl-oidc_login":            "kubectl-oidc_login",
		`C:\Users\somebody\kubelogin.exe`:      "kubelogin.exe",
		"/opt/kube\u202elogin\x1b[31m\n\u200b": "kubelogin[31m",
		"/opt/" + strings.Repeat("a", 200):     strings.Repeat("a", 30) + "…",
		"/opt/":                                "The login command",
		"\u202e":                               "The login command",
	} {
		require.Equal(t, want, nameOfProgram(command), "%q", command)
	}
}
