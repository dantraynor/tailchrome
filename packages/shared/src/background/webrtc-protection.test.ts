import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebRTCHealth } from "../types";
import { WebRTCProtection } from "./webrtc-protection";

type PermissionListener = () => void;

const mutableChrome = chrome as unknown as Record<string, unknown>;

describe("WebRTCProtection", () => {
  let held: boolean;
  let value: string;
  let levelOfControl: string;
  let privateWindows: boolean;
  let added: PermissionListener[];
  let removed: PermissionListener[];
  let privateValue: string | null;
  let changed: Array<() => void>;
  let setting: {
    set: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    clear: ReturnType<typeof vi.fn>;
    onChange: {
      hasListener: (fn: () => void) => boolean;
      addListener: (fn: () => void) => void;
    };
  };
  let reports: WebRTCHealth[];

  beforeEach(() => {
    held = true;
    value = "default";
    levelOfControl = "controllable_by_this_extension";
    privateWindows = true;
    added = [];
    removed = [];
    reports = [];
    privateValue = null;
    changed = [];
    setting = {
      onChange: {
        hasListener: (fn) => changed.includes(fn),
        addListener: (fn) => { changed.push(fn); },
      },
      set: vi.fn(async (details: { value: string }) => {
        value = details.value;
        levelOfControl = "controlled_by_this_extension";
      }),
      // A private-only override from another extension, when set.
      get: vi.fn(async (details: { incognito?: boolean }) => details.incognito && privateValue !== null
        ? { value: privateValue, levelOfControl: "controlled_by_other_extensions" }
        : { value, levelOfControl }),
      clear: vi.fn(async () => {
        value = "default";
        levelOfControl = "controllable_by_this_extension";
      }),
    };
    mutableChrome.permissions = {
      contains: vi.fn(async () => held),
      onAdded: { addListener: (fn: PermissionListener) => added.push(fn) },
      onRemoved: { addListener: (fn: PermissionListener) => removed.push(fn) },
    };
    mutableChrome.privacy = { network: { webRTCIPHandlingPolicy: setting } };
    mutableChrome.extension = {
      isAllowedIncognitoAccess: vi.fn(async () => privateWindows),
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    delete mutableChrome.permissions;
    delete mutableChrome.privacy;
    delete mutableChrome.extension;
    vi.restoreAllMocks();
  });

  function create(browserKind: "chrome" | "firefox" = "chrome") {
    return new WebRTCProtection(browserKind, (health) => reports.push(health));
  }

  async function settled(count: number): Promise<WebRTCHealth> {
    await vi.waitFor(() => expect(reports).toHaveLength(count));
    return reports[count - 1]!;
  }

  it("disables non-proxied UDP while an exit node is selected", async () => {
    create().sync(true);

    expect((await settled(1)).status).toBe("active");
    expect(setting.set).toHaveBeenCalledWith({ value: "disable_non_proxied_udp" });
    expect(setting.clear).not.toHaveBeenCalled();
  });

  it("clears its setting instead of writing a value when no exit node is selected", async () => {
    const protection = create();
    protection.sync(true);
    await settled(1);
    protection.sync(false);

    expect((await settled(2)).status).toBe("inactive");
    expect(setting.clear).toHaveBeenCalledWith({});
    expect(setting.set).toHaveBeenCalledTimes(1);
  });

  it("clears a setting left behind by an earlier background lifetime at start-up", async () => {
    value = "disable_non_proxied_udp";
    create().sync(false);

    await settled(1);
    expect(setting.clear).toHaveBeenCalledWith({});
  });

  it("does not repeat the browser calls for an unchanged selection", async () => {
    const protection = create();
    protection.sync(true);
    protection.sync(true);

    await settled(1);
    expect(setting.set).toHaveBeenCalledTimes(1);
  });

  it("warns without touching the setting when the permission is not held", async () => {
    held = false;
    create().sync(true);

    const health = await settled(1);
    expect(health.status).toBe("permission-required");
    expect(health.message).toContain("WebRTC can reveal your real IP address");
    expect(setting.set).not.toHaveBeenCalled();
  });

  it("does not report a warning or need the permission when no exit node is selected", async () => {
    held = false;
    create().sync(false);

    expect((await settled(1)).status).toBe("inactive");
    expect(setting.clear).not.toHaveBeenCalled();
  });

  it("applies the setting as soon as the permission is granted", async () => {
    held = false;
    create().sync(true);
    await settled(1);

    held = true;
    added[0]!();

    expect((await settled(2)).status).toBe("active");
    expect(setting.set).toHaveBeenCalledWith({ value: "disable_non_proxied_udp" });
  });

  it("warns again when the permission is revoked", async () => {
    create().sync(true);
    await settled(1);

    held = false;
    removed[0]!();

    expect((await settled(2)).status).toBe("permission-required");
  });

  it("resumes live Firefox warnings after the privacy permission is granted again", async () => {
    const protection = create("firefox");
    protection.sync(true);
    await settled(1);
    expect(changed).toHaveLength(1);

    held = false;
    changed.length = 0; // Firefox removes listeners registered under the revoked permission.
    removed[0]!();
    expect((await settled(2)).status).toBe("permission-required");

    held = true;
    added[0]!();
    expect((await settled(3)).status).toBe("active");
    protection.recheck();
    await settled(4);
    expect(changed).toHaveLength(1);

    value = "default";
    levelOfControl = "controlled_by_other_extensions";
    changed[0]!();
    expect((await settled(5)).status).toBe("conflicted");
  });

  it("reports another extension controlling the setting", async () => {
    setting.set.mockImplementation(async () => {});
    levelOfControl = "controlled_by_other_extensions";
    create().sync(true);

    const health = await settled(1);
    expect(health.status).toBe("conflicted");
    expect(health.message).toContain("Another extension");
  });

  it("reports a setting that extensions cannot control", async () => {
    setting.set.mockImplementation(async () => {});
    levelOfControl = "not_controllable";
    create().sync(true);

    const health = await settled(1);
    expect(health.status).toBe("conflicted");
    expect(health.message).toContain("cannot be changed by extensions");
  });

  it("accepts an equally strict value held by another extension", async () => {
    setting.set.mockImplementation(async () => {});
    value = "disable_non_proxied_udp";
    levelOfControl = "controlled_by_other_extensions";
    create().sync(true);

    expect((await settled(1)).status).toBe("active");
  });

  it("uses Firefox's proxy-only policy, which also covers tabs loaded before the exit node", async () => {
    create("firefox").sync(true);

    expect((await settled(1)).status).toBe("active");
    expect(setting.set).toHaveBeenCalledWith({ value: "proxy_only" });
  });

  it("does not accept Firefox's weaker policy held by another extension", async () => {
    setting.set.mockImplementation(async () => {});
    value = "disable_non_proxied_udp";
    levelOfControl = "controlled_by_other_extensions";
    create("firefox").sync(true);

    expect((await settled(1)).status).toBe("conflicted");
  });

  it("reports a weaker policy that applies to private windows only", async () => {
    privateValue = "default";
    create().sync(true);

    const health = await settled(1);
    expect(health.status).toBe("conflicted");
    expect(health.message).toContain("in private windows");
    expect(setting.get).toHaveBeenCalledWith({ incognito: true });
  });

  it("does not read the private-window policy without access to private windows", async () => {
    privateWindows = false;
    privateValue = "default";
    create().sync(true);

    expect((await settled(1)).status).toBe("active");
    expect(setting.get).not.toHaveBeenCalledWith({ incognito: true });
  });

  it("warns as soon as another extension takes the setting over, without writing it again", async () => {
    create().sync(true);
    await settled(1);
    expect(changed).toHaveLength(1);
    setting.set.mockClear();

    value = "default";
    levelOfControl = "controlled_by_other_extensions";
    changed[0]!();
    expect((await settled(2)).status).toBe("conflicted");

    value = "disable_non_proxied_udp";
    levelOfControl = "controlled_by_this_extension";
    changed[0]!();
    expect((await settled(3)).status).toBe("active");
    expect(setting.set).not.toHaveBeenCalled();
  });

  it("ignores setting changes while no exit node is selected", async () => {
    create().sync(false);
    await settled(1);
    setting.get.mockClear();

    changed[0]!();
    await Promise.resolve();
    await Promise.resolve();
    expect(setting.get).not.toHaveBeenCalled();
    expect(reports).toHaveLength(1);
  });

  it("notices on recheck that the setting was taken over", async () => {
    const protection = create();
    protection.sync(true);
    await settled(1);

    setting.set.mockImplementation(async () => {});
    value = "default";
    levelOfControl = "controlled_by_other_extensions";
    protection.recheck();

    expect((await settled(2)).status).toBe("conflicted");
  });

  it("reports a rejected call", async () => {
    setting.set.mockRejectedValue(new Error("refused"));
    create().sync(true);

    const health = await settled(1);
    expect(health.status).toBe("unavailable");
    expect(health.message).toContain("did not accept");
  });

  it("explains a Firefox refusal when private windows are not allowed", async () => {
    setting.set.mockRejectedValue(new Error("refused"));
    privateWindows = false;
    create("firefox").sync(true);

    const health = await settled(1);
    expect(health.status).toBe("private-windows-required");
    expect(health.message).toContain("Private Windows");
  });

  it("does not blame private windows for a Firefox failure when they are allowed", async () => {
    setting.set.mockRejectedValue(new Error("refused"));
    create("firefox").sync(true);

    expect((await settled(1)).status).toBe("unavailable");
  });

  it("reports the API missing even though the permission is held", async () => {
    delete mutableChrome.privacy;
    create().sync(true);

    expect((await settled(1)).status).toBe("unavailable");
  });

  it("keeps working after a failed clear", async () => {
    setting.clear.mockRejectedValueOnce(new Error("refused"));
    const protection = create();
    protection.sync(false);
    await settled(1);
    protection.sync(true);

    expect((await settled(2)).status).toBe("active");
  });

  it("reports only the newest decision when the selection flips mid-call", async () => {
    let release!: () => void;
    setting.set.mockImplementationOnce(
      () => new Promise<void>((resolve) => { release = resolve; }),
    );
    const protection = create();
    protection.sync(true);
    await vi.waitFor(() => expect(setting.set).toHaveBeenCalled());
    protection.sync(false);
    release();

    expect((await settled(1)).status).toBe("inactive");
    expect(setting.clear).toHaveBeenCalledWith({});
  });
});
