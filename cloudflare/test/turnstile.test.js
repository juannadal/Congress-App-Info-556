// Tests for src/turnstile.js (the human-check gate). Run from cloudflare/ with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { humanGate, safeNext, passCookie, validPass, PASS_COOKIE, CHECK_PATH } from '../src/turnstile.js';

const env = { TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret', TURNSTILE_HOSTNAMES: 'congress.juannadal.com' };
const base = 'https://congress.juannadal.com';
const verify = (body) => async () => ({ json: async () => body });
const good = verify({ success: true, action: 'visit', hostname: 'congress.juannadal.com' });
const html = { Accept: 'text/html,application/xhtml+xml' };

test('gate is off without both keys', async () => {
  assert.equal(await humanGate(new Request(base + '/'), { TURNSTILE_SITE_KEY: 'x' }), null);
});
test('browser page without pass is sent to the check page', async () => {
  const r = await humanGate(new Request(base + '/?q=1', { headers: html }), env);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('Location'), CHECK_PATH + '?next=' + encodeURIComponent('/?q=1'));
});
test('websocket / script without pass gets 403', async () => {
  const r = await humanGate(new Request(base + '/_stcore/stream', { headers: { Upgrade: 'websocket' } }), env);
  assert.equal(r.status, 403);
});
test('check page shows the widget with escaped values', async () => {
  const r = await humanGate(new Request(base + CHECK_PATH + '?next=/a"b'), env);
  const t = await r.text();
  assert.equal(r.status, 200);
  assert.match(t, /data-sitekey="site"/);
  assert.match(t, /value="\/a&quot;b"/);
});
test('good token sets cookie and redirects to next', async () => {
  const body = new URLSearchParams({ 'cf-turnstile-response': 'tok', next: '/search?x=1' });
  const r = await humanGate(new Request(base + CHECK_PATH, { method: 'POST', body }), env, { fetchFn: good });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('Location'), '/search?x=1');
  const cookie = r.headers.get('Set-Cookie');
  assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
  const value = cookie.split(';')[0].split('=')[1];
  const pass = await humanGate(new Request(base + '/_stcore/stream', { headers: { Cookie: `${PASS_COOKIE}=${value}` } }), env);
  assert.equal(pass, null);
});
for (const [name, body] of [['wrong action', { success: true, action: 'x', hostname: 'congress.juannadal.com' }],
  ['wrong hostname', { success: true, action: 'visit', hostname: 'evil.com' }], ['rejected', { success: false }]]) {
  test(`${name} is refused`, async () => {
    const form = new URLSearchParams({ 'cf-turnstile-response': 'tok', next: '/' });
    const r = await humanGate(new Request(base + CHECK_PATH, { method: 'POST', body: form }), env, { fetchFn: verify(body) });
    assert.equal(r.status, 403);
    assert.equal(r.headers.get('Set-Cookie'), null);
  });
}
test('siteverify outage fails closed', async () => {
  const form = new URLSearchParams({ 'cf-turnstile-response': 'tok' });
  const r = await humanGate(new Request(base + CHECK_PATH, { method: 'POST', body: form }), env,
    { fetchFn: async () => { throw new Error('down'); } });
  assert.equal(r.status, 403);
});
test('expired or forged pass is refused', async () => {
  const c = (await passCookie('secret', 0)).split(';')[0].split('=')[1];
  assert.equal(await validPass(c, 'secret', Date.now()), false);
  const fresh = (await passCookie('other')).split(';')[0].split('=')[1];
  assert.equal(await validPass(fresh, 'secret'), false);
});
test('next must stay on this site', () => {
  for (const v of ['https://evil.com', '//evil.com', '/\\evil.com', '/\t/evil.com', '/\n/evil.com', '', null, CHECK_PATH]) assert.equal(safeNext(v), '/');
  assert.equal(safeNext('/a?b=1'), '/a?b=1');
});
