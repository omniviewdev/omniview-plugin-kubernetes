// Package credentials is the Kubernetes plugin's side of the host's credential broker.
//
// A connection may be bound, by the host, to a credential that a user entered for this plugin. The
// host then attaches that credential to the connection as a source before it starts the connection,
// and the plugin authenticates the connection with the token that the source leases, and with nothing
// of the kubeconfig's user. A connection that is bound to nothing starts exactly as it always did.
//
// Declarations are made before a plugin can read its settings (the host binds a plugin's credential
// declarations when it launches the process, and hydrates its settings afterwards), so what the plugin
// declares is decided by a development switch in the environment of the process (EnvEnabled), read once
// by main. See docs/credentials.md.
package credentials

import (
	"context"

	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniviewdev/plugin-sdk/pkg/credential"
	"github.com/omniviewdev/plugin-sdk/pkg/sdk"
)

const (
	// EnvEnabled names the development switch of the credential broker. Exactly "1" turns it on; unset,
	// empty, or any other value leaves it off.
	EnvEnabled = "OMNIVIEW_KUBERNETES_CREDENTIALS"

	// SlotAccess is the one slot of a connection: the credential that authenticates it. It takes the
	// canonical bearer type (credential.TypeBearer) and no other.
	SlotAccess = "access"

	// SlotAccessTitle and SlotAccessDescription are what a person reads on the Credentials page for SlotAccess. They are
	// presentation only: a host that did not negotiate credential.presentation.v1 is sent the slot without them.
	SlotAccessTitle       = "Cluster access"
	SlotAccessDescription = "The bearer token that signs in to this cluster, instead of the user in the kubeconfig."
)

// EnabledFromEnv reports whether the development switch is on, from getenv (os.Getenv in main).
func EnabledFromEnv(getenv func(string) string) bool { return getenv(EnvEnabled) == "1" }

// PlaceholderType is the ID of the one type that the plugin declares while the switch is off.
func PlaceholderType() string { return pluginid.ID + ".placeholder/v1" }

// Options returns what the plugin declares to the host.
//
// On, it declares the slot SlotAccess and nothing else: a plugin that declares a slot is attached
// the credential sources of its connections, and the host reads the bindings of its connections when
// it starts one.
//
// Off, it declares no slot, so that the host reads no bindings and attaches nothing: its starts are
// what they were before the plugin could consume a credential. The manifest declares the credential
// capability, and the SDK refuses to register a capability that declares nothing, so what is declared is
// the smallest thing it accepts: one type, with no field. Nothing can use that type: no slot takes it. The
// host lists it for a user to enter all the same.
func Options(enabled bool) credential.PluginOpts {
	if enabled {
		return credential.PluginOpts{Slots: []credential.Slot{{
			Name: SlotAccess, Accepts: []string{credential.TypeBearer},
			Title: SlotAccessTitle, Description: SlotAccessDescription,
		}}}
	}
	return credential.PluginOpts{Types: []credential.Type{{
		ID: PlaceholderType(),
		// The SDK requires a validator of every declared type. The host calls none (it does not offer the
		// types role), and the SDK has already refused a field that the type does not declare.
		Validate: func(context.Context, credential.Material) error { return nil },
	}}}
}

// Register registers the credential capability of the plugin with what Options declares. Call it
// before the plugin is served.
func Register(plugin *sdk.Plugin, enabled bool) error {
	return credential.RegisterPlugin(plugin, Options(enabled))
}
