import 'dotenv/config';
import mysql, { type RowDataPacket, type ResultSetHeader } from 'mysql2/promise';
import {
  BEAN_BAG_GUILD_ID,
  BEAN_BAG_LOG_CHANNEL_ID,
  BEAN_BAG_OFFICER_ROLE_ID,
} from '../config/constants';

const pool = mysql.createPool({
  host: process.env.IP || process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || '3306'),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 5,
  dateStrings: true,
});

export type BeanBagStatus = 'pending' | 'in_progress' | 'resolved';
export interface BeanBagResponse {
  responseId: string;
  submittedAt: string;
  answers: Array<{ question: string; answer: string }>;
}
export interface BeanBagCase extends RowDataPacket {
  id: number;
  response_id: string;
  response_json: string;
  status: BeanBagStatus;
  assigned_to: string | null;
  log_channel_id: string | null;
  log_message_id: string | null;
  resolved_by: string | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}
export interface BeanBagEvent extends RowDataPacket {
  id: number;
  case_id: number;
  action: string;
  actor_id: string | null;
  reason: string | null;
  created_at: Date;
}

let initialization: Promise<void> | undefined;

export const beanBagConfig = {
  guildId: BEAN_BAG_GUILD_ID,
  officerRoleId: BEAN_BAG_OFFICER_ROLE_ID,
  logChannelId: BEAN_BAG_LOG_CHANNEL_ID,
};

export function ensureBeanBagTables(): Promise<void> {
  if (!process.env.DB_USER || !process.env.DB_NAME) {
    return Promise.reject(new Error('Missing DB_USER or DB_NAME in .env'));
  }
  if (!initialization) {
    initialization = (async () => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS lion_bean_bag_cases (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          response_id VARCHAR(191) NOT NULL,
          response_json LONGTEXT NOT NULL,
          status VARCHAR(20) NOT NULL DEFAULT 'pending',
          assigned_to VARCHAR(20) NULL,
          log_channel_id VARCHAR(20) NULL,
          log_message_id VARCHAR(20) NULL,
          resolved_by VARCHAR(20) NULL,
          resolved_at TIMESTAMP NULL,
          notification_sent_at TIMESTAMP NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          UNIQUE KEY uq_bean_bag_response (response_id),
          INDEX idx_bean_bag_status (status, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      const [caseColumns] = await pool.query<RowDataPacket[]>('SHOW COLUMNS FROM lion_bean_bag_cases');
      if (!caseColumns.some((column) => String(column.Field) === 'notification_sent_at')) {
        await pool.query('ALTER TABLE lion_bean_bag_cases ADD COLUMN notification_sent_at TIMESTAMP NULL');
      }
      await pool.query(`
        CREATE TABLE IF NOT EXISTS lion_bean_bag_events (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          case_id BIGINT UNSIGNED NOT NULL,
          action VARCHAR(32) NOT NULL,
          actor_id VARCHAR(20) NULL,
          reason TEXT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_bean_bag_events_case (case_id, created_at),
          CONSTRAINT fk_bean_bag_events_case FOREIGN KEY (case_id)
            REFERENCES lion_bean_bag_cases(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await pool.query(`
        CREATE TABLE IF NOT EXISTS lion_bean_bag_dm_deliveries (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
          case_id BIGINT UNSIGNED NOT NULL,
          user_id VARCHAR(20) NOT NULL,
          channel_id VARCHAR(20) NULL,
          message_id VARCHAR(20) NULL,
          error_text TEXT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          INDEX idx_bean_bag_dm_case (case_id),
          CONSTRAINT fk_bean_bag_dm_case FOREIGN KEY (case_id)
            REFERENCES lion_bean_bag_cases(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    })().catch((error) => {
      initialization = undefined;
      throw error;
    });
  }
  return initialization;
}

export async function createBeanBagCase(response: BeanBagResponse): Promise<{ id: number; created: boolean }> {
  await ensureBeanBagTables();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [insert] = await connection.execute<ResultSetHeader>(
      'INSERT IGNORE INTO lion_bean_bag_cases (response_id, response_json) VALUES (?, ?)',
      [response.responseId, JSON.stringify(response)],
    );
    if (insert.affectedRows !== 1) {
      const [existing] = await connection.execute<BeanBagCase[]>(
        'SELECT id FROM lion_bean_bag_cases WHERE response_id = ? LIMIT 1',
        [response.responseId],
      );
      await connection.commit();
      if (!existing[0]) throw new Error('Duplicate Bean Bag response was not found after INSERT IGNORE');
      return { id: existing[0].id, created: false };
    }
    await connection.execute(
      'INSERT INTO lion_bean_bag_events (case_id, action) VALUES (?, ?)',
      [insert.insertId, 'submitted'],
    );
    await connection.commit();
    return { id: insert.insertId, created: true };
  } catch (error) {
    await connection.rollback();
    if ((error as { code?: string }).code === 'ER_DUP_ENTRY') {
      const [rows] = await pool.execute<BeanBagCase[]>(
        'SELECT id FROM lion_bean_bag_cases WHERE response_id = ? LIMIT 1',
        [response.responseId],
      );
      if (rows[0]) return { id: rows[0].id, created: false };
    }
    throw error;
  } finally {
    connection.release();
  }
}

export async function getBeanBagCaseByResponseId(responseId: string): Promise<BeanBagCase | null> {
  await ensureBeanBagTables();
  const [rows] = await pool.execute<BeanBagCase[]>(
    'SELECT * FROM lion_bean_bag_cases WHERE response_id = ? LIMIT 1',
    [responseId],
  );
  return rows[0] ?? null;
}

export async function getBeanBagCase(id: number): Promise<BeanBagCase | null> {
  await ensureBeanBagTables();
  const [rows] = await pool.execute<BeanBagCase[]>(
    'SELECT * FROM lion_bean_bag_cases WHERE id = ? LIMIT 1',
    [id],
  );
  return rows[0] ?? null;
}

export async function listBeanBagEvents(id: number): Promise<BeanBagEvent[]> {
  await ensureBeanBagTables();
  const [rows] = await pool.execute<BeanBagEvent[]>(
    'SELECT * FROM lion_bean_bag_events WHERE case_id = ? ORDER BY id ASC',
    [id],
  );
  return rows;
}

export async function getBeanBagCaseByResponseId(responseId: string): Promise<BeanBagCase | null> {
  await ensureBeanBagTables();
  const [rows] = await pool.execute<BeanBagCase[]>(
    'SELECT * FROM lion_bean_bag_cases WHERE response_id = ? LIMIT 1',
    [responseId],
  );
  return rows[0] ?? null;
}

export async function saveBeanBagLogMessage(id: number, channelId: string, messageId: string): Promise<void> {
  await ensureBeanBagTables();
  await pool.execute(
    'UPDATE lion_bean_bag_cases SET log_channel_id = ?, log_message_id = ? WHERE id = ?',
    [channelId, messageId, id],
  );
}

export async function markBeanBagCaseNotificationComplete(id: number): Promise<void> {
  await ensureBeanBagTables();
  await pool.execute(
    'UPDATE lion_bean_bag_cases SET notification_sent_at = CURRENT_TIMESTAMP WHERE id = ?',
    [id],
  );
}

export async function isBeanBagCaseNotificationComplete(id: number): Promise<boolean> {
  await ensureBeanBagTables();
  const [rows] = await pool.execute<BeanBagCase[]>(
    'SELECT notification_sent_at FROM lion_bean_bag_cases WHERE id = ? LIMIT 1',
    [id],
  );
  return !!rows[0]?.notification_sent_at;
}

export async function getBeanBagCaseByResponseId(responseId: string): Promise<BeanBagCase | null> {
  await ensureBeanBagTables();
  const [rows] = await pool.execute<BeanBagCase[]>(
    'SELECT * FROM lion_bean_bag_cases WHERE response_id = ? LIMIT 1',
    [responseId],
  );
  return rows[0] ?? null;
}

export async function addBeanBagDmDelivery(id: number, userId: string, channelId: string, messageId: string | null, error: string | null): Promise<void> {
  await ensureBeanBagTables();
  await pool.execute(
    'INSERT INTO lion_bean_bag_dm_deliveries (case_id, user_id, channel_id, message_id, error_text) VALUES (?, ?, ?, ?, ?)',
    [id, userId, channelId, messageId, error?.slice(0, 1000) ?? null],
  );
}

export async function listBeanBagEvents(id: number): Promise<BeanBagEvent[]> {
  await ensureBeanBagTables();
  const [rows] = await pool.execute<BeanBagEvent[]>(
    'SELECT * FROM lion_bean_bag_events WHERE case_id = ? ORDER BY id ASC',
    [id],
  );
  return rows;
}

export async function claimBeanBagCase(id: number, actorId: string): Promise<boolean> {
  await ensureBeanBagTables();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [result] = await connection.execute<ResultSetHeader>(
      "UPDATE lion_bean_bag_cases SET status = 'in_progress', assigned_to = ? WHERE id = ? AND status = 'pending' AND assigned_to IS NULL",
      [actorId, id],
    );
    if (result.affectedRows !== 1) {
      await connection.rollback();
      return false;
    }
    await connection.execute(
      'INSERT INTO lion_bean_bag_events (case_id, action, actor_id) VALUES (?, ?, ?)',
      [id, 'claimed', actorId],
    );
    await connection.commit();
    return true;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function releaseBeanBagCase(id: number, actorId: string, reason: string): Promise<boolean> {
  await ensureBeanBagTables();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [result] = await connection.execute<ResultSetHeader>(
      "UPDATE lion_bean_bag_cases SET status = 'pending', assigned_to = NULL WHERE id = ? AND status = 'in_progress' AND assigned_to = ?",
      [id, actorId],
    );
    if (result.affectedRows !== 1) {
      await connection.rollback();
      return false;
    }
    await connection.execute(
      'INSERT INTO lion_bean_bag_events (case_id, action, actor_id, reason) VALUES (?, ?, ?, ?)',
      [id, 'released', actorId, reason],
    );
    await connection.commit();
    return true;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function resolveBeanBagCase(id: number, actorId: string): Promise<boolean> {
  await ensureBeanBagTables();
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const [result] = await connection.execute<ResultSetHeader>(
      "UPDATE lion_bean_bag_cases SET status = 'resolved', resolved_by = ?, resolved_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'in_progress' AND assigned_to = ?",
      [actorId, id, actorId],
    );
    if (result.affectedRows !== 1) {
      await connection.rollback();
      return false;
    }
    await connection.execute(
      'INSERT INTO lion_bean_bag_events (case_id, action, actor_id) VALUES (?, ?, ?)',
      [id, 'resolved', actorId],
    );
    await connection.commit();
    return true;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}
