import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';

// 병렬 배정 제안과 영향 확인(worktrees.md의 Proposal) 회귀. 모든 자료는 OS 임시 폴더의 격리 저장소에서만 만든다.
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helperSource = path.join(repository, '.agents/skills/memory-execute/references/worktrees.mjs');
const { propose, impact } = await import(pathToFileURL(helperSource).href);

const id = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

const planX = '2026-01-01-demo';
const planY = '2026-01-02-other';
const phaseId = 'P01-core';
const key = (taskId, planId = planX, phase = phaseId) => ({ planId, phaseId: phase, taskId });
const folderOf = (k, slug) => `phases/${k.planId}/${k.phaseId}/T${k.taskId.slice(-2)}-${slug}`;
// Task 폴더에서 같은 Phase의 다른 Task, 결정 문서, Phase 문서로 가는 상대 링크다.
const sibling = folder => `../${folder}/task.md`;
const decisionLink = anchor => `[결정](../../../../decisions/demo.md#${anchor})`;
const cvRow = cv => `| AC1 | [${cv}](../phase.md#common-validation) | 루트 | 통과 |`;

/** Task 템플릿 형식의 task.md다. 실행 상태 필드(Workflow Status·Progress·Change Log·AC 체크)를 바꿔 볼 수 있다. */
function taskDoc(spec) {
  const {
    key: k, status = 'pending', revision = 1, after = [], sources = [], summary = [], goal = '결과를 만든다.', validation = [],
    checked = false, workflowStatus = 'pending', progress = '- Next Step: 구현', changeLog = '- 없음', deps, dependsOn,
  } = spec;
  // deps: Dependencies 본문 줄(null이면 절 없음). 주지 않으면 after 링크 목록 또는 없음이다.
  const dependencies = deps === null ? [] : ['## Dependencies', '',
    ...(deps ?? (after.length ? after.map(link => `- [선행](${link}) — 순서.`) : ['- 없음'])), ''];
  return [
    `# Task: ${k.taskId} demo`, '',
    '## Metadata', '',
    `- Plan ID: ${k.planId}`, `- Phase ID: ${k.phaseId}`, `- Task ID: ${k.taskId}`, '- Type: test',
    `- Source: ${sources.length ? sources.join(' · ') : '테스트'}`, `- Blueprint Revision: ${revision}`, '- Commit Policy: auto',
    ...(dependsOn === undefined ? [] : [`- Depends On: ${dependsOn}`]), '',
    `## Status: ${status}`, '',
    '## Goal', '', goal, '',
    '## Decision Summary', '', ...(summary.length ? summary : ['- 없음']), '',
    ...dependencies,
    '## Acceptance Criteria', '', `- [${checked ? 'x' : ' '}] AC1. 결과가 나온다.`, '',
    '## Workflow', '',
    '| Stage | Applicability | Reason / Trigger | Status | Evidence |', '| :--- | :--- | :--- | :--- | :--- |',
    `| implementation | 필수 | 구현한다. | ${workflowStatus} | 없음 |`, '',
    '## Validation', '',
    '| Criteria | Command / Method | Cwd | Expected Result |', '| :--- | :--- | :--- | :--- |',
    ...(validation.length ? validation : ['| AC1 | 확인 | 루트 | 통과 |']), '',
    '## Progress', '', progress, '',
    '## Change Log', '', changeLog, '',
  ].join('\n');
}

const decisionsText = (d01 = '- 세부 내용.', d02 = '- Chosen: 둘.') =>
  `# Decisions\n\n## D01. 첫 결정\n\n- Chosen: 하나.\n\n### 세부\n\n${d01}\n\n## D02. 두 번째 결정\n\n${d02}\n`;
const phaseText = (cv1 = '`node --test`', cv2 = '`git diff --check`') =>
  `# Phase: P01 core\n\n## Common Validation\n\n| ID | Command / Method | Cwd |\n| :--- | :--- | :--- |\n` +
  `| CV1 | ${cv1} | 저장소 루트 |\n| CV2 | ${cv2} | 저장소 루트 |\n`;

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

function initRepo(git, dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  put(path.join(dir, '.gitignore'), '/.memory/\n');
  put(path.join(dir, 'README.md'), 'fixture\n');
  git(dir, 'add', '.gitignore', 'README.md');
  git(dir, 'commit', '-q', '-m', 'init');
}

before(() => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const base = fs.realpathSync.native(ownedTemp(path.join(parent, 'grill-worktree-proposal-')));
  const globalConfig = path.join(base, 'global.gitconfig');
  put(globalConfig, '');
  const env = isolatedEnv(globalConfig);
  // 같은 프로세스에서 부르는 도우미도 사용자 Git 설정을 읽지 않게 한다(이 테스트 프로세스 전용).
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig });
  const git = makeGit(env);

  // 제어 폴더가 없는 저장소(기존 단일 흐름)다.
  const plain = path.join(base, 'plain');
  initRepo(git, plain);

  // 배정이 있는 루트와 작업 공간이다. 작업 공간에는 배정된 Task 하나가 있다.
  const root = path.join(base, 'repo');
  initRepo(git, root);
  const rootId = id(), batchId = id(), workerId = id();
  const worker = path.join(base, 'repo.worktrees', 'worker');
  const workerBranch = `prj/task/${batchId}/${workerId}`;
  fs.mkdirSync(path.dirname(worker));
  git(root, 'worktree', 'add', '-q', '-b', workerBranch, worker);
  const repositoryId = id();
  git(root, 'config', '--local', 'prjMemory.repositoryId', repositoryId);
  const assignedKey = key('P01-T09');
  const registry = {
    version: 1, rootId, rootPath: root, commonDir: fs.realpathSync.native(path.join(root, '.git')), repositoryId, generation: 3,
    batches: [{ batchId, spaces: [
      { workspaceId: rootId, role: 'root', path: root, branch: 'main' },
      { workspaceId: workerId, role: 'worker', path: worker, branch: workerBranch,
        tasks: [{ key: assignedKey, revision: 1, writes: ['src/shared/'], reads: ['docs/api.md'], contracts: ['api:orders'] }] },
    ] }],
  };
  fx = { base, env, git, plain, root, worker, rootId, batchId, workerId, assignedKey, registry, requests: path.join(base, 'requests'), counter: 0 };
  fs.mkdirSync(fx.requests);
});

after(() => {
  if (fx?.base) fs.rmSync(fx.base, { recursive: true, force: true });
});

/** 각 테스트는 비어 있는 `.memory`에서 시작한다. 루트에는 registry를, 작업 공간에는 identity를 둔다. */
beforeEach(() => {
  for (const project of [fx.plain, fx.root, fx.worker]) fs.rmSync(path.join(project, '.memory'), { recursive: true, force: true });
  put(path.join(fx.root, '.memory', 'worktrees', 'registry.json'), JSON.stringify(fx.registry, null, 2) + '\n');
  put(path.join(fx.worker, '.memory', 'worktrees', 'identity.json'), JSON.stringify({
    version: 1, rootId: fx.rootId, rootPath: fx.root, batchId: fx.batchId, workspaceId: fx.workerId, role: 'worker' }, null, 2) + '\n');
});

/** `.memory`에 Phase·결정 문서와 Task들을 쓴다. tasks: [{ folder, ...taskDoc spec }] */
function seed(project, tasks, { decisions = decisionsText(), phases = phaseText() } = {}) {
  const memory = path.join(project, '.memory');
  put(path.join(memory, 'decisions', 'demo.md'), decisions);
  for (const plan of [planX, planY]) put(path.join(memory, 'phases', plan, phaseId, 'phase.md'), phases);
  for (const task of tasks) put(path.join(memory, ...task.folder.split('/'), 'task.md'), task.text ?? taskDoc(task));
}
const writeTask = (project, task) => put(path.join(project, '.memory', ...task.folder.split('/'), 'task.md'), task.text ?? taskDoc(task));

function requestFile(value) {
  const file = path.join(fx.requests, `r${++fx.counter}.json`);
  put(file, typeof value === 'string' ? value : JSON.stringify(value));
  return file;
}
const candidate = (k, fields = {}) => ({ key: k, writes: [], reads: [], contracts: [], integrationRequired: true, ...fields });
function runPropose(project, tasks, fields = {}) {
  const file = requestFile({ version: 1, batchId: fields.batchId ?? 'ab'.repeat(16), base: 'main', generated: [], tasks, ...fields });
  return propose(['propose', project, file]);
}
const runImpact = (project, tasks, generated = []) => impact(['impact', project, requestFile({ version: 1, generated, tasks })]);
const heldOf = out => Object.fromEntries(out.result.held.map(item => [`${item.key.planId}/${item.key.taskId}`, item.reasons]));
/** 보류 근거를 사유별로 모은다. 키는 Task ID만 남긴다. */
const evidenceOf = out => Object.fromEntries(out.result.held.map(item => [`${item.key.planId}/${item.key.taskId}`,
  Object.fromEntries(item.evidence.map(({ code, keys, paths, values }) => [code, { keys: keys.map(k => k.taskId), paths, values }]))]));
const ev = (fields = {}) => ({ keys: [], paths: [], values: [], ...fields });
const idsOf = stream => stream.tasks.map(task => `${task.key.planId}/${task.key.taskId}`);
const hashOfTask = out => out.result.streams[0].tasks[0].contractHash;

/** 바뀌면 안 되는 상태다. `.memory` 파일 지문, 브랜치·참조, 워크트리 목록, 작업 트리 상태를 모은다. */
function state(project) {
  const files = {};
  (function walk(directory) {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(file);
      else files[path.relative(project, file)] = hash(fs.readFileSync(file));
    }
  })(path.join(project, '.memory'));
  return {
    files,
    refs: fx.git(project, 'for-each-ref', '--format=%(refname) %(objectname)'),
    worktrees: fx.git(project, 'worktree', 'list', '--porcelain'),
    status: fx.git(project, 'status', '--porcelain=v1', '--ignored'),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// AC1: 같은 Phase의 독립 쌍과 연속 작업, 공통 생성물 충돌, 다른 Plan의 같은 번호

const A = key('P01-T01'), B = key('P01-T02'), C = key('P01-T03'), D = key('P01-T04'), Y = key('P01-T01', planY);
const folders = { A: folderOf(A, 'alpha'), B: folderOf(B, 'beta'), C: folderOf(C, 'gamma'), D: folderOf(D, 'delta'), Y: folderOf(Y, 'other') };

function seedBasic(project) {
  seed(project, [
    { folder: folders.A, key: A },
    { folder: folders.B, key: B },
    { folder: folders.C, key: C, after: [sibling('T01-alpha')] },
    { folder: folders.D, key: D },
    { folder: folders.Y, key: Y },
  ]);
}
const basicTasks = () => [
  candidate(A, { writes: ['refs/a.md'] }),
  candidate(B, { writes: ['src/b.js'] }),
  candidate(C, { writes: ['src/c.js'] }),
  candidate(D, { writes: ['refs/d.md'] }),
  candidate(Y, { writes: ['other/y.js'], integrationRequired: false }),
];
const basicGenerated = [{ inputs: ['refs/'], outputs: ['skills/'] }];

test('independent pair, dependent follow-up, shared generated output and same number in another plan', () => {
  seedBasic(fx.plain);
  const out = runPropose(fx.plain, basicTasks(), { generated: basicGenerated });
  assert.equal(out.exit, 0, JSON.stringify(out.result));
  const { result } = out;
  assert.equal(result.status, 'proposed');
  assert.equal(result.reason, null);
  assert.match(result.base.oid, /^[0-9a-f]{40}$/);
  assert.equal(result.base.ref, 'refs/heads/main');
  assert.deepEqual(result.held, []);
  assert.deepEqual(result.streams.map(idsOf), [[`${planX}/P01-T01`, `${planX}/P01-T03`], [`${planX}/P01-T02`], [`${planX}/P01-T04`], [`${planY}/P01-T01`]]);
  assert.deepEqual(result.streams.map(stream => stream.state), ['candidate', 'candidate', 'waiting', 'candidate']);

  // C는 A의 후속으로 같은 묶음에서 두 번째다. 다른 Plan의 같은 번호(Y)를 선행으로 혼동하지 않는다.
  const [first, second, waiting, other] = result.streams;
  assert.deepEqual(first.tasks.map(task => [task.order, task.after]), [[1, []], [2, [A]]]);
  assert.deepEqual(first.tasks[0].writes, ['refs/a.md', 'skills/']);
  // 생성 규칙으로 더해진 경로를 따로 보여 준다. 요청의 writes는 writes에서 generated를 뺀 것이다.
  assert.deepEqual(first.tasks[0].generated, ['skills/']);
  assert.deepEqual(second.tasks[0].generated, []);
  assert.deepEqual(other.tasks[0].key, Y);
  assert.equal(other.tasks[0].integrationRequired, false);
  // D는 생성 규칙으로 더해진 같은 출력 때문에 첫 묶음 뒤에서 기다린다.
  assert.deepEqual(waiting.conflicts, [{ code: 'generated', with: 0, paths: ['skills/'], contracts: [] }]);
  assert.equal(waiting.space, null);
  for (const task of result.streams.flatMap(stream => stream.tasks)) {
    assert.equal(task.revision, 1);
    assert.match(task.contractHash, /^[0-9a-f]{64}$/);
  }

  // 후보 묶음마다 예정 공간이 있다. 일회용·자동 정리는 기본 false다.
  for (const stream of [first, second, other]) {
    const { space } = stream;
    assert.match(space.workspaceId, /^[0-9a-f]{32}$/);
    assert.equal(space.role, 'worker');
    assert.equal(space.path, path.join(fx.base, 'plain.worktrees', 'ab'.repeat(16), space.workspaceId));
    assert.equal(space.branch, `prj/task/${'ab'.repeat(16)}/${space.workspaceId}`);
    assert.equal(space.disposable, false);
    assert.equal(space.autoRemove, false);
  }
  assert.equal(new Set([first, second, other].map(stream => stream.space.workspaceId)).size, 3);
  assert.match(result.proposalHash, /^[0-9a-f]{64}$/);
});

test('same request and same records give the same proposal and nothing is written', () => {
  seedBasic(fx.plain);
  const before = state(fx.plain);
  const file = requestFile({ version: 1, batchId: 'cd'.repeat(16), base: 'main', generated: basicGenerated, tasks: basicTasks() });
  const first = propose(['propose', fx.plain, file]);
  const second = propose(['propose', fx.plain, file]);
  assert.deepEqual(second, first);
  assert.deepEqual(state(fx.plain), before);
  assert.equal(fs.existsSync(path.join(fx.base, 'plain.worktrees')), false);

  // 다른 batchId면 공간 ID와 제안 지문이 바뀐다.
  const third = runPropose(fx.plain, basicTasks(), { generated: basicGenerated, batchId: 'ef'.repeat(16) });
  assert.notEqual(third.result.proposalHash, first.result.proposalHash);
  assert.notEqual(third.result.streams[0].space.workspaceId, first.result.streams[0].space.workspaceId);
  assert.deepEqual(third.result.streams.map(idsOf), first.result.streams.map(idsOf));
});

test('CLI prints the proposal as one JSON line with exit 0', () => {
  seedBasic(fx.plain);
  const file = requestFile({ version: 1, batchId: 'ab'.repeat(16), base: 'main', generated: basicGenerated, tasks: basicTasks() });
  const result = spawnSync(process.execPath, [helperSource, 'propose', fx.plain, file], { env: fx.env, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.endsWith('\n') && !result.stdout.slice(0, -1).includes('\n'));
  assert.deepEqual(JSON.parse(result.stdout), propose(['propose', fx.plain, file]).result);
});

// ---------------------------------------------------------------------------------------------------------------------
// AC2: 근거가 불완전하거나 겹치는 조합은 보류·대기한다

test('cycle, missing and pending predecessors are held with reasons and propagate to dependents', () => {
  const E = key('P01-T05'), F = key('P01-T06'), G = key('P01-T07'), H = key('P01-T08'), I = key('P01-T09'), J = key('P01-T10');
  seed(fx.plain, [
    { folder: folderOf(E, 'e'), key: E, after: [sibling('T06-f')] },
    { folder: folderOf(F, 'f'), key: F, after: [sibling('T05-e')] },
    { folder: folderOf(G, 'g'), key: G, after: [sibling('T05-e')] },
    { folder: folderOf(H, 'h'), key: H, after: [sibling('T99-missing')] },
    { folder: folderOf(I, 'i'), key: I, after: [sibling('T10-j')] },
    { folder: folderOf(J, 'j'), key: J, status: 'in_progress' },
    { folder: folders.A, key: A, after: [sibling('T01-alpha')] },
    { folder: folders.B, key: B, after: [sibling('T11-done')] },
    { folder: folderOf(key('P01-T11'), 'done'), key: key('P01-T11'), status: 'done' },
  ]);
  const out = runPropose(fx.plain, [E, F, G, H, I, A, B].map(k => candidate(k, { writes: [`src/${k.taskId}.js`] })));
  assert.equal(out.exit, 0, JSON.stringify(out.result));
  assert.deepEqual(heldOf(out), {
    [`${planX}/P01-T05`]: ['cycle'],
    [`${planX}/P01-T06`]: ['cycle'],
    [`${planX}/P01-T07`]: ['after-held'],
    [`${planX}/P01-T08`]: ['after-missing'],
    [`${planX}/P01-T09`]: ['after-pending'],
    [`${planX}/P01-T01`]: ['cycle'],
  });
  // 보류마다 원문 없이 근거(같은 순환의 Task, 보류된 선행, 풀지 못한 링크, 끝나지 않은 선행)를 함께 준다.
  assert.deepEqual(evidenceOf(out), {
    [`${planX}/P01-T05`]: { cycle: ev({ keys: ['P01-T05', 'P01-T06'] }) },
    [`${planX}/P01-T06`]: { cycle: ev({ keys: ['P01-T05', 'P01-T06'] }) },
    [`${planX}/P01-T07`]: { 'after-held': ev({ keys: ['P01-T05'] }) },
    [`${planX}/P01-T08`]: { 'after-missing': ev({ values: ['link:../T99-missing/task.md'] }) },
    [`${planX}/P01-T09`]: { 'after-pending': ev({ keys: ['P01-T10'] }) },
    [`${planX}/P01-T01`]: { cycle: ev({ keys: ['P01-T01'] }) },
  });
  // 후보 밖의 선행이 done이면 충족이다. 남은 후보가 하나면 묶음을 억지로 만들지 않는다.
  assert.equal(out.result.status, 'none');
  assert.equal(out.result.reason, 'single-stream');
  assert.deepEqual(out.result.streams.map(idsOf), [[`${planX}/P01-T02`]]);
  assert.deepEqual(out.result.streams[0].tasks[0].after, [key('P01-T11')]);
  assert.equal(out.result.streams[0].space, null);
  assert.equal(out.result.proposalHash, null);
});

test('case aliases, folder scopes, read-only references and shared contracts in different files make streams wait', () => {
  const K = [1, 2, 3, 4, 5, 6, 7].map(n => key(`P01-T0${n}`));
  seed(fx.plain, K.map(k => ({ folder: folderOf(k, `t${k.taskId.slice(-1)}`), key: k })));
  const out = runPropose(fx.plain, [
    candidate(K[0], { writes: ['src/Shared/x.js'] }),
    candidate(K[1], { writes: ['SRC/shared/'] }),
    candidate(K[2], { writes: ['docs/api.md'] }),
    candidate(K[3], { writes: ['lib/other.js'], reads: ['docs/'] }),
    candidate(K[4], { writes: ['api/a.js'], contracts: ['API:Orders'] }),
    candidate(K[5], { writes: ['web/b.js'], contracts: ['api:orders'] }),
    candidate(K[6], { writes: ['tools/z.js'], reads: ['README.md'] }),
  ]);
  assert.equal(out.result.status, 'proposed');
  const byTask = Object.fromEntries(out.result.streams.map(stream => [stream.tasks[0].key.taskId, stream]));
  assert.deepEqual(byTask['P01-T02'].conflicts, [{ code: 'writes', with: 0, paths: ['SRC/shared/', 'src/Shared/x.js'], contracts: [] }]);
  assert.deepEqual(byTask['P01-T04'].conflicts, [{ code: 'reads', with: 2, paths: ['docs/', 'docs/api.md'], contracts: [] }]);
  assert.deepEqual(byTask['P01-T06'].conflicts, [{ code: 'contracts', with: 4, paths: [], contracts: ['API:Orders', 'api:orders'] }]);
  assert.deepEqual(out.result.streams.map(stream => stream.state),
    ['candidate', 'waiting', 'candidate', 'waiting', 'candidate', 'waiting', 'candidate']);
});

test('unknown declarations, invalid paths, duplicates and unreadable tasks are held, not guessed', () => {
  const K = [1, 2, 3, 4, 5, 6, 7, 8].map(n => key(`P01-T0${n}`));
  seed(fx.plain, [
    ...K.slice(0, 5).map(k => ({ folder: folderOf(k, `t${k.taskId.slice(-1)}`), key: k })),
    { folder: folderOf(K[5], 'in-progress'), key: K[5], status: 'in_progress' },
    { folder: folderOf(K[6], 'first'), key: K[6] },
    { folder: folderOf(K[6], 'copy'), key: K[6] },
  ]);
  const invalidPaths = ['../x', 'a\\b', '.memory/x', '.MEMORY/', 'src/*.js', 'a/./b', 'trail.', '/abs', 'a//b'];
  const out = runPropose(fx.plain, [
    candidate(K[0], { writes: null }),
    candidate(K[1], { contracts: null }),
    candidate(K[2], { integrationRequired: null }),
    ...invalidPaths.map(text => candidate(K[3], { writes: [text] })),
    candidate(K[4], { contracts: [' padded'] }),
    candidate(K[5]),
    candidate(K[6]),
    candidate(K[7]),
  ]);
  assert.equal(out.exit, 0);
  const reasons = out.result.held.map(item => [item.key.taskId, item.reasons]);
  assert.deepEqual(reasons, [
    ['P01-T01', ['writes-unknown']],
    ['P01-T02', ['contracts-unknown']],
    ['P01-T03', ['integration-unknown']],
    ...invalidPaths.map(() => ['P01-T04', ['duplicate', 'invalid-path']]),
    ['P01-T05', ['invalid-path']],
    ['P01-T06', ['not-pending']],
    ['P01-T07', ['task-ambiguous']],
    ['P01-T08', ['task-not-found']],
  ]);
  const evidence = out.result.held.map(item => item.evidence);
  const phaseFolder = `.memory/phases/${planX}/${phaseId}/`;
  assert.deepEqual(evidence.at(-1), [{ code: 'task-not-found', keys: [], paths: [phaseFolder], values: [] }]);
  assert.deepEqual(evidence.at(-2), [{ code: 'task-ambiguous', keys: [], values: [],
    paths: [`${phaseFolder}T07-copy/task.md`, `${phaseFolder}T07-first/task.md`] }]);
  assert.deepEqual(evidence.at(-3), [{ code: 'not-pending', keys: [], paths: [], values: ['in_progress'] }]);
  assert.deepEqual(evidence[3].map(item => item.code), ['duplicate', 'invalid-path']);
  assert.deepEqual(evidence[3][1].values, ['../x']);
  // 요청 위치는 숫자 순서로 정렬한다(#10이 #4 앞에 오지 않는다).
  assert.deepEqual(evidence[3][0].values, invalidPaths.map((_, n) => `#${n + 4}`));
  assert.equal(out.result.status, 'none');
  assert.equal(out.result.reason, 'no-candidates');
  assert.deepEqual(out.result.streams, []);
});

test('a broken sibling task record holds the phase because the key cannot be shown unique', () => {
  seed(fx.plain, [{ folder: folders.A, key: A }, { folder: folders.B, key: B }]);
  put(path.join(fx.plain, '.memory', ...folderOf(key('P01-T03'), 'broken').split('/'), 'task.md'), '# Task: 메타데이터 없음\n');
  const out = runPropose(fx.plain, [candidate(A), candidate(B)]);
  assert.deepEqual(heldOf(out), { [`${planX}/P01-T01`]: ['task-unreadable'], [`${planX}/P01-T02`]: ['task-unreadable'] });
  assert.deepEqual(out.result.held[0].evidence[0].paths, [`.memory/phases/${planX}/${phaseId}/T03-broken/task.md`]);
});

test('dependency declarations are resolved from links only; anything unresolved holds the task with evidence', () => {
  const K = n => key(`P01-T${String(n).padStart(2, '0')}`);
  const doneLink = '../T20-done/task.md';
  seed(fx.plain, [
    { folder: folderOf(K(20), 'done'), key: K(20), status: 'done' },
    { folder: folderOf(K(22), 'dup-a'), key: K(22), status: 'done' },
    { folder: folderOf(K(22), 'dup-b'), key: K(22), status: 'done' },
    { folder: folderOf(K(1), 'no-section'), key: K(1), deps: null },
    { folder: folderOf(K(2), 'id-only'), key: K(2), deps: ['- P01-T20 완료 후 진행.'] },
    { folder: folderOf(K(3), 'folder-link'), key: K(3), deps: ['- [완료 폴더](../T20-done/)'] },
    { folder: folderOf(K(4), 'phase-link'), key: K(4), deps: ['- [순서](../phase.md)'] },
    { folder: folderOf(K(5), 'reference'), key: K(5), deps: ['- [선행][t20] 완료.', '', `[t20]: ${doneLink}`] },
    { folder: folderOf(K(6), 'extra-id'), key: K(6), deps: [`- [P01-T20](${doneLink}) 완료. T21도 필요.`] },
    { folder: folderOf(K(7), 'old-field'), key: K(7), deps: ['- 없음'], dependsOn: 'P01-T20 done' },
    { folder: folderOf(K(8), 'old-match'), key: K(8), deps: [`- [P01-T20](${doneLink})`], dependsOn: 'P01-T20 done' },
    { folder: folderOf(K(9), 'prose'), key: K(9), deps: ['- 읽기 재사용: 완료된 공통 규약.'] },
    { folder: folderOf(K(10), 'ambiguous'), key: K(10), deps: ['- [선행](../T22-dup-a/task.md)'] },
    { folder: folderOf(K(11), 'plan-link'), key: K(11), deps: ['- 없음. [이전 Plan](../../../../plans/demo.md) 참고.'] },
    { folder: folderOf(K(12), 'outside'), key: K(12), deps: ['- [바깥](../../../../task.md)'] },
  ]);
  const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  const out = runPropose(fx.plain, ids.map(n => candidate(K(n), { writes: [`src/${n}.js`] })));
  assert.equal(out.exit, 0, JSON.stringify(out.result));
  const missing = values => ({ 'after-missing': ev({ values }) });
  assert.deepEqual(evidenceOf(out), {
    [`${planX}/P01-T01`]: missing(['section:missing']),
    [`${planX}/P01-T02`]: missing(['id:P01-T20']),
    [`${planX}/P01-T03`]: missing(['link:../T20-done/']),
    [`${planX}/P01-T04`]: missing(['link:../phase.md']),
    [`${planX}/P01-T06`]: missing(['id:T21']),
    [`${planX}/P01-T07`]: missing(['metadata:Depends On']),
    [`${planX}/P01-T08`]: missing(['metadata:Depends On']),
    [`${planX}/P01-T09`]: missing(['section:no-entry']),
    [`${planX}/P01-T10`]: missing(['link:../T22-dup-a/task.md']),
    [`${planX}/P01-T12`]: missing(['link:../../../../task.md']),
  });
  // 참조식 링크는 선행으로 풀린다. Plan 링크와 '없음' 표시는 선행이 아니다. 옛 Depends On의 링크 밖 ID는 번호가 맞아도 보류한다.
  assert.equal(out.result.status, 'proposed');
  assert.deepEqual(out.result.streams.map(stream => stream.tasks.map(task => [task.key.taskId, task.after.map(k => k.taskId)])),
    [[['P01-T05', ['P01-T20']]], [['P01-T11', []]]]);
});

test('declaration link follow-up: an external task link cannot disappear beside a resolved predecessor', () => {
  const local = '- [P01-T20](../T20-done/task.md)';
  const cases = [
    ['https://example.invalid/a/task.md', 'https://…/task.md'],
    ['/outside/task.md#goal', '/…/task.md'],
    ['C:/work/task.md', 'C:/…/task.md'],
    ['D:\\work\\task.md', 'D:/…/task.md'],
    ['file:///work/task.md?part=demo', 'file://…/task.md'],
    ['//example.invalid/share/task.md', '//…/task.md'],
    ['x+y.z-1:task.md', 'x+y.z-1:…/task.md'],
    ['HTTPS://reader:sample@example.invalid/a/task.md?part=private-value#frag', 'HTTPS://…/task.md', 'P01-T99'],
  ];
  const entries = cases.map(([target, , label = '선행'], i) => {
    const k = key(`P01-T0${i + 1}`);
    return { folder: folderOf(k, 'external'), key: k, deps: [local, `- [${label}](${target})`] };
  });
  const control = key('P01-T19');
  seed(fx.plain, [
    { folder: folderOf(key('P01-T20'), 'done'), key: key('P01-T20'), status: 'done' },
    ...entries,
    { folder: folderOf(control, 'relative'), key: control, deps: [local] },
  ]);
  const before = state(fx.plain);
  const out = runPropose(fx.plain, [...entries.map(x => candidate(x.key)), candidate(control)]);
  assert.equal(out.exit, 0);
  assert.deepEqual(evidenceOf(out), Object.fromEntries(entries.map(({ key: k }, i) => [
    `${planX}/${k.taskId}`, { 'after-missing': ev({ values: [`link:${cases[i][1]}`] }) },
  ])));
  assert.deepEqual(out.result.streams.flatMap(s => s.tasks.map(x => [x.key, x.after])), [[control, [key('P01-T20')]]]);
  assert.doesNotMatch(JSON.stringify(out.result), /reader|sample@|private-value|#frag/);
  assert.deepEqual(state(fx.plain), before);
});

test('declaration link follow-up: old metadata, reference definitions and lone task links have link evidence', () => {
  const external = 'https://example.invalid/task.md';
  seed(fx.plain, [
    { folder: folders.A, key: A, dependsOn: `[선행](${external})` },
    { folder: folders.B, key: B, deps: [`- [선행](${external})`] },
    { folder: folders.C, key: C, deps: ['- [P01-T12][remote]', '', `[remote]: ${external}`] },
    { folder: folders.D, key: D, dependsOn: '[T30](/a/task.md?x=hidden)' },
    { folder: folders.Y, key: Y, dependsOn: '[선행](C:/a/task.md)' },
  ]);
  const out = runPropose(fx.plain, [A, B, C, D, Y].map(k => candidate(k)));
  assert.equal(out.exit, 0);
  const missing = value => ({ 'after-missing': ev({ values: [`link:${value}`] }) });
  assert.deepEqual(evidenceOf(out), {
    [`${planX}/P01-T01`]: missing('https://…/task.md'),
    [`${planX}/P01-T02`]: missing('https://…/task.md'),
    [`${planX}/P01-T03`]: missing('https://…/task.md'),
    [`${planX}/P01-T04`]: missing('/…/task.md'),
    [`${planY}/P01-T01`]: missing('C:/…/task.md'),
  });
});

test('declaration link follow-up: only the last path segment counts, decision links and relative references keep their meaning', () => {
  const deps = [
    '- [선행][done]', '[done]: ../T02-beta/task.md',
    '- [계획](/plans/plan.md?name=/task.md) [결정](C:/notes/decision.md#dir/task.md)',
    '- [외부](https://example.invalid/subtask.md) [호스트](https://task.md) [절](#dir/task.md)',
    '- [다른 파일](file:///x/Task.md) [폴더](/task.md/note.md)',
  ];
  seed(fx.plain, [
    { folder: folders.B, key: B, status: 'done' },
    { folder: folders.A, key: A, deps, dependsOn: '[문서](https://example.invalid/plan.md)' },
  ]);
  const before = runPropose(fx.plain, [candidate(A)]);
  assert.equal(before.exit, 0);
  assert.deepEqual(before.result.held, []);
  assert.deepEqual(before.result.streams[0].tasks[0].after, [B]);
  // Source의 외부 링크는 결정이나 선행으로 풀지 않는다. Metadata 본문 변경은 계약 지문에 반영된다.
  const source = '[근거](https://example.invalid/task.md)';
  writeTask(fx.plain, { folder: folders.A, key: A, deps, dependsOn: '[문서](https://example.invalid/plan.md)', sources: [source] });
  const again = runPropose(fx.plain, [candidate(A)]);
  assert.deepEqual(again.result.held, []);
  assert.deepEqual(again.result.streams[0].tasks[0].after, [B]);
  assert.notEqual(hashOfTask(again), hashOfTask(before));
});

test('declaration link follow-up: external destinations keep balanced parentheses, spaces and empty labels', () => {
  const local = '- [선행](../T20-done/task.md)';
  const ext = 'https://example.invalid';
  const held = [
    ['https://…/task.md', { deps: [local, `- [선행](${ext}/a(v2)/task.md)`] }],
    ['C:/…/task.md', { deps: [local, '- [선행](<C:/Project Files/task.md>)'] }],
    ['https://…/task.md', { deps: [local, `- [T71](${ext}/task.md?filter=(a(b))&ref=T72#T73)`] }],
    ['https://…/task.md', { dependsOn: `[](${ext}/task.md)` }],
    ['file://…/task.md', { deps: [local, '- [선행][외부]', '[외부]: <file:///Archive 1/task.md>'] }],
    ['https://…/task.md', { deps: [local, `- [선행](${ext}/a(b)/task.md "제목") [자료](/doc.md)`] }],
    ['/…/task.md', { dependsOn: '없음. [선행](/a/task.md)' }],
    ['https://…/task.md', { deps: [local, '- [선행](https://example.invalid/a\\)v/task.md)'] }],
    ['C:/…/task.md', { deps: [local, '- [선행][path]'], changeLog: '[path]: <C:/Project Files/task.md>' }],
  ];
  const records = held.map(([, spec], i) => {
    const k = key(`P01-T0${i + 1}`);
    return { folder: folderOf(k, 'external'), key: k, ...spec };
  });
  const done = key('P01-T20'), ok = key('P01-T19');
  seed(fx.plain, [
    { folder: folderOf(done, 'done'), key: done, status: 'done' },
    ...records,
    { folder: folderOf(ok, 'relative'), key: ok, dependsOn: '[]', deps: [
      local, `- [일반](${ext}/task.md(v2)/note.md) [자료](${ext}/task.md(backup))`,
      '- [공백](<C:/task.md notes/plan.md>)',
    ] },
  ]);
  const before = state(fx.plain);
  const out = runPropose(fx.plain, [...records.map(x => candidate(x.key)), candidate(ok)]);
  assert.equal(out.exit, 0);
  assert.deepEqual(evidenceOf(out), Object.fromEntries(records.map(({ key: k }, i) => [
    `${planX}/${k.taskId}`, { 'after-missing': ev({ values: [`link:${held[i][0]}`] }) },
  ])));
  assert.doesNotMatch(JSON.stringify(out.result), /T7[123]/);
  assert.deepEqual(out.result.streams.flatMap(s => s.tasks.map(x => [x.key, x.after])), [[ok, [done]]]);
  assert.deepEqual(state(fx.plain), before);
});

test('declaration link follow-up: an incomplete external link cannot consume a later declaration on its line', () => {
  const local = '[선행](../T02-beta/task.md)';
  const malformed = '[문서](https://example.invalid/doc(v2) ';
  seed(fx.plain, [
    { folder: folders.A, key: A, deps: [local, `- ${malformed}[선행](/p/task.md)`] },
    { folder: folders.B, key: B, status: 'done' },
    { folder: folders.C, key: C, deps: [`- ${malformed}${local}`] },
    { folder: folders.D, key: D, deps: [`- [문서](<C:/Project Files/doc.md> ${local}`] },
    { folder: folders.Y, key: Y, deps: ['- 없음', '- [문서](https://example.invalid/doc "보기 (a) T72")'] },
    { folder: folderOf(key('P01-T05'), 'angle'), key: key('P01-T05'),
      deps: [local, '- [문서](<https://example.invalid/doc [선행](<C:/Project Files/task.md>)'] },
    // 괄호 안의 구분자는 앞 주소의 구분자가 아니다. 앞 주소는 뒤 링크의 대상 앞 공백이나 줄 끝에서도 끝난다.
    { folder: folderOf(key('P01-T06'), 'inner'), key: key('P01-T06'),
      deps: [local, '- [문서](https://example.invalid/doc[외부]·(가/나 뒤)'], changeLog: '[외부]: /p/task.md' },
    { folder: folderOf(key('P01-T07'), 'space'), key: key('P01-T07'), deps: [local, '- [문서](https://example.invalid/doc]( P01-T99/plan.md)'] },
    { folder: folderOf(key('P01-T08'), 'end'), key: key('P01-T08'), deps: [local, '- [선행](https://example.invalid/a(b)/task.md'] },
  ]);
  const before = state(fx.plain);
  const out = runPropose(fx.plain, [A, C, D, Y, ...['P01-T05', 'P01-T06', 'P01-T07', 'P01-T08'].map(id => key(id))].map(k => candidate(k)));
  assert.equal(out.exit, 0);
  assert.deepEqual(evidenceOf(out), {
    [`${planX}/P01-T01`]: { 'after-missing': ev({ values: ['link:/…/task.md'] }) },
    [`${planX}/P01-T05`]: { 'after-missing': ev({ values: ['link:C:/…/task.md'] }) },
    [`${planX}/P01-T06`]: { 'after-missing': ev({ values: ['link:/…/task.md'] }) },
    [`${planX}/P01-T07`]: { 'after-missing': ev({ values: ['id:P01-T99'] }) },
    [`${planX}/P01-T08`]: { 'after-missing': ev({ values: ['link:https://…/task.md'] }) },
  });
  const after = out.result.streams.flatMap(s => s.tasks).map(x => [x.key, x.after]);
  assert.deepEqual(after, [[C, [B]], [D, [B]], [Y, []]]);
  assert.deepEqual(state(fx.plain), before);
});

test('declaration link follow-up: recover adjacent declarations only when the outer link is unclosed', () => {
  const doc = '[자료](https://example.invalid/doc(v2)';
  const local = '[선행](../T02-beta/task.md)';
  const remote = '[선행](/p/task.md)';
  // 닫힘이 없는 표기, 공백을 둔 표기, 올바르게 닫은 표기 모두 뒤의 선행은 독립된 링크다.
  for (const first of [doc, doc + ' ', doc + ')']) {
    seed(fx.plain, [
      { folder: folders.A, key: A, deps: [local, first + remote] },
      { folder: folders.B, key: B, status: 'done' },
      { folder: folders.C, key: C, deps: [first + local] },
      { folder: folders.D, key: D, deps: [first + '[완료 작업][parent]'], changeLog: '[parent]: ../T02-beta/task.md' },
      { folder: folderOf(key('P01-T05'), 'short'), key: key('P01-T05'),
        deps: [first + '[parent]'], changeLog: '[parent]: ../T02-beta/task.md' },
      { folder: folderOf(key('P01-T06'), 'wrong-id'), key: key('P01-T06'),
        deps: [first + '[P01-T99][parent]'], changeLog: '[parent]: ../T02-beta/task.md' },
      // 올바르게 닫힌 URL의 질의 안에서는 링크처럼 보이는 값도 주소의 일부다.
      { folder: folders.Y, key: Y, deps: ['- 없음', '[외부](https://example.invalid/doc?tag=[T72](/p/task.md))'] },
    ]);
    const before = state(fx.plain);
    const out = runPropose(fx.plain, [A, C, D, key('P01-T05'), key('P01-T06'), Y].map(k => candidate(k)));
    assert.equal(out.exit, 0);
    assert.deepEqual(evidenceOf(out), {
      [`${planX}/P01-T01`]: { 'after-missing': ev({ values: ['link:/…/task.md'] }) },
      [`${planX}/P01-T06`]: { 'after-missing': ev({ values: ['id:P01-T99'] }) },
    });
    assert.deepEqual(out.result.streams.flatMap(s => s.tasks.map(x => [x.key, x.after])),
      [[C, [B]], [D, [B]], [key('P01-T05'), [B]], [Y, []]]);
    assert.deepEqual(state(fx.plain), before);
  }
});

test('declaration link follow-up: a missing outer parenthesis does not expose bracketed address data', () => {
  const local = '- [선행](../T20-done/task.md)';
  const task = 'https://reader:sample@example.invalid/task.md';
  const held = [
    [`<${task}?fields[a][b]=T72>`, 'https://…/task.md'],
    [`${task}?fields[a][b]=T72`, 'https://…/task.md'],
    [`<${task}?filter=[id](private-value)>`, 'https://…/task.md'],
    [`${task}#field=[id](private-value)`, 'https://…/task.md'],
    ['<C:/[a][b]/task.md>', 'C:/…/task.md'],
    ['C:/[a][b]/task.md', 'C:/…/task.md'],
    ['<https://example.invalid/plan.md?x=1>[선행](/p/task.md)', '/…/task.md'],
    ['https://example.invalid/path[a][b]/task.md', 'https://…/task.md'],
    ['C:/[a][b]-v2/task.md', 'C:/…/task.md'],
    ['C:/[id](subdir)/task.md', 'C:/…/task.md'],
  ];
  const records = held.map(([address], i) => {
    const k = key(`P01-T${String(i + 1).padStart(2, '0')}`);
    return { folder: folderOf(k, 'brackets'), key: k, deps: [local, `- [자료](${address} [문서](/plan.md)`],
      changeLog: '[b]: ../T20-done/task.md' };
  });
  const control = key('P01-T19'), done = key('P01-T20');
  seed(fx.plain, [
    { folder: folderOf(done, 'done'), key: done, status: 'done' },
    ...records,
    { folder: folderOf(control, 'control'), key: control, deps: [
      '- [자료](<https://example.invalid/notes[x](private-value)> ' + local,
      '- [자료](<https://example.invalid/plan.md?filter=[](/p/task.md)> [문서](/note.md)',
      '- [자료](https://example.invalid/plan.md?filter=[](/p/task.md) [문서](/note.md)',
      '- [자료](https://example.invalid/notes[a][b]=T72 [문서](/note.md)',
      '- [자료](https://example.invalid/notes[parent]=T72 [문서](/note.md)',
      '- [자료](https://example.invalid/notes[a][b]:T72 [문서](/note.md)',
      '- [자료](https://example.invalid/[id](memo)/note.md [문서](/note.md)',
      '- [자료](https://example.invalid/plan.md?filter=[parent] [문서](/note.md)',
    ], changeLog: '[parent]: /unrelated/task.md' },
  ]);
  const before = state(fx.plain);
  const out = runPropose(fx.plain, [...records.map(x => candidate(x.key)), candidate(control)]);
  assert.equal(out.exit, 0);
  assert.doesNotMatch(JSON.stringify(out.result), /id:T72|private-value|reader|sample@/);
  assert.deepEqual(evidenceOf(out), Object.fromEntries(records.map(({ key: k }, i) => [
    `${planX}/${k.taskId}`, { 'after-missing': ev({ values: [`link:${held[i][1]}`] }) },
  ])));
  assert.deepEqual(out.result.streams.flatMap(s => s.tasks.map(x => [x.key, x.after])), [[control, [done]]]);
  assert.deepEqual(state(fx.plain), before);
});

test('declaration link follow-up: path separators in an adjacent label do not hide its destination', () => {
  const doc = '[자료](https://example.invalid/doc(v2)';
  const local = '../T02-beta/task.md';
  const base = `- [선행](${local})`;
  for (const label of ['API/DB', 'API\\DB', '/p/task.md']) {
    seed(fx.plain, [
      { folder: folders.A, key: A, deps: [base, `${doc}[${label}](/p/task.md)`] },
      { folder: folders.B, key: B, status: 'done' },
      { folder: folders.C, key: C, deps: [`${doc}[${label}](${local})`] },
      { folder: folders.D, key: D, deps: [`${doc}[선행][${label}]`], changeLog: `[${label}]: ${local}` },
      { folder: folders.Y, key: Y, deps: [`${doc}[${label}]`], changeLog: `[${label}]: /p/task.md` },
    ]);
    const before = state(fx.plain);
    const out = runPropose(fx.plain, [A, C, D, Y].map(k => candidate(k)));
    assert.equal(out.exit, 0);
    const missing = { 'after-missing': ev({ values: ['link:/…/task.md'] }) };
    assert.deepEqual(evidenceOf(out), { [`${planX}/P01-T01`]: missing, [`${planY}/P01-T01`]: missing });
    assert.deepEqual(out.result.streams.flatMap(s => s.tasks.map(x => [x.key, x.after])), [[C, [B]], [D, [B]]]);
    assert.deepEqual(state(fx.plain), before);
  }
});

test('declaration link follow-up: spaces before an address, backslashes, nested brackets and repeated definitions keep one destination', () => {
  const done = key('P01-T20');
  const local = '../T20-done/task.md';
  const web = 'https://example.invalid';
  // [선언, 문서의 정의, 보류할 링크(보류하지 않으면 null), 보류하지 않을 때의 선행]
  const cases = [
    // ]( 뒤의 공백은 주소가 아니다.
    [`- [선행]( ${web}/r/task.md)`, '', 'https://…/task.md'],
    // \ 사이의 대괄호는 폴더 이름이다. 같은 이름의 정의가 있어도 링크가 아니다.
    ['- [자료](C:\\[a][b]\\task.md [문서](/plan.md)', `[b]: ${local}`, 'C:/…/task.md'],
    // 이름이 같은 정의가 둘이면 앞의 것을 쓴다.
    ['- [선행][외부]', `[외부]: ${web}/task.md\n[외부]: ${local}`, 'https://…/task.md'],
    // 짝이 없는 [ 뒤의 링크도 읽는다.
    [`- [자료](${web}/a[b[선행](${local})`, '', null, [done]],
    // 대괄호가 든 이름은 통째로 지난다. 그 안의 [r]은 링크가 아니다.
    [`- 없음\n- [자료](${web}/doc[x[r]]=1 [문서](/note.md)`, `[r]: ${local}`, null, []],
  ];
  const records = cases.map(([line, changeLog], i) => {
    const k = key(`P01-T0${i + 1}`);
    return { folder: folderOf(k, 'address'), key: k, deps: [line], changeLog };
  });
  seed(fx.plain, [{ folder: folderOf(done, 'done'), key: done, status: 'done' }, ...records]);
  const before = state(fx.plain);
  const out = runPropose(fx.plain, records.map(x => candidate(x.key)));
  assert.equal(out.exit, 0);
  assert.deepEqual(evidenceOf(out), Object.fromEntries(cases.flatMap(([, , link], i) =>
    link ? [[`${planX}/${records[i].key.taskId}`, { 'after-missing': ev({ values: [`link:${link}`] }) }]] : [])));
  assert.deepEqual(out.result.streams.flatMap(s => s.tasks.map(x => [x.key, x.after])),
    cases.flatMap(([, , link, after], i) => link ? [] : [[records[i].key, after]]));
  assert.deepEqual(state(fx.plain), before);
});

test('an unclosed fence or a missing Workflow section holds instead of hiding later sections', () => {
  seed(fx.plain, [
    { folder: folders.A, key: A, text: taskDoc({ key: A }).replace('## Workflow', '## Flow') },
    { folder: folders.B, key: B, sources: ['[결정](../../../../decisions/open.md#d01-첫-결정)'] },
    { folder: folders.C, key: C },
    { folder: folders.Y, key: Y, text: taskDoc({ key: Y }) + '\n```text\n## Status: done\n' },
  ]);
  put(path.join(fx.plain, '.memory', 'decisions', 'open.md'), decisionsText() + '\n~~~\n열린 펜스\n');
  const out = runPropose(fx.plain, [candidate(A), candidate(B), candidate(C), candidate(Y)]);
  assert.deepEqual(evidenceOf(out), {
    [`${planX}/P01-T01`]: { 'contract-unreadable': ev({ values: ['section:Workflow'] }) },
    [`${planX}/P01-T02`]: { 'contract-unreadable': ev({ values: ['decision:open.md#d01-첫-결정'] }) },
    [`${planY}/P01-T01`]: { 'task-unreadable': ev({ paths: [`.memory/${folders.Y}/task.md`] }) },
  });
  assert.deepEqual(out.result.streams.map(idsOf), [[`${planX}/P01-T03`]]);
});

test('generated rules apply to assigned writes in proposals and to both sides of impact checks', () => {
  const R1 = key('P01-T01'), R2 = key('P01-T02');
  seed(fx.root, [{ folder: folderOf(R1, 'r1'), key: R1 }, { folder: folderOf(R2, 'r2'), key: R2 }]);
  const before = state(fx.root);
  // 배정된 Task는 src/shared/를 쓴다. 그 입력이 dist/를 다시 만들면, dist/ 아래를 쓰는 후보는 배정과 겹친다.
  const out = runPropose(fx.root, [candidate(R1, { writes: ['dist/app.js'] }), candidate(R2, { writes: ['web/a.js'] })],
    { generated: [{ inputs: ['src/shared/'], outputs: ['dist/'] }] });
  assert.equal(out.exit, 0, JSON.stringify(out.result));
  assert.deepEqual(out.result.streams[0].conflicts, [{ code: 'assigned', with: fx.assignedKey, paths: ['dist/', 'dist/app.js'], contracts: [] }]);
  assert.deepEqual(out.result.streams.map(stream => stream.state), ['waiting', 'candidate']);

  // 영향 확인도 요청 쪽 쓰기에 생성 규칙을 적용한다. tools/가 src/shared/gen.js를 만들면 배정된 쓰기와 겹친다.
  const checked = runImpact(fx.root, [{ key: null, writes: ['tools/gen.js'], reads: [], contracts: [] }],
    [{ inputs: ['tools/'], outputs: ['src/shared/gen.js'] }]);
  assert.deepEqual(checked.result.related, [{ key: fx.assignedKey, workspaceId: fx.workerId,
    reasons: [{ code: 'writes', paths: ['src/shared/', 'src/shared/gen.js'], contracts: [] }] }]);
  const plain = runImpact(fx.root, [{ key: null, writes: ['tools/gen.js'], reads: [], contracts: [] }]);
  assert.deepEqual(plain.result.related, []);
  assert.deepEqual(state(fx.root), before);
});

test('task IDs outside links never resolve a predecessor, even when another plan or phase has the same number', () => {
  const K = n => key(`P01-T${String(n).padStart(2, '0')}`);
  const doneLink = '../T20-done/task.md';
  const Y20 = key('P01-T20', planY), P2 = key('P02-T02', planX, 'P02-next');
  const spec = (n, slug, deps, extra = {}) => ({ folder: folderOf(K(n), slug), key: K(n), deps, ...extra });
  seed(fx.plain, [
    { folder: folderOf(K(20), 'done'), key: K(20), status: 'done' },
    { folder: folderOf(Y20, 'other'), key: Y20, status: 'done' },
    { folder: folderOf(P2, 'p2'), key: P2, status: 'done' },
    // 다른 Plan의 같은 번호 링크가 있어도, 링크 밖에 적은 같은 Plan의 선행 ID는 풀리지 않는다.
    spec(1, 'other-plan', [`- [다른 Plan 결과](../../../${planY}/${phaseId}/T20-other/task.md)`, '- P01-T20 완료 후 진행.']),
    // 다른 Phase의 같은 번호 링크가 있어도 짧은 표기는 풀리지 않는다.
    spec(2, 'other-phase', ['- [P02-T02](../../P02-next/T02-p2/task.md) 완료.', '- T02 결과도 필요.']),
    // 링크 글의 ID가 링크한 Task와 다르다.
    spec(3, 'mismatch', [`- [P01-T21](${doneLink}) 완료.`]),
    // 자기 자신 언급도 링크 밖 ID다.
    spec(4, 'self', ['- 없음', '- 이 Task(P01-T04)는 단독이다.']),
    // 소문자 표기도 Task ID다.
    spec(5, 'lower', ['- p01-t20 완료 후 진행.']),
    // 체크박스는 없음 표시가 아니다.
    spec(6, 'checkbox', ['- [ ] 선행 작업 완료 후']),
    // 옛 필드 이름의 대소문자 변형도 읽는다.
    { ...spec(7, 'old-field', ['- 없음']), text: taskDoc({ key: K(7), deps: ['- 없음'], dependsOn: 'P01-T20' }).replace('- Depends On:', '- Depends on:') },
    // 줄 안에서 닫힌 주석 뒤의 링크는 선언이다.
    spec(8, 'comment', [`<!-- 메모 --> - [선행](${doneLink})`]),
    // 펜스 안의 링크와 ID는 선언이 아니다.
    spec(9, 'fence', ['- 없음', '```text', `- [선행](${doneLink}) P01-T20`, '```']),
    // 절 밖(문서 끝)의 참조 정의도 쓴다.
    { ...spec(10, 'late-definition', ['- [선행][t20] 완료.']), text: taskDoc({ key: K(10), deps: ['- [선행][t20] 완료.'] }) + `\n[t20]: ${doneLink}\n` },
    // 링크 글의 ID가 그 링크의 Task와 같으면 선행이다.
    spec(11, 'linked', [`- [P01-T20](${doneLink}) 완료.`]),
  ]);
  const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  const out = runPropose(fx.plain, ids.map(n => candidate(K(n), { writes: [`src/${n}.js`] })));
  assert.equal(out.exit, 0, JSON.stringify(out.result));
  const missing = values => ({ 'after-missing': ev({ values }) });
  assert.deepEqual(evidenceOf(out), {
    [`${planX}/P01-T01`]: missing(['id:P01-T20']),
    [`${planX}/P01-T02`]: missing(['id:T02']),
    [`${planX}/P01-T03`]: missing(['id:P01-T21']),
    [`${planX}/P01-T04`]: missing(['id:P01-T04']),
    [`${planX}/P01-T05`]: missing(['id:p01-t20']),
    [`${planX}/P01-T06`]: missing(['section:no-entry']),
    [`${planX}/P01-T07`]: missing(['metadata:Depends On']),
  });
  assert.deepEqual(out.result.streams.map(stream => stream.tasks.map(task => [task.key.taskId, task.after.map(k => k.taskId)])),
    [[['P01-T08', ['P01-T20']]], [['P01-T09', []]], [['P01-T10', ['P01-T20']]], [['P01-T11', ['P01-T20']]]]);
});

test('duplicate sections, a missing title and broken contract links hold with their own evidence', () => {
  const K = n => key(`P01-T${String(n).padStart(2, '0')}`);
  seed(fx.plain, [
    { folder: folderOf(K(1), 'twice'), key: K(1), text: taskDoc({ key: K(1) }) + '\n## Dependencies\n\n- 없음\n' },
    { folder: folderOf(K(2), 'untitled'), key: K(2), text: taskDoc({ key: K(2) }).replace('# Task:', '# 작업:') },
    { folder: folderOf(K(3), 'broken-link'), key: K(3), sources: ['[결정](../../../../decisions/%E0%A4%A.md#d01-첫-결정)'] },
    // 결함이 둘이면 링크 순서대로 첫 결함이 근거다.
    { folder: folderOf(K(4), 'missing-first'), key: K(4), sources: [decisionLink('d09-없는-결정'), '[결정](../../../../decisions/%E0%A4%A.md#d01-첫-결정)'] },
    { folder: folderOf(K(5), 'broken-first'), key: K(5), sources: ['[결정](../../../../decisions/%E0%A4%A.md#d01-첫-결정)', decisionLink('d09-없는-결정')] },
  ]);
  const out = runPropose(fx.plain, [1, 2, 3, 4, 5].map(n => candidate(K(n), { writes: [`src/${n}.js`] })));
  assert.deepEqual(evidenceOf(out), {
    [`${planX}/P01-T01`]: { 'after-missing': ev({ values: ['section:duplicate'] }) },
    [`${planX}/P01-T02`]: { 'contract-unreadable': ev({ values: ['title:# Task:'] }) },
    [`${planX}/P01-T03`]: { 'contract-unreadable': ev({ values: ['link:../../../../decisions/%E0%A4%A.md#d01-첫-결정'] }) },
    [`${planX}/P01-T04`]: { 'contract-unreadable': ev({ values: ['decision:demo.md#d09-없는-결정'] }) },
    [`${planX}/P01-T05`]: { 'contract-unreadable': ev({ values: ['link:../../../../decisions/%E0%A4%A.md#d01-첫-결정'] }) },
  });
});

test('after-held evidence lists every held predecessor regardless of request order', () => {
  const K = n => key(`P01-T${String(n).padStart(2, '0')}`);
  seed(fx.plain, [
    { folder: folderOf(K(30), 'x'), key: K(30) },
    { folder: folderOf(K(31), 'a'), key: K(31), after: [sibling('T30-x')] },
    { folder: folderOf(K(32), 'b'), key: K(32) },
    { folder: folderOf(K(33), 'c'), key: K(33), after: [sibling('T31-a'), sibling('T32-b')] },
  ]);
  // C가 먼저 오고, A는 전파 중에 보류된다. C의 근거에는 A와 B가 모두 있어야 한다.
  const out = runPropose(fx.plain, [
    candidate(K(33), { writes: ['src/c.js'] }),
    candidate(K(32), { writes: ['src/b.js'], contracts: null }),
    candidate(K(31), { writes: ['src/a.js'] }),
    candidate(K(30), { writes: null }),
  ]);
  assert.deepEqual(evidenceOf(out), {
    [`${planX}/P01-T33`]: { 'after-held': ev({ keys: ['P01-T31', 'P01-T32'] }) },
    [`${planX}/P01-T32`]: { 'contracts-unknown': ev() },
    [`${planX}/P01-T31`]: { 'after-held': ev({ keys: ['P01-T30'] }) },
    [`${planX}/P01-T30`]: { 'writes-unknown': ev() },
  });
});

test('a request rebuilt from the recorded proposal values gives the same proposal, held rows included', () => {
  seedBasic(fx.plain);
  const heldRequest = candidate(key('P01-T09'), { writes: null });
  const tasks = [...basicTasks(), heldRequest];
  const file = requestFile({ version: 1, batchId: 'ab'.repeat(16), base: 'main', generated: basicGenerated, tasks });
  const first = propose(['propose', fx.plain, file]);
  // 보류가 있는 요청도 같은 요청이면 같은 결과다.
  assert.deepEqual(propose(['propose', fx.plain, file]), first);
  assert.equal(first.result.status, 'proposed');
  assert.deepEqual(first.result.held.map(item => item.reasons), [['task-not-found', 'writes-unknown']]);
  // Parallel Proposal 절의 값으로 요청을 다시 만든다: 요청 순서, 묶음 행의 실효 쓰기에서 (생성)을 뺀 writes, 보류 행의 요청 값.
  const rows = new Map(first.result.streams.flatMap(stream => stream.tasks).map(task => [JSON.stringify(task.key), task]));
  const rebuilt = tasks.map(item => {
    const row = rows.get(JSON.stringify(item.key));
    if (!row) return { ...item };
    return { key: row.key, writes: row.writes.filter(text => !row.generated.includes(text)), reads: row.reads, contracts: row.contracts,
      integrationRequired: row.integrationRequired };
  });
  const again = propose(['propose', fx.plain, requestFile({ version: 1, batchId: 'ab'.repeat(16), base: 'main', generated: basicGenerated, tasks: rebuilt })]);
  assert.equal(again.result.proposalHash, first.result.proposalHash);
  assert.deepEqual(again.result.streams, first.result.streams);
});

// ---------------------------------------------------------------------------------------------------------------------
// 계약 지문: 실행 상태·보고는 빼고, 계약·적용 결정 절·공통 검증 행·선행·Revision은 넣는다

test('contract hash ignores execution state and tracks contract, decision sections and common validation', () => {
  const spec = { folder: folders.A, key: A, sources: [decisionLink('d01-첫-결정')], validation: [cvRow('CV1')] };
  seed(fx.plain, [spec]);
  const hashNow = () => {
    const out = runPropose(fx.plain, [candidate(A)]);
    assert.equal(out.result.reason, 'single-stream', JSON.stringify(out.result));
    return hashOfTask(out);
  };
  const base = hashNow();
  const memory = path.join(fx.plain, '.memory');
  const same = (label, change) => { change(); assert.equal(hashNow(), base, label); seed(fx.plain, [spec]); };
  const differs = (label, change) => { change(); assert.notEqual(hashNow(), base, label); seed(fx.plain, [spec]); };

  same('execution state', () => writeTask(fx.plain, { ...spec, checked: true, workflowStatus: 'running', progress: '- Next Step: 리뷰', changeLog: '- Revision 1 실행' }));
  same('CRLF and BOM', () => writeTask(fx.plain, { ...spec, text: '﻿' + taskDoc(spec).replaceAll('\n', '\r\n') }));
  same('unlinked decision section', () => put(path.join(memory, 'decisions', 'demo.md'), decisionsText(undefined, '- Chosen: 바뀜.')));
  same('unreferenced common validation', () => put(path.join(memory, 'phases', planX, phaseId, 'phase.md'), phaseText(undefined, '`npm test`')));
  differs('goal', () => writeTask(fx.plain, { ...spec, goal: '다른 결과를 만든다.' }));
  differs('revision', () => writeTask(fx.plain, { ...spec, revision: 2 }));
  differs('linked decision subsection', () => put(path.join(memory, 'decisions', 'demo.md'), decisionsText('- 세부 내용이 바뀜.')));
  differs('referenced common validation', () => put(path.join(memory, 'phases', planX, phaseId, 'phase.md'), phaseText('`node --test tests`')));
  differs('predecessor', () => {
    writeTask(fx.plain, { folder: folders.B, key: B, status: 'done' });
    writeTask(fx.plain, { ...spec, after: [sibling('T02-beta')] });
  });
});

test('named decision links require one real numbered section in the named file', () => {
  const project = fx.plain;
  const id = '2026-01-01-alpha', other = '2026-01-02-beta';
  const decision = name => path.join(project, '.memory', 'decisions', name + '.md');
  const ref = (name, num, target = 'd01-첫-결정', doc = name) =>
    `[${name} ${num}](../../../../decisions/${doc}.md${target === null ? '' : '#' + target})`;
  const record = name => decisionsText().replace('# Decisions', '# Decisions\n\n- Decision ID: ' + name);
  const spec = { folder: folders.A, key: A };
  seed(project, [spec]);
  const proposeLink = source => {
    writeTask(project, { ...spec, sources: [source] });
    return runPropose(project, [candidate(A)]);
  };
  const held = (source, reason, line = 9) => {
    const out = proposeLink(source);
    assert.deepEqual(heldOf(out), { [planX + '/P01-T01']: ['contract-unreadable'] }, source);
    const values = evidenceOf(out)[planX + '/P01-T01']['contract-unreadable'].values;
    if (reason) assert.deepEqual(values, ['decision:line-' + line + ':' + reason], source);
    else assert.match(values[0], /^decision:/);
  };
  put(decision(id), record(id));
  put(decision(other), record(other));
  const valid = ref(id, 'D01');
  const doc = '../../../../decisions/' + id + '.md';
  const whole = '[' + id + '](' + doc + ')';
  const short = '[D01](' + doc + '#d01-첫-결정)';
  for (const tail of ['의 D01', '(D01)', ': D01', '：D01']) held(whole + tail, 'anchor');
  for (const tail of ['~03을 따른다', '·02의 규칙', '~03.', ',02', ', D01~03을']) held(valid + tail, 'multiple');
  for (const tail of ['~03의 선택', '–03', '-03', '/02']) held(ref(id, 'D01' + tail), 'multiple');
  held('[D01](D:/repo/.memory/decisions/' + id + '.md#d01-첫-결정)', 'path');
  held('[D01](' + pathToFileURL(decision(id)).href + '#d01-첫-결정)', 'path');
  held(valid + '~03번', 'multiple');
  held(ref(id, 'D01·02번'), 'multiple');
  held('[D01](/.memory/decisions/' + id + '.md#d01-첫-결정)', 'path');
  held('[필수](' + short + ')', 'target');
  held('D01 ' + whole, 'anchor');
  held('**' + whole + '**의 **D01**', 'anchor');
  held('[필수](근거 ' + valid + ')', 'target');
  held('[필수](근거 ' + short + ')', 'target');
  held(short.replace('](', '](\n'), 'target');
  for (const text of [valid + ' — 100개 이하', short + ' — 30일 보관', valid + ' · 2026.12.30 사용자 요청',
    valid + '·92행', valid + ',38파일', valid + '·24바이트', valid + '·10사례', valid + '· 30번 실행',
    '[D01](D:/other/docs/decisions/demo.md#d01-선택)', '[자료](file:///D:/other/.memory/decisions/old.md)',
    short + '·100개', valid + ',373개', valid + '~30.5초', valid + '·2026.12.30', valid + '·30일', valid + '~31%',
    '[D01](https://example.invalid/.memory/decisions/demo.md#d01-제목)', '[D01](../../../docs/decisions/demo.md#d01-제목)',
    ref(id, 'D01 – D01의 보장'), valid + '~01', valid + ', 2026년 12월', valid + ', D01의 보장', valid + ' (D17 대체)', ref(id, 'D01 — 30초 제한'),
    '[일반\n문서](../../../docs/decisions/item.md)']) {
    assert.deepEqual(heldOf(proposeLink(text)), {}, text);
  }
  held(whole + ' D01', 'anchor');
  held(valid + '·D02', 'multiple');
  held(valid + '과 D02', 'multiple');
  held(ref(id, 'D01~03'), 'multiple');
  held(ref(id, 'D01·02'), 'multiple');
  held('[`' + id + ' D01`](' + doc + ')', 'anchor');
  held('[D01](../../../decisions/' + id + '.md#d01-첫-결정)', 'path');
  held('[D02](./' + doc + '#d01-첫-결정)', 'path');
  held(valid.replace(' D01]', '\nD01]'), 'target', 10);
  held('[열림](잘못 ' + valid, 'target');
  held(valid.replace('결정)', '결정 꼬리)'), 'target');
  held(id + ' D01', 'target');
  assert.deepEqual(heldOf(proposeLink('D01은 예시다.')), {});
  assert.deepEqual(heldOf(proposeLink(valid.replace('D01]', '`D01`]'))), {});
  held(ref(id, 'D01', null), 'anchor');
  held(ref(id, 'D01·D02'));
  held(ref(id, 'D02'));
  held(ref(id, 'D01', 'd01-다른-제목'));
  held(ref(id, 'D01', 'd01-첫-결정', other));
  held(ref('2026-01-03-missing', 'D01'));
  put(decision(id), record(other));
  held(ref(id, 'D01'));
  put(decision(id), record(id).replace('## D01.', '### D01.'));
  held(ref(id, 'D01'));
  put(decision(id), record(id) + '\n## D01. 중복\n');
  held(ref(id, 'D01'));
  put(decision(id), record(id));
  const links = ref(id, 'D01', encodeURIComponent('d01-첫-결정')) + ' · ' + ref(other, 'D01');
  const hash = () => {
    const out = proposeLink(links);
    assert.deepEqual(heldOf(out), {}, JSON.stringify(out.result));
    return hashOfTask(out);
  };
  const initial = hash();
  put(decision(id), record(id).replace('둘.', '무관.'));
  assert.equal(hash(), initial);
  put(decision(other), record(other).replace('하나.', '바꿈.'));
  assert.notEqual(hash(), initial);
  put(decision(other), record(other));
  put(decision(id), record(id).replace('하나.', '바꿈.'));
  assert.notEqual(hash(), initial);
  assert.deepEqual(heldOf(proposeLink('[참고](../../../../decisions/not-written.md)')), {});
  // 같은 문서의 무관한 절이나 예시 표기는 계약이 아니다.
  put(decision(id), record(id) + '\n- Decision ID: 항목 안에서 인용한 문자열\n');
  assert.equal(hash(), initial);
  put(decision(id), record(id));
  held('[D01](../../../../decisions/%2e%2e/wiki/example.md#d01-제목)');
  const outside = path.join(project, '.memory', 'outside.md');
  put(outside, record(id));
  const file = decision(id);
  fs.unlinkSync(file);
  fs.linkSync(outside, file);
  try { held(ref(id, 'D01')); }
  finally { fs.unlinkSync(file); }
  put(file, record(id));
  const withoutSource = taskDoc(spec).replace('## Decision Summary\n', '## Decision Summary\n\n' +
    '<!-- ' + ref(id, 'D01', null) + ' -->\n~~~\n' + ref(id, 'D01', null) + '\n~~~\n');
  writeTask(project, { ...spec, text: withoutSource });
  assert.deepEqual(heldOf(runPropose(project, [candidate(A)])), {});
});

test('a linked decision anchor or common validation row that cannot be found holds the task', () => {
  seed(fx.plain, [
    { folder: folders.A, key: A, sources: [decisionLink('d09-없는-결정')] },
    { folder: folders.B, key: B, validation: [cvRow('CV9')] },
    { folder: folders.C, key: C, summary: [`- ${decisionLink('d02-두-번째-결정')}`] },
  ]);
  const out = runPropose(fx.plain, [candidate(A), candidate(B), candidate(C)]);
  assert.deepEqual(heldOf(out), { [`${planX}/P01-T01`]: ['contract-unreadable'], [`${planX}/P01-T02`]: ['contract-unreadable'] });
  assert.deepEqual(evidenceOf(out), {
    [`${planX}/P01-T01`]: { 'contract-unreadable': ev({ values: ['decision:demo.md#d09-없는-결정'] }) },
    [`${planX}/P01-T02`]: { 'contract-unreadable': ev({ values: ['cv:CV9'] }) },
  });
  assert.deepEqual(out.result.streams.map(idsOf), [[`${planX}/P01-T03`]]);
});

// ---------------------------------------------------------------------------------------------------------------------
// 요청 형식과 공간 역할

test('request format, usage, base and git checks stop without analysing', () => {
  seedBasic(fx.plain);
  const good = { version: 1, batchId: 'ab'.repeat(16), base: 'main', generated: [], tasks: [candidate(A)] };
  const many = prefix => Array.from({ length: 256 }, (_, n) => `${prefix}/${n}.md`);
  const fanOut = Array.from({ length: 4 }, (_, n) => ({ inputs: ['refs/'], outputs: many(`o${n}`).slice(0, 255) }));
  const invalidRequests = [
    '{"version":1,"version":1}',
    '﻿' + JSON.stringify(good),
    { ...good, version: 2 },
    { ...good, batchId: 'AB'.repeat(16) },
    { ...good, base: 'refs/heads/main' },
    { ...good, tasks: [] },
    { ...good, extra: true },
    { ...good, generated: [{ inputs: ['../x'], outputs: ['skills/'] }] },
    { ...good, generated: [{ inputs: [], outputs: ['skills/'] }] },
    { ...good, tasks: [{ ...candidate(A), key: { planId: planX, taskId: 'P01-T01' } }] },
    { ...good, tasks: [{ ...candidate(A), writes: 'src/' }] },
    { ...good, tasks: [{ ...candidate(A), integrationRequired: 'yes' }] },
    // 요청 전체 상한: tasks의 경로·이름 4096개, generated의 경로 1024개를 넘으면 요청 형식 위반이다.
    { ...good, tasks: Array.from({ length: 6 }, () => candidate(A, { writes: many('w'), reads: many('r'), contracts: many('c') })) },
    { ...good, generated: Array.from({ length: 5 }, () => ({ inputs: many('g'), outputs: ['skills/'] })) },
    // 생성 규칙을 더한 실효 쓰기도 요청 전체로 8192개까지다(9 × 1021).
    { ...good, generated: fanOut, tasks: Array.from({ length: 9 }, () => candidate(A, { writes: ['refs/x.md'] })) },
  ];
  // 승인표에서 다른 브랜치로 읽힐 숨은 문자가 든 기준 브랜치 이름이다. 그 이름의 브랜치가 있어도 받지 않는다.
  const shownAs = ch => `ma${ch}in`, hidden = ['\u202e', '\u2066', '\u200b', '\ufeff', '\u00ad', '\u0085', '\u2028', '\u2029'].map(shownAs);
  for (const name of [...hidden, shownAs('\u200d'), shownAs('\u200c')]) fx.git(fx.plain, 'branch', name);
  for (const value of [...invalidRequests, ...hidden.map(name => ({ ...good, base: name }))]) {
    const out = propose(['propose', fx.plain, requestFile(value)]);
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'invalid', 'request'], JSON.stringify(value));
    assert.deepEqual(out.result.streams, []);
  }
  for (const ch of ['\u200d', '\u200c']) assert.equal(runPropose(fx.plain, [candidate(A)], { base: shownAs(ch) }).result.base.ref, `refs/heads/${shownAs(ch)}`);
  // 상한과 같은 크기는 받아들인다(같은 키는 보류될 뿐 분석한다).
  const atLimit = propose(['propose', fx.plain, requestFile({ ...good,
    generated: Array.from({ length: 3 }, () => ({ inputs: many('g'), outputs: ['skills/'] })).concat([{ inputs: many('h').slice(0, 252), outputs: ['out/'] }]),
    tasks: Array.from({ length: 16 }, () => candidate(A, { writes: many('w') })) })]);
  assert.equal(atLimit.exit, 0, JSON.stringify(atLimit.result));
  assert.equal(atLimit.result.held.length, 16);
  const fanLimit = propose(['propose', fx.plain, requestFile({ ...good, generated: fanOut,
    tasks: Array.from({ length: 8 }, () => candidate(A, { writes: ['refs/x.md'] })) })]);
  assert.equal(fanLimit.exit, 0, JSON.stringify(fanLimit.result));
  const missing = propose(['propose', fx.plain, path.join(fx.requests, 'missing.json')]);
  assert.deepEqual([missing.exit, missing.result.status, missing.result.reason], [2, 'error', 'unreadable-request']);
  assert.deepEqual(propose(['propose', fx.plain]).exit, 2);
  assert.equal(propose(['propose', 'relative', requestFile(good)]).result.reason, 'usage');

  const noBase = runPropose(fx.plain, [candidate(A)], { base: 'no-such-branch' });
  assert.deepEqual([noBase.exit, noBase.result.status, noBase.result.reason], [1, 'blocked', 'base-unavailable']);
  const sub = path.join(fx.plain, 'sub');
  fs.mkdirSync(sub, { recursive: true });
  const nested = runPropose(sub, [candidate(A)]);
  assert.deepEqual([nested.exit, nested.result.reason], [1, 'not-git-worktree']);
  fs.rmSync(sub, { recursive: true });
  const loose = path.join(fx.base, 'loose');
  fs.mkdirSync(loose, { recursive: true });
  assert.equal(runPropose(loose, [candidate(A)]).result.reason, 'not-git-worktree');
});

test('worker spaces do not propose or check impact; the root does', () => {
  seedBasic(fx.worker);
  const before = state(fx.worker);
  const out = runPropose(fx.worker, basicTasks());
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'blocked', 'not-root']);
  const checked = runImpact(fx.worker, [{ key: null, writes: ['x.js'], reads: [], contracts: [] }]);
  assert.deepEqual([checked.exit, checked.result.status, checked.result.reason], [1, 'blocked', 'not-root']);
  assert.deepEqual(state(fx.worker), before);
});

test('root proposal holds assigned keys, waits on assigned scopes and rejects a reused batch id', () => {
  const R1 = key('P01-T01'), R2 = key('P01-T02'), R3 = key('P01-T03');
  seed(fx.root, [
    { folder: folderOf(R1, 'r1'), key: R1 }, { folder: folderOf(R2, 'r2'), key: R2 }, { folder: folderOf(R3, 'r3'), key: R3 },
    { folder: folderOf(fx.assignedKey, 'assigned'), key: fx.assignedKey, status: 'in_progress' },
  ]);
  const before = state(fx.root);
  const tasks = [
    candidate(R1, { writes: ['src/shared/util.js'] }),
    candidate(R2, { writes: ['web/a.js'] }),
    candidate(R3, { writes: ['tools/b.js'] }),
    candidate(fx.assignedKey, { writes: ['other/'] }),
  ];
  const out = runPropose(fx.root, tasks);
  assert.equal(out.exit, 0, JSON.stringify(out.result));
  assert.deepEqual(heldOf(out), { [`${planX}/P01-T09`]: ['not-pending', 'already-assigned'] });
  assert.deepEqual(out.result.streams[0].conflicts, [{ code: 'assigned', with: fx.assignedKey, paths: ['src/shared/', 'src/shared/util.js'], contracts: [] }]);
  assert.deepEqual(out.result.streams.map(stream => stream.state), ['waiting', 'candidate', 'candidate']);
  assert.equal(out.result.streams[1].space.path, path.join(fx.base, 'repo.worktrees', 'ab'.repeat(16), out.result.streams[1].space.workspaceId));

  const reused = runPropose(fx.root, tasks, { batchId: fx.batchId });
  assert.deepEqual([reused.exit, reused.result.status, reused.result.reason], [1, 'invalid', 'request']);
  assert.deepEqual(state(fx.root), before);
});

test('malformed assignment declarations stop root analysis', () => {
  seed(fx.root, [{ folder: folders.A, key: A }]);
  const broken = structuredClone(fx.registry);
  broken.batches[0].spaces[1].tasks[0].writes = ['../outside'];
  put(path.join(fx.root, '.memory', 'worktrees', 'registry.json'), JSON.stringify(broken, null, 2) + '\n');
  const out = runPropose(fx.root, [candidate(A)]);
  assert.deepEqual([out.exit, out.result.status, out.result.reason], [1, 'blocked', 'assignment-unreadable']);
  const checked = runImpact(fx.root, [{ key: null, writes: ['x.js'], reads: [], contracts: [] }]);
  assert.deepEqual([checked.exit, checked.result.reason], [1, 'assignment-unreadable']);
});

// ---------------------------------------------------------------------------------------------------------------------
// 명시 분리 요청: 사용자가 고른 Task만, 묶음이 하나여도 제안한다. 키가 없는 자동 요청은 그대로다

const separate = { placement: 'separate' };
/** 문서에 적은 제안 지문의 대상이다. 명시 분리 요청이면 batchId 다음에 placement가 더 든다. */
const proposalHashOf = (result, fields = {}) => hash(JSON.stringify({ version: 1, base: result.base, batchId: result.batchId, ...fields,
  spaces: result.streams.filter(stream => stream.space).map(stream => ({ ...stream.space, tasks: stream.tasks })) }));

/** 공통 선행 둘, 그 뒤의 작업 넷, 마지막 하나로 이어진 일곱 Task다. 한 묶음으로 계산된다. */
function seedChain(project) {
  const keys = [1, 2, 3, 4, 5, 6, 7].map(n => key(`P01-T0${n}`));
  const after = n => n < 2 ? [] : n < 6 ? keys.slice(0, 2) : keys.slice(2, 6);
  seed(project, keys.map((k, n) => ({ folder: folderOf(k, 'chain'), key: k, after: after(n).map(other => sibling(`T${other.taskId.slice(-2)}-chain`)) })));
  return keys;
}

test('an explicit separate request proposes one space for a single task or a connected chain of seven and writes nothing', () => {
  const keys = seedChain(fx.plain);
  const before = state(fx.plain);
  const chain = keys.map(k => candidate(k, { writes: [`src/${k.taskId}.js`] }));
  for (const tasks of [chain, chain.slice(0, 1)]) {
    // 자동 요청은 묶음이 하나면 제안하지 않는다.
    const automatic = runPropose(fx.plain, tasks);
    assert.deepEqual([automatic.exit, automatic.result.status, automatic.result.reason, automatic.result.proposalHash], [0, 'none', 'single-stream', null]);
    assert.deepEqual(automatic.result.streams.map(stream => [stream.state, stream.space]), [['candidate', null]]);

    const out = runPropose(fx.plain, tasks, separate);
    assert.deepEqual([out.exit, out.result.status, out.result.reason], [0, 'proposed', null], JSON.stringify(out.result));
    // 분석은 자동 요청과 같고 예정 공간 하나와 제안 지문만 더해진다.
    const workspaceId = hash(['ab'.repeat(16), planX, phaseId, 'P01-T01'].join('\0')).slice(0, 32);
    assert.deepEqual(out.result, { ...automatic.result, status: 'proposed', reason: null, proposalHash: proposalHashOf(out.result, separate),
      streams: [{ ...automatic.result.streams[0], space: { workspaceId, role: 'worker', path: path.join(fx.base, 'plain.worktrees', 'ab'.repeat(16), workspaceId),
        branch: `prj/task/${'ab'.repeat(16)}/${workspaceId}`, disposable: false, autoRemove: false } }] });
    assert.deepEqual(out.result.streams[0].tasks.map(task => [task.order, task.key]), tasks.map((item, n) => [n + 1, item.key]));
    // 실행 파일로 불러도 같은 한 줄이고, 같은 요청은 같은 결과다.
    const file = requestFile({ version: 1, batchId: 'ab'.repeat(16), base: 'main', generated: [], tasks, ...separate });
    const cli = spawnSync(process.execPath, [helperSource, 'propose', fx.plain, file], { env: fx.env, encoding: 'utf8', windowsHide: true });
    assert.deepEqual([cli.status, cli.stdout], [0, JSON.stringify(out.result) + '\n'], cli.stderr);
    // 명시 분리 뒤에도 자동 요청의 결과는 그대로다.
    assert.deepEqual(runPropose(fx.plain, tasks), automatic);
  }
  assert.deepEqual(state(fx.plain), before);
  assert.equal(fs.existsSync(path.join(fx.base, 'plain.worktrees')), false);
});

test('independent streams keep one space each under an explicit request, with a hash of their own, and the automatic hash is unchanged', () => {
  seedBasic(fx.plain);
  // 겹쳐서 기다리는 D는 뺀다.
  const tasks = basicTasks().filter(item => item.key !== D);
  const automatic = runPropose(fx.plain, tasks, { generated: basicGenerated });
  const out = runPropose(fx.plain, tasks, { generated: basicGenerated, ...separate });
  assert.equal(automatic.result.status, 'proposed');
  assert.deepEqual(out.result.streams.map(idsOf), [[`${planX}/P01-T01`, `${planX}/P01-T03`], [`${planX}/P01-T02`], [`${planY}/P01-T01`]]);
  // 요청 방식은 제안 지문만 바꾼다. 묶음을 합치거나 공간을 바꾸지 않는다.
  assert.deepEqual(out.result, { ...automatic.result, proposalHash: out.result.proposalHash });
  assert.equal(automatic.result.proposalHash, proposalHashOf(automatic.result));
  assert.equal(out.result.proposalHash, proposalHashOf(out.result, separate));
  assert.notEqual(out.result.proposalHash, automatic.result.proposalHash);
});

test('an explicit request is not narrowed: anything held or waiting leaves no space and keeps its reason', () => {
  const E = key('P01-T05'), F = key('P01-T06');
  seed(fx.plain, [
    { folder: folders.A, key: A }, { folder: folders.B, key: B }, { folder: folders.C, key: C, after: [sibling('T04-delta')] },
    { folder: folders.D, key: D }, { folder: folders.Y, key: Y },
    { folder: folderOf(E, 'done'), key: E, status: 'done' }, { folder: folderOf(F, 'busy'), key: F, status: 'in_progress' },
  ]);
  const before = state(fx.plain);
  const a = candidate(A, { writes: ['src/a.js'] }), b = candidate(B, { writes: ['src/b.js'] }), y = candidate(Y, { writes: ['other/y.js'] });
  const c = candidate(C, { writes: ['src/c.js'] }), d = candidate(D, { writes: ['src/a.js'] });
  /** 자동 요청은 독립 묶음 둘을 제안한다. 명시 분리 요청은 같은 근거를 주고 아무 공간도 만들지 않는다. */
  const refused = extra => {
    const automatic = runPropose(fx.plain, [a, b, ...extra]);
    assert.equal(automatic.result.status, 'proposed', JSON.stringify(automatic.result));
    const out = runPropose(fx.plain, [a, b, ...extra], separate);
    assert.deepEqual(out, { exit: 0, result: { ...automatic.result, status: 'none', reason: 'incomplete-selection', proposalHash: null,
      streams: automatic.result.streams.map(stream => ({ ...stream, space: null })) } });
    return out.result;
  };
  const heldAs = (reason, extra) => {
    const { held, streams } = refused(extra);
    assert.deepEqual([held.map(item => item.reasons), streams.map(stream => stream.state)], [extra.map(() => [reason]), ['candidate', 'candidate']]);
  };
  heldAs('after-pending', [c]);
  heldAs('not-pending', [candidate(E)]);
  heldAs('not-pending', [candidate(F)]);
  heldAs('task-not-found', [candidate(key('P01-T99'))]);
  heldAs('writes-unknown', [{ ...y, writes: null }]);
  heldAs('contracts-unknown', [{ ...y, contracts: null }]);
  heldAs('integration-unknown', [{ ...y, integrationRequired: null }]);
  heldAs('invalid-path', [{ ...y, writes: ['../outside'] }]);
  heldAs('duplicate', [y, y]);
  const waiting = refused([d]);
  assert.deepEqual(waiting.streams.map(stream => stream.state), ['candidate', 'candidate', 'waiting']);
  assert.deepEqual(waiting.streams[2].conflicts, [{ code: 'writes', with: 0, paths: ['src/a.js'], contracts: [] }]);
  // 묶음이 하나여도 같다. 남는 후보가 없으면 자동 요청과 같은 사유다.
  const partial = runPropose(fx.plain, [a, c], separate);
  assert.deepEqual([partial.result.status, partial.result.reason, partial.result.streams[0].space], ['none', 'incomplete-selection', null]);
  assert.deepEqual(evidenceOf(partial), { [`${planX}/P01-T03`]: { 'after-pending': ev({ keys: ['P01-T04'] }) } });
  const alone = runPropose(fx.plain, [c], separate);
  assert.deepEqual([alone.exit, alone.result.status, alone.result.reason, alone.result.proposalHash], [0, 'none', 'no-candidates', null]);
  // 사용자가 선행을 범위에 넣어 다시 요청하면 한 묶음으로 제안한다.
  const widened = runPropose(fx.plain, [c, d], { ...separate, batchId: 'cd'.repeat(16) });
  assert.deepEqual([widened.result.status, widened.result.streams.map(idsOf)], ['proposed', [[`${planX}/P01-T04`, `${planX}/P01-T03`]]]);
  assert.deepEqual(state(fx.plain), before);
});

test('an explicit request at the root reports where an assigned task already is, waits on assigned scopes and is refused in a worker', () => {
  const R1 = key('P01-T01'), R2 = key('P01-T02');
  seed(fx.root, [{ folder: folderOf(R1, 'r1'), key: R1 }, { folder: folderOf(R2, 'r2'), key: R2 },
    { folder: folderOf(fx.assignedKey, 'assigned'), key: fx.assignedKey }]);
  seedBasic(fx.worker);
  const before = [state(fx.root), state(fx.worker)];
  const assigned = candidate(fx.assignedKey, { writes: ['other/'] }), free = candidate(R2, { writes: ['web/a.js'] });
  const run = tasks => runPropose(fx.root, tasks, separate);
  const taken = run([assigned]);
  assert.deepEqual([taken.exit, taken.result.status, taken.result.reason, taken.result.proposalHash], [0, 'none', 'no-candidates', null]);
  assert.deepEqual(evidenceOf(taken), { [`${planX}/P01-T09`]: { 'already-assigned': ev({ values: [fx.workerId] }) } });
  assert.deepEqual([run([assigned, free]).result.status, run([assigned, free]).result.reason], ['none', 'incomplete-selection']);
  const overlapping = run([candidate(R1, { writes: ['src/shared/util.js'] })]);
  assert.deepEqual([overlapping.result.status, overlapping.result.reason], ['none', 'no-candidates']);
  assert.deepEqual(overlapping.result.streams[0].conflicts,
    [{ code: 'assigned', with: fx.assignedKey, paths: ['src/shared/', 'src/shared/util.js'], contracts: [] }]);
  const alone = run([free]);
  assert.equal(alone.result.status, 'proposed', JSON.stringify(alone.result));
  assert.equal(alone.result.streams[0].space.path, path.join(fx.base, 'repo.worktrees', 'ab'.repeat(16), alone.result.streams[0].space.workspaceId));
  const inWorker = runPropose(fx.worker, [candidate(A)], separate);
  assert.deepEqual([inWorker.exit, inWorker.result.status, inWorker.result.reason], [1, 'blocked', 'not-root']);
  assert.deepEqual([state(fx.root), state(fx.worker)], before);
});

test('placement is one optional value of a proposal request; any other value, place or duplicate is an invalid request', () => {
  seedBasic(fx.plain);
  const good = { version: 1, batchId: 'ab'.repeat(16), base: 'main', generated: [], tasks: [candidate(A)] };
  assert.equal(runPropose(fx.plain, [candidate(A)], separate).result.status, 'proposed');
  const { generated, ...lacking } = good;
  const text = JSON.stringify({ ...good, ...separate });
  const invalidRequests = [
    ...[null, '', 'auto', 'Separate', 'separate ', true, 1, [], ['separate'], {}].map(placement => ({ ...good, placement })),
    text.replace('"placement":"separate"', '"placement":"separate","placement":"separate"'),
    { ...good, Placement: 'separate' },
    { ...good, ...separate, extra: true },
    // 선택 키가 빠진 필수 키를 대신하지 않는다.
    { ...lacking, ...separate },
    { ...good, tasks: [{ ...candidate(A), ...separate }] },
    { ...good, generated: [{ inputs: ['refs/'], outputs: ['skills/'], ...separate }] },
  ];
  for (const value of invalidRequests) {
    const out = propose(['propose', fx.plain, requestFile(value)]);
    assert.deepEqual([out.exit, out.result.status, out.result.reason, out.result.streams], [1, 'invalid', 'request', []], JSON.stringify(value));
  }
  // 영향 확인에는 이 선택이 없다.
  const checked = impact(['impact', fx.plain, requestFile({ version: 1, generated: [], tasks: [{ key: A, writes: [], reads: [], contracts: [] }], ...separate })]);
  assert.deepEqual([checked.exit, checked.result.status, checked.result.reason], [1, 'invalid', 'request']);
});

// ---------------------------------------------------------------------------------------------------------------------
// AC3: 새 요청의 영향은 관련된 배정 Task만 알리고 아무것도 바꾸지 않는다

test('impact lists only related assigned tasks with reasons and writes nothing', () => {
  const before = state(fx.root);
  const relatedTo = tasks => runImpact(fx.root, tasks);
  const unrelated = relatedTo([{ key: null, writes: ['web/new.js'], reads: ['README.md'], contracts: ['api:users'] }]);
  assert.deepEqual(unrelated, { exit: 0, result: { status: 'checked', reason: null, assigned: 1, related: [] } });

  const overlap = relatedTo([
    { key: fx.assignedKey, writes: ['SRC/Shared/x.js', 'docs/api.md'], reads: ['src/'], contracts: ['API:ORDERS'] },
  ]);
  assert.deepEqual(overlap.result.related, [{ key: fx.assignedKey, workspaceId: fx.workerId, reasons: [
    { code: 'same-task', paths: [], contracts: [] },
    { code: 'writes', paths: ['src/shared/', 'SRC/Shared/x.js'], contracts: [] },
    { code: 'contracts', paths: [], contracts: ['API:ORDERS', 'api:orders'] },
    { code: 'reads-changed', paths: ['docs/api.md'], contracts: [] },
    { code: 'depends-on', paths: ['src/', 'src/shared/'], contracts: [] },
  ] }]);

  const unknown = relatedTo([{ key: null, writes: null, reads: [], contracts: [] }]);
  assert.deepEqual(unknown.result.related.map(item => item.reasons.map(reason => reason.code)), [['unknown-scope']]);
  assert.deepEqual(state(fx.root), before);
});

test('impact in an unmanaged project has no assignments to compare', () => {
  seedBasic(fx.plain);
  const before = state(fx.plain);
  const out = runImpact(fx.plain, [{ key: A, writes: ['refs/a.md'], reads: [], contracts: [] }]);
  assert.deepEqual(out, { exit: 0, result: { status: 'not-managed', reason: null, assigned: 0, related: [] } });
  const bad = runImpact(fx.plain, [{ key: A, writes: ['../x'], reads: [], contracts: [] }]);
  assert.deepEqual([bad.exit, bad.result.status, bad.result.reason], [1, 'invalid', 'request']);
  assert.deepEqual(state(fx.plain), before);
});
