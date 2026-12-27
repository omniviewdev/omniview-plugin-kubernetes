package operate

import (
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestTheNamesThatValuesCanName(t *testing.T) {
	l := newInstallLab(t, nil)
	for path, kind := range map[string]string{"/apis/storage.k8s.io/v1/storageclasses/fast": "StorageClass", "/apis/networking.k8s.io/v1/ingressclasses/edge": "IngressClass", "/api/v1/namespaces/shop/secrets/login": "Secret", "/api/v1/namespaces/shop/secrets/sh.helm.release.v1.web.v1": "Secret", "/api/v1/namespaces/other/secrets/far": "Secret"} {
		l.put(path, func(o map[string]any) {
			o["apiVersion"], o["kind"], o["data"] = path[strings.Index(path, "/")+1:strings.LastIndex(path, "/")], kind, map[string]any{"password": "PRIVATE"}
			metadataOf(o)["name"] = path[strings.LastIndex(path, "/")+1:]
			if strings.Contains(path, "sh.helm") {
				o["type"] = "helm.sh/release.v1"
			}
		})
	}
	l.reset()
	l.on = func(_ http.ResponseWriter, r *http.Request, c call) bool {
		if accept := r.Header.Get("Accept"); c.resource == "secrets" && !strings.Contains(accept, "PartialObjectMetadata") {
			t.Error("the content of Secrets is asked for: ", accept)
		}
		return false
	}
	got, err := l.Choices(t.Context(), l.api, "shop")
	if err != nil {
		t.Fatal(err)
	}
	expect(t, got, map[string]any{"storageClasses": []any{"fast"}, "ingressClasses": []any{"edge"}, "secrets": []any{"login"}})
	l.deny = func(verb, resource, _ string) bool { return verb == "list" && resource == "secrets" }
	got, err = l.Choices(t.Context(), l.api, "shop")
	expect(t, []any{got["secrets"], len(got), err}, []any{nil, 2, nil})
}

func TestAClusterThatDoesNotAnswerHoldsNoEditorUp(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newInstallLab(t, nil)
		l.on = func(_ http.ResponseWriter, r *http.Request, c call) bool {
			if c.resource != "secrets" {
				return false
			}
			<-r.Context().Done()
			return true
		}
		before := time.Now()
		got, err := l.Choices(t.Context(), l.api, "shop")
		expect(t, []any{time.Since(before), len(got), err}, []any{choicesWithin, 2, nil})
	})
}
