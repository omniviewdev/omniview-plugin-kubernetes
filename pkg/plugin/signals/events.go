package signals

// The events of the cluster, read of events.k8s.io/v1: those of one resource by the UID of the object that it is, so
// that nothing of an earlier object of its name is shown, and those of a whole connection, live only.

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	eventsv1 "k8s.io/api/events/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/severity"
	sdk "github.com/omniviewdev/plugin-sdk/pkg/signals"
)

// signalEvents is the id of the events signal.
const signalEvents = "events"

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

// eventScope is which events are read: those of the object whose UID is uid, in namespace, or where uid is empty, all
// of the connection's.
type eventScope struct {
	namespace, uid string
}

func (s eventScope) options(resourceVersion string) metav1.ListOptions {
	options := metav1.ListOptions{ResourceVersion: resourceVersion}
	if s.uid != "" {
		options.FieldSelector = "regarding.uid=" + s.uid
	}
	return options
}

// holds says whether event is of the scope. The server has selected by the UID already; an event of another object is
// not shown whatever it answered.
func (s eventScope) holds(event *eventsv1.Event) bool {
	return s.uid == "" || string(event.Regarding.UID) == s.uid
}

// listEvents gives every event of the scope to take, page by page, as far as the bound; and says where a watch goes on
// from, and whether the bound left events out.
func listEvents(
	ctx context.Context, client kubernetes.Interface, scope eventScope, take func(*eventsv1.Event),
) (resourceVersion string, more bool, err error) {
	options := scope.options("")
	options.Limit = eventPage
	for range eventPages {
		list, err := client.EventsV1().Events(scope.namespace).List(ctx, options)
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

// row is an event as a frame holds it, without its subject.
func row(event *eventsv1.Event) sdk.Event {
	first := event.EventTime.Time
	if first.IsZero() {
		first = event.DeprecatedFirstTimestamp.Time
	}
	if first.IsZero() {
		first = event.CreationTimestamp.Time
	}
	last, count := event.DeprecatedLastTimestamp.Time, int64(event.DeprecatedCount)
	if series := event.Series; series != nil {
		last, count = series.LastObservedTime.Time, int64(series.Count)
	}
	out := sdk.Event{
		Time: first.UnixMicro(), Severity: severity.Info, Reason: event.Reason, Message: event.Note,
		Count: max(count, 0), ID: string(event.UID), Origin: event.ReportingController,
	}
	if out.Origin == "" {
		out.Origin = event.DeprecatedSource.Component
	}
	if last.After(first) {
		out.Last = last.UnixMicro()
	}
	if event.Type == "Warning" {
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

// scopeOf is the events of the resource that ref names. A reference that has no incarnation is of the object that has
// its name now, whose UID is read; an object that is not there has no events, which found says.
func scopeOf(ctx context.Context, client kubernetes.Interface, ref *resourcev2.ResourceReference) (scope eventScope, found bool, err error) {
	scope.namespace = namespaceOf(ref)
	if ref.Incarnation != nil && *ref.Incarnation != "" {
		scope.uid = *ref.Incarnation
		return scope, true, nil
	}
	scope.uid, err = objectUID(ctx, client, ref, scope.namespace)
	switch {
	case apierrors.IsNotFound(err):
		return scope, false, nil
	case err != nil:
		return scope, false, err
	}
	// A UID that is empty would select every event of the namespace.
	return scope, scope.uid != "", nil
}

// objectUID reads the UID of the object that ref names, of the version that the server prefers of its group.
func objectUID(ctx context.Context, client kubernetes.Interface, ref *resourcev2.ResourceReference, namespace string) (string, error) {
	group, plural, ok := strings.Cut(strings.TrimPrefix(ref.Address.Type, "k8s:"), "/")
	name := ref.Address.ID
	if !ok || plural == "" || name == "" || strings.ContainsAny(plural+name+namespace, "/%") || name == ".." || namespace == ".." {
		return "", sdk.Unsupported(nil)
	}
	path := []string{"/api", "v1"}
	if group != "" {
		groups, err := client.Discovery().ServerGroups()
		if err != nil {
			return "", err
		}
		i := slices.IndexFunc(groups.Groups, func(g metav1.APIGroup) bool { return g.Name == group })
		if i < 0 {
			return "", sdk.Unsupported(nil)
		}
		path = []string{"/apis", group, groups.Groups[i].PreferredVersion.Version}
	}
	if namespace != "" {
		path = append(path, "namespaces", namespace)
	}
	raw, err := client.Discovery().RESTClient().Get().AbsPath(append(path, plural, name)...).DoRaw(ctx)
	if err != nil {
		return "", err
	}
	var object struct {
		Metadata struct {
			UID string `json:"uid"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal(raw, &object); err != nil {
		return "", errEventsUnread
	}
	return object.Metadata.UID, nil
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
	var (
		found        []foundEvent
		cut, refused bool
	)
	for i := range request.Subjects {
		subject := request.Subjects[i].Subject
		err := p.kube(ctx, subject.Route, func(ctx context.Context, client *kubernetes.Clientset) error {
			scope, there, err := scopeOf(ctx, client, subject.Reference)
			if err != nil || !there {
				return err
			}
			_, more, err := listEvents(ctx, client, scope, func(event *eventsv1.Event) {
				e := row(event)
				if happened(&e) >= rows.Since && (rows.Until == 0 || e.Time <= rows.Until) && e.ID != "" {
					found = append(found, foundEvent{Event: e, subject: i})
				}
			})
			cut = cut || more
			return err
		})
		switch {
		case denied(err):
			refused = true
		case err != nil:
			return sdk.QueryResponse{}, eventFailure(err)
		}
	}
	// A refusal that leaves no event is told as one; beside events that may be read, those are the answer.
	if refused && len(found) == 0 {
		return sdk.QueryResponse{Frames: []sdk.Frame{sdk.NoData(sdk.KindEvents, sdk.StatusDenied, reasonEventsDenied)}}, nil
	}
	return eventFrame(request, found, cut)
}

// eventFrame is the answer of a read: the newest of the events found, as many as it asks for.
func eventFrame(request sdk.QueryRequest, found []foundEvent, cut bool) (sdk.QueryResponse, error) {
	slices.SortStableFunc(found, func(a, b foundEvent) int { return cmp.Compare(happened(&b.Event), happened(&a.Event)) })
	if limit := request.Window.Rows.Limit; len(found) > limit {
		found, cut = found[:limit], true
	}
	builder := sdk.NewEvents(sdk.EventsSpec{
		Source: sdk.Source{PluginID: pluginID, ConnectionID: request.Connection, Native: true}, Rows: len(found),
	})
	numbers := make([]uint32, len(request.Subjects))
	for i := range request.Subjects {
		n, err := builder.AddSubject(request.Subjects[i].PluginID, request.Subjects[i].Subject)
		if err != nil {
			return sdk.QueryResponse{}, sdk.Invalid(err)
		}
		numbers[i] = n
	}
	seen := make(map[string]struct{}, len(found))
	for i := range found {
		// Two subjects that name one object hold its events once: an id is in a frame once.
		if _, twice := seen[found[i].ID]; twice {
			continue
		}
		seen[found[i].ID] = struct{}{}
		found[i].Subject = numbers[found[i].subject]
		builder.Event(found[i].Event)
	}
	frame, err := builder.Frame()
	if err != nil {
		return sdk.QueryResponse{}, sdk.TooLarge(err)
	}
	if cut && !slices.Contains(frame.Meta.Truncated.Causes, sdk.CauseRows) {
		frame.Meta.Truncated = sdk.Cut(append(slices.Clone(frame.Meta.Truncated.Causes), sdk.CauseRows)...)
	}
	return sdk.QueryResponse{Frames: []sdk.Frame{frame}}, nil
}

// groupVersion parses the apiVersion of an object that an event is about.
func groupVersion(apiVersion string) (schema.GroupVersion, bool) {
	gv, err := schema.ParseGroupVersion(apiVersion)
	return gv, err == nil && gv.Version != ""
}
