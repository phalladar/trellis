// Made-up session records and repositories in a temporary folder; nothing real is read.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { boardCards, Inflight, inflightText, LATE } from '../lib/inflight.mjs';
import { makeOps } from '../lib/ops.mjs';
import { Registry } from '../lib/registry.mjs';
import { Board } from '../lib/store.mjs';
import { createBoardServer } from '../server.mjs';

const HOUR = 3_600_000;
const id = n => `local_${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
const summary = (category, detail, need = '', more = {}) => ({ postTurnSummary: { status_category: category, status_detail: detail, needs_action: need, summarizes_uuid: 'q1', ...more } });
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'pipe' });

/** A home with one repository, "game": feat/done is merged and pushed, feat/open exists only here, one file is not committed. */
async function home() {
  const root = await mkdtemp(path.join(tmpdir(), 'trellis-inflight-'));
  const app = path.join(root, 'app', 'account', 'org');
  const dev = path.join(root, 'dev');
  const repo = path.join(dev, 'game');
  const bare = path.join(root, 'bare.git');
  await mkdir(app, { recursive: true });
  await mkdir(repo, { recursive: true });
  git(root, 'init', '-q', '--bare', bare);
  git(repo, 'init', '-q');
  await writeFile(path.join(repo, 'a'), '1');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'one');
  git(repo, 'branch', 'feat/done');
  git(repo, 'remote', 'add', 'origin', bare);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'feat/open');
  await writeFile(path.join(repo, 'b'), '1');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'two');
  git(repo, 'checkout', '-q', 'main');
  await writeFile(path.join(repo, 'c'), '1');
  const old = new Date(Date.now() - 48 * HOUR);
  await utimes(path.join(repo, 'c'), old, old);
  const file = path.join(root, 'settings', 'inflight.json');
  await mkdir(path.dirname(file));
  const settings = { machine: 'One', shared: path.join(root, 'shared'), dev, sessions: path.join(root, 'app'), claude: path.join(root, 'claude'), approvals: path.join(root, 'hooks') };
  await writeFile(file, JSON.stringify(settings));
  return {
    root, repo, dev, app, file, settings,
    inflight: new Inflight({ file, home: root }),
    anchor: { gitAnchors: [{ gitRoot: repo, commonDir: path.join(repo, '.git') }] },
    record: (n, fields) => writeFile(path.join(app, `${id(n)}.json`), JSON.stringify({ sessionId: id(n), title: `S${n}`, cwd: dev, lastActivityAt: Date.now() - HOUR, secret: 'connector settings', ...fields })),
    cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5 }),
  };
}
const row = (view, n) => view.rows.find(entry => entry.key === id(n));

test('in flight is off, and reads nothing, until it is set up', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'trellis-inflight-'));
  try {
    const inflight = new Inflight({ file: path.join(root, 'inflight.json'), home: root });
    assert.equal(await inflight.refresh(), null);
    assert.equal((await inflight.view()).on, false);
    assert.deepEqual(await readdir(root), []);
    assert.match(inflightText(await inflight.view()), /off on this computer/);
    assert.equal((await inflight.setUp({ machine: 'My PC!', dev: path.join(root, 'dev') })).machine, 'My-PC');
    assert.equal((await inflight.setUp({ shared: path.join(root, 'shared') })).machine, 'My-PC');
    await writeFile(inflight.file, '{ broken');
    assert.match((await inflight.view()).error, /can't be read/);
    await assert.rejects(inflight.setUp({ machine: 'x' }), /fix or remove/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('sessions are sorted by what they need, and git shows what is settled or only here', async () => {
  const { root, file, inflight, anchor, record, cleanup } = await home();
  try {
    await record(1, { ...anchor, ...summary('blocked', 'x', 'Merge `feat/done` now?', { asks_user: true }) });
    await record(2, { ...anchor, ...summary('blocked', 'x', 'Merge `feat/open` now?', { asks_user: true }) });
    await record(3, summary('blocked', 'x', 'plug in the board'));
    await record(4, { turnOpenAt: Date.now(), lastActivityAt: Date.now() });
    await record(5, summary('completed', 'all good'));
    await record(6, { isArchived: true, ...summary('blocked', 'x', 'Old?') });
    await record(7, summary('review_ready', 'tests running', '', { asks_user: true, goes_on: true }));
    await record(8, summary('completed', 'copying', '', { goes_on: true }));
    await record(9, { ...anchor, ...summary('blocked', 'x', 'Shall I push main?') });
    await mkdir(path.join(root, 'hooks'));
    await writeFile(path.join(root, 'hooks', 'c10.json'), JSON.stringify({ state: 'approval', msg: 'Claude needs your permission to use Bash' }));
    await record(10, { cliSessionId: 'c10', turnOpenAt: Date.now() });
    await record(11, { ...summary('blocked', 'x', 'Still wanted?'), lastActivityAt: Date.now() - 9 * 24 * HOUR });
    for (const n of [20, 21, 22]) await record(n, { title: 'Hourly run', ...summary('completed', 'ok') });
    await inflight.refresh();
    const view = await inflight.view();
    assert.deepEqual([1, 2, 3, 4, 5, 7, 8, 9, 10, 11].map(n => row(view, n).h), ['ask', 'ask', 'do', 'run', 'past', 'do', 'run', 'ask', 'ask', 'ask']);
    assert.equal(row(view, 6), undefined);
    assert.equal(row(view, 1).g, 'settled');
    assert.match(row(view, 1).why[0], /feat\/done is on game/);
    assert.match(row(view, 9).why[0], /nothing left to push/);
    assert.equal(row(view, 2).g, undefined);
    assert.equal(row(view, 3).t, 'Plug in the board');
    assert.deepEqual([row(view, 7).review, row(view, 7).goesOn], [true, true]);
    assert.match(row(view, 10).t, /permission/);
    assert.equal(row(view, 11).g, 'late');
    assert.equal(view.rows.filter(entry => entry.t === 'Ok' || entry.title === 'Hourly run').length, 1);
    assert.equal(view.rows.find(entry => entry.title === 'Hourly run').runs, 3);
    const loose = view.rows.filter(entry => entry.h === 'loose');
    assert.deepEqual(loose.map(entry => entry.t).sort(), ['game: 1 commit not pushed from One', 'game: 1 uncommitted file on One']);
    assert.deepEqual(view.counts, { ask: 3, do: 2, run: 2, loose: 2 });
    for (const written of [path.join(root, 'shared', 'One.json'), path.join(path.dirname(file), 'inflight-cache.json')]) assert.ok(!(await readFile(written, 'utf8')).includes('connector settings'));
    const text = inflightText(view);
    assert.match(text, /^in flight: 3 need an answer, 2 to test or do, 2 running, 2 loose ends · reports: One 0m ago\nstate\tproject\tcomputer\tage\titem\nask\t/);
    assert.ok(!text.includes('feat/done') && inflightText(view, { all: true }).includes('feat/done'));
  } finally { await cleanup(); }
});

test('a damaged record keeps what was known, and a git failure is never read as clean', async () => {
  const { app, repo, inflight, anchor, record, cleanup } = await home();
  try {
    await record(1, summary('blocked', 'x', 'plug in the board'));
    await record(2, { ...anchor, ...summary('blocked', 'x', 'Shall I push main?') });
    await inflight.refresh();
    assert.equal(row(await inflight.view(), 2).g, 'settled');
    const later = new Date(Date.now() + 5000);
    await writeFile(path.join(app, `${id(1)}.json`), Buffer.alloc(5000));
    await utimes(path.join(app, `${id(1)}.json`), later, later);
    await writeFile(path.join(repo, '.git', 'index'), Buffer.alloc(200));
    await inflight.refresh({ git: true });
    const view = await inflight.view();
    assert.equal(row(view, 1).t, 'Plug in the board');
    assert.equal(row(view, 2).g, undefined);
    assert.equal(view.machines[0].warnings.length, 2);
    assert.ok(view.rows.some(entry => entry.t === 'game couldn’t be fully checked on One'));
  } finally { await cleanup(); }
});

test('computers share a folder: each writes its own files, and a row hidden on one is hidden on both', async () => {
  const { root, settings, inflight, record, cleanup } = await home();
  try {
    await record(1, summary('blocked', 'x', 'Which colour?'));
    await record(2, summary('completed', 'copying', '', { goes_on: true }));
    await inflight.refresh();
    const file = path.join(root, 'two', 'inflight.json');
    await mkdir(path.dirname(file));
    await writeFile(file, JSON.stringify({ ...settings, machine: 'Two', sessions: path.join(root, 'none'), dev: path.join(root, 'none') }));
    const two = new Inflight({ file, home: root });
    await two.refresh();
    await writeFile(path.join(root, 'shared', 'One.sync-conflict-20260101-000000-AAAAAAA.json'), await readFile(path.join(root, 'shared', 'One.json')));
    let view = await two.view();
    assert.deepEqual(view.machines.map(machine => machine.m), ['Two', 'One']);
    // Only the computer that ran a session can open it.
    assert.deepEqual([row(view, 1).id, row(await inflight.view(), 1).id], [undefined, id(1)]);
    await two.hide({ key: id(1), q: 'q1' });
    assert.equal(row(await inflight.view(), 1), undefined);
    await inflight.hide({ key: id(1), q: 'q1', undo: true, now: Date.now() + 10 });
    assert.equal(row(await two.view(), 1).h, 'ask');
    await two.hide({ key: id(1), q: 'q1', now: Date.now() + 20 });
    await record(1, summary('blocked', 'x', 'And which size?', { summarizes_uuid: 'q2' }));
    await inflight.refresh();
    assert.equal(row(await two.view(), 1).t, 'And which size?');
    // A silent computer's runs no longer count; its questions still do.
    view = await two.view({ now: Date.now() + LATE + 1000 });
    assert.deepEqual([row(view, 2).g, view.counts.run, view.counts.ask], ['lost', 0, 1]);
    // An unchanged report is not written again before the heartbeat, so the sync stays quiet.
    const before = await readFile(path.join(root, 'shared', 'One.json'), 'utf8');
    await inflight.refresh({ now: Date.now() + 60_000, git: false });
    assert.equal(await readFile(path.join(root, 'shared', 'One.json'), 'utf8'), before);
    await inflight.refresh({ now: Date.now() + 5 * 60_000, git: false });
    assert.notEqual(await readFile(path.join(root, 'shared', 'One.json'), 'utf8'), before);
  } finally { await cleanup(); }
});

test('the API and the tools add every board\'s cards for the owner', async () => {
  const { root, repo, inflight, anchor, record, cleanup } = await home();
  const board = await Board.init(path.join(repo, 'board'), { name: 'Game board', lists: ['M0'] });
  const registry = new Registry(path.join(root, 'boards.json'));
  try {
    await record(1, { ...anchor, ...summary('blocked', 'x', 'Which colour?') });
    await registry.remember(board.dir);
    await board.create({ title: 'Pick a name', list: 'M0', kind: 'joint', labels: ['decide'] });
    await board.create({ title: 'Play it', list: 'M0', kind: 'human' });
    await board.create({ title: 'Play it again', list: 'M0', kind: 'human', blocked_by: [2] });
    await board.create({ title: 'Rebase the branch', list: 'M0', kind: 'agent', labels: ['loose-end'] });
    await board.create({ title: 'Build it', list: 'M0', kind: 'agent' });
    await board.create({ title: 'Tune it', list: 'M0', kind: 'joint' });
    const server = createBoardServer({ boardDir: board.dir, registry, inflight });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const call = async (method, route, body) => (await fetch(`http://127.0.0.1:${server.address().port}${route}`, { method, body: body && JSON.stringify(body) })).json();
    try {
      await inflight.refresh();
      const view = await call('GET', '/api/inflight');
      assert.deepEqual(view.boards.map(board => [board.name, board.blocked, board.joint, board.cards.map(card => [card.id, card.h])]), [['Game board', 1, 1, [[1, 'ask'], [2, 'do'], [4, 'loose']]]]);
      // Its project folder has a board, so the session takes that board's name.
      assert.equal(row(view, 1).p, 'Game board');
      const hidden = await call('POST', '/api/inflight/hide', { key: id(1), q: 'q1' });
      assert.equal(hidden.counts.ask, 0);
      assert.equal((await call('POST', '/api/inflight/hide', { key: id(1), q: 'q1', undo: true })).counts.ask, 1);
    } finally { server.close(); }
    const ops = makeOps(board, { registry, inflight });
    assert.match((await ops.boards({ action: 'inflight' })).text, /\nask\tGame board\tOne\t1h\tWhich colour\? \[S1\]\n[\s\S]*\ncards for the owner: \S+ 3$/);
    const plain = createBoardServer({ boardDir: board.dir, registry });
    plain.listen(0, '127.0.0.1');
    await once(plain, 'listening');
    try { assert.deepEqual(await (await fetch(`http://127.0.0.1:${plain.address().port}/api/inflight`)).json(), { available: false }); } finally { plain.close(); }
  } finally { await cleanup(); }
});

test('a board counts once, however many worktrees hold a copy', async () => {
  const { root, repo, cleanup } = await home();
  try {
    const main = await Board.init(path.join(repo, 'board'), { name: 'Game board', lists: ['M0'] });
    await main.create({ title: 'Play it', list: 'M0', kind: 'human' });
    git(repo, 'add', 'board');
    git(repo, 'commit', '-qm', 'board');
    const copies = ['one', 'two'].map(name => path.join(root, name));
    for (const copy of copies) git(repo, 'worktree', 'add', '-q', '--detach', copy);
    const other = await Board.init(path.join(root, 'elsewhere', 'board'), { name: 'Other board', lists: ['M0'] });
    await other.create({ title: 'Read it', list: 'M0', kind: 'human' });
    const entry = dir => ({ dir, slug: path.basename(path.dirname(dir)), exists: true });
    const boards = [...copies.map(copy => path.join(copy, 'board')), main.dir, other.dir].map(entry);
    assert.deepEqual((await boardCards(boards)).map(board => board.dir), [main.dir, other.dir]);
    assert.equal((await boardCards(boards.slice(0, 2))).length, 1);
  } finally { await cleanup(); }
});

test('an old repository counts again once its files are edited', async () => {
  const { dev, inflight, cleanup } = await home();
  try {
    const repo = path.join(dev, 'old');
    await mkdir(repo);
    git(repo, 'init', '-q');
    await writeFile(path.join(repo, 'a'), '1');
    git(repo, 'add', '.');
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'one'], { cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z' } });
    const loose = async () => { await inflight.refresh({ git: true }); return (await inflight.view()).rows.filter(entry => /^old: /.test(entry.t)).map(entry => entry.t); };
    assert.deepEqual(await loose(), []);
    await writeFile(path.join(repo, 'a'), '2');
    const edited = new Date(Date.now() - 48 * HOUR);
    await utimes(path.join(repo, 'a'), edited, edited);
    assert.deepEqual(await loose(), ['old: 1 uncommitted file on One']);
  } finally { await cleanup(); }
});
