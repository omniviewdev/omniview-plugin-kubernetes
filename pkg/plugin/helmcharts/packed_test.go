package helmcharts

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"maps"
	"slices"
	"testing"

	"github.com/stretchr/testify/require"
)

// packed is the package of a chart with these files.
func packed(t *testing.T, name, version, lines string, files map[string]string) []byte {
	t.Helper()
	files["Chart.yaml"] = "apiVersion: v2\nname: " + name + "\nversion: " + version + "\n" + lines
	var out bytes.Buffer
	zipped := gzip.NewWriter(&out)
	archive := tar.NewWriter(zipped)
	for _, path := range slices.Sorted(maps.Keys(files)) {
		require.NoError(t, archive.WriteHeader(&tar.Header{Name: name + "/" + path, Mode: 0o600, Size: int64(len(files[path]))}))
		_, err := archive.Write([]byte(files[path]))
		require.NoError(t, err)
	}
	require.NoError(t, archive.Close())
	require.NoError(t, zipped.Close())
	return out.Bytes()
}
