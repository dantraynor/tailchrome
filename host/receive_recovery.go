package main

import (
	"context"
	"log"
	"os"
	"strings"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/health"
	"tailscale.com/ipn"
	"tailscale.com/tsconst"
)

// A wireguard-go receive goroutine gives up after its socket keeps failing,
// which can happen while macOS sleeps (#177). magicsock.Rebind replaces the
// socket but cannot restart the goroutine, and tsnet offers no way to bounce
// the WireGuard device, so the tailnet stays down while the helper still looks
// connected. Restarting the tsnet server recreates the goroutines, which is
// what killing and respawning the helper used to do by hand.
//
// Only IPv4 receive functions trigger a restart. ReceiveIPv6 can stop on
// networks without IPv6, where the node still works over IPv4.
const stalledReceiveFunc = "ReceiveIPv4"

const (
	// receiveStallGrace is how long the warning must persist before a restart.
	// Tailscale already needs two one-minute health checks to raise it, so this
	// only absorbs a warning that clears right after the browser wakes.
	receiveStallGrace = 15 * time.Second
	// receiveRecoveryCooldown is the minimum time between restarts, so a
	// network where IPv4 receive keeps failing cannot cause a restart loop.
	receiveRecoveryCooldown = 5 * time.Minute
)

// receivePathStalled reports whether health includes Tailscale's warning that
// the IPv4 receive function stopped. Tailscale reports only the first stopped
// function, so a warning naming ReceiveIPv6 means IPv4 is still running.
func receivePathStalled(state *health.State) bool {
	if state == nil {
		return false
	}
	w, ok := state.Warnings[tsconst.HealthWarnableMagicsockReceiveFuncError]
	name := w.Args[health.ArgMagicsockFunctionName]
	// MagicSock appends the socket index when it opens multiple UDP sockets.
	return ok && (name == stalledReceiveFunc || strings.HasPrefix(name, stalledReceiveFunc+":"))
}

// updateReceiveRecoveryLocked keeps one worker per uninterrupted stall on a
// running session. Health, state and prefs arrive in separate IPN messages.
func (h *Host) updateReceiveRecoveryLocked(lc *local.Client, generation uint64) {
	if !h.lastReceiveStalled || h.lastState != ipn.Running.String() || (h.lastPrefs != nil && !h.lastPrefs.WantRunning) {
		h.cancelReceiveRecoveryLocked()
		return
	}
	if h.recoveryCancel != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	h.recoveryCancel = cancel
	delay := max(receiveStallGrace, time.Until(h.lastRecovery.Add(receiveRecoveryCooldown)))
	go h.waitForReceiveRecovery(ctx, lc, generation, delay)
}

func (h *Host) cancelReceiveRecoveryLocked() {
	if h.recoveryCancel != nil {
		h.recoveryCancel()
		h.recoveryCancel = nil
	}
}

func (h *Host) waitForReceiveRecovery(ctx context.Context, lc *local.Client, generation uint64, delay time.Duration) {
	retryDelay := receiveStallGrace
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(delay):
		}
		err := h.recoverStalledReceivePath(ctx, lc, generation)
		if err == nil || ctx.Err() != nil {
			return
		}
		log.Printf("receive recovery: failed to read prefs: %v; retrying in %v", err, retryDelay)
		delay = retryDelay
		retryDelay = min(2*retryDelay, receiveRecoveryCooldown)
	}
}

// recoverStalledReceivePath returns a retryable error if the active session's
// prefs are temporarily unavailable. Once detached, a failed restart requires
// a fresh helper.
func (h *Host) recoverStalledReceivePath(ctx context.Context, lc *local.Client, generation uint64) error {
	h.commandMu.Lock()
	defer h.commandMu.Unlock()
	if ctx.Err() != nil || !h.isCurrentSession(lc, generation) {
		return nil
	}

	// A web edit admitted before the restart may still change the exit node
	// or other prefs. Drain it before taking the snapshot we will restore.
	finishWebChange := h.beginWebSessionChange()
	defer finishWebChange()
	prefsCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	prefs, err := lc.GetPrefs(prefsCtx)
	cancel()
	if err != nil {
		return err
	}

	h.stateMu.Lock()
	if ctx.Err() != nil {
		// The warning cleared or a new stall began while we waited.
		h.stateMu.Unlock()
		return nil
	}
	if !prefs.WantRunning {
		h.cancelReceiveRecoveryLocked()
		h.stateMu.Unlock()
		return nil
	}
	h.lastRecovery = time.Now()
	h.stateMu.Unlock()

	log.Printf("receive recovery: MagicSock %s stopped; restarting the Tailscale session", stalledReceiveFunc)
	if err := h.restartSession(prefs); err != nil {
		log.Printf("receive recovery: restart failed: %v", err)
		if h.recoveryFailed != nil {
			h.recoveryFailed(err)
			return nil
		}
		os.Exit(1)
	}
	return nil
}

// restartSession replaces the active server for the same profile. The caller
// holds commandMu and has drained web requests before reading prefs.
func (h *Host) restartSession(prefs *ipn.Prefs) error {
	h.sessionMu.Lock()
	initID := h.initID
	oldServer := h.ts
	oldWatchCancel := h.watchCancel
	h.ts = nil
	h.lc = nil
	h.watchCancel = nil
	h.sessionGeneration++
	generation := h.sessionGeneration
	h.sessionMu.Unlock()

	h.cancelStartupCorrection()
	h.releaseSession(oldServer, oldWatchCancel)
	h.clearCachedStatus(prefs)
	h.pendingMu.Lock()
	for _, transfer := range h.pendingTransfers {
		transfer.waitForTarget = true
	}
	h.pendingMu.Unlock()

	server, newLC, err := h.openProfileSession(initID, restartedSessionPrefs(prefs))
	if err != nil {
		return err
	}
	// A false result means a newer transition owns the session; nothing to do.
	h.installSession(server, newLC, initID, generation)
	return nil
}

// restartedSessionPrefs restores the settings init would, plus the exit node.
// After init the extension selects the exit node itself, but it does not know
// the helper restarted the session.
func restartedSessionPrefs(prefs *ipn.Prefs) *ipn.MaskedPrefs {
	mp := restoredStartupPrefs(prefs)
	switch {
	case prefs.AutoExitNode.IsSet():
		mp.AutoExitNode = prefs.AutoExitNode
		mp.AutoExitNodeSet = true
	case !prefs.ExitNodeID.IsZero():
		mp.ExitNodeID = prefs.ExitNodeID
		mp.ExitNodeIDSet = true
	case prefs.ExitNodeIP.IsValid():
		mp.ExitNodeIP = prefs.ExitNodeIP
		mp.ExitNodeIPSet = true
	}
	return mp
}
