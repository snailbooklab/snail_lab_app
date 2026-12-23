// 오프라인-퍼스트(로컬 SQLite 1차 저장소) 기반 schedules CRUD.
// 모든 읽기·쓰기는 먼저 폰 로컬 SQLite(choi_media_calendar.db)에 즉시 반영되고,
// Supabase 동기화(syncSchedules)는 백그라운드에서 수행된다.
// 따라서 Supabase가 잠겨 있거나 오프라인이어도 조회·추가·수정·삭제·알림·위젯이 정상 동작한다.

import {
  getAllLocalSchedules,
  getLocalScheduleById,
  getLocalSchedules,
  getLocalUpcomingReminders,
  softDeleteLocalSchedule,
  upsertLocalSchedule,
  upsertLocalSchedulesBulk,
  type LocalScheduleRow,
} from "../lib/localDb";
import { syncSchedules } from "../lib/scheduleSync";
import { generateUuidV4 } from "../lib/uuid";
import type { BulkScheduleRow, RecurringScheduleInput, ScheduleInput, ScheduleItem } from "../types";

export async function getSchedules(range?: { from: string; to: string }): Promise<ScheduleItem[]> {
  return getLocalSchedules(range);
}

/** 검색용 — 로컬 SQLite에서 기간 제한 없이 전부 읽는다. */
export async function getAllSchedules(): Promise<ScheduleItem[]> {
  return getAllLocalSchedules();
}

/** 알림 동기화용 — 지금부터 7일 이내의 remind_at만 로컬 SQLite에서 조회한다. */
const REMINDER_WINDOW_DAYS = 7;
export async function getUpcomingReminders(): Promise<Pick<ScheduleItem, "id" | "title" | "remind_at">[]> {
  const now = new Date();
  const horizon = new Date(now.getTime() + REMINDER_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  return getLocalUpcomingReminders(now.toISOString(), horizon.toISOString());
}

export async function createSchedule(input: ScheduleInput) {
  const now = new Date().toISOString();
  const id = generateUuidV4();
  const row: LocalScheduleRow = {
    id,
    date: input.date,
    title: input.title,
    memo: input.memo || null,
    remind_at: input.remindAt ?? null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    sync_status: "pending",
  };
  await upsertLocalSchedule(row);
  void syncSchedules();
  return { id };
}

export async function updateSchedule(id: string, input: ScheduleInput) {
  const now = new Date().toISOString();
  const existing = await getLocalScheduleById(id);
  const row: LocalScheduleRow = {
    id,
    date: input.date,
    title: input.title,
    memo: input.memo || null,
    remind_at: input.remindAt !== undefined ? input.remindAt : (existing?.remind_at ?? null),
    created_at: existing?.created_at ?? now,
    updated_at: now,
    deleted_at: null,
    sync_status: "pending",
  };
  await upsertLocalSchedule(row);
  void syncSchedules();
  return { id };
}

/** 반복 일정 — 계산된 날짜 목록만큼 로컬 SQLite에 한 번에 넣고 동기화를 트리거한다. */
export async function createRecurringSchedules(input: RecurringScheduleInput): Promise<{ created: number }> {
  const now = new Date().toISOString();
  const rows: LocalScheduleRow[] = input.dates.map((d) => ({
    id: generateUuidV4(),
    date: d.date,
    title: input.title,
    memo: input.memo || null,
    remind_at: d.remindAt,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    sync_status: "pending",
  }));

  await upsertLocalSchedulesBulk(rows);
  void syncSchedules();
  return { created: rows.length };
}

/** 같은 일정인지 판단하는 키 — 공백 차이는 무시하고 날짜+제목으로 비교(웹 importLegacyCalendar와 동일). */
function dedupeKey(date: string, title: string): string {
  return `${date}|${title.replace(/\s+/g, " ").trim()}`;
}

/**
 * 제목이 제각각인 일정 여러 개를 한 번에 넣는다(사진에서 읽은 초안 등록용).
 * 같은 (날짜+제목)이 이미 로컬 DB에 있으면 건너뛴다 — 같은 사진을 두 번 올려도 중복이 안 생긴다.
 */
export async function createSchedulesBulk(rows: BulkScheduleRow[]): Promise<{ created: number; skipped: number }> {
  if (rows.length === 0) return { created: 0, skipped: 0 };

  const dates = rows.map((r) => r.date).sort();
  const existingRows = await getLocalSchedules({ from: dates[0], to: dates[dates.length - 1] });
  const existing = new Set(existingRows.map((r) => dedupeKey(r.date, r.title)));

  const now = new Date().toISOString();
  const seen = new Set<string>();
  const inserts: LocalScheduleRow[] = [];
  for (const r of rows) {
    const key = dedupeKey(r.date, r.title);
    if (existing.has(key) || seen.has(key)) continue;
    seen.add(key);
    inserts.push({
      id: generateUuidV4(),
      date: r.date,
      title: r.title,
      memo: r.memo || null,
      remind_at: r.remindAt,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      sync_status: "pending",
    });
  }

  await upsertLocalSchedulesBulk(inserts);
  void syncSchedules();
  return { created: inserts.length, skipped: rows.length - inserts.length };
}

export async function deleteSchedule(id: string) {
  const now = new Date().toISOString();
  await softDeleteLocalSchedule(id, now);
  void syncSchedules();
  return { id };
}
