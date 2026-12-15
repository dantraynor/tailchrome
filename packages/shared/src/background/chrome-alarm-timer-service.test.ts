import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChromeAlarmTimerService } from "./chrome-alarm-timer-service";

describe("ChromeAlarmTimerService", () => {
  let alarmListeners: Array<(alarm: chrome.alarms.Alarm) => void>;
  let createAlarm: ReturnType<typeof vi.fn>;
  let clearAlarm: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    alarmListeners = [];
    createAlarm = vi.fn();
    clearAlarm = vi.fn().mockResolvedValue(true);
    chrome.alarms = {
      create: createAlarm,
      clear: clearAlarm,
      onAlarm: {
        addListener: (listener: (alarm: chrome.alarms.Alarm) => void) => {
          alarmListeners.push(listener);
        },
      },
    } as unknown as typeof chrome.alarms;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps one routing wake across refreshes and clears it on disconnect", async () => {
    const service = new ChromeAlarmTimerService();
    const name = "tailchrome-routing-wake";
    // A fresh worker may inherit the previous worker's alarm.
    await service.setRoutingWake(false);
    expect(clearAlarm).toHaveBeenCalledWith(name);
    await service.setRoutingWake(true);
    await service.setRoutingWake(true);
    expect(createAlarm).toHaveBeenCalledExactlyOnceWith(name, { periodInMinutes: 0.5 });

    await service.setRoutingWake(false);
    await service.setRoutingWake(false);
    expect(clearAlarm).toHaveBeenCalledTimes(2);
    await service.setRoutingWake(true);
    expect(createAlarm).toHaveBeenCalledTimes(2);
  });

  it("never runs a pending retry on a routing wake, even after disconnect", async () => {
    const service = new ChromeAlarmTimerService();
    const retry = vi.fn();
    service.setTimeout("reconnect", retry, 10_000);
    for (const active of [true, false]) {
      await service.setRoutingWake(active);
      alarmListeners[0]!({ name: "tailchrome-routing-wake" } as chrome.alarms.Alarm);
      expect(retry).not.toHaveBeenCalled();
    }
    vi.advanceTimersByTime(10_000);
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("retries a failed wake registration on the next routing refresh", async () => {
    const service = new ChromeAlarmTimerService();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    createAlarm.mockRejectedValueOnce(new Error("alarm unavailable"));
    await service.setRoutingWake(true);
    expect(warn).toHaveBeenCalledOnce();
    await service.setRoutingWake(true);
    expect(createAlarm).toHaveBeenCalledTimes(2);
  });

  it("backs a reconnect timeout with an alarm that can wake the worker", () => {
    const callback = vi.fn();
    const service = new ChromeAlarmTimerService();

    service.setTimeout("reconnect", callback, 30_000);
    expect(createAlarm).toHaveBeenCalledWith("tailchrome-timer:reconnect", {
      when: Date.now() + 30_000,
    });

    alarmListeners[0]!({ name: "tailchrome-timer:reconnect" } as chrome.alarms.Alarm);
    expect(callback).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(30_000);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("rebinds a persisted absolute retry deadline after a worker wake", () => {
    const callback = vi.fn();
    const service = new ChromeAlarmTimerService();
    const deadline = Date.now() + 12_000;

    service.setTimeoutAt("helper-activation-retry", callback, deadline);

    expect(createAlarm).toHaveBeenCalledWith(
      "tailchrome-timer:helper-activation-retry",
      { when: deadline },
    );
    alarmListeners[0]!({
      name: "tailchrome-timer:helper-activation-retry",
    } as chrome.alarms.Alarm);
    expect(callback).toHaveBeenCalledTimes(1);
  });
});
