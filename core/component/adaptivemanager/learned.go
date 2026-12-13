package adaptivemanager

import (
	"sort"
	"strings"
)

func includeLearned(out *Status) {
	if !out.Active || out.Error != "" {
		return
	}
	p := publisher.Load()
	if p == nil {
		return
	}
	targets := p.ManagerLearned(out.Scope)
	if len(targets) == 0 {
		return
	}
	type endpoint struct {
		domain string
		port   uint16
	}
	seen := make(map[endpoint]bool, len(out.History))
	for _, r := range out.History {
		if strings.EqualFold(r.Network, "tcp") {
			seen[endpoint{r.Domain, r.Port}] = true
		}
	}
	for _, x := range targets {
		if !seen[endpoint{x.Host, x.Port}] {
			out.History = append(out.History, Row{Domain: x.Host, Port: x.Port, Network: "tcp", Chosen: x.Path, Decision: "published-rule"})
		}
	}
	sort.SliceStable(out.History, func(i, j int) bool { return historyLess(out.History[i], out.History[j]) })
}
