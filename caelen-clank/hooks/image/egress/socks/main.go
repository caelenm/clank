// clank-socks sends the agent's public web traffic through the user's SOCKS5 proxy (Settings →
// Internet & sandbox). Squid can't speak SOCKS, so when the setting is on, the gateway's rules make
// this Squid's parent proxy: Squid decides what is allowed, then hands the request over here.
//
// It listens on loopback inside the egress container only, and reads the proxy's address from the
// file the gateway writes. There is no direct route: with no proxy set, or one that doesn't
// answer, the request fails.
//
// Names are looked up here and the proxy is given the address, not the name. Squid has already
// refused names that resolve to a private address, but a hostile name can answer differently the
// second time, and a proxy on the LAN would then open the LAN to the agent.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"os"
	"strconv"
	"time"
)

const (
	listenAddr  = "127.0.0.1:3129"
	dialTimeout = 30 * time.Second
	// Addresses of one name to try before giving up.
	maxAddresses = 3
)

// The same list as private_dst in ../squid.conf (main_test.go compares them).
var privateRanges = parsePrefixes(
	"0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
	"192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4",
	"::/128", "::1/128", "64:ff9b::/96", "64:ff9b:1::/48", "100::/64", "2001:db8::/32", "fc00::/7", "fe80::/10", "ff00::/8",
)

var errPrivate = errors.New("private addresses are blocked")

type config struct {
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username"`
	Password string `json:"password"`
}

type forwarder struct {
	configFile string
	lookup     func(ctx context.Context, host string) ([]netip.Addr, error)
}

func parsePrefixes(list ...string) []netip.Prefix {
	out := make([]netip.Prefix, len(list))
	for i, s := range list {
		out[i] = netip.MustParsePrefix(s)
	}
	return out
}

func isPrivate(ip netip.Addr) bool {
	ip = ip.Unmap().WithZone("")
	for _, p := range privateRanges {
		if p.Contains(ip) {
			return true
		}
	}
	return false
}

// Read for every connection, so a change in Settings applies at once.
func (f *forwarder) config() (config, error) {
	var c config
	data, err := os.ReadFile(f.configFile)
	if err != nil {
		return c, errors.New("no SOCKS5 proxy is set")
	}
	if err := json.Unmarshal(data, &c); err != nil || c.Host == "" || c.Port < 1 || c.Port > 65535 {
		return c, errors.New("the SOCKS5 proxy setting is not valid")
	}
	return c, nil
}

// addresses resolves host, IPv4 first. One private address refuses the name, as in Squid.
func (f *forwarder) addresses(ctx context.Context, host string) ([]netip.Addr, error) {
	var found []netip.Addr
	if ip, err := netip.ParseAddr(host); err == nil {
		found = []netip.Addr{ip}
	} else if found, err = f.lookup(ctx, host); err != nil {
		return nil, err
	}
	var v4, v6 []netip.Addr
	for _, ip := range found {
		ip = ip.Unmap()
		if isPrivate(ip) {
			return nil, errPrivate
		}
		if ip.Is4() {
			v4 = append(v4, ip)
		} else {
			v6 = append(v6, ip)
		}
	}
	all := append(v4, v6...)
	if len(all) == 0 {
		return nil, fmt.Errorf("no address for %s", host)
	}
	return all[:min(len(all), maxAddresses)], nil
}

func (f *forwarder) dial(ctx context.Context, _, address string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	c, err := f.config()
	if err != nil {
		return nil, err
	}
	host, portText, err := net.SplitHostPort(address)
	if err != nil {
		return nil, err
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil {
		return nil, err
	}
	ips, err := f.addresses(ctx, host)
	if err != nil {
		return nil, err
	}
	for _, ip := range ips {
		var conn net.Conn
		if conn, err = dialSocks(ctx, c, netip.AddrPortFrom(ip, uint16(port))); err == nil {
			return conn, nil
		}
	}
	return nil, err
}

// dialSocks opens a connection to target through the SOCKS5 proxy (RFC 1928, sign-in RFC 1929).
func dialSocks(ctx context.Context, c config, target netip.AddrPort) (net.Conn, error) {
	var d net.Dialer
	conn, err := d.DialContext(ctx, "tcp", net.JoinHostPort(c.Host, strconv.Itoa(c.Port)))
	if err != nil {
		return nil, fmt.Errorf("can't reach the SOCKS5 proxy: %w", err)
	}
	if deadline, ok := ctx.Deadline(); ok {
		conn.SetDeadline(deadline)
	}
	if err := handshake(conn, c, target); err != nil {
		conn.Close()
		return nil, err
	}
	conn.SetDeadline(time.Time{})
	return conn, nil
}

func handshake(conn net.Conn, c config, target netip.AddrPort) error {
	const noAuth, userPass = 0x00, 0x02
	method := byte(noAuth)
	if c.Username != "" {
		method = userPass
	}
	if _, err := conn.Write([]byte{5, 1, method}); err != nil {
		return err
	}
	var choice [2]byte
	if _, err := io.ReadFull(conn, choice[:]); err != nil {
		return fmt.Errorf("the SOCKS5 proxy didn't answer: %w", err)
	}
	if choice[0] != 5 {
		return errors.New("that address is not a SOCKS5 proxy")
	}
	if choice[1] != method {
		return errors.New("the SOCKS5 proxy refused the sign-in method")
	}
	if method == userPass {
		if len(c.Username) > 255 || len(c.Password) > 255 {
			return errors.New("the SOCKS5 username or password is too long")
		}
		msg := append([]byte{1, byte(len(c.Username))}, c.Username...)
		msg = append(append(msg, byte(len(c.Password))), c.Password...)
		if _, err := conn.Write(msg); err != nil {
			return err
		}
		var status [2]byte
		if _, err := io.ReadFull(conn, status[:]); err != nil {
			return err
		}
		if status[1] != 0 {
			return errors.New("the SOCKS5 proxy refused the username or password")
		}
	}
	kind := byte(1)
	if target.Addr().Is6() {
		kind = 4
	}
	msg := append([]byte{5, 1, 0, kind}, target.Addr().AsSlice()...)
	if _, err := conn.Write(append(msg, byte(target.Port()>>8), byte(target.Port()))); err != nil {
		return err
	}
	var head [4]byte
	if _, err := io.ReadFull(conn, head[:]); err != nil {
		return fmt.Errorf("the SOCKS5 proxy closed the connection: %w", err)
	}
	if head[1] != 0 {
		return fmt.Errorf("the SOCKS5 proxy couldn't connect (code %d)", head[1])
	}
	// The address it connected from, which nothing here needs.
	size := int64(0)
	switch head[3] {
	case 1:
		size = 4
	case 4:
		size = 16
	case 3:
		var n [1]byte
		if _, err := io.ReadFull(conn, n[:]); err != nil {
			return err
		}
		size = int64(n[0])
	default:
		return errors.New("the SOCKS5 proxy sent an invalid answer")
	}
	_, err := io.CopyN(io.Discard, conn, size+2)
	return err
}

func fail(w http.ResponseWriter, err error) {
	status, reason := http.StatusBadGateway, "ERR_CANNOT_FORWARD"
	if errors.Is(err, errPrivate) {
		status, reason = http.StatusForbidden, "ERR_ACCESS_DENIED"
	}
	// Marks the answer as the proxy's and not the site's, as Squid does with its own error pages.
	w.Header().Set("X-Squid-Error", reason+" 0")
	http.Error(w, "clank-socks: "+err.Error(), status)
}

func (f *forwarder) tunnel(w http.ResponseWriter, r *http.Request) {
	upstream, err := f.dial(r.Context(), "tcp", r.Host)
	if err != nil {
		log.Printf("%s: %v", r.Host, err)
		fail(w, err)
		return
	}
	defer upstream.Close()
	client, buffered, err := http.NewResponseController(w).Hijack()
	if err != nil {
		fail(w, err)
		return
	}
	defer client.Close()
	if _, err := io.WriteString(client, "HTTP/1.1 200 Connection established\r\n\r\n"); err != nil {
		return
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		io.Copy(upstream, buffered)
		closeWrite(upstream)
	}()
	io.Copy(client, upstream)
	closeWrite(client)
	<-done
}

func closeWrite(c net.Conn) {
	if tcp, ok := c.(*net.TCPConn); ok {
		tcp.CloseWrite()
	}
}

func (f *forwarder) handler() http.Handler {
	plain := &httputil.ReverseProxy{
		// Squid sends the absolute URL; Rewrite (unlike Director) adds no X-Forwarded-For.
		Rewrite: func(*httputil.ProxyRequest) {},
		// No reuse: a kept connection would outlive a change of proxy.
		Transport: &http.Transport{DialContext: f.dial, DisableKeepAlives: true, DisableCompression: true},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			log.Printf("%s: %v", r.URL.Host, err)
			fail(w, err)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodConnect:
			f.tunnel(w, r)
		case r.URL.Scheme == "http" && r.URL.Host != "":
			plain.ServeHTTP(w, r)
		default:
			http.Error(w, "clank-socks: not a proxy request", http.StatusBadRequest)
		}
	})
}

func lookup(ctx context.Context, host string) ([]netip.Addr, error) {
	return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
}

func main() {
	log.SetFlags(0)
	log.SetPrefix("clank-socks: ")
	f := &forwarder{configFile: "/etc/clank-egress/socks.json", lookup: lookup}
	server := &http.Server{Addr: listenAddr, Handler: f.handler(), ReadHeaderTimeout: 30 * time.Second}
	log.Fatal(server.ListenAndServe())
}
