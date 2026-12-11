package auditevidence

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
	utilnet "k8s.io/apimachinery/pkg/util/net"
	"k8s.io/client-go/tools/clientcmd"
)

const maxPodBytes = 128 << 10

func captureMinikube(ctx context.Context, cfg profile, owner *clients.ClientSet, capture *collector) error {
	api, err := minikubeClient(&cfg, owner)
	if err != nil {
		return err
	}
	defer api.client.CloseIdleConnections()
	if err = api.currentAttempt(ctx, cfg); err != nil {
		return err
	}
	response, err := api.get(ctx, api.podPath+"/log?container=kube-apiserver&tailLines=4096&limitBytes=2097152")
	if err != nil {
		return err
	}
	err = capture.scan(ctx, response, false)
	_ = response.Close()
	if err != nil {
		return err
	}
	if err = api.proveLogAccess(ctx); err != nil {
		return err
	}
	if err = api.currentAttempt(ctx, cfg); err != nil {
		return err
	}
	return checkCredential(cfg)
}

func probeMinikube(ctx context.Context, cfg *profile, owner *clients.ClientSet) error {
	api, err := minikubeClient(cfg, owner)
	if err != nil {
		return err
	}
	defer api.client.CloseIdleConnections()
	attempt, err := api.podAttempt(ctx)
	if err != nil {
		return err
	}
	cfg.podUID, cfg.containerID = attempt.uid, attempt.containerID
	if err = api.proveLogAccess(ctx); err != nil {
		return err
	}
	if err = api.currentAttempt(ctx, *cfg); err != nil {
		return err
	}
	return checkCredential(*cfg)
}

type podSource struct {
	client                   *http.Client
	endpoint, token, profile, podName, podPath string
}

func minikubeClient(cfg *profile, owner *clients.ClientSet) (*podSource, error) {
	if owner.RESTConfig == nil || owner.HTTPClient == nil || owner.RESTConfig.Insecure || owner.RESTConfig.Proxy != nil {
		return nil, audit.ErrUnavailable
	}
	file, stamp, err := openCredential(cfg.credentialPath)
	if err != nil {
		return nil, err
	}
	credentialID := stamp.credentialID()
	if cfg.credentialID != "" && credentialID != cfg.credentialID {
		_ = file.Close()
		return nil, audit.ErrResetRequired
	}
	data, err := readBounded(file, maxCredentialBytes)
	_ = file.Close()
	if err != nil {
		return nil, err
	}
	config, err := clientcmd.Load(data)
	if err != nil || len(config.Contexts) != 1 || len(config.Clusters) != 1 || len(config.AuthInfos) != 1 || !validProfileName(config.CurrentContext) {
		return nil, audit.ErrUnavailable
	}
	if cfg.minikube != "" && cfg.minikube != config.CurrentContext {
		return nil, audit.ErrResetRequired
	}
	selected := config.Contexts[config.CurrentContext]
	if selected == nil {
		return nil, audit.ErrUnavailable
	}
	cluster, identity := config.Clusters[selected.Cluster], config.AuthInfos[selected.AuthInfo]
	if cluster == nil || identity == nil || cluster.InsecureSkipTLSVerify || cluster.ProxyURL != "" || cluster.CertificateAuthority != "" ||
		identity.Exec != nil || identity.AuthProvider != nil || identity.TokenFile != "" || identity.Username != "" || identity.Password != "" ||
		identity.ClientCertificate != "" || len(identity.ClientCertificateData) != 0 || identity.ClientKey != "" || len(identity.ClientKeyData) != 0 ||
		identity.Impersonate != "" || identity.ImpersonateUID != "" || len(identity.ImpersonateGroups) != 0 || len(identity.ImpersonateUserExtra) != 0 ||
		!bearer(identity.Token) {
		return nil, audit.ErrUnavailable
	}
	if !localEndpoint(cluster.Server) || cluster.Server != owner.RESTConfig.Host || cluster.TLSServerName != owner.RESTConfig.ServerName {
		return nil, audit.ErrForbidden
	}
	sourceRoots := x509.NewCertPool()
	// Use trust already pinned in the live owner's transport. Do not open the
	// owner's CA path or reuse its authentication, proxy or HTTP client.
	ownerTLS, err := utilnet.TLSClientConfig(owner.HTTPClient.Transport)
	if err != nil || ownerTLS == nil || ownerTLS.InsecureSkipVerify || ownerTLS.ServerName != cluster.TLSServerName ||
		ownerTLS.RootCAs == nil || !sourceRoots.AppendCertsFromPEM(cluster.CertificateAuthorityData) || !ownerTLS.RootCAs.Equal(sourceRoots) {
		return nil, audit.ErrForbidden
	}
	cfg.credentialID, cfg.minikube = credentialID, config.CurrentContext
	if err := checkCredential(*cfg); err != nil {
		return nil, err
	}
	dialer := &net.Dialer{Timeout: 2 * time.Second}
	transport := &http.Transport{
		DialContext: dialer.DialContext, TLSHandshakeTimeout: 2 * time.Second, ResponseHeaderTimeout: 3 * time.Second,
		TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: sourceRoots, ServerName: cluster.TLSServerName},
		MaxResponseHeaderBytes: 16 << 10, MaxConnsPerHost: 1, DisableCompression: true,
	}
	podName := "kube-apiserver-" + cfg.minikube
	return &podSource{
		client:   &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		endpoint: cluster.Server, token: identity.Token, profile: cfg.minikube, podName: podName,
		podPath: "/api/v1/namespaces/kube-system/pods/" + podName,
	}, nil
}

func bearer(token string) bool {
	return token != "" && len(token) <= 8192 && !strings.ContainsFunc(token, func(r rune) bool {
		return (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && !strings.ContainsRune("-._~+/=", r)
	})
}

func localEndpoint(endpoint string) bool {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.ForceQuery {
		return false
	}
	address, err := netip.ParseAddr(u.Hostname())
	return err == nil && address.Zone() == "" && (address.IsLoopback() || address.IsPrivate())
}

func (a *podSource) get(ctx context.Context, path string) (io.ReadCloser, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, a.endpoint+path, nil)
	if err != nil {
		return nil, audit.ErrUnavailable
	}
	request.Header.Set("Authorization", "Bearer "+a.token)
	response, err := a.client.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, audit.ErrUnavailable
	}
	if response.StatusCode == http.StatusOK && response.Header.Get("Content-Encoding") == "" {
		return response.Body, nil
	}
	_ = response.Body.Close()
	switch response.StatusCode {
	case http.StatusForbidden:
		return nil, audit.ErrForbidden
	case http.StatusUnauthorized:
		return nil, audit.ErrAuthenticationRequired
	case http.StatusTooManyRequests:
		return nil, audit.ErrRateLimited
	default:
		return nil, audit.ErrUnavailable
	}
}

func (a *podSource) proveLogAccess(ctx context.Context) error {
	// GET on the exact RBAC subresource; do not consume the response body.
	proof, err := a.get(ctx, a.podPath+"/log?container=kube-apiserver&tailLines=1&limitBytes=1")
	if err != nil {
		return err
	}
	_ = proof.Close()
	return nil
}

func (a *podSource) currentAttempt(ctx context.Context, cfg profile) error {
	attempt, err := a.podAttempt(ctx)
	if err != nil {
		return err
	}
	if attempt.uid != cfg.podUID || attempt.containerID != cfg.containerID {
		return audit.ErrResetRequired
	}
	return nil
}

type podAttempt struct{ uid, containerID string }

func (a *podSource) podAttempt(ctx context.Context) (podAttempt, error) {
	response, err := a.get(ctx, a.podPath)
	if err != nil {
		return podAttempt{}, err
	}
	defer func() { _ = response.Close() }()
	data, err := readBounded(response, maxPodBytes)
	if err != nil {
		return podAttempt{}, err
	}
	var pod struct {
		APIVersion, Kind string
		Metadata         struct {
			Name, Namespace, UID string
			Labels               struct{ Component, Tier string }
			Annotations          struct {
				Mirror string `json:"kubernetes.io/config.mirror"`
				Source string `json:"kubernetes.io/config.source"`
			}
		}
		Spec   struct{ NodeName string }
		Status struct {
			ContainerStatuses []struct {
				Name, ContainerID string
				State             struct{ Running *struct{} }
			}
		}
	}
	if json.Unmarshal(data, &pod) != nil || pod.APIVersion != "v1" || pod.Kind != "Pod" || pod.Metadata.Name != a.podName ||
		pod.Metadata.Namespace != "kube-system" || pod.Metadata.Labels.Component != "kube-apiserver" || pod.Metadata.Labels.Tier != "control-plane" ||
		pod.Spec.NodeName != a.profile || pod.Metadata.Annotations.Source != "file" || pod.Metadata.Annotations.Mirror == "" ||
		!identifier(pod.Metadata.UID) {
		return podAttempt{}, audit.ErrUnavailable
	}
	var containerID string
	for _, status := range pod.Status.ContainerStatuses {
		if status.Name == "kube-apiserver" {
			if containerID != "" || status.State.Running == nil || !identifier(status.ContainerID) {
				return podAttempt{}, audit.ErrUnavailable
			}
			containerID = status.ContainerID
		}
	}
	if containerID == "" {
		return podAttempt{}, audit.ErrUnavailable
	}
	return podAttempt{uid: pod.Metadata.UID, containerID: containerID}, nil
}

func readBounded(reader io.Reader, n int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(reader, n+1))
	if err != nil || int64(len(data)) > n {
		return nil, audit.ErrUnavailable
	}
	return data, nil
}
