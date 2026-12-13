package adaptivemanager

import (
	"context"
	"encoding/json"
	"io"
	"net/netip"
	"sort"
	"time"

	"github.com/metacubex/http"
	N "github.com/metacubex/mihomo/common/net"
	"github.com/metacubex/mihomo/component/ca"
	C "github.com/metacubex/mihomo/constant"
	"github.com/metacubex/tls"
)

type Sample struct {
	MS    *float64 `json:"ms,omitempty"`
	Error string   `json:"error,omitempty"`
}
type Measurement struct {
	MedianMS  *float64 `json:"medianMs,omitempty"`
	Successes int      `json:"successes"`
	Total     int      `json:"total"`
	Samples   []Sample `json:"samples"`
}
type ProbeResult struct {
	Domain string       `json:"domain"`
	Port   uint16       `json:"port"`
	At     int64        `json:"at"`
	Method string       `json:"method"`
	Direct *Measurement `json:"direct,omitempty"`
	Proxy  *Measurement `json:"proxy,omitempty"`
}

var probes = make(chan struct{}, 2)

func measure(ctx context.Context, p C.Proxy, host string, port uint16) Measurement {
	out := Measurement{Total: 3, Samples: []Sample{}}
	var values []float64
	for i := 0; i < 3; i++ {
		ms, err := measureOnce(ctx, p, host, port)
		sample := Sample{}
		if err != "" {
			sample.Error = err
		} else {
			sample.MS = &ms
			values = append(values, ms)
			out.Successes++
		}
		out.Samples = append(out.Samples, sample)
	}
	if len(values) > 0 {
		sort.Float64s(values)
		median := values[len(values)/2]
		if len(values)%2 == 0 {
			median = (values[len(values)/2-1] + median) / 2
		}
		out.MedianMS = &median
	}
	return out
}

func measureOnce(parent context.Context, p C.Proxy, host string, port uint16) (float64, string) {
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	metadata := &C.Metadata{NetWork: C.TCP, Type: C.INNER, Host: host, DstPort: port}
	if ip, err := netip.ParseAddr(host); err == nil {
		metadata.Host = ""
		metadata.DstIP = ip
	}
	start := time.Now()
	conn, err := p.DialContext(ctx, metadata)
	if err != nil {
		if conn != nil {
			_ = conn.Close()
		}
		if ctx.Err() != nil {
			return 0, "timeout"
		}
		return 0, "connect-failed"
	}
	if conn == nil {
		return 0, "connect-failed"
	}
	defer conn.Close()
	done := N.SetupContextForConn(ctx, conn)
	defer done(&err)
	if N.NeedHandshake(conn) {
		_, err = conn.Write(nil)
		if err != nil || N.NeedHandshake(conn) {
			return 0, "proxy-handshake-failed"
		}
	}
	config, err := ca.GetTLSConfig(ca.Option{TLSConfig: &tls.Config{ServerName: host}})
	if err != nil {
		return 0, "tls-config-failed"
	}
	err = tls.Client(conn, config).HandshakeContext(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return 0, "timeout"
		}
		return 0, "tls-handshake-failed"
	}
	return float64(time.Since(start).Microseconds()) / 1000, ""
}

func probe(ctx context.Context, c Command) Status {
	m := instance()
	m.mu.Lock()
	b := activeSource()
	out := m.status(b)
	m.mu.Unlock()
	fail := func(e string) Status { out.Error = e; return out }
	if b == nil {
		return fail("no-adaptive")
	}
	if c.Scope != b.id {
		return fail("scope-changed")
	}
	host := normalize(c.Domain)
	if host == "" || c.Port == 0 {
		return fail("invalid-target")
	}
	select {
	case probes <- struct{}{}:
		defer func() { <-probes }()
	default:
		return fail("probe-busy")
	}
	result := &ProbeResult{Domain: host, Port: c.Port, At: time.Now().Unix(), Method: "tls-handshake"}
	type measured struct {
		direct bool
		value  Measurement
	}
	results := make(chan measured, 2)
	count := 0
	for _, p := range b.source.ManagerProxies() {
		if p == nil {
			continue
		}
		direct := p.Name() == "DIRECT"
		if direct && !c.IncludeDirect {
			continue
		}
		count++
		go func(p C.Proxy, direct bool) { results <- measured{direct, measure(ctx, p, host, c.Port)} }(p, direct)
	}
	for i := 0; i < count; i++ {
		r := <-results
		if r.direct {
			result.Direct = &r.value
		} else {
			result.Proxy = &r.value
		}
	}
	if activeSource() != b {
		return fail("scope-changed")
	}
	out.Probe = result
	return out
}

// PrivatePipe is attached only to the Windows listener whose ACL limits it
// to its owner. It deliberately adds no route to the external HTTP controller.
func PrivatePipe(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/adaptive/manager" {
			next.ServeHTTP(w, r)
			return
		}
		if r.Method != http.MethodPost || r.URL.RawQuery != "" {
			http.NotFound(w, r)
			return
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 128<<10))
		dec.DisallowUnknownFields()
		var c Command
		if dec.Decode(&c) != nil || dec.Decode(new(any)) != io.EOF {
			http.Error(w, "invalid request", http.StatusBadRequest)
			return
		}
		if c.Action == "status" {
			recording.Store(true)
		}
		var out Status
		if c.Action == "probe" {
			out = probe(r.Context(), c)
		} else {
			out = instance().execute(c)
		}
		if c.Action != "probe" {
			includeLearned(&out)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_ = json.NewEncoder(w).Encode(out)
	})
}
