import { describe, expect, it } from 'vitest';
import { mergeChange, rebaseUpdates } from './mergeChanges';

const rope = { id: 'rope', name: 'Rope', quantity: 1 };
const torch = { id: 'torch', name: 'Torch', quantity: 3 };
const sword = { id: 'sword', name: 'Broadsword', quantity: 1 };

describe('mergeChange', () => {
  it('keeps whichever side changed when only one did', () => {
    expect(mergeChange(5, 7, 5)).toEqual({ ok: true, value: 7 });
    expect(mergeChange(5, 5, 9)).toEqual({ ok: true, value: 9 });
    expect(mergeChange(5, 8, 8)).toEqual({ ok: true, value: 8 });
  });

  it('refuses two different changes to the same value', () => {
    expect(mergeChange(5, 7, 9)).toEqual({ ok: false });
    expect(mergeChange('a', 'b', 'c')).toEqual({ ok: false });
  });

  it('combines changes to different keys of an object', () => {
    const base = { inventory: [rope], money: { gold: 1, silver: 0, copper: 0 } };
    const mine = { ...base, money: { gold: 1, silver: 0, copper: 4 } };
    const theirs = { ...base, inventory: [rope, torch] };
    expect(mergeChange(base, mine, theirs)).toEqual({
      ok: true,
      value: { inventory: [rope, torch], money: { gold: 1, silver: 0, copper: 4 } },
    });
  });

  it('combines coins changed in different denominations, but not the same one', () => {
    const base = { gold: 2, silver: 5, copper: 0 };
    expect(mergeChange(base, { ...base, silver: 3 }, { ...base, gold: 7 })).toEqual({ ok: true, value: { gold: 7, silver: 3, copper: 0 } });
    expect(mergeChange(base, { ...base, gold: 1 }, { ...base, gold: 7 })).toEqual({ ok: false });
  });

  it('keeps an item one person added while another dropped a different one', () => {
    const mine = [torch, sword]; // I picked up a sword
    const theirs = [rope]; // they took my torch
    expect(mergeChange([rope, torch], mine, theirs)).toEqual({ ok: true, value: [sword] });
  });

  it('keeps both people\'s new items, the server\'s order first', () => {
    expect(mergeChange([rope], [rope, sword], [torch, rope])).toEqual({ ok: true, value: [torch, rope, sword] });
  });

  it('combines changes to different fields of the same item', () => {
    const base = [{ ...torch, notes: '' }];
    const mine = [{ ...torch, notes: 'Soaked' }];
    const theirs = [{ ...torch, quantity: 2, notes: '' }];
    expect(mergeChange(base, mine, theirs)).toEqual({ ok: true, value: [{ ...torch, quantity: 2, notes: 'Soaked' }] });
  });

  it('refuses when both changed how many of the same item there are', () => {
    expect(mergeChange([torch], [{ ...torch, quantity: 2 }], [{ ...torch, quantity: 5 }])).toEqual({ ok: false });
  });

  it('refuses when one person removed an item the other changed', () => {
    expect(mergeChange([torch], [], [{ ...torch, quantity: 2 }])).toEqual({ ok: false });
  });

  it('does not merge lists without ids item by item', () => {
    expect(mergeChange(['a'], ['a', 'b'], ['a', 'c'])).toEqual({ ok: false });
    expect(mergeChange([{ name: 'x' }], [{ name: 'y' }], [{ name: 'z' }])).toEqual({ ok: false });
  });
});

describe('rebaseUpdates', () => {
  it('rebuilds a save on top of a newer character when the changes do not overlap', () => {
    const base = { current_hp: 10, equipment: { inventory: [rope], money: { gold: 0, silver: 0, copper: 0 } } };
    const fresh = { current_hp: 6, equipment: { inventory: [rope, torch], money: { gold: 0, silver: 0, copper: 0 } } };
    const updates = { equipment: { inventory: [rope], money: { gold: 0, silver: 2, copper: 0 } } };
    expect(rebaseUpdates(base, updates, fresh)).toEqual({
      equipment: { inventory: [rope, torch], money: { gold: 0, silver: 2, copper: 0 } },
    });
  });

  it('gives up when someone else changed the same part', () => {
    const base = { notes: 'old' };
    expect(rebaseUpdates(base, { notes: 'mine' }, { notes: 'theirs' })).toBeNull();
  });
});
