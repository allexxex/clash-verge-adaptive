package subbridge

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestWorkerFallbackBoundary(t *testing.T) {
	for _, base := range []string{
		"http://127.0.0.1:18770", "https://192.168.1.1", "https://rules.corp",
		"https://workers.dev", "https://private.workers.dev", "https://a.b.workers.dev.evil.test",
		"https://a.b.notworkers.dev", "https://a.b.workers.dev:8080", "https://a.b.workers.dev@bad.test",
		"https://a.b.workers.dev.", "https://a..workers.dev", "https://a.b.c.workers.dev",
	} {
		if workerHost(base) != "" {
			t.Fatalf("unsafe second route for %s", base)
		}
	}
	if workerHost("https://My-Worker.test.workers.dev:443/sub") != "my-worker.test.workers.dev" {
		t.Fatal("valid HTTPS Worker was not recognized")
	}
}

func TestWorkerFallbackBeforeSending(t *testing.T) {
	const host = "rules.account.workers.dev"
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(1), DNSNames: []string{host},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	raw, err := x509.CreateCertificate(rand.Reader, cert, cert, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(raw)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(leaf)
	var gets, puts, direct, node atomic.Int32
	var dropWrite atomic.Bool
	site, _ := newTestSite(t)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS == nil || r.TLS.ServerName != host || r.Host != host {
			t.Error("incorrect HTTPS origin")
		}
		if r.Method == "GET" {
			gets.Add(1)
		}
		if r.Method == "PUT" {
			puts.Add(1)
			if dropWrite.Load() {
				panic(http.ErrAbortHandler)
			}
		}
		site.ServeHTTP(w, r)
	}))
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{{Certificate: [][]byte{raw}, PrivateKey: key}}}
	srv.StartTLS()
	defer srv.Close()

	var changed atomic.Bool
	p := fixturePublisher(t, func() string {
		if changed.Load() {
			return ""
		}
		return testScope
	})
	tr := p.client.Transport.(*http.Transport)
	tr.TLSClientConfig = &tls.Config{RootCAs: roots}
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		direct.Add(1)
		return nil, context.DeadlineExceeded
	}
	var switchDuringDial atomic.Bool
	p.SetWorkerDialer(func(ctx context.Context, bound, addr string) (net.Conn, error) {
		node.Add(1)
		if bound != testScope || addr != host+":443" {
			return nil, errors.New("wrong node or host")
		}
		changed.Store(switchDuringDial.Load())
		return (&net.Dialer{}).DialContext(ctx, "tcp", srv.Listener.Addr().String())
	})
	doAction(t, p, remoteAction("https://"+host))
	doAction(t, p, Action{Action: "bind", Scope: testScope})
	p.Observe(testScope, "learned.example", 443, true)
	publish := Action{Action: "publish", Scope: testScope}
	doAction(t, p, publish)
	if gets.Load() != 1 || puts.Load() != 1 || node.Load() != 1 || direct.Load() != 1 {
		t.Fatal("expected one TLS tunnel for GET and PUT")
	}

	dropWrite.Store(true)
	p.Observe(testScope, "next.example", 443, true)
	if p.Action(publish) == nil || gets.Load() != 2 || puts.Load() != 2 || p.data.Version != 1 {
		t.Fatal("lost acknowledgement must not retry a write or advance receipt")
	}
	switchDuringDial.Store(true)
	if !errors.Is(p.Action(publish), errScope) || gets.Load() != 2 {
		t.Fatal("sent credentials after scope change")
	}
	changed.Store(false)
	switchDuringDial.Store(false)
	tr.TLSClientConfig = &tls.Config{RootCAs: x509.NewCertPool()}
	if err := p.Action(publish); err == nil || !strings.Contains(err.Error(), "证书") || gets.Load() != 2 {
		t.Fatal("untrusted TLS endpoint received credentials or certificate error missing")
	}
}
