package main

import (
	"cmp"
	"context"
	"fmt"
	"maps"
	"net/netip"
	"slices"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/netmap"
)

// initialRoutingMap seeds the proxy's routing data from the watcher snapshot.
// Status identifies the peers, but full nodes are needed for their addresses,
// route policy and exit-node DNS services and resolvers.
func initialRoutingMap(ctx context.Context, lc *local.Client, status *ipnstate.Status) (*netmap.NetworkMap, error) {
	self := status.Self
	if self == nil || !self.InNetworkMap {
		return nil, nil
	}
	dns, err := lc.DNSConfig(ctx)
	if err != nil {
		return nil, fmt.Errorf("read DNS config: %w", err)
	}
	node := &tailcfg.Node{ID: self.NodeID, StableID: self.ID, Name: self.DNSName, Key: self.PublicKey}
	for _, ip := range self.TailscaleIPs {
		node.Addresses = append(node.Addresses, netip.PrefixFrom(ip, ip.BitLen()))
	}
	nm := &netmap.NetworkMap{SelfNode: node.View(), DNS: *dns, Peers: make([]tailcfg.NodeView, 0, len(status.Peer))}
	for _, peer := range status.Peer {
		if !peer.InNetworkMap {
			continue
		}
		n, err := lc.PeerByID(ctx, peer.NodeID)
		if err != nil {
			return nil, fmt.Errorf("read peer %d: %w", peer.NodeID, err)
		}
		nm.Peers = append(nm.Peers, n.View())
	}
	slices.SortFunc(nm.Peers, compareNodeID)
	return nm, nil
}

// updateRoutingMap publishes a new snapshot so proxy dials can retain an
// immutable view and detect changes while resolving or connecting.
func updateRoutingMap(ctx context.Context, lc *local.Client, current *netmap.NetworkMap, n ipn.Notify) (*netmap.NetworkMap, error) {
	if n.InitialStatus != nil {
		return initialRoutingMap(ctx, lc, n.InitialStatus)
	}
	if current == nil && n.SelfChange == nil {
		return nil, nil
	}
	next := new(netmap.NetworkMap)
	if current != nil {
		*next = *current
	}
	if n.SelfChange != nil {
		// Tailscale also sends SelfChange for DNS-only control plane updates.
		dns, err := lc.DNSConfig(ctx)
		if err != nil {
			return nil, fmt.Errorf("read DNS config: %w", err)
		}
		next.DNS = *dns
		next.SelfNode = n.SelfChange.View()
	}
	if len(n.PeersChanged) != 0 || len(n.PeersRemoved) != 0 {
		peers := make(map[tailcfg.NodeID]tailcfg.NodeView, len(next.Peers))
		for _, peer := range next.Peers {
			peers[peer.ID()] = peer
		}
		for _, id := range n.PeersRemoved {
			delete(peers, id)
		}
		for _, peer := range n.PeersChanged {
			peers[peer.ID] = peer.View()
		}
		next.Peers = slices.SortedFunc(maps.Values(peers), compareNodeID)
	}
	return next, nil
}

func compareNodeID(a, b tailcfg.NodeView) int {
	return cmp.Compare(a.ID(), b.ID())
}
