import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';

// 예약한 공간의 준비(worktrees.md의 Provision) 회귀. 모든 자료는 OS 임시 폴더의 격리 저장소에서만 만든다.
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helperSource = path.join(repository, '.agents/skills/memory-execute/references/worktrees.mjs');
const helperUrl = pathToFileURL(helperSource).href;
const { assign, propose, provision, inspect, write } = await import(helperUrl);

const id = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const integrationIdOf = batchId => hash(Buffer.from(`${batchId}\0integration`, 'utf8')).slice(0, 32);
const recordLimit = 1024 * 1024;

const planX = '2026-01-01-demo';
const planY = '2026-01-02-other';
const phaseId = 'P01-core';
const key = (taskId, planId = planX) => ({ planId, phaseId, taskId });
const folderOf = (k, slug) => `phases/${k.planId}/${k.phaseId}/T${k.taskId.slice(-2)}-${slug}`;
const decisionFile = 'decisions/2026-01-01-demo.md';

/** Task 템플릿 형식의 task.md다. */
function taskDoc({ key: k, after = [], status = 'pending', decision = false, stage = 'implementation', policy = 'auto' }) {
  return [
    `# Task: ${k.taskId} demo`, '',
    '## Metadata', '',
    `- Plan ID: ${k.planId}`, `- Phase ID: ${k.phaseId}`, `- Task ID: ${k.taskId}`, '- Type: test', '- Source: 테스트',
    '- Blueprint Revision: 1', ...(policy === null ? [] : [`- Commit Policy: ${policy}`]), '',
    `## Status: ${status}`, '',
    '## Goal', '', '결과를 만든다.', '',
    '## Decision Summary', '', decision ? '- [D01](../../../../decisions/2026-01-01-demo.md#d01-선택) — 선택을 따른다.' : '- 없음', '',
    '## Dependencies', '', ...(after.length ? after.map(link => `- [선행](${link}) — 순서.`) : ['- 없음']), '',
    '## Acceptance Criteria', '', '- [ ] AC1. 결과가 나온다.', '',
    '## Workflow', '',
    '| Stage | Applicability | Reason / Trigger | Status | Evidence |', '| :--- | :--- | :--- | :--- | :--- |',
    '| implementation | 필수 | 구현한다. | pending | 없음 |', '| test | 필수 | 확인한다. | pending | 없음 |', '',
    '## Validation', '',
    '| Criteria | Command / Method | Cwd | Expected Result |', '| :--- | :--- | :--- | :--- |', '| AC1 | 확인 | 루트 | 통과 |', '',
    '## Progress', '', `- Resume Stage: ${stage}`, '- Next Step: 구현', '',
  ].join('\n');
}

const T = {
  A: { key: key('P01-T01'), slug: 'alpha', writes: ['src/a.js'], decision: true },
  B: { key: key('P01-T02'), slug: 'beta', writes: ['src/b.js'] },
  C: { key: key('P01-T03'), slug: 'gamma', writes: ['src/c.js'], after: ['../T01-alpha/task.md'] },
  D: { key: key('P01-T04'), slug: 'delta', writes: ['src/d.js'], after: ['../T09-done/task.md'] },
  // 묶음 밖에서 이미 끝난 선행이다.
  Z: { key: key('P01-T09'), slug: 'done', writes: ['src/z.js'], status: 'done' },
  // 다른 Plan의 Task다.
  Y: { key: key('P01-T01', planY), slug: 'other', writes: ['other/y.js'] },
};
const taskFolder = (project, name) => path.join(project, '.memory', ...folderOf(T[name].key, T[name].slug).split('/'));
const declare = name => ({ key: T[name].key, writes: T[name].writes, reads: [], contracts: [], integrationRequired: true });

// 별도 프로세스에서 준비를 부른다. 지정한 단계(와 공간)에서 강제 종료한다.
const runnerSource = `
import fs from 'node:fs';
const [helperUrl, configFile] = process.argv.slice(2);
const { provision, write } = await import(helperUrl);
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
let seen = 0;
const hooks = { onStep(name, detail) {
  const kill = config.kill;
  if (kill && name === kill.step && (kill.workspaceId === undefined || detail?.workspaceId === kill.workspaceId) && ++seen === (kill.nth ?? 1)) {
    process.kill(process.pid, 'SIGKILL');
  }
} };
const run = config.command === 'write' ? write : provision;
process.stdout.write(JSON.stringify(run([config.command ?? 'provision', config.project, config.request], hooks)));
`;

let fx;

function isolatedEnv(globalConfig) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name];
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
}

function makeGit(env) {
  return (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'init.defaultBranch=main', ...args],
      { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, args.join(' ') + ': ' + result.stderr);
    if (args[0] === 'status' || (args[0] === 'worktree' && args[1] === 'remove')) {
      assert.equal(result.stderr, '', args.join(' '));
    }
    return result.stdout;
  };
}

before(() => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const base = fs.realpathSync.native(ownedTemp(path.join(parent, 'grill-worktree-provision-')));
  const globalConfig = path.join(base, 'global.gitconfig');
  put(globalConfig, '');
  const env = isolatedEnv(globalConfig);
  // 같은 프로세스에서 부르는 도우미도 사용자 Git 설정을 읽지 않게 한다(이 테스트 프로세스 전용).
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig });
  const runner = path.join(base, 'runner.mjs');
  put(runner, runnerSource);
  fx = { base, env, git: makeGit(env), runner, requests: path.join(base, 'requests'), counter: 0 };
  fs.mkdirSync(fx.requests);
});

after(() => {
  if (!fx?.base) return;
  assert.equal(path.dirname(fx.base), fs.realpathSync.native(os.tmpdir()));
  fs.rmSync(fx.base, { recursive: true, force: true });
});

/** 제어 폴더가 없는 새 저장소와 그 `.memory`의 Plan·Phase·Task·결정 기록이다. ignore는 커밋한 .gitignore가 기본이다. */
function newProject(name = `repo${++fx.counter}`, { commitIgnore = true, reflog = true } = {}) {
  const dir = path.join(fx.base, name);
  fs.mkdirSync(dir);
  fx.git(dir, 'init', '-q');
  // Windows에서는 긴 TEMP에서도 성공 사례를 검증한다. 격리 저장소에서만 설정하고 미지원 대조에서는 끈다.
  if (process.platform === 'win32') fx.git(dir, 'config', '--local', 'core.longpaths', 'true');
  if (!reflog) fx.git(dir, 'config', 'core.logAllRefUpdates', 'false');
  put(path.join(dir, '.gitignore'), '/.memory/\n');
  put(path.join(dir, 'README.md'), 'fixture\n');
  fx.git(dir, 'add', ...(commitIgnore ? ['.gitignore'] : []), 'README.md');
  fx.git(dir, 'commit', '-q', '-m', 'init');
  const memory = path.join(dir, '.memory');
  put(path.join(memory, 'current.md'), '# Current Context\n\n## Active Task\n\n없음\n');
  put(path.join(memory, 'project.md'), '# Project\n');
  put(path.join(memory, 'history', '2026-01-01.md'), '# History\n');
  put(path.join(memory, 'wiki', 'note.md'), '# Note\n');
  put(path.join(memory, 'secrets.env'), 'TOKEN=mock-secret\n');
  for (const plan of [planX, planY]) {
    put(path.join(memory, 'plans', `${plan}.md`), `# Plan\n\n- Plan ID: ${plan}\n`);
    put(path.join(memory, 'phases', plan, phaseId, 'phase.md'), '# Phase: P01 core\n');
  }
  put(path.join(memory, decisionFile), '# Decisions\n\n## D01. 선택\n\n- 선택한다.\n\n## D02. 다른 선택\n\n- 다른 것.\n');
  put(path.join(memory, 'decisions', 'unrelated.md'), '# Unrelated\n');
  for (const name of Object.keys(T)) {
    put(path.join(taskFolder(dir, name), 'task.md'), taskDoc(T[name]));
    put(path.join(taskFolder(dir, name), 'review.md'), `# Review ${name}\n`);
    put(path.join(taskFolder(dir, name), 'notes.txt'), 'scratch\n');
    // 비공개 모의 파일이다. 어느 공간에도 옮기지 않는다.
    put(path.join(taskFolder(dir, name), '.env'), 'TOKEN=mock-secret\n');
    put(path.join(taskFolder(dir, name), 'work', 'credentials.json'), '{"token":"mock-secret"}\n');
    put(path.join(taskFolder(dir, name), 'work', 'state.json'), '{}\n');
    put(path.join(taskFolder(dir, name), 'evidence', 'log.txt'), 'log\n');
  }
  return dir;
}

function requestFile(value) {
  const file = path.join(fx.requests, `r${++fx.counter}.json`);
  put(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

const spacesFolder = project => path.join(path.dirname(project), `${path.basename(project)}.worktrees`);

/**
 * 제안을 만들고 그 후보 묶음 전체로 배정 요청(approval null)을 만든다. root가 있으면 첫 공간을 루트에 맡긴다. placement를 주면 명시 분리 요청이다.
 */
function plan(project, names, { root = false, rootId = id(), tasks = names.map(declare), placement } = {}) {
  const batchId = id();
  const proposal = { batchId, base: 'main', generated: [], tasks, ...placement && { placement } };
  const out = propose(['propose', project, requestFile({ version: 1, ...proposal })]);
  assert.equal(out.result.status, 'proposed', JSON.stringify(out.result));
  const spaces = out.result.streams.filter(stream => stream.state === 'candidate').map(stream => ({
    role: 'worker', path: stream.space.path, branch: stream.space.branch,
    tasks: stream.tasks.map(task => ({ key: task.key, revision: task.revision, contractHash: task.contractHash })),
    disposable: false, autoRemove: false, cleanupApproval: null,
  }));
  if (root) spaces[0] = { ...spaces[0], role: 'root', path: project, branch: `prj/root/${batchId}` };
  spaces.push({ role: 'integration', path: path.join(spacesFolder(project), batchId, integrationIdOf(batchId)), branch: `prj/integration/${batchId}`,
    tasks: [], disposable: false, autoRemove: false, cleanupApproval: null });
  return { version: 1, operationId: id(), rootId, proposal, baseOid: out.result.base.oid, proposalHash: out.result.proposalHash, spaces, approval: null };
}

const runAssign = (project, request) => assign(['assign', project, requestFile(request)]);

/** 확인한 지문으로 승인해 예약한다. 승인 지문과 승인한 요청을 돌려준다. */
function reserve(project, request) {
  const checked = runAssign(project, request);
  assert.equal(checked.result.status, 'ready', JSON.stringify(checked.result));
  const approved = { ...request, approval: { evidence: '사용자: 전체 표와 지문을 보고 승인함', fingerprint: checked.result.fingerprint,
    checkedAt: '2026-12-18T09:00:00+09:00' } };
  const out = runAssign(project, approved);
  assert.equal(out.result.status, 'reserved', JSON.stringify(out.result));
  return { batchId: request.proposal.batchId, fingerprint: checked.result.fingerprint, rootId: request.rootId, approved };
}

/** 묶음을 예약하고 준비 요청 파일을 만든다. */
function reserved(project, names, options) {
  const request = plan(project, names, options);
  const batch = reserve(project, request);
  return { ...batch, request: requestFile({ version: 1, operationId: id(), batchId: batch.batchId, fingerprint: batch.fingerprint }) };
}

const runProvision = (project, request, hooks) => provision(['provision', project, request], hooks);
const registryOf = project => JSON.parse(fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json'), 'utf8'));
const batchOf = (project, batchId) => registryOf(project).batches.find(batch => batch.batchId === batchId);
const modeOf = project => inspect(['inspect', project]).result;
const headOf = cwd => fx.git(cwd, 'rev-parse', 'HEAD').trim();
const branchOf = cwd => fx.git(cwd, 'symbolic-ref', '--short', 'HEAD').trim();

/** 루트에서 바뀌면 안 되는 것이다. `.memory` 기록(제어 폴더 제외) 지문, 작업 트리·index 상태, 사용자 파일이다. */
function rootState(project) {
  const files = {};
  (function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) { if (file !== path.join(project, '.memory', 'worktrees')) walk(file); }
      else files[path.relative(project, file)] = hash(fs.readFileSync(file));
    }
  })(path.join(project, '.memory'));
  return { files, status: fx.git(project, 'status', '--porcelain=v1', '--untracked-files=all'), index: hash(fs.readFileSync(path.join(project, '.git', 'index'))) };
}

/** 제어 폴더에 남으면 안 되는 중간 항목이다. */
function leftovers(project) {
  const control = path.join(project, '.memory', 'worktrees');
  return fs.readdirSync(control).filter(name => name === 'writer.lock' || name.startsWith('takeover-') || name.endsWith('.pending') || name.endsWith('.tmp'));
}

const journalOf = project => {
  const file = path.join(project, '.memory', 'worktrees', 'journal.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
};

/** 새 공간의 `.memory`에 놓인 파일(상대 경로 목록)이다. */
function seededFiles(space) {
  const files = [];
  (function walk(directory, prefix) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(directory, entry.name), prefix + entry.name + '/');
      else files.push(prefix + entry.name);
    }
  })(path.join(space, '.memory'), '');
  return files.sort();
}

function expectPrepared(out) {
  assert.equal(out.exit, 0, JSON.stringify(out.result));
  assert.deepEqual([out.result.status, out.result.reason], ['prepared', null], JSON.stringify(out.result));
}

function expectBlocked(out, reason) {
  assert.equal(out.exit, 1, JSON.stringify(out.result));
  assert.deepEqual([out.result.status, out.result.reason], ['blocked', reason], JSON.stringify(out.result));
}

/**
 * 강제 종료한 실행이 남긴 잠금과 이양 기록의 프로세스 번호를 어느 프로세스도 쓰지 않는 번호로 바꾼다. 끝난 프로세스의 번호를 다른 프로그램이 다시
 * 쓰면 도우미는 소유자가 살아 있다고 보고 이어받지 않는다(worktrees.mjs의 ownerState). 시험이 확인하는 것은 소유자가 끝난 뒤다.
 */
function endOwner(project) {
  const control = path.join(project, '.memory', 'worktrees');
  for (const name of fs.readdirSync(control).filter(name => name === 'writer.lock' || name.startsWith('takeover-'))) {
    const file = path.join(control, name), record = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...record, pid: 2 ** 31 - 4 }, null, 2) + '\n');
  }
}

/** 별도 프로세스에서 준비(또는 관문 쓰기)를 부르고 지정한 단계에서 강제 종료한다. */
function killedAt(project, request, kill, command = 'provision') {
  const config = path.join(fx.requests, `k${++fx.counter}.json`);
  put(config, JSON.stringify({ project, request, kill, command }));
  const result = spawnSync(process.execPath, [fx.runner, helperUrl, config], { env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.notEqual(result.status, 0, `the run should have been killed at ${kill.step}: ${result.stdout}`);
  assert.equal(result.stdout, '');
  endOwner(project);
}

// ---------------------------------------------------------------------------------------------------------------------
// AC1: 승인한 기준점과 실행 위치

test('prepares each worker at the approved path and branch from the base commit with a worker identity and its own current', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'C', 'B']);
  const before = rootState(project);
  const generation = registryOf(project).generation;
  const out = runProvision(project, batch.request);
  expectPrepared(out);
  assert.equal(out.result.generation, generation + 2);
  const stored = batchOf(project, batch.batchId);
  assert.deepEqual(stored.spaces.map(space => space.state), ['prepared', 'prepared', 'reserved']);
  assert.deepEqual(out.result.spaces.map(space => [space.role, space.state, space.reason]),
    [['worker', 'prepared', null], ['worker', 'prepared', null], ['integration', 'reserved', null]]);
  // 선행으로 이어진 A→C는 한 공간에서 순서대로, B는 따로다.
  const [first, second] = stored.spaces;
  assert.deepEqual(out.result.spaces[0].task, T.A.key);
  assert.equal(out.result.spaces[0].stage, 'implementation');
  for (const space of [first, second]) {
    assert.equal(headOf(space.path), stored.baseOid);
    assert.equal(branchOf(space.path), space.branch);
    assert.deepEqual(modeOf(space.path), { mode: 'worker', rootId: batch.rootId, workspaceId: space.workspaceId, reason: null });
    const identity = JSON.parse(fs.readFileSync(path.join(space.path, '.memory', 'worktrees', 'identity.json'), 'utf8'));
    assert.deepEqual(identity, { version: 1, rootId: batch.rootId, rootPath: project, batchId: batch.batchId, workspaceId: space.workspaceId, role: 'worker' });
  }
  // 통합 공간은 만들지 않는다.
  assert.equal(fs.existsSync(stored.spaces[2].path), false);
  assert.equal(fx.git(project, 'branch', '--list', stored.spaces[2].branch), '');
  // 루트의 기록·작업 트리·index와 브랜치는 그대로다(루트 미참여).
  assert.deepEqual(rootState(project), before);
  assert.equal(branchOf(project), 'main');
  assert.deepEqual(modeOf(project).mode, 'root');
  assert.deepEqual(leftovers(project), []);
  // 실행 세션을 시작하지 않는다(루트 세션 기록 없음, 새 공간에도 없음).
  assert.equal(fs.existsSync(path.join(project, '.memory', 'worktrees', 'session.json')), false);
  for (const space of [first, second]) assert.equal(fs.existsSync(path.join(space.path, '.memory', 'worktrees', 'session.json')), false);
  assert.equal(journalOf(project).kind, 'provision');
  assert.equal(journalOf(project).step, 'done');
});

test('the new .memory holds only the allowlisted records copied byte for byte with a matching manifest', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'C', 'D']);
  expectPrepared(runProvision(project, batch.request));
  const stored = batchOf(project, batch.batchId);
  const ac = stored.spaces.find(space => space.tasks.some(task => task.key.taskId === 'P01-T01'));
  const d = stored.spaces.find(space => space.tasks.some(task => task.key.taskId === 'P01-T04'));
  const a = folderOf(T.A.key, T.A.slug), c = folderOf(T.C.key, T.C.slug), dd = folderOf(T.D.key, T.D.slug), z = folderOf(T.Z.key, T.Z.slug);
  assert.deepEqual(seededFiles(ac.path), [
    'current.md', decisionFile, `phases/${planX}/${phaseId}/phase.md`, `${a}/review.md`, `${a}/task.md`, `${c}/review.md`, `${c}/task.md`,
    `plans/${planX}.md`, 'worktrees/identity.json', 'worktrees/seed.json',
  ].sort());
  // D는 묶음 밖 선행 Z(done)의 Task 폴더 바로 아래 md를 함께 받는다. 하위 폴더(work·evidence)와 다른 기록은 옮기지 않는다.
  assert.deepEqual(seededFiles(d.path), [
    'current.md', `phases/${planX}/${phaseId}/phase.md`, `${dd}/review.md`, `${dd}/task.md`, `${z}/review.md`, `${z}/task.md`,
    `plans/${planX}.md`, 'worktrees/identity.json', 'worktrees/seed.json',
  ].sort());
  const manifest = JSON.parse(fs.readFileSync(path.join(ac.path, '.memory', 'worktrees', 'seed.json'), 'utf8'));
  assert.deepEqual(Object.keys(manifest), ['version', 'batchId', 'workspaceId', 'baseOid', 'tasks', 'files']);
  assert.deepEqual(manifest.tasks, ac.tasks.map(task => ({ key: task.key, revision: task.revision, contractHash: task.contractHash })));
  assert.deepEqual(manifest.files.map(item => item.path), [...manifest.files.map(item => item.path)].sort());
  for (const item of manifest.files) {
    const copy = fs.readFileSync(path.join(ac.path, '.memory', ...item.path.split('/')));
    assert.deepEqual(copy, fs.readFileSync(path.join(project, '.memory', ...item.path.split('/'))));
    assert.equal(hash(copy), item.sha256);
  }
  // current는 템플릿 형식으로 첫 Task와 그 Resume Stage를 가리킨다.
  const current = fs.readFileSync(path.join(ac.path, '.memory', 'current.md'), 'utf8');
  assert.match(current, /^# Current Context\n/);
  assert.match(current, new RegExp(`## Active Task\\n\\n\\[P01-T01\\]\\(\\./${a.replaceAll('/', '\\/')}/task\\.md\\)\\n`));
  assert.match(current, /## Active Stage\n\n- implementation\n/);
  assert.match(current, /- Task Status: pending\n- Blocker: 없음\n- Commit Policy: auto\n/);
  assert.match(current, /## Last Completed Task\n\n없음\n/);
  assert.match(current, /P01-T01 → P01-T03/);
  // 링크는 그 공간의 `.memory`에서 풀린다.
  for (const [, target] of current.matchAll(/\]\((\.\/[^)]+)\)/g)) {
    assert.ok(fs.existsSync(path.join(ac.path, '.memory', ...decodeURIComponent(target).split('/'))), target);
  }
});

test('paths with spaces and Korean names are prepared and identified as written', () => {
  const project = newProject(`저장소 공백 ${++fx.counter}`);
  const batch = reserved(project, ['A', 'B']);
  expectPrepared(runProvision(project, batch.request));
  for (const space of batchOf(project, batch.batchId).spaces.slice(0, 2)) {
    assert.ok(space.path.includes('저장소 공백'));
    assert.equal(modeOf(space.path).mode, 'worker');
    assert.equal(fs.readFileSync(path.join(space.path, 'README.md'), 'utf8'), 'fixture\n');
  }
});

test('a participating root switches to its branch without touching files and its current stays the same', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B'], { root: true });
  put(path.join(project, 'notes.txt'), 'user file\n');
  const before = rootState(project);
  const head = headOf(project);
  const out = runProvision(project, batch.request);
  expectPrepared(out);
  const stored = batchOf(project, batch.batchId);
  assert.equal(stored.spaces[0].role, 'root');
  assert.deepEqual(stored.spaces.map(space => space.state), ['prepared', 'prepared', 'reserved']);
  assert.equal(branchOf(project), stored.spaces[0].branch);
  assert.equal(headOf(project), head);
  assert.deepEqual(rootState(project), before);
  assert.deepEqual(out.result.spaces[0].task, stored.spaces[0].tasks[0].key);
  assert.equal(out.result.spaces[0].stage, 'implementation');
  assert.deepEqual(modeOf(project).mode, 'root');
  // 루트의 `.memory`는 새로 만들지 않는다(current 그대로, seed 없음). 실행 세션도 시작하지 않는다.
  assert.equal(fs.existsSync(path.join(project, '.memory', 'worktrees', 'seed.json')), false);
  assert.equal(fs.existsSync(path.join(project, '.memory', 'worktrees', 'session.json')), false);
});

test('running the same request again returns the prepared spaces without writing', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B'], { root: true });
  expectPrepared(runProvision(project, batch.request));
  const registry = fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json'));
  const again = runProvision(project, batch.request);
  expectPrepared(again);
  assert.deepEqual(fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json')), registry);
  // 새 요청(다른 operationId)도 같다.
  const other = requestFile({ version: 1, operationId: id(), batchId: batch.batchId, fingerprint: batch.fingerprint });
  expectPrepared(runProvision(project, other));
  assert.deepEqual(fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json')), registry);
  assert.deepEqual(leftovers(project), []);
});

// ---------------------------------------------------------------------------------------------------------------------
// 명시 분리 요청: 루트가 다른 작업을 하는 동안 승인한 작업 공간 하나만 준비한다

const planS = '2026-01-03-chain';
/** 공통 선행 둘, 그 뒤의 작업 넷, 마지막 하나로 이어진 일곱 Task를 루트의 기록에 더하고 그 키를 순서대로 돌려준다. */
function seedChain(project) {
  const keys = [1, 2, 3, 4, 5, 6, 7].map(n => key(`P01-T0${n}`, planS));
  const after = n => n < 2 ? [] : n < 6 ? keys.slice(0, 2) : keys.slice(2, 6);
  const memory = path.join(project, '.memory');
  put(path.join(memory, 'plans', `${planS}.md`), `# Plan\n\n- Plan ID: ${planS}\n`);
  put(path.join(memory, 'phases', planS, phaseId, 'phase.md'), '# Phase: P01 core\n');
  for (const [n, k] of keys.entries()) {
    put(path.join(memory, ...folderOf(k, 'chain').split('/'), 'task.md'),
      taskDoc({ key: k, after: after(n).map(other => `../T${other.taskId.slice(-2)}-chain/task.md`) }));
  }
  return keys;
}

test('one separated stream is prepared while a busy root keeps its branch, HEAD, index, files, records and current', () => {
  const project = newProject();
  const keys = seedChain(project);
  // 루트는 자기 브랜치에서 배정 밖 Task(Y)를 진행 중이고, 새 커밋과 staged·unstaged·새 파일이 있다.
  fx.git(project, 'checkout', '-q', '-b', 'work/root');
  put(path.join(project, 'root-only.txt'), 'committed at the root\n');
  fx.git(project, 'add', 'root-only.txt');
  fx.git(project, 'commit', '-q', '-m', 'root work');
  put(path.join(project, 'README.md'), 'staged by the user\n');
  fx.git(project, 'add', 'README.md');
  put(path.join(project, 'README.md'), 'edited again\n');
  put(path.join(project, 'notes.txt'), 'new file\n');
  put(path.join(taskFolder(project, 'Y'), 'task.md'), taskDoc({ ...T.Y, status: 'in_progress' }));
  put(path.join(project, '.memory', 'current.md'), `# Current Context\n\n## Active Task\n\n[Y](./${folderOf(T.Y.key, T.Y.slug)}/task.md)\n`);
  const base = fx.git(project, 'rev-parse', 'main').trim();
  const before = rootState(project), head = headOf(project);
  const kept = () => {
    assert.deepEqual(rootState(project), before);
    assert.deepEqual([headOf(project), branchOf(project), fx.git(project, 'rev-parse', 'main').trim()], [head, 'work/root', base]);
    assert.equal(fs.readFileSync(path.join(project, 'README.md'), 'utf8'), 'edited again\n');
    assert.deepEqual(modeOf(project).mode, 'root');
  };

  const tasks = keys.map(k => ({ key: k, writes: [`chain/${k.taskId}.js`], reads: [], contracts: [], integrationRequired: true }));
  const batch = reserved(project, [], { tasks, placement: 'separate' });
  kept();
  assert.equal(fs.existsSync(spacesFolder(project)), false);
  const out = runProvision(project, batch.request);
  expectPrepared(out);
  kept();
  const [space, integration] = batchOf(project, batch.batchId).spaces;
  assert.deepEqual(out.result.spaces.map(item => [item.role, item.state, item.reason]), [['worker', 'prepared', null], ['integration', 'reserved', null]]);
  assert.deepEqual([out.result.spaces[0].task, space.tasks.map(task => task.key)], [keys[0], keys]);
  // 새 공간은 기준 커밋에서 시작한다. 루트의 커밋·미커밋 변경과 배정 밖 기록은 들어가지 않는다.
  assert.deepEqual([headOf(space.path), branchOf(space.path)], [base, space.branch]);
  assert.equal(fs.readFileSync(path.join(space.path, 'README.md'), 'utf8'), 'fixture\n');
  assert.deepEqual(fs.readdirSync(space.path).sort(), ['.git', '.gitignore', '.memory', 'README.md']);
  assert.equal(fx.git(space.path, 'status', '--porcelain=v1'), '');
  assert.deepEqual(seededFiles(space.path), ['current.md', `phases/${planS}/${phaseId}/phase.md`, ...keys.map(k => `${folderOf(k, 'chain')}/task.md`),
    `plans/${planS}.md`, 'worktrees/identity.json', 'worktrees/seed.json'].sort());
  // 새 공간의 current는 자기 첫 Task를 가리킨다.
  const current = fs.readFileSync(path.join(space.path, '.memory', 'current.md'), 'utf8');
  assert(current.includes(`## Active Task\n\n[P01-T01](./${folderOf(keys[0], 'chain')}/task.md)\n`), current);
  assert.equal(fs.existsSync(integration.path), false);
  assert.equal(fx.git(project, 'branch', '--list', integration.branch), '');

  // 같은 준비나 같은 배정을 다시 요청하거나 같은 대상을 다시 골라도 이미 준비한 공간을 알릴 뿐 쓰지 않는다.
  const registry = fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json'));
  const again = runProvision(project, batch.request);
  expectPrepared(again);
  assert.deepEqual(again.result.spaces, out.result.spaces);
  const same = runAssign(project, { ...batch.approved, operationId: id() });
  assert.deepEqual([same.result.status, same.result.spaces.map(item => [item.workspaceId, item.path])],
    ['reserved', [space, integration].map(item => [item.workspaceId, item.path])]);
  const { placement, ...automatic } = batch.approved.proposal;
  expectBlocked(runAssign(project, { ...batch.approved, proposal: automatic }), 'batch-conflict');
  const repeat = propose(['propose', project, requestFile({ version: 1, batchId: id(), base: 'main', generated: [], tasks, placement: 'separate' })]);
  assert.deepEqual([repeat.result.status, repeat.result.reason], ['none', 'no-candidates']);
  const [workspaceId] = repeat.result.held[0].evidence.find(item => item.code === 'already-assigned').values;
  const found = registryOf(project).batches.flatMap(item => item.spaces).find(item => item.workspaceId === workspaceId);
  assert.deepEqual([found.path, found.branch, found.state], [space.path, space.branch, 'prepared']);
  assert.deepEqual(fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json')), registry);
  kept();
});

// ---------------------------------------------------------------------------------------------------------------------
// AC2: 사용자 변경과 관계없는 정보 보호

test('a root with user changes is held while its workers are prepared, and nothing at the root changes', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B'], { root: true });
  put(path.join(project, 'README.md'), 'edited by the user\n');
  fx.git(project, 'add', 'README.md');
  put(path.join(project, 'README.md'), 'edited again\n');
  const before = rootState(project);
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(out.result.spaces.map(space => [space.role, space.state, space.reason]),
    [['root', 'reserved', 'root-dirty'], ['worker', 'prepared', null], ['integration', 'reserved', null]]);
  assert.deepEqual(rootState(project), before);
  assert.equal(branchOf(project), 'main');
  assert.equal(fs.readFileSync(path.join(project, 'README.md'), 'utf8'), 'edited again\n');
});

test('a root is held for an unresolved intent, a session, an unassigned task in progress, or a moved HEAD', () => {
  const cases = [
    ['intent-unresolved', project => put(path.join(taskFolder(project, 'Y'), 'work', 'commit-intent.json'), '{}\n')],
    // 진행 기록 폴더 안의 링크는 확인할 수 없어 남은 의도로 본다.
    ['intent-unresolved', project => {
      const target = path.join(fx.base, `elsewhere${++fx.counter}`);
      fs.mkdirSync(target);
      fs.symlinkSync(target, path.join(project, '.memory', 'phases', planY, phaseId, 'T50-linked'), process.platform === 'win32' ? 'junction' : 'dir');
    }],
    // 읽을 수 없는 세션 기록은 있는 것으로 본다.
    ['session-active', project => put(path.join(project, '.memory', 'worktrees', 'session.json'), '{}\n')],
    // 관문으로 시작한 정상 세션 기록이다.
    ['session-active', (project, batch) => {
      const start = { version: 1, operationId: id(), workspaceId: batch.rootId, kind: 'session-start', generation: registryOf(project).generation,
        session: id(), replaces: null, task: T.Y.key, files: [], folders: [], history: null };
      const started = write(['write', project, requestFile(start)]).result;
      assert.equal(started.status, 'applied', JSON.stringify(started));
    }],
    ['active-task', project => {
      put(path.join(taskFolder(project, 'Y'), 'task.md'), taskDoc({ ...T.Y, status: 'in_progress' }));
      put(path.join(project, '.memory', 'current.md'),
        `# Current Context\n\n## Active Task\n\n[Y](./${folderOf(T.Y.key, T.Y.slug)}/task.md)\n`);
    }],
    ['root-moved', project => {
      put(path.join(project, 'later.txt'), 'later\n');
      fx.git(project, 'add', 'later.txt');
      fx.git(project, 'commit', '-q', '-m', 'later');
    }],
    ['space-conflict', project => fx.git(project, 'branch', registryOf(project).batches[0].spaces[0].branch)],
    // 승인 브랜치 아래 이름의 브랜치가 있으면 만들 수 없다(`/` 겹침).
    ['space-conflict', project => fx.git(project, 'branch', `${registryOf(project).batches[0].spaces[0].branch}/x`)],
  ];
  for (const [reason, change] of cases) {
    const project = newProject();
    const batch = reserved(project, ['A', 'B'], { root: true });
    change(project, batch);
    const out = runProvision(project, batch.request);
    expectBlocked(out, 'space-blocked');
    assert.deepEqual(out.result.spaces[0].reason, reason, reason);
    assert.equal(out.result.spaces[0].state, 'reserved');
    assert.equal(out.result.spaces[1].state, 'prepared', reason);
    assert.equal(branchOf(project), 'main', reason);
  }
});

test('the root keeps its active task when that task belongs to the root space', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B'], { root: true });
  const rootTask = batchOf(project, batch.batchId).spaces[0].tasks[0].key;
  const name = Object.keys(T).find(item => T[item].key.taskId === rootTask.taskId && T[item].key.planId === rootTask.planId);
  put(path.join(taskFolder(project, name), 'task.md'), taskDoc({ ...T[name], status: 'in_progress' }));
  put(path.join(project, '.memory', 'current.md'), `# Current Context\n\n## Active Task\n\n[T](./${folderOf(T[name].key, T[name].slug)}/task.md)\n`);
  const before = fs.readFileSync(path.join(project, '.memory', 'current.md'));
  expectPrepared(runProvision(project, batch.request));
  assert.deepEqual(fs.readFileSync(path.join(project, '.memory', 'current.md')), before);
});

test('an existing folder or branch at the approved place is not reused, overwritten or removed', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  const [first, second] = batchOf(project, batch.batchId).spaces;
  put(path.join(first.path, 'mine.txt'), 'user data\n');
  fx.git(project, 'branch', second.branch);
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(out.result.spaces.map(space => [space.state, space.reason]),
    [['reserved', 'space-conflict'], ['reserved', 'space-conflict'], ['reserved', null]]);
  assert.deepEqual(out.result.changes.map(item => item.code), ['path-occupied', 'branch-exists']);
  assert.equal(fs.readFileSync(path.join(first.path, 'mine.txt'), 'utf8'), 'user data\n');
  assert.deepEqual(fs.readdirSync(first.path), ['mine.txt']);
  assert.equal(fs.existsSync(second.path), false);
  // 상태를 바꾸지 않았으므로 registry도 그대로다.
  assert.deepEqual(batchOf(project, batch.batchId).spaces.map(space => space.state), ['reserved', 'reserved', 'reserved']);
});

test('the request must match the approved assignment, and a changed or moved base stops before anything is created', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  const registryFile = path.join(project, '.memory', 'worktrees', 'registry.json');
  const registry = fs.readFileSync(registryFile);
  const noSpaces = () => assert.equal(fs.existsSync(path.join(spacesFolder(project), batch.batchId)), false);
  expectBlocked(runProvision(project, requestFile({ version: 1, operationId: id(), batchId: batch.batchId, fingerprint: '0'.repeat(64) })),
    'approval-mismatch');
  expectBlocked(runProvision(project, requestFile({ version: 1, operationId: id(), batchId: id(), fingerprint: batch.fingerprint })),
    'batch-not-found');
  const invalid = runProvision(project, requestFile({ version: 1, operationId: 'x', batchId: batch.batchId, fingerprint: batch.fingerprint }));
  assert.deepEqual([invalid.exit, invalid.result.status, invalid.result.reason], [1, 'invalid', 'request']);
  // 기록한 배정이 바뀌면(관문 밖 수정) 지문이 맞지 않는다.
  const tampered = JSON.parse(registry);
  tampered.batches[0].spaces[0].branch = 'prj/elsewhere';
  fs.writeFileSync(registryFile, JSON.stringify(tampered, null, 2) + '\n');
  expectBlocked(runProvision(project, batch.request), 'assignment-changed');
  fs.writeFileSync(registryFile, registry);
  // 기준 브랜치가 baseOid를 포함하지 않으면 멈춘다.
  const base = headOf(project);
  fx.git(project, 'checkout', '-q', '--orphan', 'fresh');
  fx.git(project, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
  fx.git(project, 'branch', '-f', 'main', 'fresh');
  fx.git(project, 'checkout', '-q', 'main');
  expectBlocked(runProvision(project, batch.request), 'base-changed');
  assert.deepEqual(fs.readFileSync(registryFile), registry);
  noSpaces();
  // 기준 브랜치가 앞으로만 나아갔으면 진행하고, 작업 브랜치는 그래도 baseOid에서 만든다.
  fx.git(project, 'reset', '-q', '--hard', base);
  put(path.join(project, 'next.txt'), 'next\n');
  fx.git(project, 'add', 'next.txt');
  fx.git(project, 'commit', '-q', '-m', 'next');
  expectPrepared(runProvision(project, batch.request));
  for (const space of batchOf(project, batch.batchId).spaces.slice(0, 2)) assert.equal(headOf(space.path), base);
  assert.deepEqual(leftovers(project), []);
});

test('only a root runs the preparation', () => {
  const single = newProject();
  const none = runProvision(single, requestFile({ version: 1, operationId: id(), batchId: id(), fingerprint: '0'.repeat(64) }));
  expectBlocked(none, 'not-managed');
  assert.equal(fs.existsSync(path.join(single, '.memory', 'worktrees')), false);
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  expectPrepared(runProvision(project, batch.request));
  const worker = batchOf(project, batch.batchId).spaces[0].path;
  expectBlocked(runProvision(worker, batch.request), 'not-root');
});

test('a new worktree whose checkout does not ignore the records is left without .memory until the ignore is fixed', () => {
  const project = newProject(undefined, { commitIgnore: false });
  const batch = reserved(project, ['A', 'B']);
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(out.result.spaces.slice(0, 2).map(space => [space.state, space.reason]),
    [['preparing', 'control-not-ignored'], ['preparing', 'control-not-ignored']]);
  const [first] = batchOf(project, batch.batchId).spaces;
  assert.equal(fs.existsSync(path.join(first.path, '.memory')), false);
  // 공통 저장소의 info/exclude로 고치면 같은 요청이 이어서 준비한다.
  put(path.join(project, '.git', 'info', 'exclude'), '/.memory/\n');
  expectPrepared(runProvision(project, batch.request));
  assert.equal(modeOf(first.path).mode, 'worker');
});

test('a gate write or another preparation during the preparation waits for the lock', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  let seen = null;
  let second = null;
  const out = runProvision(project, batch.request, { onStep(name) {
    if (name !== 'worktree-added' || seen) return;
    const source = path.join(fx.requests, `s${++fx.counter}.md`);
    put(source, '# Project\n\nchanged\n');
    const before = hash(fs.readFileSync(path.join(project, '.memory', 'project.md')));
    const request = { version: 1, operationId: id(), workspaceId: batch.rootId, kind: 'plan', generation: registryOf(project).generation,
      session: null, replaces: null, task: null, files: [{ path: 'project.md', before, after: hash(fs.readFileSync(source)), source }],
      folders: [], history: null };
    seen = write(['write', project, requestFile(request)]).result;
    second = runProvision(project, requestFile({ version: 1, operationId: id(), batchId: batch.batchId, fingerprint: batch.fingerprint })).result;
  } });
  expectPrepared(out);
  assert.deepEqual([seen.status, seen.reason], ['busy', 'held']);
  assert.deepEqual([second.status, second.reason], ['busy', 'held']);
});

// ---------------------------------------------------------------------------------------------------------------------
// AC3: 중단 뒤 같은 공간을 이어서 준비

test('a run killed at any step is finished by running the same request again', () => {
  const steps = [
    { step: 'journal-preparing' },
    { step: 'pending' },
    { step: 'journal-prepared' },
    { step: 'journal-done' },
    { step: 'worktree-added' },
    { step: 'seed-written' },
    { step: 'seed-placed' },
    { step: 'root-switched' },
    { step: 'journal-prepared', nth: 2 },
  ];
  for (const kill of steps) {
    const project = newProject();
    const batch = reserved(project, ['A', 'B'], { root: true });
    const before = rootState(project);
    killedAt(project, batch.request, kill);
    if (kill.step === 'seed-written') {
      // 남은 임시 폴더는 Git이 무시한다(추적되지 않은 파일로 보이지 않는다).
      const worker = batchOf(project, batch.batchId).spaces[1];
      assert.equal(fs.readdirSync(worker.path).filter(name => name.startsWith('.memory.')).length, 1);
      assert.equal(fx.git(worker.path, 'status', '--porcelain=v1', '--untracked-files=all'), '');
    }
    const out = runProvision(project, batch.request);
    expectPrepared(out);
    const stored = batchOf(project, batch.batchId);
    assert.deepEqual(stored.spaces.map(space => space.state), ['prepared', 'prepared', 'reserved'], JSON.stringify(kill));
    assert.equal(fs.existsSync(path.join(stored.spaces[1].path, '.memory', '.gitignore')), false, JSON.stringify(kill));
    assert.equal(fx.git(stored.spaces[1].path, 'status', '--porcelain=v1', '--untracked-files=all'), '', JSON.stringify(kill));
    assert.equal(branchOf(project), stored.spaces[0].branch);
    assert.equal(modeOf(stored.spaces[1].path).mode, 'worker', JSON.stringify(kill));
    assert.deepEqual(fs.readdirSync(stored.spaces[1].path).filter(name => name.startsWith('.memory.')), [], JSON.stringify(kill));
    assert.deepEqual(rootState(project).files, before.files, JSON.stringify(kill));
    assert.deepEqual(leftovers(project), [], JSON.stringify(kill));
  }
});

test('an interrupted space left with only its branch is attached, and one that no longer matches is held', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  // 첫 registry 쓰기만 마치고 멈춘 상태에서 브랜치만 남긴다(워크트리를 만들기 직전과 같다).
  killedAt(project, batch.request, { step: 'journal-done' });
  const [first, second] = batchOf(project, batch.batchId).spaces;
  assert.deepEqual([first.state, second.state], ['preparing', 'preparing']);
  fx.git(project, 'branch', first.branch, batchOf(project, batch.batchId).baseOid);
  // 다른 공간은 경로가 이미 있지만 Git 작업 목록에 없는 폴더다.
  put(path.join(second.path, 'other.txt'), 'not ours\n');
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(out.result.spaces.slice(0, 2).map(space => [space.state, space.reason]), [['prepared', null], ['preparing', 'space-changed']]);
  assert.equal(modeOf(first.path).mode, 'worker');
  assert.deepEqual(fs.readdirSync(second.path), ['other.txt']);
});

test('a leftover branch that moved from the base commit or is checked out elsewhere is held', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  killedAt(project, batch.request, { step: 'journal-done' });
  const [first, second] = batchOf(project, batch.batchId).spaces;
  fx.git(project, 'branch', first.branch, 'main');
  fx.git(project, 'commit', '-q', '--allow-empty', '-m', 'root moves on');
  fx.git(project, 'branch', '-f', first.branch, 'main');
  const elsewhere = path.join(fx.base, `elsewhere${++fx.counter}`);
  fx.git(project, 'worktree', 'add', '-q', '-b', second.branch, elsewhere, batchOf(project, batch.batchId).baseOid);
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(out.result.spaces.slice(0, 2).map(space => [space.state, space.reason]),
    [['preparing', 'space-changed'], ['preparing', 'space-changed']]);
  assert.equal(fs.existsSync(first.path), false);
  assert.equal(fs.existsSync(second.path), false);
});

test('a path still registered in the Git worktree list is occupied even when its folder is gone', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  const [first] = batchOf(project, batch.batchId).spaces;
  fx.git(project, 'worktree', 'add', '-q', '-b', 'someone-else', first.path);
  fs.rmSync(first.path, { recursive: true, force: true });
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual([out.result.spaces[0].state, out.result.spaces[0].reason], ['reserved', 'space-conflict']);
  assert.deepEqual(out.result.changes.map(item => [item.code, item.paths]), [['path-occupied', [first.path]]]);
  assert.equal(out.result.spaces[1].state, 'prepared');
});

test('an interrupted worktree with user changes is held, and an undefined state is not touched', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  killedAt(project, batch.request, { step: 'worktree-added', nth: 1 });
  const [first] = batchOf(project, batch.batchId).spaces;
  put(path.join(first.path, 'README.md'), 'changed in the worktree\n');
  // 지문에 들지 않는 state만 바꾼다(관문 밖 수정).
  const registryFile = path.join(project, '.memory', 'worktrees', 'registry.json');
  const value = registryOf(project);
  value.batches[0].spaces[1].state = 'bogus';
  fs.writeFileSync(registryFile, JSON.stringify(value, null, 2) + '\n');
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(out.result.spaces.slice(0, 2).map(space => [space.state, space.reason]), [['preparing', 'space-changed'], [null, 'state-unknown']]);
  assert.equal(fs.readFileSync(path.join(first.path, 'README.md'), 'utf8'), 'changed in the worktree\n');
  assert.equal(fs.existsSync(path.join(first.path, '.memory')), false);
  assert.equal(fs.existsSync(batchOf(project, batch.batchId).spaces[1].path), false);
});

test('a worktree whose .memory belongs to another space is held, not overwritten', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  killedAt(project, batch.request, { step: 'worktree-added', nth: 1 });
  const [first] = batchOf(project, batch.batchId).spaces;
  put(path.join(first.path, '.memory', 'mine.md'), 'user record\n');
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual([out.result.spaces[0].state, out.result.spaces[0].reason], ['preparing', 'space-changed']);
  assert.deepEqual(fs.readdirSync(path.join(first.path, '.memory')), ['mine.md']);
});

// ---------------------------------------------------------------------------------------------------------------------
// AC4: current 템플릿과 대기 표시

test('a first task waiting on an outside predecessor gets no active task, and a task without a known stage gets none', () => {
  const project = newProject();
  const batch = reserved(project, ['D', 'B']);
  put(path.join(taskFolder(project, 'Z'), 'task.md'), taskDoc({ ...T.Z, status: 'in_progress' }));
  put(path.join(taskFolder(project, 'B'), 'task.md'), taskDoc({ ...T.B, stage: '없음', policy: 'none (사용자 지시)' }));
  const out = runProvision(project, batch.request);
  expectPrepared(out);
  const spaces = batchOf(project, batch.batchId).spaces;
  const d = spaces.find(space => space.tasks[0].key.taskId === 'P01-T04');
  const b = spaces.find(space => space.tasks[0].key.taskId === 'P01-T02');
  const currentD = fs.readFileSync(path.join(d.path, '.memory', 'current.md'), 'utf8');
  assert.match(currentD, /## Active Task\n\n없음\n/);
  assert.match(currentD, /## Active Stage\n\n- 없음\n/);
  assert.match(currentD, /선행 Task가 루트에서 done이 되기를 기다린다: P01-T09/);
  const currentB = fs.readFileSync(path.join(b.path, '.memory', 'current.md'), 'utf8');
  assert.match(currentB, /## Active Stage\n\n- 없음\n/);
  assert.match(currentB, /- Commit Policy: none\n/);
  assert.match(currentB, /Workflow에서 첫 적용 단계를 확인해 실행한다/);
  const rows = Object.fromEntries(out.result.spaces.filter(space => space.task).map(space => [space.task.taskId, space.stage]));
  assert.deepEqual(rows, { 'P01-T04': null, 'P01-T02': null });
});

test('a record that cannot be copied holds only that space before anything is created for it', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  fs.rmSync(path.join(project, '.memory', 'plans', `${planX}.md`));
  put(path.join(project, '.memory', 'plans', 'copy.md'), `# Plan\n\n- Plan ID: ${planY}\n`);
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  const rows = out.result.spaces.slice(0, 2).map(space => [space.task?.planId ?? null, space.state, space.reason]);
  // 두 공간 모두 Plan X의 Task라 Plan 파일을 찾지 못한다(Y는 Plan 파일이 둘).
  assert.deepEqual(rows, [[null, 'reserved', 'seed-unreadable'], [null, 'reserved', 'seed-unreadable']]);
  assert.equal(fs.existsSync(path.join(spacesFolder(project), batch.batchId)), false);
});

test('a checkout that takes longer than the read time limit still prepares the space', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  // 새 워크트리의 checkout에서 도는 훅이 Git 읽기 명령의 시간 제한(30초)보다 오래 걸린다.
  const hook = path.join(project, '.git', 'hooks', 'post-checkout');
  put(hook, '#!/bin/sh\nsleep 31\n');
  fs.chmodSync(hook, 0o755);
  const started = performance.now();
  const out = runProvision(project, batch.request);
  expectPrepared(out);
  assert.ok(performance.now() - started >= 30000, 'the hook should have run during the checkout');
  for (const space of batchOf(project, batch.batchId).spaces.slice(0, 2)) assert.equal(modeOf(space.path).mode, 'worker');
});

test('a branch name another worktree holds without commits is not created, for a worker or the root', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B'], { root: true });
  const [root, worker] = batchOf(project, batch.batchId).spaces;
  const others = [root.branch, worker.branch].map(branch => {
    const other = path.join(fx.base, `orphan${++fx.counter}`);
    fx.git(project, 'worktree', 'add', '-q', '--detach', other);
    fx.git(other, 'checkout', '-q', '--orphan', branch);
    return other;
  });
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(out.result.spaces.slice(0, 2).map(space => [space.role, space.state, space.reason]),
    [['root', 'reserved', 'space-conflict'], ['worker', 'reserved', 'space-conflict']]);
  // 다른 작업 트리는 여전히 커밋 없는 브랜치에 있다(그 이름의 브랜치를 만들지 않았다).
  for (const other of others) {
    const head = spawnSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: other, env: fx.env, encoding: 'utf8', windowsHide: true });
    assert.notEqual(head.status, 0, other);
  }
  assert.equal(fx.git(project, 'branch', '--list', root.branch, worker.branch), '');
  assert.equal(branchOf(project), 'main');
  assert.equal(fs.existsSync(worker.path), false);
});

test('a base commit that tracks .memory is held as tracked-memory without writing records', () => {
  const project = newProject();
  put(path.join(project, '.memory', 'tracked.txt'), 'tracked\n');
  fx.git(project, 'add', '-f', '.memory/tracked.txt');
  fx.git(project, 'commit', '-q', '-m', 'track memory');
  // 루트 index에서는 추적을 뺐지만(배정의 추적 확인은 index를 본다) 기준 커밋에는 남아 있다.
  fx.git(project, 'rm', '--cached', '-q', '.memory/tracked.txt');
  const batch = reserved(project, ['A', 'B']);
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(out.result.spaces.slice(0, 2).map(space => [space.state, space.reason]),
    [['preparing', 'tracked-memory'], ['preparing', 'tracked-memory']]);
  for (const space of batchOf(project, batch.batchId).spaces.slice(0, 2)) {
    assert.deepEqual(fs.readdirSync(path.join(space.path, '.memory')), ['tracked.txt']);
    assert.deepEqual(fs.readdirSync(space.path).filter(name => name.startsWith('.memory.')), []);
  }
});

test('a path that appears before its worktree is added is kept and the space is held', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  const [first] = batchOf(project, batch.batchId).spaces;
  let placed = false;
  const out = runProvision(project, batch.request, { onStep(name) {
    if (name !== 'journal-done' || placed) return;
    placed = true;
    put(path.join(first.path, 'user.txt'), 'user\n');
  } });
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(out.result.spaces.slice(0, 2).map(space => [space.state, space.reason]), [['preparing', 'create-failed'], ['prepared', null]]);
  assert.deepEqual(fs.readdirSync(first.path), ['user.txt']);
  const again = runProvision(project, batch.request);
  expectBlocked(again, 'space-blocked');
  assert.deepEqual([again.result.spaces[0].state, again.result.spaces[0].reason], ['preparing', 'space-changed']);
  assert.deepEqual(fs.readdirSync(first.path), ['user.txt']);
  assert.equal(fs.readFileSync(path.join(first.path, 'user.txt'), 'utf8'), 'user\n');
});

test('a worktree that changes right after it is added is held as create-failed, and one whose branch moved before its records is held', () => {
  // 만든 직후 작업 트리가 승인 브랜치를 떠났다(생성 뒤 대조).
  {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    const [first] = batchOf(project, batch.batchId).spaces;
    const out = runProvision(project, batch.request, { onStep(name, detail) {
      if (name === 'worktree-added' && detail?.workspaceId === first.workspaceId) fx.git(first.path, 'checkout', '-q', '--detach');
    } });
    expectBlocked(out, 'space-blocked');
    assert.deepEqual(out.result.spaces.slice(0, 2).map(space => [space.state, space.reason]), [['preparing', 'create-failed'], ['prepared', null]]);
    assert.equal(fs.existsSync(path.join(first.path, '.memory')), false);
    assert.deepEqual(fs.readdirSync(first.path).filter(name => name.startsWith('.memory')), []);
  }
  // 중단 뒤 그 워크트리에서 커밋해 승인 브랜치가 baseOid를 떠났다.
  {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    killedAt(project, batch.request, { step: 'worktree-added' });
    const [moved] = batchOf(project, batch.batchId).spaces;
    put(path.join(moved.path, 'src', 'a.js'), 'work\n');
    fx.git(moved.path, 'add', 'src/a.js');
    fx.git(moved.path, 'commit', '-q', '-m', 'work');
    const head = headOf(moved.path);
    const out = runProvision(project, batch.request);
    expectBlocked(out, 'space-blocked');
    assert.deepEqual(out.result.spaces.slice(0, 2).map(space => [space.state, space.reason]), [['preparing', 'space-changed'], ['prepared', null]]);
    assert.equal(headOf(moved.path), head);
    assert.equal(fs.existsSync(path.join(moved.path, '.memory')), false);
  }
});

test('another request waits on an interrupted preparation, a stray journal stops it, and the first request finishes', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  killedAt(project, batch.request, { step: 'journal-prepared' });
  const other = requestFile({ version: 1, operationId: id(), batchId: batch.batchId, fingerprint: batch.fingerprint });
  const waiting = runProvision(project, other);
  assert.equal(waiting.result.status, 'busy', JSON.stringify(waiting.result));
  // 잠금 없이 다른 요청의 끝나지 않은 journal만 남은 경우다. 아무것도 쓰지 않고 멈춘다.
  fs.rmSync(path.join(project, '.memory', 'worktrees', 'writer.lock'));
  const before = registryOf(project);
  const conflict = runProvision(project, other);
  expectBlocked(conflict, 'journal-conflict');
  assert.deepEqual(registryOf(project), before);
  assert.equal(journalOf(project).step, 'prepared');
  for (const space of batchOf(project, batch.batchId).spaces) assert.equal(fs.existsSync(space.path), false);
  expectPrepared(runProvision(project, batch.request));
});

for (const step of ['journal-prepared', 'journal-preparing']) test('an operationId left by an interrupted gate write is refused as request-mismatch and its lock stays: ' + step, () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  const operationId = id();
  const source = path.join(fx.requests, `s${++fx.counter}.md`);
  put(source, '# Project\n\nchanged\n');
  const gate = requestFile({ version: 1, operationId, workspaceId: batch.rootId, kind: 'plan', generation: registryOf(project).generation, session: null,
    replaces: null, task: null, files: [{ path: 'project.md', before: hash(fs.readFileSync(path.join(project, '.memory', 'project.md'))),
      after: hash(fs.readFileSync(source)), source }], folders: [], history: null });
  killedAt(project, gate, { step }, 'write');
  const out = runProvision(project, requestFile({ version: 1, operationId, batchId: batch.batchId, fingerprint: batch.fingerprint }));
  expectBlocked(out, 'request-mismatch');
  for (const space of batchOf(project, batch.batchId).spaces) {
    assert.equal(space.state, 'reserved');
    assert.equal(fs.existsSync(space.path), false);
  }
  assert.ok(fs.existsSync(path.join(project, '.memory', 'worktrees', 'writer.lock')));
  assert.equal(journalOf(project).kind, 'plan');
  const applied = write(['write', project, gate]);
  assert.equal(applied.result.status, 'applied', JSON.stringify(applied.result));
  assert.equal(fs.existsSync(path.join(project, '.memory', 'worktrees', 'writer.lock')), false);
});

test('the commit policy is auto without a line, and a repeated or unknown policy holds only that space', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B', 'D']);
  put(path.join(taskFolder(project, 'A'), 'task.md'), taskDoc({ ...T.A, policy: null }));
  put(path.join(taskFolder(project, 'B'), 'task.md'), taskDoc({ ...T.B, policy: 'none' }).replace('- Commit Policy: none\n', '- Commit Policy: none\n- Commit Policy: none\n'));
  put(path.join(taskFolder(project, 'D'), 'task.md'), taskDoc({ ...T.D, policy: 'sometimes' }));
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  const spaces = batchOf(project, batch.batchId).spaces;
  const rows = Object.fromEntries(out.result.spaces.slice(0, 3).map((space, index) => [spaces[index].tasks[0].key.taskId, [space.state, space.reason]]));
  assert.deepEqual(rows, { 'P01-T01': ['prepared', null], 'P01-T02': ['reserved', 'seed-unreadable'], 'P01-T04': ['reserved', 'seed-unreadable'] });
  const a = spaces.find(space => space.tasks[0].key.taskId === 'P01-T01');
  assert.match(fs.readFileSync(path.join(a.path, '.memory', 'current.md'), 'utf8'), /- Commit Policy: auto\n/);
  for (const space of spaces.filter(item => item !== a && item.role === 'worker')) assert.equal(fs.existsSync(space.path), false);
});

test('worker seed copies each required decision once, including nested Source, and skips whole-document sources', () => {
  const project = newProject();
  const id = '2026-01-01-demo', extra = '2026-01-02-extra';
  const ref = (name, num, title) => `[${name} ${num}](../../../../decisions/${name}.md#${encodeURIComponent(title)})`;
  const source = '- Source:\n  - ' + ref(extra, 'D01', 'd01-선택') + '\n  - [자료](../../../../decisions/unrelated.md)';
  const file = path.join(taskFolder(project, 'A'), 'task.md');
  const text = taskDoc(T.A).replace(/^- Source: .*$/m, source)
    .replace(/^- \[D01\].*$/m, '- ' + ref(id, 'D01', 'd01-선택') + ' · ' + ref(id, 'D02', 'd02-다른-선택'));
  assert(text.includes(source) && text.includes(id + ' D02'));
  put(file, text);
  const more = 'decisions/' + extra + '.md';
  const doc = '# Decisions\n\n- Decision ID: ' + extra + '\n\n## D01. 선택\n\n- 계약.\n\n## D02. 무관\n\n- 사본에는 포함된다.\n';
  put(path.join(project, '.memory', more), doc);
  const batch = reserved(project, ['A', 'B']);
  expectPrepared(runProvision(project, batch.request));
  const a = batchOf(project, batch.batchId).spaces.find(space => space.tasks[0].key.taskId === 'P01-T01');
  assert.deepEqual(seededFiles(a.path).filter(name => name.startsWith('decisions/')), [decisionFile, more]);
  assert.equal(fs.readFileSync(path.join(a.path, '.memory', more), 'utf8'), doc);
});

test('a missing decision heading after reservation holds only its worker before copying', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  const file = path.join(project, '.memory', decisionFile);
  const original = fs.readFileSync(file, 'utf8');
  put(file, original.replace('## D01. 선택', '## D01. 다른 제목'));
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  const spaces = batchOf(project, batch.batchId).spaces;
  const index = spaces.findIndex(space => space.tasks[0]?.key.taskId === 'P01-T01');
  assert.deepEqual([out.result.spaces[index].state, out.result.spaces[index].reason], ['reserved', 'seed-unreadable']);
  assert.equal(fs.existsSync(spaces[index].path), false);
  assert.equal(out.result.spaces[1 - index].state, 'prepared');
  put(file, original);
  const workerTask = path.join(taskFolder(project, 'A'), 'task.md');
  const valid = fs.readFileSync(workerTask, 'utf8');
  const link = '[D01](../../../../decisions/2026-01-01-demo.md#d01-선택)';
  for (const bad of [link.replace('D01', '2026-01-01-demo\nD01'), '[열림](앞 ' + link,
    '[D01](D:/repo/.memory/' + decisionFile + '#d01-선택)', '[D01](' + pathToFileURL(file).href + '#d01-선택)',
    '[필수](근거 ' + link + ')', link.replace('](', '](\n'), '[2026-01-01-demo](../../../../' + decisionFile + ')의 D01',
    link + '~02를', '[필수](' + link + ')', '[D01](/.memory/' + decisionFile + '#d01-선택)']) {
    const next = valid.replace(link, bad);
    assert.notEqual(next, valid);
    put(workerTask, next);
    const held = runProvision(project, batch.request);
    expectBlocked(held, 'space-blocked');
    assert.equal(held.result.spaces[index].reason, 'seed-unreadable');
    assert.equal(fs.existsSync(spaces[index].path), false);
  }
  put(workerTask, valid);
  expectPrepared(runProvision(project, batch.request));
});

test('links in the decision summary that leave the decisions folder are not copied', () => {
  const project = newProject();
  // 결정 폴더 밖의 문서, 인코딩한 상위 이동으로 결정 폴더를 벗어나는 문서, `.memory` 밖의 문서다.
  const links = ['- [메모](../../../../wiki/note.md#note) — 참고.', '- [인코딩](../../../../decisions/%2e%2e/wiki/note.md#note) — 참고.',
    '- [밖](../../../../../README.md#fixture) — 참고.'];
  put(path.join(taskFolder(project, 'A'), 'task.md'), taskDoc(T.A).replace('## Decision Summary\n\n', `## Decision Summary\n\n${links.join('\n')}\n`));
  const batch = reserved(project, ['A', 'B']);
  expectPrepared(runProvision(project, batch.request));
  const a = batchOf(project, batch.batchId).spaces.find(space => space.tasks[0].key.taskId === 'P01-T01');
  const files = seededFiles(a.path);
  assert.ok(files.includes(decisionFile));
  for (const name of ['wiki/note.md', 'secrets.env', 'README.md']) assert.equal(files.includes(name), false, name);
  assert.equal(files.some(name => !/^(current\.md|decisions\/|phases\/|plans\/|worktrees\/)/.test(name)), false, files.join(','));
});

test('linked files and folders in the records or on the approved path hold the space before anything is created', () => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const elsewhere = () => {
    const target = path.join(fx.base, `elsewhere${++fx.counter}`);
    fs.mkdirSync(target);
    return target;
  };
  // Task 폴더 바로 아래의 링크(`.md` 이름의 연결 디렉터리)
  {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    fs.symlinkSync(elsewhere(), path.join(taskFolder(project, 'A'), 'linked.md'), linkType);
    const out = runProvision(project, batch.request);
    expectBlocked(out, 'space-blocked');
    const spaces = batchOf(project, batch.batchId).spaces;
    const index = spaces.findIndex(space => space.tasks[0]?.key.taskId === 'P01-T01');
    assert.deepEqual([out.result.spaces[index].state, out.result.spaces[index].reason], ['reserved', 'seed-unreadable']);
    assert.equal(out.result.spaces[1 - index].state, 'prepared');
    assert.equal(fs.existsSync(spaces[index].path), false);
  }
  // 결정 폴더가 다른 곳에 연결된 디렉터리
  {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    const decisions = path.join(project, '.memory', 'decisions');
    const moved = path.join(fx.base, `decisions${++fx.counter}`);
    fs.renameSync(decisions, moved);
    fs.symlinkSync(moved, decisions, linkType);
    const out = runProvision(project, batch.request);
    expectBlocked(out, 'space-blocked');
    const spaces = batchOf(project, batch.batchId).spaces;
    const index = spaces.findIndex(space => space.tasks[0]?.key.taskId === 'P01-T01');
    assert.deepEqual([out.result.spaces[index].state, out.result.spaces[index].reason], ['reserved', 'seed-unreadable']);
    assert.equal(fs.existsSync(spaces[index].path), false);
  }
  // 승인 경로의 상위 폴더가 다른 곳에 연결된 디렉터리
  {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    const spaces = batchOf(project, batch.batchId).spaces;
    const parent = path.dirname(spaces[0].path);
    const target = elsewhere();
    fs.mkdirSync(path.dirname(parent), { recursive: true });
    fs.symlinkSync(target, parent, linkType);
    const out = runProvision(project, batch.request);
    expectBlocked(out, 'space-blocked');
    assert.deepEqual(out.result.spaces.slice(0, 2).map(space => [space.state, space.reason]), [['reserved', 'space-conflict'], ['reserved', 'space-conflict']]);
    assert.deepEqual(fs.readdirSync(target), []);
  }
});

test('a temporary folder left by another request is left alone', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  killedAt(project, batch.request, { step: 'worktree-added', nth: 1 });
  const [first] = batchOf(project, batch.batchId).spaces;
  const stray = path.join(first.path, `.memory.${id()}.seed`);
  put(path.join(stray, 'current.md'), 'old\n');
  expectPrepared(runProvision(project, batch.request));
  assert.equal(fs.readFileSync(path.join(stray, 'current.md'), 'utf8'), 'old\n');
  assert.equal(modeOf(first.path).mode, 'worker');
});

// ---------------------------------------------------------------------------------------------------------------------
// AC5: registry 크기

test('a registry that would exceed the read limit while preparing is not written, and one at the limit is', () => {
  const sizeAfter = (value, states) => {
    const next = structuredClone(value);
    next.generation = Number.MAX_SAFE_INTEGER;
    next.batches.at(-1).spaces.forEach((space, index) => { if (states[index]) space.state = states[index]; });
    return Buffer.byteLength(JSON.stringify(next, null, 2) + '\n');
  };
  for (const over of [1, 0]) {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    const registryFile = path.join(project, '.memory', 'worktrees', 'registry.json');
    // approval은 지문에 들지 않는다. 근거를 늘려 준비 중 registry가 한도를 정확히(over 1이면 1바이트) 넘게 맞춘다.
    const value = registryOf(project);
    const states = ['preparing', 'preparing'];
    value.batches.at(-1).approval.evidence += 'x'.repeat(recordLimit - sizeAfter(value, states) + over);
    assert.equal(sizeAfter(value, states), recordLimit + over);
    const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
    assert.ok(bytes.length <= recordLimit);
    fs.writeFileSync(registryFile, bytes);
    const out = runProvision(project, batch.request);
    if (over) {
      expectBlocked(out, 'record-too-large');
      assert.deepEqual(fs.readFileSync(registryFile), bytes);
      assert.equal(fs.existsSync(path.join(spacesFolder(project), batch.batchId)), false);
      assert.deepEqual(leftovers(project), []);
      continue;
    }
    expectPrepared(out);
    const written = fs.readFileSync(registryFile);
    assert.ok(written.length <= recordLimit);
    // 준비 뒤 관문 쓰기(generation 증가)도 읽을 수 있는 크기다.
    const source = path.join(fx.requests, `s${++fx.counter}.md`);
    put(source, '# Project\n\nafter\n');
    const request = { version: 1, operationId: id(), workspaceId: batch.rootId, kind: 'plan', generation: registryOf(project).generation,
      session: null, replaces: null, task: null,
      files: [{ path: 'project.md', before: hash(fs.readFileSync(path.join(project, '.memory', 'project.md'))), after: hash(fs.readFileSync(source)), source }],
      folders: [], history: null };
    assert.equal(write(['write', project, requestFile(request)]).result.status, 'applied');
    assert.equal(modeOf(project).mode, 'root');
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// 후속 보강: 부분 클론, 놓인 기록에 남은 ignore 파일, 추적 파일 상태 판독 실패, 기준 커밋

/** fn 동안 fs의 함수 하나를 바꾼다. 같은 프로세스의 도우미도 같은 fs 객체를 쓴다. */
function withFs(name, wrap, fn) {
  const original = fs[name];
  fs[name] = wrap(original);
  try { return fn(); } finally { fs[name] = original; }
}

/** fn 동안 이 프로세스의 spawnSync를 바꾼다. 도우미가 이름으로 가져온 spawnSync에도 반영되게 내장 모듈의 내보내기를 맞춘다. */
function withSpawn(wrap, fn) {
  const original = childProcess.spawnSync;
  childProcess.spawnSync = wrap(original);
  syncBuiltinESMExports();
  try { return fn(); } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
}

const seedIgnoreOf = space => path.join(space, '.memory', '.gitignore');
const registryBytes = project => fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json'));
const spaceRows = out => out.result.spaces.slice(0, 2).map(space => [space.state, space.reason]);

/** 그 파일만 지우지 못하게 한다(지우기 권한이 없는 경우). */
const refuseUnlink = target => original => (file, ...rest) => {
  if (file === target) throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
  return original(file, ...rest);
};

/** 놓인 `.memory`의 파일과 내용 지문이다. */
function seededHashes(space) {
  return Object.fromEntries(seededFiles(space).map(name => [name, hash(fs.readFileSync(path.join(space, '.memory', ...name.split('/'))))]));
}

/**
 * 공간이 남긴 것이다. Git 작업 목록에 그 경로가 있는지, 승인 브랜치가 가리키는 커밋(없으면 null), 공간 폴더, 놓인 `.memory`,
 * 그 공간의 임시 폴더(`.memory.<operationId>.seed`) 이름이다.
 */
function spaceTrace(project, space) {
  const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  const listed = fx.git(project, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree '))
    .some(line => same(path.resolve(line.slice('worktree '.length)), path.resolve(space.path)));
  const folder = fs.existsSync(space.path);
  return {
    listed,
    branch: fx.git(project, 'branch', '--list', '--format=%(objectname)', space.branch).trim() || null,
    folder,
    memory: folder && fs.existsSync(path.join(space.path, '.memory')),
    temps: folder ? fs.readdirSync(space.path).filter(name => /^\.memory\..+\.seed$/.test(name)) : [],
  };
}

/** 결과의 공간 state와 generation이 저장된 registry와 같고, 제어 폴더에 남은 중간 항목이 없다. */
function expectStored(project, batchId, out) {
  assert.equal(registryOf(project).generation, out.result.generation, JSON.stringify(out.result));
  assert.deepEqual(batchOf(project, batchId).spaces.map(space => space.state), out.result.spaces.map(space => space.state));
  assert.deepEqual(leftovers(project), []);
}

/** 마친 worker 공간의 모습이다. */
const preparedTrace = baseOid => ({ listed: true, branch: baseOid, folder: true, memory: true, temps: [] });
/** 아직 만들기를 시작하지 않은 worker 공간의 모습이다(작업 목록·승인 브랜치·폴더 없음). */
const untouchedTrace = { listed: false, branch: null, folder: false, memory: false, temps: [] };

// 루트 전환의 출처와 registry 반영 경계를 같은 기준 커밋에서 대조한다.
function rootFixture(options) {
  const project = newProject(undefined, options);
  const batch = reserved(project, ['A', 'B'], { root: true });
  const { baseOid, spaces: [root, worker] } = batchOf(project, batch.batchId);
  put(path.join(project, 'notes.txt'), 'user file\n');
  return { project, batch, baseOid, root, worker };
}

const headLog = project => fx.git(project, 'reflog', 'show', '--format=%H%x00%gs', 'HEAD', '--');

/** 보류·재개가 사용자 파일과 브랜치, 기존 전환 기록을 바꾸지 않았는지 확인한다. */
function switchedState(project, root, base = 'main') {
  return {
    ...rootState(project), head: headOf(project), branch: fx.git(project, 'rev-parse', '--abbrev-ref', 'HEAD'),
    refs: fx.git(project, 'rev-parse', 'refs/heads/' + base, 'refs/heads/' + root.branch), log: headLog(project),
    user: fs.readFileSync(path.join(project, 'notes.txt'), 'utf8'), config: hash(fs.readFileSync(path.join(project, '.git', 'config'))),
  };
}

for (const location of ['approved', 'main', 'detached']) {
  test(`root provenance: a branch created before preparation stays reserved on ${location}`, () => {
    const { project, batch, baseOid, root, worker } = rootFixture();
    fx.git(project, 'branch', root.branch, baseOid);
    if (location === 'approved') fx.git(project, 'switch', '-q', root.branch);
    if (location === 'detached') fx.git(project, 'switch', '-q', '--detach', baseOid);
    const before = switchedState(project, root);
    let registry;
    for (let attempt = 0; attempt < 2; attempt++) {
      const out = runProvision(project, batch.request);
      expectBlocked(out, 'space-blocked');
      assert.deepEqual(spaceRows(out), [['reserved', 'space-conflict'], ['prepared', null]]);
      assert(out.result.changes.some(change => change.code === 'branch-exists' && change.values.includes(root.branch)));
      expectStored(project, batch.batchId, out);
      assert.deepEqual(switchedState(project, root), before);
      assert.deepEqual(spaceTrace(project, worker), preparedTrace(baseOid));
      if (registry) assert.deepEqual(registryBytes(project), registry);
      registry = registryBytes(project);
    }
  });
}

/** Git 전환은 마쳤지만 registry에 루트 완료를 기록하지 못하고 잠금은 풀린 경우다. */
function interruptRoot(project, batch) {
  const out = runProvision(project, batch.request, { onStep(step) {
    if (step === 'root-switched') throw new Error('stop after switch');
  } });
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(spaceRows(out), [['reserved', 'create-failed'], ['prepared', null]]);
  expectStored(project, batch.batchId, out);
}

test('root provenance: only the original request resumes a marked switch, preserving the previous branch', () => {
  const { project, batch, baseOid, root } = rootFixture();
  const request = JSON.parse(fs.readFileSync(batch.request));
  const prior = headLog(project);
  const actions = [];
  process.env.GIT_REFLOG_ACTION = 'unrelated action';
  try {
    withSpawn(original => (file, args, options) => {
      if (options.env.GIT_REFLOG_ACTION) actions.push({ args, action: options.env.GIT_REFLOG_ACTION });
      return original(file, args, options);
    }, () => interruptRoot(project, batch));
    assert.equal(process.env.GIT_REFLOG_ACTION, 'unrelated action');
  } finally {
    delete process.env.GIT_REFLOG_ACTION;
  }
  const before = switchedState(project, root);
  const registry = registryBytes(project);
  expectBlocked(runProvision(project, requestFile({ ...request, fingerprint: '0'.repeat(64) })), 'approval-mismatch');
  const other = runProvision(project, requestFile({ ...request, operationId: id() }));
  expectBlocked(other, 'space-blocked');
  assert.deepEqual(spaceRows(other), [['reserved', 'space-conflict'], ['prepared', null]]);
  assert.deepEqual(registryBytes(project), registry);
  assert.deepEqual(switchedState(project, root), before);
  assert.equal(actions.length, 1);
  const [{ args, action }] = actions;
  assert.deepEqual(args.slice(-5), ['switch', '--quiet', '-c', root.branch, baseOid]);
  assert(action.startsWith(`checkout: moving from main to ${root.branch} `));
  assert(!action.includes(request.operationId) && !action.includes(request.fingerprint) && !action.includes('사용자'));
  assert.equal(before.log, `${baseOid}\0${action}\n${prior}`);
  assert.equal(fx.git(project, 'check-ref-format', '--branch', '@{-1}').trim(), 'main');
  expectPrepared(runProvision(project, batch.request));
  assert.deepEqual(switchedState(project, root), before);
});

test('root provenance: an older matching switch is not reused after leaving and returning to the same branch', () => {
  const { project, batch, root } = rootFixture();
  interruptRoot(project, batch);
  const registry = registryBytes(project);
  const marked = headLog(project);
  fx.git(project, 'switch', '-q', 'main');
  fx.git(project, 'switch', '-q', root.branch);
  const before = switchedState(project, root);
  assert(before.log.endsWith(marked) && before.log !== marked);
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(spaceRows(out), [['reserved', 'space-conflict'], ['prepared', null]]);
  assert.deepEqual(registryBytes(project), registry);
  assert.deepEqual(switchedState(project, root), before);
});

test('root provenance: without a HEAD log a fresh switch works but an interrupted one cannot resume', () => {
  for (const interrupted of [false, true]) {
    const { project, batch, root } = rootFixture({ reflog: false });
    const config = fs.readFileSync(path.join(project, '.git', 'config'));
    if (interrupted) interruptRoot(project, batch);
    else expectPrepared(runProvision(project, batch.request));
    assert.equal(branchOf(project), root.branch);
    const before = switchedState(project, root);
    assert.equal(before.log, '');
    const registry = registryBytes(project);
    const out = runProvision(project, batch.request);
    if (interrupted) {
      expectBlocked(out, 'space-blocked');
      assert.deepEqual(spaceRows(out), [['reserved', 'space-conflict'], ['prepared', null]]);
    } else expectPrepared(out);
    assert.deepEqual(registryBytes(project), registry);
    assert.deepEqual(switchedState(project, root), before);
    assert.deepEqual(fs.readFileSync(path.join(project, '.git', 'config')), config);
  }
});

/** HEAD와 그 전환 기록은 그대로 둔 채 다른 로컬 브랜치나 커밋 없는 작업 트리의 이름이 겹치게 한다. */
function addRootOverlap(project, root, kind) {
  const log = headLog(project);
  const name = kind === 'local' ? root.branch.toUpperCase() : root.branch + '/draft';
  if (kind === 'local') {
    // 대소문자를 구분하지 않는 파일 시스템에서도 두 이름이 함께 보이도록 기존 ref를 먼저 묶는다.
    fx.git(project, 'pack-refs', '--all');
    fx.git(project, 'branch', name, 'HEAD');
  } else {
    const other = path.join(fx.base, `orphan${++fx.counter}`);
    fx.git(project, 'worktree', 'add', '-q', '--detach', other);
    fx.git(other, 'checkout', '-q', '--orphan', name);
  }
  assert.equal(branchOf(project), root.branch);
  assert.equal(headLog(project), log);
  return name;
}

for (const kind of ['local', 'unborn']) {
  test(`root provenance: a new ${kind} overlap blocks a matching switch`, () => {
    const { project, batch, root } = rootFixture();
    interruptRoot(project, batch);
    const name = addRootOverlap(project, root, kind);
    const before = switchedState(project, root);
    const registry = registryBytes(project);
    const out = runProvision(project, batch.request);
    expectBlocked(out, 'space-blocked');
    assert.deepEqual(spaceRows(out), [['reserved', 'space-conflict'], ['prepared', null]]);
    assert.deepEqual(out.result.changes.map(item => [item.code, item.values]), [['branch-exists', [name]]]);
    assert.deepEqual(registryBytes(project), registry);
    assert.deepEqual(switchedState(project, root), before);
    expectStored(project, batch.batchId, out);
  });
}

for (const change of ['branch', 'stale', 'dirty', 'approval', 'base', 'local overlap', 'unborn overlap']) {
  test(`root provenance: a pending final journal keeps all recovery data on ${change} mismatch`, () => {
    const { project, batch, root } = rootFixture();
    killedAt(project, batch.request, { step: 'journal-prepared', nth: 2 });
    const control = path.join(project, '.memory', 'worktrees');
    const journal = journalOf(project);
    assert.equal(journal.step, 'prepared');
    const pending = path.join(control, `.registry.json.${journal.operationId}.pending`);
    const bytes = fs.readFileSync(pending);
    const lock = fs.readFileSync(path.join(control, 'writer.lock'));
    const registry = registryBytes(project);
    assert.equal(batchOf(project, batch.batchId).spaces[0].state, 'reserved');
    assert.equal(JSON.parse(bytes).batches[0].spaces[0].state, 'prepared');
    assert.equal(branchOf(project), root.branch);
    let request = batch.request;
    if (change === 'local overlap') addRootOverlap(project, root, 'local');
    if (change === 'unborn overlap') addRootOverlap(project, root, 'unborn');
    if (change === 'branch' || change === 'stale') fx.git(project, 'switch', '-q', 'main');
    if (change === 'stale') fx.git(project, 'switch', '-q', root.branch);
    if (change === 'dirty') {
      put(path.join(project, 'README.md'), 'staged\n');
      fx.git(project, 'add', 'README.md');
      put(path.join(project, 'README.md'), 'unstaged\n');
    }
    if (change === 'approval') request = requestFile({ ...JSON.parse(fs.readFileSync(request)), fingerprint: '0'.repeat(64) });
    if (change === 'base') fx.git(project, 'branch', '-m', 'main', 'renamed');
    const before = switchedState(project, root, change === 'base' ? 'renamed' : 'main');
    const reason = change === 'approval' ? 'approval-mismatch' : change === 'base' ? 'base-changed' : 'external-change';
    expectBlocked(runProvision(project, request), reason);
    assert.deepEqual(registryBytes(project), registry);
    assert.deepEqual(journalOf(project), journal);
    assert.deepEqual(fs.readFileSync(pending), bytes);
    assert.deepEqual(fs.readFileSync(path.join(control, 'writer.lock')), lock);
    assert.deepEqual(switchedState(project, root, change === 'base' ? 'renamed' : 'main'), before);
    if (change === 'dirty') assert.equal(fs.readFileSync(path.join(project, 'README.md'), 'utf8'), 'unstaged\n');
    if (change === 'approval') {
      expectPrepared(runProvision(project, batch.request));
      assert.deepEqual(registryBytes(project), bytes);
      assert.deepEqual(leftovers(project), []);
    }
  });
}

test('root provenance: only a complete latest record resumes a switch from detached HEAD', () => {
  const { project, batch, baseOid, root } = rootFixture();
  fx.git(project, 'switch', '-q', '--detach', baseOid);
  interruptRoot(project, batch);
  const before = switchedState(project, root);
  const registry = registryBytes(project);
  assert.equal(fx.git(project, 'rev-parse', '--verify', '@{-1}').trim(), baseOid);
  // 실제 Git 출력 중 한 필드만 바꿔도 과거 기록을 찾거나 끝의 지문만 보고 통과시키지 않는다.
  for (const change of [
    text => text.replace(baseOid, baseOid.slice(0, 7)),
    text => text.replace('HEAD@{0}', 'HEAD@{1}'),
    text => text.replace('checkout:', 'reset:'),
    text => text.replace('from ' + baseOid, 'from main'),
    text => text.replace(root.branch, 'prj/other'),
    text => text.trimEnd() + ' extra\n',
  ]) {
    let injected = false;
    const out = withSpawn(original => (file, args, options) => {
      const result = original(file, args, options);
      if (!args.includes('reflog')) return result;
      const text = result.stdout.toString();
      const changed = change(text);
      injected = changed !== text;
      return { ...result, stdout: Buffer.from(changed) };
    }, () => runProvision(project, batch.request));
    assert(injected);
    expectBlocked(out, 'space-blocked');
    assert.deepEqual(spaceRows(out), [['reserved', 'space-conflict'], ['prepared', null]]);
    assert.deepEqual(registryBytes(project), registry);
  }
  expectPrepared(runProvision(project, batch.request));
  assert.deepEqual(switchedState(project, root), before);
});

test('root provenance: a worker-only final journal resumes even when the reserved root has no switch evidence', () => {
  const { project, batch, baseOid, root, worker } = rootFixture();
  fx.git(project, 'branch', root.branch, baseOid);
  const before = switchedState(project, root);
  killedAt(project, batch.request, { step: 'journal-prepared', nth: 2 });
  assert.equal(journalOf(project).step, 'prepared');
  assert.deepEqual(batchOf(project, batch.batchId).spaces.map(space => space.state), ['reserved', 'preparing', 'reserved']);
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(spaceRows(out), [['reserved', 'space-conflict'], ['prepared', null]]);
  expectStored(project, batch.batchId, out);
  assert.deepEqual(spaceTrace(project, worker), preparedTrace(baseOid));
  assert.deepEqual(switchedState(project, root), before);
});

test('root provenance: an already applied final journal does not require the old switch to remain latest', () => {
  const { project, batch, root } = rootFixture();
  killedAt(project, batch.request, { step: 'applied', nth: 2 });
  assert.equal(journalOf(project).step, 'prepared');
  assert.equal(batchOf(project, batch.batchId).spaces[0].state, 'prepared');
  fx.git(project, 'switch', '-q', 'main');
  fx.git(project, 'switch', '-q', root.branch);
  const before = switchedState(project, root);
  const registry = registryBytes(project);
  expectPrepared(runProvision(project, batch.request));
  assert.equal(journalOf(project).step, 'done');
  assert.deepEqual(leftovers(project), []);
  assert.deepEqual(registryBytes(project), registry);
  assert.deepEqual(switchedState(project, root), before);
});

test('provision follow-up: in a partial clone a base commit whose file content is not local holds the spaces as create-failed without fetching it', () => {
  const origin = newProject();
  fx.git(origin, 'config', 'uploadpack.allowFilter', 'true');
  const project = path.join(fx.base, `clone${++fx.counter}`);
  fx.git(fx.base, 'clone', '-q', '--filter=blob:none', pathToFileURL(origin).href, project);
  fs.cpSync(path.join(origin, '.memory'), path.join(project, '.memory'), { recursive: true });
  put(path.join(origin, 'extra.txt'), 'extra\n');
  fx.git(origin, 'add', 'extra.txt');
  fx.git(origin, 'commit', '-q', '-m', 'extra');
  // 루트는 다른 브랜치에 두고 기준 브랜치만 새 커밋으로 옮긴다. 부분 클론이라 새 파일의 내용은 받지 않는다.
  fx.git(project, 'checkout', '-q', '-b', 'work');
  fx.git(project, 'fetch', '-q', 'origin', 'main:main');
  const blob = fx.git(project, 'rev-parse', 'main:extra.txt').trim();
  const local = () => spawnSync('git', ['cat-file', '-e', blob], { cwd: project, env: { ...fx.env, GIT_NO_LAZY_FETCH: '1' }, windowsHide: true }).status === 0;
  assert.equal(local(), false);
  const batch = reserved(project, ['A', 'B']);
  const { baseOid } = batchOf(project, batch.batchId);
  const before = rootState(project);
  const out = runProvision(project, batch.request);
  expectBlocked(out, 'space-blocked');
  assert.deepEqual(spaceRows(out), [['preparing', 'create-failed'], ['preparing', 'create-failed']]);
  expectStored(project, batch.batchId, out);
  // 빠진 내용을 원본에서 받지 않았다.
  assert.equal(local(), false);
  assert.deepEqual(rootState(project), before);
  // 실패한 워크트리 만들기는 Git이 그 폴더를 지우고 승인 브랜치(baseOid)만 남긴다. 준비는 그 브랜치를 지우지 않는다.
  const spaces = batchOf(project, batch.batchId).spaces.slice(0, 2);
  for (const space of spaces) {
    assert.deepEqual(spaceTrace(project, space), { listed: false, branch: baseOid, folder: false, memory: false, temps: [] }, space.path);
  }
  // 사용자가 기준 커밋의 내용을 받은 뒤(지연 받기를 켠 Git의 읽기 명령) 같은 요청으로 다시 실행하면 남은 브랜치로 이어서 준비한다.
  fx.git(project, 'cat-file', '-p', blob);
  assert.equal(local(), true);
  const again = runProvision(project, batch.request);
  expectPrepared(again);
  expectStored(project, batch.batchId, again);
  for (const space of spaces) {
    assert.deepEqual(spaceTrace(project, space), preparedTrace(baseOid), space.path);
    assert.equal(modeOf(space.path).mode, 'worker');
  }
});

test('provision follow-up: an ignore file that cannot be removed from the placed records holds the space as create-failed until the same request removes it', () => {
  // 새 기록을 둔 실행이 이름을 바꾼 뒤 ignore 파일을 지우지 못한다.
  {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    const [first, second] = batchOf(project, batch.batchId).spaces;
    const { baseOid } = batchOf(project, batch.batchId);
    const out = withFs('unlinkSync', refuseUnlink(seedIgnoreOf(first.path)), () => runProvision(project, batch.request));
    expectBlocked(out, 'space-blocked');
    assert.deepEqual(spaceRows(out), [['preparing', 'create-failed'], ['prepared', null]]);
    expectStored(project, batch.batchId, out);
    // 놓인 기록은 지우지 않는다. 임시 폴더는 이름을 바꿔 남지 않는다.
    const placed = seededHashes(first.path);
    assert.equal(fs.readFileSync(seedIgnoreOf(first.path), 'utf8'), '*\n');
    assert.ok(Object.keys(placed).includes('worktrees/identity.json'));
    assert.equal(fs.existsSync(seedIgnoreOf(second.path)), false);
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid));
    assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid));
    // 장애가 없어지면 같은 요청이 그 파일을 지우고 마친다.
    const again = runProvision(project, batch.request);
    expectPrepared(again);
    expectStored(project, batch.batchId, again);
    assert.equal(fs.existsSync(seedIgnoreOf(first.path)), false);
    assert.deepEqual(seededHashes(first.path), Object.fromEntries(Object.entries(placed).filter(([name]) => name !== '.gitignore')));
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid));
    assert.equal(modeOf(first.path).mode, 'worker');
  }
  // 이름을 바꾼 직후 멈춘 공간을 이어 가는 실행이 지우지 못하거나(지우기 거부), 남았는지 확인하지 못한다(판독 거부).
  const refuseLstat = target => original => (file, ...rest) => {
    if (file === target) throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' });
    return original(file, ...rest);
  };
  for (const [label, name, fault] of [['unlink refused', 'unlinkSync', refuseUnlink], ['lstat refused', 'lstatSync', refuseLstat]]) {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    killedAt(project, batch.request, { step: 'seed-placed', nth: 1 });
    const [first, second] = batchOf(project, batch.batchId).spaces;
    const { baseOid } = batchOf(project, batch.batchId);
    const placed = seededHashes(first.path);
    assert.equal(fs.readFileSync(seedIgnoreOf(first.path), 'utf8'), '*\n', label);
    const out = withFs(name, fault(seedIgnoreOf(first.path)), () => runProvision(project, batch.request));
    expectBlocked(out, 'space-blocked');
    assert.deepEqual(spaceRows(out), [['preparing', 'create-failed'], ['prepared', null]], label);
    expectStored(project, batch.batchId, out);
    assert.deepEqual(seededHashes(first.path), placed, label);
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid), label);
    assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid), label);
    const again = runProvision(project, batch.request);
    expectPrepared(again);
    expectStored(project, batch.batchId, again);
    assert.equal(fs.existsSync(seedIgnoreOf(first.path)), false, label);
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid), label);
  }
});

test('spaces approved with folder names that differ only in case are still made, since their names cannot change', () => {
  const project = newProject(), request = plan(project, ['A', 'B']);
  request.spaces[0].branch = 'work/a';
  const batch = reserve(project, request);
  // 이름 규칙이 생기기 전에 승인한 배정이다.
  const file = path.join(project, '.memory', 'worktrees', 'registry.json'), registry = registryOf(project);
  const [stored] = registry.batches;
  stored.spaces[1].branch = 'Work/b';
  const { approval, ...rest } = stored, shape = { ...rest, spaces: rest.spaces.map(({ state, ...space }) => space) };
  approval.fingerprint = hash(Buffer.from(JSON.stringify({ version: 1, rootId: batch.rootId, batch: shape })));
  put(file, JSON.stringify(registry, null, 2) + '\n');
  const out = runProvision(project, requestFile({ version: 1, operationId: id(), batchId: batch.batchId, fingerprint: approval.fingerprint }));
  expectPrepared(out);
  assert.deepEqual(batchOf(project, batch.batchId).spaces.slice(0, 2).map(space => [space.state, branchOf(space.path)]), [['prepared', 'work/a'], ['prepared', 'Work/b']]);
  // 루트를 전환할 때도 폴더 이름이 대소문자만 다른 로컬 브랜치와 커밋 없는 작업 트리의 브랜치를 겹침으로 보지 않는다.
  const { project: rooted, batch: other, root } = rootFixture(), folder = root.branch.split('/')[0].toUpperCase();
  fx.git(rooted, 'branch', folder + '/notes');
  fx.git(rooted, 'pack-refs', '--all');
  const draft = path.join(fx.base, `orphan${++fx.counter}`);
  fx.git(rooted, 'worktree', 'add', '-q', '--detach', draft);
  fx.git(draft, 'checkout', '-q', '--orphan', folder + '/draft');
  expectPrepared(runProvision(rooted, other.request));
  assert.equal(branchOf(rooted), root.branch);
});

test('provision follow-up: a placed ignore file with other content, size or kind is kept and does not hold the space', () => {
  const asIs = original => original;
  // 링크 아닌 일반 파일만 지운다. 대상 경로가 2글자인 파일 링크는 lstat 크기가 2다(POSIX, 링크를 만들 수 있는 Windows).
  // 링크를 만들 수 없는 환경에서도 같은 판독 결과를 보이도록 그 경로의 lstat만 그런 링크로 돌려준다(내용은 `*\n` 그대로).
  const asLink = target => original => (file, ...rest) => file === target
    ? { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, size: 2 }
    : original(file, ...rest);
  // 크기가 다르면 내용을 읽지 않는다. 그래서 크기가 다른 파일은 읽을 수 없어도 그대로 두고 공간을 보류하지 않는다(크기가 같은데 읽을 수 없으면 create-failed다).
  const unreadable = target => original => (file, ...rest) => {
    if (file === target) throw Object.assign(new Error('EACCES: permission denied, open'), { code: 'EACCES' });
    return original(file, ...rest);
  };
  const variants = [
    ['same size, other content', target => put(target, '#\n'), 'lstatSync', () => asIs],
    ['other size', target => put(target, '*\n*\n'), 'lstatSync', () => asIs],
    ['other size, unreadable', target => put(target, '*\n*\n'), 'readFileSync', unreadable],
    ['a folder', target => put(path.join(target, 'note.txt'), 'kept\n'), 'lstatSync', () => asIs],
    ['a link to a two-letter name (lstat as such a link)', target => put(target, '*\n'), 'lstatSync', asLink],
  ];
  // 파일 링크를 실제로 만들 수 있으면 그 링크도 확인한다. 대상은 같은 폴더의 `ab`(내용 `*\n`)다.
  const probe = path.join(fx.base, `link-probe${++fx.counter}`);
  let links = true;
  try { fs.symlinkSync('ab', probe, 'file'); fs.rmSync(probe); }
  catch { links = false; }
  if (links) {
    variants.push(['a real link to a two-letter name', target => {
      put(path.join(path.dirname(target), 'ab'), '*\n');
      fs.symlinkSync('ab', target, 'file');
    }, 'lstatSync', () => asIs]);
  }
  for (const [label, make, name, fault] of variants) {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    killedAt(project, batch.request, { step: 'seed-placed', nth: 1 });
    const [first, second] = batchOf(project, batch.batchId).spaces;
    const { baseOid } = batchOf(project, batch.batchId);
    fs.rmSync(seedIgnoreOf(first.path));
    make(seedIgnoreOf(first.path));
    const placed = seededHashes(first.path);
    const kind = fs.lstatSync(seedIgnoreOf(first.path)).isSymbolicLink();
    const out = withFs(name, fault(seedIgnoreOf(first.path)), () => runProvision(project, batch.request));
    assert.equal(out.exit, 0, `${label}: ${JSON.stringify(out.result)}`);
    assert.deepEqual(spaceRows(out), [['prepared', null], ['prepared', null]], label);
    expectStored(project, batch.batchId, out);
    assert.deepEqual(seededHashes(first.path), placed, label);
    assert.equal(fs.lstatSync(seedIgnoreOf(first.path)).isSymbolicLink(), kind, label);
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid), label);
    assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid), label);
    assert.equal(modeOf(first.path).mode, 'worker', label);
  }
});

test('provision follow-up: a status read of an interrupted worktree that outlasts the read time limit stops the run as git-error and changes nothing', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B']);
  killedAt(project, batch.request, { step: 'worktree-added', nth: 1 });
  const [first, second] = batchOf(project, batch.batchId).spaces;
  // 사용자 설정의 clean 필터가 추적 파일 상태 판독(git status)에서 읽기 시간 제한(30초)보다 오래 걸린다.
  fx.git(project, 'config', 'filter.slow.clean', 'sleep 35; cat');
  put(path.join(first.path, '.gitattributes'), 'README.md filter=slow\n');
  const old = new Date('2001-01-01T00:00:00Z');
  fs.utimesSync(path.join(first.path, 'README.md'), old, old);
  const registry = registryBytes(project);
  const started = performance.now();
  const out = runProvision(project, batch.request);
  assert.ok(performance.now() - started >= 30000, 'the filter should have run during the status read');
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [2, 'error', 'git-error'], JSON.stringify(out.result));
  assert.deepEqual(registryBytes(project), registry);
  const { baseOid } = batchOf(project, batch.batchId);
  assert.deepEqual(spaceTrace(project, first), { listed: true, branch: baseOid, folder: true, memory: false, temps: [] });
  assert.equal(fs.existsSync(second.path), false);
  // 둘째 공간은 작업 목록·승인 브랜치도 만들지 않았다.
  assert.deepEqual(spaceTrace(project, second), untouchedTrace);
  assert.deepEqual(leftovers(project), []);
  // 원인을 없앤 뒤 같은 요청으로 다시 실행하면 이어서 준비한다.
  fs.rmSync(path.join(first.path, '.gitattributes'));
  const again = runProvision(project, batch.request);
  expectPrepared(again);
  expectStored(project, batch.batchId, again);
  assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid));
  assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid));
});

// Git이 정상 종료해도 표준 오류에 판독 경고가 있을 수 있다. 진단 언어·경로는 결과에 싣지 않는다.
const pathWarning = 'fixture: unreadable path\n';

for (const issue of ['final warning', 'temporary warning', 'temporary exception']) {
  test('Git path checks hold only the affected worker before copying any records: ' + issue, () => {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    const { baseOid, spaces: [first, second] } = batchOf(project, batch.batchId);
    const before = rootState(project);
    const seed = '.memory.' + JSON.parse(fs.readFileSync(batch.request, 'utf8')).operationId + '.seed';
    const prefix = issue === 'final warning' ? '.memory/' : seed + '/';
    const writes = [];
    let checked;
    const out = withFs('openSync', original => (file, flags, ...rest) => {
      if (flags === 'wx' && file.startsWith(path.join(first.path, seed) + path.sep)) writes.push(path.basename(file));
      return original(file, flags, ...rest);
    }, () => withSpawn(original => (file, args, options) => {
      const result = original(file, args, options);
      const at = args.indexOf('-C');
      if (at < 0 || args[at + 1] !== first.path || args[at + 2] !== 'check-ignore') return result;
      const paths = String(options.input).split('\0').slice(0, -1);
      if (!paths.some(name => name.startsWith(prefix))) return result;
      checked = { status: result.status, paths, writes: [...writes] };
      if (issue !== 'temporary exception') return { ...result, stderr: Buffer.from(pathWarning) };
      // 다른 파일은 무시하되 임시 current.md 한 개만 제외를 해제한다.
      const fields = result.stdout.toString().split('\0');
      fields[fields.indexOf(seed + '/current.md') - 1] = '!current.md';
      return { ...result, stdout: Buffer.from(fields.join('\0')) };
    }, () => runProvision(project, batch.request)));

    expectBlocked(out, 'space-blocked');
    assert.deepEqual(spaceRows(out), [['preparing', 'create-failed'], ['prepared', null]]);
    assert.equal(JSON.stringify(out.result).includes(pathWarning.trim()), false);
    assert.equal(checked?.status, 0);
    const expected = issue === 'final warning' ? [] : ['.gitignore'];
    assert.deepEqual(checked.writes, expected);
    assert.deepEqual(writes, expected);
    assert.ok(checked.paths.includes(prefix + 'current.md') && checked.paths.includes(prefix + 'worktrees/identity.json'));
    if (expected.length) assert.ok(checked.paths.includes(prefix + '.gitignore'));
    assert.equal(fs.existsSync(path.join(first.path, '.memory')), false);
    assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid));
    expectStored(project, batch.batchId, out);

    const note = path.join(first.path, 'user.txt');
    put(note, 'keep\n');
    const again = runProvision(project, batch.request);
    expectPrepared(again);
    expectStored(project, batch.batchId, again);
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid));
    assert.equal(fs.readFileSync(note, 'utf8'), 'keep\n');
    assert.deepEqual(rootState(project), before);
    const registry = registryBytes(project);
    expectPrepared(runProvision(project, batch.request));
    assert.deepEqual(registryBytes(project), registry);
  });
}

for (const when of ['before lock', 'after lock']) {
  test('Git path guard: root ignore diagnostics stop preparation ' + when, () => {
    const { project, batch, worker } = rootFixture();
    const before = rootState(project);
    const registry = registryBytes(project);
    let locked = false;
    let hit = false;
    const out = withSpawn(original => (file, args, options) => {
      const result = original(file, args, options);
      const at = args.indexOf('-C');
      if (at < 0 || args[at + 1] !== project || args[at + 2] !== 'check-ignore' || locked !== (when === 'after lock')) return result;
      hit = result.status === 0 && result.stdout.includes('.memory/worktrees/registry.json');
      return { ...result, stderr: Buffer.from(pathWarning) };
    }, () => runProvision(project, batch.request, { onStep(name) { if (name === 'locked') locked = true; } }));
    assert.ok(hit);
    assert.equal(locked, when === 'after lock');
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [2, 'error', 'git-error']);
    assert.equal(JSON.stringify(out.result).includes(pathWarning.trim()), false);
    assert.deepEqual(registryBytes(project), registry);
    assert.deepEqual(leftovers(project), []);
    assert.equal(branchOf(project), 'main');
    assert.deepEqual(rootState(project), before);
    assert.deepEqual(spaceTrace(project, worker), untouchedTrace);
    expectPrepared(runProvision(project, batch.request));
  });
}

for (const marker of [true, false]) {
  test('Git path guard: recheck exclusions on resume ' + (marker ? 'before deleting the seed rule' : 'after deleting the seed rule'), () => {
    const project = newProject(undefined, { commitIgnore: false });
    const exclude = path.join(project, '.git', 'info', 'exclude');
    put(exclude, '/.memory/\n');
    const batch = reserved(project, ['A', 'B']);
    const { baseOid, spaces: [first] } = batchOf(project, batch.batchId);
    const before = rootState(project);
    killedAt(project, batch.request, marker ? { step: 'seed-placed' } : { step: 'journal-preparing', nth: 2 });
    const placed = seededHashes(first.path);
    assert.equal(fs.existsSync(seedIgnoreOf(first.path)), marker);
    // 루트의 미추적 .gitignore는 그대로다. worker만 공통 규칙의 보호를 잃는다.
    put(exclude, '');
    const held = runProvision(project, batch.request);
    expectBlocked(held, 'space-blocked');
    assert.deepEqual(spaceRows(held)[0], ['preparing', marker ? 'create-failed' : 'control-not-ignored']);
    expectStored(project, batch.batchId, held);
    assert.deepEqual(seededHashes(first.path), placed);
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid));
    if (marker) {
      // 하위 항목에 적용되는 규칙은 임시 * 때문에 최종 효력을 입증할 수 없다.
      put(exclude, '/.memory/*\n');
      const masked = runProvision(project, batch.request);
      expectBlocked(masked, 'space-blocked');
      assert.deepEqual(spaceRows(masked), [['preparing', 'create-failed'], ['prepared', null]]);
      assert.deepEqual(seededHashes(first.path), placed);
    }
    put(exclude, marker ? '/.memory/\n' : '/.memory/*\n');
    // 폴더 자체의 무시와 보호 파일이 이미 없는 경우의 상태 조회도 경고를 무시하지 않는다.
    let warnedAt;
    const warned = withSpawn(original => (file, args, options) => {
      const result = original(file, args, options);
      const at = args.indexOf('-C');
      if (at < 0 || args[at + 1] !== first.path) return result;
      if (marker ? args[at + 2] !== 'check-ignore' : !args.includes('--untracked-files=all')) return result;
      warnedAt = [args[at + 2], result.status];
      return { ...result, stderr: Buffer.from(pathWarning) };
    }, () => runProvision(project, batch.request));
    assert.deepEqual(warnedAt, [marker ? 'check-ignore' : 'status', 0]);
    expectBlocked(warned, 'space-blocked');
    assert.deepEqual(spaceRows(warned)[0], ['preparing', 'create-failed']);
    assert.deepEqual(seededHashes(first.path), placed);
    if (marker) {
      // 재개 중 제어 폴더가 링크로 보이면 그 아래 신원으로 보호 파일을 지울 수 없다.
      let observed = false;
      const linked = withFs('lstatSync', original => (file, ...args) => {
        if (file !== path.join(first.path, '.memory', 'worktrees')) return original(file, ...args);
        observed = true;
        return { isSymbolicLink: () => true };
      }, () => runProvision(project, batch.request));
      assert.ok(observed);
      expectBlocked(linked, 'space-blocked');
      assert.deepEqual(spaceRows(linked)[0], ['preparing', 'space-changed']);
      assert.deepEqual(seededHashes(first.path), placed);
    }
    const again = runProvision(project, batch.request);
    expectPrepared(again);
    expectStored(project, batch.batchId, again);
    assert.deepEqual(seededHashes(first.path), Object.fromEntries(Object.entries(placed).filter(([name]) => name !== '.gitignore')));
    assert.deepEqual(rootState(project), before);
  });
}

for (const situation of ['lost exclusion', 'warning', 'already applied']) {
  test('Git path journal: recheck only workers awaiting their final registry update on ' + situation, () => {
    const project = newProject(undefined, { commitIgnore: false });
    const exclude = path.join(project, '.git', 'info', 'exclude');
    put(exclude, '/.memory/\n');
    const batch = reserved(project, ['A', 'B']);
    const applied = situation === 'already applied';
    killedAt(project, batch.request, { step: applied ? 'applied' : 'journal-prepared', nth: 2 });
    const control = path.join(project, '.memory', 'worktrees');
    const journal = journalOf(project);
    assert.equal(journal.step, 'prepared');
    const pending = path.join(control, '.registry.json.' + journal.operationId + '.pending');
    const registry = registryBytes(project);
    const target = applied ? registry : fs.readFileSync(pending);
    const lock = fs.readFileSync(path.join(control, 'writer.lock'));
    const { baseOid, spaces: [first, second] } = batchOf(project, batch.batchId);
    assert.equal(second.state, applied ? 'prepared' : 'preparing');
    assert.equal(JSON.parse(target).batches[0].spaces[1].state, 'prepared');
    const records = seededHashes(second.path);
    const before = rootState(project);
    let queried = false;
    if (situation === 'lost exclusion') put(exclude, '');
    const out = withSpawn(original => (file, args, options) => {
      const result = original(file, args, options);
      const at = args.indexOf('-C');
      if (at < 0 || args[at + 1] !== second.path || args[at + 2] !== 'check-ignore') return result;
      if (situation === 'lost exclusion') return result;
      queried = true;
      return { ...result, stderr: Buffer.from(pathWarning) };
    }, () => runProvision(project, batch.request));
    if (applied) {
      expectPrepared(out);
      assert.equal(queried, false);
    } else {
      if (situation === 'warning') {
        assert.ok(queried);
        assert.deepEqual([out.exit, out.result.status, out.result.reason], [2, 'error', 'git-error']);
        assert.equal(JSON.stringify(out.result).includes(pathWarning.trim()), false);
      } else {
        expectBlocked(out, 'external-change');
      }
      assert.deepEqual(registryBytes(project), registry);
      assert.deepEqual(journalOf(project), journal);
      assert.deepEqual(fs.readFileSync(pending), target);
      assert.deepEqual(fs.readFileSync(path.join(control, 'writer.lock')), lock);
      assert.deepEqual(seededHashes(second.path), records);
      put(exclude, '/.memory/\n');
      expectPrepared(runProvision(project, batch.request));
    }
    assert.deepEqual(registryBytes(project), target);
    assert.deepEqual(leftovers(project), []);
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid));
    assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid));
    assert.deepEqual(seededHashes(second.path), records);
    assert.deepEqual(rootState(project), before);
  });
}

test('Git path checks protect a long seed and allow removal and retry with supported paths', () => {
  // 임시 .gitignore까지 260자 이상인 실제 연결 작업 트리다. 제품 코드는 길이로 판정하지 않는다.
  const project = newProject('long-path'.padEnd(Math.max(0, 126 - fx.base.length), 'x'));
  const batch = reserved(project, ['A', 'B']);
  const { baseOid, spaces: [first] } = batchOf(project, batch.batchId);
  const seed = '.memory.' + JSON.parse(fs.readFileSync(batch.request, 'utf8')).operationId + '.seed';
  const temp = path.join(first.path, seed);
  assert.ok(path.join(temp, '.gitignore').length >= 260);
  const before = rootState(project);
  if (process.platform === 'win32') {
    // 이 격리 저장소에서만 긴 경로 지원을 끈다. 브랜치와 폴더는 남기되 기록은 하나도 복사하지 않는다.
    fx.git(project, 'config', '--local', 'core.longpaths', 'false');
    const held = runProvision(project, batch.request);
    expectBlocked(held, 'space-blocked');
    assert.deepEqual(spaceRows(held), [['preparing', 'create-failed'], ['preparing', 'create-failed']]);
    assert.deepEqual(fs.readdirSync(temp), ['.gitignore']);
    assert.equal(fs.existsSync(path.join(first.path, '.memory')), false);
    expectStored(project, batch.batchId, held);
    fx.git(project, 'config', '--local', 'core.longpaths', 'true');
  }
  killedAt(project, batch.request, { step: 'seed-written' });
  assert.ok(fs.existsSync(path.join(temp, 'current.md')));
  assert.equal(fx.git(first.path, 'status', '--porcelain=v1', '--untracked-files=all'), '');
  killedAt(project, batch.request, { step: 'seed-placed' });
  assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid));
  assert.equal(fs.realpathSync.native(first.path), first.path);
  assert.equal(path.dirname(first.path), path.join(spacesFolder(project), batch.batchId));
  assert.equal(branchOf(first.path), first.branch);
  assert.equal(headOf(first.path), baseOid);
  const listing = fx.git(first.path, 'status', '--porcelain=v1', '--ignored', '--untracked-files=all');
  assert.ok(listing.includes('!! .memory/current.md'));
  fx.git(project, 'worktree', 'remove', first.path);
  assert.deepEqual(spaceTrace(project, first), { ...untouchedTrace, branch: baseOid });
  const again = runProvision(project, batch.request);
  expectPrepared(again);
  expectStored(project, batch.batchId, again);
  assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid));
  assert.deepEqual(rootState(project), before);
});

test('Git path diagnostics on a clean root status prevent switching or preparing workers', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B'], { root: true });
  const [, worker] = batchOf(project, batch.batchId).spaces;
  const before = rootState(project);
  const registry = registryBytes(project);
  let clean;
  const out = withSpawn(original => (file, args, options) => {
    const result = original(file, args, options);
    const at = args.indexOf('-C');
    if (at < 0 || args[at + 1] !== project || args[at + 2] !== 'status') return result;
    clean = [result.status, result.stdout.length];
    return { ...result, stderr: Buffer.from(pathWarning) };
  }, () => runProvision(project, batch.request));
  assert.deepEqual(clean, [0, 0]);
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [2, 'error', 'git-error']);
  assert.equal(JSON.stringify(out.result).includes(pathWarning.trim()), false);
  assert.deepEqual(registryBytes(project), registry);
  assert.equal(branchOf(project), 'main');
  assert.deepEqual(rootState(project), before);
  assert.deepEqual(spaceTrace(project, worker), untouchedTrace);
  expectPrepared(runProvision(project, batch.request));
});

test('provision follow-up: a status read that Git cannot start is git-error, and one that Git answers holds only that space as space-changed (including Git path warnings)', () => {
  const nothing = Buffer.alloc(0);
  const cases = [
    ['cannot start', { error: Object.assign(new Error('spawnSync git ENOENT'), { code: 'ENOENT' }), status: null, stdout: nothing, stderr: nothing }, null],
    ['output over the buffer', { error: Object.assign(new Error('spawnSync git ENOBUFS'), { code: 'ENOBUFS' }), status: null,
      stdout: Buffer.from(' M README.md\0'), stderr: nothing }, 'space-changed'],
    ['non-zero exit', { status: 128, stdout: nothing, stderr: Buffer.from('fatal\n') }, 'space-changed'],
    // 시간 제한이 아닌 신호로 끝났다(예: 사용자가 멈춤). Git이 답하지 못했지만 실행은 됐으므로 0이 아닌 exit와 같이 본다.
    ['ended by a signal', { status: null, signal: 'SIGTERM', stdout: nothing, stderr: nothing }, 'space-changed'],
    ['warning without changes', { status: 0, stdout: nothing, stderr: Buffer.from(pathWarning) }, 'space-changed'],
    ['reported change', { status: 0, stdout: Buffer.from(' M README.md\0'), stderr: nothing }, 'space-changed'],
  ];
  for (const [label, answer, reason] of cases) {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    killedAt(project, batch.request, { step: 'worktree-added', nth: 1 });
    const [first, second] = batchOf(project, batch.batchId).spaces;
    const { baseOid } = batchOf(project, batch.batchId);
    const interrupted = { listed: true, branch: baseOid, folder: true, memory: false, temps: [] };
    const registry = registryBytes(project);
    let hit = false;
    const out = withSpawn(original => (file, args, options) => {
      const at = Array.isArray(args) ? args.indexOf('-C') : -1;
      if (at >= 0 && args[at + 1] === first.path && args[at + 2] === 'status') {
        hit = true;
        return answer;
      }
      return original(file, args, options);
    }, () => runProvision(project, batch.request));
    assert.ok(hit, label);
    if (reason === null) {
      assert.deepEqual([out.exit, out.result.status, out.result.reason], [2, 'error', 'git-error'], `${label}: ${JSON.stringify(out.result)}`);
      assert.deepEqual(registryBytes(project), registry, label);
      assert.equal(fs.existsSync(second.path), false, label);
      assert.deepEqual(spaceTrace(project, second), untouchedTrace, label);
    } else {
      assert.equal(out.exit, 1, `${label}: ${JSON.stringify(out.result)}`);
      assert.deepEqual(spaceRows(out), [['preparing', reason], ['prepared', null]], label);
      expectStored(project, batch.batchId, out);
      assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid), label);
    }
    // 보류된 공간은 중단된 모습 그대로다(새 `.memory`·임시 폴더 없음).
    assert.deepEqual(spaceTrace(project, first), interrupted, label);
    assert.deepEqual(leftovers(project), [], label);
  }
});

test('provision follow-up: a deleted base branch or a base commit no longer in the repository stops before anything is created', () => {
  const unchanged = (project, batch, registry, branches) => {
    assert.deepEqual(registryBytes(project), registry);
    assert.equal(fs.existsSync(path.join(spacesFolder(project), batch.batchId)), false);
    assert.equal(fx.git(project, 'branch', '--list'), branches);
    assert.deepEqual(leftovers(project), []);
  };
  // 기준 브랜치를 지웠다.
  {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    const registry = registryBytes(project);
    fx.git(project, 'checkout', '-q', '-b', 'elsewhere');
    fx.git(project, 'branch', '-q', '-D', 'main');
    const branches = fx.git(project, 'branch', '--list');
    expectBlocked(runProvision(project, batch.request), 'base-changed');
    unchanged(project, batch, registry, branches);
  }
  // 기준 브랜치를 되돌린 뒤 reflog 만료와 gc로 기준 커밋이 저장소에서 정리됐다.
  {
    const project = newProject();
    put(path.join(project, 'next.txt'), 'next\n');
    fx.git(project, 'add', 'next.txt');
    fx.git(project, 'commit', '-q', '-m', 'next');
    const batch = reserved(project, ['A', 'B']);
    const { baseOid } = batchOf(project, batch.batchId);
    assert.equal(baseOid, headOf(project));
    const registry = registryBytes(project);
    fx.git(project, 'reset', '-q', '--hard', 'HEAD~1');
    fx.git(project, 'update-ref', '-d', 'ORIG_HEAD');
    fx.git(project, 'reflog', 'expire', '--expire=now', '--all');
    fx.git(project, 'gc', '-q', '--prune=now');
    assert.notEqual(spawnSync('git', ['cat-file', '-e', `${baseOid}^{commit}`], { cwd: project, env: fx.env, windowsHide: true }).status, 0);
    const branches = fx.git(project, 'branch', '--list');
    expectBlocked(runProvision(project, batch.request), 'base-changed');
    unchanged(project, batch, registry, branches);
  }
});

test('provision follow-up: a root that commits while reserved stays root-moved on the same request until its HEAD is back at the base commit', () => {
  const project = newProject();
  const batch = reserved(project, ['A', 'B'], { root: true });
  const { baseOid } = batchOf(project, batch.batchId);
  // 예약 중 루트가 독립 작업을 커밋했다.
  put(path.join(project, 'later.txt'), 'later\n');
  fx.git(project, 'add', 'later.txt');
  fx.git(project, 'commit', '-q', '-m', 'later');
  const later = headOf(project);
  const [root, worker] = batchOf(project, batch.batchId).spaces;
  // 루트의 기록·작업 트리·index는 두 보류 실행 모두에서 그대로다.
  const before = rootState(project);
  let registry = null;
  for (let run = 0; run < 2; run++) {
    const out = runProvision(project, batch.request);
    expectBlocked(out, 'space-blocked');
    assert.deepEqual(spaceRows(out), [['reserved', 'root-moved'], ['prepared', null]]);
    expectStored(project, batch.batchId, out);
    assert.deepEqual([branchOf(project), headOf(project)], ['main', later]);
    assert.deepEqual(rootState(project), before, `run ${run + 1}`);
    // root 공간은 승인 브랜치를 만들지 않는다. 두 번째 실행은 아무것도 쓰지 않는다.
    assert.equal(spaceTrace(project, root).branch, null);
    assert.deepEqual(spaceTrace(project, worker), preparedTrace(baseOid));
    if (registry) assert.deepEqual(registryBytes(project), registry);
    registry = registryBytes(project);
  }
  // 루트의 커밋은 기준 브랜치에 남기고 HEAD만 기준 커밋으로 옮기면 같은 요청으로 root 공간을 준비한다.
  fx.git(project, 'switch', '-q', '--detach', baseOid);
  const again = runProvision(project, batch.request);
  expectPrepared(again);
  expectStored(project, batch.batchId, again);
  assert.deepEqual([branchOf(project), headOf(project)], [root.branch, baseOid]);
  assert.equal(fx.git(project, 'rev-parse', 'main').trim(), later);
});

// ---------------------------------------------------------------------------------------------------------------------
// 안내 후속 보강: 준비 뒤 안내대로 중단된 워크트리를 Git으로 지운 뒤의 다시 실행, 놓인 ignore 파일을 지운 뒤 난 예외

test('provision guidance follow-up: an interrupted worktree removed with git worktree remove is created again on the kept approved branch', () => {
  // 안내: 잠겨 있으면 그 Git이 끝났는지 확인한 뒤 잠금을 풀고, 루트에서 `git worktree remove <경로>`로 지운다.
  // 무시 파일(놓인 `.memory`)은 묻지 않고 함께 지운다. 변경이 있어 거부되면 그 변경을 확인한 뒤 `--force`를 붙인다.
  // 승인 브랜치는 지우지 않는다.
  const labels = ['clean', 'unclean, removed with --force after the refusal', 'locked, unlocked before the removal',
    'records placed, removed without --force'];
  for (const label of labels) {
    const placed = label.startsWith('records');
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    killedAt(project, batch.request, placed ? { step: 'seed-placed', nth: 1 } : { step: 'worktree-added', nth: 1 });
    const [first, second] = batchOf(project, batch.batchId).spaces;
    const { baseOid } = batchOf(project, batch.batchId);
    assert.deepEqual(spaceTrace(project, first), { listed: true, branch: baseOid, folder: true, memory: placed, temps: [] }, label);
    // 제거와 다시 실행은 루트의 기록·작업 트리·index·HEAD를 바꾸지 않는다.
    const before = { ...rootState(project), head: headOf(project) };
    const refusedRemove = (...flags) => {
      const refused = spawnSync('git', ['worktree', 'remove', ...flags, first.path], { cwd: project, env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
      assert.ifError(refused.error);
      assert.notEqual(refused.status, 0, `${label} ${flags.join(' ')}`);
    };
    if (label.startsWith('unclean')) {
      put(path.join(first.path, 'note.txt'), 'left by the user\n');
      refusedRemove();
      assert.equal(fs.existsSync(path.join(first.path, 'note.txt')), true, label);
      fx.git(project, 'worktree', 'remove', '--force', first.path);
    } else if (label.startsWith('locked')) {
      // 잠긴 워크트리는 --force 한 번으로는 지워지지 않고, 잠금을 풀면 지워진다. 잠금은 작업 목록의 locked 줄로 보인다.
      fx.git(project, 'worktree', 'lock', '--reason', 'initializing', first.path);
      const lockLines = fx.git(project, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter(line => line.startsWith('locked'));
      assert.deepEqual(lockLines, ['locked initializing'], label);
      refusedRemove();
      refusedRemove('--force');
      assert.equal(fs.existsSync(first.path), true, label);
      fx.git(project, 'worktree', 'unlock', first.path);
      fx.git(project, 'worktree', 'remove', first.path);
    } else if (placed) {
      // 놓인 `.memory`는 Git이 무시하므로 변경으로 보이지 않고, --force 없이 함께 지워진다.
      assert.equal(fx.git(first.path, 'status', '--porcelain=v1', '--untracked-files=all'), '', label);
      fx.git(project, 'worktree', 'remove', first.path);
    } else {
      fx.git(project, 'worktree', 'remove', first.path);
    }
    // 작업 목록과 폴더는 없어지고 승인 브랜치는 baseOid에 남는다.
    assert.deepEqual(spaceTrace(project, first), { listed: false, branch: baseOid, folder: false, memory: false, temps: [] }, label);
    const again = runProvision(project, batch.request);
    expectPrepared(again);
    expectStored(project, batch.batchId, again);
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid), label);
    assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid), label);
    assert.equal(branchOf(first.path), first.branch, label);
    assert.equal(modeOf(first.path).mode, 'worker', label);
    assert.deepEqual({ ...rootState(project), head: headOf(project) }, before, label);
  }
});

test('provision guidance follow-up: a worktree whose folder alone was deleted stays space-changed until its record is cleaned up, then is created again', () => {
  // 안내: 폴더만 지웠으면 `git worktree prune`으로 남은 기록을 정리한다. 폴더 없는 다른 기록(prunable)도 있으면
  // 남길 기록을 `git worktree lock`으로 잠가 prune 대상에서 빼고, prune한 뒤 이때 잠근 기록만 푼다.
  for (const cleanup of ['prune', 'lock the other record']) {
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    killedAt(project, batch.request, { step: 'worktree-added', nth: 1 });
    const [first, second] = batchOf(project, batch.batchId).spaces;
    const { baseOid } = batchOf(project, batch.batchId);
    fs.rmSync(first.path, { recursive: true });
    // 남은 작업 목록 기록(prunable)이 승인 브랜치를 쓰고 있어 그 공간은 space-changed다. 다른 공간은 만든다.
    const stale = { listed: true, branch: baseOid, folder: false, memory: false, temps: [] };
    const out = runProvision(project, batch.request);
    expectBlocked(out, 'space-blocked');
    assert.deepEqual(spaceRows(out), [['preparing', 'space-changed'], ['prepared', null]], cleanup);
    expectStored(project, batch.batchId, out);
    assert.deepEqual(spaceTrace(project, first), stale, cleanup);
    assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid), cleanup);
    // 정리하지 않고 같은 요청을 다시 실행해도 같은 결과이고 아무것도 쓰지 않는다.
    const registry = registryBytes(project);
    const before = { ...rootState(project), head: headOf(project) };
    const repeat = runProvision(project, batch.request);
    expectBlocked(repeat, 'space-blocked');
    assert.deepEqual(spaceRows(repeat), [['preparing', 'space-changed'], ['prepared', null]], cleanup);
    assert.deepEqual(registryBytes(project), registry, cleanup);
    assert.deepEqual(spaceTrace(project, first), stale, cleanup);
    assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid), cleanup);
    assert.deepEqual({ ...rootState(project), head: headOf(project) }, before, cleanup);
    assert.deepEqual(leftovers(project), [], cleanup);
    // 안내대로 남은 기록을 정리하면 남은 승인 브랜치로 다시 만든다.
    if (cleanup === 'prune') {
      fx.git(project, 'worktree', 'prune');
    } else {
      // 폴더 없는 다른 작업 트리 기록도 prune 대상(prunable)이다. 잠그면 대상에서 빠지고, 잠근 것만 풀면 그 기록은 남는다.
      const other = path.join(fx.base, `${path.basename(project)}-other`);
      const otherBranch = `refs/heads/other-${path.basename(project)}`;
      fx.git(project, 'worktree', 'add', '-q', '-b', `other-${path.basename(project)}`, other, baseOid);
      fs.rmSync(other, { recursive: true });
      const listLines = () => fx.git(project, 'worktree', 'list', '--porcelain').split(/\r?\n/);
      const prunable = () => listLines().filter(line => line.startsWith('prunable')).length;
      assert.equal(prunable(), 2, cleanup);
      fx.git(project, 'worktree', 'lock', '--reason', 'kept by the user', other);
      assert.equal(prunable(), 1, cleanup);
      fx.git(project, 'worktree', 'prune');
      fx.git(project, 'worktree', 'unlock', other);
      assert.equal(prunable(), 1, cleanup);
      assert.equal(listLines().filter(line => line.startsWith('locked')).length, 0, cleanup);
      assert.equal(listLines().includes(`branch ${otherBranch}`), true, cleanup);
    }
    assert.deepEqual(spaceTrace(project, first), { ...stale, listed: false }, cleanup);
    const again = runProvision(project, batch.request);
    expectPrepared(again);
    expectStored(project, batch.batchId, again);
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid), cleanup);
    assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid), cleanup);
    assert.equal(branchOf(first.path), first.branch, cleanup);
    assert.equal(modeOf(first.path).mode, 'worker', cleanup);
    assert.deepEqual({ ...rootState(project), head: headOf(project) }, before, cleanup);
  }
});

test('provision guidance follow-up: an ignore file removed before the removal reports an error counts as removed', () => {
  // 지우기는 됐지만 그 뒤 오류가 났다. 다시 확인해 파일이 없으면 지운 것으로 본다. 새 기록을 두는 실행과, 이름을 바꾼 직후 멈춘 공간을 이어 가는 실행이다.
  for (const interrupted of [false, true]) {
    const label = interrupted ? 'resumed after seed-placed' : 'first run';
    const project = newProject();
    const batch = reserved(project, ['A', 'B']);
    if (interrupted) killedAt(project, batch.request, { step: 'seed-placed', nth: 1 });
    const [first, second] = batchOf(project, batch.batchId).spaces;
    const { baseOid } = batchOf(project, batch.batchId);
    const placed = interrupted ? seededHashes(first.path) : null;
    if (interrupted) assert.equal(fs.readFileSync(seedIgnoreOf(first.path), 'utf8'), '*\n', label);
    const target = seedIgnoreOf(first.path);
    let hit = false;
    const out = withFs('unlinkSync', original => (file, ...rest) => {
      const result = original(file, ...rest);
      if (file === target) {
        hit = true;
        throw Object.assign(new Error('EPERM: operation not permitted, unlink'), { code: 'EPERM' });
      }
      return result;
    }, () => runProvision(project, batch.request));
    assert.ok(hit, label);
    expectPrepared(out);
    expectStored(project, batch.batchId, out);
    assert.equal(fs.existsSync(target), false, label);
    assert.equal(seededFiles(first.path).includes('.gitignore'), false, label);
    if (placed) assert.deepEqual(seededHashes(first.path), Object.fromEntries(Object.entries(placed).filter(([name]) => name !== '.gitignore')), label);
    assert.deepEqual(spaceTrace(project, first), preparedTrace(baseOid), label);
    assert.deepEqual(spaceTrace(project, second), preparedTrace(baseOid), label);
    assert.equal(modeOf(first.path).mode, 'worker', label);
  }
});
