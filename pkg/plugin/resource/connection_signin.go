package resource

import (
	"cmp"
	"context"
	"os"

	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniview/kubernetes/pkg/utils/kubeauth"
	"github.com/omniviewdev/plugin-sdk/pkg/link"
	"github.com/omniviewdev/plugin-sdk/pkg/utils"
)

// How a connection says it signs in (types.Connection.SignIn).
//
// An EKS context whose exec block names an AWS profile states that profile, as the key a connection of the AWS plugin of
// the same file holds (link.ProfileValue), with the cluster, the region and the role it asks a token for. A role is also
// stated by its ARN. It is what the kubeconfig says and no more: a profile that only the environment of this process
// names, or none, states nothing, and no secret is read. A block with an argument or an environment entry that the plugin
// does not read states nothing either (kubeauth.ExecAuth.Whole).

// defaultAWSConfig is the file of profiles the AWS CLI reads when nothing names another.
const defaultAWSConfig = "~/.aws/config"

// signInsOf is how the user of a context signs in. Its second result is how many entries the user stated and were left
// out, because the SDK refuses a connection with an entry it does not accept, and a list with one such connection whole.
func signInsOf(user *clientcmdapi.AuthInfo) (link.SignIns, int) {
	if user == nil || user.Exec == nil {
		return nil, 0
	}
	exec := kubeauth.Classify(user.Exec)
	// Of a block that is not wholly read, the profile could stand for another identity than the one it signs in as.
	if !exec.Whole || exec.Profile == "" {
		return nil, 0
	}
	var signIns link.SignIns
	left := 0
	add := func(entry link.SignIn, valued bool) {
		if valued && link.ValidateSignIns([]link.SignIn{entry}) == nil {
			signIns = append(signIns, entry)
		} else {
			left++
		}
	}
	if exec.Region != "" {
		file, err := utils.ExpandTilde(cmp.Or(exec.ConfigFile, os.Getenv("AWS_CONFIG_FILE"), defaultAWSConfig))
		value, valued := link.ProfileValue(exec.Profile, file)
		parameters := map[string]string{link.ParameterCluster: exec.ClusterName, link.ParameterRegion: exec.Region}
		// The role is never dropped from the profile's entry: a token without it would be another identity's.
		if exec.Role != "" {
			parameters[link.ParameterRole] = exec.Role
		}
		add(link.SignIn{Kind: link.KindAWSProfile, Value: value, Parameters: parameters}, err == nil && valued)
	}
	if exec.Role != "" {
		add(link.SignIn{Kind: link.KindAWSARN, Value: exec.Role, Parameters: nil}, true)
	}
	return signIns, left
}

// logSignInsLeftOut says how many ways to sign in the users of a kubeconfig stated and the connections do not hold, and
// no more: no profile, no role and no path.
func logSignInsLeftOut(left int) {
	if left > 0 {
		connectionLogger().Debugw(context.Background(), "kubeconfig sign-ins left out", "signIns", left)
	}
}
