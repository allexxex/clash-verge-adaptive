// rule-site runs a single-writer rule origin behind a TLS reverse proxy.
// There is no public index, upload form, access log or list of subscribers.
package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/metacubex/mihomo/component/subbridge"
)

type config struct {
	Base   string `json:"base"`
	Listen string `json:"listen"`
	Write  string `json:"writeToken"`
	Read   string `json:"readToken"`
}

func run() error {
	path := flag.String("config", "rule-site.json", "private JSON configuration file")
	initBase := flag.String("init", "", "create private config with new tokens for this public HTTPS base URL and exit")
	addr := flag.String("listen", "127.0.0.1:18687", "loopback listen address for -init")
	flag.Parse()
	abs, e := filepath.Abs(*path)
	if e != nil {
		return errors.New("invalid configuration path")
	}
	var cfg config
	if *initBase != "" {
		cfg.Base = strings.TrimRight(*initBase, "/")
		cfg.Listen = *addr
		for _, field := range []*string{&cfg.Write, &cfg.Read} {
			var b [32]byte
			if _, err := rand.Read(b[:]); err != nil {
				return errors.New("cannot generate secret")
			}
			*field = hex.EncodeToString(b[:])
		}
	} else {
		f, e := os.Open(abs)
		if e != nil {
			return errors.New("cannot read server config; initialize it with -init")
		}
		defer f.Close()
		info, e := f.Stat()
		if e != nil || !info.Mode().IsRegular() || info.Size() > 16384 {
			return errors.New("invalid server config")
		}
		decoder := json.NewDecoder(f)
		decoder.DisallowUnknownFields()
		if decoder.Decode(&cfg) != nil || decoder.Decode(new(any)) != io.EOF {
			return errors.New("invalid configuration JSON")
		}
	}
	if subbridge.ValidateSite(cfg.Base, cfg.Write, cfg.Read) != nil {
		return errors.New("invalid public URL or tokens")
	}
	host, _, e := net.SplitHostPort(cfg.Listen)
	if e != nil || !net.ParseIP(host).IsLoopback() {
		return errors.New("use a literal loopback address behind an HTTPS reverse proxy")
	}
	if *initBase != "" {
		b, _ := json.MarshalIndent(cfg, "", "  ")
		f, e := os.OpenFile(abs, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			return errors.New("cannot create private config (will not overwrite)")
		}
		_, e = f.Write(append(b, '\n'))
		closeErr := f.Close()
		if e != nil || closeErr != nil {
			return errors.New("cannot save private config")
		}
		fmt.Println("Private configuration created. Restrict access to the service account. Do not serve this directory.")
		return nil
	}
	h, e := subbridge.NewSite(abs+".state", cfg.Write, cfg.Read, cfg.Base)
	if e != nil {
		return errors.New("cannot restore rule website; inspect the protected state file")
	}
	server := &http.Server{Handler: h, Addr: cfg.Listen, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 25 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: 45 * time.Second, MaxHeaderBytes: 16384}
	fmt.Println("Starting private rule origin on", cfg.Listen)
	return server.ListenAndServe()
}
func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
