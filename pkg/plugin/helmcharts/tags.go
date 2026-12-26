package helmcharts

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"strings"
	"time"

	"github.com/omniview/kubernetes/pkg/plugin/helm"
)

const (
	// tagsFor is how long a page that opens takes the last answer.
	tagsFor = time.Minute
	// maxKnown charts are kept, each with its newest maxTags versions.
	maxKnown = 64
	maxTags  = 500
)

// tags holds what registries listed. After a restart a chart of a registry has its versions, with their age, as one of a
// repository has the index that was fetched last. No address is in the file: a key is a hash of the registry and one of the
// chart.
type tags struct{ kept[listed] }

type listed struct {
	Versions []string  `json:"versions"`
	At       time.Time `json:"at"`
	partial  bool
}

func (l listed) at() time.Time { return l.At }

func newTags(open func() (*os.Root, error)) *tags {
	return &tags{kept[listed]{name: "helm-versions.json", most: maxKnown, open: open}}
}

func hashOf(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:16])
}

func tagKey(reference string) string {
	return hashOf(reference[:max(strings.LastIndexByte(reference, '/'), 0)]) + "/" + hashOf(reference)
}

func (t *tags) of(ctx context.Context, reference string) (listed, error) {
	if found, ok := t.find(tagKey(reference)); ok && time.Since(found.At).Abs() < tagsFor && len(found.Versions) < maxTags {
		return found, nil
	}
	versions, partial, err := helm.RegistryVersions(ctx, reference)
	if err != nil {
		return listed{}, err
	}
	found := listed{versions, time.Now(), partial}
	if !partial { // The rest may come with the next question.
		t.keep(reference, found)
	}
	return found, nil
}

func (t *tags) keep(reference string, found listed) {
	found.Versions = found.Versions[:min(len(found.Versions), maxTags)]
	t.change(func(known map[string]listed) { known[tagKey(reference)] = found })
}

// only forgets the versions of registries that are no source. A chart can also be opened from one that is none, so what was
// just listed stays for its page.
func (t *tags) only(registries []string) {
	there := make(map[string]bool, len(registries))
	for _, id := range registries {
		there[hashOf("oci://"+strings.TrimPrefix(id, registryPrefix))] = true
	}
	t.drop(func(key string, one listed) bool {
		of, _, _ := strings.Cut(key, "/")
		return !there[of] && time.Since(one.At) > tagsFor
	})
}

// held answers the versions that somebody listed of a chart, and when, or nil. Nobody is asked.
func (t *tags) held(reference string) ([]version, time.Time) {
	found, ok := t.find(tagKey(reference))
	if !ok || len(found.Versions) == 0 {
		return nil, time.Time{}
	}
	out := make([]version, len(found.Versions))
	for i, text := range found.Versions {
		out[i] = version{text: text}
	}
	return out, found.At
}
