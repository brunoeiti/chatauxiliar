import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunContext } from '@openai/agents';
import { createAvailabilityTools } from '../src/availability-tools.js';

const privateEventDetails = {
  id: 'id-confidencial',
  summary: 'CLIENTE CONFIDENCIAL',
  description: 'INFORMAÇÃO QUE NÃO DEVE SER ENVIADA À IA',
};

function setup() {
  const events = [
    {
      ...privateEventDetails,
      transparency: 'transparent',
      extendedProperties: { private: { modalidade: 'online' } },
      start: { dateTime: '2026-12-01T09:00:00-03:00' },
      end: { dateTime: '2026-12-01T12:00:00-03:00' },
    },
    {
      ...privateEventDetails,
      transparency: 'opaque',
      start: { dateTime: '2026-12-01T10:00:00-03:00' },
      end: { dateTime: '2026-12-01T11:00:00-03:00' },
    },
    {
      ...privateEventDetails,
      transparency: 'transparent',
      extendedProperties: { private: { modalidade: 'presencial' } },
      start: { dateTime: '2026-12-01T14:00:00-03:00' },
      end: { dateTime: '2026-12-01T15:00:00-03:00' },
    },
    {
      ...privateEventDetails,
      transparency: 'transparent',
      extendedProperties: { private: { modalidade: 'ambas' } },
      start: { dateTime: '2026-12-01T16:00:00-03:00' },
      end: { dateTime: '2026-12-01T17:00:00-03:00' },
    },
    {
      ...privateEventDetails,
      transparency: 'transparent',
      extendedProperties: { private: {} },
      start: { dateTime: '2026-12-01T18:00:00-03:00' },
      end: { dateTime: '2026-12-01T19:00:00-03:00' },
    },
  ];
  const ranges = [];
  const calendarService = {
    async listEvents(calendarId, range) {
      ranges.push({ calendarId, range });
      return events;
    },
  };
  const [availabilityTool] = createAvailabilityTools({
    calendarService,
    calendarId: 'agenda-profissional',
    timeZone: 'America/Sao_Paulo',
  });
  const context = new RunContext();
  const invoke = (input) => availabilityTool.invoke(context, JSON.stringify(input));
  return { events, ranges, invoke };
}

test('retorna somente livres e modalidades, removendo conflitos e dados privados', async () => {
  const { invoke } = setup();
  const result = await invoke({ data: '2026-12-01', periodo: 'dia' });

  assert.equal(result.sucesso, true);
  assert.equal(result.quantidade, 4);
  assert.deepEqual(result.horarios_livres, [
    { inicio: '2026-12-01 09:00', fim: '2026-12-01 10:00', modalidade: 'online' },
    { inicio: '2026-12-01 11:00', fim: '2026-12-01 12:00', modalidade: 'online' },
    { inicio: '2026-12-01 14:00', fim: '2026-12-01 15:00', modalidade: 'presencial' },
    { inicio: '2026-12-01 16:00', fim: '2026-12-01 17:00', modalidade: 'ambas' },
  ]);

  const serialized = JSON.stringify(result);
  assert.doesNotMatch(serialized, /CONFIDENCIAL|INFORMAÇÃO|id-confidencial|summary|description|transparent|opaque/);
  for (const slot of result.horarios_livres) {
    assert.deepEqual(Object.keys(slot), ['inicio', 'fim', 'modalidade']);
  }
});

test('ordena pelos horários livres mais próximos do solicitado', async () => {
  const { invoke } = setup();
  const result = await invoke({
    data: '2026-12-01',
    periodo: 'dia',
    hora_referencia: '13:30',
  });

  assert.equal(result.horarios_livres[0].inicio, '2026-12-01 14:00');
  assert.equal(result.horarios_livres[0].modalidade, 'presencial');
});

test('filtra por modalidade sem expor os demais eventos', async () => {
  const { invoke } = setup();
  const result = await invoke({
    data: '2026-12-01',
    periodo: 'dia',
    modalidade: 'online',
  });

  assert.equal(result.quantidade, 2);
  assert.ok(result.horarios_livres.every((slot) => slot.modalidade === 'online'));
  assert.doesNotMatch(JSON.stringify(result), /presencial|ambas/);
});

test('consulta semana de segunda a domingo', async () => {
  const { ranges, invoke } = setup();
  const result = await invoke({ data: '2026-12-03', periodo: 'semana' });

  assert.equal(result.data_inicio, '2026-11-30');
  assert.equal(result.data_fim, '2026-12-06');
  assert.equal(ranges[0].calendarId, 'agenda-profissional');
  assert.equal(ranges[0].range.timeMin, '2026-11-30T03:00:00.000Z');
  assert.equal(ranges[0].range.timeMax, '2026-12-07T03:00:00.000Z');
});

test('normaliza placeholders de parâmetros opcionais gerados pelo modelo', async () => {
  const { invoke } = setup();
  const result = await invoke({
    data: '2026-12-01',
    periodo: 'dia',
    hora_referencia: 'None',
    modalidade: null,
  });

  assert.equal(result.sucesso, true);
  assert.equal(result.quantidade, 4);

  const other = await invoke({
    data: '2026-12-01',
    periodo: 'dia',
    hora_referencia: 'N/A',
    modalidade: 'undefined',
  });
  assert.equal(other.sucesso, true);
  assert.equal(other.quantidade, 4);
});

test('não oferece horário quando um bloqueio ocupa todo o intervalo livre', async () => {
  const { events, invoke } = setup();
  events[0].start.dateTime = '2026-12-01T10:00:00-03:00';
  events[0].end.dateTime = '2026-12-01T11:00:00-03:00';

  const result = await invoke({
    data: '2026-12-01',
    periodo: 'dia',
    modalidade: 'online',
  });
  assert.equal(result.quantidade, 0);
  assert.deepEqual(result.horarios_livres, []);
});
