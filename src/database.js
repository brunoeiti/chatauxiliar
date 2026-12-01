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
      contact_name TEXT,
      pause_until TEXT,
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
      source TEXT NOT NULL DEFAULT 'agent',
      external_id TEXT,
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

    CREATE TABLE IF NOT EXISTS whatsapp_contact_aliases (
      user_id INTEGER NOT NULL,
      alias_jid TEXT NOT NULL,
      canonical_jid TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, alias_jid),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_whatsapp_contact_canonical
      ON whatsapp_contact_aliases(user_id, canonical_jid);
  `);

  const chatMessageColumns = database.prepare('PRAGMA table_info(chat_messages)').all();
  if (!chatMessageColumns.some((column) => column.name === 'channel')) {
    database.exec("ALTER TABLE chat_messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'web';");
  }

  const channelSessionColumns = database.prepare('PRAGMA table_info(channel_chat_sessions)').all();
  if (!channelSessionColumns.some((column) => column.name === 'contact_name')) {
    database.exec('ALTER TABLE channel_chat_sessions ADD COLUMN contact_name TEXT;');
  }
  if (!channelSessionColumns.some((column) => column.name === 'pause_until')) {
    database.exec('ALTER TABLE channel_chat_sessions ADD COLUMN pause_until TEXT;');
  }

  const channelMessageColumns = database.prepare('PRAGMA table_info(channel_chat_messages)').all();
  if (!channelMessageColumns.some((column) => column.name === 'source')) {
    database.exec("ALTER TABLE channel_chat_messages ADD COLUMN source TEXT NOT NULL DEFAULT 'agent';");
  }
  if (!channelMessageColumns.some((column) => column.name === 'external_id')) {
    database.exec('ALTER TABLE channel_chat_messages ADD COLUMN external_id TEXT;');
  }
  database.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_message_external_id
    ON channel_chat_messages(user_id, channel, contact_id, external_id)
    WHERE external_id IS NOT NULL;
  `);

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
    contactName = null,
  }) {
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      this.database.prepare(`
        INSERT INTO channel_chat_sessions (
          user_id, channel, contact_id, contact_name, agent_history, updated_at
        ) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(user_id, channel, contact_id) DO UPDATE SET
          contact_name = COALESCE(excluded.contact_name, channel_chat_sessions.contact_name),
          agent_history = excluded.agent_history,
          updated_at = CURRENT_TIMESTAMP
      `).run(userId, channel, contactId, contactName, JSON.stringify(history));

      const insertMessage = this.database.prepare(`
        INSERT INTO channel_chat_messages (
          user_id, channel, contact_id, role, source, content
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      insertMessage.run(userId, channel, contactId, 'user', 'client', userMessage);
      insertMessage.run(userId, channel, contactId, 'assistant', 'agent', assistantMessage);
      this.database.exec('COMMIT;');
    } catch (error) {
      this.database.exec('ROLLBACK;');
      throw error;
    }
  }

  getChannelConversation(userId, channel, contactId) {
    return this.database.prepare(`
      SELECT * FROM channel_chat_sessions
      WHERE user_id = ? AND channel = ? AND contact_id = ?
    `).get(userId, channel, contactId);
  }

  listChannelConversations(userId, channel = 'whatsapp') {
    return this.database.prepare(`
      SELECT
        s.contact_id,
        s.contact_name,
        s.pause_until,
        s.updated_at,
        (
          SELECT content FROM channel_chat_messages m
          WHERE m.user_id = s.user_id AND m.channel = s.channel
            AND m.contact_id = s.contact_id
          ORDER BY m.id DESC LIMIT 1
        ) AS last_message,
        (
          SELECT source FROM channel_chat_messages m
          WHERE m.user_id = s.user_id AND m.channel = s.channel
            AND m.contact_id = s.contact_id
          ORDER BY m.id DESC LIMIT 1
        ) AS last_message_source,
        (
          SELECT created_at FROM channel_chat_messages m
          WHERE m.user_id = s.user_id AND m.channel = s.channel
            AND m.contact_id = s.contact_id
          ORDER BY m.id DESC LIMIT 1
        ) AS last_message_at,
        (
          SELECT COUNT(*) FROM channel_chat_messages m
          WHERE m.user_id = s.user_id AND m.channel = s.channel
            AND m.contact_id = s.contact_id
        ) AS message_count
      FROM channel_chat_sessions s
      WHERE s.user_id = ? AND s.channel = ?
      ORDER BY COALESCE(last_message_at, s.updated_at) DESC, s.contact_id DESC
    `).all(userId, channel);
  }

  listChannelMessages(userId, channel, contactId, limit = 100) {
    const messages = this.database.prepare(`
      SELECT id, role, source, external_id, content, created_at
      FROM channel_chat_messages
      WHERE user_id = ? AND channel = ? AND contact_id = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(userId, channel, contactId, limit);
    return messages.reverse();
  }

  appendChannelMessage({
    userId,
    channel,
    contactId,
    contactName = null,
    role,
    source,
    content,
    historyItem,
    externalId = null,
    pauseUntil = null,
  }) {
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      if (externalId) {
        const existing = this.database.prepare(`
          SELECT id FROM channel_chat_messages
          WHERE user_id = ? AND channel = ? AND contact_id = ? AND external_id = ?
        `).get(userId, channel, contactId, externalId);
        if (existing) {
          this.database.exec('COMMIT;');
          return { id: existing.id, duplicate: true };
        }
      }

      const current = this.database.prepare(`
        SELECT agent_history FROM channel_chat_sessions
        WHERE user_id = ? AND channel = ? AND contact_id = ?
      `).get(userId, channel, contactId);
      const currentHistory = current ? JSON.parse(current.agent_history) : [];
      const history = historyItem ? [...currentHistory, historyItem] : currentHistory;

      this.database.prepare(`
        INSERT INTO channel_chat_sessions (
          user_id, channel, contact_id, contact_name, pause_until,
          agent_history, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(user_id, channel, contact_id) DO UPDATE SET
          contact_name = COALESCE(excluded.contact_name, channel_chat_sessions.contact_name),
          pause_until = COALESCE(excluded.pause_until, channel_chat_sessions.pause_until),
          agent_history = excluded.agent_history,
          updated_at = CURRENT_TIMESTAMP
      `).run(
        userId,
        channel,
        contactId,
        contactName,
        pauseUntil,
        JSON.stringify(history),
      );

      const result = this.database.prepare(`
        INSERT INTO channel_chat_messages (
          user_id, channel, contact_id, role, source, external_id, content
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(userId, channel, contactId, role, source, externalId, content);
      this.database.exec('COMMIT;');
      return { id: result.lastInsertRowid, duplicate: false };
    } catch (error) {
      this.database.exec('ROLLBACK;');
      throw error;
    }
  }

  mergeChannelContact({ userId, channel, sourceContactId, targetContactId }) {
    if (sourceContactId === targetContactId) return false;
    this.database.exec('BEGIN IMMEDIATE;');
    try {
      const source = this.getChannelConversation(userId, channel, sourceContactId);
      if (!source) {
        this.database.exec('COMMIT;');
        return false;
      }
      const target = this.getChannelConversation(userId, channel, targetContactId);

      if (!target) {
        this.database.prepare(`
          UPDATE channel_chat_sessions SET contact_id = ?
          WHERE user_id = ? AND channel = ? AND contact_id = ?
        `).run(targetContactId, userId, channel, sourceContactId);
        this.database.prepare(`
          UPDATE channel_chat_messages SET contact_id = ?
          WHERE user_id = ? AND channel = ? AND contact_id = ?
        `).run(targetContactId, userId, channel, sourceContactId);
      } else {
        const sourceHistory = JSON.parse(source.agent_history);
        const targetHistory = JSON.parse(target.agent_history);
        const history = sourceHistory.length > targetHistory.length ? sourceHistory : targetHistory;
        const pauseValues = [source.pause_until, target.pause_until].filter(Boolean).sort();
        this.database.prepare(`
          UPDATE channel_chat_sessions SET
            contact_name = COALESCE(?, contact_name),
            pause_until = ?,
            agent_history = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ? AND channel = ? AND contact_id = ?
        `).run(
          source.contact_name || target.contact_name,
          pauseValues.at(-1) || null,
          JSON.stringify(history),
          userId,
          channel,
          targetContactId,
        );

        const sourceMessages = this.database.prepare(`
          SELECT id, external_id FROM channel_chat_messages
          WHERE user_id = ? AND channel = ? AND contact_id = ?
        `).all(userId, channel, sourceContactId);
        for (const message of sourceMessages) {
          if (message.external_id) {
            const duplicate = this.database.prepare(`
              SELECT id FROM channel_chat_messages
              WHERE user_id = ? AND channel = ? AND contact_id = ? AND external_id = ?
            `).get(userId, channel, targetContactId, message.external_id);
            if (duplicate) {
              this.database.prepare('DELETE FROM channel_chat_messages WHERE id = ?').run(message.id);
              continue;
            }
          }
          this.database.prepare(`
            UPDATE channel_chat_messages SET contact_id = ? WHERE id = ?
          `).run(targetContactId, message.id);
        }

        this.database.prepare(`
          DELETE FROM channel_chat_sessions
          WHERE user_id = ? AND channel = ? AND contact_id = ?
        `).run(userId, channel, sourceContactId);
      }

      this.database.exec('COMMIT;');
      return true;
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

  findContactAlias(userId, aliasJid) {
    return this.database.prepare(`
      SELECT canonical_jid FROM whatsapp_contact_aliases
      WHERE user_id = ? AND alias_jid = ?
    `).get(userId, aliasJid)?.canonical_jid || null;
  }

  saveContactAlias(userId, aliasJid, canonicalJid) {
    this.database.prepare(`
      INSERT INTO whatsapp_contact_aliases (user_id, alias_jid, canonical_jid, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id, alias_jid) DO UPDATE SET
        canonical_jid = excluded.canonical_jid,
        updated_at = CURRENT_TIMESTAMP
    `).run(userId, aliasJid, canonicalJid);
  }

  claimMessage(userId, messageId) {
    const result = this.database.prepare(`
      INSERT OR IGNORE INTO whatsapp_processed_messages (user_id, message_id)
      VALUES (?, ?)
    `).run(userId, messageId);
    return Number(result.changes) === 1;
  }
}
