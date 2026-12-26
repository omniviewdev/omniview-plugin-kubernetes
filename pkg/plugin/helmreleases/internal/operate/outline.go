package operate

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"iter"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"helm.sh/helm/v4/pkg/chart/common"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	release "helm.sh/helm/v4/pkg/release/v1"
	"k8s.io/apimachinery/pkg/api/resource"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
)

// outlineSpace is a namespace that no chart names by itself.
const outlineSpace = "release-namespace"

// toOutline has the process render a chart with its own values, for a person who has not chosen it yet. Nothing of a
// cluster is read: a template that looks something up finds nothing.
const toOutline = "outline"

const (
	maxKinds = 200
	maxNeeds = 12
)

// The states of an outline.
const (
	OutlineReady = "ready"
	// OutlineNeeds is a chart that asks for values which nobody gave yet. Needs names those that are known.
	OutlineNeeds = "needsValues"
	// OutlineFailed is one that does not render for another reason. Where is the template, when one is known.
	OutlineFailed = "failed"
)

const limitSize, limitTime = "size", "time"

// Outline is what a chart makes with its own values.
type Outline struct {
	State, Where string
	// Limit is why nobody tried to the end: "size" for one that takes too much memory or gives too much, and "time", which
	// can also be the fault of a busy machine.
	Limit string
	Needs []string
	// Kube is the Kubernetes that it was rendered for.
	Kube string
	// Objects counts all of them, also those of kinds that are left out.
	Objects  int
	Kinds    []OutlineKind
	Data     OutlineData
	Requests OutlineRequests
	Images   []string
	// Cluster is how many objects are in no namespace, Others how many are in which other one than the release, and Grants
	// what the rights of the chart open.
	Cluster int
	Others  []OutlineSpace
	Grants  []string
	// Unknown says that a role is named which the chart does not bring. Strange are the kinds that are neither of Kubernetes
	// nor defined by the chart: where they reach is their operator's to say.
	Unknown bool
	Strange []string
	// Named, Rights and Sums are what Follow compares. Partial says that there are more objects than are named.
	Named   []OutlineObject
	Partial bool
	Rights  []OutlineRight
	Sums    OutlineSums
	// Asks are what the templates look up in a cluster and nobody can say here. Looks says that they look up anything.
	Asks  []OutlineAsk
	Looks bool
	// differs says that an upgrade to the same version can make something else than an install.
	differs bool
}

// OutlineKind is how many objects of a kind there are, and the first file that makes one.
type OutlineKind struct {
	Kind, Group, File string
	Count             int
	Cluster           bool
}

// OutlineSpace is a namespace that a chart names itself.
type OutlineSpace struct {
	Name  string
	Count int
}

// OutlineData is where the app has its data. Places are all that hold: "claims" of its own, "existing" for a claim that
// has to be there, "server" for one that the chart names, "node" for a folder of the node, "unknown" where nobody can say
// it, and "temporary" for what goes with the Pod. Without any there is none.
type OutlineData struct {
	Places []string
	Claims int
	Bytes  int64
	// Unsized claims state no size that can be read. Kept are the claims that stay after an uninstall.
	Unsized, Kept int
}

// OutlineRequests are what the Pods that keep running ask for: CPU in thousandths and Memory in bytes, and the same for
// each node where a DaemonSet runs. Bare counts the containers that ask for nothing.
type OutlineRequests struct {
	CPU, Memory, NodeCPU, NodeMemory int64
	Containers, Bare                 int
	// Jobs says that there are Pods which end.
	Jobs bool
}

// outlineRoom holds one place: outlines take turns, so that there is always another process for a plan.
var outlineRoom = make(chan struct{}, 1)

// outlineTime is far more than a large chart needs, and nobody asked for this work.
const outlineTime = 5 * time.Second

// OutlineChart answers what a package makes with its own values. kube is the Kubernetes of the cluster, or empty. Where
// the chart does not allow it, the newest one that it allows is taken.
func OutlineChart(ctx context.Context, data []byte, name, version, kube string) (*Outline, error) {
	out, _, _, err := outlineWithin(ctx, outlineTime, OutlinePackage{}, OutlinePackage{data, version}, name, kube, OutlineRelease{})
	return out, err
}

// OutlinePackage is one version of a chart.
type OutlinePackage struct {
	Data    []byte
	Version string
}

// OutlineRelease is the release that an upgrade is about. Without a name nobody knows it.
type OutlineRelease struct{ Name, Namespace string }

// OutlineUpgrade answers what a package makes when it takes the place of a former version, whose objects its templates
// find then, and what the upgrade does. Without an answer to both there is no change. Many charts give their objects other
// names when the release is called like the chart. So of a release that nobody knows own says what an upgrade does to one
// with that name, where it deletes or leaves something else.
func OutlineUpgrade(ctx context.Context, former, next OutlinePackage, name, kube string, release OutlineRelease) (out *Outline, change, own *OutlineChange, _ error) {
	return outlineWithin(ctx, 2*outlineTime, former, next, name, kube, release)
}

func outlineWithin(ctx context.Context, limit time.Duration, former, next OutlinePackage, name, kube string, release OutlineRelease) (_ *Outline, change, own *OutlineChange, _ error) {
	t := &task{
		Do: toOutline, Package: next.Data, Former: former.Data, FormerVersion: former.Version, Source: Source{Kind: FromRepository}, Caps: common.DefaultCapabilities.Copy(),
		Name: "release-name", Namespace: outlineSpace, Next: 1, Install: true, Both: len(former.Data) != 0 && release.Name == "",
	}
	if release.Name != "" {
		t.Name, t.Namespace = release.Name, release.Namespace
	}
	t.Source.Chart, t.Source.Version = name, next.Version
	if proper, err := common.ParseKubeVersion(kube); kube != "" && err == nil {
		t.Caps.KubeVersion = *proper
	}
	select {
	case outlineRoom <- struct{}{}:
		defer func() { <-outlineRoom }()
	case <-ctx.Done():
		return nil, nil, nil, ctx.Err()
	}
	limits := chartLimits
	limits.Time = limit
	out, _, at, err := confineWithin(ctx, limits, t, func(context.Context, []byte) ([]byte, error) { return []byte("{}"), nil })
	if err != nil {
		return nil, nil, nil, err
	}
	if at != nil {
		failed := &Outline{State: OutlineFailed}
		switch at.why {
		case confined.Time:
			failed.Limit = limitTime
		case confined.Memory, confined.Output:
			failed.Limit = limitSize
		}
		return failed, nil, nil, nil // Without either the process broke.
	}
	if out.Outline == nil { // A package that is no chart to install.
		return &Outline{State: OutlineFailed}, nil, nil, nil
	}
	return out.Outline, out.Change, out.Own, nil
}

// outline renders the package, and with a former version also what the upgrade does.
func (m *maker) outline() {
	if len(m.Former) == 0 {
		m.Outline, _ = m.outlined(OutlinePackage{m.Package, m.Source.Version}, m.Name, nil, false)
		return
	}
	if m.Outline, m.Change = m.upgraded(m.Name); m.Change == nil || !m.Both || m.Name == m.Source.Chart {
		return
	}
	_, own := m.upgraded(m.Source.Chart)
	if own == nil {
		own = &OutlineChange{Silent: true}
	}
	// Nothing is the same that is not the same for both.
	m.Change.Same = slices.DeleteFunc(m.Change.Same, func(fact string) bool { return !slices.Contains(own.Same, fact) })
	if own.Silent || own.differs(m.Change) {
		m.Own = own
	}
}

// upgraded renders the former version as an install, and also as an upgrade where that can say something else. The next
// one is rendered with what is there then.
func (m *maker) upgraded(name string) (*Outline, *OutlineChange) {
	former, next := OutlinePackage{m.Former, m.FormerVersion}, OutlinePackage{m.Package, m.Source.Version}
	before, had := m.outlined(former, name, nil, false)
	if before != nil && before.State == OutlineReady && (before.differs || before.Looks) {
		if later, _ := m.outlined(former, name, had, true); later != nil && later.State == OutlineReady {
			before.later(later)
		}
	}
	after, _ := m.outlined(next, name, had, true)
	if before == nil || after == nil || before.State != OutlineReady || after.State != OutlineReady {
		return after, nil
	}
	return after, Follow(before, after)
}

// outlined renders one version for a release with a name. had are the objects that are there already.
func (m *maker) outlined(of OutlinePackage, name string, had []present, again bool) (*Outline, []present) {
	one := &maker{task: m.task, program: m.program, looked: make(map[lookup]json.RawMessage), had: had}
	if one.Package, one.Source.Version, one.Former, one.Caps, one.Again = of.Data, of.Version, nil, m.Caps.Copy(), again; again {
		one.task.Next = 2
	}
	one.Name = name
	return one.rendered()
}

func (m *maker) rendered() (*Outline, []present) {
	next := m.unpack()
	if next == nil {
		return nil, nil
	}
	o := &Outline{State: OutlineFailed}
	m.allowed(next)
	o.Kube = m.Caps.KubeVersion.Version
	config, ok := m.merge(next)
	brought := definitionsOf(next)
	if !ok || !m.brings(next, brought) {
		return o, nil
	}
	values, ok := m.renderValues(next, config)
	if !ok {
		if hasSchema(next) {
			o.State, o.Needs = OutlineNeeds, needsOf(m.Checks)
		}
		return o, nil
	}
	files, err := m.templates(next, values)
	var hooks []*release.Hook
	var manifest string
	if errors.Is(err, errTooMuch) || err == nil && manyMarks(files) {
		o.Limit = limitSize
		return o, nil
	}
	if err == nil {
		hooks, manifest, err = sorted(files)
	}
	if err != nil {
		text := err.Error()
		if at := renderedAt.FindStringSubmatch(text); at != nil {
			o.Where = inPackage(at[1]+at[2]+at[3], next)
		} else if at := templateAt.FindStringSubmatch(text); at != nil {
			o.Where = inPackage(at[1], next)
		}
		if strings.Contains(text, "execution error at") { // What fail and required give.
			merged, _ := values["Values"].(common.Values)
			o.State, o.Needs = OutlineNeeds, namedValues(text, next, merged)
		}
		return o, nil
	}
	if tooLarge(&madeRevision{Chart: next, Config: config, Manifest: manifest, Hooks: hooks}) != "" {
		o.Limit = limitSize
		return o, nil
	}
	c := &counter{Outline: o, chart: next, judge: &judge{w: &work{key: Key{Namespace: m.Namespace, Name: m.Name}}, live: make(map[string]judged)}, own: make(map[string]bool)}
	for _, d := range brought {
		group, _ := kindOf(d.stated)
		spec, _ := d.stated["spec"].(map[string]any)
		c.own[group.String()] = spec["scope"] == "Cluster"
	}
	for _, file := range next.CRDObjects() {
		c.read(inPackage(file.Filename, next), string(file.File.Data), fromDefinitions, nil)
	}
	for document := range strings.SplitSeq("\n"+manifest, "\n---\n# Source: ") {
		file, text, _ := strings.Cut(document, "\n")
		c.read(inPackage(file, next), text, fromTemplate, nil)
	}
	for _, h := range hooks {
		if !isTest(h.Events) {
			c.read(inPackage(h.Path, next), h.Manifest, fromHook, h)
		}
	}
	c.sum()
	c.sums()
	c.lookups(m.asks, next)
	o.differs = depends(next)
	o.State = OutlineReady
	return o, c.there
}

// allowed takes the newest Kubernetes that the chart allows, when it does not allow the one that is there.
func (m *maker) allowed(c *chart.Chart) {
	asks := c.Metadata.KubeVersion
	if !Excludes(asks, m.Caps.KubeVersion.Version) {
		return
	}
	for minor := 60; minor >= 10; minor-- {
		// A range can end or begin within a minor version.
		for _, patch := range []string{"0", "99"} {
			if version := "v1." + strconv.Itoa(minor) + "." + patch; !Excludes(asks, version) {
				m.Caps.KubeVersion = common.KubeVersion{Version: version, Major: "1", Minor: strconv.Itoa(minor)}
				return
			}
		}
	}
}

// inPackage is the path of a rendered template in the package.
func inPackage(name string, c *chart.Chart) string {
	name, _, _ = strings.Cut(strings.TrimSpace(name), ":")
	return manifests.Clip(manifests.Plain(strings.TrimPrefix(name, c.Name()+"/")), 512)
}

func needsOf(checks []madeCheck) []string {
	var out []string
	add := func(name string) {
		if name = strings.Trim(name, "."); name != "" && len(out) < maxNeeds && !slices.Contains(out, name) {
			out = append(out, name)
		}
	}
	for _, c := range checks {
		if c.ID != "values" || c.State != fail {
			continue
		}
		for _, p := range c.Places {
			at, _ := p.(map[string]any)
			where, _ := at["path"].(string)
			says, _ := at["text"].(string)
			if lacks, ok := strings.CutPrefix(says, "lacks "); ok && !strings.Contains(lacks, "a value that") {
				for _, name := range strings.FieldsFunc(strings.ReplaceAll(lacks, " and ", ","), func(r rune) bool { return r == ',' || r == ' ' }) {
					add(where + "." + name)
				}
				continue
			}
			add(where)
		}
	}
	return out
}

var templateAt = regexp.MustCompile(`^template: ([A-Za-z0-9][A-Za-z0-9._/-]{0,250}):[0-9]`)

var valueName = regexp.MustCompile(`[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z][A-Za-z0-9_-]*)*`)

// namedValues are the values of the chart that its refusal names. The rest of what it says is not told.
// It is only for a chart with its own values. With those of a person a refusal can hold one, and a part of it can look like
// a name.
func namedValues(text string, c *chart.Chart, values common.Values) []string {
	var out []string
	for _, name := range valueName.FindAllString(text, 2000) {
		name = strings.TrimPrefix(strings.TrimPrefix(name, "Values."), "values.")
		way := strings.Split(name, ".")
		_, stated := at(values, way)
		// A single word can be one of the sentence.
		if len(way) > 1 && (stated || knownTo(c, way) || begun(values, way)) && manifests.Tellable(name) && !slices.Contains(out, name) && len(out) < maxNeeds {
			out = append(out, name)
		}
	}
	return out
}

// endings are those of a host or a file, which can begin like a value: web.com, web.yaml.
var endings = []string{"com", "org", "net", "io", "dev", "sh", "yaml", "yml", "json", "tpl", "md", "tgz", "txt", "log", "svc", "local", "internal", "cluster"}

// begun says that a chart has the beginning of a value and states nothing further there. It asks for such a one when no
// default of it is good. A word after a period without a space is none: a value begins with a small letter.
func begun(values common.Values, way []string) bool {
	if slices.Contains(endings, way[len(way)-1]) {
		return false
	}
	for i := len(way) - 1; i > 0; i-- {
		if first := way[i][0]; first < 'a' || first > 'z' {
			return false
		}
		if value, stated := at(values, way[:i]); stated {
			_, open := value.(map[string]any)
			return open || value == nil
		}
	}
	return false
}

// clusterKinds are those of Kubernetes that are in no namespace.
var clusterKinds = []string{
	"Namespace", "Node", "PersistentVolume", definition, "APIService", "ClusterRole", "ClusterRoleBinding", "StorageClass", "VolumeAttributesClass", "CSIDriver", "CSINode", "VolumeAttachment", "PriorityClass",
	"IngressClass", "RuntimeClass", "FlowSchema", "PriorityLevelConfiguration", "ValidatingWebhookConfiguration", "MutatingWebhookConfiguration", "ValidatingAdmissionPolicy", "ValidatingAdmissionPolicyBinding",
	"MutatingAdmissionPolicy", "MutatingAdmissionPolicyBinding", "CertificateSigningRequest", "ClusterTrustBundle", "DeviceClass", "ResourceSlice", "ServiceCIDR", "IPAddress",
}

// spacedKinds are those that are in one.
var spacedKinds = []string{
	"Pod", "PodTemplate", "ReplicationController", "Deployment", "DaemonSet", "StatefulSet", "ReplicaSet", "ControllerRevision", "Job", "CronJob", "Service", "ServiceAccount", "Endpoints", "EndpointSlice",
	"ConfigMap", "Secret", "Event", "LimitRange", "ResourceQuota", "PersistentVolumeClaim", "Ingress", "NetworkPolicy", "PodDisruptionBudget", "HorizontalPodAutoscaler", "Role", "RoleBinding", "Lease",
	"CSIStorageCapacity", "ResourceClaim", "ResourceClaimTemplate",
}

// builtIn says that Kubernetes itself has the kind, and that somebody wrote here where it is.
func builtIn(e manifests.Entry) bool {
	return e.Kind == definition || group(e) == apis || !custom(&object{Object: e.Object}) && (slices.Contains(clusterKinds, e.Kind) || slices.Contains(spacedKinds, e.Kind))
}

// dataless are the kinds of operators that are known to hold no data, by their group. "*" is all of it.
var dataless = map[string][]string{
	"monitoring.coreos.com":     {"ServiceMonitor", "PodMonitor", "PrometheusRule", "Probe", "ScrapeConfig", "AlertmanagerConfig"},
	"cert-manager.io":           {"Certificate", "CertificateRequest", "Issuer", "ClusterIssuer"},
	"gateway.networking.k8s.io": {"*"},
}

// volumeData says where the data of a kind of volume is. One that is not here is unknown.
var volumeData = map[string]string{
	"configMap": "", "secret": "", "downwardAPI": "", "projected": "", "image": "",
	"emptyDir": "temporary", "ephemeral": "temporary", "gitRepo": "temporary", "hostPath": "node",
	"nfs": "server", "iscsi": "server", "cephfs": "server", "rbd": "server", "glusterfs": "server", "fc": "server", "awsElasticBlockStore": "server", "gcePersistentDisk": "server",
	"azureDisk": "server", "azureFile": "server", "cinder": "server", "vsphereVolume": "server", "portworxVolume": "server", "quobyte": "server", "scaleIO": "server", "storageos": "server",
}

// counter adds up the objects of a chart.
type counter struct {
	*Outline
	*judge
	chart *chart.Chart
	// own are the kinds of the definitions that the chart brings, and whether they are in no namespace.
	own map[string]bool
	// waiting are claims that no object made so far.
	waiting []manifests.Object
	// stored and asked are what the sums of the data and of the requests are made of.
	stored, asked []string
	// there are all objects, for the templates of the next version.
	there []present
}

func (c *counter) read(file, text, from string, h *release.Hook) {
	var parser manifests.Parser
	manifests.Exactly(text, func(document []byte) {
		found, _, _ := parser.Read(document)
		for _, e := range found {
			if e.Kind == "" {
				continue
			}
			c.add(file, e)
			c.there = append(c.there, present{e, from == fromTemplate})
			if c.Partial = len(c.Named) >= maxTold; !c.Partial {
				c.Named = append(c.Named, c.object(file, from, h, e))
			}
		}
	})
}

func (c *counter) add(file string, e manifests.Entry) {
	c.entries = append(c.entries, e)
	c.Objects++
	group := gvkOf(e.APIVersion, e.Kind).GroupKind()
	// Nothing is known of a kind until a rule knows it.
	cluster, defined := c.own[group.String()]
	switch {
	case defined:
	case builtIn(e):
		cluster = slices.Contains(clusterKinds, e.Kind)
	default:
		if kind := plainly(e.Kind); !slices.Contains(c.Strange, kind) && len(c.Strange) < maxKinds {
			c.Strange = append(c.Strange, kind)
		}
	}
	if cluster {
		c.Cluster++
	} else if e.Namespace != "" && e.Namespace != c.w.key.Namespace {
		c.elsewhere(plainly(e.Namespace))
	}
	if !builtIn(e) && !knownDataless(e) {
		c.keeps("unknown")
	}
	at := slices.IndexFunc(c.Kinds, func(k OutlineKind) bool { return k.Kind == plainly(e.Kind) && k.Group == plainly(group.Group) })
	switch {
	case at >= 0:
		c.Kinds[at].Count++
	case len(c.Kinds) < maxKinds:
		c.Kinds = append(c.Kinds, OutlineKind{Kind: plainly(e.Kind), Group: plainly(group.Group), File: file, Count: 1, Cluster: cluster})
	}
	if e.Kind == "PersistentVolumeClaim" && group.Group == "" {
		spec, _ := e.Fields["spec"].(map[string]any)
		c.claim(spec, 1, kept(e.Fields))
		c.stores(c.called(e), filled(spec), kept(e.Fields))
	}
	if spec := podIn(e); spec != nil {
		c.pods(e, spec)
	}
}

// elsewhere counts an object in a namespace that the chart names itself.
func (c *counter) elsewhere(name string) {
	at := slices.IndexFunc(c.Others, func(s OutlineSpace) bool { return s.Name == name })
	switch {
	case at >= 0:
		c.Others[at].Count++
	case len(c.Others) < maxKinds:
		c.Others = append(c.Others, OutlineSpace{name, 1})
	}
}

func (c *counter) keeps(place string) {
	if place != "" && !slices.Contains(c.Data.Places, place) {
		c.Data.Places = append(c.Data.Places, place)
	}
}

func plainly(text string) string { return manifests.Clip(manifests.Plain(text), manifests.MaxText) }

func (c *counter) claim(spec map[string]any, copies int64, stays bool) {
	copies = min(max(copies, 0), 1000)
	c.Data.Claims += int(copies)
	if stays {
		c.Data.Kept += int(copies)
	}
	if size := quantity(under(spec, "resources", "requests")["storage"]); size != nil && size.Value() <= 1<<52 {
		c.Data.Bytes += size.Value() * copies
	} else {
		c.Data.Unsized += int(copies)
	}
}

func (c *counter) pods(e manifests.Entry, spec map[string]any) {
	runs, _ := e.Fields["spec"].(map[string]any)
	copies := min(max(whole(runs["replicas"], 1), 0), 10_000)
	if e.Kind == "StatefulSet" {
		stays := under(runs, "persistentVolumeClaimRetentionPolicy")["whenDeleted"] != "Delete"
		for claim := range groupsIn(runs["volumeClaimTemplates"]) {
			of, _ := claim["spec"].(map[string]any)
			c.claim(of, copies, stays)
		}
		if runs["volumeClaimTemplates"] != nil {
			c.stores(c.called(e), copies, filled(runs["volumeClaimTemplates"]), filled(runs["persistentVolumeClaimRetentionPolicy"]))
		}
	}
	for v := range groupsIn(spec["volumes"]) {
		c.volume(e, spec, v)
	}
	for _, list := range []string{"initContainers", "containers"} {
		for one := range groupsIn(spec[list]) {
			image, _ := one["image"].(string)
			if image = manifests.Clip(manifests.Plain(image), manifests.MaxText); image != "" && len(c.Images) < maxImages && !slices.Contains(c.Images, image) {
				c.Images = append(c.Images, image)
			}
		}
	}
	if e.Kind == "Job" || e.Kind == "CronJob" {
		c.Requests.Jobs = true
		return
	}
	if e.Kind == "PodTemplate" || copies == 0 {
		return
	}
	cpu, memory := c.asks(spec)
	c.wants(e, copies, cpu, memory)
	if e.Kind == "DaemonSet" {
		c.Requests.NodeCPU += cpu
		c.Requests.NodeMemory += memory
		return
	}
	c.Requests.CPU += cpu * copies
	c.Requests.Memory += memory * copies
}

func (c *counter) volume(e manifests.Entry, spec, v map[string]any) {
	for kind, value := range v {
		if kind == "name" {
			continue
		}
		of, _ := value.(map[string]any)
		place, known := volumeData[kind]
		switch {
		case kind == "persistentVolumeClaim":
			c.stores(c.called(e), of["claimName"])
			if name, _ := of["claimName"].(string); !c.makes("PersistentVolumeClaim", home(e, c.w.key), name) {
				c.waiting = append(c.waiting, manifests.Object{Namespace: home(e, c.w.key), Name: name})
			}
		case kind == "csi" && of["driver"] == "secrets-store.csi.k8s.io":
		case !known:
			c.keeps("unknown")
		case kind == "hostPath" && onlyRead(spec, v["name"]):
		default:
			if place != "" && place != "temporary" {
				c.stores(c.called(e), kind, filled(value))
			}
			c.keeps(place)
		}
	}
}

// onlyRead says that no container can write into a volume.
func onlyRead(spec map[string]any, name any) bool {
	for _, list := range []string{"initContainers", "containers"} {
		for one := range groupsIn(spec[list]) {
			for mount := range groupsIn(one["volumeMounts"]) {
				if mount["name"] == name && mount["readOnly"] != true {
					return false
				}
			}
		}
	}
	return true
}

// asks is what the scheduler counts for one Pod: all that run together, or the largest that runs before them.
func (c *counter) asks(spec map[string]any) (cpu, memory int64) {
	// What has a limit and no request asks for its limit.
	of := func(one map[string]any, name string, milli bool) int64 {
		size := quantity(under(one, "resources", "requests")[name])
		if size == nil {
			size = quantity(under(one, "resources", "limits")[name])
		}
		switch {
		case size == nil || size.Sign() < 0 || size.Value() > 1<<50:
			return 0
		case milli:
			return size.MilliValue()
		}
		return size.Value()
	}
	var firstCPU, firstMemory int64
	for one := range groupsIn(spec["initContainers"]) {
		if one["restartPolicy"] == "Always" {
			cpu, memory = cpu+of(one, "cpu", true), memory+of(one, "memory", false)
			continue
		}
		firstCPU, firstMemory = max(firstCPU, cpu+of(one, "cpu", true)), max(firstMemory, memory+of(one, "memory", false))
	}
	for one := range groupsIn(spec["containers"]) {
		itsCPU, itsMemory := of(one, "cpu", true), of(one, "memory", false)
		if c.Requests.Containers++; itsCPU == 0 && itsMemory == 0 {
			c.Requests.Bare++
		}
		cpu, memory = cpu+itsCPU, memory+itsMemory
	}
	return max(cpu, firstCPU), max(memory, firstMemory)
}

// sum says what needs all objects: whose claims there are, and what the rights open.
func (c *counter) sum() {
	if c.Data.Claims != 0 {
		c.keeps("claims")
	}
	if slices.ContainsFunc(c.waiting, func(o manifests.Object) bool { return !c.makes("PersistentVolumeClaim", o.Namespace, o.Name) }) {
		c.keeps("existing")
	}
	order := []string{"claims", "existing", "server", "node", "unknown", "temporary"}
	slices.SortFunc(c.Data.Places, func(a, b string) int { return cmp.Compare(slices.Index(order, a), slices.Index(order, b)) })
	for _, e := range c.entries {
		found := c.one(e)
		c.Unknown = c.Unknown || found.unknown == "role"
		for _, grant := range found.grants {
			if !slices.Contains(c.Grants, grant) {
				c.Grants = append(c.Grants, grant)
			}
		}
	}
	slices.SortStableFunc(c.Kinds, func(a, b OutlineKind) int { return cmp.Compare(b.Count, a.Count) })
	slices.Sort(c.Images)
}

func isTest[E ~string](events []E) bool {
	return len(events) != 0 && !slices.ContainsFunc(events, func(e E) bool { return !strings.HasPrefix(string(e), "test") })
}

func under(of map[string]any, names ...string) map[string]any {
	for _, name := range names {
		of, _ = of[name].(map[string]any)
	}
	return of
}

// groupsIn are the maps in a list.
func groupsIn(list any) iter.Seq[map[string]any] {
	return func(yield func(map[string]any) bool) {
		all, _ := list.([]any)
		for _, one := range all {
			if fields, ok := one.(map[string]any); ok && !yield(fields) {
				return
			}
		}
	}
}

func quantity(value any) *resource.Quantity {
	var text string
	switch v := value.(type) {
	case string:
		text = v
	case json.Number:
		text = v.String()
	}
	if text == "" || len(text) > 40 {
		return nil
	}
	size, err := resource.ParseQuantity(text)
	if err != nil {
		return nil
	}
	return &size
}
