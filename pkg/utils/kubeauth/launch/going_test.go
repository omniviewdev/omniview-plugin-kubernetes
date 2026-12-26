package launch

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWhatOfALoginIsEnded(t *testing.T) {
	const program = 10
	at := func(pid, parent int, command ...string) process {
		return process{pid: pid, parent: parent, group: program, command: command}
	}
	for name, c := range map[string]struct {
		all  []process
		want []int
	}{
		"a program alone":               {[]process{at(10, 1, "/opt/kubelogin", "get-token"), at(11, 1, "/opt/other")}, []int{10}},
		"what a program started":        {[]process{at(10, 1, "/opt/kubelogin", "get-token"), at(11, 10, "helper")}, []int{10}},
		"what a script runs":            {[]process{at(10, 1, "/bin/sh", "/opt/login"), at(11, 10, "sh", "-c", "aws"), at(12, 11, "/usr/bin/aws", "sso"), at(13, 12, "x")}, []int{10, 11, 12}},
		"the plugin of kubectl":         {[]process{at(10, 1, `C:\bin\kubectl.exe`), at(11, 10, "kubectl-oidc_login.exe"), at(12, 11, "chrome.exe")}, []int{10, 11}},
		"an opener of a script":         {[]process{at(10, 1, "/bin/sh", "/opt/login"), at(11, 10, "/bin/sh", "/usr/bin/xdg-open", "https://x"), at(12, 11, "/usr/lib/firefox/firefox")}, []int{10}},
		"a browser of a script":         {[]process{at(10, 1, "/bin/bash", "/opt/login"), at(11, 10, "/opt/google/chrome/chrome"), at(12, 10, "/usr/lib/chromium/chromium"), at(13, 10, "/usr/bin/aws")}, []int{10, 13}},
		"one with a group of its own":   {[]process{at(10, 1, "bash", "/opt/login"), {pid: 11, parent: 10, group: 11, command: []string{"agent"}}}, []int{10}},
		"one that outlived its parent":  {[]process{at(10, 1, "bash", "/opt/login"), at(11, 1, "sleep")}, []int{10}},
		"one that the system lists not": {nil, []int{10}},
		"one without a command":         {[]process{at(10, 1), at(11, 10, "sleep")}, []int{10}},
	} {
		t.Run(name, func(t *testing.T) { require.Equal(t, c.want, going(c.all, program)) })
	}
}

func TestTheSystemListsThisProcess(t *testing.T) {
	require.Contains(t, going(processes(), 1), 1)
	require.NotEmpty(t, processes())
}
