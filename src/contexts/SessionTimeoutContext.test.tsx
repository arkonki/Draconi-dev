// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GAME_LOCK, isGameOpen } from '../lib/gameOpen';
import { SessionTimeoutProvider } from './SessionTimeoutContext';
import { useSessionTimeout } from './useSessionTimeout';

const signOut = vi.fn(async () => {});
vi.mock('./useAuth', () => ({ useAuth: () => ({ signOut }) }));

const MINUTE = 60_000;
let held: { name: string }[] = [];

function Warning() {
  return <p>{useSessionTimeout().showWarning ? 'warned' : 'calm'}</p>;
}

function open() {
  render(<MemoryRouter><SessionTimeoutProvider><Warning /></SessionTimeoutProvider></MemoryRouter>);
}

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('signing out after half an hour of nothing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    held = [];
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: { query: async () => ({ held }) } }));
    signOut.mockClear();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('warns and signs out when nobody is here', async () => {
    open();
    await pass(29.6 * MINUTE);
    expect(screen.getByText('warned')).toBeTruthy();
    expect(signOut).not.toHaveBeenCalled();
    await pass(MINUTE);
    expect(signOut).toHaveBeenCalled();
  });

  it('stays signed in while Misty Vale is open, and starts counting anew when it is closed', async () => {
    held = [{ name: GAME_LOCK }];
    open();
    await pass(180 * MINUTE);
    expect(signOut).not.toHaveBeenCalled();
    expect(screen.getByText('calm')).toBeTruthy();
    held = [];
    await pass(61 * MINUTE);
    expect(signOut).toHaveBeenCalled();
  });

  it('knows the game only by its own lock, and a browser without locks as one without a game', async () => {
    expect(await isGameOpen({ query: async () => ({ held: [{ name: 'other' }] }) })).toBe(false);
    expect(await isGameOpen({ query: async () => ({ held: [{ name: GAME_LOCK }] }) })).toBe(true);
    expect(await isGameOpen({ query: async () => { throw new Error('no'); } })).toBe(false);
    vi.stubGlobal('navigator', {});
    expect(await isGameOpen()).toBe(false);
  });
});
