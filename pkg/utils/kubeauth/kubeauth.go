package kubeauth

import (
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const (
	awsCliCommand              = "aws"
	awsIamAuthenticatorCommand = "aws-iam-authenticator"
)

// usesExec reports whether the kubeconfig user authenticates through an exec credential plugin.
// A context with no user, or one naming a user that is not in the kubeconfig, has no AuthInfo at
// all. That is a valid anonymous context, not an exec user.
func usesExec(auth *clientcmdapi.AuthInfo) bool {
	return auth != nil && auth.Exec != nil
}

func isEKSAuth(auth *clientcmdapi.AuthInfo) bool {
	return usesExec(auth) && Classify(auth.Exec).Method == methodEKS
}

// signsEKS says whether the plugin signs the tokens of the user itself: an EKS block it wholly reads.
func signsEKS(auth *clientcmdapi.AuthInfo) bool {
	return usesExec(auth) && Classify(auth.Exec).Whole
}

// IsEKSAuth returns true if the auth info uses EKS authentication (aws CLI or aws-iam-authenticator).
func IsEKSAuth(auth *clientcmdapi.AuthInfo) bool {
	return isEKSAuth(auth)
}

func isGCPAuth(auth *clientcmdapi.AuthInfo) bool {
	return usesExec(auth) && auth.Exec.Command == gcloudCommand
}

// IsGCPAuth returns true if the auth info uses GCP/gcloud authentication.
func IsGCPAuth(auth *clientcmdapi.AuthInfo) bool {
	return isGCPAuth(auth)
}

func isAKSAuth(auth *clientcmdapi.AuthInfo) bool {
	return usesExec(auth) && auth.Exec.Command == azureCliCommand
}

// IsAKSAuth returns true if the auth info uses Azure AKS authentication.
func IsAKSAuth(auth *clientcmdapi.AuthInfo) bool {
	return isAKSAuth(auth)
}
