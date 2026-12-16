import { ChromeProxyAuth, PROXY_AUTH_PROBE_HOST, proxyProbeURL } from "./chrome-proxy-auth";
import type {
  ProxySessionCredentials,
  DomainSplitConfig,
  TailscaleState,
  RoutingHealth,
} from "@tailchrome/shared/types";
import {
  TAILSCALE_IPV6_PREFIX,
  TAILSCALE_SERVICE_IP,
} from "@tailchrome/shared/constants";
import {
  parseCIDR,
  isSupportedSubnetCIDR,
  sanitizeMagicDNSSuffix,
  sanitizeDomain,
  sanitizeDNSRoutes,
} from "@tailchrome/shared/background/proxy-utils";

import {
  policyFromState,
  BLOCKED_PROXY_PORT,
} from "@tailchrome/shared/background/routing-protection";
import {
  parseIPv6CIDR,
  ipv6SubnetPACSource,
  type IPv6Subnet,
} from "@tailchrome/shared/background/ipv6-subnets";

const INITIAL_PROBE_RETRY_MS = 1000;
const MAX_PROBE_RETRY_MS = 30000;
const REARM_INTERVAL_MS = 3000;
// A TLS proxy on the reserved port: a local listener cannot present a trusted
// certificate for it, so Chrome sends it nothing but the handshake.
const BLOCKED_PROXY = `HTTPS 127.0.0.1:${BLOCKED_PROXY_PORT}`;
// The private-window setting outlives a worker restart while a private window
// stays open, so a new worker cannot assume there is none.
const INCOGNITO_UNKNOWN = "unknown";
const INCOGNITO_CONFLICT: RoutingHealth = {
  status: "conflicted",
  message:
    "Private windows are routed by another extension or a browser policy, not through Tailchrome.",
};
const INCOGNITO_UNVERIFIED: RoutingHealth = {
  status: "unavailable",
  message: "Tailchrome could not verify routing in private windows.",
};

export class ChromeProxyManager {
  private readonly auth = new ChromeProxyAuth();

  setProxySession(session: ProxySessionCredentials | null): void {
    if (this.auth.set(session)) {
      this.sessionToken = session ? crypto.randomUUID() : "";
      this.resetProbeRetry();
      this.sessionEpoch += 1;
      this.appliedKey = "";
      this.errorKey = "";
      this.syncSession();
    }
  }

  private sessionToken = "";
  private desired: chrome.proxy.ProxyConfig | null = null;
  private authPending: chrome.proxy.ProxyConfig | null = null;
  // Private windows run a separate PAC instance this worker cannot arm. They
  // get the same routes through a setting Chrome never persists.
  private incognito: chrome.proxy.ProxyConfig | null = null;
  private incognitoKey = INCOGNITO_UNKNOWN;
  private incognitoOpen = false;
  private incognitoIssue: RoutingHealth | null = null;
  private incognitoRead = 0;
  private installed: chrome.proxy.ProxyConfig | null = null;
  private rearmTimer: ReturnType<typeof setTimeout> | undefined;
  private desiredKey = "";
  private appliedKey = "";
  private inFlight = false;
  private authRoutingPending = false;
  private errorKey = "";
  private changeEpoch = 0;
  private healthListener: ((health: RoutingHealth) => void) | null = null;
  private desiredHealth: RoutingHealth = { status: "inactive", message: "" };
  private regularHealth: RoutingHealth = this.desiredHealth;
  private activePort = 0;
  private sessionEpoch = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = INITIAL_PROBE_RETRY_MS;

  constructor(private readonly setRoutingWake?: (active: boolean) => void) {
    chrome.proxy.settings.onChange.addListener((details) => {
      // Chrome includes this field on private events, even when the private
      // profile changes back to inheriting the regular setting.
      if (details.incognitoSpecific !== undefined) {
        this.checkIncognito();
        return;
      }
      this.changeEpoch += 1;
      if (this.inFlight || !this.desired) return;
      if (
        details.levelOfControl === "controlled_by_other_extensions" ||
        details.levelOfControl === "not_controllable"
      ) {
        this.appliedKey = "";
        this.syncSession();
        this.report({
          status: "conflicted",
          message:
            "Browser routing is controlled by another extension or a browser policy.",
        });
      } else if (
        this.desired &&
        !sameProxyConfig(details.value, this.installed ?? this.desired)
      ) {
        this.appliedKey = "";
        this.flush();
      } else {
        this.flush();
      }
    });
    chrome.proxy.onProxyError.addListener((details) => {
      if (!this.desired) return;
      if (this.authRoutingPending && details.fatal && details.error === "net::ERR_PROXY_CONNECTION_FAILED") {
        // The temporary auth PAC deliberately sends protected requests to a
        // closed port. Its failures must not latch against the desired PAC.
        // The probe itself reports a real helper/authentication failure.
        return;
      }
      if (details.fatal && details.error === "net::ERR_TUNNEL_CONNECTION_FAILED") {
        // Chrome aborted one CONNECT request, not the installed proxy policy.
        // Browser-internal requests can be hidden from our auth listener. Keep
        // that request failed without latching a global routing-health failure.
        return;
      }
      this.errorKey = this.desiredKey;
      this.appliedKey = "";
      this.syncSession();
      if (
        details.fatal && this.desiredHealth.status === "active" &&
        (details.error === "net::ERR_PROXY_CONNECTION_FAILED" ||
          details.error === "net::ERR_MANDATORY_PROXY_CONFIGURATION_FAILED")
      ) {
        this.auth.invalidateReadiness();
        this.scheduleProbeRetry();
      } else {
        this.resetProbeRetry();
      }
      this.report({
        status: details.fatal ? "blocked" : "unavailable",
        message: details.fatal
          ? "The proxy is unavailable — protected browsing is blocked."
          : "Browser routing failed. Traffic may use your normal connection.",
      });
    });
    let windowRevision = 0;
    const updatePrivateWindows = (open: boolean): void => {
      this.incognitoOpen = open;
      this.incognitoKey = INCOGNITO_UNKNOWN;
      this.syncSession();
    };
    chrome.windows?.onCreated.addListener((window) => {
      if (window.incognito) {
        windowRevision++;
        updatePrivateWindows(true);
      }
    });
    // Removal events contain only a window ID. Read the remaining windows,
    // including on startup, so an inherited PAC never implies a window closed.
    const refreshWindows = (): void => {
      const revision = ++windowRevision;
      chrome.windows?.getAll({}, (windows) => {
        if (chrome.runtime.lastError || revision !== windowRevision) return;
        const open = windows.some((window) => window.incognito);
        if (open !== this.incognitoOpen) updatePrivateWindows(open);
      });
    };
    chrome.windows?.onRemoved.addListener(refreshWindows);
    refreshWindows();
  }

  setRoutingHealthListener(listener: (health: RoutingHealth) => void): void {
    this.healthListener = listener;
  }

  apply(state: TailscaleState): void {
    const policy = policyFromState(state);
    if (policy.mode === "direct") {
      this.clear();
      return;
    }
    const authenticationMissing = !this.auth.hasSession(policy.proxyPort ?? 0);
    const blocked = policy.mode === "blocked" || authenticationMissing;
    // A saved policy can remain blocked on a fresh browser launch with
    // auto-connect off. Don't keep waking a stopped or signed-out profile.
    if (state.backendState === "Stopped" || state.backendState === "NeedsLogin") {
      this.setRoutingWake?.(false);
    }
    const port = blocked ? BLOCKED_PROXY_PORT : policy.proxyPort!;
    this.activePort = blocked ? 0 : port;
    this.desiredHealth = blocked
      ? {
          status: "blocked",
          message: authenticationMissing && policy.mode === "active"
            ? "Helper authentication unavailable — protected browsing is blocked."
            : policy.selectedExitNodeID
            ? "Exit node unavailable — protected browsing is blocked."
            : "Connection unavailable — tailnet browsing is blocked.",
        }
      : { status: "active", message: "" };
    const config = (proxyPort: number, probePort?: number, armed = false): chrome.proxy.ProxyConfig => ({
      mode: "pac_script",
      pacScript: {
        mandatory: true,
        data: this.generatePACScript(
          proxyPort,
          policy.magicDNSSuffix,
          policy.blockAll || policy.selectedExitNodeID !== null,
          // Legacy ranges remain blocked during outages and authentication.
          proxyPort === BLOCKED_PROXY_PORT
            ? policy.subnetCIDRs
            : policy.subnetCIDRs.filter(isSupportedSubnetCIDR),
          policy.domainSplit.mode,
          sanitizeSplitDomains(policy.domainSplit),
          policy.shortNames,
          policy.dnsRoutes,
          probePort,
          armed ? this.sessionToken : undefined,
        ),
      },
    });
    this.desired = config(port, undefined, !blocked);
    this.authPending = blocked ? null : config(BLOCKED_PROXY_PORT, port);
    this.incognito = blocked ? null : config(port);
    const nextKey = JSON.stringify(this.desired);
    if (nextKey !== this.desiredKey) {
      this.resetProbeRetry();
      this.errorKey = "";
    }
    this.desiredKey = nextKey;
    this.flush();
  }

  clear(): void {
    this.setRoutingWake?.(false);
    this.resetProbeRetry();
    this.desired = null;
    this.authPending = null;
    this.incognito = null;
    if (this.desiredKey !== "clear") this.errorKey = "";
    this.desiredKey = "clear";
    this.desiredHealth = { status: "inactive", message: "" };
    this.flush();
  }

  private report(health: RoutingHealth): void {
    if (health.status === "conflicted") this.setRoutingWake?.(false);
    this.regularHealth = health;
    this.publishHealth();
  }

  private publishHealth(): void {
    const regular = this.regularHealth;
    const issue = this.desired && this.incognitoIssue;
    this.healthListener?.(issue ? {
      status: issue.status,
      message: regular.message
        ? `Regular windows — ${regular.message} ${issue.message}`
        : issue.message,
    } : regular);
  }

  private resetProbeRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryDelay = INITIAL_PROBE_RETRY_MS;
  }

  private scheduleProbeRetry(): void {
    if (this.retryTimer !== undefined) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.errorKey = "";
      this.flush();
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, MAX_PROBE_RETRY_MS);
  }

  private routed(): boolean {
    return this.desired !== null && this.appliedKey === this.desiredKey &&
      this.desiredHealth.status === "active";
  }

  // Keeps the session-scoped pieces in step with the regular PAC: the token
  // refresh for PAC instances Chrome rebuilds, and the private-window routes.
  private syncSession(): void {
    const routed = this.routed();
    // A replacement worker starts blocked. Preserve the previous worker's
    // alarm through hydration, native reconnect and PAC authentication so
    // another interruption cannot strand the browser without a wake.
    if (routed) this.setRoutingWake?.(true);
    if (!routed) {
      clearTimeout(this.rearmTimer);
      this.rearmTimer = undefined;
    } else if (this.rearmTimer === undefined) {
      // Keep the timer assigned until the probe settles. A status update
      // during a slow refresh must not schedule a second probe and abort it.
      const timer = setTimeout(async () => {
        if (this.rearmTimer !== timer || !this.routed()) return;
        try {
          await this.auth.probe(this.activePort, "arm", this.sessionToken);
        } catch {
          if (this.rearmTimer !== timer || !this.routed()) return;
          // Chrome can drop the refresh without sending onProxyError. Restore
          // the probe-only PAC and use the normal authenticated retry path.
          this.auth.invalidateReadiness();
          this.appliedKey = "";
          this.flush();
          return;
        }
        if (this.rearmTimer !== timer) return;
        this.rearmTimer = undefined;
        this.syncSession();
      }, REARM_INTERVAL_MS);
      this.rearmTimer = timer;
    }
    const value = routed && this.incognitoOpen ? this.incognito : null;
    const key = value ? JSON.stringify(value) : "";
    if (!this.desired || !this.incognitoOpen) this.setIncognitoIssue(null);
    if (key === this.incognitoKey) return;
    this.incognitoKey = key;
    const done = (): void => {
      // Check the effective setting even when Chrome rejected our write.
      void chrome.runtime.lastError;
      if (this.incognitoKey === key) this.checkIncognito();
    };
    if (value) chrome.proxy.settings.set({ value, scope: "incognito_session_only" }, done);
    else chrome.proxy.settings.clear({ scope: "incognito_session_only" }, done);
  }

  // Reads back who routes private windows; the write alone does not say.
  private checkIncognito(): void {
    const read = ++this.incognitoRead;
    const key = this.incognitoKey;
    if (!this.desired || !this.incognitoOpen || key === INCOGNITO_UNKNOWN) return;
    // While blocked or authenticating, private windows should inherit the
    // regular PAC. Clearing our override leaves other extensions' settings intact.
    const expected = key ? this.incognito : this.installed;
    chrome.proxy.settings.get({ incognito: true }, (effective) => {
      const error = chrome.runtime.lastError;
      if (read !== this.incognitoRead || key !== this.incognitoKey || !this.desired || !this.incognitoOpen) return;
      if (error) {
        this.setIncognitoIssue(INCOGNITO_UNVERIFIED);
      } else if (effective.levelOfControl === "controlled_by_other_extensions" || effective.levelOfControl === "not_controllable") {
        this.setIncognitoIssue(INCOGNITO_CONFLICT);
      } else if (expected && (effective.levelOfControl !== "controlled_by_this_extension" || !sameProxyConfig(effective.value, expected))) {
        this.setIncognitoIssue(INCOGNITO_UNVERIFIED);
      } else {
        this.setIncognitoIssue(null);
      }
    });
  }

  private setIncognitoIssue(issue: RoutingHealth | null): void {
    if (issue === this.incognitoIssue) return;
    this.incognitoIssue = issue;
    this.publishHealth();
  }

  private flush(): void {
    this.syncSession();
    if (!this.desiredKey || this.inFlight || this.errorKey === this.desiredKey)
      return;
    if (this.appliedKey === this.desiredKey) {
      this.report(this.desiredHealth);
      return;
    }
    this.inFlight = true;
    const key = this.desiredKey;
    const sessionEpoch = this.sessionEpoch;
    const superseded = () => key !== this.desiredKey || sessionEpoch !== this.sessionEpoch || this.errorKey === key;
    const port = this.activePort;
    const active = this.desiredHealth.status === "active";
    const warming = active && !this.auth.isReadyFor(port);
    this.authRoutingPending = active;
    // During authentication only our reserved probe destination reaches the
    // helper. All other protected routes retain their fail-closed behavior.
    const value = warming ? this.authPending : this.desired;
    const fail = (message: string, status: RoutingHealth["status"] = "unavailable"): void => {
      this.appliedKey = "";
      // Keep reentrant state notifications from immediately retrying a rejection.
      this.report({ status, message });
      this.inFlight = false;
      if (key !== this.desiredKey) this.flush();
    };
    chrome.proxy.settings.get({ incognito: false }, (current) => {
      if (superseded()) {
        this.inFlight = false;
        this.flush();
        return;
      }
      if (chrome.runtime.lastError) {
        fail("Could not check browser routing.");
        return;
      }
      if (
        value &&
        (current.levelOfControl === "not_controllable" ||
          current.levelOfControl === "controlled_by_other_extensions")
      ) {
        fail(
          "Browser routing is controlled by another extension or a browser policy.",
          "conflicted",
        );
        return;
      }
      const write = (config: chrome.proxy.ProxyConfig | null, afterRollback?: () => void): void => {
        this.appliedKey = "";
        this.installed = config;
        const callback = () => done(config, afterRollback);
        if (config) chrome.proxy.settings.set({ value: config, scope: "regular" }, callback);
        else chrome.proxy.settings.clear({ scope: "regular" }, callback);
      };
      const done = (config: chrome.proxy.ProxyConfig | null, afterRollback?: () => void): void => {
        if (chrome.runtime.lastError) {
          fail("The browser rejected the routing settings.");
          return;
        }
        const verify = (): void => {
          const epoch = this.changeEpoch;
          chrome.proxy.settings.get({ incognito: false }, (effective) => {
            if (
              superseded() ||
              (!warming && this.desiredHealth.status === "active" && !this.auth.isReadyFor(port))
            ) {
              this.inFlight = false;
              this.flush();
              return;
            }
            if (epoch !== this.changeEpoch) {
              verify();
              return;
            }
            if (chrome.runtime.lastError) {
              fail("Could not verify browser routing.");
              return;
            }
            if (
              config &&
              (effective.levelOfControl !== "controlled_by_this_extension" ||
                !sameProxyConfig(effective.value, config))
            ) {
              fail(
                "Browser routing is controlled by another extension or a browser policy.",
                "conflicted",
              );
              return;
            }
            this.checkIncognito();
            if (afterRollback) {
              afterRollback();
              return;
            }
            const installed = (): void => {
              this.authRoutingPending = false;
              this.resetProbeRetry();
              this.appliedKey = key;
              this.syncSession();
              if (key === this.desiredKey) this.report(this.desiredHealth);
              this.inFlight = false;
              if (key !== this.desiredKey) this.flush();
            };
            if (active) {
              this.report({ status: "blocked", message: "Preparing helper authentication — protected browsing is blocked." });
              // A regular PAC starts blocked on every load. A successful arm
              // confirms that Chrome processed this session's activation request.
              void this.auth.probe(port, warming ? "prepare" : "arm", this.sessionToken).then(() => {
                if (warming || superseded() || epoch !== this.changeEpoch) {
                  this.inFlight = false;
                  this.flush();
                  return;
                }
                installed();
              }, (error: unknown) => {
                if (superseded() || epoch !== this.changeEpoch) {
                  this.inFlight = false;
                  this.flush();
                  return;
                }
                const probeFailed = (): void => {
                  this.errorKey = key;
                  if (error instanceof TypeError || (error instanceof DOMException && error.name === "AbortError")) {
                    this.scheduleProbeRetry();
                    fail("The proxy is unavailable — protected browsing is blocked.", "blocked");
                    return;
                  }
                  fail("Helper authentication failed — protected browsing is blocked.");
                };
                if (!warming && this.authPending) write(this.authPending, probeFailed);
                else probeFailed();
              });
              return;
            }
            installed();
          });
        };
        verify();
      };
      write(value);
    });
  }

  private generatePACScript(
    port: number,
    magicDNSSuffix: string | null | undefined,
    exitNodeActive: boolean,
    subnets: string[],
    splitMode: "bypass" | "only",
    splitDomains: string[],
    shortNames: string[],
    dnsRoutes: string[],
    probePort?: number,
    armToken?: string,
  ): string {
    const helper = `PROXY 127.0.0.1:${port}`;
    const proxy = port === BLOCKED_PROXY_PORT
      ? `"${BLOCKED_PROXY}"`
      : armToken
        ? `tailchromeArmed ? "${helper}" : "${BLOCKED_PROXY}"`
        : `"${helper}"`;
    const ipv6Subnets = subnets.map(parseIPv6CIDR)
      .filter((subnet): subnet is IPv6Subnet => subnet !== null);

    const subnetChecks = subnets
      .map((cidr) => {
        const parsed = parseCIDR(cidr, "string");
        if (!parsed) return null;
        return `    if (isIPv4 && isInNet(host, "${parsed.network}", "${parsed.mask}")) return proxy;`;
      })
      .filter((line): line is string => line !== null)
      .join("\n");

    const safeDNSSuffix = sanitizeMagicDNSSuffix(magicDNSSuffix).toLowerCase();
    const dnsChecks = [
      ...sanitizeDNSRoutes(shortNames).filter((name) => !name.includes("."))
        .map((name) => `host === "${name}"`),
      ...sanitizeDNSRoutes(dnsRoutes)
        .map((domain) => `(host === "${domain}" || dnsDomainIs(host, ".${domain}"))`),
    ].join(" || ");

    const domainChecks =
      splitDomains
        .map((d) => `(host === "${d}" || dnsDomainIs(host, ".${d}"))`)
        .join(" || ") || "false";

    let catchAll: string;
    if (!exitNodeActive) {
      catchAll = '  return "DIRECT";';
    } else if (splitMode === "only") {
      // Only mode: empty list means nothing should leave through the exit node.
      catchAll = `  if (${domainChecks}) return proxy;\n  return "DIRECT";`;
    } else if (splitDomains.length > 0) {
      catchAll = `  if (${domainChecks}) return "DIRECT";\n  return proxy;`;
    } else {
      catchAll = "  return proxy;";
    }

    const arming = armToken ? "var tailchromeArmed = false;\n" : "";
    const probe = armToken
      ? `  if (url === "${proxyProbeURL("arm", armToken)}") { tailchromeArmed = true; return "${helper}"; }`
      : probePort
        ? `  if (url === "${proxyProbeURL("prepare", this.sessionToken)}") return "PROXY 127.0.0.1:${probePort}";`
        : "";

    return `${arming}${ipv6Subnets.length ? ipv6SubnetPACSource(ipv6Subnets) + "\n" : ""}function FindProxyForURL(url, host) {
${probe}
  if (host === "${PROXY_AUTH_PROBE_HOST}") return "${BLOCKED_PROXY}";
  host = host.toLowerCase().replace(/\\.$/, "");
  if (host.charAt(0) === "[" && host.charAt(host.length - 1) === "]") host = host.slice(1, -1);
  var proxy = ${proxy};
  var isIPv4 = /^\\d{1,3}(?:\\.\\d{1,3}){3}$/.test(host);

  if (host === "${TAILSCALE_SERVICE_IP}") return proxy;
${safeDNSSuffix ? `  if (dnsDomainIs(host, ".${safeDNSSuffix}") || host === "${safeDNSSuffix}") return proxy;` : "  // No MagicDNS suffix configured"}
${dnsChecks ? `  if (${dnsChecks}) return proxy;` : "  // No additional DNS routes"}
  if (host.toLowerCase().indexOf("${TAILSCALE_IPV6_PREFIX}") === 0) return proxy;
  if (isIPv4 && isInNet(host, "100.64.0.0", "255.192.0.0")) return proxy;

${subnetChecks || "  // No subnet routes"}
${ipv6Subnets.length ? "  if (tailchromeIPv6.matches(host, tailchromeIPv6Subnets)) return proxy;" : ""}

${catchAll}
}`;
  }
}

function sanitizeSplitDomains(config: DomainSplitConfig): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of config.domains) {
    const cleaned = sanitizeDomain(raw);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function sameProxyConfig(
  actual: chrome.proxy.ProxyConfig,
  expected: chrome.proxy.ProxyConfig,
): boolean {
  return (
    actual.mode === expected.mode &&
    actual.pacScript?.data === expected.pacScript?.data &&
    (actual.pacScript?.mandatory === true) ===
      (expected.pacScript?.mandatory === true)
  );
}
