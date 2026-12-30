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

// 재개 판정(worktrees.md의 Readiness) 회귀. 모든 자료는 OS 임시 폴더의 격리 저장소에서만 만든다.
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helperSource = path.join(repository, '.agents/skills/memory-execute/references/worktrees.mjs');
const helperUrl = pathToFileURL(helperSource).href;
const { assign, propose, provision, readiness, skippableApplicability, write } = await import(helperUrl);
// 커밋 없는 완료의 허용 목록을 대조할 Task 기록 검사의 Applicability 열거다.
const { applicabilities } = await import(pathToFileURL(path.join(repository, '.agents/skills/memory-execute/references/check-task-record.mjs')).href);

const id = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const integrationIdOf = batchId => hash(Buffer.from(`${batchId}\0integration`, 'utf8')).slice(0, 32);

const planX = '2026-01-01-demo';
const planY = '2026-01-02-other';
const phaseId = 'P01-core';
const key = (taskId, planId = planX) => ({ planId, phaseId, taskId });
const decisionFile = 'decisions/2026-01-01-demo.md';
const decisionText = '# Decisions\n\n## D01. 선택\n\n- 선택한다.\n\n## D02. 다른 선택\n\n- 다른 것.\n';
const phaseText = cv => `# Phase: P01 core\n\n## Common Validation\n\n| ID | Command / Method | Cwd | Expected Result |\n| :--- | :--- | :--- | :--- |\n| CV1 | ${cv} | 저장소 루트 | exit 0 |\n`;

// A→B→C는 한 묶음(같은 공간)이고 C는 묶음 밖의 done 선행 Z·Z2도 둔다. Y는 다른 Plan의 같은 번호(P01-T02)이고 따로 묶인다. D는 배정하지 않는다.
const T = {
  A: { key: key('P01-T01'), slug: 'alpha', writes: ['src/a.js'], decision: true },
  B: { key: key('P01-T02'), slug: 'beta', writes: ['src/b.js'], after: ['../T01-alpha/task.md'] },
  C: { key: key('P01-T03'), slug: 'gamma', writes: ['src/c.js'], decision: true, cv: true,
    after: ['../T02-beta/task.md', '../T09-zeta/task.md', '../T08-eta/task.md'] },
  D: { key: key('P01-T04'), slug: 'delta', writes: ['src/d.js'] },
  Y: { key: key('P01-T02', planY), slug: 'other', writes: ['other/y.js'] },
  Z: { key: key('P01-T09'), slug: 'zeta', writes: ['src/z.js'] },
  Z2: { key: key('P01-T08'), slug: 'eta', writes: ['src/z2.js'] },
};
const folderOf = name => `phases/${T[name].key.planId}/${T[name].key.phaseId}/T${T[name].key.taskId.slice(-2)}-${T[name].slug}`;
const declare = name => ({ key: T[name].key, writes: T[name].writes, reads: [], contracts: [], integrationRequired: true });

/**
 * Task 템플릿 형식의 task.md다. 실행 상태 필드(Status·Verdict·Commit Status·Commit Hash)는 옵션으로 바꾼다.
 * commit 행은 done이면 커밋 없는 완료일 때 skipped와 그 사유, 아니면 passed다. commitRow·commitReason·commitApplicability로 바꾼다.
 * after·decisionLink는 계약을 바꾸는 경우에 쓴다.
 */
function taskDoc(name, { status = 'pending', revision = 1, goal = '결과를 만든다.', verdict = 'pending', commitStatus = 'pending',
  commitHash = '없음', nextStep = '구현', commitRow, commitReason, commitApplicability = '필요 시', after = T[name].after, decisionLink } = {}) {
  const spec = T[name];
  const k = spec.key;
  const rowStatus = commitRow ?? (status !== 'done' ? 'pending' : commitStatus === 'skipped' ? 'skipped' : 'passed');
  const rowReason = commitReason ?? (rowStatus === 'skipped' ? '바꿀 파일이 없어 커밋하지 않았다.' : '커밋한다.');
  const decision = decisionLink ?? (spec.decision ? '- [D01](../../../../decisions/2026-01-01-demo.md#d01-선택) — 선택을 따른다.' : '- 없음');
  return [
    `# Task: ${k.taskId} demo`, '',
    '## Metadata', '',
    `- Plan ID: ${k.planId}`, `- Phase ID: ${k.phaseId}`, `- Task ID: ${k.taskId}`, '- Type: test', '- Source: 테스트',
    `- Blueprint Revision: ${revision}`, '- Commit Policy: auto', '',
    `## Status: ${status}`, '',
    '## Goal', '', goal, '',
    '## Decision Summary', '', decision, '',
    '## Dependencies', '', ...(after?.length ? after.map(link => `- [선행](${link}) — 순서.`) : ['- 없음']), '',
    '## Acceptance Criteria', '', `- [${status === 'done' ? 'x' : ' '}] AC1. 결과가 나온다.`, '',
    '## Workflow', '',
    '| Stage | Applicability | Reason / Trigger | Status | Evidence |', '| :--- | :--- | :--- | :--- | :--- |',
    `| implementation | 필수 | 구현한다. | ${status === 'done' ? 'passed' : 'pending'} | 없음 |`,
    `| commit | ${commitApplicability} | ${rowReason} | ${rowStatus} | 없음 |`, '',
    '## Validation', '',
    '| Criteria | Command / Method | Cwd | Expected Result |', '| :--- | :--- | :--- | :--- |',
    spec.cv ? '| AC1 | [CV1](../phase.md#common-validation) | 루트 | 통과 |' : '| AC1 | 확인 | 루트 | 통과 |', '',
    '## Completion Check', '', `- Verdict: ${verdict}`, '',
    '## Progress', '', `- Commit Status: ${commitStatus}`, `- Commit Hash: ${commitHash}`, '- Resume Stage: implementation', `- Next Step: ${nextStep}`, '',
  ].join('\n');
}
const taskFile = (space, name) => path.join(space, '.memory', ...folderOf(name).split('/'), 'task.md');
const writeTask = (space, name, options) => put(taskFile(space, name), taskDoc(name, options));
const doneWith = commitHash => ({ status: 'done', verdict: 'ready', commitStatus: 'committed', commitHash });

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
  const base = fs.realpathSync.native(ownedTemp(path.join(parent, 'grill-worktree-resume-')));
  const globalConfig = path.join(base, 'global.gitconfig');
  put(globalConfig, '');
  const env = isolatedEnv(globalConfig);
  // 같은 프로세스에서 부르는 도우미도 사용자 Git 설정을 읽지 않게 한다(이 테스트 프로세스 전용).
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig });
  fx = { base, env, git: makeGit(env), requests: path.join(base, 'requests'), counter: 0 };
  fs.mkdirSync(fx.requests);
});

after(() => {
  if (!fx?.base) return;
  assert.equal(path.dirname(fx.base), fs.realpathSync.native(os.tmpdir()));
  fs.rmSync(fx.base, { recursive: true, force: true });
});

function requestFile(value) {
  const file = path.join(fx.requests, `r${++fx.counter}.json`);
  put(file, JSON.stringify(value));
  return file;
}

const headOf = cwd => fx.git(cwd, 'rev-parse', 'HEAD').trim();

/** 커밋 하나를 만들고 그 ID를 돌려준다. */
function commitFile(cwd, file, text) {
  put(path.join(cwd, ...file.split('/')), text);
  fx.git(cwd, 'add', '--', file);
  fx.git(cwd, 'commit', '-q', '-m', file);
  return headOf(cwd);
}

/** 제어 폴더가 없는 새 저장소와 그 `.memory`의 기록이다. 묶음 밖 선행 Z·Z2는 첫 커밋으로 done이다. */
function newProject() {
  const dir = path.join(fx.base, `repo${++fx.counter}`);
  fs.mkdirSync(dir);
  fx.git(dir, 'init', '-q');
  put(path.join(dir, '.gitignore'), '/.memory/\n');
  put(path.join(dir, 'README.md'), 'fixture\n');
  fx.git(dir, 'add', '.gitignore', 'README.md');
  fx.git(dir, 'commit', '-q', '-m', 'init');
  const init = headOf(dir);
  const memory = path.join(dir, '.memory');
  put(path.join(memory, 'current.md'), '# Current Context\n\n## Active Task\n\n없음\n');
  put(path.join(memory, 'history', '2026-01-01.md'), '# History\n');
  for (const plan of [planX, planY]) {
    put(path.join(memory, 'plans', `${plan}.md`), `# Plan\n\n- Plan ID: ${plan}\n`);
    put(path.join(memory, 'phases', plan, phaseId, 'phase.md'), phaseText('node --test'));
  }
  put(path.join(memory, decisionFile), decisionText);
  for (const name of Object.keys(T)) writeTask(dir, name, ['Z', 'Z2'].includes(name) ? doneWith(init) : {});
  return { dir, init };
}

/**
 * 제안 → 승인한 배정 → 준비까지 한다. root면 A·B·C 묶음을 루트가 맡는다. provisionNow가 false면 예약까지만 한다.
 * placement를 주면 명시 분리 요청이다.
 */
function setup({ root = false, provisionNow = true, tasks = ['A', 'B', 'C', 'Y'], placement } = {}) {
  const { dir: project, init } = newProject();
  const batchId = id();
  const rootId = id();
  const proposal = { batchId, base: 'main', generated: [], tasks: tasks.map(declare), ...placement && { placement } };
  const out = propose(['propose', project, requestFile({ version: 1, ...proposal })]);
  assert.equal(out.result.status, 'proposed', JSON.stringify(out.result));
  const spaces = out.result.streams.filter(stream => stream.state === 'candidate').map(stream => ({
    role: 'worker', path: stream.space.path, branch: stream.space.branch,
    tasks: stream.tasks.map(task => ({ key: task.key, revision: task.revision, contractHash: task.contractHash })),
    disposable: false, autoRemove: false, cleanupApproval: null,
  }));
  if (root) spaces[0] = { ...spaces[0], role: 'root', path: project, branch: `prj/root/${batchId}` };
  spaces.push({ role: 'integration', path: path.join(path.dirname(project), `${path.basename(project)}.worktrees`, batchId, integrationIdOf(batchId)),
    branch: `prj/integration/${batchId}`, tasks: [], disposable: false, autoRemove: false, cleanupApproval: null });
  const request = { version: 1, operationId: id(), rootId, proposal, baseOid: out.result.base.oid, proposalHash: out.result.proposalHash, spaces, approval: null };
  const checked = assign(['assign', project, requestFile(request)]);
  assert.equal(checked.result.status, 'ready', JSON.stringify(checked.result));
  const approved = { ...request, approval: { evidence: '사용자: 전체 표와 지문을 보고 승인함', fingerprint: checked.result.fingerprint,
    checkedAt: '2026-12-18T09:00:00+09:00' } };
  assert.equal(assign(['assign', project, requestFile(approved)]).result.status, 'reserved');
  const provisionRequest = requestFile({ version: 1, operationId: id(), batchId, fingerprint: checked.result.fingerprint });
  if (provisionNow) {
    const prepared = provision(['provision', project, provisionRequest]);
    assert.equal(prepared.result.status, 'prepared', JSON.stringify(prepared.result));
  }
  const stored = registryOf(project).batches.find(batch => batch.batchId === batchId);
  const spaceOf = name => stored.spaces.find(space => space.tasks.some(task => sameKey(task.key, T[name].key)))?.path;
  return { project, init, batchId, rootId, abc: spaceOf('A'), y: spaceOf('Y'), integration: stored.spaces.at(-1), provisionRequest,
    fingerprint: checked.result.fingerprint };
}

const sameKey = (a, b) => a.planId === b.planId && a.phaseId === b.phaseId && a.taskId === b.taskId;
const registryOf = project => JSON.parse(fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json'), 'utf8'));
const judge = (space, name, point = 'start') => readiness(['readiness', space, T[name].key.planId, T[name].key.phaseId, T[name].key.taskId, point]);
const keysOf = (...names) => names.map(name => T[name].key);

function expectResult(out, status, reasons, affected = []) {
  assert.deepEqual(out.result, { status, reasons, affectedKeys: affected.map(name => T[name].key) }, JSON.stringify(out.result));
  assert.equal(out.exit, status === 'ready' ? 0 : 1);
}

/** 이 공간에서 Task를 끝낸 기록이다. commit이면 이 공간 브랜치에 커밋하고 그 ID를 Commit Hash로 남긴다. */
function finishLocal(space, name, { commit = true, verdict = 'ready' } = {}) {
  const commitHash = commit ? commitFile(space, T[name].writes[0], `// ${name}\n`) : '없음';
  writeTask(space, name, { status: 'done', verdict, commitStatus: commit ? 'committed' : 'skipped', commitHash });
  return commitHash;
}

/** 폴더 아래 모든 파일의 지문이다. */
function treeHashes(root) {
  const files = {};
  (function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else files[path.relative(root, file)] = hash(fs.readFileSync(file));
    }
  })(root);
  return files;
}

/**
 * 판정 전후로 바뀌면 안 되는 것이다. 공통 Git 디렉터리 전체(작업 공간의 index·HEAD·refs·config·logs 포함), 루트·공간의 `.memory` 전체 지문,
 * 브랜치·HEAD, 작업 트리 상태다. 첫 공간이 루트다. Git 디렉터리는 이 함수의 Git 명령보다 먼저 읽고, 상태 조회는 index를 쓰지 않게 한다.
 */
function snapshot(spaces) {
  const admin = treeHashes(path.join(spaces[0], '.git'));
  return { admin, spaces: spaces.map(space => ({ files: treeHashes(path.join(space, '.memory')),
    refs: fx.git(space, '--no-optional-locks', 'for-each-ref', '--format=%(refname) %(objectname)'), head: headOf(space),
    status: fx.git(space, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--ignored') })) };
}

/** 실행 파일로 판정한다. 출력은 JSON 한 줄이어야 한다. */
function judgeCli(space, args) {
  const result = spawnSync(process.execPath, [helperSource, 'readiness', space, ...args],
    { cwd: fx.base, env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.ifError(result.error);
  const lines = result.stdout.split('\n');
  assert.equal(lines.length, 2, 'one JSON line: ' + result.stdout + result.stderr);
  assert.equal(lines[1], '');
  return { exit: result.status, result: JSON.parse(lines[0]) };
}

// ---------------------------------------------------------------------------------------------------------------------

test('without a control folder or with bad arguments the judgement holds and writes nothing', () => {
  const { dir } = newProject();
  expectResult(judge(dir, 'A'), 'blocked', ['not-managed']);
  for (const args of [
    ['readiness', dir, planX, phaseId, 'P01-T01'],
    ['readiness', dir, planX, phaseId, 'P01-T01', 'later'],
    ['readiness', dir, '', phaseId, 'P01-T01', 'start'],
    ['readiness', dir, planX, phaseId, ' P01-T01', 'start'],
    ['readiness', 'relative', planX, phaseId, 'P01-T01', 'start'],
  ]) {
    const out = readiness(args);
    assert.equal(out.exit, 2, JSON.stringify(args));
    assert.deepEqual(out.result, { status: 'blocked', reasons: ['usage'], affectedKeys: [] });
  }
  assert.equal(fs.existsSync(path.join(dir, '.memory', 'worktrees')), false);
});

// 명시 분리 요청으로 만든 작업 공간 하나도 같은 판정으로 자기 Task를 차례로 이어 간다.
test('one separated stream runs its tasks in order in one space while the root goes on with an unassigned task', () => {
  const { project, abc } = setup({ tasks: ['A', 'B', 'C'], placement: 'separate' });
  assert.deepEqual(registryOf(project).batches[0].spaces.map(space => [space.role, space.state]), [['worker', 'prepared'], ['integration', 'reserved']]);
  const root = () => {
    for (const point of ['start', 'stage']) expectResult(judge(project, 'D', point), 'ready', []);
    expectResult(judge(project, 'A'), 'blocked', ['not-assigned'], ['A']);
  };
  root();
  expectResult(judge(abc, 'A'), 'ready', []);
  expectResult(judge(abc, 'D'), 'blocked', ['not-assigned'], ['D']);
  for (const [name, next] of [['A', 'B'], ['B', 'C']]) {
    expectResult(judge(abc, next), 'waiting', ['order', 'after-pending'], name === 'A' ? ['A'] : ['B']);
    finishLocal(abc, name);
    expectResult(judge(abc, name), 'blocked', ['task-done'], [name]);
    expectResult(judge(abc, next), 'ready', []);
    root();
  }
  // 루트의 계약이 바뀌면 이 공간의 그 Task만 멈춘다.
  writeTask(project, 'C', { goal: '다른 결과를 만든다.' });
  assert.equal(judge(abc, 'C').result.status, 'stale');
  root();
});

// AC1: 같은 공간의 후속 Task는 루트의 수집을 기다리지 않고, 승인한 순서와 실제 포함으로만 시작한다.
test('a worker starts its next approved task once its local predecessor is done and contained, without waiting for root collection', () => {
  const fixture = setup();
  const { project, abc, y } = fixture;
  const before = snapshot([project, abc, y]);
  // 루트가 배정에 참여하지 않았으므로 루트의 독립 Task는 판정 대상이 아니다.
  expectResult(judge(project, 'D'), 'ready', []);
  expectResult(judge(project, 'D', 'review'), 'ready', []);
  // 다만 작업 공간에 배정된 Task는 루트에서도 시작하거나 검토 범위로 잡지 않는다.
  for (const point of ['start', 'stage', 'review']) {
    expectResult(judge(project, 'A', point), 'blocked', ['not-assigned'], ['A']);
    expectResult(judge(project, 'Y', point), 'blocked', ['not-assigned'], ['Y']);
  }
  expectResult(judge(abc, 'A'), 'ready', []);
  expectResult(judge(abc, 'A', 'stage'), 'ready', []);
  // A가 끝나기 전의 B: 순서와 선행 모두 기다린다.
  expectResult(judge(abc, 'B'), 'waiting', ['order', 'after-pending'], ['A']);
  // 배정하지 않은 T04와, 다른 공간에 배정된 같은 번호(P01-T02, 다른 Plan)는 이 공간에서 시작하지 않는다.
  expectResult(judge(abc, 'D'), 'blocked', ['not-assigned'], ['D']);
  expectResult(judge(abc, 'Y'), 'blocked', ['not-assigned'], ['Y']);
  expectResult(judge(y, 'B'), 'blocked', ['not-assigned'], ['B']);
  expectResult(judge(y, 'Y'), 'ready', []);
  // 판정은 아무것도 쓰지 않고, 같은 상태면 같은 결과다.
  assert.deepEqual(snapshot([project, abc, y]), before);
  assert.deepEqual(judge(abc, 'B'), judge(abc, 'B'));

  // A를 이 공간에서 끝낸다(루트의 A는 pending 그대로 = 수집 전).
  finishLocal(abc, 'A');
  expectResult(judge(abc, 'B'), 'ready', []);
  expectResult(judge(abc, 'B', 'stage'), 'ready', []);
  expectResult(judge(abc, 'A'), 'blocked', ['task-done'], ['A']);
  expectResult(judge(abc, 'A', 'stage'), 'blocked', ['task-done'], ['A']);
  assert.match(fs.readFileSync(taskFile(project, 'A'), 'utf8'), /## Status: pending/);

  // B도 끝내면 C는 같은 공간 선행 B(커밋이 HEAD에 있음)와 묶음 밖 선행 Z·Z2(기준 브랜치와 HEAD에 있음)로 시작할 수 있다.
  const b = finishLocal(abc, 'B');
  expectResult(judge(abc, 'C'), 'ready', []);
  expectResult(judge(abc, 'C', 'stage'), 'ready', []);
  // 선행 커밋이 실행 HEAD에 없으면(브랜치를 되돌림) 시작하지 않는다.
  fx.git(abc, 'reset', '-q', '--hard', 'HEAD~1');
  expectResult(judge(abc, 'C'), 'blocked', ['head-missing'], ['B']);
  fx.git(abc, 'reset', '-q', '--hard', b);
  expectResult(judge(abc, 'C'), 'ready', []);
  // 판정 전후 기록·Git이 그대로다(이번 판정들 사이에는 쓰지 않았다).
  const settled = snapshot([project, abc, y]);
  for (const point of ['start', 'stage', 'review']) judge(abc, 'C', point);
  assert.deepEqual(snapshot([project, abc, y]), settled);
});

test('done predecessors need completion evidence; a skipped commit counts as done only with a ready verdict and a recorded reason', () => {
  const { abc } = setup();
  finishLocal(abc, 'A');
  // Verdict가 ready가 아니면 완료 근거가 없다.
  finishLocal(abc, 'B', { verdict: 'pending' });
  expectResult(judge(abc, 'C'), 'blocked', ['evidence-missing'], ['B']);
  // 커밋 없는 완료(skipped)는 Verdict ready와, Workflow commit 행의 skipped와 그 사유가 있으면 충족이다.
  writeTask(abc, 'B', { status: 'done', verdict: 'ready', commitStatus: 'skipped' });
  expectResult(judge(abc, 'C'), 'ready', []);
  // 사유가 없거나(빈 값·없음·-), commit 행이 skipped가 아니면 완료 근거가 없다.
  for (const options of [{ commitReason: '' }, { commitReason: '없음' }, { commitReason: '-' }, { commitRow: 'passed' }, { commitRow: 'pending' }]) {
    writeTask(abc, 'B', { status: 'done', verdict: 'ready', commitStatus: 'skipped', ...options });
    expectResult(judge(abc, 'C'), 'blocked', ['evidence-missing'], ['B']);
  }
  // committed인데 Commit Hash가 커밋 ID가 아니거나 이 저장소에 없으면 완료 근거가 없다.
  for (const commitHash of ['없음', 'abc1234', 'f'.repeat(40)]) {
    writeTask(abc, 'B', doneWith(commitHash));
    expectResult(judge(abc, 'C'), 'blocked', ['evidence-missing'], ['B']);
  }
  // Commit Status가 prepared이면(커밋 전) 완료 근거가 없다.
  writeTask(abc, 'B', { status: 'done', verdict: 'ready', commitStatus: 'prepared' });
  expectResult(judge(abc, 'C'), 'blocked', ['evidence-missing'], ['B']);
});

test('current pointing at another in-progress task, or unreadable, holds the start', () => {
  const { abc } = setup();
  writeTask(abc, 'A', { status: 'in_progress' });
  // 준비가 만든 current는 A를 가리킨다. A가 진행 중이면 B는 시작하지 않는다.
  expectResult(judge(abc, 'B'), 'blocked', ['active-task', 'order', 'after-pending'], ['A']);
  // A 자신은 진행 중이어도 다시 이어 갈 수 있다.
  expectResult(judge(abc, 'A'), 'ready', []);
  // current를 읽을 수 없으면(닫히지 않은 펜스) 확인할 수 없으므로 막는다.
  const current = path.join(abc, '.memory', 'current.md');
  const text = fs.readFileSync(current, 'utf8');
  put(current, text + '\n```\n');
  expectResult(judge(abc, 'A'), 'blocked', ['active-task']);
  // 검토는 current를 보지 않는다.
  expectResult(judge(abc, 'A', 'review'), 'ready', []);
  put(current, text);
  expectResult(judge(abc, 'A'), 'ready', []);
});

// AC2: 배정 밖 선행은 루트 done, 기준 브랜치와 실행 HEAD 포함으로만 충족한다.
test('outside predecessors need root done plus the commit in both the base branch and the worker HEAD', () => {
  const { project, init, abc } = setup();
  finishLocal(abc, 'A');
  finishLocal(abc, 'B');
  expectResult(judge(abc, 'C'), 'ready', []);
  // 루트에서 done이 아니다(공간의 사본은 done이어도 루트 기록을 본다).
  writeTask(project, 'Z', { status: 'in_progress' });
  expectResult(judge(abc, 'C'), 'waiting', ['after-pending'], ['Z']);
  // done이지만 커밋이 기준 브랜치에 없다(통합 전).
  fx.git(project, 'switch', '-q', '-c', 'side');
  const side = commitFile(project, 'src/side.js', 'side\n');
  fx.git(project, 'switch', '-q', 'main');
  writeTask(project, 'Z', doneWith(side));
  expectResult(judge(abc, 'C'), 'waiting', ['not-integrated'], ['Z']);
  // 기준 브랜치에는 있지만 이 공간 HEAD에는 없다. 판정은 브랜치를 갱신하지 않는다.
  const merged = commitFile(project, 'src/z.js', 'z\n');
  writeTask(project, 'Z', doneWith(merged));
  const head = headOf(abc);
  expectResult(judge(abc, 'C'), 'waiting', ['branch-behind'], ['Z']);
  assert.equal(headOf(abc), head);
  // 두 선행 중 하나만 충족하지 못하면 그 선행만 표시한다.
  writeTask(project, 'Z2', doneWith(side));
  expectResult(judge(abc, 'C'), 'waiting', ['not-integrated', 'branch-behind'], ['Z2', 'Z']);
  writeTask(project, 'Z2', doneWith(init));
  // 사용자가 기준 브랜치를 작업 브랜치에 병합하면 충족한다.
  fx.git(abc, 'merge', '-q', '--no-edit', 'main');
  expectResult(judge(abc, 'C'), 'ready', []);
  // 실행 HEAD에만 있고 기준 브랜치에 없는 커밋은 통합 전이다.
  const local = commitFile(abc, 'src/local.js', 'local\n');
  writeTask(project, 'Z', doneWith(local));
  expectResult(judge(abc, 'C'), 'waiting', ['not-integrated'], ['Z']);
  writeTask(project, 'Z', doneWith(merged));
  expectResult(judge(abc, 'C'), 'ready', []);
  // 기준 브랜치가 없어지면(커밋을 가리키지 않음) 배정 밖 커밋 선행을 확인할 수 없다. 사유는 Task에 묶이지 않는다.
  fx.git(project, 'switch', '-q', '-c', 'hold');
  fx.git(project, 'branch', '-q', '-D', 'main');
  expectResult(judge(abc, 'C'), 'blocked', ['base-unavailable']);
  fx.git(project, 'branch', '-q', 'main', 'hold');
  fx.git(project, 'switch', '-q', 'main');
  fx.git(project, 'branch', '-q', '-D', 'hold');
  expectResult(judge(abc, 'C'), 'ready', []);
  // 커밋 없는 완료는 루트 done과 완료 근거(Verdict ready, commit 행 skipped와 사유)로 충족하고, 근거가 없으면 막는다.
  writeTask(project, 'Z', { status: 'done', verdict: 'ready', commitStatus: 'skipped' });
  expectResult(judge(abc, 'C'), 'ready', []);
  for (const options of [{ verdict: 'pending' }, { commitReason: '없음' }, { commitRow: 'passed' }]) {
    writeTask(project, 'Z', { status: 'done', verdict: 'ready', commitStatus: 'skipped', ...options });
    expectResult(judge(abc, 'C'), 'blocked', ['evidence-missing'], ['Z']);
  }
  // 루트에서 그 선행을 찾을 수 없으면 막는다. 루트의 C도 그 선행 링크를 풀 수 없어 계약 지문을 계산할 수 없다.
  fs.rmSync(path.dirname(taskFile(project, 'Z')), { recursive: true });
  expectResult(judge(abc, 'C'), 'blocked', ['contract-unreadable', 'after-unreadable'], ['C', 'Z']);
});

// AC3: 루트에서 바뀐 계약은 바뀐 Task만 stale로 알리고, 사본에 반영하면 풀린다.
test('contract changes at the root mark only the changed tasks stale until the space copy is updated', () => {
  const { project, abc, y } = setup();
  finishLocal(abc, 'A');
  finishLocal(abc, 'B');
  expectResult(judge(abc, 'C'), 'ready', []);
  const copy = relative => {
    const target = path.join(abc, '.memory', ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(project, '.memory', ...relative.split('/')), target);
  };
  const cFile = `${folderOf('C')}/task.md`;

  // Revision을 올린 변경.
  writeTask(project, 'C', { revision: 2, goal: '바뀐 결과를 만든다.' });
  for (const point of ['start', 'stage', 'review']) expectResult(judge(abc, 'C', point), 'stale', ['revision-changed', 'contract-changed'], ['C']);
  copy(cFile);
  expectResult(judge(abc, 'C'), 'ready', []);
  // 번호가 같은 본문 변경.
  writeTask(project, 'C', { revision: 2, goal: '또 바뀐 결과를 만든다.' });
  expectResult(judge(abc, 'C'), 'stale', ['contract-changed'], ['C']);
  copy(cFile);
  expectResult(judge(abc, 'C'), 'ready', []);
  // 연결된 결정 절의 변경. 다른 결정 절만 바뀌면 그대로다.
  put(path.join(project, '.memory', decisionFile), decisionText.replace('- 다른 것.', '- 다른 것을 바꿨다.'));
  expectResult(judge(abc, 'C'), 'ready', []);
  put(path.join(project, '.memory', decisionFile), decisionText.replace('- 선택한다.', '- 다르게 선택한다.'));
  // C와, 같은 결정을 링크한 같은 공간 선행의 선행 A가 함께 stale이다.
  expectResult(judge(abc, 'C', 'stage'), 'stale', ['decision-changed'], ['A', 'C']);
  copy(decisionFile);
  expectResult(judge(abc, 'C', 'stage'), 'ready', []);
  // 공통 검증 행의 변경.
  put(path.join(project, '.memory', 'phases', planX, phaseId, 'phase.md'), phaseText('node --test --test-concurrency=1'));
  expectResult(judge(abc, 'C'), 'stale', ['validation-changed'], ['C']);
  copy(`phases/${planX}/${phaseId}/phase.md`);
  expectResult(judge(abc, 'C'), 'ready', []);
  // 실행 상태·진행률만 바뀐 것은 계약 변경이 아니다(루트와 공간 모두).
  writeTask(project, 'C', { revision: 2, goal: '또 바뀐 결과를 만든다.', status: 'in_progress', nextStep: '다른 다음 행동' });
  expectResult(judge(abc, 'C'), 'ready', []);
  writeTask(abc, 'C', { revision: 2, goal: '또 바뀐 결과를 만든다.', status: 'in_progress', nextStep: '공간의 다음 행동' });
  expectResult(judge(abc, 'C', 'stage'), 'ready', []);
  // 같은 공간의 done 선행 B의 계약이 루트에서 바뀌면 B만 stale이다. 공간의 실행 기록을 둔 채 계약만 옮기면 풀린다.
  const bLocal = fs.readFileSync(taskFile(abc, 'B'), 'utf8');
  writeTask(project, 'B', { goal: 'B를 바꿨다.' });
  expectResult(judge(abc, 'C', 'stage'), 'stale', ['contract-changed'], ['B']);
  put(taskFile(abc, 'B'), bLocal.replace('결과를 만든다.', 'B를 바꿨다.'));
  expectResult(judge(abc, 'C', 'stage'), 'ready', []);
  // 공간에서 계약을 직접 고치면 루트와 달라져 stale이다(계약 변경은 루트에서만).
  writeTask(abc, 'C', { revision: 2, goal: '공간에서 고친 결과', status: 'in_progress' });
  expectResult(judge(abc, 'C', 'stage'), 'stale', ['contract-changed'], ['C']);
  // 검토도 다른 공간의 같은 번호를 대상으로 잡지 않는다.
  expectResult(judge(y, 'B', 'review'), 'blocked', ['not-assigned'], ['B']);
  // 검토는 done Task도 대상으로 잡는다(계약이 같으면 ready).
  expectResult(judge(abc, 'A', 'review'), 'ready', []);
});

// 계약 대조는 선행 선언, 새로 링크한 기록, 같은 공간 선행의 선행까지 본다.
test('contract comparison covers predecessor declarations, newly linked records and predecessors of predecessors', () => {
  const { project, abc } = setup();
  finishLocal(abc, 'A');
  finishLocal(abc, 'B');
  expectResult(judge(abc, 'C'), 'ready', []);
  const copy = relative => {
    const target = path.join(abc, '.memory', ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(project, '.memory', ...relative.split('/')), target);
  };
  const cFile = `${folderOf('C')}/task.md`;
  // 같은 공간 선행의 선행(A)이 루트에서 바뀌면 A가 stale이다. 계약만 옮기면 풀린다.
  const aLocal = fs.readFileSync(taskFile(abc, 'A'), 'utf8');
  writeTask(project, 'A', { goal: 'A를 바꿨다.' });
  expectResult(judge(abc, 'C'), 'stale', ['contract-changed'], ['A']);
  put(taskFile(abc, 'A'), aLocal.replace('결과를 만든다.', 'A를 바꿨다.'));
  expectResult(judge(abc, 'C'), 'ready', []);
  // 선행 선언이 바뀐 변경. task.md만 옮기면 새 배정 밖 선행(D)의 기록이 없어 계산할 수 없고, 그 기록도 옮기면 D를 기다린다.
  writeTask(project, 'C', { after: [...T.C.after, '../T04-delta/task.md'] });
  expectResult(judge(abc, 'C'), 'stale', ['contract-changed', 'after-changed'], ['C']);
  copy(cFile);
  expectResult(judge(abc, 'C'), 'blocked', ['contract-unreadable', 'after-unreadable'], ['C']);
  copy(`${folderOf('D')}/task.md`);
  expectResult(judge(abc, 'C'), 'waiting', ['after-pending'], ['D']);
  writeTask(project, 'C', {});
  copy(cFile);
  expectResult(judge(abc, 'C'), 'ready', []);
  // 새로 링크한 결정 문서. task.md만 옮기면 공간에서 그 결정 절을 찾을 수 없다.
  const newDecision = 'decisions/2026-01-02-new.md';
  put(path.join(project, '.memory', ...newDecision.split('/')), '# Decisions\n\n## D05. 새 결정\n\n- 새로 정한다.\n');
  writeTask(project, 'C', { decisionLink: '- [D05](../../../../decisions/2026-01-02-new.md#d05-새-결정) — 새 결정을 따른다.' });
  expectResult(judge(abc, 'C'), 'stale', ['contract-changed', 'decision-changed'], ['C']);
  copy(cFile);
  expectResult(judge(abc, 'C'), 'blocked', ['contract-unreadable'], ['C']);
  copy(newDecision);
  expectResult(judge(abc, 'C'), 'ready', []);
  // 새 Task가 이름과 번호를 함께 명시한 경우도 사본과 루트의 실제 절만 비교한다.
  const named = '- [2026-01-02-new D05](../../../../decisions/2026-01-02-new.md#' + encodeURIComponent('d05-새-결정') + ')';
  const document = path.join(project, '.memory', newDecision);
  const baseline = fs.readFileSync(document, 'utf8').replace('# Decisions', '# Decisions\n\n- Decision ID: 2026-01-02-new') + '\n## D06. 기타\n\n- 원본.\n';
  put(document, baseline);
  writeTask(project, 'C', { decisionLink: named });
  copy(cFile);
  copy(newDecision);
  expectResult(judge(abc, 'C'), 'ready', []);
  put(document, baseline.replace('원본.', '바뀜.'));
  expectResult(judge(abc, 'C'), 'ready', []);
  put(document, baseline.replace('새로 정한다.', '내용 변경.'));
  expectResult(judge(abc, 'C'), 'stale', ['decision-changed'], ['C']);
  put(document, baseline.replace('## D05. 새 결정', '## D05. 다른 제목'));
  expectResult(judge(abc, 'C'), 'blocked', ['contract-unreadable'], ['C']);
  // 제목이 잘못된 상태로 두면 링크 표기와 무관하게 계속 blocked가 된다.
  put(document, baseline);
  expectResult(judge(abc, 'C'), 'ready', []);
  const short = named.replace('2026-01-02-new D05]', 'D05]').slice(2);
  for (const decisionLink of [
    named + '~06을 따른다', '- [필수](' + short + ')',
    '- [D05](/.memory/' + newDecision + '#d05-새-결정)',
    named + '·D06', '- [열림](앞 ' + short, '- [필수](근거 ' + short + ')',
    '- ' + short.replace('](', '](\n'), named.replace(' D05]', '\nD05]'), '- 2026-01-02-new D05',
    '- [2026-01-02-new](../../../../decisions/2026-01-02-new.md)의 D05',
  ]) {
    writeTask(project, 'C', { decisionLink });
    expectResult(judge(abc, 'C'), 'blocked', ['contract-unreadable'], ['C']);
  }
  writeTask(project, 'C', { decisionLink: named.replace(' D05]', ' D06]') });
  expectResult(judge(abc, 'C'), 'blocked', ['contract-unreadable'], ['C']);
  writeTask(project, 'C', { decisionLink: named.split('#')[0] + ')' });
  expectResult(judge(abc, 'C'), 'blocked', ['contract-unreadable'], ['C']);
  // 루트와 사본에 같은 잘못된 절대 경로가 있어도 지문 일치로 통과시키지 않는다.
  for (const target of ['D:/repo/.memory/' + newDecision, pathToFileURL(document).href]) {
    writeTask(project, 'C', { decisionLink: '- [D05](' + target + '#d05-새-결정)' });
    expectResult(judge(abc, 'C'), 'blocked', ['contract-unreadable'], ['C']);
    copy(cFile);
    expectResult(judge(abc, 'C'), 'blocked', ['contract-unreadable'], ['C']);
  }
  writeTask(project, 'C', { decisionLink: named });
  copy(cFile);
  expectResult(judge(abc, 'C'), 'ready', []);
});

test('the command prints one JSON line with the documented keys and exit codes', () => {
  const { abc, y } = setup();
  const keyArgs = name => [T[name].key.planId, T[name].key.phaseId, T[name].key.taskId];
  const ready = judgeCli(abc, [...keyArgs('A'), 'start']);
  assert.deepEqual(ready, { exit: 0, result: { status: 'ready', reasons: [], affectedKeys: [] } });
  const waiting = judgeCli(abc, [...keyArgs('B'), 'stage']);
  assert.deepEqual(waiting, { exit: 1, result: { status: 'waiting', reasons: ['order', 'after-pending'], affectedKeys: keysOf('A') } });
  assert.deepEqual(Object.keys(waiting.result), ['status', 'reasons', 'affectedKeys']);
  const usage = judgeCli(abc, [...keyArgs('A'), 'later']);
  assert.deepEqual(usage, { exit: 2, result: { status: 'blocked', reasons: ['usage'], affectedKeys: [] } });
  // 판독 오류(신원 파일 손상)는 exit 2이고 경로를 옮기지 않는다.
  const identity = path.join(y, '.memory', 'worktrees', 'identity.json');
  const original = fs.readFileSync(identity);
  put(identity, '{');
  const broken = judgeCli(y, [...keyArgs('Y'), 'start']);
  assert.equal(broken.exit, 2, JSON.stringify(broken.result));
  assert.equal(broken.result.status, 'blocked');
  assert.equal(broken.result.reasons.length, 1);
  assert.deepEqual(broken.result.affectedKeys, []);
  assert.doesNotMatch(JSON.stringify(broken.result), /[\\/]/);
  fs.writeFileSync(identity, original);
  assert.equal(judgeCli(y, [...keyArgs('Y'), 'start']).exit, 0);
});

function independentSession(project, rootId) {
  return { version: 1, operationId: id(), workspaceId: rootId, kind: 'session-start',
    generation: registryOf(project).generation, session: id(), replaces: null, task: T.D.key, files: [], folders: [], history: null };
}

test('reserved root guard: a switch interrupted before registration stops independent execution but allows inspection', () => {
  const { project, provisionRequest, init } = setup({ root: true, provisionNow: false });
  expectResult(judge(project, 'D'), 'ready', []);
  let switched = false;
  const result = provision(['provision', project, provisionRequest], {
    onStep(step) {
      if (step === 'root-switched') {
        switched = true;
        throw new Error('interrupt before recording the switch');
      }
    },
  });
  assert(switched);
  assert.equal(result.result.spaces.find(s => s.role === 'root').reason, 'create-failed');
  const root = registryOf(project).batches[0].spaces.find(s => s.role === 'root');
  assert.equal(root.state, 'reserved');
  assert.equal(fx.git(project, 'symbolic-ref', '--short', 'HEAD').trim(), root.branch);
  assert.equal(headOf(project), init);

  const before = snapshot([project]);
  for (const point of ['start', 'stage']) {
    expectResult(judge(project, 'D', point), 'blocked', ['not-prepared']);
    expectResult(judge(project, 'A', point), 'blocked', ['not-prepared']);
    expectResult(judge(project, 'Y', point), 'blocked', ['not-assigned'], ['Y']);
  }
  expectResult(judge(project, 'D', 'review'), 'ready', []);
  expectResult(judge(project, 'Y', 'review'), 'blocked', ['not-assigned'], ['Y']);
  assert.deepEqual(snapshot([project]), before);

  // 준비가 끝나면 독립 실행은 여전히 금지되고, 배정된 Task를 실행할 수 있다.
  assert.equal(provision(['provision', project, provisionRequest]).result.status, 'prepared');
  expectResult(judge(project, 'A'), 'ready', []);
  expectResult(judge(project, 'D', 'stage'), 'blocked', ['not-assigned'], ['D']);
  expectResult(judge(project, 'D', 'review'), 'ready', []);
});

test('reserved root guard: normal independent work can start and finish before switching', () => {
  const { project, rootId } = setup({ root: true, provisionNow: false });
  const start = independentSession(project, rootId);
  const apply = row => write(['write', project, requestFile(row)]);
  expectResult(judge(project, 'D'), 'ready', []);
  const opened = apply(start);
  assert.equal(opened.result.status, 'applied');
  const ended = apply({ ...start, kind: 'session-end', task: null, operationId: id(), generation: opened.result.generation });
  assert.equal(ended.result.status, 'applied');
  assert.equal(fx.git(project, 'symbolic-ref', '--short', 'HEAD').trim(), 'main');
  assert.equal(registryOf(project).batches[0].spaces.find(s => s.role === 'root').state, 'reserved');
});

test('reserved root guard: a branch change after readiness is caught inside the session-start lock', () => {
  const { project, rootId, init } = setup({ root: true, provisionNow: false });
  const registry = registryOf(project);
  const branch = registry.batches[0].spaces.find(s => s.role === 'root').branch;
  const file = requestFile(independentSession(project, rootId));
  expectResult(judge(project, 'D', 'stage'), 'ready', []);
  const before = treeHashes(path.join(project, '.memory'));
  let locked = false;
  const result = write(['write', project, file], {
    onStep(step) {
      if (step === 'locked') {
        fx.git(project, 'switch', '-q', '-c', branch, init);
        locked = true;
      }
    },
  });
  assert(locked);
  assert.deepEqual(result, { exit: 1, result: { status: 'blocked', reason: 'not-prepared',
    operation: null, record: null, generation: null, files: null } });
  assert.deepEqual(treeHashes(path.join(project, '.memory')), before);
  assert.equal(fx.git(project, 'symbolic-ref', '--short', 'HEAD').trim(), branch);
  assert.equal(headOf(project), init);
});

test('reserved root guard: a detached HEAD and a case-only branch collision are distinct', () => {
  const { project, init } = setup({ root: true, provisionNow: false });
  const root = registryOf(project).batches[0].spaces.find(s => s.role === 'root');
  fx.git(project, 'switch', '--detach', '-q', init);
  expectResult(judge(project, 'D'), 'ready', []);
  const alias = root.branch.toUpperCase();
  assert.notEqual(alias, root.branch);
  fx.git(project, 'switch', '-q', '-c', alias, init);
  expectResult(judge(project, 'D', 'stage'), 'blocked', ['not-prepared']);
});

test('reserved root guard: a failed branch query holds execution and new sessions without changing review or assignment priority', () => {
  const { project, rootId } = setup({ root: true, provisionNow: false });
  const file = requestFile(independentSession(project, rootId));
  const before = snapshot([project]);
  const original = childProcess.spawnSync;
  let calls = 0;
  childProcess.spawnSync = (cmd, args, options) => {
    if (options?.cwd === project && args.slice(-3).join(' ') === 'symbolic-ref -q HEAD') {
      calls++;
      return { status: 128, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    }
    return original(cmd, args, options);
  };
  syncBuiltinESMExports();
  try {
    expectResult(judge(project, 'D', 'review'), 'ready', []);
    expectResult(judge(project, 'Y'), 'blocked', ['not-assigned'], ['Y']);
    expectResult(judge(project, 'A'), 'blocked', ['not-prepared']);
    assert.equal(calls, 0);
    assert.deepEqual(judge(project, 'D'), { exit: 2, result: { status: 'blocked', reasons: ['git-error'], affectedKeys: [] } });
    assert.equal(calls, 1);
    const out = write(['write', project, file]);
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [2, 'error', 'git-error']);
    assert.equal(calls, 2);
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
  assert.deepEqual(snapshot([project]), before);
});

// R01·D33: 전환 전에는 자기 current로 독립 작업을 계속하고, 준비가 끝나면 맡은 Task만 진행한다.
test('a root keeps its own work while its space is reserved and runs only its assigned tasks once prepared', () => {
  const fixture = setup({ root: true, provisionNow: false });
  const { project, y, batchId, fingerprint } = fixture;
  // 예약만 한 동안 루트가 맡은 Task는 준비를 기다린다(검토 범위도 같다).
  expectResult(judge(project, 'A'), 'blocked', ['not-prepared']);
  expectResult(judge(project, 'A', 'review'), 'blocked', ['not-prepared']);
  // 전환 전 독립 Task(D)는 계속하고 작업 공간에 배정된 Task(Y)는 루트에서 시작하지 않는다.
  expectResult(judge(project, 'D'), 'ready', []);
  expectResult(judge(project, 'D', 'stage'), 'ready', []);
  expectResult(judge(project, 'Y'), 'blocked', ['not-assigned'], ['Y']);
  // 루트 current가 진행 중인 독립 Task를 가리키면 준비는 그 공간을 보류하고, 판정은 그 Task를 막지 않는다(서로 막히지 않음).
  writeTask(project, 'D', { status: 'in_progress' });
  put(path.join(project, '.memory', 'current.md'), `# Current Context\n\n## Active Task\n\n[D](./${folderOf('D')}/task.md)\n`);
  expectResult(judge(project, 'D'), 'ready', []);
  const held = provision(['provision', project, requestFile({ version: 1, operationId: id(), batchId, fingerprint })]);
  assert.equal(held.result.spaces[0].reason, 'active-task', JSON.stringify(held.result));
  // D를 마치고 current를 비우면 준비할 수 있다.
  writeTask(project, 'D', { status: 'done', verdict: 'ready', commitStatus: 'skipped' });
  put(path.join(project, '.memory', 'current.md'), '# Current Context\n\n## Active Task\n\n없음\n');
  const prepared = provision(['provision', project, requestFile({ version: 1, operationId: id(), batchId, fingerprint })]);
  assert.equal(prepared.result.status, 'prepared', JSON.stringify(prepared.result));
  expectResult(judge(project, 'A'), 'ready', []);
  expectResult(judge(project, 'B'), 'waiting', ['order', 'after-pending'], ['A']);
  // 준비를 마친 루트는 배정 밖 Task를 시작하지 않는다(작업 브랜치에 섞임). 읽기 전용 검토는 할 수 있다.
  expectResult(judge(project, 'D'), 'blocked', ['not-assigned'], ['D']);
  expectResult(judge(project, 'D', 'review'), 'ready', []);
  expectResult(judge(project, 'Y', 'review'), 'blocked', ['not-assigned'], ['Y']);
  // 루트 current가 맡은 다른 Task를 진행 중으로 가리키면 막는다.
  writeTask(project, 'A', { status: 'in_progress' });
  put(path.join(project, '.memory', 'current.md'), `# Current Context\n\n## Active Task\n\n[A](./${folderOf('A')}/task.md)\n`);
  expectResult(judge(project, 'B'), 'blocked', ['active-task', 'order', 'after-pending'], ['A']);
  writeTask(project, 'A', {});
  put(path.join(project, '.memory', 'current.md'), '# Current Context\n\n## Active Task\n\n없음\n');
  // 루트가 맡은 Task는 사본이 곧 루트 기록이라 계약을 비교하지 않는다.
  writeTask(project, 'A', { revision: 3, goal: '루트에서 바꿨다.' });
  expectResult(judge(project, 'A'), 'ready', []);
  // 루트에서 끝낸 A의 커밋은 루트 HEAD에 있어야 한다.
  const a = finishLocal(project, 'A');
  expectResult(judge(project, 'B'), 'ready', []);
  assert.equal(headOf(project), a);
  expectResult(judge(y, 'Y'), 'ready', []);
});

test('integration and unprepared spaces do not start development tasks', () => {
  const { project, batchId, rootId, y, integration } = setup();
  // 통합 공간을 등록대로 만든다(준비는 만들지 않으므로 테스트가 직접 만든다).
  const baseOid = registryOf(project).batches.find(batch => batch.batchId === batchId).baseOid;
  fx.git(project, 'worktree', 'add', '-q', '-b', integration.branch, integration.path, baseOid);
  put(path.join(integration.path, '.memory', 'worktrees', 'identity.json'), JSON.stringify({ version: 1, rootId, rootPath: project, batchId,
    workspaceId: integration.workspaceId, role: 'integration' }));
  expectResult(judge(integration.path, 'A'), 'blocked', ['integration-space']);
  // 공간의 state가 prepared가 아니면 시작하지 않는다.
  const registryFile = path.join(project, '.memory', 'worktrees', 'registry.json');
  const original = fs.readFileSync(registryFile, 'utf8');
  const changed = JSON.parse(original);
  for (const batch of changed.batches) for (const space of batch.spaces) if (space.path === y) space.state = 'preparing';
  put(registryFile, JSON.stringify(changed, null, 2) + '\n');
  expectResult(judge(y, 'Y'), 'blocked', ['not-prepared']);
  // 판정이 쓰는 배정 값의 형식이 다르면 막는다.
  for (const batch of changed.batches) for (const space of batch.spaces) if (space.path === y) { space.state = 'prepared'; space.tasks[0].order = '1'; }
  put(registryFile, JSON.stringify(changed, null, 2) + '\n');
  expectResult(judge(y, 'Y'), 'blocked', ['assignment-unreadable']);
  put(registryFile, original);
  expectResult(judge(y, 'Y'), 'ready', []);
  // Task 폴더가 링크·junction이면 따라가지 않고 기록을 읽을 수 없는 것으로 본다.
  const folder = path.dirname(taskFile(y, 'Y'));
  const moved = folder + '-real';
  fs.renameSync(folder, moved);
  fs.symlinkSync(moved, folder, process.platform === 'win32' ? 'junction' : 'dir');
  expectResult(judge(y, 'Y'), 'blocked', ['task-unreadable'], ['Y']);
  if (process.platform === 'win32') fs.rmdirSync(folder);
  else fs.unlinkSync(folder);
  fs.renameSync(moved, folder);
  expectResult(judge(y, 'Y'), 'ready', []);
  // 공간에서 Task 기록을 찾을 수 없으면 막는다.
  fs.rmSync(taskFile(y, 'Y'));
  expectResult(judge(y, 'Y'), 'blocked', ['task-unreadable'], ['Y']);
});

// ---------------------------------------------------------------------------------------------------------------------
// 남은 판정 경계. 루트의 독립 작업도 루트 기록에서 Task를 찾고, 커밋 없는 완료는 허용한 Applicability만 근거로 보며,
// 찾을 수 없는 같은 공간 선행이 있으면 검토(review) 시점에도 ready가 아니다.

const judgeKey = (space, k, point = 'start') => readiness(['readiness', space, k.planId, k.phaseId, k.taskId, point]);
// 루트 기록에 없는 키다. 번호 오타, 짧은 형식, Task ID의 대소문자 다름, Phase ID의 대소문자 다름이다.
const strayKeys = [key('P01-T40'), key('T04'), key('p01-t04'), { planId: planX, phaseId: 'p01-core', taskId: 'P01-T04' }];

/** 없는 키마다 그 키의 task-unreadable(exit 1)이다. */
function expectStray(space, points) {
  for (const point of points) {
    for (const stray of strayKeys) {
      const out = judgeKey(space, stray, point);
      assert.deepEqual(out, { exit: 1, result: { status: 'blocked', reasons: ['task-unreadable'], affectedKeys: [stray] } },
        `${point} ${JSON.stringify(stray)}: ${JSON.stringify(out.result)}`);
    }
  }
}

test('readiness follow-up: a root outside the assignment looks its own task up in the root records and holds keys it cannot find', () => {
  const { project, abc, y } = setup();
  const before = snapshot([project, abc, y]);
  expectStray(project, ['start', 'stage', 'review']);
  // 같은 자리의 실제 루트 Task와 다른 공간에 배정된 Task의 결과는 그대로다.
  for (const point of ['start', 'stage', 'review']) {
    expectResult(judge(project, 'D', point), 'ready', []);
    expectResult(judge(project, 'Y', point), 'blocked', ['not-assigned'], ['Y']);
  }
  // 실행 파일도 같은 결과와 exit 1이다.
  assert.deepEqual(judgeCli(project, [planX, phaseId, 'T04', 'start']),
    { exit: 1, result: { status: 'blocked', reasons: ['task-unreadable'], affectedKeys: [key('T04')] } });
  assert.deepEqual(snapshot([project, abc, y]), before);
});

test('readiness follow-up: a reserved root and a prepared root under review hold keys their records do not have', () => {
  const fixture = setup({ root: true, provisionNow: false });
  const { project, y } = fixture;
  // 승인 브랜치로 옮기기 전인 루트에서는 세 시점 모두 독립 작업을 확인한다.
  let before = snapshot([project]);
  expectStray(project, ['start', 'stage', 'review']);
  for (const point of ['start', 'stage', 'review']) {
    expectResult(judge(project, 'D', point), 'ready', []);
    expectResult(judge(project, 'Y', point), 'blocked', ['not-assigned'], ['Y']);
  }
  assert.deepEqual(snapshot([project]), before);
  // 준비를 마친 참여 루트: 검토 시점만 배정 밖 Task를 독립 작업으로 본다. 시작·단계 시점은 지금처럼 not-assigned다.
  const prepared = provision(['provision', project, fixture.provisionRequest]);
  assert.equal(prepared.result.status, 'prepared', JSON.stringify(prepared.result));
  before = snapshot([project, y]);
  expectStray(project, ['review']);
  expectResult(judge(project, 'D', 'review'), 'ready', []);
  expectResult(judge(project, 'Y', 'review'), 'blocked', ['not-assigned'], ['Y']);
  for (const point of ['start', 'stage']) {
    for (const stray of strayKeys) {
      assert.deepEqual(judgeKey(project, stray, point), { exit: 1, result: { status: 'blocked', reasons: ['not-assigned'], affectedKeys: [stray] } });
    }
  }
  assert.deepEqual(snapshot([project, y]), before);
});

test('readiness follow-up: a done predecessor without a commit counts only when its commit row applicability is an allowed value', () => {
  const { project, abc } = setup();
  finishLocal(abc, 'A');
  const skipped = commitApplicability => ({ status: 'done', verdict: 'ready', commitStatus: 'skipped', commitApplicability });
  const refused = ['**필수**', 'Required', '', '필수'];
  const allowed = ['필요 시', '해당 없음'];
  // 같은 공간 선행 B. Applicability는 계약 지문에 들므로 루트 기록도 같은 값으로 둔다(계약 변경이 섞이지 않게).
  for (const value of [...refused, ...allowed]) {
    writeTask(project, 'B', { commitApplicability: value });
    writeTask(abc, 'B', skipped(value));
    const before = snapshot([project, abc]);
    if (allowed.includes(value)) expectResult(judge(abc, 'C'), 'ready', []);
    else expectResult(judge(abc, 'C'), 'blocked', ['evidence-missing'], ['B']);
    assert.deepEqual(snapshot([project, abc]), before, JSON.stringify(value));
  }
  // 배정 밖 선행 Z(루트 기록).
  for (const value of [...refused, ...allowed]) {
    writeTask(project, 'Z', skipped(value));
    const before = snapshot([project, abc]);
    if (allowed.includes(value)) expectResult(judge(abc, 'C'), 'ready', []);
    else expectResult(judge(abc, 'C'), 'blocked', ['evidence-missing'], ['Z']);
    assert.deepEqual(snapshot([project, abc]), before, JSON.stringify(value));
  }
});

// 찾을 수 없는 같은 공간 선행은 그 선행을 선언한 Task의 계약 지문을 계산할 수 없게 하므로, 검토 시점에도 그 Task가 contract-unreadable이다.
test('readiness follow-up: a worker review is not ready while a same-space predecessor cannot be found in its copy', () => {
  const { project, abc } = setup();
  finishLocal(abc, 'A');
  finishLocal(abc, 'B');
  expectResult(judge(abc, 'C', 'review'), 'ready', []);
  const hold = (label, affected) => {
    const before = snapshot([project, abc]);
    expectResult(judge(abc, 'C', 'review'), 'blocked', ['contract-unreadable'], affected);
    for (const point of ['start', 'stage']) assert.notEqual(judge(abc, 'C', point).result.status, 'ready', `${label} ${point}`);
    assert.deepEqual(snapshot([project, abc]), before, label);
  };
  const aside = path.join(fx.base, `aside${++fx.counter}`);
  // 1. 사본에 B 폴더가 없다. C의 선행 선언을 풀 수 없다.
  const bFolder = path.dirname(taskFile(abc, 'B'));
  fs.renameSync(bFolder, aside);
  hold('B missing', ['C']);
  fs.renameSync(aside, bFolder);
  // 2. B와 같은 키의 폴더가 하나 더 있다(어느 Task인지 정할 수 없다).
  fs.cpSync(bFolder, bFolder + '-copy', { recursive: true });
  hold('B duplicated', ['C']);
  fs.rmSync(bFolder + '-copy', { recursive: true });
  // 3. 선행의 선행 A 폴더가 없다. B의 선행 선언을 풀 수 없다.
  const aFolder = path.dirname(taskFile(abc, 'A'));
  fs.renameSync(aFolder, aside);
  hold('A missing', ['B']);
  fs.renameSync(aside, aFolder);
  expectResult(judge(abc, 'C', 'review'), 'ready', []);
});

// ---------------------------------------------------------------------------------------------------------------------
// 안내 후속 보강: 같은 Phase의 읽을 수 없는 기록, 커밋 없는 완료의 허용 목록과 Task 기록 검사 열거의 대조


test('readiness guidance follow-up: a root task beside an unreadable task record of the same phase is task-unreadable until that record is fixed', () => {
  // 배정에 참여하지 않은 루트와 예약 중인 루트의 독립 Task D다. 같은 Phase 폴더의 다른 task.md를 읽을 수 없으면 D가 하나뿐임을 확인할 수 없다.
  for (const [label, options] of [['root outside the assignment', {}], ['reserved root', { root: true, provisionNow: false }]]) {
    const { project } = setup(options);
    const sibling = path.join(project, '.memory', 'phases', planX, phaseId, 'T05-broken', 'task.md');
    put(sibling, '# Task: 손상된 기록\n\nMetadata가 없다.\n');
    const before = snapshot([project]);
    for (const point of ['start', 'stage', 'review']) {
      expectResult(judge(project, 'D', point), 'blocked', ['task-unreadable'], ['D']);
    }
    assert.deepEqual(judgeCli(project, [planX, phaseId, T.D.key.taskId, 'start']),
      { exit: 1, result: { status: 'blocked', reasons: ['task-unreadable'], affectedKeys: [T.D.key] } }, label);
    assert.deepEqual(snapshot([project]), before, label);
    // 그 기록을 고치면(다른 키의 읽을 수 있는 Task) 판정한 Task는 ready다.
    put(sibling, taskDoc('D').replaceAll('P01-T04', 'P01-T05'));
    for (const point of ['start', 'stage', 'review']) expectResult(judge(project, 'D', point), 'ready', []);
  }
});

test('readiness guidance follow-up: every commit row applicability the task record check accepts except 필수 lets a done predecessor without a commit count', () => {
  assert.ok(applicabilities.includes('필수'), JSON.stringify(applicabilities));
  // 허용 목록은 열거에서 `필수`를 뺀 값과 같다. 열거에서 값을 빼거나 허용 목록에 열거 밖 값을 더하는 등 한쪽만 바뀌어도 여기서 실패한다.
  assert.deepEqual([...skippableApplicability].sort(), applicabilities.filter(value => value !== '필수').sort());
  const { project, abc, init } = setup();
  finishLocal(abc, 'A');
  const skipped = commitApplicability => ({ status: 'done', verdict: 'ready', commitStatus: 'skipped', commitApplicability });
  // 같은 공간 선행 B(이 공간 기록)와 배정 밖 선행 Z(루트 기록)다. B의 Applicability는 계약 지문에 들므로 루트 기록도 같은 값으로 둔다.
  for (const value of applicabilities) {
    writeTask(project, 'B', { commitApplicability: value });
    writeTask(abc, 'B', skipped(value));
    let before = snapshot([project, abc]);
    if (value === '필수') expectResult(judge(abc, 'C'), 'blocked', ['evidence-missing'], ['B']);
    else expectResult(judge(abc, 'C'), 'ready', []);
    assert.deepEqual(snapshot([project, abc]), before, `B ${value}`);
    writeTask(project, 'B');
    writeTask(abc, 'B', { status: 'done', verdict: 'ready', commitStatus: 'skipped' });
    writeTask(project, 'Z', skipped(value));
    before = snapshot([project, abc]);
    if (value === '필수') expectResult(judge(abc, 'C'), 'blocked', ['evidence-missing'], ['Z']);
    else expectResult(judge(abc, 'C'), 'ready', []);
    assert.deepEqual(snapshot([project, abc]), before, `Z ${value}`);
    writeTask(project, 'Z', doneWith(init));
  }
});

test('readiness guidance follow-up: a stage judgment tells a prepared root task under review outside the assignment from an assigned one', () => {
  // 준비를 마친 참여 루트다. A·B·C는 루트가 맡고 D는 배정 밖, Y는 다른 공간에 배정됐다.
  const { project, y } = setup({ root: true });
  finishLocal(project, 'A');
  const before = snapshot([project, y]);
  // 검토 시점에는 배정 밖 D도 ready다. 같은 Task의 stage 판정이 배정 밖(not-assigned)인지 알려 준다.
  expectResult(judge(project, 'D', 'review'), 'ready', []);
  expectResult(judge(project, 'D', 'stage'), 'blocked', ['not-assigned'], ['D']);
  // 배정된 done Task는 stage에서 task-done이고, 다른 공간에 배정된 Task는 검토 시점에도 not-assigned다.
  expectResult(judge(project, 'A', 'stage'), 'blocked', ['task-done'], ['A']);
  expectResult(judge(project, 'Y', 'review'), 'blocked', ['not-assigned'], ['Y']);
  // 배정된 done이 아닌 Task의 stage는 그 Task의 판정 결과다(start와 같다).
  expectResult(judge(project, 'B', 'stage'), 'ready', []);
  assert.deepEqual(judge(project, 'B', 'stage'), judge(project, 'B', 'start'));
  assert.deepEqual(snapshot([project, y]), before);
  // 배정의 baseRef를 읽을 수 없으면 stage는 배정과 관계없이 assignment-unreadable이다. 루트 독립 판정은 baseRef를 읽기 전에 끝나므로
  // 배정 밖 D의 review는 ready이고, 배정된 Task는 review도 같은 사유다. 그래서 stage가 배정된 Task임을 보이지 않으면 배정 밖으로 본다.
  const registryFile = path.join(project, '.memory', 'worktrees', 'registry.json');
  const original = fs.readFileSync(registryFile, 'utf8');
  const changed = JSON.parse(original);
  for (const batch of changed.batches) batch.baseRef = 'main';
  put(registryFile, JSON.stringify(changed, null, 2) + '\n');
  const broken = snapshot([project, y]);
  expectResult(judge(project, 'D', 'review'), 'ready', []);
  expectResult(judge(project, 'D', 'stage'), 'blocked', ['assignment-unreadable']);
  expectResult(judge(project, 'A', 'stage'), 'blocked', ['assignment-unreadable']);
  expectResult(judge(project, 'B', 'review'), 'blocked', ['assignment-unreadable']);
  assert.deepEqual(snapshot([project, y]), broken);
  put(registryFile, original);
  expectResult(judge(project, 'D', 'stage'), 'blocked', ['not-assigned'], ['D']);
  assert.deepEqual(snapshot([project, y]), before);
});

test('declaration link follow-up: worker review and execution both notice unresolved external predecessors', () => {
  const { project, abc, y } = setup();
  finishLocal(abc, 'A', { commit: false });
  const relative = T.B.after[0];
  expectResult(judge(abc, 'B'), 'ready', []);
  for (const target of ['https://example.invalid/prev/task.md?x=test', '/p/task.md', 'D:/p/task.md']) {
    // 두 계약이 같아도 선언을 풀 수 없으면 중단해야 한다.
    for (const space of [project, abc]) writeTask(space, 'B', { after: [relative, target] });
    const before = snapshot([project, abc, y]);
    expectResult(judge(abc, 'B', 'review'), 'blocked', ['contract-unreadable'], ['B']);
    for (const point of ['start', 'stage']) {
      expectResult(judge(abc, 'B', point), 'blocked', ['contract-unreadable', 'after-unreadable'], ['B']);
    }
    assert.deepEqual(snapshot([project, abc, y]), before);
  }
  for (const space of [project, abc]) writeTask(space, 'B', {});
  expectResult(judge(abc, 'B'), 'ready', []);
  // 루트의 선행 선언만 바뀌어도 worker의 계약 대조는 실패한다.
  writeTask(project, 'B', { after: [relative, 'file:///p/task.md'] });
  const before = snapshot([project, abc, y]);
  expectResult(judge(abc, 'B'), 'blocked', ['contract-unreadable'], ['B']);
  assert.deepEqual(snapshot([project, abc, y]), before);
});

test('declaration link follow-up: a participating root holds an assigned task at start and stage without changing records', () => {
  const { project, y } = setup({ root: true });
  finishLocal(project, 'A', { commit: false });
  const original = taskDoc('B');
  expectResult(judge(project, 'B'), 'ready', []);
  for (const text of [
    taskDoc('B', { after: [...T.B.after, 'https://example.invalid/prev/task.md'] }),
    original.replace('- Type: test', '- Type: test\n- Depends On: [선행](/archive/task.md)'),
  ]) {
    put(taskFile(project, 'B'), text);
    const before = snapshot([project, y]);
    for (const point of ['start', 'stage']) {
      expectResult(judge(project, 'B', point), 'blocked', ['after-unreadable'], ['B']);
    }
    // 루트는 계약 사본을 비교하지 않고 review는 선행 실행 조건을 확인하기 전에 끝난다.
    expectResult(judge(project, 'B', 'review'), 'ready', []);
    assert.deepEqual(snapshot([project, y]), before);
  }
  put(taskFile(project, 'B'), original);
  expectResult(judge(project, 'B'), 'ready', []);
});

test('declaration link follow-up: both spaces hold truncated destinations and empty-text legacy links', () => {
  for (const root of [false, true]) {
    const { project, abc, y } = setup({ root });
    const spaces = [...new Set([project, abc, y])];
    finishLocal(abc, 'A', { commit: false });
    const original = taskDoc('B');
    const legacy = dest => original.replace('- Type: test', `- Type: test\n- Depends On: ${dest}`);
    const putBoth = text => {
      for (const space of new Set([project, abc])) put(taskFile(space, 'B'), text);
    };
    putBoth(legacy('[]'));
    expectResult(judge(abc, 'B'), 'ready', []);
    for (const text of [
      legacy('[](https://example.invalid/task.md)'),
      original.replace('## Dependencies', '## Dependencies\n\n- [문서](https://example.invalid/doc(v2)[API/DB](/p/task.md)'),
      original.replace('## Dependencies', '## Dependencies\n\n- [문서](https://example.invalid/doc(v2)[API\\DB](/p/task.md)'),
      original.replace('## Dependencies', '## Dependencies\n\n- [선행](<C:/[a][b]/task.md> [문서](/plan.md)'),
      original.replace('## Dependencies', '## Dependencies\n\n- [선행](C:/[a][b]/task.md [문서](/plan.md)'),
      original.replace('## Dependencies', '## Dependencies\n\n- [문서](https://example.invalid/doc(v2)[선행](/p/task.md)'),
      original.replace('## Dependencies', '## Dependencies\n\n- [문서](https://example.invalid/doc(v2))[선행](/p/task.md)'),
      original.replace('## Dependencies', '## Dependencies\n\n- [문서](https://example.invalid/doc(v2) [선행](/p/task.md)'),
      taskDoc('B', { after: [...T.B.after, 'https://example.invalid/a(v2)/task.md'] }),
      taskDoc('B', { after: [...T.B.after, '<C:/Project Files/task.md>'] }),
    ]) {
      putBoth(text);
      const before = snapshot(spaces);
      const reasons = root ? ['after-unreadable'] : ['contract-unreadable', 'after-unreadable'];
      expectResult(judge(abc, 'B'), 'blocked', reasons, ['B']);
      assert.deepEqual(snapshot(spaces), before);
    }
    putBoth(taskDoc('B', { after: [...T.B.after, 'https://example.invalid/task.md(backup)'] }));
    expectResult(judge(abc, 'B'), 'ready', []);
  }
});
