const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^[+\d\s().-]+$/;

export function normalizeEmail(email = '') {
  return email.trim().toLowerCase();
}

export function validateProfile({ name = '', email = '', phone = '' }) {
  const values = {
    name: name.trim(),
    email: normalizeEmail(email),
    phone: phone.trim(),
  };
  const errors = [];

  if (values.name.length < 2 || values.name.length > 100) {
    errors.push('O nome deve ter entre 2 e 100 caracteres.');
  }

  if (values.email.length > 254 || !EMAIL_PATTERN.test(values.email)) {
    errors.push('Informe um e-mail válido.');
  }

  const phoneDigits = values.phone.replace(/\D/g, '');
  if (
    !PHONE_PATTERN.test(values.phone)
    || phoneDigits.length < 8
    || phoneDigits.length > 15
    || values.phone.length > 24
  ) {
    errors.push('Informe um telefone válido, com DDD.');
  }

  return { values, errors };
}

export function validatePassword(password = '', confirmation = '') {
  const errors = [];

  if (password.length < 8) {
    errors.push('A senha deve ter pelo menos 8 caracteres.');
  }

  if (Buffer.byteLength(password, 'utf8') > 72) {
    errors.push('A senha deve ter no máximo 72 bytes (limite do bcrypt).');
  }

  if (password !== confirmation) {
    errors.push('A confirmação da senha não confere.');
  }

  return errors;
}
