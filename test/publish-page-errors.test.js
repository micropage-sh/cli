'use strict';
/**
 * Publishing is refused while the page has parser errors: publish and the
 * deploy-token deploy stop after saving the draft, and a publish-build
 * refusal (422 page_errors, 503 check_unavailable) is printed as plain lines.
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
const { makeRpc } = require('./save-page-fake');
const {
  errorFailures,
  publishBlockedMessage,
  publishRefusalLines,
  reportPublishRefusal,
} = require('../src/diagnostics');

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

function serverError(status, data) {
  const err = new Error(data.error);
  err.status = status;
  err.data = data;
  return err;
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

const dropped = { line: 4, column: 3, severity: 'error', code: 'dropped-block', message: 'Unknown block "heroo"' };
const missingAlt = { line: 4, column: 1, severity: 'warning', code: 'missing-alt', message: 'Image has no alt text' };

const pageErrors = (diagnostics, extra = {}) => serverError(422, {
  error: 'Publishing is blocked: 1 error in the page. Line 4: Unknown block "heroo". Fix them, save, then publish again.',
  code: 'page_errors',
  error_count: diagnostics.length,
  diagnostics,
  ...extra,
});

const checkUnavailable = () => serverError(503, {
  error: 'Could not check the page for errors right now. Nothing was published. Try again.',
  code: 'check_unavailable',
});

const BUILD_CHANGED = 'The page changed while it was being checked. Nothing was published. Publish again.';
const buildChanged = () => serverError(409, { error: BUILD_CHANGED, code: 'build_changed' });
const checkFailed = () => serverError(422, { error: 'The page text is too long to check.', code: 'page_check_failed' });

const map = { text: '', files: [{ name: 'site.page', startLine: 1, lineCount: 10, leadingLines: 0 }] };

describe('errorFailures', () => {
  test('keeps errors only; warnings, hints and unknown severities never block', () => {
    const list = [
      dropped,
      missingAlt,
      { line: 1, severity: 'hint', code: 'h', message: 'm' },
      { line: 2, severity: 'novel', code: 'n', message: 'm' },
      null,
    ];
    assert.deepEqual(errorFailures(list), [dropped]);
  });

  test('no diagnostics (an older parser) blocks nothing', () => {
    assert.deepEqual(errorFailures(null), []);
    assert.deepEqual(errorFailures(undefined), []);
  });
});

describe('publishBlockedMessage', () => {
  test('says the draft was saved and not published, singular and plural', () => {
    assert.equal(
      publishBlockedMessage([dropped]),
      'Draft saved, but not published: 1 error in the page. Fix it, then publish again.',
    );
    assert.equal(
      publishBlockedMessage([dropped, dropped], 'Build v12 saved as a draft'),
      'Build v12 saved as a draft, but not published: 2 errors in the page. Fix them, then publish again.',
    );
  });
});

describe('publishRefusalLines', () => {
  test('page_errors without a map: merged lines and a pointer to micropage check', () => {
    const lines = publishRefusalLines(pageErrors([dropped]));
    assert.equal(lines[0], '<merged>:4:3: error: Unknown block "heroo" [dropped-block]');
    assert.equal(lines[1], 'Not published: 1 error in the page.');
    assert.match(lines[2], /Run `micropage check`/);
    assert.equal(lines.length, 3);
  });

  test('page_errors with the pushed line map: file lines, says the draft is saved', () => {
    const lines = publishRefusalLines(pageErrors([dropped, { ...dropped, line: 6, column: undefined }]), { map });
    assert.deepEqual(lines, [
      'site.page:4:3: error: Unknown block "heroo" [dropped-block]',
      'site.page:6:1: error: Unknown block "heroo" [dropped-block]',
      'Not published: 2 errors in the page.',
      'The draft is saved. Fix them, then publish again.',
    ]);
  });

  test('error_count above the listed diagnostics adds an "and N more" line', () => {
    const lines = publishRefusalLines(pageErrors([dropped], { error_count: 7 }), { map });
    assert.equal(lines[1], 'and 6 more');
    assert.equal(lines[2], 'Not published: 7 errors in the page.');
  });

  test('page_errors without usable diagnostics falls back to the server sentence', () => {
    const err = pageErrors([], { diagnostics: 'nope' });
    assert.deepEqual(publishRefusalLines(err), [err.data.error]);
  });

  test('control characters in server text do not reach the terminal', () => {
    const lines = publishRefusalLines(pageErrors([{ ...dropped, message: 'bad\u001b[31m' }]));
    assert.ok(!lines.join('\n').includes('\u001b'));
  });

  test('check_unavailable prints the server sentence, or a default without one', () => {
    assert.deepEqual(publishRefusalLines(checkUnavailable()), [
      'Could not check the page for errors right now. Nothing was published. Try again.',
    ]);
    assert.deepEqual(publishRefusalLines(serverError(503, { code: 'check_unavailable' })), [
      'Could not check the page for errors right now. Nothing was published. Try again.',
    ]);
  });

  test('build_changed prints the server sentence, or a default without one', () => {
    assert.deepEqual(publishRefusalLines(buildChanged()), [BUILD_CHANGED]);
    assert.deepEqual(publishRefusalLines(serverError(409, { code: 'build_changed' })), [BUILD_CHANGED]);
  });

  test('page_check_failed prints the compiler message as the reason', () => {
    assert.deepEqual(publishRefusalLines(checkFailed()), ['Not published: The page text is too long to check.']);
    assert.deepEqual(
      publishRefusalLines(serverError(422, { code: 'page_check_failed' })),
      ['Not published: the page could not be checked for errors.'],
    );
  });

  test('other failures are not claimed', () => {
    assert.equal(publishRefusalLines(serverError(409, { error: 'Already publishing' })), null);
    assert.equal(publishRefusalLines(serverError(422, { error: 'Bad request' })), null);
    assert.equal(publishRefusalLines(serverError(502, { error: 'Publisher unreachable' })), null);
    assert.equal(publishRefusalLines(serverError(500, { error: 'x', code: 'page_errors' })), null);
    assert.equal(publishRefusalLines(new Error('network')), null);
    assert.equal(publishRefusalLines(null), null);
  });

  test('reportPublishRefusal logs each line and reports whether it handled the error', () => {
    const logged = [];
    assert.equal(reportPublishRefusal(checkUnavailable(), { log: (l) => logged.push(l) }), true);
    assert.equal(logged.length, 1);
    assert.equal(reportPublishRefusal(new Error('network'), { log: (l) => logged.push(l) }), false);
    assert.equal(logged.length, 1);
  });
});

describe('builds publish and redeploy with page errors', () => {
  let dir;
  let out;
  let builds;
  let ops;
  let invocations;
  let parseResponse;
  let publishError;
  let project;
  let failRestore;
  let buildsCmd;
  const originalCwd = process.cwd();
  const saved = {};

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'micropage-cli-publish-'));
    fs.mkdirSync(path.join(dir, '.micropage'));
    fs.writeFileSync(path.join(dir, 'site.page'), '[Home -> /]\n\n/// hero\nh1: Hi\n');
    process.chdir(dir);

    builds = [];
    ops = [];
    invocations = [];
    parseResponse = { pages: [] };
    publishError = null;
    project = { custom_domain: null, active_build_id: 5, page_revision: 0 };
    failRestore = false;
    out = [];
    let nextId = 500;

    for (const k of ['getValidAccessToken', 'uploadAssetsWithToken', 'getMaxDeployEventIdForBuild']) {
      saved[k] = supabase[k];
    }
    saved.from = supabase.db.from;
    saved.rpc = supabase.db.rpc;
    saved.invoke = supabase.fn.invoke;
    saved.exit = process.exit;
    saved.log = console.log;
    saved.error = console.error;
    saved.fetch = global.fetch;

    supabase.db.rpc = makeRpc({ builds, project, calls: [] });
    supabase.db.from = (table) => {
      const filters = {};
      const q = {
        select() { return q; },
        eq(col, val) { filters[col] = val; return q; },
        async single() {
          if (table === 'projects') return { ...project };
          if (table !== 'builds') return null;
          if (filters.number !== undefined) return builds.find((b) => b.number === filters.number) || null;
          return builds.find((b) => String(b.id) === String(filters.id)) || null;
        },
        async insert(data) {
          const row = { id: nextId++, number: builds.length + 1, ...data };
          builds.push(row);
          return [row];
        },
        async update(data) {
          ops.push({ table, data, filters: { ...filters } });
          if (table === 'projects') {
            if (failRestore && data.active_build_id === 5) throw new Error('row locked');
            Object.assign(project, data);
            return [project];
          }
          if (table !== 'builds') return [];
          const row = builds.find((b) => String(b.id) === String(filters.id));
          if (!row) return [];
          Object.assign(row, data);
          return [row];
        },
      };
      return q;
    };
    supabase.fn.invoke = async (name, body) => {
      invocations.push({ name, body });
      if (name === 'publish-build' && publishError) throw publishError;
      return {};
    };
    supabase.getValidAccessToken = async () => 'token';
    supabase.uploadAssetsWithToken = async () => 0;
    supabase.getMaxDeployEventIdForBuild = async () => 0;
    global.fetch = async (url) => {
      if (String(url).endsWith('/parse')) return jsonResponse(200, parseResponse);
      throw new Error(`unexpected fetch ${url}`);
    };
    process.exit = (code) => { throw new ExitCalled(code); };
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));

    // builds.js destructures the supabase helpers at require time.
    delete require.cache[require.resolve('../src/commands/builds')];
    buildsCmd = require('../src/commands/builds');
  });

  afterEach(() => {
    for (const k of ['getValidAccessToken', 'uploadAssetsWithToken', 'getMaxDeployEventIdForBuild']) {
      supabase[k] = saved[k];
    }
    supabase.db.from = saved.from;
    supabase.db.rpc = saved.rpc;
    supabase.fn.invoke = saved.invoke;
    process.exit = saved.exit;
    console.log = saved.log;
    console.error = saved.error;
    global.fetch = saved.fetch;
    process.chdir(originalCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeConfig(cfg) {
    fs.writeFileSync(path.join(dir, '.micropage', 'project.json'), JSON.stringify(cfg));
  }

  const publishCalls = () => invocations.filter((i) => i.name === 'publish-build');

  test('publish with a parser error saves the draft, does not publish, exits 1', async () => {
    writeConfig({ projectId: 3 });
    parseResponse = { pages: [], diagnostics: [dropped, missingAlt] };

    assert.equal(await run(() => buildsCmd.publish()), 1);

    assert.equal(publishCalls().length, 0, 'publish-build is never called');
    assert.equal(invocations.filter((i) => i.name === 'delete-build').length, 0, 'the draft is kept');
    assert.deepEqual(builds[0].json_content, { pages: [] }, 'the draft was saved');
    assert.ok(out.includes('site.page:4:3: error: Unknown block "heroo" [dropped-block]'));
    assert.ok(out.includes('site.page:4:1: warning: Image has no alt text [missing-alt]'));
    assert.equal(
      out[out.length - 1],
      'Draft saved as build v1, but not published: 1 error in the page. Fix it, then publish again.',
    );
  });

  test('publish with only warnings and hints still publishes', async () => {
    writeConfig({ projectId: 3 });
    parseResponse = { pages: [], diagnostics: [missingAlt, { line: 1, severity: 'hint', code: 'h', message: 'm' }] };

    assert.equal(await run(() => buildsCmd.publish()), 0);
    assert.equal(publishCalls().length, 1);
  });

  test('push alone with a parser error still saves the draft and exits 0', async () => {
    writeConfig({ projectId: 3 });
    parseResponse = { pages: [], diagnostics: [dropped] };

    assert.equal(await run(() => buildsCmd.push()), 0);
    assert.deepEqual(builds[0].json_content, { pages: [] });
    assert.ok(!out.some((l) => /not published/i.test(l)));
  });

  test('publish: a server page_errors refusal is printed against the local files', async () => {
    writeConfig({ projectId: 3 });
    publishError = pageErrors([dropped]);

    assert.equal(await run(() => buildsCmd.publish()), 1);
    assert.deepEqual(out.slice(-3), [
      'site.page:4:3: error: Unknown block "heroo" [dropped-block]',
      'Not published: 1 error in the page.',
      'The draft is saved. Fix it, then publish again.',
    ]);
    assert.ok(!out.some((l) => l.startsWith('Publish failed:')));
    assert.ok(!out.some((l) => l.startsWith('Publish triggered')));
  });

  test('publish: check_unavailable prints the server sentence and exits 1', async () => {
    writeConfig({ projectId: 3 });
    publishError = checkUnavailable();

    assert.equal(await run(() => buildsCmd.publish()), 1);
    assert.equal(out[out.length - 1], 'Could not check the page for errors right now. Nothing was published. Try again.');
    assert.ok(!out.some((l) => l.startsWith('Publish failed:')));
  });

  test('publish: build_changed prints the server sentence and exits 1', async () => {
    writeConfig({ projectId: 3 });
    publishError = buildChanged();

    assert.equal(await run(() => buildsCmd.publish()), 1);
    assert.equal(out[out.length - 1], BUILD_CHANGED);
    assert.ok(!out.some((l) => l.startsWith('Publish failed:')));
  });

  test('publish without a push: a server page_errors refusal lists merged lines', async () => {
    builds.push({ id: 7, number: 2, status: 'draft' });
    writeConfig({ projectId: 3, buildId: 7 });
    publishError = pageErrors([dropped]);

    assert.equal(await run(() => buildsCmd.publish({ noPush: true })), 1);
    assert.deepEqual(publishCalls().map((c) => c.body), [{ buildId: 7, projectId: 3 }]);
    assert.ok(!out.includes('Pushing local content…'));
    const tail = out.slice(-3);
    assert.equal(tail[0], '<merged>:4:3: error: Unknown block "heroo" [dropped-block]');
    assert.equal(tail[1], 'Not published: 1 error in the page.');
    assert.match(tail[2], /Run `micropage check`/);
    assert.ok(!out.some((l) => /draft is saved/i.test(l)));
  });

  test('publish: other failures keep the "Publish failed:" line', async () => {
    writeConfig({ projectId: 3 });
    publishError = serverError(502, { error: 'Publisher unreachable' });

    assert.equal(await run(() => buildsCmd.publish()), 1);
    assert.equal(out[out.length - 1], 'Publish failed: Publisher unreachable');
  });

  test('redeploy: page_errors lists merged lines and points to micropage check', async () => {
    builds.push({ id: 7, number: 2, status: 'deployed' });
    writeConfig({ projectId: 3, buildId: 7 });
    publishError = pageErrors([dropped]);

    assert.equal(await run(() => buildsCmd.redeploy()), 1);
    const tail = out.slice(-3);
    assert.equal(tail[0], '<merged>:4:3: error: Unknown block "heroo" [dropped-block]');
    assert.equal(tail[1], 'Not published: 1 error in the page.');
    assert.match(tail[2], /Run `micropage check`/);
    assert.ok(!out.some((l) => l.startsWith('Publish failed:')));
  });

  const readConfig = () => JSON.parse(fs.readFileSync(path.join(dir, '.micropage', 'project.json'), 'utf8'));

  test('redeploy: check_unavailable prints the server sentence and exits 1', async () => {
    builds.push({ id: 7, number: 2, status: 'deployed' });
    writeConfig({ projectId: 3, buildId: 7 });
    publishError = checkUnavailable();

    assert.equal(await run(() => buildsCmd.redeploy()), 1);
    assert.equal(out[out.length - 1], 'Could not check the page for errors right now. Nothing was published. Try again.');
  });

  for (const [name, makeError] of [
    ['page_errors', () => pageErrors([dropped])],
    ['check_unavailable', checkUnavailable],
    ['page_check_failed', checkFailed],
    ['build_changed', buildChanged],
  ]) {
    test(`redeploy: a ${name} refusal restores the previous active build and local buildId, silently`, async () => {
      builds.push({ id: 5, number: 1, status: 'deployed' }, { id: 7, number: 2, status: 'deployed' });
      writeConfig({ projectId: 3, buildId: 5 });
      publishError = makeError();

      assert.equal(await run(() => buildsCmd.redeploy('v2')), 1);
      const activeWrites = ops.filter((o) => o.table === 'projects').map((o) => o.data.active_build_id);
      assert.deepEqual(activeWrites, [7, 5]);
      assert.equal(project.active_build_id, 5);
      assert.equal(readConfig().buildId, 5, 'local buildId is back to what it was before the command');
      assert.ok(!out.some((l) => /restore/i.test(l)));
    });
  }

  test('redeploy: a failed restore is reported', async () => {
    builds.push({ id: 7, number: 2, status: 'deployed' });
    writeConfig({ projectId: 3, buildId: 7 });
    publishError = pageErrors([dropped]);
    failRestore = true;

    assert.equal(await run(() => buildsCmd.redeploy()), 1);
    assert.equal(project.active_build_id, 7);
    assert.equal(
      out[out.length - 1],
      'Could not restore the previous active build (id 5): row locked. '
        + 'Build v2 is still the active build, though it was not published.',
    );
  });

  test('redeploy: a project with no previous active build is reset to none', async () => {
    builds.push({ id: 7, number: 2, status: 'deployed' });
    writeConfig({ projectId: 3, buildId: 7 });
    project.active_build_id = null;
    publishError = pageErrors([dropped]);

    assert.equal(await run(() => buildsCmd.redeploy()), 1);
    assert.equal(project.active_build_id, null);
  });

  test('redeploy: other failures leave the chosen build active, as before', async () => {
    builds.push({ id: 7, number: 2, status: 'deployed' });
    writeConfig({ projectId: 3, buildId: 7 });
    publishError = serverError(502, { error: 'Publisher unreachable' });

    assert.equal(await run(() => buildsCmd.redeploy()), 1);
    assert.equal(project.active_build_id, 7);
    assert.equal(out[out.length - 1], 'Publish failed: Publisher unreachable');
  });

  test('redeploy: success sets the active build and publishes', async () => {
    builds.push({ id: 7, number: 2, status: 'deployed' });
    writeConfig({ projectId: 3, buildId: 7 });

    assert.equal(await run(() => buildsCmd.redeploy()), 0);
    assert.equal(project.active_build_id, 7);
    assert.equal(publishCalls().length, 1);
  });
});

describe('projects deploy with page errors', () => {
  const saved = {};
  const stubbed = ['exchangeDeployTokenForAccessToken', 'uploadAssetsWithToken', 'getMaxDeployEventIdForBuild', 'invokePublishBuild'];
  let dir;
  let out;
  let calls;
  let published;
  let parseResponse;
  let publishError;
  let projects;
  const originalCwd = process.cwd();

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'micropage-cli-deploy-'));
    fs.writeFileSync(path.join(dir, 'landing.page'), '[Home -> /]\n\n/// heroo\nh1: Hi\n');
    process.chdir(dir);
    out = [];
    calls = [];
    published = [];
    publishError = null;
    parseResponse = { pages: [] };

    for (const k of stubbed) saved[k] = supabase[k];
    saved.fetch = global.fetch;
    saved.exit = process.exit;
    saved.log = console.log;
    saved.error = console.error;

    supabase.exchangeDeployTokenForAccessToken = async () => ({ access_token: 'jwt', project_id: 3 });
    supabase.uploadAssetsWithToken = async () => 0;
    supabase.getMaxDeployEventIdForBuild = async () => 0;
    supabase.invokePublishBuild = async (...a) => {
      published.push(a);
      if (publishError) throw publishError;
    };
    global.fetch = async (url, options) => {
      const u = String(url);
      calls.push({ url: u, method: options.method });
      if (u.endsWith('/rest/v1/builds') && options.method === 'POST') {
        return jsonResponse(201, [{ id: 900, number: 12, status: 'draft' }]);
      }
      if (u.endsWith('/parse')) return jsonResponse(200, parseResponse);
      if (u.includes('/rest/v1/builds?id=eq.900') && options.method === 'PATCH') {
        return jsonResponse(200, [{ id: 900, number: 12, status: 'draft' }]);
      }
      throw new Error(`unexpected fetch ${options.method} ${u}`);
    };
    process.exit = (code) => { throw new ExitCalled(code); };
    console.log = (...a) => out.push(a.join(' '));
    console.error = (...a) => out.push(a.join(' '));

    delete require.cache[require.resolve('../src/commands/projects')];
    projects = require('../src/commands/projects');
  });

  afterEach(() => {
    for (const k of stubbed) supabase[k] = saved[k];
    global.fetch = saved.fetch;
    process.exit = saved.exit;
    console.log = saved.log;
    console.error = saved.error;
    process.chdir(originalCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('a parser error keeps the build as a draft, does not publish, exits 1', async () => {
    parseResponse = { pages: [], diagnostics: [{ ...dropped, line: 3, column: 1 }] };

    assert.equal(await run(() => projects.deploy('uuid', 'tok', {})), 1);

    assert.equal(published.length, 0);
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, 1, 'json_content was stored');
    assert.ok(!calls.some((c) => c.url.endsWith('/functions/v1/delete-build')), 'the draft is kept');
    assert.ok(out.includes('landing.page:3:1: error: Unknown block "heroo" [dropped-block]'));
    assert.ok(out.includes(
      'Build v12 saved as a draft, but not published: 1 error in the page. Fix it, then publish again.',
    ));
    assert.ok(!out.includes('Publishing…'));
  });

  test('warnings do not block the deploy', async () => {
    parseResponse = { pages: [], diagnostics: [{ ...missingAlt, line: 3 }] };

    assert.equal(await run(() => projects.deploy('uuid', 'tok', {})), 0);
    assert.equal(published.length, 1);
  });

  test('a server page_errors refusal after a push is printed against the local files', async () => {
    publishError = pageErrors([{ ...dropped, line: 3, column: 1 }]);

    assert.equal(await run(() => projects.deploy('uuid', 'tok', {})), 1);
    assert.deepEqual(out.slice(-3), [
      'landing.page:3:1: error: Unknown block "heroo" [dropped-block]',
      'Not published: 1 error in the page.',
      'The draft is saved. Fix it, then publish again.',
    ]);
    assert.ok(!out.some((l) => l.startsWith('Deploy failed:')));
  });

  test('--build: page_errors lists merged lines; nothing is read from the folder', async () => {
    publishError = pageErrors([dropped]);

    assert.equal(await run(() => projects.deploy('uuid', 'tok', { build: '77' })), 1);
    assert.equal(calls.length, 0);
    const tail = out.slice(-3);
    assert.equal(tail[0], '<merged>:4:3: error: Unknown block "heroo" [dropped-block]');
    assert.match(tail[2], /Run `micropage check`/);
    assert.ok(!out.some((l) => l.startsWith('Deploy failed:')));
  });

  test('build_changed prints the server sentence and exits 1', async () => {
    publishError = buildChanged();

    assert.equal(await run(() => projects.deploy('uuid', 'tok', {})), 1);
    assert.equal(out[out.length - 1], BUILD_CHANGED);
    assert.ok(!out.some((l) => l.startsWith('Deploy failed:')));
  });

  test('check_unavailable prints the server sentence and exits 1', async () => {
    publishError = checkUnavailable();

    assert.equal(await run(() => projects.deploy('uuid', 'tok', {})), 1);
    assert.equal(out[out.length - 1], 'Could not check the page for errors right now. Nothing was published. Try again.');
    assert.ok(!out.some((l) => l.startsWith('Deploy failed:')));
  });
});
