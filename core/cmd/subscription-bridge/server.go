// Package bridgeweb connects the optional local publisher to the desktop core.
package bridgeweb

import (
	"crypto/subtle"
	"embed"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/metacubex/mihomo/component/subbridge"
)

//go:embed web/*
var web embed.FS

func listen(key, def string) (net.Listener, error) {
	port := os.Getenv(key)
	if port == "" {
		port = def
	}
	n, err := strconv.Atoi(port)
	if err != nil || n < 1 || n > 65535 {
		return nil, errors.New("invalid publishing port")
	}
	return net.Listen("tcp4", net.JoinHostPort("127.0.0.1", port))
}
func serve(l net.Listener, h http.Handler) *http.Server {
	s := &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, WriteTimeout: 40 * time.Second, IdleTimeout: 45 * time.Second, MaxHeaderBytes: 16384}
	go func() { _ = s.Serve(l) }()
	return s
}
func handler(p *subbridge.Publisher, auth *access) http.Handler {
	host := auth.host
	files, _ := fs.Sub(web, "web")
	static := http.FileServer(http.FS(files))
	const cookie = "cva_rule_admin"
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'")
		origin := r.Header.Get("Origin")
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		if err != nil || peer != "127.0.0.1" || r.Host != host || origin != "" && origin != "http://"+host {
			http.NotFound(w, r)
			return
		}
		path := r.URL.Path
		if r.Method == "GET" && r.URL.RawQuery == "" && r.URL.RawPath == "" && auth.consume(path) {
			http.SetCookie(w, &http.Cookie{Name: cookie, Value: auth.session, HttpOnly: true, SameSite: http.SameSiteStrictMode, Path: "/"})
			http.Redirect(w, r, "/", http.StatusSeeOther)
			return
		}
		c, e := r.Cookie(cookie)
		if e != nil || subtle.ConstantTimeCompare([]byte(c.Value), []byte(auth.session)) != 1 {
			w.WriteHeader(403)
			return
		}
		if !strings.HasPrefix(path, "/api/") {
			if r.Method != "GET" || path != "/" && path != "/app.css" && path != "/app.js" {
				http.NotFound(w, r)
				return
			}
			static.ServeHTTP(w, r)
			return
		}
		if r.Header.Get("X-Bridge") != "1" && path != "/api/example.yaml" {
			w.WriteHeader(403)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		enc := json.NewEncoder(w)
		fail := func(message string) { w.WriteHeader(400); _ = enc.Encode(map[string]string{"error": message}) }
		switch r.Method + " " + path {
		case "GET /api/state":
			_ = enc.Encode(p.State())
		case "POST /api/action":
			var a subbridge.Action
			dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16384))
			dec.DisallowUnknownFields()
			if !strings.HasPrefix(r.Header.Get("Content-Type"), "application/json") || dec.Decode(&a) != nil || dec.Decode(new(any)) != io.EOF {
				fail("无效操作")
				return
			}
			if err := p.Action(a); err != nil {
				fail(err.Error())
				return
			}
			_ = enc.Encode(p.State())
		case "GET /api/links":
			links, _ := p.Links()
			links["example"] = "http://" + host + links["example"]
			_ = enc.Encode(links)
		case "GET /api/example.yaml":
			links, seconds := p.Links()
			body, err := subbridge.MihomoExample(links["direct"], links["proxy"], "手选代理组", seconds)
			if err != nil {
				fail("生成模板失败")
				return
			}
			w.Header().Set("Content-Type", "application/yaml; charset=utf-8")
			w.Header().Set("Content-Disposition", "attachment; filename=adaptive-rules.yaml")
			_, _ = w.Write(body)
		default:
			http.NotFound(w, r)
		}
	})
}
