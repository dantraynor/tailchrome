package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"testing"
	"testing/synctest"
	"time"

	"tailscale.com/ipn"
	"tailscale.com/tailcfg"
	"tailscale.com/types/netmap"
)

func TestProxyDialAfterPeerRestart(t *testing.T) {
	for _, tc := range []struct {
		name, address                     string
		callerLimit, readyAt, wantElapsed time.Duration
		wantErr                           error
		wantCalls                         int
	}{
		{"late peer handshake", "100.96.0.1:80", 30 * time.Second, 16 * time.Second, 16 * time.Second, nil, 1},
		{"cold peer after dropped SYNs", "100.96.0.1:80", 40 * time.Second, 22 * time.Second, 22 * time.Second, nil, 2},
		{"unreachable peer", "[fd7a:115c:a1e0::1]:443", 40 * time.Second, 40 * time.Second, 33 * time.Second, context.DeadlineExceeded, 2},
		{"caller deadline during retry", "100.96.0.1:80", 19 * time.Second, 22 * time.Second, 19 * time.Second, context.DeadlineExceeded, 2},
		{"caller deadline", "100.96.0.1:80", 5 * time.Second, 16 * time.Second, 5 * time.Second, context.DeadlineExceeded, 1},
		{"subnet or LAN", "192.168.1.2:80", 30 * time.Second, 16 * time.Second, 15 * time.Second, context.DeadlineExceeded, 1},
		{"exit node traffic", "203.0.113.9:443", 30 * time.Second, 16 * time.Second, 15 * time.Second, context.DeadlineExceeded, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				ctx, cancel := context.WithTimeout(t.Context(), tc.callerLimit)
				defer cancel()
				time.Sleep(500 * time.Millisecond) // policy validation counts against the budget
				calls := 0
				target := netip.MustParseAddrPort(tc.address)
				conn, err := dialProxyTargets(ctx, start, []netip.AddrPort{target}, func(ctx context.Context, _, address string) (net.Conn, error) {
					calls++
					if address != tc.address {
						t.Errorf("dialed %q, want %q", address, tc.address)
					}
					select {
					case <-ctx.Done():
						return nil, ctx.Err()
					case <-time.After(time.Until(start.Add(tc.readyAt))):
						client, server := net.Pipe()
						server.Close()
						return client, nil
					}
				})
				if conn != nil {
					conn.Close()
				}
				synctest.Wait()
				if !errors.Is(err, tc.wantErr) || (conn != nil) != (tc.wantErr == nil) {
					t.Errorf("connected=%t, error=%v, want error=%v", conn != nil, err, tc.wantErr)
				}
				if elapsed := time.Since(start); calls != tc.wantCalls || elapsed != tc.wantElapsed {
					t.Errorf("got %d dials in %v, want %d in %v", calls, elapsed, tc.wantCalls, tc.wantElapsed)
				}
			})
		})
	}
}

func TestProxyDialMixedTargetsKeepOriginalDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		targets := []netip.AddrPort{
			netip.MustParseAddrPort("[fd7a:115c:a1e0::1]:443"),
			netip.MustParseAddrPort("10.0.0.1:443"),
		}
		_, err := dialProxyTargets(t.Context(), start, targets, func(ctx context.Context, _, _ string) (net.Conn, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		})
		if elapsed := time.Since(start); !errors.Is(err, context.DeadlineExceeded) || elapsed != 15*time.Second {
			t.Fatalf("got %v after %v, want deadline at 15s", err, elapsed)
		}
	})
}

func TestProxyDialRetryRequiresOwnTimeout(t *testing.T) {
	targets := []netip.AddrPort{netip.MustParseAddrPort("100.96.0.1:80")}
	for _, failure := range []error{errProxyDestinationDenied, context.DeadlineExceeded, context.Canceled, errors.New("connection refused")} {
		t.Run(failure.Error(), func(t *testing.T) {
			calls := 0
			_, err := dialProxyTargets(t.Context(), time.Now(), targets, func(context.Context, string, string) (net.Conn, error) {
				calls++
				return nil, failure
			})
			if calls != 1 || !errors.Is(err, failure) {
				t.Fatalf("got %d dials and %v, want one dial and %v", calls, err, failure)
			}
		})
	}
}

func TestProxyDialRetryMustPassPolicyAgain(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		target := netip.MustParseAddrPort("[fd7a:115c:a1e0::2]:443")
		start := time.Now()
		var calls int
		_, err := dialProxyTargets(t.Context(), start, []netip.AddrPort{target}, func(ctx context.Context, network, address string) (net.Conn, error) {
			calls++
			if network != "tcp" || address != target.String() {
				t.Errorf("unexpected target %s %s", network, address)
			}
			if calls == 1 {
				<-ctx.Done()
				return nil, ctx.Err()
			}
			// The session changed while the original handshake was pending.
			return nil, errProxyDestinationDenied
		})
		if calls != 2 || !errors.Is(err, errProxyDestinationDenied) || time.Since(start) != 16*time.Second {
			t.Fatalf("got %d dials and %v after %v", calls, err, time.Since(start))
		}
	})
}

func proxyPolicyMap() *netmap.NetworkMap {
	node := &tailcfg.Node{StableID: "exit", Name: "router.example.ts.net.", Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.2/32")},
		AllowedIPs: []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0"), netip.MustParsePrefix("10.20.0.0/16")}, PrimaryRoutes: []netip.Prefix{netip.MustParsePrefix("10.20.0.0/16")}}
	return &netmap.NetworkMap{Peers: []tailcfg.NodeView{node.View()}}
}

func TestProxyDestinationPolicy(t *testing.T) {
	nm := proxyPolicyMap()
	lan := []netip.Prefix{netip.MustParsePrefix("192.168.1.0/24")}
	for _, tc := range []struct {
		name, ip, exit                       string
		routes, lan, running, allowed, local bool
	}{
		{name: "tailnet", ip: "100.64.0.2", running: true, allowed: true},
		{name: "tailnet IPv6", ip: "fd7a:115c:a1e0::1", running: true, allowed: true},
		{name: "approved route", ip: "10.20.1.1", routes: true, running: true, allowed: true},
		{name: "routes disabled", ip: "10.20.1.1", running: true},
		{name: "unapproved private", ip: "10.21.1.1", routes: true, running: true},
		{name: "internet no exit", ip: "8.8.8.8", running: true},
		{name: "internet exit", ip: "8.8.8.8", exit: "exit", running: true, allowed: true},
		{name: "missing selected exit", ip: "8.8.8.8", exit: "gone", running: true},
		{name: "LAN disabled", ip: "192.168.1.10", exit: "exit", running: true},
		{name: "attached LAN", ip: "192.168.1.10", exit: "exit", lan: true, running: true, allowed: true, local: true},
		{name: "unattached LAN", ip: "192.168.2.10", exit: "exit", lan: true, running: true},
		{name: "loopback", ip: "127.0.0.1", exit: "exit", lan: true, running: true},
		{name: "mapped loopback", ip: "::ffff:127.0.0.1", exit: "exit", running: true},
		{name: "metadata", ip: "169.254.169.254", exit: "exit", running: true},
		{name: "multicast", ip: "224.0.0.1", exit: "exit", running: true},
		{name: "IPv6 linklocal", ip: "fe80::1", exit: "exit", running: true},
		{name: "stopped", ip: "100.64.0.2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			prefs := &ipn.Prefs{WantRunning: tc.running, RouteAll: tc.routes, ExitNodeID: tailcfg.StableNodeID(tc.exit), ExitNodeAllowLANAccess: tc.lan}
			got, local := proxyIPAllowed(nm, prefs, netip.MustParseAddr(tc.ip), lan)
			if got != tc.allowed || local != tc.local {
				t.Fatalf("allowed/local = %v/%v, want %v/%v", got, local, tc.allowed, tc.local)
			}
		})
	}
}

func TestProxyPolicyRejectsUnapprovedAndUnsafeRoutes(t *testing.T) {
	for _, cidr := range []string{"0.0.0.0/0", "0.0.0.0/1", "127.0.0.0/8", "169.254.0.0/16", "::/0", "fe80::/10"} {
		if safeProxyRoute(netip.MustParsePrefix(cidr)) {
			t.Errorf("accepted unsafe route %s", cidr)
		}
	}
	nm := proxyPolicyMap()
	peer := nm.Peers[0].AsStruct()
	peer.AllowedIPs = []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0")}
	nm.Peers = []tailcfg.NodeView{peer.View()}
	if approvedProxySubnet(nm, netip.MustParseAddr("10.20.1.1")) {
		t.Fatal("unapproved primary route accepted through default route")
	}
}

func TestProxyMagicDNSUsesAuthoritativeAddresses(t *testing.T) {
	nm := proxyPolicyMap()
	nm.SelfNode = (&tailcfg.Node{ID: 99, Name: "laptop.example.ts.net.", Addresses: []netip.Prefix{netip.MustParsePrefix("100.64.0.9/32")}}).View()
	for _, name := range []string{"router", "router.example.ts.net", "ROUTER.EXAMPLE.TS.NET."} {
		got := proxyMagicDNSAddresses(nm, name)
		if len(got) != 1 || got[0] != netip.MustParseAddr("100.64.0.2") {
			t.Fatalf("lookup %s = %v", name, got)
		}
	}
	if len(proxyMagicDNSAddresses(nm, "router.example.ts.net.evil")) != 0 {
		t.Fatal("suffix spoof accepted")
	}
}

func TestProxyExtraDNSRecordsUseExactNamesAndValidatedDestinations(t *testing.T) {
	nm := proxyPolicyMap()
	nm.DNS.ExtraRecords = []tailcfg.DNSRecord{
		{Name: "Wiki.Internal.Example.", Value: "100.64.0.3"},
		{Name: "wiki.internal.example", Type: "A", Value: "10.20.1.1"},
		{Name: "wiki.internal.example", Type: "AAAA", Value: "fd7a:115c:a1e0::3"},
		{Name: "wiki.internal.example", Type: "TXT", Value: "100.64.0.9"},
		{Name: "wiki.internal.example", Type: "A", Value: "not-an-address"},
		{Name: "local.internal.example", Value: "::ffff:127.0.0.1"},
	}
	got := proxyMagicDNSAddresses(nm, "WIKI.INTERNAL.EXAMPLE.")
	if len(got) != 3 {
		t.Fatalf("addresses %v", got)
	}
	if len(proxyMagicDNSAddresses(nm, "wiki")) != 0 || len(proxyMagicDNSAddresses(nm, "wiki.internal.example.attacker")) != 0 {
		t.Fatal("inexact extra record matched")
	}
	local := proxyMagicDNSAddresses(nm, "local.internal.example")
	if len(local) != 1 {
		t.Fatal("missing local record")
	}
	if allowed, _ := proxyIPAllowed(nm, &ipn.Prefs{WantRunning: true, RouteAll: true}, local[0], nil); allowed {
		t.Fatal("unsafe extra record bypassed destination validation")
	}
}

func TestProxyMagicDNSShortNameStaysInOwnTailnet(t *testing.T) {
	node := func(id tailcfg.NodeID, name, ip string) tailcfg.NodeView {
		return (&tailcfg.Node{ID: id, Name: name, Addresses: []netip.Prefix{netip.MustParsePrefix(ip + "/32")}}).View()
	}
	own, foreign := netip.MustParseAddr("100.64.0.2"), netip.MustParseAddr("100.99.0.66")
	nm := &netmap.NetworkMap{
		SelfNode: node(1, "laptop.own-tailnet.ts.net.", "100.64.0.1"),
		Peers: []tailcfg.NodeView{
			node(2, "nas.other-tailnet.ts.net.", foreign.String()), // shared in from another tailnet
			node(3, "nas.own-tailnet.ts.net.", own.String()),
		},
	}
	if got := proxyMagicDNSAddresses(nm, "nas"); len(got) != 1 || got[0] != own {
		t.Fatalf("bare name resolved to %v; want only %v", got, own)
	}
	if got := proxyMagicDNSAddresses(nm, "NAS.other-tailnet.ts.net."); len(got) != 1 || got[0] != foreign {
		t.Fatalf("shared node's full name resolved to %v; want %v", got, foreign)
	}
	if got := proxyMagicDNSAddresses(nm, "laptop"); len(got) != 1 || got[0] != netip.MustParseAddr("100.64.0.1") {
		t.Fatalf("own bare name resolved to %v", got)
	}
}
