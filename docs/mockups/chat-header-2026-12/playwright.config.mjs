import { defineConfig } from '@playwright/test';

export default defineConfig({
  testMatch: 'mockup.spec.mjs',
  timeout: 120_000,
  workers: 1,
  use: { browserName: 'chromium', deviceScaleFactor: 1, reducedMotion: 'reduce' },
  // Для допуска штатного раннера; сам макет тест открывает по file:// без сети.
  webServer: {
    command: 'node ../../../frontend/scripts/cli-tui-static-stand.mjs',
    env: { CLI_TUI_STAND_PORT: '5593' },
    url: 'http://127.0.0.1:5593/',
    reuseExistingServer: true,
  },
});
