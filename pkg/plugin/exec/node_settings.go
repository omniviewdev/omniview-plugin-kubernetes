package exec

import (
	"regexp"

	"github.com/omniviewdev/plugin-sdk/pkg/types"
	"github.com/omniviewdev/plugin-sdk/settings"
	"k8s.io/apimachinery/pkg/util/validation"
)

const nodeShellImageID, nodeShellNamespaceID = "node_shell_image", "node_shell_namespace"

// imageRef is the reference grammar of registry clients, [domain[:port]/]path[:tag][@sha256:digest], with lowercase path components: no scheme, no credentials.
const imageDomain, imageName = `[A-Za-z0-9]+(?:-+[A-Za-z0-9]+)*(?:\.[A-Za-z0-9]+(?:-+[A-Za-z0-9]+)*)*(?::[0-9]+)?`, `[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*`

var imageRef = regexp.MustCompile(`^(?:` + imageDomain + `/)?` + imageName + `(?:/` + imageName + `)*(?::\w[\w.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$`)

func validImage(s string) bool     { return len(s) <= 255 && imageRef.MatchString(s) }
func validNamespace(s string) bool { return len(validation.IsDNS1123Label(s)) == 0 }
func validNode(s string) bool      { return len(validation.IsDNS1123Subdomain(s)) == 0 }

func NodeShellImageSetting() settings.Setting {
	return settings.Setting{ID: nodeShellImageID, Label: "Node shell image", Type: settings.Text, Default: debugPodImage, ConnectionOverridable: true,
		Validator: textValidator("Invalid image", validImage)}
}

func NodeShellNamespaceSetting() settings.Setting {
	return settings.Setting{ID: nodeShellNamespaceID, Label: "Node shell namespace", Type: settings.Text, Default: debugPodNamespace, ConnectionOverridable: true,
		Validator: textValidator("Invalid namespace", validNamespace)}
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

// nodeShellConfig reads the settings as the connection sees them, at each start; a value that cannot be read is empty, and the start refuses it.
func nodeShellConfig(ctx *types.PluginContext, connection string) (image, namespace string) {
	config := settings.ForConnection(ctx.PluginConfig, connection) // one reader per start: both values come from the same table
	image, _ = config.GetString(nodeShellImageID)
	namespace, _ = config.GetString(nodeShellNamespaceID)
	return image, namespace
}
