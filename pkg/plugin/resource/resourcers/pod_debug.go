package resourcers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/distribution/reference"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/debugwait"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/validation"
)

// debugRequest deliberately excludes arbitrary container and security fields.
type debugRequest struct {
	PodUID               string            `json:"podUID"`
	Name                 string            `json:"name"`
	Target               string            `json:"targetContainerName"`
	Image                string            `json:"image"`
	Command              []string          `json:"command"`
	Profile              string            `json:"profile"`
	ElevatedAcknowledged bool              `json:"elevatedAcknowledged"`
	ImagePullPolicy      corev1.PullPolicy `json:"imagePullPolicy"`
	Env                  map[string]string `json:"env"`
	VolumeMounts         []debugMount      `json:"volumeMounts"`
}

type debugMount struct {
	Name      string `json:"name"`
	MountPath string `json:"mountPath"`
	ReadOnly  bool   `json:"readOnly"`
}

func (p *PodResourcer) GetActions(context.Context, *clients.ClientSet) ([]sdkaction.Descriptor, error) {
	return []sdkaction.Descriptor{{
		// Kept for a call by its exact name. A hidden action is offered to nobody, a person or an agent: the Pod page draws its own form and asks `debugStartAction`.
		Hidden:      true,
		ID:          "debug-create",
		Label:       "Add Debug Container",
		Description: "Add a targeted ephemeral inspection container",
		Icon:        "wrench",
		Scope:       sdkaction.ScopeInstance,
		Effect:      sdkaction.EffectDestructive,
		Group:       "inspection",
		Order:       10,
		Confirmation: &sdkaction.Confirmation{
			Title:   "Add a debug container to pod {name}?",
			Message: "Cannot be removed from the pod. Sysadmin profile: privileged, root on the node, no time limit. An elevated profile grants more access.",
			Label:   "Add Debug Container",
		},
		ParamsSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"podUID":               {Type: sdkaction.SchemaString, MinLength: new(uint64(1)), Description: "The target Pod's metadata.uid, not its name"},
				"name":                 {Type: sdkaction.SchemaString, MinLength: new(uint64(1)), Description: "Unique name for the debug container (DNS label)"},
				"targetContainerName":  {Type: sdkaction.SchemaString, MinLength: new(uint64(1)), Description: "Name of the existing container to inspect"},
				"image":                {Type: sdkaction.SchemaString, MinLength: new(uint64(1)), Description: "Debug container image reference"},
				"command":              {Type: sdkaction.SchemaArray, Items: &sdkaction.SchemaProperty{Type: sdkaction.SchemaString}, Description: "Program and arguments (default: sh)"},
				"profile":              {Type: sdkaction.SchemaString, Title: "Security profile", Enum: []string{"restricted", "netadmin", "sysadmin"}, Default: json.RawMessage(`"restricted"`)},
				"elevatedAcknowledged": {Type: sdkaction.SchemaBoolean, Description: "Set true to acknowledge additional access for netadmin or sysadmin"},
				"imagePullPolicy":      {Type: sdkaction.SchemaString, Title: "Image pull policy", Enum: []string{"IfNotPresent", "Always"}, Default: json.RawMessage(`"IfNotPresent"`)},
				"env":                  {Type: sdkaction.SchemaObject, Description: "Environment variable names and string values"},
				"volumeMounts": {
					Type:        sdkaction.SchemaArray,
					Description: "Existing Pod volumes to mount",
					Items: &sdkaction.SchemaProperty{
						Type: sdkaction.SchemaObject,
						Properties: map[string]sdkaction.SchemaProperty{
							"name":      {Type: sdkaction.SchemaString},
							"mountPath": {Type: sdkaction.SchemaString},
							"readOnly":  {Type: sdkaction.SchemaBoolean},
						},
						Required:             []string{"name", "mountPath", "readOnly"},
						AdditionalProperties: new(false),
					},
				},
			},
			Required:             []string{"podUID", "name", "targetContainerName", "image"},
			AdditionalProperties: new(false),
		},
	}, podExecActionDescriptor(), debugStartDescriptor(debugStartAction), debugStartDescriptor(debugStartRootAction)}, nil
}

func (p *PodResourcer) StreamAction(context.Context, *clients.ClientSet, resource.ActionRequest, chan<- sdkaction.Event[resource.Value, resource.ResourceOperationError, resource.ActivityPresentation]) error {
	return &resource.ResourceOperationError{Code: "UNSUPPORTED", Title: "Unsupported operation", Message: "Debug creation is not a streaming action."}
}

func (p *PodResourcer) ExecuteAction(ctx context.Context, client *clients.ClientSet, input resource.ActionRequest) (resource.Value, error) {
	if err := resource.ValidateActionRequest(input); err != nil {
		return resource.Value{}, err
	}
	switch input.Action {
	case "exec":
		return p.executeExec(ctx, client, input)
	case debugStartAction, debugStartRootAction:
		return p.startDebug(ctx, client, input)
	case "debug-create":
	default:
		return resource.Value{}, resource.NewError("UNSUPPORTED", "Unknown Pod action")
	}
	if input.TypeTarget != nil || input.Reference.Address.Provider != "kubernetes" || input.Reference.Address.Type != "k8s:/pods" {
		return resource.Value{}, resource.NewError("INVALID_REQUEST", "Debug creation requires an exact native Pod reference")
	}
	namespace, err := nativeRequestNamespace(input.Reference.Address.Scope)
	if err != nil || namespace == "" {
		return resource.Value{}, invalidDebugRequest(fmt.Errorf("Pod name and namespace are required"))
	}
	if client == nil || client.KubeClient == nil {
		return resource.Value{}, resource.NewError("UNAVAILABLE", "Kubernetes client is required")
	}
	params, err := nativeActionParams(input.Input)
	if err != nil {
		return resource.Value{}, invalidDebugRequest(err)
	}
	request, entry, err := decodeDebugRequest(params)
	if err != nil {
		return resource.Value{}, invalidDebugRequest(err)
	}
	if input.Reference.Incarnation != nil && *input.Reference.Incarnation != request.PodUID {
		return resource.Value{}, invalidDebugRequest(fmt.Errorf("Pod UID does not match the reference"))
	}
	pods := client.KubeClient.CoreV1().Pods(namespace)
	for range 5 {
		pod, err := pods.Get(ctx, input.Reference.Address.ID, metav1.GetOptions{})
		if err != nil {
			return resource.Value{}, err
		}
		if string(pod.UID) != request.PodUID {
			return resource.Value{}, invalidDebugRequest(errPodReplaced)
		}
		for _, existing := range pod.Spec.EphemeralContainers {
			if existing.Name != entry.Name {
				continue
			}
			if !sameDebugEntry(existing, entry) {
				return resource.Value{}, invalidDebugRequest(fmt.Errorf("debug container name %q already exists with different configuration", entry.Name))
			}
			return debugActionResult(pod, entry.Name, false)
		}
		if err := validateDebugPod(pod, request); err != nil {
			return resource.Value{}, invalidDebugRequest(err)
		}
		updated := pod.DeepCopy()
		updated.Spec.EphemeralContainers = append(updated.Spec.EphemeralContainers, entry)
		accepted, err := pods.UpdateEphemeralContainers(ctx, input.Reference.Address.ID, updated, metav1.UpdateOptions{})
		if err == nil {
			return debugActionResult(accepted, entry.Name, true)
		}
		if apierrors.IsConflict(err) {
			continue
		}
		// Authoritative client errors cannot conceal an accepted mutation. A server
		// timeout (including HTTP 408) can, so it must reconcile like a network error.
		if status, ok := err.(apierrors.APIStatus); ok {
			code := status.Status().Code
			if code >= 400 && code < 500 && code != 408 {
				// The only tries before this one were refused as conflicts.
				return resource.Value{}, writeoutcome.Mark(err, err)
			}
		}
		reconcileCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		observed, getErr := pods.Get(reconcileCtx, input.Reference.Address.ID, metav1.GetOptions{})
		cancel()
		if getErr == nil && string(observed.UID) == request.PodUID {
			for _, existing := range observed.Spec.EphemeralContainers {
				if existing.Name == entry.Name && sameDebugEntry(existing, entry) {
					return debugActionResult(observed, entry.Name, true)
				}
			}
		}
		return resource.Value{}, writeoutcome.Unknown(&resource.ResourceOperationError{Code: "PROVIDER_ERROR", Title: "Debug creation outcome unknown", Message: "The debug container request may have succeeded. Inspect the reserved container before retrying.", Err: err})
	}
	return resource.Value{}, &resource.ResourceOperationError{Code: "CONFLICT", Title: "Debug creation conflicted", Message: "Debug creation conflicted repeatedly; no new name was submitted."}
}

// maxDebugImage holds a repository (255), a tag (128) and a digest.
const maxDebugImage = 512

// The actions of the Pod page's debug form (the new UI): a debug container from the image and the target the person chose,
// restricted or root. Nothing the reference knows is asked. The container cannot be removed, so the host asks the person first;
// the terminal that waits for the container (`debugwait`) is open by then, from the press of the form. The access is which
// action runs, and not a parameter: the host's question is the descriptor's, and Root's says what Root gives.
const (
	debugStartAction     = "debug-start"
	debugStartRootAction = "debug-start-root"
)

// rootAccess is the profile of `debugStartRootAction`; `debug-create` does not declare it.
const rootAccess = "root"

// A Pod that shares the node's namespaces gives root in it the node's processes, or its traffic: no root container is added to one.
var (
	errRootOnNodeProcesses = errors.New("root access on a Pod with hostPID")
	errRootOnNodeNetwork   = errors.New("root access on a Pod with hostNetwork")
)

var errPodReplaced = errors.New("Pod UID changed") //nolint:staticcheck // Pod is the name of the kind.

// podSecurityRefusal takes the level from the API server's refusal, and nothing else of its text.
var podSecurityRefusal = regexp.MustCompile(`violates PodSecurity "(baseline|restricted):`)

func debugStartDescriptor(action string) sdkaction.Descriptor {
	text := func(description string) sdkaction.SchemaProperty {
		return sdkaction.SchemaProperty{Type: sdkaction.SchemaString, MinLength: new(uint64(1)), Description: description}
	}
	// The Pod page's form is the yes, so its run asks nothing more. A run that is asked about apart (an automation, a burst) has a yes or a no for a write; root is destructive,
	// and has the Pod's name typed.
	label, order, effect := "Debug container", int32(20), sdkaction.EffectWrite
	title := "Add a debug container to pod {name}?"
	message := "Access: Restricted. The image and the target container are listed with this question. The new container shares the Pod's network and sees the target's processes. It cannot be removed: it stays in the Pod until the Pod ends."
	if action == debugStartRootAction {
		label, order, effect = "Debug container as root", 40, sdkaction.EffectDestructive
		title = "Add a root debug container to pod {name}?"
		message = "Access: Root: full control of the target's files, processes and secrets, and of every container that shares its processes; can capture traffic. Image and target are listed with this question. It cannot be removed: it stays in the Pod until the Pod ends."
	}
	return sdkaction.Descriptor{
		ID: action, Label: label, Description: "Adds a debug container beside one container of this Pod. It cannot be removed.",
		Icon: "wrench", Group: "inspection", Order: order, Scope: sdkaction.ScopeInstance, Effect: effect, Hidden: true,
		Confirmation: &sdkaction.Confirmation{
			Title:   title,
			Message: message,
			Label:   "Add Debug Container",
		},
		Presentation:    &sdkaction.Presentation{Agent: new(false)},
		DeadlineSeconds: 30,
		ParamsSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"name":                text("The name the debug container gets."),
				"image":               text("The debug container's image."),
				"targetContainerName": text("The running container to inspect."),
			},
			Required:             []string{"name", "image", "targetContainerName"},
			AdditionalProperties: new(false),
		},
	}
}

func (p *PodResourcer) startDebug(ctx context.Context, client *clients.ClientSet, input resource.ActionRequest) (resource.Value, error) {
	params, err := nativeActionParams(input.Input)
	name, _ := params["name"].(string)
	var result resource.Value
	switch uid := input.Reference.Incarnation; {
	case err != nil || uid == nil || len(params) != 3:
		err = invalidDebugRequest(fmt.Errorf("a name, an image and a target of one Pod are required"))
	case params["name"] == nil || params["image"] == nil || params["targetContainerName"] == nil:
		err = invalidDebugRequest(fmt.Errorf("a name, an image and a target are required"))
	default:
		params["podUID"] = *uid
		if input.Action == debugStartRootAction {
			params["profile"], params["elevatedAcknowledged"] = rootAccess, true
		}
		request := input
		request.Action = "debug-create"
		if request.Input, err = resource.ValueFromNative(params); err == nil {
			result, err = p.ExecuteAction(ctx, client, request)
		}
	}
	if err == nil {
		return result, nil
	}
	refusal := debugStartRefusal(input.Action, err)
	if scope := input.Reference.Address.Scope; len(scope) == 1 {
		debugwait.Refused(debugwait.Key{Connection: input.Route.Connection, Namespace: scope[0].Value, Pod: input.Reference.Address.ID, Container: name}, refusal.Message)
	}
	return resource.Value{}, refusal
}

// debugStartRefusal says why a debug container was not added, in words of its own: the server's can name anything. A refusal that is no matter of a right is told by the rule of
// every refusal (diag/sentence.go), under INVALID_INPUT, whose sentence the page shows as it is.
func debugStartRefusal(action string, err error) *resource.ResourceOperationError {
	code, words := "PROVIDER_ERROR", "The debug container may not have been added. Check the Pod before you try again."
	var known *resource.ResourceOperationError
	var status apierrors.APIStatus
	var said metav1.Status
	if errors.As(err, &status) {
		said = status.Status()
	}
	denial, denied := diag.Refuser(said.Message)
	switch {
	case errors.Is(err, errRootOnNodeProcesses):
		code, words = "UNSUPPORTED", "This Pod shares the node's processes: root here would be root on the node."
	case errors.Is(err, errRootOnNodeNetwork):
		code, words = "UNSUPPORTED", "This Pod uses the node's network: root here could capture the node's traffic."
	case errors.Is(err, errPodReplaced):
		code, words = "CONFLICT", "The Pod was replaced. Open it again to debug the new one."
	case apierrors.IsForbidden(err) && podSecurityRefusal.MatchString(err.Error()):
		level := podSecurityRefusal.FindStringSubmatch(err.Error())[1]
		refused := "root access. Choose Restricted."
		if action != debugStartRootAction {
			refused = "a debug container in this Pod."
		}
		code, words = "UNSUPPORTED", fmt.Sprintf("This namespace enforces the %q Pod Security standard, which does not allow %s", level, refused)
	case denied && (said.Code == 400 || said.Code == 403 || said.Code == 422):
		code, words = "INVALID_INPUT", denial
	case said.Code == 403 && diag.RuleRefusal(said.Message):
		code, words = "INVALID_INPUT", diag.OwnSentence(said.Message, diag.RefusedRequest, diag.KnownForbidden, diag.PodSecurityForm)
	case apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err):
		code, words = "FORBIDDEN", "You may not add a debug container to this Pod. It needs update on pods/ephemeralcontainers, and the cluster's policy must allow it."
	case apierrors.IsNotFound(err):
		code, words = "NOT_FOUND", "The Pod no longer exists."
	case apierrors.IsInvalid(err) || apierrors.IsBadRequest(err) || errors.As(err, &known) && known.Code == "INVALID_REQUEST":
		code, words = "INVALID_REQUEST", "The cluster refused the debug container. Check the image name and that the target container is running."
	}
	return &resource.ResourceOperationError{Code: code, Title: "Debug container not added", Message: words, Err: err}
}

func invalidDebugRequest(err error) *resource.ResourceOperationError {
	return &resource.ResourceOperationError{Code: "INVALID_REQUEST", Title: "Cannot start debug container", Message: "The Pod debug request is invalid or no longer matches the Pod", Err: err}
}

func debugActionResult(pod *corev1.Pod, name string, created bool) (resource.Value, error) {
	data, err := runtime.DefaultUnstructuredConverter.ToUnstructured(pod)
	if err != nil {
		return resource.Value{}, writeoutcome.Unknown(&resource.ResourceOperationError{Code: "PROVIDER_ERROR", Title: "Debug result unavailable", Message: "The debug request may have succeeded, but its Pod result could not be encoded. Inspect the reserved container before retrying.", Err: err})
	}
	value, err := resource.ValueFromNative(map[string]any{"success": true, "data": map[string]any{"pod": data, "podUID": string(pod.UID), "containerName": name, "created": created}})
	// The container is on the Pod: an answer that cannot be worded does not say that nothing changed.
	return value, writeoutcome.Unknown(err)
}

func decodeDebugRequest(params map[string]interface{}) (debugRequest, corev1.EphemeralContainer, error) {
	var r debugRequest
	var entry corev1.EphemeralContainer
	encoded, err := json.Marshal(params)
	if err != nil {
		return r, entry, err
	}
	decoder := json.NewDecoder(bytes.NewReader(encoded))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&r); err != nil {
		return r, entry, fmt.Errorf("invalid debug parameters: %w", err)
	}
	var values interface{}
	if err := json.Unmarshal(encoded, &values); err != nil {
		return r, entry, err
	}
	if hasDebugNull(values) {
		return r, entry, fmt.Errorf("debug parameters cannot contain null values")
	}
	if r.PodUID == "" || r.Target == "" {
		return r, entry, fmt.Errorf("podUID and targetContainerName are required")
	}
	if len(validation.IsDNS1123Label(r.Name)) != 0 {
		return r, entry, fmt.Errorf("name must be a valid DNS label")
	}
	// An ephemeral container cannot be removed, so a name that no registry could serve is refused before one is added.
	if len(r.Image) > maxDebugImage {
		return r, entry, fmt.Errorf("image reference is longer than %d characters", maxDebugImage)
	}
	if _, err := reference.ParseNormalizedNamed(r.Image); err != nil {
		return r, entry, fmt.Errorf("image must be an image reference: %w", err)
	}
	if _, exists := params["command"]; !exists {
		r.Command = []string{"sh"}
	}
	if len(r.Command) == 0 || strings.TrimSpace(r.Command[0]) == "" {
		return r, entry, fmt.Errorf("command must contain an executable")
	}
	for _, arg := range r.Command {
		if strings.ContainsRune(arg, 0) {
			return r, entry, fmt.Errorf("command contains NUL")
		}
	}
	if r.Profile == "" {
		r.Profile = "restricted"
	}
	if r.Profile != "restricted" && r.Profile != "netadmin" && r.Profile != "sysadmin" && r.Profile != rootAccess {
		return r, entry, fmt.Errorf("unsupported debug profile %q", r.Profile)
	}
	if r.Profile != "restricted" && !r.ElevatedAcknowledged {
		return r, entry, fmt.Errorf("elevated profile requires explicit acknowledgment")
	}
	if r.ImagePullPolicy == "" {
		r.ImagePullPolicy = corev1.PullIfNotPresent
	}
	if r.ImagePullPolicy != corev1.PullIfNotPresent && r.ImagePullPolicy != corev1.PullAlways {
		return r, entry, fmt.Errorf("unsupported imagePullPolicy")
	}
	uid, nonRoot, no := int64(1000), true, false
	sc := &corev1.SecurityContext{RunAsUser: &uid, RunAsNonRoot: &nonRoot, AllowPrivilegeEscalation: &no, Capabilities: &corev1.Capabilities{Drop: []corev1.Capability{"ALL"}}, SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault}}
	// Root in the Pod's namespaces, not privileged: SYS_PTRACE reads another user's files and environment through /proc, and NET_RAW captures traffic where the runtime does not give it by default (CRI-O). A Pod that asks for non-root would refuse user 0, so the container says otherwise.
	if r.Profile == rootAccess {
		root, asRoot := int64(0), false
		sc = &corev1.SecurityContext{RunAsUser: &root, RunAsNonRoot: &asRoot, Capabilities: &corev1.Capabilities{Add: []corev1.Capability{"SYS_PTRACE", "NET_RAW"}}, SeccompProfile: &corev1.SeccompProfile{Type: corev1.SeccompProfileTypeRuntimeDefault}}
	}
	if r.Profile == "netadmin" {
		sc.Capabilities.Add = []corev1.Capability{"NET_ADMIN", "NET_RAW"}
	}
	if r.Profile == "sysadmin" {
		yes := true
		sc = &corev1.SecurityContext{Privileged: &yes}
	}
	entry = corev1.EphemeralContainer{EphemeralContainerCommon: corev1.EphemeralContainerCommon{Name: r.Name, Image: r.Image, Command: r.Command, ImagePullPolicy: r.ImagePullPolicy, Stdin: true, TTY: true, SecurityContext: sc}, TargetContainerName: r.Target}
	keys := make([]string, 0, len(r.Env))
	for name, value := range r.Env {
		if len(validation.IsEnvVarName(name)) != 0 || strings.ContainsRune(value, 0) {
			return r, entry, fmt.Errorf("invalid environment variable %q", name)
		}
		keys = append(keys, name)
	}
	sort.Strings(keys)
	for _, name := range keys {
		entry.Env = append(entry.Env, corev1.EnvVar{Name: name, Value: r.Env[name]})
	}
	paths := make(map[string]bool, len(r.VolumeMounts))
	for _, mount := range r.VolumeMounts {
		if !mount.ReadOnly || mount.Name == "" || !path.IsAbs(mount.MountPath) || path.Clean(mount.MountPath) != mount.MountPath || strings.ContainsRune(mount.MountPath, 0) || paths[mount.MountPath] {
			return r, entry, fmt.Errorf("mounts must have unique absolute paths and be explicitly read-only")
		}
		paths[mount.MountPath] = true
		entry.VolumeMounts = append(entry.VolumeMounts, corev1.VolumeMount{Name: mount.Name, MountPath: mount.MountPath, ReadOnly: true})
	}
	return r, entry, nil
}

func validateDebugPod(pod *corev1.Pod, r debugRequest) error {
	if string(pod.UID) != r.PodUID {
		return fmt.Errorf("Pod UID changed")
	}
	if pod.DeletionTimestamp != nil || pod.Status.Phase == corev1.PodSucceeded || pod.Status.Phase == corev1.PodFailed {
		return fmt.Errorf("Pod is deleting or terminal")
	}
	if _, mirror := pod.Annotations["kubernetes.io/config.mirror"]; mirror {
		return fmt.Errorf("static mirror Pods cannot be debugged")
	}
	if source := pod.Annotations["kubernetes.io/config.source"]; source != "" && source != "api" {
		return fmt.Errorf("static Pods cannot be debugged")
	}
	if r.Profile == rootAccess && pod.Spec.HostPID {
		return errRootOnNodeProcesses
	}
	if r.Profile == rootAccess && pod.Spec.HostNetwork {
		return errRootOnNodeNetwork
	}
	target := false
	for _, c := range pod.Spec.Containers {
		if c.Name == r.Name {
			return fmt.Errorf("name collides with application container")
		}
		if c.Name == r.Target {
			target = true
		}
	}
	for _, c := range pod.Spec.InitContainers {
		if c.Name == r.Name {
			return fmt.Errorf("name collides with init container")
		}
	}
	running := false
	for _, status := range pod.Status.ContainerStatuses {
		if status.Name == r.Target && status.State.Running != nil {
			running = true
		}
	}
	if !target || !running {
		return fmt.Errorf("target %q is not a running regular container", r.Target)
	}
	for _, mount := range r.VolumeMounts {
		found := false
		for _, volume := range pod.Spec.Volumes {
			if volume.Name == mount.Name {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("volume %q does not exist", mount.Name)
		}
	}
	return nil
}

func sameDebugEntry(a, b corev1.EphemeralContainer) bool {
	// Kubernetes defaults these fields on persisted entries. Normalize only
	// documented API defaults, never discard user-supplied configuration.
	if a.TerminationMessagePath == "/dev/termination-log" {
		a.TerminationMessagePath = ""
	}
	if a.TerminationMessagePolicy == corev1.TerminationMessageReadFile {
		a.TerminationMessagePolicy = ""
	}
	return reflect.DeepEqual(a, b)
}

func hasDebugNull(value interface{}) bool {
	switch v := value.(type) {
	case nil:
		return true
	case map[string]interface{}:
		for _, child := range v {
			if hasDebugNull(child) {
				return true
			}
		}
	case []interface{}:
		for _, child := range v {
			if hasDebugNull(child) {
				return true
			}
		}
	}
	return false
}
