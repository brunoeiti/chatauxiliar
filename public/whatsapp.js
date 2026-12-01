const whatsappCard = document.getElementById('whatsapp');

if (whatsappCard) {
  document.getElementById('whatsapp-unlink-form')?.addEventListener('submit', (event) => {
    const confirmed = window.confirm(
      'Desvincular este WhatsApp? A sessão será apagada e o histórico exibido no portal será preservado.',
    );
    if (!confirmed) event.preventDefault();
  });

  if (whatsappCard.dataset.available === 'true' && whatsappCard.dataset.connected !== 'true') {
    const poll = async () => {
      try {
        const response = await fetch('/api/whatsapp/status', {
          headers: { Accept: 'application/json' },
        });
        if (!response.ok) return;
        const state = await response.json();

        if (state.connected) {
          window.location.reload();
          return;
        }

        const frame = document.getElementById('whatsapp-qr-frame');
        const image = document.getElementById('whatsapp-qr-image');
        const status = document.getElementById('whatsapp-status');

        if (frame && image && state.qrCode && image.src !== state.qrCode) {
          image.src = state.qrCode;
          frame.hidden = false;
        }
        if (status) {
          if (state.qrCode) {
            status.textContent = 'Abra WhatsApp > Aparelhos conectados > Conectar aparelho e escaneie o código.';
          } else if (state.error) {
            status.textContent = state.error;
          }
        }
      } catch {
        // Mantém o QR atual e tenta novamente no próximo intervalo.
      }
    };

    const timer = window.setInterval(poll, 3000);
    window.addEventListener('pagehide', () => window.clearInterval(timer), { once: true });
  }
}
