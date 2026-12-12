/* FixRankings app — vanilla JS + Supabase Auth (CDN ESM).
 *
 * Flow:
 *   1. Fetch GET /app/api/config -> { supabaseUrl, supabaseAnonKey }.
 *   2. Initialise the Supabase JS client from that config. No keys are
 *      hardcoded in this file; if /config is unavailable the app cannot
 *      start and says so.
 *   3. Restore the Supabase session. Signed-out users see the auth view.
 *   4. Signed-in users are checked via GET /app/api/me. If accessActive
 *      is false (trial expired / no subscription) they see the locked view.
 *   5. Every /app/api/* call except /config sends
 *      Authorization: Bearer <Supabase access token>.
 *
 * Referrals: ?ref= in the URL is read at sign-up time and passed as
 * user metadata ({ ref }) in the Supabase sign-up request, so the
 * backend can record it. The ref code is never stored in localStorage
 * by this app and is never displayed back beyond a generic notice.
 *
 * GitHub tokens: sent once in the POST /app/api/connections request
 * body, never stored in localStorage, never displayed back. The token
 * field is cleared immediately after submit.
 *
 * Honesty rules: scores, page counts and keyword positions are only
 * ever rendered from API responses. A null score renders as "—".
 * pagesChecked is shown exactly as reported (e.g. "1 page checked").
 * Nothing here invents data, dates or claims.
 */

import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { inject } from '@vercel/analytics';

// Initialize Vercel Web Analytics
inject();

// ---------------------------------------------------------------------------
// Constants (public checkout links only — no secrets)
// ---------------------------------------------------------------------------

const STRIPE_MONTHLY_URL = 'https://buy.stripe.com/6oU5kC2ENbbl0X1fYh5Vu01';
const STRIPE_ANNUAL_URL = 'https://buy.stripe.com/14AaEW1AJenx8pt4fz5Vu02';

const VIEWS = ['loading', 'auth', 'locked', 'dashboard', 'site', 'keywords', 'connections', 'subscription'];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let supabase = null;
let config = null;
let session = null; // Supabase session, or null
let me = null; // GET /app/api/me response, or null
let sites = []; // GET /app/api/sites response
let currentSiteId = null;
let authMode = 'signin'; // 'signin' | 'signup'

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

function showNotice(message) {
  const el = $('notice');
  el.textContent = message;
  el.hidden = false;
}

function hideNotice() {
  $('notice').hidden = true;
  $('notice').textContent = '';
}

function showError(message) {
  const el = $('errorBox');
  el.textContent = message;
  el.hidden = false;
}

function hideError() {
  $('errorBox').hidden = true;
  $('errorBox').textContent = '';
}

function showView(name) {
  for (const view of VIEWS) {
    const el = $(`view-${view}`);
    if (el) el.hidden = view !== name;
  }
  document.querySelectorAll('[data-nav]').forEach((link) => {
    link.classList.toggle('active', link.dataset.nav === name || (name === 'site' && link.dataset.nav === 'dashboard'));
  });
}

function setSignedInUI(email) {
  $('mainNav').hidden = false;
  $('userEmail').hidden = false;
  $('userEmail').textContent = email || '';
  $('signOutBtn').hidden = false;
}

function setSignedOutUI() {
  $('mainNav').hidden = true;
  $('userEmail').hidden = true;
  $('userEmail').textContent = '';
  $('signOutBtn').hidden = true;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function scoreText(value) {
  return value === null || value === undefined ? '—' : String(value);
}

// ---------------------------------------------------------------------------
// API client
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** GET /app/api/config — the only unauthenticated API call. */
async function fetchConfig() {
  const res = await fetch('/app/api/config');
  if (!res.ok) {
    throw new Error(`Could not load app configuration (HTTP ${res.status}). The server may not have the config endpoint live yet.`);
  }
  const data = await res.json();
  if (!data || !data.supabaseUrl || !data.supabaseAnonKey) {
    throw new Error('The server returned an incomplete configuration (missing Supabase URL or key).');
  }
  return data;
}

async function getAccessToken() {
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  session = data && data.session ? data.session : null;
  return session ? session.access_token : null;
}

/**
 * Authenticated API call. Throws ApiError on HTTP error.
 * 401 -> the session is invalid; the caller should show the sign-in view.
 * A 404 means the endpoint is not live yet (backend still building);
 * callers handle that as "not available yet", not as a crash.
 */
async function api(path, options = {}) {
  const token = await getAccessToken();
  const res = await fetch(path, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  if (res.status === 401) {
    throw new ApiError(401, 'Your session has expired. Please sign in again.');
  }
  if (res.status === 404) {
    throw new ApiError(404, 'This feature is not available yet — the server has not enabled it.');
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const message = (data && (data.error || data.message)) || `Request failed (HTTP ${res.status}).`;
    throw new ApiError(res.status, message);
  }
  return data;
}

async function apiMe() {
  return api('/app/api/me');
}

async function apiSites() {
  return api('/app/api/sites');
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

async function boot() {
  showView('loading');
  try {
    config = await fetchConfig();
  } catch (err) {
    showView('auth');
    setSignedOutUI();
    showError(`FixRankings could not start: ${err.message}`);
    return;
  }

  supabase = createClient(config.supabaseUrl, config.supabaseAnonKey);

  // Keep the session in sync if it changes (e.g. token refresh, sign-out elsewhere).
  supabase.auth.onAuthStateChange((_event, newSession) => {
    session = newSession;
    if (!newSession) {
      me = null;
      sites = [];
      setSignedOutUI();
      showView('auth');
    }
  });

  const { data } = await supabase.auth.getSession();
  session = data && data.session ? data.session : null;

  // Payment return: Stripe / PayPal send the user back here after checkout.
  await handlePaymentReturn();

  if (!session || !session.user) {
    setSignedOutUI();
    showAuthView();
    return;
  }

  await enterApp(session.user);
}

/** After a Stripe/PayPal checkout, verify the payment server-side, then reload access state. */
async function handlePaymentReturn() {
  const params = new URLSearchParams(window.location.search);
  const stripeSessionId = params.get('session_id');
  const paypalSubscriptionId = params.get('subscription_id');
  if (!stripeSessionId && !paypalSubscriptionId) return;
  if (!session || !session.user) {
    showNotice('Payment received — please sign in so we can confirm your subscription.');
    return;
  }
  try {
    if (stripeSessionId) {
      await api('/app/api/verify-stripe', { method: 'POST', body: JSON.stringify({ sessionId: stripeSessionId }) });
    } else if (paypalSubscriptionId) {
      await api('/app/api/verify-paypal', { method: 'POST', body: JSON.stringify({ subscriptionId: paypalSubscriptionId }) });
    }
    showNotice('Payment confirmed — checking your subscription…');
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      showError('Payment verification is not available yet — the server has not enabled it. Your payment may still have gone through; check your email receipt, then try "check my subscription" from the locked view.');
    } else {
      showError(`We could not confirm your payment yet: ${err.message}`);
    }
  } finally {
    // Clean the payment parameters out of the URL so a refresh does not re-verify.
    const url = new URL(window.location.href);
    url.searchParams.delete('session_id');
    url.searchParams.delete('subscription_id');
    window.history.replaceState({}, '', url.toString());
  }
}

/** Signed-in entry point: check access, then route. */
async function enterApp(user) {
  setSignedInUI(user && user.email);
  hideError();
  hideNotice();
  try {
    me = await apiMe();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      await signOutLocal();
      showAuthView();
      showError(err.message);
      return;
    }
    if (err instanceof ApiError && err.status === 404) {
      // /me not live yet: fall back to the dashboard and let each call
      // report its own availability. Access cannot be checked, so do not
      // lock the user out on a missing endpoint.
      showError('The account check endpoint is not live yet, so access could not be verified. Showing your dashboard; some features may report as unavailable.');
      route();
      return;
    }
    showAuthView();
    showError(`Could not load your account: ${err.message}`);
    return;
  }

  if (!me || me.accessActive !== true) {
    showLockedView(me);
    return;
  }
  route();
}

// ---------------------------------------------------------------------------
// Routing (hash-based; no page reloads)
// ---------------------------------------------------------------------------

function currentRoute() {
  const hash = window.location.hash || '#/dashboard';
  const parts = hash.replace(/^#\/?/, '').split('/');
  return { name: parts[0] || 'dashboard', param: parts[1] || null };
}

function route() {
  hideError();
  const { name, param } = currentRoute();
  if (!session || !session.user) {
    showAuthView();
    return;
  }
  if (me && me.accessActive !== true) {
    showLockedView(me);
    return;
  }
  switch (name) {
    case 'site':
      if (param) {
        currentSiteId = param;
        showSiteView(param);
      } else {
        showDashboardView();
      }
      break;
    case 'keywords':
      showKeywordsView();
      break;
    case 'connections':
      showConnectionsView();
      break;
    case 'subscription':
      showSubscriptionView();
      break;
    case 'dashboard':
    default:
      showDashboardView();
      break;
  }
}

window.addEventListener('hashchange', () => {
  if (session && session.user) route();
});

// ---------------------------------------------------------------------------
// Auth view
// ---------------------------------------------------------------------------

function referralCode() {
  const params = new URLSearchParams(window.location.search);
  const ref = params.get('ref');
  return ref ? ref.trim() : null;
}

function showAuthView() {
  setSignedOutUI();
  const ref = referralCode();
  $('refNote').hidden = !ref;
  renderAuthMode();
  showView('auth');
}

function renderAuthMode() {
  const isSignup = authMode === 'signup';
  $('authTitle').textContent = isSignup ? 'Create your account' : 'Sign in';
  $('authSubmit').textContent = isSignup ? 'Create account' : 'Sign in';
  $('authToggleText').textContent = isSignup ? 'Already have an account?' : 'New to FixRankings?';
  $('authToggleBtn').textContent = isSignup ? 'Sign in' : 'Create an account';
  $('authPassword').autocomplete = isSignup ? 'new-password' : 'current-password';
  $('authPasswordHint').hidden = !isSignup;
  $('authMessage').textContent = '';
}

$('authToggleBtn').addEventListener('click', () => {
  authMode = authMode === 'signin' ? 'signup' : 'signin';
  hideError();
  renderAuthMode();
});

$('authForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  hideError();
  const email = $('authEmail').value.trim();
  const password = $('authPassword').value;
  if (!email || !password) {
    showError('Enter your email and password.');
    return;
  }
  const submitBtn = $('authSubmit');
  submitBtn.disabled = true;
  submitBtn.textContent = authMode === 'signup' ? 'Creating account…' : 'Signing in…';
  try {
    if (authMode === 'signup') {
      const ref = referralCode();
      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: ref ? { data: { ref } } : undefined,
      });
      if (error) throw error;
      // Some Supabase projects require email confirmation: then there is
      // no session yet and the user must confirm first.
      if (data && data.session && data.session.user) {
        session = data.session;
        showNotice('Account created — welcome to FixRankings.');
        await enterApp(data.session.user);
      } else {
        $('authMessage').textContent = 'Account created. Check your email for a confirmation link, then sign in here.';
      }
    } else {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) throw error;
      session = data.session;
      await enterApp(data.session.user);
    }
  } catch (err) {
    showError(err.message || 'Sign-in failed. Check your email and password and try again.');
  } finally {
    submitBtn.disabled = false;
    renderAuthMode();
  }
});

async function signOutLocal() {
  try {
    if (supabase) await supabase.auth.signOut();
  } catch {
    // Even if sign-out fails server-side, clear the local state.
  }
  session = null;
  me = null;
  sites = [];
  currentSiteId = null;
}

async function signOut() {
  await signOutLocal();
  setSignedOutUI();
  window.location.hash = '#/dashboard';
  showAuthView();
}

$('signOutBtn').addEventListener('click', signOut);
$('lockedSignOutBtn').addEventListener('click', signOut);

// ---------------------------------------------------------------------------
// Locked view
// ---------------------------------------------------------------------------

function showLockedView(meData) {
  setSignedInUI(session && session.user ? session.user.email : '');
  const sub = meData && meData.subscription ? meData.subscription : null;
  $('lockedEmail').textContent = (meData && meData.user && meData.user.email) || (session && session.user ? session.user.email : '');
  if (sub && sub.trialEndsAt) {
    $('lockedReason').textContent = `Your free trial ended on ${formatDate(sub.trialEndsAt)} and there is no active subscription on this account. Audits, fixes and keyword tracking stay locked until a plan is active.`;
  } else if (sub && sub.status) {
    $('lockedReason').textContent = `Your subscription is ${sub.status} and there is no active access on this account. Audits, fixes and keyword tracking stay locked until a plan is active.`;
  }
  showView('locked');
}

$('refreshAccessBtn').addEventListener('click', async () => {
  hideError();
  try {
    me = await apiMe();
    if (me && me.accessActive === true) {
      showNotice('Subscription confirmed — welcome back.');
      route();
    } else {
      showLockedView(me);
      showError('No active subscription was found yet. If you have just paid, it can take a minute for the payment to be recorded — try again shortly.');
    }
  } catch (err) {
    showError(`Could not check your subscription: ${err.message}`);
  }
});

// ---------------------------------------------------------------------------
// Dashboard (sites list)
// ---------------------------------------------------------------------------

async function loadSites() {
  try {
    const data = await apiSites();
    sites = Array.isArray(data) ? data : (data && Array.isArray(data.sites) ? data.sites : []);
    return sites;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      sites = [];
      showError('The sites endpoint is not live yet — no sites can be listed. The backend needs to provide GET /app/api/sites.');
      return sites;
    }
    throw err;
  }
}

async function showDashboardView() {
  showView('dashboard');
  $('sitesList').innerHTML = '<p class="muted">Loading your sites…</p>';
  try {
    await loadSites();
  } catch (err) {
    $('sitesList').innerHTML = '<p class="muted">Your sites could not be loaded.</p>';
    showError(`Could not load your sites: ${err.message}`);
    return;
  }
  if (sites.length === 0) {
    $('sitesList').innerHTML = '<div class="card"><h2>No sites yet</h2><p>Add your first website above. Your first audit runs once the site is added — audits re-run daily after that.</p></div>';
    return;
  }
  $('sitesList').innerHTML = sites.map((site) => `
    <article class="card site-row">
      <div>
        <h2><a href="#/site/${escapeHtml(site.id)}">${escapeHtml(site.displayName || site.url)}</a></h2>
        <p class="muted small">${escapeHtml(site.url)}</p>
        <p class="muted small">Last audit: ${site.lastAuditAt ? formatDateTime(site.lastAuditAt) : 'Not audited yet'}</p>
      </div>
      <a class="btn btn-secondary" href="#/site/${escapeHtml(site.id)}">Open</a>
    </article>
  `).join('');
}

$('addSiteForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  hideError();
  const url = $('newSiteUrl').value.trim();
  if (!url) return;
  try {
    const created = await api('/app/api/sites', { method: 'POST', body: JSON.stringify({ url }) });
    $('newSiteUrl').value = '';
    showNotice('Site added. Your first audit will run shortly.');
    await loadSites();
    const newSite = created && created.id ? created : (sites.find((s) => s.url === url) || null);
    if (newSite && newSite.id) {
      window.location.hash = `#/site/${newSite.id}`;
    } else {
      showDashboardView();
    }
  } catch (err) {
    showError(`Could not add the site: ${err.message}`);
  }
});

// ---------------------------------------------------------------------------
// Site detail
// ---------------------------------------------------------------------------

async function showSiteView(siteId) {
  showView('site');
  const site = sites.find((s) => String(s.id) === String(siteId));
  if (!site) {
    // Sites may not be loaded yet (deep link / refresh): load them first.
    try {
      await loadSites();
    } catch (err) {
      showError(`Could not load your sites: ${err.message}`);
    }
  }
  const found = sites.find((s) => String(s.id) === String(siteId));
  $('siteTitle').textContent = (found && (found.displayName || found.url)) || 'Site';
  $('siteMeta').textContent = found ? found.url : `Site ID ${siteId}`;
  $('auditMeta').textContent = 'Loading latest audit…';
  setScores(null);
  $('issuesList').innerHTML = '<p class="muted">Loading issues…</p>';
  $('auditHistory').innerHTML = '<p class="muted">Loading audit history…</p>';
  await Promise.all([loadLatestAudit(siteId), loadIssues(siteId), loadAuditHistory(siteId)]);
}

function setScores(audit) {
  $('scoreOverall').textContent = audit ? scoreText(audit.overallScore) : '—';
  $('scoreSeo').textContent = audit ? scoreText(audit.seoScore) : '—';
  $('scoreAeo').textContent = audit ? scoreText(audit.aeoScore) : '—';
  $('scoreGeo').textContent = audit ? scoreText(audit.geoScore) : '—';
  $('scoreOverallNote').textContent = audit ? 'Latest audit' : 'No audit yet';
}

async function loadLatestAudit(siteId) {
  try {
    const audits = await api(`/app/api/audits?siteId=${encodeURIComponent(siteId)}`);
    const list = Array.isArray(audits) ? audits : (audits && Array.isArray(audits.audits) ? audits.audits : []);
    if (list.length === 0) {
      setScores(null);
      $('auditMeta').textContent = 'No audit has run for this site yet. Run one now, or wait for the daily audit.';
      return null;
    }
    const latest = list[0];
    setScores(latest);
    const pages = latest.pagesChecked;
    $('auditMeta').textContent = `Latest audit: ${formatDateTime(latest.createdAt || latest.auditAt || latest.checkedAt)} · ${pages === null || pages === undefined ? 'Page count not reported for this audit' : `${pages} ${pages === 1 ? 'page' : 'pages'} checked`}.`;
    return latest;
  } catch (err) {
    setScores(null);
    $('auditMeta').textContent = err instanceof ApiError && err.status === 404
      ? 'Audit history is not available yet — the server has not enabled it.'
      : `Latest audit could not be loaded: ${err.message}`;
    return null;
  }
}

async function loadAuditHistory(siteId) {
  try {
    const audits = await api(`/app/api/audits?siteId=${encodeURIComponent(siteId)}`);
    const list = Array.isArray(audits) ? audits : (audits && Array.isArray(audits.audits) ? audits.audits : []);
    if (list.length === 0) {
      $('auditHistory').innerHTML = '<p class="muted">No audits yet for this site.</p>';
      return;
    }
    $('auditHistory').innerHTML = `<table class="table"><thead><tr><th>Date</th><th>Overall</th><th>SEO</th><th>AEO</th><th>GEO</th><th>Pages checked</th></tr></thead><tbody>${
      list.map((a) => `<tr><td>${formatDateTime(a.createdAt || a.auditAt || a.checkedAt)}</td><td>${scoreText(a.overallScore)}</td><td>${scoreText(a.seoScore)}</td><td>${scoreText(a.aeoScore)}</td><td>${scoreText(a.geoScore)}</td><td>${a.pagesChecked === null || a.pagesChecked === undefined ? '—' : escapeHtml(a.pagesChecked)}</td></tr>`).join('')
    }</tbody></table>`;
  } catch (err) {
    $('auditHistory').innerHTML = '<p class="muted">Audit history is not available yet.</p>';
    if (!(err instanceof ApiError && err.status === 404)) showError(`Could not load audit history: ${err.message}`);
  }
}

async function loadIssues(siteId) {
  const status = $('issueStatusFilter').value;
  const query = status === 'all' ? '' : '&status=open';
  try {
    const issues = await api(`/app/api/issues?siteId=${encodeURIComponent(siteId)}${query}`);
    const list = Array.isArray(issues) ? issues : (issues && Array.isArray(issues.issues) ? issues.issues : []);
    if (list.length === 0) {
      $('issuesList').innerHTML = status === 'all'
        ? '<p class="muted">No issues recorded for this site.</p>'
        : '<p class="muted">No open issues — nothing needs fixing right now.</p>';
      return;
    }
    $('issuesList').innerHTML = list.map((issue) => `
      <article class="issue">
        <div class="issue-main">
          <h3>${escapeHtml(issue.title || 'Issue')}</h3>
          <p class="muted small">${escapeHtml(issue.category || '')} · ${escapeHtml(issue.url || '')}</p>
          <p>${escapeHtml(issue.detail || '')}</p>
          ${issue.fixSnippet ? `<pre class="fix-snippet">${escapeHtml(issue.fixSnippet)}</pre>` : ''}
          <p class="muted small">Status: ${escapeHtml(issue.status || 'open')}${issue.githubPrUrl ? ` · <a href="${escapeHtml(issue.githubPrUrl)}" target="_blank" rel="noopener">Pull request</a>` : ''}</p>
        </div>
        <div class="issue-actions">
          ${issue.status === 'open' || !issue.status ? `<button type="button" class="btn btn-primary" data-apply-fix="${escapeHtml(issue.id)}">Fix it for me</button>` : ''}
        </div>
      </article>
    `).join('');
    document.querySelectorAll('[data-apply-fix]').forEach((btn) => {
      btn.addEventListener('click', () => applyFix(btn.dataset.applyFix, btn));
    });
  } catch (err) {
    $('issuesList').innerHTML = '<p class="muted">Issues are not available yet.</p>';
    if (!(err instanceof ApiError && err.status === 404)) showError(`Could not load issues: ${err.message}`);
  }
}

$('issueStatusFilter').addEventListener('change', () => {
  if (currentSiteId) loadIssues(currentSiteId);
});

async function applyFix(issueId, button) {
  hideError();
  button.disabled = true;
  button.textContent = 'Applying…';
  try {
    const result = await api('/app/api/apply-fix', { method: 'POST', body: JSON.stringify({ issueId }) });
    if (result && result.prUrl) {
      showNotice(`Fix applied — pull request opened: ${result.prUrl}`);
    } else if (result && result.committed === true) {
      showNotice('Fix applied and committed.');
    } else {
      showNotice('Fix applied.');
    }
    if (currentSiteId) await loadIssues(currentSiteId);
  } catch (err) {
    showError(`Could not apply the fix: ${err.message}`);
    button.disabled = false;
    button.textContent = 'Fix it for me';
  }
}

$('applyAllBtn').addEventListener('click', async () => {
  if (!currentSiteId) return;
  hideError();
  const btn = $('applyAllBtn');
  btn.disabled = true;
  btn.textContent = 'Applying all…';
  try {
    const result = await api('/app/api/apply-all-fixes', { method: 'POST', body: JSON.stringify({ siteId: currentSiteId }) });
    const count = result && typeof result.applied === 'number' ? ` (${result.applied} applied)` : '';
    showNotice(`All open fixes applied${count}. Tomorrow's audit will confirm they landed.`);
    await loadIssues(currentSiteId);
  } catch (err) {
    showError(`Could not apply all fixes: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Fix all open issues';
  }
});

$('runAuditBtn').addEventListener('click', async () => {
  if (!currentSiteId) return;
  hideError();
  const btn = $('runAuditBtn');
  btn.disabled = true;
  btn.textContent = 'Auditing…';
  try {
    const result = await api('/app/api/run-audit', { method: 'POST', body: JSON.stringify({ siteId: currentSiteId }) });
    const audit = result && result.audit ? result.audit : null;
    if (audit) {
      setScores(audit);
      const pages = audit.pagesChecked;
      $('auditMeta').textContent = `Audit just run · ${pages === null || pages === undefined ? 'Page count not reported for this audit' : `${pages} ${pages === 1 ? 'page' : 'pages'} checked`}.`;
      showNotice('Audit complete.');
    } else {
      showNotice('Audit requested. Refresh this page in a moment to see the result.');
    }
    await Promise.all([loadIssues(currentSiteId), loadAuditHistory(currentSiteId)]);
  } catch (err) {
    showError(`Could not run the audit: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Run audit now';
  }
});

$('checkKeywordsBtn').addEventListener('click', async () => {
  if (!currentSiteId) return;
  hideError();
  try {
    await api('/app/api/check-keywords', { method: 'POST', body: JSON.stringify({ siteId: currentSiteId }) });
    showNotice('Keyword check requested — positions update shortly.');
  } catch (err) {
    showError(`Could not check keywords: ${err.message}`);
  }
});

// ---------------------------------------------------------------------------
// Keywords view
// ---------------------------------------------------------------------------

async function showKeywordsView() {
  showView('keywords');
  $('keywordsList').innerHTML = '<p class="muted">Loading keywords…</p>';
  try {
    await loadSites();
  } catch (err) {
    $('keywordsList').innerHTML = '<p class="muted">Keywords could not be loaded.</p>';
    showError(`Could not load your sites: ${err.message}`);
    return;
  }
  const select = $('keywordSiteSelect');
  if (sites.length === 0) {
    select.innerHTML = '<option value="">No sites yet</option>';
    $('keywordsList').innerHTML = '<p class="muted">Add a site first — keywords are tracked per site.</p>';
    return;
  }
  select.innerHTML = sites.map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.displayName || s.url)}</option>`).join('');
  if (currentSiteId && sites.some((s) => String(s.id) === String(currentSiteId))) {
    select.value = currentSiteId;
  }
  await loadKeywords(select.value);
}

$('keywordSiteSelect').addEventListener('change', (event) => {
  currentSiteId = event.target.value;
  loadKeywords(event.target.value);
});

async function loadKeywords(siteId) {
  if (!siteId) {
    $('keywordsList').innerHTML = '<p class="muted">Select a site to see its keywords.</p>';
    return;
  }
  $('keywordsList').innerHTML = '<p class="muted">Loading keywords…</p>';
  try {
    const data = await api(`/app/api/keywords?siteId=${encodeURIComponent(siteId)}`);
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.keywords) ? data.keywords : []);
    if (list.length === 0) {
      $('keywordsList').innerHTML = '<p class="muted">No keywords tracked for this site yet. Keywords are discovered from your site — check back after the next daily audit.</p>';
      return;
    }
    $('keywordsList').innerHTML = `<table class="table"><thead><tr><th>Keyword</th><th>Position</th><th>Last checked</th></tr></thead><tbody>${
      list.map((k) => `<tr><td>${escapeHtml(k.keyword)}</td><td>${k.position === null || k.position === undefined ? 'Not ranked yet' : escapeHtml(k.position)}</td><td>${formatDateTime(k.checkedAt)}</td></tr>`).join('')
    }</tbody></table>`;
  } catch (err) {
    $('keywordsList').innerHTML = '<p class="muted">Keywords are not available yet.</p>';
    if (!(err instanceof ApiError && err.status === 404)) showError(`Could not load keywords: ${err.message}`);
  }
}

$('keywordCheckBtn').addEventListener('click', async () => {
  const siteId = $('keywordSiteSelect').value;
  if (!siteId) return;
  hideError();
  try {
    await api('/app/api/check-keywords', { method: 'POST', body: JSON.stringify({ siteId }) });
    showNotice('Keyword check requested — positions update shortly.');
    await loadKeywords(siteId);
  } catch (err) {
    showError(`Could not check keywords: ${err.message}`);
  }
});

// ---------------------------------------------------------------------------
// Connections view
// ---------------------------------------------------------------------------

async function showConnectionsView() {
  showView('connections');
  $('connectionsList').innerHTML = '<p class="muted">Loading connections…</p>';
  try {
    const data = await api('/app/api/connections');
    const list = Array.isArray(data) ? data : (data && Array.isArray(data.connections) ? data.connections : []);
    if (list.length === 0) {
      $('connectionsList').innerHTML = '<p class="muted">No GitHub repositories connected yet. Add one below to let FixRankings apply fixes.</p>';
      return;
    }
    $('connectionsList').innerHTML = `<table class="table"><thead><tr><th>Repository</th><th>Base path</th><th>Fix mode</th></tr></thead><tbody>${
      list.map((c) => `<tr><td>${escapeHtml(c.repoOwner)}/${escapeHtml(c.repoName)}</td><td>${escapeHtml(c.basePath || '(repo root)')}</td><td>${escapeHtml(c.mode || 'review')}</td></tr>`).join('')
    }</tbody></table><p class="muted small">Tokens are never shown back here — that is by design.</p>`;
  } catch (err) {
    $('connectionsList').innerHTML = '<p class="muted">Connections are not available yet.</p>';
    if (!(err instanceof ApiError && err.status === 404)) showError(`Could not load connections: ${err.message}`);
  }
}

$('connectionForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  hideError();
  const repoOwner = $('connOwner').value.trim();
  const repoName = $('connRepo').value.trim();
  const basePath = $('connBasePath').value.trim();
  const mode = $('connMode').value;
  const token = $('connToken').value;
  if (!repoOwner || !repoName || !token) {
    showError('Repository owner, repository name and token are all required.');
    return;
  }
  try {
    await api('/app/api/connections', {
      method: 'POST',
      body: JSON.stringify({ repoOwner, repoName, basePath, mode, token }),
    });
    // The token is sent once and must not linger in the form.
    $('connToken').value = '';
    $('connOwner').value = '';
    $('connRepo').value = '';
    $('connBasePath').value = '';
    showNotice('Connection saved. Your token is stored encrypted on the server and is not shown here.');
    await showConnectionsView();
  } catch (err) {
    // Clear the token field even on failure: never leave it sitting in the form.
    $('connToken').value = '';
    showError(`Could not save the connection: ${err.message}`);
  }
});

// ---------------------------------------------------------------------------
// Subscription view
// ---------------------------------------------------------------------------

async function showSubscriptionView() {
  showView('subscription');
  $('subscriptionDetail').innerHTML = '<p class="muted">Loading subscription…</p>';
  try {
    const sub = await api('/app/api/subscription');
    const plan = sub && sub.plan ? sub.plan : '—';
    const status = sub && sub.status ? sub.status : '—';
    const access = sub && sub.accessActive === true ? 'Active — you have full access.' : 'Not active — features are locked until a plan is active.';
    $('subscriptionDetail').innerHTML = `
      <dl class="details">
        <dt>Plan</dt><dd>${escapeHtml(plan)}</dd>
        <dt>Status</dt><dd>${escapeHtml(status)}</dd>
        <dt>Access</dt><dd>${escapeHtml(access)}</dd>
        <dt>Trial ends</dt><dd>${formatDate(sub && sub.trialEndsAt)}</dd>
        <dt>Current period ends</dt><dd>${formatDate(sub && sub.currentPeriodEnd)}</dd>
      </dl>
      <p><a class="btn btn-primary" href="${STRIPE_MONTHLY_URL}">Monthly — $24.99/month</a>
      <a class="btn btn-primary" href="${STRIPE_ANNUAL_URL}">Annual — $249.99/year</a></p>`;
  } catch (err) {
    $('subscriptionDetail').innerHTML = '<p class="muted">Subscription details are not available yet.</p>';
    if (!(err instanceof ApiError && err.status === 404)) showError(`Could not load your subscription: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

boot();
