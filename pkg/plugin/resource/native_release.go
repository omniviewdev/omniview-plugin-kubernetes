package resource

import (
	"context"
	"slices"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	"k8s.io/apimachinery/pkg/util/version"
)

// nativeDryRunFloor is the oldest release of an API server whose dry run the plugin relies
// on to offer a preview. A server before 1.13 does not know a dry run: it ignores the option
// and stores the patch it was only asked to try, so a preview of an action would be its run.
// The dry run is on by default from 1.13 and generally available from 1.19, and the plugin
// asks 1.18 of a connection it offers a preview.
var nativeDryRunFloor = version.MajorMinor(1, 18)

// nativePatchFloor is the oldest release a field patch is offered on. A patch is all or none only where the server
// refuses a member it does not know (fieldValidation=Strict): before 1.23 the parameter is unknown and before 1.25 it
// is off by default, and such a server drops the member, stores the rest and answers success. It is GA in 1.27.
var nativePatchFloor = version.MajorMinor(1, 27)

// nativeRelease is the release of the API server of a connection, as the server said it
// (the version the connection probe reads, GET /version). Its zero value is a release the
// server did not say, or said as what is not a version: nothing can be relied on of such a
// server, and it is offered no preview.
type nativeRelease struct {
	version *version.Version
}

// nativeReleaseOf is the release a server says by its git version: `v1.34.0`, with or
// without the build that follows (`v1.31.4-eks-aeac579`, `v1.29.3+k3s1`).
func nativeReleaseOf(gitVersion string) nativeRelease {
	parsed, err := version.ParseGeneric(gitVersion)
	if err != nil {
		return nativeRelease{}
	}
	return nativeRelease{version: parsed}
}

// known reports whether the server said a release.
func (r nativeRelease) known() bool {
	return r.version != nil
}

// servesDryRun reports whether the release is one whose dry run the plugin relies on.
func (r nativeRelease) servesDryRun() bool {
	return r.version != nil && r.version.AtLeast(nativeDryRunFloor)
}

// servesPatch reports whether the release is one a field patch is offered on.
func (r nativeRelease) servesPatch() bool {
	return r.version != nil && r.version.AtLeast(nativePatchFloor)
}

// readNativeRelease asks the server for its release, the way the probe of the connection
// does (readServerVersion): one bounded request, and no release when it gives no answer.
func readNativeRelease(ctx context.Context, client *clients.ClientSet) nativeRelease {
	read := readServerVersion(ctx, client)
	if read.state != readOK {
		return nativeRelease{}
	}
	return nativeReleaseOf(read.value.GitVersion)
}

// withoutPreviews is the descriptors of a connection whose server is not known to honour a
// dry run: the same actions, none of which declares a preview. The host asks a plugin for a
// preview only of an action whose descriptor declares one, so nothing asks, and nothing is
// served: the registration of such a connection has no dry run (nativeRegistration).
func withoutPreviews(actions []sdkaction.Descriptor) []sdkaction.Descriptor {
	actions = slices.Clone(actions)
	for i := range actions {
		actions[i].Preview = ""
	}
	return actions
}
