package releases

// Installed is every release that this connection follows at the moment, as far as its records were read. It asks the
// cluster nothing. all says that no release can be missing, and followed that anybody follows them.
func (s *Stores) Installed() (rows []Release, all, followed bool) {
	rows, all, followed = s.installed()
	more, _, _ := s.second.installed()
	return append(rows, more...), all, followed
}

func (r *Reader) installed() (rows []Release, all, followed bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	seen := make(map[Key]bool)
	unread := false
	for f := range r.follows {
		if !f.live {
			continue
		}
		followed = true
		all = all || f.scope.covers(Scope{})
		for k, stored := range f.marks {
			if seen[k] {
				continue
			}
			seen[k] = true
			row := r.shown(k, stored)
			if row.Payload != PayloadRead {
				unread = true
				continue
			}
			rows = append(rows, row.Release)
		}
	}
	return rows, all && !unread, followed && (len(rows) != 0 || !unread)
}
