'use strict';
/**
 * push / publish refuse to overwrite a page changed remotely since this folder
 * last synced (.micropage/page-sync.json), and pull records that baseline.
 * Network and database calls are stubbed.
 */

const { test, describe, beforeEach, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'micropage-cli-test-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;

const supabase = require('../src/supabase');
const { pageHash, savePageSync, UNCONFIRMED_HASH } = require('../src/page-sync');
const { makeRpc, rpcError } = require('./save-page-fake');

class ExitCalled extends Error {
  constructor(code) {
    super(`process.exit(${code})`);
    this.code = code;
  }
}

after(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function jsonResponse(status, body) {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function run(fnToRun) {
  try {
    await fnToRun();
    return 0;
  } catch (err) {
    if (err instanceof ExitCalled) return err.code;
    throw err;
  }
}

const LOCAL = '[site]\ntitle: MPA\n\n/// hero\nh1: Energie\nbutton: Contact -> /contact';
const OLD_REMOTE = '[site]\ntitle: MPA\n\n/// hero\nh1: Energie';
const NEW_REMOTE = '[site]\ntitle: MPA\nlang: fr\n\n/// hero\nh1: Energie';

describe('page guard on push / publish / pull', () => {
  let dir;
  let out;
  let ops;
  let rpcCalls;
  let builds;
  let project;
  let invocations;
  let uploads;
  let behavior;
  let buildsCmd;
  let projectsCmd;
  const originalCwd = process.cwd();
  const saved = {};
  const stubbed = ['getValidAccessToken', 'uploadAssetsWithToken', 'getMaxDeployEventIdForBuild'];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'micropage-cli-guard-'));
    fs.mkdirSync(path.join(dir, '.micropage'));
    fs.writeFileSync(path.join(dir, 'landing.page'), `${LOCAL}\n`);
    process.chdir(dir);

    out = [];
    ops = [];
    rpcCalls = [];
    invocations = [];
    uploads = 0;
    builds = [{ id: 7, number: 12, status: 'deployed', raw_content: NEW_REMOTE }];
    project = { id: 3, active_build_id: 7, page_revision: 5, custom_domain: null };
    behavior = { onParse: null, beforeRpc: null, rpcError: null };
    let nextId = 500;

    for (const k of stubbed) saved[k] = supabase[k];
    saved.from = supabase.db.from;
    saved.rpc = supabase.db.rpc;
    saved.invoke = supabase.fn.invoke;
    saved.invokeGet = supabase.fn.invokeGet;
    saved.exit = process.exit;
    saved.log = console.log;
    saved.error = console.error;
    saved.warn = console.warn;
    saved.fetch = global.fetch;

    supabase.db.from = (table) => {
      const filters = {};
      const q = {
        select() { return q; },
        eq(col, val) { filters[col] = val; return q; },
        is(col, val) { filters[col] = val === 'null' ? null : val; return q; },
        order() { return q; },
        limit() { return q; },
        async single() {
          ops.push({ table, op: 'select', filters: { ...filters } });
          if (table === 'projects') return { ...project };
          if (filters.id !== undefined) return builds.find((b) => String(b.id) === String(filters.id)) || null;
          if (filters.number !== undefined) return builds.find((b) => b.number === filters.number) || null;
          return [...builds].sort((a, b) => b.number - a.number)[0] || null;
        },
        async insert(data) {
          ops.push({ table, op: 'insert', data });
          const row = { id: nextId++, number: builds.length + 20, ...data };
          builds.push(row);
          return [row];
        },
        async update(data) {
          ops.push({ table, op: 'update', data, filters: { ...filters } });
          if (table === 'projects') {
            if ('active_build_id' in data && String(data.active_build_id) !== String(project.active_build_id)) {
              project.page_revision += 1;
            }
            Object.assign(project, data);
            return [{ ...project }];
          }
          const row = builds.find((b) => String(b.id) === String(filters.id));
          if (!row) return [];
          Object.assign(row, data);
          return [row];
        },
      };
      return q;
    };
    supabase.db.rpc = makeRpc({ builds, project, calls: rpcCalls, behavior });
    supabase.fn.invoke = async (name, body) => {
      invocations.push({ name, body });
      return {};
    };
    supabase.fn.invokeGet = async () => ({ files: [] });
    supabase.getValidAccessToken = async () => 'token';
    supabase.uploadAssetsWithToken = async () => {
      uploads += 1;
      return 0;
    };
    supabase.getMaxDeployEventIdForBuild = async () => 0;
    global.fetch = async (url) => {
      if (String(url).endsWith('/parse')) {
        if (behavior.onParse) behavior.onParse();
        return jsonResponse(200, { pages: [] });
      }
      throw new Error(`unexpected fetch ${url}`);
    };
    process.exit = (code) => { throw new ExitCalled(code); };
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));
    console.warn = (...a) => out.push(a.join(' '));

    // The command modules destructure the supabase helpers at require time.
    for (const m of ['../src/commands/builds', '../src/commands/projects', '../src/commands/files']) {
      delete require.cache[require.resolve(m)];
    }
    buildsCmd = require('../src/commands/builds');
    projectsCmd = require('../src/commands/projects');
  });

  afterEach(() => {
    for (const k of stubbed) supabase[k] = saved[k];
    supabase.db.from = saved.from;
    supabase.db.rpc = saved.rpc;
    supabase.fn.invoke = saved.invoke;
    supabase.fn.invokeGet = saved.invokeGet;
    process.exit = saved.exit;
    console.log = saved.log;
    console.error = saved.error;
    console.warn = saved.warn;
    global.fetch = saved.fetch;
    process.chdir(originalCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(cfg) {
    fs.writeFileSync(path.join(dir, '.micropage', 'project.json'), JSON.stringify(cfg));
  }
  const readConfig = () => JSON.parse(fs.readFileSync(path.join(dir, '.micropage', 'project.json'), 'utf8'));
  const syncFile = () => path.join(dir, '.micropage', 'page-sync.json');
  const readSync = () => JSON.parse(fs.readFileSync(syncFile(), 'utf8'));
  const inserts = () => ops.filter((o) => o.op === 'insert');
  const projectUpdates = () => ops.filter((o) => o.table === 'projects' && o.op === 'update');
  const withoutTime = (state) => { const { syncedAt, ...rest } = state; return rest; };

  function baselineFromOldRemote() {
    savePageSync(dir, { projectId: 3, buildId: 6, sourceHash: pageHash(OLD_REMOTE), localHash: pageHash(OLD_REMOTE) });
  }

  test('conflict: refused before any upload or insert, exit 1, plain lines', async () => {
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();
    const before = fs.readFileSync(syncFile(), 'utf8');

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.equal(uploads, 0);
    assert.equal(inserts().length, 0);
    assert.equal(ops.filter((o) => o.op === 'update').length, 0);
    assert.equal(rpcCalls.length, 0);
    assert.deepEqual(invocations, []);
    assert.deepEqual(out, [
      'Not pushed: the page changed remotely since this folder last synced (now build v12, status deployed).',
      'The remote has 1 line this folder lacks; this folder has 1 line the remote lacks.',
      '[site] setting only on the remote: lang',
      'Remote only, line 3: lang: fr',
      'This folder only, landing.page line 6: button: Contact -> /contact',
      'Run "micropage projects pull" to take the remote version (it overwrites landing.page), or "micropage push --force" to overwrite the remote.',
    ]);
    assert.equal(fs.readFileSync(syncFile(), 'utf8'), before, 'baseline untouched');
    assert.equal(readConfig().buildId, 6);
  });

  test('behind: local unchanged since the last sync', async () => {
    fs.writeFileSync(path.join(dir, 'landing.page'), OLD_REMOTE);
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.equal(
      out[0],
      'Not pushed: the page changed remotely and your files have not changed since the last sync (now build v12, status deployed).',
    );
    assert.equal(uploads, 0);
  });

  test('legacy folder (no page-sync.json) with an older buildId is refused: the mpaenergy case', async () => {
    writeConfig({ projectId: 3, buildId: 6 });

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.match(out[0], /^Not pushed: the page changed remotely/);
    assert.equal(inserts().length, 0);
  });

  test('publish refusal names publish --force and does not publish', async () => {
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();

    assert.equal(await run(() => buildsCmd.publish()), 1);
    assert.match(out[out.length - 1], /"micropage publish --force" to overwrite the remote\.$/);
    assert.ok(!invocations.some((i) => i.name === 'publish-build'));
  });

  test('--force skips the check and saves without an expected revision', async () => {
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();

    assert.equal(await run(() => buildsCmd.push({ force: true })), 0);
    assert.equal(ops.filter((o) => o.table === 'projects' && o.op === 'select').length, 0, 'remote not read');
    const newBuild = builds.find((b) => b.id >= 500);
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].args.p_expected_revision, null);
    assert.equal(rpcCalls[0].args.p_build_id, newBuild.id);
    assert.equal(projectUpdates().length, 0);
    assert.equal(project.active_build_id, newBuild.id);
    assert.equal(readSync().sourceHash, pageHash(LOCAL));
  });

  test('clean push: new build saved and activated by save_page at the revision read, baseline written', async () => {
    builds[0].raw_content = OLD_REMOTE;
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();

    assert.equal(await run(() => buildsCmd.push()), 0);
    const newBuild = builds.find((b) => b.id >= 500);
    assert.equal(rpcCalls.length, 1);
    assert.deepEqual(rpcCalls[0].args, {
      p_project_id: 3,
      p_build_id: newBuild.id,
      p_raw_content: newBuild.raw_content,
      p_json_content: { pages: [] },
      p_expected_revision: 5,
    });
    assert.equal(projectUpdates().length, 0, 'no separate activation PATCH');
    assert.equal(ops.filter((o) => o.table === 'builds' && o.op === 'update').length, 0, 'no json_content PATCH');
    assert.equal(project.active_build_id, newBuild.id);
    assert.equal(readConfig().buildId, newBuild.id);
    const s = readSync();
    assert.equal(s.version, 1);
    assert.equal(s.projectId, 3);
    assert.equal(s.buildId, newBuild.id);
    assert.equal(s.sourceHash, pageHash(LOCAL));
    assert.equal(s.localHash, pageHash(LOCAL));
    assert.ok(out.includes(`Created build v${newBuild.number}.`));
  });

  test('no active build: the revision read is still sent', async () => {
    project.active_build_id = null;
    project.page_revision = 2;
    writeConfig({ projectId: 3 });

    assert.equal(await run(() => buildsCmd.push()), 0);
    assert.equal(rpcCalls[0].args.p_expected_revision, 2);
    assert.ok(project.active_build_id >= 500);
  });

  test('revision conflict on a new build: build discarded, exit 1, config and baseline kept', async () => {
    builds[0].raw_content = OLD_REMOTE;
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();
    const before = readSync();
    behavior.onParse = () => { project.active_build_id = 8; project.page_revision += 1; };

    assert.equal(await run(() => buildsCmd.push()), 1);
    const newBuild = builds.find((b) => b.id >= 500);
    assert.deepEqual(invocations, [{ name: 'delete-build', body: { build_id: newBuild.id } }]);
    assert.equal(
      out[out.length - 1],
      'Not pushed: the page changed remotely during this push. Run the command again to see what changed.',
    );
    assert.ok(!out.some((l) => l.startsWith('Created build')));
    assert.equal(project.active_build_id, 8);
    assert.equal(readConfig().buildId, 6);
    assert.deepEqual(withoutTime(readSync()), withoutTime(before));
  });

  test('draft reuse is guarded: an editor save during the push is not overwritten', async () => {
    builds[0] = { id: 7, number: 12, status: 'draft', raw_content: OLD_REMOTE };
    writeConfig({ projectId: 3, buildId: 7 });
    savePageSync(dir, { projectId: 3, buildId: 7, sourceHash: pageHash(OLD_REMOTE), localHash: pageHash(OLD_REMOTE) });
    behavior.beforeRpc = () => { builds[0].raw_content = NEW_REMOTE; project.page_revision += 1; };

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.equal(rpcCalls[0].args.p_expected_revision, 5);
    assert.equal(rpcCalls[0].args.p_build_id, 7);
    assert.equal(builds[0].raw_content, NEW_REMOTE);
    assert.deepEqual(invocations, [], 'the reused draft is never discarded');
    assert.equal(
      out[out.length - 1],
      'Not pushed: the page changed remotely during this push. Run the command again to see what changed.',
    );
    assert.ok(!out.some((l) => l.startsWith('Updated build')));

    // The next push sees the editor's change and refuses with the diff.
    out.length = 0;
    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.equal(out[0], 'Not pushed: the page changed remotely since this folder last synced (now build v12, status draft).');
  });

  test('revision conflict in a folder without a sync record: the next push is refused as a conflict, not behind', async () => {
    builds[0] = { id: 7, number: 12, status: 'draft', raw_content: OLD_REMOTE };
    writeConfig({ projectId: 3, buildId: 7 });
    behavior.beforeRpc = () => { builds[0].raw_content = NEW_REMOTE; project.page_revision += 1; };

    assert.equal(await run(() => buildsCmd.push()), 1);
    const s = readSync();
    assert.equal(s.sourceHash, pageHash(OLD_REMOTE));
    assert.equal(s.localHash, null, 'local files never matched the remote');
    assert.equal(s.buildId, 7);

    behavior.beforeRpc = null;
    out.length = 0;
    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.match(out[0], /^Not pushed: the page changed remotely since this folder last synced/);
    assert.equal(builds[0].raw_content, NEW_REMOTE);
  });

  test('build_not_editable: the reused draft started publishing, nothing saved, exit 1', async () => {
    builds[0] = { id: 7, number: 12, status: 'draft', raw_content: OLD_REMOTE };
    writeConfig({ projectId: 3, buildId: 7 });
    savePageSync(dir, { projectId: 3, buildId: 7, sourceHash: pageHash(OLD_REMOTE), localHash: pageHash(OLD_REMOTE) });
    const before = fs.readFileSync(syncFile(), 'utf8');
    behavior.beforeRpc = () => { builds[0].status = 'publishing'; };

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.equal(
      out[out.length - 1],
      'Not pushed: build v12 started publishing during this push, so nothing was saved. Run the command again to push to a new draft.',
    );
    assert.equal(builds[0].raw_content, OLD_REMOTE);
    assert.deepEqual(invocations, []);
    assert.equal(fs.readFileSync(syncFile(), 'utf8'), before);
    assert.equal(readConfig().buildId, 7);

    // The rerun goes to a new draft once the publish has finished.
    builds[0].status = 'deployed';
    behavior.beforeRpc = null;
    out.length = 0;
    assert.equal(await run(() => buildsCmd.push()), 0, out.join('\n'));
    assert.equal(inserts().length, 1);
  });

  test('build_not_editable on a new build discards it', async () => {
    builds[0].raw_content = OLD_REMOTE;
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();
    behavior.rpcError = rpcError(409, 'PT409', 'build_not_editable', { build_id: 500, status: 'publishing' });

    assert.equal(await run(() => buildsCmd.push()), 1);
    const newBuild = builds.find((b) => b.id >= 500);
    assert.deepEqual(invocations, [{ name: 'delete-build', body: { build_id: newBuild.id } }]);
    assert.match(out[out.length - 1], /^Not pushed: build v\d+ started publishing during this push, so nothing was saved\./);
  });

  test('save_page missing on the server (PGRST202): one clear line, new build discarded, baseline kept', async () => {
    builds[0].raw_content = OLD_REMOTE;
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();
    const before = fs.readFileSync(syncFile(), 'utf8');
    behavior.rpcError = rpcError(404, 'PGRST202', 'Could not find the function public.save_page(p_build_id, ...) in the schema cache');

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.equal(
      out[out.length - 1],
      'Push failed: the server does not have the save_page function this CLI version needs. Nothing was saved.',
    );
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].name, 'delete-build');
    assert.equal(fs.readFileSync(syncFile(), 'utf8'), before);
    assert.equal(readConfig().buildId, 6);
  });

  test('a project row without page_revision stops a plain push before anything is uploaded', async () => {
    delete project.page_revision;
    builds[0].raw_content = OLD_REMOTE;
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.deepEqual(out, ['Could not check the remote page: the server did not report a page revision. Nothing was pushed.']);
    assert.equal(uploads, 0);
    assert.equal(inserts().length, 0);
    assert.equal(rpcCalls.length, 0);
  });

  test('save_page build_not_found: plain sentence, nothing to discard, baseline kept', async () => {
    builds[0].raw_content = OLD_REMOTE;
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();
    const before = fs.readFileSync(syncFile(), 'utf8');
    behavior.rpcError = rpcError(404, 'PT404', 'build_not_found');

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.equal(out[out.length - 1], 'Push failed: the build was deleted while pushing. Nothing was saved. Run the command again.');
    assert.deepEqual(invocations, []);
    assert.equal(fs.readFileSync(syncFile(), 'utf8'), before);
    assert.equal(readConfig().buildId, 6);
  });

  test('save_page project_not_found: plain sentence, new build discarded', async () => {
    builds[0].raw_content = OLD_REMOTE;
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();
    behavior.rpcError = rpcError(404, 'PT404', 'project_not_found');

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.equal(out[out.length - 1], 'Push failed: the project was not found. Nothing was saved.');
    assert.deepEqual(invocations.map((i) => i.name), ['delete-build']);
  });

  test('a save with an unknown outcome records the remote as checked and exits 1', async () => {
    builds[0].raw_content = OLD_REMOTE;
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();
    behavior.rpcError = new Error('fetch failed');

    assert.equal(await run(() => buildsCmd.push()), 1);
    const newBuild = builds.find((b) => b.id >= 500);
    assert.ok(out.includes('Push failed: fetch failed'));
    assert.deepEqual(invocations, [], 'the build may be active: not discarded');
    assert.equal(readConfig().buildId, newBuild.id);
    const s = readSync();
    assert.equal(s.sourceHash, pageHash(OLD_REMOTE));
    assert.equal(s.localHash, pageHash(LOCAL));
    assert.equal(s.buildId, newBuild.id);
  });

  test('retry after an unknown-outcome save goes through', async () => {
    builds[0].raw_content = OLD_REMOTE;
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();
    behavior.rpcError = new Error('fetch failed');
    assert.equal(await run(() => buildsCmd.push()), 1);

    behavior.rpcError = null;
    out.length = 0;
    assert.equal(await run(() => buildsCmd.push()), 0);
    assert.ok(!out.some((l) => l.startsWith('Not pushed')));
    assert.equal(project.active_build_id, readConfig().buildId);
  });

  test('--force with an unknown-outcome save leaves the existing record untouched', async () => {
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();
    const before = fs.readFileSync(syncFile(), 'utf8');
    behavior.rpcError = new Error('fetch failed');

    assert.equal(await run(() => buildsCmd.push({ force: true })), 1);
    assert.equal(fs.readFileSync(syncFile(), 'utf8'), before);
  });

  test('legacy folder whose buildId is the active draft: pushes with one note', async () => {
    builds[0] = { id: 7, number: 12, status: 'draft', raw_content: OLD_REMOTE };
    writeConfig({ projectId: 3, buildId: 7 });

    assert.equal(await run(() => buildsCmd.push()), 0);
    assert.equal(
      out.filter((l) => l.startsWith('Note:')).join('\n'),
      'Note: this folder has no sync record yet, so remote edits to build v12 (draft) were not checked.',
    );
    assert.equal(inserts().length, 0, 'draft reused');
    assert.equal(readSync().sourceHash, pageHash(LOCAL));
  });

  test('pull writes the active build and records the baseline', async () => {
    builds.push({ id: 9, number: 13, status: 'draft', raw_content: 'newer draft' });
    fs.writeFileSync(path.join(dir, 'extra.page'), 'p: kept\n');
    writeConfig({ projectId: 3, buildId: 6 });

    assert.equal(await run(() => projectsCmd.pull()), 0);
    assert.equal(fs.readFileSync(path.join(dir, 'landing.page'), 'utf8'), NEW_REMOTE);
    assert.equal(readConfig().buildId, 7);
    const s = readSync();
    assert.equal(s.buildId, 7);
    assert.equal(s.sourceHash, pageHash(NEW_REMOTE));
    assert.equal(s.localHash, pageHash(`${NEW_REMOTE}\n\np: kept`));

    // The next push of the pulled content plus a local edit goes through.
    out.length = 0;
    fs.writeFileSync(path.join(dir, 'extra.page'), 'p: edited\n');
    assert.equal(await run(() => buildsCmd.push()), 0);
  });

  test('pull falls back to the newest build when none is active', async () => {
    project.active_build_id = null;
    builds.push({ id: 9, number: 13, status: 'draft', raw_content: 'newest' });
    writeConfig({ projectId: 3 });

    assert.equal(await run(() => projectsCmd.pull()), 0);
    assert.equal(fs.readFileSync(path.join(dir, 'landing.page'), 'utf8'), 'newest');
    assert.equal(readSync().buildId, 9);
  });

  test('redeploy records an unconfirmed baseline, prints the pull note, and the next push is behind', async () => {
    builds.push({ id: 9, number: 13, status: 'deployed', raw_content: OLD_REMOTE });
    project.active_build_id = 9;
    writeConfig({ projectId: 3, buildId: 9 });
    savePageSync(dir, { projectId: 3, buildId: 9, sourceHash: pageHash(OLD_REMOTE), localHash: pageHash(LOCAL) });

    assert.equal(await run(() => buildsCmd.redeploy('12')), 0);
    assert.ok(out.includes('Your local files are unchanged; run "micropage projects pull" before editing this version.'));
    const s = readSync();
    assert.equal(s.buildId, 7);
    assert.equal(s.sourceHash, UNCONFIRMED_HASH);
    assert.equal(s.localHash, pageHash(LOCAL));

    out.length = 0;
    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.match(out[0], /^Not pushed: the page changed remotely and your files have not changed since the last sync \(now build v12/);
    assert.equal(inserts().length, 0);
  });

  test('redeploy in a folder without a sync record: the next push from unchanged files is refused', async () => {
    writeConfig({ projectId: 3, buildId: 7 });
    assert.equal(fs.existsSync(syncFile()), false);

    assert.equal(await run(() => buildsCmd.redeploy('12')), 0);
    assert.equal(readSync().sourceHash, UNCONFIRMED_HASH);

    out.length = 0;
    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.match(out[0], /^Not pushed: the page changed remotely and your files have not changed since the last sync/);
    assert.equal(uploads, 0);

    // After pulling, the push goes through.
    out.length = 0;
    assert.equal(await run(() => projectsCmd.pull()), 0);
    fs.writeFileSync(path.join(dir, 'landing.page'), `${NEW_REMOTE}\np: edit\n`);
    assert.equal(await run(() => buildsCmd.push()), 0);
  });

  test('no-arg redeploy of the just-pushed build records a confirmed baseline; edit and push goes through', async () => {
    builds[0].raw_content = OLD_REMOTE;
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();
    assert.equal(await run(() => buildsCmd.push()), 0);
    const pushedId = readConfig().buildId;

    out.length = 0;
    assert.equal(await run(() => buildsCmd.redeploy()), 0);
    assert.ok(!out.some((l) => l.includes('run "micropage projects pull"')));
    const s = readSync();
    assert.equal(s.buildId, pushedId);
    assert.equal(s.sourceHash, pageHash(LOCAL));
    assert.equal(s.localHash, pageHash(LOCAL));

    fs.writeFileSync(path.join(dir, 'landing.page'), `${LOCAL}\np: more\n`);
    out.length = 0;
    assert.equal(await run(() => buildsCmd.push()), 0);
  });

  test('redeploy whose local files equal the redeployed page: the next push proceeds', async () => {
    fs.writeFileSync(path.join(dir, 'landing.page'), NEW_REMOTE);
    writeConfig({ projectId: 3, buildId: 7 });

    assert.equal(await run(() => buildsCmd.redeploy('12')), 0);
    assert.equal(await run(() => buildsCmd.push()), 0);
  });

  test('CRLF and trailing-whitespace-only differences are not refused, even without a sync record', async () => {
    const crlf = `\r\n\r\n${NEW_REMOTE.split('\n').map((l) => `${l}   \t`).join('\r\n')}\r\n\r\n`;
    fs.writeFileSync(path.join(dir, 'landing.page'), crlf);
    writeConfig({ projectId: 3, buildId: 6 });
    // A stale baseline that would otherwise read as a conflict.
    savePageSync(dir, { projectId: 3, buildId: 6, sourceHash: pageHash(OLD_REMOTE), localHash: pageHash('something else') });

    assert.equal(await run(() => buildsCmd.push()), 0);
    assert.ok(!out.some((l) => l.startsWith('Not pushed')));
    assert.equal(readSync().sourceHash, pageHash(NEW_REMOTE));
  });

  test('two .page files: push, pull, then push again is not refused', async () => {
    project.active_build_id = null;
    builds.length = 0;
    fs.writeFileSync(path.join(dir, 'landing.page'), '[site]\ntitle: Two\n\n/// hero\nh1: Hi\n');
    fs.writeFileSync(path.join(dir, 'about.page'), '/// about\np: About us\n');
    writeConfig({ projectId: 3 });

    assert.equal(await run(() => buildsCmd.push()), 0);
    const first = builds.find((b) => b.id === project.active_build_id);
    assert.equal(first.raw_content, '[site]\ntitle: Two\n\n/// hero\nh1: Hi\n\n/// about\np: About us');

    out.length = 0;
    assert.equal(await run(() => projectsCmd.pull()), 0);
    // pull writes the merged remote into landing.page and keeps about.page,
    // so the merged local text now holds the about section twice.
    const merged = require('../src/parser').readPageFilesWithMap(dir).text;
    assert.equal((merged.match(/p: About us/g) || []).length, 2);

    out.length = 0;
    assert.equal(await run(() => buildsCmd.push()), 0, out.join('\n'));
    assert.ok(!out.some((l) => l.startsWith('Not pushed')));
  });

  test('projects create then an immediate push goes through', async () => {
    const realFrom = supabase.db.from;
    supabase.db.from = (table) => {
      const q = realFrom(table);
      if (table === 'projects') {
        q.insert = async (data) => [{ id: 3, uuid: 'uuid-3', domain: 'fresh', ...data }];
      }
      return q;
    };
    project.active_build_id = null;
    builds.length = 0;

    assert.equal(await run(() => projectsCmd.create('fresh')), 0);
    const created = path.join(dir, 'fresh');
    const s = JSON.parse(fs.readFileSync(path.join(created, '.micropage', 'page-sync.json'), 'utf8'));
    assert.equal(s.projectId, 3);
    assert.equal(s.sourceHash, null);
    assert.match(s.localHash, /^v1:/);

    process.chdir(created);
    out.length = 0;
    assert.equal(await run(() => buildsCmd.push()), 0, out.join('\n'));
    assert.ok(project.active_build_id >= 500);
    const after = JSON.parse(fs.readFileSync(path.join(created, '.micropage', 'page-sync.json'), 'utf8'));
    assert.equal(after.buildId, project.active_build_id);
  });

  test('a corrupt page-sync.json falls back to the legacy check (refused when buildId is stale) without crashing', async () => {
    writeConfig({ projectId: 3, buildId: 6 });
    fs.writeFileSync(syncFile(), '{"version":1,"projectId":3,"sourceH');

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.match(out[0], /^Not pushed: the page changed remotely since this folder last synced/);
    assert.equal(inserts().length, 0);
  });

  test('a corrupt page-sync.json with buildId equal to the active deployed build proceeds and rewrites the file', async () => {
    writeConfig({ projectId: 3, buildId: 7 });
    fs.writeFileSync(syncFile(), 'not json');

    assert.equal(await run(() => buildsCmd.push()), 0, out.join('\n'));
    assert.equal(readSync().sourceHash, pageHash(LOCAL));
  });

  test('a page-sync.json from another project is ignored', async () => {
    writeConfig({ projectId: 3, buildId: 6 });
    // Would read as "clean" if it were honored.
    savePageSync(dir, { projectId: 99, buildId: 7, sourceHash: pageHash(NEW_REMOTE), localHash: pageHash(NEW_REMOTE) });

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.match(out[0], /^Not pushed: the page changed remotely since this folder last synced/);
    assert.equal(inserts().length, 0);
  });

  test('--force records a fresh baseline, so the next plain push after a local edit succeeds', async () => {
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();

    assert.equal(await run(() => buildsCmd.push({ force: true })), 0);
    const forced = project.active_build_id;
    assert.ok(forced >= 500);

    out.length = 0;
    fs.writeFileSync(path.join(dir, 'landing.page'), `${LOCAL}\np: one more line\n`);
    assert.equal(await run(() => buildsCmd.push()), 0, out.join('\n'));
    assert.ok(!out.some((l) => l.startsWith('Not pushed')));
    // The forced build is a draft, so the plain push reuses it in place.
    assert.equal(project.active_build_id, forced);
    assert.match(builds.find((b) => b.id === forced).raw_content, /p: one more line/);
  });

  test('--force on a reused draft: a concurrent save cannot cause a conflict, the push wins', async () => {
    builds[0] = { id: 7, number: 12, status: 'draft', raw_content: OLD_REMOTE };
    writeConfig({ projectId: 3, buildId: 7 });
    savePageSync(dir, { projectId: 3, buildId: 7, sourceHash: pageHash(OLD_REMOTE), localHash: pageHash(OLD_REMOTE) });
    behavior.beforeRpc = () => { builds[0].raw_content = NEW_REMOTE; project.page_revision += 3; };

    assert.equal(await run(() => buildsCmd.push({ force: true })), 0, out.join('\n'));
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].args.p_build_id, 7);
    assert.equal(rpcCalls[0].args.p_expected_revision, null);
    assert.equal(builds[0].raw_content.trim(), LOCAL);
    assert.ok(!out.some((l) => l.startsWith('Not pushed')));
    assert.ok(out.includes('Updated build v12.'));
    assert.equal(readSync().sourceHash, pageHash(LOCAL));
  });

  test('publish --force pushes over a remote change and publishes', async () => {
    writeConfig({ projectId: 3, buildId: 6 });
    baselineFromOldRemote();

    assert.equal(await run(() => buildsCmd.publish({ force: true })), 0, out.join('\n'));
    assert.ok(invocations.some((i) => i.name === 'publish-build'));
  });

  test('draft reuse: the active draft edited in place by the editor is refused, and the draft is not overwritten', async () => {
    builds[0] = { id: 7, number: 12, status: 'draft', raw_content: OLD_REMOTE };
    fs.writeFileSync(path.join(dir, 'landing.page'), OLD_REMOTE);
    writeConfig({ projectId: 3, buildId: 7 });
    savePageSync(dir, { projectId: 3, buildId: 7, sourceHash: pageHash(OLD_REMOTE), localHash: pageHash(OLD_REMOTE) });

    // Editor saves into the same draft row; the CLI user edits locally.
    builds[0].raw_content = NEW_REMOTE;
    fs.writeFileSync(path.join(dir, 'landing.page'), LOCAL);

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.equal(out[0], 'Not pushed: the page changed remotely since this folder last synced (now build v12, status draft).');
    assert.equal(builds[0].raw_content, NEW_REMOTE);
    assert.equal(ops.filter((o) => o.op === 'update').length, 0);
    assert.equal(rpcCalls.length, 0);
    assert.equal(uploads, 0);
  });

  test('draft reuse: the active draft edited in place while local files are unchanged reads as behind', async () => {
    builds[0] = { id: 7, number: 12, status: 'draft', raw_content: NEW_REMOTE };
    fs.writeFileSync(path.join(dir, 'landing.page'), OLD_REMOTE);
    writeConfig({ projectId: 3, buildId: 7 });
    savePageSync(dir, { projectId: 3, buildId: 7, sourceHash: pageHash(OLD_REMOTE), localHash: pageHash(OLD_REMOTE) });

    assert.equal(await run(() => buildsCmd.push()), 1);
    assert.match(out[0], /^Not pushed: the page changed remotely and your files have not changed/);
    assert.equal(builds[0].raw_content, NEW_REMOTE);
  });

  test('projects fetch writes the active build, records the baseline, and the next edited push goes through', async () => {
    project.name = 'fetched';
    builds.push({ id: 9, number: 13, status: 'draft', raw_content: 'newer draft' });

    assert.equal(await run(() => projectsCmd.fetch('mpa.example')), 0, out.join('\n'));
    const fetched = path.join(dir, 'fetched');
    assert.equal(fs.readFileSync(path.join(fetched, 'landing.page'), 'utf8'), NEW_REMOTE);
    const s = JSON.parse(fs.readFileSync(path.join(fetched, '.micropage', 'page-sync.json'), 'utf8'));
    assert.equal(s.projectId, 3);
    assert.equal(s.buildId, 7);
    assert.equal(s.sourceHash, pageHash(NEW_REMOTE));

    process.chdir(fetched);
    fs.writeFileSync(path.join(fetched, 'landing.page'), `${NEW_REMOTE}\np: edit\n`);
    out.length = 0;
    assert.equal(await run(() => buildsCmd.push()), 0, out.join('\n'));
  });

  test('draft reuse, remote untouched: the draft is updated in place and the baseline advances', async () => {
    builds[0] = { id: 7, number: 12, status: 'draft', raw_content: OLD_REMOTE };
    writeConfig({ projectId: 3, buildId: 7 });
    savePageSync(dir, { projectId: 3, buildId: 7, sourceHash: pageHash(OLD_REMOTE), localHash: pageHash(OLD_REMOTE) });

    assert.equal(await run(() => buildsCmd.push()), 0, out.join('\n'));
    assert.equal(inserts().length, 0);
    assert.equal(rpcCalls[0].args.p_build_id, 7);
    assert.equal(rpcCalls[0].args.p_expected_revision, 5);
    assert.ok(out.includes('Updated build v12.'));
    assert.equal(builds[0].raw_content.trim(), LOCAL);
    assert.equal(readSync().sourceHash, pageHash(LOCAL));
  });
});
