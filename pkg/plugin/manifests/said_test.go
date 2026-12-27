package manifests

import "testing"

// A text that only stands in for the comparison is never shown.
func TestWhatIsShownIsWhatADocumentSays(t *testing.T) {
	pod := func(image string) map[string]any {
		return map[string]any{"spec": map[string]any{"containers": []any{
			map[string]any{"name": "x", "image": "same:1"}, map[string]any{"name": "a", "image": image},
		}}}
	}
	object := Object{APIVersion: "v1", Kind: "Pod", Name: "p"}
	compare := func(before, said, after string) []Field {
		left := 10
		out := NewFieldList(10, &left)
		Masker{}.Compare(&out, object, []Entry{{Object: object, Fields: pod(before), Said: pod(said)}}, []Entry{{Object: object, Fields: pod(after)}})
		return out.Fields
	}
	if got := compare("stands:in", "said:1", "other:1"); len(got) != 1 || got[0].From != "said:1" || got[0].To != "other:1" {
		t.Errorf("%+v", got)
	}
	if got := compare("other:1", "said:1", "other:1"); len(got) != 0 {
		t.Errorf("%+v", got)
	}
}
