package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strconv"
	"strings"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/net/netx"
	"tailscale.com/net/tsaddr"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/types/netmap"
)

var errProxyDestinationDenied = errors.New("destination is not permitted by the current routing policy")

const (
	proxyDialTimeout     = 15 * time.Second
	peerHandshakeTimeout = 16 * time.Second
	peerDialTimeout      = 33 * time.Second
)

// These addresses must never become reachable via a broad subnet advertisement.
var forbiddenProxyRanges = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"), netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"), netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"), netip.MustParsePrefix("::/128"),
	netip.MustParsePrefix("::1/128"), netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("ff00::/8"),
}

func safeProxyIP(ip netip.Addr) bool {
	if !ip.IsValid() || ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	for _, p := range forbiddenProxyRanges {
		if p.Contains(ip) {
			return false
		}
	}
	return true
}

func safeProxyRoute(p netip.Prefix) bool {
	if !p.IsValid() || p.Bits() == 0 || p.Addr().Is4In6() {
		return false
	}
	for _, blocked := range forbiddenProxyRanges {
		if p.Overlaps(blocked) {
			return false
		}
	}
	return true
}

// Only primary routes authorized in AllowedIPs are accepted; advertisements and
// the extension's truncated peer list are not an authorization source.
func approvedProxySubnet(nm *netmap.NetworkMap, ip netip.Addr) bool {
	for _, peer := range nm.Peers {
		for _, primary := range peer.PrimaryRoutes().All() {
			if !safeProxyRoute(primary) || !primary.Contains(ip) {
				continue
			}
			for _, allowed := range peer.AllowedIPs().All() {
				if allowed == primary {
					return true
				}
			}
		}
	}
	return false
}

func selectedExitRoutesIP(nm *netmap.NetworkMap, prefs *ipn.Prefs, ip netip.Addr) bool {
	if prefs.ExitNodeID == "" {
		return false
	}
	for _, peer := range nm.Peers {
		if peer.StableID() != prefs.ExitNodeID {
			continue
		}
		for _, p := range peer.AllowedIPs().All() {
			if p.Bits() == 0 && p.Contains(ip) {
				return true
			}
		}
	}
	return false
}

func proxyIPAllowed(nm *netmap.NetworkMap, prefs *ipn.Prefs, ip netip.Addr, lan []netip.Prefix) (allowed, localLAN bool) {
	ip = ip.Unmap()
	if nm == nil || prefs == nil || !prefs.WantRunning || !safeProxyIP(ip) {
		return false, false
	}
	if tsaddr.IsTailscaleIP(ip) {
		return true, false
	}
	if prefs.RouteAll && approvedProxySubnet(nm, ip) {
		return true, false
	}
	if prefs.ExitNodeID != "" && prefs.ExitNodeAllowLANAccess && ip.IsPrivate() {
		for _, p := range lan {
			if p.Contains(ip) {
				return true, true
			}
		}
	}
	if !ip.IsPrivate() && selectedExitRoutesIP(nm, prefs, ip) {
		return true, false
	}
	return false, false
}

func proxyLANPrefixes() []netip.Prefix {
	interfaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var prefixes []netip.Prefix
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, addr := range addrs {
			p, err := netip.ParsePrefix(addr.String())
			if err == nil && p.Addr().IsPrivate() && !tsaddr.IsTailscaleIP(p.Addr()) && safeProxyRoute(p) {
				prefixes = append(prefixes, p.Masked())
			}
		}
	}
	return prefixes
}

func proxyMagicDNSAddresses(nm *netmap.NetworkMap, hostname string) []netip.Addr {
	hostname = strings.ToLower(strings.TrimSuffix(hostname, "."))
	// A bare name is shorthand for a name under this tailnet's own suffix. A
	// node shared in from another tailnet keeps that tailnet's suffix and is
	// named by its owner, so it must only answer to its full name.
	_, suffix, _ := strings.Cut(strings.ToLower(strings.TrimSuffix(nm.SelfName(), ".")), ".")
	var ips []netip.Addr
	add := func(node tailcfg.NodeView) {
		if !node.Valid() {
			return
		}
		fqdn := strings.ToLower(strings.TrimSuffix(node.Name(), "."))
		short, nodeSuffix, _ := strings.Cut(fqdn, ".")
		if hostname != fqdn && (hostname != short || nodeSuffix != suffix) {
			return
		}
		for _, addr := range node.Addresses().All() {
			ips = append(ips, addr.Addr().Unmap())
		}
	}
	add(nm.SelfNode)
	for _, peer := range nm.Peers {
		add(peer)
	}
	for _, record := range nm.DNS.ExtraRecords {
		name, valid := dnsName(record.Name)
		if !valid || name != hostname || (record.Type != "" && record.Type != "A" && record.Type != "AAAA") {
			continue
		}
		if ip, err := netip.ParseAddr(record.Value); err == nil {
			ips = append(ips, ip.Unmap())
		}
	}
	return ips
}

func (h *Host) dialAllowedProxyDestination(parent context.Context, ts *tsnet.Server, network, address string) (net.Conn, error) {
	if network != "tcp" && network != "tcp4" && network != "tcp6" {
		return nil, errProxyDestinationDenied
	}
	hostname, portText, err := net.SplitHostPort(address)
	if err != nil {
		return nil, errProxyDestinationDenied
	}
	port, err := strconv.ParseUint(portText, 10, 16)
	if err != nil || port == 0 {
		return nil, errProxyDestinationDenied
	}
	currentServer, lc, generation := h.sessionSnapshot()
	if lc == nil || currentServer != ts {
		return nil, errProxyDestinationDenied
	}
	started := time.Now()
	ctx, cancel := context.WithDeadline(parent, started.Add(proxyDialTimeout))
	defer cancel()
	prefs, err := lc.GetPrefs(ctx)
	if err != nil {
		return nil, errProxyDestinationDenied
	}
	h.stateMu.Lock()
	nm := h.lastNetMap
	h.stateMu.Unlock()
	if nm == nil || !prefs.WantRunning {
		return nil, errProxyDestinationDenied
	}

	var ips []netip.Addr
	if ip, err := netip.ParseAddr(hostname); err == nil {
		ips = []netip.Addr{ip.Unmap()}
	} else if ips = proxyMagicDNSAddresses(nm, hostname); len(ips) == 0 {
		var matched bool
		if prefs.CorpDNS {
			ips, matched, err = resolveRestrictedDNS(ctx, network, hostname, nm, string(prefs.ExitNodeID), func(ctx context.Context, network, address string) (net.Conn, error) {
				h.sessionMu.RLock()
				defer h.sessionMu.RUnlock()
				if h.lc != lc || h.sessionGeneration != generation {
					return nil, errProxyDestinationDenied
				}
				currentPrefs, err := lc.GetPrefs(ctx)
				if err != nil || !sameProxyPrefs(prefs, currentPrefs) {
					return nil, errProxyDestinationDenied
				}
				return dialProxyDNS(ctx, ts, nm, prefs, network, address)
			})
		}
		if err != nil {
			return nil, errProxyDestinationDenied
		}
		if !matched {
			if prefs.ExitNodeID == "" {
				return nil, errProxyDestinationDenied
			}
			if prefs.CorpDNS {
				ips, err = queryProxyDNS(ctx, lc, network, hostname)
			} else {
				// Exit DNS is independent of accepting the tailnet DNS settings.
				// QueryDNS has no upstream routes when CorpDNS is disabled.
				sessionCurrent := func() bool { return h.isCurrentSession(lc, generation) }
				ips, err = queryExitProxyDNS(ctx, nm, string(prefs.ExitNodeID), network, hostname, sessionCurrent, func(ctx context.Context, network, address string) (net.Conn, error) {
					h.sessionMu.RLock()
					defer h.sessionMu.RUnlock()
					if h.lc != lc || h.sessionGeneration != generation {
						return nil, errProxyDestinationDenied
					}
					return dialProxyDNSNetstack(ctx, ts, network, address)
				})
			}
			if err != nil {
				return nil, errProxyDestinationDenied
			}
		}
	}
	if len(ips) == 0 {
		return nil, errProxyDestinationDenied
	}
	currentPrefs, err := lc.GetPrefs(ctx)
	if err != nil || !sameProxyPrefs(prefs, currentPrefs) {
		return nil, errProxyDestinationDenied
	}
	status, err := lc.StatusWithoutPeers(ctx)
	if err != nil || status.BackendState != "Running" || status.Self == nil || !nm.SelfNode.Valid() || status.Self.ID != nm.SelfNode.StableID() {
		return nil, errProxyDestinationDenied
	}
	lan := proxyLANPrefixes()
	var destinations []netip.AddrPort
	localAddresses := make(map[netip.Addr]bool)
	for _, ip := range ips {
		ip = ip.Unmap()
		allowed, local := proxyIPAllowed(nm, prefs, ip, lan)
		// Validate every answer before dialing any. Never resolve the name twice.
		if !allowed {
			return nil, errProxyDestinationDenied
		}
		if (network == "tcp4" && !ip.Is4()) || (network == "tcp6" && !ip.Is6()) {
			continue
		}
		destinations = append(destinations, netip.AddrPortFrom(ip, uint16(port)))
		localAddresses[ip] = local
	}
	if len(destinations) == 0 {
		return nil, errProxyDestinationDenied
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	dialer := ts.Sys().Dialer.Get()
	return dialProxyTargets(parent, started, destinations, func(ctx context.Context, network, address string) (net.Conn, error) {
		target, err := netip.ParseAddrPort(address)
		h.sessionMu.RLock()
		defer h.sessionMu.RUnlock()
		h.stateMu.Lock()
		currentMap := h.lastNetMap == nm
		h.stateMu.Unlock()
		if !currentMap || err != nil || h.lc != lc || h.sessionGeneration != generation {
			return nil, errProxyDestinationDenied
		}
		local := localAddresses[target.Addr()]
		if local || tsaddr.IsTailscaleIP(target.Addr()) {
			// A staggered attempt or a second handshake can outlive a
			// routing change, even within the same session.
			currentPrefs, err := lc.GetPrefs(ctx)
			if err != nil || !sameProxyPrefs(prefs, currentPrefs) {
				return nil, errProxyDestinationDenied
			}
		}
		if local {
			var localDialer net.Dialer
			return localDialer.DialContext(ctx, network, target.String())
		}
		// UserDial may fall back to the OS after a route disappears. A protected
		// connection must stay in netstack even during that route-change race.
		if dialer.NetstackDialTCP == nil {
			return nil, errProxyDestinationDenied
		}
		return dialer.NetstackDialTCP(ctx, target)
	})
}

func dialProxyTargets(ctx context.Context, started time.Time, targets []netip.AddrPort, dial netx.DialFunc) (net.Conn, error) {
	if len(targets) == 0 {
		return nil, errProxyDestinationDenied
	}
	timeout := peerDialTimeout
	for _, target := range targets {
		if !tsaddr.IsTailscaleIP(target.Addr()) {
			timeout = proxyDialTimeout
			break
		}
	}
	ctx, cancel := context.WithDeadline(ctx, started.Add(timeout))
	defer cancel()
	if timeout == proxyDialTimeout {
		return netx.RaceDial(ctx, targets, dial, 300*time.Millisecond)
	}
	return netx.RaceDial(ctx, targets, func(ctx context.Context, network, address string) (net.Conn, error) {
		// Netstack sends SYNs at roughly 0, 1, 3, 7, 15 and 31 seconds.
		// If a cold peer misses the first five, restart the handshake once
		// instead of waiting another 16s. The first dial must have ended,
		// and the same session and policy checks must pass again. No HTTP
		// data has been sent, and the original address is never re-resolved.
		first, stop := context.WithTimeout(ctx, peerHandshakeTimeout)
		conn, err := dial(first, network, address)
		stop()
		if first.Err() != context.DeadlineExceeded || !errors.Is(err, context.DeadlineExceeded) || ctx.Err() != nil {
			return conn, err
		}
		return dial(ctx, network, address)
	}, 300*time.Millisecond)
}

func queryProxyDNS(ctx context.Context, lc *local.Client, network, hostname string) ([]netip.Addr, error) {
	return lookupSplitDNS(ctx, network, hostname, func(ctx context.Context, name, queryType string) ([]byte, error) {
		wire, _, err := lc.QueryDNS(ctx, name, queryType)
		return wire, err
	})
}

// Called only for literal nameservers from the authoritative DNS configuration.
func dialProxyDNS(ctx context.Context, ts *tsnet.Server, nm *netmap.NetworkMap, prefs *ipn.Prefs, network, address string) (net.Conn, error) {
	target, err := netip.ParseAddrPort(address)
	if err != nil || !safeProxyIP(target.Addr()) {
		return nil, errProxyDestinationDenied
	}
	allowed, local := proxyIPAllowed(nm, prefs, target.Addr(), proxyLANPrefixes())
	publicDNS := !target.Addr().IsPrivate() && !tsaddr.IsTailscaleIP(target.Addr())
	if (!allowed && publicDNS && prefs.ExitNodeID == "") || local {
		var dialer net.Dialer
		return dialer.DialContext(ctx, network, target.String())
	}
	if !allowed {
		return nil, errProxyDestinationDenied
	}
	dialer := ts.Sys().Dialer.Get()
	if strings.HasPrefix(network, "udp") && dialer.NetstackDialUDP != nil {
		return dialer.NetstackDialUDP(ctx, target)
	}
	if strings.HasPrefix(network, "tcp") && dialer.NetstackDialTCP != nil {
		return dialer.NetstackDialTCP(ctx, target)
	}
	return nil, errProxyDestinationDenied
}

func sameProxyPrefs(a, b *ipn.Prefs) bool {
	return a.WantRunning == b.WantRunning && a.RouteAll == b.RouteAll && a.ExitNodeID == b.ExitNodeID && a.ExitNodeAllowLANAccess == b.ExitNodeAllowLANAccess && a.CorpDNS == b.CorpDNS && a.ControlURL == b.ControlURL
}

// Profile changes reuse tsnet. Advance the session generation and discard
// profile-scoped caches before switching, then restart the watcher afterwards
// so no state from the previous profile remains reachable. The caller must
// defer the returned function to reopen web admission after the mutation.
func (h *Host) beginProxyProfileChange(lc *local.Client) func() {
	finishWebChange := h.beginWebSessionChange()
	return h.beginProxyProfileChangeLocked(lc, finishWebChange)
}

// beginProxyProfileChangeLocked performs the identity invalidation while the
// caller owns the web admission transition. Native commands use
// beginProxyProfileChange; web logout uses this split form from its LocalAPI
// transport boundary so invalidation happens immediately before the authorized
// logout mutation, including when that mutation later fails.
func (h *Host) beginProxyProfileChangeLocked(lc *local.Client, finishWebChange func()) func() {
	h.sessionMu.Lock()
	if h.lc != lc {
		h.sessionMu.Unlock()
		finishWebChange()
		return func() {}
	}
	oldCancel := h.watchCancel
	h.watchCancel = nil
	h.sessionGeneration++
	generation := h.sessionGeneration
	h.clearCachedStatus(nil)
	h.sessionMu.Unlock()
	h.clearWebServer()
	if oldCancel != nil {
		oldCancel()
	}
	return func() {
		defer finishWebChange()
		ctx, cancel := context.WithCancel(context.Background())
		h.sessionMu.Lock()
		if h.lc != lc || h.sessionGeneration != generation {
			h.sessionMu.Unlock()
			cancel()
			return
		}
		h.watchCancel = cancel
		h.sessionMu.Unlock()
		go h.watchIPNBus(ctx, lc, generation)
	}
}
