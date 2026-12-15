#!/usr/bin/env node
// Run after build:chrome. Only the native messaging port is a fixture.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { clickHeaderToggle, expectText, waitForRequest } from "./assertions.mjs";
import { makeControl, makeRunningState, makeStoppedState } from "./fixtures.mjs";
import { launch } from "./launch.mjs";
import { createNativeHost } from "./native-host.mjs";
import { createRoutingNetwork, proxyCredentials, routingTestHost } from "./network-fixture.mjs";

const network = await createRoutingNetwork();
const status = makeRunningState({ dnsRoutes: ["tailchrome.test"] });
const native = createNativeHost("chrome", makeControl({
  proxyPort: network.proxyPort,
  proxyAuth: proxyCredentials,
  // Each new port reports Running. The default startup decision corrects
  // this to Stopped. Only a user toggle should establish a running intent.
  status,
  commandReplies: { up: { status }, down: { status: makeStoppedState() } },
}));
let browser;
try {
  const dir = await native.prepareExtension(resolve(
    process.env.E2E_EXTENSION_DIR ?? "packages/extension/.output/chrome-mv3",
  ));
  const launched = await launch(dir, {
    chromeArgs: [`--host-resolver-rules=MAP ${routingTestHost} 127.0.0.1`],
  });
  browser = launched.browser;
  const { openPopup, extensionId } = launched;
  const stopWorker = async () => {
    const target = await browser.waitForTarget(t =>
      t.type() === "service_worker" && t.url().startsWith(`chrome-extension://${extensionId}/`),
    );
    await (await target.worker()).close();
  };
  const page = await browser.newPage();
  const navigate = async path => {
    const response = await page.goto(network.baseURL + path, { timeout: 10_000 });
    assert.equal(response?.status(), 200);
    assert.deepEqual(network.hits.filter(hit => hit.path === path), [{ path, proxied: true }]);
  };

  const popup = await openPopup();
  await expectText(popup, "Tailscale is not connected");
  await clickHeaderToggle(popup);
  await waitForRequest(native, "up");
  await expectText(popup, "Browser routing active");
  await popup.close();
  await navigate("/before-worker-stop");
  native.clearRequests();
  await stopWorker();

  // Observe only the test servers. A popup, navigation or debugger attached
  // to the new worker could itself wake Chrome and mask a missing alarm.
  const arms = network.armCount;
  const deadline = Date.now() + 45_000;
  while (network.armCount === arms && Date.now() < deadline) await sleep(100);
  assert.ok(network.armCount > arms, "No fresh authenticated PAC activation after worker stop");
  assert.equal((await waitForRequest(native, "init")).wantRunning, true);
  await navigate("/first-request-after-worker-stop");

  const restored = await openPopup();
  await expectText(restored, "Browser routing active");
  await clickHeaderToggle(restored);
  await waitForRequest(native, "down");
  await expectText(restored, "Tailscale is not connected");
  await restored.waitForFunction(async () => !(await chrome.alarms.get("tailchrome-routing-wake")));
  await restored.close();
  native.clearRequests();
  await stopWorker();
  const reopened = await openPopup();
  assert.equal((await waitForRequest(native, "init")).wantRunning, false);
  await expectText(reopened, "Tailscale is not connected");
  console.log("PASS: Chrome restored routing before browsing and respected manual disconnect");
} finally {
  await browser?.close();
  native.cleanup();
  await network.close();
}
