package signals

// The events of the cluster, read of the core API, which the built-in roles `view`, `edit` and `admin` allow and the
// events.k8s.io API they do not: those of one resource by the object that it is, its UID and its
// name, so that nothing of an earlier object of its name, or of another object, is shown; and those of a whole
// connection, live only: all of them, or the warnings alone.

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strings"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/severity"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"

	"github.com/omniview/kubernetes/pkg/safetext"
)

// signalEvents is the id of the events signal, and signalWarnings that of the warnings of a connection.
const (
	signalEvents   = "events"
	signalWarnings = "warnings"
)

const (
	warningType     = "Warning"
	warningSelector = "type=" + warningType
)

const (
	// eventPage and eventPages bound what one list of events reads.
	eventPage  = 500
	eventPages = 10

	reasonEventsDenied = "access to the events was denied"
)

var errEventsUnread = errors.New("the events could not be read")

// eventsDescriptor is the events of a resource, by rows and live, and of the connection, live.
func eventsDescriptor(connection string) sdk.Descriptor {
	return sdk.Descriptor{
		ID: signalEvents, Kind: sdk.KindEvents, Display: "Events",
		Applies: sdk.Applies{Connection: true, Targets: []sdk.Target{{Provider: resourceProvider, Type: "*"}}},
		Source:  sdk.Source{PluginID: pluginID, ConnectionID: connection, Native: true}, Stream: true,
	}
}

// warningsDescriptor is the warnings of a connection or of one namespace of it, live: the server selects them, so that
// what a page of the whole cluster asks for does not grow with what is said of healthy objects, and a person whose
// rights are in a namespace reads that namespace's. A row's id names the object that it is about, as warningID writes
// it.
func warningsDescriptor(connection string) sdk.Descriptor {
	return sdk.Descriptor{
		ID: signalWarnings, Kind: sdk.KindEvents, Display: "Warning events",
		Applies: sdk.Applies{Connection: true, Targets: []sdk.Target{{Provider: resourceProvider, Type: resourceNamespaces}}},
		Source:  sdk.Source{PluginID: pluginID, ConnectionID: connection, Native: true}, Stream: true,
	}
}

// warningID is the id of a row of the warnings: the event's, and the apiVersion, kind, namespace and name of the
// object that it is about, one a line. The host's rows of events carry no more of an object than its name, and a page
// that links to it needs all of them.
func warningID(id string, about objectKey) string {
	return strings.Join([]string{id, about.apiVersion, about.kind, about.namespace, about.name}, "\n")
}

// containerOf is the container that the fieldPath of an event's object names, as a kubelet writes it
// (`spec.containers{app}`), and empty where it names none. The id of a row of an object's events carries it on a line
// of its own: the host's rows of events have no place for a part of an object.
func containerOf(fieldPath string) string {
	list, name, found := strings.Cut(fieldPath, "{")
	if !found || list != "spec.containers" && list != "spec.initContainers" && list != "spec.ephemeralContainers" {
		return ""
	}
	name, found = strings.CutSuffix(name, "}")
	if !found {
		return ""
	}
	return safetext.Printable(name)
}

// eventScope is which events are read: those of one object, or where kind is empty, all of the connection's.
type eventScope struct {
	namespace, name, group, kind string
	// warnings is true where the warnings alone are read.
	warnings bool
	// in is the namespace that the events of a resource of the cluster are listed in, where they may not be listed
	// everywhere.
	in string
	// uids are the UIDs that an event of the object may name.
	uids     []string
	selector string
}

func (s eventScope) options(resourceVersion string) metav1.ListOptions {
	return metav1.ListOptions{ResourceVersion: resourceVersion, FieldSelector: s.selector}
}

// listedIn is the namespace that the events are listed in, and empty for every one.
func (s eventScope) listedIn() string { return cmp.Or(s.in, s.namespace) }

// holds says whether event is of the scope: of the object's kind, namespace and name, and of a UID of its own. The server
// has selected already; an event of another object is not shown whatever it answered.
func (s eventScope) holds(event *corev1.Event) bool {
	if s.kind == "" {
		return !s.warnings || event.Type == warningType
	}
	about := event.InvolvedObject
	gv, err := schema.ParseGroupVersion(about.APIVersion)
	return err == nil && gv.Group == s.group && about.Kind == s.kind && about.Namespace == s.namespace &&
		about.Name == s.name && slices.Contains(s.uids, string(about.UID))
}

// listEvents gives every event of the scope to take, page by page, as far as the bound; and says where a watch goes on
// from, and whether the bound left events out. The events of a resource of the cluster are in the namespace `default`. A person who is refused them everywhere is
// asked for there, and the scope says so to the watch that follows.
func listEvents(
	ctx context.Context, client kubernetes.Interface, scope *eventScope, take func(*corev1.Event),
) (resourceVersion string, more bool, err error) {
	options := scope.options("")
	options.Limit = eventPage
	for range eventPages {
		list, err := client.CoreV1().Events(scope.listedIn()).List(ctx, options)
		if apierrors.IsForbidden(err) && scope.kind != "" && scope.listedIn() == "" {
			scope.in = metav1.NamespaceDefault
			list, err = client.CoreV1().Events(scope.in).List(ctx, options)
		}
		if err != nil {
			return "", false, err
		}
		for i := range list.Items {
			if scope.holds(&list.Items[i]) {
				take(&list.Items[i])
			}
		}
		if list.Continue == "" {
			return list.ResourceVersion, false, nil
		}
		options.Continue, resourceVersion = list.Continue, list.ResourceVersion
	}
	return resourceVersion, true, nil
}

// lines makes a note of several lines one line: a line break or a tab is not a character to show as an escape.
var lines = strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ", "\t", " ")

// row is an event as a frame holds it, without its subject.
func row(event *corev1.Event) sdk.Event {
	first := event.EventTime.Time
	if first.IsZero() {
		first = event.FirstTimestamp.Time
	}
	if first.IsZero() {
		first = event.CreationTimestamp.Time
	}
	last, count := event.LastTimestamp.Time, int64(event.Count)
	if series := event.Series; series != nil {
		last, count = series.LastObservedTime.Time, int64(series.Count)
	}
	out := sdk.Event{
		Time: first.UnixMicro(), Severity: severity.Info,
		Reason: safetext.Printable(event.Reason), Message: safetext.Printable(lines.Replace(event.Message)),
		Count: max(count, 0), ID: string(event.UID), Origin: safetext.Printable(cmp.Or(event.ReportingController, event.Source.Component)),
	}
	if last.After(first) {
		out.Last = last.UnixMicro()
	}
	if event.Type == warningType {
		out.Severity = severity.Warning
	}
	return out
}

// happened is when an event last happened.
func happened(e *sdk.Event) int64 { return max(e.Time, e.Last) }

// namespaceOf is the namespace that a reference names, and empty for a resource of the cluster.
func namespaceOf(ref *resourcev2.ResourceReference) string {
	for _, entry := range ref.Address.Scope {
		if entry.Dimension == "namespace" {
			return entry.Value
		}
	}
	return ""
}

// served is what the server says it serves, asked once for each version of the API and as long as the context of what
// asks.
type served struct {
	client kubernetes.Interface
	// kinds are the resources of a version of the API, by their kind.
	kinds map[string]map[string]string
}

// readServed reads the JSON at the path of the server, as into holds it.
func readServed(ctx context.Context, request *rest.Request, into any, path ...string) error {
	raw, err := request.AbsPath(path...).DoRaw(ctx)
	if err != nil {
		return err
	}
	if err := json.Unmarshal(raw, into); err != nil {
		return errEventsUnread
	}
	return nil
}

// version is the path of a version of the API.
func versionPath(apiVersion string) []string {
	if group, version, grouped := strings.Cut(apiVersion, "/"); grouped {
		return []string{"/apis", group, version}
	}
	return []string{"/api", apiVersion}
}

// pathPart says whether part may be one segment of a path of the server.
func pathPart(part string) bool {
	return part != "" && part != "." && part != ".." && !strings.ContainsAny(part, "/%?#")
}

// plurals are the resources of a version of the API, by their kind.
func (s *served) plurals(ctx context.Context, apiVersion string) (map[string]string, error) {
	if kinds, asked := s.kinds[apiVersion]; asked {
		return kinds, nil
	}
	if gv, err := schema.ParseGroupVersion(apiVersion); err != nil || !pathPart(gv.Version) || gv.Group != "" && !pathPart(gv.Group) {
		return nil, nil
	}
	var list metav1.APIResourceList
	err := readServed(ctx, s.client.Discovery().RESTClient().Get(), &list, versionPath(apiVersion)...)
	if apierrors.IsNotFound(err) {
		err = nil // the server serves no such version: it has no kinds
	}
	if err != nil {
		return nil, err
	}
	kinds := map[string]string{}
	for i := range list.APIResources {
		if r := &list.APIResources[i]; pathPart(r.Name) {
			kinds[r.Kind] = r.Name
		}
	}
	if s.kinds == nil {
		s.kinds = map[string]map[string]string{}
	}
	if len(s.kinds) < maxEventKinds {
		s.kinds[apiVersion] = kinds
	}
	return kinds, nil
}

// kindOf is the kind that the server serves as the resource plural of group, and the version that it is served in: the
// one that the group prefers, or else the first of the others that has it.
func (s *served) kindOf(ctx context.Context, group, plural string) (kind, apiVersion string, err error) {
	versions := []string{"v1"}
	if group != "" {
		var asked metav1.APIGroup
		if err := readServed(ctx, s.client.Discovery().RESTClient().Get(), &asked, "/apis", group); err != nil {
			if apierrors.IsNotFound(err) {
				err = sdk.Unsupported(nil)
			}
			return "", "", err
		}
		preferred := asked.PreferredVersion.GroupVersion
		versions[0] = preferred
		for _, version := range asked.Versions {
			if version.GroupVersion != preferred {
				versions = append(versions, version.GroupVersion)
			}
		}
	}
	for _, apiVersion := range versions {
		kinds, err := s.plurals(ctx, apiVersion)
		if err != nil {
			return "", "", err
		}
		for kind, name := range kinds {
			if name == plural {
				return kind, apiVersion, nil
			}
		}
	}
	return "", "", sdk.Unsupported(nil)
}

// objectMeta is what is decoded of an object, and nothing else of it: an annotation may repeat what the object holds.
type objectMeta struct {
	Metadata struct {
		UID         string `json:"uid"`
		Annotations struct {
			Mirror string `json:"kubernetes.io/config.mirror"`
		} `json:"annotations"`
		OwnerReferences []struct {
			Kind       string `json:"kind"`
			Controller bool   `json:"controller"`
		} `json:"ownerReferences"`
	} `json:"metadata"`
}

// mirrorUID is the UID that a kubelet knows a static Pod by, and empty for a Pod that its Node does not own: anyone who
// may write a Pod may write the annotation.
func (o *objectMeta) mirrorUID() string {
	for _, owner := range o.Metadata.OwnerReferences {
		if owner.Controller && owner.Kind == "Node" {
			return o.Metadata.Annotations.Mirror
		}
	}
	return ""
}

// metadataOnly asks for an object's metadata alone. A resource of a group may answer whole where it cannot; one of the
// core group, a Secret among them, may not.
const metadataOnly = "application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1"

// scopeOf is the events of the resource that ref names, and whether it has any to read. A reference that has no
// incarnation is of the object that has its name now, whose UID is read. A Node's events name it by its name or by no UID,
// and a static Pod's by the UID that its mirror Pod is annotated with, as a kubelet writes them.
func (s *served) scopeOf(ctx context.Context, ref *resourcev2.ResourceReference) (eventScope, bool, error) {
	group, plural, ok := strings.Cut(strings.TrimPrefix(ref.Address.Type, "k8s:"), "/")
	scope := eventScope{namespace: namespaceOf(ref), name: ref.Address.ID, group: group}
	if !ok || !pathPart(plural) || !pathPart(scope.name) || group != "" && !pathPart(group) ||
		scope.namespace != "" && !pathPart(scope.namespace) {
		return scope, false, sdk.Unsupported(nil)
	}
	kind, apiVersion, err := s.kindOf(ctx, group, plural)
	if err != nil {
		return scope, false, err
	}
	scope.kind = kind
	var uid string
	if ref.Incarnation != nil {
		uid = *ref.Incarnation
	}
	node, pod := group == "" && kind == "Node", group == "" && kind == "Pod"
	var mirror string
	if uid == "" || pod {
		path := versionPath(apiVersion)
		if scope.namespace != "" {
			path = append(path, "namespaces", scope.namespace)
		}
		var object objectMeta
		accept := metadataOnly
		if group != "" {
			accept += ",application/json"
		}
		err := readServed(ctx, s.client.Discovery().RESTClient().Get().SetHeader("Accept", accept), &object,
			append(path, plural, scope.name)...)
		switch {
		case err == nil:
			// Only the object that is named says what else it is known by: not one that took its name since.
			if uid == "" || uid == object.Metadata.UID {
				uid = object.Metadata.UID
				if pod {
					mirror = object.mirrorUID()
				}
			}
		case uid != "": // the incarnation is enough to read by
		case apierrors.IsNotFound(err):
			return scope, false, nil
		default:
			return scope, false, err
		}
	}
	// A UID that is empty would select every event of the namespace.
	if uid == "" {
		return scope, false, nil
	}
	scope.uids = []string{uid}
	named := fields.AndSelectors(
		fields.OneTermEqualSelector("involvedObject.kind", kind), fields.OneTermEqualSelector("involvedObject.name", scope.name)).String()
	switch {
	case node:
		scope.uids, scope.selector = append(scope.uids, scope.name, ""), named
	case mirror != "":
		scope.uids, scope.selector = append(scope.uids, mirror), named
	default:
		scope.selector = fields.OneTermEqualSelector("involvedObject.uid", uid).String()
	}
	return scope, true, nil
}

// eventFailure is err as what the host is told of a read of events: nothing of what the cluster said.
func eventFailure(err error) error {
	var told *sdk.ProviderError
	if errors.As(err, &told) {
		return told
	}
	return sdk.Unavailable(errEventsUnread)
}

func denied(err error) bool { return apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) }

// foundEvent is a row of a read and the subject that it is about.
type foundEvent struct {
	sdk.Event
	subject int
}

// newest keeps the newest events of a read by their id, as many as it asks for, so that what is collected is bounded and
// a second copy of an event takes no other's place.
type newest struct {
	limit int
	byID  map[string]foundEvent
	// cut is true once an event was left out.
	cut bool
}

func (n *newest) add(e foundEvent) {
	if _, held := n.byID[e.ID]; held {
		return
	}
	n.byID[e.ID] = e
	if len(n.byID) >= 2*n.limit+1 {
		n.trim()
	}
}

// trim is the events that are kept, newest first.
func (n *newest) trim() []foundEvent {
	kept := slices.SortedFunc(maps.Values(n.byID), func(a, b foundEvent) int {
		return cmp.Or(cmp.Compare(happened(&b.Event), happened(&a.Event)), cmp.Compare(a.ID, b.ID))
	})
	if len(kept) > n.limit {
		for _, e := range kept[n.limit:] {
			delete(n.byID, e.ID)
		}
		kept, n.cut = kept[:n.limit], true
	}
	return kept
}

// eventRows answers a read of the events of resources, newest first, inside its window.
func (p *provider) eventRows(ctx context.Context, request sdk.QueryRequest) (sdk.QueryResponse, error) {
	rows := request.Window.Rows
	if rows.Cursor != "" {
		return sdk.QueryResponse{}, sdk.Invalid(errors.New("no cursor was issued"))
	}
	for i := range request.Subjects {
		if s := request.Subjects[i]; s.PluginID != pluginID || s.Subject.Reference == nil || s.Subject.Part != nil {
			return unsupported(sdk.KindEvents, "events are read of one resource, or of a connection live"), nil
		}
	}
	ctx, cancel := context.WithTimeout(ctx, request.Deadline)
	defer cancel()
	found := &newest{limit: rows.Limit, byID: map[string]foundEvent{}}
	asked := &served{}
	var allowed, refused []int
	for i := range request.Subjects {
		subject := request.Subjects[i].Subject
		err := p.kube(ctx, subject.Route, func(ctx context.Context, client *kubernetes.Clientset) error {
			asked.client = client
			scope, there, err := asked.scopeOf(ctx, subject.Reference)
			if err != nil || !there {
				return err
			}
			_, more, err := listEvents(ctx, client, &scope, func(event *corev1.Event) {
				e := row(event)
				if when := happened(&e); e.ID != "" && when >= rows.Since && (rows.Until == 0 || when <= rows.Until) {
					found.add(foundEvent{Event: e, subject: i})
				}
			})
			found.cut = found.cut || more
			return err
		})
		switch {
		case denied(err):
			refused = append(refused, i)
		case err != nil:
			return sdk.QueryResponse{}, eventFailure(err)
		default:
			allowed = append(allowed, i)
		}
	}
	return eventFrames(request, found, allowed, refused)
}

// eventFrames is the answer of a read: the newest of the events found, of the subjects that may be read, and a status
// that says which were refused. Beside a refusal, what was read is said to be cut.
func eventFrames(request sdk.QueryRequest, found *newest, allowed, refused []int) (sdk.QueryResponse, error) {
	var frames []sdk.Frame
	if len(allowed) != 0 {
		kept := found.trim()
		builder := sdk.NewEvents(sdk.EventsSpec{
			Source: sdk.Source{PluginID: pluginID, ConnectionID: request.Connection, Native: true}, Rows: len(kept),
		})
		numbers := make(map[int]uint32, len(allowed))
		for _, i := range allowed {
			n, err := builder.AddSubject(request.Subjects[i].PluginID, request.Subjects[i].Subject)
			if err != nil {
				return sdk.QueryResponse{}, sdk.Invalid(err)
			}
			numbers[i] = n
		}
		for i := range kept {
			kept[i].Subject = numbers[kept[i].subject]
			builder.Event(kept[i].Event)
		}
		frame, err := builder.Frame()
		if err != nil {
			return sdk.QueryResponse{}, sdk.TooLarge(err)
		}
		if found.cut {
			cutBy(&frame, sdk.CauseRows)
		}
		if len(refused) != 0 {
			cutBy(&frame, sdk.CauseBudget)
		}
		frames = append(frames, frame)
	}
	if len(refused) != 0 {
		named := sdk.NewEvents(sdk.EventsSpec{Source: sdk.Source{PluginID: pluginID, ConnectionID: request.Connection, Native: true}})
		for _, i := range refused {
			if _, err := named.AddSubject(request.Subjects[i].PluginID, request.Subjects[i].Subject); err != nil {
				return sdk.QueryResponse{}, sdk.Invalid(err)
			}
		}
		table, err := named.Frame()
		if err != nil {
			return sdk.QueryResponse{}, sdk.TooLarge(err)
		}
		frame := sdk.NoData(sdk.KindEvents, sdk.StatusDenied, reasonEventsDenied)
		frame.Meta.Subjects = table.Meta.Subjects
		frames = append(frames, frame)
	}
	return sdk.QueryResponse{Frames: frames}, nil
}

// cutBy says that something was left out of the frame, for the cause.
func cutBy(frame *sdk.Frame, cause sdk.Cause) {
	if !slices.Contains(frame.Meta.Truncated.Causes, cause) {
		frame.Meta.Truncated = sdk.Cut(append(slices.Clone(frame.Meta.Truncated.Causes), cause)...)
	}
}
