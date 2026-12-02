import { WEBRTC_PERMISSION } from "../constants";
import type { WebRTCHealth } from "../types";
import type { BrowserKind } from "./ui-surface";

const POLICY = "disable_non_proxied_udp";
// Firefox-only stricter value another extension may have set.
const PROTECTIVE_VALUES: string[] = [POLICY, "proxy_only"];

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

  constructor(
    private readonly browserKind: BrowserKind,
    private readonly listener: (health: WebRTCHealth) => void,
  ) {
    // The permission is optional: it is granted from the popup and can be
    // revoked while the background is running.
    chrome.permissions?.onAdded?.addListener(() => this.recheck());
    chrome.permissions?.onRemoved?.addListener(() => this.recheck());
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
      await setting.set({ value: POLICY });
      const { value, levelOfControl } = await setting.get({});
      if (PROTECTIVE_VALUES.includes(value)) {
        return { status: "active", message: "" };
      }
      return {
        status: "conflicted",
        message:
          levelOfControl === "controlled_by_other_extensions"
            ? `${LEAK} Another extension controls the browser's WebRTC setting, so Tailchrome cannot restrict it.`
            : `${LEAK} The browser's WebRTC setting cannot be changed by extensions, so Tailchrome cannot restrict it.`,
      };
    } catch (err) {
      console.warn("[Background] Could not set the WebRTC policy:", err);
      if (this.browserKind === "firefox" && !(await privateWindowsAllowed())) {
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

async function privateWindowsAllowed(): Promise<boolean> {
  try {
    return await chrome.extension.isAllowedIncognitoAccess();
  } catch {
    return true;
  }
}
