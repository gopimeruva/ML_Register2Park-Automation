const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing environment variable: ${name}`);
  }
  return value;
}

function shouldRunNow() {
  // GitHub Actions cron runs in UTC.
  // This check makes sure scheduled runs only execute at 9 PM America/Chicago.
  // Manual runs will always execute.
  if (
    process.env.RUN_ONLY_AT_9PM_CHICAGO !== "true" ||
    process.env.GITHUB_EVENT_NAME !== "schedule"
  ) {
    return true;
  }

  const hour = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    hour: "2-digit",
    hour12: false
  }).format(new Date());

  return Number(hour) === 21;
}

async function clickByText(page, regex, timeout = 15000) {
  await page.getByText(regex).first().click({ timeout });
}

async function clickButtonOrText(page, regex, timeout = 15000) {
  try {
    await page.getByRole("button", { name: regex }).click({ timeout });
    return;
  } catch {}

  try {
    await page.getByRole("link", { name: regex }).click({ timeout });
    return;
  } catch {}

  await clickByText(page, regex, timeout);
}

async function fillAfterLabel(page, labelText, value) {
  const label = page.locator("label", { hasText: labelText }).first();

  try {
    const forAttr = await label.getAttribute("for", { timeout: 5000 });

    if (forAttr) {
      await page.locator(`#${forAttr}`).fill(value);
      return;
    }
  } catch {}

  const input = page
    .locator(`xpath=//label[contains(normalize-space(.), "${labelText}")]/following::input[1]`)
    .first();

  await input.fill(value);
}

async function saveScreenshot(page, screenshotPath, label) {
  await page.screenshot({
    path: screenshotPath,
    fullPage: true
  });

  console.log(`${label} screenshot saved: ${screenshotPath}`);
}

async function main() {
  if (!shouldRunNow()) {
    console.log("Not 9 PM America/Chicago. Skipping this scheduled run.");
    return;
  }

  const config = {
    url: requiredEnv("R2P_URL"),
    apartment: requiredEnv("R2P_APARTMENT"),
    make: requiredEnv("R2P_MAKE"),
    model: requiredEnv("R2P_MODEL"),
    plate: requiredEnv("R2P_LICENSE_PLATE")
  };

  const screenshotsDir = path.join(process.cwd(), "screenshots");
  fs.mkdirSync(screenshotsDir, { recursive: true });

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const screenshotPath = path.join(
    screenshotsDir,
    `register2park-${config.plate}-${timestamp}.png`
  );

  const browser = await chromium.launch({
    headless: true
  });

  const page = await browser.newPage({
    viewport: {
      width: 1280,
      height: 1600
    }
  });

  try {
    console.log("Opening Register2Park page...");
    await page.goto(config.url, {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });

    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});

    // Page 1: Continue from rules popup/page
    console.log("Clicking Continue...");
    try {
      await clickButtonOrText(page, /continue/i, 15000);
    } catch {
      console.log("Continue button not found. Moving on.");
    }

    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1500);

    // Page 2: Visitor Parking option
    console.log("Selecting Visitor Parking...");
    await clickButtonOrText(page, /visitor parking/i, 20000);

    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(1500);

    // Page 3: Fill vehicle details
    console.log("Filling vehicle details...");

    try {
      await fillAfterLabel(page, "Apartment Number", config.apartment);
      await fillAfterLabel(page, "Make", config.make);
      await fillAfterLabel(page, "Model", config.model);
      await fillAfterLabel(page, "License Plate", config.plate);
      await fillAfterLabel(page, "Confirm License Plate", config.plate);
    } catch (err) {
      console.log("Label-based fill failed. Trying input order fallback.");

      const inputs = page.locator("input");

      await inputs.nth(0).fill(config.apartment);
      await inputs.nth(1).fill(config.make);
      await inputs.nth(2).fill(config.model);
      await inputs.nth(3).fill(config.plate);
      await inputs.nth(4).fill(config.plate);
    }

    await page.waitForTimeout(1000);

    // Submit vehicle registration
    console.log("Submitting registration...");
    await clickButtonOrText(page, /submit|next|continue/i, 20000);

    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(4000);

    // Page 5 / final confirmation page screenshot
    const pageText = await page.locator("body").innerText().catch(() => "");

    console.log("Final page text preview:");
    console.log(pageText.slice(0, 2000));

    await saveScreenshot(page, screenshotPath, "Final page");

    // Only fail for obvious failure pages. Do not fail just because wording changed.
    if (/captcha|robot|invalid|error|required|denied|unable|failed/i.test(pageText)) {
      throw new Error("Registration may have failed. Check the saved screenshot.");
    }

    console.log("Registration flow completed. Final screenshot saved.");
  } catch (err) {
    console.error("Registration failed:", err.message);

    try {
      await saveScreenshot(page, screenshotPath, "Failure");
    } catch (screenshotErr) {
      console.error("Could not save failure screenshot:", screenshotErr.message);
    }

    throw err;
  } finally {
    await browser.close();
  }
}

main();