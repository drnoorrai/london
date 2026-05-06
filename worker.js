// ============================================================================
// Bets — Cloudflare Worker (REST API on Hono, D1-backed)
// ============================================================================
// Routes:
//   GET   /api/auth/google/start     start Google OAuth
//   GET   /api/auth/google/callback  finish Google OAuth, create app session
//   POST  /api/auth/logout           clear the app session
//   POST  /api/auth/create           (auth) start a fresh workspace
//   POST  /api/auth/claim            (auth) claim an invite
//   POST  /api/auth/invite     (auth) create a one-time invite link
//   POST  /api/access/request  request access from an invite link
//   GET   /api/me              (auth) current user, workspace, members
//   GET   /api/bets            (auth) all bets in workspace
//   GET   /api/changes?since=  (auth) bets updated after a timestamp
//   POST  /api/bets            (auth) create a bet
//   PATCH /api/bets/:id        (auth) update a bet
//   DELETE /api/bets/:id       (auth) soft-delete a bet
// Static assets at any other path are served from /public via the [assets] binding.
// ============================================================================

import { Hono } from 'hono';
import { cors } from 'hono/cors';

const app = new Hono();

app.use('/api/*', cors({
  origin: (o) => o, // single-origin in production, permissive for dev
  allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
  maxAge: 86400,
}));

// ---------- helpers ----------

const now = () => Date.now();
const uid = () => crypto.randomUUID();
const longToken = () => crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const FREE_WORKSPACE_LIMIT = 2;
const SESSION_COOKIE = 'rai_bets_session';
const WORKSPACE_COOKIE = 'rai_bets_workspace';
const OAUTH_STATE_COOKIE = 'rai_bets_oauth_state';

const STAGES = ['triage', 'exploring', 'committed', 'in_flight', 'shipped', 'archive'];
const CONVICTIONS = ['high', 'medium', 'speculative'];
const ROLES = ['owner', 'moderator', 'member'];
const INVITE_POLICIES = ['anyone', 'moderators', 'owners'];
const EDIT_POLICIES = ['workspace', 'creator', 'assigned', 'locked'];
const DEFAULT_TAGS = [
  ['orchards', 'Orchards', '#ea580c'],
  ['rai', 'Rai', '#7c3aed'],
  ['podcast', 'Podcast', '#0891b2'],
  ['infra', 'Infra', '#525252'],
  ['clinical', 'Clinical', '#0d9488'],
];

function bad(c, msg, status = 400) {
  return c.json({ error: msg }, status);
}

function parseCookies(header = '') {
  return Object.fromEntries(
    header.split(';')
      .map(v => v.trim())
      .filter(Boolean)
      .map(v => {
        const i = v.indexOf('=');
        return i === -1 ? [v, ''] : [v.slice(0, i), decodeURIComponent(v.slice(i + 1))];
      })
  );
}

function getCookie(c, name) {
  return parseCookies(c.req.header('Cookie') || '')[name];
}

function setCookie(c, name, value, maxAgeSeconds) {
  const secure = new URL(c.req.url).protocol === 'https:';
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  c.header('Set-Cookie', parts.join('; '), { append: true });
}

function clearCookie(c, name) {
  const secure = new URL(c.req.url).protocol === 'https:';
  const parts = [
    `${name}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  c.header('Set-Cookie', parts.join('; '), { append: true });
}

function hex(buffer) {
  return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(value) {
  const bytes = new TextEncoder().encode(value);
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

function safeNext(raw) {
  if (!raw || typeof raw !== 'string') return '/';
  try {
    const u = new URL(raw, 'https://local');
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return '/';
  }
}

function initialFromName(name, email) {
  const source = (name || email || '?').trim();
  return source.slice(0, 1).toUpperCase();
}

function testUserEmails(c) {
  return String(c.env.TEST_USER_EMAILS || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
}

function isAllowedTestUser(c, email) {
  const allowed = testUserEmails(c);
  if (!allowed.length) return true;
  return allowed.includes(String(email || '').toLowerCase());
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
}

function adminEmails(c) {
  return String(c.env.ADMIN_EMAILS || c.env.ACCESS_REQUEST_NOTIFY_EMAIL || c.env.NOTIFY_EMAIL || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
}

function isAdmin(c, user) {
  const admins = adminEmails(c);
  return admins.length > 0 && admins.includes(String(user?.email || '').toLowerCase());
}

function tagKey(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
}

async function ensureWorkspaceTags(c, workspaceId, userId) {
  const existing = await c.env.DB.prepare(`
    SELECT COUNT(*) AS count FROM workspace_tags WHERE workspace_id = ? AND archived_at IS NULL
  `).bind(workspaceId).first();
  if ((existing?.count || 0) > 0) return;
  const t = now();
  await c.env.DB.batch(DEFAULT_TAGS.map((tag, i) =>
    c.env.DB.prepare(`
      INSERT INTO workspace_tags (id, workspace_id, key, name, color, sort_order, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(uid(), workspaceId, tag[0], tag[1], tag[2], i, userId, t)
  ));
}

async function tagsForWorkspace(c, workspaceId, userId) {
  await ensureWorkspaceTags(c, workspaceId, userId);
  const workspaceTags = await c.env.DB.prepare(`
    SELECT id, key, name, color, sort_order
    FROM workspace_tags
    WHERE workspace_id = ? AND archived_at IS NULL
    ORDER BY sort_order ASC, created_at ASC
  `).bind(workspaceId).all();
  const personalTags = await c.env.DB.prepare(`
    SELECT id, key, name, color
    FROM personal_tags
    WHERE user_id = ? AND archived_at IS NULL
    ORDER BY created_at ASC
  `).bind(userId).all();
  return { workspaceTags: workspaceTags.results || [], personalTags: personalTags.results || [] };
}

async function attachPersonalTags(c, bets, userId, workspaceId) {
  if (!bets.length) return bets;
  const rows = await c.env.DB.prepare(`
    SELECT bpt.bet_id, pt.id, pt.key, pt.name, pt.color
    FROM bet_personal_tags bpt
    JOIN personal_tags pt ON pt.id = bpt.personal_tag_id
    JOIN bets b ON b.id = bpt.bet_id
    WHERE bpt.user_id = ? AND b.workspace_id = ? AND pt.archived_at IS NULL
  `).bind(userId, workspaceId).all();
  const byBet = new Map();
  for (const row of rows.results || []) {
    const list = byBet.get(row.bet_id) || [];
    list.push({ id: row.id, key: row.key, name: row.name, color: row.color });
    byBet.set(row.bet_id, list);
  }
  return bets.map(b => ({ ...b, personal_tags: byBet.get(b.id) || [] }));
}

async function notifyAccessRequest(c, request) {
  const apiKey = c.env.RESEND_API_KEY;
  const to = c.env.ACCESS_REQUEST_NOTIFY_EMAIL || c.env.NOTIFY_EMAIL;
  if (!apiKey || !to) return false;

  const from = c.env.EMAIL_FROM || 'Bets <onboarding@resend.dev>';
  const subject = `Bets access request: ${request.email}`;
  const text = [
    `${request.email} requested access to Bets.`,
    '',
    `Workspace: ${request.workspaceName || request.workspaceId || 'unknown'}`,
    `Invite token: ${request.inviteToken || 'not provided'}`,
    `Requested at: ${new Date(request.createdAt).toISOString()}`,
  ].join('\n');

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from, to, subject, text }),
  });
  return res.ok;
}

async function getWorkspaceForUser(c, userId, requestedWorkspaceId) {
  if (requestedWorkspaceId) {
    const selected = await c.env.DB.prepare(`
      SELECT w.id, w.name, w.invite_policy, m.role
      FROM workspace_members m
      JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = ? AND m.workspace_id = ?
    `).bind(userId, requestedWorkspaceId).first();
    if (selected) return selected;
  }

  return c.env.DB.prepare(`
    SELECT w.id, w.name, w.invite_policy, m.role
    FROM workspace_members m
    JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.user_id = ?
    ORDER BY m.joined_at ASC
    LIMIT 1
  `).bind(userId).first();
}

function validateBetInput(body, partial = false) {
  const errors = [];
  if (!partial || 'title' in body) {
    if (!body.title || typeof body.title !== 'string' || body.title.length > 200) {
      errors.push('title required, max 200 chars');
    }
  }
  if ('stage' in body && !STAGES.includes(body.stage)) errors.push('invalid stage');
  if ('conviction' in body && !CONVICTIONS.includes(body.conviction)) errors.push('invalid conviction');
  if ('edit_policy' in body && !EDIT_POLICIES.includes(body.edit_policy)) errors.push('invalid edit policy');
  if ('why' in body && body.why && body.why.length > 500) errors.push('why too long');
  if ('learning' in body && body.learning && body.learning.length > 1000) errors.push('learning too long');
  if ('deadline' in body && body.deadline && !/^\d{4}-\d{2}-\d{2}$/.test(body.deadline)) {
    errors.push('deadline must be YYYY-MM-DD');
  }
  return errors;
}

// ---------- auth middleware ----------

async function auth(c, next) {
  const sessionToken = getCookie(c, SESSION_COOKIE);
  if (sessionToken) {
    const tokenHash = await sha256(sessionToken);
    const row = await c.env.DB.prepare(`
      SELECT u.id AS user_id, u.name, u.initial, u.email, u.avatar_url, s.expires_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
    `).bind(tokenHash, now()).first();

    if (row) {
      const workspace = await getWorkspaceForUser(c, row.user_id, getCookie(c, WORKSPACE_COOKIE));
      c.executionCtx.waitUntil(
        c.env.DB.prepare('UPDATE sessions SET last_used = ? WHERE token_hash = ?')
          .bind(now(), tokenHash).run().catch(() => {})
      );
      c.set('user', {
        id: row.user_id,
        name: row.name,
        initial: row.initial,
        email: row.email,
        avatarUrl: row.avatar_url,
        workspaceId: workspace?.id || null,
        workspaceRole: workspace?.role || null,
        workspaceInvitePolicy: workspace?.invite_policy || 'anyone',
      });
      await next();
      return;
    }
  }

  const header = c.req.header('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return bad(c, 'unauthorized', 401);

  const row = await c.env.DB.prepare(`
    SELECT u.id AS user_id, u.name, u.initial,
           t.workspace_id
    FROM auth_tokens t
    JOIN users u ON u.id = t.user_id
    WHERE t.token = ?
  `).bind(token).first();

  if (!row) return bad(c, 'invalid token', 401);

  // touch last_used (non-blocking)
  c.executionCtx.waitUntil(
    c.env.DB.prepare('UPDATE auth_tokens SET last_used = ? WHERE token = ?')
      .bind(now(), token).run().catch(() => {})
  );

  c.set('user', {
    id: row.user_id,
    name: row.name,
    initial: row.initial,
    workspaceId: row.workspace_id,
  });
  await next();
}

function requireWorkspace(c) {
  const user = c.get('user');
  if (!user?.workspaceId) return null;
  return user;
}

function canManageWorkspace(user) {
  return user?.workspaceRole === 'owner' || user?.workspaceRole === 'moderator';
}

function canManageMembers(user) {
  return user?.workspaceRole === 'owner';
}

function canInvite(user) {
  if (!user?.workspaceId) return false;
  if (user.workspaceInvitePolicy === 'anyone') return true;
  if (user.workspaceInvitePolicy === 'moderators') return user.workspaceRole === 'owner' || user.workspaceRole === 'moderator';
  if (user.workspaceInvitePolicy === 'owners') return user.workspaceRole === 'owner';
  return false;
}

function canEditBet(user, bet) {
  if (!user || !bet) return false;
  if (user.workspaceRole === 'owner' || user.workspaceRole === 'moderator') return true;
  const policy = bet.edit_policy || 'workspace';
  if (policy === 'workspace') return true;
  if (policy === 'creator') return bet.created_by === user.id;
  if (policy === 'assigned') return bet.created_by === user.id || bet.dri === user.id;
  if (policy === 'locked') return false;
  return false;
}

// ============================================================================
// AUTH
// ============================================================================

app.get('/api/auth/google/start', async (c) => {
  const clientId = c.env.GOOGLE_CLIENT_ID;
  if (!clientId) return bad(c, 'Google auth is not configured', 500);

  const origin = new URL(c.req.url).origin;
  const redirectUri = `${origin}/api/auth/google/callback`;
  const state = longToken();
  const next = safeNext(c.req.query('next') || '/');
  setCookie(c, OAUTH_STATE_COOKIE, JSON.stringify({ state, next }), 10 * 60);

  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', state);
  url.searchParams.set('prompt', 'select_account');

  return c.redirect(url.toString(), 302);
});

app.get('/api/auth/google/callback', async (c) => {
  const clientId = c.env.GOOGLE_CLIENT_ID;
  const clientSecret = c.env.GOOGLE_CLIENT_SECRET;
  if (!clientId || !clientSecret) return bad(c, 'Google auth is not configured', 500);

  const code = c.req.query('code');
  const state = c.req.query('state');
  const storedRaw = getCookie(c, OAUTH_STATE_COOKIE);
  clearCookie(c, OAUTH_STATE_COOKIE);
  if (!code || !state || !storedRaw) return bad(c, 'invalid OAuth callback', 400);

  let stored;
  try { stored = JSON.parse(storedRaw); } catch { return bad(c, 'invalid OAuth state', 400); }
  if (stored.state !== state) return bad(c, 'invalid OAuth state', 400);

  const origin = new URL(c.req.url).origin;
  const redirectUri = `${origin}/api/auth/google/callback`;
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  if (!tokenRes.ok) {
    const detail = await tokenRes.json().catch(() => ({}));
    console.warn('Google token exchange failed', {
      status: tokenRes.status,
      error: detail.error,
      description: detail.error_description,
    });
    return c.json({
      error: 'Google token exchange failed',
      googleError: detail.error || 'unknown_error',
      googleErrorDescription: detail.error_description || 'No detail returned by Google',
    }, 401);
  }
  const tokens = await tokenRes.json();

  const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  if (!profileRes.ok) return bad(c, 'Google profile lookup failed', 401);
  const profile = await profileRes.json();
  if (!profile.sub || !profile.email || profile.email_verified === false || profile.email_verified === 'false') {
    return bad(c, 'Google account email must be verified', 401);
  }
  if (!isAllowedTestUser(c, profile.email)) {
    const params = new URLSearchParams(String(stored.next || '').split('?')[1] || '');
    const inviteToken = params.get('invite');
    c.executionCtx.waitUntil(recordAccessRequest(c, {
      email: profile.email,
      inviteToken,
      source: 'google_callback',
    }).catch(() => {}));
    return bad(c, 'This Google account is not on the Bets test user list yet. Your access request has been recorded.', 403);
  }

  const t = now();
  let user = await c.env.DB.prepare('SELECT * FROM users WHERE google_sub = ?')
    .bind(profile.sub).first();

  if (!user) {
    const existing = await c.env.DB.prepare('SELECT * FROM users WHERE email = ?')
      .bind(profile.email).first();
    if (existing && !existing.google_sub) {
      await c.env.DB.prepare(`
        UPDATE users
        SET google_sub = ?, email_verified_at = ?, avatar_url = ?, updated_at = ?
        WHERE id = ?
      `).bind(profile.sub, t, profile.picture || null, t, existing.id).run();
      user = { ...existing, google_sub: profile.sub, email_verified_at: t, avatar_url: profile.picture || null };
    } else {
      const userId = uid();
      await c.env.DB.prepare(`
        INSERT INTO users (id, google_sub, email, name, initial, avatar_url, email_verified_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        userId,
        profile.sub,
        profile.email,
        profile.name || profile.email,
        initialFromName(profile.name, profile.email),
        profile.picture || null,
        t,
        t,
        t
      ).run();
      user = { id: userId };
    }
  } else {
    await c.env.DB.prepare(`
      UPDATE users
      SET email = ?, name = ?, avatar_url = ?, email_verified_at = ?, updated_at = ?
      WHERE id = ?
    `).bind(
      profile.email,
      profile.name || user.name,
      profile.picture || user.avatar_url || null,
      t,
      t,
      user.id
    ).run();
  }

  const sessionToken = longToken();
  await c.env.DB.prepare(`
    INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_used)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(uid(), user.id, await sha256(sessionToken), t, t + SESSION_TTL_MS, t).run();
  setCookie(c, SESSION_COOKIE, sessionToken, SESSION_TTL_MS / 1000);

  return c.redirect(safeNext(stored.next), 302);
});

app.post('/api/auth/logout', auth, async (c) => {
  const sessionToken = getCookie(c, SESSION_COOKIE);
  if (sessionToken) {
    await c.env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE token_hash = ?')
      .bind(now(), await sha256(sessionToken)).run();
  }
  clearCookie(c, SESSION_COOKIE);
  clearCookie(c, WORKSPACE_COOKIE);
  return c.json({ ok: true });
});

// Create a brand-new workspace. Caller becomes owner.
app.post('/api/auth/create', auth, async (c) => {
  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }
  const { workspaceName } = body || {};
  if (!workspaceName) return bad(c, 'workspaceName required');
  if (workspaceName.trim().length > 80) return bad(c, 'workspaceName too long');

  const user = c.get('user');
  const owned = await c.env.DB.prepare(`
    SELECT COUNT(*) AS count FROM workspaces WHERE created_by = ?
  `).bind(user.id).first();
  if ((owned?.count || 0) >= FREE_WORKSPACE_LIMIT) {
    return c.json({
      error: `Test users can create ${FREE_WORKSPACE_LIMIT} workspaces for now.`,
      code: 'workspace_limit_reached',
      limit: FREE_WORKSPACE_LIMIT,
    }, 402);
  }

  const workspaceId = uid();
  const t = now();

  await c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO workspaces (id, name, invite_policy, created_at, created_by) VALUES (?, ?, ?, ?, ?)')
      .bind(workspaceId, workspaceName.trim(), 'anyone', t, user.id),
    c.env.DB.prepare('INSERT INTO workspace_members (workspace_id, user_id, role, joined_at) VALUES (?, ?, ?, ?)')
      .bind(workspaceId, user.id, 'owner', t),
  ]);
  await ensureWorkspaceTags(c, workspaceId, user.id);
  setCookie(c, WORKSPACE_COOKIE, workspaceId, SESSION_TTL_MS / 1000);

  return c.json({
    user: { id: user.id, name: user.name, initial: user.initial },
    workspaceId,
    workspaceName,
  });
});

async function recordAccessRequest(c, { email, inviteToken, source }) {
  const t = now();
  let invite = null;
  if (inviteToken) {
    invite = await c.env.DB.prepare(`
      SELECT i.workspace_id, w.name AS workspace_name
      FROM invites i
      JOIN workspaces w ON w.id = i.workspace_id
      WHERE i.token = ? AND i.expires_at > ?
    `).bind(inviteToken, t).first();
  }

  const id = uid();
  await c.env.DB.prepare(`
    INSERT INTO access_requests (id, email, invite_token, workspace_id, source, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(id, email.toLowerCase(), inviteToken || null, invite?.workspace_id || null, source || 'invite_form', t).run();

  const emailed = await notifyAccessRequest(c, {
    email,
    inviteToken,
    workspaceId: invite?.workspace_id,
    workspaceName: invite?.workspace_name,
    createdAt: t,
  }).catch(() => false);

  if (emailed) {
    await c.env.DB.prepare('UPDATE access_requests SET emailed_at = ? WHERE id = ?')
      .bind(now(), id).run();
  }

  return { id, emailed };
}

app.post('/api/access/request', async (c) => {
  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }
  const email = String(body?.email || '').trim().toLowerCase();
  const inviteToken = String(body?.inviteToken || '').trim();
  if (!validEmail(email)) return bad(c, 'valid email required');
  if (!inviteToken) return bad(c, 'invite token required');
  const invite = await c.env.DB.prepare(`
    SELECT token FROM invites WHERE token = ? AND expires_at > ?
  `).bind(inviteToken, now()).first();
  if (!invite) return bad(c, 'invalid or expired invite', 404);

  const request = await recordAccessRequest(c, { email, inviteToken, source: 'invite_form' });
  return c.json({
    ok: true,
    emailed: request.emailed,
    message: 'Access request recorded',
  });
});

app.post('/api/workspaces/:id/select', auth, async (c) => {
  const user = c.get('user');
  const workspaceId = c.req.param('id');
  const row = await c.env.DB.prepare(`
    SELECT w.id, w.name, w.invite_policy, m.role
    FROM workspace_members m
    JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.user_id = ? AND m.workspace_id = ?
  `).bind(user.id, workspaceId).first();
  if (!row) return bad(c, 'workspace not found', 404);

  setCookie(c, WORKSPACE_COOKIE, workspaceId, SESSION_TTL_MS / 1000);
  return c.json({ workspace: { id: row.id, name: row.name, role: row.role, invitePolicy: row.invite_policy } });
});

app.patch('/api/workspaces/:id', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  const workspaceId = c.req.param('id');
  if (workspaceId !== user.workspaceId) return bad(c, 'forbidden', 403);
  if (!canManageWorkspace(user)) return bad(c, 'only owners and moderators can update workspace settings', 403);

  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }
  const sets = [];
  const vals = [];
  if ('name' in body) {
    const name = String(body?.name || '').trim();
    if (!name) return bad(c, 'name required');
    if (name.length > 80) return bad(c, 'name too long');
    sets.push('name = ?');
    vals.push(name);
  }
  if ('invitePolicy' in body) {
    if (!INVITE_POLICIES.includes(body.invitePolicy)) return bad(c, 'invalid invite policy');
    sets.push('invite_policy = ?');
    vals.push(body.invitePolicy);
  }
  if (!sets.length) return bad(c, 'no fields to update');

  vals.push(workspaceId);
  await c.env.DB.prepare(`UPDATE workspaces SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...vals).run();
  const ws = await c.env.DB.prepare('SELECT id, name, invite_policy FROM workspaces WHERE id = ?')
    .bind(workspaceId).first();
  return c.json({ workspace: { id: ws.id, name: ws.name, invitePolicy: ws.invite_policy } });
});

app.patch('/api/workspaces/:id/members/:memberId', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  const workspaceId = c.req.param('id');
  const memberId = c.req.param('memberId');
  if (workspaceId !== user.workspaceId) return bad(c, 'forbidden', 403);
  if (!canManageMembers(user)) return bad(c, 'only owners can update member roles', 403);
  if (memberId === user.id) return bad(c, 'owners cannot change their own role', 400);

  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }
  const role = String(body?.role || '').trim();
  if (!ROLES.includes(role)) return bad(c, 'invalid role');
  if (role === 'owner') return bad(c, 'promoting additional owners is not available yet', 400);

  const target = await c.env.DB.prepare(`
    SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?
  `).bind(workspaceId, memberId).first();
  if (!target) return bad(c, 'member not found', 404);
  if (target.role === 'owner') return bad(c, 'cannot change another owner role yet', 400);

  await c.env.DB.prepare(`
    UPDATE workspace_members SET role = ? WHERE workspace_id = ? AND user_id = ?
  `).bind(role, workspaceId, memberId).run();
  return c.json({ member: { id: memberId, role } });
});

app.post('/api/workspaces/:id/leave', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  const workspaceId = c.req.param('id');
  if (workspaceId !== user.workspaceId) return bad(c, 'forbidden', 403);
  if (user.workspaceRole === 'owner') {
    const ownerCount = await c.env.DB.prepare(`
      SELECT COUNT(*) AS count FROM workspace_members WHERE workspace_id = ? AND role = 'owner'
    `).bind(workspaceId).first();
    if ((ownerCount?.count || 0) <= 1) return bad(c, 'the only owner cannot leave this workspace', 400);
  }
  await c.env.DB.prepare('DELETE FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .bind(workspaceId, user.id).run();
  clearCookie(c, WORKSPACE_COOKIE);
  return c.json({ ok: true });
});

app.get('/api/admin/access-requests', auth, async (c) => {
  const user = c.get('user');
  if (!isAdmin(c, user)) return bad(c, 'forbidden', 403);
  const rows = await c.env.DB.prepare(`
    SELECT ar.id, ar.email, ar.invite_token, ar.workspace_id, ar.source, ar.created_at, ar.emailed_at,
           w.name AS workspace_name
    FROM access_requests ar
    LEFT JOIN workspaces w ON w.id = ar.workspace_id
    ORDER BY ar.created_at DESC
    LIMIT 50
  `).all();
  return c.json({ requests: rows.results || [], testUsers: testUserEmails(c) });
});

app.get('/api/tags', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  return c.json(await tagsForWorkspace(c, user.workspaceId, user.id));
});

app.post('/api/workspace-tags', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  if (!canManageWorkspace(user)) return bad(c, 'only owners and moderators can manage workspace tags', 403);
  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }
  const name = String(body?.name || '').trim();
  const color = String(body?.color || '#525252').trim();
  const key = tagKey(body?.key || name);
  if (!name || !key) return bad(c, 'tag name required');
  if (name.length > 40) return bad(c, 'tag name too long');
  const t = now();
  await c.env.DB.prepare(`
    INSERT INTO workspace_tags (id, workspace_id, key, name, color, sort_order, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(uid(), user.workspaceId, key, name, color, t, user.id, t).run();
  return c.json(await tagsForWorkspace(c, user.workspaceId, user.id));
});

app.patch('/api/workspace-tags/:id', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  if (!canManageWorkspace(user)) return bad(c, 'only owners and moderators can manage workspace tags', 403);
  const tagId = c.req.param('id');
  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }
  const sets = [];
  const vals = [];
  if ('name' in body) {
    const name = String(body?.name || '').trim();
    if (!name) return bad(c, 'tag name required');
    if (name.length > 40) return bad(c, 'tag name too long');
    sets.push('name = ?');
    vals.push(name);
  }
  if ('color' in body) {
    const color = String(body?.color || '').trim();
    if (!/^#[0-9a-fA-F]{6}$/.test(color)) return bad(c, 'invalid tag color');
    sets.push('color = ?');
    vals.push(color);
  }
  if (!sets.length) return bad(c, 'no fields to update');
  vals.push(tagId, user.workspaceId);
  const result = await c.env.DB.prepare(`
    UPDATE workspace_tags SET ${sets.join(', ')}
    WHERE id = ? AND workspace_id = ? AND archived_at IS NULL
  `).bind(...vals).run();
  if (!result.meta.changes) return bad(c, 'tag not found', 404);
  return c.json(await tagsForWorkspace(c, user.workspaceId, user.id));
});

app.post('/api/personal-tags', auth, async (c) => {
  const user = c.get('user');
  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }
  const name = String(body?.name || '').trim();
  const color = String(body?.color || '#18181b').trim();
  const key = tagKey(body?.key || name);
  if (!name || !key) return bad(c, 'tag name required');
  if (name.length > 40) return bad(c, 'tag name too long');
  const t = now();
  await c.env.DB.prepare(`
    INSERT INTO personal_tags (id, user_id, key, name, color, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(uid(), user.id, key, name, color, t).run();
  const workspaceId = c.get('user')?.workspaceId;
  return c.json(workspaceId ? await tagsForWorkspace(c, workspaceId, user.id) : { personalTags: [] });
});

// Authed: create an invite link
app.post('/api/auth/invite', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  if (!canInvite(user)) return bad(c, 'you do not have permission to invite members', 403);
  const inviteToken = longToken();
  const t = now();

  await c.env.DB.prepare(`
    INSERT INTO invites (token, workspace_id, created_by, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).bind(inviteToken, user.workspaceId, user.id, t, t + INVITE_TTL_MS).run();

  return c.json({ inviteToken, expiresAt: t + INVITE_TTL_MS });
});

// Claim an invite. Caller becomes a member.
app.post('/api/auth/claim', auth, async (c) => {
  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }
  const { inviteToken } = body || {};
  if (!inviteToken) return bad(c, 'inviteToken required');

  const invite = await c.env.DB.prepare(`
    SELECT * FROM invites
    WHERE token = ? AND used_at IS NULL AND expires_at > ?
  `).bind(inviteToken, now()).first();
  if (!invite) return bad(c, 'invalid, used, or expired invite', 404);

  const user = c.get('user');
  const t = now();

  await c.env.DB.batch([
    c.env.DB.prepare(`
      INSERT OR REPLACE INTO workspace_members (workspace_id, user_id, role, joined_at)
      VALUES (?, ?, ?, ?)
    `).bind(invite.workspace_id, user.id, 'member', t),
    c.env.DB.prepare('UPDATE invites SET used_at = ? WHERE token = ?').bind(t, inviteToken),
  ]);
  setCookie(c, WORKSPACE_COOKIE, invite.workspace_id, SESSION_TTL_MS / 1000);

  const ws = await c.env.DB.prepare('SELECT name FROM workspaces WHERE id = ?')
    .bind(invite.workspace_id).first();

  return c.json({
    user: { id: user.id, name: user.name, initial: user.initial },
    workspaceId: invite.workspace_id,
    workspaceName: ws?.name,
  });
});

// ============================================================================
// ME
// ============================================================================

app.get('/api/me', auth, async (c) => {
  const user = c.get('user');
  const workspaces = await c.env.DB.prepare(`
    SELECT w.id, w.name, w.invite_policy, m.role
    FROM workspace_members m
    JOIN workspaces w ON w.id = m.workspace_id
    WHERE m.user_id = ?
    ORDER BY m.joined_at ASC
  `).bind(user.id).all();

  if (!user.workspaceId) {
    return c.json({
      user: { id: user.id, name: user.name, initial: user.initial, email: user.email, avatarUrl: user.avatarUrl },
      workspace: null,
      workspaces: workspaces.results || [],
      members: [],
    });
  }

  const ws = await c.env.DB.prepare('SELECT id, name, invite_policy FROM workspaces WHERE id = ?')
    .bind(user.workspaceId).first();
  const members = await c.env.DB.prepare(`
    SELECT u.id, u.name, u.initial, m.role
    FROM workspace_members m
    JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = ?
    ORDER BY m.joined_at ASC
  `).bind(user.workspaceId).all();

  return c.json({
    user: { id: user.id, name: user.name, initial: user.initial, email: user.email, avatarUrl: user.avatarUrl },
    workspace: { id: ws?.id, name: ws?.name, role: user.workspaceRole, invitePolicy: ws?.invite_policy || 'anyone' },
    workspaces: workspaces.results || [],
    members: members.results || [],
    ...(await tagsForWorkspace(c, user.workspaceId, user.id)),
    isAdmin: isAdmin(c, user),
  });
});

// ============================================================================
// BETS
// ============================================================================

app.get('/api/bets', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  const result = await c.env.DB.prepare(`
    SELECT * FROM bets
    WHERE workspace_id = ? AND deleted_at IS NULL
    ORDER BY updated_at DESC
  `).bind(user.workspaceId).all();
  const bets = await attachPersonalTags(c, result.results || [], user.id, user.workspaceId);
  return c.json({ bets, serverTime: now() });
});

// Incremental sync: return everything (including deletes) updated after a timestamp.
app.get('/api/changes', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  const since = parseInt(c.req.query('since') || '0', 10);
  const result = await c.env.DB.prepare(`
    SELECT * FROM bets
    WHERE workspace_id = ? AND updated_at > ?
    ORDER BY updated_at ASC
  `).bind(user.workspaceId, since).all();
  const bets = await attachPersonalTags(c, result.results || [], user.id, user.workspaceId);
  return c.json({ bets, serverTime: now() });
});

app.post('/api/bets', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }

  const errors = validateBetInput(body, false);
  if (errors.length) return bad(c, errors.join('; '));

  const id = body.id || uid(); // accept client-generated UUID for optimistic UI
  const t = now();

  try {
    await c.env.DB.prepare(`
      INSERT INTO bets (
        id, workspace_id, title, why, dri, conviction, tag, stage,
        deadline, learning, edit_policy, created_at, updated_at, created_by, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      id, user.workspaceId,
      body.title, body.why || null, body.dri, body.conviction, body.tag, body.stage,
      body.deadline || null, body.learning || null, body.edit_policy || 'workspace',
      t, t, user.id, user.id
    ).run();
  } catch (e) {
    if (String(e.message || e).includes('UNIQUE')) return bad(c, 'id already exists', 409);
    throw e;
  }

  return c.json({ id, created_at: t, updated_at: t });
});

app.patch('/api/bets/:id', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  const id = c.req.param('id');
  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }

  const errors = validateBetInput(body, true);
  if (errors.length) return bad(c, errors.join('; '));

  const bet = await c.env.DB.prepare('SELECT * FROM bets WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL')
    .bind(id, user.workspaceId).first();
  if (!bet) return bad(c, 'not found', 404);
  if (!canEditBet(user, bet)) return bad(c, 'you do not have permission to edit this bet', 403);

  const allowed = ['title', 'why', 'dri', 'conviction', 'tag', 'stage', 'deadline', 'learning', 'edit_policy'];
  const sets = [];
  const vals = [];
  for (const k of allowed) {
    if (k in body) {
      sets.push(`${k} = ?`);
      vals.push(body[k] === '' ? null : body[k]);
    }
  }
  if (!sets.length) return bad(c, 'no fields to update');

  const t = now();
  sets.push('updated_at = ?', 'updated_by = ?');
  vals.push(t, user.id, id, user.workspaceId);

  const result = await c.env.DB.prepare(
    `UPDATE bets SET ${sets.join(', ')}
     WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`
  ).bind(...vals).run();

  if (!result.meta.changes) return bad(c, 'not found', 404);
  return c.json({ updated_at: t });
});

app.put('/api/bets/:id/personal-tags', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  const id = c.req.param('id');
  let body;
  try { body = await c.req.json(); } catch { return bad(c, 'invalid json'); }
  const tagIds = Array.isArray(body?.tagIds) ? body.tagIds.slice(0, 10) : [];
  const bet = await c.env.DB.prepare('SELECT id FROM bets WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL')
    .bind(id, user.workspaceId).first();
  if (!bet) return bad(c, 'not found', 404);
  await c.env.DB.prepare('DELETE FROM bet_personal_tags WHERE bet_id = ? AND user_id = ?')
    .bind(id, user.id).run();
  for (const tagId of tagIds) {
    const tag = await c.env.DB.prepare('SELECT id FROM personal_tags WHERE id = ? AND user_id = ? AND archived_at IS NULL')
      .bind(tagId, user.id).first();
    if (tag) {
      await c.env.DB.prepare('INSERT OR IGNORE INTO bet_personal_tags (bet_id, user_id, personal_tag_id) VALUES (?, ?, ?)')
        .bind(id, user.id, tagId).run();
    }
  }
  return c.json({ ok: true });
});

app.delete('/api/bets/:id', auth, async (c) => {
  const user = requireWorkspace(c);
  if (!user) return bad(c, 'workspace required', 409);
  const id = c.req.param('id');
  const t = now();
  const bet = await c.env.DB.prepare('SELECT * FROM bets WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL')
    .bind(id, user.workspaceId).first();
  if (!bet) return bad(c, 'not found', 404);
  if (!canEditBet(user, bet)) return bad(c, 'you do not have permission to delete this bet', 403);
  const result = await c.env.DB.prepare(`
    UPDATE bets SET deleted_at = ?, updated_at = ?, updated_by = ?
    WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL
  `).bind(t, t, user.id, id, user.workspaceId).run();
  if (!result.meta.changes) return bad(c, 'not found', 404);
  return c.json({ deleted: true, updated_at: t });
});

// ============================================================================
// Health
// ============================================================================
app.get('/api/health', (c) => c.json({ ok: true, t: now() }));

// 404 for unknown API routes
app.all('/api/*', (c) => bad(c, 'not found', 404));

// Everything else: hand off to the static assets binding (serves index.html / fonts / etc.).
app.all('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
