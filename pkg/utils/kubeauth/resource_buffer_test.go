package kubeauth

import (
	"bytes"
	"fmt"
	"io"
	"testing"
	"testing/iotest"
)

func BenchmarkFiniteDiscoveryBody(b *testing.B) {
	for _, size := range []int{1024, 32768, 131072} {
		data := bytes.Repeat([]byte("x"), size)
		for _, known := range []bool{false, true} {
			b.Run(fmt.Sprintf("%d/known=%t", size, known), func(b *testing.B) {
				length := int64(-1)
				if known {
					length = int64(size)
				}
				b.ReportAllocs()
				for b.Loop() {
					body, err := readFiniteBody(bytes.NewReader(data), length)
					if err != nil || len(body) != size {
						b.Fatal(err)
					}
				}
			})
		}
	}
}

func TestFiniteBodyLengthIsOnlyAHint(t *testing.T) {
	input := bytes.Repeat([]byte("api"), 4096)
	for _, hint := range []int64{-1, 0, 512, 1024, int64(len(input)), 128 << 10, 1 << 50} {
		got, err := readFiniteBody(bytes.NewReader(input), hint)
		if err != nil || !bytes.Equal(got, input) {
			t.Fatalf("length %d: %v, read %d", hint, err, len(got))
		}
	}
	if _, err := readFiniteBody(io.MultiReader(bytes.NewReader(input), iotest.ErrReader(io.ErrUnexpectedEOF)), int64(len(input))); err != io.ErrUnexpectedEOF {
		t.Fatalf("lost late error: %v", err)
	}
}
