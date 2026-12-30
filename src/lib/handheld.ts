/**
 * Whether this is a phone or a tablet. Misty Vale needs a keyboard and a mouse, so it is offered on computers only.
 * An iPad calls itself a Mac, but no Mac has a touch screen. A laptop with a touch screen also has a fine pointer
 * and counts as a computer. The game's own page makes the same check (server/client/cloud.js in the game).
 */
export function isHandheld(nav: Pick<Navigator, 'userAgent' | 'maxTouchPoints'> = navigator, matches = pointerMatches): boolean {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent)
    || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1)
    || (matches('coarse') && !matches('fine'));
}

function pointerMatches(kind: 'coarse' | 'fine'): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(`(any-pointer: ${kind})`).matches;
}
