package utils

import (
	"context"
	"errors"
	"sync/atomic"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniview/kubernetes/pkg/utils/tie"
	"github.com/omniviewdev/plugin-sdk/pkg/types"
)

// FileIdentityGate decides whether an operation may run as the identity that the kubeconfig file of a connection names, and not
// as the identity the connection's clients run as. The rule that the gate of the plugin keeps is stated at credentials.Registry.
type FileIdentityGate interface {
	// AdmitFileIdentity returns the epoch that the operation is admitted under when it may, and the error that it fails with
	// when it may not. The epoch is the number of the generation of the connection that admitted it: an operation that keeps what
	// it built from the file (a cache of clients, a tunnel) keeps the epoch with it, asks again at every use, and does not use
	// what it kept under another epoch.
	AdmitFileIdentity(connectionID string) (epoch uint64, err error)
}

// sessionGate is a gate that can also open the sessions of a connection that run as the file's identity, and end them when the
// connection stops signing in that way.
type sessionGate interface {
	FileIdentitySession(parent context.Context, connectionID string) (context.Context, context.CancelFunc, error)
}

// eraGate is a gate that can number the stretches of the identity of a connection (credentials.Registry), so that what is built from the
// kubeconfig file in one is not used after it, and is used across a restart that signs in the same way.
type eraGate interface {
	FileIdentityEra(connectionID string) (tie.Era, error)
}

type fileIdentityGateBox struct{ gate FileIdentityGate }

// fileIdentity is the gate of the process. It holds none until main installs one, and every operation may then.
var fileIdentity atomic.Pointer[fileIdentityGateBox]

// SetFileIdentityGate installs the gate that AdmitFileIdentity consults, and removes it when gate is nil. It is
// installed once, before the plugin is served.
func SetFileIdentityGate(gate FileIdentityGate) {
	if gate == nil {
		fileIdentity.Store(nil)
		return
	}
	fileIdentity.Store(&fileIdentityGateBox{gate: gate})
}

// AdmitFileIdentity is the question that every operation which runs as the identity of a kubeconfig file asks, for the
// connection, every time it builds clients from the file and every time it uses what it kept of them: may it? With no gate
// installed it may, in epoch 0.
func AdmitFileIdentity(connectionID string) (uint64, error) {
	box := fileIdentity.Load()
	if box == nil {
		return 0, nil
	}
	return box.gate.AdmitFileIdentity(connectionID)
}

// FileIdentitySession is AdmitFileIdentity for an operation that opens a session which goes on after it returns (a terminal, a port
// forward, a tunnel): it also returns the context that the session runs under. The context ends with parent, with the function that is
// returned with it, and when the connection stops signing in as the kubeconfig's identity: a session that was opened as that identity does
// not outlive it. A restart that signs in as the file again does not end it. An operation that is refused gets the error and no context. With
// no gate installed the context is parent and the function does nothing: the session is as it was before the broker.
//
// It is also where the context of a stream that the clients of KubeClientsFromContext open comes from: they refuse an upgrade (an exec,
// attach or port-forward stream) whose context is not one of a session, and NewTerminalExecutor and NewPortForwarder ask for one.
// A gate that opens sessions marks their contexts (tie.Mark).
func FileIdentitySession(parent context.Context, connectionID string) (context.Context, context.CancelFunc, error) {
	box := fileIdentity.Load()
	if box == nil {
		return parent, func() {}, nil
	}
	if gate, ok := box.gate.(sessionGate); ok {
		return gate.FileIdentitySession(parent, connectionID)
	}
	if _, err := box.gate.AdmitFileIdentity(connectionID); err != nil {
		return nil, nil, err
	}
	ctx, cancel := context.WithCancel(parent)
	return tie.Mark(ctx, tie.Session{Connection: connectionID}), cancel, nil
}

// RequireFileIdentity is AdmitFileIdentity for an operation that keeps nothing it builds, and for a connection that may be
// absent. A connection whose clients authenticate with a credential that the host leases to them is not served by the
// identity of its kubeconfig, which may be a more privileged one. An operation that is refused fails with the error returned
// and builds nothing.
func RequireFileIdentity(connection *types.Connection) error {
	if connection == nil {
		return nil
	}
	_, err := AdmitFileIdentity(connection.ID)
	return err
}

// KubeClientsFromContext returns a kube client bundle given the incoming plugin context.
//
// The clients are built for the kubeconfig context that the data of the connection names
// (connid.DataKeyContext). The ID of a connection is derived and is not the name of a context;
// it only labels the diagnostics of the build.
//
// The clients authenticate as the kubeconfig's user, so a connection that is bound to a credential does not get
// them: see RequireFileIdentity.
//
// With the broker on, the clients are tied to the identity of the connection by the one thing that all they send goes through (see
// tieToIdentity): every request asks whether the connection's identity is still the one the clients were built under and is not sent once
// it is not, the response of a watch or a log follow ends with the session of the connection, and an upgrade is refused unless its context
// comes from FileIdentitySession. A path that obtains clients here cannot get ones that are not tied. With the broker off nothing is added
// and the clients are as they always were.
func KubeClientsFromContext(ctx *types.PluginContext) (*kubeauth.KubeClientBundle, error) {
	if ctx.Connection == nil {
		return nil, errors.New("kubeconfig is required")
	}

	val, ok := ctx.Connection.GetDataKey("kubeconfig")
	if !ok {
		return nil, errors.New("kubeconfig is required")
	}
	kubeconfigPath, ok := val.(string)
	if !ok {
		return nil, errors.New("kubeconfig is required and must be a string")
	}

	kubeContext, err := kubeauth.ConnectionContext(ctx.Connection.Data)
	if err != nil {
		return nil, err
	}

	era, err := admitEra(ctx.Connection.ID)
	if err != nil {
		return nil, err
	}

	build := kubeauth.WithConnectionID(ctx.Context, ctx.Connection.ID)
	if !era.None() {
		build = kubeauth.WithRequestWrap(build, tieToIdentity(ctx.Connection.ID, era))
	}
	return kubeauth.LoadKubeClients(build, kubeconfigPath, kubeContext)
}

// admitEra is AdmitFileIdentity for clients that are built from the file: it also returns the era of the identity that they are built in,
// when the gate numbers them. With no gate, or one that does not, there is none, and nothing is tied.
func admitEra(connectionID string) (tie.Era, error) {
	box := fileIdentity.Load()
	if box == nil {
		return tie.Era{}, nil
	}
	if gate, ok := box.gate.(eraGate); ok {
		return gate.FileIdentityEra(connectionID)
	}
	_, err := box.gate.AdmitFileIdentity(connectionID)
	return tie.Era{}, err
}
