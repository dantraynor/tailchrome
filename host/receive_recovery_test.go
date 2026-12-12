package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/health"
	"tailscale.com/ipn"
	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tsconst"
)

func receiveFuncHealth(name string) *health.State {
	return &health.State{Warnings: map[health.WarnableCode]health.UnhealthyState{
		tsconst.HealthWarnableMagicsockReceiveFuncError: {
			WarnableCode: tsconst.HealthWarnableMagicsockReceiveFuncError,
			Text:         "The MagicSock function " + name + " is not running. You might experience connectivity issues.",
			Args:         health.Args{health.ArgMagicsockFunctionName: name},
		},
	}}
}

func TestReceivePathStalled(t *testing.T) {
	for _, tt := range []struct {
		name  string
		state *health.State
		want  bool
	}{
		{"no health", nil, false},
		{"healthy", &health.State{}, false},
		{"IPv4 stopped", receiveFuncHealth("ReceiveIPv4"), true},
		{"IPv4 socket 0 stopped", receiveFuncHealth("ReceiveIPv4:0"), true},
		{"IPv4 socket 1 stopped", receiveFuncHealth("ReceiveIPv4:1"), true},
		// Networks without IPv6 report this permanently while IPv4 works.
		{"IPv6 stopped", receiveFuncHealth("ReceiveIPv6"), false},
		{"IPv6 socket stopped", receiveFuncHealth("ReceiveIPv6:0"), false},
		{"DERP stopped", receiveFuncHealth("ReceiveDERP"), false},
		{"other warning", &health.State{Warnings: map[health.WarnableCode]health.UnhealthyState{
			tsconst.HealthWarnableNetworkStatus: {WarnableCode: tsconst.HealthWarnableNetworkStatus},
		}}, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := receivePathStalled(tt.state); got != tt.want {
				t.Fatalf("receivePathStalled = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestRestartedSessionPrefsKeepExitNode(t *testing.T) {
	prefs := ipn.NewPrefs()
	prefs.ShieldsUp = true
	prefs.ExitNodeID = "nExit"
	got := restartedSessionPrefs(prefs)
	if !got.ShieldsUpSet || !got.ShieldsUp || !got.ExitNodeIDSet || got.ExitNodeID != "nExit" || got.ExitNodeIPSet {
		t.Fatalf("restart prefs = %+v, want saved settings and exit node ID", got)
	}
	prefs.AutoExitNode = ipn.AnyExitNode
	got = restartedSessionPrefs(prefs)
	if !got.AutoExitNodeSet || got.AutoExitNode != ipn.AnyExitNode || got.ExitNodeIDSet || got.ExitNodeIPSet {
		t.Fatalf("restart prefs = %+v, want automatic selection without pinning the resolved exit node", got)
	}
	prefs.AutoExitNode = ""

	prefs.ExitNodeID = ""
	prefs.ExitNodeIP = netip.MustParseAddr("100.64.0.9")
	got = restartedSessionPrefs(prefs)
	if got.ExitNodeIDSet || !got.ExitNodeIPSet || got.ExitNodeIP != prefs.ExitNodeIP {
		t.Fatalf("restart prefs = %+v, want exit node IP", got)
	}

	prefs.ExitNodeIP = netip.Addr{}
	got = restartedSessionPrefs(prefs)
	if got.ExitNodeIDSet || got.ExitNodeIPSet {
		t.Fatalf("restart prefs = %+v, want no exit node", got)
	}
}

func TestWatchIPNBusSchedulesRecoveryForStoppedIPv4Receive(t *testing.T) {
	notifications, reader, h := startHealthWatcher(t, ipn.Notify{}, nil)
	t.Cleanup(func() { h.clearCachedStatus(nil) })
	send := func(n ipn.Notify) {
		t.Helper()
		select {
		case notifications <- n:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out sending notification")
		}
		reader.SetReadDeadline(time.Now().Add(2 * time.Second))
		if reply := decodeReply(t, reader); reply.Status == nil {
			t.Fatalf("reply = %+v, want status update", reply)
		}
	}
	check := func(wantStalled, wantScheduled bool) {
		t.Helper()
		h.stateMu.Lock()
		defer h.stateMu.Unlock()
		if scheduled := h.recoveryCancel != nil; h.lastReceiveStalled != wantStalled || scheduled != wantScheduled {
			t.Fatalf("stalled=%v scheduled=%v, want %v/%v", h.lastReceiveStalled, scheduled, wantStalled, wantScheduled)
		}
	}

	send(ipn.Notify{State: new(ipn.Running), Health: receiveFuncHealth("ReceiveIPv6")})
	check(false, false)
	send(ipn.Notify{State: new(ipn.Starting), Health: receiveFuncHealth("ReceiveIPv4")})
	check(true, false)
	send(ipn.Notify{State: new(ipn.Running)})
	check(true, true)
	send(ipn.Notify{State: new(ipn.Stopped)})
	check(true, false)
	send(ipn.Notify{State: new(ipn.Running)})
	check(true, true)
	send(ipn.Notify{Health: &health.State{}})
	check(false, false)
	send(ipn.Notify{Health: receiveFuncHealth("ReceiveIPv4:1")})
	check(true, true)
	send(ipn.Notify{Health: receiveFuncHealth("ReceiveIPv6:1")})
	check(false, false)
}

func TestRecurringReceiveStallGetsFullGrace(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var reads []time.Time
		lc := &local.Client{OmitAuth: true, Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			reads = append(reads, time.Now())
			// Simulate a disconnect before the state notification arrives.
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"WantRunning":false}`))}, nil
		})}
		h := newHost(nil, nil)
		h.lc = lc
		h.lastState = ipn.Running.String()
		h.lastRecovery = time.Now()
		setStalled := func(stalled bool) {
			h.stateMu.Lock()
			h.lastReceiveStalled = stalled
			h.updateReceiveRecoveryLocked(lc, 0)
			h.stateMu.Unlock()
			synctest.Wait()
		}

		setStalled(true)
		time.Sleep(receiveRecoveryCooldown - receiveStallGrace)
		setStalled(false)
		time.Sleep(receiveStallGrace - time.Second)
		setStalled(true)
		wantCheck := time.Now().Add(receiveStallGrace)
		time.Sleep(receiveStallGrace)
		synctest.Wait()
		if !slices.Equal(reads, []time.Time{wantCheck}) {
			t.Fatalf("prefs read times = %v, want one at %v", reads, wantCheck)
		}
		if h.lc != lc || h.recoveryCancel != nil {
			t.Fatal("recovery did not stop after reading WantRunning=false")
		}
	})
}

func TestReceiveRecoveryRetriesTransientPrefsFailures(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var reads []time.Time
		lc := &local.Client{OmitAuth: true, Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			reads = append(reads, time.Now())
			if len(reads) <= 2 {
				return nil, context.DeadlineExceeded
			}
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"WantRunning":true}`))}, nil
		})}
		h := newHost(nil, nil)
		h.lc = lc
		h.lastState = ipn.Running.String()
		h.lastReceiveStalled = true
		// Stop at the point where recovery opens the replacement session.
		openErr := errors.New("test restart")
		h.stateDirForProfile = func(string) (string, error) { return "", openErr }
		var restartErr error
		h.recoveryFailed = func(err error) { restartErr = err }
		h.stateMu.Lock()
		h.updateReceiveRecoveryLocked(lc, 0)
		h.stateMu.Unlock()

		start := time.Now()
		time.Sleep(4 * receiveStallGrace)
		synctest.Wait()
		want := []time.Time{start.Add(receiveStallGrace), start.Add(2 * receiveStallGrace), start.Add(4 * receiveStallGrace)}
		if !slices.Equal(reads, want) {
			t.Fatalf("prefs read times = %v, want %v", reads, want)
		}
		if !errors.Is(restartErr, openErr) {
			t.Fatalf("restart after prefs became available: got %v, want %v", restartErr, openErr)
		}
	})
}

func TestRestartSessionKeepsIdentityAndPrefs(t *testing.T) {
	if testing.Short() {
		t.Skip("starts an embedded tailnet node")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })
	control, _ := newPrefsTestControl(t, false)
	t.Setenv("TS_CONTROL_URL", control.HTTPTestServer.URL)

	h := initPrefsTestHost(t, t.TempDir(), "browser", true)
	before, err := h.ts.Up(ctx)
	if err != nil {
		t.Fatal(err)
	}
	prefsTestRequest(t, h, Request{Cmd: "set-prefs", Prefs: json.RawMessage(`{"shieldsUp":true,"routeAll":false}`)})
	server, lc, generation := h.sessionSnapshot()

	// Submit an exit-node edit that finishes during the web request drain.
	// The read-only request's cancellation signals that admission has closed.
	edit, finishEdit, ok := h.beginWebRequest(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/routes", nil))
	if !ok {
		t.Fatal("web edit was refused")
	}
	probe, finishProbe, ok := h.beginWebRequest(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/data", nil))
	if !ok {
		finishEdit()
		t.Fatal("web read was refused")
	}
	// An offline exit node avoids testcontrol's peers, which lack Hostinfo.
	const exitID tailcfg.StableNodeID = "nOfflineExitNode"
	editDone := make(chan error, 1)
	go func() {
		defer finishEdit()
		defer finishProbe()
		select {
		case <-ctx.Done():
			editDone <- ctx.Err()
		case <-probe.Context().Done():
			_, err := lc.EditPrefs(edit.Context(), &ipn.MaskedPrefs{
				Prefs: ipn.Prefs{ExitNodeID: exitID}, ExitNodeIDSet: true,
			})
			editDone <- err
		}
	}()

	if err := h.recoverStalledReceivePath(ctx, lc, generation); err != nil {
		t.Fatal(err)
	}
	if err := <-editDone; err != nil {
		t.Fatal(err)
	}

	newServer, newLC, newGeneration := h.sessionSnapshot()
	if newServer == server || newLC == lc || newGeneration != generation+1 {
		t.Fatal("restart did not install a new session")
	}
	after, err := newServer.Up(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if after.Self.PublicKey != before.Self.PublicKey {
		t.Fatal("restart changed the node identity")
	}
	got, err := newLC.GetPrefs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !got.WantRunning || !got.ShieldsUp || got.RouteAll || got.ExitNodeID != exitID {
		t.Fatalf("restart did not keep preferences: %s", got.Pretty())
	}
	// The stale session must no longer be treated as current.
	if h.isCurrentSession(lc, generation) {
		t.Fatal("old session still current after restart")
	}
}
