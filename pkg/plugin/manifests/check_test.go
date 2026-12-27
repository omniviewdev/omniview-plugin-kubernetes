package manifests

import (
	"context"
	"errors"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/cluster"
)

// lists is a cluster that answers a list as a test says.
type lists struct {
	cluster.Connection
	list func(ctx context.Context, resource string) error
}

func (l lists) Resolve(_ context.Context, _, kind string) (cluster.Served, error) {
	return cluster.Served{Kind: cluster.Kind{Group: "apps", Resource: map[string]string{"Deployment": "deployments", "StatefulSet": "statefulsets"}[kind]}, Namespaced: true}, nil
}
func (l lists) Changed() <-chan struct{} { return nil }
func (l lists) Join(context.Context, cluster.Query, func(cluster.Event) error) error {
	return cluster.ErrNotShared
}
func (l lists) List(ctx context.Context, q cluster.Query, _ func(*unstructured.Unstructured) error) error {
	return l.list(ctx, q.Resource)
}

func checkOf(t *testing.T, list func(context.Context, string) error) (map[Key]map[string]any, []string, error) {
	t.Helper()
	planned := func(kind string) Planned {
		return Planned{Object: Object{APIVersion: "apps/v1", Kind: kind, Name: "web"}}
	}
	set := Set{Key: Key{"shop", "app"}, Namespace: "shop", Of: "release", Objects: []Planned{planned("Deployment"), planned("StatefulSet")}}
	return check(t.Context(), lists{list: list}, true, []Set{set}, 50*time.Millisecond)
}

func TestACheckOfAClusterThatHangsFails(t *testing.T) {
	health, _, err := checkOf(t, func(ctx context.Context, _ string) error { <-ctx.Done(); return ctx.Err() })
	if !errors.Is(err, ErrSilent) {
		t.Errorf("%v %v", health, err)
	}
}

func TestACheckNamesWhatGaveNoAnswer(t *testing.T) {
	health, silent, err := checkOf(t, func(ctx context.Context, resource string) error {
		if resource == "statefulsets" {
			<-ctx.Done()
			return ctx.Err()
		}
		return nil
	})
	if err != nil || !slices.Equal(silent, []string{"statefulsets.apps"}) || health[Key{"shop", "app"}] == nil {
		t.Errorf("%v %v %v", health, silent, err)
	}
}

func TestACheckTriesOnceMoreAfterARefusedLogin(t *testing.T) {
	var asked atomic.Int32
	_, silent, err := check(t.Context(), lists{list: func(context.Context, string) error {
		if asked.Add(1) == 1 {
			return apierrors.NewUnauthorized("private")
		}
		return nil
	}}, true, []Set{{Key: Key{"shop", "app"}, Namespace: "shop", Objects: []Planned{{Object: Object{APIVersion: "apps/v1", Kind: "Deployment", Name: "web"}}}}}, time.Minute)
	if err != nil || len(silent) != 0 || asked.Load() != 2 {
		t.Errorf("%v %v after %d", silent, err, asked.Load())
	}
}
