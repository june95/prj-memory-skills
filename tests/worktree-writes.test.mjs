import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';

// 쓰기 관문(worktrees.md의 Writes) 회귀. 모든 자료는 OS 임시 폴더의 격리 저장소에서만 만든다.
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const references = path.join(repository, '.agents/skills/memory-execute/references');
const helperSource = path.join(references, 'worktrees.mjs');
const historySource = path.join(references, 'append-history.mjs');
const helperUrl = pathToFileURL(helperSource).href;
// 훅을 등록하기 전에 가져온다. 가져오는 동안 테스트 실행이 시작되면 아래 상수가 아직 초기화되지 않았다.
const gateModule = await import(helperUrl);

const id = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = value => JSON.stringify(value, null, 2) + '\n';
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const today = (date = new Date()) => `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

const planId = '2026-01-01-demo';
const phaseId = 'P01-core';
const phaseDir = `phases/${planId}/${phaseId}`;
const tasks = {
  a: { key: { planId, phaseId, taskId: 'P01-T01' }, dir: `${phaseDir}/T01-alpha` },
  b: { key: { planId, phaseId, taskId: 'P01-T02' }, dir: `${phaseDir}/T02-beta` },
  c: { key: { planId, phaseId, taskId: 'P01-T03' }, dir: `${phaseDir}/T03-gamma` },
};
const taskDoc = (key, status = 'pending') =>
  `# Task: ${key.taskId}\n\n## Metadata\n\n- Plan ID: ${key.planId}\n- Phase ID: ${key.phaseId}\n- Task ID: ${key.taskId}\n- Type: test\n\n## Status: ${status}\n`;
const historyPrefix = '# 2026-01-01\n\n## [기록 4] activity-decision-2026-01-01-demo\n\n- Target: seed\n- Result: seed\n- Status: 완료\n\n' +
  '## [기록 5] activity-decision-2026-01-01-demo\n\n- Target: seed\n- Result: seed\n- Status: 완료\n';
const decisionBody = (note = 'note') => `title: activity-decision-${planId}\n- Target: ${note}\n- Result: recorded\n- Status: 완료\n`;
const taskDoneBody = key => `title: task-done-${key.planId}-${key.taskId}\n- Task: ${key.taskId}\n- Result: done\n- Evidence: test\n- Status: 완료\n`;

// 별도 프로세스에서 관문을 부른다. once: 요청 하나를 지정한 단계에서 강제 종료한다. race: 시작 신호에 맞춰 분석·요청·재시도를 반복한다.
const runnerSource = `
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const [helperUrl, configFile] = process.argv.slice(2);
const { write } = await import(helperUrl);
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const retry = action => { for (let i = 0; ; i++) { try { return action(); } catch (error) { if (i > 50) throw error; sleep(5); } } };
if (config.mode === 'once') {
  const hooks = { onStep(name, detail) {
    const kill = config.kill;
    if (kill && name === kill.step && (kill.path === undefined || detail?.path === kill.path)) process.kill(process.pid, 'SIGKILL');
  } };
  process.stdout.write(JSON.stringify(write(['write', config.project, config.request], hooks)));
} else {
  const build = () => {
    const registry = retry(() => JSON.parse(fs.readFileSync(config.registry, 'utf8')));
    const files = config.files.map(item => {
      const target = path.join(config.memory, ...item.path.split('/'));
      const before = retry(() => { try { return hash(fs.readFileSync(target)); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } });
      const source = path.join(config.dir, crypto.randomBytes(8).toString('hex') + '.src');
      fs.writeFileSync(source, item.text);
      return { path: item.path, before, after: hash(Buffer.from(item.text)), source };
    });
    const value = { version: 1, operationId: crypto.randomBytes(16).toString('hex'), workspaceId: config.workspaceId, kind: config.kind,
      generation: registry.generation, session: config.session, replaces: null, task: config.task, files, folders: [], history: config.history };
    const file = path.join(config.dir, value.operationId + '.json');
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const hooks = { onStep(name) {
    if (name === 'locked') {
      try { fs.mkdirSync(config.sentinel); } catch { fs.appendFileSync(config.violations, 'enter ' + process.pid + '\\n'); }
      fs.appendFileSync(config.trace, 'enter ' + config.name + '\\n');
      sleep(40);
    }
    if (name === 'releasing') {
      fs.appendFileSync(config.trace, 'leave ' + config.name + '\\n');
      try { fs.rmdirSync(config.sentinel); } catch { fs.appendFileSync(config.violations, 'leave ' + process.pid + '\\n'); }
    }
  } };
  while (!fs.existsSync(config.go)) sleep(2);
  const attempts = { busy: 0, stale: 0 };
  let file = null;
  let result = null;
  for (let i = 0; i < 2000 && !result; i++) {
    file ??= build();
    const out = write(['write', config.project, file], hooks);
    if (out.result.status === 'applied') result = { ...out.result, attempts };
    else if (out.result.status === 'busy') { attempts.busy++; sleep(5 + Math.floor(Math.random() * 20)); }
    else if (out.result.status === 'stale') { attempts.stale++; file = null; }
    else result = { failed: out.result, attempts };
  }
  process.stdout.write(JSON.stringify(result ?? { failed: 'exhausted', attempts }));
}
`;

let fx;

function isolatedEnv(globalConfig) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
}

function makeGit(env) {
  return (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'init.defaultBranch=main', ...args],
      { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, args.join(' ') + ': ' + result.stderr);
    return result.stdout;
  };
}

/** 링크를 따라가지 않고 폴더 아래 파일 내용 지문을 모은다. */
function snapshot(root) {
  const result = {};
  (function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const key = path.relative(root, file);
      if (entry.isSymbolicLink()) result[key] = 'link';
      else if (entry.isDirectory()) { result[key + path.sep] = 'directory'; walk(file); }
      else result[key] = hash(fs.readFileSync(file));
    }
  })(root);
  return result;
}

/** 루트 `.memory`의 초기 기록이다. registry는 따로 둔다. */
function seedMemory(memory) {
  put(path.join(memory, 'current.md'), '# Current\n\n## Active Task\n\n- 없음\n');
  put(path.join(memory, 'plans', `${planId}.md`), `# Plan\n\n- Plan ID: ${planId}\n- Status: in_progress\n`);
  put(path.join(memory, 'plans', '2026-01-02-other.md'), '# Plan\n\n- Plan ID: 2026-01-02-other\n');
  put(path.join(memory, ...phaseDir.split('/'), 'phase.md'), `# Phase\n\n- Phase ID: ${phaseId}\n`);
  for (const task of Object.values(tasks)) put(path.join(memory, ...task.dir.split('/'), 'task.md'), taskDoc(task.key));
  put(path.join(memory, ...tasks.a.dir.split('/'), 'work', 'scratch.txt'), 'scratch\n');
  put(path.join(memory, 'decisions', `${planId}.md`), '# Decision\n');
  put(path.join(memory, 'history', '2026-01-01.md'), historyPrefix);
}

before(() => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const base = fs.realpathSync.native(ownedTemp(path.join(parent, 'grill-worktree-writes-')));
  const globalConfig = path.join(base, 'global.gitconfig');
  put(globalConfig, '');
  const env = isolatedEnv(globalConfig);
  // 같은 프로세스에서 부르는 관문도 사용자 Git 설정을 읽지 않게 한다(이 테스트 프로세스 전용).
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key];
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig });
  const git = makeGit(env);
  const root = path.join(base, 'repo');
  fs.mkdirSync(root);
  git(root, 'init', '-q');
  put(path.join(root, '.gitignore'), '/.memory/\n');
  put(path.join(root, 'README.md'), 'fixture\n');
  git(root, 'add', '.gitignore', 'README.md');
  git(root, 'commit', '-q', '-m', 'init');
  const rootId = id(), batchId = id(), workerId = id();
  const worker = path.join(base, 'repo.worktrees', 'worker');
  const workerBranch = `prj/task/${batchId}/${workerId}`;
  fs.mkdirSync(path.dirname(worker));
  git(root, 'worktree', 'add', '-q', '-b', workerBranch, worker);
  const repositoryId = id();
  git(root, 'config', '--local', 'prjMemory.repositoryId', repositoryId);
  const registry = {
    version: 1, rootId, rootPath: root, commonDir: fs.realpathSync.native(path.join(root, '.git')), repositoryId, generation: 0,
    batches: [{ batchId, spaces: [
      { workspaceId: rootId, role: 'root', path: root, branch: 'main' },
      { workspaceId: workerId, role: 'worker', path: worker, branch: workerBranch },
    ] }],
  };
  const templates = path.join(base, 'templates');
  const rootTemplate = path.join(templates, 'root');
  seedMemory(rootTemplate);
  put(path.join(rootTemplate, 'worktrees', 'registry.json'), json(registry));
  const workerTemplate = path.join(templates, 'worker');
  seedMemory(workerTemplate);
  put(path.join(workerTemplate, 'worktrees', 'identity.json'), json({ version: 1, rootId, rootPath: root, batchId, workspaceId: workerId, role: 'worker' }));

  // 제어 폴더가 없는 저장소(기존 단일 흐름)다.
  const plain = path.join(base, 'plain');
  fs.mkdirSync(plain);
  git(plain, 'init', '-q');
  put(path.join(plain, '.gitignore'), '/.memory/\n');
  seedMemory(path.join(plain, '.memory'));

  const runner = path.join(base, 'runner.mjs');
  put(runner, runnerSource);
  fx = { base, env, root, worker, plain, rootId, workerId, rootTemplate, workerTemplate, runner, memory: path.join(root, '.memory'),
    workerMemory: path.join(worker, '.memory'), requests: path.join(base, 'requests'), sources: path.join(base, 'sources'), counter: 0 };
  fs.mkdirSync(fx.requests);
  fs.mkdirSync(fx.sources);
});

after(() => {
  if (fx?.base) fs.rmSync(fx.base, { recursive: true, force: true });
});

/** 각 테스트는 같은 초기 `.memory`에서 시작한다. */
beforeEach(() => {
  for (const [memory, template] of [[fx.memory, fx.rootTemplate], [fx.workerMemory, fx.workerTemplate]]) {
    fs.rmSync(memory, { recursive: true, force: true });
    fs.cpSync(template, memory, { recursive: true });
  }
});

const memoryFile = (rel, memory = fx.memory) => path.join(memory, ...rel.split('/'));
const digestOf = (rel, memory = fx.memory) => {
  try { return hash(fs.readFileSync(memoryFile(rel, memory))); }
  catch { return null; }
};
const read = (rel, memory = fx.memory) => fs.readFileSync(memoryFile(rel, memory), 'utf8');
const exists = (rel, memory = fx.memory) => fs.existsSync(memoryFile(rel, memory));
const generation = () => JSON.parse(read('worktrees/registry.json')).generation;

function source(text) {
  const file = path.join(fx.sources, `s${++fx.counter}.txt`);
  put(file, text);
  return { source: file, after: hash(Buffer.from(text)) };
}
const change = (rel, text, memory = fx.memory) => ({ path: rel, before: digestOf(rel, memory), ...source(text) });
const removal = (rel, memory = fx.memory) => ({ path: rel, before: digestOf(rel, memory), after: null, source: null });
function bodyFile(text) {
  const file = path.join(fx.sources, `b${++fx.counter}.txt`);
  put(file, text);
  return file;
}
/** 요청 파일을 만든다. 기본은 루트의 task 요청이고, generation은 지금 세대다. */
function request(fields = {}) {
  const value = { version: 1, operationId: id(), workspaceId: fx.rootId, kind: 'task', generation: generation(), session: null, replaces: null,
    task: null, files: [], folders: [], history: null, ...fields };
  const file = path.join(fx.requests, `r${++fx.counter}.json`);
  put(file, typeof fields.raw === 'string' ? fields.raw : json(value));
  return { file, value };
}
const run = (req, project = fx.root, hooks) => gateModule.write(['write', project, req.file], hooks);
const status = (project = fx.root) => gateModule.status(['status', project]);

function applied(out) {
  assert.equal(out.result.status, 'applied', JSON.stringify(out.result));
  assert.equal(out.exit, 0);
  return out.result;
}

function startSession(key = tasks.a.key) {
  const session = id();
  applied(run(request({ kind: 'session-start', session, task: key })));
  return session;
}

/** history 전체의 [기록 N] 제목이다. */
function records(memory = fx.memory) {
  const dir = path.join(memory, 'history');
  const found = [];
  for (const name of fs.readdirSync(dir).filter(name => name.endsWith('.md')).sort()) {
    for (const match of fs.readFileSync(path.join(dir, name), 'utf8').matchAll(/^## \[기록 (\d+)\] (.+)$/gm)) found.push([Number(match[1]), match[2]]);
  }
  return found;
}

/** 관문이 남기는 임시·대기 파일(pending·잠금 임시 파일·이양 기록)을 모은다. */
function leftovers(memory = fx.memory) {
  const found = [];
  (function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.pending$|\.tmp$|^takeover-|^writer\.lock$/.test(entry.name)) found.push(path.relative(memory, file));
    }
  })(memory);
  return found.sort();
}


function configFile(config) {
  const file = path.join(fx.requests, `c${++fx.counter}.json`);
  put(file, JSON.stringify(config));
  return file;
}

/** 요청 하나를 별도 프로세스에서 실행해 kill 단계에서 강제 종료한다. 종료되면 출력이 없다. */
function crashAt(req, kill, project = fx.root) {
  const result = spawnSync(process.execPath, [fx.runner, helperUrl, configFile({ mode: 'once', project, request: req.file, kill })],
    { env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.equal(result.stdout, '', `not killed at ${kill.step}: ${result.stdout} ${result.stderr}`);
  assert.notEqual(result.status, 0);
}

/** 강제 종료한 PID를 다른 프로세스가 곧바로 다시 쓰면 소유자 종료를 확인할 수 없다(running). 그때만 잠시 뒤 다시 부른다. */
function retryAfterCrash(req, project = fx.root) {
  for (let attempt = 0; ; attempt++) {
    const out = run(req, project);
    if (out.result.status !== 'busy' || out.result.reason !== 'running' || attempt > 40) return out;
    sleep(50);
  }
}

function taskWrite(session, extra = {}) {
  return request({
    kind: 'task', session, task: tasks.a.key,
    files: [change(`${tasks.a.dir}/report.md`, '# Report\n'), change(`${tasks.a.dir}/task.md`, taskDoc(tasks.a.key, 'in_progress'))],
    history: bodyFile(taskDoneBody(tasks.a.key)),
    ...extra,
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// AC3: 관리 공간의 쓰기 종류, 기존 호출 호환, 읽기 전용 요청

test('unmanaged workspace: write returns not-managed and writes nothing; status reports single', () => {
  const memory = path.join(fx.plain, '.memory');
  const before = snapshot(fx.plain);
  const req = request({ workspaceId: id(), kind: 'history', generation: null, history: bodyFile(decisionBody()) });
  const out = run(req, fx.plain);
  assert.deepEqual(out, { exit: 1, result: { status: 'blocked', reason: 'not-managed', operation: null, record: null, generation: null, files: null } });
  assert.deepEqual(status(fx.plain), { exit: 0, result: { mode: 'single', workspaceId: null, generation: null, lock: null, journal: null, session: null, reason: null } });
  assert.deepEqual(snapshot(fx.plain), before);
  assert.deepEqual(leftovers(memory), []);
});

test('append-history keeps its CLI in unmanaged workspaces and refuses managed ones without writing', () => {
  const plainMemory = path.join(fx.plain, '.memory');
  const body = bodyFile(decisionBody('cli'));
  const plainBefore = fs.readFileSync(path.join(plainMemory, 'history', '2026-01-01.md'));
  const unmanaged = spawnSync(process.execPath, [historySource, plainMemory, body], { env: fx.env, encoding: 'utf8', windowsHide: true });
  assert.equal(unmanaged.status, 0, unmanaged.stdout + unmanaged.stderr);
  const output = JSON.parse(unmanaged.stdout);
  assert.equal(output.record, 6);
  assert.match(output.file, /^history\/\d{4}-\d{2}-\d{2}\.md$/);
  assert.deepEqual(Object.keys(output), ['record', 'file']);
  assert(fs.readFileSync(path.join(plainMemory, 'history', '2026-01-01.md')).equals(plainBefore));
  fs.rmSync(path.join(plainMemory, ...output.file.split('/')));

  const before = snapshot(fx.memory);
  const managed = spawnSync(process.execPath, [historySource, fx.memory, body], { env: fx.env, encoding: 'utf8', windowsHide: true });
  assert.equal(managed.status, 2);
  assert.deepEqual(JSON.parse(managed.stdout), { status: 'error', error: { code: 'managed-workspace', target: 'memory' } });
  assert.deepEqual(snapshot(fx.memory), before);
});

// 이 관문 fixture의 등록된 루트 브랜치는 main이다. a는 독립 작업, b는 루트, c는 worker의 Task다.
function reserveRootForWrites() {
  const registry = JSON.parse(read('worktrees/registry.json'));
  const [root, worker] = registry.batches[0].spaces;
  Object.assign(root, { state: 'reserved', tasks: [{ key: tasks.b.key, order: 1 }] });
  worker.tasks = [{ key: tasks.c.key, order: 1 }];
  put(memoryFile('worktrees/registry.json'), json(registry));
}

function beforeRootSwitch(t) {
  reserveRootForWrites();
  const git = makeGit(fx.env);
  git(fx.root, 'switch', '-q', '--detach', 'HEAD');
  // 테스트가 중간에 실패해도 다음 테스트에서는 원래 브랜치로 시작한다.
  let switched = false;
  const switchBack = () => {
    if (!switched) git(fx.root, 'switch', '-q', 'main');
    switched = true;
  };
  t.after(switchBack);
  return switchBack;
}

test('reserved root guard: an open independent session cannot write or be replaced after the switch', t => {
  const switchToRoot = beforeRootSwitch(t);
  const session = id();
  const start = request({ kind: 'session-start', session, task: tasks.a.key });
  applied(run(start));
  const prior = request({ session, task: tasks.a.key, files: [change(`${tasks.a.dir}/note.md`, 'before switching\n')] });
  applied(run(prior));
  const next = taskWrite(session);
  const before = snapshot(fx.memory);
  const denied = run(next, fx.root, { onStep(name) { if (name === 'locked') switchToRoot(); } });
  assert.deepEqual([denied.exit, denied.result.status, denied.result.reason], [1, 'blocked', 'not-prepared']);
  assert.deepEqual(snapshot(fx.memory), before);

  const replace = request({ kind: 'session-start', session: id(), replaces: session, task: tasks.a.key });
  assert.equal(run(replace).result.reason, 'not-prepared');
  assert.equal(run(taskWrite(session, { generation: 0 })).result.reason, 'generation');
  assert.equal(run(taskWrite(id())).result.reason, 'session-mismatch');
  assert.equal(run(request({ kind: 'session-start', session: id(), task: tasks.a.key })).result.reason, 'session-active');
  assert.deepEqual(snapshot(fx.memory), before);

  // 원장과 완료된 journal의 재실행은 새 쓰기가 아니다. 세션 종료도 허용한다.
  applied(run(start));
  applied(run(prior));
  assert.deepEqual(snapshot(fx.memory), before);
  applied(run(request({ kind: 'session-end', session })));
  assert.equal(status().result.session, null);
  assert.deepEqual(leftovers(), []);
});

test('reserved root guard: a prepared journal still completes once across a switch', t => {
  const switchToRoot = beforeRootSwitch(t);
  const session = startSession();
  const req = taskWrite(session);
  crashAt(req, { step: 'journal-prepared' });
  assert.equal(status().result.journal.step, 'prepared');
  switchToRoot();
  assert.equal(applied(retryAfterCrash(req)).record, 6);
  const settled = snapshot(fx.memory);
  assert.equal(applied(run(req)).record, 6);
  assert.deepEqual(records().map(([number]) => number), [4, 5, 6]);
  assert.equal(generation(), 2);
  assert.equal(read(`${tasks.a.dir}/report.md`), '# Report\n');
  // 같은 세션의 새 요청은 완료된 journal의 복구와 다르다.
  const fresh = request({ session, task: tasks.a.key, files: [change(`${tasks.a.dir}/note.md`, 'after recovery\n')] });
  assert.equal(run(fresh).result.reason, 'not-prepared');
  assert.deepEqual(snapshot(fx.memory), settled);
  assert.deepEqual(leftovers(), []);
});

test('reserved root guard: a foreign assignment or unreadable membership cannot start a session', () => {
  reserveRootForWrites();
  const start = task => run(request({ kind: 'session-start', session: id(), task }));
  const before = snapshot(fx.memory);
  assert.equal(start(tasks.c.key).result.reason, 'not-assigned');
  assert.deepEqual(snapshot(fx.memory), before);
  const registry = JSON.parse(read('worktrees/registry.json'));
  delete registry.batches[0].spaces[0].tasks;
  put(memoryFile('worktrees/registry.json'), json(registry));
  const malformed = snapshot(fx.memory);
  const out = start(tasks.a.key);
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'blocked', 'assignment-unreadable']);
  assert.deepEqual(snapshot(fx.memory), malformed);
});

test('session-start, task write with history, and generation bump in one exclusive step', () => {
  const session = startSession();
  assert.equal(generation(), 1);
  const stored = JSON.parse(read('worktrees/session.json'));
  assert.deepEqual(Object.keys(stored), ['version', 'workspaceId', 'sessionId', 'task', 'startedAt', 'startOperation']);
  assert.equal(stored.sessionId, session);
  assert.deepEqual(stored.task, tasks.a.key);
  assert.match(stored.startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);

  const historyBefore = fs.readFileSync(memoryFile('history/2026-01-01.md'));
  const req = taskWrite(session);
  const result = applied(run(req));
  assert.equal(result.record, 6);
  assert.equal(result.generation, 2);
  assert.equal(read(`${tasks.a.dir}/report.md`), '# Report\n');
  assert.equal(read(`${tasks.a.dir}/task.md`), taskDoc(tasks.a.key, 'in_progress'));
  assert.deepEqual(records().map(([n]) => n), [4, 5, 6]);
  assert.equal(records().at(-1)[1], `task-done-${planId}-P01-T01`);
  assert(fs.readFileSync(memoryFile('history/2026-01-01.md')).equals(historyBefore), 'existing history bytes are preserved');
  assert.deepEqual(leftovers(), []);
  const journal = JSON.parse(read('worktrees/journal.json'));
  assert.equal(journal.step, 'done');
  assert.equal(journal.operationId, req.value.operationId);
  assert.deepEqual(journal.history, { record: 6, title: `task-done-${planId}-P01-T01` });
  assert.deepEqual(journal.targets.map(target => target.path).slice(0, 2), [`${tasks.a.dir}/report.md`, `${tasks.a.dir}/task.md`]);
  assert.deepEqual(journal.targets.slice(-2).map(target => target.path), ['worktrees/registry.json', 'worktrees/applied.json']);
  assert.deepEqual(JSON.parse(read('worktrees/applied.json')).operations.at(-1).record, 6);

  // 같은 요청을 다시 실행하면 이미 끝난 결과를 확인하고 history를 더하지 않는다.
  const again = applied(run(req));
  assert.equal(again.record, 6);
  assert.equal(again.generation, 2);
  assert.deepEqual(records().map(([n]) => n), [4, 5, 6]);

  const seen = status();
  assert.equal(seen.exit, 0);
  assert.deepEqual(seen.result, { mode: 'root', workspaceId: fx.rootId, generation: 2, lock: null,
    journal: { operationId: req.value.operationId, step: 'done' }, session: { task: tasks.a.key, startedAt: stored.startedAt }, reason: null });
  assert(!JSON.stringify(seen).includes(session), 'status does not expose the session id');
});

test('task writes need the matching session and stay inside the session Task', () => {
  const noSession = taskWrite(id());
  assert.equal(run(noSession).result.reason, 'session-mismatch');
  const session = startSession();
  assert.equal(run(taskWrite(id())).result.reason, 'session-mismatch');
  assert.equal(run(taskWrite(session, { task: tasks.b.key })).result.reason, 'session-mismatch');
  const cases = [
    [[change(`${tasks.b.dir}/report.md`, 'x\n')], 'task-mismatch'],
    [[change(`${tasks.a.dir}/task.md`, taskDoc(tasks.b.key))], 'task-mismatch'],
    [[change('plans/2026-01-02-other.md', '# Plan\n\n- Plan ID: 2026-01-02-other\nchanged\n')], 'task-mismatch'],
    [[change(`plans/${planId}.md`, '# Plan\n\n- Plan ID: 2026-01-02-other\n')], 'task-mismatch'],
    [[change(`${phaseDir}/notes.md`, 'x\n')], 'task-mismatch'],
  ];
  for (const [files, reason] of cases) {
    const out = run(request({ kind: 'task', session, task: tasks.a.key, files }));
    assert.equal(out.result.status, 'blocked', JSON.stringify([files[0].path, out.result]));
    assert.equal(out.result.reason, reason, files[0].path);
  }
  const wrongTitle = run(request({ kind: 'task', session, task: tasks.a.key, files: [change(`${tasks.a.dir}/a.md`, 'a\n')],
    history: bodyFile(taskDoneBody(tasks.b.key)) }));
  assert.equal(wrongTitle.result.reason, 'task-mismatch');
  assert.equal(generation(), 1);
  // 세션 Task의 파일, 바로 위 phase.md, 같은 Plan ID의 plan, current는 쓸 수 있다.
  applied(run(request({ kind: 'task', session, task: tasks.a.key, files: [
    change(`${tasks.a.dir}/evidence/out.txt`, 'ok\n'), change(`${phaseDir}/phase.md`, '# Phase\n\nupdated\n'),
    change(`plans/${planId}.md`, `# Plan\n\n- Plan ID: ${planId}\n- Status: done\n`), change('current.md', '# Current\n\nactive\n'),
  ] })));
  assert.deepEqual(leftovers(), []);
});

test('result writes for another Task are allowed during a session, never for the session Task', () => {
  const session = startSession();
  const own = run(request({ kind: 'result', task: tasks.a.key, files: [change(`${tasks.a.dir}/result.md`, 'r\n')] }));
  assert.equal(own.result.reason, 'session-active');
  const other = applied(run(request({ kind: 'result', task: tasks.b.key, files: [change(`${tasks.b.dir}/result.md`, 'r\n')],
    history: bodyFile(taskDoneBody(tasks.b.key)) })));
  assert.equal(other.record, 6);
  assert.equal(read(`${tasks.b.dir}/result.md`), 'r\n');
  const current = run(request({ kind: 'result', task: tasks.b.key, files: [change('current.md', 'x\n')] }));
  assert.deepEqual([current.result.status, current.result.reason], ['invalid', 'target']);
  assert.ok(session);
});

test('plan, wiki, history and cleanup kinds keep their allowed targets', () => {
  // plan: current는 세션이 없을 때만, 지우기 없음
  applied(run(request({ kind: 'plan', files: [change('current.md', '# Current\n\nplanned\n'), change(`decisions/${planId}.md`, '# D\n'),
    change(`${phaseDir}/T04-delta/task.md`, taskDoc({ planId, phaseId, taskId: 'P01-T04' }))], history: bodyFile(decisionBody()) })));
  assert.equal(run(request({ kind: 'plan', files: [removal(`decisions/${planId}.md`)] })).result.reason, 'target');
  assert.equal(run(request({ kind: 'plan', files: [change(`${tasks.a.dir}/report.md`, 'x\n')] })).result.reason, 'target');
  // wiki
  applied(run(request({ kind: 'wiki', files: [change('wiki/topic.md', '# Topic\n')] })));
  assert.equal(run(request({ kind: 'wiki', files: [change('notes.md', 'x\n')] })).result.reason, 'target');
  // history only
  const history = applied(run(request({ kind: 'history', history: bodyFile(decisionBody('h')) })));
  assert.equal(history.record, 7);
  // cleanup: Task 작업 파일과 빈 폴더, current 고치기. 실행 세션이 있으면 current와 그 세션 Task 폴더 안은 정리하지 않는다.
  const session = startSession();
  const blockedCurrent = run(request({ kind: 'cleanup', files: [change('current.md', 'x\n')] }));
  assert.equal(blockedCurrent.result.reason, 'session-active');
  const sessionFolder = run(request({ kind: 'cleanup', files: [removal(`${tasks.a.dir}/work/scratch.txt`)], folders: [`${tasks.a.dir}/work`] }));
  assert.deepEqual([sessionFolder.result.status, sessionFolder.result.reason], ['blocked', 'session-active']);
  assert(exists(`${tasks.a.dir}/work/scratch.txt`));
  put(memoryFile(`${tasks.b.dir}/work/scratch.txt`), 'scratch\n');
  applied(run(request({ kind: 'cleanup', files: [removal(`${tasks.b.dir}/work/scratch.txt`)], folders: [`${tasks.b.dir}/work`],
    history: bodyFile('title: activity-tidy-memory\n- Target: work\n- Result: removed\n- Status: 완료\n') })));
  assert(!exists(`${tasks.b.dir}/work`));
  assert.equal(run(request({ kind: 'cleanup', files: [removal('worktrees/registry.json')] })).result.reason, 'target');
  assert.equal(run(request({ kind: 'cleanup', files: [removal('history/2026-01-01.md')] })).result.reason, 'target');
  // task kind의 빈 폴더 지우기는 세션 Task 안만
  put(memoryFile(`${tasks.b.dir}/work/x.txt`), 'x\n');
  const folderOutside = run(request({ kind: 'task', session, task: tasks.a.key, files: [removal(`${tasks.b.dir}/work/x.txt`)], folders: [`${tasks.b.dir}/work`] }));
  assert.equal(folderOutside.result.reason, 'task-mismatch');
  assert.deepEqual(leftovers(), []);
});

test('capture, project settings, protected records and Task history titles follow their kinds', () => {
  // plan은 project.md를 만들고 고친다
  applied(run(request({ kind: 'plan', files: [change('project.md', '# Project\n')] })));
  applied(run(request({ kind: 'plan', files: [change('project.md', '# Project\n\nupdated\n')] })));
  // capture는 captures/ 아래의 새 파일만 만든다
  applied(run(request({ kind: 'capture', files: [change('captures/shot.png', 'png-bytes')] })));
  assert.equal(read('captures/shot.png'), 'png-bytes');
  for (const files of [[change('captures/shot.png', 'other')], [removal('captures/shot.png')], [change('notes/shot.png', 'x')], [change('shot.png', 'x')]]) {
    const out = run(request({ kind: 'capture', files }));
    assert.deepEqual([out.result.status, out.result.reason], ['invalid', 'target'], files[0].path);
  }
  assert.equal(run(request({ kind: 'capture', files: [change('captures/other.png', 'x')], history: bodyFile(decisionBody()) })).result.reason, 'request');
  // cleanup은 지울 수 없는 기록을 대상으로 두지 않는다
  put(memoryFile('wiki/topic.md'), '# Topic\n');
  put(memoryFile(`${tasks.b.dir}/report.md`), '# Report\n');
  put(memoryFile(`${tasks.b.dir}/evidence/notes.md`), '# Notes\n');
  const before = snapshot(fx.memory);
  for (const rel of ['project.md', `decisions/${planId}.md`, `plans/${planId}.md`, 'wiki/topic.md', 'captures/shot.png',
    `${phaseDir}/phase.md`, `${tasks.b.dir}/task.md`, `${tasks.b.dir}/report.md`]) {
    const out = run(request({ kind: 'cleanup', files: [removal(rel)] }));
    assert.deepEqual([out.result.status, out.result.reason], ['invalid', 'target'], rel);
  }
  assert.deepEqual(snapshot(fx.memory), before, 'refused cleanups change nothing');
  applied(run(request({ kind: 'cleanup', files: [removal(`${tasks.b.dir}/evidence/notes.md`)], folders: [`${tasks.b.dir}/evidence`] })));
  // Task 기록 제목은 그 기록을 담을 수 있는 종류로만 보낸다
  const doneByHistory = run(request({ kind: 'history', history: bodyFile(taskDoneBody(tasks.a.key)) }));
  assert.deepEqual([doneByHistory.result.status, doneByHistory.result.reason], ['invalid', 'history-body']);
  const doneByPlan = run(request({ kind: 'plan', files: [change(`decisions/${planId}.md`, '# D2\n')], history: bodyFile(taskDoneBody(tasks.a.key)) }));
  assert.deepEqual([doneByPlan.result.status, doneByPlan.result.reason], ['invalid', 'history-body']);
  const registered = `title: task-registered-${planId}-P01-T04\n- Task: P01-T04\n- Result: registered\n- Evidence: test\n- Status: 완료\n`;
  applied(run(request({ kind: 'plan', files: [change(`${phaseDir}/T04-delta/task.md`, taskDoc({ planId, phaseId, taskId: 'P01-T04' }))], history: bodyFile(registered) })));
  assert.deepEqual(leftovers(), []);
});

test('folders to delete are checked before any write: unlisted entries or a non-folder make the request stale', () => {
  put(memoryFile(`${tasks.b.dir}/work/a.txt`), 'a\n');
  put(memoryFile(`${tasks.b.dir}/work/keep.txt`), 'keep\n');
  put(memoryFile(`${tasks.b.dir}/tmp/inner/x.txt`), 'x\n');
  put(memoryFile(`${tasks.b.dir}/plain.txt`), 'plain\n');
  const before = snapshot(fx.memory);
  const cases = [
    // 요청 밖 파일이 남는 폴더
    { files: [removal(`${tasks.b.dir}/work/a.txt`)], folders: [`${tasks.b.dir}/work`] },
    // 목록에 없는 안쪽 폴더
    { files: [], folders: [`${tasks.b.dir}/tmp`] },
    // 폴더가 아닌 경로
    { files: [], folders: [`${tasks.b.dir}/plain.txt`] },
  ];
  for (const fields of cases) {
    const out = run(request({ kind: 'cleanup', ...fields, history: bodyFile(decisionBody('folder')) }));
    assert.deepEqual([out.result.status, out.result.reason, out.exit], ['stale', 'folder', 1], JSON.stringify(fields.folders));
  }
  assert.deepEqual(snapshot(fx.memory), before, 'nothing is deleted and no history is added');
  assert.deepEqual(leftovers(), [], 'the lock is released');
  // 안쪽 폴더부터 적으면 모두 지운다
  applied(run(request({ kind: 'cleanup', files: [removal(`${tasks.b.dir}/tmp/inner/x.txt`)], folders: [`${tasks.b.dir}/tmp/inner`, `${tasks.b.dir}/tmp`] })));
  assert(!exists(`${tasks.b.dir}/tmp`));
});

test('folder entries are compared by exact name: an entry differing only in case keeps the request stale', t => {
  const rel = `${tasks.b.dir}/cased`;
  const dir = memoryFile(rel);
  fs.mkdirSync(dir, { recursive: true });
  // Windows는 폴더별 대소문자 구분을 켠다. 켤 수 없거나 다른 OS의 대소문자 무시 파일시스템이면 두 파일이 한 파일이 되어 건너뛴다.
  if (process.platform === 'win32') spawnSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', dir, 'enable'], { windowsHide: true });
  put(path.join(dir, 'a.txt'), 'a\n');
  put(path.join(dir, 'A.txt'), 'upper\n');
  if (fs.readdirSync(dir).length !== 2) {
    t.skip('no case-sensitive folder on this machine');
    return;
  }
  const before = snapshot(fx.memory);
  const out = run(request({ kind: 'cleanup', files: [removal(`${rel}/a.txt`)], folders: [rel] }));
  assert.deepEqual([out.result.status, out.result.reason, out.exit], ['stale', 'folder', 1]);
  assert.deepEqual(snapshot(fx.memory), before, 'nothing is deleted');
  assert.deepEqual(leftovers(), [], 'the lock is released');
  // 대소문자만 다른 두 경로는 한 요청에 담을 수 없다. 하나씩 지우면 폴더까지 지운다.
  const both = run(request({ kind: 'cleanup', files: [removal(`${rel}/a.txt`), removal(`${rel}/A.txt`)], folders: [rel] }));
  assert.deepEqual([both.result.status, both.result.reason], ['invalid', 'request']);
  applied(run(request({ kind: 'cleanup', files: [removal(`${rel}/A.txt`)] })));
  applied(run(request({ kind: 'cleanup', files: [removal(`${rel}/a.txt`)], folders: [rel] })));
  assert(!exists(rel));
});

test('a lock recording this very process is not treated as ended (busy, never taken over)', () => {
  const req = request({ kind: 'history', history: bodyFile(decisionBody('self')) });
  const lock = { version: 1, operationId: req.value.operationId, workspaceId: fx.rootId, ownerNonce: id(), createdAt: '2026-01-01T00:00:00+09:00',
    expectedGeneration: generation(), pid: process.pid, host: os.hostname() };
  put(memoryFile('worktrees/writer.lock'), json(lock));
  const same = run(req);
  assert.deepEqual([same.result.status, same.result.reason, same.result.operation], ['busy', 'running', req.value.operationId]);
  const other = run(request({ kind: 'history', history: bodyFile(decisionBody('other')) }));
  assert.deepEqual([other.result.status, other.result.reason], ['busy', 'held']);
  assert.deepEqual(JSON.parse(read('worktrees/writer.lock')), lock, 'the lock is left as it was');
  assert.deepEqual(leftovers(), ['worktrees/writer.lock'.split('/').join(path.sep)]);
});

// ---------------------------------------------------------------------------------------------------------------------
// 읽는 사이 풀리거나 바뀐, 이 실행이 잡지 않은 잠금·이양 기록(다른 요청의 것이든, 살아 있든 끝났든 같은 요청의 다른 실행의 것이든)은
// 정상 경합이다(owner-unknown이 아님).

/** 다른 요청이 살아 있는 이 프로세스로 잡은 잠금 기록이다. */
const foreignLock = () => ({ version: 1, operationId: id(), workspaceId: fx.rootId, ownerNonce: id(), createdAt: '2026-01-01T00:00:00+09:00',
  expectedGeneration: generation(), pid: process.pid, host: os.hostname() });

/**
 * 관문이 name 기록을 읽으려고 읽기 전용으로 여는 직전마다 action을 실행하고(처음 skip번은 건너뛴 뒤 times번) body를 부른다.
 * fired는 실행 횟수, seen은 그 기록을 읽기 전용으로 연 전체 횟수다. 관문은 있음을 확인(lstat)한 뒤 이 열기를 하므로,
 * action은 확인과 읽기 사이의 해제·교체를 흉내 낸다. action이 던지면 그 열기가 실패한다.
 */
function beforeRead(name, action, body, times = 1, skip = 0) {
  const original = fs.openSync;
  const state = { seen: 0, fired: 0 };
  fs.openSync = function openSync(file, flags, ...rest) {
    if (typeof file === 'string' && path.basename(file) === name &&
        typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0 &&
        state.seen++ >= skip && state.fired < times) {
      state.fired++;
      action();
    }
    return original.call(this, file, flags, ...rest);
  };
  try { return { out: body(), fired: state.fired, seen: state.seen }; }
  finally { fs.openSync = original; }
}

test('lock read race: a lock released between the check and the read is retried and the request applies', () => {
  const lockFile = memoryFile('worktrees/writer.lock');
  put(lockFile, json(foreignLock()));
  const req = request({ kind: 'history', history: bodyFile(decisionBody('released')) });
  const { out, fired } = beforeRead('writer.lock', () => fs.unlinkSync(lockFile), () => run(req));
  assert(fired, 'the lock was read after the check');
  assert.equal(applied(out).record, 6);
  assert.deepEqual(records().map(([n]) => n), [4, 5, 6]);
  assert.deepEqual(leftovers(), []);
});

test('lock read race: a lock replaced by another request between the check and the read answers busy and keeps that lock', () => {
  const lockFile = memoryFile('worktrees/writer.lock');
  put(lockFile, json(foreignLock()));
  const replacement = json(foreignLock());
  const req = request({ kind: 'history', history: bodyFile(decisionBody('replaced')) });
  const historyBefore = snapshot(path.join(fx.memory, 'history'));
  const { out, fired } = beforeRead('writer.lock', () => {
    fs.unlinkSync(lockFile);
    fs.writeFileSync(lockFile, replacement);
  }, () => run(req));
  assert(fired, 'the lock was read after the check');
  assert.deepEqual([out.result.status, out.result.reason, out.result.operation, out.exit], ['busy', 'held', req.value.operationId, 1]);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), replacement, 'the other request\'s lock is untouched');
  assert.deepEqual(snapshot(path.join(fx.memory, 'history')), historyBefore);
  assert.deepEqual(leftovers(), ['worktrees/writer.lock'.split('/').join(path.sep)]);
});

test('lock read race: a lock replaced at every read is retried only up to the attempt limit and then answers busy', () => {
  const lockFile = memoryFile('worktrees/writer.lock');
  put(lockFile, json(foreignLock()));
  const req = request({ kind: 'history', history: bodyFile(decisionBody('churn')) });
  const historyBefore = snapshot(path.join(fx.memory, 'history'));
  let last;
  const { out, fired } = beforeRead('writer.lock', () => {
    last = json(foreignLock());
    fs.unlinkSync(lockFile);
    fs.writeFileSync(lockFile, last);
  }, () => run(req), Infinity);
  assert.equal(fired, 8, 'one read per existing attempt, no extra attempts');
  assert.deepEqual([out.result.status, out.result.reason, out.result.operation, out.exit], ['busy', 'held', req.value.operationId, 1]);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), last, 'the other request\'s lock is untouched');
  assert.deepEqual(snapshot(path.join(fx.memory, 'history')), historyBefore);
  assert.deepEqual(leftovers(), ['worktrees/writer.lock'.split('/').join(path.sep)]);
});

test('lock read race: a takeover record removed between the check and the read does not block the recovery', () => {
  const session = startSession();
  const req = taskWrite(session);
  crashAt(req, { step: 'journal-prepared' });
  crashAt(req, { step: 'locked' });
  const [marker] = fs.readdirSync(memoryFile('worktrees')).filter(name => name.startsWith('takeover-'));
  assert(marker, 'the crashed recoverer left its takeover record');
  const markerFile = memoryFile(`worktrees/${marker}`);
  let attempt;
  for (let tries = 0; ; tries++) {
    // 강제 종료한 PID를 다른 프로세스가 곧바로 다시 쓰면 기록을 읽기 전에 running이다. 그때만 다시 부른다.
    attempt = beforeRead(marker, () => fs.unlinkSync(markerFile), () => run(req));
    if (attempt.fired || attempt.out.result.reason !== 'running' || tries > 40) break;
    sleep(50);
  }
  assert(attempt.fired, `the takeover record was read after the check: ${JSON.stringify(attempt.out.result)}`);
  assert.equal(applied(attempt.out).record, 6);
  assert.deepEqual(leftovers(), []);
});

test('lock read race: losing its own lock just before or just after the targets change still stops the request as owner-unknown', () => {
  const lockFile = memoryFile('worktrees/writer.lock');
  const other = json(foreignLock());
  const loseAt = (lose, note, at = 'journal-prepared') => run(request({ kind: 'history', history: bodyFile(decisionBody(note)) }), fx.root,
    { onStep(name) { if (name === at) lose(); } });
  // 대상을 바꾸기 직전의 자기 잠금 확인에서 멈춘다. 대상은 그대로이고 남은 prepared journal은 같은 요청의 재실행이 이어 간다.
  const gone = loseAt(() => fs.unlinkSync(lockFile), 'own-gone');
  assert.deepEqual([gone.exit, gone.result.status, gone.result.reason], [1, 'blocked', 'owner-unknown']);
  assert.deepEqual(records().map(([n]) => n), [4, 5]);
  assert(!fs.existsSync(lockFile));

  fs.rmSync(fx.memory, { recursive: true, force: true });
  fs.cpSync(fx.rootTemplate, fx.memory, { recursive: true });
  const replaced = loseAt(() => { fs.unlinkSync(lockFile); fs.writeFileSync(lockFile, other); }, 'own-replaced');
  assert.deepEqual([replaced.exit, replaced.result.status, replaced.result.reason], [1, 'blocked', 'owner-unknown']);
  assert.deepEqual(records().map(([n]) => n), [4, 5]);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), other, 'the other request\'s lock is untouched');

  // 적용을 마치고 잠금을 풀 때 자기 잠금이 바뀌었으면, 대상은 이미 바뀌었고 다른 요청의 잠금은 풀지 않는다.
  fs.rmSync(fx.memory, { recursive: true, force: true });
  fs.cpSync(fx.rootTemplate, fx.memory, { recursive: true });
  const afterDone = loseAt(() => { fs.unlinkSync(lockFile); fs.writeFileSync(lockFile, other); }, 'own-after-done', 'journal-done');
  assert.deepEqual([afterDone.exit, afterDone.result.status, afterDone.result.reason], [1, 'blocked', 'owner-unknown']);
  assert.deepEqual(records().map(([n]) => n), [4, 5, 6]);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), other, 'the other request\'s lock is untouched');
});

// ---------------------------------------------------------------------------------------------------------------------
// 판독의 보수 분기: 읽을 수 없는 기록은 경합이 아니라 owner-unknown으로 멈춘다. 이양 기록 경합은 다시 읽거나 처음부터 다시 한다.

const denied = () => Object.assign(new Error('denied by the test'), { code: 'EACCES' });
const lockRel = path.join('worktrees', 'writer.lock');
const takeoverRecords = () => fs.readdirSync(memoryFile('worktrees')).filter(name => name.startsWith('takeover-'));

test('lock read guard: a lock that stays in place but cannot be opened stops the request as owner-unknown', () => {
  const lockFile = memoryFile('worktrees/writer.lock');
  const lock = json(foreignLock());
  put(lockFile, lock);
  const req = request({ kind: 'history', history: bodyFile(decisionBody('unopenable')) });
  const historyBefore = snapshot(path.join(fx.memory, 'history'));
  // 열 때마다 거부된다(권한 없음). 다시 확인해도 처음 확인한 그 파일이다.
  const { out, fired } = beforeRead('writer.lock', () => { throw denied(); }, () => run(req), Infinity);
  assert.equal(fired, 1, 'the request stops at the first unreadable lock instead of retrying');
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'blocked', 'owner-unknown']);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), lock, 'the lock is left as it was');
  assert.deepEqual(snapshot(path.join(fx.memory, 'history')), historyBefore);
  assert.deepEqual(leftovers(), [lockRel]);
});

test('lock read guard: a failed re-check after a read error stops the request as owner-unknown', () => {
  const lockFile = memoryFile('worktrees/writer.lock');
  const lock = json(foreignLock());
  put(lockFile, lock);
  const req = request({ kind: 'history', history: bodyFile(decisionBody('recheck-failed')) });
  const historyBefore = snapshot(path.join(fx.memory, 'history'));
  // 열기가 실패한 직후의 다시 확인(lstat) 한 번만 실패시킨다. 다음 시도의 첫 확인은 정상이다.
  const original = fs.lstatSync;
  let armed = false;
  let rechecks = 0;
  fs.lstatSync = function lstatSync(file, ...rest) {
    if (armed && typeof file === 'string' && path.basename(file) === 'writer.lock') {
      armed = false;
      rechecks++;
      throw denied();
    }
    return original.call(this, file, ...rest);
  };
  let result;
  try {
    result = beforeRead('writer.lock', () => { armed = true; throw denied(); }, () => run(req), Infinity);
  } finally {
    fs.lstatSync = original;
  }
  assert.deepEqual([result.fired, rechecks], [1, 1], 'one failed read and one failed re-check, then the request stops');
  assert.deepEqual([result.out.exit, result.out.result.status, result.out.result.reason], [1, 'blocked', 'owner-unknown']);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), lock, 'the lock is left as it was');
  assert.deepEqual(snapshot(path.join(fx.memory, 'history')), historyBefore);
  assert.deepEqual(leftovers(), [lockRel]);
});

test('lock read guard: a directory in place of the lock stops the request as owner-unknown and is left as it was', () => {
  const lockFile = memoryFile('worktrees/writer.lock');
  put(path.join(lockFile, 'inside.txt'), 'keep\n');
  const historyBefore = snapshot(path.join(fx.memory, 'history'));
  // 첫 확인(lstat)에서 멈추므로 그 자리를 읽으려고 열지 않는다.
  const { out, fired } = beforeRead('writer.lock', () => {}, () => run(request({ kind: 'history', history: bodyFile(decisionBody('folder')) })), Infinity);
  assert.equal(fired, 0, 'the folder is never opened for reading');
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'blocked', 'owner-unknown']);
  assert(fs.lstatSync(lockFile).isDirectory(), 'the folder stays');
  assert.deepEqual(fs.readdirSync(lockFile), ['inside.txt']);
  assert.equal(fs.readFileSync(path.join(lockFile, 'inside.txt'), 'utf8'), 'keep\n');
  assert.deepEqual(snapshot(path.join(fx.memory, 'history')), historyBefore);
  assert.deepEqual(leftovers(), [], 'no pending, temporary or takeover file is left');
});

test('lock read guard: an oversized file in place of the lock stops the request as owner-unknown and is left as it was', () => {
  const lockFile = memoryFile('worktrees/writer.lock');
  // 기록 상한(1 MiB)보다 1바이트 크다.
  const large = Buffer.alloc(1024 * 1024 + 1, 0x20);
  put(lockFile, large);
  const historyBefore = snapshot(path.join(fx.memory, 'history'));
  // 첫 확인(lstat)의 크기에서 멈추므로 읽으려고 열지 않는다.
  const { out, fired } = beforeRead('writer.lock', () => {}, () => run(request({ kind: 'history', history: bodyFile(decisionBody('oversized')) })), Infinity);
  assert.equal(fired, 0, 'the oversized file is never opened for reading');
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'blocked', 'owner-unknown']);
  assert.equal(hash(fs.readFileSync(lockFile)), hash(large), 'the oversized file is left as it was');
  assert.deepEqual(snapshot(path.join(fx.memory, 'history')), historyBefore);
  assert.deepEqual(leftovers(), [lockRel]);
});

test('lock read guard: a takeover record replaced mid-read by a live recoverer of the same request is read again and answers busy', () => {
  const session = startSession();
  const req = taskWrite(session);
  crashAt(req, { step: 'journal-prepared' });
  crashAt(req, { step: 'locked' });
  const [marker] = takeoverRecords();
  assert(marker, 'the crashed recoverer left its takeover record');
  const markerFile = memoryFile(`worktrees/${marker}`);
  // 같은 요청의 다른 복구 실행이 같은 차례를 이어받아 살아 있다(이 프로세스).
  const replacement = json({ ...JSON.parse(fs.readFileSync(markerFile, 'utf8')), ownerNonce: id(), pid: process.pid, host: os.hostname() });
  const lockBefore = fs.readFileSync(memoryFile('worktrees/writer.lock'), 'utf8');
  const journalBefore = read('worktrees/journal.json');
  const historyBefore = snapshot(path.join(fx.memory, 'history'));
  const leftBefore = leftovers();
  let attempt;
  for (let tries = 0; ; tries++) {
    // 강제 종료한 PID를 다른 프로세스가 곧바로 다시 쓰면 기록을 읽기 전에 running이다. 그때만 다시 부른다.
    attempt = beforeRead(marker, () => { fs.unlinkSync(markerFile); fs.writeFileSync(markerFile, replacement); }, () => run(req));
    if (attempt.fired || attempt.out.result.reason !== 'running' || tries > 40) break;
    sleep(50);
  }
  assert(attempt.fired, `the takeover record was read after the check: ${JSON.stringify(attempt.out.result)}`);
  // 바뀐 기록은 경합이므로 처음부터 다시 시도해 그 기록을 한 번 더 읽고, 그 소유자가 살아 있어 running이다.
  assert.equal(attempt.seen, 2, 'the replaced takeover record is read again on the next attempt');
  assert.deepEqual([attempt.out.exit, attempt.out.result.status, attempt.out.result.reason, attempt.out.result.operation],
    [1, 'busy', 'running', req.value.operationId]);
  assert.equal(fs.readFileSync(markerFile, 'utf8'), replacement, 'the live recoverer\'s takeover record is untouched');
  assert.deepEqual(takeoverRecords(), [marker]);
  assert.equal(fs.readFileSync(memoryFile('worktrees/writer.lock'), 'utf8'), lockBefore, 'the lock is left as it was');
  assert.equal(read('worktrees/journal.json'), journalBefore, 'the crashed request\'s journal is left as it was');
  assert.deepEqual(snapshot(path.join(fx.memory, 'history')), historyBefore);
  assert.deepEqual(leftovers(), leftBefore, 'pending and temporary files are left as they were');
});

test('lock read guard: a lock replaced while a takeover re-checks it drops its own takeover record and answers busy', () => {
  const session = startSession();
  const req = taskWrite(session);
  crashAt(req, { step: 'journal-prepared' });
  const lockFile = memoryFile('worktrees/writer.lock');
  assert.deepEqual(takeoverRecords(), []);
  const other = json(foreignLock());
  const journalBefore = read('worktrees/journal.json');
  const historyBefore = snapshot(path.join(fx.memory, 'history'));
  const leftBefore = leftovers();
  let attempt;
  let duringRecheck;
  for (let tries = 0; ; tries++) {
    // 첫 판독은 끝난 소유자의 잠금이다. 이양 기록을 만든 뒤의 두 번째 판독(재확인) 직전에 다른 요청이 잠금을 잡는다.
    attempt = beforeRead('writer.lock', () => {
      duringRecheck = takeoverRecords();
      fs.unlinkSync(lockFile);
      fs.writeFileSync(lockFile, other);
    }, () => run(req), 1, 1);
    if (attempt.fired || attempt.out.result.reason !== 'running' || tries > 40) break;
    sleep(50);
  }
  assert(attempt.fired, `the lock was re-checked after the takeover record: ${JSON.stringify(attempt.out.result)}`);
  assert.equal(duringRecheck.length, 1, 'the takeover record of this run existed during the re-check');
  // 첫 판독, 이양 기록 뒤의 재확인, 처음부터 다시 한 시도의 판독이다.
  assert.equal(attempt.seen, 3, 'after dropping its takeover record the request tries again and reads the new lock');
  assert.deepEqual([attempt.out.exit, attempt.out.result.status, attempt.out.result.reason, attempt.out.result.operation],
    [1, 'busy', 'held', req.value.operationId]);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), other, 'the other request\'s lock is untouched');
  assert.deepEqual(takeoverRecords(), [], 'the takeover record of this run is removed');
  assert.equal(read('worktrees/journal.json'), journalBefore, 'the crashed request\'s journal is left as it was');
  assert.deepEqual(snapshot(path.join(fx.memory, 'history')), historyBefore);
  assert.deepEqual(leftovers(), leftBefore, 'pending and temporary files are left as they were');
});

test('invalid requests are refused before taking the lock', () => {
  const before = snapshot(fx.memory);
  const bad = [
    [{ kind: 'plan', files: [change('../escape.md', 'x\n')] }, 'target'],
    [{ kind: 'plan', files: [change('plans//a.md', 'x\n')] }, 'target'],
    [{ kind: 'plan', files: [change('plans/.hidden.md', 'x\n')] }, 'target'],
    [{ files: [change(`${tasks.a.dir}/x.md`, 'x\n')] }, 'request'],
    [{ kind: 'plan', files: [change('worktrees/registry.json', '{}\n')] }, 'target'],
    [{ kind: 'plan', files: [change('history/2026-01-01.md', 'x\n')] }, 'target'],
    [{ kind: 'plan', files: [change('plans/CON.md', 'x\n')] }, 'target'],
    [{ kind: 'plan', files: [change('plans/a.md.', 'x\n')] }, 'target'],
    [{ kind: 'plan', files: [{ ...change('plans/new.md', 'x\n'), after: hash(Buffer.from('other')) }] }, 'source'],
    [{ kind: 'plan', files: [change('plans/a.md', 'x\n'), change('plans/A.md', 'y\n')] }, 'request'],
    [{ kind: 'plan', files: [{ ...change('plans/a.md', 'x\n'), extra: 1 }] }, 'request'],
    [{ kind: 'history', history: bodyFile('title: not-a-title\n- Status: 완료\n') }, 'history-body'],
    [{ kind: 'history', files: [change('plans/a.md', 'x\n')], history: bodyFile(decisionBody()) }, 'request'],
    [{ kind: 'plan', files: [] }, 'request'],
    [{ kind: 'wiki', folders: ['wiki'], files: [change('wiki/a.md', 'x\n')] }, 'request'],
    [{ raw: '{"version":1,"version":1}' }, 'request'],
    [{ raw: '﻿{}' }, 'request'],
  ];
  for (const [fields, reason] of bad) {
    const out = run(request(fields));
    assert.equal(out.exit, 1, JSON.stringify(fields));
    assert.deepEqual([out.result.status, out.result.reason], ['invalid', reason], JSON.stringify(fields));
  }
  const version = request({ kind: 'history', history: bodyFile(decisionBody()) });
  fs.writeFileSync(version.file, fs.readFileSync(version.file, 'utf8').replace('"version": 1', '"version": 1.0'));
  assert.equal(run(version).result.reason, 'request');
  assert.deepEqual(snapshot(fx.memory), before);
});

test('stale requests change nothing: generation, changed targets, workspace', () => {
  const before = snapshot(fx.memory);
  const old = run(request({ kind: 'history', generation: 5, history: bodyFile(decisionBody()) }));
  assert.deepEqual(old.result, { status: 'stale', reason: 'generation', operation: null, record: null, generation: 0, files: null });
  const target = change('plans/new.md', 'x\n');
  const changed = run(request({ kind: 'plan', files: [change('current.md', 'x\n'), { ...target, before: hash(Buffer.from('nope')) }] }));
  assert.deepEqual([changed.result.status, changed.result.reason, changed.result.files], ['stale', 'changed', [1]]);
  const workspace = run(request({ kind: 'history', workspaceId: id(), history: bodyFile(decisionBody()) }));
  assert.deepEqual([workspace.result.status, workspace.result.reason], ['blocked', 'workspace-mismatch']);
  const missingGeneration = run(request({ kind: 'history', generation: null, history: bodyFile(decisionBody()) }));
  assert.deepEqual([missingGeneration.result.status, missingGeneration.result.reason], ['invalid', 'request']);
  assert.deepEqual(snapshot(fx.memory), before);
});

test('worker writes its own .memory with generation null and leaves the root generation alone', () => {
  const session = id();
  const start = request({ workspaceId: fx.workerId, kind: 'session-start', generation: null, session, task: tasks.a.key });
  const started = applied(run(start, fx.worker));
  assert.equal(started.generation, null);
  const req = request({ workspaceId: fx.workerId, kind: 'task', generation: null, session, task: tasks.a.key,
    files: [change(`${tasks.a.dir}/report.md`, 'w\n', fx.workerMemory)], history: bodyFile(taskDoneBody(tasks.a.key)) });
  const result = applied(run(req, fx.worker));
  assert.equal(result.record, 6);
  assert.equal(read(`${tasks.a.dir}/report.md`, fx.workerMemory), 'w\n');
  assert.equal(generation(), 0);
  assert(!exists(`${tasks.a.dir}/report.md`));
  const withGeneration = request({ workspaceId: fx.workerId, kind: 'history', generation: 0, history: bodyFile(decisionBody()) });
  assert.deepEqual([run(withGeneration, fx.worker).result.status, run(withGeneration, fx.worker).result.reason], ['invalid', 'request']);
  assert.equal(run(request({ workspaceId: fx.rootId, kind: 'history', generation: null, history: bodyFile(decisionBody()) }), fx.worker).result.reason,
    'workspace-mismatch');
  assert.deepEqual(leftovers(fx.workerMemory), []);
});

test('a write interrupted in a worker right after it took the lock is finished by the same request', () => {
  const req = request({ workspaceId: fx.workerId, kind: 'plan', generation: null, files: [change('project.md', '# Worker\n', fx.workerMemory)] });
  crashAt(req, { step: 'locked' }, fx.worker);
  // 이 잠금도 세대가 null이다. 최초 등록이 남긴 잠금과 달리 신원 파일이 있으므로 이어 간다.
  assert.equal(JSON.parse(fs.readFileSync(path.join(fx.workerMemory, 'worktrees', 'writer.lock'), 'utf8')).expectedGeneration, null);
  applied(retryAfterCrash(req, fx.worker));
  assert.equal(fs.readFileSync(path.join(fx.workerMemory, 'project.md'), 'utf8'), '# Worker\n');
  assert.deepEqual(leftovers(fx.workerMemory), []);
});

test('session-start needs the user-confirmed replaces to take over another session; session-end needs the same id', () => {
  const first = startSession();
  const second = id();
  assert.equal(run(request({ kind: 'session-start', session: second, task: tasks.b.key })).result.reason, 'session-active');
  assert.equal(run(request({ kind: 'session-start', session: second, replaces: id(), task: tasks.b.key })).result.reason, 'session-active');
  assert.equal(run(request({ kind: 'session-end', session: second })).result.reason, 'session-mismatch');
  applied(run(request({ kind: 'session-start', session: second, replaces: first, task: tasks.b.key })));
  assert.equal(JSON.parse(read('worktrees/session.json')).sessionId, second);
  applied(run(request({ kind: 'session-end', session: second })));
  assert(!exists('worktrees/session.json'));
});

test('read-only calls (status, inspect) create no lock and change nothing', () => {
  startSession();
  const before = snapshot(fx.memory);
  const seen = status();
  assert.equal(seen.exit, 0);
  assert.equal(seen.result.lock, null);
  assert.deepEqual(gateModule.inspect(['inspect', fx.root]).result.mode, 'root');
  assert.deepEqual(status(fx.worker).result.mode, 'worker');
  assert.deepEqual(snapshot(fx.memory), before);
  assert.deepEqual(leftovers(), []);
});

// ---------------------------------------------------------------------------------------------------------------------
// AC2: 중단과 외부 수정

const killPoints = [
  ['before any write (lock only)', { step: 'locked' }],
  ['while preparing pending files', { step: 'pending' }],
  ['after journal prepared, before replacing', { step: 'journal-prepared' }],
  ['right after the Task file replace', { step: 'applied', path: `${tasks.a.dir}/report.md` }],
  ['right after the history append', { step: 'applied', history: true }],
  ['right after the generation update', { step: 'applied', path: 'worktrees/registry.json' }],
  ['right after the applied-ledger update', { step: 'applied', path: 'worktrees/applied.json' }],
  ['after journal done, before releasing the lock', { step: 'journal-done' }],
];

for (const [label, point] of killPoints) {
  test(`interrupted ${label}: other requests wait, the same request converges once`, () => {
    const session = startSession();
    const req = taskWrite(session);
    // history 대상은 관문이 정한 오늘 파일(같은 컴퓨터의 지역 날짜)이다.
    const kill = point.history ? { step: 'applied', path: `history/${today()}.md` } : point;
    crashAt(req, kill);
    assert(exists('worktrees/writer.lock'), 'the crashed lock stays');
    const other = run(request({ kind: 'history', generation: generation(), history: bodyFile(decisionBody('other')) }));
    assert.deepEqual([other.result.status, other.result.reason, other.result.operation], ['busy', 'interrupted', req.value.operationId]);
    const seen = status();
    assert.equal(seen.result.lock.operationId, req.value.operationId);
    assert.equal(seen.result.lock.owner, 'ended');
    const result = applied(retryAfterCrash(req));
    assert.equal(result.record, 6);
    assert.equal(result.generation, 2);
    assert.equal(generation(), 2);
    assert.deepEqual(records().map(([n]) => n), [4, 5, 6]);
    assert.equal(read(`${tasks.a.dir}/report.md`), '# Report\n');
    assert.deepEqual(leftovers(), []);
    const last = JSON.parse(read('worktrees/applied.json')).operations.at(-1);
    assert.deepEqual([last.operationId, last.record], [req.value.operationId, 6], 'the recovery completes the applied ledger');
    applied(run(req));
    assert.deepEqual(records().map(([n]) => n), [4, 5, 6]);
    // 다른 요청이 끝난 뒤 다시 실행해도 같은 번호이고 history는 그대로다
    assert.equal(applied(run(request({ kind: 'history', generation: generation(), history: bodyFile(decisionBody('after')) }))).record, 7);
    assert.equal(applied(run(req)).record, 6);
    assert.deepEqual(records().map(([n]) => n), [4, 5, 6, 7]);
  });
}

test('a crashed recoverer is followed through the takeover chain', () => {
  const session = startSession();
  const req = taskWrite(session);
  crashAt(req, { step: 'journal-prepared' });
  crashAt(req, { step: 'locked' });
  const markers = fs.readdirSync(memoryFile('worktrees')).filter(name => name.startsWith('takeover-'));
  assert.equal(markers.length, 1, 'the crashed recoverer left its takeover record');
  const result = applied(retryAfterCrash(req));
  assert.equal(result.record, 6);
  assert.deepEqual(leftovers(), []);
});

test('external edits and lost pending files block that request, hold the lock for the user and keep the evidence', () => {
  const session = startSession();
  const req = taskWrite(session);
  crashAt(req, { step: 'applied', path: `${tasks.a.dir}/report.md` });
  // 사용자가 아직 교체되지 않은 대상을 고쳤다.
  put(memoryFile(`${tasks.a.dir}/task.md`), 'user edit\n');
  const out = retryAfterCrash(req);
  assert.deepEqual([out.result.status, out.result.reason], ['blocked', 'external-change']);
  assert.equal(read(`${tasks.a.dir}/task.md`), 'user edit\n', 'the user edit is preserved');
  assert(exists('worktrees/writer.lock'));
  assert.equal(JSON.parse(read('worktrees/journal.json')).step, 'prepared');
  assert(leftovers().some(name => name.endsWith('.pending')));
  const other = run(request({ kind: 'history', generation: generation(), history: bodyFile(decisionBody()) }));
  assert.equal(other.result.status, 'busy');

  // pending 소실
  fs.rmSync(fx.memory, { recursive: true, force: true });
  fs.cpSync(fx.rootTemplate, fx.memory, { recursive: true });
  const session2 = startSession();
  const req2 = taskWrite(session2);
  crashAt(req2, { step: 'journal-prepared' });
  const pending = leftovers().find(name => name.includes('report.md') && name.endsWith('.pending'));
  fs.rmSync(path.join(fx.memory, pending));
  const lost = retryAfterCrash(req2);
  assert.deepEqual([lost.result.status, lost.result.reason], ['blocked', 'recovery-data-missing']);
  assert(exists('worktrees/writer.lock'));
});

test('a recovery stopped by the identity check keeps the lock, journal and pending files', () => {
  const session = startSession();
  const req = taskWrite(session);
  crashAt(req, { step: 'journal-prepared' });
  const before = leftovers();
  // 잠금 뒤 판별이 보류되는 상태(신원 파일 충돌)를 만든다.
  put(memoryFile('worktrees/identity.json'), '{}\n');
  const out = retryAfterCrash(req);
  assert.deepEqual([out.result.status, out.result.reason], ['blocked', 'control-conflict']);
  assert.equal(JSON.parse(read('worktrees/journal.json')).step, 'prepared');
  assert.deepEqual(leftovers(), before, 'the lock and pending files stay; no takeover record is left behind');
  fs.rmSync(memoryFile('worktrees/identity.json'));
  assert.equal(applied(retryAfterCrash(req)).record, 6);
  assert.deepEqual(leftovers(), []);
});

test('a recovery stopped by the identity check over a preparing journal clears its own pending files and journal', () => {
  const session = startSession();
  const req = taskWrite(session);
  crashAt(req, { step: 'pending' });
  assert.equal(JSON.parse(read('worktrees/journal.json')).step, 'preparing');
  assert(leftovers().some(name => name.endsWith('.pending')));
  put(memoryFile('worktrees/identity.json'), '{}\n');
  const out = retryAfterCrash(req);
  assert.deepEqual([out.result.status, out.result.reason], ['blocked', 'control-conflict']);
  assert(!exists('worktrees/journal.json'), 'the preparing journal of this request is removed');
  assert.deepEqual(leftovers(), [], 'pending files, the ended lock and the takeover record are cleared');
  fs.rmSync(memoryFile('worktrees/identity.json'));
  // 원래 요청은 처음부터 다시 할 수 있고, 다른 요청도 journal-conflict 없이 진행한다.
  assert.equal(applied(run(req)).record, 6);
  applied(run(request({ kind: 'history', history: bodyFile(decisionBody('next')) })));
});

test('a lock of another request or computer is never removed or taken over', () => {
  const session = startSession();
  const req = taskWrite(session);
  crashAt(req, { step: 'locked' });
  const lockFile = memoryFile('worktrees/writer.lock');
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  // 다른 컴퓨터의 같은 요청 잠금: 소유자 종료를 확인할 수 없다.
  fs.writeFileSync(lockFile, json({ ...lock, host: 'another-computer' }));
  const foreign = run(req);
  assert.deepEqual([foreign.result.status, foreign.result.reason], ['busy', 'running']);
  // 다른 요청이 살아 있는 프로세스로 잡은 잠금으로 바뀌었다.
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  try {
    const replaced = json({ ...lock, operationId: id(), ownerNonce: id(), pid: sleeper.pid, host: os.hostname() });
    fs.writeFileSync(lockFile, replaced);
    const held = run(req);
    assert.deepEqual([held.result.status, held.result.reason, held.result.operation], ['busy', 'held', req.value.operationId]);
    assert.equal(fs.readFileSync(lockFile, 'utf8'), replaced, 'the other lock is untouched');
    const unreadable = '{"version":1';
    fs.writeFileSync(lockFile, unreadable);
    assert.deepEqual([run(req).result.status, run(req).result.reason], ['blocked', 'owner-unknown']);
    assert.equal(fs.readFileSync(lockFile, 'utf8'), unreadable);
  } finally {
    sleeper.kill();
  }
});

test('an unfinished journal of another request without a lock blocks with journal-conflict', () => {
  startSession();
  const journal = JSON.parse(read('worktrees/journal.json'));
  fs.writeFileSync(memoryFile('worktrees/journal.json'), json({ ...journal, operationId: id(), step: 'prepared' }));
  const out = run(request({ kind: 'history', generation: generation(), history: bodyFile(decisionBody()) }));
  assert.deepEqual([out.result.status, out.result.reason], ['blocked', 'journal-conflict']);
  assert(!exists('worktrees/writer.lock'), 'its own lock is released');
});

test('a changed request file under the same operationId is refused as request-mismatch', () => {
  const session = startSession();
  const req = taskWrite(session);
  crashAt(req, { step: 'journal-prepared' });
  const value = JSON.parse(fs.readFileSync(req.file, 'utf8'));
  value.files[0] = change(`${tasks.a.dir}/report.md`, '# Other\n');
  fs.writeFileSync(req.file, json(value));
  const out = retryAfterCrash(req);
  assert.deepEqual([out.result.status, out.result.reason], ['blocked', 'request-mismatch']);
  assert(exists('worktrees/writer.lock'));
});

// ---------------------------------------------------------------------------------------------------------------------
// AC1: 같은 기록에 동시에 들어온 세 요청(루트 Task 변경과 두 결과)

/** 세 프로세스를 함께 시작해 결과를 확인하고, 잠금을 기다린(busy) 횟수를 돌려준다. */
async function raceRound() {
  const session = startSession();
  const raceDir = path.join(fx.base, `race-${++fx.counter}`);
  fs.mkdirSync(raceDir);
  const shared = { mode: 'race', project: fx.root, memory: fx.memory, registry: memoryFile('worktrees/registry.json'), dir: raceDir,
    go: path.join(raceDir, 'go'), sentinel: path.join(raceDir, 'inside'), violations: path.join(raceDir, 'violations.log'), trace: path.join(raceDir, 'trace.log'),
    workspaceId: fx.rootId };
  const writers = [
    { name: 'root-task', kind: 'task', session, task: tasks.a.key, files: [{ path: `${tasks.a.dir}/report.md`, text: 'root\n' }], history: bodyFile(taskDoneBody(tasks.a.key)) },
    { name: 'result-b', kind: 'result', session: null, task: tasks.b.key, files: [{ path: `${tasks.b.dir}/result.md`, text: 'b\n' }], history: bodyFile(taskDoneBody(tasks.b.key)) },
    { name: 'result-c', kind: 'result', session: null, task: tasks.c.key, files: [{ path: `${tasks.c.dir}/result.md`, text: 'c\n' }], history: bodyFile(taskDoneBody(tasks.c.key)) },
  ];
  const historyBefore = fs.readFileSync(memoryFile('history/2026-01-01.md'));
  const children = writers.map(writer => new Promise(resolve => {
    const child = spawn(process.execPath, [fx.runner, helperUrl, configFile({ ...shared, ...writer })], { env: fx.env, windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => resolve({ name: writer.name, code, out, err }));
  }));
  sleep(300);
  fs.writeFileSync(shared.go, '');
  const results = await Promise.all(children);
  for (const result of results) {
    assert.equal(result.code, 0, `${result.name}: ${result.err}`);
    const parsed = JSON.parse(result.out);
    assert.equal(parsed.status, 'applied', `${result.name}: ${result.out}`);
  }
  assert(!fs.existsSync(shared.violations), fs.existsSync(shared.violations) ? fs.readFileSync(shared.violations, 'utf8') : '');
  const trace = fs.readFileSync(shared.trace, 'utf8').trim().split('\n');
  let inside = 0, most = 0;
  for (const line of trace) {
    inside += line.startsWith('enter ') ? 1 : -1;
    most = Math.max(most, inside);
  }
  assert.equal(most, 1, trace.join('\n'));
  assert.equal(inside, 0);
  assert.equal(read(`${tasks.a.dir}/report.md`), 'root\n');
  assert.equal(read(`${tasks.b.dir}/result.md`), 'b\n');
  assert.equal(read(`${tasks.c.dir}/result.md`), 'c\n');
  const all = records();
  assert.deepEqual(all.map(([n]) => n), [4, 5, 6, 7, 8]);
  assert.deepEqual(all.slice(2).map(([, title]) => title).sort(), writers.map(writer => `task-done-${planId}-${writer.task.taskId}`).sort());
  assert(fs.readFileSync(memoryFile('history/2026-01-01.md')).equals(historyBefore));
  assert.equal(generation(), 4);
  assert.deepEqual(leftovers(), []);
  return results.map(result => JSON.parse(result.out).attempts.busy).reduce((sum, count) => sum + count, 0);
}

test('a request re-run after other requests is answered from the applied ledger: same record, no second history entry', () => {
  // worker: 세대가 없는 history 전용 요청
  const workerReq = request({ kind: 'history', workspaceId: fx.workerId, generation: null, history: bodyFile(decisionBody('worker-a')) });
  const first = applied(run(workerReq, fx.worker));
  applied(run(request({ kind: 'history', workspaceId: fx.workerId, generation: null, history: bodyFile(decisionBody('worker-b')) }), fx.worker));
  const workerRecords = records(fx.workerMemory);
  const again = applied(run(workerReq, fx.worker));
  assert.equal(again.record, first.record);
  assert.deepEqual(records(fx.workerMemory), workerRecords, 'no second history entry in the worker');
  // 다른 요청이 6단계에서 멈춰 journal을 지운 뒤에도 원장으로 판정한다
  const sourceFile = path.join(fx.sources, 'late-change.txt');
  put(sourceFile, 'first\n');
  const late = request({ kind: 'wiki', workspaceId: fx.workerId, generation: null,
    files: [{ path: 'wiki/late.md', before: null, after: hash(Buffer.from('first\n')), source: sourceFile }] });
  const stopped = run(late, fx.worker, { onStep(name) { if (name === 'journal-preparing') put(sourceFile, 'changed\n'); } });
  assert.deepEqual([stopped.result.status, stopped.result.reason], ['invalid', 'source']);
  assert(!exists('worktrees/journal.json', fx.workerMemory), 'the stopped request removed its preparing journal');
  assert.equal(applied(run(workerReq, fx.worker)).record, first.record);
  assert.deepEqual(records(fx.workerMemory), workerRecords);

  // root: 세대가 바뀐 뒤의 재실행도 stale이 아니라 applied(같은 번호)다
  const session = startSession();
  const reportRel = `${tasks.a.dir}/report.md`;
  const original = exists(reportRel) ? read(reportRel) : null;
  const rootReq = taskWrite(session);
  const rootFirst = applied(run(rootReq));
  applied(run(request({ kind: 'history', history: bodyFile(decisionBody('root-b')) })));
  const rootRecords = records();
  const generationNow = generation();
  const rootAgain = applied(run(rootReq));
  assert.deepEqual([rootAgain.record, rootAgain.generation], [rootFirst.record, generationNow]);
  assert.deepEqual(records(), rootRecords);
  assert.equal(generation(), generationNow, 'the re-run does not bump the generation');
  // 대상을 요청 전 내용으로 되돌린 뒤(ABA) 다시 실행해도 다시 쓰지 않는다
  if (original === null) fs.rmSync(memoryFile(reportRel));
  else put(memoryFile(reportRel), original);
  assert.equal(applied(run(rootReq)).record, rootFirst.record);
  assert.equal(exists(reportRel) ? read(reportRel) : null, original, 'the reverted target is left as it is');
  assert.deepEqual(records(), rootRecords);

  // 다른 요청 없이 곧바로(같은 요청의 done journal이 남은 상태) 내용만 바꿔 다시 실행해도 request-mismatch다
  const fresh = request({ kind: 'history', workspaceId: fx.workerId, generation: null, history: bodyFile(decisionBody('fresh')) });
  applied(run(fresh, fx.worker));
  assert.equal(JSON.parse(read('worktrees/journal.json', fx.workerMemory)).operationId, fresh.value.operationId);
  const freshRecords = records(fx.workerMemory);
  put(fresh.file, json({ ...fresh.value, history: bodyFile(decisionBody('fresh-changed')) }));
  const freshMismatch = run(fresh, fx.worker);
  assert.deepEqual([freshMismatch.result.status, freshMismatch.result.reason], ['blocked', 'request-mismatch']);
  assert.deepEqual(records(fx.workerMemory), freshRecords);
  assert.deepEqual(leftovers(fx.workerMemory), []);

  // 같은 operationId인데 내용이 다르면 request-mismatch다
  const value = { ...workerReq.value, history: bodyFile(decisionBody('worker-a-changed')) };
  put(workerReq.file, json(value));
  const mismatch = run(workerReq, fx.worker);
  assert.deepEqual([mismatch.result.status, mismatch.result.reason], ['blocked', 'request-mismatch']);
  assert.deepEqual(records(fx.workerMemory), freshRecords);
  assert.deepEqual(leftovers(fx.workerMemory), []);
  assert.deepEqual(leftovers(), []);
});

test('the applied ledger keeps the latest 1024 requests and a damaged ledger stops writes', () => {
  const operations = Array.from({ length: 1024 }, () => ({ operationId: id(), fingerprint: hash(Buffer.from(id())), record: null }));
  put(memoryFile('worktrees/applied.json'), JSON.stringify({ version: 1, operations }) + '\n');
  const req = request({ kind: 'history', history: bodyFile(decisionBody('ledger')) });
  const out = applied(run(req));
  const ledger = JSON.parse(read('worktrees/applied.json'));
  assert.equal(ledger.operations.length, 1024);
  assert.equal(ledger.operations[0].operationId, operations[1].operationId, 'the oldest entry is dropped');
  assert.deepEqual(ledger.operations.at(-1), { operationId: req.value.operationId, fingerprint: ledger.operations.at(-1).fingerprint, record: out.record });
  // 원장을 읽을 수 없으면 판독 오류로 멈추고 아무것도 쓰지 않는다
  put(memoryFile('worktrees/applied.json'), '{"version":1,"operations":[{"operationId":"x"}]}\n');
  const before = snapshot(fx.memory);
  const damaged = run(request({ kind: 'history', history: bodyFile(decisionBody('damaged')) }));
  assert.deepEqual([damaged.result.status, damaged.result.reason, damaged.exit], ['error', 'unreadable-control', 2]);
  assert.deepEqual(snapshot(fx.memory), before);
  assert.deepEqual(leftovers(), []);
});

test('three processes started together enter the exclusive section one at a time and each change lands once', async () => {
  // 잠금 경합(busy)이 실제로 일어난 회차가 있어야 한다. 일정 때문에 겹치지 않은 회차는 처음 상태에서 다시 한다(최대 3회).
  const busyByRound = [];
  for (let round = 0; round < 3 && !busyByRound.some(count => count > 0); round++) {
    if (round) {
      fs.rmSync(fx.memory, { recursive: true, force: true });
      fs.cpSync(fx.rootTemplate, fx.memory, { recursive: true });
    }
    busyByRound.push(await raceRound());
  }
  assert(busyByRound.some(count => count > 0), `the lock was never contended: busy per round ${busyByRound.join(',')}`);
  console.log(`race busy attempts per round: ${busyByRound.join(',')}`);
});

// ---------------------------------------------------------------------------------------------------------------------
// 배포: 관문이 가져오는 history 도우미가 모든 배포 사본에서 같은 폴더에 있다.

test('every published copy of worktrees.mjs has append-history.mjs beside it with the same bytes', () => {
  const published = path.join(repository, 'skills');
  const found = [];
  (function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name === 'worktrees.mjs') found.push(file);
    }
  })(published);
  assert(found.length > 0);
  for (const file of found) {
    assert.deepEqual(fs.readFileSync(file), fs.readFileSync(helperSource), file);
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(file), 'append-history.mjs')), fs.readFileSync(historySource), file);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// 읽는 도중 바뀐 이력과 잠금 해제 도중의 중단

test('a history file that changes while it is read is not reported as a wrong body, and the same request applies later', () => {
  const req = request({ kind: 'history', history: bodyFile(decisionBody('changing')) });
  const target = memoryFile('history/2026-01-01.md'), before = snapshot(fx.memory);
  const { out, fired } = beforeRead('2026-01-01.md', () => {}, () => {
    // 연 뒤 첫 읽기 직전에 수정 시각만 바꾼다. 내용은 그대로다.
    const original = fs.readSync;
    let changed = false;
    fs.readSync = function readSync(fd, ...rest) {
      if (!changed && fs.fstatSync(fd, { bigint: true }).ino === fs.statSync(target, { bigint: true }).ino) {
        changed = true;
        fs.utimesSync(target, 1, 1);
      }
      return original.call(this, fd, ...rest);
    };
    try { return run(req); } finally { fs.readSync = original; }
  });
  assert(fired, 'the history file was read');
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [2, 'error', 'history-unreadable']);
  assert.deepEqual(snapshot(fx.memory), before);
  assert.equal(applied(run(req)).record, 6);
  // 본문의 형식 오류는 그대로 본문 오류다.
  const wrong = run(request({ kind: 'history', history: bodyFile('title: activity-decision-x\n- Status: \n') }));
  assert.deepEqual([wrong.exit, wrong.result.status, wrong.result.reason], [1, 'invalid', 'history-body']);
});

test('a history whose next number cannot be recorded stops the write before anything changes', () => {
  const file = memoryFile('history/2026-01-03.md');
  put(file, `# 2026-01-03\n\n## [기록 ${Number.MAX_SAFE_INTEGER}] activity-decision-demo\n\n- Status: 완료\n`);
  const before = snapshot(fx.memory), req = request({ kind: 'history', history: bodyFile(decisionBody('large')) });
  const out = run(req);
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [2, 'error', 'history-unreadable']);
  assert.deepEqual(snapshot(fx.memory), before);
  fs.unlinkSync(file);
  assert.equal(applied(run(req)).record, 6);
});

/** 요청을 별도 프로세스에서 실행해, 제어 폴더의 name(정규식)에 맞는 파일을 count번째로 지운 직후 강제 종료한다. */
function crashAfterUnlink(req, name, count = 1) {
  const file = path.join(fx.requests, `u${++fx.counter}.mjs`);
  put(file, `import fs from 'node:fs';
import path from 'node:path';
const { write } = await import(${JSON.stringify(helperUrl)});
const original = fs.unlinkSync, pattern = new RegExp(${JSON.stringify(name)});
let left = ${count};
fs.unlinkSync = target => {
  original(target);
  if (pattern.test(path.basename(String(target))) && !--left) process.kill(process.pid, 'SIGKILL');
};
process.stdout.write(JSON.stringify(write(['write', ${JSON.stringify(fx.root)}, ${JSON.stringify(req.file)}])));
`);
  const out = spawnSync(process.execPath, [file], { env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.equal(out.stdout, '', `not killed: ${out.stdout} ${out.stderr}`);
  for (const left of leftovers()) {
    const record = path.join(fx.memory, left);
    fs.writeFileSync(record, json({ ...JSON.parse(fs.readFileSync(record, 'utf8')), pid: 2 ** 31 - 4 }));
  }
}
const markersLeft = () => leftovers().filter(name => path.basename(name).startsWith('takeover-'));

for (const [label, takeovers, name, count] of [
  ['the lock after one takeover', 1, '^writer\\.lock$', 1],
  ['the lock after two takeovers', 2, '^writer\\.lock$', 1],
  ['the lock and one of two takeover records', 2, '^takeover-', 1],
]) {
  test(`a release stopped right after removing ${label} leaves nothing once the same request runs again`, () => {
    const req = taskWrite(startSession());
    crashAt(req, { step: 'journal-prepared' });
    for (let i = 1; i < takeovers; i++) crashAt(req, { step: 'locked' });
    for (const left of leftovers().filter(item => /takeover-|writer\.lock$/.test(item))) {
      const record = path.join(fx.memory, left);
      fs.writeFileSync(record, json({ ...JSON.parse(fs.readFileSync(record, 'utf8')), pid: 2 ** 31 - 4 }));
    }
    crashAfterUnlink(req, name, count);
    assert.equal(exists('worktrees/writer.lock'), false);
    assert.equal(markersLeft().length, name.startsWith('^writer') ? takeovers : takeovers - 1, 'the stopped release left its takeover records');
    // 다른 요청은 막히지 않고, 남은 기록은 그 요청의 것이 아니므로 그대로 둔다.
    const kept = markersLeft();
    assert.equal(applied(run(request({ kind: 'history', history: bodyFile(decisionBody('between')) }))).record, 7);
    assert.deepEqual(markersLeft(), kept);
    assert.equal(applied(run(req)).record, 6);
    assert.deepEqual(leftovers(), []);
    assert.deepEqual(records().map(([n]) => n), [4, 5, 6, 7]);
  });
}

test('a rerun that enters while the lock is being released cleans up without a second owner', () => {
  const req = taskWrite(startSession());
  crashAt(req, { step: 'journal-prepared' });
  crashAt(req, { step: 'locked' });
  for (const left of leftovers().filter(item => /takeover-|writer\.lock$/.test(item))) {
    const record = path.join(fx.memory, left);
    fs.writeFileSync(record, json({ ...JSON.parse(fs.readFileSync(record, 'utf8')), pid: 2 ** 31 - 4 }));
  }
  const original = fs.unlinkSync, seen = [];
  let inner = null;
  fs.unlinkSync = function unlinkSync(target, ...rest) {
    original.call(this, target, ...rest);
    if (inner || path.basename(String(target)) !== 'writer.lock') return;
    // 잠금만 지운 자리다. 같은 요청이 들어와 새 잠금을 잡고, 그 실행이 잡은 동안 다시 들어온 실행은 기다려야 한다.
    inner = true;
    inner = run(req, fx.root, { onStep(name) {
      if (name !== 'locked') return;
      seen.push(markersLeft().map(file => JSON.parse(fs.readFileSync(path.join(fx.memory, file), 'utf8')).pid));
      const third = run(req).result;
      seen.push([third.status, third.reason]);
    } });
  };
  let outer;
  try { outer = run(req); } finally { fs.unlinkSync = original; }
  assert.equal(applied(outer).record, 6);
  assert.equal(applied(inner).record, 6);
  // 끝난 소유자의 기록만 치웠고, 아직 해제 중인 실행의 것은 그 실행이 지웠다.
  assert.deepEqual(seen, [[process.pid], ['busy', 'running']]);
  assert.deepEqual(leftovers(), []);
  assert.deepEqual(records().map(([n]) => n), [4, 5, 6]);
});

test('a leftover takeover record is kept unless it belongs to the same request and its owner has ended', () => {
  const req = request({ kind: 'history', history: bodyFile(decisionBody('kept')) });
  const record = extra => ({ version: 1, operationId: req.value.operationId, ownerNonce: id(), previousNonce: id(),
    createdAt: '2026-01-01T00:00:00+09:00', pid: 2 ** 31 - 4, host: os.hostname(), ...extra });
  const place = (value, name = value.previousNonce) => {
    const file = memoryFile(`worktrees/takeover-${name}.json`);
    put(file, typeof value === 'string' ? value : json(value));
    return path.relative(fx.memory, file);
  };
  const kept = [place(record({ operationId: id() })), place(record({ pid: process.pid })), place(record({ host: 'another-computer' })),
    place('{}\n', id()), place(record(), id())].sort();
  // 새로 잡을 때와, 치우기 전에 다시 멈춘 실행의 잠금을 넘겨받을 때 모두 치운다.
  for (const lock of [false, true]) {
    const ended = place(record());
    if (lock) {
      put(memoryFile('worktrees/writer.lock'), json({ version: 1, operationId: req.value.operationId, workspaceId: fx.rootId, ownerNonce: id(),
        createdAt: '2026-01-01T00:00:00+09:00', expectedGeneration: 0, pid: 2 ** 31 - 4, host: os.hostname() }));
    }
    assert(leftovers().includes(ended));
    assert.equal(applied(run(req)).record, 6);
    assert.deepEqual(leftovers(), kept);
  }
});
