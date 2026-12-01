import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { google } from 'googleapis';
import { googleCalendarUrl } from './calendar-url.js';

const CALENDAR_SCOPE = 'https://www.googleapis.com/auth/calendar';

export class CalendarServiceError extends Error {
  constructor(message, options) {
    super(message, options);
    this.name = 'CalendarServiceError';
  }
}

export function extractJsonObject(rawJson) {
  const source = String(rawJson).trim();
  const start = source.indexOf('{');
  if (start === -1) return source;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < source.length; index += 1) {
    const character = source[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === '"') {
        inString = false;
      }
      continue;
    }

    if (character === '"') {
      inString = true;
    } else if (character === '{') {
      depth += 1;
    } else if (character === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }

  return source.slice(start);
}

export function parseCredentials(rawJson) {
  const json = extractJsonObject(rawJson)
    .replace(/^\uFEFF/, '')
    .replace(/\u00a0/g, ' ');
  return JSON.parse(json);
}

function readCredentialsFromEnvFile() {
  try {
    const contents = readFileSync(resolve('.env'), 'utf8');
    const marker = 'GOOGLE_SERVICE_ACCOUNT_JSON=';
    const start = contents.indexOf(marker);

    if (start === -1) return null;

    return contents.slice(start + marker.length).trim();
  } catch {
    return null;
  }
}

export function loadGoogleCredentials() {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_FILE) {
    const filePath = resolve(process.env.GOOGLE_SERVICE_ACCOUNT_FILE);

    try {
      return parseCredentials(readFileSync(filePath, 'utf8'));
    } catch (error) {
      throw new Error(
        `Não foi possível ler as credenciais Google em ${filePath}: ${error.message}`,
      );
    }
  }

  const candidates = [
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
    readCredentialsFromEnvFile(),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      return parseCredentials(candidate);
    } catch {
      // Tenta o formato alternativo antes de informar a configuração inválida.
    }
  }

  if (candidates.length > 0) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON não contém um JSON válido.');
  }

  throw new Error(
    'Configure GOOGLE_SERVICE_ACCOUNT_FILE ou GOOGLE_SERVICE_ACCOUNT_JSON.',
  );
}

export function createGoogleCalendarService({
  credentials,
  timeZone = 'America/Sao_Paulo',
}) {
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: [CALENDAR_SCOPE],
  });
  const client = google.calendar({ version: 'v3', auth });

  async function removeCalendarAccess(calendarId, aclId) {
    try {
      await client.acl.delete({ calendarId, ruleId: aclId });
    } catch (error) {
      if (error?.response?.status !== 404) throw error;
    }
  }

  async function deleteCalendar(calendarId) {
    try {
      await client.calendars.delete({ calendarId });
    } catch (error) {
      if (error?.response?.status !== 404) throw error;
    }
  }

  async function shareCalendar(calendarId, email) {
    try {
      const { data } = await client.acl.insert({
        calendarId,
        sendNotifications: true,
        requestBody: {
          role: 'writer',
          scope: { type: 'user', value: email },
        },
      });

      return data.id;
    } catch (error) {
      throw new CalendarServiceError(
        'Não foi possível compartilhar a agenda com o e-mail informado.',
        { cause: error },
      );
    }
  }

  async function listEvents(calendarId, { timeMin, timeMax }) {
    try {
      const { data } = await client.events.list({
        calendarId,
        timeMin,
        timeMax,
        singleEvents: true,
        orderBy: 'startTime',
        showDeleted: false,
        maxResults: 100,
      });
      return data.items || [];
    } catch (error) {
      throw new CalendarServiceError('Não foi possível consultar os eventos da agenda.', {
        cause: error,
      });
    }
  }

  async function createEvent(calendarId, event) {
    try {
      const { data } = await client.events.insert({
        calendarId,
        requestBody: event,
      });
      return data;
    } catch (error) {
      throw new CalendarServiceError('Não foi possível criar o evento na agenda.', {
        cause: error,
      });
    }
  }

  async function getEvent(calendarId, eventId) {
    try {
      const { data } = await client.events.get({ calendarId, eventId });
      return data;
    } catch (error) {
      throw new CalendarServiceError('Não foi possível localizar o evento na agenda.', {
        cause: error,
      });
    }
  }

  async function updateEvent(calendarId, eventId, event) {
    try {
      const { data } = await client.events.patch({
        calendarId,
        eventId,
        requestBody: event,
      });
      return data;
    } catch (error) {
      throw new CalendarServiceError('Não foi possível editar o evento na agenda.', {
        cause: error,
      });
    }
  }

  async function deleteEvent(calendarId, eventId) {
    try {
      await client.events.delete({ calendarId, eventId });
    } catch (error) {
      throw new CalendarServiceError('Não foi possível remover o evento da agenda.', {
        cause: error,
      });
    }
  }

  return {
    async createCalendarForUser({ name, email }) {
      let calendarId;

      try {
        const { data } = await client.calendars.insert({
          requestBody: {
            summary: `Agenda de ${name}`,
            timeZone,
          },
        });
        calendarId = data.id;
      } catch (error) {
        throw new CalendarServiceError(
          'Não foi possível criar a agenda no Google Calendar.',
          { cause: error },
        );
      }

      try {
        const aclId = await shareCalendar(calendarId, email);
        return {
          calendarId,
          calendarAclId: aclId,
          calendarUrl: googleCalendarUrl(calendarId),
        };
      } catch (error) {
        await deleteCalendar(calendarId).catch(() => {});
        throw error;
      }
    },

    shareCalendar,
    removeCalendarAccess,
    deleteCalendar,
    listEvents,
    createEvent,
    getEvent,
    updateEvent,
    deleteEvent,
  };
}
