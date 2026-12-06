'use strict';

/**
 * Change detection for `micropage push` / `publish` of the .page source.
 * Pure helpers plus the sync-state file; the only network access is through
 * the db handle passed to fetchActiveBuild.
 *
 * A build id alone can't tell whether the remote page changed: the web editor
 * edits a draft build's raw_content in place. The server's page_revision only
 * catches changes between a push's read and its save. So the CLI keeps its own
 * baseline in .micropage/page-sync.json: a hash of the remote page as last
 * synced and a hash of the local files as last synced. Push compares the
 * active build against it before saving.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { mapLine } = require('./parser');

const PAGE_SYNC_FILE = path.join('.micropage', 'page-sync.json');
const PAGE_SYNC_VERSION = 1;

// Never equals a pageHash(), so the remote reads as changed since the baseline.
const UNCONFIRMED_HASH = 'unconfirmed';

const MAX_EXAMPLES = 5;
const MAX_EXAMPLE_CHARS = 120;
// Above this many LCS cells (remote lines x local lines, after trimming the
// common head and tail) the diff falls back to counting lines as multisets.
const LCS_CELL_LIMIT = 4_000_000;

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function normalizeLines(text) {
  return String(text == null ? '' : text)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''));
}

/** CRLF to LF, trailing whitespace stripped per line, whole text trimmed. */
function normalizePage(text) {
  return normalizeLines(text).join('\n').trim();
}

function pageHash(text) {
  return `v1:${sha256(normalizePage(text))}`;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

// Push reuses draft and failed builds in place, and so does the web editor.
function isMutableStatus(status) {
  return status === 'draft' || status === 'failed';
}

/**
 * Decide whether a push may overwrite the remote page.
 *
 * @param {object} args
 * @param {string} args.localText   joined local .page text (what push sends)
 * @param {object|null} args.remote the active build ({id, number, status, raw_content}) or null
 * @param {object|null} args.baseline loadPageSync() result
 * @param {*} args.configBuildId    project.json buildId (legacy fallback)
 * @returns {{ proceed: boolean, state: string, note?: string }}
 *   state is one of no-remote | same | clean | legacy | legacy-draft |
 *   behind | conflict | no-record.
 */
function classifyPush({ localText, remote, baseline, configBuildId }) {
  if (!remote || !normalizePage(remote.raw_content)) return { proceed: true, state: 'no-remote' };
  if (normalizePage(localText) === normalizePage(remote.raw_content)) return { proceed: true, state: 'same' };

  if (baseline) {
    if (baseline.sourceHash === pageHash(remote.raw_content)) return { proceed: true, state: 'clean' };
    if (baseline.localHash === pageHash(localText)) return { proceed: false, state: 'behind' };
    return { proceed: false, state: 'conflict' };
  }

  if (configBuildId != null && configBuildId !== '') {
    if (String(configBuildId) !== String(remote.id)) return { proceed: false, state: 'conflict' };
    if (isMutableStatus(remote.status)) {
      return {
        proceed: true,
        state: 'legacy-draft',
        note: `Note: this folder has no sync record yet, so remote edits to build v${remote.number} (${remote.status}) were not checked.`,
      };
    }
    return { proceed: true, state: 'legacy' };
  }

  return { proceed: false, state: 'no-record' };
}

// ---------------------------------------------------------------------------
// Diff summary
// ---------------------------------------------------------------------------

// Lines as compared, plus how many leading lines the whole-text trim removed,
// so line numbers can be reported against the untrimmed text.
function diffLines(text) {
  const lines = normalizeLines(text);
  let start = 0;
  while (start < lines.length && lines[start] === '') start++;
  let end = lines.length;
  while (end > start && lines[end - 1] === '') end--;
  return { lines: lines.slice(start, end), offset: start };
}

/** Indices (0-based) of lines only in `a` and only in `b`. */
function lineDiff(a, b) {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) tail++;

  const n = a.length - head - tail;
  const m = b.length - head - tail;
  const onlyA = [];
  const onlyB = [];

  if (n === 0 || m === 0) {
    for (let i = 0; i < n; i++) onlyA.push(head + i);
    for (let j = 0; j < m; j++) onlyB.push(head + j);
    return { onlyA, onlyB, exact: true };
  }

  if (n * m > LCS_CELL_LIMIT) {
    const counts = new Map();
    for (let j = 0; j < m; j++) {
      const l = b[head + j];
      counts.set(l, (counts.get(l) || 0) + 1);
    }
    for (let i = 0; i < n; i++) {
      const l = a[head + i];
      const c = counts.get(l) || 0;
      if (c > 0) counts.set(l, c - 1);
      else onlyA.push(head + i);
    }
    const countsA = new Map();
    for (let i = 0; i < n; i++) {
      const l = a[head + i];
      countsA.set(l, (countsA.get(l) || 0) + 1);
    }
    for (let j = 0; j < m; j++) {
      const l = b[head + j];
      const c = countsA.get(l) || 0;
      if (c > 0) countsA.set(l, c - 1);
      else onlyB.push(head + j);
    }
    return { onlyA, onlyB, exact: false };
  }

  // dp[i][j] = LCS length of a[head+i..] and b[head+j..], flattened.
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[head + i] === b[head + j]
        ? dp[(i + 1) * w + j + 1] + 1
        : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[head + i] === b[head + j]) {
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      onlyA.push(head + i++);
    } else {
      onlyB.push(head + j++);
    }
  }
  while (i < n) onlyA.push(head + i++);
  while (j < m) onlyB.push(head + j++);
  return { onlyA, onlyB, exact: true };
}

/** `key: value` settings of the [site] block; indented lines belong to the key above. */
function siteSettings(text) {
  const out = new Map();
  let inSite = false;
  let key = null;
  for (const line of normalizeLines(text)) {
    const t = line.trim();
    if (t.startsWith('[') || t.startsWith('///')) {
      inSite = t.toLowerCase() === '[site]';
      key = null;
      continue;
    }
    if (!inSite || t === '') continue;
    const m = /^([A-Za-z_][\w.-]*)\s*:(.*)$/.exec(line);
    if (m) {
      key = m[1];
      out.set(key, m[2].trim());
    } else if (key && /^\s/.test(line)) {
      out.set(key, `${out.get(key)}\n${t}`);
    }
  }
  return out;
}

function siteDiff(remoteText, localText) {
  const r = siteSettings(remoteText);
  const l = siteSettings(localText);
  const onlyRemote = [...r.keys()].filter((k) => !l.has(k));
  const onlyLocal = [...l.keys()].filter((k) => !r.has(k));
  const differ = [...r.keys()].filter((k) => l.has(k) && l.get(k) !== r.get(k));
  return { onlyRemote, onlyLocal, differ };
}

function plural(n, one, many) {
  if (n === 0) return `no ${many}`;
  return `${n} ${n === 1 ? one : many}`;
}

function clip(line) {
  const t = line.trim();
  return t.length > MAX_EXAMPLE_CHARS ? `${t.slice(0, MAX_EXAMPLE_CHARS - 3)}...` : t;
}

/**
 * Plain-text summary of how the remote page and the local files differ: line
 * counts, [site] settings, and up to MAX_EXAMPLES example lines per side.
 * `map` is readPageFilesWithMap() output, used to name the local file.
 */
function diffSummaryLines(remoteText, localText, map) {
  const remote = diffLines(remoteText);
  const local = diffLines(localText);
  const { onlyA, onlyB } = lineDiff(remote.lines, local.lines);
  const remoteOnly = onlyA.filter((i) => remote.lines[i].trim() !== '');
  const localOnly = onlyB.filter((i) => local.lines[i].trim() !== '');

  const out = [];
  out.push(
    `The remote has ${plural(remoteOnly.length, 'line', 'lines')} this folder lacks; `
    + `this folder has ${plural(localOnly.length, 'line', 'lines')} the remote lacks.`,
  );

  const site = siteDiff(remoteText, localText);
  const settings = (keys) => (keys.length === 1 ? 'setting' : 'settings');
  if (site.onlyRemote.length) out.push(`[site] ${settings(site.onlyRemote)} only on the remote: ${site.onlyRemote.join(', ')}`);
  if (site.onlyLocal.length) out.push(`[site] ${settings(site.onlyLocal)} only in this folder: ${site.onlyLocal.join(', ')}`);
  if (site.differ.length) {
    const verb = site.differ.length === 1 ? 'differs' : 'differ';
    out.push(`[site] ${settings(site.differ)} that ${verb}: ${site.differ.join(', ')}`);
  }

  for (const i of remoteOnly.slice(0, MAX_EXAMPLES)) {
    out.push(`Remote only, line ${i + remote.offset + 1}: ${clip(remote.lines[i])}`);
  }
  if (remoteOnly.length > MAX_EXAMPLES) {
    out.push(`and ${remoteOnly.length - MAX_EXAMPLES} more remote-only ${remoteOnly.length - MAX_EXAMPLES === 1 ? 'line' : 'lines'}`);
  }
  for (const i of localOnly.slice(0, MAX_EXAMPLES)) {
    const merged = i + local.offset + 1;
    const where = mapLine(map, merged);
    const label = where ? `${where.file} line ${where.line}` : `line ${merged}`;
    out.push(`This folder only, ${label}: ${clip(local.lines[i])}`);
  }
  if (localOnly.length > MAX_EXAMPLES) {
    out.push(`and ${localOnly.length - MAX_EXAMPLES} more ${localOnly.length - MAX_EXAMPLES === 1 ? 'line' : 'lines'} only in this folder`);
  }
  return out;
}

/**
 * The refusal printed when classifyPush() says not to push. `command` is the
 * command to repeat with --force, e.g. "micropage push".
 */
function refusalLines({ state, remote, localText, map, command }) {
  const where = `now build v${remote.number}, status ${remote.status}`;
  let first;
  if (state === 'behind') {
    first = `Not pushed: the page changed remotely and your files have not changed since the last sync (${where}).`;
  } else if (state === 'no-record') {
    first = `Not pushed: the remote page differs from this folder, which has no sync record (${where}).`;
  } else {
    first = `Not pushed: the page changed remotely since this folder last synced (${where}).`;
  }
  return [
    first,
    ...diffSummaryLines(remote.raw_content, localText, map),
    `Run "micropage projects pull" to take the remote version (it overwrites landing.page), or "${command} --force" to overwrite the remote.`,
  ];
}

// ---------------------------------------------------------------------------
// Remote read
// ---------------------------------------------------------------------------

/**
 * The project's active build. Two queries rather than an embed: projects and
 * builds are linked by two foreign keys. Returns `{ activeBuildId, pageRevision,
 * build }`; build is null when there is no active build or it can't be read.
 * page_revision is read before the content it guards, so a stale pair can
 * only cause a false conflict on save, never a lost write.
 */
async function fetchActiveBuild(db, projectId) {
  const project = await db.from('projects').select('active_build_id,page_revision').eq('id', projectId).single();
  const activeBuildId = project?.active_build_id ?? null;
  const pageRevision = project?.page_revision ?? null;
  if (activeBuildId == null) return { activeBuildId: null, pageRevision, build: null };
  const build = await db.from('builds').select('id,number,status,raw_content').eq('id', activeBuildId).single();
  return { activeBuildId, pageRevision, build: build || null };
}

// ---------------------------------------------------------------------------
// Sync state file
// ---------------------------------------------------------------------------

/** Load the baseline; a missing, unreadable, other-version or other-project file counts as none. */
function loadPageSync(cwd, projectId) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(path.join(cwd, PAGE_SYNC_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (
    !data ||
    typeof data !== 'object' ||
    data.version !== PAGE_SYNC_VERSION ||
    String(data.projectId) !== String(projectId)
  ) {
    return null;
  }
  return data;
}

// Written via a temp file + rename so an interrupted push can't leave a
// truncated baseline.
function savePageSync(cwd, { projectId, buildId, sourceHash, localHash, now = new Date() }) {
  const filePath = path.join(cwd, PAGE_SYNC_FILE);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const state = {
    version: PAGE_SYNC_VERSION,
    projectId,
    buildId: buildId ?? null,
    sourceHash: sourceHash ?? null,
    localHash: localHash ?? null,
    syncedAt: now.toISOString(),
  };
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
  return state;
}

/** savePageSync() that warns instead of failing the command. */
function trySavePageSync(cwd, entry) {
  try {
    return savePageSync(cwd, entry);
  } catch (err) {
    console.warn(`Warning: could not save ${PAGE_SYNC_FILE} (${err.message}).`);
    return null;
  }
}

module.exports = {
  PAGE_SYNC_FILE,
  UNCONFIRMED_HASH,
  normalizePage,
  pageHash,
  classifyPush,
  lineDiff,
  siteSettings,
  siteDiff,
  diffSummaryLines,
  refusalLines,
  fetchActiveBuild,
  loadPageSync,
  savePageSync,
  trySavePageSync,
};
