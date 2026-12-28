package releases

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"strings"
	"testing"
	"time"

	v1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

func encoded(data string, compressed bool) []byte {
	var b bytes.Buffer
	encoder := base64.NewEncoder(base64.StdEncoding, &b)
	if compressed {
		w := gzip.NewWriter(encoder)
		_, _ = w.Write([]byte(data))
		_ = w.Close()
	} else {
		_, _ = encoder.Write([]byte(data))
	}
	_ = encoder.Close()
	return b.Bytes()
}

func fixture(ns string, revision int, status string) v1.Secret {
	data := fmt.Sprintf(`{"name":"checkout","namespace":%q,"version":%d,"info":{"status":%q,"last_deployed":"2026-12-16T18:00:00-06:00","notes":"private notes","description":"Upgrade complete"},"manifest":"private manifest","config":{"foo":"private values"},"chart":{"metadata":{"name":"edge-2","version":"1.0.0-beta.2","appVersion":"0.9"}}}`, ns, revision, status)
	return v1.Secret{ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: fmt.Sprintf("sh.helm.release.v1.checkout.v%d", revision), Labels: map[string]string{"name": "checkout", "owner": "helm", "status": status, "version": fmt.Sprint(revision)}}, Type: storageType, Data: map[string][]byte{"release": encoded(data, revision > 1)}}
}

func requests(t *testing.T, server *kubetest.Server, want map[string]int) {
	t.Helper()
	if got, _ := server.Requests(); !maps.Equal(got, want) {
		t.Fatalf("requests: %v, want %v", got, want)
	}
}

func TestOnlyTheNewestRevisionIsDecodedAndOnlyOnce(t *testing.T) {
	reader, server := serving(t, fixture("payments", 9, "deployed"), fixture("payments", 10, "failed"), fixture("payments", 1, "superseded"), fixture("alpha", 1, "deployed"))
	got, err := reader.List(t.Context(), Scope{})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0].Namespace != "alpha" || got[0].Status != "deployed" || got[1].Release != (Release{Name: "checkout", Namespace: "payments", Revision: 10, Status: "failed", Chart: "edge-2", ChartVersion: "1.0.0-beta.2", AppVersion: "0.9", Updated: "2026-12-17T00:00:00Z", Description: "Upgrade complete", Payload: PayloadRead, Storage: "secret"}) {
		t.Fatalf("unexpected projections: %+v", got)
	}
	requests(t, server, map[string]int{"list secrets metadata": 1, "list secrets in payments": 1, "list secrets in alpha": 1})
	raw, _ := json.Marshal(got[1].Object())
	if bytes.Contains(raw, []byte("private")) || !bytes.Contains(raw, []byte(`"namespace":"payments"`)) {
		t.Error("incorrect public projection")
	}
	if _, err := reader.List(t.Context(), Scope{}); err != nil {
		t.Fatal(err)
	}
	requests(t, server, map[string]int{"list secrets metadata": 1})
	// An older revision that changes is not the newest state of the release.
	server.Put(fixture("payments", 9, "superseded"), fixture("alpha", 1, "failed"))
	if got, err = reader.List(t.Context(), Scope{}); err != nil || got[0].Status != "failed" {
		t.Fatalf("%+v %v", got, err)
	}
	requests(t, server, map[string]int{"list secrets metadata": 1, "list secrets in alpha": 1})
	server.Delete("payments", "sh.helm.release.v1.checkout.v10")
	if got, err = reader.List(t.Context(), Scope{Namespace: "payments"}); err != nil || got[0].Revision != 9 {
		t.Fatalf("%+v %v", got, err)
	}
}

func TestUnreadableLatestKeepsItsRowWithTheReason(t *testing.T) {
	mislabeled := fixture("payments", 2, "deployed")
	mislabeled.Labels["version"] = "3"
	for problem, bad := range map[string]v1.Secret{
		problemDamaged: func() v1.Secret { s := fixture("payments", 2, ""); s.Data["release"] = []byte("bad"); return s }(),
		problemIdentity: func() v1.Secret {
			s := fixture("payments", 2, "")
			s.Data = fixture("payments", 3, "deployed").Data
			return s
		}(),
		problemTooLarge: func() v1.Secret {
			s := fixture("payments", 2, "")
			s.Data["release"] = encoded(strings.Repeat(" ", maxExpanded+1), true)
			return s
		}(),
		problemLabels: mislabeled,
	} {
		reader, _ := serving(t, bad, fixture("payments", 1, "deployed"), fixture("alpha", 1, "deployed"))
		rows, err := reader.List(t.Context(), Scope{})
		if err != nil || len(rows) != 2 || rows[0].Status != "deployed" || rows[1].Status != "unreadable" || rows[1].Revision != 2 || rows[1].Chart != "" || rows[1].Problem != problem {
			t.Errorf("%s: %+v %v", problem, rows, err)
		}
	}
}

func TestOtherSecretsAreNotReleases(t *testing.T) {
	foreign := fixture("payments", 3, "deployed")
	foreign.Name = "my-own-secret"
	padded := fixture("payments", 4, "deployed")
	padded.Name = "sh.helm.release.v1.checkout.v04"
	typed := fixture("payments", 5, "deployed")
	typed.Type = "Opaque"
	got, err := serve(t, foreign, padded, typed, fixture("payments", 1, "deployed")).List(t.Context(), Scope{})
	if err != nil || len(got) != 1 || got[0].Revision != 1 {
		t.Fatalf("%+v %v", got, err)
	}
}

func TestNarrowReadsDoNotWidenOrLeakErrors(t *testing.T) {
	reader, server := serving(t, fixture("payments", 1, "deployed"), helmtest.Release("payments", "other", 1, "deployed", nil))
	if _, err := reader.Get(t.Context(), "", "checkout"); err == nil {
		t.Fatal("accepted empty namespace")
	}
	if _, err := reader.Get(t.Context(), "payments", "absent"); !apierrors.IsNotFound(err) {
		t.Fatalf("missing: %v", err)
	}
	rows, err := reader.List(t.Context(), Scope{"payments", []string{"checkout", "gone"}})
	if err != nil || len(rows) != 1 || rows[0].Name != "checkout" {
		t.Fatalf("%+v %v", rows, err)
	}
	requests(t, server, map[string]int{"list secrets in payments metadata": 2, "list secrets in payments": 1})
	server.Deny = func(string) bool { return true }
	if _, err := reader.List(t.Context(), Scope{Namespace: "payments"}); !apierrors.IsForbidden(err) || strings.Contains(err.Error(), "private") {
		t.Fatalf("denial: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := reader.List(ctx, Scope{Namespace: "payments"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel: %v", err)
	}
}

// Helm finds a revision by its labels. One that carries the name of another release is none of this one, in a list as in a single read.
func TestAListAndASingleReadAgreeOnARenamedLabel(t *testing.T) {
	renamed := fixture("payments", 2, "deployed")
	renamed.Labels["name"] = "changed"
	reader := serve(t, fixture("payments", 1, "superseded"), renamed)
	rows, err := reader.List(t.Context(), Scope{})
	if err != nil || len(rows) != 1 {
		t.Fatalf("%+v %v", rows, err)
	}
	if got, err := reader.Get(t.Context(), "payments", "checkout"); err != nil || got != rows[0] || got.Revision != 1 {
		t.Errorf("list: %+v, single: %+v %v", rows[0], got, err)
	}
}

func TestNoFieldOfARecordIsLong(t *testing.T) {
	long := strings.Repeat("a", 1<<20)
	rows, err := serve(t, stored(t, 1, map[string]any{
		"info": map[string]any{"status": long, "description": long}, "chart": map[string]any{"metadata": map[string]any{"name": long, "version": long, "appVersion": long}},
	})).List(t.Context(), Scope{})
	if err != nil {
		t.Fatal(err)
	}
	if raw, _ := json.Marshal(rows[0].Object()); len(raw) > 4096 {
		t.Errorf("a row of %d bytes", len(raw))
	}
}

func followed(t *testing.T, reader *Reader, scopes ...Scope) *Watch {
	t.Helper()
	w, err := reader.Follow(t.Context(), scopes, true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(w.Close)
	return w
}

func next(t *testing.T, w *Watch) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	var keys []Key
	for len(keys) == 0 { // A change of Stale comes without keys.
		var err error
		if keys, err = w.Next(ctx); err != nil {
			t.Fatal(err)
		}
	}
	rows := w.Rows(keys)
	var out []string
	for _, k := range keys {
		word := k.Namespace + "/" + k.Name + " gone"
		for _, row := range rows {
			if row.Namespace == k.Namespace && row.Name == k.Name {
				word = fmt.Sprintf("%s/%s %d %s", k.Namespace, k.Name, row.Revision, row.Status)
			}
		}
		out = append(out, word)
	}
	return strings.Join(out, ", ")
}

// The source is that of the record which holds the revision, and says nothing until that is deployed.
func TestAReleaseHasTheSourceOfItsDeployedRecord(t *testing.T) {
	server := kubetest.InMemory(t)
	from := connected(t, server.Config)
	from.Origins = func(revision int, uid string) host.Home {
		return map[string]host.Home{"2 uid-2": {ID: "repo:mine", Mark: "m"}, "3 uid-3": {ID: "repo:other", Mark: "n"}}[fmt.Sprint(revision, " ", uid)]
	}
	put := func(revision int, status string) { server.Put(fixture("shop", revision, status)) }
	origin := func() string {
		rows, err := New(from, inSecrets).List(t.Context(), Scope{})
		if err != nil || len(rows) != 1 {
			t.Fatal(rows, err)
		}
		detail, err := New(from, inSecrets).Describe(t.Context(), "shop", "checkout")
		if err != nil || detail.From != rows[0].From || detail.History[0].From != rows[0].From {
			t.Fatalf("the list says %v, and the page %v (%v)", rows[0].From, detail.From, err)
		}
		return rows[0].From.ID
	}
	put(2, "deployed")
	if got := origin(); got != "repo:mine" {
		t.Fatal(got)
	}
	put(3, "failed") // An upgrade from another source that did not work.
	if got := origin(); got != "" {
		t.Fatal(got)
	}
	server.Delete("shop", "sh.helm.release.v1.checkout.v3")
	server.Delete("shop", "sh.helm.release.v1.checkout.v2")
	put(2, "deployed") // The release was removed and made anew, or it is of another cluster.
	if got := origin(); got != "" {
		t.Fatal(got)
	}
}
