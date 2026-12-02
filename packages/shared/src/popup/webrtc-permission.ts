import { WEBRTC_PERMISSION } from "../constants";

const PROMPTED_KEY = "webrtcPermissionPrompted";

// Until storage answers, assume the prompt was already shown so a slow or
// failed read can never prompt twice.
let prompted = true;

/** Load whether the permission prompt was shown before. Call once at popup init. */
export async function loadWebRTCPermissionPrompted(): Promise<void> {
  // Another window's side panel may show the prompt while this one is open.
  chrome.storage.onChanged?.addListener((changes, area) => {
    if (area === "local" && changes[PROMPTED_KEY]) {
      prompted = changes[PROMPTED_KEY].newValue === true;
    }
  });
  const result = await chrome.storage.local.get(PROMPTED_KEY);
  prompted = result[PROMPTED_KEY] === true;
}

/**
 * Asks the browser for the optional permission that lets the background stop
 * WebRTC from bypassing the exit node. Browsers only show the prompt during a
 * user gesture, so call this synchronously from a click or key handler. The
 * background reacts to the grant through permissions.onAdded.
 */
export function requestWebRTCPermission(): void {
  prompted = true;
  try {
    void chrome.storage.local.set({ [PROMPTED_KEY]: true }).catch(() => {});
    void chrome.permissions
      .request({ permissions: [WEBRTC_PERMISSION] })
      .catch((err) => {
        console.warn("[popup] WebRTC permission request failed:", err);
      });
  } catch (err) {
    console.warn("[popup] WebRTC permission request failed:", err);
  }
}

/** Prompts on the first exit-node selection only; a declined prompt is not repeated. */
export function requestWebRTCPermissionOnce(): void {
  if (!prompted) requestWebRTCPermission();
}
