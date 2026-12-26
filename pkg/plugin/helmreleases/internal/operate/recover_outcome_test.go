package operate

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"testing/synctest"

	"helm.sh/helm/v4/pkg/release/common"
	v1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// A recovery whose write failed says that its outcome is not known, unless the cluster refused it.
func TestARecoveryWhoseWriteFailedSaysWhetherItMayHaveBeenMade(t *testing.T) {
	for status, unknown := range map[int]bool{http.StatusInternalServerError: true, http.StatusForbidden: false} {
		l := newLab(t)
		l.record(3, common.StatusPendingRollback, first)
		plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
		if err != nil {
			t.Fatal(err)
		}
		l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
			if c.String() != "update secrets "+keyOf("web", 3) {
				return false
			}
			w.WriteHeader(status)
			return true
		}
		_, err = l.Recover(t.Context(), l.api, shop, input(t, plan))
		var marked interface{ ActionOutcomeUnknown() bool }
		if err == nil || (errors.As(err, &marked) && marked.ActionOutcomeUnknown()) != unknown {
			t.Errorf("%d: err = %v, want unknown %v", status, err, unknown)
		}
	}
}

// A write whose answer was lost, and whose next try meets a conflict of that very write, is not told as nothing changed.
func TestARecoveryDoesNotSayNothingChangedAfterItsOwnUnansweredWrite(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		l := newLab(t)
		l.record(3, common.StatusPendingRollback, first)
		plan, err := l.PlanRecovery(t.Context(), l.api, shop, "")
		if err != nil {
			t.Fatal(err)
		}
		writes := 0
		l.on = func(w http.ResponseWriter, _ *http.Request, c call) bool {
			switch {
			case c.String() == "update secrets "+keyOf("web", 3):
				writes++
				if writes == 1 {
					w.WriteHeader(http.StatusInternalServerError)
				} else {
					w.WriteHeader(http.StatusConflict)
				}
				return true
			case c.String() == "get secrets "+keyOf("web", 3) && writes > 0:
				w.WriteHeader(http.StatusInternalServerError)
				return true
			}
			return false
		}
		_, err = l.Recover(t.Context(), l.api, shop, input(t, plan))
		var marked interface{ ActionOutcomeUnknown() bool }
		if !errors.As(err, &marked) || !marked.ActionOutcomeUnknown() || writes < 2 {
			t.Errorf("after %d writes: err = %v, want an unknown outcome", writes, err)
		}
	})
}

// brokenRecords answers a write with no answer first and a refusal after, and no read at all.
type brokenRecords struct{ writes int }

func (b *brokenRecords) answer() error {
	if b.writes++; b.writes == 1 {
		return apierrors.NewInternalError(errors.New("etcd"))
	}
	return apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "r", errors.New("no"))
}

func (b *brokenRecords) Create(context.Context, *v1.Secret, metav1.CreateOptions) (*v1.Secret, error) {
	return nil, b.answer()
}

func (b *brokenRecords) Update(context.Context, *v1.Secret, metav1.UpdateOptions) (*v1.Secret, error) {
	return nil, b.answer()
}

func (*brokenRecords) Get(context.Context, string, metav1.GetOptions) (*v1.Secret, error) {
	return nil, apierrors.NewServiceUnavailable("away")
}

// Once a try ended without an answer, the refusal of a later one says nothing of whether the record was written.
func TestARefusalAfterAnUnansweredWriteIsNotToldAsNothingWritten(t *testing.T) {
	for name, write := range map[string]func(context.Context, *revisions, recordAPI[*v1.Secret], *v1.Secret) error{
		"create": func(ctx context.Context, r *revisions, api recordAPI[*v1.Secret], o *v1.Secret) error {
			_, err := createRecord(ctx, r, api, o, secretBody)
			return err
		},
		"update": func(ctx context.Context, r *revisions, api recordAPI[*v1.Secret], o *v1.Secret) error {
			_, err := updateRecord(ctx, r, api, o, secretBody)
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				r := &revisions{seen: map[string]string{}, patient: true, ends: t.Context()}
				api := &brokenRecords{}
				err := write(t.Context(), r, api, &v1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "r"}})
				if api.writes < 2 || !errors.Is(err, errUnsure) || apierrors.IsForbidden(err) {
					t.Errorf("after %d writes: err = %v, want nobody to know", api.writes, err)
				}
			})
		})
	}
}

// lostThen answers a write with no answer first, and what follows says of the record what it says.
type lostThen struct {
	writes int
	later  error
	held   *v1.Secret
	read   error
}

func (l *lostThen) answer() error {
	if l.writes++; l.writes == 1 {
		return apierrors.NewInternalError(errors.New("etcd"))
	}
	return l.later
}

func (l *lostThen) Create(context.Context, *v1.Secret, metav1.CreateOptions) (*v1.Secret, error) {
	return nil, l.answer()
}

func (l *lostThen) Update(context.Context, *v1.Secret, metav1.UpdateOptions) (*v1.Secret, error) {
	return nil, l.answer()
}

func (l *lostThen) Get(context.Context, string, metav1.GetOptions) (*v1.Secret, error) {
	return l.held, l.read
}

// Another body under the name, or an update given up, does not say that the lost write was not made.
func TestWhatFollowsAnUnansweredWriteDoesNotSayNothingWritten(t *testing.T) {
	other := &v1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "r"}, Data: map[string][]byte{"release": []byte("other")}}
	t.Run("another body under the name", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			r := &revisions{seen: map[string]string{}, patient: true, ends: t.Context()}
			api := &lostThen{held: other}
			_, err := createRecord(t.Context(), r, api, &v1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "r"}}, secretBody)
			if !errors.Is(err, errUnsure) || !errors.Is(err, errOtherRecord) || apierrors.IsAlreadyExists(err) {
				t.Errorf("err = %v, want nobody to know, of a record that was read", err)
			}
		})
	})
	t.Run("an update given up on a rate limit", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			r := &revisions{seen: map[string]string{}, patient: true, ends: t.Context()}
			// The record is read as the one that was seen: it is ours and this write is not there.
			api := &lostThen{later: apierrors.NewTooManyRequests("slow down", 1), held: &v1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "r"}}}
			_, err := updateRecord(t.Context(), r, api, &v1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "r"}, Data: map[string][]byte{"release": []byte("new")}}, secretBody)
			if api.writes < 2 || !errors.Is(err, errUnsure) || apierrors.IsTooManyRequests(err) {
				t.Errorf("after %d writes: err = %v, want nobody to know", api.writes, err)
			}
		})
	})
}
