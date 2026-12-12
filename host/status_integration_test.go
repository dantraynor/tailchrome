package main

import (
	"context"
	"io"
	"net"
	"net/http/httptest"
	"net/netip"
	"slices"
	"testing"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/dnstype"
	"tailscale.com/types/logger"
	"tailscale.com/types/netmap"
)

func requireInitialRoutingMap(t *testing.T, ctx context.Context, lc *local.Client) *netmap.NetworkMap {
	t.Helper()
	watcher, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialStatus|ipn.NotifyPeerChanges)
	if err != nil {
		t.Fatal(err)
	}
	defer watcher.Close()
	n, err := watcher.Next()
	if err != nil {
		t.Fatal(err)
	}
	if n.InitialStatus == nil {
		t.Fatal("missing initial status")
	}
	nm, err := initialRoutingMap(ctx, lc, n.InitialStatus)
	if err != nil || nm == nil {
		t.Fatalf("initial routing map: %v, %v", nm, err)
	}
	return nm
}

// Exercise the notification formats emitted by real embedded Tailscale nodes.
func TestWatchIPNBusPublishesControlPlaneDNSChanges(t *testing.T) {
	if testing.Short() {
		t.Skip("starts an embedded tailnet node")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })
	dnsConfig := func(domain string) *tailcfg.DNSConfig {
		config := &tailcfg.DNSConfig{Proxied: true, Routes: map[string][]*dnstype.Resolver{}}
		if domain != "" {
			config.Routes[domain] = []*dnstype.Resolver{{Addr: "192.0.2.53"}}
		}
		return config
	}
	control := &testcontrol.Server{
		DERPMap:        splitDNSTestDERP(t),
		DNSConfig:      dnsConfig("internal.example.com"),
		MagicDNSDomain: "test.ts.net",
		Logf:           logger.Discard,
	}
	control.AddFakeNode()
	router := control.AllNodes()[0]
	// PeerByID accepts positive IDs. testcontrol's fake IDs come from random
	// key bytes and can be negative.
	router.ID = 1000
	router.Hostinfo = (&tailcfg.Hostinfo{Hostname: "test-router"}).View()
	control.UpdateNode(router)
	subnet := netip.MustParsePrefix("10.44.0.0/24")
	control.SetSubnetRoutes(router.Key, []netip.Prefix{subnet})
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Start()
	t.Cleanup(control.HTTPTestServer.Close)
	node := &tsnet.Server{
		Dir: t.TempDir(), Hostname: "dns-status-client", ControlURL: control.HTTPTestServer.URL,
		Store: new(mem.Store), Ephemeral: true, Logf: logger.Discard,
	}
	t.Cleanup(func() { node.Close() })
	status, err := node.Up(ctx)
	if err != nil {
		t.Fatal(err)
	}
	lc, err := node.LocalClient()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lc.EditPrefs(ctx, &ipn.MaskedPrefs{
		Prefs: ipn.Prefs{CorpDNS: true, RouteAll: true}, CorpDNSSet: true, RouteAllSet: true,
	}); err != nil {
		t.Fatal(err)
	}
	prefs, err := lc.GetPrefs(ctx)
	if err != nil {
		t.Fatal(err)
	}

	writer, reader := net.Pipe()
	defer writer.Close()
	defer reader.Close()
	h := newHost(nil, writer)
	h.ts, h.lc = node, lc
	watchCtx, stopWatch := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- h.watchIPNBusSession(watchCtx, lc, 0) }()
	defer func() {
		stopWatch()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("IPN watcher did not stop")
		}
	}()
	waitForDomains := func(t *testing.T, want []string) {
		t.Helper()
		if err := reader.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
			t.Fatal(err)
		}
		for {
			reply := decodeReply(t, reader)
			if reply.Status == nil || reply.Status.DNSRoutes == nil || !slices.Equal(*reply.Status.DNSRoutes, want) {
				continue
			}
			if reply.Status.SplitDNSDomains == nil || !slices.Equal(reply.Status.SplitDNSDomains, want) {
				t.Fatal("legacy DNS domains must match the authoritative routes, including explicit removals")
			}
			return
		}
	}
	waitForDomains(t, []string{"internal.example.com"})
	waitForSubnetPolicy := func(t *testing.T, wantAllowed bool) {
		t.Helper()
		if err := reader.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
			t.Fatal(err)
		}
		for {
			h.stateMu.Lock()
			nm := h.lastNetMap
			h.stateMu.Unlock()
			if nm != nil {
				for _, peer := range nm.Peers {
					if peer.Key() != router.Key {
						continue
					}
					allowed, localLAN := proxyIPAllowed(nm, prefs, netip.MustParseAddr("10.44.0.80"), nil)
					if allowed == wantAllowed && !localLAN &&
						slices.Contains(peer.PrimaryRoutes().AsSlice(), subnet) == wantAllowed &&
						slices.Contains(peer.AllowedIPs().AsSlice(), subnet) == wantAllowed {
						return
					}
				}
			}
			// Keep draining status messages while waiting for the full cached
			// map used by proxy authorization, rather than just the UI peer list.
			decodeReply(t, reader)
		}
	}
	waitForSubnetPolicy(t, true)
	// Raw DNS responses below disable testcontrol's automatic map updates,
	// so exercise the real peer route updates first.
	for _, test := range []struct {
		name   string
		routes []netip.Prefix
	}{
		{"peer-route-removal", nil},
		{"peer-route-restoration", []netip.Prefix{subnet}},
	} {
		if !t.Run(test.name, func(t *testing.T) {
			control.SetSubnetRoutes(router.Key, test.routes)
			waitForSubnetPolicy(t, len(test.routes) != 0)
		}) {
			return
		}
	}
	for _, test := range []struct {
		name   string
		domain string
		want   []string
	}{
		{"replacement", "replacement.example.com", []string{"replacement.example.com"}},
		{"removal", "", []string{}},
	} {
		if !t.Run(test.name, func(t *testing.T) {
			if !control.AddRawMapResponse(status.Self.PublicKey, &tailcfg.MapResponse{
				DNSConfig: dnsConfig(test.domain),
			}) {
				t.Fatal("control-plane DNS update was not enqueued")
			}
			waitForDomains(t, test.want)
		}) {
			return
		}
	}
	sendMap := func(t *testing.T, response *tailcfg.MapResponse) {
		t.Helper()
		if !control.AddRawMapResponse(status.Self.PublicKey, response) {
			t.Fatal("control-plane update was not enqueued")
		}
	}
	waitForPeerStatus := func(t *testing.T, match func(*StatusUpdate, *PeerInfo) bool) {
		t.Helper()
		if err := reader.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
			t.Fatal(err)
		}
		for {
			reply := decodeReply(t, reader)
			if reply.Status == nil {
				continue
			}
			var peer *PeerInfo
			for i := range reply.Status.Peers {
				if reply.Status.Peers[i].ID == string(router.StableID) {
					peer = &reply.Status.Peers[i]
					break
				}
			}
			if match(reply.Status, peer) {
				return
			}
		}
	}
	if !t.Run("peer-online-patch", func(t *testing.T) {
		sendMap(t, &tailcfg.MapResponse{OnlineChange: map[tailcfg.NodeID]bool{router.ID: true}})
		waitForPeerStatus(t, func(_ *StatusUpdate, peer *PeerInfo) bool { return peer != nil && peer.Online })
	}) {
		return
	}
	if !t.Run("peer-removal", func(t *testing.T) {
		sendMap(t, &tailcfg.MapResponse{PeersRemoved: []tailcfg.NodeID{router.ID}})
		waitForPeerStatus(t, func(_ *StatusUpdate, peer *PeerInfo) bool { return peer == nil })
		h.stateMu.Lock()
		nm := h.lastNetMap
		h.stateMu.Unlock()
		if nm == nil || len(nm.Peers) != 0 {
			t.Fatal("removed peer remains in the proxy routing map")
		}
	}) {
		return
	}
	t.Run("exit-node-selection", func(t *testing.T) {
		// Reintroduce the peer with approved default routes.
		router.AllowedIPs = append(router.AllowedIPs, netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0"))
		sendMap(t, &tailcfg.MapResponse{PeersChanged: []*tailcfg.Node{router}})
		waitForPeerStatus(t, func(_ *StatusUpdate, peer *PeerInfo) bool { return peer != nil && peer.ExitNodeOption })
		// A legacy IP selection without a matching peer must not override a
		// subsequent explicit browser selection or clear.
		if _, err := lc.EditPrefs(ctx, &ipn.MaskedPrefs{
			Prefs: ipn.Prefs{ExitNodeIP: netip.MustParseAddr("100.100.10.1")}, ExitNodeIPSet: true,
		}); err != nil {
			t.Fatal(err)
		}
		commands := newHost(nil, io.Discard)
		commands.lc = lc
		commands.handleSetExitNode(string(router.StableID))
		waitForPeerStatus(t, func(status *StatusUpdate, peer *PeerInfo) bool {
			return peer != nil && peer.ExitNode && status.ExitNode != nil && status.ExitNode.ID == peer.ID &&
				status.Prefs != nil && status.Prefs.ExitNodeID == peer.ID
		})
		commands.handleSetExitNode("")
		waitForPeerStatus(t, func(status *StatusUpdate, peer *PeerInfo) bool {
			return peer != nil && !peer.ExitNode && status.ExitNode == nil && status.Prefs != nil && status.Prefs.ExitNodeID == ""
		})
	})

}
