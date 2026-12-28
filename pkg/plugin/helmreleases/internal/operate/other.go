package operate

import (
	"errors"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"helm.sh/helm/v4/pkg/release/common"
	release "helm.sh/helm/v4/pkg/release/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// besides is what the store that a change does not use holds of the same name. Two clients that are set to different
// stores can install one name twice, and the marks of the objects fit both releases.
type besides struct {
	in    store
	marks []mark
	// unread says that this login may not list the store.
	unread bool
}

func besidesOf(in store, marks []mark, err error) (besides, error) {
	if apierrors.IsForbidden(err) {
		return besides{in: in, unread: true}, nil
	}
	return besides{in: in, marks: marks}, err
}

func (b besides) is(now besides) bool {
	return b.unread == now.unread && slices.EqualFunc(b.marks, now.marks, mark.is)
}

// lives says that a release is there, and not only the history of one.
func (b besides) lives() bool {
	return len(b.marks) != 0 && b.marks[0].status != common.StatusUninstalled.String()
}

func (b besides) name() string {
	if b.in.kind == inConfigMaps {
		return "ConfigMaps"
	}
	return "Secrets"
}

// check tells it. What it means is the matter of each change.
func (b besides) check(key Key) check {
	c := check{id: "otherStore", state: pass, text: "No other store has a release of this name."}
	switch {
	case b.unread:
		c.state, c.text = unknown, "This login may not read the "+b.name()+" in "+key.Namespace+". They can hold a release of this name."
	case b.lives():
		c.state, c.text = fail, b.name()+" hold a release of this name too: r"+strconv.Itoa(b.marks[0].revision)+" is "+manifests.Clip(b.marks[0].status, 40)+"."
	case len(b.marks) != 0:
		c.text = b.name() + " hold only the history of an uninstalled release of this name."
	}
	return c
}

// saysOther is the check of an install, an upgrade and a rollback.
func (w *work) saysOther() {
	c := w.other.check(w.key)
	switch c.blocks = true; {
	case w.other.unread:
		w.needsYes(&c, "The "+w.other.name()+" of the namespace could not be read")
	case c.state == fail:
		c.text += " Both can name the same objects. Uninstall one of them first."
	}
	w.say(c)
}

// theirsAway reads what a living release in the other store names. An uninstall leaves that.
func (w *work) theirsAway() (map[string]bool, error) {
	c, b := w.other.check(w.key), w.other
	named := make(map[string]bool)
	defer func() { w.say(c) }()
	if b.unread {
		w.needsYes(&c, "The "+b.name()+" of the namespace could not be read")
		return named, nil
	}
	if !b.lives() {
		return named, nil
	}
	c.text += " What it names is left."
	var unread []string
	of := b.marks[:1:1]
	if at := slices.IndexFunc(b.marks, func(m mark) bool { return m.status == common.StatusDeployed.String() }); at > 0 {
		of = append(of, b.marks[at])
	}
	for _, m := range of {
		r, err := b.in.read(w.ctx, m)
		if err != nil && !errors.Is(err, errUnreadable) && !apierrors.IsForbidden(err) {
			return nil, err
		}
		manifest := ""
		if err == nil {
			manifest = r.Manifest
		}
		if it := show(manifest); err != nil || it.odd || it.large != "" {
			c.state, c.text = unknown, "Revision "+strconv.Itoa(m.revision)+" of this name in the "+b.name()+" cannot be read. Nobody knows what it names."
			unread = append(unread, "Revision "+strconv.Itoa(m.revision)+" of this name in the "+b.name()+" could not be read")
			continue
		}
		texts := []string{r.Manifest}
		for _, h := range r.Hooks {
			texts = append(texts, h.Manifest)
		}
		for _, text := range texts {
			_, entries := idsOf(text, w.key.Namespace)
			for _, e := range entries {
				named[anyGroup(e.Kind, e.Namespace, e.Name)] = true
				if e.Namespace == "" {
					named[anyGroup(e.Kind, w.key.Namespace, e.Name)] = true
				}
			}
		}
	}
	if len(unread) != 0 {
		w.needsYes(&c, strings.Join(unread, ", "))
	}
	return named, nil
}

// anyGroup is a place without the API group: one object can be served in two of them.
func anyGroup(kind, namespace, name string) string { return kind + "/" + namespace + "/" + name }

// needsYes has a check block until the person accepts it for these very objects. asked is what the question then names.
func (w *work) needsYes(c *check, asked string) {
	c.blocks, c.insists = true, true
	if w.namedAnew(c, "cannot be tried here. Set a fixed name in the values, or use the helm command.") {
		return
	}
	if w.gives(c, asked) {
		c.blocks = false
		if !slices.Contains(w.accepted, asked) {
			w.accepted = append(w.accepted, asked)
		}
	}
}

// namedAnew says whether a check is about objects that get another name in each plan. A yes names its objects, so it would
// be asked for again and again. The check then blocks, and says why and what a person can do. An object that is there
// already has its uid, and a yes can hold for that.
func (w *work) namedAnew(c *check, why string) bool {
	if w.upgrade == nil || w.agreed != nil {
		return false
	}
	var of []*object
	add := func(o *object) {
		if o.who.uid == "" && w.upgrade.renamed[o.id] && slices.Contains(c.objects, o.id) && !slices.Contains(c.anew, o.id) {
			c.anew, of = append(c.anew, o.id), append(of, o)
		}
	}
	for _, o := range w.objects {
		add(o)
	}
	for _, h := range w.hooks {
		add(h.object)
	}
	if len(of) == 0 {
		return false
	}
	c.text = list(names(of)) + number(len(of), " gets a new name each time and ", " get new names each time and ") + why
	return true
}

// gives says whether a check has its yes. The yes is a digest of what it is for, with the uids, so that it does not count
// for another object of the same name, nor on another connection. Nobody can make one that no plan asked for.
func (w *work) gives(c *check, about ...any) bool {
	uids := make(map[string][]string)
	if len(c.objects) != 0 {
		all := slices.Concat(w.objects, w.strange)
		for _, h := range w.hooks {
			all = append(all, h.object)
		}
		for _, o := range all {
			if slices.Contains(c.objects, o.id) && !slices.Contains(uids[o.id], o.who.uid) {
				uids[o.id] = append(uids[o.id], o.who.uid)
			}
		}
	}
	for _, of := range uids {
		slices.Sort(of)
	}
	ids := slices.Clone(c.objects)
	slices.Sort(ids)
	c.about = yesOf.sum([]any{w.key, w.op.name, c.id, slices.Compact(ids), uids, about})
	c.accept = c.id + "@" + yesOf.sum([]any{w.from.Session(), c.about})
	if w.agreed != nil {
		return w.agreed.covers(w, c)
	}
	return slices.Contains(w.Accept, c.accept)
}

// yesOf has the secret of the digests of what a person accepts.
var yesOf = New()

// agreement is what an upgrade named under each check that was accepted: the ids of the objects and their uids.
type agreement map[string]map[string]string

func (a agreement) has(id string, o *object) bool {
	uid, named := a[id][o.id]
	return named && uid == o.who.uid
}

// covers says whether a rollback after a failure needs no other yes than the one of its upgrade.
func (a agreement) covers(w *work, c *check) bool {
	if _, given := a[c.id]; len(c.objects) == 0 || c.id == "deletesData" {
		return given // What data goes was looked at before.
	}
	return !slices.ContainsFunc(c.objects, func(id string) bool {
		same := func(o *object) bool { return o.id == id && a.has(c.id, o) }
		return !slices.ContainsFunc(w.objects, same) && !slices.ContainsFunc(w.strange, same)
	})
}

// agreesTo keeps what was accepted for the rollback after a failure.
func (w *work) agreesTo() agreement {
	out := make(agreement)
	for _, c := range w.checks {
		if c.accept == "" || c.blocks {
			continue
		}
		out[c.id] = make(map[string]string)
		for _, o := range slices.Concat(w.objects, w.strange) {
			if slices.Contains(c.objects, o.id) {
				out[c.id][o.id] = o.who.uid
			}
		}
	}
	return out
}

// agreed is the agreement of the plan with what the run made itself, which can carry the marks of a tool as well.
func (x *execution) agreed() agreement {
	out := make(agreement)
	for id, of := range x.plan.agreed {
		out[id] = maps.Clone(of)
	}
	if out["manager"] == nil {
		out["manager"] = make(map[string]string)
	}
	for _, o := range x.plan.objects {
		if x.at("apply:"+o.id).result == "created" {
			out["manager"][o.id] = o.who.uid
		}
	}
	return out
}

// strangeHook says that an object which nobody can prove to be a hook's own has its name. Helm deletes it, and makes the hook.
func (w *work) strangeHook(h *hook) {
	if !slices.ContainsFunc(w.strange, func(o *object) bool { return o.id == h.id }) {
		w.strange = append(w.strange, h.object)
	}
}

func (w *work) saysHookObjects() {
	c := check{id: "hookObjects", state: pass, blocks: true, text: "No hook replaces an object that it did not make."}
	if len(w.strange) != 0 {
		names, ids := names(w.strange), idsFrom(w.strange)
		c.state, c.objects = fail, ids
		c.text = list(names) + number(len(names), " exists with the name of a hook. Nothing proves that the hook made it, and Helm deletes it first.", " exist with the names of hooks. Nothing proves that the hooks made them, and Helm deletes them first.")
		w.needsYes(&c, "Hooks replace "+strings.Join(names, ", "))
		w.warnings = append(w.warnings, warning{"hookObjects", "Hooks replace " + list(names), "Look at what is there now. It is deleted before the hook runs.", ids})
	}
	w.say(c)
}

// startsWithin is how far the clocks of the cluster and of the client that ran a hook may be apart.
const startsWithin = 30 * time.Second

// provesHook says whether an object is what a hook of this release made: this process saw it, or a stored revision says
// that the hook ran when the object was made, and the object is what it makes.
func (w *work) provesHook(h *hook) bool {
	for _, uid := range w.hooked { // By any place: another group can serve it as well.
		if uid == h.who.uid {
			return true
		}
	}
	made, err := time.Parse(time.RFC3339, metadataText(h.is, "creationTimestamp"))
	if err != nil {
		return false
	}
	return slices.ContainsFunc([]*release.Release{w.head, w.deployed, w.base, w.target}, func(r *release.Release) bool {
		return r != nil && slices.ContainsFunc(r.Hooks, func(ran *release.Hook) bool {
			if ran.LastRun.StartedAt.IsZero() || ran.LastRun.StartedAt.Sub(made).Abs() > startsWithin {
				return false
			}
			_, entries := idsOf(ran.Manifest, w.key.Namespace)
			if len(entries) != 1 {
				return false
			}
			e := entries[0]
			kind := gvkOf(e.APIVersion, e.Kind).GroupKind()
			at := h.place()
			return (at == place(kind, e.Namespace, e.Name) || e.Namespace == "" && at == place(kind, w.key.Namespace, e.Name)) && manifests.Holds(manifests.Normal(h.is), manifests.Normal(e.Fields))
		})
	})
}

func metadataText(of map[string]any, name string) string {
	metadata, _ := of["metadata"].(map[string]any)
	text, _ := metadata[name].(string)
	return text
}

// hookedHere is hookedBy for a run that somebody else can still be at work with.
func hookedHere(r *Run) map[string]string {
	if r == nil {
		return nil
	}
	select {
	case <-r.done:
		return hookedBy(r.last())
	default:
		return nil // Its plan is refused.
	}
}

// hookedBy answers the uids of the objects that hooks of the runs of this process made, up to and with this run.
func hookedBy(r *Run) map[string]string {
	out := make(map[string]string)
	for at, uid := range r.plan.hooked {
		out[at] = uid
	}
	for _, h := range r.plan.hooks {
		uid, held := h.who.uid, h.held
		for _, o := range r.plan.objects { // The run kept one identity for both: the object was deleted, and the hook made its own.
			if o.place() == h.place() {
				uid = o.who.uid
			}
		}
		if uid != "" && uid != held {
			out[h.place()] = uid
		}
	}
	return out
}
