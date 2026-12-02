import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mutableChrome = chrome as unknown as Record<string, unknown>;

describe("WebRTC permission prompt", () => {
  let request: ReturnType<typeof vi.fn>;
  let stored: Record<string, unknown>;
  let permission: typeof import("./webrtc-permission");

  beforeEach(async () => {
    vi.resetModules();
    stored = {};
    request = vi.fn().mockResolvedValue(false);
    mutableChrome.permissions = { request };
    vi.spyOn(chrome.storage.local, "get").mockImplementation((async () => ({
      ...stored,
    })) as unknown as typeof chrome.storage.local.get);
    vi.spyOn(chrome.storage.local, "set").mockImplementation((async (
      items: Record<string, unknown>,
    ) => {
      Object.assign(stored, items);
    }) as unknown as typeof chrome.storage.local.set);
    permission = await import("./webrtc-permission");
  });

  afterEach(() => {
    delete mutableChrome.permissions;
    vi.restoreAllMocks();
  });

  it("asks for the privacy permission on the first exit-node selection only", async () => {
    await permission.loadWebRTCPermissionPrompted();

    permission.requestWebRTCPermissionOnce();
    permission.requestWebRTCPermissionOnce();

    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith({ permissions: ["privacy"] });
  });

  it("honors a prompt shown by another open panel", async () => {
    const listeners: Array<(changes: Record<string, { newValue?: unknown }>, area: string) => void> = [];
    vi.spyOn(chrome.storage.onChanged, "addListener").mockImplementation((listener) => {
      listeners.push(listener as never);
    });
    await permission.loadWebRTCPermissionPrompted();
    expect(listeners).toHaveLength(1);

    // Unrelated keys and other storage areas leave the decision alone.
    listeners[0]!({ uiSurface: { newValue: "popup" } }, "local");
    listeners[0]!({ webrtcPermissionPrompted: { newValue: true } }, "session");
    listeners[0]!({ webrtcPermissionPrompted: { newValue: true } }, "local");
    permission.requestWebRTCPermissionOnce();

    expect(request).not.toHaveBeenCalled();
  });

  it("does not prompt again in a later popup after the user declined", async () => {
    await permission.loadWebRTCPermissionPrompted();
    permission.requestWebRTCPermissionOnce();

    vi.resetModules();
    const reopened = await import("./webrtc-permission");
    await reopened.loadWebRTCPermissionPrompted();
    reopened.requestWebRTCPermissionOnce();

    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not prompt before the stored answer is known", () => {
    permission.requestWebRTCPermissionOnce();

    expect(request).not.toHaveBeenCalled();
  });

  it("always asks when the user chooses to grant the permission later", async () => {
    await permission.loadWebRTCPermissionPrompted();
    permission.requestWebRTCPermissionOnce();

    permission.requestWebRTCPermission();

    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not throw into the click handler when the request is rejected", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    request.mockRejectedValue(new Error("not a user gesture"));

    expect(() => permission.requestWebRTCPermission()).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
  });
});
