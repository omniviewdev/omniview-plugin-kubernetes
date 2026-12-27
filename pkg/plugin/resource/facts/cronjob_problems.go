package facts

import (
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // a CronJob names its time zone, and not every host has the list of them

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	cron "github.com/robfig/cron/v3"
)

// lateStartPeriod is the shortest time between runs at which a run that the controller started late is waited for. Below it the object cannot tell that run from
// one of a CronJob whose failing runs outlast the time between them, and such a finding would come and go.
const lateStartPeriod = 30 * time.Minute

// cronJobProblems puts a CronJob that does not succeed. It is worked out from the object alone.
//
// The latest run is over and nothing has succeeded since it was due: it did not succeed. While it still goes, the object holds no more of the runs before it than
// their times: the schedule says which were due since the last success, and status.active which of those still go. One that is over did not succeed either.
func cronJobProblems(object, metadata map[string]any, facts map[string]resource.FactValue) {
	spec, _ := object["spec"].(map[string]any)
	status, _ := object["status"].(map[string]any)
	scheduled := text(status, "lastScheduleTime")
	if metadata["deletionTimestamp"] != nil || spec["suspend"] == true || scheduled == "" {
		return
	}
	unknown := func() { putProblem(facts, LastRun, map[string]string{}) }
	latest, err := time.Parse(time.RFC3339, scheduled)
	if err != nil {
		unknown()
		return
	}
	succeeded := text(status, "lastSuccessfulTime")
	from := succeeded
	if from == "" {
		from = text(metadata, "creationTimestamp")
	}
	after, err := time.Parse(time.RFC3339, from)
	if err != nil {
		unknown()
		return
	}
	if succeeded != "" && !after.Before(latest) {
		return
	}
	// The fault began with the first run that was due after the last success, where the schedule says an earlier one than the latest.
	schedule, readable := cronSchedule(spec)
	first := latest
	if readable {
		if run := runAfter(schedule, after, latest); !run.IsZero() && run.Before(latest) {
			first = run
		}
	}
	put := func() { putProblem(facts, LastRun, map[string]string{"since": first.UTC().Format(time.RFC3339)}) }
	going := activeRuns(status, text(metadata, "name"))
	if !going[latest.Unix()/60] {
		put()
		return
	}
	if !readable {
		unknown()
		return
	}
	// A resumed CronJob, or one whose schedule changed, has no earlier run to miss: the controller starts the latest one at once. What was due before the field
	// was written does not count.
	run := first
	for _, field := range [...]string{"suspend", "schedule", "timeZone"} {
		if written, err := time.Parse(time.RFC3339, fieldSince(metadata, "spec", field)); err == nil && written.After(after) {
			after = written
			run = runAfter(schedule, after, latest)
		}
	}
	// Each step passes one run that still goes, so there are no more steps than active runs.
	for !run.IsZero() && run.Before(latest) && going[run.Unix()/60] {
		run = schedule.Next(run)
	}
	if run.IsZero() || !run.Before(latest) {
		return
	}
	_, every := schedule.(cron.ConstantDelaySchedule)
	switch {
	case !every && !schedule.Next(latest.Add(-time.Second)).Equal(latest):
		// The latest run is at no time of the schedule as it is read: the controller reads it in a zone of its own.
		unknown()
	case len(going) == 1 && startedLate(metadata, latest) && schedule.Next(latest).Sub(latest) >= lateStartPeriod:
		// The controller was not there when the runs before were due, and never made them.
	default:
		put()
	}
}

// startedLate says whether the controller wrote lastScheduleTime well after the run was due. managedFields give the time of its last write of the status, which
// is that write while no run has ended since.
func startedLate(metadata map[string]any, due time.Time) bool {
	written, err := time.Parse(time.RFC3339, fieldSince(metadata, "status", "lastScheduleTime"))
	return err == nil && written.Sub(due) > time.Minute
}

// cronSchedule reads spec.schedule in spec.timeZone as the CronJob controller does, with its library. With no zone the controller reads it in its own, which is
// taken to be UTC.
func cronSchedule(spec map[string]any) (cron.Schedule, bool) {
	written := text(spec, "schedule")
	// The library panics on a zone with no schedule after it.
	if (strings.HasPrefix(written, "TZ=") || strings.HasPrefix(written, "CRON_TZ=")) && !strings.Contains(written, " ") {
		return nil, false
	}
	if !strings.Contains(written, "TZ") {
		zone := text(spec, "timeZone")
		if zone == "" {
			zone = "UTC"
		}
		written = "TZ=" + zone + " " + written
	}
	schedule, err := cron.ParseStandard(written)
	return schedule, err == nil
}

// runAfter is the first run that was due after a time, or zero where there is none. An @every schedule has no times of its own: it is counted back from the
// latest run.
func runAfter(schedule cron.Schedule, after, latest time.Time) time.Time {
	if every, ok := schedule.(cron.ConstantDelaySchedule); ok && after.Before(latest) {
		return latest.Add(-(latest.Sub(after) - 1) / every.Delay * every.Delay)
	}
	return schedule.Next(after)
}

// activeRuns are the minutes that the runs in status.active were due: the controller names a run's Job for the CronJob and that minute, counted since 1970.
func activeRuns(status map[string]any, cronJob string) map[int64]bool {
	active, _ := status["active"].([]any)
	going := make(map[int64]bool, len(active))
	for _, value := range active {
		reference, _ := value.(map[string]any)
		suffix, ok := strings.CutPrefix(text(reference, "name"), cronJob+"-")
		if minute, err := strconv.ParseInt(suffix, 10, 64); ok && err == nil {
			going[minute] = true
		}
	}
	return going
}
