import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractJsonObject, parseCredentials } from '../src/google-calendar.js';

test('extrai somente o JSON multilinha antes das próximas variáveis do .env', () => {
  const source = `GOOGLE_SERVICE_ACCOUNT_JSON={
    "type": "service_account",
    "project_id": "projeto-teste",
    "private_key": "linha 1\\nlinha 2",
    "client_email": "agente@example.com"
  }

  SESSION_SECRET=segredo-local
  PORT=3000`;

  const credentials = parseCredentials(source);
  assert.equal(credentials.type, 'service_account');
  assert.equal(credentials.project_id, 'projeto-teste');
  assert.equal(credentials.private_key, 'linha 1\nlinha 2');
  assert.equal(credentials.client_email, 'agente@example.com');
});

test('respeita chaves, aspas escapadas e espaços especiais dentro do JSON', () => {
  const source = `  {
    "type": "service_account",
    "project_id": "projeto-{teste}",
    "private_key": "conteúdo com } e { e uma aspa \\\"interna"
  }\nOUTRA_VARIAVEL=valor`;
  const json = extractJsonObject(source);
  const credentials = parseCredentials(json);

  assert.equal(credentials.project_id, 'projeto-{teste}');
  assert.equal(credentials.private_key, 'conteúdo com } e { e uma aspa "interna');
});

test('aceita JSON de uma linha delimitado por aspas simples', () => {
  const credentials = parseCredentials('\'{"type":"service_account","project_id":"teste"}\'');
  assert.equal(credentials.type, 'service_account');
  assert.equal(credentials.project_id, 'teste');
});
