// The palette of the spec's "The look": its values, and that text can be read in both themes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const block = selector => Object.fromEntries([...css.match(new RegExp(`^${selector} \\{([^}]*)\\}`, 'm'))[1].matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
const light = block(':root');
const themes = { light, dark: { ...light, ...block(':root\\[data-theme="dark"\\], \\.term') } };

const value = (t, name) => { const v = t[`--${name}`]; const alias = v?.match(/^var\(--([\w-]+)\)$/); return alias ? value(t, alias[1]) : v; };
const luminance = hex => {
  assert.match(String(hex), /^#[0-9a-f]{6}$/);
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

//             page     surface-2 surface border  text     muted    faint    you-fill you-on   wash     you-ink  you      work     mine     danger
const NAMES = ['bg', 'surface-2', 'surface', 'border', 'text', 'text-muted', 'text-faint', 'you-fill', 'you-on', 'wash', 'you-ink', 'you', 'work', 'mine', 'danger'];
const SPEC = {
  light: ['#f2f0e9', '#e9e6db', '#ffffff', '#ddd8c9', '#1f1e1d', '#66645b', '#85827a', '#bd5029', '#ffffff', '#f4d5c5', '#863617', '#ad4823', '#4f6a36', '#e6e2d5', '#a81f3d'],
  dark: ['#1a1917', '#141312', '#262522', '#33312d', '#f4f2ec', '#aaa79d', '#7f7c74', '#e27d58', '#1a1310', '#382319', '#f6bfa8', '#ee8a66', '#9dba78', '#2f2d2a', '#f58a9c'],
};
const PAIRS = ['text/bg', 'text/surface-2', 'text-muted/bg', 'text-muted/surface-2', 'text-muted/surface', 'you/bg', 'you/surface-2',
  'work/bg', 'work/surface-2', 'you-ink/wash', 'you-on/you-fill', 'danger/bg', 'danger/surface', 'bg/text'];
const ORANGES = ['#d97757', '#ba5a38', '#ae5030', '#e08a6c', '#a84c2d'];

for (const [theme, t] of Object.entries(themes)) {
  test(`${theme}: the spec's colours`, () => assert.deepEqual(NAMES.map(n => value(t, n)), SPEC[theme]));
  test(`${theme}: text meets 4.5:1`, () => {
    const low = PAIRS.map(pair => {
      const [a, b] = pair.split('/').map(n => luminance(value(t, n))).sort((x, y) => y - x);
      return [pair, ((a + 0.05) / (b + 0.05)).toFixed(2)];
    }).filter(([, ratio]) => ratio < 4.5);
    assert.deepEqual(low, []);
  });
  test(`${theme}: the accent is not orange`, () => {
    const orange = Object.keys(t).filter(n => n.startsWith('--accent') && [...ORANGES, t['--you'], t['--you-fill']].some(o => t[n].includes(o) || value(t, n.slice(2)) === o));
    assert.deepEqual(orange, []);
  });
}
