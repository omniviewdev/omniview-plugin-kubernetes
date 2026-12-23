package logs

import (
	"io"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	logsv2 "github.com/omniviewdev/plugin-sdk/pkg/v2/logs"
	"github.com/omniviewdev/plugin-sdk/pkg/v2/logs/logtest"
)

// goneID is the ID of a container that the runtime no longer has.
const goneID = "3fa1c0d27b9e45f68a5d3c2b1e0f9a8d7c6b5a4938271605f4e3d2c1b0a99887"

// goneSentences are what a kubelet writes, after it has said 200, when it cannot read the log of a container:
// the runtime has no container of the ID that the status of the pod holds, or the file of its log is not there.
var goneSentences = []struct{ name, text string }{
	{"the runtime has no such container", "unable to retrieve container logs for containerd://" + goneID},
	{"another runtime", "unable to retrieve container logs for cri-o://" + goneID},
	{"the link of the log file cannot be followed", `failed to try resolving symlinks in path "/var/log/pods/ns_web-1_5b1c/app/0.log": lstat /var/log/pods/ns_web-1_5b1c/app/0.log: no such file or directory`},
	{"the log file cannot be opened", `failed to open log file "/var/log/pods/ns_web-1_5b1c/app/0.log": open /var/log/pods/ns_web-1_5b1c/app/0.log: no such file or directory`},
	{"the same, as newer kubelets word it", `failed to resolve log path "/var/log/pods/ns_web-1_5b1c/app/0.log": lstat /var/log/pods/ns_web-1_5b1c/app/0.log: no such file or directory`},
}

func TestTheKubeletsSentenceForALogItCannotReadIsTheEndOfTheSourceAndNotALine(t *testing.T) {
	at := time.Date(2026, 12, 1, 9, 30, 15, 0, time.UTC)
	for _, sentence := range goneSentences {
		for _, mode := range []struct {
			name   string
			mutate []func(*logsv2.OpenRequest)
		}{
			{"following", nil},
			{"finite", []func(*logsv2.OpenRequest){finite}},
			{"previous", []func(*logsv2.OpenRequest){previous}},
			{"a resume", []func(*logsv2.OpenRequest){func(req *logsv2.OpenRequest) {
				// the SDK's resume request: the point, and its own tail
				req.SinceTime, req.TailLines, req.Resume = &at, logsv2.ResumeMaxLines, &logsv2.Resume{After: at}
			}}},
		} {
			t.Run(sentence.name+", "+mode.name, func(t *testing.T) {
				r := newKindRig(t)
				r.kubelet.container("ns", "web-1", "app").answer = sentence.text
				req := r.request("web-1", "app", mode.mutate...)

				stream, err := r.open(req)
				require.NoError(t, err, "the kubelet said 200: the stream opens, and the end of it is what its first read says")
				body, err := io.ReadAll(stream)
				_, countErr := r.kind.replayCount(r.ctx, req)

				assert.Empty(t, body, "the sentence is not a line")
				for _, got := range []error{err, countErr} {
					var ended logsv2.EndedError
					require.ErrorAs(t, got, &ended, "the source has no log to give and will have none: it is not a failure, and not tried again")
					assert.Equal(t, "The container's log is gone", ended.Reason)
				}
				require.NoError(t, stream.Close())
				assert.Zero(t, r.leases.held.Load())
			})
		}
	}
}

func TestTheSentenceOfAGoneLogEndsTheSourceWhetherOrNotAFinalLineFeedFollowsIt(t *testing.T) {
	for _, ending := range []string{"\n", "\r\n"} {
		r := newKindRig(t)
		r.kubelet.container("ns", "web-1", "app").answer = goneSentences[0].text + ending

		stream, err := r.open(r.request("web-1", "app", finite))
		require.NoError(t, err)
		body, err := io.ReadAll(stream)

		assert.Empty(t, body)
		var ended logsv2.EndedError
		require.ErrorAs(t, err, &ended)
		assert.Equal(t, "The container's log is gone", ended.Reason)
		require.NoError(t, stream.Close())
	}
}

func TestALogThatOnlyMentionsWhatTheKubeletSaysOfAGoneLogIsDelivered(t *testing.T) {
	// The kubelet stamps every line of a log, so a log never starts with one of its sentences: only the first
	// line of the stream, and the whole of it, is one. What the application wrote, however alike, is a line.
	stamp := "2026-12-01T10:00:00.000000001Z "
	unable := "unable to retrieve container logs for containerd://" + goneID
	for _, tc := range []struct{ name, body string }{
		{"a line of the application that says so, stamped as every line is", stamp + unable + "\n"},
		{"the sentence as a later line of the stream", stamp + "first\n" + unable + "\n"},
		{"the sentence as the last record of a stream, which has no line feed", stamp + "first\n" + unable},
		{"a first line that is not the sentence, followed by it", "something else\n" + unable + "\n"},
		{"the sentence after an empty line", "\n" + unable},
		{"the sentence after a space", " " + unable + "\n"},
		{"the words in other case", "Unable to retrieve container logs for containerd://" + goneID},
		{"the words with no container to name", "unable to retrieve container logs for the user: try again\n"},
		{"the words with a runtime and no ID", "unable to retrieve container logs for containerd://\n"},
		{"a refusal to open the log that is not about a path that is not there", `failed to open log file "/var/log/pods/ns_web-1_5b1c/app/0.log": open /var/log/pods/ns_web-1_5b1c/app/0.log: permission denied`},
		{"words of an application that start alike", "failed to open log file for rotation: no such file or directory\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newKindRig(t)
			r.kubelet.container("ns", "web-1", "app").answer = tc.body
			req := r.request("web-1", "app", finite)

			assert.Equal(t, tc.body, r.readLog(req), "delivered whole")
			_, err := r.kind.replayCount(r.ctx, req)
			assert.NoError(t, err, "and the count takes it for a log")
		})
	}
}

func TestASourceWhoseLogIsGoneEndsWithThatReasonAndDeliversNoLine(t *testing.T) {
	for _, tc := range []struct {
		name string
		opts []logtest.SessionOption
	}{
		{"following", nil},
		{"following, with replay markers", []logtest.SessionOption{logtest.WithReplayMarkers()}},
		{"finite", []logtest.SessionOption{logtest.WithFollow(false)}},
		{"the previous container", []logtest.SessionOption{logtest.WithFollow(false), logtest.WithPrevious()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := newWorkloadRig(t, webPod("web-1"))
			r.kubelet.container("ns", "web-1", "app").answer = goneSentences[0].text
			id := idOf("web-1", "app")

			r.start(resourceDeployments, "web", tc.opts...)

			state := r.settles(id, logsv2.StateEnded, logsv2.StateReconnecting, logsv2.StateFailed)
			require.Equal(t, "ended", logtest.StateName(state), "not retried, not failed")
			gone := r.h.Source(id)
			assert.Equal(t, "The container's log is gone", gone.EndedMessage)
			assert.Empty(t, gone.FailureCode)
			assert.Equal(t, []string{"ended: The container's log is gone"}, r.h.FlushLines(id, 1), "the only line the source has: what the kubelet said is not one")
			assert.Len(t, r.reads("web-1"), 1, "one request, and no other: a log found gone by the count is not opened")
			assert.Empty(t, r.h.Events(logsv2.EventSourceCaughtUp), "and there was no replay to catch up with")
			assert.Zero(t, *r.h.Summary().Failed)
		})
	}
}

// scripted is a reader that gives its chunks one to a read, then ends with end: io.EOF unless it says otherwise.
type scripted struct {
	chunks [][]byte
	end    error
	reads  int
}

func chunked(parts ...string) *scripted {
	s := &scripted{}
	for _, part := range parts {
		s.chunks = append(s.chunks, []byte(part))
	}
	return s
}

func (s *scripted) Read(p []byte) (int, error) {
	s.reads++
	if len(s.chunks) == 0 {
		if s.end != nil {
			return 0, s.end
		}
		return 0, io.EOF
	}
	n := copy(p, s.chunks[0])
	if n < len(s.chunks[0]) {
		s.chunks[0] = s.chunks[0][n:]
	} else {
		s.chunks = s.chunks[1:]
	}
	return n, nil
}

func TestALogIsHandedOnAsItArrivesAndNothingIsReadAheadOfIt(t *testing.T) {
	// A log starts with a timestamp, which no sentence does: the first read of it is the caller's, as it came,
	// even when what came is shorter than the longest sentence. A follow that has said one line and then
	// nothing would otherwise be waited on for the bytes of a sentence it is not.
	line := "2026-12-01T10:00:00.000000001Z a\n"
	require.Less(t, len(line), len(goneSentences[0].text))
	src := chunked(line)
	guard := &goneGuard{src: src}

	buf := make([]byte, 4096)
	n, err := guard.Read(buf)

	require.NoError(t, err)
	assert.Equal(t, line, string(buf[:n]))
	assert.Equal(t, 1, src.reads, "nothing was read ahead")
}

func TestASentenceThatArrivesInPiecesIsStillOneAndNoPieceOfItIsHandedOn(t *testing.T) {
	for _, sentence := range goneSentences {
		for i := 1; i < len(sentence.text); i++ {
			body, err := io.ReadAll(&goneGuard{src: chunked(sentence.text[:i], sentence.text[i:])})
			require.ErrorIs(t, err, errLogGone, "%s, cut at %d", sentence.name, i)
			require.Empty(t, body, "%s, cut at %d", sentence.name, i)
		}
		var bytewise []string
		for _, b := range []byte(sentence.text) {
			bytewise = append(bytewise, string(b))
		}
		body, err := io.ReadAll(&goneGuard{src: chunked(bytewise...)})
		require.ErrorIs(t, err, errLogGone, "%s, a byte at a time", sentence.name)
		require.Empty(t, body)
	}
}

func TestAStartThatLooksLikeASentenceAndIsNotIsHandedOnWhole(t *testing.T) {
	unable := goneSentences[0].text
	for _, tc := range []struct {
		name  string
		parts []string
		end   error
	}{
		{"it stops being one", []string{"unable to ret", "urn to the caller\n2026-12-01T10:00:00.000000001Z a\n"}, nil},
		{"it is one that is not whole", []string{unable[:20], unable[20:] + " and then some\n"}, nil},
		{"it is cut off before its line is whole", []string{unable[:30]}, io.ErrUnexpectedEOF},
		{"it is shorter than a sentence and ends", []string{"unable to"}, nil},
		{"it is too long to be one", []string{unable + strings.Repeat("x", 2*goneLineMax)}, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src := chunked(tc.parts...)
			src.end = tc.end

			body, err := io.ReadAll(&goneGuard{src: src})

			assert.Equal(t, strings.Join(tc.parts, ""), string(body))
			if tc.end == nil {
				assert.NoError(t, err)
			} else {
				assert.ErrorIs(t, err, tc.end, "what the stream said is said after what it gave")
			}
		})
	}
}

func TestAGuardIsReadThroughASmallBufferAndGivesTheSameStream(t *testing.T) {
	log := "2026-12-01T10:00:00.000000001Z first\n2026-12-01T10:00:00.000000002Z second\n"
	for _, tc := range []struct {
		name string
		text string
		want error
	}{
		{"a log", log, nil},
		{"a sentence", goneSentences[0].text, errLogGone},
		{"a start that could be a sentence and is not", "unable to retrieve container logs for you\n" + log, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			guard := &goneGuard{src: chunked(tc.text)}
			var got []byte
			buf := make([]byte, 3)
			var err error
			for err == nil {
				var n int
				n, err = guard.Read(buf)
				got = append(got, buf[:n]...)
			}

			if tc.want == nil {
				assert.Equal(t, io.EOF, err)
				assert.Equal(t, tc.text, string(got))
				return
			}
			assert.ErrorIs(t, err, tc.want)
			assert.Empty(t, got)
			_, again := guard.Read(buf)
			assert.ErrorIs(t, again, tc.want, "and it goes on saying so")
		})
	}
}
