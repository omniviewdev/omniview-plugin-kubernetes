package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"

	"github.com/omniview/kubernetes/pkg/diag"
	"github.com/omniview/kubernetes/pkg/plugin/exec"
	"github.com/omniview/kubernetes/pkg/plugin/klogconfig"
	pluginlogs "github.com/omniview/kubernetes/pkg/plugin/logs"
	pluginmetric "github.com/omniview/kubernetes/pkg/plugin/metric"
	"github.com/omniview/kubernetes/pkg/plugin/networker"
	"github.com/omniview/kubernetes/pkg/plugin/resource"
	"github.com/omniview/kubernetes/pkg/plugin/zapbridge"
	"github.com/omniview/kubernetes/pkg/pluginid"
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

	// 4) Redirect klog output through Go's standard log package. The std log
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
				ID:              "kubeconfigs",
				Label:           "Kubeconfigs",
				Description:     "A list of available Kubeconfigs to use",
				Type:            settings.Text,
				Default:         []string{"~/.kube/config"},
				RequiresRestart: true,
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
				ID:          "shell",
				Label:       "Shell",
				Description: "The default shell to use for running commands and authenticating with Kubernetes clusters.",
				Type:        settings.Text,
				Default:     "/bin/zsh",
			},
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

	warnClientLogLevel := func(err error) {
		logging.Default().Named("klogconfig").Warnw(context.Background(), "failed to apply client log level setting",
			"setting", klogconfig.SettingID, "error_type", fmt.Sprintf("%T", err))
	}
	if err := klogconfig.ApplyAndWatch(klogFS, plugin.SettingsProvider, warnClientLogLevel); err != nil {
		warnClientLogLevel(err)
	}

	// Register the capabilities
	retireMetrics := pluginmetric.Register(plugin)
	borrowLogClient, borrowConnection := resource.Register(plugin, retireMetrics)
	exec.Register(plugin, borrowConnection)
	networker.Register(plugin)
	// Logs are contract v2 only (the capability log.v2). The SDK refuses a registration that cannot
	// work; like the resource provider, that is a defect of the plugin, found at its start.
	if err := pluginlogs.Register(plugin, borrowLogClient); err != nil {
		panic(fmt.Sprintf("failed to register logs: %v", err))
	}

	// Serve the plugin
	plugin.Serve()
}
