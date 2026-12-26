/**
 * Phoenix Echo Bot - Telegram Mini App Integration
 *
 * Integration layer between the Telegram Mini App frontend
 * and the Phoenix Echo Bot core.
 *
 * The Mini App itself lives in its own repo (phoenix-mini-app / phoenix-command-app).
 * This adapter handles the bot-side of Mini App interactions:
 * - WebApp data received from Telegram inline buttons
 * - Mini App launch context
 * - Data validation (Telegram WebApp hash verification)
 *
 * Status: UNUSED. The work described above is done elsewhere and nothing imports this class:
 * - sign-in check: src/http-auth.js
 * - requests and questions: src/miniapp-routes.js
 * - data sent from a keyboard-button launch: src/miniapp-fallback.js
 */

export default class MiniAppChannel {
  constructor(gateway, config) {
    this.gateway = gateway;
    this.config = config;
    this.enabled = config?.channels?.miniApp?.enabled || false;
  }

  async initialize() {
    if (!this.enabled) {
      console.log('[MiniApp] Channel disabled in config');
      return;
    }
    console.log('[MiniApp] Integration layer initialized');
  }

  async handleWebAppData(data, telegramUser) {
    // TODO: Validate Telegram WebApp hash
    // TODO: Parse Mini App data payload
    // TODO: Route through agent
  }

  shutdown() {
    console.log('[MiniApp] Channel shut down');
  }
}
