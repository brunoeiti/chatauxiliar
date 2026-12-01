import { resolve } from 'node:path';
import { createApp } from './app.js';
import { config } from './config.js';
import {
  ChatRepository,
  openDatabase,
  UserRepository,
  WhatsAppRepository,
} from './database.js';
import { createOpenRouterChatAgentFactory } from './chat-agent.js';
import { createOpenRouterClientAgentFactory } from './client-chat-agent.js';
import { WhatsAppManager } from './whatsapp.js';
import {
  createGoogleCalendarService,
  loadGoogleCredentials,
} from './google-calendar.js';

const database = openDatabase(config.databasePath);
const users = new UserRepository(database);
const chats = new ChatRepository(database);
const whatsappAccounts = new WhatsAppRepository(database);
const calendarService = createGoogleCalendarService({
  credentials: loadGoogleCredentials(),
  timeZone: config.googleTimeZone,
});
const chatAgentFactory = config.openrouterApiKey
  ? createOpenRouterChatAgentFactory({
    apiKey: config.openrouterApiKey,
    modelName: config.openrouterModel,
    timeZone: config.googleTimeZone,
    siteUrl: config.openrouterSiteUrl,
  })
  : null;

const clientAgentFactory = config.openrouterApiKey
  ? createOpenRouterClientAgentFactory({
    apiKey: config.openrouterApiKey,
    modelName: config.openrouterModel,
    timeZone: config.googleTimeZone,
    siteUrl: config.openrouterSiteUrl,
  })
  : null;

if (!chatAgentFactory || !clientAgentFactory) {
  console.warn('OPENROUTER_API_KEY não definida; os chats ficarão indisponíveis.');
}

const whatsappManager = new WhatsAppManager({
  users,
  accounts: whatsappAccounts,
  chats,
  calendarService,
  chatAgentFactory,
  clientAgentFactory,
  authDirectory: resolve(config.whatsappAuthPath),
});
await whatsappManager.restoreConnections();

const app = createApp({
  users,
  calendarService,
  config,
  chats,
  chatAgentFactory,
  whatsappManager,
});

const server = app.listen(config.port, () => {
  console.log(`ChatAuxiliar disponível em http://localhost:${config.port}`);
});

server.on('error', (error) => {
  console.error('Falha ao iniciar o servidor HTTP:', error);
  if (error.code === 'EADDRINUSE') {
    console.error(`A porta ${config.port} já está em uso. Encerre o processo anterior antes de iniciar outro.`);
  }
  whatsappManager.shutdown().finally(() => {
    database.close();
    process.exit(1);
  });
});

function shutdown(signal) {
  console.log(`\n${signal} recebido; encerrando o servidor...`);
  server.close(async () => {
    await whatsappManager.shutdown();
    database.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
