import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import pino from 'pino';

const baileysLogger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'warn' });
const MANUAL_PAUSE_MS = 10 * 60 * 1000;

function digits(value = '') {
  return String(value).replace(/\D/g, '');
}

function connectedPhoneDigits(value) {
  return digits(String(value).split('@')[0].split(':')[0]);
}

function normalizeJid(value) {
  if (typeof value !== 'string' || !value.includes('@')) return '';
  const [user, server] = value.split('@');
  return `${user.split(':')[0]}@${server}`;
}

function isPhoneJid(value) {
  return typeof value === 'string' && value.endsWith('@s.whatsapp.net');
}

function botReplySignature(remoteJid, text) {
  return `${normalizeJid(remoteJid)}:${text}`;
}

export function phoneMatches(registeredPhone, connectedPhone) {
  const registered = digits(registeredPhone);
  const connected = connectedPhoneDigits(connectedPhone);
  if (!registered || !connected) return false;
  return registered === connected || connected.endsWith(registered);
}

function messageText(message) {
  let content = message.message;
  for (const wrapper of [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'documentWithCaptionMessage',
  ]) {
    content = content?.[wrapper]?.message || content;
  }

  return (
    content?.conversation
    || content?.extendedTextMessage?.text
    || content?.imageMessage?.caption
    || content?.videoMessage?.caption
    || ''
  ).trim();
}

function timestampInSeconds(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value?.toNumber === 'function') return value.toNumber();
  return Number(value || 0);
}

function disconnectStatus(error) {
  return error?.output?.statusCode
    || error?.statusCode
    || error?.response?.status;
}

function whatsappReply(text) {
  return text.replace(/\*\*([^*]+)\*\*/g, '*$1*');
}

export class WhatsAppManager {
  constructor({
    users,
    accounts,
    chats,
    calendarService,
    chatAgentFactory,
    clientAgentFactory,
    authDirectory,
    socketFactory = makeWASocket,
    authStateFactory = useMultiFileAuthState,
    reconnectDelayMs = 5000,
    connectionWaitMs = 15_000,
    versionFactory = fetchLatestWaWebVersion,
    fallbackVersionFactory = fetchLatestBaileysVersion,
  }) {
    this.users = users;
    this.accounts = accounts;
    this.chats = chats;
    this.calendarService = calendarService;
    this.chatAgentFactory = chatAgentFactory;
    this.clientAgentFactory = clientAgentFactory;
    this.authDirectory = authDirectory;
    this.socketFactory = socketFactory;
    this.authStateFactory = authStateFactory;
    this.reconnectDelayMs = reconnectDelayMs;
    this.connectionWaitMs = connectionWaitMs;
    this.versionFactory = versionFactory;
    this.fallbackVersionFactory = fallbackVersionFactory;
    this.versionCache = null;
    this.runtimes = new Map();
    this.queues = new Map();
    this.shuttingDown = false;
  }

  authPath(userId) {
    return path.join(this.authDirectory, String(userId));
  }

  async restoreConnections() {
    const accounts = this.accounts.listAll();
    await Promise.allSettled(accounts.map(async (account) => {
      const user = this.users.findById(account.user_id);
      if (user) await this.start(user);
    }));
  }

  async start(user) {
    if (this.shuttingDown) return;
    const existing = this.runtimes.get(user.id);
    if (existing?.startPromise) return existing.startPromise;
    if (existing?.status === 'connected' && existing.socket) return;
    if (existing?.status === 'qr' && existing.qr) return;
    if (existing?.status === 'connecting' && Date.now() - existing.startedAt < 20_000) return;

    const runtime = existing || {
      user,
      status: 'connecting',
      qr: null,
      error: null,
      controllers: new Set(),
      intentionalClose: false,
      pendingCreds: Promise.resolve(),
      restartRequiredAt: 0,
      ownJids: new Set(),
      contactControllers: new Map(),
      botMessageIds: new Set(),
      botReplySignatures: new Map(),
    };
    runtime.user = user;
    runtime.status = 'connecting';
    runtime.startedAt = Date.now();
    runtime.error = null;
    runtime.qr = null;
    runtime.intentionalClose = false;
    clearTimeout(runtime.reconnectTimer);
    this.runtimes.set(user.id, runtime);

    runtime.startPromise = (async () => {
      if (runtime.socket) {
        runtime.intentionalClose = true;
        await runtime.socket.end?.(undefined).catch(() => {});
        runtime.socket = null;
        runtime.intentionalClose = false;
      }
      await runtime.pendingCreds;
      return this.createConnection(runtime);
    })()
      .catch((error) => {
        console.error(`Falha ao iniciar WhatsApp do usuário ${user.id}:`, error);
        if (this.runtimes.get(user.id) === runtime) {
          runtime.status = 'error';
          runtime.error = 'Não foi possível iniciar a conexão. Gere um novo QR Code.';
          runtime.socket = null;
        }
      })
      .finally(() => {
        runtime.startPromise = null;
      });

    return runtime.startPromise;
  }

  async resolveVersion() {
    if (this.versionCache && this.versionCache.expiresAt > Date.now()) {
      return this.versionCache.value;
    }

    let version;
    try {
      const result = await this.versionFactory();
      version = result.version;
    } catch {
      try {
        const result = await this.fallbackVersionFactory();
        version = result.version;
      } catch {
        version = DEFAULT_CONNECTION_CONFIG.version;
      }
    }

    this.versionCache = { value: version, expiresAt: Date.now() + 5 * 60 * 1000 };
    return version;
  }

  async createConnection(runtime) {
    const { user } = runtime;
    const version = await this.resolveVersion();
    await mkdir(this.authPath(user.id), { recursive: true });
    const { state, saveCreds } = await this.authStateFactory(this.authPath(user.id));
    if (!state.creds.registered && this.accounts.findByUserId(user.id)) {
      // Um vínculo antigo no banco não é suficiente: sem registro, o socket não consegue abrir.
      console.warn(`Credenciais WhatsApp não registradas para o usuário ${user.id}; vínculo obsoleto removido.`);
      this.accounts.delete(user.id);
    }
    const socket = this.socketFactory({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
      },
      browser: Browsers.macOS('Chrome'),
      logger: baileysLogger,
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
      // Evita falhas de fetchPrivacySettings() durante reconexões.
      // Essas consultas de props/blocklist/privacidade não são necessárias para o chat.
      fireInitQueries: false,
      connectTimeoutMs: 60_000,
      defaultQueryTimeoutMs: 60_000,
    });
    runtime.socket = socket;

    socket.ev.on('creds.update', () => {
      runtime.pendingCreds = runtime.pendingCreds
        .then(saveCreds)
        .catch((error) => console.error(`Falha ao salvar credenciais do usuário ${user.id}:`, error));
    });
    socket.ev.on('connection.update', (update) => {
      this.handleConnectionUpdate(runtime, update, socket).catch((error) => {
        console.error(`Erro na conexão WhatsApp do usuário ${user.id}:`, error);
      });
    });
    socket.ev.on('messages.upsert', (event) => {
      if (runtime.socket !== socket) return;
      this.handleUpsert(runtime, event).catch((error) => {
        console.error(`Erro ao receber mensagens do usuário ${user.id}:`, error);
      });
    });
  }

  async handleConnectionUpdate(runtime, update, socket = runtime.socket) {
    const { user } = runtime;
    if (this.runtimes.get(user.id) !== runtime) return;
    if (socket && runtime.socket !== socket) return;

    if (update.qr) {
      runtime.qr = update.qr;
      runtime.status = 'qr';
      runtime.error = null;
      return;
    }

    if (update.connection === 'open') {
      const connectedJid = socketPhone(runtime.socket?.user);
      if (connectedJid && !phoneMatches(user.phone, connectedJid)) {
        runtime.status = 'error';
        runtime.error = 'O WhatsApp conectado não corresponde ao telefone cadastrado. Atualize o perfil ou use a conta correta.';
        runtime.intentionalClose = true;
        console.warn(`WhatsApp recusado para o usuário ${user.id}: número conectado diverge do perfil.`);
        await runtime.socket?.logout().catch(() => {});
        await this.removeConnectionData(user.id);
        return;
      }

      runtime.ownJids = new Set([
        runtime.socket?.user?.id,
        runtime.socket?.user?.lid,
        runtime.socket?.user?.phoneNumber,
      ].map(normalizeJid).filter(Boolean));

      // LID ou identidade temporariamente indisponível não são motivos para desconectar o aparelho.
      const phoneNumber = connectedJid ? connectedPhoneDigits(connectedJid) : user.phone;
      this.accounts.upsert({
        userId: user.id,
        phoneNumber,
        whatsappJid: connectedJid || runtime.socket?.user?.id || user.phone,
      });
      runtime.status = 'connected';
      runtime.qr = null;
      runtime.error = null;
      console.log(`WhatsApp conectado para o usuário ${user.id}.`);
      return;
    }

    if (update.connection !== 'close') return;

    runtime.qr = null;
    runtime.socket = null;
    const statusCode = disconnectStatus(update.lastDisconnect?.error);
    const recentRestart = runtime.restartRequiredAt
      && Date.now() - runtime.restartRequiredAt < 30_000;

    if (statusCode === DisconnectReason.restartRequired) {
      // O 515 é obrigatório após o QR: as credenciais foram salvas e um novo socket deve ser criado.
      runtime.restartRequiredAt = Date.now();
      this.scheduleReconnect(runtime, Math.min(this.reconnectDelayMs, 1000), 'Pareamento recebido. Concluindo a conexão...');
      return;
    }

    if (statusCode === DisconnectReason.loggedOut && !recentRestart) {
      await this.removeConnectionData(user.id);
      if (this.runtimes.get(user.id) === runtime) this.runtimes.delete(user.id);
      return;
    }

    if (runtime.intentionalClose || this.shuttingDown) return;

    if (recentRestart) {
      // Conflict/replaced, device_removed e timeouts podem ocorrer durante a sincronização pós-QR.
      this.scheduleReconnect(runtime, Math.min(this.reconnectDelayMs, 1000), 'Concluindo a sincronização do WhatsApp...');
      return;
    }

    const linked = this.accounts.findByUserId(user.id);
    runtime.status = 'disconnected';
    if (linked) {
      this.scheduleReconnect(runtime, this.reconnectDelayMs, 'Conexão interrompida. Tentando reconectar...');
    } else {
      runtime.error = 'O QR Code expirou. Gere um novo código para continuar.';
    }
  }

  scheduleReconnect(runtime, delay, message) {
    runtime.status = 'disconnected';
    runtime.error = message;
    clearTimeout(runtime.reconnectTimer);
    runtime.reconnectTimer = setTimeout(() => {
      if (this.runtimes.get(runtime.user.id) !== runtime) return;
      if (runtime.intentionalClose || this.shuttingDown) return;
      this.start(runtime.user).catch(() => {});
    }, delay);
    runtime.reconnectTimer.unref?.();
  }

  async handleUpsert(runtime, event) {
    if (event.type !== 'notify' || runtime.status !== 'connected') return;

    for (const message of event.messages) {
      const remoteJid = await this.resolveContactJid(runtime, message);
      const messageId = message.key?.id;
      const text = messageText(message);
      const isPrivate = remoteJid
        && remoteJid !== 'status@broadcast'
        && !remoteJid.endsWith('@g.us')
        && !remoteJid.endsWith('@broadcast')
        && !remoteJid.endsWith('@newsletter');
      const isSelfConversation = message.key.fromMe && this.isOwnJid(runtime, remoteJid);
      const isBotReply = message.key.fromMe && this.isBotReply(runtime, messageId, remoteJid, text);

      if (isBotReply) continue;
      if (!remoteJid || !messageId || !isPrivate) continue;

      const timestamp = timestampInSeconds(message.messageTimestamp);
      if (timestamp && timestamp < (Date.now() - 5 * 60 * 1000) / 1000) continue;

      if (message.key.fromMe && !isSelfConversation) {
        await this.handleProfessionalOutgoing(runtime, remoteJid, message, text);
        continue;
      }

      if (text) {
        if (isSelfConversation) {
          console.log(`[WhatsApp] Texto recebido do próprio número (${remoteJid}): ${text}`);
        } else {
          console.log(`[WhatsApp] Texto recebido de ${remoteJid}: ${text}`);
        }
      }

      if (!this.accounts.claimMessage(runtime.user.id, messageId)) continue;

      const queueKey = `${runtime.user.id}:${remoteJid}`;
      const previous = this.queues.get(queueKey) || Promise.resolve();
      const task = previous
        .catch(() => {})
        .then(() => this.handleMessage(runtime, remoteJid, message));
      this.queues.set(queueKey, task);
      task.finally(() => {
        if (this.queues.get(queueKey) === task) this.queues.delete(queueKey);
      }).catch(() => {});
      await task;
    }
  }

  async resolveContactJid(runtime, message) {
    const userId = runtime.user.id;
    const remoteJid = message.key?.remoteJid || '';
    const candidates = [
      remoteJid,
      message.key?.remoteJidAlt,
      message.key?.participantAlt,
      message.key?.participantPn,
      ...(!message.key?.fromMe ? [message.key?.senderPn] : []),
    ].filter(Boolean).map(normalizeJid);
    const phoneJid = candidates.find(isPhoneJid);
    const canonicalJid = phoneJid
      || this.accounts.findContactAlias(userId, normalizeJid(remoteJid))
      || normalizeJid(remoteJid);

    if (!canonicalJid) return remoteJid;

    const aliases = new Set([
      ...candidates,
      message.key?.participantLid,
      message.key?.senderLid,
    ].filter((value) => typeof value === 'string' && value.includes('@')).map(normalizeJid));

    for (const alias of aliases) {
      this.accounts.saveContactAlias(userId, alias, canonicalJid);
      if (alias !== canonicalJid) {
        this.chats.mergeChannelContact({
          userId,
          channel: 'whatsapp',
          sourceContactId: alias,
          targetContactId: canonicalJid,
        });
      }
    }
    return canonicalJid;
  }

  isOwnJid(runtime, remoteJid) {
    return Boolean(remoteJid && runtime.ownJids.has(normalizeJid(remoteJid)));
  }

  isBotReply(runtime, messageId, remoteJid, text) {
    if (runtime.botMessageIds.has(messageId)) return true;
    const signature = botReplySignature(remoteJid, text);
    const expiresAt = runtime.botReplySignatures.get(signature);
    if (!expiresAt) return false;
    runtime.botReplySignatures.delete(signature);
    return expiresAt >= Date.now();
  }

  abortContact(runtime, remoteJid) {
    const controllers = runtime.contactControllers.get(remoteJid);
    if (!controllers) return;
    for (const controller of controllers) controller.abort();
    runtime.contactControllers.delete(remoteJid);
  }

  async handleProfessionalOutgoing(runtime, remoteJid, message, text) {
    const content = text || '[Mensagem sem texto]';
    this.abortContact(runtime, remoteJid);
    this.chats.appendChannelMessage({
      userId: runtime.user.id,
      channel: 'whatsapp',
      contactId: remoteJid,
      role: 'assistant',
      source: 'professional',
      content,
      historyItem: { role: 'assistant', content },
      externalId: message.key.id,
      pauseUntil: new Date(Date.now() + MANUAL_PAUSE_MS).toISOString(),
    });
    console.log(`[WhatsApp] Mensagem manual do profissional para ${remoteJid}: ${content}`);
    console.log(`[WhatsApp] IA pausada por 10 minutos para ${remoteJid}.`);
  }

  async ensureConnected(userId) {
    let runtime = this.runtimes.get(userId);
    if (runtime?.status === 'connected' && runtime.socket) return runtime;

    const linkedAccount = this.accounts.findByUserId(userId);
    if (!linkedAccount) {
      throw new Error('Nenhuma conta WhatsApp está vinculada. Conecte-a pelo perfil antes de enviar.');
    }

    const user = this.users.findById(userId);
    if (!user) throw new Error('Usuário não encontrado.');

    if (runtime?.status === 'connected' && !runtime.socket) {
      runtime.status = 'disconnected';
    }
    await this.start(user);

    const startedAt = Date.now();
    while (Date.now() - startedAt < this.connectionWaitMs) {
      runtime = this.runtimes.get(userId);
      if (runtime?.status === 'connected' && runtime.socket) return runtime;
      if (runtime?.status === 'error') {
        throw new Error(runtime.error || 'Não foi possível conectar o WhatsApp.');
      }
      if (!this.accounts.findByUserId(userId)) {
        throw new Error('A sessão do WhatsApp foi desvinculada. Conecte-a novamente pelo perfil.');
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const status = this.runtimes.get(userId)?.status || 'não iniciado';
    console.warn(`Envio pelo painel aguardou conexão do usuário ${userId}; estado: ${status}.`);
    throw new Error('A conexão do WhatsApp está sendo restabelecida. Tente novamente em alguns segundos.');
  }

  async sendProfessionalMessage(userId, remoteJid, text) {
    const runtime = await this.ensureConnected(userId);
    if (!this.chats.getChannelConversation(userId, 'whatsapp', remoteJid)) {
      throw new Error('Conversa não encontrada.');
    }

    this.abortContact(runtime, remoteJid);
    const sent = await this.sendWhatsAppText(runtime, remoteJid, text, { automatic: false });
    this.chats.appendChannelMessage({
      userId,
      channel: 'whatsapp',
      contactId: remoteJid,
      role: 'assistant',
      source: 'professional',
      content: text,
      historyItem: { role: 'assistant', content: text },
      externalId: sent?.key?.id || null,
      pauseUntil: new Date(Date.now() + MANUAL_PAUSE_MS).toISOString(),
    });
    console.log(`[WhatsApp] Mensagem do painel enviada para ${remoteJid}: ${text}`);
    return sent;
  }

  async sendWhatsAppText(runtime, remoteJid, text, { automatic = true } = {}) {
    const signature = botReplySignature(remoteJid, text);
    if (automatic) {
      runtime.botReplySignatures.set(signature, Date.now() + 60_000);
      if (runtime.botReplySignatures.size > 100) {
        const oldest = runtime.botReplySignatures.keys().next().value;
        runtime.botReplySignatures.delete(oldest);
      }
    }

    try {
      const sent = await runtime.socket?.sendMessage(remoteJid, { text });
      if (automatic && sent?.key?.id) {
        runtime.botMessageIds.add(sent.key.id);
        if (runtime.botMessageIds.size > 500) {
          const oldest = runtime.botMessageIds.values().next().value;
          runtime.botMessageIds.delete(oldest);
        }
      }
      console.log(`[WhatsApp] Resposta enviada para ${remoteJid}: ${text}`);
      return sent;
    } catch (error) {
      runtime.botReplySignatures.delete(signature);
      throw error;
    }
  }

  async handleMessage(runtime, remoteJid, message) {
    const text = messageText(message);
    if (!text) {
      await this.sendWhatsAppText(
        runtime,
        remoteJid,
        'No momento, consigo responder apenas mensagens de texto sobre a agenda.',
      );
      return;
    }

    if (text.length > 4000) {
      await this.sendWhatsAppText(
        runtime,
        remoteJid,
        'A mensagem ultrapassa 4.000 caracteres. Envie um pedido menor sobre a agenda.',
      );
      return;
    }

    const selfConversation = message.key.fromMe && this.isOwnJid(runtime, remoteJid);

    if (!selfConversation) {
      const conversation = this.chats.getChannelConversation(runtime.user.id, 'whatsapp', remoteJid);
      if (conversation?.pause_until && Date.parse(conversation.pause_until) > Date.now()) {
        this.chats.appendChannelMessage({
          userId: runtime.user.id,
          channel: 'whatsapp',
          contactId: remoteJid,
          contactName: message.pushName || null,
          role: 'user',
          source: 'client',
          content: text,
          historyItem: { role: 'user', content: text },
        });
        console.log(`[WhatsApp] Mensagem armazenada sem resposta automática durante a pausa de ${remoteJid}.`);
        return;
      }
    }

    const agentFactory = selfConversation ? this.chatAgentFactory : this.clientAgentFactory;
    if (!agentFactory) return;

    const controller = new AbortController();
    runtime.controllers.add(controller);
    const contactControllers = runtime.contactControllers.get(remoteJid) || new Set();
    contactControllers.add(controller);
    runtime.contactControllers.set(remoteJid, contactControllers);

    try {
      await runtime.socket?.readMessages([message.key]).catch(() => {});
      await runtime.socket?.sendPresenceUpdate('composing', remoteJid).catch(() => {});
      const history = selfConversation
        ? this.chats.getAgentHistory(runtime.user.id)
        : this.chats.getChannelHistory(runtime.user.id, 'whatsapp', remoteJid);
      const chatAgent = agentFactory({
        calendarService: this.calendarService,
        calendarId: runtime.user.google_calendar_id,
        professionalName: runtime.user.name,
      });
      const result = await chatAgent.run(text, history, { signal: controller.signal });
      const reply = typeof result.finalOutput === 'string' ? result.finalOutput.trim() : '';
      if (!reply) throw new Error('O agente retornou uma resposta vazia.');

      if (selfConversation) {
        this.chats.saveTurn({
          userId: runtime.user.id,
          history: result.history,
          userMessage: text,
          assistantMessage: reply,
          channel: 'whatsapp',
        });
      } else {
        this.chats.saveChannelTurn({
          userId: runtime.user.id,
          channel: 'whatsapp',
          contactId: remoteJid,
          history: result.history,
          userMessage: text,
          assistantMessage: reply,
          contactName: message.pushName || null,
        });
      }

      if (
        this.runtimes.get(runtime.user.id) === runtime
        && runtime.status === 'connected'
        && !controller.signal.aborted
      ) {
        await this.sendWhatsAppText(runtime, remoteJid, whatsappReply(reply));
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        console.error(`Erro no agente WhatsApp do usuário ${runtime.user.id}:`, error);
        const reply = error?.status === 429
          ? 'O assistente atingiu um limite temporário. Aguarde um pouco e envie sua mensagem novamente.'
          : 'Não consegui falar com o assistente agora. Tente novamente em instantes.';
        await this.sendWhatsAppText(runtime, remoteJid, reply).catch(() => {});
      }
    } finally {
      runtime.controllers.delete(controller);
      contactControllers.delete(controller);
      if (contactControllers.size === 0) runtime.contactControllers.delete(remoteJid);
      await runtime.socket?.sendPresenceUpdate('paused', remoteJid).catch(() => {});
    }
  }

  async getPublicState(userId) {
    const account = this.accounts.findByUserId(userId);
    const runtime = this.runtimes.get(userId);
    const status = runtime?.status || (account ? 'disconnected' : 'idle');
    return {
      status,
      connected: status === 'connected' && Boolean(account),
      linked: Boolean(account),
      phoneNumber: account?.phone_number || null,
      error: runtime?.error || null,
      qrCode: runtime?.qr
        ? await QRCode.toDataURL(runtime.qr, { width: 264, margin: 1 })
        : null,
    };
  }

  async removeConnectionData(userId) {
    this.accounts.delete(userId);
    this.chats.clearChannel(userId, 'whatsapp');
    await rm(this.authPath(userId), { recursive: true, force: true });
  }

  async unlink(userId) {
    const runtime = this.runtimes.get(userId);
    if (runtime) {
      runtime.intentionalClose = true;
      clearTimeout(runtime.reconnectTimer);
      for (const controller of runtime.controllers) controller.abort();
      await runtime.socket?.logout().catch(() => {});
      await runtime.socket?.end?.(undefined);
      await runtime.pendingCreds;
      this.runtimes.delete(userId);
    }
    await this.removeConnectionData(userId);
  }

  async shutdown() {
    this.shuttingDown = true;
    await Promise.allSettled([...this.runtimes.values()].map(async (runtime) => {
      runtime.intentionalClose = true;
      clearTimeout(runtime.reconnectTimer);
      for (const controller of runtime.controllers) controller.abort();
      await runtime.socket?.end?.(undefined);
    }));
  }
}

function socketPhone(user) {
  return [user?.phoneNumber, user?.id].find((value) => (
    typeof value === 'string'
    && (value.endsWith('@s.whatsapp.net') || /^\d+(?::\d+)?$/.test(value))
  )) || '';
}
