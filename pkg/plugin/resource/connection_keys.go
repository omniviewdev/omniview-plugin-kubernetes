package resource

import (
	"context"
	"io"
	"os"
	"path/filepath"

	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"

	"github.com/omniviewdev/plugin-sdk/pkg/link"
)

// The keys a connection holds before it connects.
//
// A kubeconfig states two public facts about the cluster a context reaches: the origin of its API server and the certificate authority that signs it. A connection lists them as its keys
// (types.Connection.Keys), read from the cluster entry of its context with no call to the cluster, so they are there while the connection is closed. Both are core kinds: `http.origin` for the server, and
// `x509.spki` for the public key of each certificate of the authority, written by link.SPKIDigests, the one way a plugin hashes a certificate into a key. The pair rule of the SDK (link.PairRules)
// joins a connection to the cluster that holds the same origin and the same public key, and two connections to one cluster to each other. One of the two alone joins nothing: one authority signs many
// clusters, and one address may front several.
//
// A key is an address or the hash of a public key, never a credential. Nothing is read from the user entry or from the exec credential of the kubeconfig: they say how a connection signs in, not what the cluster
// is. The name of a context, even when it is an EKS cluster ARN, is display text and gives no key. No account is held either: `aws.account` is exclusive, so a connection that held it would be the same thing as
// the AWS connection of that account. The cloud side declares the account of the cluster, and the AWS connection holds it.
//
// A cluster that skips the verification of TLS states no authority, so it holds no public key and the pair rule links it to no cluster. Nothing weaker takes its place.

// connectionKeysOf is what a cluster entry of a kubeconfig states of its cluster, as the keys of a connection: the origin of the server, then the public key of each certificate of the authority, sorted. Its
// second result is how many keys the entry stated and were left out; it does not say which. A key is left out when the server is no origin (a URL with a user in it, or with no scheme), and when the public
// keys of the authority are more than a connection may hold (link.MaxConnectionKeys, the origin counting as one).
//
// The origin is absent when the entry names no server. The public keys are absent when the entry skips the verification of TLS, names no authority, or names one that cannot be read or holds no certificate. A
// cluster that the kubeconfig does not hold has no key. Every key is written by its kind, because the SDK refuses a connection with a key its kind does not accept, and a list with one such connection is refused
// whole: the person would lose every connection of the plugin.
func connectionKeysOf(kubeconfigDir string, cluster *clientcmdapi.Cluster) ([]link.ConnectionKey, int) {
	if cluster == nil {
		return nil, 0
	}
	table := link.Core()
	origin, _ := table.Lookup(link.KindHTTPOrigin)
	spki, _ := table.Lookup(link.KindX509SPKI)

	var keys []link.ConnectionKey
	left := 0
	if cluster.Server != "" {
		if key, ok := connectionKey(origin, cluster.Server); ok {
			keys = append(keys, key)
		} else {
			left++
		}
	}
	if cluster.InsecureSkipTLSVerify {
		return keys, left
	}
	for _, digest := range link.SPKIDigests(authorityOf(kubeconfigDir, cluster)) {
		if key, ok := connectionKey(spki, digest); ok && len(keys) < link.MaxConnectionKeys {
			keys = append(keys, key)
		} else {
			left++
		}
	}
	return keys, left
}

// connectionKey is a value written as its kind writes it, or false when the kind does not accept it.
func connectionKey(kind link.Kind, value string) (link.ConnectionKey, bool) {
	written, ok := kind.Normalize(value)
	if !ok {
		return link.ConnectionKey{}, false
	}
	return link.ConnectionKey{Kind: kind.Name, Value: written}, true
}

// authorityOf is the certificate authority that a cluster entry states, as PEM: the data when it holds some, and otherwise the file it names, which is read now and not kept. As client-go reads the entry, the
// data wins over the file and a relative path is relative to the directory of the kubeconfig. A file that is not a regular file, cannot be read or is over the bound of link.SPKIDigests gives nothing, with no error.
func authorityOf(kubeconfigDir string, cluster *clientcmdapi.Cluster) []byte {
	if len(cluster.CertificateAuthorityData) > 0 {
		return cluster.CertificateAuthorityData
	}
	file := cluster.CertificateAuthority
	if file == "" {
		return nil
	}
	if !filepath.IsAbs(file) {
		file = filepath.Join(kubeconfigDir, file)
	}
	return readAuthorityFile(file)
}

// readAuthorityFile reads a file of certificates, and no more than the bound that link.SPKIDigests takes, plus one byte: that byte is how it sees that the file is over, and it takes no key from a bundle it
// would have to cut. A device or a pipe is not read, since reading it could wait for ever.
func readAuthorityFile(path string) []byte {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return nil
	}
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, link.MaxSPKIBundleBytes+1))
	if err != nil {
		return nil
	}
	return data
}

// logKeysLeftOut says how many keys the clusters of a kubeconfig stated and the connections do not hold. It says no more: no key, no address and no path.
func logKeysLeftOut(left int) {
	if left > 0 {
		connectionLogger().Debugw(context.Background(), "kubeconfig connection keys left out", "keys", left)
	}
}
