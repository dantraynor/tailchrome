import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { StatusUpdate, TailscaleState } from "../types";
import { baseState, makePeer } from "../__test__/fixtures";
import { policyFromState, RoutingProtection, ROUTING_STORAGE_KEY } from "./routing-protection";

const prefs = {
  exitNodeID: "exit1",
  exitNodeAllowLANAccess: false,
  corpDNS: true,
  shieldsUp: false,
};
function connected(overrides: Partial<TailscaleState> = {}): TailscaleState {
  return baseState({
    selfNode: { ...makePeer(), keyExpiry: null, id: "self1" },
    prefs,
    exitNode: {
      id: "exit1",
      hostname: "exit",
      dnsName: "exit.example.ts.net",
      online: true,
      location: null,
    },
    ...overrides,
  });
}
function status(state: TailscaleState): StatusUpdate {
  return {
    ...state,
    running: state.backendState === "Running",
    needsLogin: false,
    browseToURL: "",
    magicDNSSuffix: state.magicDNSSuffix || "",
  };
}
const offline = () =>
  connected({
    hostConnected: false,
    proxyEnabled: false,
    proxyPort: null,
    backendState: "NoState",
  });
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("routing protection", () => {
  let saved: Record<string, unknown>;
  beforeEach(() => {
    saved = {};
    vi.spyOn(chrome.storage.local, "get").mockImplementation(async (key) => ({
      [key as string]: saved[key as string],
    }));
    vi.spyOn(chrome.storage.local, "set").mockImplementation(async (value) => {
      Object.assign(saved, value);
    });
  });
  afterEach(() => vi.restoreAllMocks());
  it("blocks during startup before storage resolves", () => {
    const routing = new RoutingProtection();
    expect(routing.decorate(baseState()).routingPolicy).toMatchObject({
      mode: "blocked",
      domainSplit: { mode: "bypass", domains: [] },
    });
  });
  it("preserves selection when the selected node disappears from status", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    const missing = connected({ exitNode: null });
    routing.confirmStatus(status(missing), missing);
    expect(routing.decorate(missing)).toMatchObject({
      selectedExitNodeID: "exit1",
      routingPolicy: { mode: "blocked" },
    });
  });
  it.each(["prefs", "selfNode"] as const)("blocks an initial Running status without %s", async (field) => {
    const routing = new RoutingProtection();
    await routing.restore();
    const incomplete = connected({ [field]: null, exitNode: null });
    routing.confirmStatus(status(incomplete), incomplete);
    expect(routing.decorate(incomplete).routingPolicy).toMatchObject({
      mode: "blocked", blockAll: true,
    });
    routing.confirmStatus(status(connected()), connected());
    expect(routing.decorate(connected()).routingPolicy).toMatchObject({
      mode: "active", selectedExitNodeID: "exit1",
    });
  });
  it("restores protection across worker and browser restarts without a stale port", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    await flush();
    expect(JSON.stringify(saved)).not.toContain("proxyPort");
    const restored = new RoutingProtection();
    await restored.restore();
    expect(restored.decorate(offline()).routingPolicy).toMatchObject({
      mode: "blocked",
      selectedExitNodeID: "exit1",
      proxyPort: null,
    });
  });
  it.each([
    { mode: "bypass" as const, domains: [] },
    { mode: "only" as const, domains: ["work.example"] },
  ])("restores routing when browser storage reorders split-setting keys: $mode", async (domainSplit) => {
    const state = connected({ domainSplit, dnsRoutes: ["internal.example"] });
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(state), state);
    await flush();

    // Chrome serializes object keys alphabetically across a real restart.
    // Keep every value intact while reproducing that storage representation.
    saved[ROUTING_STORAGE_KEY] = JSON.parse(JSON.stringify(
      saved[ROUTING_STORAGE_KEY],
      (_key, value) => value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
        : value,
    ));
    const restored = new RoutingProtection();
    await restored.restore();
    const disconnected = { ...offline(), domainSplit };
    expect(restored.decorate(disconnected).routingPolicy).toMatchObject({
      mode: "blocked", selectedExitNodeID: "exit1", dnsRoutes: ["internal.example"],
    });
    expect(restored.decorate(disconnected).routingPolicy?.blockAll).not.toBe(true);
    restored.confirmStatus(status(state), state);
    expect(restored.decorate(state).routingPolicy).toMatchObject({
      mode: "active", selectedExitNodeID: "exit1", domainSplit,
    });
  });
  it.each([
    null,
    { mode: "unknown", domains: [] },
    { mode: "only", domains: "work.example" },
    { mode: "only", domains: ["work.example", "work.example"] },
    { mode: "only", domains: ["not a domain"] },
    { domains: [] },
    { mode: "bypass" },
    { mode: "bypass", domains: [], extraConstraint: true },
  ])("still blocks all traffic for malformed saved split constraints: %j", async (domainSplit) => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    await flush();
    const stored = saved[ROUTING_STORAGE_KEY] as { active: { domainSplit: unknown } };
    stored.active.domainSplit = domainSplit;
    const restored = new RoutingProtection();
    await restored.restore();
    expect(restored.decorate(offline()).routingPolicy).toMatchObject({
      mode: "blocked", blockAll: true,
    });
  });
  it("does not release protection on Stopped, login, or helper errors", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    for (const backendState of [
      "Stopped",
      "NeedsLogin",
      "NoState",
      "Starting",
    ] as const) {
      const state = connected({ backendState });
      routing.confirmStatus(status(state), state);
      expect(routing.decorate(state).routingPolicy?.mode).toBe("blocked");
    }
  });
  it("releases an explicit login until a complete Running status survives restart", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.switchProfile(connected());
    const needsLogin = connected({ backendState: "NeedsLogin", selfNode: null, prefs: null, exitNode: null });
    routing.confirmStatus(status(needsLogin), needsLogin);
    expect(routing.decorate(needsLogin).routingPolicy?.mode).toBe("blocked");
    routing.startLogin();
    await flush();

    const restored = new RoutingProtection();
    await restored.restore();
    restored.reconnect();
    for (const state of [
      needsLogin,
      connected({ backendState: "Starting" }),
      connected({ selfNode: null }),
      connected({ prefs: null }),
    ]) {
      restored.confirmStatus(status(state), state);
      expect(restored.decorate(state).routingPolicy?.mode).toBe("direct");
    }
    const other = connected({
      selfNode: { ...makePeer(), keyExpiry: null, id: "self2" },
      prefs: { ...prefs, exitNodeID: "" },
      exitNode: null,
    });
    restored.confirmStatus(status(other), other);
    expect(restored.decorate(other).routingPolicy).toMatchObject({ mode: "active", selectedExitNodeID: null });
    expect(restored.isLoginPending()).toBe(false);
    restored.confirmStatus(status(connected()), connected());
    expect(restored.decorate(connected()).selectedExitNodeID).toBe("exit1");
  });
  it("restores the same account's protected selection after explicit login", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.startLogin();
    const returned = connected({ exitNode: null, prefs: { ...prefs, exitNodeID: "" } });
    routing.confirmStatus(status(returned), returned);
    expect(routing.decorate(returned).routingPolicy).toMatchObject({ mode: "blocked", selectedExitNodeID: "exit1" });
  });
  it("does not apply one account's saved selection to another", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    const other = connected({
      selfNode: { ...makePeer(), keyExpiry: null, id: "self2" },
      prefs: { ...prefs, exitNodeID: "" },
      exitNode: null,
    });
    routing.confirmStatus(status(other), other);
    expect(routing.decorate(other).selectedExitNodeID).toBeNull();
    const returned = connected({
      prefs: { ...prefs, exitNodeID: "" },
      exitNode: null,
    });
    routing.confirmStatus(status(returned), returned);
    expect(routing.decorate(returned).selectedExitNodeID).toBe("exit1");
  });
  it("scopes saved selection to the coordination server too", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    const other = connected({
      prefs: {
        ...prefs,
        exitNodeID: "",
        controlURL: "https://headscale.example",
      },
      exitNode: null,
    });
    routing.confirmStatus(status(other), other);
    expect(routing.decorate(other).selectedExitNodeID).toBeNull();
  });
  it("keeps protection until None is confirmed by the helper", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.selectExitNode("");
    expect(routing.decorate(offline()).selectedExitNodeID).toBe("exit1");
    const cleared = connected({
      prefs: { ...prefs, exitNodeID: "" },
      exitNode: null,
    });
    routing.confirmStatus(status(cleared), cleared);
    expect(routing.decorate(cleared).selectedExitNodeID).toBeNull();
  });
  it("blocks while a newly selected node is not confirmed", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.selectExitNode("exit2");
    routing.confirmStatus(status(connected()), connected());
    expect(routing.decorate(connected()).routingPolicy).toMatchObject({
      mode: "blocked",
      selectedExitNodeID: "exit2",
    });
  });
  it("keeps split-tunnel exclusions while the helper is unavailable", async () => {
    const state = connected({
      domainSplit: { mode: "only", domains: ["work.example"] },
      peers: [makePeer({ subnets: ["10.10.0.0/16"] })],
    });
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(state), state);
    expect(
      routing.decorate({
        ...state,
        ...offline(),
        domainSplit: state.domainSplit,
      }).routingPolicy,
    ).toMatchObject({
      mode: "blocked",
      subnetCIDRs: ["10.10.0.0/16"],
      domainSplit: { mode: "only", domains: ["work.example"] },
    });
  });
  it("replaces restricted DNS routes from current status, including an empty list", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    const state = connected({ dnsRoutes: ["Old.Example."] });
    routing.confirmStatus(status(state), state);
    expect(routing.decorate(state).routingPolicy?.dnsRoutes).toEqual(["old.example"]);
    routing.confirmStatus({ ...status(state), dnsRoutes: ["new.example"] }, state);
    expect(routing.decorate(state).routingPolicy?.dnsRoutes).toEqual(["new.example"]);
    routing.confirmStatus({ ...status(state), dnsRoutes: [] }, state);
    expect(routing.decorate(state).routingPolicy?.dnsRoutes).toEqual([]);
  });
  it("preserves legacy split DNS through restart until authoritative routes arrive", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    const state = connected({
      splitDNSDomains: ["Internal.Example."],
      dnsRoutes: undefined,
    });
    routing.confirmStatus(status(state), state);
    await flush();

    const restored = new RoutingProtection();
    await restored.restore();
    expect(restored.decorate(offline()).routingPolicy).toMatchObject({
      mode: "blocked", proxyPort: null, dnsRoutes: ["internal.example"],
    });
    restored.confirmStatus({ ...status(state), splitDNSDomains: [] }, state);
    expect(restored.decorate(state).routingPolicy?.dnsRoutes).toEqual(["internal.example"]);

    restored.confirmStatus({ ...status(state), dnsRoutes: ["new.example"] }, state);
    expect(restored.decorate(state).routingPolicy?.dnsRoutes).toEqual(["new.example"]);
    restored.confirmStatus({ ...status(state), dnsRoutes: [] }, state);
    expect(restored.decorate(state).routingPolicy?.dnsRoutes).toEqual([]);
  });
  it("preserves missing DNS routes across disconnect and restore without crossing accounts", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    const state = connected({ dnsRoutes: ["internal.example"] });
    routing.confirmStatus(status(state), state);
    routing.confirmStatus({ ...status(state), dnsRoutes: undefined }, state);
    await flush();
    const restored = new RoutingProtection();
    await restored.restore();
    expect(restored.decorate(offline()).routingPolicy).toMatchObject({
      mode: "blocked", dnsRoutes: ["internal.example"],
    });
    const other = connected({ selfNode: { ...makePeer(), keyExpiry: null, id: "self2" } });
    restored.confirmStatus(status(other), other);
    expect(restored.decorate(other).routingPolicy?.dnsRoutes).toEqual([]);
  });
  it("replaces known short names only after a complete peer update", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    const state = connected({ peers: [makePeer({ dnsName: "wiki.example.ts.net." })] });
    routing.confirmStatus(status(state), state);
    expect(routing.decorate(state).routingPolicy?.shortNames).toEqual(["router", "wiki"]);
    const missing = { ...status(state), peers: null } as unknown as StatusUpdate;
    routing.confirmStatus(missing, state);
    expect(routing.decorate(state).routingPolicy?.shortNames).toContain("wiki");
    const partial = { ...status(state), peers: [makePeer({ dnsName: "docs.example.ts.net." })], peersTruncated: true };
    routing.confirmStatus(partial, state);
    expect(routing.decorate(state).routingPolicy?.shortNames).toEqual(["router", "wiki", "docs"]);
    routing.confirmStatus({ ...partial, peersTruncated: false }, state);
    expect(routing.decorate(state).routingPolicy?.shortNames).toEqual(["docs", "router"]);
    routing.confirmStatus({ ...status(state), peers: [] }, state);
    expect(routing.decorate(state).routingPolicy?.shortNames).toEqual(["router"]);
  });
  it("keeps known short names protected after restart and a missing suffix", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    const state = connected({ peers: [makePeer({ dnsName: "wiki.example.ts.net." })] });
    routing.confirmStatus(status(state), state);
    routing.confirmStatus({ ...status(state), peers: [], magicDNSSuffix: "" }, state);
    await flush();
    const restored = new RoutingProtection();
    await restored.restore();
    expect(restored.decorate(offline()).routingPolicy).toMatchObject({
      mode: "blocked", shortNames: ["router", "wiki"],
    });
  });

  it("routes omitted peers from a complete paged snapshot and restores them after restart", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    const state = connected({ peers: [], exitNode: null, prefs: { ...prefs, exitNodeID: "" } });
    const names = Array.from({ length: 9000 }, (_, i) => `device-${i}`);
    const cidr = "10.25.0.0/16";
    const update = { ...status(state), peersTruncated: true, peerRoutes: {
      shortNames: names, subnetCIDRs: [cidr, "0.0.0.0/0"],
    } };
    routing.confirmStatus(update, state);
    const active = routing.decorate(state).routingPolicy!;
    expect(active.mode).toBe("active");
    expect(active.shortNames).toContain("device-8999");
    expect(active.subnetCIDRs).toEqual([cidr]);
    await flush();
    const restored = new RoutingProtection();
    await restored.restore();
    const blocked = restored.decorate(offline()).routingPolicy!;
    expect(blocked.shortNames).toEqual(active.shortNames);
    expect(blocked.subnetCIDRs).toEqual([cidr]);
    restored.confirmStatus({ ...update, peerRoutes: { shortNames: ["new"], subnetCIDRs: [] } }, state);
    expect(restored.decorate(state).routingPolicy?.shortNames).toEqual(["new"]);
  });
  it.each(["Stopped", "NeedsLogin"] as const)("releases a requested disconnect after %s is confirmed", async (backendState) => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.requestDisconnect();
    const stopped = connected({ backendState });
    routing.confirmStatus(status(stopped), stopped);
    expect(routing.decorate(stopped).routingPolicy?.mode).toBe("direct");
  });
  it("allows an explicit local release when the helper cannot respond", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.release();
    await flush();
    expect(routing.decorate(offline()).routingPolicy?.mode).toBe("direct");
    expect(saved[ROUTING_STORAGE_KEY]).toMatchObject({ released: true });
  });
  it("blocks if the saved protection cannot be read", async () => {
    vi.mocked(chrome.storage.local.get).mockRejectedValue(
      new Error("storage unavailable"),
    );
    const routing = new RoutingProtection();
    await routing.restore();
    expect(routing.decorate(offline()).routingPolicy?.mode).toBe("blocked");
  });
  it("keeps an explicit disconnect released after a worker restart", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.release();
    await flush();
    const restored = new RoutingProtection();
    await restored.restore();
    const stopped = connected({ backendState: "Stopped" });
    restored.confirmStatus(status(stopped), stopped);
    expect(restored.decorate(stopped).routingPolicy?.mode).toBe("direct");
  });
  it("does not carry pending commands across an account change", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.selectExitNode("other-exit");
    routing.requestDisconnect();
    const other = connected({
      selfNode: { ...makePeer(), keyExpiry: null, id: "self2" },
      prefs: { ...prefs, exitNodeID: "" },
      exitNode: null,
    });
    routing.confirmStatus(status(other), other);
    expect(routing.decorate(other).routingPolicy).toMatchObject({
      mode: "active",
      selectedExitNodeID: null,
    });
  });

  it("restores protection before reconnecting a previously released account", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.release();
    await flush();
    const restored = new RoutingProtection();
    await restored.restore();
    restored.reconnect();
    expect(restored.decorate(offline()).routingPolicy).toMatchObject({
      mode: "blocked",
      selectedExitNodeID: "exit1",
    });
  });
  it("blocks an account switch immediately and ignores status from the old account", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.switchProfile(connected());
    routing.confirmStatus(status(connected()), connected());
    expect(routing.decorate(connected()).routingPolicy).toMatchObject({
      mode: "blocked",
      blockAll: true,
    });
  });

  it.each([false, true])("restores a saved account after an empty profile (worker restart: %s)", async (restart) => {
    let routing = new RoutingProtection();
    await routing.restore();
    const original = connected();
    routing.confirmStatus(status(original), original);
    routing.switchProfile(original);
    const empty = connected({
      backendState: "NeedsLogin", selfNode: null, prefs: null, exitNode: null,
    });
    routing.confirmStatus(status(empty), empty);
    // An empty status alone must not release the transition or admit an old
    // queued status. Returning requires another explicit profile selection.
    routing.confirmStatus(status(original), original);
    expect(routing.decorate(original).routingPolicy).toMatchObject({
      mode: "blocked", blockAll: true,
    });
    routing.switchProfile(empty);
    if (restart) {
      await flush();
      routing = new RoutingProtection();
      await routing.restore();
    }
    // Preserve this account's saved exit choice until the helper confirms it.
    const pendingExit = connected({ prefs: { ...prefs, exitNodeID: "" }, exitNode: null });
    routing.confirmStatus(status(pendingExit), pendingExit);
    expect(routing.decorate(pendingExit).routingPolicy).toMatchObject({
      mode: "blocked", selectedExitNodeID: "exit1",
    });
    expect(routing.decorate(pendingExit).routingPolicy?.blockAll).not.toBe(true);
    routing.confirmStatus(status(original), original);
    expect(routing.decorate(original).routingPolicy).toMatchObject({
      mode: "active", selectedExitNodeID: "exit1",
    });
  });

  it.each([
    { backendState: "Running", selfNode: null },
    { backendState: "Starting", selfNode: null },
    { backendState: "Stopped", selfNode: null },
    { backendState: "NoState", selfNode: null },
    { backendState: "NeedsLogin", prefs: null },
    { backendState: "NeedsLogin", selfNode: null, hostConnected: false },
    { backendState: "NeedsLogin", selfNode: null, initialized: false },
  ] as const)("does not treat incomplete $backendState status as an empty profile", async (overrides) => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.switchProfile(connected(overrides));
    routing.confirmStatus(status(connected()), connected());
    expect(routing.decorate(connected()).routingPolicy).toMatchObject({
      mode: "blocked", blockAll: true,
    });
  });

  it.each([undefined, 42, "x".repeat(4097)])("keeps legacy or malformed transition boundaries closed", async (transitionScope) => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.switchProfile(connected());
    await flush();
    const stored = saved[ROUTING_STORAGE_KEY] as Record<string, unknown>;
    stored.transitionScope = transitionScope;
    const restored = new RoutingProtection();
    await restored.restore();
    restored.confirmStatus(status(connected()), connected());
    expect(restored.decorate(connected()).routingPolicy).toMatchObject({
      mode: "blocked", blockAll: true,
    });
  });

  it("does not discard protected routes on restore", async () => {
    const peers = [
      makePeer({
        subnets: Array.from(
          { length: 4097 },
          (_, i) => `10.${Math.floor(i / 256)}.${i % 256}.0/24`,
        ),
      }),
    ];
    const state = connected({
      peers,
      prefs: { ...prefs, exitNodeID: "" },
      exitNode: null,
    });
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(state), state);
    await flush();
    const restored = new RoutingProtection();
    await restored.restore();
    expect(
      restored.decorate(offline()).routingPolicy?.subnetCIDRs,
    ).toHaveLength(4097);
  });
  it("blocks all traffic for malformed saved constraints", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    await flush();
    const value = saved[ROUTING_STORAGE_KEY] as {
      active: { subnetCIDRs: unknown[] };
    };
    value.active.subnetCIDRs.push("invalid/24");
    const restored = new RoutingProtection();
    await restored.restore();
    expect(restored.decorate(offline()).routingPolicy).toMatchObject({
      mode: "blocked",
      blockAll: true,
    });
  });

  it("retains mixed subnet routes and /100-/128 protection after a restart", async () => {
    const subnets = ["10.0.0.0/24", "fd00:1:2::/64", ...Array.from({ length: 29 }, (_, i) => `fd00:3::/${100 + i}`)];
    const state = connected({
      peers: [makePeer({ subnets: [...subnets, "::/0", "fe80::/10", "fd00::/129"] })],
      prefs: { ...prefs, exitNodeID: "" }, exitNode: null,
    });
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(state), state);
    expect(routing.decorate(state).routingPolicy?.subnetCIDRs).toEqual(subnets);
    await flush();
    const restored = new RoutingProtection();
    await restored.restore();
    expect(restored.decorate(offline()).routingPolicy).toMatchObject({
      mode: "blocked", proxyPort: null, subnetCIDRs: subnets, selectedExitNodeID: null,
    });
    expect(restored.decorate(offline()).routingPolicy?.blockAll).not.toBe(true);
    restored.confirmStatus(status(state), state);
    expect(restored.decorate(state).routingPolicy?.mode).toBe("active");
  });

  it("excludes rejected IPv4 advertisements before saving protection", async () => {
    const state = connected({
      peers: [makePeer({ subnets: ["10.0.0.0/24", "8.0.0.0/4", "169.0.0.0/8", "0.0.0.0/0"] })],
      prefs: { ...prefs, exitNodeID: "" }, exitNode: null,
    });
    expect(policyFromState(state).subnetCIDRs).toEqual(["10.0.0.0/24"]);
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(state), state);
    await flush();
    const restored = new RoutingProtection();
    await restored.restore();
    expect(restored.decorate(offline()).routingPolicy).toMatchObject({
      mode: "blocked", subnetCIDRs: ["10.0.0.0/24"], selectedExitNodeID: null,
    });
  });

  it("retains legacy IPv4 protection through status updates and restarts until explicit release", async () => {
    const state = connected({
      peers: [makePeer({ subnets: ["10.0.0.0/24", "8.0.0.0/4"] })],
      prefs: { ...prefs, exitNodeID: "" }, exitNode: null,
    });
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(state), state);
    await flush();
    const legacyRoutes = ["10.0.0.0/24", "8.0.0.0/4"];
    const value = saved[ROUTING_STORAGE_KEY] as { active: { subnetCIDRs: string[] } };
    value.active.subnetCIDRs = legacyRoutes;

    const restored = new RoutingProtection();
    await restored.restore();
    expect(restored.decorate(offline()).routingPolicy).toMatchObject({
      mode: "blocked", subnetCIDRs: legacyRoutes,
    });
    expect(restored.decorate(offline()).routingPolicy?.blockAll).not.toBe(true);
    restored.confirmStatus(status(state), state);
    expect(restored.decorate(state).routingPolicy).toMatchObject({
      mode: "active", subnetCIDRs: legacyRoutes,
    });
    expect(restored.decorate(offline()).routingPolicy?.subnetCIDRs).toEqual(legacyRoutes);
    await flush();
    const restarted = new RoutingProtection();
    await restarted.restore();
    expect(restarted.decorate(offline()).routingPolicy?.subnetCIDRs).toEqual(legacyRoutes);
    restarted.release();
    await flush();
    const released = new RoutingProtection();
    await released.restore();
    expect(released.decorate(offline()).routingPolicy?.mode).toBe("direct");
  });

  it.each(["fd00::/64junk", "fd00::/129", "::/0", "fe80::/10", "::ffff:192.0.2.0/120"])(
    "keeps malformed or forbidden persisted IPv6 routes fail closed: %s", async cidr => {
      const routing = new RoutingProtection();
      await routing.restore();
      routing.confirmStatus(status(connected()), connected());
      await flush();
      const value = saved[ROUTING_STORAGE_KEY] as { active: { subnetCIDRs: string[] } };
      value.active.subnetCIDRs.push(cidr);
      const restored = new RoutingProtection();
      await restored.restore();
      expect(restored.decorate(offline()).routingPolicy).toMatchObject({ mode: "blocked", blockAll: true });
    },
  );

  it("preserves a pending None confirmation across a worker restart", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.selectExitNode("");
    await flush();
    const restored = new RoutingProtection();
    await restored.restore();
    const cleared = connected({
      prefs: { ...prefs, exitNodeID: "" },
      exitNode: null,
    });
    restored.confirmStatus(status(cleared), cleared);
    expect(restored.decorate(cleared).selectedExitNodeID).toBeNull();
  });
  it("preserves a pending disconnect confirmation across a worker restart", async () => {
    const routing = new RoutingProtection();
    await routing.restore();
    routing.confirmStatus(status(connected()), connected());
    routing.requestDisconnect();
    await flush();
    const restored = new RoutingProtection();
    await restored.restore();
    const stopped = connected({ backendState: "Stopped" });
    restored.confirmStatus(status(stopped), stopped);
    expect(restored.decorate(stopped).routingPolicy?.mode).toBe("direct");
  });
});
