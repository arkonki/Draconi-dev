import { checkGamePass, createGameCode, gameCharacters, gameStatus, redeemGameCode, setGameAccess } from '../gameLogin.js';
import { readJson, sendJson } from '../http.js';
import { signedIn } from './router.js';

const SMALL = 4_096;

// Signing in to Misty Vale with a Draconi account.
export const gameRoutes = [
  ['GET', '/api/game/status', signedIn((user) => gameStatus(user))],
  ['GET', '/api/game/characters', signedIn((user) => gameCharacters(user))],
  ['POST', '/api/game/code', signedIn(async (user, { request }) => createGameCode(request, user, await readJson(request, SMALL)))],
  // Called by the game's own server, which has no session here: the one-time code is the proof.
  ['POST', '/api/game/identity', async ({ request, response }) => {
    sendJson(response, 200, await redeemGameCode(request, await readJson(request, SMALL)));
  }],
  ['POST', '/api/game/access', async ({ request, response }) => {
    sendJson(response, 200, await checkGamePass(request, await readJson(request, SMALL)));
  }],
  ['PUT', /^\/api\/admin\/users\/([^/]+)\/game-access$/, signedIn(async (user, { request, params }) => setGameAccess(user, params[0], await readJson(request, SMALL)))],
];
