package main

import (
	"github.com/omniviewdev/plugin-sdk/settings"

	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"

	"github.com/omniview/kubernetes/pkg/plugin/exec"
	"github.com/omniview/kubernetes/pkg/plugin/klogconfig"
	"github.com/omniview/kubernetes/pkg/plugin/kustomize"
)

// settingsPages declares the plugin's single settings page. Setting IDs are the
// storage keys and never change; labels, groups and hints are presentation only.
func settingsPages() []settings.Category {
	timeout := resourcev2.ConnectionAcquisitionTimeoutSetting()
	timeout.Label = "Connection timeout"
	timeout.Unit = "s"
	timeout.Group = "clusters"

	klog := klogconfig.Setting()
	klog.Label = "Client log level"
	klog.Group = "diagnostics"

	image := exec.NodeShellImageSetting()
	image.Label = "Node shell image"
	image.Description = "Container image used for the debug pod when opening a shell on a node."
	image.Group = "terminal"

	namespace := exec.NodeShellNamespaceSetting()
	namespace.Label = "Node shell namespace"
	namespace.Description = "Namespace where the node shell debug pod runs."
	namespace.Group = "terminal"

	page := settings.NewCategory("plugin", "Kubernetes",
		settings.Setting{
			ID:          "kubeconfigs",
			Label:       "Kubeconfig files",
			Description: "Kubeconfig files to read clusters from. Contexts in each file become connections.",
			Type:        settings.Text,
			Default:     []string{"~/.kube/config"},
			Group:       "clusters",
			Display:     settings.DisplayList,
			Keywords:    []string{"kubeconfig", "contexts", "clusters"},
			// A change re-runs connection discovery: new contexts appear and removed ones go, with no restart.
			Effects: []settings.Effect{settings.EffectConnectionDiscovery},
			FileSelection: &settings.SettingFileSelection{
				Enabled:      true,
				AllowFolders: false,
				Multiple:     true,
				DefaultPath:  "~/.kube",
			},
		},
		timeout,
		image,
		namespace,
		settings.Setting{
			ID:          "layout",
			Label:       "Resource layout",
			Description: "How the cluster resource sidebar is organized.",
			Type:        settings.Text,
			Default:     "modern",
			Group:       "views",
			Display:     settings.DisplaySegmented,
			Options: []settings.SettingOption{
				{
					Label:       "Modern",
					Description: "Pregrouped layout for those familiar with Kubernetes Dashboard",
					Value:       "modern",
				},
				{
					Label:       "Full",
					Description: "Every resource available in the cluster",
					Value:       "full",
				},
			},
		},
		settings.Setting{
			ID:          "prometheus_service_name",
			Label:       "Service name",
			Description: "Kubernetes service that exposes Prometheus. Detected automatically unless set.",
			Type:        settings.Text,
			Default:     "prometheus-server",
			Group:       "prometheus",
		},
		settings.Setting{
			ID:          "prometheus_service_namespace",
			Label:       "Namespace",
			Description: "Namespace where Prometheus is deployed. Detected automatically unless set.",
			Type:        settings.Text,
			Default:     "monitoring",
			Group:       "prometheus",
		},
		settings.Setting{
			ID:          "prometheus_service_port",
			Label:       "Port",
			Description: "Port of the Prometheus HTTP API on the service.",
			Type:        settings.Integer,
			Default:     9090,
			Group:       "prometheus",
		},
		settings.Setting{
			ID:          kustomize.FoldersSetting,
			Label:       "Kustomize folders",
			Description: "Folders with kustomizations. They are only read.",
			Type:        settings.Text,
			Default:     []string{},
			Group:       "kustomize",
			Display:     settings.DisplayList,
			Keywords:    []string{"kustomize", "overlays", "folders"},
			FileSelection: &settings.SettingFileSelection{
				Enabled:      true,
				AllowFolders: true,
				Multiple:     true,
			},
		},
		klog,
	)
	page.Description = "Clusters, terminal, views and metrics for Kubernetes connections."
	page.Groups = []settings.Group{
		{ID: "clusters", Label: "Clusters"},
		{ID: "kustomize", Label: "Kustomize"},
		{ID: "terminal", Label: "Terminal"},
		{ID: "views", Label: "Views"},
		{ID: "metrics", Label: "Metrics"},
		{ID: "prometheus", Label: "Prometheus", Parent: "metrics"},
		{ID: "diagnostics", Label: "Diagnostics", Collapsed: true},
	}
	return []settings.Category{page}
}
