package resource

import (
	"slices"
	"sort"
	"strings"
	"sync"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	resourcev2 "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/client-go/kubernetes/scheme"
)

// The words a person types for a kind, and the groups kubectl puts it in, are what discovery says of the resource (`shortNames`, `categories`): `po` for Pods, `all`
// for the workloads. A search matches them as it matches the kind's name, and the SDK sends them only to a host that announced it reads them
// (resourcev2.FeatureSearchMetadata), so a host built before them still loads the plugin.
//
// What discovery says is the cluster's, and a cluster is not trusted: the author of a CRD chose its words. The SDK refuses a catalog whose words break its rules, so
// a word that does is left out here, and the type and the catalog stay (applyNativeSearchWords). The words are never folded or trimmed to fit: a word that is not
// already what the rules admit is the cluster's mistake and is not repaired into another word.

// nativeSearchWords is the most words of one list a type declares (action.MaxKeywords: short names, categories and keywords share the limit).
const nativeSearchWords = sdkaction.MaxKeywords

// nativeBuiltinResources is the resources the API server serves in process, as group and resource name pairs: every kind of the Kubernetes API that client-go builds
// against, under the resource name kube-apiserver gives it (the plural of the kind, or the kind itself for a kind that is its own plural: Endpoints), and the two kinds
// the aggregator and the CRD API serve that client-go's scheme does not have. A group alone is not enough: an aggregated API can advertise any resource under any group,
// so a resource of a built-in group that is not in this table is an extension.
var nativeBuiltinResources = sync.OnceValue(func() map[[2]string]struct{} {
	known := map[[2]string]struct{}{
		{"apiextensions.k8s.io", "customresourcedefinitions"}: {},
		{"apiregistration.k8s.io", "apiservices"}:             {},
	}
	for gvk := range scheme.Scheme.AllKnownTypes() {
		if gvk.Group == "extensions" { // removed from the API server in 1.22; the scheme keeps the types for old clients
			continue
		}
		plural, _ := meta.UnsafeGuessKindToResource(gvk)
		known[[2]string{gvk.Group, plural.Resource}] = struct{}{}
		known[[2]string{gvk.Group, strings.ToLower(gvk.Kind)}] = struct{}{}
	}
	return known
})

// nativeBuiltinResource reports whether the resource is one the API server serves in process.
func nativeBuiltinResource(binding nativeType) bool {
	_, builtin := nativeBuiltinResources()[[2]string{binding.GVR.Group, binding.GVR.Resource}]
	return builtin
}

// applyNativeSearchWords sets the short names and categories of each type from its API resource.
//
// A short name names one type: a word a type holds is not given to another, so a search for it finds one kind. The built-in resources (nativeBuiltinResources) come
// first, in the order of their types, then the extensions in the same order. A built-in kind's words are therefore the API server's and never depend on which extensions
// exist, or on the order discovery listed anything in. Where two built-in kinds say one word (the core Events and the Events of events.k8s.io both say `ev`) the one whose
// type sorts first keeps it: the core group, as kubectl resolves it.
//
// An extension never takes a word that names a built-in kind either: the kind, its singular and its plural, in lower case (`pod`, `pods`), are reserved against the
// short names of extensions, so an exact search for the name of a kind finds that kind.
func applyNativeSearchWords(types map[string]nativeType) {
	tokens := make([]string, 0, len(types))
	for token := range types {
		tokens = append(tokens, token)
	}
	sort.Strings(tokens)
	builtin := make([]string, 0, len(tokens))
	extensions := make([]string, 0, len(tokens))
	for _, token := range tokens {
		if nativeBuiltinResource(types[token]) {
			builtin = append(builtin, token)
		} else {
			extensions = append(extensions, token)
		}
	}
	held := map[string]struct{}{}
	for _, token := range builtin {
		binding := types[token]
		binding.Descriptor.ShortNames = nativeShortNames(binding.API.ShortNames, held)
		binding.Descriptor.Categories = nativeCategories(binding.API.Categories)
		types[token] = binding
	}
	for _, token := range builtin {
		api := types[token].API
		for _, name := range [...]string{api.Kind, api.Name, api.SingularName} {
			held[strings.ToLower(name)] = struct{}{}
		}
	}
	for _, token := range extensions {
		binding := types[token]
		binding.Descriptor.ShortNames = nativeShortNames(binding.API.ShortNames, held)
		binding.Descriptor.Categories = nativeCategories(binding.API.Categories)
		types[token] = binding
	}
}

// nativeShortNames keeps the first words of the list that the SDK admits as a short name (1 to 16 lower case ASCII letters or digits), that the type does not
// already hold and that no earlier type holds, at most nativeSearchWords. It records the words it keeps in held. It returns nil when it keeps none.
func nativeShortNames(listed []string, held map[string]struct{}) []string {
	var kept []string
	for _, word := range listed {
		if len(kept) == nativeSearchWords {
			break
		}
		if !nativeShortName(word) {
			continue
		}
		if _, taken := held[word]; taken {
			continue
		}
		held[word] = struct{}{}
		kept = append(kept, word)
	}
	return kept
}

// nativeShortName is the SDK's rule for a short name (resourcev2.MaxShortNameBytes; `^[a-z0-9]{1,16}$`), which the SDK states only as a check of a whole type.
func nativeShortName(word string) bool {
	if len(word) < 1 || len(word) > resourcev2.MaxShortNameBytes {
		return false
	}
	for i := range len(word) {
		if c := word[i]; (c < 'a' || c > 'z') && (c < '0' || c > '9') {
			return false
		}
	}
	return true
}

// nativeCategories keeps the first words of the list that the SDK admits as a keyword (one lower case word of 1 to 32 characters with no white space, control or
// formatting character), none twice, at most nativeSearchWords. It returns nil when it keeps none.
func nativeCategories(listed []string) []string {
	var kept []string
	for _, word := range listed {
		if len(kept) == nativeSearchWords {
			break
		}
		if sdkaction.ValidateKeywords([]string{word}) != nil || slices.Contains(kept, word) {
			continue
		}
		kept = append(kept, word)
	}
	return kept
}
