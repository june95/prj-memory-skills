import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';

// 승인한 배정의 예약(worktrees.md의 Assignment) 회귀. 모든 자료는 OS 임시 폴더의 격리 저장소에서만 만든다.
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helperSource = path.join(repository, '.agents/skills/memory-execute/references/worktrees.mjs');
const helperUrl = pathToFileURL(helperSource).href;
const { assign, propose, provision, inspect, write, status } = await import(helperUrl);

const id = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const integrationIdOf = batchId => hash(Buffer.from(`${batchId}\0integration`, 'utf8')).slice(0, 32);

const planX = '2026-01-01-demo';
const planY = '2026-01-02-other';
const phaseId = 'P01-core';
const key = (taskId, planId = planX) => ({ planId, phaseId, taskId });
const folderOf = (k, slug) => `phases/${k.planId}/${k.phaseId}/T${k.taskId.slice(-2)}-${slug}`;

/** Task 템플릿 형식의 task.md다. */
function taskDoc({ key: k, revision = 1, after = [] }) {
  return [
    `# Task: ${k.taskId} demo`, '',
    '## Metadata', '',
    `- Plan ID: ${k.planId}`, `- Phase ID: ${k.phaseId}`, `- Task ID: ${k.taskId}`, '- Type: test', '- Source: 테스트',
    `- Blueprint Revision: ${revision}`, '- Commit Policy: auto', '',
    '## Status: pending', '',
    '## Goal', '', '결과를 만든다.', '',
    '## Dependencies', '', ...(after.length ? after.map(link => `- [선행](${link}) — 순서.`) : ['- 없음']), '',
    '## Acceptance Criteria', '', '- [ ] AC1. 결과가 나온다.', '',
    '## Workflow', '',
    '| Stage | Applicability | Reason / Trigger | Status | Evidence |', '| :--- | :--- | :--- | :--- | :--- |',
    '| implementation | 필수 | 구현한다. | pending | 없음 |', '',
    '## Validation', '',
    '| Criteria | Command / Method | Cwd | Expected Result |', '| :--- | :--- | :--- | :--- |', '| AC1 | 확인 | 루트 | 통과 |', '',
    '## Progress', '', '- Next Step: 구현', '',
  ].join('\n');
}

const T = {
  A: { key: key('P01-T01'), slug: 'alpha', writes: ['src/a.js'] },
  B: { key: key('P01-T02'), slug: 'beta', writes: ['src/b.js'] },
  C: { key: key('P01-T03'), slug: 'gamma', writes: ['src/c.js'], after: ['../T01-alpha/task.md'] },
  D: { key: key('P01-T04'), slug: 'delta', writes: ['src/a.js'] },
  E: { key: key('P01-T05'), slug: 'epsilon', writes: ['src/e.js'] },
  F: { key: key('P01-T06'), slug: 'zeta', writes: ['src/f.js'] },
  G: { key: key('P01-T07'), slug: 'eta', writes: ['src/g.js'] },
  // 다른 Plan의 같은 번호다.
  Y: { key: key('P01-T01', planY), slug: 'other', writes: ['other/y.js'] },
};
const taskFolder = (project, name) => path.join(project, '.memory', ...folderOf(T[name].key, T[name].slug).split('/'));
const declare = name => ({ key: T[name].key, writes: T[name].writes, reads: [], contracts: [], integrationRequired: true });

// 별도 프로세스에서 배정을 부른다. once: 지정한 단계에서 강제 종료한다(touch가 있으면 그 단계에서 파일을 먼저 바꾸고, fail이 있으면 그 단계에서 실패를 일으킨다).
// race: 시작 신호에 맞춰 실행하고 경합을 기록한다. denyRegistry는 이 요청의 registry 교체만 거부한다.
const runnerSource = `
import fs from 'node:fs';
import path from 'node:path';
const [helperUrl, configFile] = process.argv.slice(2);
const { assign, status } = await import(helperUrl);
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (config.mode === 'once') {
  const hooks = { onStep(name, detail) {
    if (config.touch && name === config.touch.step) fs.writeFileSync(config.touch.file, config.touch.text);
    const fail = config.fail;
    if (fail && name === fail.step && (fail.path === undefined || detail?.path === fail.path)) throw new Error('injected failure');
    const kill = config.kill;
    if (kill && name === kill.step && (kill.path === undefined || detail?.path === kill.path)) process.kill(process.pid, 'SIGKILL');
  } };
  process.stdout.write(JSON.stringify(assign(['assign', config.project, config.request], hooks)));
} else {
  const { operationId } = JSON.parse(fs.readFileSync(config.request, 'utf8'));
  const control = path.join(config.project, '.memory', 'worktrees');
  const registry = path.join(control, 'registry.json');
  const pending = path.join(control, '.registry.json.' + operationId + '.pending');
  const rename = fs.renameSync;
  let step = null, registryError = null, registryAttempts = 0;
  // 계속 거부할 때는 시계를 멈춰, 컴퓨터가 느려도 250ms 안에서 다시 하는 횟수가 같다.
  if (config.denyRegistry) { const now = performance.now(); performance.now = () => now; }
  // 실제 교체가 거부된 위치는 assign이 write-failed로 변환하기 전에 이 자식에서만 관찰한다.
  fs.renameSync = (from, to) => {
    if (from !== pending || to !== registry) return rename(from, to);
    registryAttempts++;
    try {
      if (config.denyRegistry) throw Object.assign(new Error('denied'), { code: 'EPERM' });
      return rename(from, to);
    } catch (error) {
      registryError ??= error.code ?? 'unknown';
      throw error;
    }
  };
  let out, busy = 0, unreadable = 0;
  try {
    while (!fs.existsSync(config.go)) sleep(2);
    // busy와 판독 중 변경만 재시도한다. write-failed는 첫 결과를 그대로 돌려준다.
    for (let i = 0; i < 400; i++) {
      step = null;
      out = assign(['assign', config.project, config.request], { onStep(name) { step = name; } });
      if (out.result.status === 'busy') busy++;
      else if (out.result.status === 'error' && out.result.reason === 'unreadable-control') unreadable++;
      else break;
      sleep(5 + Math.floor(Math.random() * 20));
    }
  } finally { fs.renameSync = rename; }

  let writeFailure;
  if (out.result.reason === 'write-failed') {
    const { generation, lock, journal } = status(['status', config.project]).result;
    writeFailure = {
      step, registryAttempts, registryError, generation,
      owner: lock && (lock.operationId === operationId ? lock.owner : 'other'),
      journal: journal && (journal.operationId === operationId ? journal.step : 'other'),
    };
  }
  process.stdout.write(JSON.stringify({ ...out, busy, unreadable, writeFailure }));
}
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
    return result.stdout;
  };
}

before(() => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const base = fs.realpathSync.native(ownedTemp(path.join(parent, 'grill-worktree-assignment-')));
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

/** 제어 폴더가 없는 새 저장소(기존 단일 흐름)와 그 `.memory`의 Task들이다. */
function newProject(name = `repo${++fx.counter}`) {
  const dir = path.join(fx.base, name);
  fs.mkdirSync(dir);
  fx.git(dir, 'init', '-q');
  put(path.join(dir, '.gitignore'), '/.memory/\n');
  put(path.join(dir, 'README.md'), 'fixture\n');
  fx.git(dir, 'add', '.gitignore', 'README.md');
  fx.git(dir, 'commit', '-q', '-m', 'init');
  const memory = path.join(dir, '.memory');
  put(path.join(memory, 'current.md'), '# Current\n\n- Active Task: 없음\n');
  for (const plan of [planX, planY]) put(path.join(memory, 'phases', plan, phaseId, 'phase.md'), '# Phase: P01 core\n');
  for (const name of Object.keys(T)) put(path.join(taskFolder(dir, name), 'task.md'), taskDoc(T[name]));
  return dir;
}

function requestFile(value) {
  const file = path.join(fx.requests, `r${++fx.counter}.json`);
  put(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}

const spacesFolder = project => path.join(path.dirname(project), `${path.basename(project)}.worktrees`);

/** 제안을 만들고 그 후보 묶음 전체로 배정 요청(approval null)을 만든다. placement를 주면 명시 분리 요청이다. */
function plan(project, names, { batchId = id(), rootId = id(), generated = [], tasks = names.map(declare), placement } = {}) {
  const proposal = { batchId, base: 'main', generated, tasks, ...placement && { placement } };
  const out = propose(['propose', project, requestFile({ version: 1, ...proposal })]);
  assert.equal(out.result.status, 'proposed', JSON.stringify(out.result));
  const spaces = out.result.streams.filter(stream => stream.state === 'candidate').map(stream => ({
    role: 'worker', path: stream.space.path, branch: stream.space.branch,
    tasks: stream.tasks.map(task => ({ key: task.key, revision: task.revision, contractHash: task.contractHash })),
    disposable: false, autoRemove: false, cleanupApproval: null,
  }));
  spaces.push({ role: 'integration', path: path.join(spacesFolder(project), batchId, integrationIdOf(batchId)), branch: `prj/integration/${batchId}`,
    tasks: [], disposable: false, autoRemove: false, cleanupApproval: null });
  return { version: 1, operationId: id(), rootId, proposal, baseOid: out.result.base.oid, proposalHash: out.result.proposalHash, spaces, approval: null,
    streams: out.result.streams };
}

/** 요청 파일에 넣을 값이다(테스트용 streams는 뺀다). */
const body = request => { const { streams, ...rest } = request; return rest; };
const runAssign = (project, request, hooks) => assign(['assign', project, requestFile(body(request))], hooks);
const approve = (request, fingerprint, evidence = '사용자: 이번 묶음의 전체 표와 지문을 보고 승인함') =>
  ({ ...request, approval: { evidence, fingerprint, checkedAt: '2026-12-17T17:30:00+09:00' } });

function ready(project, request) {
  const out = runAssign(project, request);
  assert.equal(out.exit, 0, JSON.stringify(out.result));
  assert.equal(out.result.status, 'ready', JSON.stringify(out.result));
  return out.result.fingerprint;
}

/** 확인한 지문으로 승인해 기록한다. */
function reserve(project, request) {
  const approved = approve(request, ready(project, request));
  const out = runAssign(project, approved);
  assert.equal(out.result.status, 'reserved', JSON.stringify(out.result));
  assert.equal(out.exit, 0);
  return { approved, out };
}

const registryOf = project => JSON.parse(fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json'), 'utf8'));
const ledgerOf = project => JSON.parse(fs.readFileSync(path.join(project, '.memory', 'worktrees', 'applied.json'), 'utf8'));
const modeOf = project => inspect(['inspect', project]).result;

function configValues(project) {
  const result = spawnSync('git', ['config', '--local', '--get-all', 'prjMemory.repositoryId'], { cwd: project, env: fx.env, encoding: 'utf8', windowsHide: true });
  assert.ifError(result.error);
  return result.status === 1 ? [] : result.stdout.trim().split('\n');
}

/** 바뀌면 안 되는 상태다. `.memory` 파일 지문, 브랜치·참조, 워크트리 목록, 저장소 ID 설정, 작업 공간 폴더 유무다. */
function state(project) {
  const files = {};
  (function walk(directory) {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) { files[path.relative(project, file) + path.sep] = 'dir'; walk(file); }
      else files[path.relative(project, file)] = hash(fs.readFileSync(file));
    }
  })(path.join(project, '.memory'));
  return {
    files,
    refs: fx.git(project, 'for-each-ref', '--format=%(refname) %(objectname)'),
    worktrees: fx.git(project, 'worktree', 'list', '--porcelain'),
    config: configValues(project),
    spaces: fs.existsSync(spacesFolder(project)),
  };
}

/** 제어 폴더에 남으면 안 되는 중간 항목과 `.memory`의 최초 등록 임시 폴더다. */
function leftovers(project) {
  const memory = path.join(project, '.memory');
  const control = path.join(memory, 'worktrees');
  const names = fs.existsSync(control) ? fs.readdirSync(control) : [];
  return [
    ...names.filter(name => name === 'writer.lock' || name.startsWith('takeover-') || name.endsWith('.pending') || name.endsWith('.tmp')),
    ...fs.readdirSync(memory).filter(name => name.startsWith('.worktrees.') || name.endsWith('.tmp')),
  ];
}

function expectBlocked(out, reason, changes) {
  assert.equal(out.exit, 1, JSON.stringify(out.result));
  assert.deepEqual([out.result.status, out.result.reason], ['blocked', reason], JSON.stringify(out.result));
  assert.equal(out.result.fingerprint, null);
  assert.deepEqual(out.result.spaces, []);
  if (changes) assert.deepEqual(out.result.changes.map(item => item.code), changes, JSON.stringify(out.result.changes));
}

/** 승인 기록(첫 배정)으로 루트를 만든다. B와 Y를 예약한다. */
function rootProject() {
  const project = newProject();
  const first = plan(project, ['B', 'Y']);
  reserve(project, first);
  return { project, rootId: first.rootId };
}

// ---------------------------------------------------------------------------------------------------------------------
// AC1: 확인한 묶음만 한 번 예약한다

test('a check without approval is ready with the fingerprint and writes nothing, not even the control folder', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B', 'Y']);
  const before = state(project);
  const out = runAssign(project, request);
  assert.equal(out.exit, 0);
  const { result } = out;
  assert.deepEqual(Object.keys(result), ['status', 'reason', 'batchId', 'fingerprint', 'generation', 'operation', 'spaces', 'changes']);
  assert.equal(result.status, 'ready');
  assert.equal(result.batchId, request.proposal.batchId);
  assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(result.generation, null);
  assert.deepEqual(result.changes, []);
  assert.deepEqual(result.spaces.map(space => [space.role, space.tasks.map(task => task.taskId)]),
    [['worker', ['P01-T01']], ['worker', ['P01-T02']], ['worker', ['P01-T01']], ['integration', []]]);
  assert.equal(result.spaces[3].workspaceId, integrationIdOf(request.proposal.batchId));
  assert.deepEqual(state(project), before);
  assert.equal(modeOf(project).mode, 'single');
  // 같은 표는 같은 지문이다. 지문은 기록할 표 전체(경로·브랜치·정리 선택 포함)에 묶인다.
  assert.equal(runAssign(project, { ...request, operationId: id() }).result.fingerprint, result.fingerprint);
  const moved = structuredClone(body(request));
  moved.spaces[0].path = path.join(spacesFolder(project), 'elsewhere');
  assert.notEqual(runAssign(project, moved).result.fingerprint, result.fingerprint);
  const disposable = structuredClone(body(request));
  disposable.spaces[1].disposable = true;
  assert.notEqual(runAssign(project, disposable).result.fingerprint, result.fingerprint);
  assert.deepEqual(state(project), before);
});

test('the exact approval records the whole batch once as the first registration and creates no branch or worktree', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B', 'Y']);
  const fingerprint = ready(project, request);
  const before = state(project);
  const out = runAssign(project, approve(request, fingerprint));
  assert.equal(out.exit, 0, JSON.stringify(out.result));
  assert.deepEqual([out.result.status, out.result.reason, out.result.fingerprint, out.result.generation], ['reserved', null, fingerprint, 0]);
  const registry = registryOf(project);
  assert.deepEqual(Object.keys(registry), ['version', 'rootId', 'rootPath', 'commonDir', 'repositoryId', 'generation', 'batches']);
  assert.equal(registry.rootId, request.rootId);
  assert.equal(registry.rootPath, project);
  assert.equal(registry.commonDir, fs.realpathSync.native(path.join(project, '.git')));
  assert.deepEqual(configValues(project), [registry.repositoryId]);
  assert.equal(registry.generation, 0);
  assert.equal(registry.batches.length, 1);
  const [batch] = registry.batches;
  assert.deepEqual(Object.keys(batch), ['batchId', 'baseRef', 'baseOid', 'proposalHash', 'approval', 'spaces']);
  assert.equal(batch.baseRef, 'refs/heads/main');
  assert.equal(batch.baseOid, request.baseOid);
  assert.deepEqual(batch.approval, approve(request, fingerprint).approval);
  for (const [index, space] of batch.spaces.entries()) {
    assert.deepEqual(Object.keys(space), ['workspaceId', 'role', 'path', 'branch', 'tasks', 'disposable', 'autoRemove', 'cleanupApproval', 'state']);
    assert.equal(space.state, 'reserved');
    assert.equal(space.path, request.spaces[index].path);
    assert.equal(space.branch, request.spaces[index].branch);
  }
  // Task 항목은 다시 계산한 제안 결과 그대로다(선행·쓰기 범위·통합 필요 포함).
  const candidates = request.streams.filter(stream => stream.state === 'candidate');
  assert.deepEqual(batch.spaces.slice(0, -1).map(space => space.tasks), candidates.map(stream => stream.tasks));
  assert.deepEqual(batch.spaces.slice(0, -1).map(space => space.workspaceId), candidates.map(stream => stream.space.workspaceId));
  assert.deepEqual(batch.spaces.at(-1).tasks, []);
  assert.deepEqual(ledgerOf(project).operations.map(item => [item.operationId, item.record]), [[request.operationId, null]]);
  assert.deepEqual(leftovers(project), []);
  // 바뀐 것은 제어 폴더와 저장소 ID 설정뿐이다. 브랜치·워크트리·작업 공간 폴더·current·Task 기록은 그대로다.
  const after = state(project);
  assert.deepEqual(Object.keys(after.files).filter(name => !name.startsWith(path.join('.memory', 'worktrees'))).sort(),
    Object.keys(before.files).sort());
  for (const [name, digest] of Object.entries(before.files)) assert.equal(after.files[name], digest, name);
  assert.deepEqual([after.refs, after.worktrees, after.spaces], [before.refs, before.worktrees, false]);
  assert.deepEqual(modeOf(project), { mode: 'root', rootId: request.rootId, workspaceId: request.rootId, reason: null });
});

test('the same request again returns the same reservation and writes nothing; a new operation with the same content too', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const { approved, out } = reserve(project, request);
  const before = state(project);
  for (const again of [approved, { ...approved, operationId: id() }]) {
    const repeat = runAssign(project, again);
    assert.deepEqual(repeat, out);
    assert.deepEqual(state(project), before);
  }
  assert.equal(registryOf(project).batches.length, 1);
});

test('approvals of another table, another batch or a design decision are not this approval', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const fingerprint = ready(project, request);
  const before = state(project);
  // 다른 묶음의 승인 지문, 설계 결정만 옮긴 승인, 경로를 바꾼 표의 지문은 이 표의 지문과 다르다.
  const other = plan(project, ['E', 'F']);
  const otherFingerprint = ready(project, other);
  const moved = structuredClone(body(request));
  moved.spaces[1].path = path.join(spacesFolder(project), 'moved');
  const movedFingerprint = runAssign(project, moved).result.fingerprint;
  for (const [approval, evidence] of [[otherFingerprint, '다른 묶음 승인'], ['0'.repeat(64), '설계 결정 D04 승인'], [movedFingerprint, '바뀐 표 승인']]) {
    expectBlocked(runAssign(project, approve(request, approval, evidence)), 'approval-mismatch', []);
  }
  // 승인한 표와 다른 표를 같은 지문으로 보내도 기록하지 않는다.
  expectBlocked(runAssign(project, approve(moved, fingerprint)), 'approval-mismatch');
  assert.deepEqual(state(project), before);
});

test('a table with only part of the candidate groups is refused; a new proposal for the approved part is recorded', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B', 'Y']);
  const before = state(project);
  // 사용자가 앞 두 묶음만 승인했다. 그 두 묶음만 담은 표는 지금 제안과 다르다.
  const partial = structuredClone(body(request));
  partial.spaces.splice(2, 1);
  const out = runAssign(project, approve(partial, '1'.repeat(64)));
  expectBlocked(out, 'proposal-changed', ['table']);
  assert.deepEqual(out.result.changes[0].keys, [T.Y.key]);
  assert.deepEqual(state(project), before);
  // 승인 범위로 제안을 다시 만들고 새 표로 다시 묻는다.
  const narrowed = plan(project, ['A', 'B']);
  reserve(project, narrowed);
  assert.deepEqual(registryOf(project).batches[0].spaces.flatMap(space => space.tasks.map(task => task.key.taskId)), ['P01-T01', 'P01-T02']);
});

test('CLI prints one JSON line with exit 0 for ready and 1 for a refused request', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const run = value => spawnSync(process.execPath, [helperSource, 'assign', project, requestFile(body(value))],
    { env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const ok = run(request);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim().split('\n').length, 1);
  assert.equal(JSON.parse(ok.stdout).status, 'ready');
  const refused = run(approve(request, '0'.repeat(64)));
  assert.equal(refused.status, 1);
  assert.equal(JSON.parse(refused.stdout).reason, 'approval-mismatch');
});

// ---------------------------------------------------------------------------------------------------------------------
// AC2: 경합과 제안 변경 시 기존 배정을 유지한다

/** 경쟁 실패 로그에는 경로·요청 식별자·승인 자료 대신 두 실행의 경과만 남긴다. */
function raceReport(results) {
  return JSON.stringify(results.map(({ exit, result, busy, unreadable, writeFailure }) => ({
    exit, status: result.status, reason: result.reason, busy, unreadable, writeFailure,
  })));
}

/** race 모드 실행기 둘을 같은 신호로 시작하고 결과를 모은다. */
async function race(project, requests) {
  const go = path.join(fx.requests, `go${++fx.counter}`);
  const children = requests.map(request => {
    const config = path.join(fx.requests, `c${++fx.counter}.json`);
    put(config, JSON.stringify({ mode: 'race', project, request: requestFile(body(request)), go }));
    const child = spawn(process.execPath, [fx.runner, helperUrl, config], { env: fx.env, windowsHide: true });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', code => resolve({ code, out }));
    });
  });
  sleep(300);
  fs.mkdirSync(go);
  const results = await Promise.all(children);
  return results.map(({ code, out }) => { assert.notEqual(out, '', `runner exited ${code} without output`); return JSON.parse(out); });
}

test('two first registrations started together: exactly one is recorded, the other sees the new root and changes nothing', async () => {
  const project = newProject();
  const one = plan(project, ['A', 'B']);
  const two = plan(project, ['A', 'E']);
  const requests = [approve(one, ready(project, one)), approve(two, ready(project, two))];
  const results = await race(project, requests);
  const report = raceReport(results);
  const statuses = results.map(out => out.result.status).sort();
  assert.deepEqual(statuses, ['blocked', 'reserved'], report);
  const loser = results.find(out => out.result.status === 'blocked');
  assert.equal(loser.result.reason, 'root-changed', report);
  const winner = results.findIndex(out => out.result.status === 'reserved');
  const registry = registryOf(project);
  assert.equal(registry.rootId, requests[winner].rootId);
  assert.deepEqual(registry.batches.map(batch => batch.batchId), [requests[winner].proposal.batchId]);
  assert.equal(registry.generation, 0);
  assert.deepEqual(configValues(project), [registry.repositoryId]);
  assert.deepEqual(leftovers(project), []);
});

test('two batches claiming the same Task at the root: only one owns it; the other is held and the registry keeps one record', async () => {
  const { project, rootId } = rootProject();
  const one = plan(project, ['A', 'E'], { rootId });
  const two = plan(project, ['A', 'F'], { rootId });
  const requests = [approve(one, ready(project, one)), approve(two, ready(project, two))];
  const results = await race(project, requests);
  const report = raceReport(results);
  assert.deepEqual(results.map(out => out.result.status).sort(), ['blocked', 'reserved'], report);
  const loser = results.find(out => out.result.status === 'blocked');
  assert.equal(loser.result.reason, 'proposal-changed');
  assert(loser.result.changes.some(item => item.code === 'held' && item.values.includes('already-assigned')), report);
  const registry = registryOf(project);
  assert.equal(registry.generation, 1);
  const owners = registry.batches.flatMap(batch => batch.spaces.flatMap(space => space.tasks.map(task => task.key)))
    .filter(k => k.planId === planX && k.taskId === 'P01-T01');
  assert.equal(owners.length, 1);
  assert.deepEqual(leftovers(project), []);
});

test('the same number in another plan is an independent key; the assigned key and its shared path wait', () => {
  const { project, rootId } = rootProject();
  // 첫 배정에는 다른 Plan의 P01-T01(Y)이 있다. 이 Plan의 P01-T01(A)은 따로 예약할 수 있다.
  const independent = plan(project, ['A', 'E'], { rootId });
  reserve(project, independent);
  // 이미 예약된 키와 그 쓰기 경로를 함께 쓰는 Task는 다시 제안해도 후보가 아니다.
  const repeat = propose(['propose', project, requestFile({ version: 1, batchId: id(), base: 'main', generated: [], tasks: [declare('A'), declare('D'), declare('F')] })]);
  assert.deepEqual(repeat.result.held.map(item => [item.key.taskId, item.reasons]), [['P01-T01', ['already-assigned']]]);
  assert.equal(repeat.result.streams.find(stream => stream.tasks[0].key.taskId === 'P01-T04').state, 'waiting');
});

test('a table computed before another batch took a shared path is refused and leaves the registry as it was', () => {
  const { project, rootId } = rootProject();
  const first = plan(project, ['A', 'E'], { rootId });
  const later = plan(project, ['D', 'F'], { rootId });
  const laterApproved = approve(later, ready(project, later));
  reserve(project, first);
  const before = state(project);
  const out = runAssign(project, laterApproved);
  expectBlocked(out, 'proposal-changed');
  const codes = out.result.changes.map(item => item.code);
  assert(codes.includes('proposal') && codes.includes('waiting'), JSON.stringify(out.result.changes));
  assert.deepEqual(out.result.changes.find(item => item.code === 'waiting').keys, [T.D.key]);
  assert.deepEqual(state(project), before);
});

test('a moved base, a changed Revision or contract and a same batch id with other content change nothing', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const approved = approve(request, ready(project, request));
  const before = state(project);
  // 기준 브랜치가 움직였다.
  put(path.join(project, 'NEXT.md'), 'next\n');
  fx.git(project, 'add', 'NEXT.md');
  fx.git(project, 'commit', '-q', '-m', 'next');
  const moved = runAssign(project, approved);
  expectBlocked(moved, 'proposal-changed');
  assert.deepEqual(moved.result.changes.find(item => item.code === 'base').values, [fx.git(project, 'rev-parse', 'main').trim()]);
  fx.git(project, 'reset', '-q', '--hard', request.baseOid);
  // Revision이 바뀌면 계약 지문도 바뀐다.
  const file = path.join(taskFolder(project, 'B'), 'task.md');
  const original = fs.readFileSync(file);
  put(file, taskDoc({ ...T.B, revision: 2 }));
  const revised = runAssign(project, approved);
  expectBlocked(revised, 'proposal-changed', ['proposal', 'revision', 'contract']);
  assert.deepEqual(revised.result.changes.find(item => item.code === 'revision').keys, [T.B.key]);
  put(file, original.toString().replace('결과를 만든다.', '다른 결과를 만든다.'));
  expectBlocked(runAssign(project, approved), 'proposal-changed', ['proposal', 'contract']);
  fs.writeFileSync(file, original);
  assert.deepEqual(state(project), before);
  // 기록한 뒤 같은 batchId의 다른 내용은 batch-conflict다.
  reserve(project, request);
  const recorded = state(project);
  const changedEvidence = { ...approved, approval: { ...approved.approval, evidence: '다른 답변' } };
  expectBlocked(runAssign(project, changedEvidence), 'batch-conflict');
  expectBlocked(runAssign(project, { ...body(request), approval: null }), 'batch-conflict');
  assert.deepEqual(state(project), recorded);
});

test('a Task with an unresolved commit intent is not reserved', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  put(path.join(taskFolder(project, 'B'), 'work', 'commit-intent.json'), '{}\n');
  const before = state(project);
  const out = runAssign(project, request);
  expectBlocked(out, 'intent-unresolved', ['intent']);
  assert.deepEqual(out.result.changes[0].keys, [T.B.key]);
  assert.deepEqual(state(project), before);
});

test('a change found again under the lock rolls a first registration back to the single flow', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const approved = approve(request, ready(project, request));
  const before = state(project);
  const file = path.join(taskFolder(project, 'A'), 'task.md');
  const original = fs.readFileSync(file);
  const out = assign(['assign', project, requestFile(body(approved))], { onStep(name) { if (name === 'locked') put(file, taskDoc({ ...T.A, revision: 3 })); } });
  expectBlocked(out, 'proposal-changed');
  fs.writeFileSync(file, original);
  assert.deepEqual(state(project), before);
  assert.equal(modeOf(project).mode, 'single');
});

test('a change found again under the root lock releases the lock and keeps the registry', () => {
  const { project, rootId } = rootProject();
  const request = plan(project, ['A', 'E'], { rootId });
  const approved = approve(request, ready(project, request));
  const before = state(project);
  const file = path.join(taskFolder(project, 'E'), 'task.md');
  const original = fs.readFileSync(file);
  const out = assign(['assign', project, requestFile(body(approved))], { onStep(name) { if (name === 'locked') put(file, taskDoc({ ...T.E, revision: 4 })); } });
  expectBlocked(out, 'proposal-changed');
  fs.writeFileSync(file, original);
  assert.deepEqual(state(project), before);
  reserve(project, request);
});

// ---------------------------------------------------------------------------------------------------------------------
// 명시 분리 요청: 묶음 하나를 작업 공간 하나로 예약한다. 요청 방식은 승인한 제안에 묶인다

const separate = { placement: 'separate' };
/** 요청 방식만 바꾼 제안 요청이다. 명시 분리면 선택을 빼고, 자동이면 더한다. */
const otherMode = ({ placement, ...proposal }) => placement ? proposal : { ...proposal, ...separate };
/** 적용 원장의 요청 지문을 정해진 키 순서로 다시 만든다. 자동 요청의 지문은 앞선 버전이 남긴 기록과 같아야 한다. */
function ledgerPrint({ rootId, proposal, baseOid, proposalHash, spaces, approval }) {
  const { batchId, base, generated, tasks, placement } = proposal;
  return hash(JSON.stringify({ version: 1, rootId, proposal: { batchId, base, generated, tasks, ...placement && { placement } }, baseOid, proposalHash,
    spaces, approval }));
}

test('one explicitly separated stream is checked without writes, needs its own approval and is reserved once with the existing record format', () => {
  const project = newProject();
  // C는 A의 후속이라 묶음이 하나다. 자동 요청은 제안하지 않으므로 배정할 표도 없다.
  const automatic = propose(['propose', project, requestFile({ version: 1, batchId: id(), base: 'main', generated: [], tasks: ['A', 'C'].map(declare) })]);
  assert.deepEqual([automatic.result.status, automatic.result.reason], ['none', 'single-stream']);
  const request = plan(project, ['A', 'C'], separate);
  assert.deepEqual(request.spaces.map(space => [space.role, space.tasks.map(task => task.key)]), [['worker', [T.A.key, T.C.key]], ['integration', []]]);
  const before = state(project);
  const fingerprint = ready(project, request);
  // 분리해 달라는 요청을 승인으로 옮겨도 표의 지문이 없으면 기록하지 않는다.
  expectBlocked(runAssign(project, approve(request, request.proposalHash, '사용자: 별도 워크트리에서 진행해 줘')), 'approval-mismatch', []);
  assert.deepEqual(state(project), before);

  const approved = approve(request, fingerprint);
  const out = runAssign(project, approved);
  assert.deepEqual([out.exit, out.result.status, out.result.fingerprint, out.result.generation], [0, 'reserved', fingerprint, 0], JSON.stringify(out.result));
  const { batches } = registryOf(project);
  assert.equal(batches.length, 1);
  assert.deepEqual(Object.keys(batches[0]), ['batchId', 'baseRef', 'baseOid', 'proposalHash', 'approval', 'spaces']);
  assert.deepEqual(batches[0].spaces.map(space => [space.role, space.state, space.path, space.branch, space.tasks]), [
    ['worker', 'reserved', request.streams[0].space.path, request.streams[0].space.branch, request.streams[0].tasks],
    ['integration', 'reserved', request.spaces[1].path, request.spaces[1].branch, []]]);
  assert.deepEqual(ledgerOf(project).operations, [{ operationId: request.operationId, fingerprint: ledgerPrint(body(approved)), record: null }]);
  const recorded = state(project);
  assert.deepEqual([recorded.refs, recorded.worktrees, recorded.spaces], [before.refs, before.worktrees, false]);
  // 같은 요청과 같은 내용의 새 실행은 같은 예약이다. 승인 없는 확인은 기록한 예약의 성공이 아니다.
  for (const again of [approved, { ...approved, operationId: id() }]) assert.deepEqual(runAssign(project, again), out);
  expectBlocked(runAssign(project, request), 'batch-conflict');
  // 같은 대상을 다시 고르면 새로 예약하지 않고 배정된 공간을 알린다.
  const again = propose(['propose', project, requestFile({ version: 1, batchId: id(), base: 'main', generated: [], tasks: [declare('A'), declare('C')], ...separate })]);
  assert.deepEqual([again.result.status, again.result.reason], ['none', 'no-candidates']);
  assert.deepEqual(again.result.held.map(item => item.evidence.find(found => found.code === 'already-assigned').values),
    [[batches[0].spaces[0].workspaceId], [batches[0].spaces[0].workspaceId]]);
  assert.deepEqual(state(project), recorded);
});

test('a folder and branch the user chose for the separated stream are approved with the table and recognised again', () => {
  const { project, rootId } = rootProject();
  const request = plan(project, ['A'], { rootId, ...separate });
  const chosen = structuredClone(request);
  chosen.spaces[0].path = path.join(fx.base, `chosen${++fx.counter}`);
  chosen.spaces[0].branch = 'work/alpha';
  assert.notEqual(ready(project, chosen), ready(project, request));
  const { approved, out } = reserve(project, chosen);
  const [space] = registryOf(project).batches[1].spaces;
  assert.deepEqual([space.path, space.branch], [chosen.spaces[0].path, 'work/alpha']);
  const recorded = state(project);
  assert.deepEqual(runAssign(project, { ...approved, operationId: id() }), out);
  // 기본 경로의 표는 같은 배정이 아니다.
  expectBlocked(runAssign(project, { ...approved, operationId: id(), spaces: request.spaces }), 'batch-conflict');
  assert.deepEqual(state(project), recorded);
});

test('a changed request mode is refused before and after the reservation is recorded, for one stream and for several', () => {
  for (const names of [['A', 'C'], ['A', 'B']]) for (const mode of names[1] === 'C' ? [separate] : [separate, {}]) {
    const project = newProject();
    const batchId = id(), rootId = id();
    const request = plan(project, names, { batchId, rootId, ...mode });
    const approved = approve(request, ready(project, request));
    const before = state(project);
    // 표와 제안 지문은 그대로 두고 선택만 바꿨다.
    const switched = { ...approved, proposal: otherMode(approved.proposal) };
    const refused = runAssign(project, switched);
    expectBlocked(refused, 'proposal-changed', ['proposal']);
    if (names[1] === 'C') assert.deepEqual(refused.result.changes[0].values, ['none', 'single-stream']);
    else {
      // 다른 방식으로 만든 같은 표는 지문이 달라, 앞선 승인을 옮길 수 없다.
      const other = plan(project, names, { batchId, rootId, ...separate, ...mode.placement && { placement: undefined } });
      assert.deepEqual(other.spaces, request.spaces);
      assert.notEqual(other.proposalHash, request.proposalHash);
      expectBlocked(runAssign(project, approve(other, approved.approval.fingerprint)), 'approval-mismatch', []);
    }
    assert.deepEqual(state(project), before);

    assert.equal(runAssign(project, approved).result.status, 'reserved');
    assert.equal(ledgerOf(project).operations[0].fingerprint, ledgerPrint(body(approved)));
    const recorded = state(project);
    for (const operationId of [approved.operationId, id()]) expectBlocked(runAssign(project, { ...switched, operationId }), 'batch-conflict');
    assert.deepEqual(state(project), recorded);
    assert.equal(runAssign(project, approved).result.status, 'reserved');
  }
});

test('a recorded batch whose task entry was changed is a conflict for a request of either mode, and an intact one keeps its answer', () => {
  const damages = [
    ['writes', item => { item.writes.push('src/z.js'); }], ['reads', item => { item.reads.push('docs/'); }],
    ['contracts', item => { item.contracts.push('api:z'); }], ['after', item => { item.after.push(T.E.key); }],
    ['integrationRequired', item => { item.integrationRequired = false; }], ['an unknown key', item => { item.note = 'x'; }],
    ['generated', item => { item.generated.push('src/z.js'); }], ['no generated', item => { delete item.generated; }], ['no after', item => { delete item.after; }],
  ];
  for (const [names, mode] of [[['A', 'C'], separate], [['A', 'B'], separate], [['A', 'B'], {}]]) {
    const project = newProject();
    const { approved, out } = reserve(project, plan(project, names, mode));
    const switched = { ...approved, proposal: otherMode(approved.proposal) };
    const file = path.join(project, '.memory', 'worktrees', 'registry.json');
    const intact = fs.readFileSync(file);
    const requests = [approved, switched].flatMap(request => [request, { ...request, operationId: id() }]);
    for (const [label, change] of damages) {
      const value = JSON.parse(intact);
      change(value.batches[0].spaces[0].tasks[0]);
      fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
      const before = state(project);
      for (const request of requests) {
        const refused = runAssign(project, request);
        assert.deepEqual([refused.exit, refused.result.status, refused.result.reason], [1, 'blocked', 'batch-conflict'],
          [names, mode.placement ?? 'automatic', request.proposal.placement ?? 'automatic', label].join(' '));
      }
      assert.deepEqual(state(project), before, label);
    }
    fs.writeFileSync(file, intact);
    assert.deepEqual(runAssign(project, approved), out);
    expectBlocked(runAssign(project, switched), 'batch-conflict');
  }
});

test('the root role and a partial, reordered, split or moved table are refused for one separated stream', () => {
  const project = newProject();
  const request = plan(project, ['A', 'C'], separate);
  const approved = body(approve(request, ready(project, request)));
  const before = state(project);
  const variant = change => { const value = structuredClone(approved); change(value); return runAssign(project, value); };
  const asRoot = value => { value.spaces[0] = { ...value.spaces[0], role: 'root', path: project, branch: `prj/task/${value.proposal.batchId}/${value.rootId}` }; };
  for (const out of [variant(asRoot), variant(value => { asRoot(value); value.approval = null; }), variant(value => { value.spaces.shift(); })]) {
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'invalid', 'request'], JSON.stringify(out.result));
  }
  expectBlocked(variant(value => { value.spaces[0].tasks.pop(); }), 'proposal-changed', ['table']);
  expectBlocked(variant(value => { value.spaces[0].tasks.reverse(); }), 'proposal-changed', ['table']);
  expectBlocked(variant(value => {
    const [space] = value.spaces;
    value.spaces.unshift({ ...space, tasks: [space.tasks.shift()], path: space.path + '-first', branch: space.branch + '-first' });
  }), 'proposal-changed', ['table']);
  expectBlocked(variant(value => { value.spaces[0].path += '-moved'; }), 'approval-mismatch', []);
  expectBlocked(variant(value => { value.spaces[0].branch += '-moved'; }), 'approval-mismatch', []);
  // 고른 Task를 줄인 요청은 앞선 제안 지문과 맞지 않는다.
  expectBlocked(variant(value => { value.proposal.tasks.pop(); value.spaces[0].tasks.pop(); }), 'proposal-changed', ['proposal']);
  for (const placement of [null, 'auto', true]) {
    const out = variant(value => { value.proposal.placement = placement; });
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'invalid', 'request'], String(placement));
  }
  // 요청 방식은 proposal 안에만 둔다.
  for (const placement of ['separate', null]) {
    const out = variant(value => { value.placement = placement; });
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'invalid', 'request'], 'top level ' + placement);
  }
  const doubled = assign(['assign', project, requestFile(JSON.stringify(approved).replace('"placement":"separate"', '"placement":"separate","placement":"separate"'))]);
  assert.deepEqual([doubled.exit, doubled.result.status, doubled.result.reason], [1, 'invalid', 'request']);
  assert.deepEqual(state(project), before);
  // 독립 묶음이 둘 이상이면 자동 요청과 같이 한 묶음을 루트에 맡길 수 있고, 다시 보낸 요청도 같은 배정으로 알아본다.
  const several = plan(project, ['A', 'B'], separate);
  asRoot(several);
  const { approved: shared, out } = reserve(project, several);
  assert.deepEqual(out.result.spaces.map(space => space.role), ['root', 'worker', 'integration']);
  assert.deepEqual(runAssign(project, { ...shared, operationId: id() }), out);
  expectBlocked(runAssign(project, { ...shared, proposal: otherMode(shared.proposal) }), 'batch-conflict');
});

test('a preparation request that names the request mode is refused as malformed and changes nothing', () => {
  const project = newProject();
  const request = plan(project, ['A', 'C'], separate);
  const { out: { result: { fingerprint } } } = reserve(project, request);
  const before = state(project);
  for (const placement of ['separate', null]) {
    const out = provision(['provision', project, requestFile({ version: 1, operationId: id(), batchId: request.proposal.batchId, fingerprint, placement })]);
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'invalid', 'request'], String(placement));
  }
  assert.deepEqual(state(project), before);
});

test('a separated stream approved before its task changed, kept a commit intent or met another batch is not reserved', () => {
  const { project, rootId } = rootProject();
  const request = plan(project, ['A', 'C'], { rootId, ...separate });
  const approved = approve(request, ready(project, request));
  const file = path.join(taskFolder(project, 'C'), 'task.md');
  const original = fs.readFileSync(file);
  put(file, taskDoc({ ...T.C, revision: 2 }));
  expectBlocked(runAssign(project, approved), 'proposal-changed', ['proposal', 'revision', 'contract']);
  fs.writeFileSync(file, original);
  // 고른 Task에 끝나지 않은 커밋 의도가 남았다.
  const intent = path.join(taskFolder(project, 'C'), 'work', 'commit-intent.json');
  put(intent, '{}\n');
  expectBlocked(runAssign(project, approved), 'intent-unresolved', ['intent']);
  fs.unlinkSync(intent);
  // D는 A와 같은 파일을 쓴다.
  reserve(project, plan(project, ['D', 'F'], { rootId }));
  const before = state(project);
  const out = runAssign(project, approved);
  expectBlocked(out, 'proposal-changed', ['proposal', 'waiting']);
  assert.deepEqual(out.result.changes[0].values, ['no-candidates', 'none']);
  assert.deepEqual(state(project), before);
});

test('an interrupted separated reservation is finished once by the same request and refuses the changed mode', () => {
  for (const step of ['pending', 'journal-prepared', 'journal-done']) {
    const { project, rootId } = rootProject();
    const request = plan(project, ['A', 'C'], { rootId, ...separate });
    const approved = body(approve(request, ready(project, request)));
    const file = requestFile(approved);
    crashAt(project, file, { step });
    const out = retryAfterCrash(project, requestFile({ ...approved, proposal: otherMode(approved.proposal) }));
    // journal을 다 쓰기 전이면 다시 확인하다 멈추고, 그 뒤면 원래 요청을 마친 뒤 다름을 알린다.
    expectBlocked(out, step === 'pending' ? 'proposal-changed' : 'request-mismatch');
    assert.equal(registryOf(project).batches.length, step === 'pending' ? 1 : 2, step);
    assert.deepEqual(leftovers(project), [], step);
    const done = retryAfterCrash(project, file);
    assert.deepEqual([done.result.status, done.result.generation], ['reserved', 1], step);
    assert.equal(registryOf(project).batches.length, 2);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// AC3: 작업·통합·정리 권한을 독립적으로 확인한다

test('worker and integration paths must be new, canonical and apart from the root, the repository and other spaces', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const before = state(project);
  const check = (change, codes) => {
    const value = structuredClone(body(request));
    change(value);
    const out = runAssign(project, value);
    expectBlocked(out, 'space-conflict', codes);
    return out.result.changes;
  };
  const existing = path.join(fx.base, `occupied${++fx.counter}`);
  fs.mkdirSync(existing);
  assert.deepEqual(check(value => { value.spaces[0].path = existing; }, ['path-occupied'])[0].paths, [existing]);
  check(value => { value.spaces[1].path = path.join(project, 'inside'); }, ['path-overlap']);
  check(value => { value.spaces[1].path = path.join(project, '.git', 'worktrees', 'x'); }, ['path-overlap']);
  check(value => { value.spaces[2].path = value.spaces[0].path; }, ['path-overlap']);
  check(value => { value.spaces[1].path = path.join(value.spaces[0].path, 'nested'); }, ['path-overlap']);
  check(value => { value.spaces[0].path = path.join(spacesFolder(project), '.git', 'x'); }, ['path-alias']);
  check(value => { value.spaces[0].path = path.join(spacesFolder(project), 'x', '.Memory'); }, ['path-alias']);
  if (process.platform === 'win32') {
    check(value => { value.spaces[0].path = path.join(spacesFolder(project), 'PROGRA~1', 'x'); }, ['path-alias']);
    check(value => { value.spaces[0].path = path.join(spacesFolder(project), 'x.'); }, ['path-alias']);
    // 있는 상위 폴더의 대소문자 별칭이다.
    check(value => { value.spaces[0].path = path.join(fx.base.toUpperCase(), 'fresh', 'x'); }, ['path-alias']);
    // 장치·네임스페이스 접두와 소문자 드라이브는 같은 위치를 다른 글자로 가리킨다(뿌리도 있는 상위 폴더다).
    // 뿌리 바로 아래 구성 요소가 아직 없으면 구성 요소 검사로는 걸리지 않으므로 뿌리 자체를 본다.
    const absent = path.join(path.parse(fx.base).root, `grill-absent-${id()}`, 'w');
    check(value => { value.spaces[0].path = `\\\\?\\${absent}`; }, ['path-alias']);
    check(value => { value.spaces[0].path = `\\\\.\\${absent}`; }, ['path-alias']);
    check(value => { value.spaces[0].path = absent[0].toLowerCase() + absent.slice(1); }, ['path-alias']);
    // 같은 위치를 대소문자만 바꿔 다른 공간에 주면 별칭이면서 겹침이다.
    check(value => { value.spaces[1].path = absent; value.spaces[0].path = absent[0].toLowerCase() + absent.slice(1); }, ['path-alias', 'path-overlap']);
    check(value => { value.spaces[0].path = `\\\\?\\${value.spaces[1].path}`; }, ['path-alias']);
  }
  // 상위 폴더가 링크·junction이면 거부한다.
  const target = path.join(fx.base, `real${++fx.counter}`);
  const link = path.join(fx.base, `link${fx.counter}`);
  fs.mkdirSync(target);
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  check(value => { value.spaces[0].path = path.join(link, 'w'); }, ['path-alias']);
  assert.deepEqual(state(project), before);
});

test('branches must not meet the base, other spaces or existing local branches', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  fx.git(project, 'branch', 'prj/taken');
  fx.git(project, 'branch', 'team/one/taken');
  const before = state(project);
  const check = (change, codes) => {
    const value = structuredClone(body(request));
    change(value);
    const out = runAssign(project, value);
    expectBlocked(out, 'space-conflict', codes);
    return out.result.changes;
  };
  check(value => { value.spaces[0].branch = 'main'; }, ['branch-exists', 'branch-overlap']);
  check(value => { value.spaces[0].branch = 'MAIN'; }, ['branch-exists', 'branch-overlap']);
  check(value => { value.spaces[0].branch = 'main/x'; }, ['branch-exists', 'branch-overlap']);
  check(value => { value.spaces[1].branch = value.spaces[0].branch; }, ['branch-overlap']);
  check(value => { value.spaces[1].branch = `${value.spaces[0].branch}/sub`; }, ['branch-overlap']);
  assert.deepEqual(check(value => { value.spaces[2].branch = 'prj/taken/x'; }, ['branch-exists'])[0].values, ['prj/taken']);
  check(value => { value.spaces[2].branch = 'prj'; }, ['branch-exists', 'branch-overlap']);
  // 폴더 이름이 대소문자만 달라도 겹친다. 대소문자를 구분하지 않는 파일 시스템에서는 두 브랜치의 ref가 한 폴더에 놓인다.
  check(value => { value.spaces[0].branch = 'work/a'; value.spaces[1].branch = 'Work/b'; }, ['branch-overlap']);
  check(value => { value.spaces[0].branch = 'work/one/a'; value.spaces[1].branch = 'work/ONE/two/b'; }, ['branch-overlap']);
  assert.deepEqual(check(value => { value.spaces[2].branch = 'TEAM/one/x'; }, ['branch-exists'])[0].values, ['team/one/taken']);
  // 다른 폴더 안의 이름은 대소문자만 달라도 겹치지 않는다.
  const apart = structuredClone(body(request));
  Object.assign(apart.spaces[0], { branch: 'work/one/a' });
  Object.assign(apart.spaces[1], { branch: 'other/ONE/a' });
  assert.equal(runAssign(project, apart).result.status, 'ready');
  assert.deepEqual(state(project), before);
});

test('registered spaces keep their paths and branches, including a path that now reaches them through a link', () => {
  const project = newProject();
  // 첫 배정의 worker 경로를 아직 없는 폴더 아래에 둔다. 나중에 그 상위 폴더가 다른 폴더를 가리키는 링크가 된다.
  const request = plan(project, ['A', 'B']);
  const value = structuredClone(request);
  const parked = path.join(fx.base, `parked${++fx.counter}`);
  value.spaces[0].path = path.join(parked, 'w');
  reserve(project, value);
  const rootId = value.rootId;
  const registered = registryOf(project).batches[0].spaces;
  const later = plan(project, ['E', 'F'], { rootId });
  const before = state(project);
  const check = (change, codes) => {
    const next = structuredClone(body(later));
    change(next);
    const out = runAssign(project, next);
    expectBlocked(out, 'space-conflict', codes);
    return out.result.changes;
  };
  check(next => { next.spaces[0].path = registered[1].path; }, ['path-overlap']);
  check(next => { next.spaces[0].path = registered[1].path.toUpperCase().replace(fx.base.toUpperCase(), fx.base); }, ['path-overlap']);
  check(next => { next.spaces[0].path = path.join(registered[2].path, 'inner'); }, ['path-overlap']);
  // 등록된 공간(아직 만들지 않음)을 장치 접두로 다시 적어도 같은 위치다.
  if (process.platform === 'win32') check(next => { next.spaces[0].path = `\\\\?\\${registered[1].path}`; }, ['path-alias']);
  check(next => { next.spaces[0].branch = registered[1].branch; }, ['branch-overlap']);
  check(next => { next.spaces[2].branch = `${registered[2].branch}/x`; }, ['branch-overlap']);
  // 루트가 아직 어느 배정에도 없으면 새 배정에 참여할 수 있다.
  const withRoot = structuredClone(body(later));
  withRoot.spaces[0] = { ...withRoot.spaces[0], role: 'root', path: project, branch: `prj/task/${later.proposal.batchId}/${rootId}` };
  assert.equal(runAssign(project, withRoot).result.status, 'ready');
  // 등록 뒤 상위 폴더가 링크가 되어 다른 실제 폴더를 가리키면, 그 실제 위치의 새 경로도 같은 공간이다(D21).
  const real = path.join(fx.base, `moved${fx.counter}`);
  fs.mkdirSync(real);
  fs.symlinkSync(real, parked, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const alias = check(next => { next.spaces[0].path = path.join(real, 'w'); }, ['path-overlap']);
    assert.deepEqual(alias[0].paths, [path.join(real, 'w'), path.join(parked, 'w')]);
  } finally {
    try { fs.unlinkSync(parked); } catch { fs.rmdirSync(parked); }
  }
  assert.deepEqual(state(project), before);
});

test('a root taking part is recorded as reserved and the root and a prepared worker are still identified on the base branch', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const value = structuredClone(request);
  const rootBranch = `prj/task/${request.proposal.batchId}/${request.rootId}`;
  value.spaces[0] = { ...value.spaces[0], role: 'root', path: project, branch: rootBranch };
  const { out } = reserve(project, value);
  assert.deepEqual(out.result.spaces.map(space => [space.role, space.workspaceId === request.rootId]),
    [['root', true], ['worker', false], ['integration', false]]);
  const registry = registryOf(project);
  assert.equal(registry.batches[0].spaces[0].state, 'reserved');
  // 루트는 아직 main에 있다. reserved인 동안은 브랜치 조건 없이 root다.
  assert.equal(fx.git(project, 'symbolic-ref', '--short', 'HEAD').trim(), 'main');
  assert.deepEqual(modeOf(project), { mode: 'root', rootId: request.rootId, workspaceId: request.rootId, reason: null });
  // 준비 절차를 흉내 내 worker 공간을 등록 그대로 만든다. reserved root 아래에서도 worker로 판별된다.
  const worker = registry.batches[0].spaces[1];
  fs.mkdirSync(path.dirname(worker.path), { recursive: true });
  fx.git(project, 'worktree', 'add', '-q', '-b', worker.branch, worker.path);
  put(path.join(worker.path, '.memory', 'worktrees', 'identity.json'), JSON.stringify({ version: 1, rootId: request.rootId, rootPath: project,
    batchId: request.proposal.batchId, workspaceId: worker.workspaceId, role: 'worker' }));
  assert.deepEqual(modeOf(worker.path), { mode: 'worker', rootId: request.rootId, workspaceId: worker.workspaceId, reason: null });
  // worker·integration에서는 배정하지 않는다.
  const next = plan(project, ['E', 'F'], { rootId: request.rootId });
  const before = state(worker.path);
  expectBlocked(runAssign(worker.path, next), 'not-root');
  assert.deepEqual(state(worker.path), before);
  // 루트는 한 배정에만 참여한다. 이미 등록된 루트 공간과 같은 경로이므로 다시 적지 않는다.
  const again = structuredClone(body(next));
  again.spaces[0] = { ...again.spaces[0], role: 'root', path: project, branch: `prj/task/${next.proposal.batchId}/${request.rootId}` };
  const rootAgain = runAssign(project, again);
  expectBlocked(rootAgain, 'space-conflict', ['path-overlap']);
  assert.deepEqual(rootAgain.result.changes[0].paths, [project]);
  // root 공간의 state가 reserved가 아니게 되면 루트 브랜치 조건이 다시 적용된다.
  const file = path.join(project, '.memory', 'worktrees', 'registry.json');
  const original = fs.readFileSync(file);
  const changedState = registryOf(project);
  changedState.batches[0].spaces[0].state = 'prepared';
  put(file, JSON.stringify(changedState, null, 2) + '\n');
  assert.deepEqual(modeOf(project), { mode: 'blocked', rootId: null, workspaceId: null, reason: 'registration-mismatch' });
  assert.equal(modeOf(worker.path).reason, 'registration-mismatch');
  fs.writeFileSync(file, original);
});

test('disposable alone never allows removal; removal needs its own prior consent that the table approval does not give', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const before = state(project);
  const consent = { evidence: '사용자: 이 공간은 끝나면 지워도 된다고 따로 답함', checkedAt: '2026-12-17T17:20:00+09:00' };
  const variant = change => { const value = structuredClone(body(request)); change(value); return value; };
  // 형식 위반: 일회용 없는 자동 정리, 동의 없는 자동 정리, 자동 정리 없는 동의, 승인 근거를 옮긴 동의, root의 정리 선택.
  const invalidRequests = [
    variant(value => { value.spaces[0].autoRemove = true; value.spaces[0].cleanupApproval = consent; }),
    variant(value => { value.spaces[0].disposable = true; value.spaces[0].autoRemove = true; }),
    variant(value => { value.spaces[0].disposable = true; value.spaces[0].cleanupApproval = consent; }),
    approve(variant(value => { value.spaces[0].disposable = true; value.spaces[0].autoRemove = true;
      value.spaces[0].cleanupApproval = { ...consent, evidence: '사용자: 이번 묶음의 전체 표와 지문을 보고 승인함' }; }), '2'.repeat(64)),
    variant(value => { value.spaces[0] = { ...value.spaces[0], role: 'root', path: project, disposable: true }; }),
  ];
  for (const value of invalidRequests) {
    const out = runAssign(project, value);
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'invalid', 'request'], JSON.stringify(value.spaces[0]));
  }
  // 일회용 표시만 한 공간은 자동 정리가 없다.
  const disposableOnly = variant(value => { value.spaces[0].disposable = true; });
  const plainFingerprint = ready(project, disposableOnly);
  // 자동 정리를 더한 표는 다른 지문이다. 일회용 표의 승인으로는 자동 정리를 기록하지 않는다.
  const removable = variant(value => { value.spaces[0].disposable = true; value.spaces[0].autoRemove = true; value.spaces[0].cleanupApproval = consent; });
  const removableFingerprint = ready(project, removable);
  assert.notEqual(removableFingerprint, plainFingerprint);
  expectBlocked(runAssign(project, approve(removable, plainFingerprint)), 'approval-mismatch');
  assert.deepEqual(state(project), before);
  const out = runAssign(project, approve(removable, removableFingerprint));
  assert.equal(out.result.status, 'reserved', JSON.stringify(out.result));
  const spaces = registryOf(project).batches[0].spaces;
  assert.deepEqual(spaces.map(space => [space.disposable, space.autoRemove, space.cleanupApproval]),
    [[true, true, consent], [false, false, null], [false, false, null]]);
});

// ---------------------------------------------------------------------------------------------------------------------
// AC4: 요청 형식, 최초 등록 보호, 중단 복구

test('request format and usage are checked before anything is read or written', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const before = state(project);
  const text = JSON.stringify(body(request));
  const variant = change => { const value = structuredClone(body(request)); change(value); return JSON.stringify(value); };
  const invalidTexts = [
    text.replace('"revision":1', '"revision":1.0'),
    text.replace('"version":1', '"version":1e0'),
    text.slice(0, -1) + ',"extra":true}',
    text.replace('{', '{"version":1,'),
    variant(value => { value.spaces[0].role = 'integration'; }),
    variant(value => { value.spaces.at(-1).role = 'worker'; }),
    variant(value => { value.spaces.at(-1).tasks = value.spaces[0].tasks; }),
    variant(value => { value.spaces[0].tasks = []; }),
    variant(value => { value.spaces[0].tasks[0].revision = 0; }),
    variant(value => { value.spaces[0].tasks[0].contractHash = 'X'.repeat(64); }),
    variant(value => { value.spaces[0] = { ...value.spaces[0], role: 'root', path: project }; value.spaces[1] = { ...value.spaces[1], role: 'root', path: project }; }),
    variant(value => { value.spaces[0] = { ...value.spaces[0], role: 'root', path: path.join(project, 'elsewhere') }; }),
    variant(value => { value.spaces[0].path = 'relative/path'; }),
    variant(value => { value.spaces[0].path = value.spaces[0].path + path.sep; }),
    // 표시를 위장할 수 있는 제어·서식 문자(방향 바꿈, 폭 없는 공백, 줄바꿈)다.
    variant(value => { value.spaces[0].path = value.spaces[0].path + '\u202E'; }),
    variant(value => { value.spaces[1].path = path.join(value.spaces[1].path, 'a\u200Bb'); }),
    variant(value => { value.spaces[1].path = path.join(value.spaces[1].path, 'a\nb'); }),
    variant(value => { value.approval = { evidence: '승인\u200B', fingerprint: '0'.repeat(64), checkedAt: '2026-12-17T17:30:00+09:00' }; }),
    variant(value => { value.approval = { evidence: '\u202E승인', fingerprint: '0'.repeat(64), checkedAt: '2026-12-17T17:30:00+09:00' }; }),
    variant(value => { value.spaces[0].branch = 'refs/heads/x'; }),
    variant(value => { value.spaces = [value.spaces.at(-1)]; }),
    variant(value => { value.baseOid = 'abc'; }),
    variant(value => { value.rootId = value.rootId.toUpperCase(); }),
    variant(value => { value.proposal.version = 1; }),
    variant(value => { value.approval = { evidence: '', fingerprint: '0'.repeat(64), checkedAt: '2026-12-17T17:30:00+09:00' }; }),
    variant(value => { value.approval = { evidence: '줄\n바꿈', fingerprint: '0'.repeat(64), checkedAt: '2026-12-17T17:30:00+09:00' }; }),
    variant(value => { value.approval = { evidence: 'x'.repeat(501), fingerprint: '0'.repeat(64), checkedAt: '2026-12-17T17:30:00+09:00' }; }),
    variant(value => { value.approval = { evidence: '승인', fingerprint: '0'.repeat(64), checkedAt: '2026-12-17T17:30:00' }; }),
    variant(value => { value.approval = { evidence: '승인', fingerprint: '0'.repeat(64), checkedAt: '2026-02-30T17:30:00Z' }; }),
    variant(value => { value.approval = { evidence: '승인', fingerprint: '0'.repeat(64) }; }),
  ];
  for (const item of invalidTexts) {
    const out = assign(['assign', project, requestFile(item)]);
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'invalid', 'request'], item.slice(0, 300));
  }
  // 500자는 받는다(문자 단위).
  assert.equal(runAssign(project, approve(request, '0'.repeat(64), '가'.repeat(500))).result.reason, 'approval-mismatch');
  assert.deepEqual(assign(['assign', project]).result.reason, 'usage');
  assert.deepEqual(assign(['assign', 'relative', requestFile(text)]).result.reason, 'usage');
  assert.deepEqual(assign(['assign', project, 'relative.json']).result.reason, 'usage');
  const missing = assign(['assign', project, path.join(fx.requests, 'missing.json')]);
  assert.deepEqual([missing.exit, missing.result.status, missing.result.reason], [2, 'error', 'unreadable-request']);
  assert.deepEqual(state(project), before);
});

test('hidden characters are refused in worker and integration paths, branches, the base and evidence; ZWJ and ZWNJ are kept and the root path is only compared', () => {
  // 이름에 ZWJ·ZWNJ가 든 프로젝트다. 루트와 기본 worker·integration 경로가 모두 이 문자를 품는다.
  const project = newProject(`repo${++fx.counter}-\u200d\u200c`);
  const request = plan(project, ['A', 'B']);
  const before = state(project);
  const variant = change => { const value = structuredClone(body(request)); change(value); return value; };
  // 방향 제어(RLO, LRI), 폭 없는 공백, BOM, soft hyphen, 제어 문자(NEL), 줄 구분, 문단 구분이다.
  const hidden = ['\u202e', '\u2066', '\u200b', '\ufeff', '\u00ad', '\u0085', '\u2028', '\u2029'];
  for (const ch of hidden) {
    const label = `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
    const values = [
      ['worker path', variant(value => { value.spaces[0].path = path.join(value.spaces[0].path, `a${ch}b`); })],
      ['integration path', variant(value => { value.spaces.at(-1).path = path.join(value.spaces.at(-1).path, `a${ch}b`); })],
      ['branch', variant(value => { value.spaces[1].branch = `${value.spaces[1].branch}${ch}x`; })],
      ['base', variant(value => { value.proposal.base = `ma${ch}in`; })],
      ['evidence', approve(variant(() => {}), '0'.repeat(64), `승인${ch}함`)],
      ['cleanup evidence', variant(value => { Object.assign(value.spaces[0], { disposable: true, autoRemove: true,
        cleanupApproval: { evidence: `정리${ch}동의`, checkedAt: '2026-12-17T17:20:00+09:00' } }); })],
    ];
    for (const [field, value] of values) {
      const out = runAssign(project, value);
      assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'invalid', 'request'], `${label} in ${field}`);
    }
  }
  // ZWJ·ZWNJ는 받는다. 근거에 든 승인은 지문 대조까지 가고, 브랜치에 든 표는 ready다.
  for (const ch of ['\u200d', '\u200c']) {
    expectBlocked(runAssign(project, approve(request, '0'.repeat(64), `승인${ch}함`)), 'approval-mismatch');
    assert.equal(runAssign(project, variant(value => { value.spaces[1].branch = `${value.spaces[1].branch}${ch}x`; })).result.status, 'ready');
    // 기준 브랜치 이름은 형식을 지나 저장소에서 찾는다.
    assert.equal(runAssign(project, variant(value => { value.proposal.base = `ma${ch}in`; })).result.reason, 'base-unavailable');
  }
  assert.deepEqual(state(project), before);
  // 루트가 참여하는 배정을 예약한다. 세 공간의 경로가 모두 ZWJ·ZWNJ를 품는다.
  const withRoot = structuredClone(request);
  withRoot.spaces[0] = { ...withRoot.spaces[0], role: 'root', path: project, branch: `prj/task/${request.proposal.batchId}/${request.rootId}` };
  assert.ok(withRoot.spaces.every(space => space.path.includes('\u200d\u200c')));
  reserve(project, withRoot);
  assert.deepEqual(modeOf(project), { mode: 'root', rootId: request.rootId, workspaceId: request.rootId, reason: null });

  // 루트 경로는 숨은 문자 검사 없이 프로젝트 경로와 글자 그대로 대조한다. 경로에 soft hyphen이 든 프로젝트도 루트로 참여한다.
  const shy = newProject(`repo${++fx.counter}-\u00ad`);
  const other = plan(shy, ['A', 'B']);
  // 기본 worker·integration 경로는 같은 문자를 품으므로 받지 않는다.
  assert.deepEqual(runAssign(shy, other).result.reason, 'request');
  const clean = path.join(fx.base, `clean${++fx.counter}`);
  const rooted = structuredClone(body(other));
  rooted.spaces[0] = { ...rooted.spaces[0], role: 'root', path: shy, branch: `prj/task/${other.proposal.batchId}/${other.rootId}` };
  rooted.spaces[1].path = path.join(clean, 'w');
  rooted.spaces.at(-1).path = path.join(clean, 'i');
  assert.equal(runAssign(shy, rooted).result.status, 'ready');
});

test('the first registration keeps the tracked-memory guard, even for a check', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const approved = approve(request, ready(project, request));
  // 공유 예외 선언
  const projectFile = path.join(project, '.memory', 'project.md');
  put(projectFile, '# Project\n\n## Memory Share Exceptions\n\n- decisions/\n');
  let before = state(project);
  expectBlocked(runAssign(project, request), 'share-exception');
  expectBlocked(runAssign(project, approved), 'share-exception');
  assert.deepEqual(state(project), before);
  fs.rmSync(projectFile);
  // ignore 대상이 아닌 제어 파일
  const ignore = path.join(project, '.gitignore');
  put(ignore, 'README.md\n');
  before = state(project);
  expectBlocked(runAssign(project, approved), 'control-not-ignored');
  assert.deepEqual(state(project), before);
  put(ignore, '/.memory/\n');
  // 추적 기록이 있는 .memory
  fx.git(project, 'add', '-f', '.memory/current.md');
  before = state(project);
  expectBlocked(runAssign(project, request), 'tracked-memory');
  assert.deepEqual(state(project), before);
  fx.git(project, 'rm', '-q', '--cached', '.memory/current.md');
  assert.equal(runAssign(project, approved).result.status, 'reserved');
});

test('the repository id: one valid value is reused; several or a malformed one stop and roll the control folder back', () => {
  const reused = newProject();
  const preset = id();
  fx.git(reused, 'config', '--local', 'prjMemory.repositoryId', preset);
  reserve(reused, plan(reused, ['A', 'B']));
  assert.equal(registryOf(reused).repositoryId, preset);
  assert.deepEqual(configValues(reused), [preset]);

  for (const values of [[id(), id()], ['not-an-id']]) {
    const project = newProject();
    for (const value of values) fx.git(project, 'config', '--local', '--add', 'prjMemory.repositoryId', value);
    const request = plan(project, ['A', 'B']);
    const approved = approve(request, ready(project, request));
    const before = state(project);
    expectBlocked(runAssign(project, approved), 'repository-id');
    assert.deepEqual(state(project), before);
    assert.equal(modeOf(project).mode, 'single');
  }
});

test('another request finds a first registration in progress busy, and a worker or a broken control folder is refused', () => {
  const project = newProject();
  const one = plan(project, ['A', 'B']);
  const two = plan(project, ['E', 'F']);
  const twoApproved = approve(two, ready(project, two));
  let seen = null;
  const out = assign(['assign', project, requestFile(body(approve(one, ready(project, one))))], { onStep(name) {
    if (name === 'locked') seen = runAssign(project, twoApproved);
  } });
  assert.equal(out.result.status, 'reserved');
  assert.deepEqual([seen.exit, seen.result.status, seen.result.reason, seen.result.operation], [1, 'busy', 'held', twoApproved.operationId]);
  // 신원 파일 없이 남은 제어 폴더(다른 항목)는 보류한다. 지우거나 single로 우회하지 않는다.
  const broken = newProject();
  const request = plan(broken, ['A', 'B']);
  fs.mkdirSync(path.join(broken, '.memory', 'worktrees'));
  put(path.join(broken, '.memory', 'worktrees', 'note.txt'), 'x\n');
  const before = state(broken);
  expectBlocked(runAssign(broken, approve(request, '0'.repeat(64))), 'control-incomplete');
  assert.deepEqual(state(broken), before);
});

test('the gate refuses an assign journal for a write request and status still reads the root', () => {
  const { project, rootId } = rootProject();
  const request = plan(project, ['A', 'E'], { rootId });
  reserve(project, request);
  const journal = JSON.parse(fs.readFileSync(path.join(project, '.memory', 'worktrees', 'journal.json'), 'utf8'));
  assert.deepEqual([journal.kind, journal.step, journal.workspaceId], ['assign', 'done', rootId]);
  assert.deepEqual(journal.targets.map(target => target.path), ['worktrees/registry.json', 'worktrees/applied.json']);
  // status는 assign journal을 남긴 루트를 그대로 읽는다.
  const seen = status(['status', project]);
  assert.deepEqual([seen.exit, seen.result.mode, seen.result.workspaceId, seen.result.generation, seen.result.lock, seen.result.journal, seen.result.reason],
    [0, 'root', rootId, registryOf(project).generation, null, { operationId: request.operationId, step: 'done' }, null]);
  // 같은 operationId의 쓰기 요청은 다른 요청이다.
  const source = path.join(fx.requests, `s${++fx.counter}.md`);
  put(source, '# Current\n\n- Active Task: 없음\n- note\n');
  const current = path.join(project, '.memory', 'current.md');
  const gate = write(['write', project, requestFile({ version: 1, operationId: request.operationId, workspaceId: rootId, kind: 'plan',
    generation: registryOf(project).generation, session: null, replaces: null, task: null,
    files: [{ path: 'current.md', before: hash(fs.readFileSync(current)), after: hash(fs.readFileSync(source)), source }], folders: [], history: null })]);
  assert.deepEqual([gate.result.status, gate.result.reason], ['blocked', 'request-mismatch']);
  // 다른 쓰기는 그대로 통과한다.
  const other = write(['write', project, requestFile({ version: 1, operationId: id(), workspaceId: rootId, kind: 'plan',
    generation: registryOf(project).generation, session: null, replaces: null, task: null,
    files: [{ path: 'current.md', before: hash(fs.readFileSync(current)), after: hash(fs.readFileSync(source)), source }], folders: [], history: null })]);
  assert.equal(other.result.status, 'applied', JSON.stringify(other.result));
});

// 중단 복구 ---------------------------------------------------------------------------------------------------------

function configFile(config) {
  const file = path.join(fx.requests, `c${++fx.counter}.json`);
  put(file, JSON.stringify(config));
  return file;
}

/**
 * 요청 하나를 별도 프로세스에서 실행해 kill 단계에서 강제 종료한다. 종료되면 출력이 없다. touch는 그 단계에서 먼저 쓸 파일이고,
 * fail은 실패(예외)를 일으킬 단계다.
 * 앞서 강제 종료한 PID를 다른 프로세스가 곧바로 다시 쓰면 소유자 종료를 확인할 수 없다(busy running). 그때만 잠시 뒤 다시 부른다.
 */
function crashAt(project, file, kill, touch = null, fail = null) {
  for (let attempt = 0; ; attempt++) {
    const result = spawnSync(process.execPath, [fx.runner, helperUrl, configFile({ mode: 'once', project, request: file, kill, touch, fail })],
      { env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
    if (result.stdout !== '' && attempt < 40) {
      const out = JSON.parse(result.stdout);
      if (out.result.status === 'busy' && out.result.reason === 'running') { sleep(50); continue; }
    }
    assert.equal(result.stdout, '', `not killed at ${kill.step}: ${result.stdout} ${result.stderr}`);
    assert.notEqual(result.status, 0);
    return;
  }
}

/** 강제 종료한 PID를 다른 프로세스가 곧바로 다시 쓰면 소유자 종료를 확인할 수 없다(running). 그때만 잠시 뒤 다시 부른다. */
const retryAfterCrash = (project, file) => retried(() => assign(['assign', project, file]));
function retried(call) {
  for (let attempt = 0; ; attempt++) {
    const out = call();
    if (out.result.status !== 'busy' || out.result.reason !== 'running' || attempt > 40) return out;
    sleep(50);
  }
}

const firstKillPoints = [
  ['in the temporary folder before the rename', { step: 'init-created' }, 'init'],
  ['right after the control folder appears', { step: 'locked' }, 'incomplete'],
  ['after writing the repository id', { step: 'repository-id' }, 'incomplete'],
  ['after the preparing journal', { step: 'journal-preparing' }, 'incomplete'],
  ['while preparing pending files', { step: 'pending', path: 'worktrees/registry.json' }, 'incomplete'],
  ['while preparing the applied-ledger pending file', { step: 'pending', path: 'worktrees/applied.json' }, 'incomplete'],
  ['after journal prepared', { step: 'journal-prepared' }, 'incomplete'],
  ['right after the registry appears', { step: 'applied', path: 'worktrees/registry.json' }, 'root'],
  ['right after the applied-ledger update', { step: 'applied', path: 'worktrees/applied.json' }, 'root'],
  ['after journal done, before releasing the lock', { step: 'journal-done' }, 'root'],
];

for (const [label, kill] of firstKillPoints.filter(([, , phase]) => phase === 'incomplete')) {
  test(`a write under the id of a first registration interrupted ${label} leaves it to the same request`, () => {
    const project = newProject(), request = plan(project, ['A', 'B']), file = requestFile(body(approve(request, ready(project, request))));
    crashAt(project, file, kill);
    const kept = state(project), source = path.join(fx.requests, `s${++fx.counter}.md`);
    put(source, '# Project\n');
    const wrong = generation => requestFile({ version: 1, operationId: request.operationId, workspaceId: request.rootId, kind: 'plan',
      generation, session: null, replaces: null, task: null, files: [{ path: 'project.md', before: null, after: hash(fs.readFileSync(source)), source }], folders: [], history: null });
    for (const generation of [0, null]) {
      const out = retried(() => write(['write', project, wrong(generation)]));
      assert.deepEqual([out.result.status, out.result.reason], ['blocked', 'control-incomplete'], JSON.stringify(out.result));
      assert.deepEqual(state(project), kept);
    }
    const out = retryAfterCrash(project, file);
    assert.deepEqual([out.result.status, out.result.generation], ['reserved', 0], JSON.stringify(out.result));
    assert.deepEqual(leftovers(project), []);
  });
}

for (const [label, kill, phase] of firstKillPoints) {
  test(`a first registration interrupted ${label} is finished once by the same request`, () => {
    const project = newProject();
    const request = plan(project, ['A', 'B']);
    const file = requestFile(body(approve(request, ready(project, request))));
    const other = plan(project, ['E', 'F'], { rootId: request.rootId });
    const otherFile = requestFile(body(approve(other, ready(project, other))));
    crashAt(project, file, kill);
    if (phase === 'init') {
      // 이름을 바꾸기 전이면 프로젝트는 그대로이고 임시 폴더만 남는다.
      assert.equal(modeOf(project).mode, 'single');
      assert.deepEqual(leftovers(project), [`.worktrees.${request.operationId}.init`]);
    } else {
      if (phase === 'incomplete') assert.equal(modeOf(project).reason, 'control-incomplete');
      // 다른 요청은 끝나지 않은 이 요청을 기다린다.
      const waiting = assign(['assign', project, otherFile]);
      assert.deepEqual([waiting.result.status, waiting.result.reason, waiting.result.operation], ['busy', 'interrupted', request.operationId],
        JSON.stringify(waiting.result));
    }
    const out = retryAfterCrash(project, file);
    assert.deepEqual([out.result.status, out.result.generation], ['reserved', 0], JSON.stringify(out.result));
    const registry = registryOf(project);
    assert.equal(registry.batches.length, 1);
    assert.deepEqual(configValues(project), [registry.repositoryId]);
    assert.deepEqual(ledgerOf(project).operations.map(item => item.operationId), [request.operationId]);
    assert.deepEqual(leftovers(project), []);
    assert.equal(modeOf(project).mode, 'root');
    // 같은 요청을 다시 실행해도 그대로이고, 기다리던 요청은 이제 기록된다.
    const kept = state(project);
    assert.equal(assign(['assign', project, file]).result.status, 'reserved');
    assert.deepEqual(state(project), kept);
    const next = assign(['assign', project, otherFile]);
    assert.deepEqual([next.result.status, next.result.generation], ['reserved', 1], JSON.stringify(next.result));
  });
}

for (const [mode, names] of [['separated', ['A', 'C']], ['automatic', ['A', 'B']]]) {
  test(`a first ${mode} registration interrupted anywhere refuses the changed mode and is finished once by the same request`, () => {
    for (const [label, kill] of firstKillPoints) {
      const project = newProject();
      const request = plan(project, names, mode === 'separated' ? separate : {});
      const approved = body(approve(request, ready(project, request)));
      const file = requestFile(approved);
      crashAt(project, file, kill);
      const out = retryAfterCrash(project, requestFile({ ...approved, proposal: otherMode(approved.proposal) }));
      // journal을 다 쓰기 전이면 되돌리고 다시 확인하다 멈춘다. 그 뒤면 원래 요청을 마친 뒤 다름을 알린다.
      const recorded = ['journal-prepared', 'applied', 'journal-done'].includes(kill.step);
      expectBlocked(out, recorded ? 'request-mismatch' : 'proposal-changed');
      assert.equal(modeOf(project).mode, recorded ? 'root' : 'single', label);
      assert.deepEqual(leftovers(project), [], label);
      const done = retryAfterCrash(project, file);
      assert.deepEqual([done.exit, done.result.status, done.result.generation], [0, 'reserved', 0], label);
      assert.deepEqual(registryOf(project).batches.map(batch => batch.proposalHash), [request.proposalHash], label);
      assert.deepEqual(ledgerOf(project).operations.map(item => item.operationId), [request.operationId], label);
      assert.deepEqual(leftovers(project), [], label);
    }
  });
}

const rootKillPoints = [
  ['right after taking the lock', { step: 'locked' }],
  ['after the preparing journal', { step: 'journal-preparing' }],
  ['while preparing the registry pending file', { step: 'pending', path: 'worktrees/registry.json' }],
  ['while preparing pending files', { step: 'pending', path: 'worktrees/applied.json' }],
  ['after journal prepared', { step: 'journal-prepared' }],
  ['right after the registry update', { step: 'applied', path: 'worktrees/registry.json' }],
  ['right after the applied-ledger update', { step: 'applied', path: 'worktrees/applied.json' }],
  ['after journal done, before releasing the lock', { step: 'journal-done' }],
];

for (const [label, kill] of rootKillPoints) {
  test(`a root assignment interrupted ${label} is finished once by the same request`, () => {
    const { project, rootId } = rootProject();
    const request = plan(project, ['A', 'E'], { rootId });
    const file = requestFile(body(approve(request, ready(project, request))));
    const other = plan(project, ['F', 'G'], { rootId });
    const otherFile = requestFile(body(approve(other, ready(project, other))));
    crashAt(project, file, kill);
    const waiting = assign(['assign', project, otherFile]);
    assert.deepEqual([waiting.result.status, waiting.result.reason, waiting.result.operation], ['busy', 'interrupted', request.operationId],
      JSON.stringify(waiting.result));
    const out = retryAfterCrash(project, file);
    assert.deepEqual([out.result.status, out.result.generation], ['reserved', 1], JSON.stringify(out.result));
    assert.equal(registryOf(project).batches.length, 2);
    assert.deepEqual(leftovers(project), []);
    const kept = state(project);
    assert.equal(assign(['assign', project, file]).result.status, 'reserved');
    assert.deepEqual(state(project), kept);
    const next = assign(['assign', project, otherFile]);
    assert.deepEqual([next.result.status, next.result.generation], ['reserved', 2], JSON.stringify(next.result));
    assert.equal(registryOf(project).batches.length, 3);
  });
}

for (const kind of ['first registration', 'root assignment']) {
  test(`a ${kind} whose release stopped after the lock was gone is cleaned by the same request`, () => {
    const { project, rootId } = kind === 'root assignment' ? rootProject() : { project: newProject() };
    const request = plan(project, ['A', 'E'], rootId ? { rootId } : {});
    const file = requestFile(body(approve(request, ready(project, request))));
    const control = path.join(project, '.memory', 'worktrees');
    const left = () => fs.readdirSync(control).filter(name => name === 'writer.lock' || name.startsWith('takeover-'));
    // 끝난 PID가 곧바로 다시 쓰여도 결과가 같도록, 남은 기록의 소유자를 없는 PID로 바꾼다.
    const end = () => { for (const name of left()) {
      put(path.join(control, name), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(control, name), 'utf8')), pid: 2 ** 31 - 4 }));
    } };
    crashAt(project, file, { step: 'journal-done' });
    end();
    const script = `import fs from 'node:fs'; import path from 'node:path';
const { assign } = await import(process.argv[1]), unlink = fs.unlinkSync;
fs.unlinkSync = file => { unlink(file); if (path.basename(file) === 'writer.lock') process.kill(process.pid, 'SIGKILL'); };
process.stdout.write(JSON.stringify(assign(['assign', process.argv[2], process.argv[3]])));`;
    const stopped = spawnSync(process.execPath, ['--input-type=module', '-e', script, helperUrl, project, file],
      { env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
    assert.equal(stopped.stdout, '', stopped.stdout + stopped.stderr);
    end();
    assert.equal(left().length, 1);
    assert(left()[0].startsWith('takeover-'));
    const kept = registryOf(project);
    const out = assign(['assign', project, file]);
    assert.equal(out.result.status, 'reserved', JSON.stringify(out.result));
    assert.deepEqual(registryOf(project), kept);
    assert.deepEqual(leftovers(project), []);
    assert.equal(assign(['assign', project, file]).result.status, 'reserved');
  });
}

/** 도우미가 읽는 시계를 멈추고 부른다. 시간은 run에 넘기는 skip(ms)로만 간다. 컴퓨터가 느려도 250ms 안에서 다시 하는 횟수가 같다. */
function withClock(run) {
  let now = performance.now();
  performance.now = () => now;
  try { return run(ms => { now += ms; }); }
  finally { delete performance.now; }
}

// Windows 기존 배정의 registry 교체만 재시도한다. 새 루트와 원장에는 대기를 적용하지 않는다. 가로챈 시도마다 intercept(몇 번째, skip)를 부른다.
function assignmentReplacement(recover = false) {
  const { project, rootId } = rootProject();
  const planA = plan(project, ['A', 'E'], { rootId });
  const file = requestFile(body(approve(planA, ready(project, planA))));
  const control = path.join(project, '.memory', 'worktrees');
  const target = path.join(control, 'registry.json');
  const pending = name => path.join(control, '.' + name + '.' + planA.operationId + '.pending');
  if (recover) crashAt(project, file, { step: 'journal-prepared' });
  let attempts = 0;
  const run = intercept => withClock(skip => withFs('renameSync', (rename, from, to) => {
    if (from !== pending('registry.json') || to !== target) return rename(from, to);
    attempts++;
    intercept(attempts, skip);
    return rename(from, to);
  }, () => retryAfterCrash(project, file)));
  return { project, file, control, target, pending, planA, run, count: () => attempts };
}

const deniedAttempts = process.platform === 'win32' ? 4 : 1;

if (process.platform === 'win32') {
  for (const recover of [false, true]) {
    test('assignment retry: transient EPERM commits once during ' + (recover ? 'recovery' : 'a new assignment'), () => {
      const { project, file, planA, run, count } = assignmentReplacement(recover);
      const old = registryOf(project);
      const prior = ledgerOf(project).operations;
      const result = run(attempt => { if (attempt === 1) throw failure('EPERM'); });
      assert.equal(count(), 2);
      assert.deepEqual([result.exit, result.result.status, result.result.generation], [0, 'reserved', old.generation + 1]);
      const latest = registryOf(project);
      assert.deepEqual(latest.batches.slice(0, -1), old.batches);
      assert.equal(latest.batches.at(-1).batchId, planA.proposal.batchId);
      assert.equal(latest.generation, old.generation + 1);
      const ledger = ledgerOf(project).operations;
      assert.deepEqual(ledger.slice(0, -1), prior);
      assert.equal(ledger.at(-1).operationId, planA.operationId);
      assert.deepEqual(leftovers(project), []);
      const saved = state(project);
      assert.equal(assign(['assign', project, file]).result.status, 'reserved');
      assert.deepEqual(state(project), saved);
    });
  }

  for (const [change, reason] of [
    ['owner', 'owner-unknown'], ['lock generation', 'owner-unknown'], ['takeover', 'owner-unknown'],
    ['request', 'request-mismatch'], ['journal', 'journal-conflict'], ['generation', 'external-change'],
    ['target bytes', 'external-change'], ['target now matches after', 'external-change'], ['ledger', 'external-change'],
    ['registry pending', 'recovery-data-missing'], ['ledger pending', 'recovery-data-missing'],
  ]) {
    test('assignment retry: a change before the next attempt is preserved: ' + change, () => {
      const { project, control, target, pending, file, run, count } = assignmentReplacement(change === 'takeover');
      const lock = path.join(control, 'writer.lock');
      const journal = path.join(control, 'journal.json');
      const ledger = path.join(control, 'applied.json');
      const proposed = pending('registry.json');
      const files = [lock, journal, target, ledger, proposed, pending('applied.json'), file];
      const bytes = () => files.map(name => hash(fs.readFileSync(name)));
      let expected;
      const result = run(attempt => {
        if (attempt !== 1) return;
        const edit = (name, mutate) => {
          const obj = JSON.parse(fs.readFileSync(name));
          mutate(obj);
          put(name, JSON.stringify(obj, null, 2) + '\n');
        };
        if (change === 'owner') edit(lock, row => { row.ownerNonce = id(); });
        if (change === 'lock generation') edit(lock, row => { row.expectedGeneration++; });
        if (change === 'takeover') {
          const marker = path.join(control, 'takeover-' + JSON.parse(fs.readFileSync(lock)).ownerNonce + '.json');
          files.push(marker);
          edit(marker, row => { row.ownerNonce = id(); });
        }
        if (change === 'request') edit(file, row => { row.approval.evidence = '다른 승인 기록'; });
        if (change === 'journal') edit(journal, row => { row.targets[0].after = '0'.repeat(64); });
        if (change === 'generation') edit(target, row => { row.generation++; });
        if (change === 'target bytes') fs.appendFileSync(target, ' ');
        if (change === 'target now matches after') put(target, fs.readFileSync(proposed));
        if (change === 'ledger') fs.appendFileSync(ledger, ' ');
        if (change === 'registry pending') fs.appendFileSync(proposed, ' ');
        if (change === 'ledger pending') fs.appendFileSync(pending('applied.json'), ' ');
        expected = bytes();
        throw failure('EPERM');
      });
      assert.equal(count(), 1);
      expectBlocked(result, reason);
      assert.deepEqual(bytes(), expected);
    });
  }

  test('assignment retry: no new rename after the deadline expires during verification', () => {
    const { project, target, run, count } = assignmentReplacement();
    let wait = null, delayed = false;
    const out = withFs('openSync', (open, file, ...args) => {
      if (wait && !delayed && file === target) {
        delayed = true;
        wait(250);
      }
      return open(file, ...args);
    }, () => run((attempt, skip) => { wait = skip; throw failure('EPERM'); }));
    assert.ok(delayed);
    assert.equal(count(), 1);
    assert.deepEqual([out.exit, out.result.reason], [2, 'write-failed']);
    assert.equal(registryOf(project).generation, 0);
    assert.equal(ledgerOf(project).operations.length, 1);
    assert.equal(leftovers(project).length, 3);
  });

  test('assignment retry: a non-EPERM after the first refusal stops the loop', () => {
    const { project, run, count } = assignmentReplacement();
    const out = run(n => { throw failure(n === 1 ? 'EPERM' : 'EIO'); });
    assert.deepEqual([count(), out.exit, out.result.reason], [2, 2, 'write-failed']);
    assert.equal(registryOf(project).generation, 0);
    assert.equal(ledgerOf(project).operations.length, 1);
  });
}

test('assignment retry: other errors, first registration and the ledger are attempted once', () => {
  for (const [first, name, code] of [[false, 'registry.json', 'EACCES'], [false, 'registry.json', 'EIO'],
    [true, 'registry.json', 'EPERM'], [false, 'applied.json', 'EPERM']]) {
    const { project, rootId } = first ? { project: newProject(), rootId: id() } : rootProject();
    const planA = plan(project, ['A', 'E'], { rootId });
    const input = approve(planA, ready(project, planA));
    const control = path.join(project, '.memory', 'worktrees');
    const pending = path.join(control, '.' + name + '.' + input.operationId + '.pending');
    let attempts = 0;
    const out = withFs('renameSync', (rename, from, to) => {
      if (from === pending && to === path.join(control, name)) { attempts++; throw failure(code); }
      return rename(from, to);
    }, () => runAssign(project, input));
    assert.deepEqual([attempts, out.exit, out.result.reason], [1, 2, 'write-failed']);
    assert.ok(fs.existsSync(pending));
    assert.ok(fs.existsSync(path.join(control, 'writer.lock')));
  }
});

test('a denied registry replacement keeps the prepared assignment until its owner retries', () => {
  const { project, rootId } = rootProject();
  const one = plan(project, ['A', 'E'], { rootId });
  const two = plan(project, ['A', 'F'], { rootId });
  const file = requestFile(body(approve(one, ready(project, one))));
  const rival = requestFile(body(approve(two, ready(project, two))));
  const original = registryOf(project);
  const ledger = ledgerOf(project);

  // 잠금을 잡은 프로세스가 끝나야 같은 요청으로 복구할 수 있다. 이미 만든 요청 파일을 시작 신호로 쓴다.
  const config = configFile({ mode: 'race', project, request: file, go: file, denyRegistry: true });
  const child = spawnSync(process.execPath, [fx.runner, helperUrl, config],
    { env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  const first = JSON.parse(child.stdout);
  assert.deepEqual([first.exit, first.result.status, first.result.reason], [2, 'error', 'write-failed']);
  assert.deepEqual(JSON.parse(raceReport([first])), [{
    exit: 2, status: 'error', reason: 'write-failed', busy: 0, unreadable: 0,
    writeFailure: {
      step: 'journal-prepared', registryAttempts: deniedAttempts, registryError: 'EPERM', generation: 0, owner: 'active', journal: 'prepared',
    },
  }]);
  assert.deepEqual(registryOf(project), original);
  assert.deepEqual(ledgerOf(project), ledger);
  const pending = name => '.' + name + '.' + one.operationId + '.pending';
  assert.deepEqual(leftovers(project).sort(), [pending('applied.json'), pending('registry.json'), 'writer.lock']);
  const held = state(project);
  const waiting = assign(['assign', project, rival]);
  assert.deepEqual([waiting.exit, waiting.result.status, waiting.result.reason, waiting.result.operation],
    [1, 'busy', 'interrupted', one.operationId]);
  assert.deepEqual(state(project), held);

  // 교체가 계속 거부되면 복구도 실패해야 하며 원래 pending과 잠금은 그대로 남아야 한다.
  const control = path.join(project, '.memory', 'worktrees');
  let denied = 0;
  const again = withClock(() => withFs('renameSync', (rename, from, to) => {
    if (from === path.join(control, pending('registry.json')) && to === path.join(control, 'registry.json')) {
      denied++;
      throw failure('EPERM');
    }
    return rename(from, to);
  }, () => retryAfterCrash(project, file)));
  assert.equal(denied, deniedAttempts);
  assert.deepEqual([again.exit, again.result.status, again.result.reason], [2, 'error', 'write-failed']);
  assert.deepEqual(state(project), held);

  const recovered = retryAfterCrash(project, file);
  assert.deepEqual([recovered.exit, recovered.result.status, recovered.result.generation], [0, 'reserved', 1]);
  const registry = registryOf(project);
  assert.deepEqual(registry.batches.slice(0, -1), original.batches);
  assert.deepEqual(registry.batches.map(batch => batch.batchId), [original.batches[0].batchId, one.proposal.batchId]);
  assert.equal(registry.generation, 1);
  const applied = ledgerOf(project).operations;
  assert.deepEqual(applied.slice(0, -1), ledger.operations);
  assert.equal(applied.at(-1).operationId, one.operationId);
  assert.deepEqual(leftovers(project), []);
  const settled = state(project);
  assert.equal(assign(['assign', project, file]).result.status, 'reserved');
  assert.deepEqual(state(project), settled);
  const loser = assign(['assign', project, rival]);
  expectBlocked(loser, 'proposal-changed');
  assert(loser.result.changes.some(item => item.code === 'held' && item.values.includes('already-assigned')));
  assert.deepEqual(state(project), settled);
});

test('a request file changed under the same operation is refused after its interrupted original is finished', () => {
  const { project, rootId } = rootProject();
  const request = plan(project, ['A', 'E'], { rootId });
  const approved = approve(request, ready(project, request));
  const file = requestFile(body(approved));
  crashAt(project, file, { step: 'journal-prepared' });
  // status는 중단된 assign journal과 잠금을 읽기만 한다.
  const seen = status(['status', project]);
  assert.deepEqual([seen.exit, seen.result.mode, seen.result.journal, seen.result.lock.operationId],
    [0, 'root', { operationId: request.operationId, step: 'prepared' }, request.operationId]);
  // 같은 operationId로 내용만 바꾼 요청이다. journal의 원래 요청을 마친 뒤 다름을 알린다.
  const edited = requestFile(body({ ...approved, approval: { ...approved.approval, evidence: '다른 답변' } }));
  let out;
  for (let attempt = 0; attempt < 40; attempt++) {
    out = assign(['assign', project, edited]);
    if (out.result.reason !== 'running') break;
    sleep(50);
  }
  expectBlocked(out, 'request-mismatch');
  assert.deepEqual(leftovers(project), []);
  assert.equal(assign(['assign', project, file]).result.status, 'reserved');
  assert.equal(registryOf(project).batches.length, 2);
});

// 되돌림 경로의 중단: 잠금 안 재확인에서 Task가 바뀌어 최초 등록을 되돌리다가 강제 종료된다.
const rollbackKillPoints = [
  ['after clearing its items, before removing the control folder', 'releasing', 'incomplete'],
  ['right after the control folder is renamed away', 'control-removed', 'init'],
];

for (const [label, killStep, phase] of rollbackKillPoints) {
  test(`a first registration rolled back and interrupted ${label} leaves no empty control folder`, () => {
    const project = newProject();
    const request = plan(project, ['A', 'B']);
    const file = requestFile(body(approve(request, ready(project, request))));
    const taskFile = path.join(taskFolder(project, 'A'), 'task.md');
    const original = fs.readFileSync(taskFile, 'utf8');
    crashAt(project, file, { step: killStep }, { step: 'locked', file: taskFile, text: taskDoc({ ...T.A, revision: 3 }) });
    const control = path.join(project, '.memory', 'worktrees');
    if (phase === 'incomplete') {
      // 이 요청의 잠금만 남은 제어 폴더다. 같은 요청이 이어 간다.
      assert.equal(modeOf(project).reason, 'control-incomplete');
      assert.deepEqual(fs.readdirSync(control), ['writer.lock']);
    } else {
      // 제어 폴더는 이미 없고 이 요청의 임시 폴더만 남는다.
      assert.equal(fs.existsSync(control), false);
      assert.equal(modeOf(project).mode, 'single');
      assert.deepEqual(leftovers(project), [`.worktrees.${request.operationId}.init`]);
    }
    // 바뀐 Task 그대로 같은 요청을 다시 실행하면 되돌림을 마치고 원래 상태(single)로 둔다.
    const again = retryAfterCrash(project, file);
    expectBlocked(again, 'proposal-changed');
    assert.equal(fs.existsSync(control), false);
    assert.equal(modeOf(project).mode, 'single');
    assert.deepEqual(leftovers(project), []);
    assert.deepEqual(configValues(project), []);
    // Task를 되돌리면 같은 요청이 한 번 기록한다.
    fs.writeFileSync(taskFile, original);
    const out = assign(['assign', project, file]);
    assert.deepEqual([out.result.status, out.result.generation], ['reserved', 0], JSON.stringify(out.result));
    assert.equal(registryOf(project).batches.length, 1);
    assert.deepEqual(leftovers(project), []);
  });
}

test('a recovery interrupted again is finished once by the same request, for a first registration and at the root', () => {
  // 최초 등록: preparing journal 뒤 중단, 넘겨받은 복구가 잠금 직후 다시 중단, 세 번째 실행이 한 번 기록한다.
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  crashAt(project, file, { step: 'journal-preparing' });
  crashAt(project, file, { step: 'locked' });
  assert.equal(modeOf(project).reason, 'control-incomplete');
  const out = retryAfterCrash(project, file);
  assert.deepEqual([out.result.status, out.result.generation], ['reserved', 0], JSON.stringify(out.result));
  assert.equal(registryOf(project).batches.length, 1);
  assert.deepEqual(configValues(project), [registryOf(project).repositoryId]);
  assert.deepEqual(ledgerOf(project).operations.map(item => item.operationId), [request.operationId]);
  assert.deepEqual(leftovers(project), []);
  // 루트: prepared journal 뒤 중단, 넘겨받은 복구가 registry를 바꾼 직후 다시 중단, 세 번째 실행이 마친다.
  const { project: root, rootId } = rootProject();
  const second = plan(root, ['A', 'E'], { rootId });
  const rootFile = requestFile(body(approve(second, ready(root, second))));
  crashAt(root, rootFile, { step: 'journal-prepared' });
  crashAt(root, rootFile, { step: 'applied', path: 'worktrees/registry.json' });
  const done = retryAfterCrash(root, rootFile);
  assert.deepEqual([done.result.status, done.result.generation], ['reserved', 1], JSON.stringify(done.result));
  assert.equal(registryOf(root).batches.length, 2);
  assert.deepEqual(leftovers(root), []);
  const kept = state(root);
  assert.equal(assign(['assign', root, rootFile]).result.status, 'reserved');
  assert.deepEqual(state(root), kept);
});

test('a record that would pass the read limit is not written and the registry stays readable', () => {
  const { project, rootId } = rootProject();
  // 지문은 기존 배정의 승인 근거와 무관하므로 registry를 키우기 전에 확인해 둔다.
  const request = plan(project, ['A', 'E'], { rootId });
  const approved = approve(request, ready(project, request));
  // 테스트 준비로만 registry를 직접 키운다(판별·제안이 해석하지 않는 기존 배정의 승인 근거). 판독 한도(1 MiB)에 조금 못 미치게 맞춘다.
  const file = path.join(project, '.memory', 'worktrees', 'registry.json');
  const grown = registryOf(project);
  const serialize = value => JSON.stringify(value, null, 2) + '\n';
  grown.batches[0].approval.evidence = '';
  const room = 1024 * 1024 - 1000 - Buffer.byteLength(serialize(grown));
  grown.batches[0].approval.evidence = 'x'.repeat(room);
  put(file, serialize(grown));
  assert.equal(fs.statSync(file).size, 1024 * 1024 - 1000);
  assert.equal(modeOf(project).mode, 'root');
  const before = state(project);
  // 승인 없는 확인도 기록과 같은 기준으로 멈춘다.
  expectBlocked(runAssign(project, request), 'record-too-large');
  expectBlocked(runAssign(project, approved), 'record-too-large');
  assert.deepEqual(state(project), before);
  assert.deepEqual(leftovers(project), []);
  assert.equal(modeOf(project).mode, 'root');
});

test('a first registration whose record would pass the read limit stops at the check, before the repository id is written', () => {
  const project = newProject();
  const names = ['A', 'B', 'E', 'F', 'G', 'Y'];
  // 요청 파일은 판독 한도 안이지만, 같은 선언을 들여쓰기로 적는 registry는 한도를 넘는 크기다.
  const long = (prefix, index) => `${prefix}/${String(index).padStart(3, '0')}-${'p'.repeat(258)}`;
  const tasks = names.map(name => ({ key: T[name].key,
    writes: Array.from({ length: 256 }, (_, index) => long(`w-${name}`, index)),
    reads: Array.from({ length: 256 }, (_, index) => long(`r-${name}`, index)),
    contracts: Array.from({ length: 170 }, (_, index) => `c-${name}-${String(index).padStart(3, '0')}-${'k'.repeat(180)}`),
    integrationRequired: true }));
  const request = plan(project, names, { tasks });
  assert.ok(Buffer.byteLength(JSON.stringify(body(request))) < 1024 * 1024);
  const before = state(project);
  // 승인 유무와 관계없이 record-too-large다. 승인 지문 대조보다 먼저 멈추고, 저장소 ID 설정·제어 폴더를 만들지 않는다.
  expectBlocked(runAssign(project, request), 'record-too-large');
  expectBlocked(runAssign(project, approve(request, '0'.repeat(64))), 'record-too-large');
  assert.deepEqual(state(project), before);
  assert.deepEqual(configValues(project), []);
  assert.deepEqual(leftovers(project), []);
  assert.equal(modeOf(project).mode, 'single');
});

test('a reservation leaves room for the longest approval and the largest generation, so the gate can still rewrite the registry', () => {
  const { project, rootId } = rootProject();
  const limit = 1024 * 1024;
  const control = path.join(project, '.memory', 'worktrees');
  const registryFile = path.join(control, 'registry.json');
  const seed = registryOf(project);
  // 테스트 준비로만 기존 배정의 승인 근거(판별·제안이 해석하지 않는 값)와 generation을 직접 바꾼다.
  const setEvidence = length => {
    const value = structuredClone(seed);
    value.generation = 8;
    value.batches[0].approval.evidence = 'x'.repeat(length);
    put(registryFile, JSON.stringify(value, null, 2) + '\n');
  };
  setEvidence(1);
  const request = plan(project, ['A', 'E'], { rootId });
  // 가장 긴 형태의 승인이다. 근거는 JSON에서 각 6바이트로 적히는 짝 없는 서로게이트 500자, 시각은 나노초와 offset을 둔 형식이다.
  const approved = { ...request, approval: { evidence: '\ud800'.repeat(500), fingerprint: ready(project, request),
    checkedAt: '2026-12-17T17:30:00.123456789+09:00' } };
  // 같은 배정을 한 번 기록해 기록 뒤 크기를 잰 다음 제어 폴더를 그대로 되돌린다.
  const snapshot = new Map(fs.readdirSync(control).map(name => [name, fs.readFileSync(path.join(control, name))]));
  assert.equal(runAssign(project, approved).result.status, 'reserved');
  const measured = fs.statSync(registryFile).size;
  for (const name of fs.readdirSync(control)) if (!snapshot.has(name)) fs.rmSync(path.join(control, name));
  for (const [name, bytes] of snapshot) fs.writeFileSync(path.join(control, name), bytes);
  assert.equal(registryOf(project).generation, 8);
  // 기록 뒤 크기가 판독 한도와 같아지면 관문이 generation을 올려 다시 쓸 자리가 없다. 확인도 기록도 record-too-large다.
  setEvidence(1 + limit - measured);
  const before = state(project);
  expectBlocked(runAssign(project, { ...request, operationId: id() }), 'record-too-large');
  expectBlocked(runAssign(project, { ...approved, operationId: id() }), 'record-too-large');
  assert.deepEqual(state(project), before);
  // 가장 큰 generation(16자리)과 실제 generation(1자리)의 차이인 15바이트만큼 줄이면 확인과 기록을 통과한다.
  setEvidence(1 + limit - 15 - measured);
  assert.equal(ready(project, { ...request, operationId: id() }), approved.approval.fingerprint);
  const out = runAssign(project, { ...approved, operationId: id() });
  assert.deepEqual([out.result.status, out.result.generation], ['reserved', 9], JSON.stringify(out.result));
  assert.equal(fs.statSync(registryFile).size, limit - 15);
  // 관문이 generation을 올려 registry를 다시 써도 한도 안이고 루트는 그대로 판별된다.
  const current = path.join(project, '.memory', 'current.md');
  const source = path.join(fx.requests, `s${++fx.counter}.md`);
  put(source, '# Current\n\n- Active Task: 없음\n- note\n');
  const gate = write(['write', project, requestFile({ version: 1, operationId: id(), workspaceId: rootId, kind: 'plan', generation: 9, session: null,
    replaces: null, task: null, files: [{ path: 'current.md', before: hash(fs.readFileSync(current)), after: hash(fs.readFileSync(source)), source }],
    folders: [], history: null })]);
  assert.equal(gate.result.status, 'applied', JSON.stringify(gate.result));
  assert.equal(registryOf(project).generation, 10);
  assert.ok(fs.statSync(registryFile).size <= limit);
  assert.equal(modeOf(project).mode, 'root');
});

// 같은 요청의 복구 경합과 임시 폴더 ------------------------------------------------------------------------------------

test('another run of the same request waits while a taken-over rollback keeps its marker until the control folder is renamed away', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  const taskFile = path.join(taskFolder(project, 'A'), 'task.md');
  const original = fs.readFileSync(taskFile, 'utf8');
  const control = path.join(project, '.memory', 'worktrees');
  const init = path.join(project, '.memory', `.worktrees.${request.operationId}.init`);
  // 잠금 직후 강제 종료해 끝난 소유자의 잠금을 남긴다. 다음 실행은 이양 기록으로 넘겨받는다.
  crashAt(project, file, { step: 'locked' });
  const marker = `takeover-${JSON.parse(fs.readFileSync(path.join(control, 'writer.lock'), 'utf8')).ownerNonce}.json`;
  fs.writeFileSync(taskFile, taskDoc({ ...T.A, revision: 3 }));
  let out, seen;
  for (let attempt = 0; attempt < 40; attempt++) {
    seen = {};
    // 되돌림의 이름 바꾸기 직전과 직후에 같은 요청의 다른 실행이 끼어든다.
    out = assign(['assign', project, file], { onStep(name) {
      if (name !== 'releasing' && name !== 'control-removed') return;
      const items = fs.readdirSync(name === 'releasing' ? control : init).sort();
      const nested = assign(['assign', project, file]);
      seen[name] = [items, nested.result.status, nested.result.reason];
    } });
    if (out.result.status !== 'busy' || out.result.reason !== 'running') break;
    sleep(50);
  }
  expectBlocked(out, 'proposal-changed');
  // 이 실행의 이양 기록이 이름 바꾸기 뒤까지 남아 있어 다른 실행은 넘겨받지 못하고 기다린다.
  assert.deepEqual(seen, {
    releasing: [[marker, 'writer.lock'], 'busy', 'running'],
    'control-removed': [[marker, 'writer.lock'], 'busy', 'running'],
  });
  assert.equal(modeOf(project).mode, 'single');
  assert.deepEqual(leftovers(project), []);
  assert.deepEqual(configValues(project), []);
  fs.writeFileSync(taskFile, original);
  const done = retryAfterCrash(project, file);
  assert.deepEqual([done.result.status, done.result.generation], ['reserved', 0], JSON.stringify(done.result));
  assert.deepEqual(leftovers(project), []);
});

test('a leftover temporary folder is cleared only when every record is this request\'s ended owner, checked again before deletion', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  crashAt(project, file, { step: 'init-created' });
  const init = path.join(project, '.memory', `.worktrees.${request.operationId}.init`);
  const lockFile = path.join(init, 'writer.lock');
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  // 되돌림이 이름을 바꾼 뒤 멈추면 임시 폴더에 이양 기록이 남는다. 그 형태를 테스트 준비로 만든다.
  const markerFile = path.join(init, `takeover-${lock.ownerNonce}.json`);
  const marker = fields => JSON.stringify({ version: 1, operationId: request.operationId, ownerNonce: id(), previousNonce: lock.ownerNonce,
    createdAt: lock.createdAt, pid: lock.pid, host: lock.host, ...fields }, null, 2) + '\n';
  // 다른 요청의 기록은 owner-unknown이고 지우지 않는다.
  put(markerFile, marker({ operationId: id() }));
  let before = state(project);
  expectBlocked(assign(['assign', project, file]), 'owner-unknown');
  assert.deepEqual(state(project), before);
  // 같은 요청이라도 소유자가 살아 있으면 기다린다.
  put(markerFile, marker({ pid: process.pid }));
  before = state(project);
  const live = assign(['assign', project, file]);
  assert.deepEqual([live.result.status, live.result.reason], ['busy', 'running']);
  assert.deepEqual(state(project), before);
  // 종료를 확인한 뒤 지우기 전에 기록이 바뀌면 기다린다. 바뀐 기록은 그대로 둔다(어느 기록을 먼저 다시 보든 아무것도 지우지 않는다).
  put(markerFile, marker({}));
  const replacedMarker = marker({});
  const replacedLock = JSON.stringify({ ...lock, ownerNonce: id() }, null, 2) + '\n';
  let checked = false, out;
  for (let attempt = 0; attempt < 40 && !checked; attempt++) {
    out = assign(['assign', project, file], { onStep(name) {
      if (name !== 'init-checked') return;
      checked = true;
      fs.writeFileSync(markerFile, replacedMarker);
      fs.writeFileSync(lockFile, replacedLock);
    } });
    if (!checked) sleep(50);
  }
  assert.ok(checked);
  assert.deepEqual([out.result.status, out.result.reason], ['busy', 'running'], JSON.stringify(out.result));
  assert.deepEqual([fs.readFileSync(markerFile, 'utf8'), fs.readFileSync(lockFile, 'utf8')], [replacedMarker, replacedLock]);
  // 잠금을 먼저 지운 뒤 멈춰 이양 기록만 남은 폴더도 같은 요청이 지우고 한 번 기록한다.
  fs.unlinkSync(lockFile);
  const done = retryAfterCrash(project, file);
  assert.deepEqual([done.result.status, done.result.generation], ['reserved', 0], JSON.stringify(done.result));
  assert.deepEqual(leftovers(project), []);
});

test('a rollback after two interrupted takeovers removes every marker it passed through and its own, leaving nothing behind', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  const taskFile = path.join(taskFolder(project, 'A'), 'task.md');
  const original = fs.readFileSync(taskFile, 'utf8');
  const control = path.join(project, '.memory', 'worktrees');
  const init = path.join(project, '.memory', `.worktrees.${request.operationId}.init`);
  // 잠금 직후 두 번 강제 종료한다. 두 번째 실행은 첫 잠금을 넘겨받은 이양 기록을 남기고 끝난다.
  crashAt(project, file, { step: 'locked' });
  const first = JSON.parse(fs.readFileSync(path.join(control, 'writer.lock'), 'utf8')).ownerNonce;
  crashAt(project, file, { step: 'locked' });
  const passed = `takeover-${first}.json`;
  assert.deepEqual(fs.readdirSync(control).sort(), [passed, 'writer.lock']);
  const second = JSON.parse(fs.readFileSync(path.join(control, passed), 'utf8')).ownerNonce;
  // 세 번째 실행은 두 이양 기록을 거쳐 넘겨받고, Task가 바뀌어 되돌린다. 이름 바꾼 임시 폴더에는 거친 기록과 자기 기록이 함께 있다.
  fs.writeFileSync(taskFile, taskDoc({ ...T.A, revision: 3 }));
  let out, seen;
  for (let attempt = 0; attempt < 40; attempt++) {
    seen = null;
    out = assign(['assign', project, file], { onStep(name) { if (name === 'control-removed') seen = fs.readdirSync(init).sort(); } });
    if (out.result.status !== 'busy' || out.result.reason !== 'running') break;
    sleep(50);
  }
  expectBlocked(out, 'proposal-changed');
  assert.deepEqual(seen, [passed, `takeover-${second}.json`, 'writer.lock'].sort());
  // 거친 기록과 자기 기록을 모두 지워 임시 폴더도 남지 않는다.
  assert.equal(fs.existsSync(control), false);
  assert.equal(modeOf(project).mode, 'single');
  assert.deepEqual(leftovers(project), []);
  assert.deepEqual(configValues(project), []);
  fs.writeFileSync(taskFile, original);
  const done = retryAfterCrash(project, file);
  assert.deepEqual([done.result.status, done.result.generation], ['reserved', 0], JSON.stringify(done.result));
  assert.deepEqual(leftovers(project), []);
});

test('a leftover temporary folder that changes while it is cleared waits for a vanished or new record and goes on when the folder is already gone', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  crashAt(project, file, { step: 'init-created' });
  const init = path.join(project, '.memory', `.worktrees.${request.operationId}.init`);
  const lockFile = path.join(init, 'writer.lock');
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  // 같은 요청의 끝난 소유자가 남긴 이양 기록이다(테스트 준비).
  const marker = () => {
    const previous = id();
    return [path.join(init, `takeover-${previous}.json`), JSON.stringify({ version: 1, operationId: request.operationId, ownerNonce: id(),
      previousNonce: previous, createdAt: lock.createdAt, pid: lock.pid, host: lock.host }, null, 2) + '\n'];
  };
  // 단계 훅이 실제로 불릴 때까지 부른다. 강제 종료한 PID를 곧바로 다시 쓰면 소유자 종료를 확인하지 못해 그 전에 기다린다.
  const runAt = (stepName, action) => {
    let hit = false, out;
    for (let attempt = 0; attempt < 40 && !hit; attempt++) {
      out = assign(['assign', project, file], { onStep(name) { if (name === stepName && !hit) { hit = true; action(); } } });
      if (!hit) sleep(50);
    }
    assert.ok(hit, stepName);
    return out;
  };
  // 목록을 읽은 뒤 기록이 사라지면 같은 요청의 다른 실행이 정리하는 중이므로 기다린다.
  let out = runAt('init-listed', () => fs.unlinkSync(lockFile));
  assert.deepEqual([out.result.status, out.result.reason], ['busy', 'running'], JSON.stringify(out.result));
  assert.deepEqual(fs.readdirSync(init), []);
  // 확인한 뒤 새 기록이 생기면(폴더를 다시 만든 실행) 확인한 기록만 지우고, 새 기록과 폴더는 남긴 채 기다린다.
  const [oldFile, oldText] = marker();
  put(oldFile, oldText);
  const [newFile, newText] = marker();
  out = runAt('init-checked', () => put(newFile, newText));
  assert.deepEqual([out.result.status, out.result.reason], ['busy', 'running'], JSON.stringify(out.result));
  assert.deepEqual(fs.readdirSync(init), [path.basename(newFile)]);
  assert.equal(fs.readFileSync(newFile, 'utf8'), newText);
  // 기록을 지운 뒤 폴더가 이미 없으면(같은 요청의 다른 실행이 지움) 그대로 진행해 한 번 기록한다.
  out = runAt('init-cleared', () => fs.rmdirSync(init));
  assert.deepEqual([out.result.status, out.result.generation], ['reserved', 0], JSON.stringify(out.result));
  assert.equal(registryOf(project).batches.length, 1);
  assert.deepEqual(leftovers(project), []);
});

test('the same batch with only the base branch changed, at the same commit, is a conflict rather than the recorded reservation', () => {
  const project = newProject();
  const { approved } = reserve(project, plan(project, ['A', 'B']));
  fx.git(project, 'branch', 'other');
  const before = state(project);
  const moved = { ...approved, operationId: id(), proposal: { ...approved.proposal, base: 'other' } };
  expectBlocked(runAssign(project, moved), 'batch-conflict');
  assert.deepEqual(state(project), before);
  // 같은 기준 브랜치면 기록한 예약 그대로다.
  assert.equal(runAssign(project, { ...approved, operationId: id() }).result.status, 'reserved');
  assert.deepEqual(state(project), before);
});

test('a request stopped in its temporary folder clears it after another request created the root, then records once', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  const other = plan(project, ['E', 'F'], { rootId: request.rootId });
  const otherApproved = approve(other, ready(project, other));
  crashAt(project, file, { step: 'init-created' });
  assert.deepEqual(leftovers(project), [`.worktrees.${request.operationId}.init`]);
  assert.equal(runAssign(project, otherApproved).result.status, 'reserved');
  assert.equal(modeOf(project).mode, 'root');
  const out = retryAfterCrash(project, file);
  assert.deepEqual([out.result.status, out.result.generation], ['reserved', 1], JSON.stringify(out.result));
  assert.equal(registryOf(project).batches.length, 2);
  assert.deepEqual(leftovers(project), []);
});

test('a rollback interrupted after clearing a pending file still has its journal, and the same request records once', () => {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  // registry pending을 쓴 직후 실패해 되돌리다가, 첫 항목을 지운 직후 강제 종료된다.
  crashAt(project, file, { step: 'cleared' }, null, { step: 'pending', path: 'worktrees/registry.json' });
  const control = path.join(project, '.memory', 'worktrees');
  // journal은 마지막에 지우므로 pending보다 먼저 사라지지 않는다.
  assert.deepEqual(fs.readdirSync(control).sort(), ['journal.json', 'writer.lock']);
  assert.equal(modeOf(project).reason, 'control-incomplete');
  const out = retryAfterCrash(project, file);
  assert.deepEqual([out.result.status, out.result.generation], ['reserved', 0], JSON.stringify(out.result));
  assert.deepEqual(configValues(project), [registryOf(project).repositoryId]);
  assert.deepEqual(ledgerOf(project).operations.map(item => item.operationId), [request.operationId]);
  assert.deepEqual(leftovers(project), []);
});

test('a rollback or a stopped first registration keeps a lock in the temporary folder that this run did not take', () => {
  const withNonce = file => JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ownerNonce: id() }, null, 2) + '\n';
  // 되돌림: 잠금 안 재확인에서 Task가 바뀌어 되돌리고, 이름을 바꾼 직후 임시 폴더의 잠금이 다른 nonce로 바뀐다.
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  const taskFile = path.join(taskFolder(project, 'A'), 'task.md');
  const init = path.join(project, '.memory', `.worktrees.${request.operationId}.init`);
  let replaced = null;
  const out = assign(['assign', project, file], { onStep(name) {
    if (name === 'locked') fs.writeFileSync(taskFile, taskDoc({ ...T.A, revision: 3 }));
    if (name === 'control-removed') {
      replaced = withNonce(path.join(init, 'writer.lock'));
      fs.writeFileSync(path.join(init, 'writer.lock'), replaced);
    }
  } });
  expectBlocked(out, 'proposal-changed');
  assert.deepEqual(fs.readdirSync(init), ['writer.lock']);
  assert.equal(fs.readFileSync(path.join(init, 'writer.lock'), 'utf8'), replaced);
  // 그 잠금의 소유자(이 프로세스)가 살아 있으므로 같은 요청의 다시 실행은 기다린다.
  const again = assign(['assign', project, file]);
  assert.deepEqual([again.result.status, again.result.reason], ['busy', 'running']);

  // 최초 등록: 임시 폴더에 잠금을 넣은 직후 그 잠금이 바뀌고 다른 요청이 제어 폴더를 만든다.
  const second = newProject();
  const next = plan(second, ['A', 'B']);
  const nextFile = requestFile(body(approve(next, ready(second, next))));
  const nextInit = path.join(second, '.memory', `.worktrees.${next.operationId}.init`);
  let kept = null;
  const held = assign(['assign', second, nextFile], { onStep(name) {
    if (name !== 'init-created') return;
    kept = withNonce(path.join(nextInit, 'writer.lock'));
    fs.writeFileSync(path.join(nextInit, 'writer.lock'), kept);
    fs.mkdirSync(path.join(second, '.memory', 'worktrees'));
  } });
  assert.deepEqual([held.exit, held.result.status, held.result.reason], [1, 'busy', 'held'], JSON.stringify(held.result));
  assert.equal(fs.readFileSync(path.join(nextInit, 'writer.lock'), 'utf8'), kept);
  assert.deepEqual(configValues(second), []);
});


// ---------------------------------------------------------------------------------------------------------------------
// 같은 요청의 동시 복구·되돌림·임시 폴더 정리 경합. 읽기·열기 사이의 경합은 도우미가 쓰는 fs 함수를 이 테스트 동안만 감싸 만든다.

/**
 * fs[name]을 감싼 채 run을 부르고 원래 함수로 되돌린다. wrap은 원래 함수와 인자를 받는다. 'realpathSync.native'는 도우미가 실제 경로를
 * 확인할 때 부르는 그 함수를 감싼다(fs.realpathSync를 감싸면 native가 사라진다).
 */
function withFs(name, wrap, run) {
  const [owner, key] = name === 'realpathSync.native' ? [fs.realpathSync, 'native'] : [fs, name];
  const original = owner[key];
  owner[key] = function (...args) { return wrap(original.bind(owner), ...args); };
  try { return run(); }
  finally { owner[key] = original; }
}

/** 지금 호출이 도우미의 그 함수 안에서 일어났는지 본다. */
const calledFrom = name => {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  try { return new RegExp(`\\b${name}\\b`).test(new Error().stack); }
  finally { Error.stackTraceLimit = limit; }
};

const failure = code => Object.assign(new Error(code), { code });

/** 같은 요청의 끝난 소유자(강제 종료한 프로세스)나 지정한 프로세스의 잠금 사본이다. 테스트 준비로 쓴다. */
const lockCopy = (lock, fields = {}) => JSON.stringify({ ...lock, ownerNonce: id(), ...fields }, null, 2) + '\n';

/**
 * 다른 요청의 끝난 최초 등록 임시 폴더(잠금 하나)를 둔다. 같은 요청의 복구·정리가 건드리면 안 되는 기록이다(테스트 준비).
 * name은 leftovers()에 나오는 이름이다.
 */
function foreignInit(project, lock) {
  const operationId = id();
  const name = `.worktrees.${operationId}.init`;
  const file = path.join(project, '.memory', name, 'writer.lock');
  const bytes = lockCopy(lock, { operationId });
  put(file, bytes);
  return { name, file, bytes };
}

/** 다른 요청의 임시 폴더가 그 잠금 하나만 든 채 bytes 그대로인지 본다. */
function keepsForeign(foreign) {
  assert.deepEqual(fs.readdirSync(path.dirname(foreign.file)), ['writer.lock']);
  assert.equal(fs.readFileSync(foreign.file, 'utf8'), foreign.bytes);
}

/** 이 요청이 남기면 안 되는 항목이다. 다른 요청의 임시 폴더는 뺀다. */
const ownLeftovers = (project, foreign) => leftovers(project).filter(name => name !== foreign.name);

/** fs 함수 여럿을 감싼 채 run을 부른다(withFs를 겹친다). */
const withAll = (wraps, run) => wraps.reduceRight((inner, [name, wrap]) => () => withFs(name, wrap, inner), run)();

/** run이 잠금이나 이양 기록을 만들려 했는지(publish의 linkSync) 함께 돌려준다. 넘겨받기 전에 멈췄는지 가린다. */
function watchingLinks(run) {
  let linked = false;
  const out = withFs('linkSync', (link, ...args) => { linked = true; return link(...args); }, run);
  return { out, linked };
}

/**
 * 잠금 직후 강제 종료해 이 요청의 끝난 잠금만 든 제어 폴더를 남기고, 같은 요청의 다른 실행이 첫 판별 뒤 임시 폴더를 만들어 잠금을 넣은 채
 * 멈춘 모습을 더한다(테스트 준비). Task를 바꿔 잠금 안 재확인이 보류되게 한다.
 */
function controlAndLeftover(pid) {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  const taskFile = path.join(taskFolder(project, 'A'), 'task.md');
  const original = fs.readFileSync(taskFile, 'utf8');
  const control = path.join(project, '.memory', 'worktrees');
  const init = path.join(project, '.memory', `.worktrees.${request.operationId}.init`);
  crashAt(project, file, { step: 'locked' });
  const lock = JSON.parse(fs.readFileSync(path.join(control, 'writer.lock'), 'utf8'));
  put(path.join(init, 'writer.lock'), lockCopy(lock, pid ? { pid } : {}));
  const foreign = foreignInit(project, lock);
  fs.writeFileSync(taskFile, taskDoc({ ...T.A, revision: 3 }));
  return { project, file, taskFile, original, control, init, foreign };
}

test('same-request race: a recovery waits while a live run of the same request holds a leftover temporary folder and changes nothing', () => {
  const { project, file } = controlAndLeftover(process.pid);
  const before = state(project);
  const steps = [];
  const live = assign(['assign', project, file], { onStep: name => steps.push(name) });
  assert.deepEqual([live.exit, live.result.status, live.result.reason], [1, 'busy', 'running'], JSON.stringify(live.result));
  // 남은 임시 폴더를 나열한 뒤, 넘겨받아 잠그기 전에 기다렸다.
  assert.ok(steps.includes('init-listed') && !steps.includes('locked'), steps.join());
  assert.deepEqual(state(project), before);
});

test('same-request race: a recovery clears an ended leftover temporary folder first, so its rollback does not fail again and again', () => {
  const { project, file, taskFile, original, control, foreign } = controlAndLeftover(null);
  // 넘겨받기 전에 그 폴더를 지우고, 되돌림이 이름을 바꿔 원래 상태(single)로 둔다. 다시 실행해도 write-failed가 되풀이되지 않는다.
  for (let round = 0; round < 2; round++) {
    const again = retryAfterCrash(project, file);
    expectBlocked(again, 'proposal-changed');
    assert.equal(fs.existsSync(control), false);
    assert.equal(modeOf(project).mode, 'single');
    assert.deepEqual(ownLeftovers(project, foreign), []);
    assert.deepEqual(configValues(project), []);
    keepsForeign(foreign);
  }
  fs.writeFileSync(taskFile, original);
  recordedOnce(retryAfterCrash(project, file), project, foreign);
});

/**
 * registry pending을 쓴 직후 실패해 되돌리다가 첫 항목을 지운 직후 강제 종료된 제어 폴더다(journal과 잠금이 남음). 그 잠금을 살아 있는
 * 소유자(되돌리는 중인 같은 요청의 다른 실행)의 것으로 둔다. hit·after는 경합을 일으킨 단계에서 채운다.
 */
function rollingBack() {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  const control = path.join(project, '.memory', 'worktrees');
  const lockFile = path.join(control, 'writer.lock');
  crashAt(project, file, { step: 'cleared' }, null, { step: 'pending', path: 'worktrees/registry.json' });
  assert.deepEqual(fs.readdirSync(control).sort(), ['journal.json', 'writer.lock']);
  const crashed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  fs.writeFileSync(lockFile, JSON.stringify({ ...crashed, pid: process.pid }, null, 2) + '\n');
  const foreign = foreignInit(project, crashed);
  return { project, file, control, lockFile, crashed, foreign, operationId: request.operationId, journal: path.join(control, 'journal.json'),
    init: path.join(project, '.memory', `.worktrees.${request.operationId}.init`), hit: false, after: null };
}

// 다시 실행이 제어 폴더·잠금을 다시 확인하거나 이 요청의 항목만 있는지 확인하는 사이 그 실행이 하는 일이다. 일어난 직후의 상태를
// after로 남긴다.
const rerunRaces = [
  ['the control folder is renamed away before it is checked again', s => ['lstatSync', (lstat, file, ...rest) => {
    if (!s.hit && file === s.control && calledFrom('resumeIncomplete')) {
      s.hit = true;
      fs.renameSync(s.control, s.init);
      s.after = state(s.project);
    }
    return lstat(file, ...rest);
  }]],
  ['the control folder is renamed away while its real path is checked', s => ['realpathSync.native', (real, file, ...rest) => {
    if (!s.hit && file === s.control && calledFrom('resumeIncomplete')) {
      s.hit = true;
      fs.renameSync(s.control, s.init);
      s.after = state(s.project);
    }
    return real(file, ...rest);
  }]],
  ['the control folder is renamed away before its lock is read', s => ['lstatSync', (lstat, file, ...rest) => {
    if (!s.hit && file === s.lockFile && calledFrom('resumeIncomplete') && !calledFrom('onlyOwnItems')) {
      s.hit = true;
      fs.renameSync(s.control, s.init);
      s.after = state(s.project);
    }
    return lstat(file, ...rest);
  }]],
  ['the lock is taken again while it is read', s => ['openSync', (open, file, ...rest) => {
    if (!s.hit && file === s.lockFile && calledFrom('resumeIncomplete') && !calledFrom('onlyOwnItems')) {
      s.hit = true;
      fs.unlinkSync(s.lockFile);
      fs.writeFileSync(s.lockFile, lockCopy(s.crashed, { pid: process.pid }));
      s.after = state(s.project);
    }
    return open(file, ...rest);
  }]],
  ['the journal is removed right after the items are listed', s => ['readdirSync', (readdir, dir, ...rest) => {
    const names = readdir(dir, ...rest);
    if (!s.hit && dir === s.control && calledFrom('onlyOwnItems')) {
      s.hit = true;
      fs.unlinkSync(s.journal);
      s.after = state(s.project);
    }
    return names;
  }]],
  ['the journal is removed between its check and its opening', s => ['openSync', (open, file, ...rest) => {
    if (!s.hit && file === s.journal && calledFrom('onlyOwnItems')) {
      s.hit = true;
      fs.unlinkSync(s.journal);
      s.after = state(s.project);
    }
    return open(file, ...rest);
  }]],
  ['the lock is taken again between its check and its opening', s => ['openSync', (open, file, ...rest) => {
    if (!s.hit && file === s.lockFile && calledFrom('onlyOwnItems')) {
      s.hit = true;
      fs.unlinkSync(s.lockFile);
      fs.writeFileSync(s.lockFile, lockCopy(s.crashed, { pid: process.pid }));
      s.after = state(s.project);
    }
    return open(file, ...rest);
  }]],
  ['the control folder is renamed away before its items are listed', s => ['readdirSync', (readdir, dir, ...rest) => {
    if (!s.hit && dir === s.control && calledFrom('onlyOwnItems')) {
      s.hit = true;
      fs.renameSync(s.control, s.init);
      s.after = state(s.project);
    }
    return readdir(dir, ...rest);
  }]],
];

for (const [label, race] of rerunRaces) {
  test(`same-request race: a rerun waits and writes nothing when ${label} by a live run of the same request rolling back`, () => {
    const s = rollingBack();
    const [name, wrap] = race(s);
    const { out, linked } = watchingLinks(() => withFs(name, wrap, () => assign(['assign', s.project, s.file])));
    assert.ok(s.hit, label);
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'busy', 'running'], JSON.stringify(out.result));
    // 넘겨받으려 하기 전에 기다렸고(잠금을 만들려 하지 않음) 아무것도 쓰지 않았다. 바뀐 것은 다른 실행이 한 일뿐이다.
    assert.equal(linked, false);
    assert.deepEqual(state(s.project), s.after);
  });
}

// 이 요청의 잠금(소유자 살아 있음)과 함께 이 요청의 것이 아니거나 확인할 수 없는 항목이 그대로 있으면, 사라진 것으로 보지 않고 보류한다.
// 제어 폴더나 잠금이 그대로 있는데 확인하거나 읽지 못해도 같다. setup은 그 항목을 두고, 실행하는 동안 감쌀 fs 함수 목록을 돌려준다.
// 감싼 함수는 의도한 호출에 닿았을 때 s.hit을 세운다.
const strangerItems = [
  ['another request\'s takeover record is in the control folder', s => {
    put(path.join(s.control, `takeover-${id()}.json`), JSON.stringify({ version: 1, operationId: id(), ownerNonce: id(),
      previousNonce: id(), createdAt: s.crashed.createdAt, pid: s.crashed.pid, host: s.crashed.host }, null, 2) + '\n');
    return [];
  }],
  ['a pending registry of this request is a folder', s => {
    fs.mkdirSync(path.join(s.control, `.registry.json.${s.operationId}.pending`));
    return [];
  }],
  ['the journal is still there but cannot be opened', s => [['openSync', (open, file, ...rest) => {
    if (file === s.journal && calledFrom('onlyOwnItems')) { s.hit = true; throw failure('EACCES'); }
    return open(file, ...rest);
  }]]],
  ['the control folder is reported missing while it is still there', s => [['readdirSync', (readdir, dir, ...rest) => {
    if (dir === s.control && calledFrom('onlyOwnItems')) { s.hit = true; throw failure('ENOENT'); }
    return readdir(dir, ...rest);
  }]]],
  ['a journal that cannot be opened cannot be checked again either', s => [['openSync', (open, file, ...rest) => {
    if (file === s.journal && calledFrom('onlyOwnItems')) throw failure('EACCES');
    return open(file, ...rest);
  }], ['lstatSync', (lstat, file, ...rest) => {
    if (file === s.journal && calledFrom('vanished')) { s.hit = true; throw failure('EPERM'); }
    return lstat(file, ...rest);
  }]]],
  ['the control folder is still there but its real path cannot be confirmed', s => [['realpathSync.native', (real, file, ...rest) => {
    if (file === s.control && calledFrom('resumeIncomplete')) { s.hit = true; throw failure('EACCES'); }
    return real(file, ...rest);
  }]]],
  ['the lock is still there but cannot be opened', s => [['openSync', (open, file, ...rest) => {
    if (file === s.lockFile && calledFrom('resumeIncomplete') && !calledFrom('onlyOwnItems')) { s.hit = true; throw failure('EACCES'); }
    return open(file, ...rest);
  }]]],
];

for (const [label, setup] of strangerItems) {
  test(`same-request race: a rerun stops with control-incomplete and changes nothing when ${label}`, () => {
    const s = rollingBack();
    const wraps = setup(s);
    const before = state(s.project);
    const { out, linked } = watchingLinks(() => withAll(wraps, () => assign(['assign', s.project, s.file])));
    assert.equal(s.hit, wraps.length > 0, label);
    expectBlocked(out, 'control-incomplete');
    assert.equal(linked, false);
    assert.deepEqual(state(s.project), before);
  });
}

/** 임시 폴더에 잠금을 넣은 직후 강제 종료해 이 요청의 끝난 잠금만 든 임시 폴더를 남긴다. */
function leftoverInit() {
  const project = newProject();
  const request = plan(project, ['A', 'B']);
  const file = requestFile(body(approve(request, ready(project, request))));
  crashAt(project, file, { step: 'init-created' });
  const init = path.join(project, '.memory', `.worktrees.${request.operationId}.init`);
  const lockFile = path.join(init, 'writer.lock');
  const foreign = foreignInit(project, JSON.parse(fs.readFileSync(lockFile, 'utf8')));
  return { project, file, init, lockFile, foreign };
}

/** 한 번 기록했고, 이 요청의 항목은 남지 않았으며, 다른 요청의 임시 폴더는 그대로다. */
function recordedOnce(out, project, foreign) {
  assert.deepEqual([out.exit, out.result.status, out.result.reason, out.result.generation], [0, 'reserved', null, 0], JSON.stringify(out.result));
  assert.equal(registryOf(project).batches.length, 1);
  assert.deepEqual(ownLeftovers(project, foreign), []);
  keepsForeign(foreign);
}

test('same-request race: a leftover temporary folder removed before it is listed lets the request go on; one still there but unlistable is owner-unknown', () => {
  let leftover = leftoverInit(), hit = false;
  const out = withFs('readdirSync', (readdir, dir, ...rest) => {
    if (!hit && dir === leftover.init && calledFrom('clearOwnInit')) {
      hit = true;
      fs.rmSync(leftover.init, { recursive: true });
    }
    return readdir(dir, ...rest);
  }, () => assign(['assign', leftover.project, leftover.file]));
  assert.ok(hit);
  recordedOnce(out, leftover.project, leftover.foreign);
  // 폴더가 그대로 있는데 목록을 읽지 못하면 owner-unknown이고 아무것도 지우지 않는다.
  leftover = leftoverInit();
  const before = state(leftover.project);
  const kept = withFs('readdirSync', (readdir, dir, ...rest) => {
    if (dir === leftover.init && calledFrom('clearOwnInit')) throw failure('EACCES');
    return readdir(dir, ...rest);
  }, () => assign(['assign', leftover.project, leftover.file]));
  expectBlocked(kept, 'owner-unknown');
  assert.deepEqual(state(leftover.project), before);
});

test('same-request race: a record that vanishes or changes between listing and reading waits, a folder that vanishes lets the request go on, and a record still there but unreadable is owner-unknown', () => {
  // 목록에 있던 기록이 확인과 열기 사이에 사라지면 기다린다. 남은 빈 폴더는 다음 실행이 지운다.
  let leftover = leftoverInit(), hit = false, after = null, made = false;
  // 기다릴 때는 정리에서 멈춰 임시 폴더를 다시 만들려 하지 않는다(만들려 했다면 그 mkdir의 EEXIST로도 같은 busy가 난다).
  const read = remove => withAll([['openSync', (open, file, ...rest) => {
    if (!hit && file === leftover.lockFile && calledFrom('clearOwnInit')) {
      hit = true;
      remove();
      after = state(leftover.project);
    }
    return open(file, ...rest);
  }], ['mkdirSync', (mkdir, dir, ...rest) => {
    if (dir === leftover.init) made = true;
    return mkdir(dir, ...rest);
  }]], () => assign(['assign', leftover.project, leftover.file]));
  let out = read(() => fs.unlinkSync(leftover.lockFile));
  assert.ok(hit);
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'busy', 'running'], JSON.stringify(out.result));
  assert.equal(made, false);
  assert.deepEqual(fs.readdirSync(leftover.init), []);
  assert.deepEqual(state(leftover.project), after);
  recordedOnce(retryAfterCrash(leftover.project, leftover.file), leftover.project, leftover.foreign);
  // 폴더째 사라졌으면 그대로 진행한다.
  leftover = leftoverInit();
  hit = false;
  out = read(() => fs.rmSync(leftover.init, { recursive: true }));
  assert.ok(hit);
  recordedOnce(out, leftover.project, leftover.foreign);
  // 확인과 열기 사이에 같은 요청의 다른 실행이 새 기록으로 바꾸면 기다리고, 바뀐 기록은 그대로 둔다.
  leftover = leftoverInit();
  hit = false;
  made = false;
  const replaced = lockCopy(JSON.parse(fs.readFileSync(leftover.lockFile, 'utf8')), { pid: process.pid });
  out = read(() => {
    fs.unlinkSync(leftover.lockFile);
    fs.writeFileSync(leftover.lockFile, replaced);
  });
  assert.ok(hit);
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'busy', 'running'], JSON.stringify(out.result));
  assert.equal(made, false);
  assert.deepEqual([fs.readdirSync(leftover.init), fs.readFileSync(leftover.lockFile, 'utf8')], [['writer.lock'], replaced]);
  assert.deepEqual(state(leftover.project), after);
  // 기록이 그대로 있는데 열지 못하면 owner-unknown이고 그 기록은 그대로다.
  leftover = leftoverInit();
  const before = state(leftover.project);
  out = withFs('openSync', (open, file, ...rest) => {
    if (file === leftover.lockFile && calledFrom('clearOwnInit')) throw failure('EACCES');
    return open(file, ...rest);
  }, () => assign(['assign', leftover.project, leftover.file]));
  expectBlocked(out, 'owner-unknown');
  assert.deepEqual(state(leftover.project), before);
});

test('same-request race: a leftover temporary folder removed after its records were checked lets the request go on', () => {
  const leftover = leftoverInit();
  let hit = false, out;
  // 강제 종료한 PID를 곧바로 다시 쓰면 소유자 종료를 확인하지 못해 확인 단계 전에 기다린다. 그때만 다시 부른다.
  for (let attempt = 0; attempt < 40 && !hit; attempt++) {
    out = assign(['assign', leftover.project, leftover.file], { onStep(name) {
      if (name === 'init-checked' && !hit) { hit = true; fs.rmSync(leftover.init, { recursive: true }); }
    } });
    if (!hit) sleep(50);
  }
  assert.ok(hit);
  recordedOnce(out, leftover.project, leftover.foreign);
});

test('same-request race: a leftover temporary folder that cannot be listed and whose presence cannot be checked is owner-unknown and kept', () => {
  const leftover = leftoverInit();
  const before = state(leftover.project);
  let checked = false;
  const out = withAll([
    ['readdirSync', (readdir, dir, ...rest) => {
      if (dir === leftover.init && calledFrom('clearOwnInit')) throw failure('EACCES');
      return readdir(dir, ...rest);
    }],
    ['lstatSync', (lstat, file, ...rest) => {
      if (file === leftover.init && calledFrom('vanished')) { checked = true; throw failure('EPERM'); }
      return lstat(file, ...rest);
    }],
  ], () => assign(['assign', leftover.project, leftover.file]));
  assert.ok(checked);
  expectBlocked(out, 'owner-unknown');
  assert.deepEqual(state(leftover.project), before);
});

test('same-request race: a record removed after the check while its temporary folder stays waits and does not make that folder again', () => {
  const leftover = leftoverInit();
  let hit = false, after = null, made = false, out;
  // 강제 종료한 PID를 곧바로 다시 쓰면 소유자 종료를 확인하지 못해 확인 단계 전에 기다린다. 그때만 다시 부른다.
  for (let attempt = 0; attempt < 40 && !hit; attempt++) {
    out = withFs('mkdirSync', (mkdir, dir, ...rest) => {
      if (dir === leftover.init) made = true;
      return mkdir(dir, ...rest);
    }, () => assign(['assign', leftover.project, leftover.file], { onStep(name) {
      if (name === 'init-checked' && !hit) {
        hit = true;
        fs.unlinkSync(leftover.lockFile);
        after = state(leftover.project);
      }
    } }));
    if (!hit) sleep(50);
  }
  assert.ok(hit);
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'busy', 'running'], JSON.stringify(out.result));
  // 지우기 직전 재확인에서 기록이 없는데 폴더는 그대로라 기다렸다. 폴더를 다시 만들려 하지 않았고 아무것도 쓰지 않았다.
  assert.equal(made, false);
  assert.deepEqual(fs.readdirSync(leftover.init), []);
  assert.deepEqual(state(leftover.project), after);
  keepsForeign(leftover.foreign);
});

test('same-request race: a check without approval also waits and writes nothing when the control folder is renamed away before it is checked again', () => {
  const s = rollingBack();
  const check = requestFile({ ...JSON.parse(fs.readFileSync(s.file, 'utf8')), approval: null });
  const [name, wrap] = rerunRaces[0][1](s);
  const { out, linked } = watchingLinks(() => withFs(name, wrap, () => assign(['assign', s.project, check])));
  assert.ok(s.hit);
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'busy', 'running'], JSON.stringify(out.result));
  assert.equal(linked, false);
  assert.deepEqual(state(s.project), s.after);
  // 경합이 없으면 승인 없는 확인은 이어 가지 않고 보류다.
  const quiet = rollingBack();
  const before = state(quiet.project);
  expectBlocked(assign(['assign', quiet.project, requestFile({ ...JSON.parse(fs.readFileSync(quiet.file, 'utf8')), approval: null })]),
    'control-incomplete');
  assert.deepEqual(state(quiet.project), before);
});

// ---------------------------------------------------------------------------------------------------------------------
// 최초 등록 재실행의 경계. 판별(inspect)은 실제 상태를 보고 control-incomplete를 돌려주고, 그 뒤의 재실행(resumeIncomplete)이 보는
// fs 결과만 바꿔 창을 만든다.

/** lstat 결과를 링크로 보고한다(판별 뒤 `.memory`가 링크로 바뀐 모습). */
const asLink = stat => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat,
  { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false });

// 재실행이 보는 `.memory`다. 링크이거나 실제 경로가 공간 밖이다.
const memorySwaps = [
  ['is reported as a link', s => ['lstatSync', (lstat, file, ...rest) => {
    const stat = lstat(file, ...rest);
    if (file !== s.memory || !calledFrom('resumeIncomplete')) return stat;
    s.hit = true;
    return asLink(stat);
  }]],
  ['resolves outside the workspace', s => ['realpathSync.native', (real, file, ...rest) => {
    if (file !== s.memory || !calledFrom('resumeIncomplete')) return real(file, ...rest);
    s.hit = true;
    return path.join(path.dirname(s.project), 'elsewhere', '.memory');
  }]],
];

/**
 * 재실행이 `.memory`를 다르게 본(s.hit) 뒤 그 아래 경로를 조회하면 s.below에 남긴다. lacking이면 그 조회는 ENOENT다(링크 대상에
 * worktrees가 없는 모습).
 */
const belowMemory = (s, lacking) => ['lstatSync', 'statSync', 'readdirSync', 'openSync', 'realpathSync.native'].map(name => [name, (call, file, ...rest) => {
  if (s.hit && typeof file === 'string' && file.startsWith(s.memory + path.sep) && calledFrom('resumeIncomplete')) {
    s.below.push(`${name} ${path.relative(s.memory, file)}`);
    if (lacking) throw failure('ENOENT');
  }
  return call(file, ...rest);
}]);

for (const [label, swap] of memorySwaps) {
  for (const lacking of [false, true]) {
    test(`rerun boundary: when .memory ${label}${lacking ? ' to a target without a worktrees folder' : ''}, a rerun stops with control-incomplete and looks nothing up below it`, () => {
      const s = { ...rollingBack(), below: [] };
      s.memory = path.join(s.project, '.memory');
      const before = state(s.project);
      const { out, linked } = watchingLinks(() => withAll([swap(s), ...belowMemory(s, lacking)], () => assign(['assign', s.project, s.file])));
      assert.ok(s.hit, label);
      expectBlocked(out, 'control-incomplete');
      assert.deepEqual(s.below, []);
      assert.equal(linked, false);
      assert.deepEqual(state(s.project), before);
    });
  }
}

// 같은 요청의 살아 있는 실행이 앞으로 가며 남기는 흔적이다. 재실행이 이 요청의 항목만 있는지 확인하는 사이 그 실행이 하는 일이고,
// 일어난 직후의 상태를 after로 남긴다.
const appearing = name => s => ['readdirSync', (readdir, dir, ...rest) => {
  if (!s.hit && dir === s.control && calledFrom('onlyOwnItems')) {
    s.hit = true;
    fs.writeFileSync(path.join(s.control, name), '{}\n');
    s.after = state(s.project);
  }
  return readdir(dir, ...rest);
}];
const forwardRaces = [
  ['registry.json appears while the items are checked', appearing('registry.json')],
  ['applied.json appears while the items are checked', appearing('applied.json')],
  ['the journal is replaced while it is read', s => ['openSync', (open, file, ...rest) => {
    if (!s.hit && file === s.journal && calledFrom('onlyOwnItems')) {
      s.hit = true;
      const temporary = path.join(s.control, `.journal.json.${id()}.tmp`);
      fs.writeFileSync(temporary, fs.readFileSync(s.journal));
      fs.renameSync(temporary, s.journal);
      s.after = state(s.project);
    }
    return open(file, ...rest);
  }]],
];

/** 재실행이 결과를 내기까지 아무것도 쓰지 않고 기다렸다. 바뀐 것은 다른 실행이 한 일뿐이다. */
function waitedFor(s, { out, linked }) {
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'busy', 'running'], JSON.stringify(out.result));
  assert.equal(linked, false);
  assert.deepEqual(state(s.project), s.after);
}

for (const [label, race] of forwardRaces) {
  test(`rerun boundary: a rerun waits and writes nothing when ${label} by a live run of the same request`, () => {
    const s = rollingBack();
    const [name, wrap] = race(s);
    const ran = watchingLinks(() => withFs(name, wrap, () => assign(['assign', s.project, s.file])));
    assert.ok(s.hit, label);
    waitedFor(s, ran);
  });
}

/**
 * 끝난 것이 확인된 PID다. 강제 종료한 실행의 PID는 다른 프로세스가 곧바로 다시 쓸 수 있고 그러면 소유자 종료를 확인할 수 없으므로(running),
 * 짧은 자식 프로세스를 끝까지 기다린 뒤 그 PID의 프로세스가 없음을 확인해 쓴다.
 */
function endedPid() {
  for (let attempt = 0; attempt < 40; attempt++) {
    const { pid, status, error } = spawnSync(process.execPath, ['-e', ''], { windowsHide: true, timeout: 30000 });
    assert.ifError(error);
    assert.equal(status, 0);
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return pid; }
  }
  return assert.fail('no ended pid');
}

/**
 * 잠금의 소유자를 끝난 프로세스로 되돌린다(nonce는 강제 종료한 실행의 것 그대로). takenOver면 그 잠금을 넘겨받은 같은 요청의 살아 있는
 * 이양 기록을 더한다(acquire·takeover가 만드는 모습).
 */
function endedLock(s, { takenOver = false } = {}) {
  fs.writeFileSync(s.lockFile, JSON.stringify({ ...s.crashed, pid: endedPid() }, null, 2) + '\n');
  if (!takenOver) return;
  put(path.join(s.control, `takeover-${s.crashed.ownerNonce}.json`), JSON.stringify({ version: 1, operationId: s.operationId, ownerNonce: id(),
    previousNonce: s.crashed.ownerNonce, createdAt: s.crashed.createdAt, pid: process.pid, host: s.crashed.host }, null, 2) + '\n');
}

test('rerun boundary: a rerun waits when the lock owner has ended but a live takeover of the same request goes on', () => {
  const s = rollingBack();
  endedLock(s, { takenOver: true });
  // 잠금 소유자를 끝난 것으로 보고 이양 기록까지 따라갔다.
  const marker = path.join(s.control, `takeover-${s.crashed.ownerNonce}.json`);
  let chained = false;
  const ran = watchingLinks(() => withAll([forwardRaces[0][1](s), ['lstatSync', (lstat, file, ...rest) => {
    if (file === marker && calledFrom('ownerRunning')) chained = true;
    return lstat(file, ...rest);
  }]], () => assign(['assign', s.project, s.file])));
  assert.ok(s.hit && chained);
  waitedFor(s, ran);
});

test('rerun boundary: a rerun still stops with control-incomplete when the same request\'s owner has ended, and keeps every record', () => {
  const s = rollingBack();
  endedLock(s);
  const [name, wrap] = forwardRaces[0][1](s);
  const { out, linked } = watchingLinks(() => withFs(name, wrap, () => assign(['assign', s.project, s.file])));
  assert.ok(s.hit);
  expectBlocked(out, 'control-incomplete');
  assert.equal(linked, false);
  assert.deepEqual(state(s.project), s.after);
  keepsForeign(s.foreign);
});

test('rerun boundary: a rerun waits when the lock is taken again while its owner is checked once more', () => {
  const s = rollingBack();
  endedLock(s);
  const [name, wrap] = forwardRaces[0][1](s);
  let replaced = false;
  const ran = watchingLinks(() => withAll([[name, wrap], ['openSync', (open, file, ...rest) => {
    if (!replaced && file === s.lockFile && calledFrom('ownerRunning')) {
      replaced = true;
      fs.unlinkSync(s.lockFile);
      fs.writeFileSync(s.lockFile, lockCopy(s.crashed, { pid: process.pid }));
      s.after = state(s.project);
    }
    return open(file, ...rest);
  }]], () => assign(['assign', s.project, s.file])));
  assert.ok(s.hit && replaced);
  waitedFor(s, ran);
});

// 승인 없는 확인이 busy인 나머지 창이다(제어 폴더 재확인의 catch, 잠금을 읽는 사이 제어 폴더가 사라짐, 잠금 교체).
const checkRaces = [
  'the control folder is renamed away while its real path is checked',
  'the control folder is renamed away before its lock is read',
  'the lock is taken again while it is read',
].map(label => rerunRaces.find(entry => entry[0] === label) ?? assert.fail(label));

for (const [label, race] of checkRaces) {
  test(`rerun boundary: a check without approval waits and writes nothing when ${label}`, () => {
    const s = rollingBack();
    const check = requestFile({ ...JSON.parse(fs.readFileSync(s.file, 'utf8')), approval: null });
    const [name, wrap] = race(s);
    const ran = watchingLinks(() => withFs(name, wrap, () => assign(['assign', s.project, check])));
    assert.ok(s.hit, label);
    waitedFor(s, ran);
  });
}

/** 재실행의 제어 폴더 재확인이 실제 경로를 확인하지 못해 멈추게 한다(catch로 간다). */
const unconfirmedControl = s => ['realpathSync.native', (real, file, ...rest) => {
  if (file === s.control && calledFrom('resumeIncomplete')) throw failure('EACCES');
  return real(file, ...rest);
}];

test('rerun boundary: a rerun stops with control-incomplete when the catch cannot check whether the control folder is gone', () => {
  const s = rollingBack();
  const before = state(s.project);
  const { out, linked } = watchingLinks(() => withAll([unconfirmedControl(s), ['lstatSync', (lstat, file, ...rest) => {
    if (file === s.control && calledFrom('vanished') && calledFrom('resumeIncomplete')) { s.hit = true; throw failure('EPERM'); }
    return lstat(file, ...rest);
  }]], () => assign(['assign', s.project, s.file])));
  assert.ok(s.hit);
  expectBlocked(out, 'control-incomplete');
  assert.equal(linked, false);
  assert.deepEqual(state(s.project), before);
});

test('rerun boundary: a rerun stops with control-incomplete and looks nothing up below .memory when the catch cannot check .memory again', () => {
  const s = { ...rollingBack(), below: [] };
  s.memory = path.join(s.project, '.memory');
  const before = state(s.project);
  const { out, linked } = watchingLinks(() => withAll([unconfirmedControl(s), ['lstatSync', (lstat, file, ...rest) => {
    if (file === s.memory && calledFrom('resumeIncomplete') && !calledFrom('controlFolder')) { s.hit = true; throw failure('EPERM'); }
    return lstat(file, ...rest);
  }], ...belowMemory(s, false)], () => assign(['assign', s.project, s.file])));
  assert.ok(s.hit);
  expectBlocked(out, 'control-incomplete');
  assert.deepEqual(s.below, []);
  assert.equal(linked, false);
  assert.deepEqual(state(s.project), before);
});

// registry.json은 판별 뒤에 일반 파일로 생겼을 때만 흔적이다. identity.json이 있으면(일반 파일이 아닌 항목) 판별 전부터 있던 것일 수 있다.
test('rerun boundary: a rerun stops with control-incomplete when registry.json was already there beside an identity.json that is not a file', () => {
  const s = rollingBack();
  fs.writeFileSync(path.join(s.control, 'registry.json'), '{}\n');
  fs.mkdirSync(path.join(s.control, 'identity.json'));
  const before = state(s.project);
  const { out, linked } = watchingLinks(() => assign(['assign', s.project, s.file]));
  expectBlocked(out, 'control-incomplete');
  assert.equal(linked, false);
  assert.deepEqual(state(s.project), before);
  keepsForeign(s.foreign);
});

test('rerun boundary: a rerun waits when registry.json appears before the items are checked', () => {
  const s = rollingBack();
  const ran = watchingLinks(() => withFs('lstatSync', (lstat, file, ...rest) => {
    if (!s.hit && file === s.lockFile && calledFrom('resumeIncomplete') && !calledFrom('onlyOwnItems') && !calledFrom('ownerRunning')) {
      s.hit = true;
      fs.writeFileSync(path.join(s.control, 'registry.json'), '{}\n');
      s.after = state(s.project);
    }
    return lstat(file, ...rest);
  }, () => assign(['assign', s.project, s.file])));
  assert.ok(s.hit);
  waitedFor(s, ran);
});

/** 이양 기록 하나를 둔다. 이름은 dead(넘겨받은 nonce)로 정하고 fields로 기록을 바꾼다(테스트 준비). */
function putMarker(s, dead, fields = {}) {
  put(path.join(s.control, `takeover-${dead}.json`), JSON.stringify({ version: 1, operationId: s.operationId, ownerNonce: id(),
    previousNonce: dead, createdAt: s.crashed.createdAt, pid: process.pid, host: s.crashed.host, ...fields }, null, 2) + '\n');
}

/** 재실행이 소유자를 다시 확인하며 그 파일을 처음 볼 때 한 번 run을 부른다(그 실행이 하는 일). 일어난 직후의 상태를 after로 남긴다. */
const onOwnerCheck = (s, name, file, run) => {
  let done = false;
  return [name, (call, target, ...rest) => {
    if (!done && target === file() && calledFrom('ownerRunning')) {
      done = true;
      run();
      s.after = state(s.project);
      s.ownerCheckHit = true;
    }
    return call(target, ...rest);
  }];
};

// 흔적(항목 확인 중 registry.json이 생김)이 있을 때 소유자를 다시 확인하는 경로다. setup은 자료를 두고 감쌀 fs 함수 목록을 돌려준다.
// 정상 경합이면 busy(running)이고, 그대로인데 읽을 수 없거나 형식이 다르거나 다른 요청이거나 사슬이 맞지 않으면 보류다.
// 마지막 칸이 true인 사례는 잠금 또는 이양 기록의 소유자가 살아 있어 훅이 실행되지 않아도 busy가 된다.
const ownerChecks = [
  ['the lock is gone as its owner is checked again', 'busy', s => [onOwnerCheck(s, 'lstatSync', () => s.lockFile,
    () => fs.unlinkSync(s.lockFile))], true],
  ['the lock cannot be read again as its owner is checked', 'control-incomplete', s => [['lstatSync', (lstat, file, ...rest) => {
    if (file === s.lockFile && calledFrom('ownerRunning')) throw failure('EACCES');
    return lstat(file, ...rest);
  }]]],
  ['the lock belongs to another request\'s run that is not a first registration', 'control-incomplete', s => {
    fs.writeFileSync(s.lockFile, lockCopy(s.crashed, { operationId: id(), expectedGeneration: 0, pid: process.pid }));
    return [];
  }],
  ['the ended owner\'s takeover record belongs to another request', 'control-incomplete', s => {
    endedLock(s);
    putMarker(s, s.crashed.ownerNonce, { operationId: id() });
    return [];
  }],
  ['the ended owner\'s takeover record does not follow from that lock', 'control-incomplete', s => {
    endedLock(s);
    putMarker(s, s.crashed.ownerNonce, { previousNonce: id() });
    return [];
  }],
  ['the ended owner\'s takeover record cannot be read', 'control-incomplete', s => {
    endedLock(s);
    put(path.join(s.control, `takeover-${s.crashed.ownerNonce}.json`), '{}\n');
    return [];
  }],
  ['the ended owner\'s takeover record is replaced while it is read', 'busy', s => {
    endedLock(s);
    putMarker(s, s.crashed.ownerNonce);
    const marker = path.join(s.control, `takeover-${s.crashed.ownerNonce}.json`);
    return [onOwnerCheck(s, 'openSync', () => marker, () => {
      const bytes = fs.readFileSync(marker);
      fs.unlinkSync(marker);
      fs.writeFileSync(marker, bytes);
    })];
  }, true],
  ['the lock is released once no takeover record is left for its ended owner', 'busy', s => {
    endedLock(s);
    return [onOwnerCheck(s, 'lstatSync', () => path.join(s.control, `takeover-${s.crashed.ownerNonce}.json`),
      () => fs.unlinkSync(s.lockFile))];
  }],
  ['the ended owners go on to a live 64th takeover record', 'busy', s => {
    endedLock(s);
    const ended = endedPid();
    let dead = s.crashed.ownerNonce;
    for (let depth = 1; depth <= 64; depth++) {
      const nonce = id();
      putMarker(s, dead, { ownerNonce: nonce, pid: depth < 64 ? ended : process.pid });
      dead = nonce;
    }
    return [];
  }],
];

for (const [label, expected, setup, requireOwnerCheck] of ownerChecks) {
  test(`rerun boundary: a rerun ${expected === 'busy' ? 'waits' : 'stops with control-incomplete'} when ${label}`, () => {
    const s = rollingBack();
    const wraps = setup(s);
    const ran = watchingLinks(() => withAll([forwardRaces[0][1](s), ...wraps], () => assign(['assign', s.project, s.file])));
    assert.ok(s.hit, label);
    if (requireOwnerCheck) assert.equal(s.ownerCheckHit, true, label);
    if (expected === 'busy') return waitedFor(s, ran);
    expectBlocked(ran.out, 'control-incomplete');
    assert.equal(ran.linked, false);
    assert.deepEqual(state(s.project), s.after);
    keepsForeign(s.foreign);
  });
}

// 확인할 수 없는 흔적은 흔적으로 보지 않는다. 이 요청의 항목이 아닌 것(폴더로 된 pending)과 살아 있는 소유자가 있다.
const unconfirmedMarks = [
  ['the journal cannot be checked before the items are', s => ['lstatSync', (lstat, file, ...rest) => {
    if (file === s.journal && calledFrom('forwardMarks') && !calledFrom('movedOn')) { s.hit = true; throw failure('EPERM'); }
    return lstat(file, ...rest);
  }]],
  ['the journal cannot be checked after the items are', s => ['lstatSync', (lstat, file, ...rest) => {
    if (file === s.journal && calledFrom('forwardMarks') && calledFrom('movedOn')) { s.hit = true; throw failure('EPERM'); }
    return lstat(file, ...rest);
  }]],
  ['registry.json cannot be checked', s => ['lstatSync', (lstat, file, ...rest) => {
    if (file === path.join(s.control, 'registry.json') && calledFrom('movedOn')) { s.hit = true; throw failure('EPERM'); }
    return lstat(file, ...rest);
  }]],
];

for (const [label, check] of unconfirmedMarks) {
  test(`rerun boundary: a rerun stops with control-incomplete when ${label} and an item is not this request's`, () => {
    const s = rollingBack();
    fs.mkdirSync(path.join(s.control, `.registry.json.${s.operationId}.pending`));
    const before = state(s.project);
    const [name, wrap] = check(s);
    const { out, linked } = watchingLinks(() => withFs(name, wrap, () => assign(['assign', s.project, s.file])));
    assert.ok(s.hit, label);
    expectBlocked(out, 'control-incomplete');
    assert.equal(linked, false);
    assert.deepEqual(state(s.project), before);
  });
}

// 승인 없는 확인도 다른 요청의 최초 등록 잠금이면 기다린다(같은 요청 경합의 창 밖이다).
for (const [label, pid, reason] of [['has ended', endedPid, 'interrupted'], ['is still held', () => process.pid, 'held']]) {
  test(`rerun boundary: a check without approval waits and writes nothing when another request's first registration lock ${label}`, () => {
    const s = rollingBack();
    fs.writeFileSync(s.lockFile, lockCopy(s.crashed, { operationId: id(), pid: pid() }));
    const check = requestFile({ ...JSON.parse(fs.readFileSync(s.file, 'utf8')), approval: null });
    const before = state(s.project);
    const { out, linked } = watchingLinks(() => assign(['assign', s.project, check]));
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'busy', reason], JSON.stringify(out.result));
    assert.equal(linked, false);
    assert.deepEqual(state(s.project), before);
  });
}
