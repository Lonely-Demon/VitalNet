import { existsSync } from 'node:fs'
import { defineConfig } from '@playwright/test'
import base from './playwright.config.js'

// Keep the measurement runnable in local Linux workspaces that provide a
// system Chromium but do not have Playwright's pinned browser cache.
const SYSTEM_CHROMIUM = '/usr/bin/chromium'

export default defineConfig({
  ...base,
  use: {
    ...base.use,
    launchOptions: existsSync(SYSTEM_CHROMIUM)
      ? { executablePath: SYSTEM_CHROMIUM }
      : base.use.launchOptions,
  },
})
