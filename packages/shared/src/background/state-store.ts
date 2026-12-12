import type { TailscaleState, StatusUpdate, PeerInfo } from "../types";
import { sanitizeDNSRoutes } from "./proxy-utils";
import { sanitizeDiagnosticMessage } from "../helper-diagnostics";

export type StateListener = (state: TailscaleState) => void;

// Compatible older helpers forward this informational build-channel notice as
// plain text. Match only the known notice so operational warnings stay visible.
const UNSTABLE_BUILD_NOTICE =
  "This is an unstable version of Tailscale meant for testing and development purposes. Please report any issues to Tailscale.";

const DEFAULT_STATE: TailscaleState = {
  stateVersion: 0,
  hostConnected: false,
  initialized: false,
  proxyPort: null,
  proxyEnabled: false,
  backendState: "NoState",
  tailnet: null,
  selfNode: null,
  peers: [],
  exitNode: null,
  magicDNSSuffix: null,
  splitDNSDomains: [],
  dnsRoutes: [],
  browseToURL: null,
  prefs: null,
  health: [],
  pendingExitNodeID: null,
  currentProfile: null,
  profiles: [],
  exitNodeSuggestion: null,
  domainSplit: { mode: "bypass", domains: [] },
  error: null,
  hostVersion: null,
  helperFailure: null,
  helperDiagnostic: null,
  helperVersionNotice: null,
  repairRegistrationAvailable: false,
  supportsNetcheck: false,
  supportsPingPeer: false,
  supportsLogin: false,
  supportsCustomControlURL: false,
  supportsAuthKeyLogin: false,
  reconnecting: false,
  autoConnectOnStart: false,
};

export class StateStore {
  private state: TailscaleState;
  private listeners: Set<StateListener> = new Set();

  constructor() {
    this.state = { ...DEFAULT_STATE };
  }

  getState(): TailscaleState {
    return this.state;
  }

  update(partial: Partial<TailscaleState>): void {
    const changed = (Object.keys(partial) as Array<keyof TailscaleState>).some(
      (key) => !Object.is(this.state[key], partial[key]),
    );
    if (!changed) return;
    this.state = { ...this.state, ...partial, stateVersion: this.state.stateVersion + 1 };
    this.notifyListeners();
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  applyStatusUpdate(status: StatusUpdate): void {
    const confirmedExitNodeID =
      status.exitNode?.id ?? status.prefs?.exitNodeID ?? null;
    const pendingExitNodeID = nextPendingExitNodeID(
      this.state.pendingExitNodeID,
      confirmedExitNodeID,
    );

    const peers = status.peers ?? [];
    const health = (status.health ?? []).filter(
      (warning) => warning !== UNSTABLE_BUILD_NOTICE,
    );
    if (status.peersTruncated) {
      health.push(
        `Showing ${peers.length} of ${status.totalPeers ?? peers.length} devices because the tailnet status exceeded the browser message limit.`,
      );
    }

    this.update({
      backendState: status.backendState,
      tailnet: status.tailnet,
      selfNode: status.selfNode
        ? { ...status.selfNode, tailscaleIPs: status.selfNode.tailscaleIPs ?? [] }
        : null,
      peers: peers
        .map((p: PeerInfo) => ({
          ...p,
          tailscaleIPs: p.tailscaleIPs ?? [],
          subnets: p.subnets ?? [],
          tags: p.tags ?? [],
        }))
        .sort(comparePeers),
      exitNode: status.exitNode ?? null,
      magicDNSSuffix: status.magicDNSSuffix,
      splitDNSDomains: status.splitDNSDomains ?? [],
      dnsRoutes: status.dnsRoutes === undefined
        ? status.splitDNSDomains?.length
          ? sanitizeDNSRoutes(status.splitDNSDomains)
          : this.state.dnsRoutes
        : sanitizeDNSRoutes(status.dnsRoutes),
      browseToURL: status.browseToURL || status.authURL || null,
      prefs: status.prefs,
      health,
      error: status.error ? "Tailscale reported a problem." : null,
      ...(status.error
        ? {
            helperDiagnostic: {
              diagnosticCode: "helper-status-error",
              diagnosticMessage: sanitizeDiagnosticMessage(status.error),
            },
          }
        : {}),
      pendingExitNodeID,
    });
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) {
      try {
        listener(this.state);
      } catch (err) {
        console.error("[StateStore] Listener threw:", err);
      }
    }
  }
}

/** The machine name a peer is listed under: its first MagicDNS label. */
function peerSortName(peer: PeerInfo): string {
  const label = (peer.dnsName ?? "").split(".")[0]!.trim();
  return (label || peer.hostname || "").toLowerCase();
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Orders peers by machine name. Helpers that predate sorted status replies
 * list peers in a different random order on every update, which reshuffled
 * the device list each time; current helpers already send this order.
 */
function comparePeers(a: PeerInfo, b: PeerInfo): number {
  return (
    compareText(peerSortName(a), peerSortName(b)) ||
    compareText(a.dnsName ?? "", b.dnsName ?? "") ||
    compareText(a.id, b.id)
  );
}

function nextPendingExitNodeID(
  pendingExitNodeID: string | null,
  confirmedExitNodeID: string | null,
): string | null {
  if (pendingExitNodeID === null) return null;
  if ((pendingExitNodeID || null) === (confirmedExitNodeID || null)) {
    return null;
  }

  return pendingExitNodeID;
}
