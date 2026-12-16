import { readFileSync } from "node:fs";

// Chrome pauses animation frames in background tabs. These DOM assertions
// must keep observing updates when a network scenario opens another page.
const domPollingInterval = 100;

export async function waitForPopup(page) {
  await page.waitForFunction(
    () => {
      const root = document.querySelector("#root");
      if (!root) return false;
      if (root.querySelector(".spinner")) return false;
      if (root.querySelector(".skeleton")) return false;
      return root.children.length > 0;
    },
    { timeout: 10_000, polling: domPollingInterval },
  );
}

export async function visibleText(page) {
  return page.evaluate(() => document.body.innerText);
}

export async function expectText(page, expected) {
  try {
    await page.waitForFunction(
      (text) => document.body.innerText.includes(text),
      { timeout: 5_000, polling: domPollingInterval },
      expected,
    );
  } catch (err) {
    const text = await visibleText(page).catch(() => "");
    throw new Error(
      `Expected text not found: ${expected}\nVisible text:\n${text}`,
      { cause: err },
    );
  }
}

export async function expectNoText(page, unexpected) {
  const text = await visibleText(page);
  if (text.includes(unexpected)) {
    throw new Error(`Unexpected text found: ${unexpected}`);
  }
}

export async function getProxyConfig(page) {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        chrome.proxy.settings.get({ incognito: false }, (details) => {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message));
          else resolve(details.value);
        });
      }),
  );
}

/**
 * Return whether a generated PAC script contains an exact host comparison.
 * Extracting the quoted operands first prevents lookalike domains from
 * satisfying an assertion through a substring match.
 */
export function pacHasExactHostRule(pacScript, expectedHost) {
  const exactHostRules = pacScript.matchAll(
    /\bhost\s*===\s*"([a-z0-9.-]+)"/g,
  );
  for (const [, host] of exactHostRules) {
    if (host === expectedHost) return true;
  }
  return false;
}

export async function clickText(page, text, selector = "button, a, [role='button'], [role='radio'], .setting-row--clickable, .setting-row, .peer-item") {
  const clicked = await page.evaluate(
    ({ text, selector }) => {
      const candidates = [...document.querySelectorAll(selector)];
      const el = candidates.find((candidate) =>
        (candidate.textContent ?? "").includes(text),
      );
      if (!el) return false;
      el.click();
      return true;
    },
    { text, selector },
  );
  if (!clicked) throw new Error(`Could not click text: ${text}`);
}

export async function clickHeaderToggle(page) {
  const clicked = await page.evaluate(() => {
    const input = document.querySelector(".header .toggle-switch input");
    if (!input) return false;
    input.click();
    return true;
  });
  if (!clicked) throw new Error("Could not click header toggle");
}

export async function setInputValue(page, selector, value) {
  await page.waitForSelector(selector, { visible: true });
  await page.focus(selector);
  try {
    await page.keyboard.down(process.platform === "darwin" ? "Meta" : "Control");
    await page.keyboard.press("A");
    await page.keyboard.up(process.platform === "darwin" ? "Meta" : "Control");
    await page.keyboard.type(value);
  } catch (err) {
    if (
      !err.message?.includes("input.performActions") ||
      !err.message.includes("does not support browsing contexts in privileged scope") ||
      await page.evaluate(() => location.protocol) !== "moz-extension:"
    ) {
      throw err;
    }
    // Current Firefox permits extension-page evaluation but rejects BiDi
    // keyboard actions there. Read the actual location above because missing
    // BiDi navigation events can leave page.url() stale at about:blank.
    // Exercise the input handlers and retain all subsequent assertions.
    console.log(`    Firefox BiDi keyboard unavailable; using DOM input for ${selector}`);
    await page.evaluate(({ selector, value }) => {
      const input = document.querySelector(selector);
      if (!(input instanceof HTMLInputElement || input instanceof HTMLTextAreaElement)) {
        throw new Error(`Expected an input or textarea: ${selector}`);
      }
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, { selector, value });
  }
}

export async function expectTextIn(page, selector, expected) {
  try {
    await page.waitForFunction(
      ({ selector, expected }) =>
        (document.querySelector(selector)?.textContent ?? "").includes(expected),
      { timeout: 5_000, polling: domPollingInterval },
      { selector, expected },
    );
  } catch (err) {
    const actual = await page
      .evaluate(
        (selector) => document.querySelector(selector)?.textContent ?? "<missing>",
        selector,
      )
      .catch(() => "<unavailable>");
    throw new Error(
      `Expected ${selector} to contain: ${expected}\nActual: ${actual}`,
      { cause: err },
    );
  }
}

/**
 * Opens a disclosure row (a `.setting-row` button carrying aria-expanded) that
 * expands an editor in place. No-op when the row is already open.
 */
export async function expandDisclosureRow(page, selector) {
  await page.waitForSelector(selector);
  const expanded = await page.evaluate((selector) => {
    const row = document.querySelector(selector);
    if (!row) return null;
    if (row.getAttribute("aria-expanded") !== "true") row.click();
    return row.getAttribute("aria-expanded");
  }, selector);
  if (expanded !== "true") {
    const text = await visibleText(page).catch(() => "");
    throw new Error(
      `Could not expand disclosure row: ${selector}\nVisible text:\n${text}`,
    );
  }
}

export async function clickToggleForLabel(page, label) {
  const clicked = await page.evaluate((label) => {
    const rows = [...document.querySelectorAll(".setting-row, .header")];
    const row = rows.find((candidate) =>
      (candidate.textContent ?? "").includes(label),
    );
    const input = row?.querySelector("input[type='checkbox']");
    if (!input) return false;
    input.click();
    return true;
  }, label);
  if (!clicked) {
    const text = await visibleText(page).catch(() => "");
    throw new Error(`Could not click toggle for label: ${label}\nVisible text:\n${text}`);
  }
}

export async function waitForRequest(nativeHost, cmd, predicate = () => true, timeoutMs = 5_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const request = nativeHost
      .readRequests()
      .find((entry) => entry.msg.cmd === cmd && predicate(entry.msg));
    if (request) return request.msg;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for native request: ${cmd}`);
}

export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}
