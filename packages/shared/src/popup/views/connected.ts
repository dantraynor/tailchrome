import type { DomainSplitConfig, DomainSplitMode, TailscaleState } from "../../types";
import { ADMIN_URL, TAILCHROME_PROJECT_URL, isCustomControlURL } from "../../constants";
import {
  createCoordinationServerRow,
  updateCoordinationServerRow,
} from "../components/coordination-server-row";
import { renderHeader } from "../components/header";
import { renderPeerList, updatePeerList } from "../components/peer-list";
import { peersForDeviceList } from "../peer-filters";
import { renderHealthWarnings } from "../components/health-warnings";
import { createCopyButton, formatKeyExpiryLocal, formatLocationLabel, machineName } from "../utils";
import { sendMessage, enterSubView, leaveSubView, getLatestState, syncRoutingNotice } from "../popup";
import { createToggle } from "../components/toggle-switch";
import { renderExitNodes } from "./exit-nodes";
import { renderProfiles } from "./profiles";
import { iconChevronRight } from "../icons";
import { renderUiSurfaceRow } from "../components/ui-surface-row";
import { sanitizeDomain } from "../../background/proxy-utils";

type SubViewRenderer = (root: HTMLElement, state: TailscaleState, onBack: () => void) => void;

/** Persists the peer search query across state updates within the connected view. */
let peerSearchQuery = "";

/** UI-only: whether the advertise-subnets editor (textarea + save) is visible. */
let advertiseRoutesEditorOpen = false;

/** UI-only: whether the split-tunneling editor is visible. */
let splitTunnelingEditorOpen = false;

/** Ties the Split tunneling disclosure row to the editor it expands. */
const SPLIT_TUNNELING_EDITOR_ID = "split-tunneling-editor";

/** UI-only: whether the coordination-server URL editor is visible. */
let coordinationServerEditorOpen = false;

/** UI-only: Advanced section (Run as Exit Node, local node page; peer SSH when expanded). */
let advancedSectionOpen = false;

const PEER_SEARCH_THRESHOLD = 6;

/** Footer "Admin Console" link (shown only for the default Tailscale server). */
function createAdminLink(): HTMLAnchorElement {
  const adminLink = document.createElement("a");
  adminLink.className = "footer-link footer-link--admin";
  adminLink.textContent = "Admin Console";
  adminLink.href = "#";
  adminLink.addEventListener("click", (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: ADMIN_URL });
  });
  return adminLink;
}

function openSubView(root: HTMLElement, renderFn: SubViewRenderer): void {
  const currentState = getLatestState();
  if (!currentState) return;
  const onBack = () => { leaveSubView(); };
  enterSubView((newState) => {
    try {
      renderFn(root, newState, onBack);
    } catch (err) {
      console.error("[popup] Failed to update sub-view:", err);
    }
  });
  try {
    renderFn(root, currentState, onBack);
    syncRoutingNotice(root, currentState);
  } catch (err) {
    console.error("[popup] Failed to render sub-view:", err);
    leaveSubView();
  }
}

/** A running node alone does not confirm that the browser proxy is working. */
function updateRoutingStatus(statusBar: HTMLElement, state: TailscaleState): void {
  const health = state.routingHealth;
  let kind = "warning";
  let text = "Checking browser routing\u2026";
  if (health?.status === "conflicted") {
    text = "Browser proxy controlled elsewhere";
  } else if (health?.status === "unavailable") {
    text = "Browser routing unavailable";
  } else if (health?.status === "blocked") {
    kind = "blocked";
    text = state.selectedExitNodeID && !state.exitNode?.online
      ? "Exit node unavailable \u00b7 traffic blocked"
      : "Protected traffic blocked";
  } else if (!state.hostConnected || !state.initialized || state.helperFailure) {
    text = "Reconnecting to helper\u2026";
  } else if (state.routingPolicy?.mode === "blocked") {
    text = "Restoring browser routing\u2026";
  } else if (health?.status === "inactive" || state.routingPolicy?.mode === "direct") {
    kind = "inactive";
    text = "Browser routing off";
  } else if (health?.status === "active") {
    kind = "active";
    text = "Browser routing active";
  }

  statusBar.dataset.routing = kind;
  let status = statusBar.querySelector<HTMLElement>(".status-bar-routing");
  if (!status) {
    status = document.createElement("div");
    status.className = "status-bar-routing";
    status.setAttribute("role", "status");
    statusBar.firstElementChild?.insertAdjacentElement("afterend", status);
  }
  if (status.textContent !== text) status.textContent = text;
  status.title = health?.message || text;
}

/**
 * Renders the connected view: header, status bar, quick settings, peer list, footer.
 */
export function renderConnected(root: HTMLElement, state: TailscaleState): void {
  root.textContent = "";
  const view = document.createElement("div");
  view.className = "view";

  renderHeader(view, true);

  const statusBar = document.createElement("div");
  statusBar.className = "status-bar";

  // Tailnet name row
  const tailnetRow = document.createElement("div");
  tailnetRow.className = "status-bar-row";

  const dot = document.createElement("span");
  dot.className = "status-bar-dot";
  tailnetRow.appendChild(dot);

  const tailnetName = document.createElement("span");
  tailnetName.className = "status-bar-tailnet";
  tailnetName.textContent = state.tailnet || "My Tailnet";
  tailnetRow.appendChild(tailnetName);

  statusBar.appendChild(tailnetRow);
  updateRoutingStatus(statusBar, state);

  // Self IP + hostname row
  if (state.selfNode) {
    const ipRow = document.createElement("div");
    ipRow.className = "status-bar-row";

    const ipSpan = document.createElement("span");
    ipSpan.className = "status-bar-ip";
    const firstIP = state.selfNode.tailscaleIPs[0];
    ipSpan.textContent = firstIP ?? "";
    ipRow.appendChild(ipSpan);

    if (firstIP) {
      ipRow.appendChild(createCopyButton(firstIP));
    }

    statusBar.appendChild(ipRow);

    const hostnameRow = document.createElement("div");
    hostnameRow.className = "status-bar-row";
    const hostname = document.createElement("span");
    hostname.className = "status-bar-hostname";
    hostname.textContent = machineName(state.selfNode);
    hostnameRow.appendChild(hostname);
    statusBar.appendChild(hostnameRow);

    if (state.selfNode.keyExpiry) {
      const keyRow = document.createElement("div");
      keyRow.className = "status-bar-row status-bar-keyexpiry";
      keyRow.textContent = `Node key expires: ${formatKeyExpiryLocal(state.selfNode.keyExpiry)}`;
      statusBar.appendChild(keyRow);
    }
  }

  view.appendChild(statusBar);

  lastHealthKey = state.health.join("\0");
  if (state.health.length > 0) {
    renderHealthWarnings(view, state.health);
  }

  const settings = document.createElement("div");
  settings.className = "quick-settings";

  // Exit Node
  const exitRow = document.createElement("button");
  exitRow.type = "button";
  exitRow.className = "setting-row setting-row--clickable";

  const exitLabel = document.createElement("span");
  exitLabel.className = "setting-label";
  exitLabel.textContent = "Exit Node";
  exitRow.appendChild(exitLabel);

  const exitValue = document.createElement("span");
  exitValue.className = "setting-value";
  if (state.exitNode) {
    exitValue.textContent = formatLocationLabel(
      state.exitNode.location,
      machineName(state.exitNode),
      "countryCode",
    );
  } else {
    exitValue.textContent = state.selectedExitNodeID ? "Unavailable" : "None";
  }

  const chevron = document.createElement("span");
  chevron.className = "setting-value-chevron";
  const chevronIcon = document.createElement("span");
  chevronIcon.className = "icon";
  chevronIcon.appendChild(iconChevronRight());
  chevron.appendChild(chevronIcon);
  exitValue.appendChild(chevron);

  exitRow.appendChild(exitValue);
  exitRow.addEventListener("click", () => openSubView(root, renderExitNodes));
  settings.appendChild(exitRow);

  renderSplitTunnelingSection(settings, state);

  // Shields Up toggle
  const shieldsRow = document.createElement("div");
  shieldsRow.className = "setting-row";

  const shieldsLabel = document.createElement("span");
  shieldsLabel.className = "setting-label";
  shieldsLabel.textContent = "Shields Up";
  shieldsRow.appendChild(shieldsLabel);

  const shieldsUp = state.prefs?.shieldsUp ?? false;
  const shieldsToggle = createToggle(shieldsUp, (checked) => {
    sendMessage({ type: "set-pref", key: "shieldsUp", value: checked });
  }, "Shields Up");
  shieldsToggle.querySelector("input")?.classList.add("quick-settings-pref");
  shieldsRow.appendChild(shieldsToggle);
  settings.appendChild(shieldsRow);

  // MagicDNS toggle
  const dnsRow = document.createElement("div");
  dnsRow.className = "setting-row";

  const dnsLabel = document.createElement("span");
  dnsLabel.className = "setting-label";
  dnsLabel.textContent = "MagicDNS";
  dnsRow.appendChild(dnsLabel);

  const corpDNSEnabled = state.prefs?.corpDNS ?? true;
  const dnsToggle = createToggle(corpDNSEnabled, (checked) => {
    sendMessage({ type: "set-pref", key: "corpDNS", value: checked });
  }, "MagicDNS");
  dnsToggle.querySelector("input")?.classList.add("quick-settings-pref");
  dnsRow.appendChild(dnsToggle);
  settings.appendChild(dnsRow);

  // Auto-connect on start toggle
  const autoConnectRow = document.createElement("div");
  autoConnectRow.className = "setting-row";

  const autoConnectLabel = document.createElement("span");
  autoConnectLabel.className = "setting-label";
  autoConnectLabel.textContent = "Auto-connect on start";
  autoConnectRow.appendChild(autoConnectLabel);

  const autoConnectToggle = createToggle(state.autoConnectOnStart, (checked) => {
    sendMessage({ type: "set-auto-connect-on-start", value: checked });
  }, "Auto-connect on start");
  autoConnectToggle.querySelector("input")?.classList.add("quick-settings-pref");
  autoConnectRow.appendChild(autoConnectToggle);
  settings.appendChild(autoConnectRow);

  const advancedPanel = document.createElement("div");
  advancedPanel.className = "advanced-settings-panel";
  if (!advancedSectionOpen) {
    advancedPanel.classList.add("hidden");
  }

  const exitAdRow = document.createElement("div");
  exitAdRow.className = "setting-row";

  const exitAdLabel = document.createElement("span");
  exitAdLabel.className = "setting-label";
  exitAdLabel.textContent = "Run as Exit Node";
  exitAdRow.appendChild(exitAdLabel);

  const advertisingExit = state.prefs?.advertiseExitNode ?? false;
  const exitAdToggle = createToggle(advertisingExit, (checked) => {
    sendMessage({ type: "set-pref", key: "advertiseExitNode", value: checked });
  }, "Run as Exit Node");
  exitAdToggle.querySelector("input")?.classList.add("quick-settings-pref");
  exitAdRow.appendChild(exitAdToggle);
  advancedPanel.appendChild(exitAdRow);

  const localNodeRow = document.createElement("button");
  localNodeRow.type = "button";
  localNodeRow.className = "setting-row setting-row--clickable";

  const localNodeLabel = document.createElement("span");
  localNodeLabel.className = "setting-label";
  localNodeLabel.textContent = "Local node page";
  localNodeRow.appendChild(localNodeLabel);

  const localNodeValue = document.createElement("span");
  localNodeValue.className = "setting-value";
  localNodeValue.textContent = "Open";

  const localChevron = document.createElement("span");
  localChevron.className = "setting-value-chevron";
  const localChevronIcon = document.createElement("span");
  localChevronIcon.className = "icon";
  localChevronIcon.appendChild(iconChevronRight());
  localChevron.appendChild(localChevronIcon);
  localNodeValue.appendChild(localChevron);

  localNodeRow.appendChild(localNodeValue);
  localNodeRow.addEventListener("click", () => {
    sendMessage({ type: "open-web-client" });
  });
  advancedPanel.appendChild(localNodeRow);

  // Coordination server (control plane) editor — collapsible inside Advanced.
  // Changing this triggers a logout + re-auth against the new server. The same
  // editor also appears in the needs-login and disconnected views so users can
  // configure Headscale (or revert) before pressing Log In.
  const coordRow = createCoordinationServerRow(
    state,
    coordinationServerEditorOpen,
    (open) => {
      coordinationServerEditorOpen = open;
    },
  );
  advancedPanel.appendChild(coordRow.header);
  advancedPanel.appendChild(coordRow.editor);

  const advancedHeaderRow = document.createElement("div");
  advancedHeaderRow.className = "setting-row";
  const advancedLabel = document.createElement("span");
  advancedLabel.className = "setting-label";
  advancedLabel.textContent = "Advanced";
  advancedHeaderRow.appendChild(advancedLabel);
  const advancedExpandToggle = createToggle(advancedSectionOpen, (checked) => {
    advancedSectionOpen = checked;
    advancedPanel.classList.toggle("hidden", !checked);
    const peerEl = view.querySelector<HTMLElement>(".peer-container");
    if (peerEl) {
      const latest = getLatestState();
      if (latest) {
        updatePeerList(
          peerEl,
          peersForDeviceList(latest.peers),
          latest.supportsPingPeer,
          advancedSectionOpen,
          peerSearchQuery,
          root,
        );
      }
    }
  }, "Show advanced settings");
  advancedHeaderRow.appendChild(advancedExpandToggle);
  settings.appendChild(advancedHeaderRow);
  settings.appendChild(advancedPanel);

  const routesHeaderRow = document.createElement("div");
  routesHeaderRow.className = "setting-row";
  const routesLabel = document.createElement("span");
  routesLabel.className = "setting-label";
  routesLabel.textContent = "Advertise subnets";
  routesHeaderRow.appendChild(routesLabel);
  const routesExpandToggle = createToggle(advertiseRoutesEditorOpen, (checked) => {
    advertiseRoutesEditorOpen = checked;
    editorSection.classList.toggle("hidden", !checked);
  }, "Show advertised subnet settings");
  routesHeaderRow.appendChild(routesExpandToggle);
  settings.appendChild(routesHeaderRow);

  const editorSection = document.createElement("div");
  editorSection.className = "setting-row setting-row--stacked advertise-routes-editor";
  if (!advertiseRoutesEditorOpen) {
    editorSection.classList.add("hidden");
  }
  const routesTa = document.createElement("textarea");
  routesTa.className = "advertise-routes-input";
  routesTa.rows = 2;
  routesTa.placeholder = "e.g. 10.0.0.0/24, 192.168.0.0/16";
  routesTa.value = (state.prefs?.advertiseRoutes ?? []).join(", ");
  editorSection.appendChild(routesTa);
  const routesSave = document.createElement("button");
  routesSave.type = "button";
  routesSave.className = "btn btn-secondary advertise-routes-save";
  routesSave.textContent = "Save routes";
  routesSave.addEventListener("click", () => {
    const parts = routesTa.value
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    sendMessage({ type: "set-advertise-routes", routes: parts });
  });
  editorSection.appendChild(routesSave);
  settings.appendChild(editorSection);

  // Profile switcher row (only show when multiple profiles exist)
  if (state.profiles.length > 0) {
    const profileRow = document.createElement("button");
    profileRow.type = "button";
    profileRow.className = "setting-row setting-row--clickable setting-row-profile";

    const profileLabel = document.createElement("span");
    profileLabel.className = "setting-label";
    profileLabel.textContent = "Profile";
    profileRow.appendChild(profileLabel);

    const profileValue = document.createElement("span");
    profileValue.className = "setting-value setting-value-profile";
    profileValue.textContent = state.currentProfile?.name || "Default";

    const profileChevron = document.createElement("span");
    profileChevron.className = "setting-value-chevron";
    const profileChevronIcon = document.createElement("span");
    profileChevronIcon.className = "icon";
    profileChevronIcon.appendChild(iconChevronRight());
    profileChevron.appendChild(profileChevronIcon);
    profileValue.appendChild(profileChevron);

    profileRow.appendChild(profileValue);
    profileRow.addEventListener("click", () => openSubView(root, renderProfiles));
    settings.appendChild(profileRow);
  }

  void renderUiSurfaceRow(settings);

  view.appendChild(settings);

  const devicePeers = peersForDeviceList(state.peers);
  if (devicePeers.length >= PEER_SEARCH_THRESHOLD || peerSearchQuery) {
    const searchContainer = document.createElement("div");
    searchContainer.className = "peer-search-container";

    const searchInput = document.createElement("input");
    searchInput.type = "text";
    searchInput.className = "peer-search";
    searchInput.placeholder = "Search devices\u2026";
    searchInput.setAttribute("aria-label", "Search devices");
    searchInput.value = peerSearchQuery;
    searchInput.addEventListener("input", () => {
      peerSearchQuery = searchInput.value;
      const peerEl = view.querySelector<HTMLElement>(".peer-container");
      if (peerEl) {
        const latest = getLatestState();
        if (latest) {
          updatePeerList(
            peerEl,
            peersForDeviceList(latest.peers),
            latest.supportsPingPeer,
            advancedSectionOpen,
            peerSearchQuery,
            root,
          );
        }
      }
    });
    searchContainer.appendChild(searchInput);
    view.appendChild(searchContainer);
  }

  const peerContainer = document.createElement("div");
  peerContainer.className = "peer-container";
  renderPeerList(peerContainer, devicePeers, state.supportsPingPeer, advancedSectionOpen, peerSearchQuery, root);
  view.appendChild(peerContainer);

  const footer = document.createElement("div");
  footer.className = "footer";

  if (state.hostVersion) {
    const hostVer = document.createElement("div");
    hostVer.className = "footer-host-version";
    hostVer.textContent = `Native helper ${state.hostVersion}`;
    footer.appendChild(hostVer);
  }

  const showAdminLink = !isCustomControlURL(state.prefs?.controlURL);

  const logoutLink = document.createElement("a");
  logoutLink.className = "footer-link footer-link--danger";
  logoutLink.textContent = "Logout";
  logoutLink.href = "#";
  logoutLink.addEventListener("click", (e) => {
    e.preventDefault();
    sendMessage({ type: "logout" });
  });

  if (showAdminLink) {
    const adminLink = createAdminLink();

    const sep1 = document.createElement("span");
    sep1.className = "footer-sep";

    footer.appendChild(adminLink);
    footer.appendChild(sep1);
  }
  footer.appendChild(logoutLink);

  const githubCta = document.createElement("div");
  githubCta.className = "footer-github-cta";
  const githubLine = document.createElement("p");
  githubLine.className = "footer-github-cta-line";
  const starLink = document.createElement("a");
  starLink.className = "footer-github-cta-link";
  starLink.href = "#";
  starLink.textContent = "Star the repo!";
  starLink.addEventListener("click", (e) => {
    e.preventDefault();
    chrome.tabs.create({ url: TAILCHROME_PROJECT_URL });
  });
  githubLine.appendChild(starLink);
  githubCta.appendChild(githubLine);
  footer.appendChild(githubCta);

  view.appendChild(footer);

  const shell = document.createElement("div");
  shell.className = "panel-shell";

  const main = document.createElement("div");
  main.className = "panel-main";
  main.appendChild(view);
  shell.appendChild(main);

  const detail = document.createElement("div");
  detail.className = "panel-detail-pane";
  shell.appendChild(detail);

  root.appendChild(shell);
}

// Track health key to detect changes during in-place updates
let lastHealthKey = "";

function formatDomainsValue(domains: string[]): string {
  return domains.join("\n");
}

function parseDomainsInput(value: string): {
  domains: string[];
  invalid: string[];
} {
  const seen = new Set<string>();
  const domains: string[] = [];
  const invalid: string[] = [];
  for (const raw of value.split(/[\s,]+/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const cleaned = sanitizeDomain(trimmed);
    if (!cleaned) {
      invalid.push(trimmed);
      continue;
    }
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    domains.push(cleaned);
  }
  return { domains, invalid };
}

function setActiveMode(container: HTMLElement, mode: DomainSplitMode): void {
  const buttons = container.querySelectorAll<HTMLButtonElement>(
    ".split-tunneling-mode-btn",
  );
  for (const btn of buttons) {
    const isActive = btn.dataset.mode === mode;
    btn.dataset.active = isActive ? "true" : "false";
    btn.setAttribute("aria-pressed", isActive ? "true" : "false");
  }
}

function activeModeFromSection(section: HTMLElement): DomainSplitMode {
  const active = section.querySelector<HTMLButtonElement>(
    '.split-tunneling-mode-btn[data-active="true"]',
  );
  return (active?.dataset.mode as DomainSplitMode | undefined) ?? "bypass";
}

function applyConfig(
  section: HTMLElement,
  config: DomainSplitConfig,
): void {
  sendMessage({ type: "set-domain-split", config });
  const warning = section.querySelector<HTMLElement>(".split-tunneling-warning");
  if (warning) warning.textContent = "";
}

/**
 * Summary text for the collapsed Split tunneling row.
 *
 * The row only opens and closes the editor, so it has to report the saved rule
 * state itself — otherwise a collapsed row is indistinguishable from a disabled
 * feature. "Only" with an empty list is deliberately not reported as "Off": in
 * that combination the PAC catch-all sends *nothing* through the exit node.
 */
function splitTunnelingSummary(config: DomainSplitConfig): string {
  const count = config.domains.length;
  if (count === 0) {
    return config.mode === "only" ? "Only · no domains" : "Off";
  }
  const modeLabel = config.mode === "only" ? "Only" : "Bypass";
  return `${modeLabel} · ${count} ${count === 1 ? "domain" : "domains"}`;
}

/** Patches the collapsed-row summary in place, preserving the chevron span. */
function setSplitTunnelingSummary(
  scope: ParentNode,
  config: DomainSplitConfig,
): void {
  const valueEl = scope.querySelector<HTMLElement>(
    ".setting-value-split-tunneling",
  );
  const textNode = valueEl?.firstChild;
  if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return;
  const next = splitTunnelingSummary(config);
  if (textNode.textContent !== next) textNode.textContent = next;
}

function renderSplitTunnelingSection(
  parent: HTMLElement,
  state: TailscaleState,
): void {
  const headerRow = document.createElement("button");
  headerRow.type = "button";
  headerRow.className =
    "setting-row setting-row--clickable split-tunneling-header";
  headerRow.setAttribute("aria-expanded", String(splitTunnelingEditorOpen));
  headerRow.setAttribute("aria-controls", SPLIT_TUNNELING_EDITOR_ID);

  const label = document.createElement("span");
  label.className = "setting-label";
  label.textContent = "Split tunneling";
  headerRow.appendChild(label);

  const value = document.createElement("span");
  value.className = "setting-value setting-value-split-tunneling";
  value.textContent = splitTunnelingSummary(state.domainSplit);

  const chevron = document.createElement("span");
  chevron.className =
    "setting-value-chevron split-tunneling-chevron" +
    (splitTunnelingEditorOpen ? " split-tunneling-chevron--expanded" : "");
  const chevronIcon = document.createElement("span");
  chevronIcon.className = "icon";
  chevronIcon.appendChild(iconChevronRight());
  chevron.appendChild(chevronIcon);
  value.appendChild(chevron);

  headerRow.appendChild(value);
  headerRow.addEventListener("click", () => {
    splitTunnelingEditorOpen = !splitTunnelingEditorOpen;
    editorSection.classList.toggle("hidden", !splitTunnelingEditorOpen);
    headerRow.setAttribute("aria-expanded", String(splitTunnelingEditorOpen));
    chevron.classList.toggle(
      "split-tunneling-chevron--expanded",
      splitTunnelingEditorOpen,
    );
  });
  parent.appendChild(headerRow);

  const editorSection = document.createElement("div");
  editorSection.id = SPLIT_TUNNELING_EDITOR_ID;
  editorSection.className =
    "setting-row setting-row--stacked split-tunneling-editor";
  if (!splitTunnelingEditorOpen) editorSection.classList.add("hidden");

  const modeRow = document.createElement("div");
  modeRow.className = "split-tunneling-modes";
  for (const [mode, text] of [
    ["bypass", "Bypass"],
    ["only", "Only"],
  ] as const) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "split-tunneling-mode-btn";
    btn.dataset.mode = mode;
    btn.textContent = text;
    btn.addEventListener("click", () => {
      setActiveMode(modeRow, mode);
      commit();
    });
    modeRow.appendChild(btn);
  }
  setActiveMode(modeRow, state.domainSplit.mode);
  editorSection.appendChild(modeRow);

  const help = document.createElement("p");
  help.className = "split-tunneling-help";
  help.textContent =
    "Applies when an exit node is active. One domain per line; subdomains are matched.";
  editorSection.appendChild(help);

  const ta = document.createElement("textarea");
  ta.className = "split-tunneling-input";
  ta.rows = 3;
  ta.spellcheck = false;
  ta.placeholder = "e.g. teams.microsoft.com\noutlook.office.com";
  ta.value = formatDomainsValue(state.domainSplit.domains);
  ta.dataset.dirty = "false";
  ta.addEventListener("input", () => {
    ta.dataset.dirty = "true";
  });
  editorSection.appendChild(ta);

  const warning = document.createElement("p");
  warning.className = "split-tunneling-warning";
  warning.setAttribute("role", "status");
  editorSection.appendChild(warning);

  const commit = (): void => {
    const parsed = parseDomainsInput(ta.value);
    const mode = activeModeFromSection(editorSection);
    const config: DomainSplitConfig = { mode, domains: parsed.domains };
    applyConfig(editorSection, config);
    // Reflect the save immediately; the round-trip through the background
    // arrives later and updateConnected only patches what has changed.
    setSplitTunnelingSummary(headerRow, config);
    ta.dataset.dirty = "false";
    warning.textContent =
      parsed.invalid.length > 0
        ? `Ignored invalid: ${parsed.invalid.join(", ")}`
        : "";
  };

  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn btn-secondary split-tunneling-save";
  saveBtn.textContent = "Save rules";
  saveBtn.addEventListener("click", commit);
  editorSection.appendChild(saveBtn);

  parent.appendChild(editorSection);
}

/**
 * Helper: compute the exit node display text from state.
 */
function exitNodeDisplayText(state: TailscaleState): string {
  if (state.exitNode) {
    return formatLocationLabel(
      state.exitNode.location,
      machineName(state.exitNode),
      "countryCode",
    );
  }
  return state.selectedExitNodeID ? "Unavailable" : "None";
}

/**
 * Updates the connected view in place, patching only changed elements.
 * Preserves peer expansion state and avoids full DOM teardown.
 */
export function updateConnected(root: HTMLElement, state: TailscaleState): void {
  const view = root.querySelector(".view");
  if (!view) {
    // Fallback: full render if DOM structure is unexpected
    renderConnected(root, state);
    return;
  }

  // If peer count crossed the search threshold, fall back to full render
  // so the search container is correctly added or removed.
  const hasSearchBox = view.querySelector(".peer-search-container") !== null;
  const shouldHaveSearchBox = peersForDeviceList(state.peers).length >= PEER_SEARCH_THRESHOLD || !!peerSearchQuery;
  if (hasSearchBox !== shouldHaveSearchBox) {
    renderConnected(root, state);
    return;
  }

  // Profile data arrives after the initial get-status, so the first render
  // may lack the Profile row while later updates need it (or vice versa).
  // Presence mismatch requires a full render to add or remove the row with
  // its click handler — in-place update can't materialise a new row.
  const hasProfileRow = view.querySelector(".setting-row-profile") !== null;
  const shouldHaveProfileRow = state.profiles.length > 0;
  if (hasProfileRow !== shouldHaveProfileRow) {
    renderConnected(root, state);
    return;
  }

  // The Admin Console footer link is shown only for the default server. Patch
  // it in place (instead of a full re-render) so switching servers can't
  // clobber a focused coordination-server input mid-edit.
  const adminLinkEl = view.querySelector(".footer-link--admin");
  const shouldHaveAdminLink = !isCustomControlURL(state.prefs?.controlURL);
  if (shouldHaveAdminLink && !adminLinkEl) {
    const footer = view.querySelector(".footer");
    const logout = footer?.querySelector(".footer-link--danger") ?? null;
    if (footer && logout) {
      const sep = document.createElement("span");
      sep.className = "footer-sep";
      footer.insertBefore(createAdminLink(), logout);
      footer.insertBefore(sep, logout);
    }
  } else if (!shouldHaveAdminLink && adminLinkEl) {
    const sep = adminLinkEl.nextElementSibling;
    if (sep && sep.classList.contains("footer-sep")) sep.remove();
    adminLinkEl.remove();
  }

  const tailnetEl = view.querySelector(".status-bar-tailnet");
  if (tailnetEl) {
    const newTailnet = state.tailnet || "My Tailnet";
    if (tailnetEl.textContent !== newTailnet) {
      tailnetEl.textContent = newTailnet;
    }
  }

  const ipEl = view.querySelector(".status-bar-ip");
  if (ipEl) {
    const newIP = state.selfNode?.tailscaleIPs[0] ?? "";
    if (ipEl.textContent !== newIP) {
      ipEl.textContent = newIP;
    }
  }

  const hostnameEl = view.querySelector(".status-bar-hostname");
  if (hostnameEl) {
    const newHostname = state.selfNode ? machineName(state.selfNode) : "";
    if (hostnameEl.textContent !== newHostname) {
      hostnameEl.textContent = newHostname;
    }
  }

  const statusBarEl = view.querySelector<HTMLElement>(".status-bar");
  if (statusBarEl) updateRoutingStatus(statusBarEl, state);
  const keyExpiry = state.selfNode?.keyExpiry;
  let keyExpEl = view.querySelector<HTMLElement>(".status-bar-keyexpiry");
  if (keyExpiry) {
    const nextText = `Node key expires: ${formatKeyExpiryLocal(keyExpiry)}`;
    if (!keyExpEl && statusBarEl) {
      keyExpEl = document.createElement("div");
      keyExpEl.className = "status-bar-row status-bar-keyexpiry";
      statusBarEl.appendChild(keyExpEl);
    }
    if (keyExpEl && keyExpEl.textContent !== nextText) {
      keyExpEl.textContent = nextText;
    }
  } else if (keyExpEl) {
    keyExpEl.remove();
  }

  const hostFoot = view.querySelector(".footer-host-version");
  if (hostFoot && state.hostVersion) {
    hostFoot.textContent = `Native helper ${state.hostVersion}`;
  }

  const healthKey = state.health.join("\0");
  if (healthKey !== lastHealthKey) {
    lastHealthKey = healthKey;
    const existingHealth = view.querySelector(".health-warnings");
    if (existingHealth) existingHealth.remove();

    if (state.health.length > 0) {
      // Insert after status bar
      const statusBar = view.querySelector(".status-bar");
      const quickSettings = view.querySelector(".quick-settings");
      if (statusBar && quickSettings) {
        const tempContainer = document.createElement("div");
        renderHealthWarnings(tempContainer, state.health);
        const newHealth = tempContainer.firstElementChild;
        if (newHealth) {
          view.insertBefore(newHealth, quickSettings);
        }
      }
    }
  }

  const quickSettings = view.querySelector(".quick-settings");
  if (quickSettings) {
    const settingValues = quickSettings.querySelectorAll<HTMLElement>(".setting-value");
    // First .setting-value is exit node
    if (settingValues.length > 0) {
      const exitValueEl = settingValues[0]!;
      const newText = exitNodeDisplayText(state);
      // Update the text node (first child) while preserving the chevron span
      const textNode = exitValueEl.firstChild;
      if (textNode && textNode.nodeType === Node.TEXT_NODE) {
        if (textNode.textContent !== newText) {
          textNode.textContent = newText;
        }
      }
    }

    // Profile value — target by its specific class, not by last-of-type.
    // Multiple setting-value elements exist (exit node, local node page);
    // "last" was previously matching the local-node-page value and
    // clobbering it with the profile name.
    const profileValueEl = quickSettings.querySelector<HTMLElement>(
      ".setting-value-profile",
    );
    if (state.profiles.length > 0 && profileValueEl) {
      const newProfileName = state.currentProfile?.name || "Default";
      const profileTextNode = profileValueEl.firstChild;
      if (profileTextNode && profileTextNode.nodeType === Node.TEXT_NODE) {
        if (profileTextNode.textContent !== newProfileName) {
          profileTextNode.textContent = newProfileName;
        }
      }
    }

    const prefInputs = quickSettings.querySelectorAll<HTMLInputElement>(
      "input.quick-settings-pref",
    );
    if (prefInputs.length >= 4) {
      const shieldsUp = state.prefs?.shieldsUp ?? false;
      if (prefInputs[0]!.checked !== shieldsUp) {
        prefInputs[0]!.checked = shieldsUp;
      }
      const corpDNS = state.prefs?.corpDNS ?? true;
      if (prefInputs[1]!.checked !== corpDNS) {
        prefInputs[1]!.checked = corpDNS;
      }
      if (prefInputs[2]!.checked !== state.autoConnectOnStart) {
        prefInputs[2]!.checked = state.autoConnectOnStart;
      }
      const advertisingExit = state.prefs?.advertiseExitNode ?? false;
      if (prefInputs[3]!.checked !== advertisingExit) {
        prefInputs[3]!.checked = advertisingExit;
      }
    }

    const routesTa = view.querySelector<HTMLTextAreaElement>(".advertise-routes-input");
    if (routesTa && document.activeElement !== routesTa) {
      const next = (state.prefs?.advertiseRoutes ?? []).join(", ");
      if (routesTa.value !== next) {
        routesTa.value = next;
      }
    }

    updateCoordinationServerRow(view, state);

    const splitSection = view.querySelector<HTMLElement>(".split-tunneling-editor");
    if (splitSection) {
      const splitTa = splitSection.querySelector<HTMLTextAreaElement>(
        ".split-tunneling-input",
      );
      if (
        splitTa &&
        document.activeElement !== splitTa &&
        splitTa.dataset.dirty !== "true"
      ) {
        const next = formatDomainsValue(state.domainSplit.domains);
        if (splitTa.value !== next) splitTa.value = next;
      }
      setActiveMode(splitSection, state.domainSplit.mode);
    }
    setSplitTunnelingSummary(quickSettings, state.domainSplit);
  }

  const peerContainer = view.querySelector<HTMLElement>(".peer-container");
  if (peerContainer) {
    updatePeerList(
      peerContainer,
      peersForDeviceList(state.peers),
      state.supportsPingPeer,
      advancedSectionOpen,
      peerSearchQuery,
      root,
    );
  }
}
