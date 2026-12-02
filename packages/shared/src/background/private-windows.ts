import type { TailscaleState } from "../types";

/**
 * Whether the browser lets the extension run in private (incognito) windows.
 * Without that access those windows ignore the extension's proxy and connect
 * directly. Undefined when the browser cannot say.
 */
export async function readPrivateWindowAccess(): Promise<boolean | undefined> {
  try {
    return await chrome.extension.isAllowedIncognitoAccess();
  } catch {
    return undefined;
  }
}

/** True when an exit node is selected but private windows bypass it. */
export function privateWindowsUnrouted(state: TailscaleState): boolean {
  return Boolean(state.selectedExitNodeID) && state.privateWindowAccess === false;
}
