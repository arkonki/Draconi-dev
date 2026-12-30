// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { characterForGame } from './gameCharacter.js';

const row = {
  id: 'c1', name: ' Thora  Rebane ', kin: 'Dwarf', profession: 'Knight', age: 'Old', school_name: null,
  attributes: { STR: 15, CON: 14, AGL: 9, INT: 12, WIL: '13', CHA: 10 }, max_hp: 18, max_wp: 13,
  skill_levels: { Swords: 14, Evade: 8, Broken: 'x', TooMuch: 40 }, trained_skills: ['Swords', 'Swords'],
  heroic_ability: ['Unforgiving', 'Guardian', 'Robust', 'Robust'], spells: null, prepared_spells: [],
  equipment: {
    inventory: [{ name: 'Torch', quantity: 2 }, { name: 'Torch', quantity: 1 }, { name: 'My old friend', originalName: 'Dagger', quantity: 1 }, { name: 'Dust', quantity: 0 }],
    equipped: { armor: 'Chainmail', weapons: [{ name: 'Broadsword' }, { name: 'Shield (small)' }], containers: [{ name: 'Backpack', quantity: 1 }], animals: [{ name: 'Donkey', quantity: 1 }] },
    money: { gold: 1, silver: 5, copper: -4 },
  },
  weak_spot: 'Never forgets an insult.', memento: 'A bent nail.',
  notes: 'SECRET', background: 'SECRET', appearance: 'SECRET', portrait_url: 'SECRET', party_id: 'SECRET', user_id: 'SECRET',
};

describe('a character for the game', () => {
  it('takes the rules and leaves the rest', () => {
    const { character, problem } = characterForGame(row);
    expect(problem).toBeNull();
    expect(character).toEqual({
      version: 1, id: 'c1', name: 'Thora Rebane', kin: 'Dwarf', profession: 'Knight', school: null, age: 'Old',
      attributes: { STR: 15, CON: 14, AGL: 9, INT: 12, WIL: 13, CHA: 10 }, hp: 18, wp: 13,
      skills: { Swords: 14, Evade: 8 }, trained: ['Swords'], abilities: ['Unforgiving', 'Guardian', 'Robust', 'Robust'],
      spells: [], prepared: [],
      worn: { armor: 'Chainmail', helmet: '', shield: '', weapons: ['Broadsword', 'Shield (small)'] },
      items: [{ name: 'Torch', quantity: 3 }, { name: 'Dagger', quantity: 1 }, { name: 'Backpack', quantity: 1 }, { name: 'Donkey', quantity: 1 }],
      money: { gold: 1, silver: 5, copper: 0 }, flaw: 'Never forgets an insult.', memento: 'A bent nail.',
    });
    expect(JSON.stringify(character)).not.toContain('SECRET');
  });

  it('gives a mage one school and all the spells', () => {
    const mage = { ...row, profession: 'Mentalist Mage', spells: { school: { name: 'Mentalism', spells: ['LEVITATE', 'Slow Fall'] }, general: ['Fetch', 'LEVITATE'] }, prepared_spells: ['LEVITATE'] };
    expect(characterForGame(mage).character).toMatchObject({ school: 'Mentalism', spells: ['Fetch', 'LEVITATE', 'Slow Fall'], prepared: ['LEVITATE'] });
    expect(characterForGame({ ...mage, profession: 'Mage', school_name: 'Animism' }).character.school).toBe('Animism');
  });

  it('says why a character cannot come', () => {
    const why = (change) => characterForGame({ ...row, ...change }).problem;
    expect(why({ kin: 'Orc' })).toContain('no Orc');
    expect(why({ kin: null })).toContain('no kin');
    expect(why({ profession: 'Necromancer' })).toContain('no Necromancer');
    expect(why({ profession: 'Mage', school_name: 'Necromancy' })).toContain('no Necromancy');
    expect(why({ attributes: { STR: 15 } })).toContain('attributes');
    expect(why({ attributes: { ...row.attributes, STR: 30 } })).toContain('attributes');
    expect(why({ name: '  ' })).toContain('name');
    expect(why({ age: 'Ancient' })).toContain('age');
  });

  it('stands odd rows', () => {
    const odd = characterForGame({ ...row, equipment: [], spells: [], skill_levels: null, trained_skills: null, heroic_ability: null, prepared_spells: null, max_hp: null, weak_spot: null, memento: 5 });
    expect(odd.character).toMatchObject({ hp: 14, items: [], spells: [], abilities: [], flaw: '', memento: '', money: { gold: 0, silver: 0, copper: 0 } });
  });
});
