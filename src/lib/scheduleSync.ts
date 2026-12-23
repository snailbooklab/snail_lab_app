import {
  applyRemoteSchedulesLww,
  getLastSyncedAt,
  getPendingSchedules,
  markSchedulesSynced,
  setLastSyncedAt,
  type RemoteScheduleRow,
} from "./localDb";
import { supabase } from "./supabase";

export type SyncResult = {
  ok: boolean;
  pushed: number;
  pulled: number;
  error?: string;
};

let inFlightSync: Promise<SyncResult> | null = null;

/**
 * 로컬 SQLite ↔ Supabase 양방향 증분 동기화.
 * - 1단계(Push): 로컬에 pending 상태로 쌓인 추가·수정·소프트삭제 행을 Supabase에 upsert
 * - 2단계(Pull): 마지막 동기화 시각 이후(updated_at >= lastSyncedAt) 원격 변경분을 받아 LWW 병합
 * - Supabase가 잠겨 있거나 오프라인이면 에러를 던지지 않고 조용히 실패 결과를 반환한다.
 */
export function syncSchedules(): Promise<SyncResult> {
  if (!inFlightSync) {
    inFlightSync = runSync().finally(() => {
      inFlightSync = null;
    });
  }
  return inFlightSync;
}

async function runSync(): Promise<SyncResult> {
  try {
    const pushed = await pushPendingSchedules();
    const pulled = await pullRemoteSchedules();
    return { ok: true, pushed, pulled };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (__DEV__) console.warn("[scheduleSync] offline or failed:", message);
    return { ok: false, pushed: 0, pulled: 0, error: message };
  }
}

async function pushPendingSchedules(): Promise<number> {
  const pending = await getPendingSchedules();
  if (pending.length === 0) return 0;

  const CHUNK = 200;
  let pushed = 0;

  for (let i = 0; i < pending.length; i += CHUNK) {
    const slice = pending.slice(i, i + CHUNK);
    const payload = slice.map((row) => ({
      id: row.id,
      date: row.date,
      title: row.title,
      memo: row.memo,
      remind_at: row.remind_at,
      remind_sent: false,
      created_at: row.created_at,
      updated_at: row.updated_at,
      deleted_at: row.deleted_at,
    }));

    const { error } = await supabase.from("schedules").upsert(payload, { onConflict: "id" });
    if (error) throw new Error(error.message);

    await markSchedulesSynced(slice.map((r) => r.id));
    pushed += slice.length;
  }

  return pushed;
}

async function pullRemoteSchedules(): Promise<number> {
  const lastSyncedAt = await getLastSyncedAt();
  const PAGE = 1000;
  const collected: RemoteScheduleRow[] = [];

  for (let offset = 0; ; offset += PAGE) {
    let query = supabase
      .from("schedules")
      .select("id, date, title, memo, remind_at, created_at, updated_at, deleted_at")
      .order("updated_at", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, offset + PAGE - 1);

    if (lastSyncedAt) {
      // 동일 밀리초 갱신 누락을 막기 위해 >= 사용 (LWW 병합이 멱등하므로 중복 수신은 안전).
      query = query.gte("updated_at", lastSyncedAt);
    } else {
      // 최초 동기화 때는 이미 삭제된 과거 행까지 받을 필요 없음.
      query = query.is("deleted_at", null);
    }

    const { data, error } = await query;
    if (error) throw new Error(error.message);

    const chunk = (data ?? []) as RemoteScheduleRow[];
    collected.push(...chunk);
    if (chunk.length < PAGE) break;
  }

  const applied = await applyRemoteSchedulesLww(collected);

  // 마지막으로 확인한 원격 updated_at(없으면 현재 시각)을 워터마크로 저장한다.
  let maxUpdatedAt = lastSyncedAt;
  for (const row of collected) {
    if (!maxUpdatedAt || row.updated_at > maxUpdatedAt) {
      maxUpdatedAt = row.updated_at;
    }
  }
  await setLastSyncedAt(maxUpdatedAt ?? new Date().toISOString());

  return applied;
}
