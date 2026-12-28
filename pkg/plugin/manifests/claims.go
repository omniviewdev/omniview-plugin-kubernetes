package manifests

import (
	"cmp"
	"slices"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

var claimKind = cluster.Kind{Resource: "persistentvolumeclaims"}

// volumes is what an object says of the claims that hold its data: the names that its Pods mount, and for a
// StatefulSet the names of the templates it makes one of for each Pod.
type volumes struct{ mounted, made []string }

func volumesOf(o Object, found *unstructured.Unstructured) (v volumes) {
	if !o.keepsVolumes() {
		return v
	}
	path := []string{"spec", "template", "spec", "volumes"}
	switch o.Kind {
	case "Pod":
		path = []string{"spec", "volumes"}
	case "CronJob":
		path = []string{"spec", "jobTemplate", "spec", "template", "spec", "volumes"}
	}
	for _, value := range listAt(found.Object, path...) {
		volume, _ := value.(map[string]any)
		if name := textAt(volume, "persistentVolumeClaim", "claimName"); name != "" {
			v.mounted = append(v.mounted, name)
		}
	}
	if o.Kind == "StatefulSet" && o.group() == "apps" {
		for _, value := range listAt(found.Object, "spec", "volumeClaimTemplates") {
			template, _ := value.(map[string]any)
			if name := textAt(template, "metadata", "name"); name != "" {
				v.made = append(v.made, name)
			}
		}
	}
	return v
}

// keepsVolumes says that the kind has Pods, whose volumes are known by what it states. An operator's own kind can make some too, and says nothing of it.
func (o Object) keepsVolumes() bool {
	return o.RunsPods() || o.group() == "batch" && o.Kind == "CronJob"
}

// hidesVolumes says that nobody knows what the object mounts, because it was not read.
func (o *LiveObject) hidesVolumes() bool {
	return o.keepsVolumes() && o.State != Observed && o.State != Absent && o.State != NotServed
}

// has says whether a claim of this name is one of them. The names that a StatefulSet gives are "template-set-number",
// and Kubernetes keeps those of Pods that are gone.
func (v volumes) has(set, claim string) bool {
	return slices.Contains(v.mounted, claim) || slices.ContainsFunc(v.made, func(template string) bool {
		number, ok := strings.CutPrefix(claim, template+"-"+set+"-")
		n, err := strconv.ParseUint(number, 10, 31)
		return ok && err == nil && strconv.FormatUint(n, 10) == number
	})
}

// claimQueries answers where claims have to be followed: nowhere for a release that keeps no data.
func claimQueries(objects []LiveObject) (queries []cluster.Query) {
	for i := range objects {
		o := &objects[i]
		if q := (cluster.Query{Kind: claimKind, Namespace: o.Namespace}); (o.served.Kind == claimKind || len(o.volumes.mounted)+len(o.volumes.made) > 0) && !slices.Contains(queries, q) {
			queries = append(queries, q)
		}
	}
	return queries
}

// claims finds the claims of the objects: those of the manifest, and those that their Pods use.
func (a *Around) claims(b *board, objects []LiveObject) {
	for i := range objects {
		if o := &objects[i]; o.hidesVolumes() {
			a.Claims.lacks(o.Namespace, gap{needs: o.Needs, reason: cmp.Or(o.Reason, "Not every workload was read.")})
		}
	}
	for _, q := range claimQueries(objects) {
		found, g := b.within(q.Kind, q.Namespace)
		if !g.none() {
			a.Claims.lacks(q.Namespace, g)
			continue
		}
		a.Claims.read = true
		there := make(map[string]bool, len(found))
		for _, s := range found {
			name := s.object.GetName()
			there[name] = true
			by, manifest := usersOf(name, q.Namespace, objects)
			if !manifest && by == "" {
				continue
			}
			item := map[string]any{
				"name": name, "namespace": q.Namespace, "manifest": manifest, "usedBy": by,
				"phase": Clip(textAt(s.object.Object, "status", "phase"), MaxText), "deleting": s.object.GetDeletionTimestamp() != nil,
				// What it has, else what it asks for.
				"size": cmp.Or(textAt(s.object.Object, "status", "capacity", "storage"), textAt(s.object.Object, "spec", "resources", "requests", "storage")),
			}
			if class := textAt(s.object.Object, "spec", "storageClassName"); class != "" {
				item["class"] = class
			}
			a.Claims.add(item)
		}
		// Its Pods wait for a claim that is not there.
		for i := range objects {
			o := &objects[i]
			if o.Namespace != q.Namespace || o.Owner == Other {
				continue
			}
			for _, name := range o.volumes.mounted {
				if !there[name] {
					there[name] = true
					_, manifest := usersOf(name, q.Namespace, objects)
					a.Claims.add(map[string]any{"name": name, "namespace": q.Namespace, "manifest": manifest, "usedBy": o.Kind + "/" + o.Name, "phase": "Missing", "deleting": false, "size": ""})
				}
			}
		}
	}
}

// usersOf answers the first of the objects that mounts a claim, and whether the claim itself is one of them.
func usersOf(claim, namespace string, objects []LiveObject) (by string, manifest bool) {
	for i := range objects {
		switch o := &objects[i]; {
		case o.Namespace != namespace || o.Owner == Other:
		case o.served.Kind == claimKind && o.Name == claim:
			manifest = true
		case by == "" && o.volumes.has(o.Name, claim):
			by = o.Kind + "/" + o.Name
		}
	}
	return by, manifest
}
