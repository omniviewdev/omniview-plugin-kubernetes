package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/credentials"
	"github.com/omniview/kubernetes/pkg/plugin/exec"
	"github.com/omniview/kubernetes/pkg/plugin/klogconfig"
	"github.com/omniview/kubernetes/pkg/plugin/logbridge"
	pluginlogs "github.com/omniview/kubernetes/pkg/plugin/logs"
	pluginmetric "github.com/omniview/kubernetes/pkg/plugin/metric"
	"github.com/omniview/kubernetes/pkg/plugin/networker"
	"github.com/omniview/kubernetes/pkg/plugin/resource"
	"github.com/omniview/kubernetes/pkg/plugin/zapbridge"
	"github.com/omniview/kubernetes/pkg/pluginid"
	"github.com/omniview/kubernetes/pkg/utils"
	logging "github.com/omniviewdev/plugin-sdk/log"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"github.com/omniviewdev/plugin-sdk/settings"

	"github.com/omniviewdev/plugin-sdk/pkg/sdk"

	_ "k8s.io/client-go/plugin/pkg/client/auth/azure"
	_ "k8s.io/client-go/plugin/pkg/client/auth/exec"
	_ "k8s.io/client-go/plugin/pkg/client/auth/gcp"
	_ "k8s.io/client-go/plugin/pkg/client/auth/oidc"

	"k8s.io/klog/v2"
)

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
	defer klog.Flush()

	// Block and mutex profiles stay empty unless the host opted into profiling;
	// the SDK serves them from the same opt-in.
	diag.EnableProfiling(os.Getenv)

	plugin := sdk.NewPlugin(sdk.PluginOpts{
		ID: pluginid.ID,
		Settings: []settings.Setting{
			{
				ID:          "kubeconfigs",
				Label:       "Kubeconfigs",
				Description: "A list of available Kubeconfigs to use",
				Type:        settings.Text,
				Default:     []string{"~/.kube/config"},
				// A change re-runs connection discovery: new contexts appear and removed ones go, with no restart.
				Effects: []settings.Effect{settings.EffectConnectionDiscovery},
				FileSelection: &settings.SettingFileSelection{
					Enabled:      true,
					AllowFolders: false,
					Multiple:     true,
					DefaultPath:  "~/.kube",
				},
			},
			klogconfig.Setting(),
			resourcev2.ConnectionAcquisitionTimeoutSetting(),
			{
				ID:          "layout",
				Label:       "Layout",
				Description: "The layout to use for the cluster resource sidebar",
				Type:        settings.Text,
				Default:     "modern",
				Options: []settings.SettingOption{
					{
						Label:       "Modern",
						Description: "A modern, pregrouped layout for those familiar with Kubernetes Dashboard",
						Value:       "modern",
					},
					{
						Label:       "Full",
						Description: "Layout showing all resources available in the cluster",
						Value:       "full",
					},
				},
			},
			{
				ID:          "prometheus_service_name",
				Label:       "Prometheus Service Name",
				Description: "Override the Kubernetes service name for Prometheus (auto-detected by default)",
				Type:        settings.Text,
				Default:     "prometheus-server",
			},
			{
				ID:          "prometheus_service_namespace",
				Label:       "Prometheus Service Namespace",
				Description: "Override the namespace where Prometheus is deployed (auto-detected by default)",
				Type:        settings.Text,
				Default:     "monitoring",
			},
			{
				ID:          "prometheus_service_port",
				Label:       "Prometheus Service Port",
				Description: "The port on the Prometheus service for the HTTP API",
				Type:        settings.Integer,
				Default:     9090,
			},
			exec.NodeShellImageSetting(),
			exec.NodeShellNamespaceSetting(),
		},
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
	retireMetrics := pluginmetric.Register(plugin)
	borrowLogClient, borrowConnection := resource.Register(plugin, retireMetrics, broker)
	exec.Register(plugin, borrowConnection)
	networker.Register(plugin)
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
}
