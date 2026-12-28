// What is in flight across every project and computer: Claude sessions that wait for an
// answer, ask for a look or are still going, and git work that exists on one computer only.
// Each computer writes one state file about itself into a folder; when that folder is synced
// between computers (Syncthing, for one), each of them shows them all.
//
// Off until inflight.json exists beside boards.json (`trellis inflight --on`, or the button in
// the web UI), because it reads the Claude app's session records. It only reads those and the
// repositories; it writes nothing outside its own folder. The session records are not a
// documented format, so every field is optional here and an unreadable file never fails a run.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultRegistryFile } from './registry.mjs';
import { Board } from './store.mjs';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How often the server looks again, and how recent another process's look may be to stand in for it. */
export const EVERY = MINUTE;
export const FRESH = 40_000;
const GIT_EVERY = 10 * MINUTE;
// The state file is rewritten when it changed, or this often to say the computer is still there.
const HEARTBEAT = 4 * MINUTE;
/** A computer silent for this long is shown as such, and what it was running no longer counts. */
export const LATE = 15 * MINUTE;
const KEEP = 14 * DAY;
const KEEP_DONE = 3 * DAY;
const KEEP_WAITING = 30 * DAY;
const OLD = 7 * DAY;
const REPO_AGE = 120 * DAY;
const MAX_HEADS = 60;
const MAX_TREES = 30;
const CACHE_VERSION = 1;
/** Cards with these labels are placed by them, whatever their kind (see boardCards). */
export const DECIDE = 'decide';
export const LOOSE = 'loose-end';

export function defaultInflightFile(env = process.env) {
  if (env.TRELLIS_INFLIGHT) return path.resolve(env.TRELLIS_INFLIGHT);
  return path.join(path.dirname(defaultRegistryFile(env)), 'inflight.json');
}

const clip = (text, length) => {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
};
// Summaries start in lower case. A plain word gets a capital; a name such as iPhone or main.rs stays.
const capital = text => (/^[a-z]+[ ,;:]/.test(text) ? text[0].toUpperCase() + text.slice(1) : text);
const entries = dir => readdir(dir, { withFileTypes: true }).catch(() => []);
const mtime = file => stat(file).then(info => info.mtimeMs, () => 0);
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const fileName = name => String(name).trim().replace(/[^\w.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '').slice(0, 40);

/** null for a file that is missing, empty, zero-filled or cut short: callers then keep what they knew. */
async function readJson(file) {
  try {
    const text = await readFile(file, 'utf8');
    return text.trimStart()[0] === '{' ? JSON.parse(text) : null;
  } catch { return null; }
}

// Written beside inflight.json first, so a synced folder never carries a half-written file.
async function writeJson(file, data, workDir) {
  const temporary = path.join(workDir, `${path.basename(file)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  await writeFile(temporary, JSON.stringify(data), 'utf8');
  for (let attempt = 1; ; attempt++) {
    try { await rename(temporary, file); return; } catch (error) {
      if (error.code === 'EXDEV') { await copyFile(temporary, file); await unlink(temporary); return; }
      // On Windows a reader or a sync client can hold the file for a moment.
      if (attempt === 5) { await unlink(temporary).catch(() => {}); throw error; }
      await new Promise(resolve => setTimeout(resolve, 40 * attempt));
    }
  }
}

function git(cwd, ...args) {
  return new Promise(resolve => execFile('git', ['--no-optional-locks', ...args],
    { cwd, timeout: 30_000, maxBuffer: 32 << 20, windowsHide: true },
    (error, out) => resolve({ ok: !error, out: String(out ?? '').trimEnd() })));
}

// ---------- the Claude app's sessions ----------

/** The repository's own folder, also for one of its worktrees. */
const repoOf = anchor => (anchor?.commonDir ? path.dirname(anchor.commonDir.replace(/[\\/]+$/, '')) : anchor?.gitRoot || '');

/** The folder that names the work: the repository's, else the first one below the development folder. */
function folderIn(dev, cwd) {
  const relative = path.relative(dev, cwd || dev);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative.split(/[\\/]/)[0];
  return !relative || /scratch-workspaces/.test(cwd) ? '' : path.basename(cwd);
}

// Only what the view needs. The rest of a record, which holds connector settings, is dropped here.
function extract(record, dev) {
  const summary = record.postTurnSummary || {};
  const anchors = (record.gitAnchors || []).map(repoOf).filter(Boolean);
  const written = (record.writtenBranches || []).map(entry => String(entry).split('\0'));
  return {
    id: record.sessionId, cli: record.cliSessionId, title: clip(record.title || 'Untitled session', 90),
    folder: anchors[0] ? path.basename(anchors[0]) : folderIn(dev, record.originCwd || record.cwd),
    archived: Boolean(record.isArchived), at: record.lastActivityAt || 0, open: record.turnOpenAt || 0,
    category: summary.status_category || '', detail: clip(summary.status_detail, 240), need: clip(summary.needs_action, 400),
    asks: Boolean(summary.asks_user), goesOn: Boolean(summary.goes_on), q: summary.summarizes_uuid || '', wrap: clip(record.turnWrapUp?.description, 240),
    repos: [...new Set([...anchors, ...written.map(entry => entry[0]).filter(Boolean)])],
    branches: [...new Set([...(record.workedBranches || []), ...written.map(entry => entry[1])].filter(Boolean))],
  };
}

async function appSessions({ config, cached, now, warnings }) {
  const found = {};
  for (const account of await entries(config.sessions)) {
    if (!account.isDirectory()) continue;
    for (const org of await entries(path.join(config.sessions, account.name))) {
      if (!org.isDirectory()) continue;
      const dir = path.join(config.sessions, account.name, org.name);
      for (const { name } of await entries(dir)) {
        if (!/^local_[0-9a-f-]+\.json$/.test(name)) continue;
        const m = await mtime(path.join(dir, name));
        if (now - m > KEEP_WAITING) continue;
        const known = cached[name];
        if (known?.m === m) { found[name] = known; continue; }
        const record = await readJson(path.join(dir, name));
        if (record?.sessionId) { found[name] = { m, x: extract(record, config.dev) }; continue; }
        warnings.push(`unreadable session record ${name}`);
        if (known) found[name] = known;
      }
    }
  }
  return found;
}

/**
 * [state, text, tag]: ask = waits for an answer, do = something for the owner to do or look
 * at, run = going on by itself, done, quiet.
 */
async function classify(session, { config, now }) {
  const age = now - session.at;
  const hook = config.approvals && session.open ? await readJson(path.join(config.approvals, `${session.cli}.json`)) : null;
  if (hook?.state === 'approval') return ['ask', `Waiting for your permission${hook.msg ? `: ${clip(hook.msg, 200)}` : ''}`];
  if (session.open && age < 45 * MINUTE) return ['run', session.detail || 'Claude is working on it now'];
  if (session.need) return [session.need.endsWith('?') || session.asks ? 'ask' : 'do', session.need];
  if (session.asks && session.category === 'review_ready') return ['do', session.detail, 'review'];
  if (session.goesOn) return age < 12 * HOUR ? ['run', session.detail] : ['quiet', session.detail];
  if (session.category === 'review_ready') return ['do', session.detail, 'review'];
  if (session.category === 'blocked') return ['ask', session.detail];
  if (session.category === 'failed') return ['do', `Stopped with an error: ${session.detail}`];
  return session.category ? ['done', session.detail] : ['quiet', session.wrap];
}

// ---------- Claude in a terminal: live ones only, read from the end of the transcript ----------

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

async function tail(file, bytes) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Math.min(bytes, size);
    const { buffer } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    return buffer.toString('utf8');
  } finally { await handle.close(); }
}

async function terminalSessions({ config, now }) {
  const found = [];
  const projects = path.join(config.claude, 'projects');
  const folders = (await entries(projects)).filter(entry => entry.isDirectory());
  for (const { name } of await entries(path.join(config.claude, 'sessions'))) {
    if (!/^\d+\.json$/.test(name)) continue;
    const live = await readJson(path.join(config.claude, 'sessions', name));
    if (!live || live.entrypoint !== 'cli' || live.kind !== 'interactive' || config.skip?.test(live.name || '') || !alive(live.pid)) continue;
    let file = '';
    let at = 0;
    for (const folder of folders) {
      at = await mtime(path.join(projects, folder.name, `${live.sessionId}.jsonl`));
      if (at) { file = path.join(projects, folder.name, `${live.sessionId}.jsonl`); break; }
    }
    if (!file || now - at > KEEP) continue;
    let title = live.name;
    let last = null;
    for (const line of (await tail(file, 400_000)).split('\n').reverse()) {
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      if (!title && (entry.customTitle || entry.aiTitle)) title = entry.customTitle || entry.aiTitle;
      if (last || entry.isSidechain || (entry.type !== 'assistant' && entry.type !== 'user')) continue;
      const content = entry.message?.content;
      const parts = Array.isArray(content) ? content : [{ type: 'text', text: String(content ?? '') }];
      last = { mine: entry.type === 'assistant' && parts.every(part => part.type === 'text' || part.type === 'thinking'), text: parts.filter(part => part.type === 'text').map(part => part.text).join('\n'), id: entry.uuid };
    }
    if (!last) continue;
    const folder = folderIn(config.dev, live.cwd);
    const end = last.text.trim().split('\n').filter(Boolean).at(-1) || '';
    const c = !last.mine ? (now - at < 45 * MINUTE ? 'run' : 'quiet') : /\?[*_)"'”]*$/.test(end) ? 'ask' : 'done';
    found.push({ id: `term-${live.sessionId}`, t: clip(title || folder, 90), p: config.project(folder), c, s: clip(end.replace(/[*_`#]/g, ''), 300) || 'Claude is working on it now', at: Math.round(at), q: last.id || '', term: true });
  }
  return found;
}

// ---------- git: what exists only on this computer ----------

/** How many files in a checkout are not committed and when the newest of them changed; null when git fails. */
async function uncommitted(tree) {
  const status = await git(tree, '-c', 'core.quotepath=off', 'status', '--porcelain');
  if (!status.ok) return null;
  const files = status.out.split('\n').filter(Boolean);
  let at = 0;
  for (const line of files.slice(0, 300)) at = Math.max(at, await mtime(path.join(tree, line.slice(3).split(' -> ').at(-1).replace(/^"|"$/g, ''))));
  return { n: files.length, at: Math.round(at) };
}

async function scanRepo(dir, { config, now, warnings }) {
  const name = path.basename(dir);
  const refs = await git(dir, 'for-each-ref', 'refs/heads', '--format=%(refname:short)%00%(committerdate:unix)%00%(objectname)');
  if (!refs.ok || !refs.out) return null;
  const heads = refs.out.split('\n')
    .map(line => { const [branch, at, sha] = line.split('\0'); return { branch, at: at * 1000, sha }; })
    .sort((a, b) => b.at - a.at);
  // Left alone for long, unless somebody edited it since without a commit.
  if (now - heads[0].at > REPO_AGE && now - ((await uncommitted(dir))?.at || 0) > REPO_AGE) return null;
  // `bad` means some part could not be read, so nothing may be called pushed, clean or
  // finished on this result. A failed command must never count as zero.
  let bad = heads.length > MAX_HEADS;
  const remotes = await git(dir, 'remote');
  if (!remotes.ok) bad = true;
  const remote = remotes.out.split('\n').filter(Boolean)[0] || '';
  let base = '';
  for (const ref of remote ? ['HEAD', 'main', 'master'] : []) {
    if ((await git(dir, 'rev-parse', '-q', '--verify', `${remote}/${ref}^{commit}`)).ok) { base = `${remote}/${ref}`; break; }
  }
  const inside = async (sha, other) => (await git(dir, 'merge-base', '--is-ancestor', sha, other)).ok;
  const local = [];
  const merged = {};
  const ahead = {};
  for (const head of heads.slice(0, MAX_HEADS)) {
    if (base) merged[head.branch] = await inside(head.sha, base);
    if (!remote) continue;
    const count = await git(dir, 'rev-list', '--count', head.sha, '--not', '--remotes');
    if (!count.ok || !/^\d+$/.test(count.out)) { bad = true; continue; }
    ahead[head.branch] = Number(count.out);
    if (ahead[head.branch]) local.push({ ...head, n: ahead[head.branch] });
  }
  // A branch whose work is all inside another listed branch is not a second loose end.
  const only = [];
  for (const head of local.sort((a, b) => b.n - a.n)) {
    let covered = false;
    for (const other of only) if (await inside(head.sha, other.sha)) { covered = true; break; }
    if (!covered) only.push(head);
  }
  const worktrees = await git(dir, 'worktree', 'list', '--porcelain');
  const trees = worktrees.out.split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice(9));
  if (!worktrees.ok || !trees.length || trees.length > MAX_TREES) bad = true;
  const dirty = [];
  for (const tree of trees.slice(0, MAX_TREES)) {
    if (!existsSync(tree)) continue;
    const changed = await uncommitted(tree);
    if (!changed) { bad = true; warnings.push(`git status failed in ${path.basename(tree)}`); continue; }
    if (changed.n) dirty.push({ w: samePath(tree, dir) ? '' : path.basename(tree), ...changed });
  }
  return { name, dir, remote: Boolean(remote), only: only.slice(0, 12).map(({ branch, n, at }) => ({ b: branch, n, at })), bad, dirty, merged, ahead };
}

async function scanGit(sessions, context) {
  const { config, now, warnings } = context;
  const dirs = new Map();
  // A linked worktree has a .git file, not a folder: its repository reports for it.
  const add = async dir => { if (dir && await stat(path.join(dir, '.git')).then(info => info.isDirectory(), () => false)) dirs.set(path.resolve(dir).toLowerCase(), path.resolve(dir)); };
  for (const entry of await entries(config.dev)) if (entry.isDirectory()) await add(path.join(config.dev, entry.name));
  for (const session of sessions) if (now - session.at < KEEP_WAITING) for (const dir of session.repos) await add(dir);
  const list = [...dirs.values()];
  const found = [];
  for (let i = 0; i < list.length; i += 4) {
    found.push(...await Promise.all(list.slice(i, i + 4).map(dir => scanRepo(dir, context).catch(error => { warnings.push(`${path.basename(dir)}: ${error.message}`); return null; }))));
  }
  return found.filter(Boolean);
}

/** Why a waiting question looks settled somewhere else since, from git alone. Empty when it does not. */
function evidence(session, repos) {
  const text = `${session.need} ${session.detail}`;
  const mine = repos.filter(repo => session.repos.some(dir => samePath(dir, repo.dir)));
  const why = [];
  // A session started above the repositories is judged by branch name across all of them.
  for (const repo of mine.length ? mine : repos) {
    const named = Object.keys(repo.merged).filter(branch => branch.includes('/') && text.includes(branch));
    const worked = named.length ? named : session.branches.filter(branch => branch.includes('/') && branch in repo.merged);
    if (worked.length && worked.every(branch => repo.merged[branch])) why.push(`${worked.slice(0, 2).join(' and ')} ${worked.length > 1 ? 'are' : 'is'} on ${repo.name}’s main now`);
  }
  if (!why.length && /\b(push(ed|es)?|unpushed)\b/i.test(text) && !/\/\w/.test(text)) {
    for (const repo of mine) {
      const main = 'main' in repo.ahead ? 'main' : 'master';
      if (!repo.bad && repo.ahead[main] === 0 && repo.merged[main]) why.push(`${repo.name}’s main has nothing left to push`);
    }
  }
  return why.slice(0, 2);
}

// ---------- the view ----------

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);
const newest = items => Math.max(0, ...items.map(item => item.at));

function repoRows({ m, gitAt, repos = [] }, now) {
  const rows = [];
  for (const repo of repos) {
    const add = (what, text, more, q, at) => rows.push({ key: `repo:${m}:${what}:${repo.name}`, kind: 'repo', h: 'loose', m, p: repo.p, at, t: text, more, q });
    if (repo.bad) add('bad', `${repo.name} couldn’t be fully checked on ${m}`, 'Git failed or there was too much to read, so other rows for it may be incomplete.', 'bad', gitAt);
    if (repo.only.length) add('only', `${repo.name}: ${plural(sum(repo.only, 'n'), 'commit')} not pushed from ${m}`, repo.only.map(item => `${item.b} (${item.n})`).join(', '), repo.only.map(item => item.b + item.n).join(), newest(repo.only));
    // Files being edited today are work in progress, not a loose end.
    const old = repo.dirty.filter(item => item.at && now - item.at > DAY);
    if (old.length) add('dirty', `${repo.name}: ${plural(sum(old, 'n'), 'uncommitted file')} on ${m}`, old.map(item => `${item.w ? `worktree ${item.w}` : 'main folder'} (${item.n})`).join(', '), old.map(item => item.w + item.n).join(), newest(old));
  }
  const bare = repos.filter(repo => !repo.remote).map(repo => repo.name).sort();
  if (bare.length) rows.push({ key: `repo:${m}:bare`, kind: 'repo', h: 'loose', m, p: '', at: 0, t: `${plural(bare.length, 'project')} on ${m} with no online copy in git`, more: bare.join(', '), q: bare.join() });
  return rows;
}

/**
 * Rows for people and agents alike: { key, kind, h, g, m, p, at, t, more?, title?, id?, q, ... }.
 * h is the heading (ask, do, run, loose, past); g folds a row away and out of the counts:
 * settled (git suggests it is), late (older than a week), lost (ran on a computer that went silent).
 * `names` gives a project folder with a board that board's name.
 */
export function buildView({ states, hidden = {}, here, names = new Map(), now = Date.now() }) {
  const machines = states.map(state => ({ m: state.m, at: state.at, gitAt: state.gitAt, late: now - state.at > LATE, warnings: state.warnings || [] }));
  const named = folder => names.get(String(folder).toLowerCase()) ?? folder;
  const silent = new Set(machines.filter(machine => machine.late).map(machine => machine.m));
  const rows = [];
  for (const state of states) {
    for (const session of state.sessions || []) {
      const row = { key: session.id, kind: 'session', h: session.c === 'done' || session.c === 'quiet' ? 'past' : session.c, c: session.c, m: state.m, p: named(session.p), at: session.at, t: session.s || session.t, title: session.t, q: session.q || '-' };
      if (session.term) row.term = true;
      else if (state.m === here) row.id = session.id;
      if (session.k) row.review = true;
      if (session.on) row.goesOn = true;
      if (session.runs) row.runs = session.runs;
      if (session.why) row.why = session.why;
      if (row.h === 'run' && silent.has(state.m)) row.g = 'lost';
      else if (row.why) row.g = 'settled';
      else if ((row.h === 'ask' || row.h === 'do') && now - row.at > OLD) row.g = 'late';
      rows.push(row);
    }
    rows.push(...repoRows(state, now).map(row => ({ ...row, p: named(row.p) })));
  }
  const canHide = row => row.h === 'ask' || row.h === 'do' || row.h === 'loose';
  const shown = rows.filter(row => !(canHide(row) && hidden[row.key]?.q === row.q)).sort((a, b) => b.at - a.at);
  const counts = { ask: 0, do: 0, run: 0, loose: 0 };
  for (const row of shown) if (row.h in counts && (!row.g || row.g === 'late')) counts[row.h] += 1;
  return { machines, counts, rows: shown };
}

/** Where a board lives in the main checkout: its own folder, unless it is the copy in a linked git worktree. */
function mainCopy(dir) {
  for (let root = path.resolve(dir), up; ; root = up) {
    const link = path.join(root, '.git');
    if (existsSync(link)) {
      let text = '';
      try { if (statSync(link).isFile()) text = readFileSync(link, 'utf8'); } catch { /* unreadable: its own board */ }
      const main = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/]/m.exec(text)?.[1];
      return main ? path.join(path.resolve(root, main), path.relative(root, path.resolve(dir))) : path.resolve(dir);
    }
    up = path.dirname(root);
    if (up === root) return path.resolve(dir);
  }
}

/**
 * Open cards that wait on the owner, from the registry's boards: the ones labelled `decide`
 * need an answer, the other human ones are theirs to do, and `loose-end` marks work left
 * unfinished. Blocked and other joint cards are only counted, so they can't bury the rest.
 * A board counts once, however many worktrees hold a copy of it.
 */
export async function boardCards(boards) {
  const once = new Map();
  for (const entry of boards.filter(entry => entry.exists)) {
    const home = mainCopy(entry.dir);
    if (!once.has(home.toLowerCase()) || samePath(home, entry.dir)) once.set(home.toLowerCase(), entry);
  }
  return (await Promise.all([...once.values()].map(async entry => {
    try {
      const board = Board.open(entry.dir);
      const { name, lists } = await board.config();
      const archived = new Set(lists.filter(list => list.archived).map(list => list.id));
      const result = { slug: entry.slug, name: name || entry.name, dir: entry.dir, blocked: 0, joint: 0, cards: [] };
      for (const card of await board.query()) {
        if (archived.has(card.list)) continue;
        const has = label => card.labels.some(entry => entry.toLowerCase() === label);
        const h = has(LOOSE) ? 'loose' : has(DECIDE) && card.kind !== 'agent' ? 'ask' : card.kind === 'human' ? 'do' : '';
        if (!h) { if (card.kind === 'joint') result.joint += 1; continue; }
        if (card.blocked_open.length) { result.blocked += 1; continue; }
        result.cards.push({ id: card.id, h, kind: card.kind, title: card.title, list: lists.find(list => list.id === card.list)?.name || card.list, updated: card.updated });
      }
      return result;
    } catch { return null; }
  }))).filter(result => result && (result.cards.length || result.blocked || result.joint));
}

// ---------- one computer's part ----------

export class Inflight {
  constructor({ file = defaultInflightFile(), home = homedir(), platform = process.platform, env = process.env } = {}) {
    this.file = path.resolve(file);
    this.dir = path.dirname(this.file);
    Object.assign(this, { home, platform, env });
    this.running = null;
  }

  /** The settings with their defaults filled in, null while the feature is off. Read each time, so an edit takes effect. */
  async config() {
    if (!existsSync(this.file)) return null;
    const saved = await readJson(this.file);
    if (!saved) throw new Error(`${this.file} can't be read as JSON`);
    const full = (value, fallback) => (value ? path.resolve(String(value).replace(/^~(?=[\\/]|$)/, this.home)) : fallback);
    const claude = full(saved.claude, path.join(this.home, '.claude'));
    const app = this.platform === 'win32' ? path.join(this.env.APPDATA || path.join(this.home, 'AppData', 'Roaming'), 'Claude')
      : this.platform === 'darwin' ? path.join(this.home, 'Library', 'Application Support', 'Claude') : path.join(this.home, '.config', 'Claude');
    const names = Object.entries(saved.projects || {}).map(([pattern, name]) => [new RegExp(pattern, 'i'), String(name)]);
    return {
      machine: fileName(saved.machine || hostname().split('.')[0]) || 'computer',
      shared: full(saved.shared, path.join(this.dir, 'inflight')),
      dev: full(saved.dev, path.join(this.home, 'development')),
      sessions: full(saved.sessions, path.join(app, 'claude-code-sessions')),
      claude,
      approvals: full(saved.approvals, ''),
      skip: saved.skip ? new RegExp(saved.skip) : null,
      project: folder => names.find(([pattern]) => pattern.test(folder))?.[1] ?? folder,
    };
  }

  /** Turn it on, or change settings; the ones not given stay as they are. */
  async setUp(settings = {}) {
    const saved = existsSync(this.file) ? await readJson(this.file) : {};
    if (!saved) throw new Error(`${this.file} can't be read as JSON; fix or remove it first`);
    const given = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined && value !== ''));
    const next = { machine: hostname().split('.')[0], ...saved, ...given };
    if (!fileName(next.machine)) throw new Error('the computer needs a name made of letters or digits');
    next.machine = fileName(next.machine);
    await mkdir(this.dir, { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await rename(temporary, this.file);
    return next;
  }

  /**
   * Look at this computer again and write its state file. Skipped when another process (the
   * server, the CLI, a scheduled run) just did. `git` true forces the slower
   * repository scan and false leaves it to others once there has been one; else every ten minutes.
   */
  refresh(options = {}) {
    this.running ??= this._refresh(options).finally(() => { this.running = null; });
    return this.running;
  }

  async _refresh({ now = Date.now(), git: withGit, minAge = 0 } = {}) {
    const config = await this.config();
    if (!config) return null;
    const cacheFile = path.join(this.dir, 'inflight-cache.json');
    const stateFile = path.join(config.shared, `${config.machine}.json`);
    const saved = await readJson(cacheFile);
    const cache = saved?.v === CACHE_VERSION && saved.machine === config.machine && saved.dev === config.dev ? saved : {};
    if (minAge && now - (cache.ranAt || 0) < minAge) return null;
    const warnings = [];
    const context = { config, now, warnings, cached: cache.files || {} };
    const files = await appSessions(context);
    const known = Object.values(files).map(entry => entry.x);
    let { repos = [], gitAt = 0, gitWarnings = [] } = cache;
    if (withGit || !gitAt || (withGit === undefined && now - gitAt > GIT_EVERY)) {
      const scan = { ...context, warnings: [] };
      const found = await scanGit(known, scan);
      if (found.length || !repos.length) { repos = found; gitAt = now; gitWarnings = scan.warnings; }
    }

    const sessions = [];
    for (const session of known) {
      if (session.archived) continue;
      const [c, text, tag] = await classify(session, context);
      const waiting = c === 'ask' || c === 'do';
      if (now - session.at > (waiting ? KEEP_WAITING : c === 'done' ? KEEP_DONE : KEEP)) continue;
      const row = { id: session.id, t: session.title, p: config.project(session.folder), c, s: clip(capital(text), 400), at: session.at, q: session.q };
      if (tag) row.k = tag;
      if (waiting && session.goesOn) row.on = true;
      const why = waiting ? evidence(session, repos) : [];
      if (why.length) row.why = why;
      sessions.push(row);
    }
    sessions.push(...await terminalSessions(context));
    sessions.sort((a, b) => b.at - a.at);
    // Repeated scheduled runs finish under one title: keep the newest and count the rest.
    const firsts = new Map();
    const rows = sessions.filter(row => {
      if (row.c !== 'done' && row.c !== 'quiet') return true;
      const first = firsts.get(`${row.p}|${row.t}`);
      if (!first) { firsts.set(`${row.p}|${row.t}`, row); return true; }
      first.runs = (first.runs || 1) + 1;
      return false;
    });

    const body = { sessions: rows, repos: repos.map(({ merged, ahead, dir, ...repo }) => ({ ...repo, p: config.project(repo.name) })), warnings: [...warnings, ...gitWarnings].slice(0, 10) };
    const hash = createHash('sha1').update(JSON.stringify(body)).digest('hex');
    const state = { v: 1, m: config.machine, at: now, gitAt, ...body };
    let { hash: sent, sentAt = 0 } = cache;
    await mkdir(config.shared, { recursive: true });
    if (hash !== sent || now - sentAt >= HEARTBEAT || !existsSync(stateFile)) {
      await writeJson(stateFile, state, this.dir);
      sent = hash;
      sentAt = now;
    }
    await writeJson(cacheFile, { v: CACHE_VERSION, machine: config.machine, dev: config.dev, ranAt: now, files, repos, gitAt, gitWarnings, hash: sent, sentAt }, this.dir);
    return state;
  }

  /** Every computer's last report. A sync client's conflict copies are not computers. */
  async states(config) {
    const found = [];
    for (const { name } of await entries(config.shared)) {
      if (!name.endsWith('.json') || name.startsWith('hidden-') || name.includes('.sync-conflict-')) continue;
      const state = await readJson(path.join(config.shared, name));
      if (state?.v === 1 && state.m && state.at > 0 && Array.isArray(state.sessions)) found.push(state);
    }
    return found.sort((a, b) => (b.m === config.machine) - (a.m === config.machine) || a.m.localeCompare(b.m));
  }

  /** Rows marked as dealt with, from every computer; for one row the newest mark wins. */
  async hidden(config) {
    const marks = {};
    for (const { name } of await entries(config.shared)) {
      if (!name.startsWith('hidden-') || !name.endsWith('.json')) continue;
      for (const [key, mark] of Object.entries((await readJson(path.join(config.shared, name)))?.rows || {})) {
        if (!(marks[key]?.at > mark.at)) marks[key] = mark;
      }
    }
    return Object.fromEntries(Object.entries(marks).filter(([, mark]) => !mark.off));
  }

  /** Hide a row until it asks something new (its `q` changes), or show it again with `undo`. */
  async hide({ key, q, undo = false, now = Date.now() }) {
    const config = await this.config();
    if (!config) throw new Error('in flight is off on this computer');
    if (!key || !q) throw new Error('hiding needs the row\'s key and q');
    this.hiding = (this.hiding || Promise.resolve()).catch(() => {}).then(async () => {
      const file = path.join(config.shared, `hidden-${config.machine}.json`);
      const rows = Object.fromEntries(Object.entries((await readJson(file))?.rows || {}).filter(([, mark]) => now - mark.at < 2 * KEEP_WAITING));
      rows[key] = undo ? { q, at: now, off: true } : { q, at: now };
      await mkdir(config.shared, { recursive: true });
      await writeJson(file, { v: 1, rows }, this.dir);
    });
    return this.hiding;
  }

  /** Everything the web UI, the CLI and the MCP tool show. `on` is false until it is set up. */
  async view({ registry = null, now = Date.now() } = {}) {
    const remembered = registry ? (await registry.list()).boards : [];
    const names = new Map(remembered.filter(entry => entry.exists).map(entry => [path.basename(entry.root).toLowerCase(), entry.name]));
    const boards = await boardCards(remembered);
    let config;
    try { config = await this.config(); } catch (error) { return { on: true, error: error.message, machines: [], counts: { ask: 0, do: 0, run: 0, loose: 0 }, rows: [], boards }; }
    if (!config) return { on: false, suggested: hostname().split('.')[0], machines: [], counts: { ask: 0, do: 0, run: 0, loose: 0 }, rows: [], boards };
    return { on: true, here: config.machine, shared: config.shared, ...buildView({ states: await this.states(config), hidden: await this.hidden(config), here: config.machine, names, now }), boards };
  }
}

/** The view as text: a line of counts, then one tab-separated row per item that counts (or every one). */
export function inflightText(view, { all = false, project, now = Date.now() } = {}) {
  const age = at => { const minutes = Math.max(0, Math.round((now - at) / MINUTE)); return !at ? '-' : minutes < 60 ? `${minutes}m` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`; };
  const cards = view.boards.filter(board => board.cards.length).map(board => `${board.slug} ${board.cards.length}`).join(', ');
  const tail = cards ? [`cards for the owner: ${cards}`] : [];
  if (view.error) return [`in flight: ${view.error}`, ...tail].join('\n');
  if (!view.on) return ['in flight is off on this computer; turn it on with: trellis inflight --on [--machine NAME] [--shared DIR]', ...tail].join('\n');
  const { counts } = view;
  const reports = view.machines.map(machine => `${machine.m} ${age(machine.at)} ago${machine.late ? ' (silent)' : now - machine.gitAt > HOUR ? `, git ${age(machine.gitAt)} ago` : ''}`).join(', ') || 'none yet';
  const order = ['ask', 'do', 'run', 'loose', 'past'];
  const rows = [...view.rows].sort((a, b) => order.indexOf(a.h) - order.indexOf(b.h)).filter(row => (all || (row.h !== 'past' && row.g !== 'settled' && row.g !== 'lost')) && (!project || row.p.toLowerCase().includes(String(project).toLowerCase())));
  const folded = view.rows.length - rows.length;
  return [
    `in flight: ${counts.ask} need an answer, ${counts.do} to test or do, ${counts.run} running, ${counts.loose} loose ends · reports: ${reports}`,
    'state\tproject\tcomputer\tage\titem',
    ...rows.map(row => [row.g || (row.h === 'past' ? row.c : row.h), row.p || '-', row.m, age(row.at), `${row.t}${row.title && row.title !== row.t ? ` [${row.title}]` : ''}${row.more ? ` · ${row.more}` : ''}${row.why ? ` · ${row.why.join('; ')}` : ''}`].join('\t')),
    ...(rows.length ? [] : ['(nothing)']),
    ...(folded && !all ? [`${folded} more finished, settled or filtered out (all)`] : []),
    ...tail,
  ].join('\n');
}

// `node lib/inflight.mjs` looks once and exits: for a scheduled run while Trellis is closed.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await new Inflight().refresh({ minAge: FRESH });
}
