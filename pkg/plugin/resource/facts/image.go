package facts

import (
	"regexp"
	"strings"
	"sync"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

var (
	imagePathComponent = regexp.MustCompile(`^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$`)
	imageRegistry      = regexp.MustCompile(`^(?:(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?|\[[0-9a-f:]+\])(?::[0-9]+)?$`)
	imageTag           = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$`)
	imageDigest        = regexp.MustCompile(`^(?:sha256:[0-9a-f]{64}|sha384:[0-9a-f]{96}|sha512:[0-9a-f]{128})$`)
)

// Repository returns the normalized repository of a container image
// reference, without tag or digest, following OCI naming rather than display
// basenames: the registry defaults to docker.io, Docker Hub's index.docker.io
// and registry-1.docker.io become docker.io, and a Docker Hub path without a
// namespace gains library/. A private mirror keeps its own registry, so it never
// matches the upstream repository. It reports false for a reference that is not
// a valid image name.
func Repository(image string) (string, bool) {
	if len(image) > 512 {
		return "", false
	}
	name := image
	if at := strings.IndexByte(image, '@'); at != -1 {
		if !imageDigest.MatchString(image[at+1:]) {
			return "", false
		}
		name = image[:at]
	}
	if colon := strings.LastIndexByte(name, ':'); colon > strings.LastIndexByte(name, '/') {
		if !imageTag.MatchString(name[colon+1:]) {
			return "", false
		}
		name = name[:colon]
	}
	head, path := "", name
	if slash := strings.IndexByte(name, '/'); slash != -1 {
		head = strings.ToLower(name[:slash])
		if strings.ContainsAny(head, ".:") || head == "localhost" {
			path = name[slash+1:]
		} else {
			head = ""
		}
	}
	registry := head
	if registry == "" {
		registry = "docker.io"
	}
	if !imageRegistry.MatchString(registry) {
		return "", false
	}
	for component := range strings.SplitSeq(path, "/") {
		if !imagePathComponent.MatchString(component) {
			return "", false
		}
	}
	if registry == "index.docker.io" || registry == "registry-1.docker.io" {
		registry = "docker.io"
	}
	if registry == "docker.io" && !strings.Contains(path, "/") {
		path = "library/" + path
	}
	repository := registry + "/" + path
	if len(repository) > 255 {
		return "", false
	}
	return repository, true
}

// imageFacts is the shared, read-only derivation of one image reference:
// observations of every object that runs the image point at the same values.
type imageFacts struct {
	repository resource.FactValue            // String is nil when the reference is not a valid image name
	images     []string                      // [repository], the images of a single-container workload
	references []string                      // [repository:tag@digest], nil when longer than a fact holds
	part       map[string]resource.FactValue // the facts of a container part running the image
}

const maxCachedImages = 4096

// imageCache keeps image derivations by reference. A cluster runs few
// distinct images, so a status update of a running workload derives its
// images without parsing or allocating; the cache starts over when full.
var imageCache struct {
	sync.RWMutex
	byReference map[string]*imageFacts
}

func imageOf(reference string) *imageFacts {
	imageCache.RLock()
	cached := imageCache.byReference[reference]
	imageCache.RUnlock()
	if cached != nil {
		return cached
	}
	derived := &imageFacts{}
	if repository, ok := Repository(reference); ok {
		derived.repository = resource.StringFact(repository)
		derived.images = []string{repository}
		if full := repository + suffixOf(reference); len(full) <= resource.MaxFactTextBytes {
			derived.references = []string{full}
		}
		derived.part = map[string]resource.FactValue{Image: derived.repository}
	}
	imageCache.Lock()
	if imageCache.byReference == nil || len(imageCache.byReference) >= maxCachedImages {
		imageCache.byReference = make(map[string]*imageFacts, 64)
	}
	imageCache.byReference[reference] = derived
	imageCache.Unlock()
	return derived
}

// suffixOf returns the tag and digest of a reference Repository accepts, as written.
func suffixOf(reference string) string {
	name, _, _ := strings.Cut(reference, "@")
	if colon := strings.LastIndexByte(name, ':'); colon > strings.LastIndexByte(name, '/') {
		return reference[colon:]
	}
	return reference[len(name):]
}
