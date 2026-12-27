// Package facts derives the facts the host reads from Kubernetes objects
// (visual rules and resource history today) while the plugin builds their
// observations: one pass over the native object already in memory. It never
// repeats what the host derives itself: name, namespace, labels and type.
//
// Each declared fact says what a host that keeps history does with it
// (FactField.Track), and History says which kinds hold what history must not
// keep: nothing here relies on a default.
//
// Derived values may be shared between observations and are read-only.
package facts

import (
	"slices"
	"strings"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// Fact names, shared with the visual packs that match them.
const (
	Group           = "group"
	Kind            = "kind"
	Images          = "images"
	PrimaryImage    = "primaryImage"
	ImageReferences = "imageReferences"
	Image           = "image"
	SecretType      = "secretType"
	Chart           = "chart"
	ChartVersion    = "chartVersion"
	ChartIcon       = "chartIcon"
	ChartSources    = "chartSources"
	ChartRepository = "chartRepository"
	Phase           = "phase"
	Restarts        = "restarts"
	DesiredReplicas = "desiredReplicas"
	ReadyReplicas   = "readyReplicas"
	Ready           = "ready"
	CreatedAt       = "createdAt"
	StartedAt       = "startedAt"
	Subjects        = "subjects"
	SubjectCount    = "subjectCount"
	SubjectsCut     = "subjectsCut"
	PodReady        = "podReady"
	DataChangedAt   = "dataChangedAt"
	Status          = "status"
	StatusRole      = "statusRole"
	OwnerKind       = "ownerKind"
	OwnerName       = "ownerName"
)

// Part categories of a Pod's containers.
const (
	CategoryContainer          = "container"
	CategoryInitContainer      = "initContainer"
	CategoryEphemeralContainer = "ephemeralContainer"
)

const (
	defaultContainerAnnotation = "kubectl.kubernetes.io/default-container"
	// maxContainers bounds lists for images, parts, readiness and restarts.
	// The status word, like kubectl, must consider even the last report.
	maxContainers = 256
	// maxKeptFactBytes is the most of one fact, as JSON, that the host records.
	maxKeptFactBytes = 1024
)

type groupResource struct{ group, resource string }

var (
	pods        = groupResource{"", "pods"}
	deployments = groupResource{"apps", "deployments"}
	secrets     = groupResource{"", "secrets"}
	// podTemplates locates the pod template of each kind that runs containers.
	podTemplates = map[groupResource][]string{
		pods:                           nil,
		{"", "replicationcontrollers"}: {"spec", "template"},
		deployments:                    {"spec", "template"},
		{"apps", "statefulsets"}:       {"spec", "template"},
		{"apps", "daemonsets"}:         {"spec", "template"},
		{"apps", "replicasets"}:        {"spec", "template"},
		{"batch", "jobs"}:              {"spec", "template"},
		{"batch", "cronjobs"}:          {"spec", "jobTemplate", "spec", "template"},
	}
	podCategories = [...]struct{ category, field string }{
		{CategoryContainer, "containers"},
		{CategoryInitContainer, "initContainers"},
		{CategoryEphemeralContainer, "ephemeralContainers"},
	}
)

var (
	// Group and kind restate the type, which history already keys by: they are
	// shown and never kept.
	nativeFields = []resource.FactField{
		{Name: Group, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "API group of the object; empty for the core group."},
		{Name: Kind, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Kind of the object."},
		{Name: CreatedAt, Kind: resource.FactKindNumber, Track: resource.FactTrackLatest, Description: "Object metadata.creationTimestamp, in Unix milliseconds."},
	}
	// A rollout changes the images, which is the event worth a timeline. The
	// primary image follows them, so it is kept as the last value a version saw.
	workloadFields = []resource.FactField{
		{Name: Images, Kind: resource.FactKindStrings, Track: resource.FactTrackChanges, Description: "Repositories of the regular containers' images, normalized and without tag or digest, in spec order."},
		{Name: PrimaryImage, Kind: resource.FactKindString, Track: resource.FactTrackLatest, Description: "Repository of the image that speaks for the workload: the one image all regular containers share, or that of the single container kubectl.kubernetes.io/default-container names."},
	}
	// The repositories alone do not tell the revisions of a rollout apart when
	// only the tag or the digest moves.
	revisionFields = []resource.FactField{
		{Name: ImageReferences, Kind: resource.FactKindStrings, Track: resource.FactTrackChanges, Description: "Images of the regular containers of the Pod template with the tag and digest the template names, in spec order."},
	}
	// The images of the regular containers are tracked on the Pod itself, and a
	// part has no timeline of its own.
	podFields = []resource.FactField{
		{Name: Image, Kind: resource.FactKindString, Track: resource.FactTrackLatest, Description: "Repository of a container part's image, normalized and without tag or digest."},
	}
	// The containers of a workload's template are parts of the workload, as a
	// Pod's are of the Pod, so that the visual rules that give a container its
	// image's logo give it wherever it is drawn. The workload's own images are
	// tracked as changes (workloadFields), so its parts restate them and keep
	// nothing.
	templatePartFields = []resource.FactField{
		{Name: Image, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Repository of a container part's image of the Pod template, normalized and without tag or digest."},
	}
	// Secrets are sensitive (see History), so nothing but their identity and
	// relationships is kept; the type is shown, and what the certificate of a
	// TLS Secret says of itself (certificate.go), none of it recorded.
	secretFields = slices.Concat([]resource.FactField{
		{Name: SecretType, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Type of the Secret."},
	}, certificateFields)
	// An upgrade or a rollback is the event worth a timeline. The icon and the
	// source URLs are only shown, and the repository of a dependency is part of
	// the chart that history already keeps.
	releaseFields = []resource.FactField{
		{Name: Chart, Kind: resource.FactKindString, Track: resource.FactTrackChanges, Description: "Chart name: the installed chart on a release; on a member link, the chart whose template rendered the member."},
		{Name: ChartVersion, Kind: resource.FactKindString, Track: resource.FactTrackChanges, Description: "Version of the installed chart."},
		{Name: ChartIcon, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "HTTPS URL of the chart's icon, as the chart declares it."},
		{Name: ChartSources, Kind: resource.FactKindStrings, Track: resource.FactTrackNone, Description: "Source URLs the chart declares."},
		{Name: ChartRepository, Kind: resource.FactKindString, Track: resource.FactTrackNone, Description: "Repository a dependency chart was declared from, on member links."},
	}
)

// Fields declares the facts of the native kind a group and resource name
// serve, for its ResourceType.
func Fields(group, resourceName string) []resource.FactField {
	key := groupResource{group, resourceName}
	fields := slices.Clone(nativeFields)
	_, workload := podTemplates[key]
	if workload {
		fields = append(fields, workloadFields...)
	}
	if key == deployments {
		fields = append(fields, revisionFields...)
	}
	switch {
	case key == pods:
		fields = append(append(fields, podFields...), problemFields...)
	case workload:
		fields = append(fields, templatePartFields...)
	case key == secrets:
		fields = append(fields, secretFields...)
	}
	if readyKinds[group] != nil {
		fields = append(fields, readyField)
	}
	if nodeKinds[key] {
		fields = append(fields, controlsNodeField)
	}
	if standardKinds[key] {
		fields = append(fields, podSecurityField)
	}
	if limitKinds[key] {
		fields = append(fields, noMemoryLimitField)
	}
	fields = append(fields, statusKinds[key].fields...)
	fields = append(fields, placementKinds[key].fields...)
	if !hasWord(key) && builtin(group) {
		// The word of one that is being deleted (leaving.go).
		fields = append(fields, wordFields...)
	}
	fields = append(fields, problemKinds[key].fields...)
	return append(fields, linkKinds[key].fields...)
}

// Links declares the link relations of the native kind a group and resource
// name serve, sorted: every kind names its single controlling owner, and the
// kinds of linkKinds make the links that kind says.
func Links(group, resourceName string) []string {
	relations := []string{resource.LinkRelationOwns}
	if kind, ok := linkKinds[groupResource{group, resourceName}]; ok {
		relations = append(relations, kind.relations()...)
	}
	slices.Sort(relations)
	return relations
}

// ReleaseFields declares the facts of Helm releases and their member links.
func ReleaseFields() []resource.FactField { return slices.Clone(releaseFields) }

// ReleaseLinks declares the link relations of Helm releases.
func ReleaseLinks() []string { return []string{resource.LinkRelationMemberOf} }

// Native derives the facts of one native kind. It is built with the catalog
// and shared by every source of the kind.
type Native struct {
	group, kind resource.FactValue
	fields      []resource.FactField
	template    []string
	workload    bool
	secret      bool
	// exposed says that the kind is judged by whether it can take over its node.
	exposed bool
	// limited says that the kind's template is read for memory limits, and standards keeps what the Pod Security Standards said of the templates of one
	// connection; nil for a kind they do not judge.
	limited   bool
	standards *standardsCache
	// revisions says that the kind keeps the tag and digest of its images.
	revisions bool
	// readiness says that a check reads the Ready condition of the group's objects, and ready how this kind tells it.
	readiness bool
	ready     readyRule
	// summaries remembers the certificate summaries of a TLS Secret's data (a Secret kind's only): one cache for each connection, as the Native is. Nil for any other kind.
	summaries *summaryCache
	status    statusFunc // nil for a kind that declares no status facts
	placement statusFunc // nil for a kind that declares no placement facts
	// word says that the kind's report gives a state word, and leaves that Deleting is put over it, or alone, once the object is being deleted.
	word, leaves bool
	// problems derives what the checks read of a fault of the kind; nil for a kind they do not judge.
	problems func(object, metadata map[string]any, facts map[string]resource.FactValue)
	links    linkFunc // nil for a kind whose only link is its controller
	kinds    *Kinds
}

// NewNative returns the facts of the kind a group and resource name serve.
// Kinds resolves controlling owners to their types.
func NewNative(group, resourceName, kind string, kinds *Kinds) *Native {
	key := groupResource{group, resourceName}
	template, workload := podTemplates[key]
	native := &Native{
		group: resource.StringFact(group), kind: resource.StringFact(kind),
		fields: Fields(group, resourceName), template: template, workload: workload,
		secret: key == secrets, exposed: nodeKinds[key], revisions: key == deployments, status: statusKinds[key].derive, placement: placementKinds[key].derive, problems: problemKinds[key].derive, links: linkKinds[key].derive, kinds: kinds,
		readiness: readyKinds[group] != nil, ready: readyKinds[group][resourceName],
		word: hasWord(key), leaves: !ownDeletion[key] && builtin(group),
	}
	if native.secret {
		native.summaries = newSummaryCache()
	}
	native.limited = limitKinds[key]
	if standardKinds[key] {
		native.standards = newStandardsCache()
	}
	return native
}

// Retire drops what the kind remembered of its objects, and it remembers nothing after: the connection whose catalog built it has stopped. An extractor of the kind that is still deriving derives as before, and keeps nothing.
func (n *Native) Retire() {
	if n == nil {
		return
	}
	if n.summaries != nil {
		n.summaries.retire()
	}
	if n.standards != nil {
		n.standards.retire()
	}
}

// Remembered is how many summaries of an object's data the kind keeps, which is none for a kind that keeps none and for a kind that was retired.
func (n *Native) Remembered() int {
	if n == nil || n.summaries == nil {
		return 0
	}
	return n.summaries.size()
}

// For returns the extractor for the objects of one source or read: links name
// targets under its provider and authority. A nil Native derives nothing.
func (n *Native) For(provider, authority string) *Extractor {
	if n == nil {
		return nil
	}
	return &Extractor{native: n, provider: provider, authority: authority}
}

// Extractor derives the facts of the objects of one source or read.
type Extractor struct {
	native              *Native
	provider, authority string
	// unstored says that the objects are not stored ones: see DryRun.
	unstored bool
}

// DryRun returns the extractor for the cluster's answer to a dry run, which keeps nothing of the object and reads nothing kept: the answer has the UID of the
// stored object and the generation that its next stored change will have.
func (x *Extractor) DryRun() *Extractor {
	if x == nil {
		return nil
	}
	dry := *x
	dry.unstored = true
	return &dry
}

var _ resource.FactExtractor[*unstructured.Unstructured] = (*Extractor)(nil)

// Fields declares the facts Extract emits.
func (x *Extractor) Fields() []resource.FactField { return slices.Clone(x.native.fields) }

// Extract derives the facts of one object.
func (x *Extractor) Extract(object *unstructured.Unstructured, derived *resource.DerivedFacts) {
	n := x.native
	size := len(n.fields)
	metadata, _ := object.Object["metadata"].(map[string]any)
	created, valid := timestamp(metadata["creationTimestamp"])
	hasCreation := valid && created > 0
	if !hasCreation {
		size--
	}
	if n.exposed {
		size-- // Few can take over their node.
	}
	if n.standards != nil {
		size--
	}
	if n.limited {
		size--
	}
	if n.workload {
		size-- // Image belongs to each part, not the object.
		if n.template == nil {
			// The facts of a problem are of the few Pods that have one, and so is a default container that is named. A Pod that is not scheduled says no node.
			size -= len(problemFields) + 1
			spec, _ := object.Object["spec"].(map[string]any)
			for _, field := range [...]string{"nodeName", "serviceAccountName"} {
				if spec[field] == nil {
					size--
				}
			}
			// Before the kubelet reports a Pod's start time, don't reserve
			// a larger map for that time, readiness and restarts.
			if status, _ := object.Object["status"].(map[string]any); status["startTime"] == nil {
				size -= 3
			}
		}
	}
	if !n.word && n.leaves && metadata["deletionTimestamp"] == nil {
		size -= len(wordFields)
	}
	facts := make(map[string]resource.FactValue, size)
	facts[Group], facts[Kind] = n.group, n.kind
	if hasCreation {
		facts[CreatedAt] = numberFact(created)
	}
	derived.Facts = facts
	x.controller(metadata, derived)
	if n.links != nil {
		n.links(x, object.Object, metadata, derived)
	}
	switch {
	case n.secret:
		if secretType, ok := object.Object["type"].(string); ok && len(secretType) <= resource.MaxFactTextBytes {
			facts[SecretType] = resource.StringFact(secretType)
			if secretType == tlsSecretType {
				certificateFacts(n.summaries, object.Object, facts)
			}
		}
	case n.workload:
		if n.template == nil {
			podProblems(object.Object, metadata, facts)
		}
		template := object.Object
		for _, step := range n.template {
			template, _ = template[step].(map[string]any)
		}
		spec, _ := template["spec"].(map[string]any)
		if n.exposed && runsOnNode(object.Object, metadata, n.template == nil) {
			controlsNode(spec, facts)
		}
		if n.standards != nil {
			podSecurity(n.standards.of(metadata, template, !x.unstored), facts)
		}
		if n.limited {
			memoryLimits(spec, facts)
		}
		templateMetadata, _ := template["metadata"].(map[string]any)
		annotations, _ := templateMetadata["annotations"].(map[string]any)
		defaultName, _ := annotations[defaultContainerAnnotation].(string)
		if containers, _ := spec["containers"].([]any); len(containers) <= maxContainers {
			workloadImages(containers, defaultName, facts)
			if n.revisions {
				imageReferences(containers, facts)
			}
		}
		derived.Parts = podParts(spec)
	}
	if n.status != nil {
		n.status(object.Object, facts)
	}
	if n.placement != nil {
		n.placement(object.Object, facts)
	}
	if n.leaves {
		leaving(metadata, facts)
	}
	if n.problems != nil {
		n.problems(object.Object, metadata, facts)
	}
	if n.readiness {
		readiness(n.ready, object.Object, metadata, facts)
	}
}

// controller links the object to its single controlling owner. An object with
// two controllers, an incomplete controller reference or one whose kind this
// connection does not serve has none.
func (x *Extractor) controller(metadata map[string]any, derived *resource.DerivedFacts) {
	owners, _ := metadata["ownerReferences"].([]any)
	var owner map[string]any
	for _, value := range owners {
		candidate, _ := value.(map[string]any)
		if controls, _ := candidate["controller"].(bool); !controls {
			continue
		}
		if owner != nil {
			return
		}
		owner = candidate
	}
	if owner == nil {
		return
	}
	uid, _ := owner["uid"].(string)
	name, _ := owner["name"].(string)
	kind, _ := owner["kind"].(string)
	apiVersion, _ := owner["apiVersion"].(string)
	group, valid := groupOf(apiVersion)
	if !valid || uid == "" || name == "" || kind == "" || len(uid) > resource.MaxFactTextBytes {
		return
	}
	if self, _ := metadata["uid"].(string); self == uid {
		return
	}
	target, known := x.native.kinds.Lookup(group, kind)
	if !known {
		return
	}
	scope := []resource.ScopeEntry{}
	if target.Namespaced {
		// Owner references never cross namespaces.
		namespace, _ := metadata["namespace"].(string)
		if namespace == "" {
			return
		}
		scope = []resource.ScopeEntry{{Dimension: "namespace", Value: namespace}}
	}
	derived.Links = append(derived.Links, resource.DerivedLink{
		Relation:  resource.LinkRelationOwns,
		Direction: resource.EdgeIncoming,
		Target:    resource.ResourceReference{Address: resource.ResourceAddress{Provider: x.provider, Authority: x.authority, Type: target.Type, Scope: scope, ID: name}},
		UID:       uid,
	})
}

// groupOf returns the API group of an apiVersion: "" for the core group.
func groupOf(apiVersion string) (string, bool) {
	if apiVersion == "" {
		return "", false
	}
	slash := strings.IndexByte(apiVersion, '/')
	if slash == -1 {
		return "", true
	}
	if slash == 0 || slash == len(apiVersion)-1 || strings.IndexByte(apiVersion[slash+1:], '/') != -1 {
		return "", false
	}
	return apiVersion[:slash], true
}

// containerImage returns the derivation of a container's image, or nil when it
// names no valid image.
func containerImage(container map[string]any) *imageFacts {
	reference, ok := container["image"].(string)
	if !ok {
		return nil
	}
	if derived := imageOf(reference); derived.repository.String != nil {
		return derived
	}
	return nil
}

func sameImage(a, b *imageFacts) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a.repository.String == *b.repository.String
}

// workloadImages records the images of the regular containers. The primary
// image is the image every regular container shares, unless exactly one
// container is the kubectl default container: then it is that one's.
func workloadImages(containers []any, defaultName string, facts map[string]resource.FactValue) {
	var unanimous, primary, first *imageFacts
	var images []string
	defaults := 0
	for i, value := range containers {
		container, _ := value.(map[string]any)
		candidate := containerImage(container)
		if i == 0 {
			unanimous = candidate
		} else if !sameImage(unanimous, candidate) {
			unanimous = nil
		}
		if defaultName != "" {
			if name, _ := container["name"].(string); name == defaultName {
				primary = candidate
				defaults++
			}
		}
		if candidate == nil {
			continue
		}
		repository := *candidate.repository.String
		switch {
		case first == nil:
			first = candidate
		case images == nil:
			if repository != *first.repository.String {
				images = make([]string, 1, min(len(containers), resource.MaxFactListItems))
				images[0] = *first.repository.String
				images = append(images, repository)
			}
		case len(images) < resource.MaxFactListItems && !slices.Contains(images, repository):
			images = append(images, repository)
		}
	}
	if defaults == 1 {
		unanimous = primary
	}
	if unanimous != nil {
		facts[PrimaryImage] = unanimous.repository
	}
	switch {
	case images != nil:
		facts[Images] = resource.StringsFact(images)
	case first != nil:
		facts[Images] = resource.FactValue{Strings: first.images}
	}
}

// imageReferences records each image of the containers with its tag and digest.
// A list that could not name every one of them would read as another revision,
// so a list with an image that cannot be read, or one longer than the host
// records of a fact, leaves the fact out.
func imageReferences(containers []any, facts map[string]resource.FactValue) {
	var first *imageFacts
	var references []string
	for _, value := range containers {
		container, _ := value.(map[string]any)
		image := containerImage(container)
		switch {
		case image == nil || image.references == nil:
			return
		case first == nil:
			first = image
			continue
		case references == nil:
			if image.references[0] == first.references[0] {
				continue
			}
			references = append(make([]string, 0, len(containers)), first.references[0])
		}
		if !slices.Contains(references, image.references[0]) {
			references = append(references, image.references[0])
		}
	}
	if references == nil && first != nil {
		references = first.references
	}
	// The references need no escaping: each adds its quotes and a comma.
	size := 1
	for _, reference := range references {
		size += len(reference) + 3
	}
	if references != nil && len(references) <= resource.MaxFactListItems && size <= maxKeptFactBytes {
		facts[ImageReferences] = resource.FactValue{Strings: references}
	}
}

// podParts lists the containers of a Pod, or of the template of a workload, of
// every category, each with its image.
func podParts(spec map[string]any) []resource.DerivedPart {
	var lists [len(podCategories)][]any
	count := 0
	for i, category := range podCategories {
		if list, _ := spec[category.field].([]any); len(list) <= maxContainers {
			lists[i] = list
			count += len(list)
		}
	}
	if count == 0 {
		return nil
	}
	parts := make([]resource.DerivedPart, 0, min(count, resource.MaxDerivedParts))
	for i, category := range podCategories {
		for _, value := range lists[i] {
			if len(parts) == resource.MaxDerivedParts {
				return parts
			}
			container, _ := value.(map[string]any)
			name, _ := container["name"].(string)
			if name == "" || len(name) > resource.MaxFactTextBytes || hasPart(parts, category.category, name) {
				continue
			}
			part := resource.DerivedPart{Category: category.category, Name: name}
			if image := containerImage(container); image != nil {
				part.Facts = image.part
			}
			parts = append(parts, part)
		}
	}
	if len(parts) == 0 {
		return nil
	}
	return parts
}

func hasPart(parts []resource.DerivedPart, category, name string) bool {
	for i := range parts {
		if parts[i].Category == category && parts[i].Name == name {
			return true
		}
	}
	return false
}
