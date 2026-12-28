package helmcharts

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// What strangers write into an index, a registry and a package.

// An index of 261 KiB that names one long text 2,000 times has 512 MiB when each is written out.
func TestAnIndexThatRepeatsOneTextIsNotRead(t *testing.T) {
	l := newLab(t)
	l.source("bad", "https://unused.invalid")
	text := "apiVersion: v1\nx: &a " + strings.Repeat("x", 256<<10) + "\nentries:\n  web:\n  - name: web\n    version: 1.0.0\n    keywords: [" + strings.Repeat("*a,", 1999) + "*a]\n"
	require.NoError(t, os.WriteFile(filepath.Join(l.dir, "bad-index.yaml"), []byte(text), 0o600))
	began := time.Now()
	found := l.must(searchAction, map[string]any{})
	require.NotContains(t, column(found["sources"], "state"), "ready")
	require.Less(t, time.Since(began), 20*time.Second)
}

// tarred writes files in the order given, so that names can come twice.
func tarred(t *testing.T, name, version string, files [][2]string) []byte {
	var out bytes.Buffer
	zipped := gzip.NewWriter(&out)
	archive := tar.NewWriter(zipped)
	for _, f := range append([][2]string{{"Chart.yaml", "apiVersion: v2\nname: " + name + "\nversion: " + version + "\n"}}, files...) {
		require.NoError(t, archive.WriteHeader(&tar.Header{Name: name + "/" + f[0], Mode: 0o600, Size: int64(len(f[1]))}))
		_, err := archive.Write([]byte(f[1]))
		require.NoError(t, err)
	}
	require.NoError(t, archive.Close())
	require.NoError(t, zipped.Close())
	return out.Bytes()
}

type shop struct {
	*lab
	files  map[string][]byte
	server *httptest.Server
}

func newShop(t *testing.T) *shop {
	s := &shop{lab: newLab(t), files: map[string][]byte{}}
	s.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if body, ok := s.files[r.URL.Path]; ok {
			_, _ = w.Write(body)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(s.server.Close)
	return s
}

func TestFilesWithOneNameAreAllShown(t *testing.T) {
	s := newShop(t)
	s.files["/web-1.0.0.tgz"] = tarred(t, "web", "1.0.0", [][2]string{{"templates/role.yaml", "one"}, {"templates/role\u200b.yaml", "two"}, {"templates/twice.yaml", "three"}, {"templates/twice.yaml", "four"}})
	s.source("lab", s.server.URL, meta("web", "1.0.0"))
	in := map[string]any{"source": "repo:lab", "name": "web", "version": "1.0.0"}
	texts := map[string]string{}
	for _, file := range s.must(readAction, in)["files"].([]any) {
		path := file.(map[string]any)["path"].(string)
		if strings.HasPrefix(path, "templates/") {
			texts[path], _ = s.must(fileAction, map[string]any{"source": "repo:lab", "name": "web", "version": "1.0.0", "path": path})["text"].(string)
		}
	}
	require.Equal(t, map[string]string{"templates/role.yaml": "one", `templates/role\u200b.yaml`: "two", "templates/twice.yaml": "three", "templates/twice.yaml (2)": "four"}, texts)
}

func TestAPackageMatchesOnlyTheIndexOfNow(t *testing.T) {
	s := newShop(t)
	first, second := tarred(t, "web", "1.0.0", [][2]string{{"README.md", "first"}}), tarred(t, "web", "1.0.0", [][2]string{{"README.md", "second"}})
	s.files["/web-1.0.0.tgz"] = first
	entry := meta("web", "1.0.0")
	entry.Digest = digestOf(first)
	s.source("lab", s.server.URL, entry)
	in := map[string]any{"source": "repo:lab", "name": "web", "version": "1.0.0"}
	s.must(readAction, in)

	s.files["/web-1.0.0.tgz"] = second
	entry = meta("web", "1.0.0")
	entry.Digest = digestOf(second)
	time.Sleep(20 * time.Millisecond)
	s.source("lab", s.server.URL, entry)
	trust := s.must(readAction, in)["trust"].(map[string]any)
	require.Equal(t, digestOf(second), trust["digest"])
	in["path"], in["digest"] = "README.md", digestOf(first)
	_, err := s.ask(fileAction, in)
	require.ErrorContains(t, err, "digest", "a page that shows the former package is not given a file of this one")
}

func TestAnotherRepositoryUnderOneNameHasItsOwnPackages(t *testing.T) {
	s, other := newShop(t), newShop(t)
	s.files["/web-1.0.0.tgz"], other.files["/web-1.0.0.tgz"] = tarred(t, "web", "1.0.0", [][2]string{{"README.md", "first"}}), tarred(t, "web", "1.0.0", [][2]string{{"README.md", "second"}})
	in := map[string]any{"source": "repo:lab", "name": "web", "version": "1.0.0", "path": "README.md"}
	t.Setenv("HELM_REPOSITORY_CONFIG", filepath.Join(s.dir, "repositories.yaml"))
	t.Setenv("HELM_REPOSITORY_CACHE", s.dir)
	s.source("lab", s.server.URL, meta("web", "1.0.0"))
	require.Equal(t, "first", s.must(fileAction, in)["text"])
	time.Sleep(20 * time.Millisecond)
	s.source("lab", other.server.URL, meta("web", "1.0.0"))
	require.Equal(t, "second", s.must(fileAction, in)["text"], "the name stands for another repository now")
}

func TestARegistryWithoutAnEndIsLeft(t *testing.T) {
	var asked atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Link", fmt.Sprintf(`</v2/x/web/tags/list?last=%d>; rel="next"`, asked.Add(1)))
		_ = json.NewEncoder(w).Encode(map[string]any{"tags": []string{}})
	}))
	defer server.Close()
	l := newLab(t)
	_, _ = l.ask(versionsAction, map[string]any{"source": "oci:" + strings.TrimPrefix(server.URL, "http://") + "/x", "name": "web"})
	require.Less(t, asked.Load(), int64(200))
}

func TestTheTagsBeforeAFailureAreKept(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("last") != "" {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Link", `</v2/x/web/tags/list?last=a>; rel="next"`)
		_, _ = w.Write([]byte(`{"tags":["1.0.0"]}`))
	}))
	defer server.Close()
	l := newLab(t)
	found := l.must(versionsAction, map[string]any{"source": "oci:" + strings.TrimPrefix(server.URL, "http://") + "/x", "name": "web"})
	require.Equal(t, "ready", found["state"])
	require.Equal(t, true, found["partial"])
	require.Len(t, found["versions"], 1)
}

func TestALongSchemaAndALoginInAChartAreCut(t *testing.T) {
	s := newShop(t)
	choices := strings.TrimSuffix(strings.Repeat(`"`+strings.Repeat("c", 190)+`",`, 50), ",")
	var fields []string
	for i := range 1000 {
		fields = append(fields, fmt.Sprintf(`"f%d":{"$ref":"#/definitions/e"}`, i))
	}
	schema := `{"definitions":{"e":{"type":"string","enum":[` + choices + `]}},"properties":{` + strings.Join(fields, ",") + `}}`
	s.files["/web-1.0.0.tgz"] = packed(t, "web", "1.0.0", "dependencies:\n- {name: a, version: 1.x, repository: \"https://me:pa/ss@charts.test/x\"}\n- {name: b, version: 1.x, repository: \"https://charts.test/x@y\"}\n", map[string]string{"values.schema.json": schema})
	s.source("lab", s.server.URL, meta("web", "1.0.0"))
	read := s.must(readAction, map[string]any{"source": "repo:lab", "name": "web", "version": "1.0.0"})
	require.Equal(t, []string{"https://charts.test/x", "https://charts.test/x@y"}, column(read["dependencies"], "repository"))
	body, err := json.Marshal(read["fields"])
	require.NoError(t, err)
	require.Less(t, len(body), 3<<20)
	require.NotZero(t, read["more"].(map[string]any)["fields"])
}

func TestAnIndexThatIsBeingReadHoldsUpNoOther(t *testing.T) {
	l := newLab(t)
	l.source("small", "https://unused.invalid", meta("web", "1.0.0"))
	require.Equal(t, int64(1), l.must(searchAction, map[string]any{})["total"])
	l.source("slow", "https://unused.invalid", meta("db", "1.0.0"))

	// Nobody can read until this test lets them.
	for range cap(smallReads) {
		smallReads <- struct{}{}
	}
	former := patience
	patience = time.Millisecond
	t.Cleanup(func() { patience = former })
	found := l.must(searchAction, map[string]any{})
	require.Equal(t, []string{"repo:small ready", "repo:slow reading"}, column(found["sources"], "id", "state"))
	require.Equal(t, int64(1), found["total"])

	patience = time.Minute
	for range cap(smallReads) {
		<-smallReads
	}
	again := l.must(searchAction, map[string]any{})
	require.Equal(t, int64(2), again["total"])
	require.NotEqual(t, found["snapshot"], again["snapshot"])

	// What was read stays in sight while a newer one is on its way.
	for range cap(smallReads) {
		smallReads <- struct{}{}
	}
	patience = time.Millisecond
	time.Sleep(20 * time.Millisecond) // The time of the file is its mark.
	l.source("slow", "https://unused.invalid", meta("db", "1.0.0"), meta("db", "2.0.0"))
	found = l.must(searchAction, map[string]any{"query": "db"})
	require.Equal(t, []string{"db 1.0.0"}, column(found["charts"], "name", "version"))
	for range cap(smallReads) {
		<-smallReads
	}
	patience = time.Minute
	require.Equal(t, []string{"db 2.0.0"}, column(l.must(searchAction, map[string]any{"query": "db"})["charts"], "name", "version"))
}
