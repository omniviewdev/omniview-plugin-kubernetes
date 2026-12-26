package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	"github.com/omniview/kubernetes/pkg/plugin/exec"
	"github.com/omniview/kubernetes/pkg/plugin/helmreleases"
	"github.com/omniview/kubernetes/pkg/plugin/klogconfig"
	"github.com/omniview/kubernetes/pkg/plugin/kustomize"
	"github.com/omniview/kubernetes/pkg/plugin/logbridge"
	pluginlogs "github.com/omniview/kubernetes/pkg/plugin/logs"
	pluginmetric "github.com/omniview/kubernetes/pkg/plugin/metric"
	"github.com/omniview/kubernetes/pkg/plugin/networker"
	"github.com/omniview/kubernetes/pkg/plugin/resource"
	pluginsignals "github.com/omniview/kubernetes/pkg/plugin/signals"
	"github.com/omniview/kubernetes/pkg/plugin/zapbridge"
	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniview/kubernetes/pkg/utils"
	logging "github.com/omniviewdev/plugin-sdk/log"

	"github.com/omniviewdev/plugin-sdk/pkg/sdk"

	_ "k8s.io/client-go/plugin/pkg/client/auth/azure"
	_ "k8s.io/client-go/plugin/pkg/client/auth/exec"
	_ "k8s.io/client-go/plugin/pkg/client/auth/gcp"
	_ "k8s.io/client-go/plugin/pkg/client/auth/oidc"

	"k8s.io/klog/v2"
)

// nodeShellDeleteWait is under the 2 s that go-plugin gives a plugin to exit.
const nodeShellDeleteWait = 1500 * time.Millisecond

// klogFS is a dedicated FlagSet for klog flags, keeping them isolated from the
// global flag.CommandLine so flag.Parse() is never called on the global set
// (which can exit the process on unknown args from the plugin host).
var klogFS = flag.NewFlagSet("klog", flag.ContinueOnError)

func init() {
	// 1) Initialize klog's flags on our local FlagSet.
	klog.InitFlags(klogFS)

	// 2) Configure safe defaults.
	if err := klogconfig.ConfigureDefaults(klogFS); err != nil {
		log.Printf("failed to configure klog defaults: %v", err)
	}

	// 3) Parse the local FlagSet (not the global one).
	if err := klogFS.Parse(nil); err != nil {
		log.Printf("failed to parse klog flags: %v", err)
	}

	// 4) Until the SDK logger exists (logbridge.Install in main), send klog
	// output through Go's standard log package. The std log
	// package caches os.Stderr at init time (before go-plugin may replace it),
	// so writes through log.Writer() are reliably captured by the engine.
	klog.SetOutput(log.Writer())
}

func main() {
	// In a process that opens charts or renders a kustomization this does that, without anything else of the plugin. It
	// comes first.
	if helmreleases.Worker() || kustomize.Worker() {
		return
	}
	defer klog.Flush()

	// Block and mutex profiles stay empty unless the host opted into profiling;
	// the SDK serves them from the same opt-in.
	diag.EnableProfiling(os.Getenv)

	plugin := sdk.NewPlugin(sdk.PluginOpts{
		ID:            pluginid.ID,
		SettingsPages: settingsPages(),
	})

	// sdk.NewPlugin has installed the SDK logger and its level. Route zap's
	// global logger through it before any capability captures zap.S().
	zapbridge.Install()
	// Same for klog and std log, which init() pointed at stderr until now.
	logbridge.Install()

	warnClientLogLevel := func(err error) {
		logging.Default().Named("klogconfig").Warnw(context.Background(), "failed to apply client log level setting",
			"setting", klogconfig.SettingID, "error_type", fmt.Sprintf("%T", err))
	}
	if err := klogconfig.ApplyAndWatch(klogFS, plugin.SettingsProvider, warnClientLogLevel); err != nil {
		warnClientLogLevel(err)
	}

	// The credential broker. What the plugin declares is fixed when the host binds it, before the host hydrates
	// its settings, so the choice is a development switch of the process environment, read once here
	// (docs/credentials.md). It is off unless the variable is exactly "1".
	broker := credentials.NewRegistry(credentials.EnabledFromEnv(os.Getenv))
	if broker.Enabled() {
		logging.Default().Named("credentials").Infow(context.Background(), "credential broker development switch is on; the connection credential slot is declared",
			"environment_variable", credentials.EnvEnabled)
	}

	// Register the capabilities
	retireMetrics, metricReader := pluginmetric.Register(plugin)
	borrowLogClient, borrowConnection, servedGroups := resource.Register(plugin, retireMetrics, broker, exec.SweepLeftNodeShells)
	pluginmetric.RefuseMovedWith(borrowConnection)
	exec.Register(plugin, borrowConnection)
	if err := pluginsignals.Register(plugin, metricReader, borrowConnection, borrowLogClient, servedGroups); err != nil {
		log.Fatalf("failed to register signals: %v", err)
	}
	networker.Register(plugin, borrowConnection)
	// Logs are contract v2 only (the capability log.v2). The SDK refuses a registration that cannot
	// work; like the resource provider, that is a defect of the plugin, found at its start.
	if err := pluginlogs.Register(plugin, borrowLogClient); err != nil {
		panic(fmt.Sprintf("failed to register logs: %v", err))
	}
	// The manifest declares the credential capability, so the host binds it before it starts the plugin, and does not
	// run a plugin that declares the capability and does not serve it. Like the logs, a registration that the SDK
	// refuses is a defect of the plugin, found at its start.
	if err := credentials.Register(plugin, broker.Enabled()); err != nil {
		panic(fmt.Sprintf("failed to register credentials: %v", err))
	}
	// The operations that build a client of their own from the kubeconfig ask the broker first. With the broker off there is no
	// gate: a broker that is off ties no stream to an identity (its sessions are their parents), so a gate would refuse every
	// exec, attach and port-forward stream as untied (utils.requireTied).
	if broker.Enabled() {
		utils.SetFileIdentityGate(broker)
	}

	// Serve the plugin
	plugin.Serve()

	// The host has told the plugin to stop and ends the process 2 s later. The deletes of the Node shells' Pods, which that
	// stop began, are on their way: the process waits for them.
	ctx, cancel := context.WithTimeout(context.Background(), nodeShellDeleteWait)
	defer cancel()
	exec.FinishNodeShells(ctx)
}
