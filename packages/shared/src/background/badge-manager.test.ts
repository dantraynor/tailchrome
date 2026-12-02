import { describe, it, expect, vi, beforeEach } from "vitest";
import { BadgeManager } from "./badge-manager";
import { baseState } from "../__test__/fixtures";

const unstableBuildNotice =
  "This is an unstable version of Tailscale meant for testing and development purposes. Please report any issues to Tailscale.";

describe("BadgeManager", () => {
  let setIconSpy: ReturnType<typeof vi.fn>;
  let setBadgeTextSpy: ReturnType<typeof vi.fn>;
  let setBadgeColorSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setIconSpy = vi.fn().mockResolvedValue(undefined);
    setBadgeTextSpy = vi.fn();
    setBadgeColorSpy = vi.fn();
    chrome.action.setIcon = setIconSpy as unknown as typeof chrome.action.setIcon;
    chrome.action.setBadgeText = setBadgeTextSpy as unknown as typeof chrome.action.setBadgeText;
    chrome.action.setBadgeBackgroundColor =
      setBadgeColorSpy as unknown as typeof chrome.action.setBadgeBackgroundColor;
  });

  describe("Running state", () => {
    it("sets online icons and clears badge when running without exit node", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState());

      expect(setIconSpy).toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenCalledWith({ text: "" });
    });

    it("shows EN badge when exit node is active", () => {
      const mgr = new BadgeManager();
      mgr.update(
        baseState({
          exitNode: { id: "exit1", hostname: "exit-node", dnsName: "exit-node.example.ts.net.", location: null, online: true },
        })
      );

      expect(setIconSpy).toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenCalledWith({ text: "EN" });
      expect(setBadgeColorSpy).toHaveBeenCalledWith({ color: "#4C78C6" });
    });
  });

  describe("private windows bypassing the exit node", () => {
    const exitNode = { id: "exit1", hostname: "exit-node", dnsName: "exit-node.example.ts.net.", location: null, online: true };
    const unrouted = () => baseState({
      exitNode,
      selectedExitNodeID: "exit1",
      routingHealth: { status: "active", message: "" },
      privateWindowAccess: false,
    });

    it("shows the warning treatment and returns to the exit-node badge once access is granted", () => {
      const mgr = new BadgeManager();
      mgr.update(unrouted());

      expect(setIconSpy).toHaveBeenLastCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-warning.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenLastCalledWith({ text: "!" });
      expect(setBadgeColorSpy).toHaveBeenLastCalledWith({ color: "#E5832A" });

      mgr.update({ ...unrouted(), privateWindowAccess: true });
      expect(setIconSpy).toHaveBeenLastCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenLastCalledWith({ text: "EN" });
    });

    it("does not warn without a selected exit node or before access is known", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState({ privateWindowAccess: false }));
      mgr.update({ ...unrouted(), privateWindowAccess: undefined });

      expect(setIconSpy).not.toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-warning.png" }),
      });
      expect(setBadgeTextSpy).not.toHaveBeenCalledWith({ text: "!" });
    });

    it.each([
      ["a stopped node", { backendState: "Stopped" as const }, ""],
      ["a lost helper", { hostConnected: false }, ""],
      ["a pending login", { backendState: "NeedsLogin" as const }, "?"],
      ["a starting node", { backendState: "Starting" as const }, "..."],
    ])("lets %s keep its own indicator", (_name, overrides, badge) => {
      const mgr = new BadgeManager();
      mgr.update({ ...unrouted(), ...overrides });

      expect(setIconSpy).toHaveBeenLastCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-offline.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenLastCalledWith({ text: badge });
    });

    it("keeps showing the warning while routing is also blocked", () => {
      const mgr = new BadgeManager();
      mgr.update({ ...unrouted(), routingHealth: { status: "blocked", message: "Blocked" } });

      expect(setIconSpy).toHaveBeenLastCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-warning.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenLastCalledWith({ text: "!" });
    });
  });

  describe("Disconnected state", () => {
    it("sets offline icons when host not connected", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState({ hostConnected: false }));

      expect(setIconSpy).toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-offline.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenCalledWith({ text: "" });
    });

    it("sets offline icons when backend is Stopped", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState({ backendState: "Stopped" }));

      expect(setIconSpy).toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-offline.png" }),
      });
    });
  });

  describe("Helper failure state", () => {
    it("shows warning icon with ! badge on an actionable helper failure", () => {
      const mgr = new BadgeManager();
      mgr.update(
        baseState({
          helperFailure: {
            kind: "helper-not-allowed",
            diagnosticCode: "native-host-not-allowed",
            diagnosticMessage: null,
          },
        }),
      );

      expect(setIconSpy).toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-warning.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenCalledWith({ text: "!" });
      expect(setBadgeColorSpy).toHaveBeenCalledWith({ color: "#E5832A" });
    });

    it("does not warn for a non-blocking helper version notice", () => {
      const mgr = new BadgeManager();
      mgr.update(
        baseState({
          helperVersionNotice: {
            installedVersion: "0.1.11",
            releaseVersion: "0.1.12",
            relation: "older",
          },
        }),
      );

      expect(setIconSpy).toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenCalledWith({ text: "" });
    });
  });

  describe.each([false, true])("health warnings with exit node %s", (useExitNode) => {
    const runningState = () => baseState({
      health: [unstableBuildNotice],
      routingHealth: { status: "active", message: "" },
      exitNode: useExitNode
        ? { id: "exit1", hostname: "exit-node", dnsName: "exit-node.example.ts.net.", location: null, online: true }
        : null,
    });
    const expectedBadge = useExitNode ? "EN" : "";

    it("keeps the normal connected indicator for an experimental build notice", () => {
      const mgr = new BadgeManager();
      mgr.update(runningState());

      expect(setIconSpy).toHaveBeenLastCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenLastCalledWith({ text: expectedBadge });
      expect(setBadgeColorSpy).not.toHaveBeenCalledWith({ color: "#E5832A" });
    });

    it.each(["blocked", "conflicted", "unavailable"] as const)(
      "shows a %s routing failure and restores the normal indicator after recovery",
      (status) => {
        const mgr = new BadgeManager();
        const state = runningState();
        mgr.update(state);
        mgr.update({ ...state, routingHealth: { status, message: "Routing failed" } });

        expect(setIconSpy).toHaveBeenLastCalledWith({
          path: expect.objectContaining({ 16: "icons/icon-16-warning.png" }),
        });
        expect(setBadgeTextSpy).toHaveBeenLastCalledWith({ text: "!" });
        expect(setBadgeColorSpy).toHaveBeenLastCalledWith({ color: "#E5832A" });

        mgr.update(state);
        expect(setIconSpy).toHaveBeenLastCalledWith({
          path: expect.objectContaining({ 16: "icons/icon-16.png" }),
        });
        expect(setBadgeTextSpy).toHaveBeenLastCalledWith({ text: expectedBadge });
      },
    );

    it("shows a helper failure despite the build notice and clears it after recovery", () => {
      const mgr = new BadgeManager();
      const state = runningState();
      mgr.update(state);
      mgr.update({
        ...state,
        helperFailure: {
          kind: "helper-stopped",
          diagnosticCode: "native-host-disconnected",
          diagnosticMessage: null,
        },
      });

      expect(setIconSpy).toHaveBeenLastCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-warning.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenLastCalledWith({ text: "!" });

      mgr.update(state);
      expect(setIconSpy).toHaveBeenLastCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenLastCalledWith({ text: expectedBadge });
    });
  });

  describe("NeedsLogin state", () => {
    it("shows offline icons with ? badge", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState({ backendState: "NeedsLogin" }));

      expect(setIconSpy).toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-offline.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenCalledWith({ text: "?" });
      expect(setBadgeColorSpy).toHaveBeenCalledWith({ color: "#4C78C6" });
    });

    it("shows ? badge for NeedsMachineAuth state", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState({ backendState: "NeedsMachineAuth" }));

      expect(setBadgeTextSpy).toHaveBeenCalledWith({ text: "?" });
    });
  });

  describe("Starting state", () => {
    it("shows offline icons with ... badge", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState({ backendState: "Starting" }));

      expect(setIconSpy).toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-offline.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenCalledWith({ text: "..." });
      expect(setBadgeColorSpy).toHaveBeenCalledWith({ color: "#888888" });
    });
  });

  describe("Unknown/default states", () => {
    it("shows offline icons for NoState", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState({ backendState: "NoState" }));

      expect(setIconSpy).toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-offline.png" }),
      });
      expect(setBadgeTextSpy).toHaveBeenCalledWith({ text: "" });
    });

    it("shows offline icons for InUseOtherUser", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState({ backendState: "InUseOtherUser" }));

      expect(setIconSpy).toHaveBeenCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-offline.png" }),
      });
    });
  });

  describe("deduplication", () => {
    it("skips update when badge key has not changed", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState());
      setIconSpy.mockClear();
      setBadgeTextSpy.mockClear();

      // Same state again
      mgr.update(baseState());
      expect(setIconSpy).not.toHaveBeenCalled();
      expect(setBadgeTextSpy).not.toHaveBeenCalled();
    });

    it("updates when state changes", () => {
      const mgr = new BadgeManager();
      mgr.update(baseState());
      setIconSpy.mockClear();

      mgr.update(baseState({ backendState: "Stopped" }));
      expect(setIconSpy).toHaveBeenCalled();
    });
  });

  describe("icon fallback", () => {
    it("falls back to offline icons if warning icon fails", async () => {
      const mgr = new BadgeManager();
      setIconSpy.mockRejectedValueOnce(new Error("icon not found"));

      mgr.update(
        baseState({
          helperFailure: {
            kind: "helper-unavailable",
            diagnosticCode: "native-host-unavailable",
            diagnosticMessage: null,
          },
        }),
      );

      // Let the rejection handler run
      await vi.waitFor(() => {
        expect(setIconSpy).toHaveBeenCalledTimes(2);
      });

      // Second call should use offline icons as fallback
      expect(setIconSpy).toHaveBeenLastCalledWith({
        path: expect.objectContaining({ 16: "icons/icon-16-offline.png" }),
      });
    });
  });
});
