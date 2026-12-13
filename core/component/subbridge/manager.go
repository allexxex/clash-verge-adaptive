package subbridge

import "errors"

type ManagerRule struct {
	Rule
	UpdatedAt int64
}

// ManagerState reads the same manual entries used by routing and publishing.
func (p *Publisher) ManagerState(scope string) (uint64, []ManagerRule) {
	p.mu.Lock()
	defer p.mu.Unlock()
	rows := []ManagerRule{}
	for _, d := range p.data.Records[scope] {
		if d.Manual != "" {
			rows = append(rows, ManagerRule{Rule{d.Host, d.Port, d.Manual}, d.ManualUpdated})
		}
	}
	return p.data.ManualRevision, rows
}

// ManagerEdit serializes the manager's optimistic write with the publishing UI.
func (p *Publisher) ManagerEdit(revision uint64, scope, host string, port uint16, path string) (string, error) {
	p.ops.Lock()
	defer p.ops.Unlock()
	if p.lifetime.Err() != nil {
		return "", errors.New("publisher-unavailable")
	}
	p.mu.Lock()
	d := p.data.Records[scope][key(host, port)]
	previous := d.Manual
	if d.Withdrawn {
		previous = "WITHDRAW"
	}
	valid := revision == p.data.ManualRevision
	p.mu.Unlock()
	if !valid {
		return "", errors.New("revision-conflict")
	}
	if path == "" {
		path = "REMOVE"
	}
	action := "rule"
	if path == "WITHDRAW" {
		action = "withdraw"
	}
	if err := p.commit(Action{Action: action, Scope: scope, Host: host, Port: port, Path: path}, p.scope()); err != nil {
		if errors.Is(err, errScope) {
			return "", errors.New("scope-changed")
		}
		return "", err
	}
	return previous, nil
}

func (p *Publisher) ManagerLearned(scope string) []Rule {
	p.mu.Lock()
	defer p.mu.Unlock()
	rows := []Rule{}
	for _, d := range p.data.Records[scope] {
		r, _ := d.effective()
		rows = append(rows, r)
	}
	return rows
}

func IsProtected(host string) bool { return protected(host) }
