// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createGameCode, gameOrigin, gameStatus, redeemGameCode, setGameAccess } from './gameLogin.js';

const request = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
const origin = 'https://game.example.com';
const challenge = 'a'.repeat(43);

describe('gameOrigin', () => {
  it('is off when empty', () => {
    expect(gameOrigin({})).toBeNull();
    expect(gameOrigin({ GAME_ORIGIN: '  ' })).toBeNull();
  });

  it('takes an https origin, and http only on this computer', () => {
    expect(gameOrigin({ GAME_ORIGIN: 'https://game.example.com/' })).toBe(origin);
    expect(gameOrigin({ GAME_ORIGIN: 'http://127.0.0.1:8147' })).toBe('http://127.0.0.1:8147');
    expect(gameOrigin({ GAME_ORIGIN: 'http://localhost:8147' })).toBe('http://localhost:8147');
  });

  it('stops the start on anything else', () => {
    for (const value of ['http://game.example.com', 'https://game.example.com/play', 'https://a:b@game.example.com', 'game', 'javascript:alert(1)']) {
      expect(() => gameOrigin({ GAME_ORIGIN: value })).toThrow(/GAME_ORIGIN/);
    }
  });
});

describe('the door', () => {
  it('stays shut when the game is not connected', async () => {
    await expect(gameStatus({ id: 'x' }, null)).resolves.toEqual({ enabled: false, allowed: false, consented: false, origin: null });
    await expect(createGameCode({ id: 'x' }, {}, null)).rejects.toMatchObject({ code: 'GAME_OFF' });
    await expect(redeemGameCode(request, {}, null)).rejects.toMatchObject({ code: 'GAME_OFF' });
  });

  it('refuses an incomplete link before it asks the database', async () => {
    for (const body of [{}, { state: 'short', challenge }, { state: 's'.repeat(43) }, { state: 's'.repeat(43), challenge: `${challenge}=` }]) {
      await expect(createGameCode({ id: 'x' }, body, origin)).rejects.toMatchObject({ code: 'INVALID_GAME_LINK' });
    }
  });

  it('refuses a malformed code before it asks the database', async () => {
    for (const body of [{}, { code: 'x', verifier: challenge }, { code: challenge }, { code: { a: 1 }, verifier: challenge }]) {
      await expect(redeemGameCode(request, body, origin)).rejects.toMatchObject({ code: 'INVALID_CODE' });
    }
  });

  it('lets only an administrator give access', async () => {
    await expect(setGameAccess({ role: 'player' }, 'x', { allowed: true }, origin)).rejects.toMatchObject({ status: 403 });
    await expect(setGameAccess({ role: 'admin' }, 'x', { allowed: 'yes' }, origin)).rejects.toMatchObject({ code: 'INVALID_ACCESS' });
  });
});
