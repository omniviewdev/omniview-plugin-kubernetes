package auditevidence

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	audit "github.com/omniviewdev/plugin-sdk/pkg/audit/v1"
	"github.com/omniviewdev/plugin-sdk/settings"
	"k8s.io/apimachinery/pkg/util/validation"
)

const (
	enabledSetting      = "audit_evidence_enabled"
	sourceSetting       = "audit_evidence_source"
	authoritySetting    = "audit_evidence_authority"
	typesSetting        = "audit_evidence_types"
	namespacesSetting   = "audit_evidence_namespaces"
	unscopedSetting     = "audit_evidence_include_unscoped"
	directorySetting    = "audit_evidence_kind_directory"
	directoryIDSetting  = "audit_evidence_kind_directory_id"
	filenameSetting     = "audit_evidence_kind_file"
	fileIDSetting       = "audit_evidence_kind_file_id"
	minikubeSetting     = "audit_evidence_minikube_profile"
	credentialSetting   = "audit_evidence_minikube_credentials"
	credentialIDSetting = "audit_evidence_minikube_credential_id"
	podUIDSetting       = "audit_evidence_minikube_pod_uid"
	containerSetting    = "audit_evidence_minikube_container_id"

	kindSource     = "kind-file"
	minikubeSource = "minikube-pod-log"
)

// Settings declares source selection and authorization per connection. None of
// the settings holds a credential; the source credential file stays local.
func Settings() []settings.Setting {
	text := func(id, label, description string, initial any, check func(string) bool) settings.Setting {
		s := settings.Setting{ID: id, Label: label, Description: description, Type: settings.Text, Default: initial, ConnectionOverridable: true, NativeManaged: true}
		if check != nil {
			s.Validator = func(value any) settings.ValidationResult {
				s, ok := value.(string)
				if !ok || (s != "" && !check(s)) {
					return settings.ValidationResult{Code: "invalid_audit_setting", Message: "Enter a valid audit evidence setting."}
				}
				return settings.ValidationResult{Valid: true}
			}
		}
		return s
	}
	list := func(id, label, description string, check func(string) bool) settings.Setting {
		s := text(id, label, description, []string{}, nil)
		s.Validator = func(value any) settings.ValidationResult {
			list, ok := value.([]string)
			if !ok || !validList(list, check) {
				return settings.ValidationResult{Code: "invalid_audit_allowlist", Message: "Enter at most 32 distinct, exact values."}
			}
			return settings.ValidationResult{Valid: true}
		}
		return s
	}
	return []settings.Setting{
		{ID: enabledSetting, Label: "Audit evidence", Description: "Allow bounded audit reads for this connection after source approval. Off by default.", Type: settings.Toggle, Default: false, ConnectionOverridable: true, NativeManaged: true},
		{ID: sourceSetting, Label: "Audit evidence source", Description: "Select exactly one approved API server source for this connection.", Type: settings.Select, Default: "", ConnectionOverridable: true, NativeManaged: true, Options: []settings.SettingOption{
			{Label: "None", Value: ""}, {Label: fileLabel, Value: kindSource}, {Label: apiLabel, Value: minikubeSource},
		}},
		text(authoritySetting, "Audit resource authority", "Exact authority from the host's authorized resource route.", "", identifier),
		list(typesSetting, "Audit resource types", "Exact Kubernetes type IDs such as k8s:/configmaps. No wildcards.", resourceType),
		list(namespacesSetting, "Audit namespaces", "Exact namespaces allowed in this source. No wildcards.", namespace),
		{ID: unscopedSetting, Label: "Include cluster-scoped audit targets", Description: "Explicitly allow cluster-scoped targets of the selected resource types.", Type: settings.Toggle, Default: false, ConnectionOverridable: true, NativeManaged: true},
		text(directorySetting, "Audit log directory", "Parent directory of the selected audit log.", "", absolutePath),
		text(directoryIDSetting, "Audit log directory identity", "Device and inode of the selected file's parent directory.", "", validFileID),
		text(filenameSetting, "Active audit filename", "Name of the selected file within its parent directory.", "", baseFilename),
		text(fileIDSetting, "Active audit file identity", "Device and inode of the selected audit file.", "", validFileID),
		text(minikubeSetting, "API reader context", "Current context of the selected audit reader kubeconfig.", "", validProfileName),
		text(credentialSetting, "Audit reader kubeconfig", "Selected local credential file for a separate audit service account.", "", absolutePath),
		text(credentialIDSetting, "Minikube audit credential file identity", "Device, inode, size, last write and last change of the approved kubeconfig file.", "", validCredentialID),
		text(podUIDSetting, "Minikube API server pod UID", "UID of the approved kube-system mirror pod.", "", identifier),
		text(containerSetting, "Minikube API server container ID", "Container ID of the approved current kube-apiserver attempt.", "", identifier),
	}
}

type profile struct {
	id, mode, revision, realm              string
	scope                                  *audit.Scope
	directory, dirID, filename, fileID     string
	minikube, credentialPath, credentialID string
	podUID, containerID                    string
}

func (p *provider) profile(id string) (profile, error) {
	if !identifier(id) {
		return profile{}, audit.ErrInvalidRequest
	}
	overrides := settings.ConnectionOverrides(p.settings, id, enabledSetting, sourceSetting, authoritySetting, typesSetting,
		namespacesSetting, unscopedSetting, directorySetting, directoryIDSetting, filenameSetting, fileIDSetting,
		minikubeSetting, credentialSetting, credentialIDSetting, podUIDSetting, containerSetting)
	if overrides[enabledSetting].Value != true {
		return profile{}, audit.ErrNotConfigured
	}
	version := hmac.New(sha256.New, p.revisionKey[:])
	version.Write([]byte(id))
	addRevision := func(revision uint64) {
		var bytes [8]byte
		binary.BigEndian.PutUint64(bytes[:], revision)
		version.Write(bytes[:])
	}
	addRevision(overrides[enabledSetting].Revision)
	get := func(key string) any {
		setting := overrides[key]
		addRevision(setting.Revision)
		return setting.Value
	}
	text := func(key string) string { value, _ := get(key).(string); return value }
	stringsOf := func(key string) []string { value, _ := get(key).([]string); return value }
	cfg := profile{id: id, mode: text(sourceSetting), scope: &audit.Scope{
		Authority: text(authoritySetting), Types: stringsOf(typesSetting), Scopes: stringsOf(namespacesSetting), IncludeUnscoped: get(unscopedSetting) == true,
	}}
	if !validScope(cfg.scope) {
		return profile{}, audit.ErrNotConfigured
	}
	slices.Sort(cfg.scope.Types)
	slices.Sort(cfg.scope.Scopes)
	switch cfg.mode {
	case kindSource:
		cfg.directory, cfg.dirID, cfg.filename, cfg.fileID = text(directorySetting), text(directoryIDSetting), text(filenameSetting), text(fileIDSetting)
		if !absolutePath(cfg.directory) || !validFileID(cfg.dirID) || !baseFilename(cfg.filename) || !validFileID(cfg.fileID) {
			return profile{}, audit.ErrNotConfigured
		}
	case minikubeSource:
		cfg.minikube, cfg.credentialPath, cfg.credentialID = text(minikubeSetting), text(credentialSetting), text(credentialIDSetting)
		cfg.podUID, cfg.containerID = text(podUIDSetting), text(containerSetting)
		if !validProfileName(cfg.minikube) || !absolutePath(cfg.credentialPath) || !validCredentialID(cfg.credentialID) ||
			!identifier(cfg.podUID) || !identifier(cfg.containerID) {
			return profile{}, audit.ErrNotConfigured
		}
	default:
		return profile{}, audit.ErrNotConfigured
	}
	cfg.revision = hex.EncodeToString(version.Sum(nil))
	realm := sha256.Sum256([]byte(cfg.scope.Authority))
	cfg.realm = "kubernetes:" + hex.EncodeToString(realm[:])
	return cfg, nil
}

func identifier(s string) bool {
	return s != "" && len(s) <= audit.MaxIdentifierBytes && utf8.ValidString(s) && !strings.ContainsFunc(s, func(r rune) bool {
		return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
	})
}

func namespace(s string) bool { return len(validation.IsDNS1123Label(s)) == 0 }

func validProfileName(s string) bool {
	return len(s) <= 63 && len(validation.IsDNS1123Label(s)) == 0
}

func resourceType(s string) bool {
	prefix, ok := strings.CutPrefix(s, "k8s:")
	group, resource, match := strings.Cut(prefix, "/")
	return ok && match && identifier(s) && (group == "" || len(validation.IsDNS1123Subdomain(group)) == 0) && len(validation.IsDNS1123Subdomain(resource)) == 0
}

func validList(values []string, check func(string) bool) bool {
	if len(values) > 32 {
		return false
	}
	for i, value := range values {
		if !check(value) || slices.Contains(values[:i], value) {
			return false
		}
	}
	return true
}

func validScope(s *audit.Scope) bool {
	return s != nil && identifier(s.Authority) && len(s.Types) != 0 && (len(s.Scopes) != 0 || s.IncludeUnscoped) &&
		validList(s.Types, resourceType) && validList(s.Scopes, namespace)
}

func absolutePath(path string) bool {
	return len(path) <= 4096 && filepath.IsAbs(path) && filepath.Clean(path) == path && path != string(filepath.Separator) &&
		!strings.ContainsFunc(path, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) && utf8.ValidString(path)
}

func baseFilename(name string) bool {
	return identifier(name) && name != "." && name != ".." && !strings.ContainsAny(name, "/\\")
}

func validFileID(value string) bool {
	dev, ino, ok := strings.Cut(value, ":")
	device, devErr := strconv.ParseUint(dev, 10, 64)
	inode, inoErr := strconv.ParseUint(ino, 10, 64)
	return ok && devErr == nil && inoErr == nil && inode != 0 && value == fileID(device, inode)
}

func validCredentialID(value string) bool {
	if len(value) > 104 {
		return false
	}
	parts := strings.Split(value, ":")
	if len(parts) != 5 || !validFileID(parts[0]+":"+parts[1]) {
		return false
	}
	for i, field := range parts[2:] {
		number, err := strconv.ParseInt(field, 10, 64)
		if err != nil || field != strconv.FormatInt(number, 10) || (i == 0 && (number < 1 || number > maxCredentialBytes)) {
			return false
		}
	}
	return true
}
