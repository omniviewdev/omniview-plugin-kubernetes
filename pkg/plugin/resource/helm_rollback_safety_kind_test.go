package resource

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/connid"
	"github.com/omniview/kubernetes/pkg/plugin/helm"
)

// way is a proxy to the API server at which a test decides about each write.
type way struct {
	// before is asked before a write goes on, and lose after it was served.
	before func(method, path string)
	lose   func(method, path string) bool
	// read is told of each answer that was read, and answered a write itself when it says so.
	read func(path string)
	// asked is told of every dry run and every question about a permission.
	asked    func(method, path string)
	answered func(out http.ResponseWriter, method, path string) bool
	// deaf has no Secret be read.
	deaf atomic.Bool
	// silent has nothing be answered at all.
	silent atomic.Bool
}

func (l *rollbackLab) by(w *way) {
	raw, err := clientcmd.LoadFromFile(l.config)
	require.NoError(l.t, err)
	config, err := clientcmd.NewDefaultClientConfig(*raw, &clientcmd.ConfigOverrides{}).ClientConfig()
	require.NoError(l.t, err)
	transport, err := rest.TransportFor(config)
	require.NoError(l.t, err)
	to, err := url.Parse(config.Host)
	require.NoError(l.t, err)
	proxy := httputil.NewSingleHostReverseProxy(to)
	proxy.Transport, proxy.FlushInterval = transport, -1
	server := httptest.NewServer(http.HandlerFunc(func(out http.ResponseWriter, r *http.Request) {
		if w.silent.Load() {
			_, _ = io.Copy(io.Discard, r.Body) // The server only notices that a client is gone once the body is read.
			<-r.Context().Done()
			panic(http.ErrAbortHandler)
		}
		if w.deaf.Load() && strings.Contains(r.URL.Path, "/secrets") {
			panic(http.ErrAbortHandler)
		}
		if r.Method == http.MethodGet || r.URL.Query().Get("dryRun") != "" {
			if w.asked != nil && r.Method != http.MethodGet {
				w.asked(r.Method, r.URL.Path)
			}
			proxy.ServeHTTP(out, r)
			if w.read != nil && r.Method == http.MethodGet {
				w.read(r.URL.Path)
			}
			return
		}
		if w.before != nil {
			w.before(r.Method, r.URL.Path)
		}
		if w.answered != nil && w.answered(out, r.Method, r.URL.Path) {
			return
		}
		recorder := httptest.NewRecorder()
		proxy.ServeHTTP(recorder, r)
		if w.lose != nil && w.lose(r.Method, r.URL.Path) {
			panic(http.ErrAbortHandler)
		}
		for name, values := range recorder.Header() {
			out.Header()[name] = values
		}
		out.WriteHeader(recorder.Code)
		_, _ = out.Write(recorder.Body.Bytes())
	}))
	l.t.Cleanup(func() { server.CloseClientConnections(); server.Close() })
	at := clientcmdapi.NewConfig()
	at.Clusters["c"], at.AuthInfos["u"] = &clientcmdapi.Cluster{Server: server.URL}, &clientcmdapi.AuthInfo{}
	at.Contexts["by"], at.CurrentContext = &clientcmdapi.Context{Cluster: "c", AuthInfo: "u"}, "by"
	file := filepath.Join(l.dir, "by")
	require.NoError(l.t, clientcmd.WriteToFile(*at, file))
	l.helmFixture = l.connect(file)
}

// first answers true for the first write of a kind.
func first(method, end string) func(string, string) bool {
	var did atomic.Bool
	return func(m, path string) bool {
		return m == method && strings.HasSuffix(path, end) && did.CompareAndSwap(false, true)
	}
}

func TestKindRollbackLeavesWhatBecameAnothers(t *testing.T) {
	t.Run("while a hook runs", func(t *testing.T) {
		l := newRollbackLab(t, "taken")
		l.two("helm", "hook=sleep 5")
		run := l.follow()
		done := l.start(l.plan(1, nil))
		l.until("the hook runs", func() bool { return run()["phase"] == "before" })
		l.in("annotate", "configmap", "web-new", "--overwrite", "meta.helm.sh/release-name=other")
		require.Error(t, <-done)
		l.ends(run, "failed", "objectTaken")
		require.NotEmpty(t, l.in("get", "configmap", "web-new", "--ignore-not-found", "-o", "name"))
	})
	clients := map[string]string{"client": "helm"}
	if four := os.Getenv("HELM_ROLLBACK_HELM4"); four != "" {
		clients["server"] = four
	}
	// The API server itself refuses the write: the object changes after the last look at it.
	for apply, client := range clients {
		t.Run("in the last moment, applied on the "+apply, func(t *testing.T) {
			l := newRollbackLab(t, "moment-"+apply)
			l.two(client)
			w := &way{}
			l.by(w)
			run := l.follow()
			plan := l.plan(1, nil)
			require.Equal(t, apply, plan["apply"])
			at := first(http.MethodPatch, "/configmaps/web-config")
			w.before = func(method, path string) {
				if at(method, path) {
					l.in("annotate", "configmap", "web-config", "--overwrite", "meta.helm.sh/release-name=other")
				}
			}
			require.Error(t, <-l.start(plan))
			l.ends(run, "failed", "objectTaken")
			require.Equal(t, "blue", l.color())
		})
	}
	t.Run("a deletion in the last moment", func(t *testing.T) {
		l := newRollbackLab(t, "moment-delete")
		l.two("helm")
		w := &way{}
		l.by(w)
		run := l.follow()
		plan := l.plan(1, nil)
		at := first(http.MethodDelete, "/configmaps/web-new")
		w.before = func(method, path string) {
			if at(method, path) {
				l.in("label", "configmap", "web-new", "kustomize.toolkit.fluxcd.io/name=apps")
			}
		}
		require.Error(t, <-l.start(plan))
		l.ends(run, "failed", "objectTaken")
		require.NotEmpty(t, l.in("get", "configmap", "web-new", "--ignore-not-found", "-o", "name"))
	})
	for apply, client := range clients {
		t.Run("a change that takes nothing, applied on the "+apply, func(t *testing.T) {
			l := newRollbackLab(t, "noise-"+apply)
			l.two(client)
			w := &way{}
			l.by(w)
			run := l.follow()
			plan := l.plan(1, nil)
			one, two := first(http.MethodPatch, "/configmaps/web-config"), first(http.MethodDelete, "/configmaps/web-new")
			w.before = func(method, path string) {
				if one(method, path) {
					l.in("annotate", "configmap", "web-config", "seen=yes")
				}
				if two(method, path) {
					l.in("annotate", "configmap", "web-new", "seen=yes")
				}
			}
			require.NoError(t, <-l.start(plan))
			l.ends(run, "succeeded", "deployed")
			require.Equal(t, "red", l.color())
			require.Empty(t, l.in("get", "configmap", "web-new", "--ignore-not-found", "-o", "name"))
		})
	}
	t.Run("the object of a hook", func(t *testing.T) {
		l := newRollbackLab(t, "hook-object")
		l.two("helm", "hook=exit 0")
		plan := l.plan(1, nil)
		l.in("delete", "job", "web-hook", "--ignore-not-found")
		l.in("create", "job", "web-hook", "--image=registry.k8s.io/pause:3.10")
		l.in("annotate", "job", "web-hook", "meta.helm.sh/release-name=other", "meta.helm.sh/release-namespace="+l.namespace)
		uid := l.in("get", "job", "web-hook", "-o", "jsonpath={.metadata.uid}")
		require.Equal(t, "CONFLICT", resourcev2.ErrorCode(<-l.start(plan)))
		require.Equal(t, uid, l.in("get", "job", "web-hook", "-o", "jsonpath={.metadata.uid}"))
		require.Equal(t, "superseded deployed", l.history())
	})
}

func TestKindRollbackOfAReleaseThatGoes(t *testing.T) {
	l := newRollbackLab(t, "uninstalled")
	l.two("helm", "hook=sleep 5")
	run := l.follow()
	done := l.start(l.plan(1, nil))
	l.until("the hook runs", func() bool { return run()["phase"] == "before" })
	l.client("helm", "uninstall", "web")
	left := l.in("get", "deployment,configmap", "-l", "app.kubernetes.io/managed-by=Helm", "-o", "name")
	require.Error(t, <-done)
	last := l.ends(run, "stopped", "takenOver")
	require.Nil(t, last["record"])
	require.Equal(t, left, l.in("get", "deployment,configmap", "-l", "app.kubernetes.io/managed-by=Helm", "-o", "name"), "something was made for a release that is gone")
	list, err := l.command("helm", "-n", l.namespace, "list", "-a", "-q")
	require.NoError(t, err)
	require.Empty(t, strings.TrimSpace(list))
}

func TestKindRollbackLosesAnswers(t *testing.T) {
	for name, c := range map[string]struct{ method, end string }{"of the new record": {http.MethodPost, "/secrets"}, "of the last record": {http.MethodPut, "web.v3"}} {
		t.Run(name, func(t *testing.T) {
			l := newRollbackLab(t, "lost-"+strings.ToLower(c.method))
			l.two("helm")
			w := &way{}
			l.by(w)
			run := l.follow()
			plan := l.plan(1, nil)
			w.lose = first(c.method, c.end)
			require.NoError(t, <-l.start(plan))
			l.ends(run, "succeeded", "deployed")
			require.Equal(t, "superseded superseded deployed", l.history())
			l.upgrade("helm", "color=green")
		})
	}
	t.Run("and nobody can read the record", func(t *testing.T) {
		l := newRollbackLab(t, "lost-deaf")
		l.two("helm")
		w := &way{}
		l.by(w)
		run := l.follow()
		plan := l.plan(1, nil)
		at := first(http.MethodPost, "/secrets")
		w.lose = func(method, path string) bool {
			lost := at(method, path)
			if lost {
				w.deaf.Store(true)
			}
			return lost
		}
		require.Error(t, <-l.start(plan))
		last := l.ends(run, "unknown", "recordUnknown")
		require.Equal(t, map[string]any{"possible": true}, last["recovery"])
		require.Equal(t, "superseded deployed pending-rollback", l.history())
		require.Equal(t, "blue", l.color())
		w.deaf.Store(false)
		recovery, err := l.call(helm.ReleaseType, "helm.release.recovery.plan", map[string]any{})
		require.NoError(t, err)
		require.NoError(t, <-l.start(recovery))
		require.Equal(t, "superseded deployed failed", l.history())
		l.upgrade("helm", "color=green")
	})
}

func TestKindRollbackThatDeletesData(t *testing.T) {
	l := newRollbackLab(t, "claim")
	claim := "apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: data, annotations: {helm.sh/hook: \"pre-install,pre-upgrade,pre-rollback\"}}\nspec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Mi}}}\n"
	at := filepath.Join(l.dir, "chart", "templates", "claim.yaml")
	require.NoError(t, os.WriteFile(at, []byte(claim), 0o600))
	l.upgrade("helm")
	require.NoError(t, os.Remove(at))
	l.upgrade("helm", "color=blue")
	uid := l.in("get", "pvc", "data", "-o", "jsonpath={.metadata.uid}")
	plan := l.plan(1, map[string]any{"wait": "hooks"})
	require.Equal(t, false, plan["ready"])
	t.Log(checkOf(plan, "deletesData"))
	require.Equal(t, uid, l.in("get", "pvc", "data", "-o", "jsonpath={.metadata.uid}"))
	plan = l.plan(1, map[string]any{"wait": "hooks", "accept": []any{"deletesData"}})
	t.Log(mustJSON(t, plan["execute"]))
	require.NoError(t, <-l.start(plan))
	require.NotEqual(t, uid, l.in("get", "pvc", "data", "-o", "jsonpath={.metadata.uid}"))
}

func (l *rollbackLab) reds() int {
	return strings.Count(l.in("get", "configmaps", "-o", "jsonpath={.items[*].data.color}"), "red")
}

// Another client makes a newer revision while the objects are applied.
func TestKindRollbackBelowANewerRevision(t *testing.T) {
	l := newRollbackLab(t, "newer")
	l.upgrade("helm", "many=150")
	l.upgrade("helm", "many=150", "color=blue")
	var mu sync.Mutex
	var looked time.Time
	var windows []time.Duration
	at, reds := first(http.MethodPatch, "/configmaps/web-many-12"), 0
	l.by(&way{
		read: func(path string) {
			if strings.HasSuffix(path, "web.v4") {
				mu.Lock()
				looked = time.Now()
				mu.Unlock()
			}
		},
		before: func(method, path string) {
			if strings.Contains(path, "/configmaps/") {
				mu.Lock()
				windows = append(windows, time.Since(looked))
				mu.Unlock()
			}
			if at(method, path) {
				l.client("helm", "rollback", "web", "2")
				reds = l.reds()
			}
		},
	})
	run := l.follow()
	require.Error(t, <-l.start(l.plan(1, nil)))
	l.ends(run, "stopped", "takenOver")
	require.LessOrEqual(t, l.reds(), reds+1, "only the write that was on its way")
	require.Equal(t, "superseded superseded failed deployed", l.history())
	slices.Sort(windows)
	t.Logf("from the last look to the write: %d writes, median %v, longest %v", len(windows), windows[len(windows)/2], windows[len(windows)-1])
}

// What the look before each write costs.
func TestKindRollbackOfManyObjects(t *testing.T) {
	l := newRollbackLab(t, "many")
	l.upgrade("helm", "many=150")
	l.upgrade("helm", "many=150", "color=blue")
	run := l.follow()
	plan := l.plan(1, map[string]any{"wait": "hooks"})
	began := time.Now()
	require.NoError(t, <-l.start(plan))
	t.Log("153 objects:", time.Since(began))
	l.ends(run, "succeeded", "deployed")
}

// The new record never came to the store. Then another client makes a revision of that number.
func TestKindRollbackIsNotSettledByAnother(t *testing.T) {
	l := newRollbackLab(t, "settled")
	l.two("helm")
	w := &way{}
	l.by(w)
	run := l.follow()
	plan := l.plan(1, nil)
	at := first(http.MethodPost, "/secrets")
	w.answered = func(_ http.ResponseWriter, method, path string) bool {
		if at(method, path) {
			w.deaf.Store(true)
			panic(http.ErrAbortHandler)
		}
		return false
	}
	require.Error(t, <-l.start(plan))
	l.ends(run, "unknown", "recordUnknown")
	w.deaf.Store(false)
	require.Equal(t, "superseded deployed", l.history())
	l.upgrade("helm", "color=green")
	_, ended := l.waits(run()["run"])
	require.ErrorContains(t, ended, "is the record of another client now")
	require.Equal(t, "green", l.color())
}

const setChart = `
apiVersion: v1
kind: ConfigMap
metadata: {name: web-config}
data: {color: {{ .Values.color }}}
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: db}
spec:
  serviceName: db
  replicas: {{ .Values.replicas }}
  persistentVolumeClaimRetentionPolicy: {whenScaled: Delete, whenDeleted: Retain}
  selector: {matchLabels: {app: db}}
  template:
    metadata: {labels: {app: db}}
    spec:
      terminationGracePeriodSeconds: 0
      containers: [{name: db, image: "registry.k8s.io/pause:3.10", volumeMounts: [{name: data, mountPath: /data}]}]
  volumeClaimTemplates: [{metadata: {name: data}, spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Mi}}}}]
`

func TestKindRollbackTellsWhatDataGoes(t *testing.T) {
	gone := func(l *rollbackLab, claim string) {
		l.until("the claim is gone", func() bool { return l.in("get", "pvc", claim, "--ignore-not-found", "-o", "name") == "" })
	}
	yes := map[string]any{"wait": "hooks", "accept": []any{"deletesData"}}
	t.Run("a set that shrinks", func(t *testing.T) {
		l := newRollbackLab(t, "shrinks")
		require.NoError(t, os.WriteFile(filepath.Join(l.dir, "chart", "templates", "all.yaml"), []byte(setChart), 0o600))
		l.upgrade("helm", "replicas=1")
		l.upgrade("helm", "replicas=2")
		l.until("both run", func() bool { return l.in("get", "statefulset", "db", "-o", "jsonpath={.status.readyReplicas}") == "2" })
		plan := l.plan(1, nil)
		require.Equal(t, false, plan["ready"])
		require.Contains(t, checkOf(plan, "deletesData"), "fail: Deletes PersistentVolumeClaim/data-db-1 ")
		t.Log(mustJSON(t, plan["warnings"]))
		require.NoError(t, <-l.start(l.plan(1, yes)))
		gone(l, "data-db-1")
		require.NotEmpty(t, l.in("get", "pvc", "data-db-0", "-o", "name"))
	})
	t.Run("what a deleted object owns", func(t *testing.T) {
		l := newRollbackLab(t, "cascade")
		l.two("helm")
		own := func(name, claim string) {
			uid := l.in("get", "configmap", name, "-o", "jsonpath={.metadata.uid}")
			at := filepath.Join(l.dir, claim)
			require.NoError(t, os.WriteFile(at, []byte("apiVersion: v1\nkind: PersistentVolumeClaim\nmetadata: {name: "+claim+", ownerReferences: [{apiVersion: v1, kind: ConfigMap, name: "+name+", uid: "+uid+"}]}\nspec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 1Mi}}}\n"), 0o600))
			l.in("apply", "-f", at)
		}
		own("web-config", "stays")
		require.Equal(t, true, l.plan(1, nil)["ready"])
		own("web-new", "owned")
		require.Contains(t, checkOf(l.plan(1, nil), "deletesData"), "fail: Deletes PersistentVolumeClaim/owned ")
		require.NoError(t, <-l.start(l.plan(1, yes)))
		gone(l, "owned")
		require.NotEmpty(t, l.in("get", "pvc", "stays", "-o", "name"))
	})
	t.Run("a custom resource", func(t *testing.T) {
		l := newRollbackLab(t, "custom")
		group := l.namespace + ".test"
		crd := filepath.Join(l.dir, "crd")
		require.NoError(t, os.WriteFile(crd, []byte("apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: {name: databases."+group+"}\nspec: {group: "+group+", scope: Namespaced, names: {kind: Database, plural: databases}, versions: [{name: v1, served: true, storage: true, schema: {openAPIV3Schema: {type: object, x-kubernetes-preserve-unknown-fields: true}}}]}\n"), 0o600))
		l.kubectl("apply", "-f", crd)
		t.Cleanup(func() { l.kubectl("delete", "crd", "databases."+group, "--wait=false") })
		l.kubectl("wait", "--for=condition=Established", "crd/databases."+group, "--timeout=30s")
		at := filepath.Join(l.dir, "chart", "templates", "db.yaml")
		require.NoError(t, os.WriteFile(at, []byte("apiVersion: "+group+"/v1\nkind: Database\nmetadata: {name: {{ .Values.extra }}}\nspec: {color: {{ .Values.color }}}\n"), 0o600))
		l.upgrade("helm")
		l.upgrade("helm", "extra=new")
		l.helmFixture = l.connect(l.config) // With the kind that is new.
		plan := l.plan(1, nil)
		require.Equal(t, false, plan["ready"])
		require.Contains(t, checkOf(plan, "deletesData"), "unknown: Nobody can tell what goes with Database/new.")
		plan = l.plan(1, yes)
		t.Log(mustJSON(t, plan["execute"]), mustJSON(t, plan["limits"]))
		require.NoError(t, <-l.start(plan))
	})
}

// An apply that is to make an object finds one that another release made in that moment.
func TestKindRollbackDeletesOnlyWhatItMade(t *testing.T) {
	client := os.Getenv("HELM_ROLLBACK_HELM4")
	if client == "" {
		t.Skip("set HELM_ROLLBACK_HELM4 to a Helm 4 client")
	}
	run := func(t *testing.T, name string, meanwhile func(l *rollbackLab)) *rollbackLab {
		l := newRollbackLab(t, name)
		l.two(client)
		w := &way{}
		at := first(http.MethodPatch, "/configmaps/web-old")
		w.before = func(method, path string) {
			if at(method, path) && meanwhile != nil {
				meanwhile(l)
			}
		}
		w.answered = func(out http.ResponseWriter, method, path string) bool {
			if method != http.MethodDelete || !strings.HasSuffix(path, "/configmaps/web-new") {
				return false
			}
			out.Header().Set("Content-Type", "application/json")
			out.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = out.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Invalid","code":422}`))
			return true
		}
		l.by(w)
		plan := l.plan(1, map[string]any{"onFailure": "removeCreated"})
		require.Equal(t, "server", plan["apply"])
		require.Error(t, <-l.start(plan))
		return l
	}
	t.Run("its own", func(t *testing.T) {
		l := run(t, "made", nil)
		require.Empty(t, l.in("get", "configmap", "web-old", "--ignore-not-found", "-o", "name"))
	})
	t.Run("not that of another", func(t *testing.T) {
		l := run(t, "made-other", func(l *rollbackLab) {
			at := filepath.Join(l.dir, "theirs")
			require.NoError(t, os.WriteFile(at, []byte("apiVersion: v1\nkind: ConfigMap\nmetadata: {name: web-old, annotations: {meta.helm.sh/release-name: other, meta.helm.sh/release-namespace: "+l.namespace+"}}\ndata: {precious: \"yes\"}\n"), 0o600))
			l.in("apply", "--server-side", "--field-manager=helm", "-f", at)
		})
		require.Equal(t, "yes", l.in("get", "configmap", "web-old", "-o", "jsonpath={.data.precious}"))
		_, ended := l.waits(l.follow()()["run"])
		require.ErrorContains(t, ended, "/other now, so it was not changed")
	})
}

// A plan is for the login that made it.
func TestKindRollbackOfAnotherLogin(t *testing.T) {
	l := newRollbackLab(t, "login")
	l.two("helm")
	plan := l.plan(1, nil)
	l.in("create", "serviceaccount", "person")
	raw, err := clientcmd.LoadFromFile(l.config)
	require.NoError(t, err)
	l.in("create", "role", "most", "--verb=get,list,watch,create,update,patch", "--resource=configmaps,secrets,pods,deployments.apps,replicasets.apps")
	l.in("create", "rolebinding", "most", "--role=most", "--serviceaccount="+l.namespace+":person")
	user := raw.AuthInfos[raw.Contexts[raw.CurrentContext].AuthInfo]
	user.ClientCertificateData, user.ClientKeyData, user.Token = nil, nil, l.in("create", "token", "person")
	person := filepath.Join(l.dir, "person")
	require.NoError(t, clientcmd.WriteToFile(*raw, person))
	_, err = l.provider.StopConnection(l.ctx, "lab")
	require.NoError(t, err)
	require.NoError(t, l.provider.ApplyConnections(t.Context(), []types.Connection{{ID: "lab", Name: "lab", Data: map[string]any{"kubeconfig": person, connid.DataKeyContext: raw.CurrentContext}}}))
	_, err = l.provider.StartConnection(t.Context(), "lab")
	require.NoError(t, err)
	l.catalog, err = l.provider.Catalog(t.Context(), resourcev2.CatalogRequest{Route: l.route})
	require.NoError(t, err)
	l.ctx = resourcev2.WithCatalogRevisionForRoute(t.Context(), l.catalog.Provider, l.route, l.catalog.Revision)
	require.Equal(t, "CONFLICT", resourcev2.ErrorCode(<-l.start(plan)))
	require.Equal(t, "blue", l.color())
	require.Equal(t, "superseded deployed", l.history())
}

// The call has long returned when the plugin is closed. Closing waits until the result is stored.
func TestKindRollbackOutlivesItsCall(t *testing.T) {
	for name, values := range map[string][]string{"hook": {"hook=sleep 20"}, "apply": {"many=150"}} {
		t.Run(name, func(t *testing.T) {
			l := newRollbackLab(t, "closed-"+name)
			l.upgrade("helm", values...)
			l.upgrade("helm", append(slices.Clone(values), "color=blue")...)
			events := l.begins(l.plan(1, nil))
			run := l.follow()
			l.until("it is at work", func() bool { return run()["phase"] == map[string]string{"hook": "before", "apply": "apply"}[name] })
			if name == "apply" {
				l.until("some are applied", func() bool { return l.reds() > 10 })
			}
			began := time.Now()
			require.NoError(t, l.provider.Close())
			t.Log("closing took", time.Since(began))
			reds := l.reds()
			require.True(t, strings.HasSuffix(l.history(), " failed"), l.history())
			time.Sleep(2 * time.Second)
			require.Equal(t, reds, l.reds(), fmt.Sprint("something still writes after ", name))
			for last := range events {
				require.NotEqual(t, sdkaction.EventComplete, last.Type)
			}
		})
	}
}

// Closing does not wait for a cluster that never answers. The release stays pending, and can be recovered.
func TestKindRollbackClosesASilentCluster(t *testing.T) {
	l := newRollbackLab(t, "silent")
	l.upgrade("helm", "many=150")
	l.upgrade("helm", "many=150", "color=blue")
	w := &way{}
	l.by(w)
	run := l.follow()
	l.begins(l.plan(1, nil))
	l.until("some are applied", func() bool { steps, _ := run()["steps"].([]any); return len(steps) != 0 && l.reds() > 10 })
	w.silent.Store(true)
	reds, began := l.reds(), time.Now()
	_, err := l.provider.StopConnection(t.Context(), "lab")
	require.NoError(t, err)
	t.Log("closing took", time.Since(began))
	require.Less(t, time.Since(began), 6*time.Second)
	require.LessOrEqual(t, l.reds(), reds+1)
	require.Equal(t, "superseded deployed pending-rollback", l.history())
	l.helmFixture = l.connect(l.config)
	recovery, err := l.call(helm.ReleaseType, "helm.release.recovery.plan", map[string]any{})
	require.NoError(t, err)
	require.NoError(t, <-l.start(recovery))
	require.Equal(t, "superseded deployed failed", l.history())
}
