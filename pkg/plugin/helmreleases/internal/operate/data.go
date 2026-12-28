package operate

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"

	v1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/scheme"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/metadata"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

const definition = "CustomResourceDefinition"

// risk is something that a plan does to an object and that can take data with it.
type risk struct {
	id, name, namespace, uid string
	// deleted says that the object goes. Another one is only changed.
	deleted bool
	// direct says that data goes with the object itself.
	direct bool
	// custom says that an operator, which nobody here knows, can answer to the object.
	custom bool
	// claims are the beginnings of the names of the claims that a set drops, from the first of its replicas on that goes.
	claims []string
	first  int64
}

// loss is what is known of the data that goes with a change.
type loss struct {
	ids, names []string // what goes
	open       []string // what can hold data or let it go, in words, because nobody can tell
	openIDs    []string
	uids       map[string]string // of what is there, by the id
	along      []string          // volumes that go too, or of which nobody could read whether they do
	kept       int               // volumes that stay without their claim
	unsure     int               // volumes of which that is not known
	ofPods     bool
}

func (l *loss) add(id, name string) {
	if !slices.Contains(l.ids, id) {
		l.ids, l.names = append(l.ids, id), append(l.names, name)
	}
}

// is notes which object an id stands for.
func (l *loss) is(id, uid string) {
	if uid == "" || id == "" {
		return
	}
	if l.uids == nil {
		l.uids = make(map[string]string)
	}
	l.uids[id] = uid
}

func (l *loss) doubt(id, words string) {
	if !slices.Contains(l.open, words) {
		l.open = append(l.open, words)
		if id != "" {
			l.openIDs = append(l.openIDs, id)
		}
	}
}

func (l loss) some() bool { return len(l.ids) != 0 || len(l.open) != 0 }

// same says whether a person who accepted one of two would have seen the other.
func (l loss) same(other loss) bool {
	a, b := slices.Clone(l.ids), slices.Clone(other.ids)
	c, d := slices.Clone(l.open), slices.Clone(other.open)
	for _, of := range [][]string{a, b, c, d} {
		slices.Sort(of)
	}
	return slices.Equal(a, b) && slices.Equal(c, d) && maps.Equal(l.uids, other.uids) && l.within(other)
}

// within says that a person who accepted another loss accepted all of this one, with its volumes.
func (l loss) within(accepted loss) bool {
	return l.in(accepted) && !slices.ContainsFunc(l.along, func(name string) bool { return !slices.Contains(accepted.along, name) })
}

const dataChanged = "The data that goes with this changed since the plan was made."

// said names all of it for a sentence.
func (l loss) said() string {
	var parts []string
	if len(l.names) != 0 {
		parts = append(parts, "Deletes "+list(l.names)+" and the data in it.")
	}
	if len(l.open) != 0 {
		parts = append(parts, "Nobody can tell what goes with "+list(l.open)+".")
	}
	return strings.Join(parts, " ")
}

func (l loss) volumes() string {
	switch {
	case l.unsure != 0:
		return "Nobody could read what happens to " + count(l.unsure, "volume") + " of these claims."
	case l.kept != 0:
		return count(l.kept, "volume") + number(l.kept, " stays", " stay") + " without a claim, by the reclaim policy. The others are deleted."
	}
	return "The volumes are deleted with their claims, and no rollback brings data back."
}

func custom(o *object) bool { return !scheme.Scheme.Recognizes(gvkOf(o.APIVersion, o.Kind)) }

func riskOf(o *object, deleted bool) (risk, bool) {
	r := risk{id: o.id, name: o.name(), namespace: o.Namespace, uid: o.who.uid, deleted: deleted, custom: custom(o) && o.Kind != definition}
	spec, _ := o.is["spec"].(map[string]any)
	templates, _ := spec["volumeClaimTemplates"].([]any)
	if deleted {
		switch o.Kind {
		case "PersistentVolumeClaim", "PersistentVolume", "Namespace", definition:
			r.direct = true
		case "StatefulSet":
			policy, _ := spec["persistentVolumeClaimRetentionPolicy"].(map[string]any)
			r.direct = len(templates) != 0 && policy["whenDeleted"] == "Delete"
		}
		return r, true
	}
	if o.Kind != "StatefulSet" || r.custom {
		return r, r.custom
	}
	next, _ := o.after["spec"].(map[string]any)
	policy, _ := next["persistentVolumeClaimRetentionPolicy"].(map[string]any)
	status, _ := o.is["status"].(map[string]any)
	from, to := max(whole(spec["replicas"], 1), whole(status["replicas"], 0)), whole(next["replicas"], 1)
	if to >= from || policy["whenScaled"] != "Delete" {
		return r, false
	}
	ordinals, _ := next["ordinals"].(map[string]any)
	r.first = whole(ordinals["start"], 0) + to
	r.claims = claimsOf(o.is, o.Name)
	return r, len(r.claims) != 0
}

// claimsOf answers the beginnings of the names of the claims that a set makes.
func claimsOf(set map[string]any, name string) (starts []string) {
	spec, _ := set["spec"].(map[string]any)
	templates, _ := spec["volumeClaimTemplates"].([]any)
	for _, t := range templates {
		template, _ := t.(map[string]any)
		metadata, _ := template["metadata"].(map[string]any)
		of, _ := metadata["name"].(string)
		starts = append(starts, of+"-"+name+"-")
	}
	return starts
}

func whole(value any, otherwise int64) int64 {
	if n, ok := value.(json.Number); ok {
		if out, err := n.Int64(); err == nil {
			return out
		}
	}
	return otherwise
}

// drops says whether a set lets go of a claim when it shrinks.
func (r risk) drops(claim string) bool {
	return slices.ContainsFunc(r.claims, func(start string) bool {
		ordinal, ok := strings.CutPrefix(claim, start)
		n, err := strconv.ParseInt(ordinal, 10, 64)
		return ok && err == nil && n >= r.first
	})
}

// owners follows who owns an object.
type owners struct {
	ctx    context.Context
	reads  *getter
	meta   metadata.Interface
	risks  map[string]risk // by uid
	known  map[string]fate
	ofPods bool
}

// fate is what becomes of an object when the plan is done.
type fate int

const (
	stays fate = iota
	goes
	perhaps
)

// of answers what becomes of an object with these owners. The cluster deletes it when none of them is left.
func (o *owners) of(namespace string, references []metav1.OwnerReference, depth int) fate {
	if len(references) == 0 {
		return stays
	}
	out := goes
	for _, r := range references {
		switch o.one(namespace, r, depth) {
		case stays:
			return stays
		case perhaps:
			out = perhaps
		}
	}
	return out
}

func (o *owners) one(namespace string, r metav1.OwnerReference, depth int) (out fate) {
	uid := string(r.UID)
	if known, ok := o.risks[uid]; ok {
		switch {
		case known.deleted:
			return goes
		case known.custom:
			return perhaps
		}
		return stays
	}
	if known, ok := o.known[uid]; ok {
		return known
	}
	if r.Kind == "Pod" && r.APIVersion == "v1" {
		o.ofPods = true // The claim of a volume that lives as long as its Pod.
		return stays
	}
	defer func() { o.known[uid] = out }()
	if depth == 0 {
		return perhaps
	}
	mapper, err := o.reads.ToRESTMapper()
	if err != nil {
		return perhaps
	}
	kind := gvkOf(r.APIVersion, r.Kind)
	mapping, err := mapper.RESTMapping(kind.GroupKind(), kind.Version)
	if err != nil {
		return perhaps
	}
	var in metadata.ResourceInterface = o.meta.Resource(mapping.Resource)
	if mapping.Scope.Name() == "namespace" {
		in = o.meta.Resource(mapping.Resource).Namespace(namespace)
	}
	held, err := in.Get(o.ctx, r.Name, metav1.GetOptions{})
	switch {
	case apierrors.IsNotFound(err), err == nil && held.UID != r.UID:
		return goes // It is gone already.
	case err != nil:
		return perhaps
	}
	return o.of(namespace, held.OwnerReferences, depth-1)
}

const (
	maxOwners = 6
	// maxVolumes are looked at. More of them are told as not known.
	maxVolumes = 50
)

// losses answers what data goes with a change: what holds it, the claims that a set lets go of, and the claims that
// belong to something that is deleted, over as many owners as there are.
func losses(ctx context.Context, reads *getter, key Key, risks []risk) (loss, error) {
	var out loss
	if len(risks) == 0 {
		return out, nil
	}
	objects, err := core.NewForConfigAndClient(reads.config, reads.client)
	if err != nil {
		return out, err
	}
	meta, err := metadata.NewForConfigAndClient(metadata.ConfigFor(reads.config), &http.Client{Transport: reads.client.Transport})
	if err != nil {
		return out, err
	}
	chain := &owners{ctx: ctx, reads: reads, meta: meta, risks: make(map[string]risk), known: make(map[string]fate)}
	namespaces := []string{key.Namespace}
	for _, r := range risks {
		if r.uid != "" {
			chain.risks[r.uid] = r
		}
		if r.namespace != "" && !slices.Contains(namespaces, r.namespace) {
			namespaces = append(namespaces, r.namespace)
		}
		switch {
		case r.direct:
			out.add(r.id, r.name)
			out.is(r.id, r.uid)
		case r.deleted && r.custom:
			out.doubt(r.id, r.name)
			out.is(r.id, r.uid)
		}
	}
	var volumes []string
	for _, namespace := range namespaces {
		options := metav1.ListOptions{Limit: 500}
		for {
			page, err := objects.PersistentVolumeClaims(namespace).List(ctx, options)
			if apierrors.IsForbidden(err) {
				out.doubt("", "the volume claims of "+namespace+", which this login may not list")
				for _, r := range risks {
					if len(r.claims) != 0 && r.namespace == namespace {
						out.add(r.id, "claims of "+r.name)
						out.is(r.id, r.uid)
					}
				}
				break
			}
			if err != nil {
				return out, err
			}
			for _, claim := range page.Items {
				id, name := "/PersistentVolumeClaim/"+claim.Namespace+"/"+claim.Name, "PersistentVolumeClaim/"+claim.Name
				own, itself := chain.risks[string(claim.UID)]
				var what fate
				switch {
				case itself && own.deleted:
					id, name, what = own.id, own.name, goes
				case slices.ContainsFunc(risks, func(r risk) bool { return r.namespace == claim.Namespace && r.drops(claim.Name) }):
					what = goes
				default:
					what = chain.of(claim.Namespace, claim.OwnerReferences, maxOwners)
				}
				switch what {
				case goes:
					out.add(id, name)
					out.is(id, string(claim.UID))
					if claim.Spec.VolumeName != "" {
						volumes = append(volumes, claim.Spec.VolumeName)
					}
				case perhaps:
					out.doubt(id, name)
					out.is(id, string(claim.UID))
				}
			}
			if options.Continue = page.Continue; options.Continue == "" {
				break
			}
		}
	}
	for i, name := range volumes {
		if i >= maxVolumes {
			out.unsure += len(volumes) - i
			out.along = append(out.along, volumes[i:]...)
			break
		}
		volume, err := objects.PersistentVolumes().Get(ctx, name, metav1.GetOptions{})
		switch {
		case ctx.Err() != nil:
			return out, ctx.Err()
		case err != nil:
			out.unsure++
			out.along = append(out.along, name)
		case volume.Spec.PersistentVolumeReclaimPolicy == v1.PersistentVolumeReclaimRetain:
			out.kept++
		default:
			out.along = append(out.along, name)
		}
	}
	out.ofPods = chain.ofPods
	return out, nil
}

// data asks for a yes of its own when data goes, or when nobody can tell.
func (w *work) data() error {
	for _, o := range w.objects {
		if o.action != remove && o.action != change {
			continue
		}
		if r, ok := riskOf(o, o.action == remove); ok {
			w.risks = append(w.risks, r)
		}
	}
	// Helm deletes the object of a hook that is there already, whatever its resource policy says.
	for _, h := range w.hooks {
		if h.exists && h.Kind != definition {
			r, _ := riskOf(h.object, true)
			w.risks = append(w.risks, r)
		}
	}
	var err error
	if w.lost, err = losses(w.ctx, w.reads, w.key, w.risks); err != nil {
		return err
	}
	state := check{id: "deletesData", state: pass, blocks: true, text: "Nothing that Omniview knows to hold data is deleted by this."}
	if w.lost.some() || w.undone.some() {
		state.objects = slices.Concat(w.lost.ids, w.lost.openIDs, w.undone.ids, w.undone.openIDs)
		state.text = w.lost.said()
		if w.undone.some() {
			undo := "rolled back"
			if w.op == installs {
				undo = "uninstalled"
			}
			state.text = strings.TrimSpace(state.text + " When it fails and is " + undo + ": " + w.undone.said())
		}
		anew := w.namedAnew(&state, "no yes to data loss can hold. Set a fixed name in the values, or keep the release after a failure.")
		yes := !anew && w.gives(&state, w.lost.told(), w.undone.told())
		state.blocks = !yes
		if len(w.lost.open)+len(w.undone.open) != 0 {
			state.state, state.insists = unknown, true
		} else if !yes {
			state.state = fail
		}
		if yes {
			state.text += " This was accepted."
		} else if !anew {
			state.text += " This needs a yes of its own."
		}
	}
	w.say(state)
	return nil
}

func (w *work) warnOfData() {
	if w.undone.some() {
		id, text := "rollbackDeletesData", "A rollback after a failure deletes data"
		if w.op == installs {
			id, text = "uninstallDeletesData", "An uninstall after a failure deletes data"
		}
		w.warnings = append([]warning{{id, text, w.undone.said(), append(slices.Clone(w.undone.ids), w.undone.openIDs...)}}, w.warnings...)
	}
	if !w.lost.some() {
		return
	}
	text := "Deletes " + list(w.lost.names)
	if len(w.lost.names) == 0 {
		text = "Can delete data"
	}
	detail := w.lost.said()
	if len(w.lost.ids) != 0 {
		detail += " " + w.lost.volumes()
	}
	w.warnings = append([]warning{{"deletesData", text, detail, append(slices.Clone(w.lost.ids), w.lost.openIDs...)}}, w.warnings...)
}

// told is all of it for the digest of a yes.
func (l loss) told() []any {
	out := []any{}
	for _, all := range [][]string{l.ids, l.open, l.along} {
		all = slices.Clone(all)
		slices.Sort(all)
		out = append(out, all)
	}
	return append(out, l.uids)
}

// claimsNow notes which of the claims that a loss names are there already. A later one of the same name is another.
func (w *work) claimsNow(l *loss) error {
	const kind = "/PersistentVolumeClaim/"
	namespaces := make(map[string]bool)
	for _, id := range l.ids {
		if at, _, ok := strings.Cut(strings.TrimPrefix(id, kind), "/"); ok && at != "" && strings.HasPrefix(id, kind) {
			namespaces[at] = true
		}
	}
	if len(namespaces) == 0 {
		return nil
	}
	objects, err := core.NewForConfigAndClient(w.reads.config, w.reads.client)
	if err != nil {
		return err
	}
	for namespace := range namespaces {
		options := metav1.ListOptions{Limit: 500}
		for {
			page, err := objects.PersistentVolumeClaims(namespace).List(w.ctx, options)
			if apierrors.IsForbidden(err) {
				break // Then nothing is deleted after a failure either.
			}
			if err != nil {
				return err
			}
			for _, claim := range page.Items {
				if id := kind + claim.Namespace + "/" + claim.Name; slices.Contains(l.ids, id) {
					l.is(id, string(claim.UID))
				}
			}
			if options.Continue = page.Continue; options.Continue == "" {
				break
			}
		}
	}
	return nil
}

// asked is what the question of the host shows of the loss.
func (l loss) asked() string {
	var parts []string
	if len(l.names) != 0 {
		parts = append(parts, strings.Join(l.names, ", "))
	}
	if len(l.open) != 0 {
		parts = append(parts, "not known: "+strings.Join(l.open, ", "))
	}
	return manifests.Clip(strings.Join(parts, "; "), 2000)
}
