import http from 'node:http';
import { clientAddress } from './http.js';

// The game lives in a folder of this site (GAME_ORIGIN, such as https://draconi.ee/mistyvale) but runs as a program
// of its own. Everything under the folder is handed over to it. The game itself sends whoever has not come through
// the sign-in here to /connect/misty-vale (server/gameLogin.js), so nothing of it opens without one.

// These belong to one connection and are not passed on.
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const PATIENCE_MS = 30_000;

/** Where the game's program answers (GAME_UPSTREAM), or null when it is not in a folder of this site. */
export function gameProxy(origin, env = process.env) {
  const raw = env.GAME_UPSTREAM?.trim().replace(/\/$/, '');
  if (!raw) return null;
  const upstream = URL.canParse(raw) ? new URL(raw) : null;
  const address = origin ? new URL(origin) : null;
  if (upstream?.protocol !== 'http:' || upstream.origin !== raw || !upstream.port) {
    throw new Error('GAME_UPSTREAM must be an http address with a port, such as http://127.0.0.1:8147');
  }
  if (!address || address.pathname === '/') throw new Error('GAME_UPSTREAM needs GAME_ORIGIN to be a folder of this site, such as https://example.com/mistyvale');
  return { hostname: upstream.hostname, port: Number(upstream.port), folder: address.pathname, host: address.host };
}

function without(headers, names) {
  const listed = String(headers.connection || '').toLowerCase().split(',').map((name) => name.trim());
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !names.includes(name) && !listed.includes(name)));
}

/** True when the request was the game's and has been taken care of. */
export function serveGame(request, response, proxy) {
  const path = request.url.split('?')[0];
  if (!proxy || (path !== proxy.folder && !path.startsWith(`${proxy.folder}/`))) return false;
  const onward = http.request({
    hostname: proxy.hostname,
    port: proxy.port,
    method: request.method,
    path: request.url,
    headers: {
      ...without(request.headers, [...HOP_BY_HOP, 'authorization', 'x-forwarded-host']),
      host: proxy.host,
      'x-forwarded-for': clientAddress(request),
    },
  }, (answer) => {
    clearTimeout(patience);
    response.writeHead(answer.statusCode, without(answer.headers, HOP_BY_HOP));
    answer.on('error', () => response.destroy()).pipe(response);
  });
  // Only for the first word: a large file may then take as long as it takes.
  const patience = setTimeout(() => onward.destroy(new Error('no answer')), PATIENCE_MS);
  onward.on('error', (error) => {
    clearTimeout(patience);
    if (response.headersSent || response.destroyed) {
      response.destroy();
      return;
    }
    console.error('The game does not answer:', error.message);
    response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'retry-after': '30' });
    response.end('Misty Vale is not available at the moment. Try again shortly.');
  });
  response.on('close', () => onward.destroy());
  request.on('error', () => onward.destroy()).pipe(onward);
  return true;
}
