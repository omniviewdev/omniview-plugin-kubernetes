package facts

import (
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/runtime"
	psaapi "k8s.io/pod-security-admission/api"
	"k8s.io/pod-security-admission/policy"
)

// What a workload's Pod template is not held to, for the checks that a person turns on: the Pod Security Standards and a memory limit. Both are of the template
// and never of a Pod.
const (
	PodSecurity   = "podSecurity"
	NoMemoryLimit = "noMemoryLimit"
)

// maxStandards is the most workloads of which a connection keeps what the standards said.
const maxStandards = 4096

var (
	standardKinds = map[groupResource]bool{deployments: true, {"apps", "statefulsets"}: true, {"apps", "daemonsets"}: true, {"batch", "cronjobs"}: true}
	limitKinds    = map[groupResource]bool{deployments: true, {"apps", "statefulsets"}: true, {"apps", "daemonsets"}: true}

	podSecurityField   = problemField(PodSecurity, "While the Pod template fails the Pod Security Standards: the names of the checks it fails at restricted, and at baseline.")
	noMemoryLimitField = problemField(NoMemoryLimit, "While a regular container of the Pod template has no memory limit: their names.")

	// The API server's own checks, which cannot fail to be read.
	standards = sync.OnceValue(func() policy.Evaluator {
		evaluator, err := policy.NewEvaluator(policy.DefaultChecks(), nil)
		if err != nil {
			panic(err)
		}
		return evaluator
	})
)

// standardsCache keeps what the standards said of each workload's template, by its UID and generation: a workload changes its status far more often than its
// template, and judging one costs some 36 µs. A connection has its own, which Native.Retire drops.
type standardsCache struct {
	mu sync.Mutex
	// byUID is nil once retired.
	byUID map[string]judgedTemplate
	// evaluated counts the templates that were judged and not found.
	evaluated atomic.Int64
}

type judgedTemplate struct {
	generation int64
	fact       map[string]string
}

func newStandardsCache() *standardsCache { return &standardsCache{byUID: map[string]judgedTemplate{}} }

// of is the fact of a workload's template: nil where it passes restricted, and so baseline too, and empty where it cannot be read. What is said of a template
// that is not stored is not kept, nor taken from what is.
func (c *standardsCache) of(metadata, template map[string]any, stored bool) map[string]string {
	uid := text(metadata, "uid")
	// A workload that gives no generation does not say when its template changes.
	generation, counted := integer(metadata["generation"])
	kept := stored && counted && generation > 0 && uid != ""
	if kept {
		c.mu.Lock()
		entry, found := c.byUID[uid]
		c.mu.Unlock()
		if found && entry.generation == generation {
			return entry.fact
		}
	}
	c.evaluated.Add(1)
	fact := judgeTemplate(template)
	if kept {
		c.mu.Lock()
		defer c.mu.Unlock()
		if c.byUID != nil {
			if len(c.byUID) >= maxStandards {
				clear(c.byUID)
			}
			c.byUID[uid] = judgedTemplate{generation, fact}
		}
	}
	return fact
}

func (c *standardsCache) retire() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.byUID = nil
}

func (c *standardsCache) size() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.byUID)
}

func judgeTemplate(template map[string]any) map[string]string {
	var typed corev1.PodTemplateSpec
	if err := runtime.DefaultUnstructuredConverter.FromUnstructured(template, &typed); err != nil {
		return map[string]string{}
	}
	failed := func(level psaapi.Level) string {
		var names []string
		for _, result := range standards().EvaluatePod(psaapi.LevelVersion{Level: level, Version: psaapi.LatestVersion()}, &typed.ObjectMeta, &typed.Spec) {
			if !result.Allowed {
				names = append(names, result.ForbiddenReason)
			}
		}
		slices.Sort(names)
		return strings.Join(slices.Compact(names), ", ")
	}
	restricted := failed(psaapi.LevelRestricted)
	if restricted == "" {
		return nil
	}
	return map[string]string{"baseline": failed(psaapi.LevelBaseline), "restricted": restricted}
}

// podSecurity puts what the standards say of a template. The values are copied: putProblem cuts them to what a fact holds, and what is kept is read again.
func podSecurity(said map[string]string, facts map[string]resource.FactValue) {
	if said == nil {
		return
	}
	values := make(map[string]string, len(said))
	for level, names := range said {
		values[level] = names
	}
	putProblem(facts, PodSecurity, values)
}

// memoryLimits puts the containers of a template that may use all the memory of their node for as long as the Pod runs: the regular ones and the sidecars. A
// limit on the Pod holds them all.
func memoryLimits(spec map[string]any, facts map[string]resource.FactValue) {
	if hasMemoryLimit(spec) {
		return
	}
	var without []string
	for _, field := range [...]string{"initContainers", "containers"} {
		containers, _ := spec[field].([]any)
		for _, value := range containers {
			container, _ := value.(map[string]any)
			// An init container that ends before the Pod runs is not counted; one that is restarted always is a sidecar.
			if field == "initContainers" && container["restartPolicy"] != "Always" {
				continue
			}
			if !hasMemoryLimit(container) {
				without = append(without, text(container, "name"))
			}
		}
	}
	if len(without) > 0 {
		putProblem(facts, NoMemoryLimit, map[string]string{"containers": strings.Join(without, ", ")})
	}
}

// hasMemoryLimit says whether a container or a Pod is held to some memory. A limit of 0 holds it to none.
func hasMemoryLimit(holder map[string]any) bool {
	resources, _ := holder["resources"].(map[string]any)
	limits, _ := resources["limits"].(map[string]any)
	limit, readable := readQuantity(limits["memory"])
	return limits["memory"] != nil && (!readable || !limit.IsZero())
}
