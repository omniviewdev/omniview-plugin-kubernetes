package launch

import (
	"path/filepath"
	"slices"
	"strings"
)

// process is one of the system. group is 0 where there are none.
type process struct {
	pid, parent, group int
	// command is its program with its arguments, as far as the system tells them.
	command []string
}

var (
	// passes are programs that run another one for what they were asked: the login goes on in that.
	passes = []string{"sh", "bash", "dash", "zsh", "ksh", "ash", "fish", "busybox", "cmd", "powershell", "pwsh", "kubectl"}
	// shows are what a program shows a page with, and parts of the names of browsers.
	shows = []string{
		"open", "xdg-open", "x-www-browser", "www-browser", "sensible-browser", "gio", "gvfs-open", "gnome-open", "kde-open", "kde-open5", "exo-open", "wslview", "rundll32", "explorer", "start",
	}
	browsers = []string{"browser", "chrom", "firefox", "msedge", "microsoft-edge", "safari", "brave", "opera", "vivaldi", "epiphany", "konqueror", "falkon", "librewolf", "waterfox", "iexplore"}
)

// going is the login program and what is plainly the login going on: the children of a shell or of kubectl, and theirs where they are one too. What else it
// started stays, and so does all that shows a page: nobody's browser is closed. A child that holds a port that way can have the next login fail, which says so.
func going(all []process, program int) []int {
	found := []int{program}
	at := slices.IndexFunc(all, func(p process) bool { return p.pid == program })
	if at < 0 {
		return found
	}
	group := all[at].group
	for i := 0; i < len(found); i++ {
		at := slices.IndexFunc(all, func(p process) bool { return p.pid == found[i] })
		if !slices.Contains(passes, nameOf(all[at].command, 0)) {
			continue
		}
		for _, p := range all {
			if p.parent == found[i] && p.group == group && !slices.Contains(found, p.pid) && !showsPage(p.command) {
				found = append(found, p.pid)
			}
		}
	}
	return found
}

// showsPage also knows a script, which is the first argument of its shell.
func showsPage(command []string) bool {
	return slices.ContainsFunc([]string{nameOf(command, 0), nameOf(command, 1)}, func(name string) bool {
		return slices.Contains(shows, name) || slices.ContainsFunc(browsers, func(part string) bool { return strings.Contains(name, part) })
	})
}

func nameOf(command []string, at int) string {
	if at >= len(command) {
		return ""
	}
	name := command[at][strings.LastIndexAny(command[at], `/\`)+1:]
	name = strings.TrimPrefix(strings.ToLower(name), "-") // A login shell has one before its name.
	return strings.TrimSuffix(name, filepath.Ext(name))
}
