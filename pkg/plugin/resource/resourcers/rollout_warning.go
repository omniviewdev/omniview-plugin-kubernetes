package resourcers

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	sdkaction "github.com/omniviewdev/plugin-sdk/pkg/action"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// What a paused Deployment holds back. Its template may be changed while it is paused, and nothing is rolled out until it is resumed: the patch of a resume or of a restart says none of that, so its dry run does.

const (
	restartHeldBack = "Paused: nothing restarts until the rollout is resumed"
	startsRollout   = "Starts a rollout"
	mayStartRollout = "May start a rollout"
)

// rolloutWarnings are what a dry run of the action says beyond its patch.
func rolloutWarnings(ctx context.Context, client kubernetes.Interface, action string, deployment *appsv1.Deployment) []string {
	if !deployment.Spec.Paused {
		return nil
	}
	switch action {
	case "rollout-restart":
		return []string{restartHeldBack}
	case "resume":
		if warning := resumeStarts(ctx, client, deployment); warning != "" {
			return []string{warning}
		}
	}
	return nil
}

// resumeStarts says what a resume rolls out, from the ReplicaSets that run Pods now. Their revisions alone do not say it: a template that is put back to an earlier one while paused gets that set the newest revision, with no Pod.
// Nothing where no Pod is wanted or none is to be replaced. Where the sets cannot be read, it is not known that none will be. A Deployment with no set of its own makes its first.
func resumeStarts(ctx context.Context, client kubernetes.Interface, deployment *appsv1.Deployment) string {
	selector, err := metav1.LabelSelectorAsSelector(deployment.Spec.Selector)
	if err != nil {
		return mayStartRollout
	}
	list, err := client.AppsV1().ReplicaSets(deployment.Namespace).List(ctx, metav1.ListOptions{LabelSelector: selector.String()})
	if err != nil {
		return mayStartRollout
	}
	var owned, running []*appsv1.ReplicaSet
	for i := range list.Items {
		set := &list.Items[i]
		if !metav1.IsControlledBy(set, deployment) {
			continue
		}
		owned = append(owned, set)
		if set.Spec.Replicas == nil || *set.Spec.Replicas > 0 {
			running = append(running, set)
		}
	}
	if deployment.Spec.Replicas != nil && *deployment.Spec.Replicas == 0 {
		return ""
	}
	if len(owned) == 0 {
		return startsRollout
	}
	if len(running) == 0 {
		running = []*appsv1.ReplicaSet{newestSet(owned)}
	}
	var replaced []*appsv1.ReplicaSet
	verb := startsRollout
	for _, set := range running {
		if sameTemplate(&set.Spec.Template, &deployment.Spec.Template) {
			// Some Pods are of the template already: the rollout was paused part way through.
			verb = "Continues a rollout"
		} else {
			replaced = append(replaced, set)
		}
	}
	if len(replaced) == 0 {
		return ""
	}
	return withImages(verb, &newestSet(replaced).Spec.Template, &deployment.Spec.Template)
}

func newestSet(sets []*appsv1.ReplicaSet) *appsv1.ReplicaSet {
	revision := func(set *appsv1.ReplicaSet) int {
		number, _ := strconv.Atoi(set.Annotations["deployment.kubernetes.io/revision"])
		return number
	}
	newest := sets[0]
	for _, set := range sets[1:] {
		if revision(set) > revision(newest) {
			newest = set
		}
	}
	return newest
}

// sameTemplate compares two templates as the cluster does: apart from the hash that names a ReplicaSet's.
func sameTemplate(a, b *corev1.PodTemplateSpec) bool {
	left, right := a.DeepCopy(), b.DeepCopy()
	delete(left.Labels, appsv1.DefaultDeploymentUniqueLabelKey)
	delete(right.Labels, appsv1.DefaultDeploymentUniqueLabelKey)
	return equality.Semantic.DeepEqual(left, right)
}

// plainImage is an image as image references are written. The cluster takes almost any words for one, and a warning is read by a person and by agents as what Omniview says: other words are not repeated.
var plainImage = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/@-]*$`)

// withImages names the images that change, container by container, as many as a warning holds. Any other change of the template is the rollout alone, and so is a change of which one cannot be named.
func withImages(verb string, from, to *corev1.PodTemplateSpec) string {
	before := map[string]string{}
	for _, containers := range [][]corev1.Container{from.Spec.InitContainers, from.Spec.Containers} {
		for _, container := range containers {
			before[container.Name] = container.Image
		}
	}
	var changed []string
	for _, containers := range [][]corev1.Container{to.Spec.InitContainers, to.Spec.Containers} {
		for _, container := range containers {
			image, had := before[container.Name]
			if !had || image == container.Image {
				continue
			}
			if !plainImage.MatchString(image) || !plainImage.MatchString(container.Image) {
				return verb
			}
			was, is := shortImages(image, container.Image)
			// Two spellings of one version (`app` and `app:latest`) read as no change.
			if was == is {
				return verb
			}
			changed = append(changed, fmt.Sprintf("image %s %s → %s", container.Name, was, is))
		}
	}
	said := verb
	for i, change := range changed {
		next := said + ", " + change
		if i == 0 {
			next = said + ": " + change
		}
		// Room is kept for the count of those left out.
		if len(next) > sdkaction.MaxPreviewTextBytes-len(" and 999 more") {
			if i == 0 {
				return verb
			}
			return fmt.Sprintf("%s and %d more", said, len(changed)-i)
		}
		said = next
	}
	return said
}

// imageParts are the repository of an image, its tag and its digest cut short; either of the last two may be empty.
func imageParts(image string) (name, tag, digest string) {
	name, digest, _ = strings.Cut(image, "@")
	if algorithm, hex, ok := strings.Cut(digest, ":"); ok && len(hex) > 12 {
		digest = algorithm + ":" + hex[:12]
	}
	// A colon before the last slash is a registry's port.
	if at := strings.LastIndexByte(name, ':'); at > strings.LastIndexByte(name, '/') {
		name, tag = name[:at], name[at+1:]
	}
	return name, tag, digest
}

// shortImages are the two images by their versions alone where only the version differs, and by name and version otherwise. Two tags that differ say it without their digests.
func shortImages(from, to string) (string, string) {
	fromName, fromTag, fromDigest := imageParts(from)
	toName, toTag, toDigest := imageParts(to)
	if fromTag != "" && toTag != "" && fromTag != toTag {
		fromDigest, toDigest = "", ""
	}
	version := func(tag, digest string) string {
		switch {
		case tag != "" && digest != "":
			return tag + "@" + digest
		case tag != "" || digest != "":
			return tag + digest
		}
		return "latest"
	}
	was, is := version(fromTag, fromDigest), version(toTag, toDigest)
	if fromName == toName {
		return was, is
	}
	named := func(name, tag, digest string) string {
		if tag != "" {
			name += ":" + tag
		}
		if digest != "" {
			name += "@" + digest
		}
		return name
	}
	return named(fromName, fromTag, fromDigest), named(toName, toTag, toDigest)
}
