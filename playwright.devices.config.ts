import { devices } from "@playwright/test";
import base from "./playwright.config";

/**
 * The main journeys in the other browser engines and at phone width. Not part of the checks of every change:
 * `.github/workflows/device.yml` runs one project per job, each on its own empty database.
 * The runner resolves `operator.example` to itself (/etc/hosts), which every engine follows.
 */
const chrome = base.projects![0]!.use!;

export default {
  ...base,
  testMatch: /\/(smoke|auth-entry|onboarding-first-run|cookie-banner-first-screen|legal-navigation|journey-[a-z-]+)\.spec\.ts$/,
  projects: [
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "safari", use: { ...devices["Desktop Safari"] } },
    { name: "phone-android", use: { ...devices["Pixel 7"], launchOptions: chrome.launchOptions } },
    { name: "phone-iphone", use: { ...devices["iPhone 14"] } },
  ],
};
