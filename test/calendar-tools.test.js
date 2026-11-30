import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunContext } from '@openai/agents';
import { createCalendarTools } from '../src/calendar-tools.js';

function setup() {
  const events = [];
  const calls = [];
  const calendarService = {
    async listEvents(calendarId, range) {
      calls.push({ operation: 'list', calendarId, range });
      return events;
    },
    async createEvent(calendarId, event) {
      calls.push({ operation: 'create', calendarId, event });
      const created = { id: `evento-${events.length + 1}`, ...event };
      events.push(created);
      return created;
    },
    async getEvent(calendarId, eventId) {
      calls.push({ operation: 'get', calendarId, eventId });
      const event = events.find((item) => item.id === eventId);
      if (!event) throw new Error('Evento não encontrado');
      return { ...event };
    },
    async updateEvent(calendarId, eventId, changes) {
      calls.push({ operation: 'update', calendarId, eventId, changes });
      const index = events.findIndex((item) => item.id === eventId);
      events[index] = { ...events[index], ...changes };
      return events[index];
    },
    async deleteEvent(calendarId, eventId) {
      calls.push({ operation: 'delete', calendarId, eventId });
      const index = events.findIndex((item) => item.id === eventId);
      events.splice(index, 1);
    },
  };
  const tools = createCalendarTools({
    calendarService,
    calendarId: 'agenda-do-usuario',
    timeZone: 'America/Sao_Paulo',
  });
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  const context = new RunContext();
  const invoke = (name, input) => byName[name].invoke(context, JSON.stringify(input));

  return { events, calls, invoke };
}

test('consulta dia e semana usando apenas a agenda vinculada', async () => {
  const { calls, invoke } = setup();

  const day = await invoke('consultar_agenda_dia', { data: '2026-11-30' });
  assert.equal(day.sucesso, true);
  assert.equal(day.quantidade, 0);
  assert.equal(calls[0].calendarId, 'agenda-do-usuario');
  assert.equal(calls[0].range.timeMin, '2026-11-30T03:00:00.000Z');
  assert.equal(calls[0].range.timeMax, '2026-12-01T03:00:00.000Z');

  const week = await invoke('consultar_agenda_semana', { data_referencia: '2026-12-03' });
  assert.equal(week.data_inicio, '2026-11-30');
  assert.equal(week.data_fim, '2026-12-06');
  assert.equal(calls[1].range.timeMin, '2026-11-30T03:00:00.000Z');
  assert.equal(calls[1].range.timeMax, '2026-12-07T03:00:00.000Z');
});

test('cria horários livres e bloqueados com a transparência correta', async () => {
  const { events, invoke } = setup();

  const free = await invoke('criar_bloco_horario', {
    data: '2026-12-01',
    hora_inicio: '09:00',
    hora_fim: '10:30',
    status: 'livre',
    modalidade: 'online',
    titulo: 'Disponível para reunião',
  });
  assert.equal(free.sucesso, true);
  assert.equal(free.evento.status, 'livre');
  assert.equal(events[0].transparency, 'transparent');
  assert.equal(free.evento.modalidade, 'online');
  assert.equal(events[0].extendedProperties.private.modalidade, 'online');
  assert.match(events[0].description, /Modalidade de atendimento: Online/);
  assert.deepEqual(events[0].start, {
    dateTime: '2026-12-01T09:00:00',
    timeZone: 'America/Sao_Paulo',
  });

  const busy = await invoke('criar_bloco_horario', {
    data: '2026-12-01',
    hora_inicio: '14:00',
    hora_fim: '15:00',
    status: 'bloqueado',
  });
  assert.equal(busy.evento.titulo, 'Horário bloqueado');
  assert.equal(events[1].transparency, 'opaque');
});

test('edita horário, título e status de um evento existente', async () => {
  const { events, invoke } = setup();
  await invoke('criar_bloco_horario', {
    data: '2026-12-01',
    hora_inicio: '09:00',
    hora_fim: '10:00',
    status: 'livre',
    modalidade: 'online',
  });

  const result = await invoke('editar_bloco_horario', {
    evento_id: 'evento-1',
    data: '2026-12-02',
    hora_inicio: '11:00',
    hora_fim: '12:00',
    titulo: 'Reunião reservada',
    status: 'bloqueado',
  });

  assert.equal(result.sucesso, true);
  assert.equal(result.evento_anterior.status, 'livre');
  assert.equal(events[0].summary, 'Reunião reservada');
  assert.equal(events[0].transparency, 'opaque');
  assert.equal(events[0].extendedProperties.private.modalidade, undefined);
  assert.doesNotMatch(events[0].description, /Modalidade de atendimento/);
  assert.equal(events[0].start.dateTime, '2026-12-02T11:00:00');
  assert.equal(events[0].end.dateTime, '2026-12-02T12:00:00');
});

test('remove somente o evento identificado após parâmetro de confirmação', async () => {
  const { events, invoke } = setup();
  await invoke('criar_bloco_horario', {
    data: '2026-12-01',
    hora_inicio: '09:00',
    hora_fim: '10:00',
    status: 'bloqueado',
  });

  const result = await invoke('remover_bloco_horario', {
    evento_id: 'evento-1',
    confirmacao: true,
  });

  assert.equal(result.sucesso, true);
  assert.equal(result.evento.id, 'evento-1');
  assert.equal(events.length, 0);
});

test('ignora placeholders de campos opcionais enviados pelo modelo', async () => {
  const { events, invoke } = setup();
  const result = await invoke('criar_bloco_horario', {
    data: '2026-12-01',
    hora_inicio: '09:00',
    hora_fim: '10:00',
    status: 'livre',
    modalidade: 'online',
    titulo: 'None',
    descricao: 'None',
  });

  assert.equal(result.sucesso, true);
  assert.equal(events[0].summary, 'Horário livre');
  assert.equal(events[0].description, 'Modalidade de atendimento: Online');
});

test('exige modalidade para liberar horário e não a aceita em bloqueio', async () => {
  const { calls, invoke } = setup();

  const withoutModality = await invoke('criar_bloco_horario', {
    data: '2026-12-01',
    hora_inicio: '09:00',
    hora_fim: '10:00',
    status: 'livre',
  });
  assert.equal(withoutModality.sucesso, false);
  assert.match(withoutModality.erro, /modalidade/);
  assert.equal(calls.length, 0);

  const blockedWithModality = await invoke('criar_bloco_horario', {
    data: '2026-12-01',
    hora_inicio: '09:00',
    hora_fim: '10:00',
    status: 'bloqueado',
    modalidade: 'online',
  });
  assert.equal(blockedWithModality.sucesso, false);
  assert.match(blockedWithModality.erro, /não possuem modalidade/);
  assert.equal(calls.length, 0);
});

test('permite editar a modalidade e preserva a descrição do evento', async () => {
  const { events, invoke } = setup();
  await invoke('criar_bloco_horario', {
    data: '2026-12-01',
    hora_inicio: '09:00',
    hora_fim: '10:00',
    status: 'livre',
    modalidade: 'online',
    descricao: 'Atendimento de acompanhamento.',
  });

  const result = await invoke('editar_bloco_horario', {
    evento_id: 'evento-1',
    modalidade: 'ambas',
  });

  assert.equal(result.sucesso, true);
  assert.equal(result.evento.modalidade, 'ambas');
  assert.equal(events[0].extendedProperties.private.modalidade, 'ambas');
  assert.equal(
    events[0].description,
    'Atendimento de acompanhamento.\nModalidade de atendimento: Online e presencial',
  );
});

test('exige modalidade ao transformar um bloco bloqueado em livre', async () => {
  const { events, invoke } = setup();
  await invoke('criar_bloco_horario', {
    data: '2026-12-01',
    hora_inicio: '09:00',
    hora_fim: '10:00',
    status: 'bloqueado',
  });

  const invalid = await invoke('editar_bloco_horario', {
    evento_id: 'evento-1',
    status: 'livre',
  });
  assert.equal(invalid.sucesso, false);
  assert.match(invalid.erro, /informe a modalidade/i);
  assert.equal(events[0].transparency, 'opaque');

  const valid = await invoke('editar_bloco_horario', {
    evento_id: 'evento-1',
    status: 'livre',
    modalidade: 'presencial',
  });
  assert.equal(valid.sucesso, true);
  assert.equal(valid.evento.modalidade, 'presencial');
  assert.equal(events[0].transparency, 'transparent');
  assert.match(events[0].description, /Presencial/);
});

test('rejeita intervalo inválido sem chamar a API da agenda', async () => {
  const { calls, invoke } = setup();
  const result = await invoke('criar_bloco_horario', {
    data: '2026-12-01',
    hora_inicio: '10:00',
    hora_fim: '10:00',
    status: 'livre',
    modalidade: 'online',
  });

  assert.equal(result.sucesso, false);
  assert.match(result.erro, /posterior/);
  assert.equal(calls.length, 0);
});
