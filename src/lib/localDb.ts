import * as SQLite from "expo-sqlite";
import type { ScheduleItem } from "../types";

export type SyncStatus = "synced" | "pending";

export type LocalScheduleRow = {
  id: string;
  date: string;
  title: string;
  memo: string | null;
  remind_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  sync_status: SyncStatus;
};

export type RemoteScheduleRow = {
  id: string;
  date: string;
  title: string;
  memo: string | null;
  remind_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
};

const DB_NAME = "choi_media_calendar.db";
const LAST_SYNCED_AT_KEY = "schedules_last_synced_at";

let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

async function initDb(): Promise<SQLite.SQLiteDatabase> {
  const db = await SQLite.openDatabaseAsync(DB_NAME);
  await db.execAsync(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY NOT NULL,
      date TEXT NOT NULL,
      title TEXT NOT NULL,
      memo TEXT,
      remind_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      sync_status TEXT NOT NULL DEFAULT 'synced'
    );
    CREATE INDEX IF NOT EXISTS idx_schedules_date ON schedules (date);
    CREATE INDEX IF NOT EXISTS idx_schedules_sync_status ON schedules (sync_status);
    CREATE TABLE IF NOT EXISTS sync_meta (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL
    );
  `);
  return db;
}

export function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (!dbPromise) {
    dbPromise = initDb().catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

function toScheduleItem(row: LocalScheduleRow): ScheduleItem {
  return {
    id: row.id,
    date: row.date,
    title: row.title,
    memo: row.memo,
    remind_at: row.remind_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    deleted_at: row.deleted_at,
  };
}

export async function getLocalSchedules(range?: { from: string; to: string }): Promise<ScheduleItem[]> {
  const db = await getDb();
  const rows = range
    ? await db.getAllAsync<LocalScheduleRow>(
        `SELECT id, date, title, memo, remind_at, created_at, updated_at, deleted_at, sync_status
         FROM schedules
         WHERE deleted_at IS NULL AND date >= ? AND date <= ?
         ORDER BY date ASC, created_at ASC`,
        [range.from, range.to],
      )
    : await db.getAllAsync<LocalScheduleRow>(
        `SELECT id, date, title, memo, remind_at, created_at, updated_at, deleted_at, sync_status
         FROM schedules
         WHERE deleted_at IS NULL
         ORDER BY date ASC, created_at ASC`,
      );
  return rows.map(toScheduleItem);
}

export async function getAllLocalSchedules(): Promise<ScheduleItem[]> {
  const db = await getDb();
  const rows = await db.getAllAsync<LocalScheduleRow>(
    `SELECT id, date, title, memo, remind_at, created_at, updated_at, deleted_at, sync_status
     FROM schedules
     WHERE deleted_at IS NULL
     ORDER BY date ASC, id ASC`,
  );
  return rows.map(toScheduleItem);
}

export async function getLocalUpcomingReminders(
  nowIso: string,
  horizonIso: string,
): Promise<Pick<ScheduleItem, "id" | "title" | "remind_at">[]> {
  const db = await getDb();
  return db.getAllAsync<Pick<ScheduleItem, "id" | "title" | "remind_at">>(
    `SELECT id, title, remind_at
     FROM schedules
     WHERE deleted_at IS NULL
       AND remind_at IS NOT NULL
       AND remind_at >= ?
       AND remind_at <= ?
     ORDER BY remind_at ASC`,
    [nowIso, horizonIso],
  );
}

export async function getLocalScheduleById(id: string): Promise<LocalScheduleRow | null> {
  const db = await getDb();
  return db.getFirstAsync<LocalScheduleRow>(
    `SELECT id, date, title, memo, remind_at, created_at, updated_at, deleted_at, sync_status
     FROM schedules
     WHERE id = ?`,
    [id],
  );
}

export async function upsertLocalSchedule(row: LocalScheduleRow): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO schedules (id, date, title, memo, remind_at, created_at, updated_at, deleted_at, sync_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       date = excluded.date,
       title = excluded.title,
       memo = excluded.memo,
       remind_at = excluded.remind_at,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       deleted_at = excluded.deleted_at,
       sync_status = excluded.sync_status`,
    [
      row.id,
      row.date,
      row.title,
      row.memo,
      row.remind_at,
      row.created_at,
      row.updated_at,
      row.deleted_at,
      row.sync_status,
    ],
  );
}

export async function upsertLocalSchedulesBulk(rows: LocalScheduleRow[]): Promise<void> {
  if (rows.length === 0) return;
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    for (const row of rows) {
      await db.runAsync(
        `INSERT INTO schedules (id, date, title, memo, remind_at, created_at, updated_at, deleted_at, sync_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           date = excluded.date,
           title = excluded.title,
           memo = excluded.memo,
           remind_at = excluded.remind_at,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           deleted_at = excluded.deleted_at,
           sync_status = excluded.sync_status`,
        [
          row.id,
          row.date,
          row.title,
          row.memo,
          row.remind_at,
          row.created_at,
          row.updated_at,
          row.deleted_at,
          row.sync_status,
        ],
      );
    }
  });
}

export async function softDeleteLocalSchedule(id: string, nowIso: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `UPDATE schedules
     SET deleted_at = ?, updated_at = ?, sync_status = 'pending'
     WHERE id = ?`,
    [nowIso, nowIso, id],
  );
}

export async function getPendingSchedules(): Promise<LocalScheduleRow[]> {
  const db = await getDb();
  return db.getAllAsync<LocalScheduleRow>(
    `SELECT id, date, title, memo, remind_at, created_at, updated_at, deleted_at, sync_status
     FROM schedules
     WHERE sync_status = 'pending'
     ORDER BY updated_at ASC`,
  );
}

export async function markSchedulesSynced(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await getDb();
  await db.withTransactionAsync(async () => {
    for (const id of ids) {
      await db.runAsync(`UPDATE schedules SET sync_status = 'synced' WHERE id = ?`, [id]);
    }
  });
}

function isoToMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * 원격(Supabase) 행 목록을 로컬 SQLite에 Last-Write-Wins(updated_at 기준)로 병합한다.
 * 로컬에 미동기화(pending) 변경이 있고 로컬 updated_at이 더 최신이면 원격 값으로 덮어쓰지 않는다.
 */
export async function applyRemoteSchedulesLww(remoteRows: RemoteScheduleRow[]): Promise<number> {
  if (remoteRows.length === 0) return 0;
  const db = await getDb();
  let applied = 0;

  await db.withTransactionAsync(async () => {
    for (const remote of remoteRows) {
      const local = await db.getFirstAsync<{ updated_at: string; sync_status: SyncStatus }>(
        `SELECT updated_at, sync_status FROM schedules WHERE id = ?`,
        [remote.id],
      );

      if (local && local.sync_status === "pending" && isoToMs(local.updated_at) > isoToMs(remote.updated_at)) {
        continue;
      }

      await db.runAsync(
        `INSERT INTO schedules (id, date, title, memo, remind_at, created_at, updated_at, deleted_at, sync_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'synced')
         ON CONFLICT(id) DO UPDATE SET
           date = excluded.date,
           title = excluded.title,
           memo = excluded.memo,
           remind_at = excluded.remind_at,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           deleted_at = excluded.deleted_at,
           sync_status = 'synced'`,
        [
          remote.id,
          remote.date,
          remote.title,
          remote.memo,
          remote.remind_at,
          remote.created_at,
          remote.updated_at,
          remote.deleted_at ?? null,
        ],
      );
      applied++;
    }
  });

  return applied;
}

export async function getLastSyncedAt(): Promise<string | null> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ value: string }>(
    `SELECT value FROM sync_meta WHERE key = ?`,
    [LAST_SYNCED_AT_KEY],
  );
  return row?.value ?? null;
}

export async function setLastSyncedAt(iso: string): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO sync_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    [LAST_SYNCED_AT_KEY, iso],
  );
}
