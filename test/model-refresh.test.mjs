import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const catalog = [
  { value: 'sonnet', label: 'Claude Sonnet 5.5' },
  { value: 'opus', label: 'Claude Opus 5.5' },
  { value: 'codex:gpt-6.1-sol', model: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', efforts: ['low', 'high'] },
  { value: 'opencode:provider/model', label: 'OpenCode model', variants: ['fast', 'deep'] },
];

// Exercise the shipped dropdown and refresh together; only the DOM and HTTP are stand-ins.
function launcher(dir = '') {
  const node = () => ({ events: {}, attributes: {}, addEventListener(type, fn) { this.events[type] = fn; },
    setAttribute(key, value) { this.attributes[key] = value; }, focus() {} });
  function dropdown() {
    const trigger = node(), current = node();
    const menu = { ...node(), hidden: true, scrollTop: 0, previousElementSibling: trigger,
      set innerHTML(html) {
        this.options = [...html.matchAll(/data-value="([^"]*)"/g)].map(([, value]) => ({
          dataset: { value }, attributes: {}, classes: new Set(),
          classList: { toggle(name, on) { if (on) this.owner.classes.add(name); else this.owner.classes.delete(name); } },
          setAttribute(key, value) { this.attributes[key] = value; }, scrollIntoView() {},
        }));
        this.options.forEach(option => { option.classList.owner = option; });
      }, querySelectorAll() { return this.options; } };
    return Object.assign(node(), { trigger, menu, current, contains: () => false,
      querySelector: selector => ({ '.cb-trigger': trigger, '.cb-menu': menu, '.cb-current': current, '.cb-lead': {} })[selector] });
  }
  const model = dropdown(), effort = dropdown(), directory = { value: dir }, pending = [], notices = [];
  const document = { ...node(), querySelectorAll: () => [model.menu, effort.menu].filter(menu => !menu.hidden) };
  const context = { gen: 1, form: {}, document, moreMenu: null, closeMore() {}, cap: s => s[0].toUpperCase() + s.slice(1),
    esc: s => s, effortLabel: String, $: selector => ({ '#model': model, '#effort': effort, '#dir': directory })[selector],
    api: path => new Promise((resolve, reject) => pending.push({ path, resolve, reject })), toast: text => notices.push(text) };
  const definitions = source.slice(source.indexOf('const MODELS ='), source.indexOf('const picks ='));
  const controls = source.slice(source.indexOf('const optionsHtml ='), source.indexOf('// navigator.clipboard'));
  runInNewContext(`${definitions}\n${controls}\nthis.refresh = refreshModels; this.models = modelDD; this.efforts = effortDD; this.catalogs = modelCatalogs;`, context);
  return { context, model, effort, directory, pending, notices,
    pick: ({ menu }, value) => menu.events.click({ target: { closest: () => menu.options.find(option => option.dataset.value === value) } }),
    chosen: () => [context.models.value, model.current.textContent, context.efforts.value],
    open: () => model.trigger.events.click({ stopPropagation() {} }),
    key: key => model.events.keydown({ key, preventDefault() {} }),
    values: () => model.menu.options.map(option => option.dataset.value),
    active: () => model.menu.options.find(option => option.classes.has('active'))?.dataset.value };
}

test('model discovery keeps an open dropdown, keyboard position and scroll position', async () => {
  const ui = launcher();
  const loading = ui.context.refresh(1);
  ui.open(); ui.key('ArrowDown');
  ui.model.menu.scrollTop = 70;
  assert.equal(ui.active(), 'opus');
  ui.pending[0].resolve(catalog); await loading;
  assert.equal(ui.model.menu.hidden, false);
  assert.equal(ui.model.trigger.attributes['aria-expanded'], 'true');
  assert.equal(ui.active(), 'opus');
  assert.equal(ui.model.menu.scrollTop, 70);
  assert.ok(ui.values().includes('opencode:provider/model'));
  const rows = ui.model.menu.options;
  await ui.context.refresh(1);
  assert.equal(ui.model.menu.options, rows, 'an unchanged catalog leaves the rows under the pointer alone');
  ui.key('Enter');
  assert.equal(ui.context.models.value, 'opus');
  assert.equal(ui.model.current.textContent, 'Claude Opus 5.5');
  assert.equal(ui.model.menu.hidden, true, 'choosing a model still closes the menu');
  ui.open(); ui.key('Escape');
  assert.equal(ui.model.menu.hidden, true, 'Escape still closes the menu');
});

test('updated dropdown falls back when the highlighted item disappears and never opens a closed menu', () => {
  const ui = launcher();
  ui.open(); ui.key('ArrowDown');
  ui.context.models.setItems([{ value: 'sonnet', label: 'Sonnet' }], 'sonnet');
  assert.equal(ui.model.menu.hidden, false);
  assert.equal(ui.active(), 'sonnet');
  ui.key('Escape');
  ui.context.models.setItems(catalog, 'sonnet');
  assert.equal(ui.model.menu.hidden, true);
});

test('a new poll keeps the list, the selection and an open menu, also when its discovery fails', async () => {
  const ui = launcher('/project');
  const loading = ui.context.refresh(1);
  ui.pending[0].resolve(catalog); await loading;
  ui.open(); for (let i = 0; i < 5; i++) ui.key('ArrowDown');
  ui.key('Enter');
  assert.equal(ui.context.models.value, 'opencode:provider/model');
  ui.open();
  ui.context.gen++;
  const failing = ui.context.refresh(2);
  assert.equal(ui.pending.length, 2, 'a new poll still revalidates');
  assert.equal(ui.model.current.textContent, 'OpenCode model', 'the selection survives while discovery runs');
  assert.ok(ui.values().includes('codex:gpt-6.1-sol'));
  assert.equal(ui.model.menu.hidden, false);
  ui.pending[1].reject(new Error('offline')); await failing;
  assert.equal(ui.context.models.value, 'opencode:provider/model');
  assert.equal(ui.model.menu.hidden, false);
  assert.deepEqual(ui.notices, [], 'the last list stands in for a failed discovery');
  ui.context.gen++;
  const next = ui.context.refresh(3);
  ui.pending[2].resolve(catalog.slice(0, 3)); await next;
  assert.equal(ui.context.models.value, 'sonnet', 'a model the agent no longer offers is dropped');
});

test('another project keeps Claude versions and Codex while its own catalog loads', async () => {
  const ui = launcher();
  const loading = ui.context.refresh(1);
  ui.pending[0].resolve(catalog); await loading;
  ui.directory.value = '/other';
  const other = ui.context.refresh(1);
  assert.equal(ui.model.current.textContent, 'Claude Sonnet 5.5');
  assert.deepEqual(ui.values(), ['sonnet', 'opus', 'haiku', 'fable', 'codex:gpt-6.1-sol', 'terminal'], 'only OpenCode models are per project');
  ui.pending[1].reject(new Error('offline')); await other;
  assert.equal(ui.model.current.textContent, 'Claude Sonnet 5.5');
  assert.equal(ui.notices.length, 1, 'a project with nothing to fall back on reports the failure');
});

test('the last choice stays while another project loads, falls back only where the list lacks it, and comes back', async () => {
  const ui = launcher('/a'), mine = ['opencode:provider/model', 'OpenCode model', 'deep'], usual = ['sonnet', 'Claude Sonnet 5.5', 'medium'];
  const at = dir => { ui.directory.value = dir; return ui.context.refresh(1); };
  const first = at('/a');
  ui.pending[0].resolve(catalog); await first;
  ui.pick(ui.model, mine[0]); ui.pick(ui.effort, 'deep');

  const later = at('/b');
  assert.deepEqual(ui.chosen(), mine, 'a launch before the list is there sends it');
  ui.pending[1].resolve(catalog); await later;
  assert.deepEqual(ui.chosen(), mine);

  const without = at('/c');
  assert.deepEqual(ui.chosen(), mine);
  ui.pending[2].resolve(catalog.slice(0, 3)); await without;
  assert.deepEqual(ui.chosen(), usual, 'this project does not offer it');
  const failing = at('/d');
  assert.deepEqual(ui.chosen(), mine, 'the next one may');
  ui.pending[3].reject(new Error('offline')); await failing;
  assert.deepEqual(ui.chosen(), mine);
  await at('/c');
  assert.deepEqual(ui.chosen(), usual);
  await at('/d');
  assert.deepEqual(ui.chosen(), mine, 'also when its list failed a moment ago');
  await at('/c'); await at('/a');
  assert.deepEqual(ui.chosen(), mine);

  await at('/c');
  ui.pick(ui.effort, 'high');
  await at('/a');
  assert.deepEqual(ui.chosen(), ['sonnet', 'Claude Sonnet 5.5', 'high'], 'an effort chosen for the other model is a choice too');
});

test('a variant comes back after a project that offers the model without it', async () => {
  const ui = launcher('/a'), model = catalog[3], at = dir => { ui.directory.value = dir; return ui.context.refresh(1); };
  const first = at('/a');
  ui.pending[0].resolve(catalog); await first;
  ui.pick(ui.model, model.value); ui.pick(ui.effort, 'deep');
  const without = at('/b');
  ui.pending[1].resolve([{ ...model, variants: ['fast'] }]); await without;
  assert.deepEqual(ui.chosen(), [model.value, model.label, '']);
  await at('/a');
  assert.deepEqual(ui.chosen(), [model.value, model.label, 'deep']);
});

test('the last choice shows at once in a project whose models a card has already asked for', async () => {
  const ui = launcher('/a'), first = ui.context.refresh(1);
  ui.pending[0].resolve(catalog); await first;
  ui.pick(ui.model, 'opencode:provider/model');
  ui.directory.value = '';
  const none = ui.context.refresh(1);
  ui.pending[1].resolve([]); await none;
  assert.equal(ui.context.models.value, 'sonnet');
  const card = ui.context.refresh(1, '/b');
  ui.directory.value = '/b';
  ui.context.refresh(1);
  assert.deepEqual([ui.context.models.value, ui.pending.length], ['opencode:provider/model', 3]);
  ui.pending[2].resolve(catalog); await card;
  assert.equal(ui.context.models.value, 'opencode:provider/model');
});

test('a superseded poll cannot replace the catalog or clear a newer pending request', async () => {
  const ui = launcher('/project');
  const old = ui.context.refresh(1);
  ui.context.gen++;
  const current = ui.context.refresh(2);
  ui.pending[0].resolve([{ value: 'sonnet', label: 'Stale Sonnet' }]); await old;
  assert.ok(ui.context.catalogs.get('/project').loading);
  assert.equal(ui.model.current.textContent, 'Claude Sonnet');
  ui.pending[1].resolve(catalog); await current;
  assert.equal(ui.model.current.textContent, 'Claude Sonnet 5.5');
});

test('a list of models that cannot be read is told of once, and again only after one was', async () => {
  const ui = launcher('/a');
  const at = async (dir, answer) => {
    ui.directory.value = dir;
    const loading = ui.context.refresh(++ui.context.gen);
    ui.pending.at(-1)[answer ? 'resolve' : 'reject'](answer || new Error('Codex metadata --models: exit 1'));
    await loading;
    return ui.notices.length;
  };
  assert.deepEqual([await at('/a'), await at('/b'), await at('/a')], [1, 1, 1]);
  assert.deepEqual([await at('/b', catalog), await at('/c'), await at('/d')], [1, 2, 2]);
  assert.deepEqual([await at('/b', catalog), await at('/e', {})], [2, 3], 'something that is no list');
  assert.deepEqual([...new Set(ui.notices)], ['Could not load the list of models.']);
});

test('New schedule offers no Terminal, and New session has it again as the last choice', () => {
  const ui = launcher();
  ui.context.refresh(1);
  ui.pick(ui.model, 'terminal');
  ui.context.form = { schedule: true };
  ui.context.refresh(1);
  assert.deepEqual([ui.values().includes('terminal'), ui.context.models.value, ui.effort.hidden], [false, 'sonnet', false]);
  ui.context.form = {};
  ui.context.refresh(1);
  assert.equal(ui.context.models.value, 'terminal');
});
