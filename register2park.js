const { chromium } = require("playwright");
const nodemailer = require("nodemailer");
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
  // This check makes sure it only runs at 9 PM America/Chicago.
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

async function clickText(page, regex, timeout = 15000) {
  await page.getByText(regex).first().click({ timeout });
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

async function sendEmail({ subject, body, screenshotPath }) {
  const emailUser = requiredEnv("EMAIL_USER");
  const emailPassword = requiredEnv("EMAIL_APP_PASSWORD");
  const emailTo = requiredEnv("EMAIL_TO");

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: emailUser,
      pass: emailPassword
    }
  });

  await transporter.sendMail({
    from: emailUser,
    to: emailTo,
    subject,
    text: body,
    attachments: screenshotPath
      ? [
          {
            filename: path.basename(screenshotPath),
            path: screenshotPath
          }
        ]
      : []
  });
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

  const screenshotPath = path.join(process.cwd(), "register2park-confirmation.png");

  const browser = await chromium.launch({
    headless: true
  });

  const page = await browser.newPage({
    viewport: {
      width: 1280,
      height: 900
    }
  });

  try {
    await page.goto(config.url, {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });

    // Page 1: rules popup - Continue
    try {
      await page.getByRole("button", { name: /continue/i }).click({ timeout: 15000 });
    } catch {
      console.log("Continue popup not found. Moving on.");
    }

    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});

    // Page 2: select Visitor Parking
    try {
      await page.getByRole("button", { name: /visitor parking/i }).click({ timeout: 15000 });
    } catch {
      await clickText(page, /visitor parking/i);
    }

    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});

    // Page 3: fill vehicle details
    try {
      await fillAfterLabel(page, "Apartment Number", config.apartment);
      await fillAfterLabel(page, "Make", config.make);
      await fillAfterLabel(page, "Model", config.model);
      await fillAfterLabel(page, "License Plate", config.plate);
      await fillAfterLabel(page, "Confirm License Plate", config.plate);
    } catch (err) {
      console.log("Label-based filling failed. Trying input order fallback.");

      const inputs = page.locator("input");

      await inputs.nth(0).fill(config.apartment);
      await inputs.nth(1).fill(config.make);
      await inputs.nth(2).fill(config.model);
      await inputs.nth(3).fill(config.plate);
      await inputs.nth(4).fill(config.plate);
    }

    // Click Next / Submit
    try {
      await page.getByRole("button", { name: /next|submit/i }).click({ timeout: 15000 });
    } catch {
      await clickText(page, /next|submit/i);
    }

    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(3000);

    const pageText = await page.locator("body").innerText();

    if (!/approved|confirmation code|e-mail confirmation/i.test(pageText)) {
      throw new Error("Registration page did not show approval/confirmation text.");
    }

    await page.screenshot({
      path: screenshotPath,
      fullPage: true
    });

    const confirmationCodeMatch = pageText.match(/Confirmation Code:\s*([A-Z0-9]+)/i);
    const expirationMatch = pageText.match(/Expiration Date\/Time:\s*(.+)/i);

    const confirmationCode = confirmationCodeMatch ? confirmationCodeMatch[1] : "Not found";
    const expiration = expirationMatch ? expirationMatch[1] : "Not found";

    await sendEmail({
      subject: `Register2Park approved - ${config.plate}`,
      body:
        `Vehicle registration completed successfully.\n\n` +
        `License Plate: ${config.plate}\n` +
        `Confirmation Code: ${confirmationCode}\n` +
        `Expiration: ${expiration}\n\n` +
        `Screenshot attached.`,
      screenshotPath
    });

    console.log("Registration completed and email sent.");
  } catch (err) {
    console.error("Registration failed:", err);

    try {
      await page.screenshot({
        path: screenshotPath,
        fullPage: true
      });

      await sendEmail({
        subject: `Register2Park FAILED - ${config.plate}`,
        body:
          `Vehicle registration failed.\n\n` +
          `Error: ${err.message}\n\n` +
          `Failure screenshot attached.`,
        screenshotPath
      });
    } catch (emailErr) {
      console.error("Failed to send failure email:", emailErr);
    }

    throw err;
  } finally {
    await browser.close();
  }
}

main();
