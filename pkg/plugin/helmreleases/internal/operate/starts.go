package operate

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	release "helm.sh/helm/v4/pkg/release/v1"
	v1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/uuid"
	"k8s.io/apimachinery/pkg/util/validation"
	core "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/client-go/metadata"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// What Pods wait for once a change is made, and what no dry run of their workload finds: the class of a volume, the
// objects that they name, and whether the cluster admits them at all.

const (
	// answersWithin is the time for all of these questions together. They are asked beside the rest of the plan.
	answersWithin = 5 * time.Second
	// maxStarts is how many names, and how many templates, are asked for.
	maxStarts = 100
)

// starts are the checks, in the order in which their questions are sent. When time runs out, the first ones count most.
// Those about room go before all of them, because they take the longest.
var starts = []struct{ id, passed, open string }{
	{"storageClass", "Every volume has its storage class.", "Nobody could read whether the volumes have their storage class."},
	{"ingressClass", "Every Ingress has its class.", "Nobody could read whether an ingress class is there."},
	{"named", "Every Secret and ConfigMap that the Pods name is there.", "Nobody could read whether every Secret and ConfigMap that the Pods name is there."},
	{"pods", "The cluster admits a Pod of every template.", ""},
}

// need is one thing that Pods wait for.
type need struct {
	// check is the id of the check that tells it.
	check string
	by    []string // the ids of the objects that need it
	names []string // and what they are called
	// askers are the workloads that a Pod of a trial stands for.
	askers []*asker
	ask    func(context.Context, *need) finding
}

// called are the objects that need it, in a sentence.
func (n *need) called() string {
	if len(n.names) > 1 {
		return n.names[0] + " and " + count(len(n.names)-1, "other")
	}
	return n.names[0]
}

// finding is what the cluster says of a need. The zero value is that nobody knows.
type finding struct {
	state, text string
	// missing is the id of what is not there.
	missing string
	needs   string
	// grave says that nothing starts without it, as far as anybody can know. It is no reason to refuse a change: only the
	// cluster knows all that can still fill the place.
	grave bool
}

// starting are the questions on their way.
type starting struct {
	needs    []*need
	found    []finding
	over     []*need        // that were too many to ask for
	more     map[string]int // how many of each check these are
	asked    map[string]int // how many of each check are
	room     *room
	leave    context.CancelFunc
	done     chan struct{}
	panicked any
}

// asksWhatPodsNeed sends the questions, and returns at once. tells waits for the answers, and leaves has to be called.
func (w *work) asksWhatPodsNeed() (*starting, error) {
	out := &starting{asked: make(map[string]int), more: make(map[string]int), room: &room{seen: w.seen, session: w.from.Session()}, done: make(chan struct{})}
	if err := out.collect(w); err != nil {
		return nil, err
	}
	if len(out.room.askers) != 0 {
		reads, err := out.room.reads(w.reads.config, w.reads)
		if err != nil {
			return nil, err
		}
		out.needs = append(out.needs, reads...)
	}
	rank := func(n *need) int {
		return slices.IndexFunc(starts, func(it struct{ id, passed, open string }) bool { return it.id == n.check })
	}
	slices.SortStableFunc(out.needs, func(a, b *need) int { return cmp.Compare(rank(a), rank(b)) })
	ctx, cancel := context.WithTimeout(w.ctx, answersWithin)
	out.leave, out.found = cancel, make([]finding, len(out.needs))
	go func() {
		defer close(out.done)
		defer func() { out.panicked = recover() }()
		_ = each(ctx, len(out.needs), func(i int) { out.found[i] = out.needs[i].ask(ctx, out.needs[i]) }) // What has no answer is not known.
	}()
	return out, nil
}

// leaves ends the questions, and waits until the last one let go of the connection.
func (s *starting) leaves() {
	s.leave()
	<-s.done
}

// tells answers the checks. One that nothing is asked for is left out.
func (s *starting) tells(w *work) {
	<-s.done
	if s.panicked != nil {
		panic(s.panicked) // In the goroutine of the plan, which can end with it.
	}
	for _, about := range starts {
		c := check{id: about.id, state: pass, text: about.passed, live: true}
		var failed, open, unknowns []string
		for _, n := range s.over {
			if n.check == about.id {
				open = append(open, n.by...)
			}
		}
		for i, n := range s.needs {
			if n.check != about.id {
				continue
			}
			switch it := s.found[i]; it.state {
			case pass:
			case fail:
				failed, c.objects = append(failed, it.text), append(c.objects, n.by...)
				c.grave = c.grave || it.grave
				if it.missing != "" {
					c.missing = append(c.missing, it.missing)
				}
			default:
				open = append(open, n.by...)
				if it.text != "" && !slices.Contains(unknowns, it.text) {
					unknowns = append(unknowns, it.text)
				}
				if it.needs != "" && !slices.Contains(c.needs, it.needs) {
					c.needs = append(c.needs, it.needs)
				}
			}
		}
		if s.asked[about.id] == 0 {
			continue
		}
		slices.Sort(open)
		open = slices.Compact(open)
		slices.Sort(c.missing)
		c.missing = slices.Compact(c.missing)
		unsure := cmp.Or(strings.Join(aFew(unknowns), " "), about.open)
		if n := s.more[about.id]; n != 0 {
			unsure += " " + count(n, "other") + " beyond the first " + strconv.Itoa(maxStarts) + " were not asked for."
		}
		if about.id == "pods" {
			unsure = "The API server did not try a Pod of " + count(len(open), "template") + "."
			if len(unknowns) != 0 {
				unsure += " " + strings.Join(aFew(unknowns), " ")
			}
		}
		switch {
		case len(failed) != 0:
			c.state, c.text = fail, strings.Join(aFew(failed), " ")
			if len(open) != 0 {
				c.text += " " + unsure
			}
			c.needs = nil // The page says what is missing. What nobody may read stands in the text.
		case len(open) != 0:
			c.state, c.text, c.objects = unknown, unsure, open
		}
		slices.Sort(c.objects)
		c.objects = slices.Compact(c.objects)
		w.say(c)
	}
	if len(s.room.askers) != 0 {
		var needs []string
		for i, n := range s.needs {
			if n.check == "room" && s.found[i].needs != "" {
				needs = append(needs, s.found[i].needs)
			}
		}
		var c check
		c, w.roomFound = s.room.tells(needs)
		w.say(c)
	}
}

// aFew are the sentences that a check has room for.
func aFew(texts []string) []string {
	if len(texts) > maxNamed {
		return append(slices.Clone(texts[:maxNamed]), "And "+count(len(texts)-maxNamed, "other")+".")
	}
	return texts
}

// asks notes a need, or that there are too many of its kind.
func (s *starting) asks(n *need) {
	if s.asked[n.check] == maxStarts {
		s.over = append(s.over, n)
		s.more[n.check]++
		return
	}
	s.asked[n.check]++
	s.needs = append(s.needs, n)
}

// collect reads from the manifest what there is to ask. Nothing of the cluster is asked here.
func (s *starting) collect(w *work) error {
	objects, err := core.NewForConfigAndClient(w.reads.config, w.reads.client)
	if err != nil {
		return err
	}
	tries, err := core.NewForConfigAndClient(w.dry.getter.config, w.dry.getter.client)
	if err != nil {
		return err
	}
	meta, err := metadata.NewForConfigAndClient(metadata.ConfigFor(w.reads.config), &http.Client{Transport: w.reads.client.Transport})
	if err != nil {
		return err
	}
	at := &collecting{work: w, starting: s, objects: objects, tries: tries, meta: meta, actions: make(map[string]*object), makes: make(map[string]bool), early: make(map[string]bool), had: make(map[string]bool), goes: make(map[string]bool), spaces: make(map[string]bool), byNeed: make(map[string]*need)}
	for _, o := range w.objects {
		at.actions[o.id] = o
		of := manifests.Entry{Object: o.Object}
		for _, place := range placesOf(of, w.key) {
			at.had[place], at.goes[place] = o.exists, o.action == remove
		}
	}
	_, entries := idsOf(w.target.Manifest, w.key.Namespace)
	hooks := make(map[string]bool)
	before := make(map[string]bool)
	for _, event := range []release.HookEvent{w.op.pre, w.op.post} {
		for _, h := range hooksFor(w.target, event) {
			_, found := idsOf(h.Manifest, w.key.Namespace)
			for _, e := range found {
				if !hooks[e.ID()] {
					hooks[e.ID()], before[e.ID()] = true, event == w.op.pre
					entries = append(entries, e)
				}
			}
		}
	}
	if w.fresh != nil && w.fresh.makesNamespace() {
		at.spaces[w.key.Namespace] = true
	}
	for _, e := range entries {
		for _, place := range placesOf(e, w.key) {
			at.makes[place], at.early[place] = true, before[e.ID()]
		}
		if group(e)+"/"+e.Kind == "/PersistentVolume" {
			var volume v1.PersistentVolume
			if body, err := json.Marshal(e.Fields); err == nil && json.Unmarshal(body, &volume) == nil {
				volume.Status.Phase = v1.VolumeAvailable
				at.volumes = append(at.volumes, volume)
			}
		}
		if o := at.actions[e.ID()]; group(e) == "" && e.Kind == "Namespace" && o != nil && o.action == create {
			at.spaces[e.Name] = true
		}
		at.hear(e)
	}
	for _, o := range w.objects {
		if of := (manifests.Entry{Object: o.Object, Fields: o.is}); o.action == remove {
			if spec, err := specOf(podIn(of)); err == nil {
				n, _ := podsOf(of)
				s.room.freed = s.room.freed.plus(asksOf(&spec).times(n))
			}
		}
	}
	for _, e := range entries {
		if o := at.actions[e.ID()]; hooks[e.ID()] || o != nil && (o.action == create || o.action == change) {
			at.one(e, o, before[e.ID()])
		}
	}
	return nil
}

type collecting struct {
	*work
	*starting
	objects, tries *core.CoreV1Client
	meta           metadata.Interface
	actions        map[string]*object // by the id

	// The next are by placesOf.
	makes map[string]bool // what comes with this change
	early map[string]bool // of these, what a hook makes before everything else
	had   map[string]bool // what is there now
	goes  map[string]bool // what this change deletes

	spaces  map[string]bool // the namespaces that come with it
	volumes []v1.PersistentVolume
	byNeed  map[string]*need
	// said is what programs are told by the chart. Any of them can make an object of a name that stands there, and one that
	// looks after objects of its own kind (strange) can make one of any name.
	said    []string
	strange bool

	free  shared[*v1.PersistentVolumeList]
	first sync.Once // One Pod goes ahead of all others.
	// kept says that the server made a Pod although it was only asked.
	kept atomic.Bool
}

// shared is an answer that more than one question needs. It is read once.
type shared[T any] struct {
	once sync.Once
	is   T
	err  error
}

func (s *shared[T]) of(read func() (T, error)) (T, error) {
	s.once.Do(func() { s.is, s.err = read() })
	return s.is, s.err
}

// placesOf names an object by its group, kind, namespace and name, and without the namespace, for what is in none.
func placesOf(e manifests.Entry, key Key) []string {
	of := group(e) + "/" + e.Kind + "/"
	return []string{of + home(e, key) + "/" + e.Name, of + "/" + e.Name}
}

// comes says that something is there only after this change.
func (c *collecting) comes(place string) bool { return c.makes[place] && !c.had[place] }

// hear keeps the texts by which something else can make an object: notes for a program, those of a custom object, the logins
// that an Ingress asks for, and what containers are started with.
func (c *collecting) hear(e manifests.Entry) {
	c.listen(mapAt(mapAt(e.Fields, "metadata"), "annotations"))
	if e.Kind != definition && custom(&object{Object: e.Object}) {
		c.strange = true
		return
	}
	if e.Kind == "Ingress" {
		c.listen(mapAt(e.Fields, "spec")["tls"])
	}
	c.listen(mapAt(templateIn(e), "metadata")["annotations"])
	for _, list := range []string{"initContainers", "containers"} {
		for _, container := range listAt(podIn(e), list) {
			c.listen(container["command"])
			c.listen(container["args"])
			for _, variable := range listAt(container, "env") {
				c.listen(variable["value"])
			}
		}
	}
}

func (c *collecting) listen(value any) {
	switch value := value.(type) {
	case string:
		c.said = append(c.said, value)
	case []any:
		for _, it := range value {
			c.listen(it)
		}
	case map[string]any:
		for _, it := range value {
			c.listen(it)
		}
	}
}

// hears says whether something else can make an object of this name: it stands in one of these texts, and not as a part of a
// longer one, or the chart has objects that only an operator understands.
func (c *collecting) hears(name string) bool {
	if c.strange {
		return true
	}
	inName := func(b byte) bool {
		return b == '-' || b == '.' || b >= '0' && b <= '9' || b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z'
	}
	return slices.ContainsFunc(c.said, func(text string) bool {
		for from := 0; ; {
			at := strings.Index(text[from:], name)
			if at < 0 {
				return false
			}
			at += from
			end := at + len(name)
			if (at == 0 || !inName(text[at-1])) && (end == len(text) || !inName(text[end])) {
				return true
			}
			from = at + 1
		}
	})
}

// wants notes that an object needs something. Many can need the same, which is asked once.
func (c *collecting) wants(check, what string, e manifests.Entry, ask func(context.Context, *need) finding) *need {
	n := c.byNeed[check+" "+what]
	if n == nil {
		n = &need{check: check, ask: ask}
		c.byNeed[check+" "+what] = n
		defer c.asks(n)
	}
	if !slices.Contains(n.by, e.ID()) {
		n.by, n.names = append(n.by, e.ID()), append(n.names, manifests.Clip(e.Kind+"/"+e.Name, 200))
	}
	return n
}

func (c *collecting) one(e manifests.Entry, o *object, before bool) {
	spec, _ := e.Fields["spec"].(map[string]any)
	fresh := o == nil || o.action == create
	switch group(e) + "/" + e.Kind {
	case "/PersistentVolumeClaim":
		if fresh {
			c.claim(e, e.Fields, "")
			c.room.claims(e.Fields, 1)
		}
	case "networking.k8s.io/Ingress":
		var live map[string]any
		if o != nil {
			live, _ = o.is["spec"].(map[string]any)
		}
		c.route(e, spec, live)
	case "apps/StatefulSet":
		templates, _ := spec["volumeClaimTemplates"].([]any)
		for _, t := range templates {
			if template, ok := t.(map[string]any); ok && fresh {
				c.claim(e, template, textAt(template, "metadata", "name")+"-"+e.Name+"-0")
				c.room.claims(template, whole(spec["replicas"], 1))
			}
		}
	}
	template := templateIn(e)
	pod, _ := template["spec"].(map[string]any)
	if pod == nil {
		return
	}
	for _, v := range listAt(pod, "volumes") {
		if claim, _ := mapAt(v, "ephemeral")["volumeClaimTemplate"].(map[string]any); claim != nil {
			c.claim(e, claim, "")
		}
	}
	c.names(e, pod, before)
	var asks *asker
	if o != nil { // The Pods of a hook are gone when the others come.
		var live map[string]any
		if o.action == change {
			live = o.is
		}
		asks = c.room.weighs(e, live, home(e, c.key))
	}
	if e.Kind == "Pod" || spec["replicas"] != nil && whole(spec["replicas"], 1) == 0 {
		return // It was tried itself, or there is none.
	}
	c.pod(e, template, pod, fresh, asks)
}

func mapAt(of map[string]any, name string) map[string]any {
	out, _ := of[name].(map[string]any)
	return out
}

func textAt(of map[string]any, in, name string) string {
	out, _ := mapAt(of, in)[name].(string)
	return out
}

func listAt(of map[string]any, name string) (out []map[string]any) {
	all, _ := of[name].([]any)
	for _, it := range all {
		if fields, ok := it.(map[string]any); ok {
			out = append(out, fields)
		}
	}
	return out
}

// isName says that an API server can have an object of this name. Another one it refuses itself.
func isName(name string) bool { return len(validation.IsDNS1123Subdomain(name)) == 0 }

var (
	storageClasses = schema.GroupVersionResource{Group: "storage.k8s.io", Version: "v1", Resource: "storageclasses"}
	ingressClasses = schema.GroupVersionResource{Group: "networking.k8s.io", Version: "v1", Resource: "ingressclasses"}
)

// unread is a finding of a read that was not answered.
func unread(err error, needs string) finding {
	if apierrors.IsForbidden(err) {
		return finding{needs: needs}
	}
	return finding{}
}

// claim needs its class, the default one, or a volume that is made by hand. since is the name of a claim that can be left from
// before, which has its volume.
func (c *collecting) claim(e manifests.Entry, claim map[string]any, since string) {
	spec := mapAt(claim, "spec")
	if text, _ := spec["volumeName"].(string); text != "" {
		return
	}
	class, named := spec["storageClassName"].(string)
	if old := textIn(claim, "annotations", "volume.beta.kubernetes.io/storage-class"); old != "" {
		class, named = old, true
	}
	if named && class == "" || !isName(class) && named { // It waits for a volume that a person makes.
		return
	}
	if place := "storage.k8s.io/StorageClass//" + class; named && c.makes[place] {
		c.wants("storageClass", class, e, passes)
		return
	}
	var asks v1.PersistentVolumeClaim
	if body, err := json.Marshal(claim); err != nil || json.Unmarshal(body, &asks) != nil {
		return
	}
	asks.Name, asks.Namespace = cmp.Or(since, e.Name), home(e, c.key)
	what := []string{class, e.ID(), asks.Name}
	if since != "" {
		what = append(what, since)
	}
	c.wants("storageClass", strings.Join(what, " "), e, func(ctx context.Context, n *need) finding { return c.storage(ctx, n, &asks, class, named, since) })
}

func passes(context.Context, *need) finding { return finding{state: pass} }

// standard looks for the class that is the default one.
func (c *collecting) standard(ctx context.Context, of schema.GroupVersionResource, marks []string, none finding) finding {
	page, err := c.meta.Resource(of).List(ctx, metav1.ListOptions{Limit: 500})
	if err != nil {
		return unread(err, "list "+of.Resource+"."+of.Group)
	}
	for _, class := range page.Items {
		if slices.ContainsFunc(marks, func(mark string) bool { return class.Annotations[mark] == "true" }) {
			return finding{state: pass}
		}
	}
	if page.Continue != "" {
		return finding{}
	}
	return none
}

// storage says whether a claim finds its class, or something in its place: its volume from before, or one that a person or the
// chart made.
func (c *collecting) storage(ctx context.Context, n *need, claim *v1.PersistentVolumeClaim, class string, named bool, since string) finding {
	none := finding{state: fail, text: "The cluster has no default storage class, and a volume of " + n.called() + " names none."}
	if named {
		none = finding{state: fail, grave: true, missing: "storage.k8s.io/StorageClass//" + class, text: "Storage class " + class + " is missing, so the volumes of " + n.called() + " stay pending."}
		_, err := c.meta.Resource(storageClasses).Get(ctx, class, metav1.GetOptions{})
		if err == nil && !c.goes["storage.k8s.io/StorageClass//"+class] {
			return finding{state: pass}
		}
		if err != nil && !apierrors.IsNotFound(err) {
			return unread(err, "get storageclasses.storage.k8s.io")
		}
	} else if it := c.standard(ctx, storageClasses, []string{"storageclass.kubernetes.io/is-default-class", "storageclass.beta.kubernetes.io/is-default-class"}, none); it.state != fail {
		return it
	}
	if slices.ContainsFunc(c.volumes, func(v v1.PersistentVolume) bool { return suits(&v, claim, class) }) {
		return finding{state: pass}
	}
	if since != "" && !c.spaces[claim.Namespace] {
		_, err := c.meta.Resource(v1.SchemeGroupVersion.WithResource("persistentvolumeclaims")).Namespace(claim.Namespace).Get(ctx, since, metav1.GetOptions{})
		if err == nil {
			return finding{state: pass}
		}
		if !apierrors.IsNotFound(err) {
			return unread(err, "get persistentvolumeclaims")
		}
	}
	volumes, err := c.free.of(func() (*v1.PersistentVolumeList, error) {
		return c.objects.PersistentVolumes().List(ctx, metav1.ListOptions{Limit: 500})
	})
	if err != nil {
		return unread(err, "list persistentvolumes")
	}
	if slices.ContainsFunc(volumes.Items, func(v v1.PersistentVolume) bool {
		return !c.goes["/PersistentVolume//"+v.Name] && suits(&v, claim, class)
	}) {
		return finding{state: pass}
	}
	if volumes.Continue != "" {
		return finding{}
	}
	if named && c.hears(class) {
		return finding{text: "Storage class " + class + " is not there yet. Something in the chart can make it."}
	}
	return none
}

// suits says whether a claim can have this volume.
func suits(v *v1.PersistentVolume, claim *v1.PersistentVolumeClaim, class string) bool {
	if own := v.Spec.ClaimRef; own != nil && (own.Name != claim.Name || own.Namespace != claim.Namespace) || own == nil && v.Status.Phase != v1.VolumeAvailable {
		return false
	}
	asks, mode := claim.Spec, func(m *v1.PersistentVolumeMode) v1.PersistentVolumeMode {
		if m == nil {
			return v1.PersistentVolumeFilesystem
		}
		return *m
	}
	if v.Spec.StorageClassName != class || mode(v.Spec.VolumeMode) != mode(asks.VolumeMode) || v.Spec.Capacity.Storage().Cmp(*asks.Resources.Requests.Storage()) < 0 {
		return false
	}
	for _, access := range asks.AccessModes {
		if !slices.Contains(v.Spec.AccessModes, access) {
			return false
		}
	}
	if asks.Selector == nil {
		return true
	}
	selector, err := metav1.LabelSelectorAsSelector(asks.Selector)
	return err == nil && selector.Matches(labels.Set(v.Labels))
}

// route needs its class. One that it has already is not asked for again.
func (c *collecting) route(e manifests.Entry, spec, live map[string]any) {
	class, named := spec["ingressClassName"].(string)
	was, had := live["ingressClassName"].(string)
	if live != nil && class == was && named == had || textIn(e.Fields, "annotations", "kubernetes.io/ingress.class") != "" { // Only a controller knows what that names.
		return
	}
	switch {
	case !named:
		c.wants("ingressClass", "", e, func(ctx context.Context, _ *need) finding {
			return c.standard(ctx, ingressClasses, []string{"ingressclass.kubernetes.io/is-default-class"}, finding{text: "The cluster has no default ingress class. Some controllers take an Ingress without one."})
		})
	case !isName(class):
	case c.makes["networking.k8s.io/IngressClass//"+class]:
		c.wants("ingressClass", class, e, passes)
	default:
		c.wants("ingressClass", class, e, func(ctx context.Context, n *need) finding {
			_, err := c.meta.Resource(ingressClasses).Get(ctx, class, metav1.GetOptions{})
			switch {
			case err == nil && !c.goes["networking.k8s.io/IngressClass//"+class]:
				return finding{state: pass}
			case err == nil || apierrors.IsNotFound(err):
				if c.hears(class) {
					return finding{text: "Ingress class " + class + " is not there yet. Something in the chart can make it."}
				}
				return finding{state: fail, missing: "networking.k8s.io/IngressClass//" + class, text: "Ingress class " + class + " is missing, so nothing serves " + n.called() + "."}
			}
			return unread(err, "get ingressclasses.networking.k8s.io")
		})
	}
}

// names are the Secrets and ConfigMaps without which no container of the Pod starts, and those with the logins for its images.
// What the chart makes itself is none of them, but for a hook that runs before that. before says that this is one.
func (c *collecting) names(e manifests.Entry, pod map[string]any, before bool) {
	namespace, login := home(e, c.key), false
	wants := func(kind string, of map[string]any, key string) {
		name, _ := of[key].(string)
		place := "/" + kind + "/" + namespace + "/" + name
		if of["optional"] == true || name == "" || !isName(name) || kind == "ConfigMap" && name == "kube-root-ca.crt" || c.makes[place] && (!before || c.early[place]) {
			return
		}
		what, login := fmt.Sprint(kind, " ", namespace, " ", name, " ", before, login), login
		c.wants("named", what, e, func(ctx context.Context, n *need) finding {
			return c.there(ctx, n, kind, namespace, name, before, login)
		})
	}
	login = true
	for _, s := range listAt(pod, "imagePullSecrets") {
		wants("Secret", s, "name")
	}
	login = false
	for _, list := range []string{"initContainers", "containers"} {
		for _, container := range listAt(pod, list) {
			for _, v := range listAt(container, "env") {
				from := mapAt(v, "valueFrom")
				wants("Secret", mapAt(from, "secretKeyRef"), "name")
				wants("ConfigMap", mapAt(from, "configMapKeyRef"), "name")
			}
			for _, v := range listAt(container, "envFrom") {
				wants("Secret", mapAt(v, "secretRef"), "name")
				wants("ConfigMap", mapAt(v, "configMapRef"), "name")
			}
		}
	}
	for _, v := range listAt(pod, "volumes") {
		wants("Secret", mapAt(v, "secret"), "secretName")
		wants("ConfigMap", mapAt(v, "configMap"), "name")
		for _, s := range listAt(mapAt(v, "projected"), "sources") {
			wants("Secret", mapAt(s, "secret"), "name")
			wants("ConfigMap", mapAt(s, "configMap"), "name")
		}
	}
}

// there asks for the name of an object, and never for what is in it.
func (c *collecting) there(ctx context.Context, n *need, kind, namespace, name string, before, login bool) finding {
	resource, id := strings.ToLower(kind)+"s", "/"+kind+"/"+namespace+"/"+name
	if !c.spaces[namespace] && (before || !c.goes[id]) {
		_, err := c.meta.Resource(v1.SchemeGroupVersion.WithResource(resource)).Namespace(namespace).Get(ctx, name, metav1.GetOptions{})
		if err == nil {
			return finding{state: pass}
		}
		if !apierrors.IsNotFound(err) {
			return unread(err, "get "+resource)
		}
	}
	out := finding{state: fail, missing: id, text: kind + "/" + name + " is missing in " + namespace + "."}
	switch {
	case c.makes[id]:
		out.text = kind + "/" + name + " comes only after " + n.called() + ", which needs it."
	case c.hears(name):
		return finding{text: kind + "/" + name + " is not there yet. Something in the chart can make it."}
	case c.goes[id] && !before:
		out.text = "This change deletes " + kind + "/" + name + ", and " + n.called() + " still names it."
	case login:
		out.text = kind + "/" + name + " with a login for images is missing in " + namespace + ". A public image starts without it."
	}
	return out
}

// pod has the API server say whether it admits what a controller makes of a template. The controller asks only after the
// change, and then no Pod comes and nobody is told. Equal templates are asked for once.
func (c *collecting) pod(e manifests.Entry, template, spec map[string]any, fresh bool, asks *asker) {
	namespace := home(e, c.key)
	what, err := json.Marshal([]any{namespace, e.APIVersion, e.Kind, template, mapAt(e.Fields, "spec")["volumeClaimTemplates"], fresh})
	if err != nil {
		return
	}
	sum := sha256.Sum256(what)
	n := c.wants("pods", string(sum[:]), e, func(ctx context.Context, n *need) finding {
		if late := c.late(namespace, spec); late != "" {
			return finding{text: "Its " + late + " comes with this change."}
		}
		body, err := likely(e, template, spec, namespace)
		if err != nil {
			return finding{}
		}
		return c.tried(ctx, n, namespace, body, fresh)
	})
	if asks != nil {
		n.askers = append(n.askers, asks)
	}
}

// late is what the Pod needs to be asked for and what comes only with this change. With another one in its place the answer
// would be about another Pod.
func (c *collecting) late(namespace string, spec map[string]any) string {
	name := func(field string) string { text, _ := spec[field].(string); return text }
	switch {
	case c.spaces[namespace]:
		return "namespace"
	case c.comes("/ServiceAccount/" + namespace + "/" + cmp.Or(name("serviceAccountName"), name("serviceAccount"))):
		return "service account"
	case c.comes("scheduling.k8s.io/PriorityClass//" + name("priorityClassName")):
		return "priority class"
	case c.comes("node.k8s.io/RuntimeClass//" + name("runtimeClassName")):
		return "runtime class"
	}
	return ""
}

// tried sends a Pod as a dry run. The first one goes alone: a server that kept it, which none should, gets no other.
func (c *collecting) tried(ctx context.Context, n *need, namespace string, body []byte, fresh bool) finding {
	first, out := false, finding{}
	c.first.Do(func() { first, out = true, c.sent(ctx, n, namespace, body, fresh) })
	if !first && !c.kept.Load() {
		out = c.sent(ctx, n, namespace, body, fresh)
	}
	if c.kept.Load() {
		return finding{text: "The API server kept a Pod in " + namespace + " that it was only asked about."}
	}
	return out
}

func (c *collecting) sent(ctx context.Context, n *need, namespace string, body []byte, fresh bool) finding {
	// The transport of a plan adds the mark of a dry run as well, and the one below it sends no write without that.
	answer := c.tries.RESTClient().Post().Namespace(namespace).Resource("pods").Param("dryRun", metav1.DryRunAll).SetHeader("Content-Type", "application/json").Body(body).Do(ctx)
	if err := answer.Error(); err != nil {
		return notAdmitted(err, n.called(), fresh)
	}
	text, _ := answer.Raw()
	if versionOf(text) != "" { // What is not kept has none.
		c.kept.Store(true)
		return finding{}
	}
	var made v1.Pod
	if json.Unmarshal(text, &made) == nil {
		for _, a := range n.askers { // With what the cluster adds: the defaults of the namespace, and containers of its own.
			a.tried = &made.Spec
		}
	}
	return finding{state: pass}
}

// likely is the Pod that a controller makes of a template.
func likely(e manifests.Entry, template, spec map[string]any, namespace string) ([]byte, error) {
	given, spec := mapAt(template, "metadata"), maps.Clone(spec)
	version, kind := e.APIVersion, e.Kind
	switch kind { // Which have one more object between them and the Pod.
	case "Deployment":
		kind = "ReplicaSet"
	case "CronJob":
		kind = "Job"
	}
	if claims := listAt(mapAt(e.Fields, "spec"), "volumeClaimTemplates"); len(claims) != 0 && e.Kind == "StatefulSet" {
		var volumes []any
		taken := make(map[string]bool)
		for _, claim := range claims {
			volume := textAt(claim, "metadata", "name")
			taken[volume] = true
			volumes = append(volumes, map[string]any{"name": volume, "persistentVolumeClaim": map[string]any{"claimName": volume + "-" + e.Name + "-0"}})
		}
		for _, v := range listAt(spec, "volumes") {
			if name, _ := v["name"].(string); !taken[name] {
				volumes = append(volumes, v)
			}
		}
		spec["volumes"] = volumes
	}
	name := e.Name[:min(len(e.Name), 50)] + "-"
	metadata := map[string]any{
		"generateName": name, "namespace": namespace,
		// Policies tell a Pod of a controller from one that a person made. A server that kept it would also delete it for this.
		"ownerReferences": []any{map[string]any{"apiVersion": version, "kind": kind, "name": e.Name, "uid": string(uuid.NewUUID()), "controller": true}},
	}
	if labels := given["labels"]; labels != nil {
		metadata["labels"] = labels
	}
	if notes := given["annotations"]; notes != nil {
		metadata["annotations"] = notes
	}
	return json.Marshal(map[string]any{"apiVersion": "v1", "kind": "Pod", "metadata": metadata, "spec": spec})
}

var (
	podLevel   = regexp.MustCompile(`violates PodSecurity "(baseline|restricted):`)
	policyName = regexp.MustCompile(`ValidatingAdmissionPolicy '([A-Za-z0-9][A-Za-z0-9.-]{0,252})' with binding`)
	// podRules are what the standards name.
	podRules = []string{
		"allowPrivilegeEscalation", "capabilities", "host namespaces", "hostPath", "hostPort", "hostProcess", "privileged", "procMount", "runAsNonRoot", "runAsUser", "seccompProfile", "seLinuxOptions", "sysctls",
	}
)

// notAdmitted says why the Pods of a workload are not admitted. It says nothing where the refusal can be about the question and not
// about the Pod.
func notAdmitted(err error, name string, fresh bool) finding {
	var status apierrors.APIStatus
	if !errors.As(err, &status) {
		return finding{}
	}
	answer := status.Status()
	text, refused := answer.Message, func(why string) finding {
		return finding{state: fail, text: "Pods of " + name + " are refused. " + why}
	}
	if level := podLevel.FindStringSubmatch(text); level != nil {
		said := "Pod Security " + level[1] + " does not admit the Pods of " + name
		if rules := slices.DeleteFunc(slices.Clone(podRules), func(rule string) bool { return !strings.Contains(text, rule) }); len(rules) != 0 {
			said += ": " + strings.Join(rules, ", ")
		}
		return finding{state: fail, text: said + "."}
	}
	if policy := policyName.FindStringSubmatch(text); policy != nil {
		return refused("The admission policy " + policy[1] + " refuses it.")
	}
	told := explain(err, "pods")
	switch {
	case told.denied && answer.Reason == metav1.StatusReasonForbidden:
		return finding{needs: "create pods"}
	case answer.Code >= 500, told.untried, told.denied:
	case webhookName.MatchString(text):
		return refused(told.text)
	case answer.Reason != metav1.StatusReasonForbidden:
	case !fresh && strings.Contains(text, "exceeded quota"): // The Pods of now have their share of it.
	default:
		return refused(told.text)
	}
	return finding{}
}
