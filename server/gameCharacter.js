// What Misty Vale gets of a character: the numbers and names its rules need. Notes, background, looks, portrait,
// party and everything else that is only for the table stay here.

const KINS = ['Human', 'Halfling', 'Dwarf', 'Elf', 'Mallard', 'Wolfkin'];
const MAGE_SCHOOLS = { 'Animist Mage': 'Animism', 'Elementalist Mage': 'Elementalism', 'Mentalist Mage': 'Mentalism' };
const PROFESSIONS = ['Artisan', 'Bard', 'Fighter', 'Hunter', 'Knight', 'Mage', 'Mariner', 'Merchant', 'Scholar', 'Thief', ...Object.keys(MAGE_SCHOOLS)];
const AGES = ['Young', 'Adult', 'Old'];
const ATTRIBUTES = ['STR', 'CON', 'AGL', 'INT', 'WIL', 'CHA'];
// Far more than any character has, so that the answer stays small whatever stands in the row.
const MOST = 200;

const text = (value, most = 80) => (typeof value === 'string' ? value.replace(/\p{C}/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, most) : '');
const whole = (value, low, high) => {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isInteger(number) && number >= low && number <= high ? number : null;
};
const list = (value) => (Array.isArray(value) ? value : []);
const named = (value) => text(typeof value === 'string' ? value : value?.originalName || value?.name);
const names = (value) => [...new Set(list(value).map(named).filter(Boolean))].slice(0, MOST);
const same = (value, known) => known.find((one) => one.toLowerCase() === text(value).toLowerCase());

function things(value) {
  const count = new Map();
  for (const item of list(value)) {
    const name = named(item);
    const quantity = typeof item === 'string' ? 1 : whole(item?.quantity ?? 1, 1, 9999);
    if (name && quantity) count.set(name, Math.min(9999, (count.get(name) ?? 0) + quantity));
  }
  return [...count].slice(0, MOST).map(([name, quantity]) => ({ name, quantity }));
}

/**
 * The character of a row of `characters` (with `school_name` from its magic school), and why it cannot go to the game,
 * or null when it can.
 */
export function characterForGame(row) {
  const kin = same(row.kin, KINS);
  const profession = same(row.profession, PROFESSIONS);
  const age = same(row.age || 'Adult', AGES);
  const attributes = Object.fromEntries(ATTRIBUTES.map((key) => [key, whole(row.attributes?.[key], 3, 18)]));
  const mage = Boolean(profession && (profession === 'Mage' || MAGE_SCHOOLS[profession]));
  const school = mage ? MAGE_SCHOOLS[profession] ?? same(row.school_name, Object.values(MAGE_SCHOOLS)) : null;
  const name = text(row.name);
  const problem = !name ? 'It has no name yet.'
    : !kin ? (text(row.kin) ? `The game has no ${text(row.kin, 40)} yet.` : 'It has no kin yet.')
      : !profession ? (text(row.profession) ? `The game has no ${text(row.profession, 40)} yet.` : 'It has no profession yet.')
        : !age ? 'Its age is missing.'
          : ATTRIBUTES.some((key) => attributes[key] === null) ? 'Its attributes are not complete.'
            : mage && !school ? (text(row.school_name) ? `The game has no ${text(row.school_name, 40)} yet.` : 'It has no magic school yet.')
              : null;
  if (problem) return { problem, character: null };

  const equipment = row.equipment && typeof row.equipment === 'object' ? row.equipment : {};
  const worn = equipment.equipped ?? {};
  const skills = {};
  for (const [skill, level] of Object.entries(row.skill_levels ?? {}).slice(0, MOST)) {
    const value = whole(level, 0, 18);
    if (value !== null && text(skill)) skills[text(skill)] = value;
  }
  return {
    problem: null,
    character: {
      version: 1,
      id: row.id,
      name,
      kin,
      profession,
      school,
      age,
      attributes,
      hp: whole(row.max_hp, 1, 99) ?? attributes.CON,
      wp: whole(row.max_wp, 1, 99) ?? attributes.WIL,
      skills,
      trained: names(row.trained_skills),
      // Kept with repeats: Robust and Focused can be taken many times.
      abilities: list(row.heroic_ability).map(named).filter(Boolean).slice(0, MOST),
      spells: names([...list(row.spells?.general), ...list(row.spells?.school?.spells)]),
      prepared: names(row.prepared_spells),
      worn: { armor: named(worn.armor), helmet: named(worn.helmet), shield: named(worn.shield), weapons: list(worn.weapons).map(named).filter(Boolean).slice(0, 10) },
      items: things([...list(equipment.inventory), ...list(worn.wornClothes), ...list(worn.containers), ...list(worn.animals)]),
      money: Object.fromEntries(['gold', 'silver', 'copper'].map((coin) => [coin, whole(equipment.money?.[coin], 0, 1_000_000) ?? 0])),
      flaw: text(row.weak_spot, 160),
      memento: text(row.memento, 160),
    },
  };
}
