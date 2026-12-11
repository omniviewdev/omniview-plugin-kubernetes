package resource

import (
	"context"
	"errors"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	rbacv1 "k8s.io/api/rbac/v1"
	rbacclient "k8s.io/client-go/kubernetes/typed/rbac/v1"
)

const (
	workloadRBACCacheEntries     = 8
	workloadRBACMaxActive        = 4
	workloadRBACNamespaceWatches = 8
	workloadRBACCacheTTL         = 10 * time.Second
	workloadRBACPartialTTL       = 3 * time.Second
	workloadRBACPublishDelay     = time.Second
)

type workloadRBACKey struct {
	subject  workloadServiceAccount
	scope    workloadRBACScope
	scopeKey string
}

type workloadRBACRead struct {
	ready    chan struct{}
	expires  time.Time
	revision uint64
	snapshot *workloadRBACSnapshot
	err      error
}

type workloadRBACWatchKey struct {
	cluster   bool
	namespace string
}

type workloadRBACWatchState struct{ healthy [2]bool }

// An observation belongs to one admitted namespace scope of one connection
// generation. Changing the scope cancels its reads and stops its watches.
type workloadRBACState struct {
	ctx        context.Context
	cancel     context.CancelFunc
	epoch      uint64
	mu         sync.Mutex
	revision   atomic.Uint64
	publishing bool
	active     int
	cache      map[workloadRBACKey]*workloadRBACRead
	watches    map[workloadRBACWatchKey]*workloadRBACWatchState
}

func newWorkloadRBACState(epoch uint64) *workloadRBACState {
	ctx, cancel := context.WithCancel(context.Background())
	return &workloadRBACState{ctx: ctx, cancel: cancel, epoch: epoch}
}

func (s *workloadRBACState) retire() {
	if s != nil {
		s.cancel()
	}
}

func (s *workloadRBACState) factRevision() string {
	if s == nil {
		return ""
	}
	return strconv.FormatUint(s.epoch, 10) + ":" + strconv.FormatUint(s.revision.Load(), 10)
}

func changedWorkloadRBAC() error {
	return resourcev2.NewError("RESET_REQUIRED", "The workload RBAC scope or rules changed; start again")
}

func (s *workloadRBACState) read(ctx context.Context, client rbacclient.RbacV1Interface, subject workloadServiceAccount, selection workloadRBACSelection, fresh bool) (*workloadRBACSnapshot, uint64, error) {
	key := workloadRBACKey{subject: subject, scope: selection.scope, scopeKey: selection.key}
	for ctx.Err() == nil {
		s.mu.Lock()
		revision := s.revision.Load()
		previous := s.cache[key]
		if previous != nil && previous.expires.IsZero() && previous.revision == revision {
			s.mu.Unlock()
			select {
			case <-ctx.Done():
				return nil, 0, ctx.Err()
			case <-previous.ready:
				if s.revision.Load() != revision {
					return nil, 0, changedWorkloadRBAC()
				}
				if errors.Is(previous.err, context.Canceled) || errors.Is(previous.err, context.DeadlineExceeded) {
					// The joined request lost its lease, but this one still has its own.
					continue
				}
				return previous.snapshot, revision, previous.err
			}
		}
		if previous != nil && previous.revision == revision && !fresh && time.Now().Before(previous.expires) {
			s.mu.Unlock()
			return previous.snapshot, revision, nil
		}
		if s.active == workloadRBACMaxActive {
			s.mu.Unlock()
			return nil, 0, resourcev2.NewError("RESOURCE_LIMIT", "Too many workload RBAC observations are in progress")
		}
		if s.cache == nil {
			s.cache = make(map[workloadRBACKey]*workloadRBACRead)
		} else if previous == nil && len(s.cache) == workloadRBACCacheEntries {
			var oldestKey workloadRBACKey
			var oldest time.Time
			for candidate, entry := range s.cache {
				if !entry.expires.IsZero() && (oldest.IsZero() || entry.expires.Before(oldest)) {
					oldestKey, oldest = candidate, entry.expires
				}
			}
			delete(s.cache, oldestKey)
		}
		entry := &workloadRBACRead{ready: make(chan struct{}), revision: revision}
		s.cache[key] = entry
		s.active++
		s.mu.Unlock()

		result, err := resolveWorkloadRBAC(ctx, client, subject, selection)
		ttl := workloadRBACCacheTTL
		if result != nil && len(result.issues) != 0 {
			ttl = workloadRBACPartialTTL
		}
		s.mu.Lock()
		s.active--
		if err == nil && (s.ctx.Err() != nil || s.revision.Load() != revision) {
			result, err = nil, changedWorkloadRBAC()
		}
		entry.snapshot, entry.err, entry.expires = result, err, time.Now().Add(ttl)
		if err != nil && s.cache[key] == entry {
			delete(s.cache, key)
		}
		close(entry.ready)
		s.mu.Unlock()
		return result, revision, err
	}
	return nil, 0, ctx.Err()
}

// Share the cheap metadata streams across workload tabs and leave the native
// resourcers' full object informers alone. No new source is opened on page,
// search, role filter, or cell interaction. Namespace streams are capped.
func (p *kubernetesProvider) watchWorkloadRBAC(ctx context.Context, route resourcev2.AccessRoute, generation *nativeCatalogGeneration, s *workloadRBACState, selection workloadRBACSelection, observation *workloadRBACSnapshot, subject workloadServiceAccount) bool {
	if generation.client.MetadataClient == nil || s.ctx.Err() != nil {
		return true
	}
	session, _ := resourcev2.SessionFromContext(ctx)
	watchContext := resourcev2.WithSession(s.ctx, session)
	s.mu.Lock()
	defer s.mu.Unlock()
	start := func(key workloadRBACWatchKey) bool {
		if watcher := s.watches[key]; watcher != nil {
			return watcher.healthy[0] && watcher.healthy[1]
		}
		if s.watches == nil {
			s.watches = make(map[workloadRBACWatchKey]*workloadRBACWatchState)
		}
		if key.namespace != "" {
			count := len(s.watches)
			if s.watches[workloadRBACWatchKey{cluster: true}] != nil {
				count--
			}
			if s.watches[workloadRBACWatchKey{}] != nil {
				count--
			}
			if count >= workloadRBACNamespaceWatches {
				return false
			}
		}
		watcher := &workloadRBACWatchState{}
		s.watches[key] = watcher
		go p.runWorkloadRBACWatch(watchContext, route, generation, s, key, watcher)
		return false
	}
	complete := start(workloadRBACWatchKey{cluster: true})
	namespaces := selection.bindings
	if len(namespaces) == 1 && namespaces[0] == "" && slices.Contains(observation.issues, workloadRBACIssue{
		object: workloadRBACObject{kind: "RoleBinding"}, reason: "forbidden",
	}) {
		// The bounded reader fell back to the workload's namespace.
		namespaces = []string{subject.namespace}
	}
	if len(namespaces) != 0 && namespaces[0] != "" {
		if broad := s.watches[workloadRBACWatchKey{}]; broad != nil && broad.healthy[0] && broad.healthy[1] {
			return !complete
		}
	}
	for _, namespace := range namespaces {
		key := workloadRBACWatchKey{namespace: namespace}
		if !start(key) {
			complete = false
			if s.watches[key] == nil {
				break // Remaining namespaces cannot get a watch either.
			}
		}
	}
	return !complete
}

func (p *kubernetesProvider) runWorkloadRBACWatch(ctx context.Context, route resourcev2.AccessRoute, generation *nativeCatalogGeneration, scope *workloadRBACState, key workloadRBACWatchKey, state *workloadRBACWatchState) {
	_ = p.WithClient(ctx, route, func(ctx context.Context, client *clients.ClientSet) error {
		if client != generation.client {
			return nil
		}
		current, err := p.snapshot(route)
		if err != nil || current.workloadRBAC != scope {
			return nil
		}
		ctx, cancel := client.StreamContext(ctx)
		defer cancel()
		resources := [...]string{"roles", "rolebindings"}
		if key.cluster {
			resources = [...]string{"clusterroles", "clusterrolebindings"}
		}
		var watches sync.WaitGroup
		for i, name := range resources {
			watches.Go(func() {
				resource := client.MetadataClient.Resource(rbacv1.SchemeGroupVersion.WithResource(name))
				watchNativeMetadata(ctx, resource.Namespace(key.namespace), func() {
					p.changeWorkloadRBAC(ctx, route, scope, nil)
				}, func(healthy bool) {
					p.changeWorkloadRBAC(ctx, route, scope, func() bool {
						if state.healthy[i] == healthy {
							return false
						}
						state.healthy[i] = healthy
						return true
					})
				})
			})
		}
		watches.Wait()
		return nil
	})
}

func (p *kubernetesProvider) changeWorkloadRBAC(ctx context.Context, route resourcev2.AccessRoute, s *workloadRBACState, stateChanged func() bool) {
	s.mu.Lock()
	if stateChanged != nil && !stateChanged() {
		s.mu.Unlock()
		return
	}
	s.revision.Add(1)
	if s.publishing {
		s.mu.Unlock()
		return
	}
	s.publishing = true
	s.mu.Unlock()
	go func() {
		timer := time.NewTimer(workloadRBACPublishDelay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
		case <-timer.C:
		}
		s.mu.Lock()
		s.publishing = false
		s.mu.Unlock()
		if ctx.Err() != nil {
			return
		}
		if current, err := p.snapshot(route); err == nil && current.workloadRBAC == s {
			p.invalidateConnectionFacts(ctx, route.Connection)
		}
	}()
}
