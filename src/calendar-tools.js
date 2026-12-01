import { tool } from '@openai/agents';
import { z } from 'zod';
import { CalendarServiceError } from './google-calendar.js';

const dateSchema = z.string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use o formato AAAA-MM-DD.')
  .describe('Data no formato AAAA-MM-DD.');
const startTimeSchema = z.string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use o formato HH:MM.')
  .describe('Horário inicial no formato HH:MM, de 00:00 a 23:59.');
const endTimeSchema = z.string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use o formato HH:MM.')
  .describe('Horário final no formato HH:MM, posterior ao inicial e no mesmo dia.');
const statusSchema = z.enum(['livre', 'bloqueado'])
  .describe('Livre não bloqueia a disponibilidade; bloqueado ocupa o horário.');
const modalitySchema = z.enum(['online', 'presencial', 'ambas'])
  .describe('Modalidade de atendimento obrigatória para horários livres.');
const modalityLabels = {
  online: 'Online',
  presencial: 'Presencial',
  ambas: 'Online e presencial',
};

class ToolInputError extends Error {}

function dateParts(date) {
  const [year, month, day] = date.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));

  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) {
    throw new ToolInputError(`A data ${date} não é válida.`);
  }

  return { year, month, day };
}

function addDays(date, amount) {
  const { year, month, day } = dateParts(date);
  const value = new Date(Date.UTC(year, month - 1, day + amount));
  return value.toISOString().slice(0, 10);
}

function weekStart(date) {
  const { year, month, day } = dateParts(date);
  const value = new Date(Date.UTC(year, month - 1, day));
  const daysSinceMonday = (value.getUTCDay() + 6) % 7;
  return addDays(date, -daysSinceMonday);
}

function localParts(timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(timestamp));

  return Object.fromEntries(
    parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]),
  );
}

function zonedTimeToUtc(date, time, timeZone) {
  const { year, month, day } = dateParts(date);
  const [hour, minute] = time.split(':').map(Number);
  const desiredTimestamp = Date.UTC(year, month - 1, day, hour, minute, 0);
  let timestamp = desiredTimestamp;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = localParts(timestamp, timeZone);
    const representedTimestamp = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    );
    timestamp += desiredTimestamp - representedTimestamp;
  }

  const actual = localParts(timestamp, timeZone);
  const actualTimestamp = Date.UTC(
    Number(actual.year),
    Number(actual.month) - 1,
    Number(actual.day),
    Number(actual.hour),
    Number(actual.minute),
    Number(actual.second),
  );

  if (actualTimestamp !== desiredTimestamp) {
    throw new ToolInputError(
      'Esse horário não existe no fuso configurado. Escolha outro horário.',
    );
  }

  return new Date(timestamp);
}

function validateInterval(date, startTime, endTime, timeZone) {
  const start = zonedTimeToUtc(date, startTime, timeZone);
  const end = zonedTimeToUtc(date, endTime, timeZone);

  if (end <= start) {
    throw new ToolInputError('O horário final deve ser posterior ao horário inicial.');
  }

  return { start, end };
}

function eventDateTime(date, time, timeZone) {
  return { dateTime: `${date}T${time}:00`, timeZone };
}

function normalizeOptionalText(value) {
  if (typeof value !== 'string' || /^(none|null|undefined)$/i.test(value.trim())) {
    return undefined;
  }
  return value;
}

function eventModality(event) {
  const modality = event.extendedProperties?.private?.modalidade;
  return Object.hasOwn(modalityLabels, modality) ? modality : null;
}

function descriptionWithModality(description, modality) {
  const baseDescription = (description || '')
    .split(/\r?\n/)
    .filter((line) => !/^Modalidade de atendimento:/i.test(line.trim()))
    .join('\n')
    .trim();

  if (!modality) return baseDescription;
  const modalityLine = `Modalidade de atendimento: ${modalityLabels[modality]}`;
  return [baseDescription, modalityLine].filter(Boolean).join('\n');
}

function presentEvent(event) {
  const status = event.transparency === 'transparent' ? 'livre' : 'bloqueado';
  return {
    id: event.id,
    titulo: event.summary || '(sem título)',
    inicio: event.start?.dateTime || event.start?.date,
    fim: event.end?.dateTime || event.end?.date,
    dia_inteiro: Boolean(event.start?.date && !event.start?.dateTime),
    status,
    modalidade: status === 'livre' ? eventModality(event) : null,
    descricao: event.description || '',
  };
}

function handleToolError(error) {
  console.error('Erro em tool da agenda:', error?.cause || error);
  return {
    sucesso: false,
    erro: error instanceof CalendarServiceError || error instanceof ToolInputError
      ? error.message
      : 'Não foi possível concluir a operação na agenda.',
  };
}

const errorFunction = (_context, error) => handleToolError(error);

export function createCalendarTools({ calendarService, calendarId, timeZone }) {
  const listDay = tool({
    name: 'consultar_agenda_dia',
    description: 'Lista todos os itens da agenda do usuário em um dia. Use sempre que precisar consultar compromissos ou localizar um evento.',
    parameters: z.object({ data: dateSchema }),
    errorFunction,
    timeoutMs: 30_000,
    execute: async ({ data }) => {
      const start = zonedTimeToUtc(data, '00:00', timeZone);
      const end = zonedTimeToUtc(addDays(data, 1), '00:00', timeZone);
      const events = await calendarService.listEvents(calendarId, {
        timeMin: start.toISOString(),
        timeMax: end.toISOString(),
      });
      return {
        sucesso: true,
        data,
        fuso: timeZone,
        quantidade: events.length,
        eventos: events.map(presentEvent),
      };
    },
  });

  const listWeek = tool({
    name: 'consultar_agenda_semana',
    description: 'Lista os itens da agenda na semana de segunda a domingo que contém a data de referência.',
    parameters: z.object({ data_referencia: dateSchema }),
    errorFunction,
    timeoutMs: 30_000,
    execute: async ({ data_referencia: referenceDate }) => {
      const firstDay = weekStart(referenceDate);
      const lastDay = addDays(firstDay, 6);
      const events = await calendarService.listEvents(calendarId, {
        timeMin: zonedTimeToUtc(firstDay, '00:00', timeZone).toISOString(),
        timeMax: zonedTimeToUtc(addDays(firstDay, 7), '00:00', timeZone).toISOString(),
      });
      return {
        sucesso: true,
        data_inicio: firstDay,
        data_fim: lastDay,
        fuso: timeZone,
        quantidade: events.length,
        eventos: events.map(presentEvent),
      };
    },
  });

  const createBlock = tool({
    name: 'criar_bloco_horario',
    description: 'Cria uma faixa livre ou bloqueada. Exige data, hora inicial e final no mesmo dia. Para livre, modalidade é obrigatória: online, presencial ou ambas.',
    parameters: z.object({
      data: dateSchema,
      hora_inicio: startTimeSchema,
      hora_fim: endTimeSchema,
      status: statusSchema,
      modalidade: modalitySchema.optional()
        .describe('Obrigatória somente para bloco livre; não use em bloco bloqueado.'),
      titulo: z.string().trim().min(1).max(120).optional()
        .describe('Título opcional. Se ausente, será usado Horário livre ou Horário bloqueado.'),
      descricao: z.string().max(1000).optional()
        .describe('Descrição opcional do bloco.'),
    }),
    errorFunction,
    timeoutMs: 30_000,
    execute: async ({
      data,
      hora_inicio,
      hora_fim,
      status,
      modalidade,
      titulo,
      descricao,
    }) => {
      if (status === 'livre' && !modalidade) {
        throw new ToolInputError(
          'Informe a modalidade do horário livre: online, presencial ou ambas.',
        );
      }
      if (status === 'bloqueado' && modalidade) {
        throw new ToolInputError('Blocos bloqueados não possuem modalidade de atendimento.');
      }

      validateInterval(data, hora_inicio, hora_fim, timeZone);
      const title = normalizeOptionalText(titulo);
      const description = normalizeOptionalText(descricao);
      const event = await calendarService.createEvent(calendarId, {
        summary: title || (status === 'livre' ? 'Horário livre' : 'Horário bloqueado'),
        description: descriptionWithModality(description, modalidade),
        transparency: status === 'livre' ? 'transparent' : 'opaque',
        extendedProperties: {
          private: modalidade ? { modalidade } : {},
        },
        start: eventDateTime(data, hora_inicio, timeZone),
        end: eventDateTime(data, hora_fim, timeZone),
      });
      return { sucesso: true, mensagem: 'Bloco criado na agenda.', evento: presentEvent(event) };
    },
  });

  const editBlock = tool({
    name: 'editar_bloco_horario',
    description: 'Edita título, descrição, status, modalidade ou horário. Para mudar o horário, informe data, hora_inicio e hora_fim juntos. Ao tornar um bloco livre, exige modalidade. Obtenha o ID em uma consulta anterior.',
    parameters: z.object({
      evento_id: z.string().min(1).max(1024).describe('ID do evento retornado pela consulta da agenda.'),
      data: dateSchema.optional(),
      hora_inicio: startTimeSchema.optional(),
      hora_fim: endTimeSchema.optional(),
      status: statusSchema.optional(),
      modalidade: modalitySchema.optional()
        .describe('Nova modalidade de atendimento; válida somente para evento livre.'),
      titulo: z.string().trim().min(1).max(120).optional(),
      descricao: z.string().max(1000).optional(),
    }).refine((input) => {
      const scheduleFields = [input.data, input.hora_inicio, input.hora_fim];
      const scheduleCount = scheduleFields.filter((value) => value !== undefined).length;
      const hasEdit = scheduleCount > 0
        || input.status !== undefined
        || input.modalidade !== undefined
        || input.titulo !== undefined
        || input.descricao !== undefined;
      return hasEdit && (scheduleCount === 0 || scheduleCount === 3);
    }, 'Informe uma alteração; para mudar o horário, envie data, hora inicial e final juntos.'),
    errorFunction,
    timeoutMs: 30_000,
    execute: async (input) => {
      const current = await calendarService.getEvent(calendarId, input.evento_id);
      const requestBody = {};
      const title = normalizeOptionalText(input.titulo);
      const description = normalizeOptionalText(input.descricao);
      const currentStatus = current.transparency === 'transparent' ? 'livre' : 'bloqueado';
      const effectiveStatus = input.status || currentStatus;
      const effectiveModality = effectiveStatus === 'livre'
        ? input.modalidade || eventModality(current)
        : null;

      if (input.modalidade && effectiveStatus !== 'livre') {
        throw new ToolInputError('A modalidade só pode ser usada em horários livres.');
      }
      if (currentStatus !== 'livre' && effectiveStatus === 'livre' && !effectiveModality) {
        throw new ToolInputError(
          'Ao liberar um horário, informe a modalidade: online, presencial ou ambas.',
        );
      }

      if (input.data !== undefined) {
        validateInterval(input.data, input.hora_inicio, input.hora_fim, timeZone);
        requestBody.start = eventDateTime(input.data, input.hora_inicio, timeZone);
        requestBody.end = eventDateTime(input.data, input.hora_fim, timeZone);
      }
      if (input.status !== undefined) {
        requestBody.transparency = input.status === 'livre' ? 'transparent' : 'opaque';
      }
      if (title !== undefined) requestBody.summary = title;

      if (input.modalidade !== undefined || input.status !== undefined) {
        const privateProperties = { ...current.extendedProperties?.private };
        if (effectiveModality) {
          privateProperties.modalidade = effectiveModality;
        } else {
          delete privateProperties.modalidade;
        }
        requestBody.extendedProperties = {
          ...current.extendedProperties,
          private: privateProperties,
        };
      }

      if (
        description !== undefined
        || input.modalidade !== undefined
        || input.status !== undefined
      ) {
        requestBody.description = descriptionWithModality(
          description !== undefined ? description : current.description,
          effectiveModality,
        );
      }

      const event = await calendarService.updateEvent(
        calendarId,
        input.evento_id,
        requestBody,
      );
      return {
        sucesso: true,
        mensagem: 'Evento atualizado na agenda.',
        evento_anterior: presentEvent(current),
        evento: presentEvent(event),
      };
    },
  });

  const removeBlock = tool({
    name: 'remover_bloco_horario',
    description: 'Remove definitivamente um item da agenda. Só execute depois que o usuário confirmar explicitamente a remoção do evento identificado.',
    parameters: z.object({
      evento_id: z.string().min(1).max(1024).describe('ID do evento que o usuário confirmou remover.'),
      confirmacao: z.literal(true).describe('Deve ser true somente após confirmação explícita do usuário.'),
    }),
    errorFunction,
    timeoutMs: 30_000,
    execute: async ({ evento_id: eventId }) => {
      const current = await calendarService.getEvent(calendarId, eventId);
      await calendarService.deleteEvent(calendarId, eventId);
      return {
        sucesso: true,
        mensagem: 'Evento removido definitivamente da agenda.',
        evento: presentEvent(current),
      };
    },
  });

  return [listDay, listWeek, createBlock, editBlock, removeBlock];
}

export { addDays, weekStart, zonedTimeToUtc };
