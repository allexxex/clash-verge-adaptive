package subbridge

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestDisableCancelsUploadAndRejectsStaleWriters(t *testing.T) {
	received := make(chan struct{}, 1)
	var puts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "PUT" {
			puts.Add(1)
			return
		}
		select {
		case received <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
		case <-time.After(4 * time.Second):
		}
	}))
	defer srv.Close()
	p := fixturePublisher(t, func() string { return testScope })
	doAction(t, p, remoteAction(srv.URL))
	doAction(t, p, Action{Action: "bind", Scope: testScope})
	p.Observe(testScope, "cancel.example", 443, true)
	p.Start()
	done := make(chan error, 1)
	go func() { done <- p.Action(Action{Action: "publish", Scope: testScope}) }()
	select {
	case <-received:
	case <-time.After(5 * time.Second):
		t.Fatal("never reached test site")
	}
	start := time.Now()
	if err := p.Disable(); err != nil {
		t.Fatal(err)
	}
	if time.Since(start) > 2*time.Second || <-done == nil || puts.Load() != 0 {
		t.Fatal("ongoing publication was not cancelled")
	}
	if p.Scheduled() || p.Action(remoteAction(srv.URL)) == nil {
		t.Fatal("stale admin session still active")
	}
	if _, err := p.ManagerEdit(0, testScope, "cancel.example", 443, "PROXY"); err == nil {
		t.Fatal("stale private pipe edit accepted")
	}
	p.tick(time.Now().Add(time.Hour))
	if puts.Load() != 0 {
		t.Fatal("upload after disable")
	}
	restored, err := OpenPublisher(p.file, p.data.Local.Base, p.scope)
	if err != nil {
		t.Fatal(err)
	}
	if restored.Scheduled() || len(restored.ManagerLearned(testScope)) != 1 {
		t.Fatal("disable lost data or authorized another upload")
	}
}

func TestNormalClosePreservesScheduleExplicitRestartPauses(t *testing.T) {
	p := fixturePublisher(t, func() string { return testScope })
	doAction(t, p, Action{Action: "settings", UploadMinutes: 17, PullMinutes: 60, Enabled: true})
	p.Start()
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	q, err := OpenPublisher(p.file, p.data.Local.Base, p.scope)
	if err != nil || !q.Scheduled() {
		t.Fatal("normal shutdown disabled user schedule", err)
	}
	if err = q.PauseBeforeStart(); err != nil || q.Scheduled() {
		t.Fatal("manual reenable resumed upload", err)
	}
	if q.data.Upload != 17 || q.data.Pull != 60 {
		t.Fatal("period settings lost")
	}
}
