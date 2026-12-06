'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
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
} = require('../src/page-sync');
const { readPageFilesWithMap } = require('../src/parser');

describe('normalizePage / pageHash', () => {
  test('line endings, trailing whitespace and surrounding blank lines do not count', () => {
    const a = '\n\n[site]  \r\ntitle: A\t\r\n\r\n/// hero\r\nh1: Hi   \n\n';
    const b = '[site]\ntitle: A\n\n/// hero\nh1: Hi';
    assert.equal(normalizePage(a), b);
    assert.equal(pageHash(a), pageHash(b));
    assert.match(pageHash(b), /^v1:[0-9a-f]{64}$/);
  });

  test('content changes change the hash', () => {
    assert.notEqual(pageHash('h1: Hi'), pageHash('h1: Hello'));
    assert.notEqual(pageHash('  h1: Hi'), pageHash('h1: Hi\n  x'));
  });
});

describe('classifyPush', () => {
  const OLD_REMOTE = '[site]\ntitle: MPA\n\n/// hero\nh1: Energie';
  const NEW_REMOTE = '[site]\ntitle: MPA\nlang: fr\n\n/// hero\nh1: Energie';
  const OLD_LOCAL = OLD_REMOTE;
  const EDITED_LOCAL = '[site]\ntitle: MPA\n\n/// hero\nh1: Energie\nbutton: Contact -> /contact';
  const deployed = (raw, id = 434, number = 12) => ({ id, number, status: 'deployed', raw_content: raw });
  const draft = (raw, id = 434, number = 12) => ({ id, number, status: 'draft', raw_content: raw });
  const baselineFor = (source, local) => ({ sourceHash: pageHash(source), localHash: pageHash(local) });

  const cases = [
    {
      name: 'no active build',
      args: { localText: EDITED_LOCAL, remote: null, baseline: null },
      want: { proceed: true, state: 'no-remote' },
    },
    {
      name: 'active build with empty raw_content',
      args: { localText: EDITED_LOCAL, remote: deployed('  \n'), baseline: null },
      want: { proceed: true, state: 'no-remote' },
    },
    {
      name: 'remote equals local after normalization',
      args: { localText: `${NEW_REMOTE}\r\n`, remote: deployed(NEW_REMOTE), baseline: baselineFor('x', 'y') },
      want: { proceed: true, state: 'same' },
    },
    {
      name: 'baseline: remote unchanged since sync, local edited',
      args: { localText: EDITED_LOCAL, remote: deployed(OLD_REMOTE), baseline: baselineFor(OLD_REMOTE, OLD_LOCAL) },
      want: { proceed: true, state: 'clean' },
    },
    {
      name: 'baseline: remote changed, local unchanged -> behind',
      args: { localText: OLD_LOCAL, remote: deployed(NEW_REMOTE), baseline: baselineFor(OLD_REMOTE, OLD_LOCAL) },
      want: { proceed: false, state: 'behind' },
    },
    {
      name: 'baseline: both changed -> conflict',
      args: { localText: EDITED_LOCAL, remote: deployed(NEW_REMOTE), baseline: baselineFor(OLD_REMOTE, OLD_LOCAL) },
      want: { proceed: false, state: 'conflict' },
    },
    {
      name: 'baseline wins over project.json buildId',
      args: {
        localText: EDITED_LOCAL,
        remote: deployed(NEW_REMOTE),
        baseline: baselineFor(OLD_REMOTE, OLD_LOCAL),
        configBuildId: 434,
      },
      want: { proceed: false, state: 'conflict' },
    },
    {
      name: 'unconfirmed baseline: remote differs from local -> refused',
      args: {
        localText: EDITED_LOCAL,
        remote: deployed(NEW_REMOTE),
        baseline: { sourceHash: UNCONFIRMED_HASH, localHash: pageHash(EDITED_LOCAL) },
      },
      want: { proceed: false, state: 'behind' },
    },
    {
      name: 'unconfirmed baseline: remote equals local -> proceeds',
      args: {
        localText: EDITED_LOCAL,
        remote: deployed(EDITED_LOCAL),
        baseline: { sourceHash: UNCONFIRMED_HASH, localHash: pageHash(EDITED_LOCAL) },
      },
      want: { proceed: true, state: 'same' },
    },
    {
      name: 'mpaenergy: remote added lang: fr, local lacks it, legacy buildId is older',
      args: { localText: EDITED_LOCAL, remote: deployed(NEW_REMOTE, 434), baseline: null, configBuildId: 400 },
      want: { proceed: false, state: 'conflict' },
    },
    {
      name: 'legacy: buildId equals active deployed build',
      args: { localText: EDITED_LOCAL, remote: deployed(OLD_REMOTE, 434), baseline: null, configBuildId: '434' },
      want: { proceed: true, state: 'legacy' },
    },
    {
      name: 'no baseline and no buildId with a differing remote',
      args: { localText: EDITED_LOCAL, remote: deployed(OLD_REMOTE), baseline: null },
      want: { proceed: false, state: 'no-record' },
    },
  ];

  for (const c of cases) {
    test(c.name, () => {
      const got = classifyPush(c.args);
      assert.equal(got.proceed, c.want.proceed);
      assert.equal(got.state, c.want.state);
      assert.equal(got.note, undefined);
    });
  }

  test('legacy: buildId equals an active draft -> proceeds with one note', () => {
    for (const status of ['draft', 'failed']) {
      const got = classifyPush({
        localText: EDITED_LOCAL,
        remote: { ...draft(OLD_REMOTE, 434, 12), status },
        baseline: null,
        configBuildId: 434,
      });
      assert.equal(got.proceed, true);
      assert.equal(got.state, 'legacy-draft');
      assert.equal(got.note, `Note: this folder has no sync record yet, so remote edits to build v12 (${status}) were not checked.`);
    }
  });
});

describe('lineDiff', () => {
  test('LCS reports only the inserted and removed lines', () => {
    const a = ['a', 'b', 'c', 'd', 'e'];
    const b = ['a', 'c', 'x', 'd', 'e', 'f'];
    const d = lineDiff(a, b);
    assert.deepEqual(d.onlyA, [1]);
    assert.deepEqual(d.onlyB, [2, 5]);
    assert.equal(d.exact, true);
  });

  test('identical inputs have no differences', () => {
    assert.deepEqual(lineDiff(['a', 'b'], ['a', 'b']), { onlyA: [], onlyB: [], exact: true });
  });

  test('large inputs fall back to a multiset diff', () => {
    const a = [];
    const b = [];
    for (let i = 0; i < 2500; i++) {
      a.push(`line ${i}`);
      b.push(`line ${2499 - i}`);
    }
    a.push('only remote');
    b.unshift('only local');
    const d = lineDiff(a, b);
    assert.equal(d.exact, false);
    assert.deepEqual(d.onlyA.map((i) => a[i]), ['only remote']);
    assert.deepEqual(d.onlyB.map((i) => b[i]), ['only local']);
  });
});

describe('[site] settings', () => {
  test('parses top-level keys, nested values, and stops at the next block', () => {
    const text = '[site]\ntitle: A\ncolors:\n  primary: #fff\n\n[site.dark]\ncolors: x\n\n[nav]\nHome -> /\n\n[site]\nlang: fr';
    const s = siteSettings(text);
    assert.deepEqual([...s.keys()], ['title', 'colors', 'lang']);
    assert.equal(s.get('colors'), '\nprimary: #fff');
  });

  test('siteDiff splits keys by side and value', () => {
    const d = siteDiff('[site]\ntitle: A\nlang: fr\n', '[site]\ntitle: B\nlogo: <- x.svg\n');
    assert.deepEqual(d, { onlyRemote: ['lang'], onlyLocal: ['logo'], differ: ['title'] });
  });
});

describe('diff summary', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'micropage-page-sync-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('maps local lines to their .page file and caps examples at 5 per side', () => {
    fs.writeFileSync(path.join(dir, 'landing.page'), '\n\n[site]\ntitle: MPA\n\n/// hero\nh1: Energie\n');
    const extra = ['/// section'];
    for (let i = 1; i <= 7; i++) extra.push(`p: extra ${i}`);
    fs.writeFileSync(path.join(dir, 'more.page'), `${extra.join('\n')}\n`);
    const map = readPageFilesWithMap(dir);
    const remote = '[site]\ntitle: MPA\nlang: fr\n\n/// hero\nh1: Energie';

    const lines = diffSummaryLines(remote, map.text, map);
    assert.deepEqual(lines, [
      'The remote has 1 line this folder lacks; this folder has 8 lines the remote lacks.',
      '[site] setting only on the remote: lang',
      'Remote only, line 3: lang: fr',
      'This folder only, more.page line 1: /// section',
      'This folder only, more.page line 2: p: extra 1',
      'This folder only, more.page line 3: p: extra 2',
      'This folder only, more.page line 4: p: extra 3',
      'This folder only, more.page line 5: p: extra 4',
      'and 3 more lines only in this folder',
    ]);
  });

  test('landing.page lines keep their file line numbers past leading blank lines', () => {
    fs.writeFileSync(path.join(dir, 'landing.page'), '\n\n[site]\ntitle: B\n');
    const map = readPageFilesWithMap(dir);
    const lines = diffSummaryLines('[site]\ntitle: A', map.text, map);
    assert.ok(lines.includes('This folder only, landing.page line 4: title: B'));
    assert.ok(lines.includes('Remote only, line 2: title: A'));
    assert.ok(lines.includes('[site] setting that differs: title'));
  });

  test('remote-only overflow and long lines are summarized', () => {
    const remote = Array.from({ length: 8 }, (_, i) => `p: r${i} ${'x'.repeat(200)}`).join('\n');
    const lines = diffSummaryLines(remote, 'p: local', null);
    assert.equal(lines[0], 'The remote has 8 lines this folder lacks; this folder has 1 line the remote lacks.');
    const examples = lines.filter((l) => l.startsWith('Remote only'));
    assert.equal(examples.length, 5);
    assert.ok(examples.every((l) => l.endsWith('...') && l.length < 160));
    assert.ok(lines.includes('and 3 more remote-only lines'));
    assert.ok(lines.includes('This folder only, line 1: p: local'));
  });

  test('refusal wording per state', () => {
    const remote = { id: 1, number: 12, status: 'deployed', raw_content: '[site]\nlang: fr' };
    const conflict = refusalLines({ state: 'conflict', remote, localText: 'x', map: null, command: 'micropage push' });
    assert.equal(conflict[0], 'Not pushed: the page changed remotely since this folder last synced (now build v12, status deployed).');
    assert.equal(
      conflict[conflict.length - 1],
      'Run "micropage projects pull" to take the remote version (it overwrites landing.page), or "micropage push --force" to overwrite the remote.',
    );
    const behind = refusalLines({ state: 'behind', remote, localText: 'x', map: null, command: 'micropage publish' });
    assert.equal(behind[0], 'Not pushed: the page changed remotely and your files have not changed since the last sync (now build v12, status deployed).');
    assert.match(behind[behind.length - 1], /"micropage publish --force"/);
    const noRecord = refusalLines({ state: 'no-record', remote, localText: 'x', map: null, command: 'micropage push' });
    assert.match(noRecord[0], /^Not pushed: the remote page differs from this folder, which has no sync record/);
    for (const l of [...conflict, ...behind]) assert.doesNotMatch(l, /\x1b\[/);
  });
});

describe('fetchActiveBuild', () => {
  function fakeDb(project, builds) {
    const calls = [];
    return {
      calls,
      from(table) {
        const filters = {};
        let columns = '*';
        const q = {
          select(cols) { columns = cols; return q; },
          eq(c, v) { filters[c] = v; return q; },
          async single() {
            calls.push({ table, columns, filters: { ...filters } });
            if (table === 'projects') return project;
            return builds.find((b) => String(b.id) === String(filters.id)) || null;
          },
        };
        return q;
      },
    };
  }

  test('reads the project (with page_revision) then the build at active_build_id', async () => {
    const db = fakeDb({ active_build_id: 9, page_revision: 14 }, [{ id: 9, number: 3, status: 'deployed', raw_content: 'x' }]);
    const r = await fetchActiveBuild(db, 5);
    assert.equal(r.activeBuildId, 9);
    assert.equal(r.pageRevision, 14);
    assert.equal(r.build.number, 3);
    assert.deepEqual(db.calls.map((c) => c.table), ['projects', 'builds']);
    assert.deepEqual(db.calls[0].columns.split(',').sort(), ['active_build_id', 'page_revision']);
  });

  test('revision 0 is kept, not treated as missing', async () => {
    const db = fakeDb({ active_build_id: 9, page_revision: 0 }, [{ id: 9, number: 3, status: 'draft', raw_content: 'x' }]);
    assert.equal((await fetchActiveBuild(db, 5)).pageRevision, 0);
  });

  test('no active build: no build query, revision still returned', async () => {
    const db = fakeDb({ active_build_id: null, page_revision: 2 }, []);
    assert.deepEqual(await fetchActiveBuild(db, 5), { activeBuildId: null, pageRevision: 2, build: null });
    assert.equal(db.calls.length, 1);
  });

  test('active build not readable: build is null, id and revision kept', async () => {
    const db = fakeDb({ active_build_id: 9, page_revision: 4 }, []);
    assert.deepEqual(await fetchActiveBuild(db, 5), { activeBuildId: 9, pageRevision: 4, build: null });
  });

  test('project row without page_revision: revision is null', async () => {
    const db = fakeDb({ active_build_id: null }, []);
    assert.equal((await fetchActiveBuild(db, 5)).pageRevision, null);
  });
});

describe('page-sync.json', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'micropage-page-sync-state-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const file = () => path.join(dir, PAGE_SYNC_FILE);

  test('round-trips and writes no temp file', () => {
    const now = new Date('2026-12-06T10:00:00Z');
    savePageSync(dir, { projectId: 3, buildId: 9, sourceHash: 'v1:a', localHash: 'v1:b', now });
    assert.deepEqual(loadPageSync(dir, 3), {
      version: 1, projectId: 3, buildId: 9, sourceHash: 'v1:a', localHash: 'v1:b', syncedAt: '2026-12-06T10:00:00.000Z',
    });
    assert.deepEqual(fs.readdirSync(path.dirname(file())), ['page-sync.json']);
  });

  test('missing file is no baseline', () => {
    assert.equal(loadPageSync(dir, 3), null);
  });

  test('corrupt, other-version, other-project or non-object files are no baseline', () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    for (const content of [
      '{"version":1,"projectId":3,',
      JSON.stringify({ version: 2, projectId: 3, sourceHash: 'v1:a' }),
      JSON.stringify({ version: 1, projectId: 4, sourceHash: 'v1:a' }),
      'null',
      '"text"',
    ]) {
      fs.writeFileSync(file(), content);
      assert.equal(loadPageSync(dir, 3), null, content);
    }
  });

  test('project id compares as a string', () => {
    savePageSync(dir, { projectId: '3', buildId: null, sourceHash: null, localHash: 'v1:b' });
    assert.equal(loadPageSync(dir, 3).localHash, 'v1:b');
  });

  test('overwrites an existing file', () => {
    savePageSync(dir, { projectId: 3, buildId: 1, sourceHash: 'v1:a', localHash: 'v1:a' });
    savePageSync(dir, { projectId: 3, buildId: 2, sourceHash: UNCONFIRMED_HASH, localHash: 'v1:c' });
    const s = loadPageSync(dir, 3);
    assert.equal(s.buildId, 2);
    assert.equal(s.sourceHash, 'unconfirmed');
  });
});
