import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ProxyManager, TailscaleState, NativeReply, RoutingHealth } from "../types";
import { makePeer } from "../__test__/fixtures";
import {
  getHelperVersionNotice,
  initBackground,
  isValidLoginURL,
} from "./background";

type MessageListener = (msg: unknown) => void;
type DisconnectListener = (port: unknown) => void;

interface MockPort {
  postMessage: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  onMessage: { addListener: (fn: MessageListener) => void; _listeners: MessageListener[] };
  onDisconnect: { addListener: (fn: DisconnectListener) => void; _listeners: DisconnectListener[] };
}

// @types/chrome 0.2.x declares runtime.onConnect/onInstalled/lastError as
// `const` (read-only) bindings, so tests that swap in mock implementations
// have to go through an unknown-typed view of chrome.runtime to assign them.
function setChromeLastError(error: chrome.runtime.LastError | undefined): void {
  (chrome.runtime as unknown as { lastError: chrome.runtime.LastError | undefined }).lastError = error;
}

function createNativeMockPort(): MockPort {
  const msgListeners: MessageListener[] = [];
  const disListeners: DisconnectListener[] = [];
  return {
    postMessage: vi.fn(),
    disconnect: vi.fn(),
    onMessage: {
      addListener: (fn: MessageListener) => { msgListeners.push(fn); },
      _listeners: msgListeners,
    },
    onDisconnect: {
      addListener: (fn: DisconnectListener) => { disListeners.push(fn); },
      _listeners: disListeners,
    },
  };
}

interface MockPopupPort {
  name: string;
  postMessage: ReturnType<typeof vi.fn>;
  onMessage: { addListener: (fn: MessageListener) => void; _listeners: MessageListener[] };
  onDisconnect: { addListener: (fn: DisconnectListener) => void; _listeners: DisconnectListener[] };
}

function createPopupPort(): MockPopupPort {
  const msgListeners: MessageListener[] = [];
  const disListeners: DisconnectListener[] = [];
  return {
    name: "popup",
    postMessage: vi.fn(),
    onMessage: {
      addListener: (fn: MessageListener) => { msgListeners.push(fn); },
      _listeners: msgListeners,
    },
    onDisconnect: {
      addListener: (fn: DisconnectListener) => { disListeners.push(fn); },
      _listeners: disListeners,
    },
  };
}

describe("isValidLoginURL", () => {
  it("accepts default Tailscale login URLs without a custom coordination server", () => {
    expect(
      isValidLoginURL("https://login.tailscale.com/a/xyz", ""),
    ).toBe(true);
    expect(
      isValidLoginURL("https://controlplane.tailscale.com/a/xyz", null),
    ).toBe(true);
  });

  it("rejects stale Tailscale login URLs when a custom coordination server is set", () => {
    expect(
      isValidLoginURL(
        "https://login.tailscale.com/a/xyz",
        "https://headscale.example.com",
      ),
    ).toBe(false);
  });

  it("accepts delegated HTTPS login URLs for a custom coordination server", () => {
    expect(
      isValidLoginURL(
        "https://auth.example.net/login",
        "https://headscale.example.com",
      ),
    ).toBe(true);
  });

  it("accepts delegated HTTP login URLs only for HTTP custom coordination servers", () => {
    expect(
      isValidLoginURL(
        "http://auth.example.net/login",
        "http://headscale.test:8080",
      ),
    ).toBe(true);
    expect(
      isValidLoginURL(
        "http://auth.example.net/login",
        "https://headscale.example.com",
      ),
    ).toBe(false);
  });
});

describe("getHelperVersionNotice", () => {
  it.each([
    ["0.1.11", "0.1.12", "older"],
    ["0.2.0", "0.1.12", "newer"],
  ] as const)(
    "returns a non-blocking %s to %s notice",
    (installedVersion, releaseVersion, relation) => {
      expect(
        getHelperVersionNotice(installedVersion, releaseVersion),
      ).toEqual({
        installedVersion,
        releaseVersion,
        relation,
      });
    },
  );

  it.each([null, "", "dev", "0.1"])(
    "does not create compatibility failure or notice for %j",
    (installedVersion) => {
      expect(getHelperVersionNotice(installedVersion, "0.1.12")).toBeNull();
    },
  );

  it("clears the notice for the companion version", () => {
    expect(getHelperVersionNotice("v0.1.12", "0.1.12")).toBeNull();
  });
});

describe("initBackground", () => {
  let proxyManager: ProxyManager;
  let nativePort: MockPort;
  let connectListeners: Array<(port: unknown) => void>;
  let installedListeners: Array<(details: chrome.runtime.InstalledDetails) => void>;
  let startupListeners: Array<() => void>;

  beforeEach(() => {
    vi.useFakeTimers();

    proxyManager = {
      setProxySession: vi.fn(),
      apply: vi.fn(),
      clear: vi.fn(),
    };

    nativePort = createNativeMockPort();
    connectListeners = [];
    installedListeners = [];
    startupListeners = [];

    chrome.runtime.connectNative = vi.fn().mockReturnValue(nativePort) as unknown as typeof chrome.runtime.connectNative;
    (chrome.runtime as unknown as {
      onConnect: { addListener: (fn: (port: unknown) => void) => void };
    }).onConnect = {
      addListener: (fn: (port: unknown) => void) => { connectListeners.push(fn); },
    };
    (chrome.runtime as unknown as {
      onInstalled: { addListener: (fn: (details: chrome.runtime.InstalledDetails) => void) => void };
    }).onInstalled = {
      addListener: (fn: (details: chrome.runtime.InstalledDetails) => void) => {
        installedListeners.push(fn);
      },
    };
    (chrome.runtime as unknown as {
      onStartup: { addListener: (fn: () => void) => void };
    }).onStartup = {
      addListener: (fn: () => void) => { startupListeners.push(fn); },
    };
    chrome.contextMenus = {
      create: vi.fn(),
      onClicked: { addListener: vi.fn() },
    } as unknown as typeof chrome.contextMenus;
    chrome.storage.local.get = vi.fn().mockResolvedValue({ profileId: "test-id" }) as unknown as typeof chrome.storage.local.get;
    chrome.storage.local.set = vi.fn().mockResolvedValue(undefined) as unknown as typeof chrome.storage.local.set;
    chrome.storage.local.remove = vi.fn().mockResolvedValue(undefined) as unknown as typeof chrome.storage.local.remove;
    chrome.storage.session.get = vi.fn().mockResolvedValue({}) as unknown as typeof chrome.storage.session.get;
    chrome.storage.session.set = vi.fn().mockResolvedValue(undefined) as unknown as typeof chrome.storage.session.set;
    chrome.storage.session.remove = vi.fn().mockResolvedValue(undefined) as unknown as typeof chrome.storage.session.remove;
    chrome.tabs.create = vi.fn().mockResolvedValue(undefined) as unknown as typeof chrome.tabs.create;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function setupBackground() {
    const handle = initBackground(proxyManager, "com.tailscale.test");
    // Let connect() promise resolve
    await vi.advanceTimersByTimeAsync(0);
    return handle;
  }

  function sendNativeMessage(msg: NativeReply) {
    nativePort.onMessage._listeners[0]!(msg);
  }

  function advertiseLoginSupport() {
    sendNativeMessage({
      procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) },
        port: 1055,
        pid: 1234,
        version: "0.1.11",
        supportsLogin: true,
      },
    });
  }

  function advertiseCustomControlURLSupport() {
    sendNativeMessage({
      procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) },
        port: 1055,
        pid: 1234,
        version: "0.1.11",
        supportsCustomControlURL: true,
      },
    });
  }

  it("returns proxy manager handle", async () => {
    const handle = await setupBackground();
    expect(handle.proxyManager).toBe(proxyManager);
  });

  it("connects to native host on init", async () => {
    await setupBackground();
    expect(chrome.runtime.connectNative).toHaveBeenCalledWith("com.tailscale.test");
  });

  it("sends init message with profile ID", async () => {
    await setupBackground();
    // With no session intent and the auto-connect pref off (default test
    // mocks), the startup wantRunning resolution yields false and the
    // NativeHostConnection includes it in the init message.
    expect(nativePort.postMessage).toHaveBeenCalledWith({
      cmd: "init",
      acceptPeerRoutePages: true,
      initID: "test-id",
      wantRunning: false,
    });
  });

  describe("native message handling", () => {
    it("rejects legacy unauthenticated helpers visibly", async () => {
      await setupBackground();
      sendNativeMessage({ procRunning: { port: 1055, pid: 1 } });
      expect(proxyManager.setProxySession).toHaveBeenLastCalledWith(null);
      expect(proxyManager.apply).toHaveBeenLastCalledWith(expect.objectContaining({
        proxyPort: null, proxyEnabled: false,
        helperFailure: expect.objectContaining({ kind: "helper-incompatible", diagnosticCode: "helper-proxy-auth-required" }),
      }));
    });

    it("delivers credentials privately and clears them on disconnect", async () => {
      await setupBackground();
      const popup = createPopupPort();
      connectListeners[0]!(popup);
      const password = "private-credential-".repeat(3);
      sendNativeMessage({ procRunning: { port: 1055, pid: 1, proxyAuth: { version: 1, username: "user", password } } });
      expect(proxyManager.setProxySession).toHaveBeenLastCalledWith({ port: 1055, username: "user", password });
      expect(JSON.stringify(vi.mocked(proxyManager.apply).mock.calls)).not.toContain(password);
      expect(JSON.stringify(popup.postMessage.mock.calls)).not.toContain(password);
      expect(JSON.stringify(vi.mocked(chrome.storage.local.set).mock.calls)).not.toContain(password);
      expect(JSON.stringify(vi.mocked(chrome.storage.session.set).mock.calls)).not.toContain(password);
      nativePort.onDisconnect._listeners[0]!(nativePort);
      expect(proxyManager.setProxySession).toHaveBeenLastCalledWith(null);
    });

    it("updates proxy port on procRunning message", async () => {
      await setupBackground();
      sendNativeMessage({ procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234 } });

      // proxyManager.apply should have been called with state containing new port
      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({
          proxyPort: 1055,
          proxyEnabled: true,
          supportsNetcheck: false,
          supportsPingPeer: false,
          supportsLogin: false,
        })
      );
    });

    it("sets supportsNetcheck when procRunning advertises it", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, supportsNetcheck: true },
      });

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({ supportsNetcheck: true })
      );
    });

    it("sets supportsPingPeer when procRunning advertises it", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, supportsPingPeer: true },
      });

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({ supportsPingPeer: true })
      );
    });

    it("sets supportsLogin when procRunning advertises it", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, supportsLogin: true },
      });

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({ supportsLogin: true })
      );
    });

    it("sets supportsCustomControlURL when procRunning advertises it", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, version: "0.1.11", supportsCustomControlURL: true },
      });

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({ supportsCustomControlURL: true })
      );
    });

    it("defaults supportsCustomControlURL to false on older helpers", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234 },
      });

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({ supportsCustomControlURL: false })
      );
    });

    it("keeps a differing helper version connected with a non-blocking notice", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) },
          port: 1055,
          pid: 1234,
          version: "0.1.11",
          supportsNetcheck: true,
        },
      });

      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          hostConnected: true,
          helperFailure: null,
          helperVersionNotice: {
            installedVersion: "0.1.11",
            releaseVersion: "0.1.13",
            relation: "older",
          },
          supportsNetcheck: true,
        }),
      );
    });

    it("clears the version notice when the companion helper connects", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, version: "0.1.11" },
      });
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, version: "0.1.13" },
      });

      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          hostVersion: "0.1.13",
          helperVersionNotice: null,
          helperFailure: null,
        }),
      );
    });

    it.each([undefined, "dev-build"])(
      "keeps a helper with version %j connected and compatible",
      async (version) => {
        await setupBackground();
        sendNativeMessage({
          procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) },
            port: 1055,
            pid: 1234,
            ...(version === undefined ? {} : { version }),
          },
        });

        expect(proxyManager.apply).toHaveBeenLastCalledWith(
          expect.objectContaining({
            proxyEnabled: true,
            helperFailure: null,
            helperVersionNotice: null,
          }),
        );
      },
    );

    it("requests status on successful init", async () => {
      await setupBackground();
      sendNativeMessage({ init: {} });

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "get-status" });
    });

    it("handles init error", async () => {
      await setupBackground();
      sendNativeMessage({ init: { error: "bad init" } });

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({
          error: null,
          helperFailure: {
            kind: "helper-reported-error",
            diagnosticCode: "helper-init-error",
            diagnosticMessage: "bad init",
          },
          reconnecting: false,
        }),
      );
    });

    it("clears a reported startup failure only after procRunning and init recover", async () => {
      await setupBackground();
      sendNativeMessage({ init: { error: "failed at /Users/alice/private" } });
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, version: "0.1.12" },
      });

      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          helperFailure: expect.objectContaining({
            kind: "helper-reported-error",
            diagnosticMessage: "failed at [redacted-home]/private",
          }),
        }),
      );

      sendNativeMessage({ init: {} });

      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          initialized: true,
          helperFailure: null,
          repairRegistrationAvailable: false,
        }),
      );
      expect(chrome.storage.session.remove).toHaveBeenCalledWith(
        "helperActivationRetry",
      );
      expect(chrome.storage.session.remove).toHaveBeenCalledWith(
        "helperRegistrationRepairAvailable",
      );
    });

    it("requires procRunning and init recovery from the same connection attempt", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, version: "0.1.12" },
      });
      sendNativeMessage({ init: { error: "first attempt failed" } });

      const secondPort = createNativeMockPort();
      (
        chrome.runtime.connectNative as unknown as ReturnType<typeof vi.fn>
      ).mockReturnValue(secondPort);
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "retry-native-host",
        source: "manual",
      });
      await vi.advanceTimersByTimeAsync(0);

      secondPort.onMessage._listeners[0]!({ init: {} });
      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          helperFailure: expect.objectContaining({
            kind: "helper-reported-error",
          }),
        }),
      );

      secondPort.onMessage._listeners[0]!({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 4321, version: "0.1.12" },
      });
      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          helperFailure: null,
          initialized: true,
          proxyEnabled: true,
        }),
      );
    });

    it("applies status update from native host", async () => {
      await setupBackground();
      sendNativeMessage({
        status: {
          backendState: "Running",
          running: true,
          tailnet: "my-tailnet",
          magicDNSSuffix: "my-tailnet.ts.net",
          splitDNSDomains: ["internal.example.com"],
          selfNode: null,
          needsLogin: false,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({
          backendState: "Running",
          tailnet: "my-tailnet",
          splitDNSDomains: ["internal.example.com"],
        })
      );
    });

    it("handles profiles result", async () => {
      await setupBackground();
      sendNativeMessage({
        profiles: {
          current: { id: "prof1", name: "default" },
          profiles: [
            { id: "prof1", name: "default" },
            { id: "prof2", name: "work" },
          ],
        },
      });

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({
          currentProfile: { id: "prof1", name: "default" },
          profiles: expect.arrayContaining([
            expect.objectContaining({ id: "prof2" }),
          ]),
        })
      );
    });

    it("stores exit node suggestion in state without showing a toast", async () => {
      await setupBackground();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();

      sendNativeMessage({
        exitNodeSuggestion: {
          id: "node-suggested",
          hostname: "best.example.ts.net",
          location: {
            city: "Frankfurt",
            cityCode: "fra",
            country: "Germany",
            countryCode: "DE",
          },
        },
      });

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({
          exitNodeSuggestion: expect.objectContaining({ id: "node-suggested" }),
        })
      );
      // Suggestion arrivals must not push a toast — the picker shows them visually.
      const toastCalls = popupPort.postMessage.mock.calls.filter(
        (args: unknown[]) => (args[0] as { type?: string }).type === "toast"
      );
      expect(toastCalls).toHaveLength(0);
    });

    it("stays quiet on suggest-exit-node errors", async () => {
      await setupBackground();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();

      sendNativeMessage({
        error: { cmd: "suggest-exit-node", message: "no suggestion available" },
      });

      // No toast, no sticky error in state.
      const toastCalls = popupPort.postMessage.mock.calls.filter(
        (args: unknown[]) => (args[0] as { type?: string }).type === "toast"
      );
      expect(toastCalls).toHaveLength(0);
      expect(proxyManager.apply).not.toHaveBeenCalledWith(
        expect.objectContaining({ error: "no suggestion available" })
      );
      warnSpy.mockRestore();
    });

    it("reports file transfer progress as a whole percentage", async () => {
      await setupBackground();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();

      // One of three chunks received: the helper reports 1/3 of the first half.
      sendNativeMessage({
        fileSendProgress: {
          targetNodeID: "node-1",
          name: "notes.txt",
          percent: (1 / 3) * 50,
          done: false,
          error: null,
        },
      });

      expect(popupPort.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "toast",
          message: 'Sending "notes.txt": 17%',
          persistent: true,
        }),
      );
    });
  });

  describe("popup communication", () => {
    it("sends current state to newly connected popup", async () => {
      await setupBackground();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);

      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "state",
        state: expect.objectContaining({ hostConnected: false }),
      });
    });

    it("ignores non-popup port connections", async () => {
      await setupBackground();

      const otherPort = createPopupPort();
      otherPort.name = "devtools";
      connectListeners[0]!(otherPort);

      expect(otherPort.postMessage).not.toHaveBeenCalled();
    });

    it("coalesces identical helper failures while publishing meaningful changes", async () => {
      await setupBackground();
      setChromeLastError({
        message: "Specified native messaging host not found",
      });
      nativePort.onDisconnect._listeners[0]!(nativePort);
      setChromeLastError(undefined);

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      const initialState = (
        popupPort.postMessage.mock.calls[0]![0] as {
          type: "state";
          state: TailscaleState;
        }
      ).state;
      const initialFailure = initialState.helperFailure;
      const initialDiagnostic = initialState.helperDiagnostic;
      popupPort.postMessage.mockClear();
      vi.mocked(proxyManager.apply).mockClear();

      const secondPort = createNativeMockPort();
      (
        chrome.runtime.connectNative as unknown as ReturnType<typeof vi.fn>
      ).mockReturnValue(secondPort);
      await vi.advanceTimersByTimeAsync(1_000);
      setChromeLastError({
        message: "Specified native messaging host not found",
      });
      secondPort.onDisconnect._listeners[0]!(secondPort);
      setChromeLastError(undefined);

      expect(proxyManager.apply).not.toHaveBeenCalled();
      expect(popupPort.postMessage).not.toHaveBeenCalled();

      const observerPort = createPopupPort();
      connectListeners[0]!(observerPort);
      const repeatedState = (
        observerPort.postMessage.mock.calls[0]![0] as {
          type: "state";
          state: TailscaleState;
        }
      ).state;
      expect(repeatedState.stateVersion).toBe(initialState.stateVersion);
      expect(repeatedState.helperFailure).toBe(initialFailure);
      expect(repeatedState.helperDiagnostic).toBe(initialDiagnostic);

      popupPort.postMessage.mockClear();
      const thirdPort = createNativeMockPort();
      (
        chrome.runtime.connectNative as unknown as ReturnType<typeof vi.fn>
      ).mockReturnValue(thirdPort);
      await vi.advanceTimersByTimeAsync(2_000);
      setChromeLastError({
        message: "No such native application at a different location",
      });
      thirdPort.onDisconnect._listeners[0]!(thirdPort);
      setChromeLastError(undefined);

      expect(popupPort.postMessage).toHaveBeenCalledTimes(1);
      const changedState = (
        popupPort.postMessage.mock.calls[0]![0] as {
          type: "state";
          state: TailscaleState;
        }
      ).state;
      expect(changedState.stateVersion).toBe(initialState.stateVersion + 1);
      expect(changedState.helperFailure).toEqual({
        kind: "helper-unavailable",
        diagnosticCode: "native-host-unavailable",
        diagnosticMessage:
          "No such native application at a different location",
      });
      expect(changedState.helperFailure).not.toBe(initialFailure);
      expect(changedState.helperDiagnostic).not.toBe(initialDiagnostic);
    });

    it("polls the native host after the popup requests install retries", async () => {
      await setupBackground();
      setChromeLastError({
        message: "Specified native messaging host not found",
      });
      nativePort.onDisconnect._listeners[0]!(nativePort);
      setChromeLastError(undefined);

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);

      popupPort.onMessage._listeners[0]!({
        type: "retry-native-host",
        source: "package",
      });
      expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(nativePort.disconnect).toHaveBeenCalled();
      expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(3);

      // Later retries keep polling while the helper is still missing.
      await vi.advanceTimersByTimeAsync(65_000);
      expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(7);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({ repairRegistrationAvailable: true }),
      );
    });

    it("does not promote registration repair after helper startup fails", async () => {
      await setupBackground();
      setChromeLastError({
        message: "Failed to start native messaging host",
      });
      nativePort.onDisconnect._listeners[0]!(nativePort);
      setChromeLastError(undefined);

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "retry-native-host",
        source: "package",
      });

      await vi.advanceTimersByTimeAsync(69_000);

      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          helperFailure: expect.objectContaining({
            kind: "helper-start-failed",
          }),
          repairRegistrationAvailable: false,
        }),
      );
      expect(chrome.storage.session.set).not.toHaveBeenCalledWith({
        helperRegistrationRepairAvailable: true,
      });
    });

    it("rehydrates the remaining retry deadline in a fresh background lifetime", async () => {
      const retryAt = Date.now() + 5_000;
      (
        chrome.storage.session.get as ReturnType<typeof vi.fn>
      ).mockResolvedValue({
        helperActivationRetry: {
          source: "package",
          nextRetryIndex: 2,
          nextRetryAt: retryAt,
        },
        helperRegistrationRepairAvailable: true,
      });
      const handle = await setupBackground();

      await handle.rehydrateHelperRetries();
      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({ repairRegistrationAvailable: true }),
      );
      expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_999);
      expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(2);
      expect(chrome.storage.session.set).toHaveBeenCalledWith({
        helperActivationRetry: expect.objectContaining({
          source: "package",
          nextRetryIndex: 3,
        }),
      });
    });

    it("executes an already-due persisted retry once on wake", async () => {
      (
        chrome.storage.session.get as ReturnType<typeof vi.fn>
      ).mockResolvedValue({
        helperActivationRetry: {
          source: "fallback",
          nextRetryIndex: 1,
          nextRetryAt: Date.now() - 1,
        },
      });
      const handle = await setupBackground();

      await handle.rehydrateHelperRetries();
      await vi.advanceTimersByTimeAsync(0);

      expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(2);
      expect(chrome.storage.session.set).toHaveBeenCalledWith({
        helperActivationRetry: expect.objectContaining({
          source: "fallback",
          nextRetryIndex: 2,
        }),
      });
    });

    it("does not bounce a connected native host on install retry requests", async () => {
      await setupBackground();
      advertiseLoginSupport();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);

      popupPort.onMessage._listeners[0]!({
        type: "retry-native-host",
        source: "package",
      });
      await vi.advanceTimersByTimeAsync(31_000);

      expect(nativePort.disconnect).not.toHaveBeenCalled();
      expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(1);
    });

    it("does not bounce a connected host that only needs a helper update", async () => {
      await setupBackground();
      // Helper connects and reports an older version: non-blocking notice state.
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, version: "0.0.1", supportsLogin: true },
      });

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "retry-native-host",
        source: "package",
      });
      await vi.advanceTimersByTimeAsync(31_000);

      expect(nativePort.disconnect).not.toHaveBeenCalled();
      expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(1);
    });

    it("broadcasts state changes to connected popups", async () => {
      await setupBackground();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();

      // Trigger a state change
      sendNativeMessage({ init: {} });

      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "state",
        state: expect.objectContaining({ initialized: true }),
      });
    });

    it("handles toggle message when running", async () => {
      await setupBackground();
      sendNativeMessage({
        status: {
          backendState: "Running",
          running: true,
          tailnet: "t",
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: false,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "toggle" });

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "down" });
    });

    it("handles toggle message when stopped", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "toggle" });

      // Default state is NoState, toggle should send "up"
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "up" });
    });

    it("sends info toast when toggle is clicked during Starting state", async () => {
      await setupBackground();
      sendNativeMessage({
        status: {
          backendState: "Starting",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: false,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "toggle" });

      expect(nativePort.postMessage).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "Tailscale is starting up\u2026",
        level: "info",
        persistent: false,
      });
    });

    it("sends info toast when toggle is clicked during NeedsLogin state", async () => {
      await setupBackground();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "toggle" });

      expect(nativePort.postMessage).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "Please log in to Tailscale first.",
        level: "info",
        persistent: false,
      });
    });

    it("sends error toast when toggle is clicked during NeedsMachineAuth state", async () => {
      await setupBackground();
      sendNativeMessage({
        status: {
          backendState: "NeedsMachineAuth",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: false,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "toggle" });

      expect(nativePort.postMessage).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "This machine needs admin approval to join the tailnet.",
        level: "error",
        persistent: false,
      });
    });

    it("sends error toast when toggle is clicked during InUseOtherUser state", async () => {
      await setupBackground();
      sendNativeMessage({
        status: {
          backendState: "InUseOtherUser",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: false,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "toggle" });

      expect(nativePort.postMessage).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "Tailscale is in use by another user on this machine.",
        level: "error",
        persistent: false,
      });
    });

    it("handles set-exit-node message", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "set-exit-node", nodeID: "node123" });

      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "set-exit-node",
        nodeID: "node123",
      });
      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({ pendingExitNodeID: "node123" }),
      );
      expect(chrome.storage.local.set).not.toHaveBeenCalledWith({ lastExitNodeID: "node123" });
    });

    it("handles clear-exit-node message", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "clear-exit-node" });

      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "set-exit-node",
        nodeID: "",
      });
      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({ pendingExitNodeID: "" }),
      );
      expect(chrome.storage.local.remove).toHaveBeenCalledWith("lastExitNodeID");
    });

    it.each([true, false])("waits for normal routing before login (existing URL: %s)", async (existingURL) => {
      let reportHealth!: (health: RoutingHealth) => void;
      proxyManager.setRoutingHealthListener = (listener) => { reportHealth = listener; };
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({ status: {
        backendState: "NeedsLogin", running: false, tailnet: null,
        magicDNSSuffix: "", selfNode: null, needsLogin: true,
        browseToURL: existingURL ? "https://login.tailscale.com/auth/xyz" : "",
        exitNode: null, peers: [], prefs: null, health: [], error: null,
      } });
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      nativePort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "disconnect-and-login" });
      expect(proxyManager.apply).toHaveBeenLastCalledWith(expect.objectContaining({
        routingPolicy: expect.objectContaining({ mode: "direct" }),
      }));
      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "login" });
      reportHealth({ status: "blocked", message: "Waiting for settings" });
      expect(chrome.tabs.create).not.toHaveBeenCalled();
      reportHealth({ status: "inactive", message: "" });
      if (existingURL) {
        expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: "https://login.tailscale.com/auth/xyz" });
      } else {
        expect(nativePort.postMessage).toHaveBeenCalledExactlyOnceWith({ cmd: "login" });
      }
    });

    it("cancels a waiting login when the user disconnects", async () => {
      let reportHealth!: (health: RoutingHealth) => void;
      proxyManager.setRoutingHealthListener = (listener) => { reportHealth = listener; };
      await setupBackground();
      sendNativeMessage({ status: {
        backendState: "NeedsLogin", running: false, tailnet: null,
        magicDNSSuffix: "", selfNode: null, needsLogin: true,
        browseToURL: "https://login.tailscale.com/auth/xyz",
        exitNode: null, peers: [], prefs: null, health: [], error: null,
      } });
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "disconnect-and-login" });
      popupPort.onMessage._listeners[0]!({ type: "release-routing" });
      reportHealth({ status: "inactive", message: "" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(popupPort.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({
        type: "toast", message: "Could not restore normal browsing. Check browser routing and try again.",
      }));
    });

    it("does not open login when restoring normal routing times out", async () => {
      let reportHealth!: (health: RoutingHealth) => void;
      proxyManager.setRoutingHealthListener = (listener) => { reportHealth = listener; };
      await setupBackground();
      sendNativeMessage({ status: {
        backendState: "NeedsLogin", running: false, tailnet: null,
        magicDNSSuffix: "", selfNode: null, needsLogin: true,
        browseToURL: "https://login.tailscale.com/auth/xyz",
        exitNode: null, peers: [], prefs: null, health: [], error: null,
      } });
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "disconnect-and-login" });
      reportHealth({ status: "unavailable", message: "Browser rejected settings" });
      await vi.advanceTimersByTimeAsync(5_000);
      reportHealth({ status: "inactive", message: "" });
      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: "toast", message: "Could not restore normal browsing. Check browser routing and try again.",
      }));
      popupPort.onMessage._listeners[0]!({ type: "login" });
      expect(chrome.tabs.create).not.toHaveBeenCalled();
      reportHealth({ status: "inactive", message: "" });
      expect(chrome.tabs.create).toHaveBeenCalledExactlyOnceWith({ url: "https://login.tailscale.com/auth/xyz" });
    });

    it("handles login with valid URL", async () => {
      await setupBackground();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://login.tailscale.com/auth/xyz",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: "https://login.tailscale.com/auth/xyz",
      });
    });

    it("handles login with tailscale.com URL", async () => {
      await setupBackground();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://tailscale.com/a/xyz",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: "https://tailscale.com/a/xyz",
      });
    });

    it("handles login with controlplane URL", async () => {
      await setupBackground();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://controlplane.tailscale.com/a/xyz",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: "https://controlplane.tailscale.com/a/xyz",
      });
    });

    it("does not open arbitrary tailscale subdomain login URLs", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://example.tailscale.com/a/xyz",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });
    });

    it("does not allow alternate login URL ports", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://login.tailscale.com:8443/a/xyz",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });
    });

    it("requests a fresh login URL when none is available", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });
    });

    it("does not send login command when native helper lacks login support", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, version: "0.1.11" },
      });
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(nativePort.postMessage).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "Please update the native helper to request a fresh Tailscale login URL.",
        level: "error",
        persistent: false,
      });
    });

    it("does not send duplicate login requests while waiting for a URL", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "login" });
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(nativePort.postMessage).toHaveBeenCalledTimes(1);
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "Still waiting for Tailscale to return a login URL.",
        level: "info",
        persistent: false,
      });
    });

    it("clears pending login request after timeout", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "login" });

      await vi.advanceTimersByTimeAsync(30_000);

      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "Still waiting for a Tailscale login URL. Please try again.",
        level: "error",
        persistent: false,
      });

      nativePort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "login" });
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });
    });

    it("opens fresh login URL returned after login request", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://login.tailscale.com/a/refreshed",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: "https://login.tailscale.com/a/refreshed",
      });
    });

    it("shows toast when refreshed login URL is invalid", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "login" });

      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://evil.com/phish",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "Could not open the login URL Tailscale returned.",
        level: "error",
        persistent: false,
      });
    });

    it("rejects login with invalid URL", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://evil.com/phish",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      const tabCreateSpy = chrome.tabs.create as ReturnType<typeof vi.fn>;
      tabCreateSpy.mockClear();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });
    });

    it("opens login URL from the configured custom coordination server origin", async () => {
      await setupBackground();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://hs.example.com/register/abcdef",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "https://hs.example.com",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: "https://hs.example.com/register/abcdef",
      });
    });

    it("opens delegated HTTPS login URLs when a custom coordination server is set", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://auth.example.net/login",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "https://hs.example.com",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      (chrome.tabs.create as ReturnType<typeof vi.fn>).mockClear();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: "https://auth.example.net/login",
      });
      expect(nativePort.postMessage).not.toHaveBeenCalled();
    });

    it("rejects non-HTTPS delegated login URLs for HTTPS custom coordination servers", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "http://auth.example.net/login",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "https://hs.example.com",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      (chrome.tabs.create as ReturnType<typeof vi.fn>).mockClear();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });
    });

    it("requests a fresh login URL instead of opening a stale default URL after switching custom servers", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://login.tailscale.com/a/stale",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "https://hs.example.com",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      (chrome.tabs.create as ReturnType<typeof vi.fn>).mockClear();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });
    });

    it("shows login error toast from native host", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "login" });

      sendNativeMessage({
        error: { cmd: "login", message: "failed to start login: no control connection" },
      });

      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "The helper could not start login. Please try again.",
        level: "error",
        persistent: false,
      });

      const tabCreateSpy = chrome.tabs.create as ReturnType<typeof vi.fn>;
      tabCreateSpy.mockClear();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://login.tailscale.com/a/late",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      expect(chrome.tabs.create).not.toHaveBeenCalled();
    });

    it("handles logout message", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "logout" });

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "logout" });
    });

    it("handles set-pref message", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "set-pref",
        key: "exitNodeAllowLANAccess",
        value: true,
      });

      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "set-prefs",
        prefs: { exitNodeAllowLANAccess: true },
      });
    });

    it("forwards controlURL set-pref to native host", async () => {
      await setupBackground();
      advertiseCustomControlURLSupport();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "set-pref",
        key: "controlURL",
        value: "https://hs.example.com",
      });

      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "set-prefs",
        prefs: { controlURL: "https://hs.example.com" },
      });
    });

    it("forwards empty controlURL (revert to default) to native host", async () => {
      await setupBackground();
      advertiseCustomControlURLSupport();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "set-pref",
        key: "controlURL",
        value: "",
      });

      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "set-prefs",
        prefs: { controlURL: "" },
      });
    });

    it("rejects controlURL set-pref when native helper lacks support", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({
        type: "set-pref",
        key: "controlURL",
        value: "https://hs.example.com",
      });

      expect(nativePort.postMessage).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "Please update the native helper to change the coordination server.",
        level: "error",
        persistent: false,
      });
    });

    it("allows reverting controlURL to default even when the helper lacks support", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "set-pref",
        key: "controlURL",
        value: "",
      });

      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "set-prefs",
        prefs: { controlURL: "" },
      });
    });

    it("rejects a malformed controlURL at the background boundary", async () => {
      await setupBackground();
      advertiseCustomControlURLSupport();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({
        type: "set-pref",
        key: "controlURL",
        value: "not a url",
      });

      expect(nativePort.postMessage).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "Enter a valid coordination server URL (http:// or https://).",
        level: "error",
        persistent: false,
      });
    });

    it("keeps waiting for a fresh login URL when a stale default URL arrives for a custom server", async () => {
      await setupBackground();
      advertiseLoginSupport();

      // No browseToURL yet, so the login click asks the host and goes pending.
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });

      (chrome.tabs.create as ReturnType<typeof vi.fn>).mockClear();

      const customPrefs = {
        controlURL: "https://hs.example.com",
        exitNodeID: "",
        exitNodeAllowLANAccess: false,
        corpDNS: true,
        shieldsUp: false,
        advertiseExitNode: false,
      };

      // A stale Tailscale-default login URL must not be opened or error out…
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://login.tailscale.com/a/stale",
          exitNode: null,
          peers: [],
          prefs: customPrefs,
          health: [],
          error: null,
        },
      });
      expect(chrome.tabs.create).not.toHaveBeenCalled();

      // …and the next, valid custom-origin URL opens (proving we stayed pending).
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://hs.example.com/register/fresh",
          exitNode: null,
          peers: [],
          prefs: customPrefs,
          health: [],
          error: null,
        },
      });
      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: "https://hs.example.com/register/fresh",
      });
    });

    it("errors instead of spinning when an invalid custom login URL arrives", async () => {
      await setupBackground();
      advertiseLoginSupport();

      // No browseToURL yet, so the login click asks the host and goes pending.
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });
      popupPort.postMessage.mockClear();

      // A custom-origin login URL that is not openable (mixed-content http on an
      // https control server) is genuinely invalid — not a stale default that
      // will be superseded — so it must surface an error rather than stay
      // pending until the timeout.
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "http://hs.example.com/register",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "https://hs.example.com",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "toast",
        message: "Could not open the login URL Tailscale returned.",
        level: "error",
        persistent: false,
      });
    });

    it("does not open the stale login URL after switching coordination servers", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) },
          port: 1055,
          pid: 1234,
          version: "0.1.11",
          supportsLogin: true,
          supportsCustomControlURL: true,
        },
      });
      // Seed a default-server login URL into state (controlURL still default).
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "https://login.tailscale.com/a/old",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "set-pref",
        key: "controlURL",
        value: "https://hs.example.com",
      });

      (chrome.tabs.create as ReturnType<typeof vi.fn>).mockClear();
      nativePort.postMessage.mockClear();

      // Clicking Log In before the host replies must not open the stale default
      // URL; it should request a fresh one for the new server instead.
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });
    });

    it("clears the saved exit node when the coordination server changes", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, version: "0.1.11", supportsCustomControlURL: true },
      });
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      (chrome.storage.local.remove as ReturnType<typeof vi.fn>).mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "set-pref",
        key: "controlURL",
        value: "https://hs.example.com",
      });

      // Saved node is kept until the host actually confirms the new server, so
      // a rolled-back switch can't lose it.
      expect(chrome.storage.local.remove).not.toHaveBeenCalled();

      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "https://hs.example.com",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      expect(chrome.storage.local.remove).toHaveBeenCalledWith("lastExitNodeID");
    });

    it("keeps the saved exit node when the host rolls a server switch back", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, version: "0.1.11", supportsCustomControlURL: true },
      });
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      (chrome.storage.local.remove as ReturnType<typeof vi.fn>).mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "set-pref",
        key: "controlURL",
        value: "https://hs.example.com",
      });

      // Host rejects/rolls back: the next status still reports the old server.
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      expect(chrome.storage.local.remove).not.toHaveBeenCalled();
    });

    it("keeps the saved exit node when re-saving the same coordination server", async () => {
      await setupBackground();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) }, port: 1055, pid: 1234, version: "0.1.11", supportsCustomControlURL: true },
      });
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: {
            controlURL: "https://hs.example.com",
            exitNodeID: "",
            exitNodeAllowLANAccess: false,
            corpDNS: true,
            shieldsUp: false,
            advertiseExitNode: false,
          },
          health: [],
          error: null,
        },
      });

      (chrome.storage.local.remove as ReturnType<typeof vi.fn>).mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "set-pref",
        key: "controlURL",
        value: "https://hs.example.com",
      });

      expect(chrome.storage.local.remove).not.toHaveBeenCalled();
    });

    it("handles switch-profile message", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "switch-profile", profileID: "prof2" });

      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "switch-profile",
        profileID: "prof2",
      });
    });

    it("handles new-profile message", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "new-profile" });

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "new-profile" });
    });

    it("restores routing when returning from an empty profile to the same saved account", async () => {
      (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        profileId: "test-id", autoConnectOnStart: true,
      });
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({ init: {} });
      const original: NonNullable<NativeReply["status"]> = {
        backendState: "Running", running: true, needsLogin: false,
        tailnet: "example.ts.net", magicDNSSuffix: "example.ts.net",
        selfNode: { ...makePeer(), id: "saved-self", keyExpiry: null },
        browseToURL: "", exitNode: null, peers: [], health: [], error: null,
        prefs: { exitNodeID: "", exitNodeAllowLANAccess: false, corpDNS: true, shieldsUp: false },
      };
      const savedProfile = { id: "saved", name: "Original account" };
      sendNativeMessage({ profiles: { current: savedProfile, profiles: [savedProfile] } });
      sendNativeMessage({ status: original });
      expect(proxyManager.apply).toHaveBeenLastCalledWith(expect.objectContaining({
        routingPolicy: expect.objectContaining({ mode: "active" }),
      }));
      const popup = createPopupPort();
      connectListeners[0]!(popup);
      popup.onMessage._listeners[0]!({ type: "new-profile" });
      sendNativeMessage({ status: original });
      expect(proxyManager.apply).toHaveBeenLastCalledWith(expect.objectContaining({
        routingPolicy: expect.objectContaining({ mode: "blocked", blockAll: true }),
      }));
      sendNativeMessage({ profiles: { current: { id: "", name: "" }, profiles: [savedProfile] } });
      sendNativeMessage({ status: {
        ...original, backendState: "NeedsLogin", running: false, needsLogin: true,
        selfNode: null, prefs: null,
      } });
      popup.onMessage._listeners[0]!({ type: "switch-profile", profileID: savedProfile.id });
      expect(proxyManager.apply).toHaveBeenLastCalledWith(expect.objectContaining({
        routingPolicy: expect.objectContaining({ mode: "blocked", blockAll: true }),
      }));
      sendNativeMessage({ profiles: { current: savedProfile, profiles: [savedProfile] } });
      sendNativeMessage({ status: original });
      expect(proxyManager.apply).toHaveBeenLastCalledWith(expect.objectContaining({
        routingPolicy: expect.objectContaining({ mode: "active", selectedExitNodeID: null }),
      }));
    });

    it("does not duplicate the initial profile request when Running arrives first", async () => {
      await setupBackground();
      sendNativeMessage({ init: {} });
      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "list-profiles",
      });
      nativePort.postMessage.mockClear();

      sendNativeMessage({
        status: {
          backendState: "Running",
          running: true,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: false,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      expect(nativePort.postMessage).not.toHaveBeenCalledWith({
        cmd: "list-profiles",
      });
    });

    it("retries the initial profile request after a host error", async () => {
      await setupBackground();
      sendNativeMessage({ init: {} });
      sendNativeMessage({
        error: { cmd: "list-profiles", message: "temporary failure" },
      });
      nativePort.postMessage.mockClear();

      sendNativeMessage({
        status: {
          backendState: "Running",
          running: true,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: false,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      expect(
        nativePort.postMessage.mock.calls.filter(
          ([message]) => (message as { cmd?: string }).cmd === "list-profiles",
        ),
      ).toHaveLength(1);
    });

    it("refreshes an empty profile after its login reaches Running", async () => {
      await setupBackground();
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "new-profile" });

      sendNativeMessage({
        profiles: {
          current: { id: "", name: "" },
          profiles: [{ id: "old", name: "Old account" }],
        },
      });
      nativePort.postMessage.mockClear();

      const status = (
        backendState: TailscaleState["backendState"],
      ): NonNullable<NativeReply["status"]> => ({
        backendState,
        running: backendState === "Running",
        tailnet: null,
        magicDNSSuffix: "",
        selfNode: null,
        needsLogin: backendState === "NeedsLogin",
        browseToURL: "",
        exitNode: null,
        peers: [],
        prefs: null,
        health: [],
        error: null,
      });
      const profileRefreshes = () =>
        nativePort.postMessage.mock.calls.filter(
          ([message]) => (message as { cmd?: string }).cmd === "list-profiles",
        );

      sendNativeMessage({ status: status("NeedsLogin") });
      expect(profileRefreshes()).toHaveLength(0);

      sendNativeMessage({ status: status("Running") });
      sendNativeMessage({ status: status("Running") });
      expect(profileRefreshes()).toHaveLength(1);

      sendNativeMessage({
        profiles: {
          current: { id: "new", name: "New account" },
          profiles: [
            { id: "old", name: "Old account" },
            { id: "new", name: "New account" },
          ],
        },
      });
      nativePort.postMessage.mockClear();
      sendNativeMessage({ status: status("Running") });
      expect(profileRefreshes()).toHaveLength(0);
    });

    describe("profile refresh after reauthentication", () => {
      const oldProfiles: NonNullable<NativeReply["profiles"]> = {
        current: { id: "old", name: "Old account" },
        profiles: [{ id: "old", name: "Old account" }],
      };
      const newProfiles: NonNullable<NativeReply["profiles"]> = {
        current: { id: "new", name: "New account" },
        profiles: [{ id: "new", name: "New account" }],
      };

      function status(
        backendState: TailscaleState["backendState"],
        controlURL = "",
      ): NativeReply {
        return {
          status: {
            backendState,
            running: backendState === "Running",
            tailnet: null,
            magicDNSSuffix: "",
            selfNode: null,
            needsLogin: backendState === "NeedsLogin",
            browseToURL: "",
            exitNode: null,
            peers: [],
            prefs: {
              controlURL,
              corpDNS: true,
              exitNodeID: "",
              exitNodeAllowLANAccess: false,
              shieldsUp: false,
              advertiseExitNode: false,
            },
            health: [],
            error: null,
          },
        };
      }

      function profileRefreshes() {
        return nativePort.postMessage.mock.calls.filter(
          ([message]) => (message as { cmd?: string }).cmd === "list-profiles",
        );
      }

      beforeEach(async () => {
        await setupBackground();
        advertiseCustomControlURLSupport();
        sendNativeMessage({ profiles: oldProfiles });
        sendNativeMessage(status("Running"));
        nativePort.postMessage.mockClear();
      });

      it.each([
        "logout",
        "requested control-server change",
        "confirmed control-server change",
        "NeedsLogin",
      ])("refreshes a populated profile after %s", (transition) => {
        const popupPort = createPopupPort();
        connectListeners[0]!(popupPort);
        let controlURL = "";
        if (transition === "logout") {
          popupPort.onMessage._listeners[0]!({ type: "logout" });
        } else if (transition === "requested control-server change") {
          popupPort.onMessage._listeners[0]!({
            type: "set-pref",
            key: "controlURL",
            value: "https://hs.example.com",
          });
        } else if (transition === "confirmed control-server change") {
          controlURL = "https://hs.example.com";
        } else {
          sendNativeMessage(status("NeedsLogin"));
          // The saved profile may still have its old ID before reauthentication.
          sendNativeMessage({ profiles: oldProfiles });
          sendNativeMessage(status("Starting"));
        }
        expect(profileRefreshes()).toHaveLength(0);

        sendNativeMessage(status("Running", controlURL));
        sendNativeMessage(status("Running", controlURL));
        expect(profileRefreshes()).toHaveLength(1);

        sendNativeMessage({ profiles: newProfiles });
        expect(popupPort.postMessage).toHaveBeenLastCalledWith({
          type: "state",
          state: expect.objectContaining({
            currentProfile: newProfiles.current,
            profiles: newProfiles.profiles,
          }),
        });
        sendNativeMessage(status("Running", controlURL));
        expect(profileRefreshes()).toHaveLength(1);
      });

      it.each([oldProfiles, { ...oldProfiles, current: { id: "", name: "" } }])(
        "refreshes after a pre-login request returns late: %j",
        (staleProfiles) => {
          sendNativeMessage({ init: {} });
          expect(profileRefreshes()).toHaveLength(1);

          sendNativeMessage(status("NeedsLogin"));
          sendNativeMessage(status("Running"));
          expect(profileRefreshes()).toHaveLength(1);

          sendNativeMessage({ profiles: staleProfiles });
          expect(profileRefreshes()).toHaveLength(2);
          sendNativeMessage({ profiles: newProfiles });
          sendNativeMessage(status("Running"));
          expect(profileRefreshes()).toHaveLength(2);
        },
      );

      it("keeps the refresh pending when the initial request is sent during login", () => {
        sendNativeMessage(status("NeedsLogin"));
        sendNativeMessage({ init: {} });
        sendNativeMessage(status("Running"));
        expect(profileRefreshes()).toHaveLength(1);

        sendNativeMessage({ profiles: oldProfiles });
        expect(profileRefreshes()).toHaveLength(2);
        sendNativeMessage({ profiles: newProfiles });
        sendNativeMessage(status("Running"));
        expect(profileRefreshes()).toHaveLength(2);
      });

      it("retries a failed refresh while Running without another status", async () => {
        sendNativeMessage(status("NeedsLogin"));
        sendNativeMessage(status("Running"));
        expect(profileRefreshes()).toHaveLength(1);

        sendNativeMessage({
          error: { cmd: "list-profiles", message: "temporary failure" },
        });
        await vi.advanceTimersByTimeAsync(999);
        expect(profileRefreshes()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(profileRefreshes()).toHaveLength(2);
        sendNativeMessage({ profiles: newProfiles });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(profileRefreshes()).toHaveLength(2);
      });

      it("bounds repeated profile refresh retries", async () => {
        sendNativeMessage(status("NeedsLogin"));
        sendNativeMessage(status("Running"));
        expect(profileRefreshes()).toHaveLength(1);

        for (const [index, delayMs] of [1_000, 3_000, 10_000].entries()) {
          sendNativeMessage({
            error: { cmd: "list-profiles", message: "temporary failure" },
          });
          await vi.advanceTimersByTimeAsync(delayMs);
          expect(profileRefreshes()).toHaveLength(index + 2);
        }

        sendNativeMessage({
          error: { cmd: "list-profiles", message: "temporary failure" },
        });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(profileRefreshes()).toHaveLength(4);
      });

      it("does not refresh profiles when reconnecting the same account", () => {
        sendNativeMessage(status("Stopped"));
        sendNativeMessage(status("Starting"));
        sendNativeMessage(status("Running"));
        expect(profileRefreshes()).toHaveLength(0);
      });
    });

    it("handles delete-profile message", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "delete-profile", profileID: "prof1" });

      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "delete-profile",
        profileID: "prof1",
      });
    });

    it("handles send-file message", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "send-file",
        targetNodeID: "node1",
        name: "test.txt",
        size: 100,
        dataBase64: "dGVzdA==",
      });

      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "send-file",
        nodeID: "node1",
        fileName: "test.txt",
        fileData: "dGVzdA==",
        fileSize: 100,
      });
    });

    it("handles suggest-exit-node message", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "suggest-exit-node" });

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "suggest-exit-node" });
    });

    it("handles open-admin message", async () => {
      await setupBackground();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "open-admin" });

      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: "https://login.tailscale.com/admin",
      });
    });

    it("handles open-web-client message", async () => {
      await setupBackground();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "open-web-client" });

      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: "http://100.100.100.100",
      });
    });

    it("removes popup port on disconnect", async () => {
      await setupBackground();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();

      // Disconnect popup
      popupPort.onDisconnect._listeners[0]!(popupPort);

      // Trigger state change - disconnected popup should not receive it
      sendNativeMessage({ init: {} });
      expect(popupPort.postMessage).not.toHaveBeenCalled();
    });
  });

  describe("auth key login", () => {
    const authKey = "tskey-auth-kSecretValue-0123456789";
    const needsLoginStatus: NativeReply = {
      status: {
        backendState: "NeedsLogin", running: false, tailnet: null,
        magicDNSSuffix: "", selfNode: null, needsLogin: true, browseToURL: "",
        exitNode: null, peers: [], prefs: null, health: [], error: null,
      },
    };

    function advertiseAuthKeySupport() {
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) },
          port: 1055,
          pid: 1234,
          version: "0.1.16",
          supportsLogin: true,
          supportsAuthKeyLogin: true,
        },
      });
    }

    it("forwards a trimmed key to the helper without storing or echoing it", async () => {
      await setupBackground();
      advertiseAuthKeySupport();
      sendNativeMessage(needsLoginStatus);
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      vi.mocked(nativePort.postMessage).mockClear();

      popupPort.onMessage._listeners[0]!({ type: "login-auth-key", authKey: `  ${authKey}\n` });

      expect(nativePort.postMessage).toHaveBeenCalledExactlyOnceWith({ cmd: "login-auth-key", authKey });
      expect(chrome.tabs.create).not.toHaveBeenCalled();
      expect(JSON.stringify(popupPort.postMessage.mock.calls)).not.toContain(authKey);
      expect(JSON.stringify(vi.mocked(chrome.storage.local.set).mock.calls)).not.toContain(authKey);
      expect(JSON.stringify(vi.mocked(chrome.storage.session.set).mock.calls)).not.toContain(authKey);
      expect(popupPort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: "toast", message: "Signing in with the auth key…",
      }));
    });

    it("asks for a helper update when the helper lacks key login", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage(needsLoginStatus);
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      vi.mocked(nativePort.postMessage).mockClear();

      popupPort.onMessage._listeners[0]!({ type: "login-auth-key", authKey });

      expect(nativePort.postMessage).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: "toast", message: "Please update the native helper to sign in with an auth key.",
      }));
    });

    it("ignores a key unless the profile needs login", async () => {
      await setupBackground();
      advertiseAuthKeySupport();
      sendNativeMessage({ status: { ...needsLoginStatus.status!, backendState: "Stopped", needsLogin: false } });
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      vi.mocked(nativePort.postMessage).mockClear();

      popupPort.onMessage._listeners[0]!({ type: "login-auth-key", authKey });

      expect(nativePort.postMessage).not.toHaveBeenCalled();
    });

    it("rejects an empty key without contacting the helper", async () => {
      await setupBackground();
      advertiseAuthKeySupport();
      sendNativeMessage(needsLoginStatus);
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      vi.mocked(nativePort.postMessage).mockClear();

      popupPort.onMessage._listeners[0]!({ type: "login-auth-key", authKey: "   " });

      expect(nativePort.postMessage).not.toHaveBeenCalled();
      expect(popupPort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: "toast", message: "Enter an auth key.",
      }));
    });

    it("shows a key-specific error when the helper reports a rejection", async () => {
      await setupBackground();
      advertiseAuthKeySupport();
      sendNativeMessage(needsLoginStatus);
      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);

      sendNativeMessage({ error: { cmd: "login-auth-key", message: "coordination server rejected the auth key: invalid key" } });

      expect(popupPort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: "toast", message: "Sign-in with the auth key failed. Check the key and try again.",
      }));
    });
  });

  describe("exit node restoration", () => {
    it("does not restore an unscoped legacy exit node into an unknown account", async () => {
      (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        profileId: "test-id",
        lastExitNodeID: "saved-exit-node",
      });

      await setupBackground();
      nativePort.postMessage.mockClear();

      sendNativeMessage({
        status: {
          backendState: "Running",
          running: true,
          tailnet: "t",
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: false,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      // Let storage.get promise resolve
      await vi.advanceTimersByTimeAsync(0);

      expect(nativePort.postMessage).not.toHaveBeenCalledWith({
        cmd: "set-exit-node",
        nodeID: "saved-exit-node",
      });
    });

    it("does not restore exit node if already has one", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      sendNativeMessage({
        status: {
          backendState: "Running",
          running: true,
          tailnet: "t",
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: false,
          browseToURL: "",
          exitNode: { id: "current-exit", hostname: "exit", dnsName: "exit.example.ts.net.", location: null, online: true },
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      await vi.advanceTimersByTimeAsync(0);

      // Should not have called set-exit-node
      expect(nativePort.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ cmd: "set-exit-node" })
      );
    });
  });

  describe("native host state change", () => {
    it("settles on unavailable rather than a contradictory reconnecting state", async () => {
      await setupBackground();
      setChromeLastError({
        message: "Specified native messaging host not found",
      });

      nativePort.onDisconnect._listeners[0]!(nativePort);

      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          hostConnected: false,
          helperFailure: expect.objectContaining({
            kind: "helper-unavailable",
          }),
          reconnecting: false,
        }),
      );
      setChromeLastError(undefined);
    });

    it("does not overwrite a helper-reported startup error with a later disconnect", async () => {
      await setupBackground();
      sendNativeMessage({
        init: {
          error:
            "startup failed at /home/alice/private https://control.example.test",
        },
      });
      setChromeLastError({ message: "port closed" });

      nativePort.onDisconnect._listeners[0]!(nativePort);

      expect(proxyManager.apply).toHaveBeenLastCalledWith(
        expect.objectContaining({
          hostConnected: false,
          helperFailure: {
            kind: "helper-reported-error",
            diagnosticCode: "helper-init-error",
            diagnosticMessage:
              "startup failed at [redacted-home]/private [redacted-url]",
          },
          reconnecting: false,
        }),
      );
      setChromeLastError(undefined);
    });

    it("clears state when disconnected", async () => {
      await setupBackground();

      // Simulate native host connection established
      sendNativeMessage({ pong: {} });

      // Simulate disconnect
      nativePort.onDisconnect._listeners[0]!(nativePort);

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({
          hostConnected: false,
          initialized: false,
          proxyPort: null,
          proxyEnabled: false,
        })
      );
    });

    it("clears pending login request when disconnected", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();
      nativePort.postMessage.mockClear();
      popupPort.onMessage._listeners[0]!({ type: "login" });
      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });

      nativePort.onDisconnect._listeners[0]!(nativePort);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(popupPort.postMessage).not.toHaveBeenCalledWith({
        type: "toast",
        message: "Still waiting for a Tailscale login URL. Please try again.",
        level: "error",
        persistent: false,
      });

      nativePort.postMessage.mockClear();
      sendNativeMessage({
        procRunning: { proxyAuth: { version: 1, username: "tailchrome", password: "a".repeat(52) },
          port: 1055,
          pid: 1234,
          version: "0.1.11",
          supportsLogin: true,
        },
      });
      sendNativeMessage({
        status: {
          backendState: "NeedsLogin",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: true,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      });
      popupPort.onMessage._listeners[0]!({ type: "login" });

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "login" });
    });
  });

  describe("domain split", () => {
    it("restores saved domainSplit from storage on startup", async () => {
      (chrome.storage.local.get as unknown as ReturnType<typeof vi.fn>) = vi
        .fn()
        .mockImplementation((key: string) => {
          if (key === "domainSplitConfig") {
            return Promise.resolve({
              domainSplitConfig: {
                mode: "only",
                domains: ["teams.microsoft.com"],
              },
            });
          }
          return Promise.resolve({ profileId: "test-id" });
        });

      await setupBackground();
      await vi.advanceTimersByTimeAsync(0);

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({
          domainSplit: {
            mode: "only",
            domains: ["teams.microsoft.com"],
          },
        }),
      );
    });

    it("updates state when domainSplit storage changes", async () => {
      await setupBackground();
      await vi.advanceTimersByTimeAsync(0);

      const listeners = (chrome.storage.onChanged as unknown as {
        _listeners: Array<
          (changes: Record<string, { newValue?: unknown }>, area: string) => void
        >;
      })._listeners;
      const listener = listeners[listeners.length - 1]!;

      (proxyManager.apply as ReturnType<typeof vi.fn>).mockClear();
      await listener(
        {
          domainSplitConfig: {
            newValue: {
              mode: "bypass",
              domains: ["outlook.office.com"],
            },
          },
        },
        "local",
      );

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({
          domainSplit: {
            mode: "bypass",
            domains: ["outlook.office.com"],
          },
        }),
      );
    });

    it("ignores no-op storage changes", async () => {
      (chrome.storage.local.get as unknown as ReturnType<typeof vi.fn>) = vi
        .fn()
        .mockImplementation((key: string) => {
          if (key === "domainSplitConfig") {
            return Promise.resolve({
              domainSplitConfig: {
                mode: "bypass",
                domains: ["example.com"],
              },
            });
          }
          return Promise.resolve({ profileId: "test-id" });
        });

      await setupBackground();
      await vi.advanceTimersByTimeAsync(0);

      const listeners = (chrome.storage.onChanged as unknown as {
        _listeners: Array<
          (changes: Record<string, { newValue?: unknown }>, area: string) => void
        >;
      })._listeners;
      const listener = listeners[listeners.length - 1]!;

      (proxyManager.apply as ReturnType<typeof vi.fn>).mockClear();
      await listener(
        {
          domainSplitConfig: {
            newValue: { mode: "bypass", domains: ["example.com"] },
          },
        },
        "local",
      );
      expect(proxyManager.apply).not.toHaveBeenCalled();
    });

    it("handles set-domain-split popup message", async () => {
      await setupBackground();
      await vi.advanceTimersByTimeAsync(0);
      (chrome.storage.local.set as ReturnType<typeof vi.fn>).mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({
        type: "set-domain-split",
        config: { mode: "only", domains: ["WORK.example.com", "bad domain"] },
      });

      await vi.advanceTimersByTimeAsync(0);

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({
          domainSplit: {
            mode: "only",
            domains: ["work.example.com"],
          },
        }),
      );
      expect(chrome.storage.local.set).toHaveBeenCalledWith({
        domainSplitConfig: {
          mode: "only",
          domains: ["work.example.com"],
        },
      });
    });
  });

  describe("auto-connect on start", () => {
    function stoppedStatus(): NativeReply {
      return {
        status: {
          backendState: "Stopped",
          running: false,
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: false,
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      };
    }

    function statusWith(backendState: TailscaleState["backendState"]): NativeReply {
      return {
        status: {
          backendState,
          running: backendState === "Running",
          tailnet: null,
          magicDNSSuffix: "",
          selfNode: null,
          needsLogin: backendState === "NeedsLogin",
          browseToURL: "",
          exitNode: null,
          peers: [],
          prefs: null,
          health: [],
          error: null,
        },
      };
    }

    it("sends `up` once when status is Stopped and pref is on", async () => {
      (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        profileId: "test-id",
        autoConnectOnStart: true,
      });

      await setupBackground();
      nativePort.postMessage.mockClear();

      sendNativeMessage(stoppedStatus());
      await vi.advanceTimersByTimeAsync(0);

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "up" });
      expect(chrome.storage.session.set).toHaveBeenCalledWith({
        autoConnectHandled: true,
      });
    });

    it("sends `up` if status arrives before the pref finishes hydrating", async () => {
      let resolveAutoConnectPref!: (value: Record<string, unknown>) => void;
      const autoConnectPref = new Promise<Record<string, unknown>>((resolve) => {
        resolveAutoConnectPref = resolve;
      });
      (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockImplementation(
        (key: string) => {
          if (key === "autoConnectOnStart") return autoConnectPref;
          if (key === "profileId") {
            return Promise.resolve({ profileId: "test-id" });
          }
          return Promise.resolve({});
        },
      );
      // Give the startup wantRunning resolution a recorded session intent so
      // its own read of the (still-hydrating) pref is short-circuited and connect()
      // isn't blocked on `autoConnectPref` before this test resolves it — the
      // pending-pref scenario under test is the separate store-hydration read.
      (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        desiredWantRunning: true,
      });

      await setupBackground();
      nativePort.postMessage.mockClear();

      sendNativeMessage(stoppedStatus());
      await vi.advanceTimersByTimeAsync(0);
      expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "up" });

      resolveAutoConnectPref({ autoConnectOnStart: true });
      await vi.advanceTimersByTimeAsync(0);

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "up" });
      expect(chrome.storage.session.set).toHaveBeenCalledWith({
        autoConnectHandled: true,
      });
    });

    it("fires for NoState the same as Stopped", async () => {
      (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        profileId: "test-id",
        autoConnectOnStart: true,
      });

      await setupBackground();
      nativePort.postMessage.mockClear();

      sendNativeMessage(statusWith("NoState"));
      await vi.advanceTimersByTimeAsync(0);

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "up" });
    });

    it("does not send `up` when the session flag is already set", async () => {
      (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        profileId: "test-id",
        autoConnectOnStart: true,
      });
      (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        autoConnectHandled: true,
      });

      await setupBackground();
      nativePort.postMessage.mockClear();

      sendNativeMessage(stoppedStatus());
      await vi.advanceTimersByTimeAsync(0);

      expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "up" });
    });

    it("does not send `up` when the pref is off", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();
      // setupBackground() itself records the (off) pref as the session intent
      // via the startup wantRunning resolution; clear that so this assertion
      // is only about the auto-connect decision under test.
      (chrome.storage.session.set as ReturnType<typeof vi.fn>).mockClear();

      sendNativeMessage(stoppedStatus());
      await vi.advanceTimersByTimeAsync(0);

      expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "up" });
      expect(chrome.storage.session.set).not.toHaveBeenCalled();
    });

    for (const skipState of [
      "NeedsLogin",
      "NeedsMachineAuth",
      "InUseOtherUser",
      "Starting",
      "Running",
    ] as const) {
      it(`does not send \`up\` when status is ${skipState}`, async () => {
        (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          profileId: "test-id",
          autoConnectOnStart: true,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        sendNativeMessage(statusWith(skipState));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "up" });
      });
    }

    it("marks the session flag when the user manually disconnects from Running", async () => {
      await setupBackground();
      sendNativeMessage(statusWith("Running"));
      nativePort.postMessage.mockClear();
      (chrome.storage.session.set as ReturnType<typeof vi.fn>).mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "toggle" });
      await vi.advanceTimersByTimeAsync(0);

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "down" });
      expect(chrome.storage.session.set).toHaveBeenCalledWith({
        autoConnectHandled: true,
      });
    });

    it("does not mark the session flag when manually connecting from Stopped", async () => {
      await setupBackground();
      (chrome.storage.session.set as ReturnType<typeof vi.fn>).mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "toggle" });
      await vi.advanceTimersByTimeAsync(0);

      // A manual connect from Stopped does record the desired-running intent
      // (see "writes desiredWantRunning: true on toggle-connect" below), but
      // it must not mark the auto-connect-handled flag — that's reserved for
      // an explicit disconnect overriding a future auto-connect.
      expect(chrome.storage.session.set).not.toHaveBeenCalledWith({
        autoConnectHandled: true,
      });
    });

    it("writes desiredWantRunning: true to session storage on toggle-connect", async () => {
      await setupBackground();
      (chrome.storage.session.set as ReturnType<typeof vi.fn>).mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "toggle" });
      await vi.advanceTimersByTimeAsync(0);

      expect(chrome.storage.session.set).toHaveBeenCalledWith({
        desiredWantRunning: true,
      });
    });

    it("writes desiredWantRunning: false to session storage on toggle-disconnect", async () => {
      await setupBackground();
      sendNativeMessage(statusWith("Running"));
      (chrome.storage.session.set as ReturnType<typeof vi.fn>).mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "toggle" });
      await vi.advanceTimersByTimeAsync(0);

      expect(chrome.storage.session.set).toHaveBeenCalledWith({
        desiredWantRunning: false,
      });
    });

    it("writes desiredWantRunning: true to session storage on login", async () => {
      await setupBackground();
      (chrome.storage.session.set as ReturnType<typeof vi.fn>).mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "login" });
      await vi.advanceTimersByTimeAsync(0);

      // The intent is recorded even when the login request itself can't
      // proceed (default state has no login URL and no helper support).
      expect(chrome.storage.session.set).toHaveBeenCalledWith({
        desiredWantRunning: true,
      });
    });

    it("set-auto-connect-on-start persists to storage and broadcasts state", async () => {
      await setupBackground();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.postMessage.mockClear();

      popupPort.onMessage._listeners[0]!({
        type: "set-auto-connect-on-start",
        value: true,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(chrome.storage.local.set).toHaveBeenCalledWith({
        autoConnectOnStart: true,
      });
      expect(popupPort.postMessage).toHaveBeenCalledWith({
        type: "state",
        state: expect.objectContaining({ autoConnectOnStart: true }),
      });
    });

    it("hydrates autoConnectOnStart from storage on startup", async () => {
      (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        profileId: "test-id",
        autoConnectOnStart: true,
      });

      await setupBackground();
      await vi.advanceTimersByTimeAsync(0);

      expect(proxyManager.apply).toHaveBeenCalledWith(
        expect.objectContaining({ autoConnectOnStart: true }),
      );
    });

    describe("auto-disconnect fallback", () => {
      function countDownCalls(): number {
        return nativePort.postMessage.mock.calls.filter(
          (call) => (call[0] as { cmd: string }).cmd === "down",
        ).length;
      }

      it("sends `down` when the node comes up Running against a stay-down intent", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          desiredWantRunning: false,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "down" });
      });

      it("sends `down` when the node comes up Starting against a stay-down intent", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          desiredWantRunning: false,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        sendNativeMessage(statusWith("Starting"));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "down" });
      });

      it("does not send `down` when the recorded intent is to run", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          desiredWantRunning: true,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "down" });
      });

      it("sends `down` when the startup resolution said stay-down but no session record landed", async () => {
        // Default mocks: empty session storage, pref off. The resolved
        // stay-down decision is held in memory for the whole background
        // lifetime, so the fallback still works when the session-storage
        // cache write is lost (or the API is missing entirely).
        await setupBackground();
        nativePort.postMessage.mockClear();

        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "down" });
      });

      it("does not send `down` when the intent could not be resolved at all", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockRejectedValue(
          new Error("session storage unavailable"),
        );

        await setupBackground();
        nativePort.postMessage.mockClear();

        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "down" });
      });

      it("still sends `down` when a popup connected but the user took no action", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          desiredWantRunning: false,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        // Opening the popup to glance at status says nothing about whether
        // the node should run; only a recorded decision does.
        const popupPort = createPopupPort();
        connectListeners[0]!(popupPort);

        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "down" });
      });

      it("does not send `down` after the user connects from the popup", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          desiredWantRunning: false,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        const popupPort = createPopupPort();
        connectListeners[0]!(popupPort);
        // Default state is NoState, so the toggle sends `up` and records the
        // new decision synchronously — the states that follow it must never
        // be "corrected" back down.
        popupPort.onMessage._listeners[0]!({ type: "toggle" });
        await vi.advanceTimersByTimeAsync(0);

        sendNativeMessage(statusWith("Starting"));
        await vi.advanceTimersByTimeAsync(0);
        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "up" });
        expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "down" });
      });

      it("corrects again when a respawned host auto-ups against the same intent", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          desiredWantRunning: false,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);
        expect(countDownCalls()).toBe(1);

        // Helper crash: the port drops and the backoff loop respawns a fresh
        // host process, which force-starts the node again at init.
        nativePort.onDisconnect._listeners[0]!(nativePort);
        await vi.advanceTimersByTimeAsync(1_000);

        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(countDownCalls()).toBe(2);
      });

      it("sends `down` only once across repeated qualifying statuses", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          desiredWantRunning: false,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);
        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(countDownCalls()).toBe(1);
      });

      it("does not send `down` against a profile the user just switched to", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          desiredWantRunning: false,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        // The stay-down decision was made for the previous profile; the
        // switched-to profile's own saved prefs may legitimately bring the
        // node up (e.g. it was running when the browser last quit).
        const popupPort = createPopupPort();
        connectListeners[0]!(popupPort);
        popupPort.onMessage._listeners[0]!({
          type: "switch-profile",
          profileID: "other-profile",
        });
        await vi.advanceTimersByTimeAsync(0);

        sendNativeMessage(statusWith("Starting"));
        await vi.advanceTimersByTimeAsync(0);
        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).toHaveBeenCalledWith({
          cmd: "switch-profile",
          profileID: "other-profile",
        });
        expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "down" });
        // The stale decision is also dropped from storage so a later host
        // respawn or update restore doesn't apply it to the new profile.
        expect(chrome.storage.session.remove).toHaveBeenCalledWith(
          "desiredWantRunning",
        );
        expect(chrome.storage.local.remove).toHaveBeenCalledWith(
          "lastSessionWantRunning",
        );
      });

      it("blocks while deleting the current profile and ignores unrelated command errors", async () => {
        await setupBackground();
        sendNativeMessage({
          profiles: {
            current: { id: "p1", name: "A" },
            profiles: [{ id: "p1", name: "A" }],
          },
        });
        const popupPort = createPopupPort();
        connectListeners[0]!(popupPort);
        popupPort.onMessage._listeners[0]!({ type: "delete-profile", profileID: "p1" });
        expect(proxyManager.apply).toHaveBeenLastCalledWith(expect.objectContaining({
          routingPolicy: expect.objectContaining({ mode: "blocked", blockAll: true }),
        }));
        sendNativeMessage({ error: { cmd: "set-prefs", message: "Earlier preference update failed" } });
        expect(proxyManager.apply).toHaveBeenLastCalledWith(expect.objectContaining({
          routingPolicy: expect.objectContaining({ mode: "blocked", blockAll: true }),
        }));
      });

      it("keeps the stay-down intent when deleting a non-current profile", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          desiredWantRunning: false,
        });

        await setupBackground();
        sendNativeMessage({
          profiles: {
            current: { id: "p1", name: "A" },
            profiles: [
              { id: "p1", name: "A" },
              { id: "p2", name: "B" },
            ],
          },
        });
        nativePort.postMessage.mockClear();

        const popupPort = createPopupPort();
        connectListeners[0]!(popupPort);
        popupPort.onMessage._listeners[0]!({
          type: "delete-profile",
          profileID: "p2",
        });
        await vi.advanceTimersByTimeAsync(0);

        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        // The current profile is untouched, so its decision stays in force
        // and the fallback still corrects an unwanted auto-up.
        expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "down" });
      });

      it("lets a decision made right after a profile switch supersede the queued clear", async () => {
        (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          desiredWantRunning: false,
        });

        await setupBackground();
        (chrome.storage.session.set as ReturnType<typeof vi.fn>).mockClear();
        (chrome.storage.session.remove as ReturnType<typeof vi.fn>).mockClear();

        const popupPort = createPopupPort();
        connectListeners[0]!(popupPort);
        popupPort.onMessage._listeners[0]!({
          type: "switch-profile",
          profileID: "other-profile",
        });
        // Default state is NoState, so the toggle sends `up` and records a
        // fresh decision before the queued intent clear has run.
        popupPort.onMessage._listeners[0]!({ type: "toggle" });
        await vi.advanceTimersByTimeAsync(0);

        expect(chrome.storage.session.remove).not.toHaveBeenCalled();
        expect(chrome.storage.session.set).toHaveBeenCalledWith({
          desiredWantRunning: true,
        });
      });
    });

    it("persists the toggle decision to local storage for update recovery", async () => {
      await setupBackground();
      (chrome.storage.local.set as ReturnType<typeof vi.fn>).mockClear();

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "toggle" });
      await vi.advanceTimersByTimeAsync(0);

      expect(chrome.storage.local.set).toHaveBeenCalledWith({
        lastSessionWantRunning: true,
      });
    });

    it("keeps a user decision made while startup preference resolution is pending", async () => {
      let resolvePref!: (value: Record<string, unknown>) => void;
      const pendingPref = new Promise<Record<string, unknown>>((resolve) => {
        resolvePref = resolve;
      });
      (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockImplementation(
        (key: string) => {
          if (key === "autoConnectOnStart") return pendingPref;
          if (key === "profileId") {
            return Promise.resolve({ profileId: "test-id" });
          }
          return Promise.resolve({});
        },
      );

      initBackground(proxyManager, "com.tailscale.test");
      await vi.advanceTimersByTimeAsync(0);

      const popupPort = createPopupPort();
      connectListeners[0]!(popupPort);
      popupPort.onMessage._listeners[0]!({ type: "toggle" });

      resolvePref({});
      await vi.advanceTimersByTimeAsync(0);

      expect(nativePort.postMessage).toHaveBeenCalledWith({
        cmd: "init",
        acceptPeerRoutePages: true,
        initID: "test-id",
        wantRunning: true,
      });
      const intentWrites = (
        chrome.storage.session.set as ReturnType<typeof vi.fn>
      ).mock.calls.filter(
        ([value]) => "desiredWantRunning" in (value as Record<string, unknown>),
      );
      expect(intentWrites.at(-1)?.[0]).toEqual({
        desiredWantRunning: true,
      });
    });

    describe("update intent restore", () => {
      function fireInstalled(reason: string): void {
        installedListeners.forEach((fn) =>
          fn({ reason } as chrome.runtime.InstalledDetails),
        );
      }

      it("restores a connection the update's session-storage wipe forgot", async () => {
        (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          profileId: "test-id",
          lastSessionWantRunning: true,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        fireInstalled("update");
        await vi.advanceTimersByTimeAsync(250);

        expect(nativePort.postMessage).toHaveBeenCalledWith({
          cmd: "init",
          acceptPeerRoutePages: true,
          initID: "test-id",
          wantRunning: true,
        });
        expect(chrome.storage.session.set).toHaveBeenCalledWith({
          desiredWantRunning: true,
        });
      });

      it("corrects a wrong restore when onStartup arrives after the settle window", async () => {
        (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          profileId: "test-id",
          lastSessionWantRunning: true,
        });

        await setupBackground();
        fireInstalled("update");
        await vi.advanceTimersByTimeAsync(250);
        expect(nativePort.postMessage).toHaveBeenCalledWith({
          cmd: "init",
          acceptPeerRoutePages: true,
          initID: "test-id",
          wantRunning: true,
        });
        nativePort.postMessage.mockClear();

        // The update actually applied at a browser launch; onStartup was just
        // delivered after the settle window had already elapsed.
        startupListeners.forEach((fn) => fn());
        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "down" });
        expect(chrome.storage.local.remove).toHaveBeenCalledWith(
          "lastSessionWantRunning",
        );
      });

      it("restores late when onInstalled arrives after the settle window", async () => {
        (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          profileId: "test-id",
          lastSessionWantRunning: true,
        });

        await setupBackground();
        await vi.advanceTimersByTimeAsync(250);
        expect(nativePort.postMessage).toHaveBeenCalledWith({
          cmd: "init",
          acceptPeerRoutePages: true,
          initID: "test-id",
          wantRunning: false,
        });
        nativePort.postMessage.mockClear();

        fireInstalled("update");
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "up" });
        expect(chrome.storage.session.set).toHaveBeenCalledWith({
          desiredWantRunning: true,
        });
      });

      it("corrects a late restore when onStartup arrives even later", async () => {
        (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          profileId: "test-id",
          lastSessionWantRunning: true,
        });

        await setupBackground();
        await vi.advanceTimersByTimeAsync(250);
        nativePort.postMessage.mockClear();

        // Both lifecycle events are delivered after the settle window, in
        // update-then-startup order: the restore fires first, then the
        // startup signal reveals this was a fresh browser launch after all.
        fireInstalled("update");
        await vi.advanceTimersByTimeAsync(0);
        expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "up" });

        startupListeners.forEach((fn) => fn());
        sendNativeMessage(statusWith("Running"));
        await vi.advanceTimersByTimeAsync(0);

        expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "down" });
        expect(chrome.storage.local.remove).toHaveBeenCalledWith(
          "lastSessionWantRunning",
        );
      });

      it("does not restore when the update applied at browser launch", async () => {
        (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          profileId: "test-id",
          lastSessionWantRunning: true,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        startupListeners.forEach((fn) => fn());
        fireInstalled("update");
        await vi.advanceTimersByTimeAsync(250);

        expect(nativePort.postMessage).toHaveBeenCalledWith({
          cmd: "init",
          acceptPeerRoutePages: true,
          initID: "test-id",
          wantRunning: false,
        });
        expect(chrome.storage.local.remove).toHaveBeenCalledWith(
          "lastSessionWantRunning",
        );
      });

      it("restores a stay-down decision even when auto-connect is on", async () => {
        (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          profileId: "test-id",
          lastSessionWantRunning: false,
          autoConnectOnStart: true,
        });

        await setupBackground();
        fireInstalled("update");
        await vi.advanceTimersByTimeAsync(250);

        expect(nativePort.postMessage).toHaveBeenCalledWith({
          cmd: "init",
          acceptPeerRoutePages: true,
          initID: "test-id",
          wantRunning: false,
        });
        expect(chrome.storage.session.set).toHaveBeenCalledWith({
          desiredWantRunning: false,
        });

        nativePort.postMessage.mockClear();
        sendNativeMessage(statusWith("Stopped"));
        await vi.advanceTimersByTimeAsync(0);
        expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "up" });
      });

      it("does not restore on a fresh install", async () => {
        (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          profileId: "test-id",
          lastSessionWantRunning: true,
        });

        await setupBackground();
        nativePort.postMessage.mockClear();

        fireInstalled("install");
        await vi.advanceTimersByTimeAsync(250);

        expect(nativePort.postMessage).toHaveBeenCalledWith({
          cmd: "init",
          acceptPeerRoutePages: true,
          initID: "test-id",
          wantRunning: false,
        });
        expect(chrome.contextMenus.create).toHaveBeenCalled();
      });

      it("keeps a fresh explicit decision over the pre-update record", async () => {
        (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
          profileId: "test-id",
          lastSessionWantRunning: false,
        });

        await setupBackground();
        fireInstalled("update");

        // Before the settle window elapses the user explicitly connects.
        const popupPort = createPopupPort();
        connectListeners[0]!(popupPort);
        popupPort.onMessage._listeners[0]!({ type: "toggle" });

        await vi.advanceTimersByTimeAsync(250);

        expect(nativePort.postMessage).toHaveBeenCalledWith({
          cmd: "init",
          acceptPeerRoutePages: true,
          initID: "test-id",
          wantRunning: true,
        });
      });
    });
  });

  describe("uiSurface wiring", () => {
    beforeEach(() => {
      (chrome.sidePanel.setPanelBehavior as ReturnType<typeof vi.fn>).mockClear();
      (chrome.storage.local.get as unknown as ReturnType<typeof vi.fn>) = vi.fn(
        () => Promise.resolve({ uiSurface: "sidePanel" }),
      );
    });

    it("calls applyUiSurface with the persisted setting on init", async () => {
      const proxy: ProxyManager = { apply: vi.fn(), clear: vi.fn() };
      initBackground(proxy, "test-host", { browserKind: "chrome" });
      // applyUiSurface is async; flush the microtask queue.
      await Promise.resolve();
      await Promise.resolve();
      expect(chrome.sidePanel.setPanelBehavior).toHaveBeenCalledWith({
        openPanelOnActionClick: true,
      });
    });

    it("re-applies when uiSurface changes in storage", async () => {
      const proxy: ProxyManager = { apply: vi.fn(), clear: vi.fn() };
      initBackground(proxy, "test-host", { browserKind: "chrome" });
      await Promise.resolve();
      (chrome.sidePanel.setPanelBehavior as ReturnType<typeof vi.fn>).mockClear();

      const listeners =
        (chrome.storage.onChanged as unknown as {
          _listeners: Array<
            (changes: Record<string, { newValue?: unknown }>, area: string) => void
          >;
        })._listeners;
      await listeners[listeners.length - 1]!({ uiSurface: { newValue: "popup" } }, "local");
      await Promise.resolve();

      expect(chrome.sidePanel.setPanelBehavior).toHaveBeenCalledWith({
        openPanelOnActionClick: false,
      });
    });
  });

  describe("WebRTC protection", () => {
    const mutableChrome = chrome as unknown as Record<string, unknown>;
    let held: boolean;
    let permissionAdded: Array<() => void>;
    let setting: {
      set: ReturnType<typeof vi.fn>;
      get: ReturnType<typeof vi.fn>;
      clear: ReturnType<typeof vi.fn>;
    };

    beforeEach(() => {
      held = true;
      permissionAdded = [];
      setting = {
        set: vi.fn().mockResolvedValue(undefined),
        get: vi.fn().mockResolvedValue({
          value: "disable_non_proxied_udp",
          levelOfControl: "controlled_by_this_extension",
        }),
        clear: vi.fn().mockResolvedValue(undefined),
      };
      mutableChrome.permissions = {
        contains: vi.fn(async () => held),
        onAdded: { addListener: (fn: () => void) => permissionAdded.push(fn) },
        onRemoved: { addListener: vi.fn() },
      };
      mutableChrome.privacy = { network: { webRTCIPHandlingPolicy: setting } };
    });

    afterEach(() => {
      delete mutableChrome.permissions;
      delete mutableChrome.privacy;
    });

    function status(
      exitNodeID: string,
      overrides: Partial<NonNullable<NativeReply["status"]>> = {},
    ): NativeReply {
      return {
        status: {
          backendState: "Running", running: true, needsLogin: false,
          tailnet: "example.ts.net", magicDNSSuffix: "example.ts.net",
          selfNode: { ...makePeer(), id: "self", keyExpiry: null },
          browseToURL: "", peers: [], health: [], error: null,
          exitNode: exitNodeID
            ? { id: exitNodeID, hostname: "exit", dnsName: "exit.example.ts.net.", location: null, online: true }
            : null,
          prefs: { exitNodeID, exitNodeAllowLANAccess: false, corpDNS: true, shieldsUp: false },
          ...overrides,
        },
      };
    }

    async function connectedBackground(): Promise<MockPopupPort> {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({ init: {} });
      const popup = createPopupPort();
      connectListeners[0]!(popup);
      return popup;
    }

    function lastPopupState(popup: MockPopupPort): TailscaleState {
      const states = popup.postMessage.mock.calls
        .map(([msg]) => msg as { type: string; state: TailscaleState })
        .filter((msg) => msg.type === "state");
      return states[states.length - 1]!.state;
    }

    it("restricts WebRTC while an exit node is selected and clears the setting afterwards", async () => {
      const popup = await connectedBackground();
      sendNativeMessage(status(""));
      await vi.advanceTimersByTimeAsync(0);
      expect(setting.set).not.toHaveBeenCalled();

      popup.onMessage._listeners[0]!({ type: "set-exit-node", nodeID: "exit-1" });
      await vi.advanceTimersByTimeAsync(0);
      expect(setting.set).toHaveBeenCalledWith({ value: "disable_non_proxied_udp" });
      expect(lastPopupState(popup).webrtcHealth?.status).toBe("active");

      sendNativeMessage(status("exit-1"));
      setting.clear.mockClear();
      popup.onMessage._listeners[0]!({ type: "clear-exit-node" });
      sendNativeMessage(status(""));
      await vi.advanceTimersByTimeAsync(0);
      expect(setting.clear).toHaveBeenCalledWith({});
      expect(lastPopupState(popup).webrtcHealth?.status).toBe("inactive");
    });

    it("warns when the permission was declined and applies the setting once it is granted", async () => {
      held = false;
      const popup = await connectedBackground();
      sendNativeMessage(status("exit-1"));
      await vi.advanceTimersByTimeAsync(0);

      expect(setting.set).not.toHaveBeenCalled();
      expect(lastPopupState(popup).selectedExitNodeID).toBe("exit-1");
      expect(lastPopupState(popup).webrtcHealth?.status).toBe("permission-required");

      held = true;
      permissionAdded[0]!();
      await vi.advanceTimersByTimeAsync(0);
      expect(setting.set).toHaveBeenCalledWith({ value: "disable_non_proxied_udp" });
      expect(lastPopupState(popup).webrtcHealth?.status).toBe("active");
    });

    it("clears the setting when the user disconnects", async () => {
      const popup = await connectedBackground();
      sendNativeMessage(status("exit-1"));
      await vi.advanceTimersByTimeAsync(0);
      expect(setting.set).toHaveBeenCalled();
      setting.clear.mockClear();

      popup.onMessage._listeners[0]!({ type: "toggle" });
      sendNativeMessage(status("exit-1", { backendState: "Stopped", running: false, exitNode: null }));
      await vi.advanceTimersByTimeAsync(0);

      expect(setting.clear).toHaveBeenCalledWith({});
    });

    it("keeps the setting through an account switch and clears it for an account without an exit node", async () => {
      const popup = await connectedBackground();
      const first = { id: "first", name: "First" };
      sendNativeMessage({ profiles: { current: first, profiles: [first] } });
      sendNativeMessage(status("exit-1"));
      await vi.advanceTimersByTimeAsync(0);
      setting.clear.mockClear();

      popup.onMessage._listeners[0]!({ type: "switch-profile", profileID: "second" });
      await vi.advanceTimersByTimeAsync(0);
      expect(setting.clear).not.toHaveBeenCalled();

      sendNativeMessage(status("", { selfNode: { ...makePeer(), id: "other-self", keyExpiry: null } }));
      await vi.advanceTimersByTimeAsync(0);
      expect(setting.clear).toHaveBeenCalledWith({});
    });

    it("re-asserts the setting at start-up from the saved selection", async () => {
      (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
        profileId: "test-id",
        routingProtectionV1: {
          active: {
            scope: JSON.stringify(["", "self"]), selectedExitNodeID: "exit-1",
            magicDNSSuffix: "example.ts.net", subnetCIDRs: [], shortNames: [],
            dnsRoutes: [], domainSplit: { mode: "bypass", domains: [] },
          },
          profiles: [],
        },
      });
      await setupBackground();
      await vi.advanceTimersByTimeAsync(0);

      expect(setting.set).toHaveBeenCalledWith({ value: "disable_non_proxied_udp" });
      expect(setting.clear).not.toHaveBeenCalled();
    });

    it("re-reads the setting when the popup opens", async () => {
      const popup = await connectedBackground();
      sendNativeMessage(status("exit-1"));
      await vi.advanceTimersByTimeAsync(0);
      expect(lastPopupState(popup).webrtcHealth?.status).toBe("active");

      setting.get.mockResolvedValue({
        value: "default",
        levelOfControl: "controlled_by_other_extensions",
      });
      const reopened = createPopupPort();
      connectListeners[0]!(reopened);
      await vi.advanceTimersByTimeAsync(0);

      expect(lastPopupState(reopened).webrtcHealth?.status).toBe("conflicted");
    });
  });

  describe("private window access", () => {
    const mutableChrome = chrome as unknown as Record<string, unknown>;
    let allowed: boolean;
    let isAllowedIncognitoAccess: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      allowed = false;
      isAllowedIncognitoAccess = vi.fn(async () => allowed);
      mutableChrome.extension = { isAllowedIncognitoAccess };
    });

    afterEach(() => {
      delete mutableChrome.extension;
    });

    function lastPopupState(popup: MockPopupPort): TailscaleState {
      const states = popup.postMessage.mock.calls
        .map(([msg]) => msg as { type: string; state: TailscaleState })
        .filter((msg) => msg.type === "state");
      return states[states.length - 1]!.state;
    }

    it("checks at start-up and reports the result to the popup", async () => {
      await setupBackground();
      expect(isAllowedIncognitoAccess).toHaveBeenCalled();

      const popup = createPopupPort();
      connectListeners[0]!(popup);
      expect(lastPopupState(popup).privateWindowAccess).toBe(false);
    });

    it("re-checks whenever the popup opens, because the browser sends no change event", async () => {
      await setupBackground();
      const popup = createPopupPort();
      connectListeners[0]!(popup);

      allowed = true;
      const reopened = createPopupPort();
      connectListeners[0]!(reopened);
      await vi.advanceTimersByTimeAsync(0);

      expect(lastPopupState(reopened).privateWindowAccess).toBe(true);
    });

    it("re-checks when routing changes but not on unrelated state updates", async () => {
      await setupBackground();
      advertiseLoginSupport();
      sendNativeMessage({ init: {} });
      const popup = createPopupPort();
      connectListeners[0]!(popup);
      sendNativeMessage({
        status: {
          backendState: "Running", running: true, needsLogin: false,
          tailnet: "example.ts.net", magicDNSSuffix: "example.ts.net",
          selfNode: { ...makePeer(), id: "self", keyExpiry: null },
          browseToURL: "", exitNode: null, peers: [], health: [], error: null,
          prefs: { exitNodeID: "", exitNodeAllowLANAccess: false, corpDNS: true, shieldsUp: false },
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      isAllowedIncognitoAccess.mockClear();

      popup.onMessage._listeners[0]!({ type: "set-auto-connect-on-start", value: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(isAllowedIncognitoAccess).not.toHaveBeenCalled();

      allowed = true;
      popup.onMessage._listeners[0]!({ type: "set-exit-node", nodeID: "exit-1" });
      await vi.advanceTimersByTimeAsync(0);
      expect(isAllowedIncognitoAccess).toHaveBeenCalled();
      expect(lastPopupState(popup).privateWindowAccess).toBe(true);
    });

    it("leaves the state unknown when the browser cannot answer", async () => {
      isAllowedIncognitoAccess.mockRejectedValue(new Error("unavailable"));
      await setupBackground();
      const popup = createPopupPort();
      connectListeners[0]!(popup);
      await vi.advanceTimersByTimeAsync(0);

      expect(lastPopupState(popup).privateWindowAccess).toBeUndefined();
    });
  });

  describe("keepalive", () => {
    it("sends ping at keepalive interval when connected", async () => {
      await setupBackground();

      // Simulate receiving a message - NativeHostConnection calls onStateChange(true)
      // which sets hostConnected: true in the store
      sendNativeMessage({ pong: {} });
      nativePort.postMessage.mockClear();

      // Advance past keepalive interval (25s)
      await vi.advanceTimersByTimeAsync(25_000);

      expect(nativePort.postMessage).toHaveBeenCalledWith({ cmd: "ping" });
    });

    it("does not send ping when not connected", async () => {
      await setupBackground();
      nativePort.postMessage.mockClear();

      // State starts with hostConnected: false (no message received yet to trigger state change)
      // But NativeHostConnection may have already called onStateChange(true) on first message
      // So we need to ensure no messages were received

      // Advance past keepalive interval
      await vi.advanceTimersByTimeAsync(25_000);

      // hostConnected is false in initial state, so ping should not be sent
      // However, the NativeHostConnection connect() flow triggers handleMessage
      // which calls onStateChange(true). Let's check what actually happens.
      // In this case no native message was sent, so hostConnected stays false.
      expect(nativePort.postMessage).not.toHaveBeenCalledWith({ cmd: "ping" });
    });
  });
});
