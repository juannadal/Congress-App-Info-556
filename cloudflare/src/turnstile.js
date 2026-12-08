// The "are you a person?" gate in front of the Congress search app, with Cloudflare Turnstile (added 2026-12-02).
//
// Why: congress.juannadal.com is public, and every visit wakes the Streamlit container (which costs money while it
// runs) and can spend the paid answer-model calls (Claude / Grok). Turnstile is Cloudflare's free, usually painless
// check that tells people from scripts. Because the check happens here in the Worker, a bot never reaches Streamlit:
// the container stays asleep and no paid calls are made.
//
// Why in the Worker and not in Streamlit: Streamlit draws its page in the browser and talks to Python over a
// WebSocket, so there is no simple place in the Python app to run a widget and check its token. The Worker sees every
// request first, so it can hold a small check page of its own and let only checked visitors through.
//
// How it works:
//   1. A visitor without a pass who opens a page is sent to /__human-check, a small page served by this Worker with
//      the Turnstile widget on it (always visible, so people can see what is happening).
//   2. When the widget is done, the page posts its one-time token back to /__human-check. checkToken() asks
//      Cloudflare's siteverify API whether the token is real and unused, made on one of this site's own addresses
//      (TURNSTILE_HOSTNAMES) and for this page's action ('visit'), as Cloudflare's guide advises.
//   3. If it is, the Worker sets a "pass" cookie (signed, HttpOnly, PASS_SECONDS long) and sends the visitor on to the
//      page they first asked for. Every later request (the page, its files and Streamlit's WebSocket) carries the
//      cookie and goes straight to the app.
//   4. Any other request without a valid pass (a script, a WebSocket) gets a plain 403 and never wakes the container.
//
// Turned on by the Worker secrets TURNSTILE_SITE_KEY (public; it is put in the check page) and TURNSTILE_SECRET_KEY
// (checks tokens and signs the pass cookie). Without both, the gate is off and the site works exactly as before, so
// the code can be deployed before the keys are set.
//
// Privacy: only the token goes to Cloudflare. The visitor's IP address is not sent (siteverify's remoteip is
// optional), and nothing about the check is saved.

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
// The address of the check page. The "__" prefix keeps it clear of any path Streamlit uses.
export const CHECK_PATH = '/__human-check';
export const PASS_COOKIE = 'congress_human';
// How long a pass lasts, in seconds. Longer than the capstone's 2 hours on purpose: Streamlit keeps one WebSocket
// open and reconnects it if the network drops, and a reconnect after the pass ran out would show a connection error
// in the middle of a search. 12 hours covers a working day; a copied cookie still stops working the same day.
export const PASS_SECONDS = 12 * 60 * 60;
// The action the check page gives the widget; siteverify reports it back.
export const ACTION = 'visit';
// Cloudflare's published test secret keys (always pass, always fail, "token already spent"), for local testing:
// https://developers.cloudflare.com/turnstile/troubleshooting/testing/
const TEST_SECRETS = new Set(['1x0000000000000000000000000000000AA', '2x0000000000000000000000000000000AA',
  '3x0000000000000000000000000000000AA']);
// Turnstile's own limit on a token is 2,048 characters; anything longer is not a token.
const MAX_TOKEN = 2048;
// siteverify normally answers in well under a second; don't let a slow answer hold the visitor for long.
const VERIFY_TIMEOUT_MS = 5000;

// Whether the gate is on for this deployment (both keys set).
export function humanCheckOn(env) {
  return !!(env.TURNSTILE_SECRET_KEY && env.TURNSTILE_SITE_KEY);
}

// The gate itself. Returns a Response when the Worker should answer the request itself (the check page, its form
// post, a redirect to it, or a 403), or null when the request may go on to the Streamlit app.
// fetchFn and now are for the tests; the Worker uses the global fetch and the clock.
export async function humanGate(request, env, { fetchFn = fetch, now = Date.now() } = {}) {
  if (!humanCheckOn(env)) return null;
  const url = new URL(request.url);

  if (url.pathname === CHECK_PATH) {
    if (request.method === 'POST') return handleCheckPost(request, env, { fetchFn, now });
    return checkPage(env.TURNSTILE_SITE_KEY, safeNext(url.searchParams.get('next')));
  }

  if (await validPass(readCookie(request, PASS_COOKIE), env.TURNSTILE_SECRET_KEY, now)) return null;

  // No pass. A person opening a page in the browser is sent to the check page, and comes back here afterwards.
  if (request.method === 'GET' && (request.headers.get('Accept') || '').includes('text/html')) {
    const next = safeNext(url.pathname + url.search);
    return new Response(null, {
      status: 302,
      headers: { Location: `${CHECK_PATH}?next=${encodeURIComponent(next)}`, 'Cache-Control': 'no-store' },
    });
  }
  // Anything else (a script, Streamlit's WebSocket, a file request) is refused without waking the container.
  return new Response('Please open the site in a web browser to continue.', {
    status: 403,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// The check page's form post: check the token, and on success set the pass cookie and send the visitor on.
async function handleCheckPost(request, env, { fetchFn, now }) {
  let form;
  try {
    form = await request.formData();
  } catch {
    form = new FormData();
  }
  const next = safeNext(form.get('next'));
  const result = await checkToken(String(form.get('cf-turnstile-response') || ''), env, { fetchFn });
  if (!result.ok) {
    // The reason goes to the Worker log only (`wrangler tail`), not to the visitor.
    console.log(`human check refused: ${result.reason}`);
    return checkPage(env.TURNSTILE_SITE_KEY, next, 'That check did not go through. Please try again.', 403);
  }
  // 303 makes the browser follow the redirect with a GET, so a page refresh does not post the form again.
  return new Response(null, {
    status: 303,
    headers: { Location: next, 'Set-Cookie': await passCookie(env.TURNSTILE_SECRET_KEY, now), 'Cache-Control': 'no-store' },
  });
}

// Ask Cloudflare's siteverify whether a token is genuine, unused, and made on this site for this page.
// Returns { ok: true } or { ok: false, reason }.
export async function checkToken(token, env, { fetchFn = fetch } = {}) {
  token = token.trim();
  if (!token) return { ok: false, reason: 'no token' };
  if (token.length > MAX_TOKEN) return { ok: false, reason: 'token too long' };
  const secret = env.TURNSTILE_SECRET_KEY;
  let outcome;
  try {
    const res = await fetchFn(SITEVERIFY_URL, {
      method: 'POST',
      body: new URLSearchParams({ secret, response: token }),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    outcome = await res.json();
  } catch (err) {
    // Cloudflare could not be asked. Refuse (fail closed): letting people through here would let bots in whenever
    // siteverify is slow. The page asks the visitor to try again.
    return { ok: false, reason: `siteverify failed: ${err?.message}` };
  }
  if (!outcome?.success) return { ok: false, reason: `token rejected: ${(outcome?.['error-codes'] || []).join(',')}` };
  // Cloudflare's test keys answer without an action and with hostname example.com, so these two checks are skipped
  // for them (local runs only; the real secret is never a test key).
  if (!TEST_SECRETS.has(secret)) {
    if (outcome.action !== ACTION) return { ok: false, reason: `wrong action: ${outcome.action}` };
    const hostnames = allowedHostnames(env);
    if (hostnames.length && !hostnames.includes(outcome.hostname)) return { ok: false, reason: `wrong hostname: ${outcome.hostname}` };
  }
  return { ok: true };
}

// The site addresses tokens may come from, from TURNSTILE_HOSTNAMES ("a.com, b.com"). Empty means any address.
export function allowedHostnames(env) {
  return String(env.TURNSTILE_HOSTNAMES || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
}

// Where to send the visitor after the check. Only a path on this same site is allowed ("/..." but not "//..." or
// "/\..."), so the check page can't be used to bounce people to another website. Control characters (tab, newline)
// are refused first: browsers delete them from a URL, so "/<tab>/evil.com" would turn into "//evil.com" after the check.
export function safeNext(value) {
  const v = String(value || '');
  if (/[\x00-\x1f\x7f]/.test(v)) return '/';
  if (!v.startsWith('/') || v.startsWith('//') || v.startsWith('/\\') || v.startsWith(CHECK_PATH)) return '/';
  return v;
}

// The check page: a short note and the Turnstile widget. When the widget finishes, its callback posts the form, so a
// person usually only waits a second or two. The button is there in case the browser blocks the automatic post.
function checkPage(siteKey, next, message = '', status = 200) {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Quick check</title>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; min-height: 100vh;
         display: flex; align-items: center; justify-content: center; background: #f7f7f8; color: #1f2328; }
  main { max-width: 26rem; margin: 1rem; padding: 2rem; background: #fff; border-radius: 12px;
         box-shadow: 0 1px 4px rgba(0,0,0,.08); text-align: center; }
  h1 { font-size: 1.3rem; margin: 0 0 .5rem; }
  p { line-height: 1.5; margin: 0 0 1rem; }
  .error { color: #b42318; }
  button { margin-top: 1rem; padding: .5rem 1.2rem; font-size: 1rem; border-radius: 8px; border: 1px solid #ccc;
           background: #fff; cursor: pointer; }
  @media (prefers-color-scheme: dark) {
    body { background: #16181d; color: #e6e6e6; } main { background: #22252b; box-shadow: none; }
    .error { color: #ff8a80; } button { background: #2c3038; color: #e6e6e6; border-color: #444; }
  }
</style>
</head>
<body>
<main>
  <h1>119th Congress Member Search</h1>
  <p>Checking that you are a person, not a bot. This usually takes a second.</p>
  ${message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : ''}
  <form id="check" method="POST" action="${CHECK_PATH}">
    <input type="hidden" name="next" value="${escapeHtml(next)}">
    <div class="cf-turnstile" data-sitekey="${escapeHtml(siteKey)}" data-action="${ACTION}" data-callback="humanDone"></div>
    <noscript><p class="error">Please turn on JavaScript to continue.</p></noscript>
    <button type="submit">Continue</button>
  </form>
</main>
<script>
  // Called by the widget with its token once the check passes; the token is already in the form, so just send it.
  function humanDone() { document.getElementById('check').submit(); }
</script>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// Make text safe to put inside HTML (the site key, the return path, the message).
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// A new pass cookie: "<expiry in seconds>.<signature>". The signature (HMAC-SHA256 with the Turnstile secret) means
// the cookie cannot be made up or have its expiry changed without the secret. HttpOnly: page scripts can't read it.
// Secure: sent only over https. SameSite=Lax (not Strict): a visitor with a pass who follows a link to the site from
// email or LinkedIn is not checked again. Path=/: the whole site (pages, files, WebSocket) needs it.
export async function passCookie(secret, now = Date.now()) {
  const expires = Math.floor(now / 1000) + PASS_SECONDS;
  const value = `${expires}.${await sign(secret, String(expires))}`;
  return `${PASS_COOKIE}=${value}; Max-Age=${PASS_SECONDS}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

// Whether a pass cookie's value is genuine and not expired.
export async function validPass(value, secret, now = Date.now()) {
  const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(value || '');
  if (!m) return false;
  if (Number(m[1]) * 1000 <= now) return false;
  return safeEqual(await sign(secret, m[1]), m[2]);
}

// HMAC-SHA256 of message with key, as hex. The "pass:" prefix keeps these signatures apart from any other use of the
// same secret.
async function sign(key, message) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' },
    false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(`pass:${message}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Compare two strings in time that doesn't depend on where they differ, so a signature can't be guessed bit by bit
// from how fast the Worker answers.
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// One cookie's value from the request's Cookie header, or null.
export function readCookie(request, name) {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}
