package helmreleases

import (
	"reflect"
	"strings"
	"testing"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// A list with a gap sends a person to somebody who can close it, so the right that is missing has its own name.
func TestTheGapsOfAListNameTheStorageThatIsMissing(t *testing.T) {
	refused := func(namespace, storage string) any {
		return map[string]any{"namespace": namespace, "resource": storage, "refused": true}
	}
	for name, c := range map[string]struct {
		deny func(words string) bool
		want []any
	}{
		"nothing":        {func(string) bool { return false }, []any{}},
		"the ConfigMaps": {func(words string) bool { return strings.Contains(words, "configmaps") }, []any{refused("payments", "configmaps"), refused("shop", "configmaps")}},
		"one namespace": {
			func(words string) bool {
				return strings.Contains(words, "secrets") && strings.Contains(words, "in shop")
			}, []any{refused("shop", "secrets")},
		},
	} {
		t.Run(name, func(t *testing.T) {
			server := kubetest.InMemory(t)
			server.Put(deployed("payments", "checkout", 1))
			server.Deny = c.deny
			answer, err := runAction(t.Context(), clientOn(t, server), resource.ActionRequest{
				Action: gapsAction, TypeTarget: &resource.TypeActionTarget{Scope: resource.QueryScope{oneOf("namespace", "payments", "shop")}},
			})
			if err != nil {
				t.Fatal(err)
			}
			got, err := resource.NativeFromValue(answer)
			if err != nil {
				t.Fatal(err)
			}
			if gaps := got.(map[string]any)["gaps"]; !reflect.DeepEqual(gaps, any(c.want)) {
				t.Errorf("%v, want %v", gaps, c.want)
			}
		})
	}
}
