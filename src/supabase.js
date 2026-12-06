'use strict';

/**
 * Thin Supabase client for the CLI.
 *
 * Uses the stored user session (access_token + refresh_token) together with
 * the public anon key for every request. RLS on the database enforces ownership.
 *
 * Supports:
 *  - db.from(table)  – PostgREST query builder
 *  - db.rpc(name, args)  – PostgREST function call
 *  - fn.invoke(name, body?)  – edge function calls
 */

const { getSession, setSession, clearSession } = require('./auth');
const { SUPABASE_URL, SUPABASE_ANON_KEY } = require('./config');
const { formatPlanRequiredMessage } = require('./plan');
const { parserError } = require('./parser-error');

// ---------------------------------------------------------------------------
// JWT helpers
// ---------------------------------------------------------------------------

function isTokenExpired(token) {
  try {
    const b64 = token.split('.')[1];
    const payload = JSON.parse(Buffer.from(b64, 'base64').toString());
    // Refresh if expiry is within 60 seconds
    return payload.exp < Math.floor(Date.now() / 1000) + 60;
  } catch {
    return true;
  }
}

/** Single in-flight refresh so parallel requests cannot reuse the same refresh_token (rotation revokes it). */
let refreshInFlight = null;

async function refreshSession() {
  if (refreshInFlight) {
    return refreshInFlight;
  }

  const session = getSession();
  if (!session?.refresh_token) return null;

  refreshInFlight = (async () => {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ refresh_token: session.refresh_token }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`[micropage] token refresh failed (HTTP ${res.status}): ${body}`);
      return null;
    }
    const data = await res.json();
    if (!data.access_token) return null;

    const newSession = {
      access_token: data.access_token,
      refresh_token: data.refresh_token || session.refresh_token,
      user: data.user || session.user,
    };
    setSession(newSession);
    return newSession;
  })().finally(() => {
    refreshInFlight = null;
  });

  return refreshInFlight;
}

function makeAuthError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

async function getValidAccessToken() {
  let session = getSession();
  if (!session) {
    throw makeAuthError('NO_SESSION', 'Not logged in. Run: micropage login');
  }
  if (isTokenExpired(session.access_token)) {
    session = await refreshSession();
    if (!session) {
      clearSession();
      throw makeAuthError('SESSION_EXPIRED', 'Session expired. Run: micropage login');
    }
  }
  return session.access_token;
}

// ---------------------------------------------------------------------------
// Base request
// ---------------------------------------------------------------------------

// Server tier refusals carry `code: "plan_required"` in the JSON body, reusing
// 402/403. Tag the error so callers can tell "upgrade needed" apart from
// "not yours" / "invalid token", which share those statuses.
function attachPlanRequired(err, data) {
  if (data && typeof data === 'object' && data.code === 'plan_required') {
    err.code = 'PLAN_REQUIRED';
    err.requiredTier = data.required_tier || null;
    err.upgradeUrl = data.upgrade_url || null;
  }
  return err;
}

async function requestWithToken(method, url, body, accessToken, extraHeaders = {}) {
  const headers = {
    'apikey': SUPABASE_ANON_KEY,
    'Authorization': `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    ...extraHeaders,
  };

  const options = { method, headers };
  if (body !== null && body !== undefined) {
    options.body = JSON.stringify(body);
  }

  const res = await fetch(url, options);
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text || null; }

  if (!res.ok) {
    const msg =
      (typeof data === 'object' && data && (data.message || data.error)) ||
      res.statusText ||
      `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    attachPlanRequired(err, data);
    throw err;
  }

  return data;
}

async function request(method, url, body, extraHeaders = {}) {
  const token = await getValidAccessToken();
  const headers = {
    'apikey': SUPABASE_ANON_KEY,
    'Authorization': `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...extraHeaders,
  };

  const options = { method, headers };
  if (body !== null && body !== undefined) {
    options.body = JSON.stringify(body);
  }

  let res = await fetch(url, options);

  // On 401, attempt one silent refresh and retry before giving up.
  // This covers clock-skew and edge cases where the token expired server-side
  // slightly before isTokenExpired() would have caught it proactively.
  if (res.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed) {
      options.headers = {
        ...options.headers,
        'Authorization': `Bearer ${refreshed.access_token}`,
      };
      res = await fetch(url, options);
    }
  }

  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text || null; }

  if (!res.ok) {
    const msg =
      (typeof data === 'object' && data && (data.message || data.error)) ||
      res.statusText ||
      `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    if (res.status === 401) err.code = 'SESSION_EXPIRED';
    attachPlanRequired(err, data);
    throw err;
  }

  return data;
}

// ---------------------------------------------------------------------------
// Edge function invocations
// ---------------------------------------------------------------------------

const fn = {
  async invoke(name, body = null) {
    return request('POST', `${SUPABASE_URL}/functions/v1/${name}`, body);
  },
  async invokeGet(name, params = {}) {
    const qs = new URLSearchParams(params).toString();
    const url = `${SUPABASE_URL}/functions/v1/${name}${qs ? '?' + qs : ''}`;
    return request('GET', url, null);
  },
};

// ---------------------------------------------------------------------------
// PostgREST query builder
// ---------------------------------------------------------------------------

function buildQuery(table) {
  const filters = [];
  let _select = '*';
  let _order = null;
  let _limit = null;

  const q = {
    select(cols) { _select = cols; return q; },
    eq(col, val) { filters.push(`${col}=eq.${val}`); return q; },
    in(col, vals) { filters.push(`${col}=in.(${vals.join(',')})`); return q; },
    is(col, val) { filters.push(`${col}=is.${val}`); return q; },
    not(col, op, val) { filters.push(`${col}=not.${op}.${val}`); return q; },
    order(col, dir = 'asc') { _order = `${col}.${dir}`; return q; },
    limit(n) { _limit = n; return q; },

    async execute(method = 'GET', body = null, extraHeaders = {}) {
      const params = new URLSearchParams();
      params.set('select', _select);
      for (const f of filters) {
        const [key, value] = f.split('=');
        params.append(key, value);
      }
      if (_order) params.set('order', _order);
      if (_limit) params.set('limit', String(_limit));

      const url = `${SUPABASE_URL}/rest/v1/${table}?${params.toString()}`;
      return request(method, url, body, extraHeaders);
    },

    async get() { return q.execute('GET'); },

    async single() {
      const results = await q.limit(1).execute('GET');
      return Array.isArray(results) ? results[0] || null : results;
    },

    async insert(data) {
      const url = `${SUPABASE_URL}/rest/v1/${table}`;
      return request('POST', url, data, { 'Prefer': 'return=representation' });
    },

    async update(data) {
      return q.execute('PATCH', data, { 'Prefer': 'return=representation' });
    },

    async delete() {
      return q.execute('DELETE', null, { 'Prefer': 'return=representation' });
    },
  };

  return q;
}

const db = {
  from: (table) => buildQuery(table),
  rpc: (name, args = {}) => request('POST', `${SUPABASE_URL}/rest/v1/rpc/${name}`, args),
};

// ---------------------------------------------------------------------------
// Auth helpers (user info)
// ---------------------------------------------------------------------------

async function getUserInfo(accessToken) {
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${accessToken}`,
      },
    });
  } catch (err) {
    console.error(`[micropage] getUserInfo network error: ${err.message}`);
    return null;
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    console.error(`[micropage] getUserInfo failed (HTTP ${res.status} from ${SUPABASE_URL}/auth/v1/user): ${body}`);
    return null;
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// Common error handler for commands
// ---------------------------------------------------------------------------

function handleAuthError(err) {
  if (err.code === 'NO_SESSION' || err.code === 'SESSION_EXPIRED') {
    console.error(err.message);
    process.exit(1);
  }
  if (err.code === 'PLAN_REQUIRED') {
    console.error(formatPlanRequiredMessage(err));
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Deploy token + SSE (Edge functions with verify_jwt = false + Bearer token)
// ---------------------------------------------------------------------------

const TERMINAL_DEPLOY_EVENTS = new Set([
  'build.failed',
  'deployment.completed',
  'archive.completed',
  'archive.failed',
]);

// Terminal for the build it is recorded on; the payload may hand off to a newer
// build of the same project (superseded_by_build_id), which the stream follows.
const SUPERSEDED_DEPLOY_EVENT = 'build.superseded';

// Bounds how far a chain of hand-offs can move the watch, whatever the payloads say.
const MAX_SUPERSEDE_HOPS = 10;

/**
 * Collapse arbitrary text to a single bounded line. Keeps a Rails/HTML error
 * body or backtrace that leaks into an event payload from flooding the deploy
 * stream (the CLI is not the place to render a server stack trace).
 */
function truncateForConsole(str, max = 200) {
  const oneLine = String(str).replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

/**
 * Build id a `build.superseded` event hands off to, or null when the payload
 * carries none (or anything that is not a positive integer).
 */
function supersededTarget(ev) {
  const payload = ev && ev.payload && typeof ev.payload === 'object' ? ev.payload : null;
  const raw = payload ? payload.superseded_by_build_id : null;
  let n = null;
  if (typeof raw === 'number') n = raw;
  else if (typeof raw === 'string' && /^\d{1,16}$/.test(raw)) n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Human-readable line for deploy stream (falls back to event_type + JSON payload).
 * @param {{ event_type?: string, build_id?: number, payload?: Record<string, unknown> }} ev
 * @param {{ buildId?: number|string, following?: boolean }} [context] build the stream is
 *   watching (older edge functions omit build_id) and whether a supersede hand-off is followed
 */
function formatDeployEventForConsole(ev, context = {}) {
  const eventType = ev.event_type || '';
  const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : null;
  // Steps other than active come from retired Cloudflare Pages deploys; old events
  // still print through the generic line below.
  if (eventType === 'deployment.domain_wiring' && payload && payload.step === 'active') {
    const host = typeof payload.hostname === 'string' ? payload.hostname : '';
    return `${eventType}: live — ${host ? `https://${host}` : ''}`;
  }
  if (eventType === SUPERSEDED_DEPLOY_EVENT) {
    const from = ev.build_id != null ? ev.build_id : context.buildId;
    const label = from != null ? `build ${truncateForConsole(from, 32)}` : 'build';
    const to = supersededTarget(ev);
    if (to == null) {
      return `${eventType}: ${label} superseded; nothing further to deploy`;
    }
    const reason =
      payload && typeof payload.reason === 'string' && payload.reason.trim() !== ''
        ? ` (${truncateForConsole(payload.reason, 64)})`
        : '';
    const tail = context.following === false ? 'not following it' : 'following it';
    return `${eventType}: ${label} superseded by build ${to}${reason}; ${tail}`;
  }
  const extra = ev.payload ? ` ${truncateForConsole(JSON.stringify(ev.payload))}` : '';
  return `${eventType}${extra}`;
}

/**
 * Highest `build_deploy_events.id` for this build (for SSE `afterId` cursor).
 * Pass accessToken when using exchanged deploy JWT (CI); omit for normal session.
 */
async function getMaxDeployEventIdForBuild(buildId, accessToken = null) {
  const url = `${SUPABASE_URL}/rest/v1/build_deploy_events?select=id&build_id=eq.${encodeURIComponent(String(buildId))}&order=id.desc&limit=1`;
  const data =
    accessToken != null && String(accessToken).trim() !== ''
      ? await requestWithToken('GET', url, null, accessToken)
      : await request('GET', url, null);
  const row = Array.isArray(data) ? data[0] : null;
  if (!row || row.id == null) return 0;
  const n = Number(row.id);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Highest build_deploy_events.id across the project, 0 when none. A cursor
 * taken before a post change, when the build the server will rebuild is not
 * known yet: event ids are global and the stream filters by build.
 */
async function getMaxDeployEventIdForProject(projectId) {
  const url = `${SUPABASE_URL}/rest/v1/build_deploy_events?select=id&project_id=eq.${encodeURIComponent(String(projectId))}&order=id.desc&limit=1`;
  const data = await request('GET', url, null);
  const row = Array.isArray(data) ? data[0] : null;
  if (!row || row.id == null) return 0;
  const n = Number(row.id);
  return Number.isFinite(n) ? n : 0;
}

async function openDeployEventStream(bearerToken, projectId, buildId, afterId, followSuperseded) {
  const qs = new URLSearchParams({
    projectId: String(projectId),
    buildId: String(buildId),
  });
  if (afterId != null && Number(afterId) > 0) {
    qs.set('afterId', String(afterId));
  }
  if (!followSuperseded) {
    qs.set('follow', '0');
  }
  const res = await fetch(
    `${SUPABASE_URL}/functions/v1/deploy-events-stream?${qs.toString()}`,
    {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${bearerToken}`,
      },
    },
  );

  if (!res.ok) {
    const t = await res.text();
    const err = new Error(t || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res;
}

/**
 * Stream build/deploy/archive events until a terminal event or the connection closes.
 *
 * A `build.superseded` event with a hand-off build Y moves the watch to Y
 * (cursor = the superseded event's id), at most MAX_SUPERSEDE_HOPS times. Edge
 * functions that include `build_id` on events follow Y on the same connection;
 * older ones keep polling the superseded build, so the client reconnects to Y
 * itself. It also reconnects when the connection closes right after a hand-off.
 * Y is only followed when it is a positive integer different from the watched
 * build; the edge function rejects a Y outside the authorized project.
 *
 * With `followSuperseded: false` (archive watchers, which wait on X's own
 * archive.* events) superseded is printed and skipped: no hand-off, no
 * reconnect, and the edge function is asked not to follow either (`follow=0`).
 *
 * @param {string} bearerToken
 * @param {number|string} projectId
 * @param {number|string} buildId
 * @param {{ afterId?: number, followSuperseded?: boolean }} [options] afterId skips older rows
 *   (avoids instant exit on past deployment.completed); followSuperseded defaults to true
 * @returns {Promise<{
 *   terminalEvent: object | null,
 *   buildId: number|string,
 *   superseded: Array<{ build_id: number|string, superseded_by_build_id: number, reason: string|null }>,
 * }>} buildId is the build the watch ended on (differs from the argument after a hand-off)
 */
async function streamDeployEventsUntilDone(bearerToken, projectId, buildId, options = {}) {
  const followSuperseded = options.followSuperseded !== false;
  let currentBuildId = buildId;
  let afterId = options.afterId;
  const superseded = [];
  let lastHandoff = null;

  while (true) {
    let res;
    try {
      res = await openDeployEventStream(bearerToken, projectId, currentBuildId, afterId, followSuperseded);
    } catch (e) {
      // After a hand-off, "not found" means Y is not a build of this project:
      // stop where the watch was rather than failing the whole command.
      if (lastHandoff && e.status === 404) {
        console.log(`[stream] build ${currentBuildId} not found for this project; stopped following`);
        return { terminalEvent: lastHandoff.event, buildId: lastHandoff.from, superseded };
      }
      throw e;
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let terminalEvent = null;
    let reconnect = false;
    // True while the last event on this connection is an accepted hand-off.
    let handoffPending = false;

    try {
      outer: while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          for (const line of block.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            const json = line.slice(6).trim();
            try {
              const ev = JSON.parse(json);
              if (ev.error) {
                console.error('stream:', ev.error);
                throw new Error(String(ev.error));
              }
              if (!ev.event_type) continue;
              const ts = ev.created_at || '';
              handoffPending = false;

              if (String(ev.event_type) === SUPERSEDED_DEPLOY_EVENT && !followSuperseded) {
                console.log(
                  `[${ts}] ${formatDeployEventForConsole(ev, { buildId: currentBuildId, following: false })}`,
                );
                continue;
              }

              if (String(ev.event_type) === SUPERSEDED_DEPLOY_EVENT) {
                const to = supersededTarget(ev);
                const evId = Number(ev.id);
                const follow =
                  to != null &&
                  to !== Number(currentBuildId) &&
                  superseded.length < MAX_SUPERSEDE_HOPS &&
                  Number.isSafeInteger(evId) &&
                  evId > 0;
                console.log(
                  `[${ts}] ${formatDeployEventForConsole(ev, { buildId: currentBuildId, following: follow })}`,
                );
                if (!follow) {
                  terminalEvent = ev;
                  break outer;
                }
                const payload = ev.payload && typeof ev.payload === 'object' ? ev.payload : {};
                superseded.push({
                  build_id: currentBuildId,
                  superseded_by_build_id: to,
                  reason: typeof payload.reason === 'string' ? payload.reason : null,
                });
                lastHandoff = { event: ev, from: currentBuildId };
                currentBuildId = to;
                afterId = evId;
                if (Object.prototype.hasOwnProperty.call(ev, 'build_id')) {
                  handoffPending = true;
                  continue;
                }
                reconnect = true;
                break outer;
              }

              console.log(`[${ts}] ${formatDeployEventForConsole(ev, { buildId: currentBuildId })}`);
              if (TERMINAL_DEPLOY_EVENTS.has(String(ev.event_type))) {
                terminalEvent = ev;
                break outer;
              }
            } catch (e) {
              if (e instanceof SyntaxError) {
                // A non-JSON data line usually means an HTML/error body leaked into
                // the stream — summarize it instead of dumping the whole page.
                if (/^\s*</.test(json)) {
                  console.log('[stream] skipped non-JSON response chunk');
                } else {
                  console.log(truncateForConsole(json));
                }
              } else {
                throw e;
              }
            }
          }
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
    }

    if (reconnect || (handoffPending && !terminalEvent)) continue;
    return { terminalEvent, buildId: currentBuildId, superseded };
  }
}

function hashFile(filePath) {
  const crypto = require('crypto');
  const fs = require('fs');
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * Upload a single asset file to the project via the upload-file Edge function.
 * Uses a pre-obtained Supabase access token.
 */
async function uploadAssetWithToken(accessToken, projectId, filePath, filename) {
  const fs = require('fs');
  const mime = require('./mime');

  const bytes = fs.readFileSync(filePath);
  const mimeType = mime.fromFilename(filename);
  const sha = hashFile(filePath);

  const formData = new FormData();
  formData.append('file', new Blob([bytes], { type: mimeType }), filename);
  formData.append('project_id', String(projectId));
  formData.append('content_hash', sha);

  const res = await fetch(`${SUPABASE_URL}/functions/v1/upload-file`, {
    method: 'POST',
    headers: {
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${accessToken}`,
    },
    body: formData,
  });

  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function deleteFileWithToken(accessToken, fileId) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/delete-file`, {
    method: 'POST',
    headers: {
      'apikey': SUPABASE_ANON_KEY,
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file_id: fileId }),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * Upload all assets from the local `assets/` directory for a project.
 * Compares each local file's SHA-256 hash against the server's stored hash.
 * Skips files whose content is unchanged. Deletes and re-uploads files whose
 * content has changed (or whose server hash is NULL from before hashing was added).
 * Returns the count of files uploaded.
 */
async function uploadAssetsWithToken(accessToken, projectId, cwd, onProgress) {
  const path = require('path');
  const { listAssetsFromDir } = require('./parser');

  const assetFiles = listAssetsFromDir(cwd);
  if (assetFiles.length === 0) return 0;

  // Fetch existing files so we can skip unchanged ones. We MUST treat a
  // non-OK response as fatal: continuing with an empty list would re-upload
  // every asset and (when filenames collide) leave duplicate user_files rows.
  const listRes = await fetch(
    `${SUPABASE_URL}/functions/v1/list-files?project_id=${encodeURIComponent(projectId)}`,
    {
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${accessToken}`,
      },
    },
  );
  if (!listRes.ok) {
    const text = await listRes.text().catch(() => '');
    const err = new Error(`Failed to list project files: HTTP ${listRes.status}${text ? ` — ${text}` : ''}`);
    err.status = listRes.status;
    throw err;
  }
  const listData = await listRes.json();
  const existingByName = new Map(
    (listData?.files || []).map((f) => [f.filename, { id: f.id, content_hash: f.content_hash }]),
  );

  let uploaded = 0;
  for (const filename of assetFiles) {
    const filePath = path.join(cwd, 'assets', filename);
    const localHash = hashFile(filePath);
    const existing = existingByName.get(filename);

    if (existing && existing.content_hash === localHash) continue;

    if (existing) {
      await deleteFileWithToken(accessToken, existing.id);
    }
    await uploadAssetWithToken(accessToken, projectId, filePath, filename);
    if (onProgress) onProgress(filename);
    uploaded++;
  }
  return uploaded;
}

/**
 * Create a new draft build row, then parse `.page` source content via the build compiler
 * with that build's id and store the result, using a pre-obtained Supabase access token
 * (e.g. from exchangeDeployTokenForAccessToken). The row is created first so the parser
 * stamps the build's own id into json_content; if parsing or the update fails, the empty
 * row is removed (best-effort) and the error rethrown.
 * `options.onDiagnostics(diagnostics)` receives the parser's diagnostics (null when the
 * parser sent none); with `options.strict`, errors or warnings throw a
 * StrictDiagnosticsError before json_content is stored, and the row is removed.
 * Returns the created build row (`{ id, number, status }`).
 */
async function pushWithToken(accessToken, projectId, rawContent, buildCompilerUrl, options = {}) {
  const { BUILD_COMPILER_URL } = require('./config');
  const url = buildCompilerUrl || BUILD_COMPILER_URL;

  const inserted = await requestWithToken(
    'POST',
    `${SUPABASE_URL}/rest/v1/builds`,
    {
      project_id: projectId,
      raw_content: rawContent,
      status: 'draft',
      parser_version: '2',
    },
    accessToken,
    { 'Prefer': 'return=representation' },
  );
  const build = Array.isArray(inserted) ? inserted[0] : inserted;
  if (!build?.id) {
    throw new Error('The new build was not returned by the server.');
  }

  try {
    const parseRes = await fetch(`${url}/parse`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        text: rawContent,
        project_id: projectId,
        build_id: build.id,
        version: '2',
        diagnostics: true,
      }),
    });
    if (!parseRes.ok) throw await parserError(parseRes);
    const { splitParseResponse, strictFailures, StrictDiagnosticsError } = require('./diagnostics');
    const { json: jsonContent, diagnostics } = splitParseResponse(await parseRes.json());
    if (options.onDiagnostics) options.onDiagnostics(diagnostics);
    if (options.strict) {
      const failures = strictFailures(diagnostics);
      if (failures.length > 0) throw new StrictDiagnosticsError(failures);
    }

    const updated = await requestWithToken(
      'PATCH',
      `${SUPABASE_URL}/rest/v1/builds?id=eq.${encodeURIComponent(build.id)}`,
      { json_content: jsonContent },
      accessToken,
      { 'Prefer': 'return=representation' },
    );
    return (Array.isArray(updated) && updated[0]) || build;
  } catch (err) {
    try {
      await requestWithToken(
        'POST',
        `${SUPABASE_URL}/functions/v1/delete-build`,
        { build_id: build.id },
        accessToken,
      );
    } catch (cleanupErr) {
      console.error(`Could not remove the empty draft build (id ${build.id}): ${cleanupErr.message}`);
    }
    throw err;
  }
}

/**
 * Exchange a project deploy token for a short-lived Supabase access JWT (project owner).
 * `projectUuid` is the project UUID from `.micropage/project.json` (`projectUuid` field).
 * Response includes `project_id` (internal id) used for subsequent API calls.
 */
async function exchangeDeployTokenForAccessToken(deployTokenPlaintext, projectUuid, expiresInSeconds) {
  const ttl =
    expiresInSeconds != null && Number.isFinite(Number(expiresInSeconds))
      ? Math.min(3600, Math.max(60, Math.trunc(Number(expiresInSeconds))))
      : undefined;
  const body = { projectUuid: String(projectUuid).trim() };
  if (ttl != null) body.expiresInSeconds = ttl;

  const res = await fetch(`${SUPABASE_URL}/functions/v1/exchange-deploy-token`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${deployTokenPlaintext}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(
      (data && (data.error || data.message)) || text || `HTTP ${res.status}`,
    );
    err.status = res.status;
    err.data = data;
    attachPlanRequired(err, data);
    throw err;
  }
  if (!data?.access_token) {
    const err = new Error('exchange-deploy-token: missing access_token in response');
    err.data = data;
    throw err;
  }
  if (data.project_id == null || !Number.isFinite(Number(data.project_id))) {
    const err = new Error('exchange-deploy-token: missing project_id in response');
    err.data = data;
    throw err;
  }
  return data;
}

/** Publish a build using a Supabase access JWT (e.g. from exchangeDeployTokenForAccessToken). */
async function invokePublishBuild(accessToken, projectId, buildId) {
  const res = await fetch(`${SUPABASE_URL}/functions/v1/publish-build`, {
    method: 'POST',
    headers: {
      apikey: SUPABASE_ANON_KEY,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ projectId: Number(projectId), buildId: Number(buildId) }),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(
      (data && (data.error || data.message)) || text || `HTTP ${res.status}`,
    );
    err.status = res.status;
    err.data = data;
    attachPlanRequired(err, data);
    throw err;
  }
  return data;
}

module.exports = {
  db,
  fn,
  getUserInfo,
  handleAuthError,
  attachPlanRequired,
  getValidAccessToken,
  refreshSession,
  getMaxDeployEventIdForBuild,
  getMaxDeployEventIdForProject,
  streamDeployEventsUntilDone,
  formatDeployEventForConsole,
  supersededTarget,
  MAX_SUPERSEDE_HOPS,
  exchangeDeployTokenForAccessToken,
  pushWithToken,
  invokePublishBuild,
  uploadAssetWithToken,
  uploadAssetsWithToken,
  hashFile,
};
