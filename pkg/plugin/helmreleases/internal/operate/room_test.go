package operate

import (
	"cmp"
	"context"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	v1 "k8s.io/api/core/v1"
)

type spot struct {
	cpu, memory, pods string
	labels            map[string]any
	spec              map[string]any
}

func (h *lent[T]) forget() { h.mu.Lock(); defer h.mu.Unlock(); h.is = nil }

func (h *lent[T]) holds() bool { h.mu.Lock(); defer h.mu.Unlock(); return h.is != nil }

// owned is a Pod of the workload web of the release where the node is said to have its own, and else of somebody else.
func (l lab) owned(node string, i int) map[string]any {
	if !strings.HasSuffix(node, " own") {
		return map[string]any{"name": fmt.Sprint("p", i), "namespace": "other"}
	}
	owner := map[string]any{"apiVersion": "apps/v1", "kind": "ReplicaSet", "name": "web-1f", "controller": true, "uid": "u"}
	if l.get("/apis/apps/v1/namespaces/shop/statefulsets/web") != nil {
		owner["kind"], owner["name"] = "StatefulSet", "web"
	}
	return map[string]any{"name": fmt.Sprint("web-", i), "namespace": "shop", "labels": map[string]any{"pod-template-hash": "1f"}, "ownerReferences": []any{owner}}
}

// nodes has the cluster be of these nodes, and pods be what runs there: each is a node and what it asks for.
func (l lab) nodes(spots []spot, pods ...[3]string) {
	inner := l.on
	l.occupied.nodes.forget() // Time went by.
	l.occupied.pods.forget()
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
		if c.verb != "list" || c.resource != "nodes" && c.resource != "pods" {
			return inner != nil && inner(w, r, c)
		}
		items := []any{}
		if c.resource == "nodes" {
			for i, s := range spots {
				items = append(items, map[string]any{"metadata": map[string]any{"name": fmt.Sprint("n", i), "labels": s.labels}, "spec": s.spec, "status": map[string]any{"allocatable": map[string]any{"cpu": s.cpu, "memory": s.memory, "pods": cmp.Or(s.pods, "110")}}})
			}
		} else {
			if got := r.URL.Query().Get("fieldSelector"); !strings.Contains(got, "status.phase!=Succeeded") {
				l.t.Error("the Pods that ended are asked for as well: ", got)
			}
			for i, p := range pods {
				items = append(items, map[string]any{"metadata": l.owned(p[0], i), "spec": map[string]any{"nodeName": strings.TrimSuffix(p[0], " own"), "containers": []any{map[string]any{"name": "c", "resources": map[string]any{"requests": map[string]any{"cpu": p[1], "memory": p[2]}}}}}})
			}
		}
		answer(w, 200, map[string]any{"kind": map[string]string{"nodes": "NodeList", "pods": "PodList"}[c.resource], "apiVersion": "v1", "metadata": map[string]any{}, "items": items})
		return true
	}
}

func heavy(kind, more, cpu, memory string) string {
	return "apiVersion: apps/v1\nkind: " + kind + "\nmetadata: {name: web}\nspec: {" + more + "selector: {matchLabels: {app: x}}, template: {metadata: {labels: {app: x}}, spec: {containers: [{name: c, image: x, resources: {requests: {cpu: " + cpu + ", memory: " + memory + "}}}]}}}\n"
}

func TestWhatAPodAsksFor(t *testing.T) {
	always := `"restartPolicy":"Always",`
	of := func(cpu string) string { return `"resources":{"requests":{"cpu":"` + cpu + `"}}` }
	for name, c := range map[string]struct {
		pod  string
		want int64
	}{
		"its containers together":     {`{"containers":[{` + of("1") + `},{` + of("500m") + `}]}`, 1500},
		"an init container with more": {`{"initContainers":[{` + of("4") + `},{` + of("2") + `}],"containers":[{` + of("1") + `}]}`, 4000},
		"one that goes on":            {`{"initContainers":[{` + always + of("1") + `},{` + of("3") + `}],"containers":[{` + of("2") + `}]}`, 4000},
		"one that goes on, after":     {`{"initContainers":[{` + of("2") + `},{` + always + of("1") + `}],"containers":[{` + of("2") + `}]}`, 3000},
		"a limit alone":               {`{"containers":[{"resources":{"limits":{"cpu":"2"}}}]}`, 2000},
		"its class":                   {`{"overhead":{"cpu":"250m"},"containers":[{` + of("1") + `}]}`, 1250},
		"of the whole Pod":            {`{` + of("3") + `,"containers":[{` + of("1") + `}]}`, 3000},
		"nothing":                     {`{"containers":[{}]}`, 0},
	} {
		fields, err := numbers([]byte(c.pod))
		if err != nil {
			t.Fatal(err)
		}
		spec, err := specOf(fields)
		if err != nil {
			t.Fatal(name, err)
		}
		if got := asksOf(&spec).cpu; got != c.want {
			t.Errorf("%s: %d and not %d", name, got, c.want)
		}
	}
}

func TestTheRoomThatNodesHave(t *testing.T) {
	small := []spot{{cpu: "4", memory: "8Gi"}, {cpu: "4", memory: "8Gi"}}
	tainted := func(effect string) map[string]any {
		return map[string]any{"taints": []any{map[string]any{"key": "own", "effect": effect}}}
	}
	for name, c := range map[string]struct {
		body   string
		nodes  []spot
		pods   [][3]string
		state  string
		blocks bool
		text   string
	}{
		"enough":                     {heavy("Deployment", "replicas: 2, ", "1", "1Gi"), small, [][3]string{{"n0", "2", "4Gi"}}, pass, false, "The nodes have room for the Pods of this change."},
		"larger than each node":      {heavy("Deployment", "", "1", "9Gi"), small, nil, fail, false, "A Pod of Deployment/web asks for 9 Gi of memory, and one node has 8 Gi at most."},
		"with more cores":            {heavy("Deployment", "", "8", "1Gi"), small, nil, fail, false, "A Pod of Deployment/web asks for 8 cores, and one node has 4 cores at most."},
		"none has so much left":      {heavy("Deployment", "", "1", "2Gi"), small, [][3]string{{"n0", "1", "6400Mi"}, {"n1", "1", "7Gi"}}, fail, false, "A Pod of Deployment/web asks for 2 Gi of memory, and one node has 1.8 Gi free at most."},
		"none has both left":         {heavy("Deployment", "", "2", "2Gi"), small, [][3]string{{"n0", "3", "1Gi"}, {"n1", "1", "7Gi"}}, fail, false, "A Pod of Deployment/web asks for 2 cores and 2 Gi, which no node has together."},
		"not for all of them":        {heavy("Deployment", "replicas: 9, ", "1", "1Gi"), small, nil, fail, false, "The Pods together ask for 9 cores more, and 8 cores are free."},
		"on each node":               {heavy("DaemonSet", "", "1", "1Gi"), small, nil, pass, false, "The nodes have room for the Pods of this change."},
		"nodes that are kept free":   {heavy("Deployment", "", "1", "1Gi"), []spot{{cpu: "4", memory: "8Gi", spec: tainted("NoSchedule")}, {cpu: "4", memory: "8Gi", spec: map[string]any{"unschedulable": true}}}, nil, fail, false, "No node takes the Pods of Deployment/web: each is cordoned, tainted or without the labels."},
		"a taint that only prefers":  {heavy("Deployment", "", "1", "1Gi"), []spot{{cpu: "4", memory: "8Gi", spec: tainted("PreferNoSchedule")}}, nil, pass, false, "The nodes have room for the Pods of this change."},
		"no more places for Pods":    {heavy("Deployment", "", "1", "1Gi"), []spot{{cpu: "4", memory: "8Gi", pods: "1"}}, [][3]string{{"n0", "1", "1Gi"}}, fail, false, "A Pod of Deployment/web finds no place, and each node has as many Pods as it can have."},
		"a device that no node has":  {strings.Replace(heavy("Deployment", "", "1", "1Gi"), "memory: 1Gi", "memory: 1Gi, cards.test/gpu: 1", 1), small, nil, fail, false, "No node has the cards.test/gpu that a Pod of Deployment/web asks for."},
		"a rule for the nodes":       {strings.Replace(heavy("Deployment", "", "1", "1Gi"), "containers:", "affinity: {nodeAffinity: {requiredDuringSchedulingIgnoredDuringExecution: {nodeSelectorTerms: [{matchExpressions: [{key: a, operator: Exists}]}]}}}, containers:", 1), small, nil, unknown, false, "The nodes have room, but some Pods choose their nodes by a rule that was not looked at."},
		"not on each node":           {heavy("DaemonSet", "", "2", "1Gi"), small, [][3]string{{"n1", "3", "1Gi"}}, fail, false, "1 of 2 nodes has no room for a Pod of DaemonSet/web."},
		"a cluster without any node": {heavy("Deployment", "", "1", "1Gi"), nil, nil, unknown, false, "The cluster has no nodes now."},
	} {
		t.Run(name, func(t *testing.T) {
			l := newInstallLab(t, map[string]string{"web/templates/it.yaml": c.body})
			l.nodes(c.nodes, c.pods...)
			plan := l.plans(installOptions(), "")
			it := checkIn(plan, "room")
			expect(t, []any{it["state"], it["blocks"], it["text"], plan["ready"]}, []any{c.state, c.blocks, c.text, !c.blocks})
		})
	}
}

func TestTheNumbersOfTheRoom(t *testing.T) {
	const gi = int64(1 << 30)
	part := func(all, used, asks, largest any, set bool) map[string]any {
		return map[string]any{"allocatable": all, "requested": used, "asks": asks, "largest": largest, "set": set}
	}
	set := strings.Replace(strings.Replace(setOf(""), "accessModes: [ReadWriteOnce]", "resources: {requests: {storage: 10Gi}}", 1), "serviceName: db, ", "serviceName: db, replicas: 3, ", 1)
	l := newInstallLab(t, map[string]string{"web/templates/it.yaml": heavy("Deployment", "replicas: 2, ", "500m", "1Gi") + "---\n" + set + "---\n" + freshHook})
	l.nodes([]spot{{cpu: "4", memory: "8Gi"}, {cpu: "2", memory: "4Gi"}, {cpu: "64", memory: "99Gi", spec: map[string]any{"unschedulable": true}}}, [3]string{"n0", "1500m", "2Gi"}, [3]string{"n1", "1", "1Gi"}, [3]string{"n2", "9", "9Gi"})
	got := l.plans(installOptions(), "")["room"].(map[string]any)
	if _, err := time.Parse(time.RFC3339, got["read"].(string)); err != nil {
		t.Error(err)
	}
	delete(got, "read")
	expect(t, got, map[string]any{"nodes": int64(2), "storage": 30 * gi, "cpu": part(int64(6000), int64(2500), int64(1000), int64(2500), true), "memory": part(12*gi, 3*gi, 2*gi, 6*gi, true)})

	l.deny = func(verb, resource, _ string) bool { return verb == "list" && resource == "pods" }
	l.on = nil
	l.nodes([]spot{{cpu: "4", memory: "8Gi"}})
	nodes := l.on
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
		return c.resource == "nodes" && nodes(w, r, c)
	}
	plan := l.plans(installOptions(), "")
	expect(t, []any{checked(plan, "room"), checkIn(plan, "room")["needs"], plan["ready"]}, []any{unknown, []any{"list pods"}, true})
	expect(t, plan["room"].(map[string]any)["cpu"], part(int64(4000), nil, int64(1000), nil, true))
	l.on, l.deny = nil, func(verb, resource, _ string) bool { return verb == "list" && resource == "nodes" }
	l.occupied.nodes.forget()
	plan = l.plans(installOptions(), "")
	expect(t, []any{checked(plan, "room"), checkIn(plan, "room")["needs"], plan["room"]}, []any{unknown, []any{"list nodes"}, nil})
}

// The Pods of now have their place already. An upgrade asks for the difference.
func TestAnUpgradeAsksForTheDifference(t *testing.T) {
	l := newUpgradeLab(t, map[string]string{"web/templates/it.yaml": heavy("Deployment", "replicas: 2, ", "1", "3Gi")})
	l.nodes([]spot{{cpu: "8", memory: "8Gi"}})
	l.does(l.plans(upgradeOptions(), ofRepository("")))
	asks := func(body string, used ...[3]string) (any, any, any) {
		l.on = nil
		l.nodes([]spot{{cpu: "8", memory: "8Gi"}}, used...)
		l.serve(next(map[string]string{"web/templates/it.yaml": body}))
		plan := l.plans(upgradeOptions(), ofRepository(""))
		if plan["room"] == nil {
			return checked(plan, "room"), nil, nil
		}
		return checked(plan, "room"), plan["room"].(map[string]any)["cpu"].(map[string]any)["asks"], plan["room"].(map[string]any)["memory"].(map[string]any)["asks"]
	}
	full := [][3]string{{"n0", "1", "3Gi"}, {"n0", "1", "3Gi"}}
	state, cpu, memory := asks(heavy("Deployment", "replicas: 2, ", "2", "3Gi"), full...)
	expect(t, []any{state, cpu, memory}, []any{fail, int64(2000), int64(0)}) // A Pod that asks for more finds no node before an old one is gone.
	state, cpu, memory = asks(heavy("Deployment", "replicas: 2, ", "500m", "2Gi"), full...)
	expect(t, []any{state, cpu, memory}, []any{pass, int64(-1000), int64(-2 << 30)})
	state, _, _ = asks("")
	expect(t, state, "") // Nothing is made.
}

// sidecar has the API server add a container to each Pod that it is asked about, as a mesh does.
func (l lab) sidecar(cpu string) {
	inner := l.on
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
		if c.resource != "pods" || c.verb != "create" {
			return inner(w, r, c)
		}
		answer(w, 201, map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": map[string]any{"name": "web-1"}, "spec": map[string]any{"containers": []any{
			map[string]any{"name": "c", "resources": map[string]any{"requests": map[string]any{"cpu": "1", "memory": "1Gi"}}},
			map[string]any{"name": "proxy", "resources": map[string]any{"requests": map[string]any{"cpu": cpu}}}}}})
		return true
	}
}

// What a mesh or the defaults of a namespace add is in the Pods of now as well as in the new ones.
func TestAnotherImageAsksForNoMoreRoom(t *testing.T) {
	body := strings.Replace(heavy("Deployment", "replicas: 3, ", "1", "1Gi"), "image: x", "image: old", 1)
	l := newUpgradeLab(t, map[string]string{"web/templates/it.yaml": body})
	l.nodes([]spot{{cpu: "4", memory: "8Gi"}})
	l.does(l.plans(upgradeOptions(), ofRepository("")))
	l.serve(next(map[string]string{"web/templates/it.yaml": strings.Replace(body, "image: old", "image: new", 1)}))
	for name, c := range map[string]struct {
		pods [][3]string
		want int64
	}{
		"as they run":                    {[][3]string{{"n0 own", "1500m", "1Gi"}, {"n0 own", "1500m", "1Gi"}, {"n0 own", "1", "1Gi"}}, 0},
		"where none of them runs":        {nil, 0},
		"where they have no sidecar yet": {[][3]string{{"n0 own", "1", "1Gi"}, {"n0 own", "1", "1Gi"}, {"n0 own", "1", "1Gi"}}, 1500},
	} {
		l.on = nil
		l.nodes([]spot{{cpu: "9", memory: "9Gi"}}, c.pods...)
		if name == "as they run" {
			l.on = nil
			l.nodes([]spot{{cpu: "4", memory: "8Gi"}}, [3]string{"n0 own", "1500m", "1Gi"}, [3]string{"n0 own", "1", "1Gi"}, [3]string{"n0 own", "1500m", "1Gi"})
		}
		l.sidecar("500m")
		plan := l.plans(upgradeOptions(), ofRepository(""))
		if got := plan["room"].(map[string]any)["cpu"].(map[string]any)["asks"]; got != c.want || checked(plan, "room") != pass {
			t.Errorf("%s: %v, %s", name, got, printed(checkIn(plan, "room")))
		}
	}
}

func TestTheOldPodLeavesItsPlace(t *testing.T) {
	for name, c := range map[string]struct{ kind, more, want string }{
		"of a set":                         {"StatefulSet", "serviceName: web, ", pass},
		"of a Deployment that stops first": {"Deployment", "strategy: {type: Recreate}, ", pass},
		"where one may be missing":         {"Deployment", "strategy: {rollingUpdate: {maxUnavailable: 1}}, ", pass},
		"where the new one comes first":    {"Deployment", "", fail},
	} {
		t.Run(name, func(t *testing.T) {
			l := newUpgradeLab(t, map[string]string{"web/templates/it.yaml": heavy(c.kind, c.more, "1", "4Gi")})
			l.does(l.plans(upgradeOptions(), ofRepository("")))
			l.serve(next(map[string]string{"web/templates/it.yaml": heavy(c.kind, c.more, "1", "5Gi")}))
			l.nodes([]spot{{cpu: "8", memory: "8Gi"}, {cpu: "8", memory: "8Gi"}}, [3]string{"n0 own", "1", "4Gi"}, [3]string{"n1", "1", "4Gi"})
			expect(t, checked(l.plans(upgradeOptions(), ofRepository("")), "room"), c.want)
		})
	}
}

// Each choice of a person makes another plan. The Pods of the cluster are read once for them all.
func TestPlansShareWhatTheyReadOfTheCluster(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newInstallLab(t, map[string]string{"web/templates/it.yaml": heavy("Deployment", "", "1", "1Gi")})
		l.nodes([]spot{{cpu: "4", memory: "8Gi"}})
		asked := func() (n int) {
			for _, it := range l.tape {
				if strings.HasPrefix(it.what, "GET /api/v1/pods?") || strings.HasPrefix(it.what, "GET /api/v1/nodes?") {
					n++
				}
			}
			return n
		}
		first := l.plans(installOptions(), "")
		time.Sleep(20 * time.Second)
		second := l.plans(installOptions(), "")
		read := func(plan map[string]any) any { return plan["room"].(map[string]any)["read"] }
		expect(t, []any{asked(), read(second)}, []any{2, read(first)})
		time.Sleep(11 * time.Second)
		if l.occupied.pods.holds() || l.occupied.nodes.holds() {
			t.Error("they are held for longer than anybody uses them")
		}
		third := l.plans(installOptions(), "")
		if asked() != 4 || read(third) == read(first) {
			t.Error(asked(), read(third))
		}
	})
}

// Two plans at once read once. When the first one leaves, the other one reads for itself, and another login sees nothing of it.
func TestAReadThatEndsEarlyIsNobodysAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var h lent[int]
		ctx, leave := context.WithCancel(t.Context())
		go func() {
			_, _, _ = h.of(ctx, "one", func() (int, error) { <-ctx.Done(); return 1, ctx.Err() })
		}()
		synctest.Wait()
		reads, done := 0, make(chan int, 2)
		for range 2 {
			go func() {
				got, _, _ := h.of(t.Context(), "one", func() (int, error) { reads++; time.Sleep(time.Second); return 2, nil })
				done <- got
			}()
		}
		synctest.Wait()
		leave()
		expect(t, []int{<-done, <-done, reads}, []int{2, 2, 1})
		got, _, _ := h.of(t.Context(), "two", func() (int, error) { return 3, nil })
		expect(t, got, 3)
	})
}

// The room moves all the time.
func TestTheRoomIsNoOtherPlan(t *testing.T) {
	l := newUpgradeLab(t, map[string]string{"web/templates/it.yaml": heavy("Deployment", "", "1", "1Gi")})
	l.nodes([]spot{{cpu: "8", memory: "8Gi"}})
	first := l.plans(upgradeOptions(), ofRepository(""))
	l.on = nil
	l.nodes([]spot{{cpu: "8", memory: "8Gi"}}, [3]string{"n0", "8", "8Gi"})
	second := l.plans(upgradeOptions(), ofRepository(""))
	expect(t, []any{checked(first, "room"), checked(second, "room"), second["basis"]}, []any{pass, fail, first["basis"]})
	if _, err := l.Upgrade(t.Context(), l.api, shop, input(t, first)); err != nil {
		t.Error("the first plan does not hold any more: ", err)
	}
}

// A cluster can have more Pods than anybody wants to read for this.
func TestTheRoomOfALargeClusterIsNotKnown(t *testing.T) {
	l := newInstallLab(t, map[string]string{"web/templates/it.yaml": heavy("Deployment", "", "1", "1Gi")})
	l.nodes([]spot{{cpu: "4", memory: "8Gi"}})
	inner, pages := l.on, 0
	l.on = func(w http.ResponseWriter, r *http.Request, c call) bool {
		if c.verb != "list" || c.resource != "pods" {
			return inner(w, r, c)
		}
		pages++
		answer(w, 200, map[string]any{"kind": "PodList", "apiVersion": "v1", "metadata": map[string]any{"continue": "more"}, "items": []any{}})
		return true
	}
	plan := l.plans(installOptions(), "")
	expect(t, []any{pages, checked(plan, "room"), plan["room"].(map[string]any)["cpu"].(map[string]any)["requested"]}, []any{maxRoomPages, unknown, nil})
}

func TestATolerationOpensANode(t *testing.T) {
	node := &v1.Node{Spec: v1.NodeSpec{Taints: []v1.Taint{{Key: "own", Value: "db", Effect: v1.TaintEffectNoSchedule}}}}
	for name, c := range map[string]struct {
		has  v1.Toleration
		want bool
	}{
		"the same": {v1.Toleration{Key: "own", Value: "db"}, true}, "any value": {v1.Toleration{Key: "own", Operator: v1.TolerationOpExists}, true}, "all": {v1.Toleration{Operator: v1.TolerationOpExists}, true},
		"another value": {v1.Toleration{Key: "own", Value: "web"}, false}, "another effect": {v1.Toleration{Key: "own", Value: "db", Effect: v1.TaintEffectNoExecute}, false},
	} {
		if got := takes(node, &v1.PodSpec{Tolerations: []v1.Toleration{c.has}}); got != c.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}
