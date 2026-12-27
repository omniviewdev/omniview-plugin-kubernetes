package resourcers

import (
	"context"
	"fmt"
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
// Nothing where no Pod is to be replaced. Where the sets cannot be read, or none is found, it is not known that none will be.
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
	if len(owned) == 0 {
		return mayStartRollout
	}
	if deployment.Spec.Replicas != nil && *deployment.Spec.Replicas == 0 {
		return ""
	}
	if len(running) == 0 {
		running = []*appsv1.ReplicaSet{newestSet(owned)}
	}
	var replaced []*appsv1.ReplicaSet
	verb := "Starts a rollout"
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

// withImages names the images that change, container by container, as many as a warning holds. Any other change of the template is the rollout alone.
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
			if image, had := before[container.Name]; had && image != container.Image {
				was, is := shortImages(image, container.Image)
				changed = append(changed, fmt.Sprintf("image %s %s → %s", container.Name, was, is))
			}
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
			return fmt.Sprintf("%s and %d more", said, len(changed)-i)
		}
		said = next
	}
	return said
}

// shortImages are the two images by their versions alone where only the version differs, and whole otherwise.
func shortImages(from, to string) (string, string) {
	parts := func(image string) (name, version string) {
		if name, digest, found := strings.Cut(image, "@"); found {
			if algorithm, hex, ok := strings.Cut(digest, ":"); ok && len(hex) > 12 {
				digest = algorithm + ":" + hex[:12]
			}
			return name, digest
		}
		// A colon before the last slash is a registry's port.
		if at := strings.LastIndexByte(image, ':'); at > strings.LastIndexByte(image, '/') {
			return image[:at], image[at+1:]
		}
		return image, "latest"
	}
	fromName, fromVersion := parts(from)
	toName, toVersion := parts(to)
	if fromName == toName {
		return fromVersion, toVersion
	}
	return from, to
}
