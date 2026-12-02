// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import {
  enterSubView,
  leaveSubView,
  render,
  viewForState,
} from "./popup";
import { baseState } from "../__test__/fixtures";

describe("viewForState", () => {
  it("returns 'connected' when backendState is Running", () => {
    expect(viewForState(baseState({ backendState: "Running" }))).toBe("connected");
  });

  it("returns 'needs-login' when backendState is NeedsLogin", () => {
    expect(viewForState(baseState({ backendState: "NeedsLogin" }))).toBe(
      "needs-login"
    );
  });

  it("returns 'disconnected' when backendState is Stopped", () => {
    expect(viewForState(baseState({ backendState: "Stopped" }))).toBe(
      "disconnected"
    );
  });

  it("returns 'disconnected' when backendState is Starting", () => {
    expect(viewForState(baseState({ backendState: "Starting" }))).toBe(
      "disconnected"
    );
  });

  it.each([
    "helper-unavailable",
    "helper-not-allowed",
    "helper-incompatible",
  ] as const)("routes %s to package or registration recovery", (kind) => {
    expect(
      viewForState(
        baseState({
          helperFailure: {
            kind,
            diagnosticCode: "fixture-failure",
            diagnosticMessage: null,
          },
        }),
      ),
    ).toBe("needs-install");
  });

  it.each([
    "helper-start-failed",
    "helper-stopped",
    "helper-reported-error",
  ] as const)("keeps %s recovery in the disconnected view", (kind) => {
    expect(
      viewForState(
        baseState({
          hostConnected: false,
          backendState: "NoState",
          helperFailure: {
            kind,
            diagnosticCode: "fixture-failure",
            diagnosticMessage: null,
          },
        }),
      ),
    ).toBe("disconnected");
  });

  it("a version notice never replaces the normal running view", () => {
    expect(
      viewForState(
        baseState({
          helperVersionNotice: {
            installedVersion: "0.1.11",
            releaseVersion: "0.1.12",
            relation: "older",
          },
        }),
      ),
    ).toBe("connected");
  });

  it("returns 'disconnected' for NoState backendState", () => {
    expect(viewForState(baseState({ backendState: "NoState" }))).toBe(
      "disconnected"
    );
  });

  it("returns 'disconnected' for NeedsMachineAuth backendState", () => {
    expect(viewForState(baseState({ backendState: "NeedsMachineAuth" }))).toBe(
      "disconnected"
    );
  });

  it("returns 'disconnected' for InUseOtherUser backendState", () => {
    expect(viewForState(baseState({ backendState: "InUseOtherUser" }))).toBe(
      "disconnected"
    );
  });
});

describe("sendMessage without a background port", () => {
  it("logs only the message type, never the payload", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    vi.resetModules();
    let disconnectPort: (() => void) | undefined;
    const connect = vi.spyOn(chrome.runtime, "connect").mockReturnValue({
      name: "popup",
      postMessage: vi.fn(),
      disconnect: vi.fn(),
      onMessage: { addListener: vi.fn() },
      onDisconnect: {
        addListener: (fn: (port: unknown) => void) => {
          disconnectPort = () => fn({});
        },
      },
    } as unknown as chrome.runtime.Port);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const popup = await import("./popup");
      await vi.waitFor(() => expect(disconnectPort).toBeDefined());
      disconnectPort!();

      const authKey = "tskey-auth-kSecretValue-0123456789";
      popup.sendMessage({ type: "login-auth-key", authKey });

      expect(warn).toHaveBeenCalledWith(
        "[popup] Cannot send message, port not connected:",
        "login-auth-key",
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(authKey);
    } finally {
      warn.mockRestore();
      connect.mockRestore();
    }
  });
});

describe("sub-view state orchestration", () => {
  it("live-updates once per state version and renders the latest deferred state on exit", () => {
    document.body.innerHTML = '<div id="root"></div>';
    const initial = baseState({ stateVersion: 100, tailnet: "initial.ts.net" });
    render(initial);
    const updater = vi.fn();
    enterSubView(updater);

    const first = baseState({ stateVersion: 101, tailnet: "first.ts.net" });
    render(first);
    render({ ...first, tailnet: "same-version.ts.net" });
    const latest = baseState({ stateVersion: 102, tailnet: "latest.ts.net" });
    render(latest);

    expect(updater).toHaveBeenCalledTimes(2);
    expect(document.getElementById("root")?.textContent).toContain(
      "initial.ts.net",
    );

    leaveSubView();
    expect(document.getElementById("root")?.textContent).toContain(
      "latest.ts.net",
    );
  });
});

describe("WebRTC leak notice", () => {
  const message =
    "WebRTC can reveal your real IP address to websites while an exit node is selected.";

  it("appears in an open sub-view, which the exit-node picker stays in after a selection", () => {
    document.body.innerHTML = '<div id="root"></div>';
    const root = document.getElementById("root")!;
    render(baseState({ stateVersion: 320 }));
    // A sub-view rebuilds the root on every update, like the exit-node picker.
    enterSubView(() => {
      root.innerHTML = '<div class="view"><div class="exit-nodes-header"></div></div>';
    });
    try {
      const selected = baseState({
        stateVersion: 321,
        webrtcHealth: { status: "permission-required", message },
      });
      render(selected);
      const notice = root.querySelector(".view > .routing-notice")!;
      expect(notice.textContent).toContain(message);
      expect(notice.querySelector("button")!.textContent).toBe("Allow WebRTC protection");

      // The same state again must not stack a second copy.
      render(selected);
      expect(root.querySelectorAll(".routing-notice")).toHaveLength(1);

      render(baseState({ stateVersion: 322, webrtcHealth: { status: "active", message: "" } }));
      expect(root.querySelector(".routing-notice")).toBeNull();
    } finally {
      leaveSubView();
    }
  });

  it("stays visible with a way to grant the permission until protection is active", () => {
    document.body.innerHTML = '<div id="root"></div>';
    const request = vi.fn().mockResolvedValue(true);
    (chrome as unknown as Record<string, unknown>).permissions = { request };
    try {
      render(
        baseState({
          stateVersion: 300,
          webrtcHealth: { status: "permission-required", message },
        }),
      );
      render(
        baseState({
          stateVersion: 301,
          tailnet: "updated.ts.net",
          webrtcHealth: { status: "permission-required", message },
        }),
      );

      const root = document.getElementById("root")!;
      const notices = root.querySelectorAll(".routing-notice");
      expect(notices).toHaveLength(1);
      expect(notices[0]!.textContent).toContain(message);

      notices[0]!.querySelector("button")!.click();
      expect(request).toHaveBeenCalledWith({ permissions: ["privacy"] });

      render(
        baseState({
          stateVersion: 302,
          webrtcHealth: { status: "active", message: "" },
        }),
      );
      expect(root.querySelector(".routing-notice")).toBeNull();
    } finally {
      delete (chrome as unknown as Record<string, unknown>).permissions;
    }
  });

  it("explains a setting Tailchrome cannot control without offering the permission again", () => {
    document.body.innerHTML = '<div id="root"></div>';
    render(
      baseState({
        stateVersion: 310,
        routingHealth: { status: "blocked", message: "Routing blocked" },
        webrtcHealth: { status: "conflicted", message: `${message} Another extension controls it.` },
      }),
    );

    const notices = document.querySelectorAll("#root .routing-notice");
    expect(notices).toHaveLength(2);
    expect(notices[0]!.textContent).toContain("Routing blocked");
    expect(notices[1]!.textContent).toContain("Another extension controls it.");
    expect(notices[1]!.querySelector("button")).toBeNull();
  });
});

describe("private windows notice", () => {
  const unrouted = (stateVersion: number) =>
    baseState({
      stateVersion,
      selectedExitNodeID: "exit-1",
      privateWindowAccess: false,
    });

  it("says private windows bypass the exit node and opens the Chromium extension settings", () => {
    document.body.innerHTML = '<div id="root"></div>';
    (chrome.runtime as unknown as { id: string }).id = "extension-id";
    const create = vi.spyOn(chrome.tabs, "create");
    try {
      render(unrouted(400));

      const notice = document.querySelector("#root .routing-notice")!;
      expect(notice.textContent).toContain(
        "Private windows are not routed through the exit node",
      );
      notice.querySelector("button")!.click();
      expect(create).toHaveBeenCalledWith({
        url: "chrome://extensions/?id=extension-id",
      });
    } finally {
      create.mockRestore();
    }
  });

  it("gives instructions instead of a button on Firefox", () => {
    document.body.innerHTML = '<div id="root"></div>';
    const manifest = vi.spyOn(chrome.runtime, "getManifest").mockReturnValue({
      version: "0.1.13",
      browser_specific_settings: { gecko: { id: "tailchrome@example" } },
    } as unknown as chrome.runtime.Manifest);
    try {
      render(unrouted(410));

      const notice = document.querySelector("#root .routing-notice")!;
      expect(notice.textContent).toContain(
        "Private windows are not routed through the exit node",
      );
      expect(notice.textContent).toContain("Run in Private Windows");
      expect(notice.querySelector("button")).toBeNull();
    } finally {
      manifest.mockRestore();
    }
  });

  it("is hidden once access is granted or no exit node is selected", () => {
    document.body.innerHTML = '<div id="root"></div>';
    render(unrouted(420));
    render({ ...unrouted(421), privateWindowAccess: true });
    expect(document.querySelector("#root .routing-notice")).toBeNull();

    render(unrouted(422));
    render({ ...unrouted(423), selectedExitNodeID: null });
    expect(document.querySelector("#root .routing-notice")).toBeNull();
  });
});

describe("non-blocking helper version notice", () => {
  it("renders above the normal view and can be dismissed for the popup session", () => {
    document.body.innerHTML = '<div id="root"></div>';
    render(
      baseState({
        stateVersion: 200,
        helperVersionNotice: {
          installedVersion: "0.1.11",
          releaseVersion: "0.1.12",
          relation: "older",
        },
      }),
    );

    const root = document.getElementById("root")!;
    expect(root.textContent).toContain(
      "Helper 0.1.11 is older than companion release 0.1.12.",
    );
    expect(root.textContent).toContain("example.ts.net");

    root.querySelector<HTMLButtonElement>(".helper-version-dismiss")!.click();
    render(
      baseState({
        stateVersion: 201,
        helperVersionNotice: {
          installedVersion: "0.1.11",
          releaseVersion: "0.1.12",
          relation: "older",
        },
      }),
    );
    expect(root.querySelector(".helper-version-notice")).toBeNull();
  });
});
