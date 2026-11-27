import { describe, expect, it } from 'vitest';
import { KEYS } from './layout';
import { RT_SLOTS } from './protocol';

describe('ATO87 layout', () => {
  it('has 87 keys with unique firmware indexes inside the RT table', () => {
    expect(KEYS).toHaveLength(87);
    const idx = KEYS.map((k) => k.idx);
    expect(new Set(idx).size).toBe(87);
    expect(Math.max(...idx)).toBeLessThan(RT_SLOTS);
  });

  it('uses the indexes from the vendor layout table (spot checks)', () => {
    const by = (label: string) => KEYS.filter((k) => k.label === label).map((k) => k.idx);
    expect(by('Esc')).toEqual([0]);
    expect(by('A')).toEqual([49]);
    expect(by('\\')).toEqual([60]);
    expect(by('Enter')).toEqual([76]);
    expect(by('Fn')).toEqual([85]);
    expect(by('Pause')).toEqual([102]);
    expect(by('Shift')).toEqual([64, 75]);
  });
});
