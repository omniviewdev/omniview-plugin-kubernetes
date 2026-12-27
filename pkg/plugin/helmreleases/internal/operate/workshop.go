package operate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"helm.sh/helm/v4/pkg/chart/common"
	chart "helm.sh/helm/v4/pkg/chart/v2"
	release "helm.sh/helm/v4/pkg/release/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/rest"

	"github.com/omniview/kubernetes/pkg/plugin/manifests"
	"github.com/omniview/kubernetes/pkg/plugin/manifests/confined"
)

// Everything that a chart can make endless is done in a process of its own: unpacking it, merging and checking the
// values, rendering, and reading what came out. The process has no login. It gets what the plan knows, asks for what
// templates look up, and answers a revision that is ready to be compared.

// chartWork is what Worker does.
const chartWork confined.Work = "charts"

// chartLimits are what one plan may take for its chart. The largest public charts take about 130 MiB
// and half a second.
var chartLimits = confined.Limits{Memory: 512 << 20, Time: 30 * time.Second, Output: 64 << 20}

const (
	maxLookups  = 500
	maxLookedUp = 32 << 20
	// What the process answers is read into this one, so these bound what that takes.
	maxChartFile = 1 << 20
	maxEntries   = 200_000
	maxAllHooks  = 1000
	maxMarks     = 4 << 20
)

// Worker does the work of the process that a plan starts. It is the first call of the program, and answers false when
// this is the program itself.
func Worker() bool {
	return chartWork.Main(func(p *confined.Process, input []byte) []byte { return makes(p, input) })
}

// program is what the process knows of the one that started it.
type program interface {
	Note(body []byte)
	Ask(question []byte) []byte
}

// makes does the task that a process got.
func makes(p program, input []byte) []byte {
	m := &maker{program: p, looked: make(map[lookup]json.RawMessage)}
	if err := json.Unmarshal(input, &m.task); err != nil {
		panic("no task")
	}
	switch m.Do {
	case toRead:
		m.read()
	case toDescribe:
		m.describe()
	case toDiffer:
		m.differ()
	case toOutline:
		m.outline()
	case toCopy:
		m.copies()
	case toIndex, toNames:
		m.index()
	default:
		m.compose()
		m.made.Values = m.values.valuesTold
	}
	var out bytes.Buffer
	body := json.NewEncoder(&out)
	body.SetEscapeHTML(false)
	if err := body.Encode(m.made); err != nil {
		panic("no answer")
	}
	return out.Bytes()
}

// task is what the process gets.
type task struct {
	// Do is empty for a new revision.
	Do string
	// File is the index to read, on this machine.
	File string
	// Package is the fetched chart. Without one, the chart of Base is taken.
	Package []byte
	// Former is another version of it, when two are compared.
	Former        []byte
	FormerVersion string
	// Both compares also with the name of the chart as that of the release.
	Both      bool
	Source    Source
	Base      formerRevision
	Values    string
	Emptied   [][]string
	Strategy  string
	Caps      *common.Capabilities
	Name      string
	Namespace string
	Next      int
	// Install is set for a new release, which has no Base.
	Install  bool
	SkipCRDs bool
	// Copy is a release that a new one is made after.
	Copy *Copy
	// Again renders the chart of an install as for a release that is there already.
	Again bool
}

type formerRevision struct {
	Revision int
	Chart    *chart.Chart
	Config   map[string]any
	Manifest string
	// Hooks are the paths of its hooks.
	Hooks []string
}

// made is what the process answers. Whatever a person reads of it is masked already.
type made struct {
	Checks      []madeCheck
	Chart       described
	Values      valuesTold
	Definitions []madeDefinition
	// Next is missing when a check blocks.
	Next     *madeRevision
	Unsteady map[string]bool
	// Renamed are those of them that the other rendering does not have: their names are drawn each time.
	Renamed map[string]bool
	Clock   bool
	Lookups int
	// NotesTold are the notes of an install without what a template filled in.
	NotesTold string
	// Contents is the answer when a chart is only read.
	Contents Contents
	// Outline is what a chart makes with its own values, Change what the upgrade from its former version does, and Own the
	// same for a release that has the name of the chart, where that differs.
	Outline     *Outline
	Change, Own *OutlineChange
	// Arranged is what becomes of the values of Copy.
	Arranged *Arranged
	// About and Difference are the answers when somebody looks into charts.
	About      *Package
	Difference *Difference
	// Index and Names are the answers for an index, and Refused is why there is none.
	Index   json.RawMessage
	Names   []string
	Refused string
}

type madeCheck struct {
	ID, State, Text string
	Places          []any
	Line            int
}

type madeDefinition struct {
	Name     string
	Changed  bool
	Versions []string
	Stated   json.RawMessage
}

type madeRevision struct {
	Chart    *chart.Chart
	Config   map[string]any
	Manifest string
	Hooks    []*release.Hook
	Notes    string
	Files    map[string]string
}

// maker is the work in the process.
type maker struct {
	task
	made
	program program
	values  valuesReport
	looked  map[lookup]json.RawMessage
	// refused is why a template got no answer to what it looked up.
	refused string
	// had are the objects that a template finds when no cluster is asked, and asks what it did not find among them.
	had  []present
	asks []lookup
	// later is how far ahead the clock of the templates is.
	later time.Duration
}

func (m *maker) say(c check) {
	m.Checks = append(m.Checks, madeCheck{ID: c.id, State: c.state, Text: c.text, Places: c.places, Line: c.line})
}

// progress is how far the process came. A person reads it when a limit ended the rest.
type progress struct {
	Stage  string
	Checks []madeCheck
	Chart  described
	Values valuesTold
}

func (m *maker) reach(stage string) {
	if body, err := json.Marshal(progress{stage, m.Checks, m.Chart, m.values.valuesTold}); err == nil {
		m.program.Note(body)
	}
}

func (m *maker) compose() {
	m.reach("package")
	next := m.unpack()
	if next == nil {
		return
	}
	m.reach("values")
	config, ok := m.merge(next)
	if fits := m.fitsCluster(next); !fits || !ok {
		return
	}
	brought := definitionsOf(next)
	if m.Install && !m.brings(next, brought) {
		return
	}
	values, ok := m.renderValues(next, config)
	if !ok {
		return
	}
	m.reach("render")
	if !m.render(next, config, values) {
		return
	}
	if m.Install {
		m.NotesTold = m.notes(next)
	}
	former := make(map[string]map[string]any)
	if !m.Install {
		for _, c := range definitionsOf(m.Base.Chart) {
			former[c.name] = c.stated
		}
	}
	for _, c := range brought {
		if stated, err := json.Marshal(c.stated); err == nil {
			m.Definitions = append(m.Definitions, madeDefinition{Name: c.name, Changed: !equal(former[c.name], c.stated), Versions: c.versions, Stated: stated})
		}
	}
}

func isAbout(name string) bool {
	return name == "Chart.yaml" || name == "Chart.lock" || name == "requirements.lock" || name == "requirements.yaml"
}

// manyMarks says that rendered texts have more entries than the program should read. It is asked before anything parses
// them, which takes far longer.
func manyMarks(files map[string]string) bool {
	marks := 0
	for _, text := range files {
		for _, c := range []byte(text) {
			switch c {
			case ',', ':', '{', '[', '\n':
				marks++
			}
		}
	}
	return marks > maxMarks
}

const objectsTooLarge = "The templates gave objects that are too large to read."

// tooLarge says why a revision is more than the program itself should hold.
func tooLarge(r *madeRevision) string {
	for _, file := range r.Chart.Raw {
		if isAbout(file.Name) && len(file.Data) > maxChartFile {
			return "The chart has a " + file.Name + " of more than 1 MiB."
		}
	}
	if entries(r.Chart.Values)+entries(r.Config) > maxEntries {
		return "The values have more than " + strconv.Itoa(maxEntries) + " entries."
	}
	if len(r.Hooks) > maxAllHooks {
		return "The templates gave more than " + strconv.Itoa(maxAllHooks) + " hooks."
	}
	fits := func(text string) bool {
		var parser manifests.Parser
		_, _, refused := parser.Read([]byte(text))
		return !refused
	}
	for document := range strings.SplitSeq(r.Manifest, "\n---\n") {
		if !fits(document) {
			return objectsTooLarge
		}
	}
	for _, h := range r.Hooks {
		if !fits(h.Manifest) {
			return "The templates gave hooks that are too large to read."
		}
	}
	return ""
}

func entries(value any) int {
	n := 1
	switch v := value.(type) {
	case common.Values:
		return entries(map[string]any(v))
	case map[string]any:
		for _, inner := range v {
			n += entries(inner)
		}
	case []any:
		for _, inner := range v {
			n += entries(inner)
		}
	}
	return n
}

// lookup is what a template asks of the cluster.
type lookup struct{ APIVersion, Kind, Namespace, Name string }

type found struct {
	// Object is missing when there is none.
	Object  json.RawMessage
	Refused string
}

// lookup answers a template as Helm does, but by way of the program, which has the login. The same question has the
// same answer in both renderings.
func (m *maker) lookup(apiVersion, kind, namespace, name string) (map[string]any, error) {
	what := lookup{apiVersion, kind, namespace, name}
	if m.Do == toOutline {
		return m.supposed(what), nil
	}
	body, known := m.looked[what]
	if !known {
		answer, err := m.ask(what)
		if err != nil {
			return nil, err
		}
		if m.Lookups++; answer.Refused != "" {
			m.refused = answer.Refused
			return nil, errors.New("the cluster did not answer")
		}
		body = answer.Object
		m.looked[what] = body
	}
	if len(body) == 0 || string(body) == "null" {
		return map[string]any{}, nil
	}
	object, _, err := unstructured.UnstructuredJSONScheme.Decode(body, nil, nil)
	if err != nil {
		return nil, err
	}
	content, ok := object.(runtime.Unstructured)
	if !ok {
		return nil, errors.New("no object")
	}
	return content.UnstructuredContent(), nil
}

func (m *maker) ask(what lookup) (answer found, err error) {
	question, err := json.Marshal(what)
	if err != nil {
		return answer, err
	}
	return answer, json.Unmarshal(m.program.Ask(question), &answer)
}

// beyond says that a chart asks for more than it gets.
type beyond string

func (b beyond) Error() string { return string(b) }

// finder answers what templates look up, with the login of the connection. It only reads.
type finder struct {
	reads *getter
	// home is the namespace of the release.
	home  string
	asked int
	size  int
	// elsewhere names every Secret that was asked for, so many as secrets, and then what is in other namespaces.
	secrets   int
	elsewhere []string
}

// notes keeps what a person would not expect a chart to read.
func (f *finder) notes(what lookup, namespaced bool) {
	secret := what.Kind == "Secret" && what.APIVersion == "v1"
	if !secret && (!namespaced || what.Namespace == f.home) {
		return
	}
	name := what.Kind + "/" + what.Namespace + "/" + what.Name
	switch {
	case what.Namespace == "":
		name = what.Kind + " in every namespace"
	case what.Name == "":
		name = what.Kind + " in " + what.Namespace
	}
	switch name = manifests.Clip(name, 200); {
	case slices.Contains(f.elsewhere, name):
	case secret:
		f.elsewhere = slices.Insert(f.elsewhere, f.secrets, name)
		f.secrets++
	default:
		f.elsewhere = append(f.elsewhere, name)
	}
}

func (f *finder) answer(ctx context.Context, question []byte) ([]byte, error) {
	var what lookup
	if err := json.Unmarshal(question, &what); err != nil {
		return nil, err
	}
	if f.asked++; f.asked > maxLookups {
		return nil, beyond("The templates look up more than " + strconv.Itoa(maxLookups) + " things in the cluster.")
	}
	body, err := f.find(ctx, what)
	var out found
	var no unanswered
	switch {
	case err == nil:
		out.Object = body
	case errors.As(err, &no):
		out.Refused = string(no)
	default:
		why := explain(err, "what the templates look up")
		if why.away || ctx.Err() != nil {
			return nil, err
		}
		out.Refused = why.text
	}
	if f.size += len(body); f.size > maxLookedUp {
		return nil, beyond("The templates look up more than " + strconv.Itoa(maxLookedUp>>20) + " MiB in the cluster.")
	}
	return json.Marshal(out)
}

// unanswered says why a template gets no answer.
type unanswered string

func (u unanswered) Error() string { return string(u) }

// find answers the object or the list as the API server writes it, and nothing when there is none.
func (f *finder) find(ctx context.Context, what lookup) (json.RawMessage, error) {
	client, err := f.reads.ToDiscoveryClient()
	if err != nil {
		return nil, err
	}
	served, err := client.ServerResourcesForGroupVersion(what.APIVersion)
	if apierrors.IsNotFound(err) || errors.Is(err, memory.ErrCacheNotFound) {
		return nil, unanswered("The cluster does not serve that kind.")
	}
	if err != nil {
		return nil, err
	}
	root := "/apis/"
	if !strings.Contains(what.APIVersion, "/") {
		root = "/api/"
	}
	for _, kind := range served.APIResources {
		if kind.Kind != what.Kind || strings.Contains(kind.Name, "/") {
			continue
		}
		path, verb := []string{root + what.APIVersion}, "list"
		if kind.Namespaced && what.Namespace != "" {
			path = append(path, "namespaces", what.Namespace)
		}
		path = append(path, kind.Name)
		if what.Name != "" {
			path, verb = append(path, what.Name), "get"
		}
		if slices.ContainsFunc([]string{what.Name, what.Namespace}, func(name string) bool { return len(rest.IsValidPathSegmentName(name)) != 0 }) {
			return nil, nil // No object can have such a name.
		}
		f.notes(what, kind.Namespaced)
		body, err := client.RESTClient().Get().AbsPath(path...).Do(ctx).Raw()
		if apierrors.IsNotFound(err) {
			return nil, nil
		}
		if apierrors.IsForbidden(err) {
			return nil, unanswered("This login may not " + verb + " " + kind.Name + ".")
		}
		return body, err
	}
	return nil, nil
}

// end is a limit that the process reached, with how far it was.
type end struct {
	text string
	// why is a word of package confined. It is empty when the program itself ended the work.
	why string
	progress
}

// runConfined starts the process. Most tests do its work without one.
var runConfined = chartWork.Run

// confineTask has a process of its own do a task. It answers what that made with its size, or the limit that it reached.
func confineTask(ctx context.Context, t *task, answers func(context.Context, []byte) ([]byte, error)) (*made, int, *end, error) {
	return confineWithin(ctx, chartLimits, t, answers)
}

func confineWithin(ctx context.Context, limits confined.Limits, t *task, answers func(context.Context, []byte) ([]byte, error)) (*made, int, *end, error) {
	input, err := json.Marshal(t)
	if err != nil {
		return nil, 0, nil, err
	}
	body, err := runConfined(ctx, limits, input, answers)
	var ended *confined.Ended
	var over beyond
	switch {
	case err == nil:
		out := &made{}
		if err := json.Unmarshal(body, out); err != nil {
			return nil, 0, nil, fmt.Errorf("the answer of the separate process: %w", err)
		}
		return out, len(body), nil, nil
	case errors.As(err, &over):
		at := &end{text: string(over)}
		_ = json.Unmarshal(body, &at.progress) // Without it, less is told.
		return nil, 0, at, nil
	case errors.As(err, &ended):
		at := &end{why: ended.Why}
		_ = json.Unmarshal(ended.Note, &at.progress)
		at.text = whereEnded(ended.Why, at.Stage)
		return nil, 0, at, nil
	case errors.Is(err, confined.ErrReplaced):
		return nil, 0, nil, refusal("UNAVAILABLE", "", "The plugin was updated on the disk. Restart Omniview, and try again.")
	case errors.Is(err, confined.ErrUnavailable):
		return nil, 0, nil, refusal("UNAVAILABLE", "", "Omniview cannot start the separate process that opens charts, so it does not open this one.")
	}
	return nil, 0, nil, err
}

// confine has the chart of a plan worked on. It answers nothing when that reached a limit, which is a check that blocks.
func (w *work) confine(t *task) (*made, error) {
	looks := &finder{reads: w.reads, home: w.key.Namespace}
	out, size, at, err := confineTask(w.ctx, t, looks.answer)
	w.upgrade.elsewhere, w.upgrade.secrets = looks.elsewhere, looks.secrets
	if at != nil {
		w.learn(at.progress)
		w.say(check{id: "limits", state: fail, blocks: true, text: at.text})
	}
	w.upgrade.size = size
	return out, err
}

// learn takes over what a person reads of the work of the process.
func (w *work) learn(p progress) {
	w.upgrade.chart.described, w.upgrade.values = p.Chart, p.Values
	for _, c := range p.Checks {
		w.say(check{id: c.ID, state: c.State, blocks: true, text: c.Text, places: c.Places, line: c.Line})
	}
}

func whereEnded(why, stage string) string {
	during := map[string]string{"package": "opening the package", "values": "checking the values", "render": "rendering the templates"}[stage]
	if during == "" {
		during = "working with the chart"
	}
	const all = " Omniview ended it. Nothing was changed."
	switch why {
	case confined.Memory:
		return strings.ToUpper(during[:1]) + during[1:] + " takes more than " + strconv.FormatUint(chartLimits.Memory>>20, 10) + " MiB of memory." + all
	case confined.Time:
		return strings.ToUpper(during[:1]) + during[1:] + " takes more than " + strconv.Itoa(int(chartLimits.Time.Seconds())) + " seconds." + all
	case confined.Output:
		return "The chart gives more than " + strconv.Itoa(chartLimits.Output>>20) + " MiB." + all
	}
	return "The separate process that opens charts failed while " + during + ". Nothing was changed."
}
