# Firefox AMO Review Notes

## Package Under Review

- Add-on name: `Tailchrome`
- Firefox add-on ID: `tailchrome@tesseras.org`
- Target platform: desktop Firefox only
- Minimum Firefox version: `142.0`
- Companion native helper: downloaded separately from GitHub Releases

## What The Extension Does

Tailchrome connects a Firefox browser profile to the user's Tailscale tailnet without changing system-wide networking. The extension manages browser proxy behavior, exposes the popup UI, and talks to a local native helper via native messaging. The native helper runs the Tailscale node and local proxy for that browser profile.

## Permission Justification

### `proxy`

Required so the extension can route tailnet traffic, subnet traffic, and exit-node traffic through the local SOCKS5 proxy created by the helper.

### `<all_urls>`

Required because Firefox proxy resolution runs against requested URLs and Tailchrome must decide whether a request should go direct or through the local proxy for any destination. Tailchrome only proxies requests when they match tailnet IPs, MagicDNS names, restricted DNS domains supplied by the control plane, advertised subnet CIDRs, or the user has explicitly enabled an exit node.

When an exit node is enabled, Tailchrome can also apply user-configured split-tunneling rules. These rules either bypass the exit node for listed domains or restrict exit-node routing to listed domains only; tailnet IPs, MagicDNS names, restricted DNS domains, and subnet routes remain routed through the helper.

### `nativeMessaging`

Required to communicate with the local helper that runs the Tailscale node for the current browser profile. Without native messaging the extension cannot log in, discover peers, or proxy tailnet traffic.

### `storage`

Required to keep stable per-profile state and user preferences:

- `profileId`
- `customUrls`
- `domainSplitConfig`
- `autoConnectOnStart`
- `uiSurface`
- `webrtcPermissionPrompted`
- local `routingProtectionV1` fail-closed routing snapshots (sanitized and
  excluding helper ports and proxy credentials)
- local `lastSessionWantRunning` reload/update fallback, cleared on browser startup
- session-only `autoConnectHandled` and `desiredWantRunning` connection intent
- session-only helper discovery retry and registration-repair state

### `contextMenus`

Required for the "Send page URL to Tailscale device" menu item.

### `alarms`

Required in Firefox to keep the background context alive long enough to maintain the native host connection and recover routing state after suspension. The cross-browser extension also uses an alarm-backed reconnect timeout on Chrome so a suspended Manifest V3 worker does not permanently stop native-helper retries.

### `privacy` (optional)

Requested from the popup the first time the user selects an exit node, and never at install or update. WebRTC can send UDP outside the extension's proxy and reveal the user's real public IP address to a page. While an exit node is selected, Tailchrome sets Firefox's `privacy.network.webRTCIPHandlingPolicy` to `proxy_only`. This also covers tabs loaded before the exit node was selected and can prevent calls from connecting. Tailchrome clears the setting when no exit node is selected. Tailchrome uses no other `privacy` setting. If the user declines, the exit node still works and the popup shows a warning.

## Data Transmission Disclosure

The Firefox manifest declares conservative required categories:

- `browsingActivity`
- `websiteContent`

Tailchrome does not include analytics or advertising trackers. These categories are declared because the extension proxies tailnet-bound browsing data through the local helper and onto the user's tailnet when the user has enabled the extension.

The helper's built-in Tailscale client also sends diagnostic logs and client metrics to Tailscale at `log.tailscale.com` by default, even with a custom coordination server. See the [privacy policy](privacy-policy.md).

## Reviewer Test Notes

The extension requires the separate native helper to demonstrate full functionality. Reviewer steps:

1. Install the signed Firefox extension build.
2. Download the helper installer from the matching GitHub Release asset for the current OS.
3. Run the installer to register the native messaging manifest.
4. Re-open the extension popup and sign in using the disposable reviewer account provided with the submission.

The popup includes optional split-tunneling controls under the Exit Node row and an optional "Auto-connect on start" toggle in quick settings. Both settings are off or empty by default and are stored locally.

Provide the following reviewer-only materials at submission time:

- disposable Tailscale account credentials,
- the name of the dedicated reviewer tailnet,
- at least one reachable MagicDNS host,
- at least one reachable subnet route target,
- at least one available exit node,
- one Taildrop-capable peer for send-file verification.

## Source Rebuild

AMO reviewers can rebuild the submitted Firefox package from `firefox-sources.zip` using the steps in [`SOURCE_CODE_REVIEW.md`](SOURCE_CODE_REVIEW.md).
