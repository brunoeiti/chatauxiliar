const inboxApp = document.getElementById('inbox-app');

if (inboxApp) {
  const contactId = inboxApp.dataset.contact;
  const messagesContainer = document.getElementById('inbox-messages');
  const conversationList = document.getElementById('conversation-list');
  const pauseBadge = document.getElementById('pause-badge');

  function displayName(conversation) {
    return conversation.contact_name || conversation.contact_id.split('@')[0];
  }

  function appendMessage(message, contactName) {
    const wrapper = document.createElement('div');
    wrapper.className = `inbox-message inbox-${message.source}`;
    wrapper.dataset.messageId = String(message.id);
    const bubble = document.createElement('div');
    bubble.className = 'inbox-bubble';
    const author = document.createElement('span');
    author.className = 'inbox-author';
    author.textContent = message.source === 'professional'
      ? 'Você'
      : message.source === 'client' ? contactName : 'Assistente IA';
    const content = document.createElement('span');
    content.textContent = message.content;
    bubble.append(author, content);
    wrapper.appendChild(bubble);
    messagesContainer.appendChild(wrapper);
  }

  function renderConversations(conversations, selectedId) {
    conversationList.replaceChildren();
    if (!conversations.length) {
      const empty = document.createElement('p');
      empty.className = 'empty-conversations';
      empty.textContent = 'Nenhum atendimento iniciado pelo cliente ainda.';
      conversationList.appendChild(empty);
      return;
    }

    for (const conversation of conversations) {
      const link = document.createElement('a');
      link.className = `conversation-item${conversation.contact_id === selectedId ? ' active' : ''}`;
      link.href = `/atendimentos?contato=${encodeURIComponent(conversation.contact_id)}`;
      const avatar = document.createElement('span');
      avatar.className = 'conversation-avatar';
      avatar.textContent = displayName(conversation)[0].toUpperCase();
      const content = document.createElement('span');
      content.className = 'conversation-content';
      const name = document.createElement('strong');
      name.textContent = displayName(conversation);
      const lastMessage = document.createElement('small');
      lastMessage.textContent = conversation.last_message || 'Nova conversa';
      content.append(name, lastMessage);
      if (Date.parse(conversation.pause_until) > Date.now()) {
        const paused = document.createElement('span');
        paused.className = 'conversation-paused';
        paused.textContent = 'IA pausada';
        content.appendChild(paused);
      }
      link.append(avatar, content);
      conversationList.appendChild(link);
    }
  }

  async function syncInbox() {
    try {
      const response = await fetch(`/api/atendimentos?contato=${encodeURIComponent(contactId)}`, {
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) return;
      const data = await response.json();
      renderConversations(data.conversations, contactId);

      if (pauseBadge) {
        const seconds = data.pauseRemainingSeconds;
        pauseBadge.textContent = seconds > 0 ? `IA pausada por ${Math.ceil(seconds / 60)} min` : 'IA ativa';
        pauseBadge.classList.toggle('active', seconds > 0);
      }

      const serverIds = data.messages.map((message) => String(message.id));
      const currentIds = [...messagesContainer.querySelectorAll('[data-message-id]')]
        .map((element) => element.dataset.messageId);
      if (serverIds.length === currentIds.length && serverIds.every((id, index) => id === currentIds[index])) {
        return;
      }

      messagesContainer.replaceChildren();
      const contactName = data.selected?.contact_name || 'Cliente';
      for (const message of data.messages) appendMessage(message, contactName);
      messagesContainer.scrollTop = messagesContainer.scrollHeight;
    } catch {
      // A próxima atualização tentará novamente.
    }
  }

  if (contactId && messagesContainer) {
    messagesContainer.scrollTop = messagesContainer.scrollHeight;
    const timer = window.setInterval(syncInbox, 4000);
    window.addEventListener('pagehide', () => window.clearInterval(timer), { once: true });
  }
}
