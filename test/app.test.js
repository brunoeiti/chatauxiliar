import assert from 'node:assert/strict';
import { test } from 'node:test';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { createApp } from '../src/app.js';
import { ChatRepository, openDatabase, UserRepository } from '../src/database.js';

function createFakeCalendarService() {
  let sequence = 0;

  return {
    created: [],
    shared: [],
    removed: [],
    deleted: [],
    failShare: false,

    async createCalendarForUser({ name, email }) {
      sequence += 1;
      const calendarId = `calendar-${sequence}@example.com`;
      const calendarAclId = `user:${email}`;
      this.created.push({ name, email, calendarId });
      return { calendarId, calendarAclId };
    },

    async shareCalendar(calendarId, email) {
      if (this.failShare) throw new Error('Falha simulada no compartilhamento');
      this.shared.push({ calendarId, email });
      return `user:${email}`;
    },

    async removeCalendarAccess(calendarId, aclId) {
      this.removed.push({ calendarId, aclId });
    },

    async deleteCalendar(calendarId) {
      this.deleted.push(calendarId);
    },
  };
}

function setup(t) {
  const database = openDatabase(':memory:');
  const users = new UserRepository(database);
  const chats = new ChatRepository(database);
  const calendarService = createFakeCalendarService();
  const agentRuns = [];
  const whatsappManager = {
    startCalls: 0,
    unlinkCalls: 0,
    professionalMessages: [],
    async start() {
      this.startCalls += 1;
    },
    async unlink() {
      this.unlinkCalls += 1;
    },
    async sendProfessionalMessage(userId, contactId, content) {
      this.professionalMessages.push({ userId, contactId, content });
      chats.appendChannelMessage({
        userId,
        channel: 'whatsapp',
        contactId,
        role: 'assistant',
        source: 'professional',
        content,
        historyItem: { role: 'assistant', content },
        pauseUntil: new Date(Date.now() + 600000).toISOString(),
      });
      return { key: { id: 'manual-panel' } };
    },
    async getPublicState() {
      return {
        status: 'qr',
        connected: false,
        linked: false,
        phoneNumber: null,
        error: null,
        qrCode: 'data:image/png;base64,QR_SIMULADO',
      };
    },
  };
  const chatAgentFactory = ({ calendarId }) => ({
    async run(message, history) {
      agentRuns.push({ calendarId, message, history });
      const finalOutput = 'Resposta simulada do assistente.';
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
  const app = createApp({
    users,
    calendarService,
    chats,
    chatAgentFactory,
    whatsappManager,
    config: {
      isProduction: false,
      sessionSecret: 'test-secret-with-at-least-32-characters',
      openrouterModel: 'nvidia/nemotron-3.5-super-vl:free',
    },
  });

  t.after(() => database.close());
  return { app, users, chats, calendarService, agentRuns, whatsappManager };
}

function registration(overrides = {}) {
  return {
    name: 'Maria da Silva',
    email: 'maria@example.com',
    phone: '(11) 99999-9999',
    password: 'senha-segura',
    passwordConfirmation: 'senha-segura',
    ...overrides,
  };
}

async function csrf(agent, url = '/cadastro') {
  const response = await agent.get(url);
  const match = response.text.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match, `Token CSRF não encontrado em ${url}`);
  return match[1];
}

async function postForm(agent, url, values, csrfUrl) {
  const token = await csrf(agent, csrfUrl || url);
  return agent.post(url).type('form').send({ _csrf: token, ...values });
}

async function registerAgent(app, overrides = {}) {
  const agent = request.agent(app);
  const response = await postForm(agent, '/cadastro', registration(overrides));
  assert.equal(response.status, 302);
  return agent;
}

test('protege o perfil e valida os dados antes de chamar o Google', async (t) => {
  const { app, users, calendarService } = setup(t);
  const agent = request.agent(app);

  const protectedResponse = await agent.get('/perfil');
  assert.equal(protectedResponse.status, 302);
  assert.equal(protectedResponse.headers.location, '/login');

  const response = await postForm(agent, '/cadastro', registration({
    name: 'A',
    email: 'email-invalido',
    phone: '123',
    password: 'curta',
    passwordConfirmation: 'diferente',
  }));

  assert.equal(response.status, 422);
  assert.equal(calendarService.created.length, 0);
  assert.equal(users.findByEmail('email-invalido'), undefined);
});

test('cadastra usuário, guarda a agenda e abre o perfil autenticado', async (t) => {
  const { app, users, calendarService } = setup(t);
  const agent = await registerAgent(app);
  const user = users.findByEmail('maria@example.com');

  assert.ok(user);
  assert.equal(user.name, 'Maria da Silva');
  assert.equal(user.google_calendar_id, 'calendar-1@example.com');
  assert.equal(user.google_calendar_acl_id, 'user:maria@example.com');
  assert.notEqual(user.password_hash, 'senha-segura');
  assert.equal(await bcrypt.compare('senha-segura', user.password_hash), true);
  assert.deepEqual(calendarService.created[0], {
    name: 'Maria da Silva',
    email: 'maria@example.com',
    calendarId: 'calendar-1@example.com',
  });

  const profile = await agent.get('/perfil').expect(200);
  assert.match(profile.text, /Maria da Silva/);
  assert.match(profile.text, /Agenda conectada/);

  const calendar = await agent.get('/agenda');
  assert.equal(calendar.status, 302);
  assert.equal(
    calendar.headers.location,
    'https://calendar.google.com/calendar/u/0/r?cid=calendar-1%40example.com',
  );
});

test('não permite e-mail duplicado nem cria uma segunda agenda', async (t) => {
  const { app, calendarService } = setup(t);
  await registerAgent(app);

  const otherAgent = request.agent(app);
  const response = await postForm(otherAgent, '/cadastro', registration({
    name: 'Outra Maria',
    email: 'MARIA@example.com',
  }));

  assert.equal(response.status, 422);
  assert.match(response.text, /Já existe uma conta/);
  assert.equal(calendarService.created.length, 1);
});

test('rejeita login inválido e autentica com as credenciais corretas', async (t) => {
  const { app } = setup(t);
  await registerAgent(app);
  const agent = request.agent(app);

  const invalid = await postForm(agent, '/login', {
    email: 'maria@example.com',
    password: 'incorreta',
  });
  assert.equal(invalid.status, 401);
  assert.match(invalid.text, /E-mail ou senha incorretos/);

  const valid = await postForm(agent, '/login', {
    email: 'MARIA@example.com',
    password: 'senha-segura',
  });
  assert.equal(valid.status, 302);
  assert.equal(valid.headers.location, '/perfil');
  await agent.get('/perfil').expect(200);
});

test('atualiza perfil e transfere a permissão quando o e-mail muda', async (t) => {
  const { app, users, calendarService } = setup(t);
  const agent = await registerAgent(app);

  const response = await postForm(agent, '/perfil', {
    name: 'Maria Souza',
    email: 'maria.souza@example.com',
    phone: '+55 21 98888-7777',
  });

  assert.equal(response.status, 302);
  const user = users.findByEmail('maria.souza@example.com');
  assert.equal(user.name, 'Maria Souza');
  assert.equal(user.google_calendar_acl_id, 'user:maria.souza@example.com');
  assert.deepEqual(calendarService.shared, [{
    calendarId: 'calendar-1@example.com',
    email: 'maria.souza@example.com',
  }]);
  assert.deepEqual(calendarService.removed, [{
    calendarId: 'calendar-1@example.com',
    aclId: 'user:maria@example.com',
  }]);
});

test('não altera o perfil se o compartilhamento do novo e-mail falhar', async (t) => {
  const { app, users, calendarService } = setup(t);
  const agent = await registerAgent(app);
  calendarService.failShare = true;

  const response = await postForm(agent, '/perfil', {
    name: 'Nome Novo',
    email: 'novo@example.com',
    phone: '(11) 98888-7777',
  });

  assert.equal(response.status, 502);
  const user = users.findByEmail('maria@example.com');
  assert.equal(user.name, 'Maria da Silva');
  assert.equal(users.findByEmail('novo@example.com'), undefined);
});

test('altera a senha somente após confirmar a senha atual', async (t) => {
  const { app, users } = setup(t);
  const agent = await registerAgent(app);

  const invalid = await postForm(agent, '/perfil/senha', {
    currentPassword: 'errada',
    newPassword: 'nova-senha-segura',
    newPasswordConfirmation: 'nova-senha-segura',
  }, '/perfil');
  assert.equal(invalid.status, 422);

  const valid = await postForm(agent, '/perfil/senha', {
    currentPassword: 'senha-segura',
    newPassword: 'nova-senha-segura',
    newPasswordConfirmation: 'nova-senha-segura',
  }, '/perfil');
  assert.equal(valid.status, 302);

  const user = users.findByEmail('maria@example.com');
  assert.equal(await bcrypt.compare('nova-senha-segura', user.password_hash), true);
  assert.equal(await bcrypt.compare('senha-segura', user.password_hash), false);
});

test('oferece chat no perfil, usa a agenda autenticada e preserva o histórico', async (t) => {
  const { app, chats, agentRuns } = setup(t);
  const agent = await registerAgent(app);

  const profile = await agent.get('/perfil').expect(200);
  assert.match(profile.text, /href="\/chat"/);
  const chatPage = await agent.get('/chat').expect(200);
  assert.match(chatPage.text, /Como posso ajudar com sua agenda/);

  const first = await postForm(agent, '/api/chat', {
    message: 'O que tenho hoje?',
  }, '/chat');
  assert.equal(first.status, 200);
  assert.equal(first.body.reply, 'Resposta simulada do assistente.');
  assert.equal(agentRuns[0].calendarId, 'calendar-1@example.com');
  assert.equal(agentRuns[0].history.length, 0);

  const second = await postForm(agent, '/api/chat', {
    message: 'E amanhã?',
  }, '/chat');
  assert.equal(second.status, 200);
  assert.equal(agentRuns[1].history.length, 2);
  assert.equal(chats.getAgentHistory(1).length, 4);
  assert.deepEqual(
    chats.listMessages(1).map((message) => message.content),
    ['O que tenho hoje?', 'Resposta simulada do assistente.', 'E amanhã?', 'Resposta simulada do assistente.'],
  );

  const clear = await postForm(agent, '/chat/limpar', {}, '/chat');
  assert.equal(clear.status, 302);
  assert.equal(chats.listMessages(1).length, 0);
  assert.equal(chats.getAgentHistory(1).length, 0);
});

test('valida mensagens do chat sem executar o agente', async (t) => {
  const { app, chats, agentRuns } = setup(t);
  const agent = await registerAgent(app);

  const response = await postForm(agent, '/api/chat', { message: '   ' }, '/chat');
  assert.equal(response.status, 422);
  assert.equal(agentRuns.length, 0);
  assert.equal(chats.listMessages(1).length, 0);
});

test('disponibiliza mensagens do WhatsApp no chat web com identificação do canal', async (t) => {
  const { app, chats } = setup(t);
  const agent = await registerAgent(app);
  chats.saveTurn({
    userId: 1,
    history: [],
    userMessage: 'Mensagem do próprio WhatsApp',
    assistantMessage: 'Resposta do agente pelo WhatsApp',
    channel: 'whatsapp',
  });

  const response = await agent.get('/api/chat/messages').expect(200);
  assert.deepEqual(response.body.messages.map((message) => message.channel), ['whatsapp', 'whatsapp']);
  assert.equal(response.body.messages[0].content, 'Mensagem do próprio WhatsApp');

  const page = await agent.get('/chat').expect(200);
  assert.match(page.text, /Mensagem do próprio WhatsApp/);
  assert.match(page.text, /message-source">WhatsApp/);
});

test('lista atendimentos e permite resposta profissional pelo painel', async (t) => {
  const { app, chats, whatsappManager } = setup(t);
  const agent = await registerAgent(app);
  const contactId = '5521988887777@s.whatsapp.net';
  chats.appendChannelMessage({
    userId: 1,
    channel: 'whatsapp',
    contactId,
    contactName: 'João Cliente',
    role: 'user',
    source: 'client',
    content: 'Tem disponibilidade amanhã?',
    historyItem: { role: 'user', content: 'Tem disponibilidade amanhã?' },
  });

  const inbox = await agent.get('/atendimentos').expect(200);
  assert.match(inbox.text, /João Cliente/);
  assert.match(inbox.text, /Tem disponibilidade amanhã/);

  const response = await postForm(agent, '/atendimentos/mensagem', {
    contactId,
    message: 'Sim, às 14h.',
  }, '/atendimentos');
  assert.equal(response.status, 302);
  assert.deepEqual(whatsappManager.professionalMessages, [{
    userId: 1,
    contactId,
    content: 'Sim, às 14h.',
  }]);

  const updated = await agent.get('/atendimentos').expect(200);
  assert.match(updated.text, /Sim, às 14h/);
  assert.match(updated.text, /IA pausada/);
});

test('apresenta QR do WhatsApp no perfil e permite desvincular', async (t) => {
  const { app, whatsappManager } = setup(t);
  const agent = await registerAgent(app);

  const profile = await agent.get('/perfil').expect(200);
  assert.match(profile.text, /Conectar WhatsApp/);
  assert.match(profile.text, /data:image\/png;base64,QR_SIMULADO/);
  assert.ok(whatsappManager.startCalls >= 1);

  const status = await agent.get('/api/whatsapp/status').expect(200);
  assert.equal(status.body.status, 'qr');

  const response = await postForm(agent, '/whatsapp/desvincular', {}, '/perfil');
  assert.equal(response.status, 302);
  assert.equal(whatsappManager.unlinkCalls, 1);
});

test('exige token CSRF válido nos formulários', async (t) => {
  const { app, calendarService } = setup(t);
  const agent = request.agent(app);
  await agent.get('/cadastro');

  const response = await agent.post('/cadastro').type('form').send(registration());
  assert.equal(response.status, 403);
  assert.equal(calendarService.created.length, 0);
});
