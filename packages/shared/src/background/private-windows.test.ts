import { afterEach, describe, expect, it, vi } from "vitest";
import { baseState } from "../__test__/fixtures";
import {
  privateWindowsUnrouted,
  readPrivateWindowAccess,
} from "./private-windows";

const mutableChrome = chrome as unknown as Record<string, unknown>;

describe("readPrivateWindowAccess", () => {
  afterEach(() => {
    delete mutableChrome.extension;
  });

  it.each([true, false])("reports the browser's answer %s", async (allowed) => {
    mutableChrome.extension = {
      isAllowedIncognitoAccess: vi.fn().mockResolvedValue(allowed),
    };

    expect(await readPrivateWindowAccess()).toBe(allowed);
  });

  it("is undefined when the browser cannot answer", async () => {
    expect(await readPrivateWindowAccess()).toBeUndefined();

    mutableChrome.extension = {
      isAllowedIncognitoAccess: vi.fn().mockRejectedValue(new Error("unavailable")),
    };
    expect(await readPrivateWindowAccess()).toBeUndefined();
  });
});

describe("privateWindowsUnrouted", () => {
  it("is true only with a selected exit node and private-window access denied", () => {
    expect(
      privateWindowsUnrouted(
        baseState({ selectedExitNodeID: "exit-1", privateWindowAccess: false }),
      ),
    ).toBe(true);
    expect(
      privateWindowsUnrouted(
        baseState({ selectedExitNodeID: "exit-1", privateWindowAccess: true }),
      ),
    ).toBe(false);
    expect(
      privateWindowsUnrouted(baseState({ selectedExitNodeID: "exit-1" })),
    ).toBe(false);
    expect(
      privateWindowsUnrouted(
        baseState({ selectedExitNodeID: null, privateWindowAccess: false }),
      ),
    ).toBe(false);
  });
});
