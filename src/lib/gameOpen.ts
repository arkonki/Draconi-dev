/** Held by every open page of Misty Vale (server/client/cloud.js in the game), and let go by the browser when it closes. */
export const GAME_LOCK = 'misty-vale.open';

/**
 * Whether Misty Vale is open in this browser. The game lives in a folder of this address, so its lock can be seen here.
 * A lock says so even after the computer has slept, when any note of the time would look old.
 */
export async function isGameOpen(locks: Pick<LockManager, 'query'> | undefined = navigator.locks): Promise<boolean> {
  try {
    const { held = [] } = (await locks?.query()) ?? {};
    return held.some((lock) => lock.name === GAME_LOCK);
  } catch {
    return false;
  }
}
