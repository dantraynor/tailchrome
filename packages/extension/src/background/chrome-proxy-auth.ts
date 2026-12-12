import { ProxySession } from "@tailchrome/shared/background/proxy-session";
import type { ProxySessionCredentials } from "@tailchrome/shared/types";

export const PROXY_AUTH_PROBE_HOST = "tailchrome-proxy-auth.invalid";
type ProbeKind = "prepare" | "arm";

export function proxyProbeURL(kind: ProbeKind, token: string): string {
  return `http://${PROXY_AUTH_PROBE_HOST}/?${kind}=${token}`;
}

export class ChromeProxyAuth {
  private readonly session = new ProxySession();
  private readonly attemptedRequests = new Set<string>();
  private readyPort: number | null = null;
  private pendingProbe: AbortController | null = null;

  constructor() {
    chrome.webRequest.onAuthRequired.addListener(
      this.listener,
      { urls: ["<all_urls>"] },
      ["asyncBlocking"],
    );
  }

  hasSession(port: number): boolean {
    return this.session.credentialsFor(port) !== undefined;
  }

  set(session: ProxySessionCredentials | null): boolean {
    const previous = session && this.session.credentialsFor(session.port);
    if (previous && previous.username === session.username && previous.password === session.password) return false;
    this.pendingProbe?.abort();
    this.pendingProbe = null;
    this.readyPort = null;
    this.session.set(session);
    this.attemptedRequests.clear();
    return true;
  }

  isReadyFor(port: number): boolean {
    return this.readyPort === port && this.hasSession(port);
  }

  invalidateReadiness(): void {
    this.pendingProbe?.abort();
    this.readyPort = null;
  }

  // The preparation request primes Chrome's proxy auth cache, including for
  // other extensions. The activation request enables the verified regular PAC.
  async probe(port: number, kind: ProbeKind, token: string): Promise<void> {
    if (!this.hasSession(port) || (kind === "arm" && this.readyPort !== port)) {
      throw new Error("Proxy session unavailable");
    }
    if (kind === "prepare" && this.readyPort === port) return;
    this.pendingProbe?.abort();
    const controller = new AbortController();
    this.pendingProbe = controller;
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(proxyProbeURL(kind, token), {
        method: "HEAD",
        credentials: "include",
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      });
      // Older authenticated helpers return 502 for this reserved destination.
      // Any HTTP response other than 407 means proxy authentication completed;
      // success does not depend on a tailnet service or the Tailscale web UI.
      if (response.status === 407 || controller.signal.aborted || this.pendingProbe !== controller) {
        throw new Error("Proxy authentication failed");
      }
      if (kind === "prepare") this.readyPort = port;
    } finally {
      clearTimeout(timeout);
      if (this.pendingProbe === controller) this.pendingProbe = null;
    }
  }

  readonly listener = (
    details: chrome.webRequest.OnAuthRequiredDetails,
    callback?: (response: chrome.webRequest.BlockingResponse) => void,
  ): undefined => {
    if (!details.isProxy || details.challenger.host !== "127.0.0.1") {
      callback?.({});
      return;
    }
    const credentials = this.session.credentialsFor(details.challenger.port);
    if (!credentials) {
      callback?.({});
      return;
    }
    // Do not open an endless challenge loop if a process no longer accepts its credential.
    if (this.attemptedRequests.has(details.requestId)) {
      callback?.({ cancel: true });
      return;
    }
    if (this.attemptedRequests.size >= 1024) {
      this.attemptedRequests.delete(this.attemptedRequests.values().next().value!);
    }
    this.attemptedRequests.add(details.requestId);
    callback?.({ authCredentials: credentials });
  };
}
