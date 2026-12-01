import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(databasePath) {
  if (databasePath !== ':memory:') {
    mkdirSync(dirname(resolve(databasePath)), { recursive: true });
  }

  const database = new DatabaseSync(databasePath);
  database.exec('PRAGMA foreign_keys = ON;');

  if (databasePath !== ':memory:') {
    database.exec('PRAGMA journal_mode = WAL;');
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL COLLATE NOCASE UNIQUE,
      password_hash TEXT NOT NULL,
      phone TEXT NOT NULL,
      google_calendar_id TEXT NOT NULL UNIQUE,
      google_calendar_acl_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS chat_sessions (
      user_id INTEGER PRIMARY KEY,
      agent_history TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'web',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_chat_messages_user_id_id
      ON chat_messages(user_id, id);

    CREATE TABLE IF NOT EXISTS channel_chat_sessions (
      user_id INTEGER NOT NULL,
      channel TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      agent_history TEXT NOT NULL DEFAULT '[]',
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, channel, contact_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS channel_chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      channel TEXT NOT NULL,
      contact_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_channel_messages_conversation
      ON channel_chat_messages(user_id, channel, contact_id, id);

    CREATE TABLE IF NOT EXISTS whatsapp_accounts (
      user_id INTEGER PRIMARY KEY,
      phone_number TEXT NOT NULL,
      whatsapp_jid TEXT NOT NULL,
      connected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS whatsapp_processed_messages (
      user_id INTEGER NOT NULL,
      message_id TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, message_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  const chatMessageColumns = database.prepare('PRAGMA table_info(chat_messages)').all();
  if (!chatMessageColumns.some((column) => column.name === 'channel')) {
    database.exec("ALTER TABLE chat_messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'web';");
  }

  return database;
}

export class UserRepository {
  constructor(database) {
    this.database = database;
  }

  findById(id) {
    return this.database
      .prepare('SELECT * FROM users WHERE id = ?')
      .get(id);
  }

  findByEmail(email) {
    return this.database
      .prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE')
      .get(email);
  }

  create({ name, email, passwordHash, phone, calendarId, calendarAclId }) {
    const result = this.database.prepare(`
      INSERT INTO users (
        name, email, password_hash, phone,
        google_calendar_id, google_calendar_acl_id
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(name, email, passwordHash, phone, calendarId, calendarAclId);

    return this.findById(result.lastInsertRowid);
  }

  updateProfile({ id, name, email, phone, calendarAclId }) {
    this.database.prepare(`
      UPDATE users
      SET name = ?, email = ?, phone = ?, google_calendar_acl_id = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(name, email, phone, calendarAclId, id);

    return this.findById(id);
  }

  updatePassword(id, passwordHash) {
    this.database.prepare(`
      UPDATE users
      SET password_hash = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(passwordHash, id);
  }
}

export class ChatRepository {
  constructor(database) {
    this.database = database;
  }

  listMessages(userId, limit = 100) {
    const messages = this.database.prepare(`
      SELECT id, role, content, channel, created_at
      FROM chat_messages
      WHERE user_id = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(userId, limit);

    return messages.reverse();
  }

  getAgentHistory(userId) {
    const row = this.database.prepare(`
      SELECT agent_history FROM chat_sessions WHERE user_id = ?
    `).get(userId);

    if (!row) return [];
    const history = JSON.parse(row.agent_history);
    return Array.isArray(history) ? history : [];
  }

  saveTurn({ userId, history, userMessage, assistantMessage, channel = 'web' }) {
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      this.database.prepare(`
        INSERT INTO chat_sessions (user_id, agent_history, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(user_id) DO UPDATE SET
          agent_history = excluded.agent_history,
          updated_at = CURRENT_TIMESTAMP
      `).run(userId, JSON.stringify(history));

      const insertMessage = this.database.prepare(`
        INSERT INTO chat_messages (user_id, role, content, channel) VALUES (?, ?, ?, ?)
      `);
      insertMessage.run(userId, 'user', userMessage, channel);
      insertMessage.run(userId, 'assistant', assistantMessage, channel);
      this.database.exec('COMMIT;');
    } catch (error) {
      this.database.exec('ROLLBACK;');
      throw error;
    }
  }

  clear(userId) {
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      this.database.prepare('DELETE FROM chat_messages WHERE user_id = ?').run(userId);
      this.database.prepare('DELETE FROM chat_sessions WHERE user_id = ?').run(userId);
      this.database.exec('COMMIT;');
    } catch (error) {
      this.database.exec('ROLLBACK;');
      throw error;
    }
  }

  getChannelHistory(userId, channel, contactId) {
    const row = this.database.prepare(`
      SELECT agent_history FROM channel_chat_sessions
      WHERE user_id = ? AND channel = ? AND contact_id = ?
    `).get(userId, channel, contactId);

    if (!row) return [];
    const history = JSON.parse(row.agent_history);
    return Array.isArray(history) ? history : [];
  }

  saveChannelTurn({
    userId,
    channel,
    contactId,
    history,
    userMessage,
    assistantMessage,
  }) {
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      this.database.prepare(`
        INSERT INTO channel_chat_sessions (
          user_id, channel, contact_id, agent_history, updated_at
        ) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(user_id, channel, contact_id) DO UPDATE SET
          agent_history = excluded.agent_history,
          updated_at = CURRENT_TIMESTAMP
      `).run(userId, channel, contactId, JSON.stringify(history));

      const insertMessage = this.database.prepare(`
        INSERT INTO channel_chat_messages (user_id, channel, contact_id, role, content)
        VALUES (?, ?, ?, ?, ?)
      `);
      insertMessage.run(userId, channel, contactId, 'user', userMessage);
      insertMessage.run(userId, channel, contactId, 'assistant', assistantMessage);
      this.database.exec('COMMIT;');
    } catch (error) {
      this.database.exec('ROLLBACK;');
      throw error;
    }
  }

  clearChannel(userId, channel) {
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      this.database.prepare(`
        DELETE FROM channel_chat_messages WHERE user_id = ? AND channel = ?
      `).run(userId, channel);
      this.database.prepare(`
        DELETE FROM channel_chat_sessions WHERE user_id = ? AND channel = ?
      `).run(userId, channel);
      this.database.exec('COMMIT;');
    } catch (error) {
      this.database.exec('ROLLBACK;');
      throw error;
    }
  }
}

export class WhatsAppRepository {
  constructor(database) {
    this.database = database;
  }

  findByUserId(userId) {
    return this.database.prepare(
      'SELECT * FROM whatsapp_accounts WHERE user_id = ?',
    ).get(userId);
  }

  listAll() {
    return this.database.prepare('SELECT * FROM whatsapp_accounts ORDER BY user_id').all();
  }

  upsert({ userId, phoneNumber, whatsappJid }) {
    this.database.prepare(`
      INSERT INTO whatsapp_accounts (user_id, phone_number, whatsapp_jid, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET
        phone_number = excluded.phone_number,
        whatsapp_jid = excluded.whatsapp_jid,
        updated_at = CURRENT_TIMESTAMP
    `).run(userId, phoneNumber, whatsappJid);
    return this.findByUserId(userId);
  }

  delete(userId) {
    this.database.prepare('DELETE FROM whatsapp_accounts WHERE user_id = ?').run(userId);
  }

  claimMessage(userId, messageId) {
    const result = this.database.prepare(`
      INSERT OR IGNORE INTO whatsapp_processed_messages (user_id, message_id)
      VALUES (?, ?)
    `).run(userId, messageId);
    return Number(result.changes) === 1;
  }
}
