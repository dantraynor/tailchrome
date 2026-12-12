package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/health"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/tsconst"
	"tailscale.com/types/dnstype"
)

func TestBuildStatusUpdateUsesAuthURLFallback(t *testing.T) {
	h := newHost(nil, nil)
	st := &ipnstate.Status{
		BackendState: "NeedsLogin",
		AuthURL:      "https://login.tailscale.com/a/from-status",
	}

	update := h.buildStatusUpdate(st)

	if update.BrowseToURL != st.AuthURL {
		t.Fatalf("BrowseToURL = %q, want %q", update.BrowseToURL, st.AuthURL)
	}
	if update.AuthURL != st.AuthURL {
		t.Fatalf("AuthURL = %q, want %q", update.AuthURL, st.AuthURL)
	}
}

func TestBuildStatusUpdatePrefersCachedBrowseToURL(t *testing.T) {
	h := newHost(nil, nil)
	h.lastBrowseToURL = "https://login.tailscale.com/a/from-ipn"
	st := &ipnstate.Status{
		BackendState: "NeedsLogin",
		AuthURL:      "https://login.tailscale.com/a/from-status",
	}

	update := h.buildStatusUpdate(st)

	if update.BrowseToURL != h.lastBrowseToURL {
		t.Fatalf("BrowseToURL = %q, want %q", update.BrowseToURL, h.lastBrowseToURL)
	}
	if update.AuthURL != st.AuthURL {
		t.Fatalf("AuthURL = %q, want %q", update.AuthURL, st.AuthURL)
	}
}

func TestClearCachedStatusResetsVolatileFieldsAndKeepsPrefs(t *testing.T) {
	h := newHost(nil, nil)
	h.lastState = "Running"
	h.lastBrowseToURL = "https://login.tailscale.com/a/old"
	h.lastHealth = []string{"old warning"}
	h.lastPrefs = &PrefsView{ControlURL: "https://old.example.com"}
	h.lastSplitDNSDomains = []string{"old.example.com"}

	prefs := &ipn.Prefs{
		ControlURL:  "https://hs.example.com",
		WantRunning: true,
		CorpDNS:     true,
	}
	h.clearCachedStatus(prefs)

	if h.lastState != "" {
		t.Fatalf("lastState = %q, want empty", h.lastState)
	}
	if h.lastBrowseToURL != "" {
		t.Fatalf("lastBrowseToURL = %q, want empty", h.lastBrowseToURL)
	}
	if h.lastHealth != nil {
		t.Fatalf("lastHealth = %#v, want nil", h.lastHealth)
	}
	if h.lastSplitDNSDomains != nil {
		t.Fatal("DNS routes from the previous session were retained")
	}
	if h.lastPrefs == nil {
		t.Fatal("lastPrefs = nil, want prefs view")
	}
	if h.lastPrefs.ControlURL != prefs.ControlURL {
		t.Fatalf("ControlURL = %q, want %q", h.lastPrefs.ControlURL, prefs.ControlURL)
	}
	if !h.lastPrefs.WantRunning {
		t.Fatal("WantRunning = false, want true")
	}
}

func TestConfiguredSplitDNSDomains(t *testing.T) {
	config := &tailcfg.DNSConfig{Routes: map[string][]*dnstype.Resolver{
		"INTERNAL.Example.com.":                  {{Addr: "192.168.1.53"}},
		"internal.example.com":                   {{Addr: "192.168.1.54"}},
		"records.example.com":                    nil,
		"home":                                   {},
		".":                                      {{Addr: "1.1.1.1"}},
		"":                                       nil,
		".example.com":                           nil,
		"example.com..":                          nil,
		"bad..example.com":                       nil,
		"https://example.com":                    nil,
		"bad\".example.com":                      nil,
		"-bad.example.com":                       nil,
		strings.Repeat("a", 64) + ".example.com": nil,
	}}
	want := []string{"home", "internal.example.com", "records.example.com"}
	if got := configuredSplitDNSDomains(config); !slices.Equal(got, want) {
		t.Fatalf("domains = %q, want %q", got, want)
	}
}

// Exercise the actual notification-to-native-message path, including updates
// that contain no state/peer changes and preferences that disable DNS routing.
func TestWatchIPNBusPublishesSplitDNSChanges(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	notifications := make(chan ipn.Notify)
	var dnsConfig atomic.Pointer[tailcfg.DNSConfig]
	var dnsUnavailable atomic.Bool
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/localapi/v0/watch-ipn-bus":
			mask, err := strconv.ParseUint(r.URL.Query().Get("mask"), 10, 64)
			opt := ipn.NotifyWatchOpt(mask)
			if err != nil || ipn.ValidateNotifyWatchOpt(opt) != nil || opt&(ipn.NotifyInitialStatus|ipn.NotifyPeerChanges) != ipn.NotifyInitialStatus|ipn.NotifyPeerChanges {
				t.Errorf("watcher must request initial status and peer changes, got %v", opt)
			}
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			for {
				select {
				case <-r.Context().Done():
					return
				case n := <-notifications:
					if err := json.NewEncoder(w).Encode(n); err != nil {
						return
					}
					w.(http.Flusher).Flush()
				}
			}
		case "/localapi/v0/dns-config":
			if dnsUnavailable.Load() {
				http.Error(w, "DNS config unavailable", http.StatusServiceUnavailable)
				return
			}
			json.NewEncoder(w).Encode(dnsConfig.Load())
		case "/localapi/v0/status":
			json.NewEncoder(w).Encode(&ipnstate.Status{BackendState: "Running"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer api.Close()
	lc := &local.Client{OmitAuth: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, api.Listener.Addr().String())
	}}
	writer, reader := net.Pipe()
	defer writer.Close()
	defer reader.Close()
	h := newHost(nil, writer)
	h.lc = lc
	done := make(chan error, 1)
	go func() {
		defer close(done)
		done <- h.watchIPNBusSession(ctx, lc, 0)
	}()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("IPN watcher did not stop")
		}
	}()
	update := func(n ipn.Notify, want []string, mapReady bool) {
		t.Helper()
		select {
		case notifications <- n:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		reader.SetReadDeadline(time.Now().Add(2 * time.Second))
		reply := decodeReply(t, reader)
		if reply.Status == nil || !slices.Equal(reply.Status.SplitDNSDomains, want) {
			t.Fatalf("status = %+v, want split DNS domains %q", reply.Status, want)
		}
		if reply.Status.SplitDNSDomains == nil {
			t.Fatal("empty routes must be sent explicitly as [], not null or omitted")
		}
		if routes := reply.Status.DNSRoutes; (routes != nil) != mapReady || (routes != nil && !slices.Equal(*routes, want)) {
			t.Fatalf("DNS routes = %v, want mapReady=%v and routes %q", routes, mapReady, want)
		}
	}
	prefs := (&ipn.Prefs{CorpDNS: true}).View()
	initial := &ipnstate.Status{Self: &ipnstate.PeerStatus{InNetworkMap: true}}
	// Login can complete after an initial snapshot with no netmap.
	update(ipn.Notify{SessionID: "initial", InitialStatus: &ipnstate.Status{}, Prefs: &prefs, State: new(ipn.NeedsLogin)}, nil, false)
	dnsConfig.Store(&tailcfg.DNSConfig{
		Routes: map[string][]*dnstype.Resolver{"login.example.com": nil},
	})
	update(ipn.Notify{SelfChange: &tailcfg.Node{}}, []string{"login.example.com"}, true)
	// An initial status with a self node seeds the current DNS configuration.
	dnsConfig.Store(&tailcfg.DNSConfig{
		Routes: map[string][]*dnstype.Resolver{"internal.example.com": {{Addr: "192.168.1.53"}}},
	})
	update(ipn.Notify{SessionID: "connected", Prefs: &prefs, InitialStatus: initial}, []string{"internal.example.com"}, true)
	dnsConfig.Store(&tailcfg.DNSConfig{
		Routes: map[string][]*dnstype.Resolver{"new.example.com": nil},
	})
	update(ipn.Notify{SelfChange: &tailcfg.Node{}}, []string{"new.example.com"}, true)
	// Tailscale announces DNS-only updates with SelfChange.
	dnsConfig.Store(&tailcfg.DNSConfig{
		Routes: map[string][]*dnstype.Resolver{"replacement.example.com": nil},
	})
	update(ipn.Notify{SelfChange: &tailcfg.Node{}}, []string{"replacement.example.com"}, true)
	update(ipn.Notify{PeersChanged: []*tailcfg.Node{{ID: 1}}}, []string{"replacement.example.com"}, true)
	update(ipn.Notify{PeersRemoved: []tailcfg.NodeID{1}}, []string{"replacement.example.com"}, true)
	disabled := (&ipn.Prefs{CorpDNS: false}).View()
	update(ipn.Notify{Prefs: &disabled}, nil, true)
	update(ipn.Notify{Prefs: &prefs}, []string{"replacement.example.com"}, true)
	dnsConfig.Store(&tailcfg.DNSConfig{})
	update(ipn.Notify{SelfChange: &tailcfg.Node{}}, nil, true)
	update(ipn.Notify{InitialStatus: initial}, nil, true)
	dnsConfig.Store(&tailcfg.DNSConfig{Routes: map[string][]*dnstype.Resolver{"old-profile.example.com": nil}})
	for _, state := range []ipn.State{ipn.NoState, ipn.NeedsLogin} {
		update(ipn.Notify{SelfChange: &tailcfg.Node{}}, []string{"old-profile.example.com"}, true)
		update(ipn.Notify{State: &state}, nil, false)
	}
	update(ipn.Notify{SelfChange: &tailcfg.Node{}}, []string{"old-profile.example.com"}, true)
	// A reconnect during a profile transition can start with no netmap even
	// when the state is Starting rather than NeedsLogin.
	update(ipn.Notify{SessionID: "reconnected", State: new(ipn.Starting), InitialStatus: &ipnstate.Status{}}, nil, false)
	// A failed fetch must restart the watcher so its next initial snapshot
	// recovers the configuration without waiting for another DNS change.
	update(ipn.Notify{SelfChange: &tailcfg.Node{}}, []string{"old-profile.example.com"}, true)
	dnsUnavailable.Store(true)
	select {
	case notifications <- ipn.Notify{SelfChange: &tailcfg.Node{}}:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "read DNS config") {
			t.Fatalf("watcher error = %v, want DNS refresh failure", err)
		}
	case <-ctx.Done():
		t.Fatal("watcher did not restart after a failed DNS fetch")
	}
	h.stateMu.Lock()
	defer h.stateMu.Unlock()
	if h.lastNetMap != nil || h.lastSplitDNSDomains != nil {
		t.Fatal("routing data from a disconnected watcher remains cached")
	}
}

func startHealthWatcher(t *testing.T, initial ipn.Notify, cachedHealth []string) (chan<- ipn.Notify, net.Conn, *Host) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	notifications := make(chan ipn.Notify)
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/localapi/v0/watch-ipn-bus":
			mask, err := strconv.ParseUint(r.URL.Query().Get("mask"), 10, 64)
			if err != nil {
				t.Errorf("invalid watcher mask: %v", err)
				http.Error(w, "invalid mask", http.StatusBadRequest)
				return
			}
			w.WriteHeader(http.StatusOK)
			if initial.Health != nil {
				n := initial
				if ipn.NotifyWatchOpt(mask)&ipn.NotifyInitialHealthState == 0 {
					n.Health = nil
				}
				if err := json.NewEncoder(w).Encode(n); err != nil {
					return
				}
			}
			w.(http.Flusher).Flush()
			for {
				select {
				case <-r.Context().Done():
					return
				case n := <-notifications:
					if err := json.NewEncoder(w).Encode(n); err != nil {
						return
					}
					w.(http.Flusher).Flush()
				}
			}
		case "/localapi/v0/status":
			json.NewEncoder(w).Encode(&ipnstate.Status{BackendState: "Running"})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(api.Close)
	lc := &local.Client{OmitAuth: true, Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, api.Listener.Addr().String())
	}}
	writer, reader := net.Pipe()
	t.Cleanup(func() { writer.Close() })
	t.Cleanup(func() { reader.Close() })
	h := newHost(nil, writer)
	h.lc = lc
	h.lastHealth = slices.Clone(cachedHealth)
	done := make(chan error, 1)
	go func() {
		done <- h.watchIPNBusSession(ctx, lc, 0)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("IPN watcher did not stop")
		}
	})
	return notifications, reader, h
}

func TestWatchIPNBusPublishesInitialHealth(t *testing.T) {
	const warning = "The network is down."
	for _, tt := range []struct {
		name   string
		health *health.State
		cached []string
		want   []string
	}{
		{"existing warning", &health.State{Warnings: map[health.WarnableCode]health.UnhealthyState{
			tsconst.HealthWarnableNetworkStatus: {WarnableCode: tsconst.HealthWarnableNetworkStatus, Text: warning},
		}}, nil, []string{warning}},
		{"empty snapshot clears stale warning", &health.State{}, []string{warning}, nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			_, reader, _ := startHealthWatcher(t, ipn.Notify{State: new(ipn.Running), Health: tt.health}, tt.cached)
			// No later health event is sent: the initial snapshot must suffice.
			reader.SetReadDeadline(time.Now().Add(2 * time.Second))
			reply := decodeReply(t, reader)
			if reply.Status == nil || !slices.Equal(reply.Status.Health, tt.want) {
				t.Fatalf("status = %+v, want health %q", reply.Status, tt.want)
			}
		})
	}
}

func TestWatchIPNBusFiltersBuildNoticesAndPublishesHealthChanges(t *testing.T) {
	notifications, reader, _ := startHealthWatcher(t, ipn.Notify{}, nil)

	buildNotice := health.UnhealthyState{
		WarnableCode: tsconst.HealthWarnableIsUsingUnstableVersion,
		Severity:     health.SeverityLow,
		// Deliberately different wording: the stable code identifies the notice.
		Text: "Experimental build notice with changed wording.",
	}
	networkWarning := health.UnhealthyState{
		WarnableCode:        tsconst.HealthWarnableNetworkStatus,
		Severity:            health.SeverityMedium,
		Text:                "The network is down.",
		ImpactsConnectivity: true,
	}
	lowWarning := health.UnhealthyState{
		WarnableCode: tsconst.HealthWarnableUpdateAvailable,
		Severity:     health.SeverityLow,
		Text:         "An update is available.",
	}
	unknownWarning := health.UnhealthyState{
		WarnableCode: "future-warning-code",
		Severity:     health.SeverityLow,
		Text:         "An experimental feature could not connect.",
	}
	dnsWarning := health.UnhealthyState{
		WarnableCode: "os-dns-warning",
		Text:         "getting OS base config is not supported",
	}
	withHealth := func(warnings ...health.UnhealthyState) ipn.Notify {
		state := &health.State{Warnings: make(map[health.WarnableCode]health.UnhealthyState)}
		for _, warning := range warnings {
			state.Warnings[warning.WarnableCode] = warning
		}
		return ipn.Notify{Health: state}
	}
	wantMixed := []string{networkWarning.Text, lowWarning.Text, unknownWarning.Text}
	for _, tt := range []struct {
		name   string
		notify ipn.Notify
		want   []string
	}{
		{"build notice only", withHealth(buildNotice), nil},
		{"genuine failure", withHealth(networkWarning), []string{networkWarning.Text}},
		{"build notice clears stale failure", withHealth(buildNotice), nil},
		{"mixed warnings preserve low and unknown codes", withHealth(buildNotice, networkWarning, lowWarning, unknownWarning, dnsWarning), wantMixed},
		{"notification without health preserves warnings", ipn.Notify{State: new(ipn.Running)}, wantMixed},
		{"empty health clears stale warnings", withHealth(), nil},
	} {
		t.Run(tt.name, func(t *testing.T) {
			select {
			case notifications <- tt.notify:
			case <-time.After(2 * time.Second):
				t.Fatal("timed out sending health notification")
			}
			reader.SetReadDeadline(time.Now().Add(2 * time.Second))
			reply := decodeReply(t, reader)
			if reply.Status == nil {
				t.Fatalf("reply = %+v, want status update", reply)
			}
			if !slices.IsSorted(reply.Status.Health) {
				t.Fatalf("health = %q, want a stable sorted order", reply.Status.Health)
			}
			got, want := slices.Clone(reply.Status.Health), slices.Clone(tt.want)
			slices.Sort(got)
			slices.Sort(want)
			if !slices.Equal(got, want) {
				t.Fatalf("health = %q, want %q", got, want)
			}
		})
	}
}

func TestPrefsViewFromIPNIncludesControlURLAndAdvertisedRoutes(t *testing.T) {
	route := netip.MustParsePrefix("10.0.0.0/24")
	prefs := &ipn.Prefs{
		ControlURL:             "https://hs.example.com",
		RouteAll:               true,
		ExitNodeID:             tailcfg.StableNodeID("node-1"),
		ExitNodeAllowLANAccess: true,
		CorpDNS:                true,
		WantRunning:            true,
		ShieldsUp:              true,
		Hostname:               "browser-ext",
		RunSSH:                 true,
		RunWebClient:           true,
		AdvertiseRoutes:        []netip.Prefix{route},
	}
	prefs.SetAdvertiseExitNode(true)

	pv := prefsViewFromIPN(prefs.View())

	if pv.ControlURL != prefs.ControlURL {
		t.Fatalf("ControlURL = %q, want %q", pv.ControlURL, prefs.ControlURL)
	}
	if !pv.RouteAll || !pv.ExitNodeAllowLANAccess || !pv.CorpDNS || !pv.WantRunning || !pv.ShieldsUp || !pv.RunSSH || !pv.RunWebClient {
		t.Fatalf("boolean prefs not copied correctly: %#v", pv)
	}
	if pv.Hostname != prefs.Hostname {
		t.Fatalf("Hostname = %q, want %q", pv.Hostname, prefs.Hostname)
	}
	if pv.ExitNodeID != string(prefs.ExitNodeID) {
		t.Fatalf("ExitNodeID = %q, want %q", pv.ExitNodeID, prefs.ExitNodeID)
	}
	if !pv.AdvertiseExitNode {
		t.Fatal("AdvertiseExitNode = false, want true")
	}
	foundRoute := false
	for _, got := range pv.AdvertiseRoutes {
		if got == route.String() {
			foundRoute = true
		}
	}
	if !foundRoute {
		t.Fatalf("AdvertiseRoutes = %#v, want route %q", pv.AdvertiseRoutes, route)
	}
}
