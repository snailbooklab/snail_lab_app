import { QueryClient, QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, AppState, StatusBar, StyleSheet, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  configureIngest,
  flushQueued,
  isOnboardingDismissed,
  isPermissionGranted,
  isSupported as isListenerSupported,
} from "./src/lib/notificationListener";
import { initNotifications, registerPushToken } from "./src/lib/notifications";
import { getCachedAuthUser, onExplicitSignOut, saveCachedAuthUser } from "./src/lib/offlineAuth";
import { resyncDevice } from "./src/lib/resync";
import { syncSchedules } from "./src/lib/scheduleSync";
import { supabase } from "./src/lib/supabase";
import CalendarScreen from "./src/screens/CalendarScreen";
import LoginScreen from "./src/screens/LoginScreen";
import NotificationAccessScreen from "./src/screens/NotificationAccessScreen";
import NotificationsScreen from "./src/screens/NotificationsScreen";

const queryClient = new QueryClient();

export default function App() {
  // undefined = 확인 중, true = 로그인됨(또는 오프라인 캐시 세션), false = 로그인 화면
  const [signedIn, setSignedIn] = useState<boolean | undefined>(undefined);

  useEffect(() => {
    let active = true;

    (async () => {
      const cached = await getCachedAuthUser();
      try {
        const { data } = await supabase.auth.getSession();
        if (!active) return;
        if (data.session?.user) {
          await saveCachedAuthUser(data.session.user);
          setSignedIn(true);
        } else {
          // Supabase가 잠겼거나 토큰 갱신에 실패해 session이 null이어도,
          // 마지막 로그인 캐시가 있으면 오프라인/로컬 모드로 진입을 허용한다.
          setSignedIn(Boolean(cached));
        }
      } catch {
        if (!active) return;
        setSignedIn(Boolean(cached));
      }
    })();

    const { data: sub } = supabase.auth.onAuthStateChange((_event, newSession) => {
      if (newSession?.user) {
        void saveCachedAuthUser(newSession.user);
        setSignedIn(true);
      } else {
        // 토큰 자동 갱신 실패로 SIGNED_OUT 이벤트가 발생해도, 사용자가 직접 로그아웃하지
        // 않았다면(로컬 캐시가 남아 있다면) 로그인 화면으로 튕기지 않는다.
        void getCachedAuthUser().then((cached) => {
          if (active) setSignedIn(Boolean(cached));
        });
      }
    });

    const unsubExplicitSignOut = onExplicitSignOut(() => {
      if (active) setSignedIn(false);
    });

    return () => {
      active = false;
      sub.subscription.unsubscribe();
      unsubExplicitSignOut();
    };
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider>
          <View style={styles.safe}>
            <StatusBar barStyle="dark-content" />
            {signedIn === undefined ? (
              <View style={styles.center}>
                <ActivityIndicator size="large" />
              </View>
            ) : signedIn ? (
              <SignedInApp />
            ) : (
              <LoginScreen />
            )}
          </View>
        </SafeAreaProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}

/** 로그인 상태(또는 오프라인 로컬 모드)일 때 마운트 — 로컬 DB 동기화, 알림/위젯 재동기화, Realtime 구독을 관리한다. */
function SignedInApp() {
  const qc = useQueryClient();
  const resyncTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // undefined = 아직 판단 전(깜빡임 방지), true = 권한 안내 화면을 띄운다.
  const [showAccessGuide, setShowAccessGuide] = useState<boolean | undefined>(undefined);
  const [showInbox, setShowInbox] = useState(false);

  // 알림 감지는 시스템 설정(알림 접근)이 켜져 있어야만 동작하는데 앱이 대신 켜줄 수 없다.
  // 아직 안 켰고 "다시 보지 않기"도 안 눌렀다면 안내 화면을 먼저 보여준다.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!isListenerSupported) {
        if (!cancelled) setShowAccessGuide(false);
        return;
      }
      await configureIngest();
      const needed = !isPermissionGranted() && !(await isOnboardingDismissed());
      if (!cancelled) setShowAccessGuide(needed);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function syncAndRefresh() {
      await syncSchedules().catch(() => {});
      if (cancelled) return;
      qc.invalidateQueries({ queryKey: ["schedules"] });
      await resyncDevice();
    }

    function scheduleResync(delayMs: number) {
      if (resyncTimer.current) clearTimeout(resyncTimer.current);
      resyncTimer.current = setTimeout(() => {
        void syncAndRefresh();
      }, delayMs);
    }

    (async () => {
      await initNotifications();
      if (cancelled) return;
      await syncAndRefresh();
      void registerPushToken();
    })();

    const appStateSub = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      scheduleResync(0);
      qc.invalidateQueries({ queryKey: ["notifications"] });
      // 오프라인 동안 기기에 쌓인 알림을 마저 보낸다.
      void flushQueued();
    });

    const channel = supabase
      .channel("schedules-changes")
      .on("postgres_changes", { event: "*", schema: "public", table: "schedules" }, () => scheduleResync(500))
      .subscribe((status, err) => {
        if (__DEV__) console.log("[realtime] schedules-changes:", status, err ?? "");
      });

    // 알림함(notification_events)도 schedules와 똑같이 Realtime으로 받는다. 서버가 분류를
    // 끝내면 pending → classified UPDATE가 오므로 event는 "*"로 둔다(INSERT만 받으면 목록에
    // "분류 중…"으로 멈춰 있다). 여기서는 캐시만 무효화하고, 실제 조회는 알림함 화면이 한다.
    let inboxTimer: ReturnType<typeof setTimeout> | null = null;
    const inboxChannel = supabase
      .channel("notification-events-changes")
      .on("postgres_changes", { event: "*", schema: "public", table: "notification_events" }, () => {
        if (inboxTimer) clearTimeout(inboxTimer);
        inboxTimer = setTimeout(() => qc.invalidateQueries({ queryKey: ["notifications"] }), 300);
      })
      .subscribe((status, err) => {
        if (__DEV__) console.log("[realtime] notification-events-changes:", status, err ?? "");
      });

    return () => {
      cancelled = true;
      appStateSub.remove();
      supabase.removeChannel(channel);
      supabase.removeChannel(inboxChannel);
      if (inboxTimer) clearTimeout(inboxTimer);
      if (resyncTimer.current) clearTimeout(resyncTimer.current);
    };
  }, [qc]);

  if (showAccessGuide === undefined) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" />
      </View>
    );
  }

  if (showAccessGuide) {
    return <NotificationAccessScreen onDone={() => setShowAccessGuide(false)} />;
  }

  if (showInbox) {
    return <NotificationsScreen onBack={() => setShowInbox(false)} />;
  }

  return (
    <CalendarScreen
      onOpenInbox={() => setShowInbox(true)}
      onOpenNotificationAccess={
        isListenerSupported ? () => setShowAccessGuide(true) : undefined
      }
    />
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: "#fdf8f0" },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
});
