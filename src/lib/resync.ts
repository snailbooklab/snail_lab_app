// 서버의 schedules가 바뀌었을 때(또는 바뀌었을 수 있을 때) 로컬 SQLite를 먼저 동기화한 뒤
// 기기 쪽 파생 상태(로컬 알림 + 홈/잠금화면 위젯)를 전부 맞춘다.
// Supabase가 잠겨 있거나 오프라인이면 syncSchedules가 조용히 실패를 삼키므로,
// syncNotifications와 syncWidget은 로컬 SQLite 기준으로 정상 동작한다.

import { syncNotifications } from "./notifications";
import { syncSchedules } from "./scheduleSync";
import { syncWidget } from "./widget";

export async function resyncDevice(): Promise<void> {
  await syncSchedules().catch(() => {});

  // 하나가 실패해도(권한 없음, 네트워크 오류 등) 나머지는 그대로 진행돼야 한다.
  const results = await Promise.allSettled([syncNotifications(), syncWidget()]);
  if (__DEV__) {
    results.forEach((r) => {
      if (r.status === "rejected") console.warn("[resync]", r.reason);
    });
  }
}
