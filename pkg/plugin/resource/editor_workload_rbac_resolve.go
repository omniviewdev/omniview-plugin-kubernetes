package resource

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
	"sync"
	"time"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	rbacclient "k8s.io/client-go/kubernetes/typed/rbac/v1"
)

const (
	workloadRBACReadTimeout   = 8 * time.Second
	workloadRBACBindingTime   = 3 * time.Second
	workloadRBACListPage      = 200
	workloadRBACListPages     = 32
	workloadRBACMaxSubjects   = 100_000
	workloadRBACMaxSources    = 128
	workloadRBACMaxNamespaces = 8
	workloadRBACRoleReads     = 8
	workloadRBACRoleTerms     = 8_192
	workloadRBACRoleBytes     = 128 << 10
	workloadRBACSnapshotTerms = 32_768
	workloadRBACSnapshotBytes = 512 << 10
)

type workloadServiceAccount struct{ name, namespace string }

// Match the static identity Kubernetes assigns an authenticated service
// account. The binding namespace defaults only a ServiceAccount subject.
func (sa workloadServiceAccount) matches(subject rbacv1.Subject, namespace string) bool {
	switch subject.Kind {
	case rbacv1.ServiceAccountKind:
		if subject.Namespace != "" {
			namespace = subject.Namespace
		}
		return namespace == sa.namespace && subject.Name == sa.name
	case rbacv1.UserKind:
		return subject.Name == "system:serviceaccount:"+sa.namespace+":"+sa.name
	case rbacv1.GroupKind:
		return subject.Name == "system:authenticated" || subject.Name == "system:serviceaccounts" || subject.Name == "system:serviceaccounts:"+sa.namespace
	default:
		return false
	}
}

type workloadRBACObject struct{ kind, namespace, name string }

func (o workloadRBACObject) id() string { return o.kind + "/" + o.namespace + "/" + o.name }

type workloadRBACSource struct {
	id, roleID    string
	binding, role workloadRBACObject
}

type workloadRBACIssue struct {
	object workloadRBACObject
	reason string
}

type workloadRBACRole struct {
	object       workloadRBACObject
	rules        []rbacv1.PolicyRule
	issue        string
	terms, bytes int
}

type workloadRBACSnapshot struct {
	sources  []workloadRBACSource
	roles    []workloadRBACRole
	issues   []workloadRBACIssue
	revision string
}

// Kubernetes' DefaultRuleResolver.VisitRulesFor follows both the cluster
// binding and namespace binding chains, and keeps grants on partial failures.
// Keep structured sources instead of parsing its internal diagnostic Stringer.
// ClusterRole rules are read as stored, including controller aggregation.
func resolveWorkloadRBAC(ctx context.Context, client rbacclient.RbacV1Interface, subject workloadServiceAccount, selection workloadRBACSelection) (*workloadRBACSnapshot, error) {
	read, cancel := context.WithTimeout(ctx, workloadRBACReadTimeout)
	defer cancel()
	result := &workloadRBACSnapshot{}
	if selection.restricted {
		result.note(workloadRBACObject{kind: "RoleBinding"}, "scope-restricted")
	}
	if selection.limited {
		result.note(workloadRBACObject{kind: "RoleBinding"}, "limit")
	}

	// List each binding scope once per snapshot, then get only the distinct
	// roles referred to by matching bindings. A viewer may have Get but not List
	// on a role, or may read local RBAC but not cluster RBAC (and vice versa).
	listCtx, endLists := context.WithTimeout(read, workloadRBACBindingTime)
	var cluster, local workloadRBACSnapshot
	var lists sync.WaitGroup
	lists.Go(func() { cluster.listClusterBindings(listCtx, client, subject) })
	if len(selection.bindings) != 0 {
		lists.Go(func() {
			for _, namespace := range selection.bindings {
				reason := local.listNamespacedBindings(listCtx, client, subject, namespace)
				if namespace == "" && reason == "forbidden" {
					// A cluster-wide refusal says nothing about this individual namespace.
					local.listNamespacedBindings(listCtx, client, subject, subject.namespace)
				}
			}
		})
	}
	lists.Wait()
	endLists()
	result.issues = append(result.issues, cluster.issues...)
	result.issues = append(result.issues, local.issues...)
	if remaining := workloadRBACMaxSources - len(cluster.sources); len(local.sources) > remaining {
		local.sources = local.sources[:remaining]
		result.note(workloadRBACObject{kind: "RoleBinding"}, "limit")
	}
	result.sources = append(cluster.sources, local.sources...)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	slices.SortFunc(result.sources, func(a, b workloadRBACSource) int { return strings.Compare(a.id, b.id) })
	roles := make(map[workloadRBACObject]struct{}, len(result.sources))
	for _, source := range result.sources {
		if _, seen := roles[source.role]; !seen {
			roles[source.role] = struct{}{}
			result.roles = append(result.roles, workloadRBACRole{object: source.role})
		}
	}
	workers := min(len(result.roles), workloadRBACRoleReads)
	var rolesRead sync.WaitGroup
	if workers != 0 {
		jobs := make(chan *workloadRBACRole)
		for range workers {
			rolesRead.Go(func() {
				for role := range jobs {
					role.read(read, client)
				}
			})
		}
		for i := range result.roles {
			jobs <- &result.roles[i]
		}
		close(jobs)
		rolesRead.Wait()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	terms, bytes := workloadRBACSnapshotTerms, workloadRBACSnapshotBytes
	for i := range result.roles {
		role := &result.roles[i]
		if role.terms > terms || role.bytes > bytes {
			role.rules, role.issue = nil, "limit"
		} else {
			terms, bytes = terms-role.terms, bytes-role.bytes
		}
		result.note(role.object, role.issue)
	}
	// Fence continuation to the whole scoped read, including missing evidence.
	// Role and binding resources have no cross-kind transactional version.
	if err := result.fingerprint(); err != nil {
		return nil, err
	}
	return result, nil
}

func (s *workloadRBACSnapshot) listClusterBindings(ctx context.Context, client rbacclient.RbacV1Interface, subject workloadServiceAccount) {
	bindings := client.ClusterRoleBindings()
	reason := scanWorkloadBindingPages(ctx, func(ctx context.Context, options metav1.ListOptions) ([]rbacv1.ClusterRoleBinding, string, error) {
		page, err := bindings.List(ctx, options)
		if err != nil {
			return nil, "", err
		}
		return page.Items, page.Continue, nil
	}, func(binding *rbacv1.ClusterRoleBinding) ([]rbacv1.Subject, string) {
		return binding.Subjects, s.addBinding(subject, workloadRBACObject{kind: "ClusterRoleBinding", name: binding.Name}, binding.RoleRef, binding.Subjects)
	})
	s.note(workloadRBACObject{kind: "ClusterRoleBinding"}, reason)
}

func (s *workloadRBACSnapshot) listNamespacedBindings(ctx context.Context, client rbacclient.RbacV1Interface, subject workloadServiceAccount, namespace string) string {
	bindings := client.RoleBindings(namespace)
	reason := scanWorkloadBindingPages(ctx, func(ctx context.Context, options metav1.ListOptions) ([]rbacv1.RoleBinding, string, error) {
		page, err := bindings.List(ctx, options)
		if err != nil {
			return nil, "", err
		}
		return page.Items, page.Continue, nil
	}, func(binding *rbacv1.RoleBinding) ([]rbacv1.Subject, string) {
		if binding.Namespace == "" || namespace != "" && binding.Namespace != namespace {
			return nil, "unavailable"
		}
		return binding.Subjects, s.addBinding(subject, workloadRBACObject{kind: "RoleBinding", namespace: binding.Namespace, name: binding.Name}, binding.RoleRef, binding.Subjects)
	})
	s.note(workloadRBACObject{kind: "RoleBinding", namespace: namespace}, reason)
	return reason
}

func scanWorkloadBindingPages[T any](ctx context.Context, list func(context.Context, metav1.ListOptions) ([]T, string, error), visit func(*T) ([]rbacv1.Subject, string)) string {
	options := metav1.ListOptions{Limit: workloadRBACListPage}
	remainingItems, remainingSubjects := workloadRBACListPage*workloadRBACListPages, workloadRBACMaxSubjects
	for range workloadRBACListPages {
		if ctx.Err() != nil {
			return "unavailable"
		}
		items, next, err := list(ctx, options)
		if err != nil {
			return workloadRBACErrorReason(err)
		}
		for i := range items {
			if ctx.Err() != nil {
				return "unavailable"
			}
			if remainingItems == 0 || remainingSubjects < 0 {
				return "limit"
			}
			remainingItems--
			subjects, reason := visit(&items[i])
			remainingSubjects -= len(subjects)
			if reason != "" {
				return reason
			}
		}
		if remainingSubjects < 0 {
			return "limit"
		}
		if next == "" {
			return ""
		}
		if next == options.Continue {
			return "unavailable"
		}
		options.Continue = next
	}
	return "limit"
}

func (s *workloadRBACSnapshot) addBinding(subject workloadServiceAccount, binding workloadRBACObject, ref rbacv1.RoleRef, subjects []rbacv1.Subject) string {
	if !slices.ContainsFunc(subjects, func(candidate rbacv1.Subject) bool { return subject.matches(candidate, binding.namespace) }) {
		return ""
	}
	role := workloadRBACObject{kind: ref.Kind, name: ref.Name}
	switch ref.Kind {
	case "Role":
		role.namespace = binding.namespace
		if role.namespace == "" {
			return "unavailable"
		}
	case "ClusterRole":
	default:
		return "unavailable"
	}
	if len(s.sources) == workloadRBACMaxSources {
		return "limit"
	}
	s.sources = append(s.sources, workloadRBACSource{id: binding.id(), roleID: role.id(), binding: binding, role: role})
	return ""
}

func (r *workloadRBACRole) read(ctx context.Context, client rbacclient.RbacV1Interface) {
	if ctx.Err() != nil {
		r.issue = "unavailable"
		return
	}
	ref := r.object
	var rules []rbacv1.PolicyRule
	if ref.namespace == "" {
		role, err := client.ClusterRoles().Get(ctx, ref.name, metav1.GetOptions{})
		if err != nil {
			r.issue = workloadRBACErrorReason(err)
			return
		}
		rules = role.Rules
	} else {
		role, err := client.Roles(ref.namespace).Get(ctx, ref.name, metav1.GetOptions{})
		if err != nil {
			r.issue = workloadRBACErrorReason(err)
			return
		}
		rules = role.Rules
	}
	terms, bytes := len(rules), 0
	for i := range rules {
		rule := &rules[i]
		if len(rule.Verbs) == 0 || slices.Contains(rule.Verbs, "") || slices.Contains(rule.Resources, "") || slices.Contains(rule.NonResourceURLs, "") {
			r.issue = "unavailable"
			return
		}
		if len(rule.NonResourceURLs) == 0 {
			if len(rule.APIGroups) == 0 || len(rule.Resources) == 0 {
				r.issue = "unavailable"
				return
			}
		} else if len(rule.APIGroups)+len(rule.Resources)+len(rule.ResourceNames) != 0 {
			r.issue = "unavailable"
			return
		}
		for _, values := range [...][]string{rule.Verbs, rule.APIGroups, rule.Resources, rule.ResourceNames, rule.NonResourceURLs} {
			terms += len(values)
			bytes += rbacTextBytes(values)
		}
		if terms > workloadRBACRoleTerms || bytes > workloadRBACRoleBytes {
			r.issue = "limit"
			return
		}
	}
	r.rules, r.terms, r.bytes = rules, terms, bytes
}

func workloadRBACErrorReason(err error) string {
	switch {
	case apierrors.IsForbidden(err), apierrors.IsUnauthorized(err):
		return "forbidden"
	case apierrors.IsNotFound(err):
		return "not-found"
	default:
		return "unavailable"
	}
}

func (s *workloadRBACSnapshot) note(object workloadRBACObject, reason string) {
	if reason != "" {
		s.issues = append(s.issues, workloadRBACIssue{object: object, reason: reason})
	}
}

func (s *workloadRBACSnapshot) fingerprint() error {
	hash := sha256.New()
	encode := json.NewEncoder(hash)
	for _, source := range s.sources {
		if err := encode.Encode([2]string{source.id, source.roleID}); err != nil {
			return err
		}
	}
	for _, role := range s.roles {
		if err := encode.Encode(role.rules); err != nil {
			return err
		}
	}
	for _, issue := range s.issues {
		if err := encode.Encode([2]string{issue.object.id(), issue.reason}); err != nil {
			return err
		}
	}
	s.revision = hex.EncodeToString(hash.Sum(nil))
	return nil
}

func (s *workloadRBACSnapshot) projection(source string, scope workloadRBACScope) ([]rbacv1.PolicyRule, *rbacProjectionEvidence) {
	ids := make(map[workloadRBACObject]rbacEvidenceRole, len(s.roles))
	for _, binding := range s.sources {
		if source != "" && source != binding.roleID && source != binding.id {
			continue
		}
		role := ids[binding.role]
		role.id = binding.roleID
		role.sourceIDs = append(role.sourceIDs, binding.id)
		if scope == workloadRBACAllNamespaces {
			namespace := binding.binding.namespace
			if namespace == "" {
				role.namespaces = []string{""}
			} else if len(role.namespaces) == 0 || role.namespaces[0] != "" && !slices.Contains(role.namespaces, namespace) {
				role.namespaces = append(role.namespaces, namespace)
			}
		}
		ids[binding.role] = role
	}
	if len(ids) == 0 {
		return nil, &rbacProjectionEvidence{}
	}
	var count int
	for _, role := range s.roles {
		if len(ids[role.object].sourceIDs) != 0 {
			count += len(role.rules)
		}
	}
	rules, origins := make([]rbacv1.PolicyRule, 0, count), make(map[*rbacv1.PolicyRule]int, count)
	evidence := &rbacProjectionEvidence{origins: origins, roles: make([]rbacEvidenceRole, 0, len(ids))}
	for _, role := range s.roles {
		origin := ids[role.object]
		if len(origin.sourceIDs) == 0 || len(role.rules) == 0 {
			continue
		}
		evidence.roles = append(evidence.roles, origin)
		for _, rule := range role.rules {
			if scope != workloadRBACCluster && len(rule.NonResourceURLs) != 0 {
				continue
			}
			rules = append(rules, rule)
			origins[&rules[len(rules)-1]] = len(evidence.roles)
		}
	}
	return rules, evidence
}
