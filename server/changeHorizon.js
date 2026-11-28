// Change-event ids are handed out when a row is written, not when its transaction commits, so a
// lower id can become visible after a higher one. A reader that moved its cursor to the highest id
// it could see would then skip the late event for good.
//
// The horizon is the highest id below which nothing can still appear. Each call that finds new ids
// notes the last id handed out and then takes a fresh transaction id: every id up to that point
// belongs to a transaction whose id is lower, because a transaction has its id before it writes.
// Once no transaction older than the fresh one is still running, those ids are settled and the
// horizon moves up to them.
//
// The fresh id must be a newly assigned one. A snapshot's xmax is only one past the newest
// *finished* transaction: a transaction that took its id earlier and is still waiting for a lock
// can be at or above it, and is not counted as running.
export function createChangeEventHorizon({ readLastAllocatedId, assignTransactionId, readOldestRunning, maxCheckpoints = 256 }) {
  const checkpoints = [];
  let safeId = null;
  let inFlight = null;

  const advance = async () => {
    // The order matters: the last id first, then the fresh transaction id, then the oldest running.
    const allocatedId = await readLastAllocatedId();
    const newest = checkpoints.at(-1)?.id ?? safeId ?? -1;
    if (allocatedId > newest && checkpoints.length < maxCheckpoints) {
      checkpoints.push({ id: allocatedId, before: await assignTransactionId() });
    }
    if (checkpoints.length > 0) {
      const oldestRunning = await readOldestRunning();
      while (checkpoints.length > 0 && checkpoints[0].before <= oldestRunning) {
        safeId = Math.max(safeId ?? 0, checkpoints.shift().id);
      }
    }
    return { safeId, pending: checkpoints.length > 0 };
  };

  /** `safeId` is null until the first checkpoint settles; `pending` means newer ids are still waiting. */
  return () => {
    if (!inFlight) {
      inFlight = advance().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };
}
