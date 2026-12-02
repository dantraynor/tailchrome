import { WEBRTC_PERMISSION } from "../constants";
import type { WebRTCHealth } from "../types";
import { readPrivateWindowAccess } from "./private-windows";
import type { BrowserKind } from "./ui-surface";

// Chromium applies disable_non_proxied_udp to every page. Firefox applies it
// only to a page that was itself loaded through a proxy, so a tab opened
// before the exit node was selected could still connect directly; its
// proxy_only value has no such exception.
const POLICIES: Record<BrowserKind, string> = {
  chrome: "disable_non_proxied_udp",
  firefox: "proxy_only",
};
type Setting = NonNullable<typeof chrome.privacy>["network"]["webRTCIPHandlingPolicy"];

const LEAK =
  "WebRTC can reveal your real IP address to websites while an exit node is selected.";

/**
 * WebRTC sends UDP directly, outside the browser proxy. While an exit node is
 * selected this keeps the browser from using non-proxied UDP, and hands the
 * setting back as soon as no exit node is selected.
 */
export class WebRTCProtection {
  private wanted: boolean | null = null;
  private chain: Promise<void> = Promise.resolve();
  private readonly policy: string;

  constructor(
    private readonly browserKind: BrowserKind,
    private readonly listener: (health: WebRTCHealth) => void,
  ) {
    // The permission is optional: it is granted from the popup and can be
    // revoked while the background is running.
    chrome.permissions?.onAdded?.addListener(() => this.recheck());
    chrome.permissions?.onRemoved?.addListener(() => this.recheck());
    this.policy = POLICIES[browserKind];
    this.watch(chrome.privacy?.network?.webRTCIPHandlingPolicy);
  }

  // Another extension can take the setting over while a side panel stays
  // open, with no change to the selection or to this extension's permissions.
  private watch(setting: Setting | undefined): void {
    try {
      const changes = setting?.onChange;
      // Firefox drops this registration when the privacy permission is revoked.
      if (changes && !changes.hasListener(this.verify)) changes.addListener(this.verify);
    } catch {
      // The browser does not report changes; popup opens still recheck.
    }
  }

  /** Reports who controls the setting now, without writing it. */
  private readonly verify = (): void => {
    this.chain = this.chain
      .then(async () => {
        const setting = chrome.privacy?.network?.webRTCIPHandlingPolicy;
        if (this.wanted !== true || !setting) return;
        const health = await this.read(setting);
        if (this.wanted === true) this.listener(health);
      })
      .catch((err) => {
        console.warn("[Background] WebRTC protection check failed:", err);
      });
  };

  // A higher-priority extension can weaken the policy for private windows
  // only, so those are read as well when the extension can see them.
  private async read(setting: Setting): Promise<WebRTCHealth> {
    const scopes = (await readPrivateWindowAccess()) === true ? [false, true] : [false];
    for (const incognito of scopes) {
      const { value, levelOfControl } = await setting.get({ incognito });
      if (value === this.policy) continue;
      const where = incognito ? " in private windows" : "";
      return {
        status: "conflicted",
        message:
          levelOfControl === "controlled_by_other_extensions"
            ? `${LEAK} Another extension controls the browser's WebRTC setting${where}, so Tailchrome cannot restrict it.`
            : `${LEAK} The browser's WebRTC setting${where} cannot be changed by extensions, so Tailchrome cannot restrict it.`,
      };
    }
    return { status: "active", message: "" };
  }

  /** Records whether an exit node is selected and applies the matching setting. */
  sync(wanted: boolean): void {
    if (wanted === this.wanted) return;
    this.wanted = wanted;
    this.recheck();
  }

  /** Re-applies the setting and re-reads who controls it. */
  recheck(): void {
    this.chain = this.chain
      .then(async () => {
        const wanted = this.wanted;
        if (wanted === null) return;
        const health = await this.apply(wanted);
        // A newer decision is already queued and reports its own result.
        if (wanted === this.wanted) this.listener(health);
      })
      .catch((err) => {
        console.warn("[Background] WebRTC protection check failed:", err);
      });
  }

  private async apply(wanted: boolean): Promise<WebRTCHealth> {
    let held = false;
    try {
      held = await chrome.permissions.contains({
        permissions: [WEBRTC_PERMISSION],
      });
    } catch {
      // Treated as not granted.
    }
    const setting = held
      ? chrome.privacy?.network?.webRTCIPHandlingPolicy
      : undefined;

    if (!wanted) {
      // Clear rather than write a remembered value, so the user's own choice
      // or another extension's setting takes effect again.
      try {
        await setting?.clear({});
      } catch (err) {
        console.warn("[Background] Could not clear the WebRTC policy:", err);
      }
      return { status: "inactive", message: "" };
    }

    if (!held) {
      return {
        status: "permission-required",
        message: `${LEAK} Allow Tailchrome to change the browser's WebRTC setting to prevent this.`,
      };
    }

    try {
      if (!setting) throw new Error("privacy API unavailable");
      // The API only exists once the optional permission is granted.
      this.watch(setting);
      // Chrome's types do not list Firefox's proxy_only value.
      await setting.set({ value: this.policy as "disable_non_proxied_udp" });
      return await this.read(setting);
    } catch (err) {
      console.warn("[Background] Could not set the WebRTC policy:", err);
      if (
        this.browserKind === "firefox" &&
        (await readPrivateWindowAccess()) === false
      ) {
        return {
          status: "private-windows-required",
          message: `${LEAK} Firefox refused Tailchrome's WebRTC setting. Tailchrome is not allowed to run in Private Windows, which Firefox can require for this setting.`,
        };
      }
      return {
        status: "unavailable",
        message: `${LEAK} The browser did not accept Tailchrome's WebRTC setting.`,
      };
    }
  }
}
