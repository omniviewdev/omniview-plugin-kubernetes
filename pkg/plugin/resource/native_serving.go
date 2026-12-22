package resource

import (
	"context"
	"slices"

	"github.com/omniview/kubernetes/pkg/plugin/resource/clients"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// A dry run and a patch rest on what the API server does with dryRun, resourceVersion and fieldValidation. An
// aggregated API is another server behind the same paths, of any age and making: it may store a dry run, or a change
// made over another's. So neither is declared for a group version that is not known to be the API server's own.

// nativeServing is what is known of who serves the group versions of a cluster.
type nativeServing struct {
	// Listed is whether the APIServices could be read, which say it for every group version.
	Listed bool
	// Remote are the group versions an APIService sends to a service, sorted.
	Remote []string
	// Definitions are the names of the CustomResourceDefinitions, sorted, read when the APIServices could not be.
	Definitions []string
}

// local reports whether the API server serves the resource itself. Without the APIServices that is known of the
// built-in groups and of what a definition names.
func (s nativeServing) local(gvr schema.GroupVersionResource) bool {
	if s.Listed {
		_, remote := slices.BinarySearch(s.Remote, gvr.GroupVersion().String())
		return !remote
	}
	if nativeBuiltinGroup(gvr.Group) {
		return true
	}
	_, defined := slices.BinarySearch(s.Definitions, gvr.Resource+"."+gvr.Group)
	return defined
}

// readNativeServing reads who serves what. previous is the answer of the catalog that is
// installed, nil for a first read: it stands when a list fails for a moment (a timeout, a
// rate limit), which says nothing new. A list that the access rules refuse or that is not
// there leaves only what is known without it.
func readNativeServing(ctx context.Context, client *clients.ClientSet, previous *nativeServing) nativeServing {
	definitions, apiServices := nativeRegistrationResources[0], nativeRegistrationResources[1]
	stands := func(err error) bool {
		return previous != nil && !apierrors.IsForbidden(err) && !apierrors.IsNotFound(err)
	}
	var serving nativeServing
	if client.DynamicClient != nil {
		list, err := client.DynamicClient.Resource(apiServices).List(ctx, metav1.ListOptions{})
		if err != nil && stands(err) {
			return *previous
		}
		if err == nil {
			serving.Listed = true
			for _, item := range list.Items {
				if service, _, _ := unstructured.NestedFieldNoCopy(item.Object, "spec", "service"); service == nil {
					continue
				}
				group, _, _ := unstructured.NestedString(item.Object, "spec", "group")
				version, _, _ := unstructured.NestedString(item.Object, "spec", "version")
				serving.Remote = append(serving.Remote, schema.GroupVersion{Group: group, Version: version}.String())
			}
			slices.Sort(serving.Remote)
			return serving
		}
	}
	if client.MetadataClient != nil {
		list, err := client.MetadataClient.Resource(definitions).List(ctx, metav1.ListOptions{})
		if err != nil && stands(err) {
			return *previous
		}
		if err == nil {
			for _, item := range list.Items {
				serving.Definitions = append(serving.Definitions, item.Name)
			}
			slices.Sort(serving.Definitions)
		}
	}
	return serving
}
