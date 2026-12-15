// Tests for the admin dashboard (dashboard/). Code.gs runs here in a sandbox
// with fake Google services; Index.html is checked for the problems that
// stop it from running inside Apps Script.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import * as policy from '../extension/lib/policy.js';
import { renderBlockedPage } from '../extension/lib/blocked-view.js';
import { sharedSource } from '../scripts/shared.mjs';

const { normalizeConfig, verifyPassword } = policy;

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const CODE = read('dashboard/Code.gs');
const INDEX = read('dashboard/Index.html');
const SHARED = read('dashboard/Shared.gs');
const SCHEMA = JSON.parse(read('extension/schema.json'));
const EXT_ID = 'chnnefiligaknogfjhfhbmiahinkldmf';

const scriptOf = (html) => [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
const idsIn = (html) => new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

// A fake Workspace: one root OU with a Students sub-OU, one group, and Chrome
// policies keyed by "schema target". Records every Chrome Policy API request.
function fakeWorkspace({ policies = {}, groups = [], props = {} } = {}) {
  const requests = [];
  const store = { ...props };
  const ctx = {
    console,
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => store[k] ?? null, setProperty: (k, v) => (store[k] = v), deleteProperty: (k) => delete store[k] }) },
    Session: { getActiveUser: () => ({ getEmail: () => 'admin@school.org' }) },
    ScriptApp: { getOAuthToken: () => 'token' },
    Utilities: { formatDate: (d, tz) => { new Intl.DateTimeFormat('en', { timeZone: tz }); return '00'; } },
    AdminDirectory: {
      Orgunits: { list: () => ({ organizationUnits: [
        { orgUnitId: 'id:students', orgUnitPath: '/Students', name: 'Students', parentOrgUnitPath: '/', parentOrgUnitId: 'id:root' },
      ] }) },
      Groups: { list: (opts) => ({ groups: opts.userKey ? groups : groups }) },
      Users: { get: (email) => {
        if (email !== 'kid@school.org') throw new Error('Resource Not Found: userKey');
        return { primaryEmail: email, orgUnitPath: '/Students', suspended: false };
      } },
    },
    UrlFetchApp: { fetch: (url, opts) => {
      const body = JSON.parse(opts.payload);
      requests.push({ url, body });
      let out = {};
      if (url.endsWith('policies:resolve')) {
        const key = body.policySchemaFilter + ' ' + body.policyTargetKey.targetResource;
        out = { resolvedPolicies: policies[key] ? [policies[key]] : [] };
      }
      return { getContentText: () => JSON.stringify(out), getResponseCode: () => 200 };
    } },
  };
  vm.createContext(ctx);
  vm.runInContext(SHARED, ctx);
  vm.runInContext(CODE, ctx);
  return { gs: ctx, requests, store };
}

const configPolicy = (config, source) => ({
  value: { value: { managedConfiguration: JSON.stringify(config) } },
  sourceKey: { targetResource: source },
});
const installPolicy = (type) => ({ value: { value: { appInstallType: type } } });

// --- Index.html --------------------------------------------------------------

test('Index.html script has no template literals (Apps Script breaks them)', () => {
  // HtmlService rewrites page scripts and treats "//" inside a template literal
  // as a comment, which kills the whole page. Plain strings are safe.
  assert.ok(!scriptOf(INDEX).includes('`'), 'Use plain strings with + instead of `backtick` strings.');
});

test('Index.html script parses', () => {
  assert.doesNotThrow(() => new Function(scriptOf(INDEX)));
});

test('Index.html only looks up elements that exist', () => {
  const ids = idsIn(INDEX);
  const missing = [...scriptOf(INDEX).matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]).filter((id) => !ids.has(id));
  assert.deepEqual([...new Set(missing)], []);
});

test('Index.html only calls server functions that exist in Code.gs', () => {
  const { gs } = fakeWorkspace();
  const names = [...scriptOf(INDEX).matchAll(/call\('([^']+)'/g)].map((m) => m[1]);
  assert.ok(names.length > 5);
  for (const name of names) assert.equal(typeof gs[name], 'function', name + ' is not defined in Code.gs');
});

test('the dashboard hashes passwords the way the extension checks them', async () => {
  const src = /async function hashPassword[\s\S]*?\n    }\n/.exec(scriptOf(INDEX));
  assert.ok(src, 'hashPassword not found in Index.html');
  const ctx = vm.createContext({ window: globalThis, crypto, TextEncoder, Uint8Array, btoa, String });
  vm.runInContext(src[0], ctx);
  const stored = await ctx.hashPassword('let me in please');
  assert.ok(await verifyPassword('let me in please', stored));
  assert.ok(!(await verifyPassword('let me in', stored)));
  const { gs } = fakeWorkspace();
  assert.equal(gs.cleanConfig({ overridePassword: stored }).overridePassword, stored);
  assert.equal(normalizeConfig(JSON.parse(JSON.stringify(gs.cleanConfig({ overridePassword: stored })))).overridePassword, stored);
});

test('schedule times accept common 12-hour shorthands and reject nonsense', () => {
  const ctx = vm.createContext({});
  for (const name of ['parseClock', 'formatClock', 'storedClock']) {
    const src = new RegExp('function ' + name + '[\\s\\S]*?\\n    }\\n').exec(scriptOf(INDEX));
    assert.ok(src, name + ' not found in Index.html');
    vm.runInContext(src[0], ctx);
  }
  const shown = (t) => { const m = ctx.parseClock(t); return m === null ? null : ctx.formatClock(m); };
  const cases = {
    '9am': '9:00 am', '9 AM': '9:00 am', '9a': '9:00 am', '9:30pm': '9:30 pm', '930pm': '9:30 pm', '9 p.m.': '9:00 pm',
    '14': '2:00 pm', '14:30': '2:30 pm', '1430': '2:30 pm', '0830': '8:30 am', '9': '9:00 am', '0': '12:00 am',
    '12am': '12:00 am', '12pm': '12:00 pm', '12:15 am': '12:15 am', 'noon': '12:00 pm', 'midnight': '12:00 am',
    '24:00': '12:00 am', '9:00 am': '9:00 am', '3:00 pm': '3:00 pm',
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(shown(input), want, input);
  for (const bad of ['32', 'hello', '', '13pm', '0am', '9:60', '25:00', '24:30', '9:5', '12345', '-1']) assert.equal(ctx.parseClock(bad), null, bad);

  // What the form stores is what Code.gs and the extension accept.
  const { gs } = fakeWorkspace();
  const sched = (start, end) => ({ schedules: [{ days: ['mon'], start, end }] });
  const stored = (t) => ctx.storedClock(ctx.parseClock(t));
  assert.deepEqual([stored('9am'), stored('2:30 pm'), stored('midnight')], ['09:00', '14:30', '00:00']);
  const saved = gs.cleanConfig(sched(stored('9am'), stored('2:30pm'))).schedules[0];
  const s = normalizeConfig(JSON.parse(JSON.stringify({ schedules: [saved] }))).schedules[0];
  assert.deepEqual([s.start, s.end], [540, 870]);
});

test('cleanConfig refuses a plain-text password', () => {
  const { gs } = fakeWorkspace();
  assert.throws(() => gs.cleanConfig({ overridePassword: 'hunter22' }), /password/);
  assert.equal(gs.cleanConfig({}).overridePassword, '');
});

// --- Code.gs -----------------------------------------------------------------

test('setExtensionId validates and stores the ID', () => {
  const { gs, store } = fakeWorkspace();
  assert.throws(() => gs.setExtensionId('not-an-id'), /32 letters/);
  assert.equal(gs.setExtensionId('  ' + EXT_ID + ' '), EXT_ID);
  assert.equal(store.EXTENSION_ID, EXT_ID);
  assert.equal(gs.getBootstrap().extensionId, EXT_ID);
});

test('getBootstrap lists the root OU as the whole organization', () => {
  const { gs } = fakeWorkspace();
  const paths = plain(gs.getBootstrap()).orgUnits.map((o) => o.path + '=' + o.id);
  assert.deepEqual(paths, ['/=root', '/Students=students']);
});

test('cleanConfig writes exactly the keys in the extension schema', () => {
  const { gs } = fakeWorkspace();
  const clean = gs.cleanConfig({ mode: 'allowlist', allow: ['a.com'], schedules: [{ days: ['mon'], start: '8:00', end: '15:00' }] });
  assert.deepEqual(Object.keys(clean).sort(), Object.keys(SCHEMA.properties).sort());
  assert.deepEqual(Object.keys(clean.schedules[0]).sort(), Object.keys(SCHEMA.properties.schedules.items.properties).sort());
});

test('what the dashboard saves, the extension reads the same way', () => {
  const { gs } = fakeWorkspace();
  const saved = JSON.parse(JSON.stringify(gs.cleanConfig({
    mode: 'allowlist', allow: ['classroom.google.com'], block: ['youtube.com/shorts'], approvedSources: ['classroom.google.com'],
    timezone: 'America/Denver', blockMessage: 'Ask', schedules: [{ name: 'Lunch', days: ['mon', 'fri'], start: '11:45', end: '12:30', allow: ['youtube.com'] }],
  })));
  const read = normalizeConfig(saved);
  assert.equal(read.mode, 'allowlist');
  assert.deepEqual(read.allow, [{ host: 'classroom.google.com', path: '' }]);
  assert.deepEqual(read.block, [{ host: 'youtube.com', path: '/shorts' }]);
  assert.equal(read.timezone, 'America/Denver');
  assert.equal(read.schedules.length, 1, 'schedule was dropped by the extension');
  assert.deepEqual(read.schedules[0].days, ['mon', 'fri']);
});

test('cleanConfig rejects bad input with a readable message', () => {
  const { gs } = fakeWorkspace();
  assert.throws(() => gs.cleanConfig({ schedules: [{ days: [], start: '08:00', end: '09:00' }] }), /needs at least one day/);
  assert.throws(() => gs.cleanConfig({ schedules: [{ days: ['mon'], start: '8am', end: '09:00' }] }), /Times must look like/);
  assert.throws(() => gs.cleanConfig({ timezone: 'Mars/Base' }), /Unknown time zone/);
});

test('saveTargetConfig writes the settings for this extension on the OU', () => {
  const { gs, requests } = fakeWorkspace({ props: { EXTENSION_ID: EXT_ID } });
  gs.saveTargetConfig({ type: 'ou', id: 'students' }, { mode: 'allowlist', allow: ['a.com'] }, false);
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /policies\/orgunits:batchModify$/);
  const [req] = requests[0].body.requests;
  assert.deepEqual(req.policyTargetKey, { targetResource: 'orgunits/students', additionalTargetKeys: { app_id: 'chrome:' + EXT_ID } });
  assert.equal(req.policyValue.policySchema, 'chrome.users.apps.ManagedConfiguration');
  // Chrome only accepts extension policy in the {"key": {"Value": ...}} form.
  const stored = JSON.parse(req.policyValue.value.managedConfiguration);
  assert.deepEqual(plain(stored.mode), { Value: 'allowlist' });
  assert.deepEqual(plain(stored.allow), { Value: ['a.com'] });
  Object.keys(stored).forEach((k) => assert.ok('Value' in stored[k], k + ' is not wrapped in {Value}'));
});

test('loadTargetConfig reads both wrapped and old unwrapped settings', () => {
  for (const raw of [{ mode: { Value: 'allowlist' } }, { mode: 'allowlist' }]) {
    const { gs } = fakeWorkspace({
      props: { EXTENSION_ID: EXT_ID },
      policies: { 'chrome.users.apps.ManagedConfiguration orgunits/students': { value: { value: { managedConfiguration: JSON.stringify(raw) } }, sourceKey: { targetResource: 'orgunits/students' } } },
    });
    assert.equal(gs.loadTargetConfig({ type: 'ou', id: 'students' }).config.mode, 'allowlist');
  }
});

test('saveTargetConfig refuses before the extension ID is saved', () => {
  const { gs, requests } = fakeWorkspace();
  assert.throws(() => gs.saveTargetConfig({ type: 'ou', id: 'students' }, {}, false), /Save the extension ID/);
  assert.equal(requests.length, 0);
});

const HASH = 'pbkdf2-sha256$200000$' + 'A'.repeat(22) + '==$' + 'B'.repeat(43) + '=';
const modifies = (requests) => requests.filter((r) => /batchModify$/.test(r.url));
const storedConfig = (req) => fromWrapped(JSON.parse(req.body.requests[0].policyValue.value.managedConfiguration));
const fromWrapped = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, v.Value]));

test('saveTargetConfig always uses the organization-wide password', () => {
  const { gs, requests } = fakeWorkspace({ props: { EXTENSION_ID: EXT_ID, OVERRIDE_PASSWORD: HASH } });
  gs.saveTargetConfig({ type: 'group', id: 'g1' }, { mode: 'blocklist', overridePassword: '' }, false);
  assert.equal(storedConfig(requests[0]).overridePassword, HASH);
  const { gs: gs2, requests: r2 } = fakeWorkspace({ props: { EXTENSION_ID: EXT_ID } });
  gs2.saveTargetConfig({ type: 'ou', id: 'students' }, { overridePassword: HASH }, false);
  assert.equal(storedConfig(r2[0]).overridePassword, '');
});

test('setOverridePassword writes the hash to every OU and group with its own settings', () => {
  const { gs, requests, store } = fakeWorkspace({
    props: { EXTENSION_ID: EXT_ID },
    groups: [{ id: 'g1', email: 'pilot@school.org' }, { id: 'g2', email: 'staff@school.org' }],
    policies: {
      'chrome.users.apps.ManagedConfiguration orgunits/root': configPolicy({ mode: { Value: 'blocklist' } }, 'orgunits/root'),
      // Inherited from root, so it picks up the root's new settings by itself.
      'chrome.users.apps.ManagedConfiguration orgunits/students': configPolicy({ mode: { Value: 'blocklist' } }, 'orgunits/root'),
      'chrome.users.apps.ManagedConfiguration groups/g1': configPolicy({ mode: { Value: 'allowlist' }, allow: { Value: ['a.com'] } }, 'groups/g1'),
    },
  });
  const r = plain(gs.setOverridePassword(HASH));
  assert.deepEqual(r, { updated: 2, failed: [] });
  assert.equal(store.OVERRIDE_PASSWORD, HASH);
  assert.equal(gs.getBootstrap().passwordSet, true);
  const writes = modifies(requests);
  assert.deepEqual(writes.map((w) => w.body.requests[0].policyTargetKey.targetResource), ['orgunits/root', 'groups/g1']);
  assert.match(writes[1].url, /groups:batchModify$/);
  assert.deepEqual(plain(storedConfig(writes[1])), { mode: 'allowlist', allow: ['a.com'], overridePassword: HASH });

  gs.setOverridePassword('');
  assert.equal(store.OVERRIDE_PASSWORD, undefined);
  assert.equal(gs.getBootstrap().passwordSet, false);
});

test('setOverridePassword refuses a plain-text password or a missing extension ID', () => {
  assert.throws(() => fakeWorkspace({ props: { EXTENSION_ID: EXT_ID } }).gs.setOverridePassword('hunter22'), /password/);
  const { gs, store } = fakeWorkspace();
  assert.throws(() => gs.setOverridePassword(HASH), /Save the extension ID/);
  assert.equal(store.OVERRIDE_PASSWORD, undefined);
});

// --- Check a user ------------------------------------------------------------

const failed = (r) => plain(r).checks.filter((c) => c.ok === false).map((c) => c.label);
// Results made inside the sandbox are copied out so deepEqual compares plain values.
const plain = (v) => JSON.parse(JSON.stringify(v));

test('checkUser passes when the extension is installed and settings reach the user', () => {
  const { gs } = fakeWorkspace({
    props: { EXTENSION_ID: EXT_ID },
    policies: {
      'chrome.users.apps.ManagedConfiguration orgunits/students': configPolicy({ mode: 'allowlist' }, 'orgunits/root'),
      'chrome.users.apps.InstallType orgunits/students': installPolicy('FORCED'),
    },
  });
  const r = plain(gs.checkUser('kid@school.org'));
  assert.deepEqual(failed(r), []);
  assert.equal(r.config.mode, 'allowlist');
  assert.equal(r.effectiveFrom, 'OU /');
});

test('checkUser flags a missing install and missing settings', () => {
  const { gs } = fakeWorkspace({ props: { EXTENSION_ID: EXT_ID } });
  const r = gs.checkUser('kid@school.org');
  assert.deepEqual(failed(r), ['Extension force-installed (OU /Students)', 'Settings from OU']);
});

test('checkUser reports group settings as overriding the OU', () => {
  const { gs } = fakeWorkspace({
    props: { EXTENSION_ID: EXT_ID },
    groups: [{ id: 'g1', email: 'pilot@school.org' }],
    policies: {
      'chrome.users.apps.InstallType orgunits/students': installPolicy('FORCED'),
      'chrome.users.apps.ManagedConfiguration orgunits/students': configPolicy({ mode: 'blocklist' }, 'orgunits/students'),
      'chrome.users.apps.ManagedConfiguration groups/g1': configPolicy({ mode: 'allowlist' }, 'groups/g1'),
    },
  });
  const r = gs.checkUser('kid@school.org');
  assert.equal(r.effectiveFrom, 'group pilot@school.org');
  assert.equal(r.config.mode, 'allowlist');
});

test('checkUser explains an unknown user or missing extension ID', () => {
  assert.deepEqual(failed(fakeWorkspace().gs.checkUser('kid@school.org')), ['Extension ID saved in Setup']);
  assert.deepEqual(failed(fakeWorkspace({ props: { EXTENSION_ID: EXT_ID } }).gs.checkUser('nobody@school.org')), ['User found']);
});

// --- Extension pages ---------------------------------------------------------

test('extension pages only look up elements that exist', () => {
  for (const [html, js] of [['extension/popup.html', 'extension/popup.js'], ['extension/blocked.html', 'extension/blocked.js'], ['extension/blocked.html', 'extension/lib/blocked-view.js']]) {
    const ids = idsIn(read(html));
    const used = [...read(js).matchAll(/(?:\$|getElementById)\('([^']+)'\)/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(used.filter((id) => !ids.has(id)))], [], js);
  }
});

test('every file the manifest names exists', () => {
  const manifest = JSON.parse(read('extension/manifest.json'));
  const files = [manifest.background.service_worker, manifest.action.default_popup, manifest.storage.managed_schema,
    ...Object.values(manifest.icons), ...manifest.web_accessible_resources.flatMap((r) => r.resources)];
  for (const f of files) assert.doesNotThrow(() => readFileSync(new URL('../extension/' + f, import.meta.url)), f);
});

// --- Always blocked and the blocked-page preview ----------------------------

test('cleanConfig keeps always-blocked lists in the schema\'s shape', () => {
  const { gs } = fakeWorkspace();
  const clean = gs.cleanConfig({ alwaysBlockLists: [{ name: ' Games ', enabled: true, sites: ['poki.com', '*', ' '] }, { sites: 'a.com' }], alwaysBlock: ['x.com'] });
  assert.deepEqual(JSON.parse(JSON.stringify(clean.alwaysBlockLists)), [
    { name: 'Games', enabled: true, sites: ['poki.com'] },
    { name: 'List 2', enabled: false, sites: ['a.com'] },
  ]);
  assert.deepEqual(Object.keys(clean.alwaysBlockLists[0]).sort(), Object.keys(SCHEMA.properties.alwaysBlockLists.items.properties).sort());
  const read = normalizeConfig(JSON.parse(JSON.stringify(clean)));
  assert.equal(policy.alwaysBlockedBy('https://poki.com/', read), 'Games');
  assert.equal(policy.alwaysBlockedBy('https://x.com/', read), '');
  assert.equal(policy.alwaysBlockedBy('https://a.com/', read), null);
});

test('dashboard/Shared.gs is up to date with the extension (run "npm run shared")', () => {
  assert.equal(SHARED, sharedSource());
});

test('the preview runs the extension\'s own code and blocked page', () => {
  const { gs } = fakeWorkspace();
  const code = gs.getSharedCode();
  assert.equal(code.blockedHtml, read('extension/blocked.html'));
  assert.equal(code.css, read('extension/style.css'));
  const api = new Function(code.js)();
  for (const name of Object.keys(policy)) assert.equal(typeof api[name], typeof policy[name], name);
  assert.equal(typeof api.renderBlockedPage, 'function');
  const raw = { mode: 'allowlist', allow: ['wikipedia.org'], alwaysBlockLists: [{ name: 'Social media', enabled: true, sites: ['tiktok.com'] }] };
  const config = normalizeConfig(raw);
  const p = policy.effectivePolicy(config, { day: 1, minutes: 600 });
  for (const url of ['https://tiktok.com/', 'https://wikipedia.org/', 'https://example.com/']) {
    assert.deepEqual(api.explainUrl(url, p, api.normalizeConfig(raw)), policy.explainUrl(url, p, config), url);
  }
});

test('Index.html loads the shared code and has no copy of the blocked page', () => {
  assert.match(scriptOf(INDEX), /call\('getSharedCode'\)/);
  assert.match(scriptOf(INDEX), /renderBlockedPage\(/);
  assert.ok(!INDEX.includes('This site is blocked'), 'The preview must use extension/blocked.html, not a copy.');
});

// A stand-in for blocked.html's document: one plain object per id.
function fakeBlockedPage() {
  const els = {};
  for (const id of idsIn(read('extension/blocked.html'))) els[id] = { hidden: /id="(tag|next|tempAllow)"/.test('id="' + id + '"'), textContent: '' };
  return { doc: { getElementById: (id) => els[id] }, els };
}

test('the blocked page shows "Always blocked" with no way around it', () => {
  const config = normalizeConfig({
    blockMessage: 'Not during class.',
    alwaysBlockLists: [{ name: 'Games', enabled: true, sites: ['poki.com'] }],
    alwaysBlock: ['x.com'],
    schedules: [{ days: ['mon'], start: '08:00', end: '15:00', mode: 'allowlist' }],
  });
  config.overridePassword = 'set';
  const date = new Date(2026, 11, 14, 10, 0);

  let { doc, els } = fakeBlockedPage();
  assert.equal(renderBlockedPage(doc, { url: 'https://poki.com/game', config, date }), 'Games');
  assert.equal(els.tag.hidden, false);
  assert.equal(els.tag.textContent, 'Always blocked: Games');
  assert.match(els.message.textContent, /never allows/);
  assert.equal(els.retry.hidden, true);
  assert.equal(els.tempAllow.hidden, true);
  assert.equal(els.next.hidden, true);

  ({ doc, els } = fakeBlockedPage());
  assert.equal(renderBlockedPage(doc, { url: 'https://x.com/', config, date }), '');
  assert.equal(els.tag.textContent, 'Always blocked');

  ({ doc, els } = fakeBlockedPage());
  assert.equal(renderBlockedPage(doc, { url: 'https://example.com/', config, date }), null);
  assert.equal(els.tag.hidden, true);
  assert.equal(els.message.textContent, 'Not during class.');
  assert.equal(els.retry.hidden, false);
  assert.equal(els.tempAllow.hidden, false);
  assert.equal(els.siteName.textContent, 'example.com');
  assert.match(els.next.textContent, /^Access rules change /);
});
