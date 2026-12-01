import { randomBytes } from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config();

const isProduction = process.env.NODE_ENV === 'production';
let sessionSecret = process.env.SESSION_SECRET;

if (!sessionSecret) {
  if (isProduction) {
    throw new Error('Defina SESSION_SECRET no ambiente de produção.');
  }

  sessionSecret = randomBytes(32).toString('hex');
  console.warn(
    'SESSION_SECRET não definido; as sessões serão invalidadas ao reiniciar o servidor.',
  );
}

export const config = {
  isProduction,
  port: Number.parseInt(process.env.PORT || '3000', 10),
  databasePath: process.env.DATABASE_PATH || './data/chatauxiliar.sqlite',
  sessionSecret,
  googleTimeZone: process.env.GOOGLE_CALENDAR_TIME_ZONE || 'America/Sao_Paulo',
  openrouterApiKey: process.env.OPENROUTER_API_KEY,
  openrouterModel: process.env.OPENROUTER_MODEL || 'nvidia/nemotron-3.5-super-vl:free',
  openrouterSiteUrl: process.env.OPENROUTER_SITE_URL || 'http://localhost:3000',
  whatsappAuthPath: process.env.WHATSAPP_AUTH_PATH || './data/whatsapp-auth',
};
