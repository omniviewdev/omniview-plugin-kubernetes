package facts

import (
	"strconv"
	"strings"
	"testing"
	"time"
)

// A CronJob's fault is worked out from the object alone: its latest run is over with no success, or, while that one goes, its schedule says which runs were due
// since the last success and status.active which of them still go. Each object here is read once, with nothing seen before it. Times are of 2026-03-01 where they
// have no date.
func TestCronJobFailing(t *testing.T) {
	const unknown = "?"
	at := func(value string) string {
		switch {
		case value == "" || strings.Contains(value, "T"):
			return value
		case strings.Count(value, ":") == 1:
			value += ":00"
		}
		return "2026-03-01T" + value + "Z"
	}
	// The controller names a run's Job for the CronJob and the minute it was due.
	job := func(due string) string {
		when, err := time.Parse(time.RFC3339, at(due))
		if err != nil {
			t.Fatal(err)
		}
		return "report-" + strconv.FormatInt(when.Unix()/60, 10)
	}
	for _, row := range []struct {
		name     string
		schedule string
		zone     string
		policy   string
		created  string // 09:00 where empty
		due      string // status.lastScheduleTime
		success  string // status.lastSuccessfulTime
		active   []string
		// written is when the spec field named last was, and started when the controller wrote the status, by managedFields.
		written           [2]string
		started           string
		suspend, deleting bool
		want              string // the fact's since, unknown, or empty where there is no fact
	}{
		{name: "every minute, never succeeded", schedule: "*/1 * * * *", created: "10:00", due: "10:05", active: []string{"10:05"}, want: "10:01"},
		{name: "every minute, every run still retried", schedule: "*/1 * * * *", created: "10:00", due: "10:05", active: []string{"10:01", "10:02", "10:03", "10:04", "10:05"}},
		{name: "every minute, runs longer than that, healthy", schedule: "*/1 * * * *", policy: "Allow", due: "10:05", success: "10:03:30", active: []string{"10:04", "10:05"}},
		{name: "every minute, runs longer than that, failing", schedule: "*/1 * * * *", policy: "Allow", due: "10:05", success: "09:58:30", active: []string{"10:03", "10:04", "10:05"}, want: "09:59"},
		{name: "every five minutes, failing", schedule: "*/5 * * * *", due: "10:10", success: "10:00:04", active: []string{"10:10"}, want: "10:05"},
		{name: "every five minutes, the latest run failed", schedule: "*/5 * * * *", due: "10:05", success: "10:00:04", want: "10:05"},
		{name: "every five minutes, the latest run goes, the one before succeeded", schedule: "*/5 * * * *", due: "10:05", success: "10:00:04", active: []string{"10:05"}},
		{name: "every five minutes, first run of a new one failed", schedule: "*/5 * * * *", created: "10:00", due: "10:05", want: "10:05"},
		{name: "a nightly backup that failed once", schedule: "0 2 * * *", due: "2026-03-03T02:00:00Z", success: "2026-03-02T02:00:20Z", want: "2026-03-03T02:00:00Z"},
		{name: "a nightly backup that failed once, deployed since", schedule: "0 2 * * *", due: "2026-03-03T02:00:00Z", success: "2026-03-02T02:00:20Z", written: [2]string{"suspend", "2026-03-03T09:00:00Z"}, want: "2026-03-03T02:00:00Z"},
		{name: "every seven minutes", schedule: "*/7 * * * *", due: "10:21", success: "10:07:03", want: "10:14"},
		{name: "hourly", schedule: "@hourly", due: "10:00", success: "08:00:30", want: "09:00"},
		{name: "daily, two failed runs", schedule: "0 2 * * *", due: "2026-03-03T02:00:00Z", success: "2026-03-01T02:00:20Z", want: "2026-03-02T02:00:00Z"},
		{name: "daily, the run after a failed one still goes", schedule: "0 2 * * *", due: "2026-03-03T02:00:00Z", success: "2026-03-01T02:00:20Z", active: []string{"2026-03-03T02:00:00Z"}, want: "2026-03-02T02:00:00Z"},
		{name: "every ninety seconds", schedule: "@every 90s", due: "10:04:30", success: "10:00", want: "10:01:30"},
		{name: "every ninety seconds, the first one due still goes", schedule: "@every 90s", due: "10:04:30", success: "10:00", active: []string{"10:01:30", "10:04:30"}, want: "10:01:30"},
		{name: "every ninety seconds, one failed run", schedule: "@every 90s", due: "10:01:30", success: "10:00:02", want: "10:01:30"},

		// The cluster was off from the evening: the controller starts the latest run that was due, late, and never makes the ones before.
		{name: "off overnight, the late run goes", schedule: "@hourly", due: "2026-03-02T08:00:00Z", success: "2026-03-01T18:00:20Z", active: []string{"2026-03-02T08:00:00Z"}, started: "2026-03-02T08:30:00Z"},
		{name: "off overnight, the late run failed", schedule: "@hourly", due: "2026-03-02T08:00:00Z", success: "2026-03-01T18:00:20Z", started: "2026-03-02T08:30:00Z", want: "2026-03-01T19:00:00Z"},
		{name: "hourly, failing, the latest run started on time", schedule: "@hourly", due: "2026-03-02T08:00:00Z", success: "2026-03-01T18:00:20Z", active: []string{"2026-03-02T08:00:00Z"}, started: "2026-03-02T08:00:01Z", want: "2026-03-01T19:00:00Z"},
		// Accepted, not wanted: a late run that still goes when the next is due cannot be told from runs that fail.
		{name: "off overnight, two runs go", schedule: "@hourly", due: "2026-03-02T09:00:00Z", success: "2026-03-01T18:00:20Z", active: []string{"2026-03-02T08:00:00Z", "2026-03-02T09:00:00Z"}, started: "2026-03-02T09:05:00Z", want: "2026-03-01T19:00:00Z"},
		// Runs that fail after longer than the time between them: an earlier one ends while the latest goes, and the status is written then.
		{name: "every seven minutes, the run before ended after the latest was due", schedule: "*/7 * * * *", due: "10:21", success: "10:00:04", active: []string{"10:21"}, started: "10:24:30", want: "10:07"},
		{name: "Forbid, a long run that ended well and the one it held back", schedule: "*/1 * * * *", policy: "Forbid", due: "10:03", success: "10:03:30", active: []string{"10:03"}},
		{name: "Forbid, a run that hangs", schedule: "*/1 * * * *", policy: "Forbid", due: "10:00", success: "09:59:30", active: []string{"10:00"}},
		{name: "Replace, every run cut off", schedule: "*/5 * * * *", policy: "Replace", created: "10:00", due: "10:10", active: []string{"10:10"}, want: "10:05"},
		{name: "Replace, healthy", schedule: "*/5 * * * *", policy: "Replace", due: "10:10", success: "10:05:10", active: []string{"10:10"}},
		{name: "recovered", schedule: "*/5 * * * *", due: "10:05", success: "10:05:20"},
		{name: "suspended", schedule: "*/5 * * * *", suspend: true, due: "10:05", success: "08:00"},
		{name: "never scheduled", schedule: "*/5 * * * *"},
		{name: "being deleted", schedule: "*/5 * * * *", deleting: true, due: "10:10", success: "10:00:04"},

		// New York is five hours behind: read in UTC, a run of 09:00 would have been due and missed.
		{name: "a zone's hour, not UTC's", schedule: "0 9 * * *", zone: "America/New_York", due: "2026-03-03T14:00:00Z", success: "2026-03-02T14:00:30Z", active: []string{"2026-03-03T14:00:00Z"}},
		// Berlin has no 02:30 on 2026-03-29: the controller's library runs nothing that day.
		{name: "the clocks go forward, the next run goes", schedule: "30 2 * * *", zone: "Europe/Berlin", due: "2026-03-30T00:30:00Z", success: "2026-03-28T01:30:20Z", active: []string{"2026-03-30T00:30:00Z"}},
		{name: "the clocks go forward, two failed runs", schedule: "30 2 * * *", zone: "Europe/Berlin", due: "2026-03-31T00:30:00Z", success: "2026-03-28T01:30:20Z", want: "2026-03-30T00:30:00Z"},
		{name: "the clocks go back", schedule: "0 3 * * *", zone: "Europe/Berlin", due: "2026-10-26T02:00:00Z", success: "2026-10-24T01:00:20Z", want: "2026-10-25T02:00:00Z"},
		{name: "a zone written in the schedule", schedule: "CRON_TZ=America/New_York 0 9 * * *", due: "2026-03-03T14:00:00Z", success: "2026-03-02T14:00:30Z", active: []string{"2026-03-03T14:00:00Z"}},
		// A controller five hours behind UTC, with no zone named: midnight is 05:00 UTC, which is no time of the schedule as it is read here.
		{name: "a controller outside UTC, healthy", schedule: "0 0 * * *", due: "2026-03-03T05:00:00Z", success: "2026-03-02T05:00:20Z", active: []string{"2026-03-03T05:00:00Z"}, want: unknown},
		{name: "a controller outside UTC, the latest run failed", schedule: "0 0 * * *", due: "2026-03-03T05:00:00Z", success: "2026-03-02T05:00:20Z", want: "2026-03-03T00:00:00Z"},

		// The controller starts the latest missed run at once when a CronJob is resumed or its schedule changes: the runs "missed" before that were never to be.
		{name: "due at no time of the schedule, none due before it", schedule: "0 0 * * *", due: "2026-03-03T05:00:00Z", success: "2026-03-03T00:30:00Z", want: "2026-03-03T05:00:00Z"},

		{name: "resumed today", schedule: "0 2 * * *", due: "2026-03-05T02:00:00Z", success: "2026-03-01T02:00:10Z", active: []string{"2026-03-05T02:00:00Z"}, written: [2]string{"suspend", "2026-03-05T09:00:00Z"}},
		{name: "resumed, the run it started failed", schedule: "0 2 * * *", due: "2026-03-05T02:00:00Z", success: "2026-03-01T02:00:10Z", written: [2]string{"suspend", "2026-03-05T09:00:00Z"}, want: "2026-03-02T02:00:00Z"},
		{name: "resumed, a failed run and one that goes", schedule: "0 2 * * *", due: "2026-03-07T02:00:00Z", success: "2026-03-01T02:00:10Z", active: []string{"2026-03-07T02:00:00Z"}, written: [2]string{"suspend", "2026-03-05T09:00:00Z"}, want: "2026-03-02T02:00:00Z"},
		{name: "schedule changed just now", schedule: "@hourly", due: "2026-03-05T09:00:00Z", success: "2026-03-05T00:00:10Z", active: []string{"2026-03-05T09:00:00Z"}, written: [2]string{"schedule", "2026-03-05T09:30:00Z"}},
		{name: "healthy and slow, its schedule written when it was made", schedule: "*/5 * * * *", due: "10:10", success: "10:00:10", active: []string{"10:05", "10:10"}, written: [2]string{"schedule", "2026-03-01T09:00:00Z"}},
		{name: "time zone changed just now", schedule: "0 2 * * *", zone: "Europe/Berlin", due: "2026-03-05T01:00:00Z", success: "2026-03-01T02:00:10Z", active: []string{"2026-03-05T01:00:00Z"}, written: [2]string{"timeZone", "2026-03-05T09:00:00Z"}},

		{name: "a schedule no one can read", schedule: "every day", due: "10:05", success: "08:00", active: []string{"10:05"}, want: unknown},
		{name: "a schedule no one can read, the latest run failed", schedule: "every day", due: "10:05", success: "08:00", want: "10:05"},
		{name: "a schedule no one can read, succeeded", schedule: "every day", due: "10:05", success: "10:05:20"},
		{name: "a zone with no schedule", schedule: "TZ=UTC", due: "10:05", success: "08:00", active: []string{"10:05"}, want: unknown},
		{name: "a zone that is not one", schedule: "*/5 * * * *", zone: "Mars/Olympus", due: "10:05", success: "08:00", active: []string{"10:05"}, want: unknown},
		{name: "due no one knows when", schedule: "*/5 * * * *", due: "soonT", want: unknown},
		{name: "succeeded no one knows when", schedule: "*/5 * * * *", due: "10:05", success: "laTer", want: unknown},
	} {
		t.Run(row.name, func(t *testing.T) {
			created := row.created
			if created == "" {
				created = "09:00"
			}
			metadata := map[string]any{"name": "report", "uid": row.name, "creationTimestamp": at(created)}
			var managers []any
			wrote := func(manager, when, part, field string) {
				managers = append(managers, map[string]any{"manager": manager, "time": when, "fieldsV1": map[string]any{"f:" + part: map[string]any{"f:" + field: map[string]any{}}}})
			}
			if row.written[0] != "" {
				wrote("kubectl", row.written[1], "spec", row.written[0])
			}
			if row.started != "" {
				wrote("kube-controller-manager", at(row.started), "status", "lastScheduleTime")
			}
			if managers != nil {
				metadata["managedFields"] = managers
			}
			if row.deleting {
				metadata["deletionTimestamp"] = at("10:11")
			}
			spec := map[string]any{"schedule": row.schedule, "suspend": row.suspend, "concurrencyPolicy": row.policy}
			if row.zone != "" {
				spec["timeZone"] = row.zone
			}
			status := map[string]any{}
			if row.due != "" {
				status["lastScheduleTime"] = at(row.due)
			}
			if row.success != "" {
				status["lastSuccessfulTime"] = at(row.success)
			}
			var active []any
			for _, due := range row.active {
				active = append(active, map[string]any{"name": job(due)})
			}
			if active != nil {
				status["active"] = active
			}
			fact, present := derive(t, "batch", "cronjobs", "CronJob", object(t, map[string]any{"apiVersion": "batch/v1", "kind": "CronJob", "metadata": metadata, "spec": spec, "status": status})).Facts[LastRun]
			got := ""
			if present {
				got = fact.StringMap["since"]
				if got == "" {
					got = unknown
				}
			}
			want := row.want
			if want != unknown {
				want = at(want)
			}
			if got != want {
				t.Errorf("since %q, want %q", got, want)
			}
		})
	}
}
