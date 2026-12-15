import { DefaultTimerService, type TimerService } from "./timer-service";
import { sanitizeDiagnosticMessage } from "../helper-diagnostics";

const ALARM_PREFIX = "tailchrome-timer:";
const ROUTING_WAKE_ALARM = "tailchrome-routing-wake";

/**
 * Uses a browser alarm as a durable backup for one-shot timers. The native
 * timer preserves sub-minute precision while the alarm can wake a suspended
 * MV3 service worker for longer reconnect delays.
 */
export class ChromeAlarmTimerService implements TimerService {
  private readonly fallback = new DefaultTimerService();
  private readonly timeouts = new Map<string, () => void>();
  private routingWakeEnabled: boolean | undefined;

  constructor() {
    chrome.alarms.onAlarm.addListener((alarm) => {
      // A routing wake needs no callback. Loading the worker restores the
      // session intent and native port. Leave a healthy connection alone.
      if (!alarm.name.startsWith(ALARM_PREFIX)) return;
      this.fire(alarm.name.slice(ALARM_PREFIX.length));
    });
  }

  // Worker termination can take the native port and its JS timers with it
  // before onDisconnect gets a chance to schedule a reconnect. Keep a
  // browser-owned wake while routing, without resetting it on every PAC refresh.
  async setRoutingWake(active: boolean): Promise<void> {
    if (this.routingWakeEnabled === active) return;
    this.routingWakeEnabled = active;
    try {
      if (active) {
        await chrome.alarms.create(ROUTING_WAKE_ALARM, { periodInMinutes: 0.5 });
      } else {
        await chrome.alarms.clear(ROUTING_WAKE_ALARM);
      }
    } catch (err) {
      if (this.routingWakeEnabled === active) this.routingWakeEnabled = undefined;
      console.warn("[Chrome] Could not update routing alarm:", sanitizeDiagnosticMessage(err));
    }
  }

  setInterval(name: string, callback: () => void, intervalMs: number): void {
    this.clear(name);
    this.fallback.setInterval(name, callback, intervalMs);
  }

  setTimeout(name: string, callback: () => void, delayMs: number): void {
    this.setTimeoutAt(name, callback, Date.now() + delayMs);
  }

  setTimeoutAt(
    name: string,
    callback: () => void,
    deadlineMs: number,
  ): void {
    this.clear(name);
    this.timeouts.set(name, callback);
    this.fallback.setTimeout(
      name,
      () => this.fire(name),
      Math.max(0, deadlineMs - Date.now()),
    );
    chrome.alarms.create(ALARM_PREFIX + name, {
      when: deadlineMs,
    });
  }

  clear(name: string): void {
    this.fallback.clear(name);
    this.timeouts.delete(name);
    void chrome.alarms.clear(ALARM_PREFIX + name);
  }

  private fire(name: string): void {
    const callback = this.timeouts.get(name);
    if (!callback) return;
    this.fallback.clear(name);
    this.timeouts.delete(name);
    void chrome.alarms.clear(ALARM_PREFIX + name);
    callback();
  }
}
