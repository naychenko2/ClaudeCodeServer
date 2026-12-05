import { defineConfig } from '@playwright/test';

export default defineConfig({
  testMatch: ['mockup.spec.mjs', 'v4.spec.mjs', 'v5.spec.mjs'],
  workers: 1,
  use: { browserName: 'chromium', reducedMotion: 'reduce' },
  // Стенд нужен раннеру; сам автономный макет открываем с диска без сети.
  webServer: {
    command: 'node ../../../../frontend/scripts/cli-tui-static-stand.mjs',
    env: { CLI_TUI_STAND_PORT: '5594' },
    url: 'http://127.0.0.1:5594/',
    reuseExistingServer: true,
  },
});
