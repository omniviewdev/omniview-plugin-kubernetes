package resource

import (
	"errors"

	k8serrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/omniview/kubernetes/pkg/diag"
	sdkresource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// classifyResourceError inspects a Kubernetes API error and returns a structured
// ResourceOperationError with an appropriate code, title, and suggestions.
// Returns nil for errors it cannot classify (the gRPC server falls back to INTERNAL).
// Public text is this plugin's own, but for the names, places and known sentences that say why a request was refused (diag/sentence.go); native diagnostics remain available only through Err.
//
// A request that produced no API response at all (a timeout, a reset or refused
// connection, a stream that ended early, a certificate that failed verification)
// is classified by diag.ClassifyTransport, so the host sees a transient code
// instead of an opaque failure.
func classifyResourceError(err error) error {
	// Check Kubernetes StatusError first (covers most API server errors).
	var statusErr *k8serrors.StatusError
	if errors.As(err, &statusErr) {
		code := statusErr.ErrStatus.Code

		message := statusErr.ErrStatus.Message
		// A webhook or a policy refuses with the code it chooses of these: it is named, and nothing else it wrote is read.
		if said, denied := diag.Refuser(message); denied && (code == 400 || code == 403 || code == 422) {
			return &sdkresource.ResourceOperationError{Err: err, Code: "INVALID_REQUEST", Title: "Request refused", Message: said}
		}

		kind := diag.ClassifyError(statusErr, false).ResourceCode()
		switch {
		case diag.Unserved(statusErr):
			// The kind is gone and the catalog may not have caught up: a host says a cluster does not serve it, not that a read failed.
			return &sdkresource.ResourceOperationError{Err: err, Code: "UNSUPPORTED", Title: "Kind not served", Message: diag.UnservedKind}
		case code == 422:
			return &sdkresource.ResourceOperationError{Err: err, Code: "INVALID_REQUEST", Title: "Invalid request", Message: diag.InvalidSentence(statusErr.ErrStatus.Details)}
		case code == 400:
			return &sdkresource.ResourceOperationError{Err: err, Code: "INVALID_REQUEST", Title: "Invalid request", Message: diag.ClusterRejected}
		case kind == "UNSUPPORTED":
			return &sdkresource.ResourceOperationError{Err: err, Code: "UNSUPPORTED", Title: "Unsupported operation", Message: "The cluster does not support this resource operation."}
		case kind == "CONTINUATION_EXPIRED":
			return &sdkresource.ResourceOperationError{Err: err, Code: "CONTINUATION_EXPIRED", Title: "Source continuation expired", Message: "The resource listing continuation has expired. Start a new listing."}
		case kind == "RESOURCE_LIMIT":
			return &sdkresource.ResourceOperationError{Err: err, Code: "RESOURCE_LIMIT", Title: "Resource limit", Message: "The request exceeded a cluster resource or rate limit."}
		case kind == "UNAVAILABLE":
			return unavailableError(err)
		case code == 403 && diag.QuotaExceeded.MatchString(message):
			// A limit of the namespace, not a request that is not valid: a host says which of the two it was.
			return &sdkresource.ResourceOperationError{Err: err, Code: "RESOURCE_LIMIT", Title: "Quota exceeded", Message: diag.OwnSentence(message, "A quota does not allow this.", diag.KnownForbidden)}
		case code == 403 && kind == "INVALID_REQUEST":
			// Not the class FORBIDDEN: a host words that one itself ("not permitted"), and would show none of the server's sentence.
			return &sdkresource.ResourceOperationError{Err: err, Code: "INVALID_REQUEST", Title: "Request refused", Message: diag.OwnSentence(message, diag.RefusedRequest, diag.KnownForbidden, diag.PodSecurityForm)}
		case kind == "FORBIDDEN" && code == 401:
			return &sdkresource.ResourceOperationError{Err: err, Code: "FORBIDDEN", Title: "Access denied", Message: "The cluster takes the login and refuses this resource."}
		case kind == "FORBIDDEN":
			return &sdkresource.ResourceOperationError{
				Err:     err,
				Code:    "FORBIDDEN",
				Title:   "Access denied",
				Message: "You do not have permission to perform this resource operation.",
				Suggestions: []string{
					"Check your RBAC permissions for this resource type",
					"Contact your cluster administrator for access",
				},
			}
		case kind == "UNAUTHORIZED":
			return &sdkresource.ResourceOperationError{
				Err:     err,
				Code:    "UNAUTHORIZED",
				Title:   "Authentication failed",
				Message: "The cluster could not authenticate the request.",
				Suggestions: []string{
					"Your auth token may have expired — try re-authenticating",
					"Check your kubeconfig credentials",
				},
			}
		case kind == "NOT_FOUND":
			return &sdkresource.ResourceOperationError{
				Err:     err,
				Code:    "NOT_FOUND",
				Title:   "Resource not found",
				Message: "The requested resource or API group was not found.",
				Suggestions: []string{
					"The resource or API group may not exist on this cluster",
					"You may not have permission to discover this API group",
				},
			}
		case kind == "TIMEOUT":
			return timeoutError(err)
		case kind == "CONFLICT":
			return &sdkresource.ResourceOperationError{
				Err:     err,
				Code:    "CONFLICT",
				Title:   "Resource conflict",
				Message: diag.OwnSentence(message, "The resource operation conflicts with the current cluster state.", diag.KnownConflict),
				Suggestions: []string{
					"The resource was modified by another process",
					"Refresh and try again",
				},
			}
		case kind == "PROVIDER_ERROR":
			return &sdkresource.ResourceOperationError{Err: err, Code: "PROVIDER_ERROR", Title: "Cluster error", Message: "The cluster could not complete the request."}
		}
	}

	// The request never produced an API response: classify the transport failure.
	if failure, ok := diag.ClassifyTransport(err); ok {
		switch failure.Code {
		case "TIMEOUT":
			return timeoutError(err)
		case "UNAVAILABLE":
			return unavailableError(err)
		case "CERTIFICATE_ERROR":
			return certificateError(err)
		default:
			return connectionError(err)
		}
	}

	// Unclassified — let the gRPC server wrap as INTERNAL.
	return nil
}

// The helpers below carry the public text shared by a Kubernetes status and the
// transport failure that reports the same code.

func unavailableError(err error) error {
	return &sdkresource.ResourceOperationError{Err: err, Code: "UNAVAILABLE", Title: "Source unavailable", Message: "The cluster is temporarily unavailable."}
}

func timeoutError(err error) error {
	return &sdkresource.ResourceOperationError{
		Err:     err,
		Code:    "TIMEOUT",
		Title:   "Request timed out",
		Message: "The cluster did not complete the request in time.",
		Suggestions: []string{
			"The cluster may be under heavy load",
			"Check your network connection",
		},
	}
}

func connectionError(err error) error {
	return &sdkresource.ResourceOperationError{
		Err:     err,
		Code:    "CONNECTION_ERROR",
		Title:   "Connection error",
		Message: "Unable to connect to the cluster.",
		Suggestions: []string{
			"Check that the cluster is running and reachable",
			"Verify your network connection",
			"Check if a VPN or proxy is required",
		},
	}
}

func certificateError(err error) error {
	return &sdkresource.ResourceOperationError{
		Err:     err,
		Code:    "CERTIFICATE_ERROR",
		Title:   "Certificate error",
		Message: "The cluster certificate could not be verified.",
		Suggestions: []string{
			"The cluster certificate may have expired",
			"Your kubeconfig may reference outdated certificates",
			"Check if the CA bundle is configured correctly",
		},
	}
}

// refusedDelete classes a refusal of a delete so that a host reads it as one: a host takes INVALID_REQUEST for an outcome it does not know, which it is for a save
// whose reply it could not read, and INVALID_INPUT for the server's answer that nothing was deleted.
func refusedDelete(err error) error {
	var said *sdkresource.ResourceOperationError
	if errors.As(classifyResourceError(err), &said) && said.Code == "INVALID_REQUEST" {
		said.Code = "INVALID_INPUT"
		return said
	}
	return err
}
