package releases

import (
	"context"
	"fmt"
	"maps"
	"math/rand/v2"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/helmtest"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/kubetest"
)

// Releases come and go in both storages, some under one name, while lists are open. Each ends on what a new read says.
func TestAViewOfBothStoragesEndsOnWhatIsStored(t *testing.T) {
	server := kubetest.Unserved(t)
	random := rand.New(rand.NewPCG(7, 7))
	put := func(name string, revision, step int) {
		secret := helmtest.Release("team", name, revision, fmt.Sprintf("s%d", step), nil)
		if random.IntN(2) == 0 {
			server.Put(secret)
			return
		}
		labels := make(map[string]any)
		for name, value := range secret.Labels {
			labels[name] = value
		}
		server.Object("/api/v1/namespaces/team/configmaps/"+secret.Name, map[string]any{
			"kind": "ConfigMap", "apiVersion": "v1", "metadata": map[string]any{"name": secret.Name, "uid": fmt.Sprint("cm-", step), "labels": labels}, "data": map[string]any{"release": string(secret.Data["release"])},
		})
	}
	for i := range 6 {
		put(fmt.Sprintf("app-%d", i), 1, 0)
	}
	config := kubetest.Local(t, http.HandlerFunc(server.ServeHTTP))
	from, err := helmtest.Connect(config)
	if err != nil {
		t.Fatal(err)
	}
	stores := Open(from, false)
	stores.pause = func(int) time.Duration { return time.Millisecond }
	stores.second.pause = stores.pause

	ctx, cancel := context.WithCancel(t.Context())
	var mu sync.Mutex
	var readers sync.WaitGroup
	views := make([]map[Key]Release, 3)
	for i, scope := range []Scope{{}, {Namespace: "team"}, {"team", []string{"app-1", "app-2"}}} {
		view, err := stores.Follow(ctx, []Scope{scope}, true)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 && view.second == nil {
			t.Fatal("the ConfigMaps are not followed")
		}
		if view.second == nil { // Nothing was there when it opened, so it promises nothing of them.
			view.Close()
			continue
		}
		have := make(map[Key]Release)
		views[i] = have
		take := func(keys []Key) {
			rows := view.Rows(keys)
			mu.Lock()
			defer mu.Unlock()
			for _, k := range keys {
				delete(have, k)
			}
			for _, row := range rows {
				have[row.key()] = row.Release
			}
		}
		take(view.Stored())
		readers.Go(func() {
			defer view.Close()
			for {
				keys, err := view.Next(ctx)
				if err != nil {
					return
				}
				take(keys)
			}
		})
	}
	for step := range 1500 {
		name, revision := fmt.Sprintf("app-%d", random.IntN(6)), 1+random.IntN(3)
		switch object := fmt.Sprintf("sh.helm.release.v1.%s.v%d", name, revision); random.IntN(4) {
		case 0:
			server.Object("/api/v1/namespaces/team/configmaps/"+object, nil)
		case 1:
			put(name, revision, step)
			server.Delete("team", object)
		default:
			put(name, revision, step)
		}
		if step == 700 {
			server.CloseWatches()
		}
		if step%10 == 0 {
			time.Sleep(time.Millisecond)
		}
	}
	// So that there is something to find: a view that opens now has to look.
	put("last", 1, 1)
	fresh := Open(from, false)
	for i, have := range views {
		if have == nil {
			continue
		}
		var got, want string
		defer func() {
			if t.Failed() {
				t.Logf("got\n%s\nwant\n%s", got, want)
			}
		}()
		eventually(t, "a view did not end on what is stored", func() bool {
			rows, missed, err := fresh.List(t.Context(), Scope{Namespace: "team"})
			if err != nil || missed != "" {
				t.Fatal(missed, err)
			}
			mu.Lock()
			defer mu.Unlock()
			got, want = "", ""
			for _, k := range slices.SortedFunc(maps.Keys(have), Key.Compare) {
				got += fmt.Sprintf("%+v\n", have[k])
			}
			for _, row := range rows {
				if i != 2 || strings.HasSuffix(row.Name, "-1") || strings.HasSuffix(row.Name, "-2") {
					want += fmt.Sprintf("%+v\n", row.Release)
				}
			}
			return got == want
		})
	}
	cancel()
	readers.Wait()
	eventually(t, "a watch is left", func() bool { return server.Watches() == 0 })
}

// A login can hold every read for longer than a list waits for the second storage. That says nothing of that storage, and
// one that does not answer beside a first one that does is still said.
func TestALoginThatTakesLongHidesNoStorage(t *testing.T) {
	for name, c := range map[string]struct {
		login  time.Duration
		silent bool
	}{
		"a long login": {20 * time.Second, false}, "a login a little shorter than the look": {lookFor - 500*time.Millisecond, false},
		"ConfigMaps that do not answer": {time.Hour, true},
	} {
		silent := c.silent
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				server := kubetest.Unserved(t)
				server.Put(helmtest.Release("team", "app", 1, "deployed", nil))
				const answers = 50 * time.Millisecond // of the API server, once there is a login
				signedIn := make(chan struct{})
				config := kubetest.Local(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if !silent || strings.Contains(r.URL.Path, "configmaps") {
						select {
						case <-signedIn:
						case <-r.Context().Done():
							return
						}
					}
					if time.Sleep(answers); strings.Contains(r.URL.Path, "configmaps") {
						time.Sleep(time.Second)
					}
					server.ServeHTTP(w, r)
				}))
				from, err := helmtest.Connect(config)
				if err != nil {
					t.Fatal(err)
				}
				time.AfterFunc(c.login, func() { close(signedIn) })
				begun := time.Now()
				view, err := Open(from, false).Follow(t.Context(), []Scope{{Namespace: "team"}}, false)
				if err != nil {
					t.Fatal(err)
				}
				defer view.Close()
				if missed := view.Missed(); (missed != "") != silent {
					t.Errorf("said of the ConfigMaps: %q", missed)
				}
				if waited := time.Since(begun); silent && waited > lookFor+answers {
					t.Errorf("the first rows waited %s", waited)
				}
			})
		})
	}
}
