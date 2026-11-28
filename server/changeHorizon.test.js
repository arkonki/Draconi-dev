// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createChangeEventHorizon } from './changeHorizon.js';

// A tiny stand-in for PostgreSQL: transaction ids are handed out in order, and the oldest running
// one is the lowest id that has not finished (or the next id when nothing runs).
function harness() {
  const database = { lastId: 0, nextXid: 100n, running: new Set() };
  const begin = () => {
    const xid = database.nextXid;
    database.nextXid += 1n;
    database.running.add(xid);
    return xid;
  };
  const finish = (xid) => database.running.delete(xid);
  const horizon = createChangeEventHorizon({
    readLastAllocatedId: async () => database.lastId,
    assignTransactionId: async () => {
      const xid = begin();
      finish(xid);
      return xid;
    },
    readOldestRunning: async () => [...database.running].reduce((low, xid) => (xid < low ? xid : low), database.nextXid),
  });
  return { database, begin, finish, horizon };
}

describe('change-event horizon', () => {
  it('follows the last id while no transaction is open', async () => {
    const { database, horizon } = harness();
    database.lastId = 7;
    await expect(horizon()).resolves.toEqual({ safeId: 7, pending: false });
    database.lastId = 9;
    await expect(horizon()).resolves.toEqual({ safeId: 9, pending: false });
  });

  it('holds back ids handed out while an older transaction is still open', async () => {
    const { database, begin, finish, horizon } = harness();
    database.lastId = 10;
    await horizon();

    const slow = begin();
    database.lastId = 11; // the slow transaction's event
    const fast = begin();
    database.lastId = 12; // a later event that commits first
    finish(fast);
    await expect(horizon()).resolves.toEqual({ safeId: 10, pending: true });
    await expect(horizon()).resolves.toEqual({ safeId: 10, pending: true });

    finish(slow);
    await expect(horizon()).resolves.toEqual({ safeId: 12, pending: false });
  });

  it('waits for a transaction that took its id before newer ones finished', async () => {
    // The case a snapshot's xmax misses: the waiting transaction is newer than every finished one.
    const { database, begin, finish, horizon } = harness();
    database.lastId = 20;
    await horizon();

    const finishedFirst = begin();
    const waitingForLock = begin();
    finish(finishedFirst);
    database.lastId = 21; // written by waitingForLock once it got its lock
    await expect(horizon()).resolves.toEqual({ safeId: 20, pending: true });

    finish(waitingForLock);
    await expect(horizon()).resolves.toEqual({ safeId: 21, pending: false });
  });

  it('releases earlier ids while later ones still wait', async () => {
    const { database, begin, finish, horizon } = harness();
    const first = begin();
    database.lastId = 5;
    await expect(horizon()).resolves.toEqual({ safeId: null, pending: true });
    const second = begin();
    finish(first);
    database.lastId = 8;
    await expect(horizon()).resolves.toEqual({ safeId: 5, pending: true });
    finish(second);
    await expect(horizon()).resolves.toEqual({ safeId: 8, pending: false });
  });

  it('takes no transaction id when nothing new was written', async () => {
    let assigned = 0;
    const horizon = createChangeEventHorizon({
      readLastAllocatedId: async () => 3,
      assignTransactionId: async () => { assigned += 1; return BigInt(assigned); },
      readOldestRunning: async () => 1_000n,
    });
    await horizon();
    await horizon();
    await horizon();
    expect(assigned).toBe(1);
  });

  it('shares one database round trip between concurrent callers', async () => {
    let reads = 0;
    const horizon = createChangeEventHorizon({
      readLastAllocatedId: async () => { reads += 1; return 3; },
      assignTransactionId: async () => 1n,
      readOldestRunning: async () => 2n,
    });
    const results = await Promise.all([horizon(), horizon(), horizon()]);
    expect(reads).toBe(1);
    expect(results.every((result) => result.safeId === 3)).toBe(true);
  });
});
