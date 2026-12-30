import { authenticatedApiFetch } from '../supabase';

export interface GameStatus {
  /** Whether this site is connected to the game at all. */
  enabled: boolean;
  /** Whether an administrator has given this person access. */
  allowed: boolean;
  /** Whether they have agreed that the game may see their username. */
  consented: boolean;
  origin: string | null;
}

async function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await authenticatedApiFetch(path, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({})) as T & { error?: { message?: string } };
  if (!response.ok) throw new Error(payload.error?.message || response.statusText || 'Request failed');
  return payload;
}

export const fetchGameStatus = () => send<GameStatus>('GET', '/game/status');

/** Answers with the game's address, which carries a one-time code. */
export const createGameCode = (input: { state: string; challenge: string; consent: boolean }) =>
  send<{ redirect: string }>('POST', '/game/code', input);

export const setGameAccess = (userId: string, allowed: boolean) =>
  send<{ allowed: boolean }>('PUT', `/admin/users/${userId}/game-access`, { allowed });

/** Where playing begins: the game starts the sign-in itself and sends the browser back here for a moment. */
export const playAddress = (origin: string) => `${origin}/draconi`;
