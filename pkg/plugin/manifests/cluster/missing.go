package cluster

import (
	"errors"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// Missing says whether the API server answered that it has no such object. A proxy in front of it answers 404 too, for a path or a cluster it does not know.
func Missing(err error, resource schema.GroupResource, name string) bool {
	var answer apierrors.APIStatus
	if !apierrors.IsNotFound(err) || apierrors.IsUnexpectedServerError(err) || !errors.As(err, &answer) {
		return false
	}
	details := answer.Status().Details
	return details != nil && details.Kind == resource.Resource && details.Group == resource.Group && details.Name == name
}
