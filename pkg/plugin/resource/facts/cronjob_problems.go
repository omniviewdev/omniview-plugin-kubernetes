package facts

import (
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // a CronJob names its time zone, and not every host has the list of them

	resource "github.com/omniviewdev/plugin-sdk/pkg/resource/v2"
	cron "github.com/robfig/cron/v3"
)

// cronJobProblems puts a CronJob that does not succeed: a run that was due after its last success, and before the latest one, is over. The object holds the time
// of its latest run only, so the schedule says which runs were due before it, and status.active which of them still go. It is worked out from the object alone.
//
// One failed run is not told until the next one is due, a run that still goes is waited for, and so is one that the controller held back for it. A CronJob that
// never succeeded counts from the first run that was due after it was made.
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
	schedule, ok := cronSchedule(spec)
	if !ok {
		unknown()
		return
	}
	first := runAfter(schedule, after, latest)
	if first.IsZero() || !first.Before(latest) {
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
	going := activeRuns(status, text(metadata, "name"))
	for !run.IsZero() && run.Before(latest) && going[run.Unix()/60] {
		run = schedule.Next(run)
	}
	if run.IsZero() || !run.Before(latest) {
		return
	}
	putProblem(facts, LastRun, map[string]string{"since": first.UTC().Format(time.RFC3339)})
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
