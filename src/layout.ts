/**
 * ATO87 physical layout. `idx` is the firmware key index (PROTOCOL.md §11);
 * x/y/w are in key units (1u = one alpha key).
 */
export interface KeyDef {
  idx: number;
  label: string;
  x: number;
  y: number;
  w: number;
}

type Row = Array<[label: string, idx: number, w?: number] | number>; // a bare number = horizontal gap

const NAV = 15.25; // x where the nav cluster starts

const ROWS: Array<{ y: number; keys: Row; navKeys?: Row; navX?: number }> = [
  {
    y: 0,
    keys: [['Esc', 0], 1, ['F1', 1], ['F2', 2], ['F3', 3], ['F4', 4], 0.5, ['F5', 5], ['F6', 6], ['F7', 7], ['F8', 8], 0.5, ['F9', 9], ['F10', 10], ['F11', 11], ['F12', 12]],
    navKeys: [['PrtSc', 99], ['ScrLk', 100], ['Pause', 102]],
  },
  {
    y: 1.25,
    keys: [['`', 16], ['1', 17], ['2', 18], ['3', 19], ['4', 20], ['5', 21], ['6', 22], ['7', 23], ['8', 24], ['9', 25], ['0', 26], ['-', 27], ['=', 28], ['Bksp', 92, 2]],
    navKeys: [['Ins', 103], ['Home', 104], ['PgUp', 105]],
  },
  {
    y: 2.25,
    keys: [['Tab', 32, 1.5], ['Q', 33], ['W', 34], ['E', 35], ['R', 36], ['T', 37], ['Y', 38], ['U', 39], ['I', 40], ['O', 41], ['P', 42], ['[', 43], [']', 44], ['\\', 60, 1.5]],
    navKeys: [['Del', 106], ['End', 107], ['PgDn', 108]],
  },
  {
    y: 3.25,
    keys: [['Caps', 48, 1.75], ['A', 49], ['S', 50], ['D', 51], ['F', 52], ['G', 53], ['H', 54], ['J', 55], ['K', 56], ['L', 57], [';', 58], ["'", 59], ['Enter', 76, 2.25]],
  },
  {
    y: 4.25,
    keys: [['Shift', 64, 2.25], ['Z', 65], ['X', 66], ['C', 67], ['V', 68], ['B', 69], ['N', 70], ['M', 71], [',', 72], ['.', 73], ['/', 74], ['Shift', 75, 2.75]],
    navKeys: [['↑', 90]],
    navX: NAV + 1,
  },
  {
    y: 5.25,
    keys: [['Ctrl', 80, 1.25], ['Win', 81, 1.25], ['Alt', 82, 1.25], ['Space', 83, 6.25], ['Alt', 84, 1.25], ['Fn', 85, 1.25], ['Menu', 86, 1.25], ['Ctrl', 87, 1.25]],
    navKeys: [['←', 88], ['↓', 89], ['→', 91]],
  },
];

function place(row: Row, startX: number, y: number, out: KeyDef[]): void {
  let x = startX;
  for (const item of row) {
    if (typeof item === 'number') {
      x += item;
      continue;
    }
    const [label, idx, w = 1] = item;
    out.push({ idx, label, x, y, w });
    x += w;
  }
}

export const KEYS: KeyDef[] = (() => {
  const out: KeyDef[] = [];
  for (const r of ROWS) {
    place(r.keys, 0, r.y, out);
    if (r.navKeys) place(r.navKeys, r.navX ?? NAV, r.y, out);
  }
  return out;
})();

export const LAYOUT_WIDTH = NAV + 3;
export const LAYOUT_HEIGHT = 6.25;
