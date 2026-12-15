import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHROME_NATIVE_HOST_ID } from "../constants";

const mocks = vi.hoisted(() => ({
  initBackground: vi.fn(),
  ChromeProxyManager: vi.fn(),
  ChromeAlarmTimerService: vi.fn(),
}));

vi.mock("@tailchrome/shared/background/background", () => ({
  initBackground: mocks.initBackground,
}));

vi.mock("./chrome-proxy-manager", () => ({
  ChromeProxyManager: mocks.ChromeProxyManager,
}));

vi.mock("@tailchrome/shared/background/chrome-alarm-timer-service", () => ({
  ChromeAlarmTimerService: mocks.ChromeAlarmTimerService,
}));

import { startChromeBackground } from "./chrome";

describe("startChromeBackground", () => {
  let onStartupAddListener: ReturnType<typeof vi.fn>;
  let onSuspendAddListener: ReturnType<typeof vi.fn>;
  let suspendListener: (() => void) | null;
  let proxyManagerInstance: { clear: ReturnType<typeof vi.fn> };
  let timerServiceInstance: { setRoutingWake: ReturnType<typeof vi.fn> };
  let rehydrateHelperRetries: ReturnType<typeof vi.fn>;

  const runtime = (
    globalThis.chrome as unknown as { runtime: Record<string, unknown> }
  ).runtime;

  beforeEach(() => {
    onStartupAddListener = vi.fn();
    suspendListener = null;
    onSuspendAddListener = vi.fn((fn: () => void) => {
      suspendListener = fn;
    });
    runtime["onStartup"] = { addListener: onStartupAddListener };
    runtime["onSuspend"] = { addListener: onSuspendAddListener };

    proxyManagerInstance = { clear: vi.fn() };
    mocks.ChromeProxyManager.mockReset();
    mocks.ChromeProxyManager.mockImplementation(function () {
      return proxyManagerInstance;
    });
    mocks.initBackground.mockReset();
    rehydrateHelperRetries = vi.fn().mockResolvedValue(undefined);
    mocks.initBackground.mockImplementation((proxyManager: unknown) => ({
      proxyManager,
      reconnect: vi.fn(),
      sendKeepalive: vi.fn(),
      rehydrateHelperRetries,
    }));
    timerServiceInstance = { setRoutingWake: vi.fn() };
    mocks.ChromeAlarmTimerService.mockReset();
    mocks.ChromeAlarmTimerService.mockImplementation(function () {
      return timerServiceInstance;
    });
  });

  afterEach(() => {
    delete runtime["onStartup"];
    delete runtime["onSuspend"];
  });

  it("registers a runtime.onStartup listener so the worker wakes at browser launch", () => {
    startChromeBackground();

    expect(onStartupAddListener).toHaveBeenCalledTimes(1);
    expect(onStartupAddListener).toHaveBeenCalledWith(expect.any(Function));
  });

  it("starts the shared background with the Chrome proxy manager", () => {
    startChromeBackground();

    expect(mocks.ChromeProxyManager).toHaveBeenCalledTimes(1);
    expect(mocks.initBackground).toHaveBeenCalledWith(
      proxyManagerInstance,
      CHROME_NATIVE_HOST_ID,
      { browserKind: "chrome", timerService: timerServiceInstance },
    );
  });

  it("preserves proxy settings on suspend", () => {
    startChromeBackground();

    expect(onSuspendAddListener).not.toHaveBeenCalled();
    suspendListener?.();
    expect(proxyManagerInstance.clear).not.toHaveBeenCalled();
  });

  it("binds the routing wake to the session without forcing a native reconnect", () => {
    startChromeBackground();

    const setRoutingWake = mocks.ChromeProxyManager.mock.calls[0]![0];
    setRoutingWake(true);
    setRoutingWake(false);
    expect(timerServiceInstance.setRoutingWake.mock.calls).toEqual([[true], [false]]);
    expect(mocks.initBackground.mock.results[0]!.value.reconnect).not.toHaveBeenCalled();
  });

  it("rehydrates a pending helper retry during MV3 startup", () => {
    startChromeBackground();

    expect(rehydrateHelperRetries).toHaveBeenCalledTimes(1);
  });
});
