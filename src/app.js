import { randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieSession from 'cookie-session';
import helmet from 'helmet';
import bcrypt from 'bcryptjs';
import { googleCalendarUrl } from './calendar-url.js';
import {
  normalizeEmail,
  validatePassword,
  validateProfile,
} from './validation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');

function newCsrfToken() {
  return randomBytes(32).toString('hex');
}

function tokensMatch(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string') return false;

  const receivedBuffer = Buffer.from(received);
  const expectedBuffer = Buffer.from(expected);
  return receivedBuffer.length === expectedBuffer.length
    && timingSafeEqual(receivedBuffer, expectedBuffer);
}

function isUniqueConstraint(error) {
  return error?.message?.includes('UNIQUE constraint failed');
}

function startSession(req, userId) {
  req.session = {
    userId,
    csrfToken: newCsrfToken(),
  };
}

function setFlash(req, type, message) {
  req.session.flash = { type, message };
}

function logGoogleError(error) {
  console.error('Erro na integração com o Google Calendar:', error?.cause || error);
}

export function createApp({
  users,
  calendarService,
  config,
  chats,
  chatAgentFactory,
  whatsappManager,
}) {
  const app = express();
  const dummyPasswordHash = bcrypt.hashSync('senha-invalida', 10);

  app.disable('x-powered-by');
  app.set('view engine', 'ejs');
  app.set('views', path.join(projectRoot, 'views'));
  if (config.isProduction) app.set('trust proxy', 1);

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        'upgrade-insecure-requests': config.isProduction ? [] : null,
      },
    },
  }));
  app.use(express.urlencoded({ extended: false, limit: '10kb' }));
  app.use(express.json({ limit: '32kb' }));
  app.use(express.static(path.join(projectRoot, 'public'), {
    maxAge: config.isProduction ? '1d' : 0,
  }));
  app.use(cookieSession({
    name: 'chatauxiliar.sess',
    secret: config.sessionSecret,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProduction,
    signed: true,
  }));

  app.use((req, res, next) => {
    if (!req.session) req.session = {};
    if (!req.session.csrfToken) req.session.csrfToken = newCsrfToken();

    res.locals.csrfToken = req.session.csrfToken;
    res.locals.flash = req.session.flash || null;
    delete req.session.flash;

    if (req.session.userId) {
      req.user = users.findById(req.session.userId);
      if (!req.user) req.session = { csrfToken: newCsrfToken() };
    }

    res.locals.currentUser = req.user || null;
    next();
  });

  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();

    if (!tokensMatch(req.body?._csrf, req.session?.csrfToken)) {
      const error = new Error('A sessão do formulário expirou. Atualize a página e tente novamente.');
      error.status = 403;
      return next(error);
    }

    return next();
  });

  function requireAuth(req, res, next) {
    if (!req.user) {
      setFlash(req, 'info', 'Entre na sua conta para continuar.');
      return res.redirect('/login');
    }
    return next();
  }

  function requireApiAuth(req, res, next) {
    if (!req.user) {
      return res.status(401).json({ error: 'Entre na sua conta para continuar.' });
    }
    return next();
  }

  function redirectIfAuthenticated(req, res, next) {
    if (req.user) return res.redirect('/perfil');
    return next();
  }

  async function renderProfile(res, user, options = {}) {
    let whatsapp = {
      status: 'unavailable',
      connected: false,
      linked: false,
      phoneNumber: null,
      qrCode: null,
      error: null,
    };

    if (whatsappManager) {
      try {
        whatsapp = await whatsappManager.getPublicState(user.id);
      } catch (error) {
        console.error('Não foi possível obter o estado do WhatsApp:', error);
      }
    }

    return res.status(options.status || 200).render('profile', {
      user,
      values: options.values || user,
      profileErrors: options.profileErrors || [],
      passwordErrors: options.passwordErrors || [],
      calendarUrl: googleCalendarUrl(user.google_calendar_id),
      whatsapp,
    });
  }

  app.get('/', (req, res) => {
    res.redirect(req.user ? '/perfil' : '/login');
  });

  app.get('/cadastro', redirectIfAuthenticated, (req, res) => {
    res.render('register', { values: {}, errors: [] });
  });

  app.post('/cadastro', redirectIfAuthenticated, async (req, res, next) => {
    const { values, errors } = validateProfile(req.body);
    errors.push(...validatePassword(
      req.body.password || '',
      req.body.passwordConfirmation || '',
    ));

    if (!errors.length && users.findByEmail(values.email)) {
      errors.push('Já existe uma conta cadastrada com este e-mail.');
    }

    if (errors.length) {
      return res.status(422).render('register', { values, errors });
    }

    let calendar;
    try {
      calendar = await calendarService.createCalendarForUser(values);
    } catch (error) {
      logGoogleError(error);
      return res.status(502).render('register', {
        values,
        errors: [
          'Não foi possível criar e compartilhar sua agenda Google. '
          + 'Confira a configuração da conta de serviço e tente novamente.',
        ],
      });
    }

    let user;
    try {
      const passwordHash = await bcrypt.hash(req.body.password, 12);
      user = users.create({
        ...values,
        passwordHash,
        calendarId: calendar.calendarId,
        calendarAclId: calendar.calendarAclId,
      });
    } catch (error) {
      await calendarService.deleteCalendar(calendar.calendarId).catch((cleanupError) => {
        console.error('Não foi possível remover a agenda após falha no cadastro:', cleanupError);
      });

      if (isUniqueConstraint(error)) {
        return res.status(409).render('register', {
          values,
          errors: ['Já existe uma conta cadastrada com este e-mail.'],
        });
      }
      return next(error);
    }

    startSession(req, user.id);
    setFlash(req, 'success', 'Conta criada! Sua agenda Google já está compartilhada com seu e-mail.');
    return res.redirect('/perfil');
  });

  app.get('/login', redirectIfAuthenticated, (req, res) => {
    res.render('login', { email: '', errors: [] });
  });

  app.post('/login', redirectIfAuthenticated, async (req, res) => {
    const email = normalizeEmail(req.body.email);
    const password = req.body.password || '';
    const user = users.findByEmail(email);
    const passwordMatches = await bcrypt.compare(
      password,
      user?.password_hash || dummyPasswordHash,
    );

    if (!user || !passwordMatches) {
      return res.status(401).render('login', {
        email,
        errors: ['E-mail ou senha incorretos.'],
      });
    }

    startSession(req, user.id);
    return res.redirect('/perfil');
  });

  app.post('/logout', (req, res) => {
    req.session = null;
    res.redirect('/login');
  });

  app.get('/perfil', requireAuth, async (req, res, next) => {
    try {
      if (whatsappManager) await whatsappManager.start(req.user);
      return await renderProfile(res, req.user);
    } catch (error) {
      return next(error);
    }
  });

  app.post('/perfil', requireAuth, async (req, res, next) => {
    const { values, errors } = validateProfile(req.body);
    const emailChanged = values.email !== req.user.email;
    const phoneChanged = values.phone !== req.user.phone;

    if (!errors.length && emailChanged) {
      const existingUser = users.findByEmail(values.email);
      if (existingUser && existingUser.id !== req.user.id) {
        errors.push('Já existe uma conta cadastrada com este e-mail.');
      }
    }

    if (errors.length) {
      return renderProfile(res, req.user, {
        status: 422,
        values,
        profileErrors: errors,
      });
    }

    let newAclId = req.user.google_calendar_acl_id;

    if (emailChanged) {
      try {
        newAclId = await calendarService.shareCalendar(
          req.user.google_calendar_id,
          values.email,
        );
      } catch (error) {
        logGoogleError(error);
        return renderProfile(res, req.user, {
          status: 502,
          values,
          profileErrors: [
            'Não foi possível compartilhar a agenda com o novo e-mail. Nenhum dado foi alterado.',
          ],
        });
      }
    }

    try {
      users.updateProfile({
        id: req.user.id,
        ...values,
        calendarAclId: newAclId,
      });
    } catch (error) {
      if (emailChanged) {
        await calendarService.removeCalendarAccess(
          req.user.google_calendar_id,
          newAclId,
        ).catch((cleanupError) => console.error('Falha ao desfazer compartilhamento:', cleanupError));
      }

      if (isUniqueConstraint(error)) {
        return renderProfile(res, req.user, {
          status: 409,
          values,
          profileErrors: ['Já existe uma conta cadastrada com este e-mail.'],
        });
      }
      return next(error);
    }

    if (emailChanged) {
      try {
        await calendarService.removeCalendarAccess(
          req.user.google_calendar_id,
          req.user.google_calendar_acl_id,
        );
        setFlash(req, 'success', 'Dados atualizados e acesso da agenda transferido para o novo e-mail.');
      } catch (error) {
        logGoogleError(error);
        setFlash(
          req,
          'warning',
          'Dados atualizados, mas o acesso do e-mail anterior não pôde ser removido. Revise as permissões no Google Agenda.',
        );
      }
    } else {
      setFlash(req, 'success', 'Dados da conta atualizados com sucesso.');
    }

    if (phoneChanged && whatsappManager) {
      try {
        await whatsappManager.unlink(req.user.id);
        const message = req.session.flash?.message || 'Dados da conta atualizados.';
        setFlash(
          req,
          'warning',
          `${message} O WhatsApp foi desvinculado porque o telefone cadastrado mudou.`,
        );
      } catch (error) {
        console.error('Não foi possível desvincular o WhatsApp após a troca de telefone:', error);
      }
    }

    return res.redirect('/perfil');
  });

  app.post('/perfil/senha', requireAuth, async (req, res) => {
    const currentPasswordMatches = await bcrypt.compare(
      req.body.currentPassword || '',
      req.user.password_hash,
    );
    const errors = validatePassword(
      req.body.newPassword || '',
      req.body.newPasswordConfirmation || '',
    );

    if (!currentPasswordMatches) errors.unshift('A senha atual está incorreta.');

    if (errors.length) {
      return renderProfile(res, req.user, {
        status: 422,
        values: req.user,
        passwordErrors: errors,
      });
    }

    const passwordHash = await bcrypt.hash(req.body.newPassword, 12);
    users.updatePassword(req.user.id, passwordHash);
    setFlash(req, 'success', 'Senha alterada com sucesso.');
    return res.redirect('/perfil');
  });

  app.get('/agenda', requireAuth, (req, res) => {
    res.redirect(googleCalendarUrl(req.user.google_calendar_id));
  });

  app.get('/api/whatsapp/status', requireApiAuth, async (req, res) => {
    if (!whatsappManager) {
      return res.status(503).json({ error: 'Integração com WhatsApp indisponível.' });
    }
    let state = await whatsappManager.getPublicState(req.user.id);
    if (!state.connected && !state.qrCode && ['idle', 'disconnected', 'qr'].includes(state.status)) {
      await whatsappManager.start(req.user);
      state = await whatsappManager.getPublicState(req.user.id);
    }
    return res.json(state);
  });

  app.post('/whatsapp/conectar', requireAuth, async (req, res, next) => {
    if (!whatsappManager) {
      setFlash(req, 'warning', 'A integração com WhatsApp não está disponível.');
      return res.redirect('/perfil#whatsapp');
    }

    try {
      await whatsappManager.start(req.user);
      return res.redirect('/perfil#whatsapp');
    } catch (error) {
      return next(error);
    }
  });

  app.post('/whatsapp/desvincular', requireAuth, async (req, res, next) => {
    if (!whatsappManager) return res.redirect('/perfil#whatsapp');

    try {
      await whatsappManager.unlink(req.user.id);
      setFlash(req, 'success', 'WhatsApp desvinculado. A sessão foi removida e o histórico exibido no portal foi preservado.');
      return res.redirect('/perfil#whatsapp');
    } catch (error) {
      return next(error);
    }
  });

  function inboxData(userId, requestedContactId) {
    const conversations = chats ? chats.listChannelConversations(userId, 'whatsapp') : [];
    const contactId = requestedContactId || conversations[0]?.contact_id || null;
    const selected = contactId && chats
      ? chats.getChannelConversation(userId, 'whatsapp', contactId)
      : null;
    const messages = selected
      ? chats.listChannelMessages(userId, 'whatsapp', contactId)
      : [];
    const pauseRemainingSeconds = selected?.pause_until
      ? Math.max(0, Math.ceil((Date.parse(selected.pause_until) - Date.now()) / 1000))
      : 0;
    return { conversations, selected, messages, pauseRemainingSeconds };
  }

  app.get('/atendimentos', requireAuth, (req, res) => {
    res.render('inbox', inboxData(req.user.id, req.query.contato));
  });

  app.get('/api/atendimentos', requireApiAuth, (req, res) => {
    res.json(inboxData(req.user.id, req.query.contato));
  });

  app.post('/atendimentos/mensagem', requireAuth, async (req, res) => {
    const contactId = typeof req.body.contactId === 'string' ? req.body.contactId : '';
    const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';
    const returnTo = `/atendimentos?contato=${encodeURIComponent(contactId)}`;

    if (!chats?.getChannelConversation(req.user.id, 'whatsapp', contactId)) {
      setFlash(req, 'error', 'Conversa não encontrada.');
      return res.redirect('/atendimentos');
    }
    if (!message || message.length > 4000 || !whatsappManager) {
      setFlash(req, 'error', 'Escreva uma mensagem de 1 a 4.000 caracteres.');
      return res.redirect(returnTo);
    }

    try {
      await whatsappManager.sendProfessionalMessage(req.user.id, contactId, message);
      setFlash(req, 'success', 'Mensagem enviada. A IA ficará pausada neste chat por 10 minutos.');
    } catch (error) {
      console.error('Erro ao enviar mensagem profissional pelo painel:', error);
      setFlash(req, 'error', error.message || 'Não foi possível enviar a mensagem.');
    }
    return res.redirect(returnTo);
  });

  app.get('/chat', requireAuth, (req, res) => {
    res.render('chat', {
      messages: chats ? chats.listMessages(req.user.id) : [],
      chatEnabled: Boolean(chats && chatAgentFactory),
      modelName: config.openrouterModel,
    });
  });

  app.get('/api/chat/messages', requireApiAuth, (req, res) => {
    if (!chats) return res.json({ messages: [] });
    return res.json({ messages: chats.listMessages(req.user.id) });
  });

  app.post('/api/chat', requireApiAuth, async (req, res) => {
    if (!chats || !chatAgentFactory) {
      return res.status(503).json({
        error: 'O chat não está configurado. Defina OPENROUTER_API_KEY no servidor.',
      });
    }

    const message = typeof req.body.message === 'string' ? req.body.message.trim() : '';
    if (!message || message.length > 4000) {
      return res.status(422).json({
        error: 'Escreva uma mensagem de 1 a 4.000 caracteres.',
      });
    }

    try {
      const history = chats.getAgentHistory(req.user.id);
      const chatAgent = chatAgentFactory({
        calendarService,
        calendarId: req.user.google_calendar_id,
      });
      const result = await chatAgent.run(message, history);
      const reply = typeof result.finalOutput === 'string'
        ? result.finalOutput.trim()
        : '';

      if (!reply) {
        return res.status(502).json({
          error: 'O assistente não produziu uma resposta. Tente reformular sua mensagem.',
        });
      }

      chats.saveTurn({
        userId: req.user.id,
        history: result.history,
        userMessage: message,
        assistantMessage: reply,
      });
      return res.json({ reply });
    } catch (error) {
      console.error('Erro ao executar o agente do chat:', error);
      const rateLimited = error?.status === 429;
      return res.status(rateLimited ? 429 : 502).json({
        error: rateLimited
          ? 'O modelo gratuito atingiu o limite temporário do OpenRouter. Aguarde um pouco e tente novamente.'
          : 'Não foi possível falar com o assistente agora. Tente novamente em instantes.',
      });
    }
  });

  app.post('/chat/limpar', requireAuth, (req, res) => {
    if (chats) chats.clear(req.user.id);
    setFlash(req, 'success', 'Conversa e histórico do assistente apagados.');
    res.redirect('/chat');
  });

  app.use((req, res) => {
    res.status(404).render('error', {
      title: 'Página não encontrada',
      message: 'O endereço acessado não existe.',
    });
  });

  app.use((error, req, res, next) => {
    console.error(error);
    const status = error.status || 500;

    if (req.originalUrl.startsWith('/api/')) {
      return res.status(status).json({
        error: status === 403
          ? error.message
          : 'Ocorreu um erro inesperado. Atualize a página e tente novamente.',
      });
    }

    return res.status(status).render('error', {
      title: status === 403 ? 'Formulário expirado' : 'Não foi possível concluir',
      message: status === 403
        ? error.message
        : 'Ocorreu um erro inesperado. Tente novamente.',
    });
  });

  return app;
}
