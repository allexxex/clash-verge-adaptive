package subbridge

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type workerDialer func(ctx context.Context, bound, address string) (net.Conn, error)

// SetWorkerDialer is called once by the desktop controller before Start.
func (p *Publisher) SetWorkerDialer(dial workerDialer) { p.dialWorker = dial }

var errWorkerRoute = errors.New("直连和手选节点均无法连接订阅站点，请检查该节点和网站地址后重试")

func originError(err error) error {
	// HTTP errors may contain a URL or proxy credentials.
	var certificate *tls.CertificateVerificationError
	var dns *net.DNSError
	switch {
	case errors.Is(err, errScope):
		return errScope
	case errors.As(err, &certificate):
		return errors.New("网站 HTTPS 证书验证失败，请检查网站地址和系统时间")
	case errors.Is(err, errWorkerRoute):
		return errWorkerRoute
	case errors.As(err, &dns):
		return errors.New("无法解析订阅站点域名，请检查网站地址和 DNS")
	case errors.Is(err, context.DeadlineExceeded):
		return errors.New("订阅站点响应超时，请检查网站和网络后重试")
	default:
		return errors.New("订阅站点连接中断，请检查 HTTPS 和网络后重试")
	}
}

// A private origin (including a private HTTPS domain) must not be disclosed
// to a proxy. Only the public Workers service gets an automatic second path.
func workerHost(base string) string {
	u, err := url.Parse(base)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Port() != "" && u.Port() != "443" {
		return ""
	}
	host := strings.ToLower(u.Hostname())
	name, ok := strings.CutSuffix(host, ".workers.dev")
	if !ok || strings.Count(name, ".") != 1 {
		return ""
	}
	if canonical, err := renderHost(host); err != nil || canonical != host {
		return ""
	}
	return host
}

func (p *Publisher) originClient(ctx context.Context, base, bound string) *http.Client {
	host := workerHost(base)
	if p.dialWorker == nil || host == "" || bound == "" || p.scope() != bound {
		return p.client
	}
	// Keep the GET and its write together, never pooling a tunnel across
	// different nodes, networks or account changes.
	client := *p.client
	tr := p.client.Transport.(*http.Transport).Clone()
	client.Transport = tr
	tr.DialTLSContext = func(_ context.Context, network, address string) (net.Conn, error) {
		if network != "tcp" || !strings.EqualFold(address, host+":443") {
			return nil, errWorkerRoute
		}
		// A dial can outlive a cancelled net/http request. Bound both attempts
		// to this publication. Only TLS handshakes can try a second route.
		directCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		conn, err := tr.DialContext(directCtx, network, address)
		if err == nil {
			conn, err = originTLS(directCtx, conn, host, tr.TLSClientConfig)
		}
		cancel()
		if err != nil {
			if ctx.Err() != nil || p.scope() != bound {
				return nil, errScope
			}
			nodeCtx, stop := context.WithTimeout(ctx, 7*time.Second)
			defer stop()
			conn, err = p.dialWorker(nodeCtx, bound, address)
			if err != nil || conn == nil {
				if conn != nil {
					_ = conn.Close()
				}
				return nil, errWorkerRoute
			}
			conn, err = originTLS(nodeCtx, conn, host, tr.TLSClientConfig)
			if err != nil {
				return nil, errors.Join(errWorkerRoute, err)
			}
		}
		if ctx.Err() != nil || p.scope() != bound {
			_ = conn.Close()
			return nil, errScope
		}
		return conn, nil
	}
	return &client
}

func originTLS(ctx context.Context, conn net.Conn, host string, config *tls.Config) (net.Conn, error) {
	cfg := &tls.Config{ServerName: host}
	if config != nil {
		cfg.RootCAs = config.RootCAs
	}
	secure := tls.Client(conn, cfg)
	if err := secure.HandshakeContext(ctx); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return secure, nil
}
