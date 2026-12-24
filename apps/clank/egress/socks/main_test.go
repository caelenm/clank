package main

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

// fakeSocks is a SOCKS5 proxy that sends every connection to backend and records what was asked for.
type fakeSocks struct {
	addr     string
	target   atomic.Value
	accepted atomic.Int32
}

func startSocks(t *testing.T, backend, user, pass string) *fakeSocks {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	s := &fakeSocks{addr: l.Addr().String()}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			s.accepted.Add(1)
			go s.serve(c, backend, user, pass)
		}
	}()
	return s
}

func (s *fakeSocks) serve(c net.Conn, backend, user, pass string) {
	defer c.Close()
	r := bufio.NewReader(c)
	read := func(n int) []byte { b := make([]byte, n); io.ReadFull(r, b); return b }
	methods := read(int(read(2)[1]))
	want := byte(0)
	if user != "" {
		want = 2
	}
	if !slices.Contains(methods, want) {
		c.Write([]byte{5, 0xff})
		return
	}
	c.Write([]byte{5, want})
	if want == 2 {
		u := string(read(int(read(2)[1])))
		p := string(read(int(read(1)[0])))
		if u != user || p != pass {
			c.Write([]byte{1, 1})
			return
		}
		c.Write([]byte{1, 0})
	}
	head := read(4)
	if head[3] != 1 {
		s.target.Store("not an IPv4 address")
		c.Write([]byte{5, 8, 0, 1, 0, 0, 0, 0, 0, 0})
		return
	}
	ip, port := read(4), read(2)
	s.target.Store(netip.AddrPortFrom(netip.AddrFrom4([4]byte(ip)), uint16(port[0])<<8|uint16(port[1])).String())
	up, err := net.Dial("tcp", backend)
	if err != nil {
		c.Write([]byte{5, 5, 0, 1, 0, 0, 0, 0, 0, 0})
		return
	}
	defer up.Close()
	c.Write([]byte{5, 0, 0, 1, 0, 0, 0, 0, 0, 0})
	go func() { io.Copy(up, r); up.(*net.TCPConn).CloseWrite() }()
	io.Copy(c, up)
}

// proxied returns a client that goes through the forwarder, which uses the SOCKS5 proxy at addr.
func proxied(t *testing.T, addr, user, pass string, names map[string]string, base *http.Transport) *http.Client {
	t.Helper()
	file := filepath.Join(t.TempDir(), "socks.json")
	if addr != "" {
		host, port, _ := net.SplitHostPort(addr)
		data, _ := json.Marshal(map[string]any{"host": host, "port": json.Number(port), "username": user, "password": pass})
		if err := os.WriteFile(file, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	f := &forwarder{configFile: file, lookup: func(_ context.Context, host string) ([]netip.Addr, error) {
		var out []netip.Addr
		for _, ip := range strings.Fields(names[host]) {
			out = append(out, netip.MustParseAddr(ip))
		}
		return out, nil
	}}
	server := httptest.NewServer(f.handler())
	t.Cleanup(server.Close)
	u, _ := url.Parse(server.URL)
	if base == nil {
		base = &http.Transport{}
	}
	base.Proxy = http.ProxyURL(u)
	return &http.Client{Transport: base}
}

func get(t *testing.T, c *http.Client, url string) (int, string) {
	t.Helper()
	res, err := c.Get(url)
	if err != nil {
		return 0, err.Error()
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, string(body)
}

var names = map[string]string{"site.test": "93.184.216.34", "mixed.test": "93.184.216.34 192.168.1.1", "lan.test": "10.0.0.5"}

func TestPlainHTTP(t *testing.T) {
	var headers http.Header
	site := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		headers = r.Header.Clone()
		io.WriteString(w, r.Host+r.URL.Path)
	}))
	defer site.Close()
	s := startSocks(t, site.Listener.Addr().String(), "", "")
	if code, body := get(t, proxied(t, s.addr, "", "", names, nil), "http://site.test/page"); code != 200 || body != "site.test/page" {
		t.Fatalf("got %d %q", code, body)
	}
	if got := s.target.Load(); got != "93.184.216.34:80" {
		t.Errorf("the proxy was asked for %v, not the checked address", got)
	}
	if headers.Get("X-Forwarded-For") != "" {
		t.Error("the site was told the client's address")
	}
}

func TestTunnelWithSignIn(t *testing.T) {
	site := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "secure") }))
	defer site.Close()
	s := startSocks(t, site.Listener.Addr().String(), "me", "p@ss:word")
	tr := site.Client().Transport.(*http.Transport).Clone()
	tr.TLSClientConfig.ServerName = "example.com"
	if code, body := get(t, proxied(t, s.addr, "me", "p@ss:word", names, tr.Clone()), "https://site.test/"); code != 200 || body != "secure" {
		t.Fatalf("got %d %q", code, body)
	}
	if got := s.target.Load(); got != "93.184.216.34:443" {
		t.Errorf("the proxy was asked for %v", got)
	}
	if code, body := get(t, proxied(t, s.addr, "me", "wrong", names, tr.Clone()), "https://site.test/"); code != 0 || !strings.Contains(body, "Bad Gateway") {
		t.Errorf("wrong password: got %d %q", code, body)
	}
}

func TestPrivateAddressesNeverReachTheProxy(t *testing.T) {
	s := startSocks(t, "127.0.0.1:1", "", "")
	c := proxied(t, s.addr, "", "", names, nil)
	for _, u := range []string{"http://lan.test/", "http://mixed.test/", "http://192.168.1.1/", "http://127.0.0.1:3129/", "http://[::1]/", "http://[::ffff:10.0.0.1]/"} {
		if code, body := get(t, c, u); code != 403 {
			t.Errorf("%s: got %d %q", u, code, body)
		}
	}
	if n := s.accepted.Load(); n != 0 {
		t.Errorf("the SOCKS5 proxy got %d connection(s)", n)
	}
}

func TestNoProxyMeansNoConnection(t *testing.T) {
	var hits atomic.Int32
	site := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	defer site.Close()
	for name, addr := range map[string]string{"not set": "", "not running": "127.0.0.1:1"} {
		if code, _ := get(t, proxied(t, addr, "", "", names, nil), "http://site.test/"); code != 502 {
			t.Errorf("%s: got %d", name, code)
		}
	}
	if hits.Load() != 0 {
		t.Error("a request went out without the proxy")
	}
}

func TestPrivateRangesMatchSquid(t *testing.T) {
	conf, err := os.ReadFile("../squid.conf")
	if err != nil {
		t.Skip("squid.conf isn't here")
	}
	var squid []string
	for line := range strings.Lines(string(conf)) {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "acl private_dst dst "); ok {
			for _, s := range strings.Fields(rest) {
				if !strings.Contains(s, "/") {
					s += "/128"
				}
				squid = append(squid, netip.MustParsePrefix(s).String())
			}
		}
	}
	var ours []string
	for _, p := range privateRanges {
		ours = append(ours, p.String())
	}
	slices.Sort(squid)
	slices.Sort(ours)
	if !slices.Equal(squid, ours) {
		t.Errorf("squid.conf: %v\nmain.go:   %v", squid, ours)
	}
}
