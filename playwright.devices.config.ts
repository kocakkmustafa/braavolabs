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
  // Scale 1: the auth screens are measured in screenshot pixels, which the specs take as CSS pixels.
  projects: [
    { name: "firefox", use: { ...devices["Desktop Firefox"], deviceScaleFactor: 1 } },
    { name: "safari", use: { ...devices["Desktop Safari"], deviceScaleFactor: 1 } },
    { name: "phone-android", use: { ...devices["Pixel 7"], deviceScaleFactor: 1, launchOptions: chrome.launchOptions } },
    { name: "phone-iphone", use: { ...devices["iPhone 14"], deviceScaleFactor: 1 } },
  ],
};
