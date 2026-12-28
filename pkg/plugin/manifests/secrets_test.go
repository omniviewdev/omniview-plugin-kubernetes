package manifests

import "testing"

func TestTheUseOfASecretIsToldByItsTypeAndTheNamesOfItsKeys(t *testing.T) {
	for body, want := range map[string]string{
		"stringData: {db-password: sentinel}":                                   "login",
		"type: kubernetes.io/basic-auth":                                        "login",
		"data: {app.conf: c2VudGluZWw=}":                                        "secret",
		"type: kubernetes.io/tls\ndata: {tls.key: c2VudGluZWw=}":                "other",
		"type: kubernetes.io/dockerconfigjson\ndata: {.dockerconfigjson: e30=}": "other",
	} {
		var got []string
		skipped, cut := NewDocuments().Each("apiVersion: v1\nkind: Secret\nmetadata: {name: a}\n"+body+"\n", func(e Entry) { got = append(got, e.Use) })
		if skipped != 0 || cut || len(got) != 1 || got[0] != want {
			t.Errorf("%s: use = %q, want %q", body, got, want)
		}
	}
}
