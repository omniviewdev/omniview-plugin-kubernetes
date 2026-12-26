package helmsources

import (
	"bytes"
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"time"

	"github.com/gofrs/flock"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	yamlnode "go.yaml.in/yaml/v3"
	"helm.sh/helm/v3/pkg/repo"
	"sigs.k8s.io/yaml"

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

const (
	maxFile = 16 << 20
	// lockWait is how long Helm itself waits.
	lockWait = 30 * time.Second
	// tries is how often a change is made again on a file that somebody else wrote meanwhile.
	tries = 3
)

var (
	errChanged    = resource.NewError("CONFLICT", "Another program changed this file. Try again.")
	errUnreadable = resource.NewError("UNAVAILABLE", "Helm's repositories file cannot be read.")
	errShape      = resource.NewError("UNSUPPORTED", "Helm's repositories file is written in a way that cannot be changed safely. Change it with the Helm client.")
	errLocked     = resource.NewError("CONFLICT", "The Helm client is changing this file. Try again.")
)

// readFile answers nothing for a file that is not there.
func readFile(path string) ([]byte, error) {
	file, err := os.Open(path) //nolint:gosec // The Helm configuration of this person names it.
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, maxFile+1))
	if err == nil && len(data) > maxFile {
		err = errors.New("the file is too large")
	}
	return data, err
}

// lockOf is the lock that the Helm client takes for its repositories file.
func lockOf(path string) string {
	if extension := filepath.Ext(path); extension != "" && len(extension) < len(path) {
		return strings.TrimSuffix(path, extension) + ".lock"
	}
	return path + ".lock"
}

// rewrite puts what change makes of a file in its place, in one step. Not every command of the Helm client takes the
// lock, so the file is read once more before that, and the change is made again when it is another one. change must have
// no effect of its own.
func rewrite(ctx context.Context, path, lock string, change func([]byte) ([]byte, error)) error {
	// The folder can be a link too, so only what it leads to is replaced.
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return resource.NewError("UNAVAILABLE", "The folder of Helm's configuration cannot be written.")
	}
	if lock != "" {
		held := flock.New(lock)
		waiting, cancel := context.WithTimeout(ctx, lockWait)
		defer cancel()
		locked, err := held.TryLockContext(waiting, 100*time.Millisecond)
		if err != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil || !locked {
			return errLocked
		}
		defer func() { _ = held.Unlock() }()
	}
	path = followed(path)
	clearLeft(path, lock != "")
	for range tries {
		before, err := readFile(path)
		if err != nil {
			return errUnreadable
		}
		after, err := change(bytes.Clone(before))
		if err != nil {
			return err
		}
		if before != nil && bytes.Equal(before, after) {
			return nil
		}
		placed, err := place(path, before, after)
		if err != nil {
			return resource.NewError("UNAVAILABLE", "Helm's configuration cannot be written.")
		}
		if placed {
			return nil
		}
	}
	return errChanged
}

// followed is where a link leads, also when nothing is there yet.
func followed(path string) string {
	for range 40 { // As many as a system follows.
		if real, err := filepath.EvalSymlinks(path); err == nil {
			return real
		}
		to, err := os.Readlink(path)
		if err != nil {
			return path
		}
		if !filepath.IsAbs(to) {
			to = filepath.Join(filepath.Dir(path), to)
		}
		path = to
	}
	return path
}

// halfFile is what the system puts after the name of a new file.
var halfFile = regexp.MustCompile(`^\d+$`)

// leftAfter is the age at which no process still works on a half file.
const leftAfter = 5 * time.Minute

// clearLeft deletes the half files of a process that was killed, because logins are in them. Without the lock one can
// belong to a process at work.
func clearLeft(path string, locked bool) {
	folder, prefix := filepath.Dir(path), "."+filepath.Base(path)+"-"
	left, err := os.ReadDir(folder)
	if err != nil {
		return
	}
	for _, one := range left {
		if number, ok := strings.CutPrefix(one.Name(), prefix); !ok || !halfFile.MatchString(number) {
			continue
		}
		if info, err := one.Info(); err == nil && info.Mode().IsRegular() && (locked || time.Since(info.ModTime()) > leftAfter) {
			_ = os.Remove(filepath.Join(folder, one.Name()))
		}
	}
}

// beforePlacing is a moment in which a test writes the file.
var beforePlacing = func() {}

func place(path string, before, after []byte) (bool, error) {
	// It holds logins, so nobody else reads it. That is the mode that Helm gives it too.
	file, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+"-") // With the mode 0600.
	if err != nil {
		return false, err
	}
	defer func() { _ = os.Remove(file.Name()) }()
	_, err = file.Write(after)
	if err == nil {
		err = file.Sync()
	}
	if closed := file.Close(); err == nil {
		err = closed
	}
	if err != nil {
		return false, err
	}
	beforePlacing()
	now, err := readFile(path)
	if err != nil {
		return false, err
	}
	if !bytes.Equal(now, before) || (now == nil) != (before == nil) {
		return false, nil
	}
	if err := os.Rename(file.Name(), path); err != nil {
		return true, err
	}
	writeoutcome.Elsewhere()
	return true, nil
}

// readRepositories reads the file as the Helm client does.
func readRepositories(data []byte) (*repo.File, error) {
	file := new(repo.File)
	if err := yaml.Unmarshal(data, file); err != nil {
		return nil, errUnreadable // The error of the parser quotes the file.
	}
	kept := file.Repositories[:0]
	for _, entry := range file.Repositories {
		if entry != nil {
			kept = append(kept, entry)
		}
	}
	file.Repositories = kept
	return file, nil
}

// changeEntry replaces the entry of a name, or adds it for an empty name, or removes it for a nil entry. Comments, the
// order, and members that this version of Helm does not know stay. What comes out is read again as Helm reads it, and it
// is refused when anything else is different.
func changeEntry(data []byte, name string, next *repo.Entry) ([]byte, error) {
	file, err := readRepositories(data)
	if err != nil {
		return nil, err
	}
	want := make([]repo.Entry, 0, len(file.Repositories)+1)
	found := false
	for _, entry := range file.Repositories {
		switch {
		case entry.Name != name || name == "" || found:
			want = append(want, *entry)
			continue
		case next != nil:
			want = append(want, *next)
		}
		found = true
	}
	switch {
	case name == "" && next != nil:
		want = append(want, *next)
	case !found:
		return nil, resource.NewError("NOT_FOUND", "Helm has no repository of this name any more.")
	}
	if len(bytes.TrimSpace(data)) == 0 {
		if data, err = yaml.Marshal(repo.NewFile()); err != nil {
			return nil, err
		}
	}
	var document yamlnode.Node
	if err := yamlnode.Unmarshal(data, &document); err != nil || len(document.Content) != 1 || document.Content[0].Kind != yamlnode.MappingNode {
		return nil, errShape
	}
	list := member(document.Content[0], "repositories")
	if list == nil {
		list = &yamlnode.Node{Kind: yamlnode.SequenceNode}
		document.Content[0].Content = append(document.Content[0].Content, textNode("repositories"), list)
	}
	if list.Kind == yamlnode.ScalarNode && list.Tag == "!!null" {
		*list = yamlnode.Node{Kind: yamlnode.SequenceNode}
	}
	if list.Kind != yamlnode.SequenceNode {
		return nil, errShape
	}
	if name == "" {
		node := &yamlnode.Node{Kind: yamlnode.MappingNode}
		if err := setMembers(node, repo.Entry{}, *next, true); err != nil {
			return nil, err
		}
		list.Style = 0
		list.Content = append(list.Content, node)
	} else {
		at := -1
		for i, node := range list.Content {
			if node.Kind != yamlnode.MappingNode {
				continue
			}
			if value := member(node, "name"); value != nil && value.Value == name {
				at = i
				break
			}
		}
		if at < 0 {
			return nil, errShape
		}
		if next == nil {
			list.Content = append(list.Content[:at], list.Content[at+1:]...)
		} else if err := setMembers(list.Content[at], *file.Get(name), *next, false); err != nil {
			return nil, err
		}
	}
	var out bytes.Buffer
	encoder := yamlnode.NewEncoder(&out)
	encoder.SetIndent(2)
	encoder.CompactSeqIndent()
	if err := encoder.Encode(&document); err != nil || encoder.Close() != nil {
		return nil, errShape
	}
	again, err := readRepositories(out.Bytes())
	if err != nil || len(again.Repositories) != len(want) {
		return nil, errShape
	}
	for i, entry := range again.Repositories {
		if *entry != want[i] {
			return nil, errShape
		}
	}
	return out.Bytes(), nil
}

func textNode(text string) *yamlnode.Node {
	node := new(yamlnode.Node)
	node.SetString(text)
	return node
}

// member finds a member as Helm does, which does not look at the case.
func member(node *yamlnode.Node, name string) *yamlnode.Node {
	for i := 0; i+1 < len(node.Content); i += 2 {
		if strings.EqualFold(node.Content[i].Value, name) {
			return node.Content[i+1]
		}
	}
	return nil
}

// setMembers writes the members that differ, in the order that Helm has them, or all of them.
func setMembers(node *yamlnode.Node, before, after repo.Entry, all bool) error {
	first, second := reflect.ValueOf(before), reflect.ValueOf(after)
	for i := range first.NumField() {
		if !all && first.Field(i).Equal(second.Field(i)) {
			continue
		}
		name, value := first.Type().Field(i).Tag.Get("json"), new(yamlnode.Node)
		if err := value.Encode(second.Field(i).Interface()); err != nil {
			return errShape
		}
		if held := member(node, name); held != nil {
			value.HeadComment, value.LineComment, value.FootComment = held.HeadComment, held.LineComment, held.FootComment
			*held = *value
			continue
		}
		node.Content = append(node.Content, textNode(name), value)
	}
	return nil
}
