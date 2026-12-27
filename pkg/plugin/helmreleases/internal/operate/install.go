package operate

import (
	"context"
	"encoding/json"
	"path"
	"slices"
	"strconv"
	"strings"

	"helm.sh/helm/v4/pkg/chart/common"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	chartutil "helm.sh/helm/v4/pkg/chart/v2/util"
	"helm.sh/helm/v4/pkg/kube"
	release "helm.sh/helm/v4/pkg/release/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"

	sdk "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/host"
	masking "github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/releases"
	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// Uninstall takes away what an install made when it fails.
const Uninstall = "uninstall"

// NewRelease is what a person decides about a release that is not there yet.
type NewRelease struct {
	CreateNamespace, SkipDefinitions bool
	// CopyOf is the release that this one is made after. A run says it, so that whoever plans it again plans a copy.
	CopyOf *CopySource
}

// CopySource names a release in a connection of the plugin.
type CopySource struct{ Connection, Namespace, Name string }

// What a plan does with a definition of the crds folder.
const (
	leave = "leave"
	skip  = "skip"
)

const (
	existing    = "exists"
	missing     = "missing"
	terminating = "terminating"

	definitionVersion = "apiextensions.k8s.io/v1"
)

// fresh is what only the planning of an install has.
type fresh struct {
	NewRelease
	namespace string // its state
	// taken is the newest record of the name, and in is the kind of its store.
	taken *mark
	in    string
	notes string
	// brought are the kinds of the definitions that this install makes.
	brought map[schema.GroupKind]broughtKind
	stays   []string
}

type broughtKind struct {
	plural     string
	namespaced bool
	served     []string
}

func (f *fresh) makesNamespace() bool { return f.namespace == missing && f.CreateNamespace }

// PlanInstall answers what an install would do, and changes nothing. storage is the store that Helm is set to.
func (o *Operations) PlanInstall(ctx context.Context, from host.Connection, key Key, options Options, asked Upgrade) (map[string]any, error) {
	if err := chartutil.ValidateReleaseName(key.Name); err != nil {
		return nil, invalid("name", "Use at most 53 small letters, digits, - and ., with a letter or digit at both ends.")
	}
	if asked.Source.Kind == FromRelease {
		return nil, invalid("source", "Choose where the chart comes from: a repository or a registry.")
	}
	if err := asked.valid(); err != nil {
		return nil, err
	}
	return o.plan(ctx, from, &work{key: key, op: installs, Options: options, made: o.Run(key), fresh: &fresh{NewRelease: *options.New}, upgrade: &upgrade{Upgrade: asked, asked: []any{asked}, charts: from}})
}

// openNew looks for the name in both stores. It is free only when neither has it.
func (w *work) openNew() error {
	stores, err := newStores(w.reads)
	if err != nil {
		return err
	}
	for _, s := range stores {
		stored, err := s.marks(w.ctx, w.key.Name)
		if s.kind == w.Storage {
			w.store = s
		} else {
			w.other, err = besidesOf(s, stored, err)
		}
		if apierrors.IsForbidden(err) { // The class for a missing right would show the words of the host alone.
			return refusal("INVALID_REQUEST", "storage", "This login may not list "+s.resource()+" in "+w.key.Namespace+".")
		}
		if err != nil {
			return err
		}
		if len(stored) != 0 && (w.fresh.taken == nil || s.kind == w.Storage) {
			w.fresh.taken, w.fresh.in = &stored[0], s.kind
		}
	}
	w.who, err = whoami(w.ctx, w.reads)
	return err
}

func (w *work) lookNew(running bool) error {
	f := w.fresh
	name := check{id: "name", state: pass, blocks: true, text: "No release has this name in " + w.key.Namespace + "."}
	switch {
	case running:
		name.state, name.text = fail, "Omniview changes a release of this name now."
	case f.taken != nil && f.taken.status == "uninstalled":
		name.state, name.text = fail, "The history of an uninstalled release has this name."
	case f.taken != nil:
		name.state, name.text = fail, "A release has this name: r"+strconv.Itoa(f.taken.revision)+" is "+manifests.Clip(f.taken.status, 40)+"."
	}
	w.say(name)
	if f.taken == nil {
		w.saysOther()
	}
	if err := w.home(); err != nil {
		return err
	}
	if err := w.compose(); err != nil {
		return err
	}
	if w.target == nil || name.state == fail || slices.ContainsFunc(w.checks, func(c check) bool { return c.stops() && c.accept == "" }) {
		return nil
	}
	ok, err := w.newDefinitions()
	if err != nil || !ok {
		return err
	}
	infos, waiting, ok, err := w.builtNew()
	if err != nil || !ok {
		return err
	}
	if err := fits("chart", len(infos)+len(waiting)); err != nil {
		return err
	}
	if slices.ContainsFunc(infos, tooLong) {
		return sdk.NewError("RESOURCE_LIMIT", "The chart has an object with a longer name than Kubernetes takes.")
	}
	if err := w.compareNew(infos, waiting); err != nil {
		return err
	}
	asked, err := w.asksWhatPodsNeed()
	if err != nil {
		return err
	}
	defer asked.leaves()
	if err := w.newHooks(); err != nil {
		return err
	}
	w.takesAway()
	if err := w.claimsNow(&w.undone); err != nil {
		return err
	}
	if err := w.access(); err != nil {
		return err
	}
	if f.makesNamespace() {
		w.say(check{id: "storage", state: unknown, blocks: true, text: "The namespace comes with this install, so storing the record could not be tried."})
	} else {
		w.recordFits()
	}
	if err := w.data(); err != nil {
		return err
	}
	w.reaches()
	w.warn()
	w.besideNew()
	asked.tells(w)
	return nil
}

// home looks for the namespace.
func (w *work) home() error {
	f := w.fresh
	state := check{id: "namespace", state: pass, blocks: true, text: "The namespace exists."}
	client, err := newStores(w.reads)
	if err != nil {
		return err
	}
	phase, err := client[0].home(w.ctx)
	switch {
	case apierrors.IsNotFound(err):
		if f.namespace = missing; f.CreateNamespace {
			state.text = "This install makes the namespace. Nothing removes it again."
		} else {
			state.state, state.text = fail, "The namespace does not exist. Create it with the install, or choose another."
		}
	case apierrors.IsForbidden(err):
		f.namespace, state.state, state.text = unknown, unknown, "This login may not read the namespace."
	case err != nil:
		return err
	case phase == "Terminating":
		f.namespace, state.state, state.text = terminating, fail, "The namespace is being deleted. Wait until it is gone."
	default:
		f.namespace = existing
	}
	w.say(state)
	return nil
}

// newDefinitions says what becomes of the definitions of the crds folder, and has the API server try those that are made.
func (w *work) newDefinitions() (bool, error) {
	f, u := w.fresh, w.upgrade
	f.brought = make(map[schema.GroupKind]broughtKind)
	state := check{id: "crds", state: pass, blocks: true, text: "The chart has no definitions in its crds folder."}
	makes, unread, blind := 0, []string{}, []string{}
	refusals := make([]told, len(u.crds))
	untried := make([]bool, len(u.crds))
	infos := make([]kube.ResourceList, len(u.crds))
	for i, c := range u.crds {
		c.action = leave
		switch {
		case c.state == unknown:
			unread = append(unread, c.name)
		case c.state != missing:
		case f.SkipDefinitions:
			c.action = skip
		default:
			c.action = create
			makes++
			body, err := json.Marshal(c.stated)
			if err != nil {
				return false, err
			}
			if infos[i], err = build(w.dry.client, string(body), false); err != nil {
				refusals[i] = explain(err, "customresourcedefinitions")
				continue
			}
			group, kind := kindOf(c.stated)
			f.brought[group] = kind
		}
	}
	if err := each(w.ctx, len(u.crds), func(i int) {
		if infos[i] == nil {
			return
		}
		if _, err := w.dry.client.Create(infos[i], kube.ClientCreateOptionServerSideApply(false, false)); err != nil {
			refusals[i] = explain(err, "customresourcedefinitions")
			untried[i] = refusals[i].untried
		}
	}); err != nil {
		return false, err
	}
	if len(u.crds) != 0 {
		state.text = "Definitions: " + strconv.Itoa(makes) + " made, " + strconv.Itoa(len(u.crds)-makes) + " left as they are."
	}
	for i, c := range u.crds {
		id := definitionID(c.name)
		switch {
		case refusals[i].text == "":
		case untried[i]:
			blind = append(blind, c.name)
			if state.state == pass {
				state.state, state.text = unknown, "The API server did not try "+c.name+"."
			}
			state.objects = append(state.objects, id)
		default:
			state.state, state.text = fail, c.name+" cannot be made. "+refusals[i].text
			state.objects = append(state.objects, id)
			if refusals[i].denied {
				state.needs = []string{"create customresourcedefinitions.apiextensions.k8s.io"}
			}
		}
	}
	if len(unread) != 0 && state.state == pass {
		state.state, state.text = unknown, "Nobody could read "+list(unread)+". It is left as it is."
	}
	if len(blind) != 0 && state.state != fail {
		w.needsYes(&state, "No dry run of "+strings.Join(blind, ", "))
	}
	w.say(state)
	return state.state != fail, nil
}

func definitionID(name string) string {
	return "apiextensions.k8s.io/" + definition + "//" + name
}

// kindOf answers the kind that a definition brings.
func kindOf(stated map[string]any) (schema.GroupKind, broughtKind) {
	spec, _ := stated["spec"].(map[string]any)
	names, _ := spec["names"].(map[string]any)
	group, _ := spec["group"].(string)
	kind, _ := names["kind"].(string)
	plural, _ := names["plural"].(string)
	out := broughtKind{plural: plural, namespaced: spec["scope"] == "Namespaced"}
	versions, _ := spec["versions"].([]any)
	for _, v := range versions {
		version, _ := v.(map[string]any)
		if name, _ := version["name"].(string); version["served"] == true && name != "" {
			out.served = append(out.served, name)
		}
	}
	return schema.GroupKind{Group: group, Kind: kind}, out
}

// builtNew has Helm read the manifest, but for the objects of kinds that this install brings: those wait.
func (w *work) builtNew() (infos kube.ResourceList, waiting []*object, ok bool, err error) {
	mapper, err := w.dry.getter.ToRESTMapper()
	if err != nil {
		return nil, nil, false, err
	}
	if !w.plainShapes(w.target) {
		return nil, nil, false, nil
	}
	served := check{id: "served", state: pass, blocks: true, text: "The cluster serves every kind of the chart."}
	var lacking, late []string
	_, entries := idsOf(w.target.Manifest, w.key.Namespace)
	for _, e := range entries {
		kind := gvkOf(e.APIVersion, e.Kind)
		if _, err := mapper.RESTMapping(kind.GroupKind(), kind.Version); err == nil {
			continue
		} else if !noMatch(err) {
			return nil, nil, false, err
		}
		if brings, ok := w.fresh.brought[kind.GroupKind()]; ok && slices.Contains(brings.served, kind.Version) {
			it := &object{Object: e.Object, id: e.ID(), gvr: kind.GroupVersion().WithResource(brings.plural), declared: shapeOf(e.Fields)}
			if brings.namespaced {
				if it.Namespace == "" {
					it.Namespace = w.key.Namespace
				}
			} else {
				it.Namespace = ""
			}
			w.sends.add(it.place(), digestOfFields(e.Fields, w.key))
			waiting, late = append(waiting, it), append(late, e.ID())
			continue
		}
		if name := e.APIVersion + " " + e.Kind; !slices.Contains(lacking, name) {
			lacking = append(lacking, name)
		}
		served.objects = append(served.objects, e.ID())
	}
	if len(lacking) != 0 {
		served.state, served.text = fail, "The cluster does not serve "+list(lacking)+"."
		if w.fresh.SkipDefinitions && slices.ContainsFunc(w.upgrade.crds, func(c *crd) bool { return c.action == skip }) {
			served.text += " The definitions of the chart are skipped."
		}
		w.say(served)
		return nil, nil, false, nil
	}
	if infos, err = build(w.dry.client, without(w.target.Manifest, late), true); err != nil {
		if told := explain(err, "it"); told.away && !strings.Contains(err.Error(), "error parsing") && !strings.Contains(err.Error(), "unable to decode") {
			return nil, nil, false, err
		}
		served.state, served.text = fail, "Helm cannot read the objects of the chart."
		w.say(served)
		return nil, nil, false, nil
	}
	if !w.covered(without(w.target.Manifest, late), infos) {
		w.say(w.shape.check())
		return nil, nil, false, nil
	}
	w.say(served)
	return infos, waiting, true, nil
}

// without answers a manifest without the documents that hold one of these objects.
func without(manifest string, ids []string) string {
	if len(ids) == 0 {
		return manifest
	}
	var out strings.Builder
	manifests.Exactly(manifest, func(document []byte) {
		var parser manifests.Parser
		entries, _, _ := parser.Read(document)
		if !slices.ContainsFunc(entries, func(e manifests.Entry) bool { return slices.Contains(ids, e.ID()) }) {
			out.WriteString("---\n")
			out.Write(document)
		}
	})
	return out.String()
}

const (
	withNamespace  = "Its namespace comes with this install."
	withDefinition = "Its definition comes with this install."
)

// comes says why the API server cannot try an object yet, if so.
func (w *work) comes(o *object, brought map[string]bool) string {
	if o.Namespace != "" && (brought[o.Namespace] || w.fresh.makesNamespace() && o.Namespace == w.key.Namespace) {
		return withNamespace
	}
	return ""
}

// namespacesOf are those that the chart itself makes.
func (w *work) namespacesOf(infos kube.ResourceList) map[string]bool {
	out := make(map[string]bool)
	for _, info := range infos {
		if o := objectOf(info); o.APIVersion == "v1" && o.Kind == "Namespace" {
			out[o.Name] = true
		}
	}
	return out
}

func (w *work) compareNew(infos kube.ResourceList, waiting []*object) error {
	will, _ := idsOf(w.target.Manifest, w.key.Namespace)
	brought := w.namespacesOf(infos)
	twice := make(map[string]bool)
	for _, info := range infos {
		it := will.of(info)
		o := &object{Object: objectOf(info), id: it.id, gvr: info.Mapping.Resource, target: info, declared: shapeOf(it.fields)}
		if twice[o.place()] || info.Name == "" {
			w.say(check{id: "served", state: fail, blocks: true, text: "The chart has " + o.name() + " without a name of its own, or twice.", objects: []string{o.id}})
			return nil
		}
		twice[o.place()] = true
		w.objects = append(w.objects, o)
	}
	refusals := make([]told, len(w.objects))
	unread := make([]told, len(w.objects))
	if err := each(w.ctx, len(w.objects), func(i int) {
		o := w.objects[i]
		live, err := read(o.target)
		if err != nil && !apierrors.IsNotFound(err) {
			o.action, unread[i] = unknown, explain(err, w.where(o))
			return
		}
		if live != nil {
			o.action, o.is, o.exists, o.who = existing, live, true, identityOf(live)
			return
		}
		if o.Kind == definition && slices.ContainsFunc(w.upgrade.crds, func(c *crd) bool { return c.name == o.Name && c.action == create }) {
			o.action, o.reason = existing, "It is in the crds folder as well, so the chart makes it twice."
			return
		}
		if o.Kind == "Namespace" && o.Name == w.key.Namespace && w.fresh.makesNamespace() {
			o.action = existing // By then. Without it there is no place for the record.
			return
		}
		o.action = create
		if o.reason = w.comes(o, brought); o.reason != "" {
			return
		}
		info := *o.target
		info.Object = o.target.Object.DeepCopyObject()
		marked(&info, w.key.Name, w.key.Namespace)
		if _, err := w.dry.client.Create(kube.ResourceList{&info}, kube.ClientCreateOptionServerSideApply(false, false)); err != nil {
			refusals[i] = explain(err, w.where(o))
			o.reason = refusals[i].text
			return
		}
		o.tried = true
	}); err != nil {
		return err
	}
	for _, o := range waiting {
		o.action, o.reason = create, withDefinition
	}
	var missed []*object
	var needs []string
	for i, o := range w.objects {
		switch {
		case o.action == unknown:
			if unread[i].away {
				return sdk.NewError("UNAVAILABLE", "The cluster did not answer for every object of the chart.")
			}
			o.reason, missed = unread[i].text, append(missed, o)
			if unread[i].denied {
				needs = append(needs, "get "+w.where(o))
			}
		case o.action == create && !o.tried && refusals[i].text == "":
			w.untried = append(w.untried, o)
		case o.action == create && !o.tried && refusals[i].untried:
			w.notTried(o, refusals[i])
		case o.action == create && !o.tried:
			w.refused = append(w.refused, o)
		}
	}
	w.objects, w.untried = append(w.objects, waiting...), append(w.untried, waiting...)
	reads := check{id: "read", state: pass, blocks: true, text: "Every object can be read."}
	if len(missed) != 0 {
		reads.state, reads.text, reads.needs, reads.objects = fail, "Cannot read "+list(names(missed))+".", needs, idsFrom(missed)
	}
	w.say(reads)
	w.sayExisting()
	dry := check{id: "dryRun", state: pass, blocks: true, text: "The API server accepted a dry run of every object."}
	if len(w.untried) != 0 {
		dry.state, dry.text, dry.objects = unknown, "Not tried yet: "+list(names(w.untried))+".", idsFrom(w.untried)
	}
	w.refusedBy(&dry)
	w.asksOfDry(&dry)
	w.say(dry)
	return nil
}

func (w *work) sayExisting() {
	mine := check{id: "exists", state: pass, blocks: true, text: "No object of the chart exists yet."}
	there := which(w.objects, func(o *object) bool { return o.action == existing })
	for _, o := range there {
		other, _ := owner(o.is, w.key.Name, w.key.Namespace)
		tool := manager(o.is)
		switch {
		case o.reason != "":
		case o.is == nil:
			o.reason = "It is made first, for the record, so the chart cannot make it."
		case other != "":
			o.reason = "It exists and belongs to release " + other + "."
		case textIn(o.is, "annotations", releaseName) != "":
			o.reason = "It exists. An earlier release of this name left it."
		case tool != "":
			o.reason = "It exists and " + tool + " manages it."
		default:
			o.reason = "It exists. No release owns it."
		}
	}
	if n := len(there); n != 0 {
		mine.state, mine.objects = fail, idsFrom(there)
		mine.text = there[0].name() + " " + lower(strings.TrimPrefix(there[0].reason, "It "))
		if n > 1 {
			mine.text = list(names(there)) + " exist already."
		}
	}
	w.say(mine)
}

// newHooks plans the hooks. An object that is there already blocks as any other: Helm would delete it.
func (w *work) newHooks() error {
	places := make(map[string]bool)
	for _, o := range w.objects {
		places[o.place()] = true
	}
	brought := make(map[string]bool)
	for _, o := range w.objects {
		if o.APIVersion == "v1" && o.Kind == "Namespace" {
			brought[o.Name] = true
		}
	}
	state := check{id: "hooks", state: pass, blocks: true, text: "No hooks run."}
	refuse := func(h *hook, text string) {
		state.state, state.text, state.objects = fail, h.name()+" "+text, append(state.objects, h.id)
	}
	untried := 0
	for _, event := range []release.HookEvent{w.op.pre, w.op.post} {
		for _, h := range hooksFor(w.target, event) {
			name := manifests.Clip(h.Kind+"/"+h.Name, 200)
			if n := len(slices.DeleteFunc(slices.Clone(h.Events), func(e release.HookEvent) bool { return e != event })); n > 1 {
				state.state, state.text = fail, "The hook "+name+" names one event more than once. Helm would run it that often."
				continue
			}
			found, entries := idsOf(h.Manifest, w.key.Namespace)
			if len(entries) == 1 {
				kind := gvkOf(entries[0].APIVersion, entries[0].Kind)
				if brings, ok := w.fresh.brought[kind.GroupKind()]; ok && slices.Contains(brings.served, kind.Version) {
					o := &object{Object: entries[0].Object, id: entries[0].ID(), gvr: kind.GroupVersion().WithResource(brings.plural)}
					if o.Namespace = ""; brings.namespaced {
						if o.Namespace = entries[0].Namespace; o.Namespace == "" {
							o.Namespace = w.key.Namespace
						}
					}
					w.sends.add(o.place(), digestOfFields(entries[0].Fields, w.key))
					it := &hook{object: o, event: event, weight: h.Weight, policies: h.DeletePolicies, versus: "new", manifest: h.Manifest}
					if w.hooks = append(w.hooks, it); places[it.place()] {
						refuse(it, "is a hook and an object of the chart at once.")
					}
					untried++
					continue
				}
			}
			infos, err := build(w.dry.client, h.Manifest, true)
			if err != nil || len(infos) != 1 || tooLong(infos[0]) || infos[0].Name == "" {
				state.state, state.text = fail, "The hook "+name+" is no object that the cluster accepts."
				continue
			}
			info := infos[0]
			it := &hook{object: &object{Object: objectOf(info), id: found.of(info).id, gvr: info.Mapping.Resource, target: info}, event: event, weight: h.Weight, policies: h.DeletePolicies, versus: "new", manifest: h.Manifest}
			w.hooks = append(w.hooks, it)
			if !w.covered(h.Manifest, infos) {
				continue
			}
			if it.isNamespace() {
				refuse(it, strings.TrimPrefix(namespaceHook, " "))
				continue
			}
			if places[it.place()] {
				refuse(it, "is a hook and an object of the chart at once.")
				continue
			}
			if w.comes(it.object, brought) != "" {
				untried++
				continue
			}
			live, err := read(info)
			switch {
			case err == nil:
				it.exists, it.is, it.who = true, live, identityOf(live)
				if other, _ := owner(live, w.key.Name, w.key.Namespace); other != "" {
					refuse(it, "exists and belongs to release "+other+".")
				} else {
					refuse(it, "exists, and the hook would replace it. Delete it first.")
				}
			case !apierrors.IsNotFound(err):
				untried++
				w.blindHook(it)
			default:
				if _, err := w.dry.client.Create(kube.ResourceList{info}, kube.ClientCreateOptionServerSideApply(false, false)); err != nil {
					if told := explain(err, whereIs(it.object)); told.untried {
						untried++
						w.blindHook(it)
					} else {
						refuse(it, "is refused. "+told.text)
					}
				}
			}
		}
	}
	if n := len(w.hooks); n != 0 && state.state == pass {
		state.text = "The cluster accepts " + count(n, "hook") + ". None ran."
		if untried != 0 {
			state.state, state.text = unknown, "Not tried yet: "+count(untried, "hook")+"."
		}
	}
	w.asksOfHooks(&state)
	w.say(state)
	w.say(w.shape.check())
	return w.ctx.Err()
}

// staysAfter says that an uninstall after a failure leaves an object: it can hold what others made, or the chart asks so.
func staysAfter(kind, policy string) bool {
	return kind == "Namespace" || kind == definition || policy == kube.KeepPolicy
}

// takesAway says what an uninstall after a failure deletes and what it leaves.
func (w *work) takesAway() {
	f := w.fresh
	if w.OnFailure != Uninstall {
		return
	}
	if f.makesNamespace() {
		f.stays = append(f.stays, "Namespace/"+w.key.Namespace)
	}
	for _, c := range w.upgrade.crds {
		if c.action == create {
			f.stays = append(f.stays, definition+"/"+c.name)
		}
	}
	will, _ := idsOf(w.target.Manifest, w.key.Namespace)
	one := func(o *object, fields map[string]any) {
		if staysAfter(o.Kind, textIn(fields, "annotations", kube.ResourcePolicyAnno)) {
			if !slices.Contains(f.stays, o.name()) {
				f.stays = append(f.stays, o.name())
			}
			return
		}
		spec, _ := fields["spec"].(map[string]any)
		switch {
		case custom(o):
			w.undone.doubt(o.id, o.name())
		case o.Kind == "StatefulSet" && len(templatesOf(spec)) != 0:
			policy, _ := spec["persistentVolumeClaimRetentionPolicy"].(map[string]any)
			if policy["whenDeleted"] == "Delete" {
				w.undone.add(o.id, o.name())
				w.undone.claims(o, spec, 0, whole(spec["replicas"], 1))
			} else {
				f.stays = append(f.stays, "claims of "+o.name())
			}
		case o.Kind == "PersistentVolumeClaim" || o.Kind == "PersistentVolume":
			w.undone.add(o.id, o.name())
		}
	}
	for _, o := range w.objects {
		if o.action == create {
			kind := gvkOf(o.APIVersion, o.Kind).GroupKind()
			it, ok := will[place(kind, o.Namespace, o.Name)]
			if !ok {
				it = will[place(kind, "", o.Name)]
			}
			one(o, it.fields)
		}
	}
	for _, h := range w.hooks {
		if _, entries := idsOf(h.manifest, w.key.Namespace); len(entries) == 1 {
			one(h.object, entries[0].Fields)
		}
	}
}

func (w *work) besideNew() {
	u := w.upgrade
	warn := func(id, text, detail string, objects ...string) {
		w.warnings = append(w.warnings, warning{id, text, detail, objects})
	}
	of := func(is func(*crd) bool) (names, ids []string) {
		for _, c := range u.crds {
			if is(c) {
				names, ids = append(names, c.name), append(ids, definitionID(c.name))
			}
		}
		return names, ids
	}
	if names, ids := of(func(c *crd) bool { return c.action == create }); len(names) != 0 {
		warn("definitions", "Installs "+count(len(names), "definition")+" for the whole cluster", list(names)+". No uninstall removes them.", ids...)
	}
	if names, ids := of(func(c *crd) bool { return c.action == skip }); len(names) != 0 {
		warn("definitionsSkipped", "Skips "+count(len(names), "definition")+" that the cluster lacks", list(names)+". Objects of these kinds cannot be made.", ids...)
	}
	if names, ids := of(func(c *crd) bool { return c.action == leave && c.state == differs }); len(names) != 0 {
		warn("definitionsDiffer", "Leaves "+count(len(names), "definition")+" that differ", list(names)+" can lack what the chart needs.", ids...)
	}
	w.warnOfReach()
	if u.chart.Deprecated {
		warn("deprecated", "The chart is marked as deprecated", "Its makers do not maintain it any more.")
	}
	w.warnOfRendering(warn)
	u.values.warn(warn)
}

// installAnswer adds what only the plan of an install has.
func (w *work) installAnswer(p *plan, answer map[string]any) {
	f, u := w.fresh, w.upgrade
	p.chart, p.newNamespace = u.chart, f.makesNamespace()
	if w.target != nil {
		p.next, p.size = &rendered{release: w.target, files: u.files, caps: u.caps}, u.size
	}
	crds := make([]any, len(u.crds))
	for i, c := range u.crds {
		crds[i] = c.answer()
		delete(crds[i].(map[string]any), "changedInChart")
	}
	p.definitions = u.crds
	answer["base"], answer["chart"], answer["values"], answer["crds"], answer["notes"] = nil, u.chart.answer(), u.values.answer(""), crds, f.notes
	answer["namespace"] = map[string]any{"name": w.key.Namespace, "state": f.namespace, "create": p.newNamespace}
	if answer["taken"] = nil; f.taken != nil {
		answer["taken"] = map[string]any{"storage": f.in, "revision": int64(f.taken.revision), "status": manifests.Clip(f.taken.status, 40)}
	}
	answer["uninstall"] = nil
	if w.OnFailure == Uninstall {
		answer["uninstall"] = map[string]any{"deletesData": manifests.List(w.undone.ids), "deletesDataOpen": manifests.List(w.undone.open), "stays": manifests.List(f.stays)}
	}
}

func (w *work) installInput(p *plan) {
	delete(p.input, "from")
	p.input["chart"], p.input["package"] = p.chart.title(), p.chart.digest
	if p.chart.origin != "" {
		p.input["source"] = p.chart.origin
	}
	var parts []string
	if n := len(slices.DeleteFunc(slices.Clone(p.definitions), func(c *crd) bool { return c.action != create })); n != 0 {
		parts = append(parts, count(n, "definition"))
	}
	if n := len(w.reach.cluster); n != 0 {
		parts = append(parts, count(n, "cluster object"))
	}
	if n := len(w.reach.others); n != 0 {
		parts = append(parts, count(n, "object")+" in other namespaces")
	}
	if len(w.reach.wide) != 0 {
		parts = append(parts, "wide rights")
	}
	if len(w.reach.open) != 0 {
		parts = append(parts, "rights that nobody could judge")
	}
	if len(parts) != 0 {
		p.input["clusterWide"] = strings.Join(parts, ", ")
	}
	if p.newNamespace {
		p.input["namespace"] = "Creates " + w.key.Namespace
	}
	if w.OnFailure == Uninstall {
		p.input["onFailure"] = "Uninstalls what it made"
		if w.undone.some() {
			p.input["onFailure"] = "Uninstalls, which deletes " + w.undone.asked()
		}
	}
}

func (u *upgrade) installs(key Key) string {
	if u.chart.Name == "" {
		return "Installs " + key.Name + " in " + key.Namespace + ". "
	}
	return "Installs " + u.chart.title() + " as " + key.Name + " in " + key.Namespace + ". "
}

// The rest works in the separate process.

// brings judges the crds folder. Helm makes its definitions before it renders, so the templates see them as served.
func (m *maker) brings(next *chart.Chart, brought []*crd) bool {
	state := check{id: "crds", state: fail, blocks: true}
	for _, file := range next.CRDObjects() {
		var parser manifests.Parser
		for document := range strings.SplitSeq("\n"+string(file.File.Data), "\n---") {
			entries, skipped, refused := parser.Read([]byte(document))
			if skipped != 0 || refused || slices.ContainsFunc(entries, func(e manifests.Entry) bool { return e.Kind != definition || e.APIVersion != definitionVersion }) {
				state.text = "A file of the crds folder holds something that is no definition of " + definitionVersion + "."
				if manifests.Tellable(file.Filename) {
					state.text = file.Filename + " holds something that is no definition of " + definitionVersion + "."
				}
				m.say(state)
				return false
			}
		}
	}
	if len(brought) >= maxDefinitions {
		m.say(check{id: "limits", state: fail, text: "The chart has " + strconv.Itoa(maxDefinitions) + " definitions or more in its crds folder. Use the Helm client."})
		return false
	}
	if m.SkipCRDs {
		return true
	}
	for _, c := range brought {
		body, err := m.ask(lookup{definitionVersion, definition, "", c.name})
		if err != nil || body.Refused != "" || len(body.Object) != 0 && string(body.Object) != "null" {
			continue // What is there says itself what it serves.
		}
		group, kind := kindOf(c.stated)
		for _, version := range kind.served {
			of := schema.GroupVersion{Group: group.Group, Version: version}.String()
			for _, name := range []string{of, of + "/" + group.Kind} {
				if !slices.Contains(m.Caps.APIVersions, name) {
					m.Caps.APIVersions = append(m.Caps.APIVersions, name)
				}
			}
		}
	}
	return true
}

func (m *maker) notes(of *chart.Chart) string {
	at := slices.IndexFunc(of.Templates, func(f *common.File) bool { return f.Name == path.Join("templates", notesFile) })
	if at < 0 || m.made.Next == nil {
		return ""
	}
	return masking.Notes(m.made.Next.Notes, of.Templates[at].Data)
}
