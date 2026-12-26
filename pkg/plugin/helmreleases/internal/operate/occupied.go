package operate

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	v1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
)

const (
	roomPage = 500
	// maxRoomPages is how many pages of nodes, and of Pods, are read. Of a larger cluster the room is not known.
	maxRoomPages = 10
	// seenFor is how long the plans of a connection share one read. Each choice of a person makes another plan.
	seenFor = 30 * time.Second
	// tooManyFor is how long a cluster that is too large for that is not read again.
	tooManyFor = 10 * time.Minute
)

// occupied is what the plans of a connection read of all its nodes and Pods. No watch keeps it: it is let go of after seenFor.
type occupied struct {
	nodes lent[[]v1.Node]
	pods  lent[*runs]
}

// runs is what all Pods ask for that have a node.
type runs struct {
	used map[string]amounts // by the name of the node
	// of are the Pods of each controller. A Deployment stands for those of its ReplicaSets.
	of map[string]*team
}

// team are the Pods of one controller.
type team struct {
	newest metav1.Time
	each   amounts          // of the newest one
	on     map[string]int64 // how many each node has
}

// lent is one answer of the cluster for the plans of one login. One plan reads it, and the others that come meanwhile wait.
type lent[T any] struct {
	mu      sync.Mutex
	reading chan struct{} // while a plan reads
	session string
	at      time.Time
	is      *T
	tooMany bool // The last read ended with errTooMany.
}

// of answers what was read less than seenFor ago, or reads it. Who leaves takes a read along, and the next one reads again.
func (h *lent[T]) of(ctx context.Context, session string, read func() (T, error)) (T, time.Time, error) {
	for {
		h.mu.Lock()
		if h.is != nil && h.session == session && time.Since(h.at) < seenFor {
			defer h.mu.Unlock()
			return *h.is, h.at, nil
		}
		if h.tooMany && h.session == session && time.Since(h.at) < tooManyFor {
			defer h.mu.Unlock()
			var none T
			return none, time.Time{}, errTooMany
		}
		if other := h.reading; other != nil {
			h.mu.Unlock()
			select {
			case <-other:
				continue
			case <-ctx.Done():
				var none T
				return none, time.Time{}, ctx.Err()
			}
		}
		mine := make(chan struct{})
		h.reading, h.is, h.tooMany = mine, nil, false
		h.mu.Unlock()
		return h.read(session, mine, read)
	}
}

func (h *lent[T]) read(session string, mine chan struct{}, read func() (T, error)) (out T, at time.Time, err error) {
	at = time.Now()
	fine := false
	defer func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.reading = nil; fine {
			h.session, h.at, h.is = session, at, &out
			kept := h.is
			time.AfterFunc(seenFor, func() {
				h.mu.Lock()
				defer h.mu.Unlock()
				if h.is == kept {
					h.is = nil
				}
			})
		}
		if errors.Is(err, errTooMany) {
			h.session, h.at, h.tooMany = session, at, true
		}
		close(mine)
	}()
	out, err = read()
	fine = err == nil
	return out, at, err
}

// nodesOf reads all nodes. Of each only what is looked at stays.
func nodesOf(ctx context.Context, client *core.CoreV1Client) (all []v1.Node, err error) {
	options := metav1.ListOptions{Limit: roomPage}
	for range maxRoomPages {
		page, err := client.Nodes().List(ctx, options)
		if err != nil {
			return nil, err
		}
		for _, node := range page.Items {
			all = append(all, v1.Node{ObjectMeta: metav1.ObjectMeta{Name: node.Name, Labels: node.Labels}, Spec: v1.NodeSpec{Unschedulable: node.Spec.Unschedulable, Taints: node.Spec.Taints}, Status: v1.NodeStatus{Allocatable: node.Status.Allocatable}})
		}
		if options.Continue = page.Continue; options.Continue == "" {
			return all, nil
		}
	}
	return nil, errTooMany
}

// runsOf reads all Pods that did not end, and keeps sums of them.
func runsOf(ctx context.Context, client *core.CoreV1Client) (*runs, error) {
	options := metav1.ListOptions{Limit: roomPage, FieldSelector: "status.phase!=Succeeded,status.phase!=Failed"}
	out := &runs{used: make(map[string]amounts), of: make(map[string]*team)}
	for range maxRoomPages {
		page, err := client.Pods("").List(ctx, options)
		if err != nil {
			return nil, err
		}
		for i := range page.Items {
			out.count(&page.Items[i])
		}
		if options.Continue = page.Continue; options.Continue == "" {
			return out, nil
		}
	}
	return nil, errTooMany
}

func (r *runs) count(pod *v1.Pod) {
	node := pod.Spec.NodeName
	if node == "" {
		return
	}
	asks := asksOf(&pod.Spec)
	r.used[node] = r.used[node].plus(asks)
	owner := metav1.GetControllerOf(pod)
	if owner == nil {
		return
	}
	kind, name := owner.Kind, owner.Name
	if hash := pod.Labels["pod-template-hash"]; kind == "ReplicaSet" && hash != "" {
		if of, ok := strings.CutSuffix(name, "-"+hash); ok {
			kind, name = "Deployment", of
		}
	}
	key := teamOf(kind, types.NamespacedName{Namespace: pod.Namespace, Name: name})
	t := r.of[key]
	if t == nil {
		t = &team{on: make(map[string]int64, 1)}
		r.of[key] = t
	}
	if t.on[node]++; !pod.CreationTimestamp.Before(&t.newest) {
		t.newest, t.each = pod.CreationTimestamp, asks
	}
}

func teamOf(kind string, name types.NamespacedName) string { return kind + "/" + name.String() }
