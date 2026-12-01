package exec

import (
	"regexp"

	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/settings"
	"k8s.io/apimachinery/pkg/util/validation"
)

const nodeShellImageID, nodeShellNamespaceID = "node_shell_image", "node_shell_namespace"

// imageRef is a name with a tag or a registry:port, and at most one sha256 digest: no scheme, no credentials.
var imageRef = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9._/-]|:[A-Za-z0-9._-])*(?:@sha256:[0-9a-f]{64})?$`)

func NodeShellImageSetting() settings.Setting {
	return settings.Setting{ID: nodeShellImageID, Label: "Node shell image", Type: settings.Text, Default: debugPodImage,
		Validator: textValidator("Invalid image", func(s string) bool { return len(s) <= 255 && imageRef.MatchString(s) })}
}

func NodeShellNamespaceSetting() settings.Setting {
	return settings.Setting{ID: nodeShellNamespaceID, Label: "Node shell namespace", Type: settings.Text, Default: debugPodNamespace,
		Validator: textValidator("Invalid namespace", func(s string) bool { return len(validation.IsDNS1123Label(s)) == 0 })}
}

func textValidator(invalid string, ok func(string) bool) func(any) settings.ValidationResult {
	return func(value any) settings.ValidationResult {
		text, _ := value.(string)
		switch {
		case text == "":
			return settings.ValidationResult{Code: "required", Message: "Required"}
		case !ok(text):
			return settings.ValidationResult{Code: "invalid", Message: invalid}
		}
		return settings.ValidationResult{Valid: true}
	}
}

// nodeShellConfig reads the plugin's settings at each start, so a change applies to the next shell.
func nodeShellConfig(ctx *types.PluginContext) (image, namespace string) {
	read := func(id, fallback string) string {
		if ctx.PluginConfig != nil {
			if value, err := ctx.PluginConfig.GetString(id); err == nil && value != "" {
				return value
			}
		}
		return fallback
	}
	return read(nodeShellImageID, debugPodImage), read(nodeShellNamespaceID, debugPodNamespace)
}
