package adaptivemanager

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

const historyLifetime = 72 * time.Hour
const maxHistoryBytes = 40 << 20

type storedRow struct {
	Scope string `json:"scope"`
	Row   Row    `json:"row"`
}

type historyState struct {
	Version int         `json:"version"`
	Rows    []storedRow `json:"rows"`
}

func historyKey(scope, domain, network, path string, port uint16) string {
	value, _ := json.Marshal([]any{scope, domain, network, processPath(path), port})
	return string(value)
}

func (m *manager) historyPath() string {
	return filepath.Join(filepath.Dir(m.path), "adaptive-connection-history.bin")
}

func (m *manager) loadHistory() {
	info, err := os.Stat(m.historyPath())
	if errors.Is(err, os.ErrNotExist) {
		return
	}
	if err != nil || info.Size() > maxHistoryBytes {
		m.historyError = "history-unavailable"
		return
	}
	data, err := os.ReadFile(m.historyPath())
	if err != nil {
		m.historyError = "history-unavailable"
		return
	}
	plain, err := unsealHistory(data)
	var state historyState
	if err != nil || len(plain) > maxHistoryBytes || json.Unmarshal(plain, &state) != nil || state.Version != 1 || len(state.Rows) > 1000 {
		m.historyError = "history-unavailable"
		return
	}
	for _, stored := range state.Rows {
		r := stored.Row
		r.Scope = stored.Scope
		if r.Scope == "" || r.Domain == "" || normalize(r.Domain) != r.Domain || r.Port == 0 || (r.Network != "tcp" && r.Network != "udp") || r.Count == 0 || r.LastSeen <= 0 || len(r.ProcessPath) > 32768 {
			m.history = make(map[string]Row)
			m.historyError = "history-unavailable"
			return
		}
		m.history[historyKey(r.Scope, r.Domain, r.Network, r.ProcessPath, r.Port)] = r
	}
	if m.pruneHistoryLocked() {
		m.scheduleHistoryLocked()
	} else {
		m.scheduleExpiryLocked()
	}
}

func (m *manager) pruneHistoryLocked() bool {
	changed := false
	cutoff := m.now().Add(-historyLifetime).Unix()
	for key, r := range m.history {
		if r.LastSeen <= cutoff {
			delete(m.history, key)
			changed = true
		}
	}
	m.historyDirty = m.historyDirty || changed
	return changed
}

func (m *manager) scheduleHistoryLocked() {
	if m.historyTimer == nil || time.Until(m.historyDue) > 3*time.Second {
		if m.historyTimer != nil {
			m.historyTimer.Stop()
		}
		m.historyDue = time.Now().Add(3 * time.Second)
		m.historyTimer = time.AfterFunc(3*time.Second, m.flushHistory)
	}
}

func (m *manager) scheduleExpiryLocked() {
	if m.historyTimer == nil && len(m.history) > 0 {
		m.historyDue = time.Now().Add(time.Minute)
		m.historyTimer = time.AfterFunc(time.Minute, m.flushHistory)
	}
}

func (m *manager) historySnapshotLocked() historyState {
	state := historyState{Version: 1, Rows: []storedRow{}}
	for _, r := range m.history {
		state.Rows = append(state.Rows, storedRow{r.Scope, r})
	}
	return state
}

func (m *manager) writeHistory(state historyState) error {
	plain, err := json.Marshal(state)
	if err != nil {
		return err
	}
	if len(plain) > maxHistoryBytes {
		return errors.New("history-too-large")
	}
	data, err := sealHistory(plain)
	if err != nil {
		return err
	}
	if len(data) > maxHistoryBytes {
		return errors.New("history-too-large")
	}
	path := m.historyPath()
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".adaptive-history-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if err = f.Chmod(0600); err == nil {
		_, err = f.Write(data)
	}
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func (m *manager) flushHistory() {
	m.historyWrite.Lock()
	defer m.historyWrite.Unlock()
	m.mu.Lock()
	if m.historyTimer != nil {
		m.historyTimer.Stop()
		m.historyTimer = nil
	}
	m.pruneHistoryLocked()
	if m.historyError == "history-unavailable" {
		m.mu.Unlock()
		return
	}
	if !m.historyDirty {
		m.scheduleExpiryLocked()
		m.mu.Unlock()
		return
	}
	state := m.historySnapshotLocked()
	m.historyDirty = false
	m.mu.Unlock()
	err := m.writeHistory(state)
	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil {
		m.historyError = "history-write-failed"
		m.historyDirty = true
	} else {
		m.historyError = ""
	}
	// Expired observations are removed even while the application is idle.
	m.scheduleExpiryLocked()
}

func Flush() {
	if Recording() {
		instance().flushHistory()
	}
}

func (m *manager) clearHistory(c Command) Status {
	m.historyWrite.Lock()
	defer m.historyWrite.Unlock()
	m.mu.Lock()
	b := activeSource()
	out := m.status(b)
	fail := func(e string) Status { out.Error = e; m.mu.Unlock(); return out }
	if b == nil {
		return fail("no-adaptive")
	}
	if c.Scope != b.id {
		return fail("scope-changed")
	}
	if c.Revision == nil || *c.Revision != out.Revision {
		return fail("revision-conflict")
	}
	for key, r := range m.history {
		if r.Scope == b.id {
			delete(m.history, key)
		}
	}
	m.historyDirty = false
	state := m.historySnapshotLocked()
	if m.historyTimer != nil {
		m.historyTimer.Stop()
		m.historyTimer = nil
	}
	m.mu.Unlock()
	err := m.writeHistory(state)
	m.mu.Lock()
	defer m.mu.Unlock()
	if err != nil {
		m.historyError = "history-write-failed"
		m.historyDirty = true
		m.scheduleHistoryLocked()
	} else {
		m.historyError = ""
	}
	out = m.status(activeSource())
	if err != nil {
		out.Error = "history-write-failed"
	}
	return out
}
