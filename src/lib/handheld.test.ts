import { describe, expect, it } from 'vitest';
import { isHandheld } from './handheld';

const nav = (userAgent: string, maxTouchPoints = 0) => ({ userAgent, maxTouchPoints });
const pointers = (...kinds: string[]) => (kind: string) => kinds.includes(kind);
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36';

describe('isHandheld', () => {
  it('knows phones and tablets', () => {
    expect(isHandheld(nav('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5), pointers('coarse'))).toBe(true);
    expect(isHandheld(nav('Mozilla/5.0 (Linux; Android 15; SM-X710) Chrome/140.0 Safari/537.36', 5), pointers('coarse'))).toBe(true);
    expect(isHandheld(nav(MAC, 5), pointers('coarse', 'fine'))).toBe(true); // an iPad, even with a trackpad
    expect(isHandheld(nav(WINDOWS, 10), pointers('coarse'))).toBe(true); // a tablet without a mouse
  });

  it('knows computers, also with a touch screen', () => {
    expect(isHandheld(nav(MAC), pointers('fine'))).toBe(false);
    expect(isHandheld(nav(WINDOWS, 10), pointers('coarse', 'fine'))).toBe(false);
    expect(isHandheld(nav(WINDOWS), pointers())).toBe(false);
  });
});
