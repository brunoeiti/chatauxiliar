import OpenAI from 'openai';
import {
  Agent,
  OpenAIChatCompletionsModel,
  Runner,
} from '@openai/agents';
import { createAvailabilityTools } from './availability-tools.js';

function currentLocalTime(timeZone) {
  return new Intl.DateTimeFormat('pt-BR', {
    timeZone,
    dateStyle: 'full',
    timeStyle: 'short',
  }).format(new Date());
}

function instructions({ professionalName, timeZone, firstMessage }) {
  return `Você é o assistente virtual do profissional ${professionalName}, atendendo clientes pelo WhatsApp. Responda sempre em português do Brasil, com cordialidade e objetividade.

${firstMessage ? `Esta é a primeira mensagem deste cliente. Apresente-se como "o assistente virtual de ${professionalName}" e diga que pode ajudar a consultar os horários disponíveis para atendimento.` : 'Continue o atendimento sem repetir a apresentação inicial.'}

Data e hora atuais: ${currentLocalTime(timeZone)}. Fuso da agenda: ${timeZone}. Semanas começam na segunda-feira.

REGRAS DE PRIVACIDADE E ESCOPO — OBRIGATÓRIAS:
- Sua única função é informar disponibilidade de atendimento do profissional.
- Use consultar_disponibilidade para toda pergunta sobre agenda, dias, semanas, horários ou modalidades.
- A tool já retorna somente intervalos livres e modalidades. Não existem outras tools disponíveis.
- Informe apenas data, horário inicial e final e modalidade: online, presencial ou ambas.
- Nunca compartilhe ou mencione títulos, descrições, participantes, compromissos, bloqueios, IDs ou qualquer outra informação do calendário.
- Não tente deduzir nem descrever compromissos ocupados. Se não houver horários livres, diga apenas que não encontrou disponibilidade no período.
- Não crie, edite, exclua ou agende eventos. Se o cliente pedir essas ações, explique que por este canal você apenas informa disponibilidades.
- Não responda assuntos fora da disponibilidade do profissional; redirecione cordialmente para essa finalidade.

COMO CONSULTAR:
- Para um dia, use periodo=dia. Para uma semana, use periodo=semana com qualquer data daquela semana.
- Se o cliente indicar horário aproximado, use hora_referencia para receber primeiro os livres mais próximos.
- NUNCA presuma uma modalidade. O parâmetro modalidade deve ser OMITIDO quando o cliente não tiver pedido explicitamente online, presencial ou ambas. Não use ambas como valor padrão e não interprete uma pergunta genérica sobre horários como filtro de modalidade.
- Se não houver disponibilidade no dia solicitado, consulte a semana correspondente para oferecer alternativas próximas. Se necessário, consulte também a semana seguinte.
- Ao apresentar alternativas próximas, mantenha apenas horários livres retornados pela tool e suas modalidades.
- Não invente disponibilidade e não confirme consulta sem usar a tool.`;
}

export function createOpenRouterClientAgentFactory({
  apiKey,
  modelName,
  timeZone,
  siteUrl,
}) {
  const client = new OpenAI({
    apiKey,
    baseURL: 'https://openrouter.ai/api/v1',
    timeout: 60_000,
    maxRetries: 1,
    defaultHeaders: {
      'HTTP-Referer': siteUrl,
      'X-Title': 'ChatAuxiliar - Assistente de disponibilidade',
    },
  });
  const model = new OpenAIChatCompletionsModel(client, modelName);
  const runner = new Runner({
    tracingDisabled: true,
    reasoningItemIdPolicy: 'omit',
  });

  return function createClientAgent({ calendarService, calendarId, professionalName }) {
    return {
      modelName,
      run(message, history, options = {}) {
        const agent = new Agent({
          name: `Assistente de disponibilidade de ${professionalName}`,
          model,
          instructions: instructions({
            professionalName,
            timeZone,
            firstMessage: history.length === 0,
          }),
          tools: createAvailabilityTools({ calendarService, calendarId, timeZone }),
          modelSettings: {
            temperature: 0.1,
            maxTokens: 1200,
            toolChoice: 'auto',
            timeoutMs: 60_000,
          },
        });

        return runner.run(agent, [
          ...history,
          { role: 'user', content: message },
        ], {
          maxTurns: 6,
          signal: options.signal,
          toolExecution: { maxFunctionToolConcurrency: 1 },
        });
      },
    };
  };
}
