import AsyncStorage from "@react-native-async-storage/async-storage";
import { supabase } from "./supabase";

const CACHED_AUTH_KEY = "choi_media_offline_auth_user_v1";

export type CachedAuthUser = {
  userId: string;
  email: string | null;
  cachedAt: string;
};

type SignOutListener = () => void;
const signOutListeners = new Set<SignOutListener>();

export function onExplicitSignOut(listener: SignOutListener): () => void {
  signOutListeners.add(listener);
  return () => signOutListeners.delete(listener);
}

/** 로그인 성공 시 마지막 인증 유저를 로컬에 캐시해 둔다(Supabase 잠김·오프라인 시 진입 허용용). */
export async function saveCachedAuthUser(user: { id: string; email?: string | null }): Promise<void> {
  const payload: CachedAuthUser = {
    userId: user.id,
    email: user.email ?? null,
    cachedAt: new Date().toISOString(),
  };
  await AsyncStorage.setItem(CACHED_AUTH_KEY, JSON.stringify(payload));
}

export async function getCachedAuthUser(): Promise<CachedAuthUser | null> {
  try {
    const raw = await AsyncStorage.getItem(CACHED_AUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedAuthUser>;
    if (typeof parsed.userId !== "string" || !parsed.userId) return null;
    return {
      userId: parsed.userId,
      email: typeof parsed.email === "string" ? parsed.email : null,
      cachedAt: typeof parsed.cachedAt === "string" ? parsed.cachedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export async function clearCachedAuthUser(): Promise<void> {
  await AsyncStorage.removeItem(CACHED_AUTH_KEY);
}

/**
 * 사용자가 직접 "로그아웃"을 눌렀을 때만 호출한다.
 * 로컬 인증 캐시를 먼저 지워 LoginScreen으로 즉시 전환하고, Supabase 세션 종료는 실패해도 무시한다.
 */
export async function signOutExplicitly(): Promise<void> {
  await clearCachedAuthUser();
  for (const listener of signOutListeners) listener();
  await supabase.auth.signOut().catch(() => {});
}
