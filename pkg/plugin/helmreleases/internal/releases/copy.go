package releases

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"regexp"
	"strings"

	"github.com/omniview/kubernetes/pkg/plugin/helmreleases/internal/copying"
)

// Original is a stored revision that a new release is made after.
type Original struct {
	Row Release
	// UID is that of the stored record: a release that was taken away and made again has other ones.
	UID    string
	Values json.RawMessage
	// Secrets are the texts of its Secrets, and those that other objects have under the name of one.
	Secrets []string
	// Problem is why nobody can judge its values.
	Problem string
}

// Original reads what a copy needs. Only the stored record is read, and nothing else of the cluster.
func (o One) Original(ctx context.Context) (Original, error) {
	of, err := o.open(ctx)
	if err != nil {
		return Original{}, err
	}
	out := Original{Row: of.row, UID: of.uid, Values: of.record.Config}
	if of.unidentified || of.valuesProblem != "" {
		out.Problem = "The release could not be read whole, so nobody can say which of its values may go over."
		return out, nil
	}
	for _, p := range of.order {
		for _, e := range of.documents[p] {
			switch {
			case p.Kind == "Secret" && p.APIVersion == "v1":
				secretTexts(e.Fields, &out.Secrets)
			case p.Kind == "ConfigMap":
				data, _ := e.Fields["data"].(map[string]any)
				for name, value := range data {
					if text, _ := value.(string); text != "" && copying.SecretName(name) {
						out.Secrets = append(out.Secrets, text)
					}
				}
			default:
				secretFields(e.Fields, &out.Secrets)
			}
		}
	}
	return out, nil
}

func secretTexts(fields map[string]any, out *[]string) {
	data, _ := fields["data"].(map[string]any)
	for _, value := range data {
		if text, _ := value.(string); text != "" {
			if plain, err := base64.StdEncoding.DecodeString(strings.Join(strings.Fields(text), "")); err == nil && len(plain) != 0 {
				*out = append(*out, string(plain))
			}
			*out = append(*out, text)
		}
	}
	data, _ = fields["stringData"].(map[string]any)
	for _, value := range data {
		if text, _ := value.(string); text != "" {
			*out = append(*out, text)
		}
	}
}

// points is the end of a name that says where a secret is, and not what it is, as Kubernetes names its fields.
var points = regexp.MustCompile(`(?i)(name|namespace|ref|path|selector|secrets?)$|^keys?$|(password|token|username|topology|label|annotation|configmap)key$`)

// secretFields finds what stands under the name of a secret in an object that is none: a variable, or a field of a custom resource.
func secretFields(value any, out *[]string) {
	switch v := value.(type) {
	case map[string]any:
		if name, _ := v["name"].(string); copying.SecretName(name) {
			if text, _ := v["value"].(string); text != "" {
				*out = append(*out, text)
			}
		}
		for name, inner := range v {
			if text, _ := inner.(string); text != "" && copying.SecretName(name) && !points.MatchString(name) {
				*out = append(*out, text)
			}
			secretFields(inner, out)
		}
	case []any:
		for _, inner := range v {
			secretFields(inner, out)
		}
	}
}
