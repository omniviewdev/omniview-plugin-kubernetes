package operate

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	v1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/intstr"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// errTooMany says that a cluster has more than is read for this.
var errTooMany = errors.New("too many to read")

// amounts are what Pods ask for or nodes have: thousandths of a core, bytes, and places for Pods.
type amounts struct{ cpu, memory, pods int64 }

func (a amounts) plus(b amounts) amounts {
	return amounts{a.cpu + b.cpu, a.memory + b.memory, a.pods + b.pods}
}

func (a amounts) times(n int64) amounts { return amounts{a.cpu * n, a.memory * n, a.pods * n} }

func (a amounts) most(b amounts) amounts {
	return amounts{max(a.cpu, b.cpu), max(a.memory, b.memory), max(a.pods, b.pods)}
}

// within says that a node with this has a place for it.
func (a amounts) within(b amounts) bool {
	return a.cpu <= b.cpu && a.memory <= b.memory && a.pods <= b.pods
}

// asker is a workload that a change makes or changes.
type asker struct {
	id, name, team string
	pod            v1.PodSpec // as the chart has it
	// tried is the Pod that the API server made of it in a dry run, with what the cluster adds. It is nil when there was none.
	tried    *v1.PodSpec
	replicas int64
	// every says that it has a Pod on each node.
	every bool
	// live is the template of now, and had how many Pods it has.
	live *v1.PodSpec
	had  int64
	// yields says that an old Pod goes before a new one comes.
	yields bool
}

// room is what a change asks for, and what the nodes have.
type room struct {
	seen    *occupied
	session string
	askers  []*asker
	freed   amounts // by what an upgrade deletes
	storage int64

	// The rest is what the cluster answers. A part that was not read whole is not known.
	nodes []v1.Node
	runs  *runs
	at    [2]time.Time // when these were read
}

func amountsOf(list v1.ResourceList) amounts {
	return amounts{cpu: list.Cpu().MilliValue(), memory: list.Memory().Value()}
}

// hasOf is what a node has for Pods.
func hasOf(node *v1.Node) amounts {
	out := amountsOf(node.Status.Allocatable)
	if out.pods = math.MaxInt32; node.Status.Allocatable.Pods().Value() > 0 {
		out.pods = node.Status.Allocatable.Pods().Value()
	}
	return out
}

// asksOf is what the scheduler finds a place for: the containers together, or an init container that asks for more. One that
// goes on beside them counts with them. A limit without a request is the request.
func asksOf(pod *v1.PodSpec) amounts {
	one := func(from v1.ResourceRequirements) amounts {
		asks := v1.ResourceList{}
		for _, name := range []v1.ResourceName{v1.ResourceCPU, v1.ResourceMemory} {
			if q, ok := from.Requests[name]; ok {
				asks[name] = q
			} else if q, ok := from.Limits[name]; ok {
				asks[name] = q
			}
		}
		return amountsOf(asks)
	}
	var together, beside, first amounts
	for i := range pod.Containers {
		together = together.plus(one(pod.Containers[i].Resources))
	}
	for i := range pod.InitContainers {
		c := &pod.InitContainers[i]
		if c.RestartPolicy != nil && *c.RestartPolicy == v1.ContainerRestartPolicyAlways {
			beside = beside.plus(one(c.Resources))
			first = first.most(beside)
		} else {
			first = first.most(beside.plus(one(c.Resources)))
		}
	}
	out := together.plus(beside).most(first)
	if pod.Resources != nil { // Of the whole Pod, which counts instead.
		whole := one(*pod.Resources)
		if whole.cpu != 0 {
			out.cpu = whole.cpu
		}
		if whole.memory != 0 {
			out.memory = whole.memory
		}
	}
	out = out.plus(amountsOf(pod.Overhead))
	out.pods = 1
	return out
}

// lacks is a device or another named resource that a Pod asks for and that the node does not have so much of. How much of it is
// taken is not looked at.
func lacks(node *v1.Node, pod *v1.PodSpec) string {
	for _, list := range [][]v1.Container{pod.Containers, pod.InitContainers} {
		for i := range list {
			for _, from := range []v1.ResourceList{list[i].Resources.Requests, list[i].Resources.Limits} {
				for name, asks := range from {
					if name == v1.ResourceCPU || name == v1.ResourceMemory || name == v1.ResourceEphemeralStorage {
						continue
					}
					if has := node.Status.Allocatable[name]; has.Cmp(asks) < 0 {
						return manifests.Clip(manifests.Plain(string(name)), 200)
					}
				}
			}
		}
	}
	return ""
}

// ruled says that a Pod chooses its nodes by a rule that is not looked at.
func ruled(pod *v1.PodSpec) bool {
	if a := pod.Affinity; a != nil && (a.NodeAffinity != nil && a.NodeAffinity.RequiredDuringSchedulingIgnoredDuringExecution != nil ||
		a.PodAffinity != nil && len(a.PodAffinity.RequiredDuringSchedulingIgnoredDuringExecution) != 0 || a.PodAntiAffinity != nil && len(a.PodAntiAffinity.RequiredDuringSchedulingIgnoredDuringExecution) != 0) {
		return true
	}
	return slices.ContainsFunc(pod.TopologySpreadConstraints, func(c v1.TopologySpreadConstraint) bool { return c.WhenUnsatisfiable == v1.DoNotSchedule })
}

// takes says whether a node is open to a Pod: it is not cordoned, has the labels that are asked for, and no taint that keeps the
// Pod away.
func takes(node *v1.Node, pod *v1.PodSpec) bool {
	if node.Spec.Unschedulable {
		return false
	}
	for name, value := range pod.NodeSelector {
		if has, ok := node.Labels[name]; !ok || has != value {
			return false
		}
	}
	return !slices.ContainsFunc(node.Spec.Taints, func(taint v1.Taint) bool {
		return taint.Effect != v1.TaintEffectPreferNoSchedule && !slices.ContainsFunc(pod.Tolerations, func(t v1.Toleration) bool {
			return (t.Effect == "" || t.Effect == taint.Effect) && (t.Key == "" && t.Operator == v1.TolerationOpExists || t.Key == taint.Key && (t.Operator == v1.TolerationOpExists || t.Value == taint.Value))
		})
	})
}

func specOf(fields map[string]any) (v1.PodSpec, error) {
	var out v1.PodSpec
	body, err := json.Marshal(fields)
	if err == nil {
		err = json.Unmarshal(body, &out)
	}
	return out, err
}

// podsOf is how many Pods a workload has. A schedule has none until its time.
func podsOf(e manifests.Entry) (n int64, every bool) {
	spec := mapAt(e.Fields, "spec")
	switch e.Kind {
	case "DaemonSet":
		return 0, true
	case "Job":
		return min(whole(spec["parallelism"], 1), whole(spec["completions"], math.MaxInt64)), false
	case "CronJob", "PodTemplate":
		return 0, false
	case "Pod":
		return 1, false
	}
	return whole(spec["replicas"], 1), false
}

// yieldsFirst says whether an old Pod of a workload goes before a new one comes, so that its place is free.
func yieldsFirst(e manifests.Entry, n int64) bool {
	spec := mapAt(e.Fields, "spec")
	switch e.Kind {
	case "StatefulSet", "DaemonSet":
		return true
	case "Deployment":
		strategy := mapAt(spec, "strategy")
		if strategy["type"] == "Recreate" {
			return true
		}
		share := func(name string, up bool) int64 {
			value := mapAt(strategy, "rollingUpdate")[name]
			of := intstr.FromString("25%")
			if text, ok := value.(string); ok {
				of = intstr.Parse(text)
			} else if value != nil {
				of = intstr.FromInt32(int32(min(whole(value, 1), math.MaxInt32)))
			}
			out, err := intstr.GetScaledValueFromIntOrPercent(&of, int(min(n, math.MaxInt32)), up)
			if err != nil {
				return 0
			}
			return int64(out)
		}
		return share("maxUnavailable", false) > 0 || share("maxSurge", true) == 0
	}
	return false
}

// weighs notes what the Pods of a workload ask for. live is what it is now.
func (r *room) weighs(e manifests.Entry, live map[string]any, namespace string) *asker {
	n, every := podsOf(e)
	was := manifests.Entry{Object: e.Object, Fields: live}
	if live != nil && mapAt(e.Fields, "spec")["replicas"] == nil && !every { // Something else decides the number, and keeps it.
		n, _ = podsOf(was)
	}
	if n <= 0 && !every {
		return nil
	}
	pod, err := specOf(podIn(e))
	if err != nil {
		return nil
	}
	out := &asker{id: e.ID(), name: manifests.Clip(e.Kind+"/"+e.Name, 200), team: teamOf(e.Kind, types.NamespacedName{Namespace: namespace, Name: e.Name}), pod: pod, replicas: n, every: every}
	if live != nil {
		if spec, err := specOf(podIn(was)); err == nil {
			out.live, out.yields = &spec, yieldsFirst(e, n)
			out.had, _ = podsOf(was)
		}
	}
	r.askers = append(r.askers, out)
	return out
}

// compares answers what one Pod asks for, and what one asks for now. Both have what the cluster adds, or neither: the Pods of
// now are taken as they run, where the API server also said how a new one would.
func (a *asker) compares(runs *runs) (asks, was amounts, on map[string]int64) {
	asks = asksOf(&a.pod)
	if a.live != nil {
		was = asksOf(a.live)
	}
	if a.tried != nil {
		sent := asks
		if asks = asksOf(a.tried); a.live != nil {
			was = was.plus(asks).plus(sent.times(-1))
			was.pods = 1
		}
	}
	if a.live == nil || runs == nil || runs.of[a.team] == nil {
		return asks, was, nil
	}
	team := runs.of[a.team]
	if a.tried != nil {
		was = team.each
	}
	return asks, was, team.on
}

// claims notes the size of a claim that is made.
func (r *room) claims(claim map[string]any, n int64) {
	text, _ := mapAt(mapAt(mapAt(claim, "spec"), "resources"), "requests")["storage"].(string)
	if size, err := resource.ParseQuantity(text); err == nil && size.Value() > 0 && n > 0 && size.Value() <= math.MaxInt64/n-r.storage/n {
		r.storage += size.Value() * n
	}
}

// reads are the two questions for the cluster.
func (r *room) reads(config *rest.Config, on *getter) ([]*need, error) {
	config = rest.CopyConfig(config)
	config.ContentType, config.AcceptContentTypes = "application/vnd.kubernetes.protobuf", "application/vnd.kubernetes.protobuf,application/json"
	client, err := core.NewForConfigAndClient(config, on.client)
	if err != nil {
		return nil, err
	}
	return []*need{{check: "room", ask: func(ctx context.Context, _ *need) finding {
		nodes, at, err := r.seen.nodes.of(ctx, r.session, func() ([]v1.Node, error) { return nodesOf(ctx, client) })
		if err != nil {
			return unread(err, "list nodes")
		}
		if r.nodes, r.at[0] = nodes, at; nodes == nil {
			r.nodes = []v1.Node{}
		}
		return finding{state: pass}
	}}, {check: "room", ask: func(ctx context.Context, _ *need) finding {
		runs, at, err := r.seen.pods.of(ctx, r.session, func() (*runs, error) { return runsOf(ctx, client) })
		if err != nil {
			return unread(err, "list pods")
		}
		r.runs, r.at[1] = runs, at
		return finding{state: pass}
	}}}, nil
}

func coresOf(milli int64) string {
	return strconv.FormatFloat(float64(milli)/1000, 'f', -1, 64) + " " + number(int(min(milli, 1001)), "core", "cores")
}

func bytesOf(n int64) string {
	for _, unit := range []struct {
		name string
		size int64
	}{{"Gi", 1 << 30}, {"Mi", 1 << 20}, {"Ki", 1 << 10}} {
		if n >= unit.size {
			return strings.TrimSuffix(strconv.FormatFloat(float64(n)/float64(unit.size), 'f', 1, 64), ".0") + " " + unit.name
		}
	}
	return strconv.FormatInt(n, 10) + " bytes"
}

// short says what of an amount is more than another has, and how much that has.
func short(asks, has amounts) string {
	switch {
	case asks.pods > has.pods:
		return "finds no place, and each node has as many Pods as it can have"
	case asks.memory > has.memory:
		return "asks for " + bytesOf(asks.memory) + " of memory, and one node has " + bytesOf(max(has.memory, 0)) + " at most"
	case asks.cpu > has.cpu:
		return "asks for " + coresOf(asks.cpu) + ", and one node has " + coresOf(max(has.cpu, 0)) + " at most"
	}
	return "asks for " + coresOf(asks.cpu) + " and " + bytesOf(asks.memory) + ", which no node has together"
}

// tells answers the check, which only warns: nobody here knows whether a larger node can come. It also answers the numbers for a
// page, which are not there where nobody could read the nodes. needs are the permissions that were missing.
func (r *room) tells(needs []string) (c check, answer map[string]any) {
	c = check{id: "room", state: pass, text: "The nodes have room for the Pods of this change.", live: true}
	if r.nodes == nil {
		c.state, c.text, c.needs = unknown, "Nobody could read how much room the nodes have.", needs
		return c, nil
	}
	var asks, all, used, size, set, largest amounts
	open := make(map[string]bool)
	var small, tight, homeless, unruled []string
	add := func(texts *[]string, a *asker, text string) {
		*texts, c.objects = append(*texts, text), append(c.objects, a.id)
	}
	taken := func(node *v1.Node) amounts {
		if r.runs == nil {
			return amounts{}
		}
		return r.runs.used[node.Name]
	}
	for i := range r.nodes {
		size = size.most(hasOf(&r.nodes[i]))
	}
	for _, a := range r.askers {
		pod, was, now := a.compares(r.runs)
		spec := &a.pod
		if a.tried != nil {
			spec = a.tried
		}
		set = set.plus(pod)
		var on, full int64
		var best amounts
		sized, lacking := false, ""
		for i := range r.nodes {
			node := &r.nodes[i]
			has := hasOf(node)
			sized = sized || pod.within(has)
			if !takes(node, spec) {
				continue
			}
			if name := lacks(node, spec); name != "" {
				lacking = name
				continue
			}
			on++
			open[node.Name] = true
			left := has.plus(taken(node).times(-1))
			if a.yields && now[node.Name] > 0 {
				left = left.plus(was)
			}
			if best = best.most(left); !pod.within(left) {
				full++
			}
		}
		n, had := a.replicas, a.had
		if a.every {
			n = on
			if had = 0; a.live != nil {
				had = on
			}
		}
		asks = asks.plus(pod.times(n)).plus(was.times(-had))
		// One that asks for no more than before takes the place of an old one.
		more := a.live == nil || !pod.within(was)
		switch {
		case len(r.nodes) == 0:
		case !sized:
			add(&small, a, "A Pod of "+a.name+" "+short(pod, size)+".")
		case on == 0 && lacking != "":
			add(&homeless, a, "No node has the "+lacking+" that a Pod of "+a.name+" asks for.")
		case on == 0 && !a.every:
			add(&homeless, a, "No node takes the Pods of "+a.name+": each is cordoned, tainted or without the labels.")
		case r.runs != nil && full == on && on > 0 && more:
			add(&tight, a, "A Pod of "+a.name+" "+strings.Replace(short(pod, best), " at most", " free at most", 1)+".")
		case r.runs != nil && full > 0 && a.every && more:
			add(&tight, a, strconv.FormatInt(full, 10)+" of "+count(int(on), "node")+" "+number(int(full), "has", "have")+" no room for a Pod of "+a.name+".")
		case ruled(spec):
			unruled = append(unruled, a.id)
		}
	}
	asks = asks.plus(r.freed.times(-1))
	for i := range r.nodes {
		if node := &r.nodes[i]; open[node.Name] {
			has := hasOf(node)
			all, used = all.plus(has), used.plus(taken(node))
			largest = largest.most(has.plus(taken(node).times(-1)))
		}
	}
	left := all.plus(used.times(-1))
	switch {
	case len(r.nodes) == 0:
		c.state, c.text = unknown, "The cluster has no nodes now."
	case len(small) != 0:
		c.state, c.text = fail, strings.Join(aFew(small), " ")
	case len(homeless) != 0:
		c.state, c.text = fail, strings.Join(aFew(homeless), " ")
	case r.runs == nil:
		c.state, c.text, c.needs, c.objects = unknown, "Nobody could read how much of the nodes is taken.", needs, nil
	case len(tight) != 0:
		c.state, c.text = fail, strings.Join(aFew(tight), " ")
	case asks.memory > 0 && asks.memory > left.memory:
		c.state, c.text = fail, "The Pods together ask for "+bytesOf(asks.memory)+" more memory, and "+bytesOf(max(left.memory, 0))+" are free."
	case asks.cpu > 0 && asks.cpu > left.cpu:
		c.state, c.text = fail, "The Pods together ask for "+coresOf(asks.cpu)+" more, and "+coresOf(max(left.cpu, 0))+" are free."
	case asks.pods > 0 && asks.pods > left.pods:
		c.state, c.text = fail, "The change makes "+strconv.FormatInt(asks.pods, 10)+" more Pods, and the nodes have places for "+strconv.FormatInt(max(left.pods, 0), 10)+"."
	case len(unruled) != 0:
		c.state, c.text, c.objects = unknown, "The nodes have room, but some Pods choose their nodes by a rule that was not looked at.", unruled
	}
	part := func(all, used, asks, largest, set int64) map[string]any {
		out := map[string]any{"allocatable": all, "requested": nil, "largest": nil, "asks": asks, "set": set != 0}
		if r.runs != nil {
			out["requested"], out["largest"] = used, max(largest, 0)
		}
		return out
	}
	at := r.at[0]
	if r.runs != nil && r.at[1].Before(at) {
		at = r.at[1]
	}
	return c, map[string]any{
		"nodes": int64(len(open)), "storage": r.storage, "read": stamp(at),
		"cpu": part(all.cpu, used.cpu, asks.cpu, largest.cpu, set.cpu), "memory": part(all.memory, used.memory, asks.memory, largest.memory, set.memory),
	}
}
