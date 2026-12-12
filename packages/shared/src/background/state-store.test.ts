import { describe, it, expect, vi } from "vitest";
import { StateStore } from "./state-store";
import type { StatusUpdate } from "../types";
import { makePeer } from "../__test__/fixtures";

const unstableBuildNotice =
  "This is an unstable version of Tailscale meant for testing and development purposes. Please report any issues to Tailscale.";

describe("StateStore", () => {
  describe("initial state", () => {
    it("starts disconnected and uninitialized", () => {
      const store = new StateStore();
      const state = store.getState();
      expect(state.hostConnected).toBe(false);
      expect(state.initialized).toBe(false);
      expect(state.backendState).toBe("NoState");
      expect(state.proxyPort).toBeNull();
      expect(state.peers).toEqual([]);
      expect(state.health).toEqual([]);
      expect(state.splitDNSDomains).toEqual([]);
      expect(state.helperFailure).toBeNull();
      expect(state.helperVersionNotice).toBeNull();
      expect(state.repairRegistrationAvailable).toBe(false);
    });
  });

  describe("update", () => {
    it("merges partial state", () => {
      const store = new StateStore();
      store.update({ hostConnected: true, proxyPort: 1055 });
      const state = store.getState();
      expect(state.hostConnected).toBe(true);
      expect(state.proxyPort).toBe(1055);
      // Other fields unchanged
      expect(state.initialized).toBe(false);
      expect(state.backendState).toBe("NoState");
    });

    it("overwrites previous values", () => {
      const store = new StateStore();
      store.update({ proxyPort: 1055 });
      store.update({ proxyPort: 2080 });
      expect(store.getState().proxyPort).toBe(2080);
    });

    it("does not increment or notify for a shallow no-op", () => {
      const store = new StateStore();
      const listener = vi.fn();
      store.subscribe(listener);

      store.update({ hostConnected: false, proxyPort: null });

      expect(store.getState().stateVersion).toBe(0);
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe("subscribe", () => {
    it("notifies listeners on update", () => {
      const store = new StateStore();
      const listener = vi.fn();
      store.subscribe(listener);
      store.update({ hostConnected: true });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ hostConnected: true })
      );
    });

    it("supports multiple listeners", () => {
      const store = new StateStore();
      const a = vi.fn();
      const b = vi.fn();
      store.subscribe(a);
      store.subscribe(b);
      store.update({ initialized: true });
      expect(a).toHaveBeenCalledTimes(1);
      expect(b).toHaveBeenCalledTimes(1);
    });

    it("unsubscribes correctly", () => {
      const store = new StateStore();
      const listener = vi.fn();
      const unsub = store.subscribe(listener);
      unsub();
      store.update({ hostConnected: true });
      expect(listener).not.toHaveBeenCalled();
    });

    it("continues notifying other listeners when one throws", () => {
      const store = new StateStore();
      const bad = vi.fn(() => {
        throw new Error("boom");
      });
      const good = vi.fn();
      store.subscribe(bad);
      store.subscribe(good);
      store.update({ hostConnected: true });
      expect(bad).toHaveBeenCalled();
      expect(good).toHaveBeenCalled();
    });
  });

  describe("applyStatusUpdate", () => {
    const healthStatus = (health: string[]): StatusUpdate => ({
      backendState: "Running",
      running: true,
      tailnet: "example.ts.net",
      magicDNSSuffix: "example.ts.net",
      selfNode: null,
      needsLogin: false,
      browseToURL: "",
      exitNode: null,
      peers: [],
      prefs: null,
      health,
      error: null,
    });

    it.each([
      { health: [unstableBuildNotice], expected: [] },
      {
        health: ["Network down", unstableBuildNotice, "Unknown health warning"],
        expected: ["Network down", "Unknown health warning"],
      },
      {
        health: ["An experimental connection failed", "Unstable network detected"],
        expected: ["An experimental connection failed", "Unstable network detected"],
      },
      { health: [], expected: [] },
    ])("keeps operational warnings from legacy helper health $health", ({ health, expected }) => {
      const store = new StateStore();
      const original = [...health];
      store.applyStatusUpdate(healthStatus(health));

      expect(store.getState().health).toEqual(expected);
      expect(health).toEqual(original);
    });

    it("clears stale warnings when only the build notice remains and when health clears", () => {
      const store = new StateStore();
      store.applyStatusUpdate(healthStatus(["Network down", unstableBuildNotice]));
      expect(store.getState().health).toEqual(["Network down"]);

      store.applyStatusUpdate(healthStatus([unstableBuildNotice]));
      expect(store.getState().health).toEqual([]);

      store.applyStatusUpdate(healthStatus(["Network down"]));
      store.applyStatusUpdate(healthStatus([]));
      expect(store.getState().health).toEqual([]);
    });

    it("surfaces native peer-list truncation as a health warning", () => {
      const store = new StateStore();
      store.applyStatusUpdate({
        backendState: "Running",
        running: true,
        tailnet: "t",
        magicDNSSuffix: "",
        selfNode: null,
        needsLogin: false,
        browseToURL: "",
        exitNode: null,
        peers: [],
        peersTruncated: true,
        totalPeers: 12000,
        prefs: null,
        health: [unstableBuildNotice],
        error: null,
      });

      expect(store.getState().health).toEqual([
        expect.stringContaining("0 of 12000 devices"),
      ]);
    });

    it("maps status fields to state", () => {
      const store = new StateStore();
      const status: StatusUpdate = {
        backendState: "Running",
        running: true,
        tailnet: "my-tailnet",
        magicDNSSuffix: "my-tailnet.ts.net",
        splitDNSDomains: ["internal.example.com"],
        dnsRoutes: ["Internal.Example.", "*.invalid", "internal.example"],
        selfNode: {
          id: "self1",
          hostname: "my-machine",
          dnsName: "my-machine.my-tailnet.ts.net.",
          tailscaleIPs: ["100.64.0.1"],
          os: "linux",
          online: true,
          keyExpiry: null,
        },
        needsLogin: false,
        browseToURL: "",
        exitNode: null,
        peers: [],
        prefs: null,
        health: [],
        error: null,
      };

      store.applyStatusUpdate(status);
      const state = store.getState();
      expect(state.backendState).toBe("Running");
      expect(state.tailnet).toBe("my-tailnet");
      expect(state.magicDNSSuffix).toBe("my-tailnet.ts.net");
      expect(state.splitDNSDomains).toEqual(["internal.example.com"]);
      expect(state.selfNode?.hostname).toBe("my-machine");

      store.applyStatusUpdate({ ...status, splitDNSDomains: ["office.example.com"] });
      expect(store.getState().splitDNSDomains).toEqual(["office.example.com"]);

      store.applyStatusUpdate({ ...status, splitDNSDomains: [] });
      expect(store.getState().splitDNSDomains).toEqual([]);

      store.applyStatusUpdate(status);
      const { splitDNSDomains: _, ...olderHostStatus } = status;
      store.applyStatusUpdate(olderHostStatus);
      expect(store.getState().splitDNSDomains).toEqual([]);
      expect(state.dnsRoutes).toEqual(["internal.example"]);
      store.applyStatusUpdate({ ...status, dnsRoutes: undefined, splitDNSDomains: undefined });
      expect(store.getState().dnsRoutes).toEqual(["internal.example"]);
      store.applyStatusUpdate({ ...status, dnsRoutes: undefined });
      expect(store.getState().dnsRoutes).toEqual(["internal.example.com"]);
      store.applyStatusUpdate({ ...status, dnsRoutes: undefined, splitDNSDomains: [] });
      expect(store.getState().dnsRoutes).toEqual(["internal.example.com"]);
      store.applyStatusUpdate({ ...status, dnsRoutes: [] });
      expect(store.getState().dnsRoutes).toEqual([]);
    });

    it("keeps raw status errors out of normal state copy", () => {
      const store = new StateStore();
      store.applyStatusUpdate({
        backendState: "Stopped",
        running: false,
        tailnet: null,
        magicDNSSuffix: "",
        selfNode: null,
        needsLogin: false,
        browseToURL: "",
        exitNode: null,
        peers: [],
        prefs: null,
        health: [],
        error:
          "failed at /Users/alice/private https://control.example.test token=secret",
      });

      expect(store.getState().error).toBe("Tailscale reported a problem.");
      expect(store.getState().helperDiagnostic).toEqual({
        diagnosticCode: "helper-status-error",
        diagnosticMessage:
          "failed at [redacted-home]/private [redacted-url] token=[redacted-credential]",
      });
    });

    it("defaults missing arrays on selfNode", () => {
      const store = new StateStore();
      const status: StatusUpdate = {
        backendState: "Running",
        running: true,
        tailnet: "t",
        magicDNSSuffix: "",
        selfNode: {
          id: "s",
          hostname: "h",
          dnsName: "d",
          tailscaleIPs: undefined as unknown as string[],
          os: "linux",
          online: true,
          keyExpiry: null,
        },
        needsLogin: false,
        browseToURL: "",
        exitNode: null,
        peers: [],
        prefs: null,
        health: [],
        error: null,
      };

      store.applyStatusUpdate(status);
      expect(store.getState().selfNode?.tailscaleIPs).toEqual([]);
    });

    it("defaults missing arrays on peers", () => {
      const store = new StateStore();
      const status: StatusUpdate = {
        backendState: "Running",
        running: true,
        tailnet: "t",
        magicDNSSuffix: "",
        selfNode: null,
        needsLogin: false,
        browseToURL: "",
        exitNode: null,
        peers: [
          {
            id: "p1",
            hostname: "peer",
            dnsName: "peer.ts.net.",
            tailscaleIPs: undefined as unknown as string[],
            os: "linux",
            online: true,
            active: true,
            exitNode: false,
            exitNodeOption: false,
            isSubnetRouter: false,
            subnets: undefined as unknown as string[],
            tags: undefined as unknown as string[],
            rxBytes: 0,
            txBytes: 0,
            lastSeen: null,
            lastHandshake: null,
            keyExpiry: null,
            location: null,
            taildropTarget: false,
            sshHost: false,
            userId: 1,
            userName: "u",
            userLoginName: "u@e",
            userProfilePicURL: "",
          },
        ],
        prefs: null,
        health: [],
        error: null,
      };

      store.applyStatusUpdate(status);
      const peer = store.getState().peers[0]!;
      expect(peer.tailscaleIPs).toEqual([]);
      expect(peer.subnets).toEqual([]);
      expect(peer.tags).toEqual([]);
    });

    it("lists peers by machine name whatever order the helper sends", () => {
      const peers = [
        makePeer({ id: "n4", hostname: "Zulu", dnsName: "zulu.example.ts.net." }),
        makePeer({ id: "n7", hostname: "alpha", dnsName: "alpha-2.example.ts.net." }),
        makePeer({ id: "n3", hostname: "Mike", dnsName: "" }),
        makePeer({ id: "n6", hostname: "twin", dnsName: "twin.example.ts.net." }),
        makePeer({ id: "n1", hostname: "alpha", dnsName: "alpha.example.ts.net." }),
        makePeer({ id: "n5", hostname: "twin", dnsName: "twin.example.ts.net." }),
        makePeer({ id: "n2", hostname: "bravo", dnsName: "Bravo.example.ts.net." }),
      ];
      const status: StatusUpdate = {
        backendState: "Running",
        running: true,
        tailnet: "t",
        magicDNSSuffix: "example.ts.net",
        selfNode: null,
        needsLogin: false,
        browseToURL: "",
        exitNode: null,
        peers,
        prefs: null,
        health: [],
        error: null,
      };
      const want = ["n1", "n7", "n2", "n3", "n5", "n6", "n4"];

      // Older helpers send a different order on every status update.
      for (const order of [peers, [...peers].reverse()]) {
        const store = new StateStore();
        store.applyStatusUpdate({ ...status, peers: order });
        expect(store.getState().peers.map((peer) => peer.id)).toEqual(want);
      }
      // The helper's reply is not reordered in place.
      expect(peers[0]!.id).toBe("n4");
    });

    it("handles null peers array from native host", () => {
      const store = new StateStore();
      const status: StatusUpdate = {
        backendState: "Running",
        running: true,
        tailnet: "t",
        magicDNSSuffix: "",
        selfNode: null,
        needsLogin: false,
        browseToURL: "",
        exitNode: null,
        peers: undefined as unknown as [],
        prefs: null,
        health: undefined as unknown as string[],
        error: null,
      };

      store.applyStatusUpdate(status);
      expect(store.getState().peers).toEqual([]);
      expect(store.getState().health).toEqual([]);
    });

    it("keeps pending exit node until status confirms it", () => {
      const store = new StateStore();
      store.update({ pendingExitNodeID: "node123" });

      store.applyStatusUpdate({
        backendState: "Running",
        running: true,
        tailnet: "t",
        magicDNSSuffix: "",
        selfNode: null,
        needsLogin: false,
        browseToURL: "",
        exitNode: null,
        peers: [],
        prefs: null,
        health: [],
        error: null,
      });
      expect(store.getState().pendingExitNodeID).toBe("node123");

      store.applyStatusUpdate({
        backendState: "Running",
        running: true,
        tailnet: "t",
        magicDNSSuffix: "",
        selfNode: null,
        needsLogin: false,
        browseToURL: "",
        exitNode: { id: "node123", hostname: "nyc", dnsName: "nyc.example.ts.net.", location: null, online: true },
        peers: [],
        prefs: null,
        health: [],
        error: null,
      });
      expect(store.getState().pendingExitNodeID).toBeNull();
    });

    it("notifies listeners after applying status", () => {
      const store = new StateStore();
      const listener = vi.fn();
      store.subscribe(listener);

      store.applyStatusUpdate({
        backendState: "NeedsLogin",
        running: false,
        tailnet: null,
        magicDNSSuffix: "",
        selfNode: null,
        needsLogin: true,
        browseToURL: "https://login.tailscale.com/...",
        exitNode: null,
        peers: [],
        prefs: null,
        health: [],
        error: null,
      });

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({ backendState: "NeedsLogin" })
      );
    });

    it("falls back to authURL when browseToURL is empty", () => {
      const store = new StateStore();

      store.applyStatusUpdate({
        backendState: "NeedsLogin",
        running: false,
        tailnet: null,
        magicDNSSuffix: "",
        selfNode: null,
        needsLogin: true,
        browseToURL: "",
        authURL: "https://login.tailscale.com/a/from-status",
        exitNode: null,
        peers: [],
        prefs: null,
        health: [],
        error: null,
      });

      expect(store.getState().browseToURL).toBe(
        "https://login.tailscale.com/a/from-status"
      );
    });
  });
});
