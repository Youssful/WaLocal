import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, maskPhone } from './config.js';
import { BotEventBus } from './events.js';
import { SettingsManager } from './settings.js';
import { ChatRegistry } from './chats.js';
import { Logger } from './logger.js';
import { StateStore } from './state.js';
import { MemoryStore } from './memory.js';
import { PromptManager } from './prompt.js';
import { LMStudioClient } from './llm.js';
import { MediaProcessor } from './media.js';
import { WhatsAppBot } from './whatsapp.js';
import { GuiServer } from './gui/server.js';

async function main() {
  const rootDir = process.cwd();
  const dataDir = path.join(rootDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const baseConfig = loadConfig(path.join(rootDir, 'config.json'));
  const eventBus = new BotEventBus();
  const settingsManager = new SettingsManager({ dataDir, baseConfig, eventBus });
  const config = settingsManager.getConfig();

  const logger = new Logger({
    logDir: path.join(dataDir, 'logs'),
    level: config.logging.level,
    maxFileSizeMB: config.logging.maxFileSizeMB,
    maxFiles: config.logging.maxFiles,
    eventBus,
  });

  logger.info('Starting WhatsApp LM Studio Auto-Reply Bot...');
  logger.info(`Owner: ${config.ownerNumber ? maskPhone(config.ownerNumber) : 'auto-detect on login'}`);
  logger.info(`LM Studio URL: ${config.lmStudio.baseUrl} | Default model: ${config.lmStudio.model}`);

  const stateStore = new StateStore({ dataDir, config, eventBus });
  const memoryStore = new MemoryStore({ dataDir, config, logger });
  const chatRegistry = new ChatRegistry({ dataDir, config, eventBus });
  const promptManager = new PromptManager({ rootDir, logger, config });
  promptManager.startWatching();

  const llmClient = new LMStudioClient({ config, logger });
  const mediaProcessor = new MediaProcessor({ config, dataDir, logger });

  // Live-apply runtime settings updates across subsystems without restart
  settingsManager.on('change', (_liveConfig, changed) => {
    if (changed?.lmStudio?.model !== undefined) {
      stateStore.setModelOverride(null);
    }
    if (changed?.takeover?.pauseMinutes !== undefined) {
      stateStore.setTakeoverMinutes(null);
    }
    if (changed?.whisper?.model !== undefined) {
      mediaProcessor._whisperPipelinePromise = null;
    }
    if (changed?.logging?.level !== undefined) {
      logger.setLevel(changed.logging.level);
    }
  });

  // Non-blocking startup health check so the user immediately sees whether LM Studio is open
  const health = await llmClient.checkHealth();
  if (health.online) {
    logger.info(`LM Studio online. Models: ${health.models.join(', ') || 'none listed'}`);
  } else {
    logger.warn(`LM Studio is currently offline (${health.error}). Bot will stay running and reply once LM Studio is started.`);
  }

  // Optional Whisper preload (disabled by default to keep startup fast)
  mediaProcessor.preloadWhisperIfEnabled();

  const bot = new WhatsAppBot({
    config,
    dataDir,
    logger,
    stateStore,
    memoryStore,
    promptManager,
    llmClient,
    mediaProcessor,
    eventBus,
    chatRegistry,
    settingsManager,
  });

  let guiServer = null;
  if (config.gui?.enabled !== false) {
    guiServer = new GuiServer({
      settingsManager,
      stateStore,
      memoryStore,
      promptManager,
      llmClient,
      chatRegistry,
      bot,
      eventBus,
      logger,
    });
    try {
      await guiServer.start({ openBrowser: Boolean(config.gui?.openBrowserOnStart) });
    } catch (err) {
      logger.error(`Failed to start local web dashboard: ${err.message}`);
    }
  }

  await bot.start();

  const shutdown = async (signal) => {
    logger.info(`Received ${signal}. Shutting down gracefully...`);
    promptManager.stopWatching();
    if (guiServer) {
      await guiServer.stop();
    }
    await bot.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => {
    logger.error(`Unhandled promise rejection: ${reason instanceof Error ? reason.message : String(reason)}`);
  });
  process.on('uncaughtException', (err) => {
    logger.error(`Uncaught exception: ${err.message}`);
  });
}

main().catch((err) => {
  console.error(`[FATAL] Failed to start bot: ${err.message}`);
  process.exit(1);
});
