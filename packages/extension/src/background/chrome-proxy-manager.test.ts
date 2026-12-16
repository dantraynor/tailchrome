import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { baseState, makePeer } from "@tailchrome/shared/__test__/fixtures";
import type { TailscaleState } from "@tailchrome/shared/types";
import { ChromeProxyManager } from "./chrome-proxy-manager";
import { ChromeProxyAuth, PROXY_AUTH_PROBE_HOST, proxyProbeURL } from "./chrome-proxy-auth";
import { policyFromState, RoutingProtection, ROUTING_STORAGE_KEY } from "@tailchrome/shared/background/routing-protection";

const policyTestToken = "00000000-0000-4000-8000-000000000001";

function capturePAC(
  pm: ChromeProxyManager,
  state: TailscaleState,
): string | null {
  let captured: string | null = null;
  const original = chrome.proxy.settings.set;

  chrome.proxy.settings.set = ((details: unknown, cb?: () => void) => {
    const typedDetails = details as {
      value?: { pacScript?: { data?: string } };
    };
    captured = typedDetails.value?.pacScript?.data ?? null;
    cb?.();
    return Promise.resolve();
  }) as typeof chrome.proxy.settings.set;

  pm.apply(state);
  chrome.proxy.settings.set = original;
  return captured;
}

describe("ChromeProxyManager", () => {
  let pm: ChromeProxyManager;

  beforeEach(() => {
    // Routing-policy tests start with an authenticated browser cache. The
    // bootstrap tests below exercise the real pending/failed probe states.
    vi.spyOn(ChromeProxyAuth.prototype, "isReadyFor").mockReturnValue(true);
    vi.spyOn(ChromeProxyAuth.prototype, "probe").mockResolvedValue();
    vi.spyOn(crypto, "randomUUID").mockReturnValue(policyTestToken);
    pm = new ChromeProxyManager();
    pm.setProxySession({ port: 1055, username: "fixture", password: "fixture-credential-".repeat(3) });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("apply", () => {
    it("preserves an inherited wake through startup, helper loss and reauthentication", async () => {
      const wake = vi.fn();
      const manager = new ChromeProxyManager(wake);
      const startup = baseState({ backendState: "NoState", proxyPort: null });
      manager.apply(new RoutingProtection().decorate(startup));
      manager.apply(baseState());
      expect(wake).not.toHaveBeenCalled();

      const session = { port: 1055, username: "fixture", password: "fixture-credential-".repeat(3) };
      manager.setProxySession(session);
      manager.apply(baseState());
      expect(wake).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(wake).toHaveBeenLastCalledWith(true));
      manager.setProxySession(null);
      manager.apply({
        ...startup,
        routingPolicy: { ...policyFromState(baseState()), mode: "blocked", proxyPort: null },
      });
      expect(wake).not.toHaveBeenCalledWith(false);

      wake.mockClear();
      manager.setProxySession(session);
      manager.apply(baseState());
      await vi.waitFor(() => expect(wake).toHaveBeenLastCalledWith(true));
      expect(wake).not.toHaveBeenCalledWith(false);
      manager.apply(baseState({ backendState: "Stopped" }));
      expect(wake).toHaveBeenLastCalledWith(false);
    });

    it.each(["Stopped", "NeedsLogin"] as const)("clears an inherited wake for a blocked %s profile", backendState => {
      const wake = vi.fn();
      const manager = new ChromeProxyManager(wake);
      manager.apply(baseState({
        backendState,
        routingPolicy: { ...policyFromState(baseState()), mode: "blocked", proxyPort: null },
      }));
      expect(wake).toHaveBeenLastCalledWith(false);
    });

    it("blocks the protected policy without a matching authenticated session", async () => {
      pm.setProxySession(null);
      const report = vi.fn();
      pm.setRoutingHealthListener(report);
      const set = vi.spyOn(chrome.proxy.settings, "set");
      pm.apply(baseState());
      const pac = (set.mock.calls.at(-1)![0].value as chrome.proxy.ProxyConfig).pacScript!.data!;
      expect(pac).toContain("HTTPS 127.0.0.1:1");
      expect(pac).not.toContain("PROXY 127.0.0.1:1055");
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "blocked" }));
      pm.setProxySession({ port: 1055, username: "fixture", password: "fixture-credential-".repeat(3) });
      pm.apply(baseState());
      expect((set.mock.calls.at(-1)![0].value as chrome.proxy.ProxyConfig).pacScript!.data).toContain("PROXY 127.0.0.1:1055");
      await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
    });

    it("sets proxy when state is running and proxy enabled", () => {
      const spy = vi.spyOn(chrome.proxy.settings, "set");
      pm.apply(baseState());
      expect(spy).toHaveBeenCalled();
      const args = spy.mock.calls[0]![0] as { value: { mode: string } };
      expect(args.value.mode).toBe("pac_script");
    });

    it("releases its proxy setting after an explicit direct policy", async () => {
      const spy = vi.spyOn(chrome.proxy.settings, "clear");
      pm.apply(baseState());
      pm.apply(baseState({ backendState: "Stopped" }));
      await vi.waitFor(() => expect(spy).toHaveBeenCalledWith(
        { scope: "regular" },
        expect.any(Function),
      ));
    });

    it("makes PAC mandatory", () => {
      const spy = vi.spyOn(chrome.proxy.settings, "set");
      pm.apply(baseState());
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          value: expect.objectContaining({
            pacScript: expect.objectContaining({ mandatory: true }),
          }),
        }),
        expect.any(Function),
      );
    });
  });

  describe("PAC script generation", () => {
    it.each(["tailnet", "only", "bypass"] as const)("routes known DNS names before %s split rules", (mode) => {
      const state = baseState({
        peers: [makePeer({ hostname: "unrelated", dnsName: "wiki.example.ts.net." })],
        dnsRoutes: ["Internal.Example.", "*.invalid", 'bad\";'],
        exitNode: mode === "tailnet" ? null : { id: "exit", hostname: "exit", dnsName: "exit.example.ts.net", online: true, location: null },
        domainSplit: { mode: mode === "bypass" ? "bypass" : "only", domains: mode === "bypass" ? ["wiki", "internal.example", "wiki.local", "unrelated", "notinternal.example", "example.com"] : [] },
      });
      const route = evalPAC(pm, state);
      expect(route("http://wiki/", "wiki")).toContain("PROXY");
      expect(route("http://wiki/", "WIKI.")).toContain("PROXY");
      expect(route("http://wiki.local/", "wiki.local")).toBe("DIRECT");
      expect(route("http://unrelated/", "unrelated")).toBe("DIRECT");
      expect(route("http://internal.example/", "internal.example")).toContain("PROXY");
      expect(route("http://app.internal.example/", "app.internal.example")).toContain("PROXY");
      expect(route("http://notinternal.example/", "notinternal.example")).toBe("DIRECT");
      expect(route("https://example.com/", "example.com")).toBe("DIRECT");
      expect(capturePAC(pm, { ...state, dnsRoutes: [], peers: [] })).not.toBeNull();
    });

    it("always proxies the Tailscale service IP", () => {
      const pac = capturePAC(pm, baseState())!;
      expect(pac).toContain('host === "100.100.100.100"');
    });

    it("proxies CGNAT range", () => {
      const pac = capturePAC(pm, baseState())!;
      expect(pac).toContain('isInNet(host, "100.64.0.0", "255.192.0.0")');
    });

    it("proxies MagicDNS names", () => {
      const pac = capturePAC(pm, baseState())!;
      expect(pac).toContain('dnsDomainIs(host, ".example.ts.net")');
    });

    it("returns DIRECT when no exit node is active", () => {
      const pac = capturePAC(pm, baseState())!;
      expect(pac).toContain('return "DIRECT"');
      expect(pac).not.toMatch(/return proxy;\s*\n\s*}$/);
    });

    it("proxies all traffic when exit node is active", () => {
      const state = baseState({
        exitNode: {
          id: "exit1",
          hostname: "exit-node",
          dnsName: "exit-node.example.ts.net.",
          location: null,
          online: true,
        },
      });
      const pac = capturePAC(pm, state)!;
      expect(pac).toMatch(/return proxy;\s*\n\s*}$/);
    });

    it("includes subnet routes from peers", () => {
      const state = baseState({
        peers: [makePeer({ subnets: ["10.0.0.0/24", "192.168.1.0/16"] })],
      });
      const pac = capturePAC(pm, state)!;
      expect(pac).toContain('isInNet(host, "10.0.0.0", "255.255.255.0")');
      expect(pac).toContain('isInNet(host, "192.168.1.0", "255.255.0.0")');
    });

    it("skips non-subnet-router peers", () => {
      const state = baseState({
        peers: [makePeer({ isSubnetRouter: false })],
      });
      const pac = capturePAC(pm, state)!;
      const subnetSection = pac.split("// No subnet routes")[0]!;
      expect(subnetSection).not.toContain('isInNet(host, "10.');
    });

    it("sanitizes unsafe MagicDNS suffix characters", () => {
      const state = baseState({ magicDNSSuffix: 'evil"); alert("xss' });
      const pac = capturePAC(pm, state)!;
      expect(pac).not.toContain("evil");
      expect(pac).toContain("// No MagicDNS suffix configured");
    });

    it("strips trailing dot from MagicDNS suffix", () => {
      const state = baseState({ magicDNSSuffix: "example.ts.net." });
      const pac = capturePAC(pm, state)!;
      expect(pac).toContain('dnsDomainIs(host, ".example.ts.net")');
      expect(pac).not.toContain("example.ts.net.");
    });

    it("handles null MagicDNS suffix", () => {
      const pac = capturePAC(pm, baseState({ magicDNSSuffix: null }))!;
      expect(pac).toContain("// No MagicDNS suffix configured");
    });
  });

  describe("PAC script routing decisions", () => {
    it("routes Tailscale IPs through proxy, regular sites DIRECT", () => {
      const route = evalPAC(pm, baseState());
      expect(route("http://google.com", "google.com")).toBe("DIRECT");
      expect(route("http://100.64.0.5", "100.64.0.5")).toBe(
        "PROXY 127.0.0.1:1055",
      );
      expect(route("http://100.100.100.100", "100.100.100.100")).toBe(
        "PROXY 127.0.0.1:1055",
      );
      expect(route("http://100.127.255.255", "100.127.255.255")).toBe(
        "PROXY 127.0.0.1:1055",
      );
    });

    it("routes MagicDNS names through proxy", () => {
      const route = evalPAC(pm, baseState());
      expect(
        route("http://my-server.example.ts.net", "my-server.example.ts.net"),
      ).toBe("PROXY 127.0.0.1:1055");
      expect(route("http://example.ts.net", "example.ts.net")).toBe(
        "PROXY 127.0.0.1:1055",
      );
      expect(route("http://notexample.ts.net", "notexample.ts.net")).toBe(
        "DIRECT",
      );
    });

    it("routes Tailscale IPv6 literals through the proxy", () => {
      const route = evalPAC(pm, baseState());
      expect(
        route("http://[fd7a:115c:a1e0::1234]/", "fd7a:115c:a1e0::1234"),
      ).toBe("PROXY 127.0.0.1:1055");
    });

    it("never calls isInNet for a DNS hostname", () => {
      const pac = capturePAC(pm, baseState())!;
      const isInNet = (host: string): boolean => {
        if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
          throw new Error("isInNet attempted DNS resolution");
        }
        return false;
      };
      const dnsDomainIs = (host: string, suffix: string): boolean =>
        host === suffix.slice(1) || host.endsWith(suffix);
      const fn = new Function(
        "isInNet",
        "dnsDomainIs",
        `${pac}\nreturn FindProxyForURL;`,
      )(isInNet, dnsDomainIs) as (url: string, host: string) => string;

      expect(fn("https://example.com", "example.com")).toBe("DIRECT");
    });

    it("routes everything through proxy when exit node is active", () => {
      const route = evalPAC(
        pm,
        baseState({
          exitNode: {
            id: "exit1",
            hostname: "exit",
            dnsName: "exit.example.ts.net.",
            location: null,
            online: true,
          },
        }),
      );
      expect(route("http://google.com", "google.com")).toBe(
        "PROXY 127.0.0.1:1055",
      );
      expect(route("http://192.168.1.1", "192.168.1.1")).toBe(
        "PROXY 127.0.0.1:1055",
      );
    });

    it("routes subnet ranges through proxy", () => {
      const route = evalPAC(
        pm,
        baseState({
          peers: [makePeer({ subnets: ["10.0.0.0/24", "172.16.0.0/12"] })],
        }),
      );
      expect(route("http://10.0.0.50", "10.0.0.50")).toBe(
        "PROXY 127.0.0.1:1055",
      );
      expect(route("http://172.20.5.1", "172.20.5.1")).toBe(
        "PROXY 127.0.0.1:1055",
      );
      expect(route("http://10.0.1.1", "10.0.1.1")).toBe("DIRECT");
      expect(route("http://172.32.0.1", "172.32.0.1")).toBe("DIRECT");
    });

    it.each([false, true])("does not divert traffic into rejected IPv4 routes (explicit policy: %s)", explicit => {
      const subnetCIDRs = ["10.0.0.7/24", "198.51.100.128/25", "0.0.0.0/0", "8.0.0.0/4", "126.0.0.0/7", "169.0.0.0/8", "192.0.0.0/2"];
      const state = baseState({ peers: [makePeer({ subnets: subnetCIDRs })] });
      if (explicit) state.routingPolicy = { ...policyFromState(baseState()), subnetCIDRs };
      const route = evalPAC(pm, state);
      for (const host of ["8.8.8.8", "126.0.0.1", "169.1.0.1", "198.51.100.1", "203.0.113.1"]) {
        expect(route(`http://${host}/`, host)).toBe("DIRECT");
      }
      for (const host of ["10.0.0.5", "198.51.100.129", "100.64.0.5"]) {
        expect(route(`http://${host}/`, host)).toBe("PROXY 127.0.0.1:1055");
      }
    });

    it("still applies exit routing when an IPv4 subnet route is rejected", () => {
      const state = baseState({
        peers: [makePeer({ subnets: ["8.0.0.0/4"] })],
        exitNode: { id: "exit", hostname: "exit", dnsName: "exit.example.ts.net", online: true, location: null },
      });
      expect(evalPAC(pm, state)("https://8.8.8.8/", "8.8.8.8")).toBe("PROXY 127.0.0.1:1055");
      state.domainSplit = { mode: "bypass", domains: ["8.8.8.8"] };
      expect(evalPAC(pm, state)("https://8.8.8.8/", "8.8.8.8")).toBe("DIRECT");
    });

    it("retains legacy IPv4 outage boundaries but excludes them from authenticated routing", async () => {
      vi.spyOn(chrome.storage.local, "get").mockImplementation(async () => ({ [ROUTING_STORAGE_KEY]: {
        active: { scope: '["","self1"]', selectedExitNodeID: null, magicDNSSuffix: "example.ts.net",
          subnetCIDRs: ["10.0.0.0/24", "8.0.0.0/4"], shortNames: [], dnsRoutes: [],
          domainSplit: { mode: "only", domains: [] } }, profiles: [],
      } }));
      const protection = new RoutingProtection();
      await protection.restore();
      const disconnected = protection.decorate(baseState({ hostConnected: false, proxyPort: null, proxyEnabled: false, backendState: "NoState" }));
      const blocked = evalPAC(pm, disconnected);
      expect(blocked("https://8.8.8.8/", "8.8.8.8")).toBe("HTTPS 127.0.0.1:1");
      expect(blocked("https://example.com/", "example.com")).toBe("DIRECT");

      const active = baseState({ routingPolicy: { ...disconnected.routingPolicy!, mode: "active", proxyPort: 1055 } });
      expect(evalPAC(pm, active)("https://8.8.8.8/", "8.8.8.8")).toBe("DIRECT");
      pm.setProxySession(null);
      expect(evalPAC(pm, active)("https://8.8.8.8/", "8.8.8.8")).toBe("HTTPS 127.0.0.1:1");
    });

    it("executes IPv6 and mixed subnet routes before exit-domain split rules", () => {
      const route = evalPAC(pm, baseState({
        peers: [makePeer({ subnets: ["10.0.0.0/24", "fd00:1:2::/64", "fd00:3::/100", "fd00:4::9/128"] })],
        domainSplit: { mode: "only", domains: [] },
      }));
      for (const host of ["fd00:1:2::5", "[FD00:1:2::5]", "fd00:0001:0002:0:0:0:0:0005", "fd00:3::ffff", "fd00:4::9", "10.0.0.5"]) {
        expect(route(`http://${host}/`, host)).toBe("PROXY 127.0.0.1:1055");
      }
      for (const host of ["fd00:1:3::5", "fd00:3:0:0:0:0:1000:0", "fd00:4::8", "10.0.1.5", "example.com"]) {
        expect(route(`http://${host}/`, host)).toBe("DIRECT");
      }
      const withExit = evalPAC(pm, baseState({
        peers: [makePeer({ subnets: ["fd00:1:2::/64"] })],
        exitNode: { id: "exit", hostname: "exit", dnsName: "exit.example.ts.net", online: true, location: null },
        domainSplit: { mode: "only", domains: [] },
      }));
      expect(withExit("http://[fd00:1:2::5]/", "fd00:1:2::5")).toBe("PROXY 127.0.0.1:1055");
      expect(withExit("https://example.com/", "example.com")).toBe("DIRECT");
    });

    it("rejects invalid IPv6 routes and literals without resolving DNS", () => {
      const route = evalPAC(pm, baseState({ peers: [makePeer({ subnets: [
        "fd00:1:2::/64", "::/0", "::1/128", "fe80::/10", "ff00::/8", "::ffff:192.0.2.0/120", "fd00::/129", "fd00::/64junk",
      ] })] }));
      for (const host of ["::1", "fe80::1", "ff02::1", "::ffff:192.0.2.1", "fd00:1:2::g", "fd00:1:2::1::2", "[fd00:1:2::5", "fd00:1:2::5%eth0", "fd00:9::1"]) {
        expect(route(`http://${host}/`, host)).toBe("DIRECT");
      }
    });

    it("routes restored IPv6 prefixes to the closed endpoint while public traffic stays direct", async () => {
      const subnetCIDRs = ["10.0.0.0/24", "fd00:1:2::/64", "fd00:3::/100", "fd00:4::9/128"];
      vi.spyOn(chrome.storage.local, "get").mockImplementation(async () => ({ [ROUTING_STORAGE_KEY]: {
        active: { scope: '["","self1"]', selectedExitNodeID: null, magicDNSSuffix: "example.ts.net", subnetCIDRs,
          shortNames: [], dnsRoutes: [], domainSplit: { mode: "bypass", domains: [] } }, profiles: [],
      } }));
      const protection = new RoutingProtection();
      await protection.restore();
      const route = evalPAC(pm, protection.decorate(baseState({ hostConnected: false, proxyPort: null, proxyEnabled: false, backendState: "NoState" })));
      for (const host of ["fd00:1:2::5", "[fd00:3::ffff]", "fd00:4::9", "10.0.0.5"]) {
        expect(route(`http://${host}/`, host)).toBe("HTTPS 127.0.0.1:1");
      }
      expect(route("https://example.com/", "example.com")).toBe("DIRECT");
    });

    it("executes PAC generated by the bundled, production-minified manager", () => {
      // Resolve the bundler already used by our Vite/Vitest toolchain without
      // adding a production dependency just for this serialization regression.
      const require = createRequire(import.meta.url);
      const viteRequire = createRequire(createRequire(require.resolve("vitest")).resolve("vite"));
      const { buildSync } = viteRequire("esbuild");
      const built = buildSync({
        entryPoints: [fileURLToPath(new URL("./chrome-proxy-manager.ts", import.meta.url))],
        alias: { "@tailchrome/shared": fileURLToPath(new URL("../../../shared/src", import.meta.url)) },
        bundle: true, minify: true, write: false, format: "cjs", platform: "browser", target: "chrome120",
      });
      const module = { exports: {} as { ChromeProxyManager: typeof ChromeProxyManager } };
      new Function("module", "exports", built.outputFiles[0].text)(module, module.exports);
      const bundled = new module.exports.ChromeProxyManager();
      (bundled as unknown as { auth: { isReadyFor: () => boolean } }).auth.isReadyFor = () => true;
      bundled.setProxySession({ port: 1055, username: "fixture", password: "fixture-credential-".repeat(3) });
      const route = evalPAC(bundled, baseState({ peers: [makePeer({ subnets: [
        "10.0.0.0/24", "fd00:1:2::/64", "fd00:3::/100", "fd00:4::9/128",
      ] })] }));
      for (const host of ["fd00:1:2::5", "[FD00:1:2::5]", "fd00:3::ffff", "fd00:4::9", "10.0.0.5"]) {
        expect(route(`http://${host}/`, host)).toBe("PROXY 127.0.0.1:1055");
      }
      for (const host of ["fd00:9::1", "fd00:4::8", "fd00:1:2::5%eth0", "fd00:1:2::g", "example.com"]) {
        expect(route(`http://${host}/`, host)).toBe("DIRECT");
      }
    });
  });

  describe("restricted DNS routing", () => {
    it("uses authoritative DNS routes to replace legacy domains", () => {
      const route = evalPAC(pm, baseState({
        splitDNSDomains: ["old.example.com"],
        dnsRoutes: ["new.example.com"],
      }));
      expect(route("https://old.example.com/", "old.example.com")).toBe("DIRECT");
      expect(route("https://new.example.com/", "new.example.com")).toBe("PROXY 127.0.0.1:1055");
    });

    it("proxies the domain and descendants without an exit node, using DNS label boundaries", () => {
      const route = evalPAC(pm, baseState({
        splitDNSDomains: ["Internal.Example.COM."],
      }));
      for (const host of ["internal.example.com", "srv.internal.example.com", "SRV.Internal.Example.COM."]) {
        expect(route(`https://${host}/`, host)).toBe("PROXY 127.0.0.1:1055");
      }
      for (const host of ["notinternal.example.com", "internal.example.com.evil.test", "example.com"]) {
        expect(route(`https://${host}/`, host)).toBe("DIRECT");
      }
    });

    it.each(["bypass", "only"] as const)(
      "restricted DNS takes priority over exit-node %s rules", (mode) => {
        const route = evalPAC(pm, baseState({
          splitDNSDomains: ["internal.example.com"],
          exitNode: {
            id: "exit1", hostname: "exit", dnsName: "exit.example.ts.net.",
            location: null, online: true,
          },
          domainSplit: { mode, domains: mode === "bypass" ? ["internal.example.com"] : [] },
        }));
        expect(route("https://srv.internal.example.com/", "srv.internal.example.com"))
          .toBe("PROXY 127.0.0.1:1055");
      },
    );

    it("rejects root routes, URL coercion, malformed labels, and injected PAC code", () => {
      const route = evalPAC(pm, baseState({
        splitDNSDomains: [
          ".", "https://example.com", "example.com/path", "example.com:53",
          ".example.com", "example..com", "-bad.example.com", 'evil\"); return \"DIRECT\"; //',
        ],
      }));
      expect(route("https://example.com/", "example.com")).toBe("DIRECT");
      expect(route("https://www.example.com/", "www.example.com")).toBe("DIRECT");
    });

    it("updates PAC routing when restricted domains change or are removed", () => {
      const oldRoute = evalPAC(pm, baseState({ splitDNSDomains: ["old.example.com"] }));
      expect(oldRoute("https://old.example.com/", "old.example.com")).toBe("PROXY 127.0.0.1:1055");

      const newRoute = evalPAC(pm, baseState({ splitDNSDomains: ["new.example.com"] }));
      expect(newRoute("https://old.example.com/", "old.example.com")).toBe("DIRECT");
      expect(newRoute("https://new.example.com/", "new.example.com")).toBe("PROXY 127.0.0.1:1055");

      const clearedRoute = evalPAC(pm, baseState());
      expect(clearedRoute("https://new.example.com/", "new.example.com")).toBe("DIRECT");
    });

    it("keeps PAC when the normalized restricted-domain set is unchanged", () => {
      const spy = vi.spyOn(chrome.proxy.settings, "set");
      pm.apply(baseState({ splitDNSDomains: ["b.example.com", "a.example.com"] }));
      pm.apply(baseState({ splitDNSDomains: ["A.Example.Com.", "b.example.com", "a.example.com"] }));
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe("split tunneling rules", () => {
    const withExit = (overrides: Partial<TailscaleState> = {}) =>
      baseState({
        exitNode: {
          id: "exit1",
          hostname: "exit",
          dnsName: "exit.example.ts.net.",
          location: null,
          online: true,
        },
        ...overrides,
      });

    it("bypass mode: listed domain goes DIRECT, others use exit node", () => {
      const route = evalPAC(
        pm,
        withExit({
          domainSplit: { mode: "bypass", domains: ["teams.microsoft.com"] },
        }),
      );
      expect(route("https://teams.microsoft.com/", "teams.microsoft.com")).toBe(
        "DIRECT",
      );
      expect(
        route("https://x.teams.microsoft.com/", "x.teams.microsoft.com"),
      ).toBe("DIRECT");
      expect(route("https://example.com/", "example.com")).toBe(
        "PROXY 127.0.0.1:1055",
      );
    });

    it("only mode: listed domain uses exit node, others go DIRECT", () => {
      const route = evalPAC(
        pm,
        withExit({
          domainSplit: { mode: "only", domains: ["work.example.com"] },
        }),
      );
      expect(route("https://work.example.com/", "work.example.com")).toBe(
        "PROXY 127.0.0.1:1055",
      );
      expect(route("https://google.com/", "google.com")).toBe("DIRECT");
    });

    it("only mode: Tailscale-mandatory traffic still routes through proxy", () => {
      const route = evalPAC(
        pm,
        withExit({
          domainSplit: { mode: "only", domains: ["work.example.com"] },
        }),
      );
      expect(route("http://100.100.100.100", "100.100.100.100")).toBe(
        "PROXY 127.0.0.1:1055",
      );
      expect(route("http://srv.example.ts.net", "srv.example.ts.net")).toBe(
        "PROXY 127.0.0.1:1055",
      );
    });

    it("only mode with empty list: catch-all is DIRECT", () => {
      const route = evalPAC(
        pm,
        withExit({ domainSplit: { mode: "only", domains: [] } }),
      );
      expect(route("https://example.com/", "example.com")).toBe("DIRECT");
      expect(route("https://google.com/", "google.com")).toBe("DIRECT");
      // Tailscale-mandatory traffic still proxies.
      expect(route("http://100.100.100.100", "100.100.100.100")).toBe(
        "PROXY 127.0.0.1:1055",
      );
      expect(route("http://srv.example.ts.net", "srv.example.ts.net")).toBe(
        "PROXY 127.0.0.1:1055",
      );
    });

    it("bypass mode with empty list: catch-all is full proxy (no rules to apply)", () => {
      const route = evalPAC(
        pm,
        withExit({ domainSplit: { mode: "bypass", domains: [] } }),
      );
      expect(route("https://example.com/", "example.com")).toBe(
        "PROXY 127.0.0.1:1055",
      );
    });

    it("rules are inert when no exit node is active", () => {
      const route = evalPAC(
        pm,
        baseState({
          domainSplit: { mode: "bypass", domains: ["teams.microsoft.com"] },
        }),
      );
      expect(route("https://teams.microsoft.com/", "teams.microsoft.com")).toBe(
        "DIRECT",
      );
      expect(route("https://example.com/", "example.com")).toBe("DIRECT");
    });

    it("regenerates PAC when domainSplit changes", async () => {
      const spy = vi.spyOn(chrome.proxy.settings, "set");
      pm.apply(withExit());
      const callsBefore = spy.mock.calls.length;
      pm.apply(
        withExit({
          domainSplit: { mode: "bypass", domains: ["teams.microsoft.com"] },
        }),
      );
      await vi.waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(callsBefore));
    });

    it("drops invalid domains before embedding in PAC", () => {
      const pac = capturePAC(
        pm,
        withExit({
          domainSplit: {
            mode: "bypass",
            domains: ['evil"); alert("xss', "ok.example.com"],
          },
        }),
      )!;
      expect(pac).not.toContain("evil");
      expect(pac).toContain('"ok.example.com"');
    });
  });
  it("does not cache a rejected configuration and retries the next application", async () => {
    const report = vi.fn();
    pm.setRoutingHealthListener(report);
    const original = chrome.proxy.settings.set;
    const set = vi
      .spyOn(chrome.proxy.settings, "set")
      .mockImplementationOnce((_details, callback) => {
        Object.assign(chrome.runtime, { lastError: { message: "rejected" } });
        callback?.();
        Object.assign(chrome.runtime, { lastError: undefined });
        return Promise.resolve();
      });
    pm.apply(baseState());
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "unavailable" }),
    );
    set.mockImplementation(original);
    pm.apply(baseState());
    expect(set).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
  });

  it("reports ownership conflicts without claiming an active route", () => {
    const report = vi.fn();
    pm.setRoutingHealthListener(report);
    vi.spyOn(chrome.proxy.settings, "get").mockImplementation(
      (_details, callback) => {
        callback({
          levelOfControl: "controlled_by_other_extensions",
          value: { mode: "direct" },
        });
        return Promise.resolve({});
      },
    );
    const set = vi.spyOn(chrome.proxy.settings, "set");
    pm.apply(baseState());
    expect(set).not.toHaveBeenCalled();
    expect(report).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "conflicted" }),
    );
  });

  it("cancels the routing wake when Chrome reports another proxy owner", async () => {
    const listen = vi.spyOn(chrome.proxy.settings.onChange, "addListener");
    const wake = vi.fn();
    const manager = new ChromeProxyManager(wake);
    manager.setProxySession({ port: 1055, username: "fixture", password: "fixture-credential-".repeat(3) });
    manager.apply(baseState());
    await vi.waitFor(() => expect(wake).toHaveBeenLastCalledWith(true));

    const changed = listen.mock.calls[0]![0];
    changed({ levelOfControl: "controlled_by_other_extensions", value: { mode: "direct" } });
    expect(wake).toHaveBeenLastCalledWith(false);
  });

  describe("request-level CONNECT errors", () => {
    let manager: ChromeProxyManager;
    let onError: (details: { error: string; details: string; fatal: boolean }) => void;

    beforeEach(() => {
      vi.spyOn(chrome.proxy.onProxyError, "addListener").mockImplementation(
        (listener) => { onError = listener; },
      );
      manager = new ChromeProxyManager();
      manager.setProxySession({ port: 1055, username: "fixture", password: "fixture-credential-".repeat(3) });
      expect(onError).toBeTypeOf("function");
    });

    it("preserves a verified all-traffic route through reentrant state notifications", async () => {
      const state = baseState({
        exitNode: { id: "exit", hostname: "exit", dnsName: "exit.example.ts.net", online: true, location: null },
        domainSplit: { mode: "bypass", domains: [] },
      });
      const report = vi.fn();
      let previousStatus = "";
      manager.setRoutingHealthListener((health) => {
        report(health);
        if (previousStatus !== health.status) {
          previousStatus = health.status;
          manager.apply(state);
        }
      });
      const set = vi.spyOn(chrome.proxy.settings, "set");
      const clear = vi.spyOn(chrome.proxy.settings, "clear");
      manager.apply(state);
      const applied = structuredClone(set.mock.calls[0]![0].value);
      expect(applied.pacScript?.mandatory).toBe(true);
      expect(applied.pacScript?.data).toContain("PROXY 127.0.0.1:1055");
      expect(applied.pacScript?.data).not.toContain('"DIRECT"');
      await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));

      report.mockClear();
      onError({ error: "net::ERR_TUNNEL_CONNECTION_FAILED", details: "", fatal: true });
      manager.apply(state);

      expect(report.mock.calls.every(([health]) => health.status === "active")).toBe(true);
      await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
      expect(set).toHaveBeenCalledTimes(1);
      expect(set.mock.calls[0]![0].value).toEqual(applied);
      expect(clear).not.toHaveBeenCalled();
    });

    it.each(["missing authentication", "blocked policy"] as const)(
      "preserves the blocked route and explanation for %s",
      (reason) => {
        const state = reason === "blocked policy"
          ? baseState({ prefs: { exitNodeID: "missing", corpDNS: true, shieldsUp: false, exitNodeAllowLANAccess: false } })
          : baseState();
        if (reason === "missing authentication") manager.setProxySession(null);
        const report = vi.fn();
        manager.setRoutingHealthListener(report);
        const set = vi.spyOn(chrome.proxy.settings, "set");
        const clear = vi.spyOn(chrome.proxy.settings, "clear");
        manager.apply(state);
        const originalHealth = report.mock.calls.at(-1)![0];
        expect(originalHealth.status).toBe("blocked");
        const applied = structuredClone(set.mock.calls[0]![0].value);
        expect(applied.pacScript?.data).toContain("HTTPS 127.0.0.1:1");
        expect(applied.pacScript?.data).not.toContain("PROXY 127.0.0.1:1055");

        onError({ error: "net::ERR_TUNNEL_CONNECTION_FAILED", details: "", fatal: true });
        manager.apply(state);

        expect(report).toHaveBeenLastCalledWith(originalHealth);
        expect(set).toHaveBeenCalledTimes(1);
        expect(set.mock.calls[0]![0].value).toEqual(applied);
        expect(clear).not.toHaveBeenCalled();
      },
    );

    it("keeps nonfatal tunnel errors visible because Chrome may fall back directly", () => {
      const report = vi.fn();
      manager.setRoutingHealthListener(report);
      manager.apply(baseState());
      onError({ error: "net::ERR_TUNNEL_CONNECTION_FAILED", details: "", fatal: false });
      manager.apply(baseState());
      expect(report).toHaveBeenLastCalledWith({
        status: "unavailable",
        message: "Browser routing failed. Traffic may use your normal connection.",
      });
    });
  });

  it.each([
    "net::ERR_PROXY_CONNECTION_FAILED",
    "net::ERR_MANDATORY_PROXY_CONFIGURATION_FAILED",
    "unknown proxy error",
  ])("keeps %s visible through reentrant state notifications", (error) => {
    let onError:
      | ((details: { error: string; details: string; fatal: boolean }) => void)
      | undefined;
    vi.spyOn(chrome.proxy.onProxyError, "addListener").mockImplementation(
      (listener) => {
        onError = listener;
      },
    );
    const manager = new ChromeProxyManager();
    manager.setProxySession({ port: 1055, username: "fixture", password: "fixture-credential-".repeat(3) });
    const reports: string[] = [];
    manager.setRoutingHealthListener((health) => {
      reports.push(health.status);
      if (health.status === "blocked") manager.apply(baseState());
    });
    manager.apply(baseState());
    onError?.({ error, details: "", fatal: true });
    expect(reports.at(-1)).toBe("blocked");
    onError?.({ error: "net::ERR_TUNNEL_CONNECTION_FAILED", details: "", fatal: true });
    manager.apply(baseState());
    expect(reports.at(-1)).toBe("blocked");
    manager.clear();
  });

  it("recovers the original route after an error and an intervening blocked policy", async () => {
    let onError:
      | ((details: { error: string; details: string; fatal: boolean }) => void)
      | undefined;
    vi.spyOn(chrome.proxy.onProxyError, "addListener").mockImplementation(
      (listener) => {
        onError = listener;
      },
    );
    const manager = new ChromeProxyManager();
    manager.setProxySession({ port: 1055, username: "fixture", password: "fixture-credential-".repeat(3) });
    const report = vi.fn();
    manager.setRoutingHealthListener(report);
    manager.apply(baseState());
    onError?.({ error: "failed", details: "", fatal: true });
    manager.apply(
      baseState({
        prefs: {
          exitNodeID: "missing",
          corpDNS: true,
          shieldsUp: false,
          exitNodeAllowLANAccess: false,
        },
      }),
    );
    manager.apply(baseState());
    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
  });

  it("accepts Chrome's canonical PAC property order", async () => {
    let value: chrome.proxy.ProxyConfig = { mode: "system" };
    vi.spyOn(chrome.proxy.settings, "set").mockImplementation(
      (details, callback) => {
        const config = details.value as chrome.proxy.ProxyConfig;
        value = {
          mode: config.mode,
          pacScript: { data: config.pacScript?.data, mandatory: true },
        };
        callback?.();
        return Promise.resolve();
      },
    );
    vi.spyOn(chrome.proxy.settings, "get").mockImplementation(
      (_details, callback) => {
        callback({ value, levelOfControl: "controlled_by_this_extension" });
        return Promise.resolve({});
      },
    );
    const health = vi.fn();
    pm.setRoutingHealthListener(health);
    pm.apply(baseState());
    await vi.waitFor(() => expect(health).toHaveBeenLastCalledWith({ status: "active", message: "" }));
  });
});

function isInNet(host: string, network: string, mask: string): boolean {
  const toNum = (ip: string) =>
    ip.split(".").reduce((acc, octet) => (acc << 8) | Number(octet), 0) >>> 0;
  return (toNum(host) & toNum(mask)) === (toNum(network) & toNum(mask));
}

// Chrome evaluates the script once per PAC instance.
function loadPAC(pac: string, loadedAt = Date.now()): (url: string, host: string) => string {
  const dnsDomainIs = (host: string, suffix: string) =>
    host === suffix.slice(1) || host.endsWith(suffix);
  return new Function("isInNet", "dnsDomainIs", "Date", `${pac}\nreturn FindProxyForURL;`)(
    isInNet, dnsDomainIs, { now: () => loadedAt },
  );
}

function evalPAC(
  pm: ChromeProxyManager,
  state: TailscaleState,
): (url: string, host: string) => string {
  const pac = capturePAC(pm, state);
  if (!pac) throw new Error("No PAC script generated");

  const route = loadPAC(pac);
  route(proxyProbeURL("arm", policyTestToken), PROXY_AUTH_PROBE_HOST);
  return route;
}


describe("Chrome proxy authentication routing bootstrap", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  function currentRoute(host: string, url = `http://${host}/`): string {
    let config!: chrome.proxy.ProxyConfig;
    chrome.proxy.settings.get({ incognito: false }, details => { config = details.value; });
    if (config.mode === "system") return "SYSTEM";
    const route = loadPAC(config.pacScript!.data!);
    for (const [request] of vi.mocked(fetch).mock.calls) {
      const probe = new URL(String(request));
      route(probe.href, probe.hostname);
    }
    return route(url, host);
  }

  const probes = () => vi.mocked(fetch).mock.calls.filter(([url]) => !String(url).includes("?arm=")).length;

  function setup(state = baseState()) {
    const responses: Array<(value: { status: number }) => void> = [];
    // Authentication probes stay pending for the test to answer; the token
    // refresh that follows a successful apply is answered by the helper.
    vi.stubGlobal("fetch", vi.fn().mockImplementation((url: string) => url.includes("?arm=")
      ? Promise.resolve({ status: 204 })
      : new Promise(resolve => { responses.push(resolve); })));
    let onError!: (details: { error: string; details: string; fatal: boolean }) => void;
    vi.spyOn(chrome.proxy.onProxyError, "addListener").mockImplementation(
      listener => { onError = listener; },
    );
    const manager = new ChromeProxyManager();
    manager.setProxySession({ port: 1055, username: "user", password: "secret" });
    const report = vi.fn();
    manager.setRoutingHealthListener(report);
    manager.apply(state);
    return { manager, report, responses, onError };
  }

  it("blocks protected routes until authentication completes, keeping ordinary traffic direct", async () => {
    const { report, responses } = setup();
    const prepareURL = String(vi.mocked(fetch).mock.calls[0]![0]);
    expect(currentRoute(PROXY_AUTH_PROBE_HOST, prepareURL)).toBe("PROXY 127.0.0.1:1055");
    expect(currentRoute(PROXY_AUTH_PROBE_HOST)).toBe("HTTPS 127.0.0.1:1");
    expect(currentRoute("100.100.100.100")).toBe("HTTPS 127.0.0.1:1");
    expect(currentRoute("example.com")).toBe("DIRECT");
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "blocked" }));
    responses[0]!({ status: 204 });
    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
    expect(currentRoute("100.100.100.100")).toBe("PROXY 127.0.0.1:1055");
    expect(currentRoute(PROXY_AUTH_PROBE_HOST, prepareURL)).toBe("HTTPS 127.0.0.1:1");
  });

  it("keeps protected routes blocked when authentication fails", async () => {
    vi.useFakeTimers();
    const { manager, report, responses, onError } = setup();
    onError({ error: "net::ERR_PROXY_CONNECTION_FAILED", details: "", fatal: true });
    responses[0]!({ status: 407 });
    await vi.advanceTimersByTimeAsync(30000);
    expect(report).toHaveBeenLastCalledWith({ status: "unavailable", message: "Helper authentication failed — protected browsing is blocked." });
    manager.apply(baseState());
    expect(currentRoute("100.100.100.100")).toBe("HTTPS 127.0.0.1:1");
    expect(probes()).toBe(1);
  });

  it("blocks legacy IPv4 ranges while authentication is pending and excludes them after success", async () => {
    const state = baseState({ routingPolicy: {
      ...policyFromState(baseState()), subnetCIDRs: ["10.0.0.0/24", "8.0.0.0/4"],
    } });
    const { report, responses } = setup(state);
    expect(currentRoute("8.8.8.8")).toBe("HTTPS 127.0.0.1:1");
    expect(currentRoute("10.0.0.5")).toBe("HTTPS 127.0.0.1:1");
    expect(currentRoute("example.com")).toBe("DIRECT");
    responses[0]!({ status: 204 });
    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
    expect(currentRoute("8.8.8.8")).toBe("DIRECT");
    expect(currentRoute("10.0.0.5")).toBe("PROXY 127.0.0.1:1055");
  });

  it.each(["tailnet", "exit node"])("recovers %s routing after a blocked request fails during authentication", async mode => {
    const state = baseState(mode === "exit node" ? {
      exitNode: { id: "exit", hostname: "exit", dnsName: "exit.example.ts.net", online: true, location: null },
      domainSplit: { mode: "bypass", domains: [] },
    } : {});
    const { manager, report, responses, onError } = setup(state);
    const connectionError = { error: "net::ERR_PROXY_CONNECTION_FAILED", details: "", fatal: true };
    expect(currentRoute("100.100.100.100")).toBe("HTTPS 127.0.0.1:1");
    if (mode === "exit node") expect(currentRoute("example.com")).toBe("HTTPS 127.0.0.1:1");

    onError(connectionError);
    const pendingHealth = report.mock.calls.at(-1)![0];
    manager.apply(state);
    responses[0]!({ status: 204 });

    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
    expect(pendingHealth).toEqual({ status: "blocked", message: "Preparing helper authentication — protected browsing is blocked." });
    expect(currentRoute("100.100.100.100")).toBe("PROXY 127.0.0.1:1055");
    expect(currentRoute("example.com")).toBe(mode === "exit node" ? "PROXY 127.0.0.1:1055" : "DIRECT");
    manager.apply(state);
    expect(probes()).toBe(1);

    // Once the real PAC is installed, connection errors must remain visible.
    onError(connectionError);
    manager.apply(state);
    expect(report).toHaveBeenLastCalledWith({ status: "blocked", message: "The proxy is unavailable — protected browsing is blocked." });
    manager.clear();
  });

  it("rechecks Only-listed routes after Chrome rejects the mandatory startup PAC", async () => {
    vi.useFakeTimers();
    const { report, responses, onError } = setup(baseState({
      exitNode: { id: "exit", hostname: "exit", dnsName: "exit.example.ts.net", online: true, location: null },
      domainSplit: { mode: "only", domains: ["listed.test"] },
    }));
    onError({ error: "net::ERR_MANDATORY_PROXY_CONFIGURATION_FAILED", details: "", fatal: true });
    responses[0]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(999);
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "blocked" }));
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(currentRoute("listed.test")).toBe("HTTPS 127.0.0.1:1");
    expect(currentRoute("other.test")).toBe("DIRECT");
    responses[1]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" });
    expect(currentRoute("listed.test")).toBe("PROXY 127.0.0.1:1055");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(probes()).toBe(2);
    expect(vi.mocked(fetch).mock.calls.at(-1)![0]).toContain("?arm=");
  });

  it("rechecks an unreachable proxy and restores Only-listed routes after a verified response", async () => {
    vi.useFakeTimers();
    const { report, responses, onError } = setup(baseState({
      exitNode: { id: "exit", hostname: "exit", dnsName: "exit.example.ts.net", online: true, location: null },
      domainSplit: { mode: "only", domains: ["listed.test"] },
    }));
    responses[0]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" });
    const error = { error: "net::ERR_PROXY_CONNECTION_FAILED", details: "", fatal: true };
    onError(error);
    onError(error);
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(probes()).toBe(2);
    expect(report).toHaveBeenLastCalledWith({ status: "blocked", message: "The proxy is unavailable — protected browsing is blocked." });
    expect(currentRoute("sub.listed.test")).toBe("HTTPS 127.0.0.1:1");
    expect(currentRoute("other.test")).toBe("DIRECT");
    await vi.advanceTimersByTimeAsync(1999);
    expect(probes()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(probes()).toBe(3);
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "blocked" }));
    responses[1]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" });
    expect(currentRoute("sub.listed.test")).toBe("PROXY 127.0.0.1:1055");
    // Only the periodic token refresh remains; the connection check is gone.
    expect(vi.getTimerCount()).toBe(1);
  });

  it("cancels a scheduled connection check when the user switches off", async () => {
    vi.useFakeTimers();
    const { manager, report, responses, onError } = setup();
    responses[0]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(0);
    onError({ error: "net::ERR_PROXY_CONNECTION_FAILED", details: "", fatal: true });
    manager.clear();
    await vi.advanceTimersByTimeAsync(30000);
    expect(probes()).toBe(1);
    expect(report).toHaveBeenLastCalledWith({ status: "inactive", message: "" });
    expect(currentRoute("100.100.100.100")).toBe("SYSTEM");
  });

  it("does not interrupt a slow token refresh when helper status updates arrive", async () => {
    vi.useFakeTimers();
    const { manager, responses } = setup();
    responses[0]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(0);
    let finish!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(3000);
    const refresh = vi.mocked(fetch).mock.calls.at(-1)![1]!.signal!;
    manager.apply(baseState());
    await vi.advanceTimersByTimeAsync(3500);
    expect(refresh.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(3);
    finish({ status: 204 } as Response);
    await vi.advanceTimersByTimeAsync(3000);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("restores authentication after an idle refresh fails without a Chrome proxy error", async () => {
    vi.useFakeTimers();
    const { report, responses } = setup();
    responses[0]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "blocked" }));
    expect(currentRoute("100.100.100.100")).toBe("HTTPS 127.0.0.1:1");
    expect(probes()).toBe(2);
    responses[1]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(0);
    expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" });
    expect(currentRoute("100.100.100.100")).toBe("PROXY 127.0.0.1:1055");
  });

  it("ignores a late refresh failure after a manual disconnect", async () => {
    vi.useFakeTimers();
    const { manager, report, responses } = setup();
    responses[0]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(0);
    let fail!: (error: Error) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    await vi.advanceTimersByTimeAsync(3000);
    manager.clear();
    fail(new TypeError("Failed to fetch"));
    await vi.advanceTimersByTimeAsync(30000);
    expect(report).toHaveBeenLastCalledWith({ status: "inactive", message: "" });
    expect(currentRoute("100.100.100.100")).toBe("SYSTEM");
    expect(probes()).toBe(1);
  });

  it("does not invalidate a replacement session when the old refresh fails late", async () => {
    vi.useFakeTimers();
    const { manager, report, responses } = setup();
    responses[0]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(0);
    let fail!: (error: Error) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    await vi.advanceTimersByTimeAsync(3000);
    manager.setProxySession({ port: 1055, username: "user", password: "new-session" });
    manager.apply(baseState());
    responses[1]!({ status: 204 });
    await vi.advanceTimersByTimeAsync(0);
    fail(new TypeError("Old connection lost"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(probes()).toBe(2);
    expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" });
    expect(currentRoute("100.100.100.100")).toBe("PROXY 127.0.0.1:1055");
  });

  it("ignores blocked requests after the probe succeeds until Chrome replaces the temporary PAC", async () => {
    const { report, responses, onError } = setup();
    const get = chrome.proxy.settings.get;
    let resumeGet: (() => void) | undefined;
    vi.spyOn(chrome.proxy.settings, "get").mockImplementationOnce((details, callback) => {
      resumeGet = () => { get(details, callback); };
      return Promise.resolve({});
    });
    responses[0]!({ status: 204 });
    await vi.waitFor(() => expect(resumeGet).toBeTypeOf("function"));

    expect(currentRoute("100.100.100.100")).toBe("HTTPS 127.0.0.1:1");
    onError({ error: "net::ERR_PROXY_CONNECTION_FAILED", details: "", fatal: true });
    const pendingHealth = report.mock.calls.at(-1)![0];
    resumeGet!();

    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
    expect(pendingHealth).toEqual({ status: "blocked", message: "Preparing helper authentication — protected browsing is blocked." });
    expect(currentRoute("100.100.100.100")).toBe("PROXY 127.0.0.1:1055");
  });

  it("does not restore protected routing after the user switches off", async () => {
    const { manager, report, responses } = setup();
    manager.clear();
    responses[0]!({ status: 204 });
    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "inactive", message: "" }));
    expect(currentRoute("100.100.100.100")).toBe("SYSTEM");
  });

  describe("stale helper port protection", () => {
    function installedPAC(): string {
      let config!: chrome.proxy.ProxyConfig;
      chrome.proxy.settings.get({ incognito: false }, details => { config = details.value; });
      return config.pacScript!.data!;
    }
    const exitState = () => baseState({
      exitNode: { id: "exit", hostname: "exit", dnsName: "exit.example.ts.net", online: true, location: null },
      domainSplit: { mode: "bypass", domains: [] },
    });
    async function activate(state = exitState()) {
      const context = setup(state);
      context.responses[0]!({ status: 204 });
      await vi.waitFor(() => expect(context.report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
      return context;
    }

    it("reinstalls the original policy when a bypass is reverted during activation", async () => {
      const { manager, report } = await activate();
      let finish!: (response: Response) => void;
      vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      manager.apply({ ...exitState(), domainSplit: { mode: "bypass", domains: ["example.com"] } });
      expect(currentRoute("example.com")).toBe("DIRECT");
      manager.apply(exitState());
      finish(new Response(null, { status: 204 }));
      await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
      expect(currentRoute("example.com")).toBe("PROXY 127.0.0.1:1055");
    });

    it("restores blocked routes after an arm timeout and retries activation", async () => {
      vi.useFakeTimers();
      const { report, responses } = setup(exitState());
      vi.mocked(fetch).mockImplementationOnce((_, options) => new Promise((_, reject) => {
        options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason));
      }));
      responses[0]!({ status: 204 });
      await vi.advanceTimersByTimeAsync(0);
      expect(currentRoute("example.com")).toBe("PROXY 127.0.0.1:1055");
      await vi.advanceTimersByTimeAsync(5000);
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "blocked" }));
      expect(currentRoute("example.com")).toBe("HTTPS 127.0.0.1:1");
      await vi.advanceTimersByTimeAsync(1000);
      expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" });
      expect(currentRoute("example.com")).toBe("PROXY 127.0.0.1:1055");
    });

    it("blocks a restored PAC even when Chrome restarts at the exact installation time", async () => {
      vi.useFakeTimers();
      const { responses } = setup(exitState());
      responses[0]!({ status: 204 });
      await vi.advanceTimersByTimeAsync(0);
      const pac = installedPAC();
      const now = Date.now();
      const armURL = String(vi.mocked(fetch).mock.calls.at(-1)![0]);
      const sameSession = loadPAC(pac, now);
      sameSession(armURL, new URL(armURL).hostname);
      expect(sameSession("https://example.com/", "example.com")).toBe("PROXY 127.0.0.1:1055");
      for (const loadedAt of [now, now + 1, now + 60_000, now - 60_000]) {
        const restored = loadPAC(pac, loadedAt);
        expect(restored("https://example.com/", "example.com")).toBe("HTTPS 127.0.0.1:1");
        expect(restored("http://100.100.100.100/", "100.100.100.100")).toBe("HTTPS 127.0.0.1:1");
        expect(restored("http://device.example.ts.net/", "device.example.ts.net")).toBe("HTTPS 127.0.0.1:1");
      }
    });

    it("arms a rebuilt PAC only with this worker's token", async () => {
      vi.useFakeTimers();
      const { responses, report } = setup(exitState());
      responses[0]!({ status: 204 });
      await vi.advanceTimersByTimeAsync(0);
      expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" });
      // Applying the PAC arms it at once, in case Chrome was slow to load it.
      expect(vi.mocked(fetch).mock.calls.at(-1)![0]).toContain("?arm=");
      const rebuilt = loadPAC(installedPAC(), Date.now() + 60_000);
      const probe = "tailchrome-proxy-auth.invalid";
      expect(rebuilt(`http://${probe}/`, probe)).toBe("HTTPS 127.0.0.1:1");
      expect(rebuilt(`http://${probe}/?arm=wrong`, probe)).toBe("HTTPS 127.0.0.1:1");
      expect(rebuilt("https://example.com/", "example.com")).toBe("HTTPS 127.0.0.1:1");

      vi.mocked(fetch).mockClear();
      vi.mocked(fetch).mockResolvedValue({ status: 204 } as Response);
      await vi.advanceTimersByTimeAsync(3000);
      expect(fetch).toHaveBeenCalledTimes(1);
      const armURL = vi.mocked(fetch).mock.calls[0]![0] as string;
      expect(new URL(armURL).searchParams.get("arm")).toBeTruthy();
      expect(rebuilt(armURL, probe)).toBe("PROXY 127.0.0.1:1055");
      expect(rebuilt("https://example.com/", "example.com")).toBe("PROXY 127.0.0.1:1055");
      await vi.advanceTimersByTimeAsync(3000);
      expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("keeps a new worker's probes away from both configurations saved by an earlier worker", async () => {
      const old = setup(exitState());
      const pending = installedPAC();
      old.responses[0]!({ status: 204 });
      await vi.waitFor(() => expect(old.report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
      const active = installedPAC();

      const { responses, report } = setup(exitState());
      const prepare = String(vi.mocked(fetch).mock.calls[0]![0]);
      responses.at(-1)!({ status: 204 });
      await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
      const arm = String(vi.mocked(fetch).mock.calls.at(-1)![0]);
      for (const saved of [pending, active]) {
        const restored = loadPAC(saved, Date.now());
        expect(restored(prepare, PROXY_AUTH_PROBE_HOST)).toBe("HTTPS 127.0.0.1:1");
        expect(restored(arm, PROXY_AUTH_PROBE_HOST)).toBe("HTTPS 127.0.0.1:1");
        expect(restored("https://example.com/", "example.com")).toBe("HTTPS 127.0.0.1:1");
      }
    });

    it("keeps routing blocked until Chrome acknowledges activation and ignores an old acknowledgement after release", async () => {
      const { manager, report, responses } = setup(exitState());
      let finish!: (response: Response) => void;
      vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      responses[0]!({ status: 204 });
      await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "blocked" }));
      expect(report).not.toHaveBeenCalledWith({ status: "active", message: "" });

      manager.clear();
      finish(new Response(null, { status: 204 }));
      await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "inactive", message: "" }));
      expect(report).not.toHaveBeenCalledWith({ status: "active", message: "" });
    });

    it("stops refreshing the token once protected routing is no longer applied", async () => {
      vi.useFakeTimers();
      const { manager, responses, onError } = setup(exitState());
      responses[0]!({ status: 204 });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      vi.mocked(fetch).mockClear();
      onError({ error: "net::ERR_PROXY_CONNECTION_FAILED", details: "", fatal: true });
      manager.clear();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetch).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("never arms the blocked or authentication-pending PAC", () => {
      setup(exitState());
      const pending = installedPAC();
      expect(pending).not.toContain("tailchromeArmed");
      expect(loadPAC(pending, Date.now())("https://example.com/", "example.com")).toBe("HTTPS 127.0.0.1:1");
    });

    it("routes private windows through a setting Chrome does not persist", async () => {
      const opened: Array<(window: { incognito: boolean }) => void> = [];
      const mock = chrome as unknown as { windows?: unknown };
      mock.windows = {
        onCreated: { addListener: (listener: (window: { incognito: boolean }) => void) => { opened.push(listener); } },
        onRemoved: { addListener: vi.fn() },
        getAll: (_query: unknown, callback: (windows: Array<{ incognito: boolean }>) => void) => callback([]),
      };
      onTestFinished(() => { delete mock.windows; });
      const set = vi.spyOn(chrome.proxy.settings, "set");
      const clear = vi.spyOn(chrome.proxy.settings, "clear");
      const { manager } = await activate();
      const privateCalls = () => set.mock.calls.filter(([details]) => details.scope === "incognito_session_only");
      expect(privateCalls()).toHaveLength(0);

      opened[0]!({ incognito: false });
      expect(privateCalls()).toHaveLength(0);
      opened[0]!({ incognito: true });
      expect(privateCalls()).toHaveLength(1);
      const pac = (privateCalls()[0]![0].value as chrome.proxy.ProxyConfig).pacScript!.data!;
      expect(pac).not.toContain("tailchromeArmed");
      expect(loadPAC(pac, Date.now() + 60_000)("https://example.com/", "example.com")).toBe("PROXY 127.0.0.1:1055");

      // A failed write still needs a clear when the user releases routing.
      manager.clear();
      expect(clear.mock.calls.filter(([details]) => details.scope === "incognito_session_only")).toHaveLength(2);
    });

    // A browser with private windows the extension may use: private-scope
    // settings are stored separately and read back with { incognito: true }.
    function privateWindows(initial: chrome.proxy.ProxyConfig | null = null) {
      const store = { value: initial, control: "controlled_by_this_extension" };
      const opened: Array<(window: { incognito: boolean }) => void> = [];
      const removed: Array<() => void> = [];
      let windowCount = 0;
      const changed: Array<(details: { incognitoSpecific?: boolean; value: unknown; levelOfControl: string }) => void> = [];
      const mock = chrome as unknown as { windows?: unknown };
      mock.windows = {
        onCreated: { addListener: (listener: (window: { incognito: boolean }) => void) => { opened.push(listener); } },
        onRemoved: { addListener: (listener: () => void) => { removed.push(listener); } },
        getAll: (_query: unknown, callback: (windows: Array<{ incognito: boolean }>) => void) =>
          callback(windowCount ? [{ incognito: true }] : []),
      };
      onTestFinished(() => { delete mock.windows; });
      vi.spyOn(chrome.proxy.settings.onChange, "addListener").mockImplementation(listener => { changed.push(listener as never); });
      const { set, clear, get } = chrome.proxy.settings;
      const privateSets = vi.fn();
      const privateClears = vi.fn();
      vi.spyOn(chrome.proxy.settings, "set").mockImplementation((details, callback) => {
        if (details.scope !== "incognito_session_only") return set(details, callback!);
        privateSets(details.value);
        store.value = details.value as chrome.proxy.ProxyConfig;
        callback?.();
        return Promise.resolve();
      });
      vi.spyOn(chrome.proxy.settings, "clear").mockImplementation((details, callback) => {
        if (details.scope !== "incognito_session_only") return clear(details, callback!);
        privateClears();
        store.value = null;
        callback?.();
        return Promise.resolve();
      });
      vi.spyOn(chrome.proxy.settings, "get").mockImplementation((details, callback) => {
        if (details.incognito && store.control === "controlled_by_other_extensions") {
          callback!({ value: { mode: "direct" }, levelOfControl: store.control, incognitoSpecific: true });
          return Promise.resolve({} as never);
        }
        if (!details.incognito || !store.value) return get(details, callback!);
        callback!({ value: store.value, levelOfControl: store.control, incognitoSpecific: true } as never);
        return Promise.resolve({} as never);
      });
      return {
        store, privateSets, privateClears,
        open: () => {
          windowCount++;
          opened[0]!({ incognito: true });
        },
        close: () => {
          if (--windowCount === 0) store.value = null;
          removed[0]!();
        },
        change: (incognitoSpecific = true) => changed[0]!({ incognitoSpecific, value: store.value, levelOfControl: store.control }),
      };
    }

    it("clears private-window routes an earlier worker left behind before settling on a blocked policy", () => {
      const stale = { mode: "pac_script", pacScript: { data: 'function FindProxyForURL() { return "PROXY 127.0.0.1:1055"; }', mandatory: true } } as chrome.proxy.ProxyConfig;
      const browser = privateWindows(stale);
      // Same port, but this worker holds no session for it: the policy is blocked.
      const manager = new ChromeProxyManager();
      manager.apply(exitState());
      expect(browser.privateClears).toHaveBeenCalledTimes(1);
      expect(browser.store.value).toBeNull();
      manager.apply(exitState());
      expect(browser.privateClears).toHaveBeenCalledTimes(1);
    });

    it("warns when another extension routes private windows, and recovers when it lets go", async () => {
      const browser = privateWindows();
      const { report } = await activate();
      browser.store.control = "controlled_by_other_extensions";
      browser.open();
      expect(browser.privateSets).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenLastCalledWith({
        status: "conflicted",
        message: "Private windows are routed by another extension or a browser policy, not through Tailchrome.",
      });

      browser.store.control = "controlled_by_this_extension";
      browser.change();
      expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" });

      // Taken over later, with no write of this manager's own to prompt a check.
      browser.store.control = "controlled_by_other_extensions";
      browser.change();
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "conflicted" }));
    });

    it("re-applies private-window routes after Chrome drops them with the last private window", async () => {
      const browser = privateWindows();
      await activate();
      browser.open();
      expect(browser.privateSets).toHaveBeenCalledTimes(1);
      browser.close();
      browser.open();
      expect(browser.privateSets).toHaveBeenCalledTimes(2);
    });

    it("keeps private conflicts visible across proxy errors, helper loss, and recovery of private control", async () => {
      const browser = privateWindows();
      const { manager, report, onError } = await activate();
      browser.open();
      browser.store.control = "controlled_by_other_extensions";
      browser.change();
      onError({ error: "net::ERR_PROXY_CONNECTION_FAILED", details: "", fatal: true });
      expect(report).toHaveBeenLastCalledWith({
        status: "conflicted", message: expect.stringContaining("The proxy is unavailable"),
      });
      expect(report.mock.lastCall![0].message).toContain("Private windows");

      manager.setProxySession(null);
      manager.apply(exitState());
      expect(browser.store.value).toBeNull();
      expect(report).toHaveBeenLastCalledWith({
        status: "conflicted", message: expect.stringContaining("Helper authentication unavailable"),
      });
      expect(report.mock.lastCall![0].message).toContain("Private windows");

      browser.store.control = "controlled_by_this_extension";
      browser.change(false); // The private profile now inherits the regular blocked PAC.
      expect(report).toHaveBeenLastCalledWith({
        status: "blocked", message: "Helper authentication unavailable — protected browsing is blocked.",
      });
      browser.store.control = "controlled_by_other_extensions";
      browser.change();
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "conflicted" }));
      manager.clear();
      expect(report).toHaveBeenLastCalledWith({ status: "inactive", message: "" });
    });

    it("checks private ownership when a window opens during an outage and clears the warning after the last one closes", () => {
      const browser = privateWindows();
      const manager = new ChromeProxyManager();
      const report = vi.fn();
      manager.setRoutingHealthListener(report);
      manager.apply(exitState());
      browser.store.control = "controlled_by_other_extensions";
      browser.open();
      browser.open();
      browser.close();
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "conflicted" }));
      browser.close();
      expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ status: "blocked" }));
    });
  });

  it("restarts authentication when credentials rotate at the same port", async () => {
    const { manager, report, responses } = setup();
    manager.setProxySession({ port: 1055, username: "user", password: "replacement" });
    manager.apply(baseState());
    responses[0]!({ status: 204 });
    await vi.waitFor(() => expect(responses).toHaveLength(2));
    expect(currentRoute("100.100.100.100")).toBe("HTTPS 127.0.0.1:1");
    responses[1]!({ status: 204 });
    await vi.waitFor(() => expect(report).toHaveBeenLastCalledWith({ status: "active", message: "" }));
  });
});
