import { auth } from "./firebase";

const configuredApiOrigin = import.meta.env.VITE_API_BASE_URL?.trim().replace(/\/+$/, "");

export function apiUrl(path: string): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return configuredApiOrigin ? `${configuredApiOrigin}${normalizedPath}` : normalizedPath;
}

export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  const user = auth.currentUser;
  if (user && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${await user.getIdToken()}`);
  }
  return fetch(apiUrl(path), {
    ...init,
    headers,
    credentials: "omit",
  });
}
