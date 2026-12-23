package logs

import (
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// bodies serves a raw body for every request of a container, whatever its query.
func bodies(body string) func(http.ResponseWriter, *http.Request) {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, body)
	}
}

// countingReader reports the largest read it was asked for.
type countingReader struct {
	r       io.Reader
	largest int
	total   int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	if len(p) > c.largest {
		c.largest = len(p)
	}
	n, err := c.r.Read(p)
	c.total += int64(n)
	return n, err
}

func TestCountLinesHoldsNoLineInMemory(t *testing.T) {
	// A line of 1 GiB, then a few small ones: a counter that reads a line before it counts it would hold 1 GiB.
	const huge = int64(1) << 30
	body := io.MultiReader(
		io.LimitReader(xReader{}, huge),
		strings.NewReader("\nsecond\nthird\n"),
	)
	reader := &countingReader{r: body}

	got, err := countLines(reader)

	require.NoError(t, err)
	assert.EqualValues(t, 3, got.lines)
	assert.Greater(t, got.bytes, huge)
	assert.Equal(t, got.bytes, reader.total)
	assert.LessOrEqual(t, reader.largest, replayCountChunk, "every read is bounded by the chunk, whatever the line")
}

// xBlock is what xReader hands out, so that a reader of gigabytes costs a copy and not a loop.
var xBlock = []byte(strings.Repeat("x", 64<<10))

// xReader yields 'x' for ever.
type xReader struct{}

func (xReader) Read(p []byte) (int, error) {
	return copy(p, xBlock), nil
}
