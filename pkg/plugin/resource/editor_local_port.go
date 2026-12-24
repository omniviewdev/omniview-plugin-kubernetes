package resource

import (
	"context"
	"errors"
	"math"
	"net"
	"strconv"
	"syscall"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/pkg/v1/networker"
	"k8s.io/utils/ptr"
)

// The local port a person chooses for a forward. The host starts a forward on the port it is given and on no other, but what
// it says when that port cannot be opened names no cause (a port in use and a resource that no forwarder takes are one code
// to a page). This backend is what listens, so it is what can say whether this computer can listen there: the page asks while
// the port is typed. It listens for an instant and keeps nothing, so a free answer is no reservation.
const localPortAction = "kubernetes.local-port.v1"

// forwardedTypes are the types whose pages offer Forward port (`networker.Register`).
var forwardedTypes = map[string]bool{
	"k8s:/pods": true, "k8s:/services": true, "k8s:apps/deployments": true, "k8s:apps/replicasets": true,
	"k8s:apps/statefulsets": true, "k8s:apps/daemonsets": true, "k8s:batch/jobs": true,
}

func localPortDescriptor() sdkaction.Descriptor {
	return sdkaction.Descriptor{
		ID: localPortAction, Label: "Check local port", Description: "Says whether this computer can listen on a port that a forward would use.", Icon: "network",
		Group: "inspection", Order: 40, Scope: sdkaction.ScopeInstance, Effect: sdkaction.EffectRead, Hidden: true,
		Presentation: &sdkaction.Presentation{Agent: ptr.To(false)},
		ParamsSchema: &sdkaction.Schema{
			Properties: map[string]sdkaction.SchemaProperty{
				"port": {Type: sdkaction.SchemaInteger, Minimum: sdkaction.Number("1"), Maximum: sdkaction.Number("65535"), Description: "The port on this computer."},
			},
			Required:             []string{"port"},
			AdditionalProperties: ptr.To(false),
		},
	}
}

func localPort(request resourcev2.ActionRequest) (resourcev2.Value, error) {
	invalid := resourcev2.NewError("INVALID_REQUEST", "The check takes one port from 1 to 65535")
	native, err := resourcev2.NativeFromValue(request.Input)
	if err != nil {
		return resourcev2.Value{}, invalid
	}
	input, _ := native.(map[string]any)
	var port int64
	switch value := input["port"].(type) {
	case int64:
		port = value
	case float64:
		if value == math.Trunc(value) {
			port = int64(value)
		}
	}
	if port < 1 || port > math.MaxUint16 || len(input) != 1 {
		return resourcev2.Value{}, invalid
	}
	return resourcev2.ValueFromNative(map[string]any{"state": localPortState(int32(port), networker.IsPortUnavailable, listenOnce)})
}

func listenOnce(network, address string) error {
	var config net.ListenConfig
	listener, err := config.Listen(context.Background(), network, address)
	if err != nil {
		return err
	}
	return listener.Close()
}

// localPortState says `free`, `taken` or `denied` (the system refuses it to this user: a privileged port). A forward listens on
// both loopback addresses (`networker.localListenAddress`), and the host's start refuses a port where something answers.
func localPortState(port int32, answers func(int32) bool, listen func(network, address string) error) string {
	if answers(port) {
		return "taken"
	}
	text := strconv.Itoa(int(port))
	for _, loopback := range [...]struct{ network, host string }{{"tcp4", "127.0.0.1"}, {"tcp6", "::1"}} {
		err := listen(loopback.network, net.JoinHostPort(loopback.host, text))
		switch {
		case err == nil, errors.Is(err, syscall.EADDRNOTAVAIL), errors.Is(err, syscall.EAFNOSUPPORT):
		case errors.Is(err, syscall.EACCES):
			return "denied"
		default:
			return "taken"
		}
	}
	return "free"
}
