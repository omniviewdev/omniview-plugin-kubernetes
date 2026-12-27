package helmsources

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sync"
	"time"

	"helm.sh/helm/v3/pkg/cli"
	"oras.land/oras-go/v2/registry/remote/auth"
	"oras.land/oras-go/v2/registry/remote/credentials"

	"github.com/omniview/kubernetes/pkg/plugin/manifests/writeoutcome"
	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
)

// helperTime is long, because the program can ask the person to open a keychain.
const helperTime = time.Minute

const (
	noLogin      = "none"
	storedLogin  = "stored"
	helperLogin  = "helper"
	refusedLogin = "refused"
	unknownLogin = "unknown"
)

var (
	errHelper    = errors.New("the credential helper failed")
	errUntouched = errors.New("the credential helper failed and changed nothing")
	errRegistry  = resource.NewError("UNAVAILABLE", "Helm's logins for registries cannot be read.")
)

// loginFile is what Omniview understands of a file of logins, which Helm has in the format of Docker.
type loginFile struct {
	Auths   map[string]json.RawMessage `json:"auths"`
	Store   string                     `json:"credsStore"`
	Helpers map[string]string          `json:"credHelpers"`
}

func readLogins(path string) (loginFile, error) {
	var out loginFile
	data, err := readFile(path)
	if err != nil {
		return out, errRegistry
	}
	if len(bytes.TrimSpace(data)) == 0 {
		return out, nil
	}
	if json.Unmarshal(data, &out) != nil { // Its error can quote the file.
		return out, errRegistry
	}
	return out, nil
}

func (f loginFile) configured() bool {
	return f.Store != "" || len(f.Helpers) != 0 || len(f.Auths) != 0
}

func (f loginFile) helper(server string) string {
	if name := f.Helpers[server]; name != "" {
		return name
	}
	return f.Store
}

// has says that the file itself holds a login. Docker leaves an empty entry for one that a helper has.
func (f loginFile) has(server string) bool { return f.secret(server) != "" }

// secret is what the file holds of the login of a server.
func (f loginFile) secret(server string) string {
	for name, held := range f.Auths {
		if name != server && hostOf(name) != server {
			continue
		}
		var entry struct{ Auth, IdentityToken, RegistryToken, Username, Password string }
		if json.Unmarshal(held, &entry) == nil {
			if all := entry.Auth + entry.IdentityToken + entry.RegistryToken + entry.Password; all != "" {
				return all
			}
		}
	}
	return ""
}

// ownLogin recognizes a login that Omniview put into Helm's file, without holding it. One that somebody else wrote over
// it is another one.
type ownLogin struct {
	Salt string `json:"salt"`
	Sum  string `json:"sum"`
}

func markOf(secret, salt string) ownLogin {
	mac := hmac.New(sha256.New, []byte(salt))
	_, _ = mac.Write([]byte(secret))
	return ownLogin{salt, hex.EncodeToString(mac.Sum(nil))}
}

func (o ownLogin) is(secret string) bool {
	return secret != "" && o.Salt != "" && hmac.Equal([]byte(markOf(secret, o.Salt).Sum), []byte(o.Sum))
}

// hostOf takes the address apart that old files have as a name.
func hostOf(name string) string {
	if parsed, wrong := readAddress(name); wrong == "" {
		return parsed.host
	}
	return name
}

func dockerFile() string {
	folder := os.Getenv("DOCKER_CONFIG")
	if folder == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return ""
		}
		folder = filepath.Join(home, ".docker")
	}
	return filepath.Join(folder, "config.json")
}

// serverOf is the name under which the login of a registry is kept.
func serverOf(host string) string { return credentials.ServerAddressFromRegistry(host) }

// ownHelper is the helper that Helm takes for its first login, when there is one on this machine.
func ownHelper() string {
	names := map[string][]string{"darwin": {"osxkeychain"}, "windows": {"wincred"}, "linux": {"secretservice"}}[runtime.GOOS]
	if runtime.GOOS == "linux" {
		if _, err := exec.LookPath("pass"); err == nil {
			names = []string{"pass"}
		}
	}
	for _, name := range names {
		if _, err := exec.LookPath("docker-credential-" + name); err == nil {
			return name
		}
	}
	return ""
}

// login is what is known of the login of a source without asking anybody for it.
type login struct {
	state, place, helper string
	plain                bool
	// docker says that Docker has the same login, or that nobody can tell.
	docker bool
	// next is where a new login goes: the name of a helper, or nothing for a file.
	next string
}

// loginFiles are the two files that Helm looks into.
type loginFiles struct {
	helm, docker       loginFile
	helmErr, dockerErr error
	own                string
	// one says that Helm and Docker have the same file.
	one bool
}

func sameFile(a, b string) bool {
	first, err := os.Stat(a)
	if err != nil {
		return false
	}
	second, err := os.Stat(b)
	return err == nil && os.SameFile(first, second)
}

func openLogins() loginFiles {
	var out loginFiles
	out.helm, out.helmErr = readLogins(cli.New().RegistryConfig)
	out.docker, out.dockerErr = readLogins(dockerFile())
	out.one = sameFile(cli.New().RegistryConfig, dockerFile())
	if !out.helm.configured() {
		out.own = ownHelper()
	}
	return out
}

func (f loginFiles) of(host string) login {
	server := serverOf(host)
	out := login{state: noLogin, next: f.helm.helper(server)}
	if out.next == "" {
		out.next = f.own
	}
	for _, file := range []struct {
		place string
		loginFile
		err error
	}{{"helm", f.helm, f.helmErr}, {"docker", f.docker, f.dockerErr}} {
		if file.err != nil {
			out.state = unknownLogin
			return out
		}
		if helper := file.helper(server); helper != "" {
			if out.state == noLogin {
				out.state, out.place, out.helper = helperLogin, file.place, helper
				out.docker = f.dockerErr != nil || f.docker.helper(server) == helper
			}
			continue // The helper may have none. Then the next file is asked.
		}
		if file.has(server) {
			// The helper of the first file can have one that comes before it. Both are told as stored in plain text.
			out.state, out.place, out.helper, out.plain, out.docker = storedLogin, file.place, "", true, f.one
			return out
		}
	}
	return out
}

// loginFor gets the login of a registry as Helm does, and nothing when there is none.
func loginFor(ctx context.Context, host string) (auth.Credential, error) {
	ctx, cancel := context.WithTimeout(ctx, helperTime)
	defer cancel()
	options := credentials.StoreOptions{DetectDefaultNativeStore: true}
	for _, path := range []string{cli.New().RegistryConfig, dockerFile()} {
		store, err := credentials.NewStore(path, options)
		if err != nil {
			return auth.EmptyCredential, errRegistry
		}
		found, err := store.Get(ctx, serverOf(host))
		if ctx.Err() != nil {
			return auth.EmptyCredential, ctx.Err()
		}
		if err != nil {
			return auth.EmptyCredential, errHelper // Its text is what a program wrote. It can hold anything.
		}
		if found != auth.EmptyCredential {
			return found, nil
		}
	}
	return auth.EmptyCredential, nil
}

var goodHelper = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

func viaHelper(ctx context.Context, name string, call func(context.Context, credentials.Store) error) error {
	if !goodHelper.MatchString(name) {
		return resource.NewError("UNSUPPORTED", "The name of the credential helper is not valid.")
	}
	ctx, cancel := context.WithTimeout(ctx, helperTime)
	defer cancel()
	if err := call(ctx, credentials.NewNativeStore(name)); err != nil {
		if ctx.Err() != nil {
			return resource.NewError("TIMEOUT", "The credential helper did not answer in time.")
		}
		refused := resource.NewError("UNAVAILABLE", "The credential helper refused. Open your keychain and try again.")
		if errors.Is(err, errUntouched) {
			return resource.WriteRefused(refused)
		}
		return refused
	}
	return nil
}

// loginMu holds the changes of this process apart. Helm has no lock for this file.
var loginMu sync.Mutex

// changeLogins changes two members of Helm's file and keeps every other one as it is written.
func changeLogins(ctx context.Context, change func(members, auths map[string]json.RawMessage)) error {
	loginMu.Lock()
	defer loginMu.Unlock()
	return rewrite(ctx, cli.New().RegistryConfig, "", func(data []byte) ([]byte, error) {
		members, auths := map[string]json.RawMessage{}, map[string]json.RawMessage{}
		if len(bytes.TrimSpace(data)) != 0 && json.Unmarshal(data, &members) != nil || members == nil {
			return nil, errRegistry
		}
		if held, ok := members["auths"]; ok && json.Unmarshal(held, &auths) != nil {
			return nil, errRegistry
		}
		if auths == nil {
			auths = map[string]json.RawMessage{}
		}
		change(members, auths)
		held, err := json.Marshal(auths)
		if err != nil {
			return nil, errRegistry
		}
		members["auths"] = held
		return json.MarshalIndent(members, "", "\t")
	})
}

func basic(username, password string) string {
	return base64.StdEncoding.EncodeToString([]byte(username + ":" + password))
}

// dropOwnLogin deletes the login of a registry from Helm's file when it is still the one that Omniview put there. That
// of a helper always stays.
func dropOwnLogin(ctx context.Context, host string, mark ownLogin) (gone bool, _ error) {
	server := serverOf(host)
	file, err := readLogins(cli.New().RegistryConfig)
	if err != nil || file.helper(server) != "" || !mark.is(file.secret(server)) {
		return false, err
	}
	err = changeLogins(ctx, func(_, auths map[string]json.RawMessage) {
		gone = mark.is(loginFile{Auths: auths}.secret(server)) // Another program can have written it since.
		if gone {
			delete(auths, server)
		}
	})
	return gone && err == nil, err
}

// listed are the names that a helper has for a server. The helper is not asked for the password: that
// of macOS then asks the person, when another program stored it.
func listed(ctx context.Context, helper, server string) ([]string, error) {
	said, err := exec.CommandContext(ctx, "docker-credential-"+helper, "list").Output() //nolint:gosec // viaHelper looked at the name.
	if text := bytes.TrimSpace(said); err != nil && len(text) != 0 {
		return nil, errors.New(string(text))
	} else if err != nil {
		return nil, err
	}
	var users map[string]string
	if json.Unmarshal(said, &users) != nil {
		return nil, errHelper
	}
	var out []string
	for name, user := range users {
		if hostOf(name) == hostOf(server) {
			out = append(out, name+" "+user)
		}
	}
	slices.Sort(out)
	return out, nil
}

// changing has a helper write. One that fails can have written, or deleted what was there: that of macOS deletes first. It
// has not when it lists the same as before, or refuses to list with the same words, as a locked one does.
func changing(ctx context.Context, helper, server string, write func() error) error {
	before, unread := listed(ctx, helper, server)
	writeoutcome.Elsewhere()
	err := write()
	if err == nil {
		return nil
	}
	after, still := listed(ctx, helper, server)
	var mute *exec.ExitError
	if slices.Equal(before, after) && !errors.As(unread, &mute) && (unread == nil && still == nil || unread != nil && still != nil && unread.Error() == still.Error()) {
		return errUntouched
	}
	return err
}

// storeLogin puts the login of a registry where Helm does.
func storeLogin(ctx context.Context, host, username, password, helper string) error {
	server := serverOf(host)
	if helper == "" {
		held, err := json.Marshal(map[string]string{"auth": basic(username, password)})
		if err != nil {
			return errRegistry
		}
		return changeLogins(ctx, func(_, auths map[string]json.RawMessage) { auths[server] = held })
	}
	err := viaHelper(ctx, helper, func(ctx context.Context, store credentials.Store) error {
		return changing(ctx, helper, server, func() error {
			return store.Put(ctx, server, auth.Credential{Username: username, Password: password})
		})
	})
	if err != nil {
		return err
	}
	if file, err := readLogins(cli.New().RegistryConfig); err != nil || file.helper(server) != "" {
		return err
	}
	name, err := json.Marshal(helper)
	if err != nil {
		return errRegistry
	}
	// Helm remembers the helper of its first login too. A file that got logins meanwhile keeps its own way.
	return changeLogins(ctx, func(members, auths map[string]json.RawMessage) {
		if _, chosen := members["credsStore"]; !chosen && len(auths) == 0 {
			members["credsStore"] = name
		}
	})
}

// dropLogin takes the login of a registry away from where Helm has it. That of Docker stays.
func dropLogin(ctx context.Context, host string) error {
	server := serverOf(host)
	file, err := readLogins(cli.New().RegistryConfig)
	if err != nil {
		return err
	}
	if helper := file.helper(server); helper != "" {
		return viaHelper(ctx, helper, func(ctx context.Context, store credentials.Store) error {
			err := changing(ctx, helper, server, func() error { return store.Delete(ctx, server) })
			if err == nil {
				return nil
			}
			// Many helpers fail for a login that they do not have. A list can leave one out, so only then it is read.
			if all, unread := listed(ctx, helper, server); unread == nil && len(all) == 0 {
				if held, unread := store.Get(ctx, server); unread == nil && held == auth.EmptyCredential {
					return nil
				}
			}
			return err
		})
	}
	if !file.has(server) {
		return nil
	}
	return changeLogins(ctx, func(_, auths map[string]json.RawMessage) {
		for name := range auths {
			if name == server || hostOf(name) == server {
				delete(auths, name)
			}
		}
	})
}
