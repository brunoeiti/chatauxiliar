import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  ChatRepository,
  openDatabase,
  UserRepository,
  WhatsAppRepository,
} from '../src/database.js';
import { phoneMatches, WhatsAppManager } from '../src/whatsapp.js';

class FakeSocket {
  constructor() {
    this.ev = new EventEmitter();
    this.user = { phoneNumber: '5511999999999@s.whatsapp.net' };
    this.sent = [];
    this.logoutCalls = 0;
  }

  async sendMessage(jid, content) {
    const result = {
      key: {
        id: `bot-${this.sent.length + 1}`,
        remoteJid: jid,
        fromMe: true,
      },
      message: { conversation: content.text },
    };
    this.sent.push({ jid, content, result });
    return result;
  }

  async readMessages() {}
  async sendPresenceUpdate() {}

  async logout() {
    this.logoutCalls += 1;
  }

  end() {}
}

async function setup(t) {
  const database = openDatabase(':memory:');
  const users = new UserRepository(database);
  const accounts = new WhatsAppRepository(database);
  const chats = new ChatRepository(database);
  const user = users.create({
    name: 'Maria',
    email: 'maria@example.com',
    passwordHash: 'hash',
    phone: '(11) 99999-9999',
    calendarId: 'agenda-maria',
    calendarAclId: 'acl-maria',
  });
  const socket = new FakeSocket();
  const socketConfigs = [];
  const authDirectory = await mkdtemp(path.join(tmpdir(), 'chatauxiliar-whatsapp-'));
  const agentRuns = [];
  const fakeAgentFactory = (channel) => ({ calendarId, professionalName }) => ({
    async run(message, history) {
      agentRuns.push({ channel, calendarId, professionalName, message, history });
      const finalOutput = 'Resposta da **agenda**.';
      return {
        finalOutput,
        history: [
          ...history,
          { role: 'user', content: message },
          { role: 'assistant', content: finalOutput },
        ],
      };
    },
  });
  const manager = new WhatsAppManager({
    users,
    accounts,
    chats,
    calendarService: {},
    chatAgentFactory: fakeAgentFactory('profissional'),
    clientAgentFactory: fakeAgentFactory('cliente'),
    authDirectory,
    socketFactory: (config) => {
      socketConfigs.push(config);
      return socket;
    },
    authStateFactory: async () => ({
      state: { creds: { registered: true }, keys: {} },
      saveCreds: async () => {},
    }),
    versionFactory: async () => ({ version: [2, 3000, 1056633114], isLatest: true }),
  });

  await manager.start(user);
  t.after(async () => {
    await manager.shutdown();
    database.close();
    await rm(authDirectory, { recursive: true, force: true });
  });

  return { manager, socket, socketConfigs, accounts, chats, user, agentRuns };
}

function incoming(id, text, remoteJid = '5521988887777@s.whatsapp.net') {
  return {
    key: { id, remoteJid, fromMe: false },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: { conversation: text },
  };
}

test('valida o telefone considerando DDI e identificador de dispositivo', () => {
  assert.equal(phoneMatches('(11) 99999-9999', '5511999999999:12@s.whatsapp.net'), true);
  assert.equal(phoneMatches('+55 11 99999-9999', '5511999999999@s.whatsapp.net'), true);
  assert.equal(phoneMatches('(11) 99999-9999', '5511988887777@s.whatsapp.net'), false);
});

test('desativa consultas iniciais opcionais que podem falhar em reconexões', async (t) => {
  const { socketConfigs } = await setup(t);
  assert.equal(socketConfigs.length, 1);
  assert.equal(socketConfigs[0].fireInitQueries, false);
  assert.equal(socketConfigs[0].syncFullHistory, false);
  assert.deepEqual(socketConfigs[0].version, [2, 3000, 1056633114]);
  assert.deepEqual(socketConfigs[0].browser, ['Mac OS', 'Chrome', '14.4.1']);
});

test('gera QR, vincula a conta e expõe o estado conectado', async (t) => {
  const { manager, accounts, user } = await setup(t);
  const runtime = manager.runtimes.get(user.id);

  await manager.handleConnectionUpdate(runtime, { qr: 'QR-BAILEYS-SIMULADO' });
  const pending = await manager.getPublicState(user.id);
  assert.equal(pending.status, 'qr');
  assert.match(pending.qrCode, /^data:image\/png;base64,/);

  await manager.handleConnectionUpdate(runtime, { connection: 'open' });
  const connected = await manager.getPublicState(user.id);
  assert.equal(connected.connected, true);
  assert.equal(connected.phoneNumber, '5511999999999');
  assert.equal(accounts.findByUserId(user.id).whatsapp_jid, '5511999999999@s.whatsapp.net');
});

test('reconecta após 515 e tolera 401 temporário durante o pareamento', async (t) => {
  const { manager, socket, accounts, user } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  const secondSocket = new FakeSocket();
  const thirdSocket = new FakeSocket();
  const sockets = [secondSocket, thirdSocket];
  manager.reconnectDelayMs = 5;
  manager.socketFactory = () => sockets.shift();

  await manager.handleConnectionUpdate(runtime, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 515 } } },
  }, socket);
  assert.equal(runtime.status, 'disconnected');
  assert.match(runtime.error, /Pareamento recebido/);
  assert.equal(accounts.findByUserId(user.id), undefined);

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(runtime.socket, secondSocket);

  await manager.handleConnectionUpdate(runtime, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 } } },
  }, secondSocket);
  assert.equal(accounts.findByUserId(user.id), undefined);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(runtime.socket, thirdSocket);

  await manager.handleConnectionUpdate(runtime, { connection: 'open' }, thirdSocket);
  assert.equal(runtime.status, 'connected');
  assert.ok(accounts.findByUserId(user.id));
});

test('ignora eventos atrasados de um socket substituído', async (t) => {
  const { manager, socket, accounts, user } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  const newSocket = new FakeSocket();
  manager.reconnectDelayMs = 5;
  manager.socketFactory = () => newSocket;

  await manager.handleConnectionUpdate(runtime, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 515 } } },
  }, socket);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(runtime.socket, newSocket);

  await manager.handleConnectionUpdate(runtime, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 401 } } },
  }, socket);
  assert.equal(runtime.socket, newSocket);
  assert.equal(manager.runtimes.get(user.id), runtime);
  assert.equal(accounts.findByUserId(user.id), undefined);
});

test('responde mensagens com memória isolada por contato e ignora duplicatas', async (t) => {
  const { manager, socket, chats, user, agentRuns } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  await manager.handleConnectionUpdate(runtime, { connection: 'open' });

  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('mensagem-1', 'O que tenho hoje?')],
  });
  assert.equal(agentRuns.length, 1);
  assert.equal(agentRuns[0].calendarId, 'agenda-maria');
  assert.equal(agentRuns[0].channel, 'cliente');
  assert.equal(agentRuns[0].professionalName, 'Maria');
  assert.equal(agentRuns[0].history.length, 0);
  assert.equal(socket.sent[0].content.text, 'Resposta da *agenda*.');

  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('mensagem-1', 'O que tenho hoje?')],
  });
  assert.equal(agentRuns.length, 1, 'mensagem duplicada não deve executar o agente');

  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('mensagem-2', 'E amanhã?')],
  });
  assert.equal(agentRuns[1].history.length, 2);

  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('mensagem-3', 'Minha semana', '5531977776666@s.whatsapp.net')],
  });
  assert.equal(agentRuns[2].history.length, 0);
  assert.equal(chats.getChannelHistory(user.id, 'whatsapp', '5521988887777@s.whatsapp.net').length, 4);
  assert.equal(chats.getChannelHistory(user.id, 'whatsapp', '5531977776666@s.whatsapp.net').length, 2);
});

test('registra remetente, conteúdo recebido e resposta enviada', async (t) => {
  const { manager, user } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  await manager.handleConnectionUpdate(runtime, { connection: 'open' });
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  t.after(() => {
    console.log = originalLog;
  });

  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('mensagem-log', 'Mostre minha agenda de amanhã')],
  });

  assert.ok(logs.some((line) => (
    line.includes('Texto recebido de 5521988887777@s.whatsapp.net')
    && line.includes('Mostre minha agenda de amanhã')
  )));
  assert.ok(logs.some((line) => (
    line.includes('Resposta enviada para 5521988887777@s.whatsapp.net')
    && line.includes('Resposta da *agenda*.')
  )));
});

test('reinicia o pareamento quando o estado QR ficou sem código', async (t) => {
  const { manager, socket, socketConfigs, user } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  const newSocket = new FakeSocket();
  manager.socketFactory = () => newSocket;
  runtime.status = 'qr';
  runtime.qr = null;
  runtime.socket = null;

  await manager.start(user);
  assert.equal(runtime.socket, newSocket);
  assert.equal(socketConfigs.length, 1);
  assert.notEqual(newSocket, socket);
});

test('permite nova tentativa após conexão ficar antiga em connecting', async (t) => {
  const { manager, user } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  const newSocket = new FakeSocket();
  manager.socketFactory = () => newSocket;
  runtime.status = 'connecting';
  runtime.startedAt = Date.now() - 21_000;
  runtime.socket = null;

  await manager.start(user);
  assert.equal(runtime.socket, newSocket);
});

test('remove vínculo obsoleto quando as credenciais não estão registradas', async (t) => {
  const { manager, accounts, user } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  await manager.handleConnectionUpdate(runtime, { connection: 'open' });
  assert.ok(accounts.findByUserId(user.id));

  manager.authStateFactory = async () => ({
    state: { creds: { registered: false }, keys: {} },
    saveCreds: async () => {},
  });
  runtime.status = 'disconnected';
  runtime.socket = null;
  await manager.start(user);

  assert.equal(accounts.findByUserId(user.id), undefined);
  const state = await manager.getPublicState(user.id);
  assert.equal(state.linked, false);
  assert.equal(state.connected, false);
});

test('envio pelo painel aguarda a conta vinculada reconectar', async (t) => {
  const { manager, socket, user } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  const clientJid = '5521988887777@s.whatsapp.net';
  await manager.handleConnectionUpdate(runtime, { connection: 'open' });
  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('cliente-antes', 'Olá', clientJid)],
  });

  const secondSocket = new FakeSocket();
  manager.socketFactory = () => secondSocket;
  manager.connectionWaitMs = 300;
  await manager.handleConnectionUpdate(runtime, {
    connection: 'close',
    lastDisconnect: { error: { output: { statusCode: 500 } } },
  }, socket);
  assert.equal(runtime.status, 'disconnected');

  const sending = manager.sendProfessionalMessage(user.id, clientJid, 'Mensagem após reconexão');
  await new Promise((resolve) => setTimeout(resolve, 30));
  await manager.handleConnectionUpdate(runtime, { connection: 'open' }, secondSocket);
  await sending;

  assert.equal(secondSocket.sent.at(-1).content.text, 'Mensagem após reconexão');
});

test('agrupa LID e telefone do mesmo cliente em uma única conversa', async (t) => {
  const { manager, socket, accounts, chats, user, agentRuns } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  const lid = '84121380454570@lid';
  const phoneJid = '5521988887777@s.whatsapp.net';
  await manager.handleConnectionUpdate(runtime, { connection: 'open' });

  const byLid = incoming('lid-1', 'Primeira mensagem', lid);
  byLid.key.senderPn = '5521988887777:3@s.whatsapp.net';
  await manager.handleUpsert(runtime, { type: 'notify', messages: [byLid] });
  assert.ok(chats.getChannelConversation(user.id, 'whatsapp', phoneJid));
  assert.equal(chats.getChannelConversation(user.id, 'whatsapp', lid), undefined);
  assert.equal(socket.sent[0].jid, phoneJid);
  assert.equal(accounts.findContactAlias(user.id, lid), phoneJid);

  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('lid-2', 'Mesma conversa por LID', lid)],
  });
  assert.equal(agentRuns[1].history.length, 2);

  const byPhone = incoming('pn-1', 'Agora pelo telefone', '5521988887777:8@s.whatsapp.net');
  byPhone.key.remoteJidAlt = lid;
  await manager.handleUpsert(runtime, { type: 'notify', messages: [byPhone] });
  assert.equal(agentRuns[2].history.length, 4);
  assert.equal(chats.listChannelConversations(user.id, 'whatsapp').length, 1);
  assert.equal(chats.listChannelMessages(user.id, 'whatsapp', phoneJid).length, 6);
});

test('mensagem profissional pausa a IA e preserva mensagens recebidas na pausa', async (t) => {
  const { manager, chats, user, agentRuns } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  const clientJid = '5521988887777@s.whatsapp.net';
  await manager.handleConnectionUpdate(runtime, { connection: 'open' });

  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('cliente-1', 'Tem horário amanhã?', clientJid)],
  });
  assert.equal(agentRuns.length, 1);
  assert.equal(chats.getChannelConversation(user.id, 'whatsapp', clientJid).pause_until, null);

  await manager.sendProfessionalMessage(user.id, clientJid, 'Olá, eu assumo este atendimento.');
  const paused = chats.getChannelConversation(user.id, 'whatsapp', clientJid);
  assert.ok(Date.parse(paused.pause_until) > Date.now() + 9 * 60 * 1000);

  const pausedMessage = incoming('cliente-2', 'Pode ser às 14h?', clientJid);
  pausedMessage.pushName = 'João Cliente';
  await manager.handleUpsert(runtime, { type: 'notify', messages: [pausedMessage] });
  assert.equal(agentRuns.length, 1, 'mensagem durante a pausa não deve chamar o agente');
  const messages = chats.listChannelMessages(user.id, 'whatsapp', clientJid);
  assert.deepEqual(messages.map((message) => message.source), ['client', 'agent', 'professional', 'client']);
  assert.equal(messages[3].content, 'Pode ser às 14h?');
  assert.equal(chats.getChannelHistory(user.id, 'whatsapp', clientJid).length, 4);

  chats.database.prepare(`
    UPDATE channel_chat_sessions SET pause_until = ?
    WHERE user_id = ? AND channel = 'whatsapp' AND contact_id = ?
  `).run(new Date(Date.now() - 1000).toISOString(), user.id, clientJid);
  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('cliente-3', 'Quero confirmar', clientJid)],
  });
  assert.equal(agentRuns.length, 2);
  assert.equal(agentRuns[1].history.length, 4);
  assert.equal(agentRuns[1].history[3].content, 'Pode ser às 14h?');
});

test('mensagem direta no WhatsApp pausa a IA, mas resposta do bot não pausa', async (t) => {
  const { manager, socket, chats, user, agentRuns } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  const clientJid = '5521988887777@s.whatsapp.net';
  await manager.handleConnectionUpdate(runtime, { connection: 'open' });
  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('cliente-1', 'Olá', clientJid)],
  });

  const botMessage = {
    key: socket.sent[0].result.key,
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: { conversation: 'Resposta da *agenda*.' },
  };
  await manager.handleUpsert(runtime, { type: 'notify', messages: [botMessage] });
  assert.equal(chats.getChannelConversation(user.id, 'whatsapp', clientJid).pause_until, null);

  const manual = incoming('manual-1', 'Agora eu respondo pessoalmente.', clientJid);
  manual.key.fromMe = true;
  await manager.handleUpsert(runtime, { type: 'notify', messages: [manual] });
  assert.ok(Date.parse(chats.getChannelConversation(user.id, 'whatsapp', clientJid).pause_until) > Date.now());
  assert.equal(agentRuns.length, 1);
  assert.equal(
    chats.listChannelMessages(user.id, 'whatsapp', clientJid).at(-1).source,
    'professional',
  );
});

test('processa o chat do próprio número, unifica o portal e evita loop do bot', async (t) => {
  const { manager, socket, chats, user, agentRuns } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  await manager.handleConnectionUpdate(runtime, { connection: 'open' });
  const ownJid = '5511999999999@s.whatsapp.net';
  const selfMessage = incoming('self-1', 'Bloqueie amanhã às 14h', ownJid);
  selfMessage.key.fromMe = true;

  await manager.handleUpsert(runtime, { type: 'notify', messages: [selfMessage] });
  assert.equal(agentRuns.length, 1);
  assert.equal(agentRuns[0].calendarId, 'agenda-maria');
  assert.equal(agentRuns[0].channel, 'profissional');
  assert.equal(chats.getAgentHistory(user.id).length, 2);
  const displayed = chats.listMessages(user.id);
  assert.deepEqual(displayed.map((message) => message.channel), ['whatsapp', 'whatsapp']);
  assert.equal(displayed[0].content, 'Bloqueie amanhã às 14h');

  const botMessage = {
    key: socket.sent[0].result.key,
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: { conversation: 'Resposta da *agenda*.' },
  };
  await manager.handleUpsert(runtime, { type: 'notify', messages: [botMessage] });
  assert.equal(agentRuns.length, 1, 'a resposta do bot não deve virar nova entrada');
  assert.equal(chats.listMessages(user.id).length, 2);

  const second = incoming('self-2', 'E no sábado?', ownJid);
  second.key.fromMe = true;
  await manager.handleUpsert(runtime, { type: 'notify', messages: [second] });
  assert.equal(agentRuns[1].history.length, 2);
  assert.equal(chats.getAgentHistory(user.id).length, 4);
});

test('ignora grupos, mensagens próprias, histórico e eventos antigos', async (t) => {
  const { manager, user, agentRuns } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  await manager.handleConnectionUpdate(runtime, { connection: 'open' });

  const own = incoming('propria', 'teste');
  own.key.fromMe = true;
  const group = incoming('grupo', 'teste', '12345@g.us');
  const old = incoming('antiga', 'teste');
  old.messageTimestamp = Math.floor((Date.now() - 60 * 60 * 1000) / 1000);

  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [own, group, old],
  });
  await manager.handleUpsert(runtime, {
    type: 'append',
    messages: [incoming('historico', 'teste')],
  });
  assert.equal(agentRuns.length, 0);
});

test('desvincular remove sessão, conta e memórias do canal', async (t) => {
  const { manager, socket, accounts, chats, user } = await setup(t);
  const runtime = manager.runtimes.get(user.id);
  await manager.handleConnectionUpdate(runtime, { connection: 'open' });
  await manager.handleUpsert(runtime, {
    type: 'notify',
    messages: [incoming('mensagem-1', 'Consulte minha agenda')],
  });

  await manager.unlink(user.id);
  assert.equal(socket.logoutCalls, 1);
  assert.equal(accounts.findByUserId(user.id), undefined);
  assert.equal(chats.getChannelHistory(user.id, 'whatsapp', '5521988887777@s.whatsapp.net').length, 0);
  assert.equal((await manager.getPublicState(user.id)).linked, false);
});

test('mantém o vínculo quando o Baileys fornece somente LID', async (t) => {
  const { manager, socket, accounts, user } = await setup(t);
  socket.user = { id: '123456789012345@lid' };
  const runtime = manager.runtimes.get(user.id);

  await manager.handleConnectionUpdate(runtime, { connection: 'open' });
  assert.equal(runtime.status, 'connected');
  assert.equal(socket.logoutCalls, 0);
  const account = accounts.findByUserId(user.id);
  assert.equal(account.phone_number, user.phone);
  assert.equal(account.whatsapp_jid, '123456789012345@lid');
});

test('mantém o vínculo quando a identidade ainda não está disponível', async (t) => {
  const { manager, socket, accounts, user } = await setup(t);
  socket.user = undefined;
  const runtime = manager.runtimes.get(user.id);

  await manager.handleConnectionUpdate(runtime, { connection: 'open' });
  assert.equal(runtime.status, 'connected');
  assert.equal(socket.logoutCalls, 0);
  assert.equal(accounts.findByUserId(user.id).phone_number, user.phone);
});

test('recusa o vínculo quando o WhatsApp não corresponde ao telefone do perfil', async (t) => {
  const { manager, socket, accounts, user } = await setup(t);
  socket.user.phoneNumber = '5511988887777@s.whatsapp.net';
  const runtime = manager.runtimes.get(user.id);

  await manager.handleConnectionUpdate(runtime, { connection: 'open' });
  assert.equal(runtime.status, 'error');
  assert.match(runtime.error, /não corresponde/);
  assert.equal(socket.logoutCalls, 1);
  assert.equal(accounts.findByUserId(user.id), undefined);
});

