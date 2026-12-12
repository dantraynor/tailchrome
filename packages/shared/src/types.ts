// Backend states from IPN
export type BackendState =
  | "NoState"
  | "NeedsMachineAuth"
  | "NeedsLogin"
  | "InUseOtherUser"
  | "Stopped"
  | "Starting"
  | "Running";

// === Native Messaging Protocol ===

export type NativeRequest =
  | { cmd: "init"; initID: string; wantRunning?: boolean; acceptPeerRoutePages?: boolean }
  | { cmd: "login" }
  | { cmd: "login-auth-key"; authKey: string }
  | { cmd: "up" }
  | { cmd: "down" }
  | { cmd: "get-status" }
  | { cmd: "ping" }
  | { cmd: "set-exit-node"; nodeID: string }
  | { cmd: "set-prefs"; prefs: Partial<TailscalePrefs> }
  | { cmd: "list-profiles" }
  | { cmd: "switch-profile"; profileID: string }
  | { cmd: "new-profile" }
  | { cmd: "delete-profile"; profileID: string }
  | {
      cmd: "send-file";
      nodeID: string;
      fileName: string;
      fileData: string;
      fileSize: number;
      transferID?: string;
      chunkIndex?: number;
      chunkCount?: number;
    }
  | { cmd: "suggest-exit-node" }
  | { cmd: "logout" }
  | { cmd: "ping-peer"; nodeID: string }
  | { cmd: "netcheck" };

export interface NativeReply {
  procRunning?: {
    port: number;
    pid: number;
    version?: string;
    error?: string;
    /** When true, the native host handles the `netcheck` command (omitted on older helpers). */
    supportsNetcheck?: boolean;
    /** When true, the native host handles `ping-peer` (omitted on older helpers). */
    supportsPingPeer?: boolean;
    /** When true, the native host handles the `login` command (omitted on older helpers). */
    supportsLogin?: boolean;
    /** When true, the native host accepts a `controlURL` field in `set-prefs` (omitted on older helpers). */
    supportsCustomControlURL?: boolean;
    /** When true, the native host handles the `login-auth-key` command (omitted on older helpers). */
    supportsAuthKeyLogin?: boolean;
    proxyAuth?: { version: 1; username: string; password: string };
  };
  init?: { error?: string };
  pong?: Record<string, never>;
  status?: StatusUpdate;
  peerRoutePage?: PeerRoutes & { index: number };
  profiles?: ProfilesResult;
  exitNodeSuggestion?: ExitNodeSuggestion;
  fileSendProgress?: FileSendProgress;
  diagnostic?: { title: string; body: string };
  error?: { cmd: string; message: string };
}

// === Status from native host ===

export type PeerRoutes = Pick<RoutingPolicy, "shortNames" | "subnetCIDRs">;

export interface StatusUpdate {
  backendState: BackendState;
  running: boolean;
  tailnet: string | null;
  magicDNSSuffix: string;
  /** Legacy restricted domains; prefer dnsRoutes when supplied. */
  splitDNSDomains?: string[];
  /** Restricted DNS suffixes; omitted until available or by older helpers. */
  dnsRoutes?: string[];
  selfNode: SelfNode | null;
  needsLogin: boolean;
  browseToURL: string;
  authURL?: string;
  exitNode: ExitNodeInfo | null;
  peers: PeerInfo[];
  /** True when the native-message size limit required omitting some peers. */
  peersTruncated?: boolean;
  /** Number of routing pages immediately preceding this truncated status on the port. */
  peerRoutePages?: number;
  /** Complete peer routing data assembled by the native connection. */
  peerRoutes?: PeerRoutes;
  /** Full peer count before truncation. */
  totalPeers?: number;
  prefs: TailscalePrefs | null;
  health: string[];
  error: string | null;
}

export interface SelfNode {
  id: string;
  hostname: string;
  dnsName: string;
  tailscaleIPs: string[];
  os: string;
  online: boolean;
  keyExpiry: string | null;
}

export interface PeerInfo {
  id: string;
  hostname: string;
  dnsName: string;
  tailscaleIPs: string[];
  os: string;
  online: boolean;
  active: boolean;
  exitNode: boolean;
  exitNodeOption: boolean;
  isSubnetRouter: boolean;
  subnets: string[];
  tags: string[];
  rxBytes: number;
  txBytes: number;
  lastSeen: string | null;
  lastHandshake: string | null;
  /** Present for self and peers when the control plane reports key expiry. */
  keyExpiry?: string | null;
  location: PeerLocation | null;
  taildropTarget: boolean;
  sshHost: boolean;
  userId: number;
  userName: string;
  userLoginName: string;
  userProfilePicURL: string;
}

export interface PeerLocation {
  city?: string;
  cityCode?: string;
  country?: string;
  countryCode?: string;
  latitude?: number;
  longitude?: number;
  priority?: number;
}

export interface ExitNodeInfo {
  id: string;
  hostname: string;
  dnsName: string;
  location: PeerLocation | null;
  online: boolean;
}

export interface ExitNodeSuggestion {
  id: string;
  hostname: string;
  location: PeerLocation | null;
}

export interface TailscalePrefs {
  exitNodeID: string;
  exitNodeAllowLANAccess: boolean;
  corpDNS: boolean;
  shieldsUp: boolean;
  /** When omitted, treat as false (hosts before v0.1.7). */
  advertiseExitNode?: boolean;
  /** When omitted, treat as false (older hosts). */
  runSSH?: boolean;
  advertiseRoutes?: string[];
  /** Coordination/control plane URL. Empty string means use Tailscale's default. */
  controlURL?: string;
}

export interface ProfileInfo {
  id: string;
  name: string;
}

export type DomainSplitMode = "bypass" | "only";

export interface DomainSplitConfig {
  mode: DomainSplitMode;
  domains: string[];
}

export interface ProfilesResult {
  current: ProfileInfo;
  profiles: ProfileInfo[];
}

export interface SendFileRequest {
  targetNodeID: string;
  name: string;
  size: number;
  dataBase64: string;
}

export interface FileSendProgress {
  targetNodeID: string;
  name: string;
  percent: number;
  done: boolean;
  error: string | null;
}

// === Extension internal state ===

export type HelperFailureKind =
  | "helper-unavailable"
  | "helper-not-allowed"
  | "helper-start-failed"
  | "helper-stopped"
  | "helper-reported-error"
  | "helper-incompatible";

export interface HelperDiagnostic {
  diagnosticCode: string;
  diagnosticMessage: string | null;
}

export interface HelperFailure extends HelperDiagnostic {
  kind: HelperFailureKind;
}

export interface HelperVersionNotice {
  installedVersion: string;
  releaseVersion: string;
  relation: "older" | "newer" | "different";
}

export interface TailscaleState {
  routingPolicy?: RoutingPolicy;
  routingHealth?: RoutingHealth;
  webrtcHealth?: WebRTCHealth;
  /** False when the browser keeps the extension out of private (incognito) windows. */
  privateWindowAccess?: boolean;
  selectedExitNodeID?: string | null;
  /** Monotonically increasing counter, incremented on every state update. */
  stateVersion: number;
  hostConnected: boolean;
  initialized: boolean;
  proxyPort: number | null;
  proxyEnabled: boolean;

  backendState: BackendState;
  tailnet: string | null;
  selfNode: SelfNode | null;
  peers: PeerInfo[];
  exitNode: ExitNodeInfo | null;
  magicDNSSuffix: string | null;
  splitDNSDomains: string[];
  dnsRoutes?: string[];
  browseToURL: string | null;
  prefs: TailscalePrefs | null;
  health: string[];
  /** Exit node ID optimistically selected in the UI while the native host catches up. */
  pendingExitNodeID: string | null;

  currentProfile: ProfileInfo | null;
  profiles: ProfileInfo[];

  exitNodeSuggestion: ExitNodeSuggestion | null;

  domainSplit: DomainSplitConfig;

  error: string | null;
  hostVersion: string | null;
  helperFailure: HelperFailure | null;
  helperDiagnostic: HelperDiagnostic | null;
  helperVersionNotice: HelperVersionNotice | null;
  repairRegistrationAvailable: boolean;
  /** True when the connected native helper advertises `supportsNetcheck` in procRunning. */
  supportsNetcheck: boolean;
  /** True when the connected native helper advertises `supportsPingPeer` in procRunning. */
  supportsPingPeer: boolean;
  /** True when the connected native helper advertises the `login` command in procRunning. */
  supportsLogin: boolean;
  /** True when the connected native helper advertises `supportsCustomControlURL` in procRunning. */
  supportsCustomControlURL: boolean;
  /** True when the connected native helper advertises `supportsAuthKeyLogin` in procRunning. */
  supportsAuthKeyLogin: boolean;
  /** True when the native host disconnected and reconnection is being attempted. */
  reconnecting: boolean;
  /** Opt-in: send `up` automatically on extension startup when the node is Stopped/NoState. */
  autoConnectOnStart: boolean;
}

// Messages from background to popup
export type PopupMessage =
  | { type: "state"; state: TailscaleState }
  | {
      type: "toast";
      message: string;
      level: "info" | "error";
      persistent?: boolean;
      /** Auto-dismiss delay when not persistent (ms). */
      dismissMs?: number;
      /** Preserve newlines (e.g. diagnostics toast). */
      multiline?: boolean;
    };

type ScalarPrefKey = Exclude<keyof TailscalePrefs, "advertiseRoutes">;
type SetPrefMessage = {
  [K in ScalarPrefKey]-?: {
    type: "set-pref";
    key: K;
    value: Exclude<TailscalePrefs[K], undefined>;
  };
}[ScalarPrefKey];

// Messages from popup to background
export type BackgroundMessage =
  | { type: "release-routing" }
  | { type: "toggle" }
  | { type: "login" }
  | { type: "disconnect-and-login" }
  | { type: "login-auth-key"; authKey: string }
  | { type: "logout" }
  | {
      type: "retry-native-host";
      source: "package" | "fallback" | "manual";
    }
  | { type: "set-exit-node"; nodeID: string }
  | { type: "clear-exit-node" }
  | SetPrefMessage
  | { type: "set-advertise-routes"; routes: string[] }
  | { type: "ping-peer"; nodeID: string }
  | { type: "netcheck" }
  | { type: "switch-profile"; profileID: string }
  | { type: "new-profile" }
  | { type: "delete-profile"; profileID: string }
  | {
      type: "send-file";
      targetNodeID: string;
      name: string;
      size: number;
      dataBase64: string;
      transferID?: string;
      chunkIndex?: number;
      chunkCount?: number;
    }
  | { type: "suggest-exit-node" }
  | { type: "set-domain-split"; config: DomainSplitConfig }
  | { type: "open-admin" }
  | { type: "open-web-client" }
  | { type: "set-auto-connect-on-start"; value: boolean };

// === Proxy manager interface ===

export interface ProxySessionCredentials {
  port: number;
  username: string;
  password: string;
}

export interface ProxyManager {
  setProxySession?(session: ProxySessionCredentials | null): void;
  apply(state: TailscaleState): void;
  clear(): void;
  setRoutingHealthListener?(listener: (health: RoutingHealth) => void): void;
}

export interface RoutingHealth {
  status: "active" | "blocked" | "conflicted" | "unavailable" | "inactive";
  message: string;
}

/** Whether WebRTC is kept from sending UDP around the proxy while an exit node is selected. */
export interface WebRTCHealth {
  status:
    | "active"
    | "inactive"
    | "permission-required"
    | "private-windows-required"
    | "conflicted"
    | "unavailable";
  message: string;
}

export interface RoutingPolicy {
  blockAll?: boolean;
  mode: "active" | "blocked" | "direct";
  proxyPort: number | null;
  selectedExitNodeID: string | null;
  magicDNSSuffix: string;
  subnetCIDRs: string[];
  shortNames: string[];
  dnsRoutes: string[];
  domainSplit: DomainSplitConfig;
}
