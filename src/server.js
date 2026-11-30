import { createApp } from './app.js';
import { config } from './config.js';
import { ChatRepository, openDatabase, UserRepository } from './database.js';
import { createOpenRouterChatAgentFactory } from './chat-agent.js';
import {
  createGoogleCalendarService,
  loadGoogleCredentials,
} from './google-calendar.js';

const database = openDatabase(config.databasePath);
const users = new UserRepository(database);
const chats = new ChatRepository(database);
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

if (!chatAgentFactory) {
  console.warn('OPENROUTER_API_KEY não definida; o chat ficará indisponível.');
}

const app = createApp({
  users,
  calendarService,
  config,
  chats,
  chatAgentFactory,
});

const server = app.listen(config.port, () => {
  console.log(`ChatAuxiliar disponível em http://localhost:${config.port}`);
});

function shutdown(signal) {
  console.log(`\n${signal} recebido; encerrando o servidor...`);
  server.close(() => {
    database.close();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
