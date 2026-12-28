package operate

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"

	"helm.sh/helm/v4/pkg/kube"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
)

// identity is which object it is and whose. A controller that works on an object never changes it. The zero value is
// no object.
type identity struct {
	uid, release, namespace, policy string
	// manager is what the label says that Helm asks for.
	manager string
	tools   [len(toolMarks)]string
}

// toolMarks are where Flux and Argo CD write that an object is theirs.
var toolMarks = [...]struct{ tool, group, name string }{
	{"Flux", "labels", "helm.toolkit.fluxcd.io/name"}, {"Flux", "labels", "kustomize.toolkit.fluxcd.io/name"},
	{"Argo CD", "annotations", "argocd.argoproj.io/tracking-id"}, {"Argo CD", "labels", "argocd.argoproj.io/instance"},
}

func identityOf(live map[string]any) identity {
	metadata, _ := live["metadata"].(map[string]any)
	uid, _ := metadata["uid"].(string)
	out := identity{
		uid: uid, release: textIn(live, "annotations", releaseName), namespace: textIn(live, "annotations", releaseNamespace), policy: textIn(live, "annotations", kube.ResourcePolicyAnno), manager: textIn(live, "labels", managedBy),
	}
	for i, mark := range toolMarks {
		out.tools[i] = textIn(live, mark.group, mark.name)
	}
	return out
}

// became says what an object is now that it was not in the plan, or nothing.
func (planned identity) became(now identity) string {
	if planned == now {
		return ""
	}
	if now.release != planned.release || now.namespace != planned.namespace {
		if now.release == "" {
			return "has no mark of this release any more"
		}
		return "belongs to release " + manifests.Clip(now.namespace+"/"+now.release, 200) + " now"
	}
	if now.manager != planned.manager {
		return "has another label for who manages it now"
	}
	for i, mark := range toolMarks {
		if now.tools[i] != planned.tools[i] {
			return "has other marks of " + mark.tool + " now"
		}
	}
	switch {
	case planned.uid == "":
		return "was made by another client after the plan"
	case now.uid != planned.uid:
		return "is another object of the same name now"
	}
	return "has another resource policy now"
}

var (
	errOthers  = errors.New("the object is not the one of the plan any more")
	errNoPlan  = errors.New("a write that no plan names")
	errNoShape = errors.New("a write that no condition can be put on")
)

// tries is how often a write is sent whose object something else changed in between, such as a controller.
const tries = 5

// careful sends a write only to the object that the plan names. It looks at the object right before, and tells the API
// server which version it saw: one that changed since is refused there, and looked at again here. Between the look
// and the write nothing can come. A creation is refused when the object exists: a plain one always is, and an apply
// because it names a version that no object has.
//
// Whether the release is still the same is asked last, so that only the write itself is on its way after it.
func (g *gate) careful(req *http.Request) (*http.Response, error) {
	var body []byte
	if req.Body != nil {
		var err error
		body, err = io.ReadAll(req.Body)
		_ = req.Body.Close()
		if err != nil {
			return nil, err
		}
	}
	g.mu.Lock()
	a := g.now
	g.mu.Unlock()
	if a == nil || a.who == nil || a.at == nil {
		return nil, errNoPlan
	}
	if !a.at.allows(req, body) {
		return nil, errHidden
	}
	kind := req.Header.Get("Content-Type")
	known := false
	for try := 1; ; try++ {
		var version string
		if req.Method != http.MethodPost {
			look := req.Clone(req.Context())
			look.Method, look.Body, look.ContentLength, look.GetBody, look.URL.RawQuery = http.MethodGet, nil, 0, nil, ""
			look.Header.Del("Content-Type")
			look.Header.Set("Accept", "application/json")
			response, err := g.send(look)
			if err != nil {
				return nil, err
			}
			switch {
			case response.StatusCode == http.StatusNotFound && req.Method == http.MethodPatch && strings.Contains(kind, "apply-patch"):
			case response.StatusCode != http.StatusOK:
				return response, nil
			default:
				found, err := peek(response)
				if err != nil {
					return nil, err
				}
				live, err := numbers(found)
				if err != nil {
					return nil, err
				}
				if other := a.who.became(identityOf(live)); other != "" {
					g.note(func(a *attempt) { a.other = other })
					return nil, errOthers
				}
				if why := notOwn(live, a.at.key); a.at.ours && req.Method == http.MethodDelete && why != "" {
					g.note(func(a *attempt) { a.other = strings.TrimSuffix(strings.TrimPrefix(why, "It "), ".") })
					return nil, errOthers
				}
				version = versionOf(found)
			}
		}
		if g.mayWrite != nil {
			if err := g.mayWrite(); err != nil {
				return nil, err
			}
		}
		sent, err := conditioned(req.Method, kind, body, a.who.uid, version)
		if err != nil {
			return nil, err
		}
		write := req.Clone(req.Context())
		write.Body, write.ContentLength = io.NopCloser(bytes.NewReader(sent)), int64(len(sent))
		write.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(sent)), nil }
		response, err := g.send(write)
		if err != nil {
			return nil, err
		}
		answer, err := peek(response)
		if err != nil {
			return nil, err
		}
		if response.StatusCode < 300 {
			// What this run wrote is what the object is from now on.
			next := identity{}
			if req.Method != http.MethodDelete {
				if live, err := numbers(answer); err == nil {
					next = identityOf(live)
				}
			}
			if req.Method != http.MethodDelete && version == "" && response.StatusCode != http.StatusCreated {
				// It was not there at the look, and this did not make it: the API server took no notice of the version.
				g.note(func(a *attempt) {
					a.other, a.into, *a.who = "was made by another client in that moment", true, identity{}
				})
				return nil, errOthers
			}
			g.note(func(a *attempt) { a.made, *a.who = version == "" && req.Method != http.MethodDelete, next })
			return response, nil
		}
		if response.StatusCode == http.StatusNotFound {
			g.note(func(a *attempt) { a.missing = true })
		}
		// The change of owners names the version that Helm read, so Helm has to read again.
		race, owned := raced(response.StatusCode, answer)
		if req.Method == http.MethodPost || strings.Contains(kind, "json-patch") || !race || try == tries || owned && known {
			return response, nil
		}
		known = owned // Another manager has a field: one more look says whether it has the object as well.
		time.Sleep(time.Duration(try*try) * 20 * time.Millisecond)
	}
}

func peek(response *http.Response) ([]byte, error) {
	body, err := io.ReadAll(response.Body)
	response.Body = io.NopCloser(bytes.NewReader(body))
	return body, err
}

// raced says that a write was refused because the object is another version now, or because another manager owns a
// field of it.
func raced(code int, body []byte) (race, owned bool) {
	var status metav1.Status
	if code != http.StatusConflict || json.Unmarshal(body, &status) != nil || status.Reason != metav1.StatusReasonConflict {
		return false, false
	}
	return true, status.Details != nil && slices.ContainsFunc(status.Details.Causes, func(c metav1.StatusCause) bool { return c.Type == metav1.CauseTypeFieldManagerConflict })
}

// noVersion is older than every object. The API server takes an apply with it only when it makes the object.
const noVersion = "1"

// conditioned adds to a write which object and version it is for.
func conditioned(method, kind string, body []byte, uid, version string) ([]byte, error) {
	if version == "" {
		if method == http.MethodPost {
			return body, nil
		}
		uid, version = "", noVersion
	}
	if method == http.MethodPatch && strings.Contains(kind, "json-patch") {
		var steps []struct{ Path string }
		if json.Unmarshal(body, &steps) != nil || !slices.ContainsFunc(steps, func(s struct{ Path string }) bool { return s.Path == "/metadata/resourceVersion" }) {
			return nil, errNoShape
		}
		return body, nil
	}
	fields := map[string]any{}
	if len(body) != 0 {
		var err error
		if fields, err = numbers(body); err != nil || fields == nil {
			return nil, errNoShape
		}
	}
	at := "metadata"
	if method == http.MethodDelete {
		at = "preconditions"
	}
	held, _ := fields[at].(map[string]any)
	if held == nil {
		held = map[string]any{}
	}
	if held["resourceVersion"] = version; uid != "" {
		held["uid"] = uid
	}
	fields[at] = held
	return json.Marshal(fields)
}
