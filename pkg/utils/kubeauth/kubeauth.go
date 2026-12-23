package kubeauth

import (
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const (
	awsCliCommand              = "aws"
	awsIamAuthenticatorCommand = "aws-iam-authenticator"
	// awsCliSessionName is the session name `aws eks get-token` assumes a role under, which a trust policy may check.
	awsCliSessionName = "EKSGetTokenAuth"
)

// usesExec reports whether the kubeconfig user authenticates through an exec credential plugin.
// A context with no user, or one naming a user that is not in the kubeconfig, has no AuthInfo at
// all. That is a valid anonymous context, not an exec user.
func usesExec(auth *clientcmdapi.AuthInfo) bool {
	return auth != nil && auth.Exec != nil
}

func isEKSAuth(auth *clientcmdapi.AuthInfo) bool {
	if !usesExec(auth) {
		return false
	}
	// The command too: the method of a program that is named "eks" is its name.
	command := auth.Exec.Command
	return (command == awsCliCommand || command == awsIamAuthenticatorCommand) && Classify(auth.Exec).Method == methodEKS
}

// signsEKS says whether the plugin signs the tokens of the user itself: an EKS block it wholly reads, and whose profile
// is in the file this process reads, which is the only one the plugin signs from.
func signsEKS(auth *clientcmdapi.AuthInfo) bool {
	if !usesExec(auth) {
		return false
	}
	exec := Classify(auth.Exec)
	return exec.Whole && exec.ConfigFile == ""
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
