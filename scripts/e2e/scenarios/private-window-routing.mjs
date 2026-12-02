import assert from "node:assert/strict";
import { waitForPopup } from "../assertions.mjs";
import { makeControl, makeExitNodePeer, makeRunningState, expectedHostVersion } from "../fixtures.mjs";
import { createRoutingNetwork, routingTestHost, proxyCredentials } from "../network-fixture.mjs";

// Private windows run their own PAC instance, which a restored or long-lived
// regular PAC leaves unarmed. They must still reach the helper, through a
// setting Chrome does not persist, without disturbing regular routing.
export const suite = "full";
export const browsers = ["chrome"];
export const launchOptions = {
  chromeArgs: [`--host-resolver-rules=MAP ${routingTestHost} 127.0.0.1`],
};
export const control = () => makeControl({ allowRuntimeUpdates: true, proxyAuth: proxyCredentials });

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Longer than the window in which a newly installed PAC arms itself.
const PAC_AGED_MS = 4_000;

async function routeThroughExitNode(popup, network) {
  await waitForPopup(popup);
  await popup.evaluate(() => {
    const port = chrome.runtime.connect({ name: "popup" });
    port.onMessage.addListener((message) => {
      if (message.type === "state") window.routingTestState = message.state;
    });
  });
  const exit = makeExitNodePeer({ exitNode: true });
  const running = makeRunningState();
  const status = {
    ...makeRunningState({ exitNode: null, prefs: { ...running.prefs, exitNodeID: exit.id } }),
    exitNode: exit,
  };
  const update = (value) => popup.evaluate((message) => chrome.runtime.sendMessage({ tailchromeE2ENative: message }), value);
  await update({
    control: { proxyPort: network.proxyPort, status },
    reply: { procRunning: { port: network.proxyPort, pid: 1, version: expectedHostVersion, proxyAuth: proxyCredentials } },
  });
  await update({ reply: { status } });
  await popup.waitForFunction(() => {
    const state = window.routingTestState;
    return state?.routingPolicy?.mode === "active" && state.routingHealth?.status === "active" && state.selectedExitNodeID;
  }, { timeout: 15_000 });
}

// Chrome reloads the extension when private-window access changes, and
// disables an unpacked one outside developer mode until it is re-enabled.
async function allowPrivateWindows(browser, extensionId) {
  const page = await browser.newPage();
  try {
    await page.goto("chrome://extensions/");
    await page.evaluate(async (id) => {
      await new Promise((resolve) => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: id, incognitoAccess: true }, resolve));
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await new Promise((resolve) => chrome.management.setEnabled(id, true, resolve));
    }, extensionId);
    await delay(1500);
  } finally {
    await page.close();
  }
}

async function proxiedHit(network, path) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const hits = network.hits.filter((hit) => hit.path === path);
    if (hits.length > 0) return hits.every((hit) => hit.proxied);
    await delay(100);
  }
  return false;
}

export async function run({ browser, openPopup }) {
  const network = await createRoutingNetwork();
  let popup;
  try {
    popup = await openPopup();
    const extensionId = new URL(popup.url()).host;
    await allowPrivateWindows(browser, extensionId);
    popup = await openPopup();
    await routeThroughExitNode(popup, network);
    assert.equal(await popup.evaluate(() => chrome.extension.isAllowedIncognitoAccess()), true);

    for (const name of ["first", "second"]) {
      await delay(PAC_AGED_MS);
      // A private window that opens with a page already loading.
      const opened = await popup.evaluate(
        (url) => chrome.windows.create({ incognito: true, url }).then((window) => ({ id: window.id, tab: window.tabs[0].id })),
        `${network.baseURL}/${name}-private-window`,
      );
      assert.ok(await proxiedHit(network, `/${name}-private-window`), `${name} private window opened outside the exit node`);
      await popup.evaluate((tab, url) => chrome.tabs.update(tab, { url }), opened.tab, `${network.baseURL}/${name}-private-navigation`);
      assert.ok(await proxiedHit(network, `/${name}-private-navigation`), `${name} private window navigated outside the exit node`);

      const settings = await popup.evaluate(() => Promise.all([true, false].map((incognito) => new Promise((resolve) => {
        chrome.proxy.settings.get({ incognito }, (details) => resolve({
          specific: details.incognitoSpecific === true,
          arms: details.value.pacScript?.data.includes("tailchromeArmed") === true,
        }));
      }))));
      assert.deepEqual(settings, [{ specific: true, arms: false }, { specific: false, arms: true }]);
      assert.equal(await popup.evaluate(() => window.routingTestState.routingHealth.status), "active");
      // Chrome drops the private setting with the window; the next gets it again.
      await popup.evaluate((id) => chrome.windows.remove(id), opened.id);
    }
  } finally {
    await popup?.close().catch(() => {});
    await network.close();
  }
}
