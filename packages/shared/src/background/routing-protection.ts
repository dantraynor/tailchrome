import type { PeerRoutes, RoutingPolicy, StatusUpdate, TailscaleState } from "../types";
import { normalizeDomainSplit } from "./domain-split";
import {
  collectSubnetCIDRs,
  collectShortNames,
  isSupportedSubnetCIDR,
  parseCIDR,
  sanitizeDNSName,
  sanitizeDNSRoutes,
  sanitizeMagicDNSSuffix,
  sanitizeSplitDNSDomains,
  shouldProxyState,
} from "./proxy-utils";

export const ROUTING_STORAGE_KEY = "routingProtectionV1";
// Use a closed loopback endpoint, never a previous helper's reusable port.
// Unprivileged processes can listen here on macOS and Windows, so browsers
// must reach it as a TLS proxy: a listener without a trusted certificate for
// 127.0.0.1 is then sent the handshake and nothing else.
export const BLOCKED_PROXY_PORT = 1;

type Snapshot = Omit<RoutingPolicy, "mode" | "proxyPort"> & { scope: string };
interface SavedRouting {
  active: Snapshot | null;
  profiles: Snapshot[];
  released?: boolean;
  transitioning?: boolean;
  transitionScope?: string | null;
  pendingExit?: string | null;
  pendingDisconnect?: boolean;
  pendingLogin?: boolean;
}

function strings(value: unknown, valid: (s: string) => boolean): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value.filter((s): s is string => typeof s === "string" && valid(s)),
        ),
      ]
    : [];
}
function snapshot(value: unknown): Snapshot | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.scope !== "string" || raw.scope.length > 4096) return null;
  if (
    raw.selectedExitNodeID !== null &&
    (typeof raw.selectedExitNodeID !== "string" ||
      raw.selectedExitNodeID.length > 256)
  )
    return null;
  const subnetCIDRs = strings(
    raw.subnetCIDRs,
    // Older versions protected IPv4 routes the helper rejects. Retain those
    // outage boundaries; browser managers exclude them from active routing.
    (s) => s.includes(":")
      ? isSupportedSubnetCIDR(s)
      : /\/\d{1,2}$/.test(s) && parseCIDR(s) !== null,
  );
  const shortNames = strings(raw.shortNames, (s) =>
    !s.includes(".") && sanitizeDNSName(s) === s,
  );
  const dnsRoutes = strings(
    raw.dnsRoutes,
    (s) => sanitizeDNSName(s) === s,
  );
  for (const [key, clean] of [
    ["subnetCIDRs", subnetCIDRs],
    ["shortNames", shortNames],
    ["dnsRoutes", dnsRoutes],
  ] as const) {
    if (
      !Array.isArray(raw[key]) ||
      // Peer routing lists can span multiple native messages in a large tailnet.
      (key === "dnsRoutes" && raw[key].length > 8192) ||
      clean.length !== new Set(raw[key] as unknown[]).size
    )
      return null;
  }
  if (
    typeof raw.magicDNSSuffix !== "string" ||
    sanitizeMagicDNSSuffix(raw.magicDNSSuffix) !== raw.magicDNSSuffix
  )
    return null;
  if (!raw.domainSplit || typeof raw.domainSplit !== "object" || Array.isArray(raw.domainSplit)) {
    return null;
  }
  const rawSplit = raw.domainSplit as Record<string, unknown>;
  const split = normalizeDomainSplit(rawSplit);
  // Browser storage can reorder object keys. Validate the actual constraints
  // without treating a different property order as corrupted routing state.
  if (
    Object.keys(rawSplit).length !== 2 ||
    rawSplit.mode !== split.mode ||
    !Array.isArray(rawSplit.domains) ||
    rawSplit.domains.length !== split.domains.length ||
    rawSplit.domains.some((domain, index) => domain !== split.domains[index])
  ) return null;
  return {
    scope: raw.scope,
    selectedExitNodeID: raw.selectedExitNodeID as string | null,
    magicDNSSuffix: sanitizeMagicDNSSuffix(
      typeof raw.magicDNSSuffix === "string" ? raw.magicDNSSuffix : "",
    ),
    subnetCIDRs,
    shortNames,
    dnsRoutes,
    domainSplit: split,
  };
}
function emptyPolicy(): RoutingPolicy {
  return {
    mode: "direct",
    proxyPort: null,
    selectedExitNodeID: null,
    magicDNSSuffix: "",
    subnetCIDRs: [],
    shortNames: [],
    dnsRoutes: [],
    domainSplit: { mode: "bypass", domains: [] },
  };
}
export function policyFromState(state: TailscaleState, peerRoutes?: PeerRoutes): RoutingPolicy {
  if (state.routingPolicy) return state.routingPolicy;
  const selectedExitNodeID =
    state.pendingExitNodeID ||
    state.prefs?.exitNodeID ||
    state.exitNode?.id ||
    null;
  return {
    ...emptyPolicy(),
    mode: shouldProxyState(state)
      ? selectedExitNodeID &&
        (!state.exitNode?.online || state.exitNode.id !== selectedExitNodeID)
        ? "blocked"
        : "active"
      : "direct",
    proxyPort: state.proxyPort,
    selectedExitNodeID,
    magicDNSSuffix: sanitizeMagicDNSSuffix(state.magicDNSSuffix),
    subnetCIDRs: (peerRoutes?.subnetCIDRs ?? collectSubnetCIDRs(state.peers ?? [])).filter(
      isSupportedSubnetCIDR,
    ),
    shortNames: peerRoutes && sanitizeDNSName(state.magicDNSSuffix)
      ? sanitizeDNSRoutes(peerRoutes.shortNames).filter(name => !name.includes("."))
      : collectShortNames(state),
    dnsRoutes: sanitizeDNSRoutes(
      state.dnsRoutes ?? sanitizeSplitDNSDomains(state.splitDNSDomains),
    ),
    domainSplit: normalizeDomainSplit(state.domainSplit),
  };
}

export class RoutingProtection {
  private active: Snapshot | null = null;
  private profiles = new Map<string, Snapshot>();
  private ready = false;
  private uncertain = false;
  private released = false;
  private transitioning = false;
  private transitionScope: string | null = null;
  private pendingExit: string | null = null;
  private pendingDisconnect = false;
  private pendingLogin = false;
  private writeChain = Promise.resolve();
  private savedKey = "";
  private revision = 0;

  async restore(): Promise<void> {
    const revision = this.revision;
    try {
      const result = await chrome.storage.local.get(ROUTING_STORAGE_KEY);
      if (revision !== this.revision) {
        this.ready = true;
        return;
      }
      const saved = result[ROUTING_STORAGE_KEY] as SavedRouting | undefined;
      if (saved) {
        this.released = saved.released === true;
        this.pendingLogin = this.released && saved.pendingLogin === true;
        this.transitioning = saved.transitioning === true;
        this.active = snapshot(saved.active);
        // Older snapshots only tracked the last protected account. Retain
        // that conservative transition boundary when no live source was saved.
        this.transitionScope = saved.transitionScope === null ||
          (typeof saved.transitionScope === "string" && saved.transitionScope.length <= 4096)
          ? saved.transitionScope
          : this.active?.scope ?? null;
        if (this.active) {
          this.pendingExit =
            typeof saved.pendingExit === "string" &&
            saved.pendingExit.length <= 256
              ? saved.pendingExit
              : null;
          this.pendingDisconnect = saved.pendingDisconnect === true;
        }
        this.uncertain = saved.active !== null && !this.active;
        if (Array.isArray(saved.profiles)) {
          for (const raw of saved.profiles.slice(-32)) {
            const value = snapshot(raw);
            if (value) this.profiles.set(value.scope, value);
          }
        }
      }
    } catch {
      if (revision === this.revision) this.uncertain = true;
    }
    this.ready = true;
  }

  selectExitNode(id: string): void {
    this.revision += 1;
    this.pendingExit = id;
    this.released = false;
    if (id && this.active) {
      this.active = { ...this.active, selectedExitNodeID: id };
    }
    this.save();
  }
  requestDisconnect(): void {
    this.pendingDisconnect = true;
    this.save();
  }
  reconnect(): void {
    if (!this.pendingLogin) this.released = false;
  }
  startLogin(): void {
    this.releaseRouting(true);
  }
  isLoginPending(): boolean {
    return this.pendingLogin;
  }
  switchProfile(state: TailscaleState): void {
    this.released = false;
    this.pendingLogin = false;
    this.pendingExit = null;
    this.pendingDisconnect = false;
    this.transitioning = true;
    // An empty new profile has no protected snapshot of its own. A later
    // switch back must compare against that live profile, not the saved account
    // whose routes remain protected while switching. Incomplete status cannot
    // establish an empty profile and keeps the last protected boundary.
    this.transitionScope = state.selfNode?.id && state.prefs
      ? JSON.stringify([state.prefs.controlURL || "", state.selfNode.id])
      : state.backendState === "NeedsLogin" && !state.selfNode?.id &&
          state.hostConnected && state.initialized
        ? null
        : this.active?.scope ?? null;
    this.save();
  }
  release(): void {
    this.releaseRouting(false);
  }
  private releaseRouting(pendingLogin: boolean): void {
    this.revision += 1;
    this.transitioning = false;
    this.transitionScope = null;
    this.uncertain = false;
    this.pendingExit = null;
    this.pendingDisconnect = false;
    this.pendingLogin = pendingLogin;
    this.released = true;
    this.save();
  }

  confirmStatus(status: StatusUpdate, state: TailscaleState): void {
    if (
      this.pendingLogin &&
      status.backendState === "Running" &&
      status.selfNode?.id &&
      status.prefs
    ) {
      this.pendingLogin = false;
      this.released = false;
    }
    const incomingScope =
      status.selfNode?.id && status.prefs
        ? JSON.stringify([status.prefs.controlURL || "", status.selfNode.id])
        : null;
    if (incomingScope && incomingScope !== this.transitionScope) {
      this.transitioning = false;
      this.transitionScope = null;
    }
    if (
      incomingScope &&
      (!this.active || incomingScope !== this.active.scope)
    ) {
      this.pendingExit = null;
      this.pendingDisconnect = false;
    }
    if (
      this.pendingDisconnect &&
      (status.backendState === "Stopped" || status.backendState === "NeedsLogin")
    ) {
      this.release();
      return;
    }
    if (this.released || !status.selfNode?.id || !status.prefs) return;
    const scope = JSON.stringify([
      status.prefs.controlURL || "",
      status.selfNode.id,
    ]);
    const prior =
      this.active?.scope === scope ? this.active : this.profiles.get(scope);
    const confirmed = status.prefs.exitNodeID || status.exitNode?.id || null;
    let selected =
      this.pendingExit || confirmed || prior?.selectedExitNodeID || null;
    if (this.pendingExit === "" && !confirmed) selected = null;
    if (this.pendingExit !== null && (this.pendingExit || null) === confirmed)
      this.pendingExit = null;
    if (!prior && !selected && status.backendState !== "Running") return;
    const policy = policyFromState({
      ...state,
      ...status,
      routingPolicy: undefined,
      pendingExitNodeID: null,
    }, status.peerRoutes);
    this.active = {
      scope,
      selectedExitNodeID: selected,
      magicDNSSuffix: policy.magicDNSSuffix || prior?.magicDNSSuffix || "",
      subnetCIDRs: [
        ...new Set([...(prior?.subnetCIDRs ?? []), ...policy.subnetCIDRs]),
      ],
      shortNames:
        Array.isArray(status.peers) &&
        (!status.peersTruncated || status.peerRoutes !== undefined) &&
        sanitizeDNSName(status.magicDNSSuffix)
          ? policy.shortNames
          : [...new Set([...(prior?.shortNames ?? []), ...policy.shortNames])],
      // Legacy empty lists can precede the netmap; only dnsRoutes can
      // authoritatively remove protected domains.
      dnsRoutes: status.dnsRoutes !== undefined
        ? sanitizeDNSRoutes(status.dnsRoutes)
        : status.splitDNSDomains?.length
          ? sanitizeDNSRoutes(status.splitDNSDomains)
          : prior?.dnsRoutes ?? [],
      domainSplit: policy.domainSplit,
    };
    this.save();
  }

  decorate(state: TailscaleState): TailscaleState {
    let policy: RoutingPolicy;
    if (!this.ready || this.uncertain || this.transitioning) {
      policy = { ...emptyPolicy(), mode: "blocked", blockAll: true };
    } else if (this.released) {
      policy = emptyPolicy();
    } else if (this.active) {
      const domainSplit = normalizeDomainSplit(state.domainSplit);
      if (
        JSON.stringify(domainSplit) !== JSON.stringify(this.active.domainSplit)
      ) {
        this.active = { ...this.active, domainSplit };
        this.save();
      }
      const scope =
        state.selfNode?.id && state.prefs
          ? JSON.stringify([state.prefs.controlURL || "", state.selfNode.id])
          : null;
      const selected = this.active.selectedExitNodeID;
      const live =
        shouldProxyState(state) &&
        scope === this.active.scope &&
        (!selected ||
          (state.exitNode?.id === selected && state.exitNode.online));
      policy = {
        ...this.active,
        domainSplit: normalizeDomainSplit(state.domainSplit),
        mode: live ? "active" : "blocked",
        proxyPort: live ? state.proxyPort : null,
      };
    } else if (
      state.backendState === "Running" &&
      (!state.selfNode?.id || !state.prefs)
    ) {
      // The first IPN update can precede the account's preferences. Its exit
      // choice is unknown until both arrive, including after an upgrade.
      policy = { ...emptyPolicy(), mode: "blocked", blockAll: true };
    } else if (!shouldProxyState(state)) {
      policy = emptyPolicy();
    } else {
      // Walks every peer, so derive it only when nothing above applies.
      policy = policyFromState(state);
    }
    return {
      ...state,
      routingPolicy: policy,
      selectedExitNodeID: policy.selectedExitNodeID,
    };
  }

  private save(): void {
    if (this.active) this.profiles.set(this.active.scope, this.active);
    const value: SavedRouting = {
      active: this.active,
      released: this.released,
      transitioning: this.transitioning,
      transitionScope: this.transitionScope,
      pendingExit: this.pendingExit,
      pendingDisconnect: this.pendingDisconnect,
      pendingLogin: this.pendingLogin,
      profiles: [...this.profiles.values()].slice(-32),
    };
    const key = JSON.stringify(value);
    if (key === this.savedKey) return;
    this.savedKey = key;
    this.writeChain = this.writeChain
      .then(() => chrome.storage.local.set({ [ROUTING_STORAGE_KEY]: value }))
      .catch(() => {
        this.savedKey = "";
      });
  }
}
