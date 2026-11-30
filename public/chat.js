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
    bubble.textContent = content;
    wrapper.appendChild(bubble);
    messages.appendChild(wrapper);
    scrollToLatest();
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

  scrollToLatest();
}
