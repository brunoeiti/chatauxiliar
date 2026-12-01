import { tool } from '@openai/agents';
import { z } from 'zod';
import {
  addDays,
  weekStart,
  zonedTimeToUtc,
} from './calendar-tools.js';
import { CalendarServiceError } from './google-calendar.js';

const modalities = new Set(['online', 'presencial', 'ambas']);
const dateSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use o formato AAAA-MM-DD.');
const timeSchema = z.string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use o formato HH:MM.');

function optionalPlaceholder(value) {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string' && /^(none|null|undefined|n\/a|na)$/i.test(value.trim())) {
    return undefined;
  }
  return value;
}

const optionalTimeSchema = z.preprocess(optionalPlaceholder, timeSchema.nullable().optional());
const optionalModalitySchema = z.preprocess(
  optionalPlaceholder,
  z.enum(['online', 'presencial', 'ambas']).nullable().optional(),
);

function timestamp(value, timeZone) {
  if (value?.dateTime) return Date.parse(value.dateTime);
  if (value?.date) return zonedTimeToUtc(value.date, '00:00', timeZone).getTime();
  return Number.NaN;
}

function subtractBusyIntervals(freeInterval, busyIntervals) {
  let segments = [freeInterval];

  for (const busy of busyIntervals) {
    segments = segments.flatMap((segment) => {
      if (busy.start >= segment.end || busy.end <= segment.start) return [segment];
      const remaining = [];
      if (busy.start > segment.start) {
        remaining.push({ start: segment.start, end: Math.min(busy.start, segment.end) });
      }
      if (busy.end < segment.end) {
        remaining.push({ start: Math.max(busy.end, segment.start), end: segment.end });
      }
      return remaining.filter((part) => part.end > part.start);
    });
  }

  return segments;
}

function formatLocal(timestampValue, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(timestampValue));
  const values = Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]),
  );
  return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}`;
}

function toolError(_context, error, details) {
  const rawInput = details?.toolCall?.arguments;
  console.error(
    `Erro na tool pública de disponibilidade${rawInput ? `. Entrada: ${rawInput}` : ''}`,
    error?.cause || error,
  );
  return {
    sucesso: false,
    erro: error instanceof CalendarServiceError
      ? 'Não foi possível consultar a disponibilidade agora.'
      : 'A consulta de disponibilidade não pôde ser concluída. Revise os parâmetros e omita campos opcionais não informados.',
  };
}

export function createAvailabilityTools({ calendarService, calendarId, timeZone }) {
  return [tool({
    name: 'consultar_disponibilidade',
    description: 'Consulta e retorna somente intervalos livres para atendimento e suas modalidades. Não retorna títulos, descrições, IDs, bloqueios ou qualquer outro dado do calendário. Use para todas as perguntas de clientes sobre dias, semanas e horários próximos.',
    parameters: z.object({
      data: dateSchema.describe('Data solicitada ou data de referência da semana, em AAAA-MM-DD.'),
      periodo: z.enum(['dia', 'semana']).describe('Consultar somente o dia ou a semana de segunda a domingo.'),
      hora_referencia: optionalTimeSchema
        .describe('Horário aproximado desejado pelo cliente, para ordenar os horários livres mais próximos.'),
      modalidade: optionalModalitySchema
        .describe('OPCIONAL: preencher SOMENTE quando o cliente pedir explicitamente uma modalidade. Se não houver pedido explícito, OMITIR este campo para retornar todas. Nunca usar ambas como padrão.'),
    }),
    errorFunction: toolError,
    timeoutMs: 30_000,
    execute: async ({ data, periodo, hora_referencia, modalidade }) => {
      const firstDay = periodo === 'semana' ? weekStart(data) : data;
      const lastDay = periodo === 'semana' ? addDays(firstDay, 6) : firstDay;
      const rangeStart = zonedTimeToUtc(firstDay, '00:00', timeZone).getTime();
      const rangeEnd = zonedTimeToUtc(addDays(lastDay, 1), '00:00', timeZone).getTime();
      const events = await calendarService.listEvents(calendarId, {
        timeMin: new Date(rangeStart).toISOString(),
        timeMax: new Date(rangeEnd).toISOString(),
      });

      // Eventos ocupados são usados apenas no servidor para não oferecer conflitos.
      // Nenhuma informação sobre eles entra no retorno enviado ao modelo.
      const busyIntervals = events
        .filter((event) => event.transparency !== 'transparent')
        .map((event) => ({
          start: timestamp(event.start, timeZone),
          end: timestamp(event.end, timeZone),
        }))
        .filter((event) => Number.isFinite(event.start) && Number.isFinite(event.end));

      const target = hora_referencia
        ? zonedTimeToUtc(data, hora_referencia, timeZone).getTime()
        : null;
      const availability = events
        .filter((event) => event.transparency === 'transparent')
        .filter((event) => modalities.has(event.extendedProperties?.private?.modalidade))
        .filter((event) => !modalidade || event.extendedProperties.private.modalidade === modalidade)
        .flatMap((event) => {
          const modality = event.extendedProperties.private.modalidade;
          const eventStart = Math.max(timestamp(event.start, timeZone), rangeStart);
          const eventEnd = Math.min(timestamp(event.end, timeZone), rangeEnd);
          if (!Number.isFinite(eventStart) || !Number.isFinite(eventEnd) || eventEnd <= eventStart) {
            return [];
          }
          return subtractBusyIntervals({ start: eventStart, end: eventEnd }, busyIntervals)
            .map((interval) => ({ ...interval, modalidade: modality }));
        })
        .map((interval) => ({
          inicio: formatLocal(interval.start, timeZone),
          fim: formatLocal(interval.end, timeZone),
          modalidade: interval.modalidade,
          _ordenacao: interval.start,
        }))
        .sort((first, second) => {
          if (target !== null) {
            return Math.abs(first._ordenacao - target) - Math.abs(second._ordenacao - target);
          }
          return first._ordenacao - second._ordenacao;
        })
        .slice(0, 30)
        .map(({ inicio, fim, modalidade: eventModality }) => ({
          inicio,
          fim,
          modalidade: eventModality,
        }));

      return {
        sucesso: true,
        periodo,
        data_inicio: firstDay,
        data_fim: lastDay,
        fuso: timeZone,
        quantidade: availability.length,
        horarios_livres: availability,
      };
    },
  })];
}
