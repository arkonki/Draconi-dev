// @vitest-environment node
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gameProxy, serveGame } from './gameProxy.js';

const origin = 'https://example.com/mistyvale';

describe('gameProxy', () => {
  it('is off when empty', () => {
    expect(gameProxy(origin, {})).toBeNull();
    expect(gameProxy(null, { GAME_UPSTREAM: ' ' })).toBeNull();
  });

  it('stops the start on an address or a folder that cannot be right', () => {
    for (const value of ['127.0.0.1:8147', 'https://127.0.0.1:8147', 'http://127.0.0.1', 'http://127.0.0.1:8147/x', 'http://a:b@127.0.0.1:8147']) {
      expect(() => gameProxy(origin, { GAME_UPSTREAM: value })).toThrow(/GAME_UPSTREAM/);
    }
    for (const value of [null, 'https://game.example.com']) {
      expect(() => gameProxy(value, { GAME_UPSTREAM: 'http://127.0.0.1:8147' })).toThrow(/GAME_ORIGIN/);
    }
  });
});

describe('serveGame', () => {
  const seen = [];
  let game;
  let site;
  let base;
  const listen = (server) => new Promise((done) => server.listen(0, '127.0.0.1', () => done(server.address().port)));

  beforeAll(async () => {
    game = http.createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      seen.push({ method: request.method, url: request.url, headers: request.headers, body: Buffer.concat(chunks).toString() });
      if (request.url.endsWith('/broken')) return request.socket.destroy();
      response.writeHead(303, { location: '/mistyvale/draconi', 'set-cookie': ['a=1', 'b=2'], connection: 'x-own', 'x-own': 'y' });
      return response.end('x'.repeat(300_000));
    });
    const proxy = gameProxy(origin, { GAME_UPSTREAM: `http://127.0.0.1:${await listen(game)}` });
    site = http.createServer((request, response) => {
      if (!serveGame(request, response, proxy)) response.end('draconi');
    });
    base = `http://127.0.0.1:${await listen(site)}`;
  });
  afterAll(() => {
    game.close();
    site.close();
  });

  it('hands over the folder and nothing else', async () => {
    for (const path of ['/', '/mistyvalley', '/api/mistyvale', '/MistyVale', '/x?/mistyvale/']) {
      expect(await (await fetch(base + path)).text()).toBe('draconi');
    }
    expect(seen).toHaveLength(0);
    for (const path of ['/mistyvale', '/mistyvale/', '/mistyvale/a?b=1']) await fetch(base + path, { redirect: 'manual' });
    expect(seen.map((one) => one.url)).toEqual(['/mistyvale', '/mistyvale/', '/mistyvale/a?b=1']);
  });

  it('passes the question and the answer on whole, but not the sign-in of this app', async () => {
    seen.length = 0;
    const answer = await fetch(`${base}/mistyvale/api/save`, {
      method: 'PUT', body: '{"a":1}', redirect: 'manual',
      headers: { cookie: 'vale_session=1', authorization: 'Bearer secret', 'x-forwarded-host': 'else.example' },
    });
    expect(answer.status).toBe(303);
    expect(answer.headers.get('location')).toBe('/mistyvale/draconi');
    expect(answer.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(answer.headers.get('x-own')).toBeNull();
    expect((await answer.text()).length).toBe(300_000);
    const [{ method, body, headers }] = seen;
    expect([method, body, headers.host, headers.cookie]).toEqual(['PUT', '{"a":1}', 'example.com', 'vale_session=1']);
    expect(headers['x-forwarded-for']).toBe('127.0.0.1');
    expect(headers.authorization).toBeUndefined();
    expect(headers['x-forwarded-host']).toBeUndefined();
  });

  it('says so when the game does not answer', async () => {
    const answer = await fetch(`${base}/mistyvale/broken`);
    expect(answer.status).toBe(503);
    expect(await answer.text()).toMatch(/not available/);
    expect(await (await fetch(base)).text()).toBe('draconi');
  });
});
