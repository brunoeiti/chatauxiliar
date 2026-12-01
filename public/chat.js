const chatApp = document.getElementById('chat-app');

if (chatApp) {
  const form = document.getElementById('chat-form');
  const input = document.getElementById('chat-input');
  const sendButton = document.getElementById('chat-send');
  const messages = document.getElementById('chat-messages');
  const clearForm = document.getElementById('clear-chat-form');
  let submitting = false;

  function scrollToLatest() {
    messages.scrollTo({ top: messages.scrollHeight, behavior: 'smooth' });
  }

  function addMessage(role, content, options = {}) {
    const wrapper = document.createElement('div');
    wrapper.className = `chat-message chat-message-${role}`;
    if (options.id) wrapper.dataset.messageId = String(options.id);

    if (role === 'assistant') {
      const avatar = document.createElement('span');
      avatar.className = 'message-avatar';
      avatar.setAttribute('aria-hidden', 'true');
      avatar.textContent = '✦';
      wrapper.appendChild(avatar);
    }

    const bubble = document.createElement('div');
    bubble.className = 'message-bubble';
    if (options.error) bubble.classList.add('message-error');
    if (options.loading) bubble.classList.add('message-loading');
    if (options.channel === 'whatsapp') {
      const source = document.createElement('span');
      source.className = 'message-source';
      source.textContent = 'WhatsApp';
      bubble.appendChild(source);
    }
    const contentElement = document.createElement('span');
    contentElement.textContent = content;
    bubble.appendChild(contentElement);
    wrapper.appendChild(bubble);
    messages.appendChild(wrapper);
    if (options.scroll !== false) scrollToLatest();
    return wrapper;
  }

  function resizeInput() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message || submitting) return;

    submitting = true;
    sendButton.disabled = true;
    document.getElementById('chat-welcome')?.remove();
    addMessage('user', message);
    input.value = '';
    resizeInput();
    const loading = addMessage('assistant', 'Consultando a agenda e preparando a resposta…', {
      loading: true,
    });

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          _csrf: chatApp.dataset.csrf,
          message,
        }),
      });
      const data = await response.json().catch(() => ({}));

      if (response.status === 401) {
        window.location.assign('/login');
        return;
      }
      if (!response.ok) {
        throw new Error(data.error || 'Não foi possível obter uma resposta.');
      }

      loading.remove();
      addMessage('assistant', data.reply);
    } catch (error) {
      loading.remove();
      addMessage('assistant', error.message || 'Falha de conexão. Tente novamente.', {
        error: true,
      });
    } finally {
      submitting = false;
      sendButton.disabled = false;
      input.focus();
    }
  });

  input.addEventListener('input', resizeInput);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      form.requestSubmit();
    }
  });

  document.querySelectorAll('[data-message]').forEach((button) => {
    button.addEventListener('click', () => {
      input.value = button.dataset.message;
      resizeInput();
      form.requestSubmit();
    });
  });

  clearForm.addEventListener('submit', (event) => {
    if (!window.confirm('Apagar toda a conversa e o histórico do assistente?')) {
      event.preventDefault();
    }
  });

  async function syncMessages() {
    if (submitting) return;
    try {
      const response = await fetch('/api/chat/messages', {
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return;
      const data = await response.json();
      const serverMessages = Array.isArray(data.messages) ? data.messages : [];
      const serverIds = serverMessages.map((message) => String(message.id));
      const currentIds = [...messages.querySelectorAll('[data-message-id]')]
        .map((element) => element.dataset.messageId);

      if (
        serverIds.length === currentIds.length
        && serverIds.every((id, index) => id === currentIds[index])
      ) {
        return;
      }

      messages.replaceChildren();
      for (const message of serverMessages) {
        addMessage(message.role, message.content, {
          id: message.id,
          channel: message.channel,
          scroll: false,
        });
      }
      scrollToLatest();
    } catch {
      // A próxima atualização tentará novamente sem interromper a conversa.
    }
  }

  const syncTimer = window.setInterval(syncMessages, 4000);
  window.addEventListener('pagehide', () => window.clearInterval(syncTimer), { once: true });

  scrollToLatest();
}
