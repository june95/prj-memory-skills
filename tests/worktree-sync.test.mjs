import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';

// 루트의 결과 수집(worktrees.md의 Collection) 회귀. 모든 자료는 OS 임시 폴더의 격리 저장소에서만 만든다.
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const references = path.join(repository, '.agents/skills/memory-execute/references');
const helperSource = path.join(references, 'worktrees.mjs');
const recordChecker = path.join(references, 'check-task-record.mjs');
const helperUrl = pathToFileURL(helperSource).href;
const { assign, collect, integrate, propose, provision, readiness, result, resultStatus, status, write } = await import(helperUrl);

const id = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const integrationIdOf = batchId => hash(Buffer.from(`${batchId}\0integration`, 'utf8')).slice(0, 32);
const pad = value => String(value).padStart(2, '0');
const today = () => { const now = new Date(); return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`; };

const planX = '2026-01-01-demo';
const phaseId = 'P01-core';
const key = taskId => ({ planId: planX, phaseId, taskId });
// 서로 독립이라 각각 다른 공간에 배정된다.
const T = {
  A: { key: key('P01-T01'), slug: 'alpha', writes: ['src/a.js'] },
  B: { key: key('P01-T02'), slug: 'beta', writes: ['src/b.js'] },
  C: { key: key('P01-T03'), slug: 'gamma', writes: ['src/c.js'] },
  D: { key: key('P01-T04'), slug: 'delta', writes: ['src/d.js'] },
};
const names = Object.keys(T);
const taskFolder = name => `T${T[name].key.taskId.slice(-2)}-${T[name].slug}`;
const folderOf = name => `phases/${planX}/${phaseId}/${taskFolder(name)}`;
const taskDir = (space, name) => path.join(space, '.memory', ...folderOf(name).split('/'));
const keyArgs = name => Object.values(T[name].key);
const declare = name => ({ key: T[name].key, writes: T[name].writes, reads: [], contracts: [], integrationRequired: true });
const sameKey = (a, b) => a.planId === b.planId && a.phaseId === b.phaseId && a.taskId === b.taskId;

/** 바꿀 글이 꼭 있어야 한다. 템플릿이 바뀌면 fixture가 조용히 어긋나지 않게 한다. */
function swap(text, from, to) {
  assert(typeof from === 'string' ? text.includes(from) : text.search(from) >= 0, 'fixture text not found: ' + from);
  return text.replace(from, to);
}

const templateBlock = (() => {
  const templates = fs.readFileSync(path.join(references, 'templates.md'), 'utf8');
  const block = templates.match(/^## Task\n[\s\S]*?^```markdown\n([\s\S]*?)^```$/m)?.[1];
  assert(block, 'Task template block');
  return block;
})();
const judgment = '판정: 2026-12-10T10:00:01+09:00 · 규약: references/review.md#review-applicability · sha256: 0123456789ab' +
  ' · 통제·경로: 해당 없음(문서 변경) · 전담: 불필요 · 계획: 같음';

/**
 * 템플릿 형식의 Task 기록이다. 계약 절은 상태와 관계없이 같다. done이면 모든 단계를 마친 기록이고,
 * commit이 있으면 그 커밋으로 committed, null이면 커밋 없는 완료(skipped)다. 루트의 등록 사본은 status pending으로 만든다.
 */
function taskDoc(name, { commit = null, status = 'done', goal = '결과를 만든다.' } = {}) {
  const k = T[name].key;
  const done = status === 'done';
  let text = templateBlock;
  text = swap(text, '# Task: T01 {작업명}', `# Task: ${k.taskId} demo`);
  text = swap(text, '- Plan ID: YYYY-MM-DD-feature', `- Plan ID: ${k.planId}`);
  text = swap(text, '- Phase ID: P01-phase', `- Phase ID: ${k.phaseId}`);
  text = swap(text, '- Task ID: P01-T01', `- Task ID: ${k.taskId}`);
  text = swap(text, '## Status: pending', `## Status: ${status}`);
  text = swap(text, /^## Goal\n\n.*$/m, `## Goal\n\n${goal}`);
  text = swap(text, /^## Dependencies\n\n.*$/m, '## Dependencies\n\n- []');
  const state = value => done ? value : 'pending';
  const rows = [
    '| reference | 해당 없음 | 조사 근거가 이미 있음 | skipped | 없음 |',
    `| design-guide-update | 필수 | 정본 계약 반영 | ${state('passed')} | ${done ? '[설계 반영](./design-guide-update.md)' : '없음'} |`,
    `| implementation | 필수 | 구현 | ${state('passed')} | ${done ? '[구현](./implementation.md)' : '없음'} |`,
    `| review | 필수 | 판정 기준이 바뀐다. ${done ? judgment : ''} | ${state('passed')} | ${done ? '[리뷰](./review.md)' : '없음'} |`,
    `| review-action | 필요 시 | actionable finding 발생 | ${state('skipped')} | ${done ? 'finding 없음' : '없음'} |`,
    `| test | 필수 | 완료 조건 검증 | ${state('passed')} | ${done ? '[테스트](./test.md)' : '없음'} |`,
    `| guide-update | 필요 시 | 공유 안내 영향 | ${state('skipped')} | ${done ? '영향 없음' : '없음'} |`,
    '| refactor | 해당 없음 | 정리 요청 없음 | skipped | 없음 |',
    `| commit-check | 필수 | Git 변경 | ${state('passed')} | ${done ? '[Completion Check](#completion-check). ready' : '없음'} |`,
    commit ? '| commit | 필요 시 | auto 정책과 실제 변경 | passed | [커밋](./commit.md) |'
      : `| commit | 필요 시 | 바꿀 파일이 없어 커밋하지 않았다. | ${state('skipped')} | 없음 |`,
  ];
  text = swap(text, /(\| Stage \| Applicability \| Reason \/ Trigger \| Status \| Evidence \|\n\|[^\n]*\n)(?:\|[^\n]*\n)+/,
    (match, head) => head + rows.join('\n') + '\n');
  text = swap(text, /^\| \{완료 조건\(예: AC1\)\} \|.*$/m, '| AC1 | 명령 | 저장소 root | 통과 |\n| AC2 | 명령 | 저장소 root | 통과 |');
  if (!done) return text;
  text = swap(text, /^- Validation Map:.*$/m, '- Validation Map:\n' +
    ['AC1', 'AC2'].map(id => '  - 검증: ' + id + ' · 결과: pass · 근거: [테스트](./test.md) · 예외: 없음').join('\n'));
  text = swap(text, /^- Review Snapshot Match:.*$/m, '- Review Snapshot Match: ' +
    (commit ? '대조 1개 · 불일치 없음 · 리뷰 밖 없음 · 예외 없음' : '해당 없음(커밋 없음)'));
  text = swap(text, '- Verdict: pending', '- Verdict: ready');
  text = swap(text, '- Staging: 아직 수행하지 않음', commit ? '- Staging: 명시 후보 1개' : '- Staging: 해당 없음(커밋 없음)');
  if (!commit) text = swap(text, /^- Working File Cleanup: .*$/m, '- Working File Cleanup: 지운 것 없음. 남긴 것 없음. 끊긴 링크 없음.');
  text = swap(text, /^- Commit Status: pending .*$/m, `- Commit Status: ${commit ? 'committed' : 'skipped'}`);
  text = swap(text, '- Commit Hash: 없음', `- Commit Hash: ${commit ?? '없음'}`);
  return swap(text, '- Resume Stage: {첫 적용 단계}', '- Resume Stage: 없음');
}

/** 기록 md와 증거다. 인용하지 않은 증거와 work/는 결과에 들어가지 않는다. */
const reportFiles = (commit, name) => ({
  'design-guide-update.md': `# 설계 반영\n\n${name} 결과를 확인했다.\n`,
  'implementation.md': '# 구현\n\n실행 결과를 확인했다. [요약](./evidence/summary.json)\n',
  'test.md': '# 테스트\n\n실행 결과는 `evidence/results.txt`에 있다. ![화면](./captures/shot.png)\n',
  'review.md': '# 리뷰\n\n## Review Inputs\n\n1단계 요청: 2026-12-10T10:00:05+09:00 · 보류: 없음\n최초 대상: Revision 1\n',
  ...(commit ? { 'commit.md': '# 커밋\n\n## Working File Cleanup\n\n- 지운 것: work/commit-intent.json\n' } : {}),
  'evidence/summary.json': `{"task":"${name}","passed":3}\n`,
  'evidence/results.txt': `pass 3 ${name}\n`,
  'evidence/uncited.txt': '인용하지 않은 파일\n',
  'captures/shot.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, name.charCodeAt(0)]),
  'work/note.txt': '재개 메모\n',
});

/** history 기록 하나다. 링크는 history 폴더에서 이 Task 기록을 가리킨다. */
function historyRecord(number, kind, name) {
  const lines = [`## [기록 ${number}] task-${kind}-${planX}-${T[name].key.taskId}`, '', '- Checked At: 2026-01-02T10:00:00+09:00',
    `- Task: [${T[name].key.taskId}](../${folderOf(name)}/task.md)`, `- Result: ${kind} 기록`, '- Evidence: 없음'];
  if (kind === 'blocked') lines.push('- Blocker / Next Action: 선행 확인을 기다린다.');
  lines.push(`- Status: ${kind === 'blocked' ? '차단' : '완료'}`);
  return lines.join('\n') + '\n';
}

const phaseDoc = () => ['# Phase: P01 core', '', `- Plan: [전체 Plan](../../../plans/${planX}.md)`, '- Status: pending', '', '## Tasks', '',
  '| Task | Status | Depends On | Summary | Blueprint |', '| :--- | :--- | :--- | :--- | :--- |',
  ...names.map(name => `| T${T[name].key.taskId.slice(-2)} | pending | 없음 | ${T[name].slug} | [${T[name].key.taskId}](./${taskFolder(name)}/task.md) |`),
  '', '## Progress', '', `- done: 0/${names.length}`, '- active: 없음', ''].join('\n');
const planDoc = () => ['# Plan: demo', '', `- Plan ID: ${planX}`, '- Date: 2026-01-01', '- Status: pending', '', '## Goal', '', '데모를 만든다.', '',
  '## Phases', '', '| Phase | Status | Summary | Blueprint |', '| :--- | :--- | :--- | :--- |',
  `| P01 | pending | 핵심 (0/${names.length}) | [P01](../phases/${planX}/${phaseId}/phase.md) |`, '',
  '## Dependencies and Sequencing', '', `| P01 | [P01-T01](../phases/${planX}/${phaseId}/${taskFolder('A')}/task.md) 먼저 | 없음 |`, '',
  '## Next Step', '', 'P01을 진행한다.', ''].join('\n');

let fx;

function isolatedEnv(globalConfig) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name];
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
}

function makeGit(env) {
  return (cwd, ...args) => {
    const out = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'init.defaultBranch=main', ...args],
      { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.ifError(out.error);
    assert.equal(out.status, 0, args.join(' ') + ': ' + out.stderr);
    return out.stdout;
  };
}

const runnerSource = [
  "import fs from 'node:fs';",
  'const [helperUrl, configFile] = process.argv.slice(2);',
  "const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));",
  'const { collect } = await import(helperUrl);',
  'const hit = (name, detail) => name === config.kill.step && (config.kill.path === undefined || detail?.path === config.kill.path) &&',
  "  (config.kill.prefix === undefined || String(detail?.path ?? '').startsWith(config.kill.prefix));",
  "const out = collect(config.args, { onStep(name, detail) { if (hit(name, detail)) process.kill(process.pid, 'SIGKILL'); } });",
  'process.stdout.write(JSON.stringify(out));',
].join('\n');

before(() => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const base = fs.realpathSync.native(ownedTemp(path.join(parent, 'grill-worktree-sync-')));
  const globalConfig = path.join(base, 'global.gitconfig');
  put(globalConfig, '');
  const env = isolatedEnv(globalConfig);
  // 같은 프로세스에서 부르는 도우미도 사용자 Git 설정을 읽지 않게 한다(이 테스트 프로세스 전용).
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig });
  const runner = path.join(base, 'runner.mjs');
  put(runner, runnerSource);
  fx = { base, env, git: makeGit(env), requests: path.join(base, 'requests'), runner, counter: 0 };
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

/** 제어 폴더가 없는 새 저장소다. 루트 기록은 등록 때의 pending 사본, Phase·Plan 표와 등록 history를 둔다. */
function newProject() {
  const dir = path.join(fx.base, `repo${++fx.counter}`);
  fs.mkdirSync(dir);
  fx.git(dir, 'init', '-q');
  put(path.join(dir, '.gitignore'), '/.memory/\n');
  put(path.join(dir, 'README.md'), 'fixture\n');
  fx.git(dir, 'add', '.gitignore', 'README.md');
  fx.git(dir, 'commit', '-q', '-m', 'init');
  const memory = path.join(dir, '.memory');
  put(path.join(memory, 'current.md'), '# Current Context\n\n## Active Task\n\n없음\n');
  put(path.join(memory, 'plans', `${planX}.md`), planDoc());
  put(path.join(memory, 'phases', planX, phaseId, 'phase.md'), phaseDoc());
  for (const name of names) put(path.join(taskDir(dir, name), 'task.md'), taskDoc(name, { status: 'pending' }));
  put(path.join(memory, 'history', '2026-01-01.md'),
    '# 2026-01-01\n\n' + names.map((name, index) => historyRecord(index + 1, 'registered', name)).join('\n'));
  return dir;
}

/**
 * 제안 → 승인한 배정 → 준비까지 한다. root면 첫 공간을 루트가 맡는다. prepare는 제안 전에 루트 기록을 더 만든다. placement를 주면 명시 분리 요청이다.
 */
function setup({ root = false, tasks = ['A', 'B', 'C'], prepare, placement } = {}) {
  const project = newProject();
  prepare?.(project);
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
  const prepared = provision(['provision', project, requestFile({ version: 1, operationId: id(), batchId, fingerprint: checked.result.fingerprint })]);
  assert.equal(prepared.result.status, 'prepared', JSON.stringify(prepared.result));
  const stored = registryOf(project).batches.find(batch => batch.batchId === batchId);
  const spaceOf = name => stored.spaces.find(space => space.tasks.some(task => sameKey(task.key, T[name].key)));
  return { project, batchId, rootId, spaceOf, pathOf: name => spaceOf(name).path };
}

const registryOf = project => JSON.parse(fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json'), 'utf8'));

/**
 * Task 커밋이다. 마지막 trailer 블록에 Plan·Phase·Task를 둔다.
 * 파일은 커밋마다 길어진다. 길이가 같으면, 시계가 뒤로 간 환경에서 git이 바뀐 것을 못 알아볼 수 있다.
 */
function commitTask(space, name) {
  const file = T[name].writes[0], target = path.join(space, ...file.split('/'));
  put(target, `${fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : ''}// ${name} ${id()}\n`);
  fx.git(space, 'add', '--', file);
  const k = T[name].key;
  fx.git(space, 'commit', '-q', '-m', `feat: ${name}`, '-m', `Plan: ${k.planId}\nPhase: ${k.phaseId}\nTask: ${k.taskId}`);
  return fx.git(space, 'rev-parse', 'HEAD').trim();
}

/**
 * 공간에서 Task를 완료 처리까지 마치고(커밋, done 기록과 보고·증거, history, current) 결과를 기록한다.
 * history는 그 공간의 자기 기록(번호는 공간마다 따로 센다)이며 공간의 history·current는 이 함수가 새로 쓴다.
 * log는 task.md의 마지막 절인 Change Log 끝에 더할 글이다.
 */
function complete(space, name, { history, record = true, log = '' } = {}) {
  const oid = commitTask(space, name);
  const dir = taskDir(space, name);
  put(path.join(dir, 'task.md'), taskDoc(name, { commit: oid }) + log);
  for (const [file, content] of Object.entries(reportFiles(oid, name))) put(path.join(dir, ...file.split('/')), content);
  const memory = path.join(space, '.memory');
  put(path.join(memory, 'history', '2026-01-02.md'), `# 2026-01-02\n\n${history ?? historyRecord(1, 'done', name)}`);
  put(path.join(memory, 'current.md'), '# Current Context\n\n## Active Task\n\n없음\n');
  if (record) assert.equal(result(['result', space, ...keyArgs(name)]).result.status, 'recorded');
  return { oid, dir };
}

/** 커밋 없는 완료다. 결과는 기록하지 않는다. commit 행의 사유가 결과 ID에 들어간다. */
function completeWithoutCommit(space, name, reason) {
  const dir = taskDir(space, name);
  put(path.join(dir, 'task.md'), swap(taskDoc(name), '바꿀 파일이 없어 커밋하지 않았다.', reason));
  for (const [file, content] of Object.entries(reportFiles(null, name))) put(path.join(dir, ...file.split('/')), content);
  put(path.join(space, '.memory', 'history', '2026-01-02.md'), `# 2026-01-02\n\n${historyRecord(1, 'done', name)}`);
  put(path.join(space, '.memory', 'current.md'), '# Current Context\n\n## Active Task\n\n없음\n');
}

const collectOne = (space, name, hooks) => collect(['collect', space, ...keyArgs(name)], hooks);
const collectAll = (project, hooks) => collect(['collect', project], hooks);
const statusOf = (out, name) => out.result.results.find(item => sameKey(item.key, T[name].key));

/** 실행 파일로 부른다. 출력은 JSON 한 줄이어야 한다. */
function cli(...args) {
  const out = spawnSync(process.execPath, [helperSource, ...args], { cwd: fx.base, env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 180000 });
  assert.ifError(out.error);
  const lines = out.stdout.split('\n');
  assert.equal(lines.length, 2, 'one JSON line: ' + out.stdout + out.stderr);
  return { exit: out.status, result: JSON.parse(lines[0]) };
}

/** 실행 파일을 동시에 부르려고 기다리지 않고 시작한다. */
function cliLater(...args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [helperSource, ...args], { cwd: fx.base, env: fx.env, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      const lines = stdout.split('\n');
      if (lines.length !== 2) return reject(new Error('one JSON line: ' + stdout + stderr));
      resolve({ exit: code, result: JSON.parse(lines[0]) });
    });
  });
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

/** 수집 하나를 별도 프로세스에서 실행해 kill 단계에서 강제 종료한다. 종료되면 출력이 없다. */
function crashAt(project, args, kill) {
  const config = requestFile({ args, kill });
  const out = spawnSync(process.execPath, [fx.runner, helperUrl, config], { cwd: fx.base, env: fx.env, encoding: 'utf8', windowsHide: true,
    timeout: 180000 });
  assert.ifError(out.error);
  assert.equal(out.stdout, '', `not killed at ${JSON.stringify(kill)}: ${out.stdout} ${out.stderr}`);
  endOwner(project);
}

/** `.memory` 아래 파일(제어 폴더 제외)의 지문 목록이다. dirs면 폴더도 'dir'로 넣는다. */
function snapshot(project, { control = false, dirs = false } = {}) {
  const memory = path.join(project, '.memory');
  const found = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const relative = path.relative(memory, file).split(path.sep).join('/');
      if (!control && relative === 'worktrees') continue;
      if (entry.isDirectory()) {
        if (dirs) found[relative] = 'dir';
        walk(file);
      } else found[relative] = hash(fs.readFileSync(file));
    }
  };
  walk(memory);
  return found;
}

const historyOf = project => {
  const folder = path.join(project, '.memory', 'history');
  return fs.readdirSync(folder).sort().map(name => fs.readFileSync(path.join(folder, name), 'utf8')).join('\n');
};
const titleCount = (text, kind, name) => text.split('\n')
  .filter(line => new RegExp(`^## \\[기록 \\d+\\] task-${kind}-${planX}-${T[name].key.taskId}$`).test(line)).length;
const receiptsOf = project => {
  const folder = path.join(project, '.memory', 'worktrees', 'receipts');
  return fs.existsSync(folder) ? fs.readdirSync(folder).sort().map(name => JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'))) : [];
};
const receiptOf = (project, name) => {
  const found = receiptsOf(project).filter(item => sameKey(item.task, T[name].key));
  assert.equal(found.length, 1, `one receipt for ${name}`);
  return found[0];
};
const pendingFiles = project => Object.keys(snapshot(project, { control: true })).filter(file => file.endsWith('.pending'));

/** 지금 호출 경로에 그 이름의 함수가 있는지다. 오류를 넣을 자리를 고를 때 쓴다. */
const calledFrom = name => {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  try { return new Error().stack.includes(`at ${name} (`); }
  finally { Error.stackTraceLimit = limit; }
};

/** run 동안 fs의 method가 처음으로 where인 자리에서 불릴 때 한 번만 act를 먼저 부른다. where는 첫 인자를 받는다. 그 자리에 닿지 않으면 실패한다. */
function actingOnce(method, where, act, run) {
  const original = fs[method];
  let fired = false;
  fs[method] = function acting(target, ...rest) {
    if (!fired && where(target)) {
      fired = true;
      act();
    }
    return original.call(this, target, ...rest);
  };
  try {
    const out = run();
    assert(fired, 'the place was never reached');
    return out;
  } finally { fs[method] = original; }
}
const recordCheck = file => spawnSync(process.execPath, [recordChecker, file, '--mode', 'gate'], { encoding: 'utf8', windowsHide: true }).status;

/**
 * 루트에 옮긴 결과를 출처 없이 대조한다: 수신 기록의 files 지문이 루트 파일과 같고, events의 루트 번호마다 기록이 하나이며
 * Collected From 줄이 그 출처를 가리킨다. 인용하지 않은 증거와 work/는 옮기지 않는다.
 */
function assertCollected(project, name, space) {
  const receipt = receiptOf(project, name);
  const dir = taskDir(project, name);
  for (const file of receipt.files) assert.equal(hash(fs.readFileSync(path.join(dir, ...file.path.split('/')))), file.sha256, file.path);
  // 수신 기록의 출처 지문은 출처 공간의 파일·결과 기록과 같다(출처가 있을 때만 확인).
  if (fs.existsSync(path.join(space, '.memory'))) {
    for (const file of receipt.files) {
      assert.equal(hash(fs.readFileSync(path.join(taskDir(space, name), ...file.path.split('/')))), file.source, file.path);
    }
    assert.equal(hash(fs.readFileSync(path.join(space, '.memory', 'worktrees', 'outbox', `${receipt.resultId}.json`))), receipt.result);
  }
  assert.equal(fs.existsSync(path.join(dir, 'evidence', 'uncited.txt')), false);
  assert.equal(fs.existsSync(path.join(dir, 'work')), false);
  const history = historyOf(project);
  for (const event of receipt.events) {
    const titles = history.split('\n').filter(line => line.startsWith(`## [기록 ${event.rootRecord}] `));
    assert.equal(titles.length, 1, `root record ${event.rootRecord}`);
    if (space !== project) {
      assert(history.includes(`- Collected From: ${receipt.workspaceId} ${event.date} 기록 ${event.record} sha256:${event.sha256}`));
    }
  }
  assert.equal(titleCount(history, 'done', name), 1);
  assert.equal(recordCheck(path.join(dir, 'task.md')), 0, 'completion check at the root');
  return receipt;
}

const phaseText = project => fs.readFileSync(path.join(project, '.memory', 'phases', planX, phaseId, 'phase.md'), 'utf8');
const planText = project => fs.readFileSync(path.join(project, '.memory', 'plans', `${planX}.md`), 'utf8');
const rowOf = (text, name) => text.split('\n').find(line => line.includes(`./${taskFolder(name)}/task.md`));

// ---------------------------------------------------------------------------------------------------------------------

test('without a control folder or with bad arguments nothing is collected, and read-only checks never collect', () => {
  const plain = newProject();
  for (const out of [collectAll(plain), cli('collect', plain)]) {
    assert.deepEqual([out.exit, out.result], [1, { status: 'blocked', reasons: ['not-managed'], results: [] }]);
  }
  for (const args of [['collect'], ['collect', 'relative'], ['collect', plain, planX, phaseId], ['collect', plain, planX, phaseId, ' P01-T01'],
    ['inspect', plain]]) {
    const out = collect(args);
    assert.deepEqual([out.exit, out.result.status, out.result.reasons], [2, 'error', ['usage']], JSON.stringify(args));
  }
  assert.equal(fs.existsSync(path.join(plain, '.memory', 'worktrees')), false);

  const { project, pathOf } = setup();
  const a = pathOf('A');
  complete(a, 'A');
  const before = [snapshot(project, { control: true }), snapshot(a, { control: true })];
  // 설명·검토·사전 점검이 쓰는 읽기 전용 확인은 수집하지 않는다.
  assert.equal(resultStatus(['result-status', a]).result.results.find(item => sameKey(item.key, T.A.key)).state, 'recorded');
  readiness(['readiness', a, ...keyArgs('A'), 'review']);
  status(['status', project]);
  status(['status', a]);
  assert.deepEqual([snapshot(project, { control: true }), snapshot(a, { control: true })], before);
  assert.deepEqual(receiptsOf(project), []);
  // 배정하지 않은 Task와 다른 공간의 Task는 이 공간에서 수집하지 않는다.
  assert.deepEqual(collectOne(project, 'D').result, { status: 'blocked', reasons: ['not-assigned'], results: [] });
  assert.deepEqual(collectOne(a, 'B').result, { status: 'blocked', reasons: ['not-assigned'], results: [] });
  assert.deepEqual(snapshot(project, { control: true }), before[0]);
});

test('workers and the root collect at the same time: each result lands once and the root keeps its own work', async () => {
  const { project, pathOf } = setup();
  const [a, b] = [pathOf('A'), pathOf('B')];
  const memory = path.join(project, '.memory');
  // 루트는 배정 밖 Task D를 진행 중이고, 사용자 파일과 staged 변경이 있다. A의 루트 사본에는 루트 Change Log 항목이 있다.
  put(path.join(taskDir(project, 'D'), 'task.md'), taskDoc('D', { status: 'in_progress' }));
  put(path.join(memory, 'current.md'), `# Current Context\n\n## Active Task\n\n- [D](./${folderOf('D')}/task.md)\n`);
  put(path.join(memory, 'notes.md'), '사용자 메모\n');
  put(path.join(project, 'README.md'), 'changed by user\n');
  fx.git(project, 'add', 'README.md');
  const rootA = path.join(taskDir(project, 'A'), 'task.md');
  const rootLine = '- 2026-01-03: 루트에서 남긴 Revision 기록이다.';
  put(rootA, swap(fs.readFileSync(rootA, 'utf8'), '## Change Log\n\n', `## Change Log\n\n${rootLine}\n`));
  const kept = ['current.md', 'notes.md', `${folderOf('D')}/task.md`, 'history/2026-01-01.md'].map(file => fs.readFileSync(path.join(memory, file)));
  const index = fx.git(project, 'diff', '--cached', '--name-only');
  const generation = registryOf(project).generation;

  complete(a, 'A', { history: [historyRecord(1, 'blocked', 'A'), historyRecord(2, 'unblocked', 'A'), historyRecord(3, 'done', 'A')].join('\n') });
  complete(b, 'B', { history: historyRecord(7, 'done', 'B') });
  const workerBefore = [snapshot(a, { control: true }), snapshot(b, { control: true })];

  // 세 주체가 함께 요청한다. 잠금을 기다리지 않으므로 retry가 섞일 수 있다: 잠금 경합(busy), Windows에서 다른 프로세스가
  // registry를 교체하는 순간의 읽기(unreadable-control, 판별 단계면 error)·교체 거부(write-failed, 다음 실행이 이어 마침).
  // 완료하지 않은 C도 잠금을 잡은 뒤에야 pending으로 정해지므로 같은 사유로 retry가 될 수 있다.
  const transient = ['busy', 'unreadable-control', 'write-failed'];
  const outs = await Promise.all([cliLater('collect', a, ...keyArgs('A')), cliLater('collect', b, ...keyArgs('B')), cliLater('collect', project)]);
  for (const out of outs) {
    if (out.result.status === 'error') {
      assert.deepEqual([out.exit, out.result.reasons], [2, ['unreadable-control']], JSON.stringify(out.result));
      continue;
    }
    for (const entry of out.result.results) {
      if (entry.status === 'retry') assert(transient.includes(entry.reasons[0]) && entry.reasons.length === 1, JSON.stringify(entry));
      else if (sameKey(entry.key, T.C.key)) assert.equal(entry.status, 'pending');
      else assert(['collected', 'duplicate'].includes(entry.status), JSON.stringify(entry));
    }
  }
  // 다음 루트 실행이 남은 것을 마저 모으고, 또 실행하면 모두 이미 받은 결과다.
  const next = collectAll(project);
  assert.equal(next.exit, 0, JSON.stringify(next.result));
  assert.deepEqual(next.result.results.map(item => item.status).slice(2), ['pending']);
  const settled = snapshot(project, { control: true });
  const again = collectAll(project);
  assert.deepEqual([again.exit, again.result.status, again.result.results.map(item => item.status)], [0, 'listed', ['duplicate', 'duplicate', 'pending']]);
  assert.deepEqual(collectOne(a, 'A').result.status, 'duplicate');
  assert.deepEqual(snapshot(project, { control: true }), settled);
  assert.equal(registryOf(project).generation, generation + 2, 'one generation per collected result');

  // 루트에서 출처 없이 열고 검사할 수 있다. 출처 기록은 그대로다.
  const away = path.join(a, '.memory-away');
  fs.renameSync(path.join(a, '.memory'), away);
  const receiptA = assertCollected(project, 'A', a);
  fs.renameSync(away, path.join(a, '.memory'));
  const receiptB = assertCollected(project, 'B', b);
  assert.deepEqual([snapshot(a, { control: true }), snapshot(b, { control: true })], workerBefore);
  assert.deepEqual(receiptA.events.map(event => event.record), [1, 2, 3]);
  assert.deepEqual(receiptB.events.map(event => event.record), [7]);
  const history = historyOf(project);
  for (const kind of ['blocked', 'unblocked', 'done']) assert.equal(titleCount(history, kind, 'A'), 1, kind);
  for (const name of names) assert.equal(titleCount(history, 'registered', name), 1);
  assert.deepEqual([...receiptA.events, ...receiptB.events].map(event => event.rootRecord).sort((x, y) => x - y), [5, 6, 7, 8]);
  // 루트 Change Log 항목은 출처 task.md 뒤에 남는다.
  const mergedA = fs.readFileSync(rootA, 'utf8');
  assert.equal(mergedA, fs.readFileSync(path.join(taskDir(a, 'A'), 'task.md'), 'utf8').replace(/(## Change Log\n\n(?:.+\n)+)/, `$1${rootLine}\n`));
  assert.match(mergedA, /^## Status: done$/m);
  // 진행 집계는 옮긴 Task의 행과 수만 바꾼다.
  const phase = phaseText(project);
  assert.match(rowOf(phase, 'A'), /^\| T01 \| done \|/);
  assert.match(rowOf(phase, 'B'), /^\| T02 \| done \|/);
  assert.match(rowOf(phase, 'C'), /^\| T03 \| pending \|/);
  assert.match(rowOf(phase, 'D'), /^\| T04 \| pending \|/);
  assert.match(phase, /^- done: 2\/4$/m);
  assert.match(phase, /^- Status: in_progress$/m);
  assert.match(phase, /^- active: 없음$/m);
  const plan = planText(project);
  assert.match(plan, /^\| P01 \| in_progress \| 핵심 \(2\/4\) \|/m);
  assert.match(plan, /^- Status: in_progress$/m);
  assert.match(plan, /^P01을 진행한다\.$/m);
  // 루트 자신의 진행과 사용자 변경은 그대로다.
  assert.deepEqual(['current.md', 'notes.md', `${folderOf('D')}/task.md`, 'history/2026-01-01.md'].map(file => fs.readFileSync(path.join(memory, file))), kept);
  assert.equal(fx.git(project, 'diff', '--cached', '--name-only'), index);
  assert.deepEqual(pendingFiles(project), []);
  assert.equal(fs.existsSync(path.join(memory, 'worktrees', 'writer.lock')), false);
});

test('the result of one separated task is received once while a busy root keeps its task, index, files and current', () => {
  const { project, pathOf } = setup({ tasks: ['A'], placement: 'separate' });
  assert.deepEqual(registryOf(project).batches[0].spaces.map(space => space.role), ['worker', 'integration']);
  // 루트는 배정 밖 Task D를 진행 중이고 staged·unstaged·새 파일이 있다.
  const memory = path.join(project, '.memory');
  put(path.join(taskDir(project, 'D'), 'task.md'), taskDoc('D', { status: 'in_progress' }));
  put(path.join(memory, 'current.md'), `# Current Context\n\n## Active Task\n\n- [D](./${folderOf('D')}/task.md)\n`);
  put(path.join(project, 'README.md'), 'staged by the user\n');
  fx.git(project, 'add', 'README.md');
  put(path.join(project, 'README.md'), 'edited again\n');
  put(path.join(project, 'todo.txt'), 'new file\n');
  const root = () => ['current.md', `${folderOf('D')}/task.md`, 'history/2026-01-01.md'].map(file => fs.readFileSync(path.join(memory, file), 'utf8'))
    .concat(['README.md', 'todo.txt'].map(file => fs.readFileSync(path.join(project, file), 'utf8')))
    .concat(['rev-parse HEAD', 'ls-files -s', 'for-each-ref refs/heads/main', 'status --porcelain=v1 --untracked-files=all'].map(line => fx.git(project, ...line.split(' '))));
  const before = root();
  const space = pathOf('A');
  assert.deepEqual(collectAll(project).result.results.map(item => item.status), ['pending']);
  const { oid } = complete(space, 'A');
  const first = collectAll(project);
  assert.deepEqual([first.exit, first.result.results.map(item => [item.status, item.reasons])], [0, [['collected', []]]], JSON.stringify(first.result));
  assertCollected(project, 'A', space);
  assert(fs.readFileSync(path.join(taskDir(project, 'A'), 'task.md'), 'utf8').includes(`- Commit Hash: ${oid}`));
  const settled = snapshot(project, { control: true });
  assert.deepEqual([collectAll(project), collectOne(space, 'A')].map(out => out.result.results?.[0].status ?? out.result.status), ['duplicate', 'duplicate']);
  assert.deepEqual(snapshot(project, { control: true }), settled);
  assert.deepEqual(root(), before);
});

test('an interrupted collection is finished once by the root run or the same request, wherever it stopped', () => {
  const { project, pathOf } = setup({ tasks: ['A', 'B', 'C', 'D'] });
  const control = path.join(project, '.memory', 'worktrees');
  const journalStep = () => JSON.parse(fs.readFileSync(path.join(control, 'journal.json'), 'utf8')).step;
  // 목록 작성 전: 완료했지만 결과를 기록하지 못했다. 루트 실행이 찾아 재시도 사유로 알린다.
  const a = pathOf('A');
  complete(a, 'A', { record: false });
  const unrecorded = statusOf(collectAll(project), 'A');
  assert.deepEqual([unrecorded.status, unrecorded.reasons], ['retry', ['unrecorded']]);
  assert.match(unrecorded.resultId, /^[0-9a-f]{64}$/);
  assert.deepEqual(statusOf(collectAll(project), 'A'), unrecorded, 'the second root run reports the same');
  assert.deepEqual(collectOne(a, 'A').result.results, [unrecorded]);
  assert.equal(result(['result', a, ...keyArgs('A')]).result.status, 'recorded');
  // pending을 쓰는 중: 대상은 그대로이고 이 요청의 pending만 남는다. 다시 실행하면 그것을 지우고 처음부터 한다.
  const withoutPending = () => Object.fromEntries(Object.entries(snapshot(project)).filter(([file]) => !file.endsWith('.pending')));
  const beforeA = snapshot(project);
  crashAt(project, ['collect', a, ...keyArgs('A')], { step: 'pending' });
  assert.deepEqual(withoutPending(), beforeA);
  assert.equal(pendingFiles(project).length, 1);
  assert.equal(journalStep(), 'preparing');

  const b = pathOf('B');
  const c = pathOf('C');
  const d = pathOf('D');
  const workers = [a].map(space => snapshot(space, { control: true }));
  const stops = [
    // 파일 복사 중, 이력 직후, 수신 확정 뒤(registry 교체 전).
    ['B', b, { step: 'applied', path: `${folderOf('B')}/captures/shot.png` }],
    ['C', c, { step: 'applied', path: `history/${today()}.md` }],
    ['D', d, { step: 'applied', prefix: 'worktrees/receipts/' }],
  ];
  for (const [name, space, kill] of stops) {
    complete(space, name);
    workers.push(snapshot(space, { control: true }));
    // A의 preparing은 다음 수집이 지운다. 그 전에 다른 Task의 수집이 끝나지 않은 journal을 만나면 재시도다.
    if (name === 'B') {
      const blockedB = collectOne(space, name);
      assert.deepEqual([blockedB.result.status, blockedB.result.reasons], ['retry', ['busy']]);
      assert.equal(collectOne(a, 'A').result.status, 'collected');
    }
    crashAt(project, ['collect', space, ...keyArgs(name)], kill);
    assert.equal(fs.existsSync(path.join(control, 'writer.lock')), true, 'the crashed lock stays');
    assert.equal(journalStep(), 'prepared');
    // 다른 Task의 수집은 그동안 잠금을 기다린다.
    const other = collectOne(a, 'A');
    assert.deepEqual([other.result.status, other.result.reasons], ['retry', ['busy']]);
    // 루트 실행이 남은 잠금의 Task부터 마치고, 같은 요청과 루트 실행을 두 번씩 더 해도 더 쓰지 않는다.
    const resumed = collectAll(project);
    assert.equal(resumed.result.results[0].status, 'collected', JSON.stringify(resumed.result));
    assert(sameKey(resumed.result.results[0].key, T[name].key));
    const settled = snapshot(project, { control: true });
    for (let round = 0; round < 2; round++) {
      assert.equal(collectOne(space, name).result.status, 'duplicate');
      assert.equal(statusOf(collectAll(project), name).status, 'duplicate');
    }
    assert.deepEqual(snapshot(project, { control: true }), settled);
    assert.equal(journalStep(), 'done');
  }
  for (const [space, name] of [[a, 'A'], [b, 'B'], [c, 'C'], [d, 'D']]) assertCollected(project, name, space);
  assert.deepEqual([a, b, c, d].map(space => snapshot(space, { control: true })), workers, 'worker records stay as they were');
  assert.equal(receiptsOf(project).length, 4);
  assert.deepEqual(pendingFiles(project), []);
  const phase = phaseText(project);
  assert.match(phase, /^- done: 4\/4$/m);
  assert.match(phase, /^- Status: done$/m);
  const plan = planText(project);
  assert.match(plan, /^\| P01 \| done \| 핵심 \(4\/4\) \|/m);
  assert.match(plan, /^- Status: done$/m);
});

test('a changed root contract, an existing root file and an unreachable or foreign source are held while a normal result is collected', () => {
  const { project, pathOf } = setup({ tasks: ['A', 'B', 'C', 'D'] });
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(pathOf);
  for (const [space, name] of [[a, 'A'], [b, 'B'], [c, 'C'], [d, 'D']]) complete(space, name);
  // B: 루트에서 계약이 바뀌었다. C: 루트에 같은 경로의 다른 보고가 있다. D: 출처 공간에 닿을 수 없다.
  const rootB = path.join(taskDir(project, 'B'), 'task.md');
  put(rootB, taskDoc('B', { status: 'pending', goal: '루트에서 바꾼 목표다.' }));
  put(path.join(taskDir(project, 'C'), 'test.md'), '# 루트 사용자의 보고\n');
  const away = `${d}-away`;
  fs.renameSync(d, away);
  const kept = snapshot(project);
  const workers = [a, b, c].map(space => snapshot(space, { control: true }));

  const out = collectAll(project);
  assert.equal(out.exit, 1);
  assert.deepEqual(out.result.results.map(item => [item.status, item.reasons]),
    [['collected', []], ['stale', ['contract-changed']], ['blocked', ['local-change']], ['retry', ['unreachable']]]);
  assert.equal(out.result.results[3].resultId, null);
  assertCollected(project, 'A', a);
  const now = snapshot(project);
  for (const file of Object.keys(kept).filter(file => !file.startsWith(folderOf('A')) && !file.startsWith('history/') &&
    !file.endsWith('phase.md') && !file.startsWith('plans/'))) {
    assert.equal(now[file], kept[file], `kept ${file}`);
  }
  for (const name of ['B', 'C', 'D']) assert.equal(receiptsOf(project).some(item => sameKey(item.task, T[name].key)), false);
  assert.deepEqual([a, b, c].map(space => snapshot(space, { control: true })), workers);

  // 출처가 돌아오면 다음 실행이 모은다. 막힌 Task는 원인을 풀 때까지 같다.
  fs.renameSync(away, d);
  const next = collectAll(project);
  assert.deepEqual(next.result.results.map(item => item.status), ['duplicate', 'stale', 'blocked', 'collected']);
  assertCollected(project, 'D', d);

  // 다른 저장소의 공간이 이 루트의 신원 기록을 가지고 요청해도 판별이 막는다.
  const foreign = path.join(fx.base, `foreign${++fx.counter}`);
  fs.mkdirSync(foreign);
  fx.git(foreign, 'init', '-q');
  put(path.join(foreign, '.gitignore'), '/.memory/\n');
  fx.git(foreign, 'add', '.gitignore');
  fx.git(foreign, 'commit', '-q', '-m', 'init');
  put(path.join(foreign, '.memory', 'worktrees', 'identity.json'), fs.readFileSync(path.join(b, '.memory', 'worktrees', 'identity.json')));
  const before = snapshot(project, { control: true });
  const denied = cli('collect', foreign, ...keyArgs('B'));
  assert.equal(denied.exit, 1, JSON.stringify(denied.result));
  assert.equal(denied.result.status, 'blocked');
  assert.deepEqual(denied.result.results, []);
  assert.deepEqual(snapshot(project, { control: true }), before);

  // 수집한 뒤 작업 공간이 없어지거나 기록이 바뀌어도 이미 받은 결과다. 멈춘 사유는 reasons에 남고 아무것도 쓰지 않는다.
  const gone = `${a}-gone`;
  fs.renameSync(a, gone);
  fs.appendFileSync(path.join(taskDir(d, 'D'), 'test.md'), '수집 뒤 덧붙임\n');
  const received = snapshot(project, { control: true, dirs: true });
  const later = collectAll(project);
  assert.deepEqual(later.result.results.map(item => [item.status, item.reasons]),
    [['duplicate', ['unreachable']], ['stale', ['contract-changed']], ['blocked', ['local-change']], ['duplicate', ['changed']]]);
  assert.equal(later.result.results[0].resultId, receiptOf(project, 'A').resultId);
  assert.equal(later.result.results[3].resultId, receiptOf(project, 'D').resultId);
  assert.deepEqual(snapshot(project, { control: true, dirs: true }), received);
  fs.renameSync(gone, a);
});

test('collection checks the validation map again before accepting a recorded result', () => {
  const { project, pathOf } = setup({ tasks: ['A', 'B'] });
  const worker = pathOf('A');
  const file = path.join(complete(worker, 'A').dir, 'task.md');
  const saved = fs.readFileSync(file, 'utf8');
  const original = snapshot(project, { control: true, dirs: true });
  put(file, swap(saved, '검증: AC1 · 결과: pass', '검증: AC1 · 결과: fail'));
  const { exit, result: outcome } = collectOne(project, 'A');
  assert.deepEqual([exit, outcome.status, outcome.reasons], [1, 'retry', ['record-check']]);
  assert.deepEqual(receiptsOf(project), []);
  assert.deepEqual(snapshot(project, { control: true, dirs: true }), original);
  put(file, saved);
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  assertCollected(project, 'A', worker);
});

test('a source that changes during transfer is held without writing, and a record changed after it was made is not collected', () => {
  const { project, pathOf } = setup();
  const a = pathOf('A');
  const { dir } = complete(a, 'A');
  const before = snapshot(project, { control: true, dirs: true });
  const out = collectOne(a, 'A', { onStep(name) { if (name === 'journal-preparing') fs.appendFileSync(path.join(dir, 'test.md'), '덧붙임\n'); } });
  assert.deepEqual([out.exit, out.result.status, out.result.reasons], [1, 'retry', ['source-changed']]);
  const after = snapshot(project, { control: true, dirs: true });
  // preparing journal과 pending, pending을 쓰려고 만든 빈 폴더(captures/·evidence/·receipts/)는 지우고 잠금을 푼다. 대상은 그대로다.
  delete before['worktrees/journal.json'];
  delete after['worktrees/journal.json'];
  assert.deepEqual(after, before);
  assert.equal(fs.existsSync(path.join(project, '.memory', 'worktrees', 'journal.json')), false);
  assert.deepEqual(pendingFiles(project), []);
  // 기록한 뒤 근거가 바뀌었으므로 결과 상태가 changed다. 옮기지 않는다.
  const changed = collectOne(a, 'A');
  assert.deepEqual([changed.result.status, changed.result.reasons], ['blocked', ['changed']]);
  assert.deepEqual(receiptsOf(project), []);
  // 수신 기록 폴더에 형식 밖 항목이 있으면 그 폴더를 믿지 않는다.
  put(path.join(project, '.memory', 'worktrees', 'receipts', 'note.txt'), 'x\n');
  fs.writeFileSync(path.join(dir, 'test.md'), fs.readFileSync(path.join(dir, 'test.md'), 'utf8').replace('덧붙임\n', ''));
  const unreadable = collectOne(a, 'A');
  assert.deepEqual([unreadable.result.status, unreadable.result.reasons], ['blocked', ['receipt-unreadable']]);
  fs.rmSync(path.join(project, '.memory', 'worktrees', 'receipts', 'note.txt'));
  assert.equal(collectOne(a, 'A').result.status, 'collected');
});

test('the root collects its own assigned task without copying it, and a busy or unfinished root write is retried', () => {
  const { project, spaceOf } = setup({ root: true });
  const rootTask = ['A', 'B', 'C'].find(name => spaceOf(name).role === 'root');
  const workerTask = ['A', 'B', 'C'].find(name => spaceOf(name).role === 'worker');
  const worker = spaceOf(workerTask).path;
  const { dir } = complete(project, rootTask, { history: historyRecord(9, 'done', rootTask) });
  // 루트의 자기 완료 기록은 history 파일 2026-01-02.md에 이미 있다. 수집은 그 기록을 다시 더하지 않는다.
  const folderFiles = () => Object.fromEntries(Object.entries(snapshot(project)).filter(([file]) => file.startsWith(folderOf(rootTask))));
  const files = folderFiles();
  const historyBefore = historyOf(project);
  const out = collectOne(project, rootTask);
  assert.deepEqual([out.exit, out.result.status], [0, 'collected'], JSON.stringify(out.result));
  assert.deepEqual(folderFiles(), files);
  assert.equal(historyOf(project), historyBefore);
  const receipt = receiptOf(project, rootTask);
  assert(receipt.files.every(file => file.source === file.sha256));
  // 루트의 등록 기록도 이 Task의 기록이다. 번호는 그대로 쓴다.
  const registered = names.indexOf(rootTask) + 1;
  assert.deepEqual(receipt.events.map(event => [event.record, event.rootRecord]), [[registered, registered], [9, 9]]);
  assert.equal(recordCheck(path.join(dir, 'task.md')), 0);
  assert.match(rowOf(phaseText(project), rootTask), / done \|/);
  assert.equal(collectOne(project, rootTask).result.status, 'duplicate');

  // 다른 요청이 쓰는 중이면 retry(busy)이고 그 요청의 operation을 알려 준다. 끝나지 않은 다른 journal도 retry다.
  complete(worker, workerTask);
  const control = path.join(project, '.memory', 'worktrees');
  const registry = registryOf(project);
  const other = id();
  put(path.join(control, 'writer.lock'), JSON.stringify({ version: 1, operationId: other, workspaceId: registry.rootId, ownerNonce: id(),
    createdAt: '2026-01-02T10:00:00+09:00', expectedGeneration: registry.generation, pid: process.pid, host: os.hostname() }));
  const busy = collectOne(worker, workerTask);
  assert.deepEqual([busy.exit, busy.result.status, busy.result.reasons], [1, 'retry', ['busy']]);
  fs.rmSync(path.join(control, 'writer.lock'));
  const journal = fs.readFileSync(path.join(control, 'journal.json'));
  put(path.join(control, 'journal.json'), JSON.stringify({ version: 1, operationId: other, kind: 'task', workspaceId: registry.rootId,
    step: 'prepared', targets: [], history: null }));
  const unfinished = collectOne(worker, workerTask);
  assert.deepEqual([unfinished.result.status, unfinished.result.reasons], ['retry', ['journal-conflict']]);
  put(path.join(control, 'journal.json'), journal);
  // 출처 공간의 실행 세션이 아직 그 Task를 쥐고 있으면 기다린다.
  const session = path.join(worker, '.memory', 'worktrees', 'session.json');
  put(session, JSON.stringify({ version: 1, workspaceId: spaceOf(workerTask).workspaceId, sessionId: id(), task: T[workerTask].key,
    startedAt: '2026-01-02T10:00:00+09:00', startOperation: id() }));
  const held = collectOne(worker, workerTask);
  assert.deepEqual([held.result.status, held.result.reasons], ['retry', ['session-active']]);
  fs.rmSync(session);
  assert.equal(collectOne(worker, workerTask).result.status, 'collected');
  assertCollected(project, workerTask, worker);
  assert.match(phaseText(project), /^- done: 2\/4$/m);
});

test('a collection stopped after its journal is done is finished by the next run as an already received result', () => {
  const { project, pathOf } = setup({ tasks: ['A', 'B'] });
  const control = path.join(project, '.memory', 'worktrees');
  const journalStep = () => JSON.parse(fs.readFileSync(path.join(control, 'journal.json'), 'utf8')).step;
  for (const [name, step] of [['A', 'journal-done'], ['B', 'releasing']]) {
    const space = pathOf(name);
    complete(space, name);
    crashAt(project, ['collect', space, ...keyArgs(name)], { step });
    assert.equal(fs.existsSync(path.join(control, 'writer.lock')), true, 'the crashed lock stays');
    assert.equal(journalStep(), 'done');
    const applied = snapshot(project, { dirs: true });
    const generation = registryOf(project).generation;
    // 다른 Task의 수집은 그동안 잠금을 기다린다.
    if (name === 'B') assert.deepEqual(collectOne(pathOf('A'), 'A').result.reasons, ['busy']);
    // 루트 실행이 남은 잠금의 Task부터 이어받아 이미 받은 결과로 끝내고 잠금을 푼다. 더 쓰지 않는다.
    const resumed = collectAll(project);
    assert.equal(resumed.exit, 0, JSON.stringify(resumed.result));
    assert(sameKey(resumed.result.results[0].key, T[name].key));
    assert.deepEqual([resumed.result.results[0].status, resumed.result.results[0].reasons], ['duplicate', []]);
    assert.equal(fs.existsSync(path.join(control, 'writer.lock')), false);
    assert.deepEqual(snapshot(project, { dirs: true }), applied);
    assert.equal(registryOf(project).generation, generation);
    assert.equal(collectOne(space, name).result.status, 'duplicate');
    assertCollected(project, name, space);
  }
  assert.deepEqual(pendingFiles(project), []);
});

test('the root re-checks the registered source, its receipts, root-only edits and history before writing, and holds a mismatch without writing', () => {
  const draft = '# 설계 반영\n\n루트에서 준비 전에 쓴 초안이다.\n';
  const { project, rootId, batchId, spaceOf, pathOf } = setup({ tasks: ['A', 'B', 'C', 'D'],
    prepare: dir => put(path.join(taskDir(dir, 'A'), 'design-guide-update.md'), draft) });
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(pathOf);
  const control = path.join(project, '.memory', 'worktrees');
  const still = () => snapshot(project, { control: true, dirs: true });
  const held = (name, status, reasons) => {
    const before = still();
    const out = collectOne(project, name);
    assert.deepEqual([out.exit, out.result.status, out.result.reasons], [1, status, reasons], JSON.stringify(out.result));
    assert.deepEqual(still(), before, `nothing written for ${name}`);
  };
  const resultIdOf = space => {
    const names = fs.readdirSync(path.join(space, '.memory', 'worktrees', 'outbox'));
    assert.equal(names.length, 1);
    return names[0].slice(0, 64);
  };
  const fakeReceipt = (name, values) => {
    const value = { version: 1, resultId: id() + id(), rootId, batchId, workspaceId: spaceOf(name).workspaceId, task: T[name].key, revision: 1,
      commitOid: null, result: hash(Buffer.from('other')), files: [], events: [], receivedAt: '2026-01-02T10:00:00+09:00', ...values };
    const file = path.join(control, 'receipts', `${value.resultId}.json`);
    put(file, JSON.stringify(value, null, 2) + '\n');
    return file;
  };

  // A: 준비 때 옮긴 루트 파일(seed.json의 지문 그대로)은 출처의 새 내용으로 바뀐다.
  assert.equal(fs.readFileSync(path.join(taskDir(a, 'A'), 'design-guide-update.md'), 'utf8'), draft);
  complete(a, 'A');
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  assert.equal(fs.readFileSync(path.join(taskDir(project, 'A'), 'design-guide-update.md'), 'utf8'),
    reportFiles(null, 'A')['design-guide-update.md']);
  assertCollected(project, 'A', a);

  // B: 같은 결과 ID의 다른 수신 기록, 그다음 루트의 pending task.md에만 있는 절.
  complete(b, 'B');
  const mismatch = fakeReceipt('B', { resultId: resultIdOf(b) });
  held('B', 'blocked', ['receipt-mismatch']);
  fs.rmSync(mismatch);
  const rootB = path.join(taskDir(project, 'B'), 'task.md');
  const registered = fs.readFileSync(rootB);
  put(rootB, registered.toString('utf8') + '\n## 루트 메모\n\n루트에서만 남긴 글이다.\n');
  held('B', 'blocked', ['local-change']);
  fs.writeFileSync(rootB, registered);
  assert.equal(collectOne(project, 'B').result.status, 'collected');

  // C: 다른 공간의 같은 Task 수신 기록, 그다음 비밀 형태 값이 든 history 기록. 값은 출력에 없다.
  // 출처의 result가 기록 전에 막으므로(기록 순서 8), 수집은 결과를 다시 만들 때 같은 사유로 기다린다(수집 순서 6).
  const secret = ['pass', 'word=', 'q'.repeat(12)].join('');
  complete(c, 'C', { history: historyRecord(1, 'done', 'C').replace('- Evidence: 없음', `- Evidence: ${secret}`), record: false });
  const refused = result(['result', c, ...keyArgs('C')]);
  assert.deepEqual([refused.exit, refused.result.status, refused.result.reasons], [1, 'blocked', ['history-secret']]);
  assert(!JSON.stringify(refused.result).includes(secret));
  const outboxC = path.join(c, '.memory', 'worktrees', 'outbox');
  assert(!fs.existsSync(outboxC) || fs.readdirSync(outboxC).length === 0, 'no result record');
  const conflict = fakeReceipt('C', { workspaceId: id() });
  held('C', 'blocked', ['task-conflict']);
  fs.rmSync(conflict);
  const before = still();
  const out = collectOne(project, 'C');
  assert.deepEqual([out.result.status, out.result.reasons], ['retry', ['history-secret']]);
  assert(!JSON.stringify(out.result).includes(secret));
  assert.deepEqual(still(), before);

  // D: registry 경로의 공간이 다른 공간의 신원을 가지면 출처가 아니다. 루트 실행 세션이 이 Task면 기다린다.
  complete(d, 'D');
  const identityD = path.join(d, '.memory', 'worktrees', 'identity.json');
  const ownIdentity = fs.readFileSync(identityD);
  fs.writeFileSync(identityD, fs.readFileSync(path.join(a, '.memory', 'worktrees', 'identity.json')));
  held('D', 'blocked', ['source-mismatch']);
  fs.writeFileSync(identityD, ownIdentity);
  const session = path.join(control, 'session.json');
  put(session, JSON.stringify({ version: 1, workspaceId: rootId, sessionId: id(), task: T.D.key, startedAt: '2026-01-02T10:00:00+09:00',
    startOperation: id() }));
  held('D', 'blocked', ['root-session']);
  fs.rmSync(session);
  assert.equal(collectOne(project, 'D').result.status, 'collected');
  assertCollected(project, 'D', d);
  assert.deepEqual(pendingFiles(project), []);
});

test('a collection whose journal would exceed the read limit is held without writing', () => {
  const { project, pathOf } = setup({ tasks: ['A', 'B'] });
  const a = pathOf('A');
  const { dir } = complete(a, 'A', { record: false });
  // Workflow Evidence가 링크한 Task 폴더 바로 아래 md는 기록 md다. 대상이 journal 한도(516개)를 넘게 한다.
  const extra = Array.from({ length: 520 }, (_, index) => `r${String(index).padStart(3, '0')}.md`);
  for (const name of extra) put(path.join(dir, name), `# 보고 ${name}\n\n실행 결과를 확인했다.\n`);
  const task = path.join(dir, 'task.md');
  const unlinked = fs.readFileSync(task, 'utf8');
  put(task, swap(unlinked, '| [구현](./implementation.md) |',
    `| [구현](./implementation.md) ${extra.map(name => `[${name}](./${name})`).join(' ')} |`));
  const recorded = result(['result', a, ...keyArgs('A')]);
  assert.equal(recorded.result.status, 'recorded', JSON.stringify(recorded.result));
  const before = snapshot(project, { control: true, dirs: true });
  const out = collectOne(a, 'A');
  assert.deepEqual([out.exit, out.result.status, out.result.reasons], [1, 'blocked', ['record-too-large']], JSON.stringify(out.result));
  assert.deepEqual(snapshot(project, { control: true, dirs: true }), before);
  // 결과를 이미 기록했으므로 근거만 줄이면 기록과 다르다. 줄여서 다시 완료하면 수집한다.
  fs.writeFileSync(task, unlinked);
  assert.deepEqual(collectOne(a, 'A').result.reasons, ['changed']);
  complete(a, 'A');
  assert.equal(collectOne(a, 'A').result.status, 'collected');
  assertCollected(project, 'A', a);

  // B: Task 기준 경로는 경로 규칙(1,024자) 안이지만 루트의 `.memory` 기준 대상 경로가 넘는 인용 증거다.
  const b = pathOf('B');
  const long = ['evidence', ...['a', 'b', 'c'].map(letter => letter.repeat(250)), `${'d'.repeat(220)}.txt`].join('/');
  const rootPath = `${folderOf('B')}/${long}`;
  assert(long.length <= 1024 && rootPath.length > 1024, `${long.length} ${rootPath.length}`);
  const { dir: dirB } = complete(b, 'B', { record: false });
  put(path.join(dirB, ...long.split('/')), 'pass 3\n');
  fs.appendFileSync(path.join(dirB, 'implementation.md'), `\n[긴 근거](./${long})\n`);
  const recordedB = result(['result', b, ...keyArgs('B')]);
  assert.equal(recordedB.result.status, 'recorded', JSON.stringify(recordedB.result));
  const beforeB = snapshot(project, { control: true, dirs: true });
  const outB = collectOne(b, 'B');
  assert.deepEqual([outB.exit, outB.result.status, outB.result.reasons], [1, 'blocked', ['record-too-large']], JSON.stringify(outB.result));
  assert.deepEqual(snapshot(project, { control: true, dirs: true }), beforeB);
});

test('an already received task with a new completion keeps its hold, while an unverifiable source or the same completion stays a duplicate', () => {
  const { project, rootId, batchId, spaceOf, pathOf } = setup({ tasks: ['A', 'B', 'C', 'D'] });
  const [a, b, c, d] = ['A', 'B', 'C', 'D'].map(pathOf);
  const still = () => snapshot(project, { control: true, dirs: true });
  const held = (name, status, reasons, hooks) => {
    const before = still();
    const out = collectOne(project, name, hooks);
    assert.deepEqual([out.exit, out.result.status, out.result.reasons], [status === 'duplicate' ? 0 : 1, status, reasons], JSON.stringify(out.result));
    assert.deepEqual(still(), before, `nothing written for ${name}`);
    return out.result.results[0];
  };
  const receivedOf = name => receiptsOf(project).filter(item => sameKey(item.task, T[name].key));
  const pointAt = (space, name) => put(path.join(space, '.memory', 'current.md'),
    `# Current Context\n\n## Active Task\n\n- [${name}](./${folderOf(name)}/task.md)\n`);
  const store = receipt => {
    put(path.join(project, '.memory', 'worktrees', 'receipts', `${receipt.resultId}.json`), JSON.stringify(receipt, null, 2) + '\n');
    return receipt;
  };
  const fake = (name, receivedAt) => store({ version: 1, resultId: id() + id(), rootId, batchId, workspaceId: spaceOf(name).workspaceId, task: T[name].key,
    revision: 1, commitOid: null, result: hash(Buffer.from(receivedAt)), files: [], events: [], receivedAt });

  // A: 받은 뒤 출처가 새 커밋으로 다시 완료했다. 결과를 기록하기 전에는 원래 보류(unrecorded)이고, 기록하면 새 결과로 모은다.
  // 앞 수집 때는 시계가 한 시간 빨랐고, 시각을 읽을 수 없는 옛 기록도 있다.
  complete(a, 'A');
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  const ahead = Math.floor(Date.now() / 1000) * 1000 + 3600000;
  const firstA = store({ ...receiptOf(project, 'A'), receivedAt: new Date(ahead).toISOString().replace('.000Z', '+00:00') });
  const oldA = fake('A', 'unknown');
  complete(a, 'A', { record: false });
  const freshA = held('A', 'retry', ['unrecorded']);
  assert.notEqual(freshA.resultId, firstA.resultId);
  assert.equal(result(['result', a, ...keyArgs('A')]).result.status, 'recorded');
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  // 뒤에 받은 결과를 앞의 것보다 1초 늦게 적어 가장 늦은 결과로 본다. 앞 수신 기록은 그대로다.
  const byId = (x, y) => x.resultId < y.resultId ? -1 : 1;
  const secondA = receivedOf('A').find(item => item.resultId === freshA.resultId);
  assert.deepEqual(receivedOf('A').sort(byId), [firstA, oldA, secondA].sort(byId));
  assert.equal(Date.parse(secondA.receivedAt), ahead + 1000);
  pointAt(a, 'A');
  assert.equal(held('A', 'duplicate', ['pointer-pending']).resultId, freshA.resultId);

  // B: 커밋 없는 완료를 받은 뒤 같은 Revision에서 다른 사유로 다시 완료했다. 새 결과 ID가 받은 기록과 같은 Task·커밋 없음이면 conflict다.
  completeWithoutCommit(b, 'B', '바꿀 파일이 없어 커밋하지 않았다.');
  assert.equal(result(['result', b, ...keyArgs('B')]).result.status, 'recorded');
  assert.equal(collectOne(project, 'B').result.status, 'collected');
  completeWithoutCommit(b, 'B', '다시 확인해도 바꿀 파일이 없어 커밋하지 않았다.');
  const clashB = held('B', 'blocked', ['conflict']);
  assert.notEqual(clashB.resultId, receiptOf(project, 'B').resultId);

  // C: 결과 ID를 만들기 전에 멈추면(current가 아직 이 Task) 출처의 커밋을 가장 늦은 수신 기록과 대조한다.
  complete(c, 'C');
  assert.equal(collectOne(project, 'C').result.status, 'collected');
  const firstC = receiptOf(project, 'C');
  pointAt(c, 'C');
  assert.equal(held('C', 'duplicate', ['pointer-pending']).resultId, firstC.resultId);
  // 커밋은 그대로인데 출처의 Blueprint Revision만 올랐어도 새 완료다.
  const taskC = path.join(taskDir(c, 'C'), 'task.md');
  const textC = fs.readFileSync(taskC, 'utf8');
  fs.writeFileSync(taskC, swap(textC, '- Blueprint Revision: 1', '- Blueprint Revision: 2'));
  assert.equal(held('C', 'retry', ['pointer-pending']).resultId, null);
  fs.writeFileSync(taskC, textC);
  // Task를 찾은 뒤 예외로 멈춰도(UTF-8이 아닌 history 파일) 같은 대조다. 같은 완료면 받은 결과, 새 커밋 완료면 원래 보류다.
  const unreadable = path.join(c, '.memory', 'history', '2026-01-03.md');
  fs.writeFileSync(unreadable, Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a]));
  assert.equal(held('C', 'duplicate', ['history-unreadable']).resultId, firstC.resultId);
  complete(c, 'C', { record: false });
  assert.equal(held('C', 'retry', ['history-unreadable']).resultId, null);
  fs.rmSync(unreadable);
  pointAt(c, 'C');
  assert.equal(held('C', 'retry', ['pointer-pending']).resultId, null);

  // D: 시간대 오프셋이 다른 수신 기록 둘. 글자 순으로는 앞이지만 시각이 늦은 쪽이 가장 늦은 수신 기록이다.
  fake('D', '2026-01-02T10:00:00+09:00');
  const later = fake('D', '2026-01-02T02:00:00+00:00');
  assert.equal(held('D', 'duplicate', ['not-done']).resultId, later.resultId);
  const away = `${d}-away`;
  fs.renameSync(d, away);
  assert.equal(held('D', 'duplicate', ['unreachable']).resultId, later.resultId);
  fs.renameSync(away, d);
  // 예상하지 못한 오류(internal)는 받은 결과로 가리지 않는다.
  const boom = { onStep(name) { if (name === 'source-checked') throw new Error('boom'); } };
  assert.equal(held('D', 'retry', ['internal'], boom).resultId, null);
  assert.deepEqual(pendingFiles(project), []);
});

test('an unexpected error while the source space or its session record is read keeps its reason, while a file system error there stays an unreadable source', async t => {
  const { project, spaceOf, pathOf } = setup({ tasks: ['A', 'B'] });
  const [a, b] = ['A', 'B'].map(pathOf);
  complete(a, 'A');
  complete(b, 'B');
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  const received = receiptOf(project, 'A').resultId;
  // Node는 운영체제 호출이 실패한 오류에 syscall을 붙인다. 인자 오류처럼 스스로 만든 오류에는 code만 있어, code로는 둘을 가를 수 없다.
  const unexpected = () => { throw Object.assign(new TypeError('boom'), { code: 'ERR_INVALID_ARG_TYPE' }); };
  const denied = () => { throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES', errno: -13, syscall: 'lstat' }); };
  // A는 이미 받은 Task, B는 아직 받지 않은 Task다.
  const internal = [1, 'retry', ['internal'], null];
  const unreachable = { A: [0, 'duplicate', ['unreachable'], received], B: [1, 'retry', ['unreachable'], null] };
  const kinds = [['an unexpected error', unexpected, internal, internal], ['a file system error', denied, unreachable.A, unreachable.B]];
  // 오류가 그대로 나오는 두 자리와, 판별이 오류를 internal로 모으는 자리다.
  const places = [
    ['the registered path', space => space, () => calledFrom('projectPath')],
    ['the control folder', space => path.join(space, '.memory'), () => calledFrom('controlFolder') && !calledFrom('inspect')],
    ['the identity check', space => path.join(space, '.memory'), () => calledFrom('inspect')],
  ];
  const before = snapshot(project, { control: true, dirs: true });
  const check = (label, expected, run) => {
    const out = run();
    assert.deepEqual([out.exit, out.result.status, out.result.reasons, out.result.results[0].resultId], expected, label);
    assert.deepEqual(snapshot(project, { control: true, dirs: true }), before, `nothing written: ${label}`);
  };
  const failing = (name, space, [, file, where], fail) => () =>
    actingOnce('lstatSync', target => target === file(space) && calledFrom('sourceSpace') && where(), fail, () => collectOne(project, name));
  for (const [kind, fail, whenReceived, whenNew] of kinds) {
    for (const place of places) check(`A: ${kind} at ${place[0]}`, whenReceived, failing('A', a, place, fail));
    check(`B: ${kind}`, whenNew, failing('B', b, places.at(-1), fail));
  }
  // 다른 공간의 신원을 가진 출처도 이미 받은 Task에서는 받은 결과다.
  const identityA = path.join(a, '.memory', 'worktrees', 'identity.json');
  const ownIdentity = fs.readFileSync(identityA);
  fs.writeFileSync(identityA, fs.readFileSync(path.join(b, '.memory', 'worktrees', 'identity.json')));
  check('A: the identity of another space', [0, 'duplicate', ['source-mismatch'], received], () => collectOne(project, 'A'));
  // 글이나 JSON으로 읽을 수 없는 신원 기록은 판독 오류고, 버전이 다른 기록은 등록과 다른 출처다.
  for (const [label, bytes, reason] of [['that is not text', Buffer.from([0xff]), 'unreachable'], ['that is not JSON', '{', 'unreachable'],
    ['of another version', JSON.stringify({ ...JSON.parse(ownIdentity.toString('utf8')), version: 2 }), 'source-mismatch']]) {
    fs.writeFileSync(identityA, bytes);
    check(`A: an identity record ${label}`, [0, 'duplicate', [reason], received], () => collectOne(project, 'A'));
  }
  fs.writeFileSync(identityA, ownIdentity);
  const identityB = path.join(b, '.memory', 'worktrees', 'identity.json'), whole = fs.readFileSync(identityB);
  fs.writeFileSync(identityB, '{');
  check('B: an identity record that is not JSON', unreachable.B, () => collectOne(project, 'B'));
  fs.writeFileSync(identityB, whole);

  // 신원 기록을 읽다 난 오류다. 판별은 모두 판독 오류(unreadable-control)로 알리지만 예상하지 못한 오류만 그대로 드러난다.
  const identityOf = name => path.join(name === 'A' ? a : b, '.memory', 'worktrees', 'identity.json');
  for (const [name, method, inside, act, expected] of [
    ['A', 'readdirSync', 'controlFile', unexpected, internal], ['A', 'openSync', 'readRecord', unexpected, internal],
    ['A', 'readSync', 'readRecord', unexpected, internal], ['B', 'openSync', 'readRecord', unexpected, internal],
    ['A', 'readdirSync', 'confirmControl', unexpected, internal], ['A', 'openSync', 'confirmControl', unexpected, internal],
    ['A', 'readdirSync', 'controlFile', denied, unreachable.A], ['A', 'openSync', 'readRecord', denied, unreachable.A],
    ['B', 'openSync', 'readRecord', denied, unreachable.B],
    ['A', 'readdirSync', 'confirmControl', denied, unreachable.A], ['A', 'openSync', 'confirmControl', denied, unreachable.A],
  ]) {
    const place = method === 'readdirSync' ? path.dirname(identityOf(name)) : identityOf(name);
    // 읽는 함수의 첫 인자는 경로가 아니라 연 번호다.
    const where = target => (method === 'readSync' || target === place) && calledFrom('sourceSpace') && calledFrom(inside);
    check(`${name}: ${act.name} at ${method} in ${inside}`, expected, () => actingOnce(method, where, act, () => collectOne(project, name)));
  }
  // 같은 판별을 쓰는 다른 명령은 지금처럼 판독 오류로 알린다.
  const own = actingOnce('openSync', target => target === identityA && calledFrom('readRecord'), unexpected, () => resultStatus(['result-status', a]));
  assert.deepEqual([own.exit, own.result.status, own.result.reasons], [2, 'error', ['unreadable-control']]);

  // 출처의 세션 기록이다. 예상하지 못한 오류만 드러나고, 읽을 수 없거나 형식이 다른 기록은 세션이 이 Task를 아직 쥔 것으로 본다.
  const active = { A: [0, 'duplicate', ['session-active'], received], B: [1, 'retry', ['session-active'], null] };
  const session = { A: path.join(a, '.memory', 'worktrees', 'session.json'), B: path.join(b, '.memory', 'worktrees', 'session.json') };
  const holding = (name, task) => JSON.stringify({ version: 1, workspaceId: spaceOf(name).workspaceId, sessionId: id(), task: T[task].key,
    startedAt: '2026-01-02T10:00:00+09:00', startOperation: id() });
  // 다른 Task를 쥔 세션은 수집을 막지 않는다. 여는 자리와 읽는 자리는 파일이 있어야 닿는다.
  for (const name of ['A', 'B']) fs.writeFileSync(session[name], holding(name, 'C'));
  // 읽는 사이에 다른 파일로 바뀐 기록도 읽을 수 없는 것이다.
  const replaced = () => { fs.writeFileSync(`${session.A}.new`, holding('A', 'C')); fs.renameSync(`${session.A}.new`, session.A); };
  for (const [name, method, act, expected] of [
    ['A', 'lstatSync', unexpected, internal], ['A', 'openSync', unexpected, internal], ['A', 'readSync', unexpected, internal],
    ['B', 'readSync', unexpected, internal], ['A', 'openSync', denied, active.A], ['B', 'openSync', denied, active.B], ['A', 'openSync', replaced, active.A],
  ]) {
    // 읽는 함수의 첫 인자는 경로가 아니라 연 번호다.
    const where = target => (method === 'readSync' || target === session[name]) && calledFrom('sourceSpace') && calledFrom('readSession');
    check(`${name}: ${act.name} at ${method} of the session`, expected, () => actingOnce(method, where, act, () => collectOne(project, name)));
  }
  for (const name of ['A', 'B']) {
    for (const [label, text] of [['of another form', '{"version":1}\n'], ['holding this task', holding(name, name)]]) {
      fs.writeFileSync(session[name], text);
      check(`${name}: a session record ${label}`, active[name], () => collectOne(project, name));
    }
    fs.rmSync(session[name]);
  }

  // 실제로 읽을 수 없는 출처 폴더와 세션 기록이다. Windows와 권한을 무시하는 관리자에서는 만들 수 없다.
  const closable = process.platform !== 'win32' && process.getuid() !== 0;
  await t.test('a source folder and a session record without read permission', { skip: !closable && 'permissions do not stop reads here' }, () => {
    fs.writeFileSync(session.A, holding('A', 'C'));
    for (const [label, target, expected] of [['folder', a, unreachable.A], ['session record', session.A, active.A]]) {
      const { mode } = fs.statSync(target);
      fs.chmodSync(target, 0);
      try { check(`A: an unreadable ${label}`, expected, () => collectOne(project, 'A')); }
      finally { fs.chmodSync(target, mode); }
    }
    fs.rmSync(session.A);
  });
  assert.equal(collectOne(project, 'B').result.status, 'collected');

  // 통합의 심사도 같은 함수로 출처를 확인한다. 사유는 수집과 같고, 어느 쪽이든 그 결과만 기다리게 한다.
  for (const [act, reason] of [[unexpected, 'internal'], [denied, 'unreachable']]) {
    const request = requestFile({ version: 1, action: 'start', attempt: id(), rootWork: [], replaces: null, task: T.A.key, confirmed: null });
    const out = actingOnce('openSync', target => target === identityA && calledFrom('sourceSpace') && calledFrom('readRecord'), act,
      () => integrate(['integrate', project, request]));
    const row = statusOf(out, 'A');
    assert.deepEqual([out.exit, out.result.status, row.state, row.reasons.map(item => item.code)], [1, 'waiting', 'queued', [reason]], JSON.stringify(out.result));
  }
});

test('root-only fences and comments in the change log are merged as whole blocks, so each completion and the other tasks are collected', () => {
  // 여닫는 줄이 저마다 다른 펜스와 주석이다. 출처에 같은 여닫는 줄이 있어도 덩이째 비교하므로, 안의 글이 밖으로 나오거나 닫는 줄만 빠지지 않는다.
  // 펜스 밖의 `###` 제목은 Change Log 절 안에 남는다.
  const titles = ['## Goal', '## Progress', '## Status: done', '## 메모', '# 메모'];
  const tilde = index => '~'.repeat(3 + index);
  const lines = (...items) => items.join('\n') + '\n';
  const fenced = text => titles.map((title, index) => lines(tilde(index), text ?? title, tilde(index))).join('');
  // 밖으로 나오면 A의 선행 선언을 바꾸는 참조 정의와 Task 기록 검사가 막는 HTML이다. 빈 줄과 들여쓰기도 그대로 남아야 한다.
  const js = lines('```js', '[참고]: ../T02-beta/task.md', '', '  <div>루트</div>', '```');
  const note = lines('<!-- 루트 메모', '## 루트 제목', '확인할 것', '-->');
  // 앞 주석의 닫는 줄만 빠지면 두 주석 사이의 항목이 가려진다.
  const entry = lines('- 루트에서만 남긴 항목', '### 루트 소제목') + js + note + lines('- 보이는 항목', '<!-- 한 줄 메모 -->') + fenced();
  const declared = text => swap(text, '## Dependencies\n\n- []', '## Dependencies\n\n- [] [참고]');
  const { project, pathOf } = setup({ tasks: ['A', 'B', 'C', 'D'], prepare: dir => {
    const file = name => path.join(taskDir(dir, name), 'task.md');
    fs.writeFileSync(file('A'), declared(fs.readFileSync(file('A'), 'utf8')));
    // B와 C의 항목은 등록 때부터 있었다.
    for (const name of ['B', 'C']) fs.appendFileSync(file(name), entry);
  } });
  const rootTask = name => path.join(taskDir(project, name), 'task.md');
  /** 공간에서 완료하고 결과를 기록한다. edit는 출처 task.md를 고친다. 그 글을 돌려준다. */
  const finish = (name, log, edit = text => text) => {
    const file = path.join(complete(pathOf(name), name, { log, record: false }).dir, 'task.md');
    fs.writeFileSync(file, edit(fs.readFileSync(file, 'utf8')));
    assert.equal(result(['result', pathOf(name), ...keyArgs(name)]).result.status, 'recorded');
    return fs.readFileSync(file, 'utf8');
  };
  /** 수집한 루트가 expected와 글자 그대로 같고 Task 기록 검사를 통과한다. 다시 수집해도 그대로다. */
  const merges = (name, expected, label) => {
    const out = collectOne(project, name);
    assert.deepEqual([out.result.status, out.result.reasons], ['collected', []], label);
    assert.equal(fs.readFileSync(rootTask(name), 'utf8'), expected, label);
    assert.equal(recordCheck(rootTask(name)), 0, `completion check at the root: ${label}`);
    const settled = snapshot(project, { control: true });
    assert.equal(collectOne(project, name).result.status, 'duplicate', label);
    assert.deepEqual(snapshot(project, { control: true }), settled, `written once: ${label}`);
  };

  // A: 루트에만 온전한 펜스와 주석이 있다. 그다음 완료마다 출처의 Change Log가 다르다.
  fs.appendFileSync(rootTask('A'), entry);
  merges('A', finish('A', '', declared) + entry, 'only the root has the blocks');
  const other = lines('```js', 'const other = 1;', '```', '<!-- 루트 메모', '다른 글', '-->') + fenced('다른 글');
  merges('A', finish('A', other, declared) + entry, 'the source has blocks with the same opening and closing lines');
  const edited = swap(swap(entry, '```js', '```json'), '<!-- 루트 메모', '<!-- 고친 메모');
  merges('A', finish('A', edited, declared) + other + js + note, 'the source changed the opening lines');
  // 줄 끝 공백만 다르면 같은 덩이고, 들여쓰기가 다르면 다른 덩이다.
  const spaced = swap(swap(js, '```js\n', '```js  \n'), '\n\n', '\n \t\n') + swap(note, '확인할 것', '  확인할 것');
  merges('A', finish('A', spaced, declared) + edited + other + note, 'trailing spaces are ignored and indentation is not');

  // C: 첫 수집이다. 준비한 뒤 루트 사본이 바뀌었고 출처의 Change Log 뒤에 절이 하나 더 있다. 루트 펜스의 여닫는 줄은 모두 출처에도 있다.
  const tail = '\n## 메모\n\n```text\n뒤 절\n```\n';
  const kept = lines(tilde(3), '## 메모', tilde(3), '```json', '{}', '```');
  fs.writeFileSync(rootTask('C'), swap(fs.readFileSync(rootTask('C'), 'utf8'), entry, kept));
  const sourceC = finish('C', lines(tilde(3), '다른 글', tilde(3), '```json', '[]', '```') + tail);
  merges('C', swap(sourceC, tail, kept + tail), 'a pending copy whose fence holds a title of the next section');

  // 같은 Phase의 다른 Task다. 둘 다 루트에만 있는 항목이 하나 있고 출처의 Change Log 뒤에 절이 있다.
  // B는 양쪽에 같은 펜스와 주석이 있고(한 줄 항목은 앞뒤 공백만 다르다) 뒤 절이 빈 줄 없이 이어진다. D는 출처의 Change Log가 비어 있고 줄바꿈이 CRLF다.
  const added = '- 루트에서 더한 항목\n', last = '## 메모\n\n확인할 것\n';
  const replaceLog = (text, log) => swap(text, /(?<=^## Change Log\n)[\s\S]*/m, () => log);
  fs.appendFileSync(rootTask('B'), added);
  merges('B', swap(finish('B', swap(entry, '- 보이는 항목', '  - 보이는 항목  ') + '- 출처에서 더한 항목\n' + last), last, added + last), 'the same blocks on both sides');
  const second = '- 루트에서 더한 둘째 항목\n', crlf = text => text.replaceAll('\n', '\r\n');
  fs.writeFileSync(rootTask('D'), replaceLog(fs.readFileSync(rootTask('D'), 'utf8'), added + '\n' + second));
  const emptied = finish('D', '', text => crlf(replaceLog(text, '\n' + last)));
  merges('D', swap(emptied, crlf('\n' + last), crlf('\n' + added + second + '\n' + last)), 'an empty change log in a source with other line ends');
  for (const name of ['B', 'C', 'D']) assertCollected(project, name, pathOf(name));
  assert.deepEqual(pendingFiles(project), []);
});

test('a root record that differs outside the change log is held without writing, and the documented fix collects the result', () => {
  const memo = text => `\n## 메모\n\n${text}\n`, head = text => `\n${text}\n`;
  const underTitle = (text, extra) => swap(text, /^# Task: .*\n/m, title => title + extra);
  const { project, pathOf } = setup({ tasks: ['A', 'B', 'C', 'D'], prepare: dir => {
    const file = path.join(taskDir(dir, 'A'), 'task.md');
    fs.writeFileSync(file, '등록 때 앞 글\n\n' + underTitle(fs.readFileSync(file, 'utf8'), head('등록 때 머리글')) + memo('등록 때 글'));
  } });
  const at = (space, name, file = 'task.md') => path.join(taskDir(space, name), ...file.split('/'));
  const read = (space, name, file) => fs.readFileSync(at(space, name, file), 'utf8');
  const held = (name, label, expected = ['blocked', ['local-change']]) => {
    const before = snapshot(project, { control: true, dirs: true });
    const out = collectOne(project, name);
    assert.deepEqual([out.exit, out.result.status, out.result.reasons], [1, ...expected], label);
    assert.deepEqual(snapshot(project, { control: true, dirs: true }), before, `nothing written: ${label}`);
  };
  const refused = (name, label, text, expected) => { fs.writeFileSync(at(project, name), text); held(name, label, expected); };
  /** 루트의 Task 파일을 쓰기 관문의 result로 고친다. changes는 [Task 기준 경로, 새 글(지우면 null)]이다. */
  const fix = (name, ...changes) => {
    const { rootId, generation } = registryOf(project);
    const files = changes.map(([file, text]) => {
      const source = text === null ? null : path.join(fx.requests, `s${++fx.counter}`);
      if (source) put(source, text);
      return { path: `${folderOf(name)}/${file}`, before: fs.existsSync(at(project, name, file)) ? hash(fs.readFileSync(at(project, name, file))) : null,
        after: source && hash(Buffer.from(text)), source };
    });
    const out = write(['write', project, requestFile({ version: 1, operationId: id(), workspaceId: rootId, kind: 'result', generation, session: null,
      replaces: null, task: T[name].key, files, folders: [], history: null })]);
    assert.equal(out.result.status, 'applied', JSON.stringify(out.result));
  };
  const collected = (name, expected, label) => {
    const out = collectOne(project, name);
    assert.deepEqual([out.result.status, out.result.reasons], ['collected', []], label);
    assert.equal(read(project, name), expected, label);
    assert.equal(recordCheck(at(project, name)), 0, `completion check at the root: ${label}`);
    assert.match(rowOf(phaseText(project), name), /\| done \|/, label);
  };
  /** 공간에서 완료하고 결과를 기록한다. code가 false면 바꿀 코드가 없어 커밋 없이 완료한다. edit는 출처 task.md를 고친다. 그 글을 돌려준다. */
  const finish = (name, edit = text => text, code = true) => {
    const space = pathOf(name), file = at(space, name);
    if (code) complete(space, name, { record: false }); else completeWithoutCommit(space, name, '바꿀 코드가 없다.');
    fs.writeFileSync(file, edit(fs.readFileSync(file, 'utf8')));
    assert.equal(result(['result', space, ...keyArgs(name)]).result.status, 'recorded');
    return fs.readFileSync(file, 'utf8');
  };
  // 루트 사본의 Status를 pending으로 바꾸면 계약 대조와 Change Log 합치기는 수집이 한다.
  const pended = text => swap(text, /^## Status: .*$/m, '## Status: pending');
  const raised = text => swap(text, '- Blueprint Revision: 1\n', '- Blueprint Revision: 2\n');
  const added = '- 루트에서 더한 항목\n', revision = '- 2026-01-03 Revision 2: 승인된 변경\n';

  // A: 받은 적 없는 pending 사본이다. 작업 공간이 템플릿 밖의 글(첫 제목 앞, 제목 아래, `## 메모`)도 고쳤고, 루트는 준비한 뒤 Change Log 항목을 더했다.
  // 세 곳을 모두 출처와 같게 고쳐야 한다. 남길 글은 제목을 낮춰 Change Log로 옮긴다. 빈 줄은 항목이 아니다.
  const outside = [['등록 때 앞 글', '고친 앞 글'], ['등록 때 머리글', '고친 머리글'], ['등록 때 글', '고친 글']];
  const same = (text, skip) => outside.reduce((now, [from, to], index) => index === skip ? now : swap(now, from, to), text);
  const lowered = '### 메모\n\n```md\n## 남길 글\n```\n';
  const copyA = swap(read(project, 'A'), memo('등록 때 글'), added + lowered + memo('등록 때 글'));
  const sourceA = finish('A', text => '고친 앞 글\n\n' + underTitle(text, head('고친 머리글')) + memo('고친 글'));
  refused('A', 'the text outside the template differs from the source', copyA);
  outside.forEach((pair, index) => refused('A', `one place left as it was: ${pair[0]}`, same(copyA, index)));
  refused('A', 'the kept text moved without lowering its title', swap(same(copyA), '### 메모\n', '## 남길 메모\n'));
  fix('A', ['task.md', same(copyA)]);
  const keptA = added + lowered.replace('\n\n', '\n');
  collected('A', swap(sourceA, memo('고친 글'), keptA + memo('고친 글')), 'a pending copy with the text outside the template made the same');
  // 받은 뒤 루트에서 다시 열어 Revision을 올렸다. 출처는 바꿀 코드가 없어 그 계약을 옮긴 뒤 커밋 없이 완료한다. 출처에서만 올리면 계약이 다르다.
  const received = read(project, 'A');
  const renewed = finish('A', text => raised(text) + '- 다시 완료한 기록\n', false);
  held('A', 'a revision raised only in the source', ['stale', ['contract-changed']]);
  const reopened = swap(swap(raised(received), '## Status: done', '## Status: blocked'), memo('고친 글'), revision + memo('고친 글'));
  refused('A', 'a revision raised at the root after the result was received', reopened);
  // 출처에는 이제 템플릿 밖의 글이 없으므로 지운다.
  fix('A', ['task.md', pended(swap(swap(swap(reopened, '고친 앞 글\n\n', ''), head('고친 머리글'), ''), memo('고친 글'), ''))]);
  collected('A', renewed + keptA + revision, 'a copy whose revision was raised at the root');

  // B: 받은 뒤 루트에서 고친 사본이고, 출처는 코드를 바꿔 다시 완료했다. 계약까지 다르면 그 사유가 먼저이고 루트의 계약은 그대로다.
  fs.appendFileSync(at(project, 'B'), added);
  finish('B');
  assert.equal(collectOne(project, 'B').result.status, 'collected');
  const next = memo('출처 글'), sourceB = finish('B', text => text + '- 다시 완료한 기록\n' + next);
  // 줄 앞 공백이 넷이면 펜스로 읽지 않아 한 줄씩 옮기고 그 안의 빈 줄은 빠진다. 사본의 BOM과 줄바꿈은 수집에 영향을 주지 않는다.
  const fence = indent => ['```js', 'const kept = 1;', '', 'const also = 2;', '```'].map(line => line && indent + line).join('\n') + '\n';
  const copyB = read(project, 'B') + fence('   ') + fence('    ');
  refused('B', 'the contracts differ too', swap(copyB, '결과를 만든다.', '다른 결과를 만든다.'), ['stale', ['contract-changed']]);
  refused('B', 'a copy changed after it was received', copyB);
  fix('B', ['task.md', String.fromCharCode(0xfeff) + pended(copyB).replaceAll('\n', '\r\n')]);
  // 표시한 뒤 출처가 다시 열리면 이미 받은 Task라 사유가 붙은 duplicate다. exit 0이지만 루트의 Status는 pending으로 남는다.
  fs.writeFileSync(at(pathOf('B'), 'B'), swap(sourceB, '## Status: done', '## Status: in_progress'));
  const again = collectOne(project, 'B');
  assert.deepEqual([again.exit, again.result.status, again.result.reasons], [0, 'duplicate', ['not-done']]);
  assert.match(read(project, 'B'), /^## Status: pending\r$/m);
  fs.writeFileSync(at(pathOf('B'), 'B'), sourceB);
  collected('B', swap(sourceB, next, added + fence('   ') + fence('    ').replace('\n\n', '\n') + next), 'the same copy marked as pending');

  // C: 출처의 첫 제목 앞에 U+FEFF가 셋이면 그 줄은 합친 글을 다시 읽을 때만 제목이다. 루트에만 있는 항목을 파일로 옮기면 덧붙일 것이 없다.
  const copyC = read(project, 'C'), odd = String.fromCharCode(0xfeff).repeat(3) + '# 머리글\n\n';
  const sourceC = finish('C', text => odd + text);
  refused('C', 'a source whose titles change once the merged text is read again', copyC + added);
  fix('C', ['task.md', copyC], ['notes-root.md', added]);
  collected('C', sourceC, 'the entry of the root moved to another file');
  // 같은 경로에 루트가 쓴 보고와 증거가 있다. 출처에 없는 이름으로 옮기고 Change Log에 링크를 적는다(그래서 Status도 pending으로 바꾼다).
  const report = '# 루트에서 쓴 테스트 보고\n';
  complete(pathOf('C'), 'C', { record: false });
  // 출처에 Change Log 절이 없으면 합치기 전에 Task 기록 검사가 막는다.
  const done = read(pathOf('C'), 'C');
  fs.writeFileSync(at(pathOf('C'), 'C'), swap(done, /^## Change Log\n[\s\S]*/m, ''));
  const unrecorded = result(['result', pathOf('C'), ...keyArgs('C')]).result;
  assert.deepEqual([unrecorded.status, unrecorded.reasons], ['blocked', ['record-check']]);
  held('C', 'the source record without a change log', ['retry', ['record-check']]);
  fs.writeFileSync(at(pathOf('C'), 'C'), done);
  assert.equal(result(['result', pathOf('C'), ...keyArgs('C')]).result.status, 'recorded');
  const linked = '- 루트에서 쓴 [보고](./test-root.md)와 [증거](./evidence/summary-root.json)\n', files = [['test-root.md', report], ['test.md', null], ['evidence/summary-root.json', '{}\n'], ['evidence/summary.json', null]];
  // 다른 파일이 먼저 막지 않도록 상태와 옛 제목을 각각 따로 확인한다.
  const withTitle = read(project, 'C') + linked, withoutTitle = swap(withTitle, odd, '');
  fix('C', ['task.md', withoutTitle]);
  held('C', 'links added to a received copy');
  refused('C', 'the title of the earlier source left in the copy', pended(withTitle));
  fix('C', ['task.md', pended(withoutTitle)]);
  put(at(project, 'C', 'test.md'), report);
  put(at(project, 'C', 'evidence/summary.json'), '{}\n');
  held('C', 'a report and an evidence file written at the root');
  fix('C', ...files.slice(0, 2));
  // task.md를 먼저 모두 고치면, 같은 경로의 파일을 다 옮길 때까지 멈춘다. 고치다 만 사본을 받지 않는다.
  held('C', 'the root files not moved yet');
  fix('C', ...files.slice(2));
  collected('C', done + linked, 'the root files under other names');
  assert.deepEqual(['notes-root.md', 'test-root.md', 'test.md'].map(file => read(project, 'C', file)), [added, report, read(pathOf('C'), 'C', 'test.md')]);

  // D: 받은 적은 없지만 루트에서 진행하던 사본이다. 출처에는 BOM이 있고 줄바꿈이 섞였으며 Change Log가 비어 있다.
  const crlf = text => text.replaceAll('\n', '\r\n'), bom = String.fromCharCode(0xfeff);
  const emptied = text => swap(text, /(?<=^## Change Log\n)[\s\S]*/m, '');
  const mixed = text => bom + swap(crlf(emptied(text)), '## Goal\r\n', '## Goal\n');
  const running = swap(swap(read(project, 'D'), '## Status: pending', '## Status: in_progress'), /^## Progress\n/m, '## Progress\n\n- 루트의 진행 메모\n') + added;
  finish('D', mixed);
  refused('D', 'a copy in progress at the root', running);
  // 멈춘 뒤 출처의 계약이 달라졌다. 고친 사본도 계약부터 대조하므로 루트의 계약은 그대로다. `# Task:` 제목 줄도 계약이라 고치지 않는다.
  const moved = '- 루트의 진행 메모\n', other = text => swap(text, '결과를 만든다.', '다른 결과를 만든다.');
  finish('D', text => mixed(swap(text, /^# Task: .*$/m, title => title + ' 바꿈')));
  fix('D', ['task.md', pended(running) + moved]);
  held('D', 'the source changed the title of the task', ['stale', ['contract-changed']]);
  finish('D', text => mixed(other(text)));
  held('D', 'the source changed the contract after the stop', ['stale', ['contract-changed']]);
  // 루트가 그 계약을 승인해 Revision을 올렸다. 출처가 옮기기 전이라 바로 풀 수 없다. 안내대로 고친 것만 되돌리고 올린 Revision과 그 기록은 남긴다.
  const approved = text => raised(other(text)) + revision;
  fs.writeFileSync(at(project, 'D'), approved(read(project, 'D')));
  held('D', 'the source has not taken the revision raised at the root', ['stale', ['contract-changed']]);
  fix('D', ['task.md', approved(running)]);
  const sourceD = finish('D', text => mixed(raised(other(text)))), log = /^## Change Log\n\n([\s\S]*)/m.exec(approved(running))[1];
  held('D', 'the copy put back with the raised revision');
  fix('D', ['task.md', pended(approved(running)) + moved]);
  collected('D', crlf(sourceD.slice(1).replaceAll('\r\n', '\n') + '\n' + log + moved), 'a copy in progress marked as pending');
  assert.match(phaseText(project), /^- done: 4\/4$/m);
  assert.deepEqual(pendingFiles(project), []);
});

test('a task record that would pass the read limit once the root change log is merged is held without writing, and one at the limit is collected', () => {
  // C의 루트 사본에는 등록 때부터 긴 항목과 템플릿 밖의 절이 있다.
  const long = `- 등록 때 항목 ${'word '.repeat(60)}\n`, memo = text => `\n## 메모\n\n${text}\n`;
  const { project, pathOf } = setup({ tasks: ['A', 'B', 'C'],
    prepare: dir => fs.appendFileSync(path.join(taskDir(dir, 'C'), 'task.md'), long + memo('등록 때 글')) });
  const [a, b, c] = ['A', 'B', 'C'].map(pathOf);
  const limit = 2 * 1024 * 1024;
  /** Change Log로 끝나는 글을 size 바이트가 되게 항목으로 채운다. */
  const grown = (text, size) => {
    const row = `- 2026-01-02: 확인한 내용을 적었다. ${'word '.repeat(180)}\n`;
    text += row.repeat(Math.floor((size - Buffer.byteLength(text)) / Buffer.byteLength(row)) - 1);
    text += `- ${'word '.repeat(400)}`.slice(0, size - Buffer.byteLength(text) - 1) + '\n';
    assert.equal(Buffer.byteLength(text), size);
    return text;
  };
  // 출처 task.md는 한도 안이다. 루트에만 있는 항목을 덧붙이면 한도를 1바이트 넘게 Change Log를 키운다.
  const rootOnly = `- ${'루트에서만 남긴 항목'.padEnd(18, '.')}\n`;
  const { dir } = complete(a, 'A', { record: false });
  const sourceTask = path.join(dir, 'task.md');
  const size = limit + 1 - Buffer.byteLength(rootOnly);
  fs.writeFileSync(sourceTask, grown(fs.readFileSync(sourceTask, 'utf8').trimEnd() + '\n```json\n{}\n```\n', size));
  assert.equal(result(['result', a, ...keyArgs('A')]).result.status, 'recorded');

  const rootTask = path.join(taskDir(project, 'A'), 'task.md');
  const held = (reason, name = 'A') => {
    const before = snapshot(project, { control: true, dirs: true });
    const out = collectOne(project, name);
    assert.deepEqual([out.exit, out.result.status, out.result.reasons], [1, 'blocked', [reason]]);
    assert.deepEqual(snapshot(project, { control: true, dirs: true }), before, 'nothing written');
  };
  const registered = fs.readFileSync(rootTask, 'utf8').trimEnd() + '\n';
  fs.writeFileSync(rootTask, registered + rootOnly);
  held('record-too-large');

  // 루트의 항목을 1바이트 줄이면 병합한 내용이 한도와 같아 수집하고, 루트는 이 Phase의 Task를 그대로 읽는다.
  fs.writeFileSync(rootTask, registered + rootOnly.replace('.', ''));
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  assert.equal(fs.statSync(rootTask).size, limit);
  assertCollected(project, 'A', a);
  complete(b, 'B');
  assert.equal(collectOne(project, 'B').result.status, 'collected');

  // 받은 Task의 새 완료다. 루트가 한도와 같아 새로 쓴 글만큼 넘는다. 루트의 펜스도 통째로 덧붙어 합친 내용은 읽을 수 있고, 크기만 막는다.
  complete(a, 'A', { log: '```js\nconst added = 1;\n```\n' });
  held('record-too-large');
  complete(a, 'A', { log: '- 새로 쓴 항목\n' });
  held('record-too-large');
  // 출처의 결과 기록은 한도 안이다(exists). 루트의 항목만 줄이면 받은 지문과 달라져 멈추고, Status도 pending으로 바꾸면 수집한다.
  assert.equal(result(['result', a, ...keyArgs('A')]).result.status, 'exists');
  const pended = text => swap(text, /^## Status: .*$/m, '## Status: pending');
  const shortened = swap(fs.readFileSync(rootTask, 'utf8'), rootOnly.replace('.', ''), '- 줄임\n');
  fs.writeFileSync(rootTask, shortened);
  held('local-change');
  fs.writeFileSync(rootTask, pended(shortened));
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  assert(fs.statSync(rootTask).size < limit && fs.readFileSync(rootTask, 'utf8').endsWith('- 줄임\n'));
  // 고친 사본을 받은 뒤의 다음 완료도 수집한다.
  complete(a, 'A', { log: '- 새로 쓴 항목\n' });
  assert.equal(collectOne(project, 'A').result.status, 'collected');

  // C: 받은 적 없는 pending 사본이다. 작업 공간이 긴 항목을 지우고 템플릿 밖의 글도 고쳤다. 루트의 항목만 줄이면 사본이 준비 때와 달라져
  // 그 글 때문에 멈춘다. 그 글도 출처와 같게 고치면 수집한다.
  const rootC = path.join(taskDir(project, 'C'), 'task.md');
  const tail = memo('작업 공간이 고친 글'), short = '- 줄임\n';
  const fileC = path.join(complete(c, 'C', { record: false }).dir, 'task.md');
  fs.writeFileSync(fileC, grown(fs.readFileSync(fileC, 'utf8'), limit - Buffer.byteLength(short + tail)) + tail);
  assert.equal(result(['result', c, ...keyArgs('C')]).result.status, 'recorded');
  held('record-too-large', 'C');
  // 고칠 글이 남은 사본이면 크기보다 그 사유가 먼저다.
  const copyC = fs.readFileSync(rootC, 'utf8'), shorter = swap(copyC, long, short);
  fs.writeFileSync(rootC, swap(copyC, memo('등록 때 글'), memo('루트가 고친 글')));
  held('local-change', 'C');
  fs.writeFileSync(rootC, shorter);
  held('local-change', 'C');
  fs.writeFileSync(rootC, swap(shorter, memo('등록 때 글'), tail));
  assert.equal(collectOne(project, 'C').result.status, 'collected');
  assert.equal(fs.statSync(rootC).size, limit);
  assert(fs.readFileSync(rootC, 'utf8').endsWith(short + tail));
  assertCollected(project, 'C', c);
});

test('collection reads each source history file once to plan and once before writing, for one or ten events', () => {
  const { project, pathOf } = setup({ tasks: ['A', 'B'] });
  const observed = [];
  for (const [name, count] of [['A', 1], ['B', 10]]) {
    const source = pathOf(name), folder = path.join(source, '.memory', 'history');
    // 날짜 순서와 번호 순서가 달라도 같은 날의 여러 기록을 빠짐없이 옮긴다.
    for (let day = 3; day <= 22; day++) {
      const key = '2026-01-' + pad(day);
      put(path.join(folder, key + '.md'), '# ' + key + '\n\n' + (day === 3 && count > 1 ? historyRecord(1, 'revision', name) : ''));
    }
    const history = Array.from({ length: Math.max(0, count - 2) }, (_, i) => historyRecord(count - i - 1, 'revision', name));
    complete(source, name, { history: [...history, historyRecord(count, 'done', name)].join('\n') });
    const files = fs.readdirSync(folder).sort();
    const reads = [[], []];
    let phase = 0;
    const open = fs.openSync;
    let out;
    try {
      fs.openSync = (target, ...args) => {
        if (typeof target === 'string' && path.dirname(target) === folder) reads[phase].push(path.basename(target));
        return open(target, ...args);
      };
      out = collectOne(project, name, { onStep(step) { if (step === 'journal-preparing') phase = 1; } });
    } finally { fs.openSync = open; }
    assert.equal(out.result.status, 'collected');
    assert.equal(receiptOf(project, name).events.length, count);
    observed.push(reads.map(group => group.length));
    for (const group of reads) assert.deepEqual([...new Set(group)].sort(), files);
  }
  assert.deepEqual(observed, [[21, 21], [21, 21]]);
});

test('a change to the last history event before writing stops the transfer', () => {
  const { project, pathOf } = setup({ tasks: ['A', 'B'] });
  const a = pathOf('A');
  complete(a, 'A', { history: historyRecord(1, 'revision', 'A') + '\n' + historyRecord(2, 'done', 'A') });
  const file = path.join(a, '.memory', 'history', '2026-01-02.md');
  const before = snapshot(project);
  const out = collectOne(project, 'A', { onStep(step) {
    if (step === 'journal-preparing') put(file, swap(fs.readFileSync(file, 'utf8'), 'done 기록', '고친 기록'));
  } });
  assert.deepEqual([out.result.status, out.result.reasons], ['retry', ['source-changed']]);
  assert.deepEqual(snapshot(project), before);
  assert.deepEqual(receiptsOf(project), []);
});

for (const kind of ['headings', 'decision anchors']) {
  test('contract for many ' + kind + ' avoids repeated scans', t => {
    const project = newProject(), file = path.join(taskDir(project, 'A'), 'task.md');
    let text = fs.readFileSync(file, 'utf8');
    if (kind === 'headings') {
      const room = 2 * 1024 * 1024 - Buffer.byteLength(text);
      put(file, text + '## Goal\n'.repeat(Math.floor(room / 8)) + ' '.repeat(room % 8));
      assert.equal(fs.statSync(file).size, 2 * 1024 * 1024);
    } else {
      put(path.join(project, '.memory', 'decisions', 'many.md'),
        Array.from({ length: 20000 }, (_, i) => '## Part ' + i + '\n').join(''));
      const links = Array.from({ length: 2000 }, (_, i) => '[결정](../../../../decisions/many.md#part-' + (i * 10) + ')').join('\n');
      put(file, swap(text, '## Decision Summary\n', '## Decision Summary\n' + links + '\n'));
    }
    const request = requestFile({ version: 1, batchId: id(), base: 'main', generated: [], tasks: ['A', 'B'].map(declare) });
    // 부하에 따른 편차를 고려해 회귀에서는 반복 탐색만 막는다. 개별 실행 시간은 단조 시계로 별도 확인한다.
    const start = process.hrtime.bigint();
    const out = spawnSync(process.execPath, [helperSource, 'propose', project, request],
      { cwd: fx.base, env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    t.diagnostic(kind + ' propose ms: ' + Number(process.hrtime.bigint() - start) / 1e6);
    assert.ifError(out.error);
    const response = JSON.parse(out.stdout);
    assert.equal(response.status, 'proposed', out.stdout);
    assert.match(response.streams.flatMap(stream => stream.tasks).find(task => sameKey(task.key, T.A.key)).contractHash, /^[0-9a-f]{64}$/);
  });
}

for (const label of ['later section', 'case-insensitive reference']) {
  test('a root reference that shadows a dependency in a ' + label + ' is held until moved out', () => {
    const at = (space, name) => path.join(taskDir(space, name), 'task.md');
    const needsBoth = label === 'case-insensitive reference';
    const dependency = text => swap(text, '- []', '- [선행][link]' + (needsBoth ? '\n- [T02][needed]' : ''));
    const needed = needsBoth ? '[needed]: ../T02-beta/task.md\n' : '';
    const beta = '[link]: ../T02-beta/task.md\n', gamma = (label === 'later section' ? '[link]' : '[LINK]') + ': ../T03-gamma/task.md\n';
    const { project, pathOf } = setup({ tasks: ['A', 'D'], prepare(dir) {
      put(at(dir, 'B'), taskDoc('B'));
      const root = dependency(taskDoc('A', { status: 'pending' }));
      put(at(dir, 'A'), swap(root, '## Progress\n', '## Progress\n\n' + beta) + gamma + needed);
    } });
    const source = pathOf('A');
    complete(source, 'A', { record: false });
    const text = dependency(fs.readFileSync(at(source, 'A'), 'utf8'));
    const done = text + (label === 'later section' ? '## 참고\n\n' : '# 참고\n\n') + beta + needed;
    put(at(source, 'A'), done);
    const made = result(['result', source, ...keyArgs('A')]).result;
    assert.equal(made.status, 'recorded', JSON.stringify(made));
    // 루트와 출처의 첫 정의는 모두 B다. 합친 뒤에만 평문 정의 C가 출처의 정의보다 먼저 읽힌다.
    const before = snapshot(project, { control: true, dirs: true });
    const held = cli('collect', project, ...keyArgs('A'));
    assert.deepEqual([held.exit, held.result.status, held.result.reasons], [1, 'blocked', ['local-change']]);
    assert.deepEqual(snapshot(project, { control: true, dirs: true }), before);
    const rootFile = at(project, 'A');
    put(path.join(taskDir(project, 'A'), 'notes-root.md'), gamma);
    const original = fs.readFileSync(rootFile, 'utf8');
    if (needsBoth) {
      // 옛 안내처럼 모두 치우면 루트에서 T02를 풀 수 없다. 이 선행에 필요한 정의를 남긴다.
      put(rootFile, swap(original, gamma + needed, ''));
      const allMoved = collectOne(project, 'A').result;
      assert.deepEqual([allMoved.status, allMoved.reasons], ['blocked', ['root-task-unreadable']]);
    }
    put(rootFile, swap(original, gamma, ''));
    assert.equal(collectOne(project, 'A').result.status, 'collected');
    assert.equal(fs.readFileSync(rootFile, 'utf8'), needsBoth ? swap(done, '# 참고\n', needed + '# 참고\n') : done);
    assert.equal(fs.readFileSync(path.join(taskDir(project, 'A'), 'notes-root.md'), 'utf8'), gamma);
  });
}

test('the recovery guide keeps both acceptance criteria and blocks a restored copy with a newer revision', () => {
  const guide = fs.readFileSync(path.join(references, 'worktrees.md'), 'utf8').split('### 루트에서 바뀐 기록')[1].split('## Integration')[0];
  const { project, pathOf } = setup({ tasks: ['A', 'B'] });
  const at = name => path.join(taskDir(project, name), 'task.md');
  const root = fs.readFileSync(at('A'), 'utf8');
  const split = text => swap(text, '- [ ] AC2.', '## 확인 메모\n\n- [ ] AC2.');
  complete(pathOf('A'), 'A');
  put(at('A'), root + '\n## 루트 메모\n');
  assert.deepEqual(collectOne(project, 'A').result.reasons, ['local-change']);
  const { dir } = complete(pathOf('A'), 'A', { record: false });
  const file = path.join(dir, 'task.md');
  put(file, split(fs.readFileSync(file, 'utf8')));
  assert.equal(result(['result', pathOf('A'), ...keyArgs('A')]).result.status, 'recorded');
  // 출처에만 있는 제목을 따라 넣으면 두 번째 완료 조건이 계약에서 빠진 채 수집된다.
  put(at('A'), root);
  assert.deepEqual(collectOne(project, 'A').result.reasons, ['contract-changed']);
  assert.equal(fs.readFileSync(at('A'), 'utf8'), root);
  complete(pathOf('A'), 'A');
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  const copy = fs.readFileSync(at('A'), 'utf8');
  put(at('C'), swap(fs.readFileSync(at('C'), 'utf8'), '- []', '- [선행](../T01-alpha/task.md)'));
  const offer = () => propose(['propose', project, requestFile({ version: 1, batchId: id(), base: 'main',
    generated: [], placement: 'separate', tasks: [declare('C')] })]).result;
  put(at('A'), swap(copy, '## Status: done', '## Status: pending'));
  const raised = swap(copy, '- Blueprint Revision: 1', '- Blueprint Revision: 2');
  // 옛 완료 상태까지 복구하면 C가 후보가 된다. 새 Revision의 결과가 올 때까지 blocked로 둔다.
  put(at('A'), raised);
  assert.equal(offer().streams[0].state, 'candidate');
  put(at('A'), swap(raised, '## Status: done', '## Status: blocked'));
  assert.deepEqual(offer().held[0].reasons, ['after-pending']);
  assert.match(guide, /출처에만 있는 제목과 절은 넣지 않는다/);
  assert.match(guide, /계약 절 가운데에는 어떤 제목도 넣지 않는다/);
  assert.match(guide, /복사해 둔 Status가 .done.인데 .*Revision.*.blocked.로 둔다/);
  assert.match(guide, /되돌린 뒤 Phase와 Plan 집계를 다시 센다/);
  assert.match(guide, /루트의 선행을 정하는 참조 정의는 남긴다/);
});

test('bounded reads use the opened size plus one and reject a growing or changed file', async () => {
  const { inspect } = await import(helperUrl);
  const { readHistoryBody } = await import(pathToFileURL(path.join(references, 'append-history.mjs')).href);
  const project = newProject(), control = path.join(project, '.memory', 'worktrees', 'registry.json');
  const body = requestFile({ message: '가' });
  const sizes = [], small = '{"value":"값"}';
  for (const [file, read] of [[body, () => readHistoryBody(body)], [control, () => inspect(['inspect', project]).result.reason]]) {
    // 작은 파일의 첫 읽기에서 실제 버퍼를 보고, 같은 자리에서 파일을 늘리거나 수정 시각을 바꾼다.
    const probe = change => {
      put(file, small);
      return actingOnce('readSync', () => calledFrom(file === body ? 'readLimited' : 'readHandle'), () => change(file), read);
    };
    const original = fs.readSync;
    try {
      fs.readSync = (fd, buffer, ...args) => {
        if (calledFrom(file === body ? 'readLimited' : 'readHandle') && args[0] === 0) sizes.push(buffer.length);
        return original(fd, buffer, ...args);
      };
      probe(() => {});
    } finally { fs.readSync = original; }
    const grow = file => fs.truncateSync(file, 1024 * 1024 + 1);
    const change = file => fs.utimesSync(file, 1, 1);
    if (file === body) {
      assert.throws(() => probe(grow), { code: 'too-large' });
      assert.throws(read, { code: 'too-large' });
      assert.throws(() => probe(change), error => error.issues?.[0].code === 'changed-during-write');
      assert.throws(() => probe(file => fs.appendFileSync(file, 'xy')), error => error.issues?.[0].code === 'changed-during-write');
    } else {
      assert.equal(probe(grow), 'unreadable-control');
      assert.equal(read(), 'unreadable-control');
      assert.equal(probe(change), 'unreadable-control');
      assert.equal(probe(file => fs.appendFileSync(file, 'xy')), 'unreadable-control');
    }
  }
  assert.deepEqual(sizes, Array(2).fill(Buffer.byteLength(small) + 1));
});

test('task records whose very long lines end in a line separator are read in time that grows with their length', () => {
  const project = newProject();
  // 펜스나 제목처럼 시작해도 줄 구분자가 있으면 펜스도 제목도 아니다. 긴 줄 셋을 더해도 task.md의 판독 한도(2 MiB) 안이다.
  const [line, paragraph] = [0x2028, 0x2029].map(code => String.fromCharCode(code));
  const long = [['```', '`', line], ['~~~', '~', paragraph], ['#', ' ', line]].map(([start, fill, end]) => start + fill.repeat(600_000) + end + '글\n');
  fs.appendFileSync(path.join(taskDir(project, 'D'), 'task.md'), long.join(''));
  const request = requestFile({ version: 1, batchId: id(), base: 'main', generated: [], tasks: ['A', 'B'].map(declare) });
  // 길이의 제곱이 걸리면 한 줄에 몇 분이 걸린다. 같은 Phase의 기록을 하나라도 읽지 못하면 제안이 없다.
  const out = spawnSync(process.execPath, [helperSource, 'propose', project, request],
    { cwd: fx.base, env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.ifError(out.error);
  assert.deepEqual([out.status, JSON.parse(out.stdout).status], [0, 'proposed'], out.stdout);
});

test('a source result over the read limit is held before anything is compared or written, and an already received task follows its new completion rule', () => {
  const { project, pathOf } = setup({ tasks: ['A', 'B'] });
  const [a, b] = ['A', 'B'].map(pathOf);
  const held = (name, status) => {
    const before = snapshot(project, { control: true, dirs: true });
    const out = collectOne(project, name);
    assert.deepEqual([out.exit, out.result.status, out.result.reasons], [status === 'duplicate' ? 0 : 1, status, ['record-too-large']], JSON.stringify(out.result));
    assert.deepEqual(snapshot(project, { control: true, dirs: true }), before, `nothing written for ${name}`);
    return out.result.results[0].resultId;
  };
  // 결과 기록의 events는 이 Task의 history 기록마다 항목이 하나다. 근거 파일을 늘리지 않고 1 MiB를 넘긴다.
  const long = name => [historyRecord(1, 'done', name), ...Array.from({ length: 5500 }, (_, index) => historyRecord(index + 2, 'revision', name))].join('\n');

  // A: 받지 않은 Task다. 출처의 result도 같은 사유로 멈추므로 outbox에 기록이 없다. 줄인 뒤 다시 하면 수집한다.
  complete(a, 'A', { history: long('A'), record: false });
  const source = result(['result', a, ...keyArgs('A')]);
  assert.deepEqual([source.exit, source.result.status, source.result.reasons], [1, 'blocked', ['record-too-large']], JSON.stringify(source.result));
  assert.equal(held('A', 'blocked'), null);
  complete(a, 'A');
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  // 받은 뒤 같은 완료의 기록만 늘었으면 받은 결과다.
  put(path.join(a, '.memory', 'history', '2026-01-02.md'), `# 2026-01-02\n\n${long('A')}`);
  assert.equal(held('A', 'duplicate'), receiptOf(project, 'A').resultId);

  // B: 커밋 없는 완료를 받은 뒤 사유를 길게 바꿔 다시 완료했다. Revision과 커밋 없음은 그대로라 결과 ID로만 새 완료임을 안다.
  completeWithoutCommit(b, 'B', '바꿀 파일이 없어 커밋하지 않았다.');
  assert.equal(result(['result', b, ...keyArgs('B')]).result.status, 'recorded');
  assert.equal(collectOne(project, 'B').result.status, 'collected');
  completeWithoutCommit(b, 'B', 'word '.repeat(210_000) + '끝.');
  assert.equal(held('B', 'blocked'), null);
});

test('a receipt over the read limit and a task record with repeated run sections are held without writing', () => {
  const { project, pathOf } = setup({ tasks: ['A', 'B', 'C'] });
  const [a, b, c] = ['A', 'B', 'C'].map(pathOf);
  const still = () => snapshot(project, { control: true, dirs: true });
  const held = (space, name, status, reasons) => {
    const before = still();
    const out = collectOne(space, name);
    assert.deepEqual([out.exit, out.result.status, out.result.reasons], [1, status, reasons], JSON.stringify(out.result));
    assert.deepEqual(still(), before, `nothing written for ${name}`);
  };

  // A: 수신 기록의 files 항목은 결과 기록의 항목보다 크다(지문 하나 더). 결과 기록은 판독 한도 안이고 수신 기록은 넘도록
  // 이름이 긴 기록 md를 둔다. 루트에도 같은 파일을 두어 바뀌는 대상(journal)은 한도 안에 둔다. 빈 보고는 Task 기록 검사가 막는다.
  const { dir } = complete(a, 'A', { record: false });
  const extra = Array.from({ length: 2450 }, (_, index) => `r${String(index).padStart(4, '0')}-${'x'.repeat(242)}.md`);
  for (const name of extra) {
    put(path.join(dir, name), `# 보고 ${name}\n\n확인했다.\n`);
    put(path.join(taskDir(project, 'A'), name), `# 보고 ${name}\n\n확인했다.\n`);
  }
  const task = path.join(dir, 'task.md'), plain = fs.readFileSync(task, 'utf8');
  put(task, swap(plain, '| [구현](./implementation.md) |',
    `| [구현](./implementation.md) ${extra.map((name, index) => `[${index}](./${name})`).join(' ')} |`));
  const recorded = result(['result', a, ...keyArgs('A')]);
  assert.equal(recorded.result.status, 'recorded', JSON.stringify(recorded.result));
  const outbox = fs.readFileSync(path.join(a, '.memory', 'worktrees', 'outbox', `${recorded.result.resultId}.json`));
  const record = JSON.parse(outbox.toString('utf8'));
  // 수집이 쓸 수신 기록의 크기다. 루트 기록 번호와 시각만 자리를 채운다.
  const receiptSize = Buffer.byteLength(JSON.stringify({ version: 1, resultId: record.resultId, rootId: record.rootId, batchId: record.batchId,
    workspaceId: record.workspaceId, task: record.task, revision: record.revision, commitOid: record.commitOid, result: hash(outbox),
    files: record.files.map(file => ({ path: file.path, source: file.sha256, sha256: file.sha256 })),
    events: record.events.map(event => ({ date: event.date, record: event.record, sha256: event.sha256, rootRecord: 9 })),
    receivedAt: '2026-01-02T10:00:00+09:00' }, null, 2) + '\n');
  assert(outbox.length <= 1024 * 1024 && receiptSize > 1024 * 1024, `result ${outbox.length} bytes, receipt ${receiptSize} bytes`);
  held(a, 'A', 'blocked', ['record-too-large']);
  assert.deepEqual(receiptsOf(project), []);
  // 줄이기만 하면 이미 기록한 결과와 다르다. 루트에서 Revision을 먼저 올리고, 출처가 그 계약을 옮긴 뒤 줄여서 커밋 없이 다시 완료하면 수집한다.
  fs.writeFileSync(task, plain);
  held(a, 'A', 'blocked', ['changed']);
  const raised = text => swap(text, '- Blueprint Revision: 1\n', '- Blueprint Revision: 2\n'), entry = '- 2026-01-03 Revision 2: 보고를 줄인다\n';
  const rootA = path.join(taskDir(project, 'A'), 'task.md');
  fs.writeFileSync(rootA, raised(fs.readFileSync(rootA, 'utf8')) + entry);
  completeWithoutCommit(a, 'A', '바꿀 코드가 없다.');
  const renewed = raised(fs.readFileSync(task, 'utf8'));
  fs.writeFileSync(task, renewed);
  assert.equal(result(['result', a, ...keyArgs('A')]).result.status, 'recorded');
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  assert.equal(fs.readFileSync(rootA, 'utf8'), renewed + entry);
  assertCollected(project, 'A', a);

  // B: 루트 task.md에 같은 이름의 실행 상태 절이 둘이다(두 번째 절에만 루트에서 쓴 글). 어느 절을 남길지 정할 수 없다.
  complete(b, 'B');
  const rootB = path.join(taskDir(project, 'B'), 'task.md');
  const registered = fs.readFileSync(rootB, 'utf8');
  for (const section of ['## Change Log\n\n- 루트에서만 남긴 항목\n', '## Progress\n\n- 루트에서만 남긴 진행 메모\n']) {
    put(rootB, `${registered}\n${section}`);
    held(project, 'B', 'blocked', ['local-change']);
  }
  // 절을 하나로 합치고, 수집하면 출처 것으로 바뀌는 Progress의 글은 Change Log로 옮긴다.
  const moved = '- 루트에서만 남긴 진행 메모\n';
  fs.writeFileSync(rootB, registered + moved);
  assert.equal(collectOne(project, 'B').result.status, 'collected');
  assert.equal(fs.readFileSync(rootB, 'utf8'), fs.readFileSync(path.join(taskDir(b, 'B'), 'task.md'), 'utf8') + moved);
  assertCollected(project, 'B', b);

  // C: registry의 출처 공간이 prepared가 아니면 기다린다.
  complete(c, 'C');
  const registryFile = path.join(project, '.memory', 'worktrees', 'registry.json');
  const stored = fs.readFileSync(registryFile);
  const value = JSON.parse(stored.toString('utf8'));
  const spaceC = value.batches.flatMap(batch => batch.spaces).find(space => space.tasks.some(item => sameKey(item.key, T.C.key)));
  spaceC.state = 'preparing';
  fs.writeFileSync(registryFile, JSON.stringify(value, null, 2) + '\n');
  held(project, 'C', 'retry', ['not-prepared']);
  fs.writeFileSync(registryFile, stored);
  assert.equal(collectOne(project, 'C').result.status, 'collected');
  assert.deepEqual(pendingFiles(project), []);
});

test('a task history record without a usable number is held before a receipt that would stop every later collection', () => {
  for (const number of ['0', '9007199254740993']) {
    const { project, pathOf } = setup({ tasks: ['A', 'B'] });
    const file = path.join(pathOf('A'), '.memory', 'history', '2026-01-02.md');
    complete(pathOf('A'), 'A', { record: false, history: historyRecord(number, 'done', 'A') });
    const made = result(['result', pathOf('A'), ...keyArgs('A')]);
    assert.deepEqual([made.exit, made.result.status, made.result.reasons], [2, 'error', ['history-unreadable']], number);
    // 고치기 전의 도우미가 이 번호로 이미 기록한 결과다.
    const outbox = path.join(pathOf('A'), '.memory', 'worktrees', 'outbox');
    put(file, `# 2026-01-02\n\n${historyRecord(1, 'done', 'A')}`);
    assert.equal(result(['result', pathOf('A'), ...keyArgs('A')]).result.status, 'recorded');
    const [name] = fs.readdirSync(outbox), saved = JSON.parse(fs.readFileSync(path.join(outbox, name), 'utf8'));
    const lines = historyRecord(number, 'done', 'A').trimEnd();
    Object.assign(saved.events[0], { record: Number(number), sha256: hash(lines) });
    put(path.join(outbox, name), JSON.stringify(saved, null, 2) + '\n');
    put(file, `# 2026-01-02\n\n${lines}\n`);
    const before = snapshot(project, { control: true, dirs: true });
    const held = cli('collect', project, ...keyArgs('A'));
    assert.deepEqual([held.exit, held.result.status, held.result.reasons], [1, 'retry', ['history-unreadable']]);
    assert.deepEqual(snapshot(project, { control: true, dirs: true }), before);
    fs.unlinkSync(path.join(outbox, name));
    complete(pathOf('B'), 'B');
    assert.equal(collectOne(project, 'B').result.status, 'collected', 'the other task is still collected');
    put(file, `# 2026-01-02\n\n${historyRecord(1, 'done', 'A')}`);
    assert.equal(result(['result', pathOf('A'), ...keyArgs('A')]).result.status, 'recorded');
    assert.equal(collectOne(project, 'A').result.status, 'collected');
  }
});

test('a root history whose next number cannot be recorded holds the collection without writing', () => {
  const { project, pathOf } = setup({ tasks: ['A', 'B'] });
  complete(pathOf('A'), 'A');
  complete(pathOf('B'), 'B');
  const file = path.join(project, '.memory', 'history', '2026-01-03.md');
  put(file, `# 2026-01-03\n\n## [기록 ${Number.MAX_SAFE_INTEGER}] activity-decision-demo\n\n- Status: 완료\n`);
  const before = snapshot(project, { control: true, dirs: true });
  for (const name of ['A', 'B']) {
    const held = collectOne(project, name).result;
    assert.deepEqual([held.status, held.reasons], ['blocked', ['history-unreadable']], name);
  }
  assert.deepEqual(snapshot(project, { control: true, dirs: true }), before);
  // 앞서 옮긴 표시가 잘못된 번호의 기록에 있으면 그 Task만 멈춘다.
  const [event] = JSON.parse(fs.readFileSync(path.join(pathOf('A'), '.memory', 'worktrees', 'outbox',
    fs.readdirSync(path.join(pathOf('A'), '.memory', 'worktrees', 'outbox'))[0]), 'utf8')).events;
  put(file, `# 2026-01-03\n\n## [기록 0] activity-decision-demo\n\n- Collected From: ${JSON.parse(fs.readFileSync(path.join(pathOf('A'),
    '.memory', 'worktrees', 'identity.json'), 'utf8')).workspaceId} ${event.date} 기록 ${event.record} sha256:${event.sha256}\n`);
  const again = collectAll(project).result.results;
  assert.deepEqual(again.map(item => [item.status, item.reasons]), [['blocked', ['history-unreadable']], ['collected', []]]);
  fs.unlinkSync(file);
  assert.equal(collectOne(project, 'A').result.status, 'collected');
});

test('a source copy whose predecessor reference no longer resolves at the root is held even when nothing is appended', () => {
  const at = (space, name) => path.join(taskDir(space, name), 'task.md');
  // 선행은 참조식 링크로 적고 정의는 계약 절 밖(Progress)에 둔다. 정의의 경로만 다르면 계약 지문은 같다.
  const link = (text, folder) => swap(swap(text, '- []', '- [선행][link]'), '## Progress\n', `## Progress\n\n[link]: ../${folder}/task.md\n`);
  const { project, pathOf } = setup({ tasks: ['A', 'D'], prepare(dir) {
    put(at(dir, 'B'), taskDoc('B'));
    put(at(dir, 'A'), link(taskDoc('A', { status: 'pending' }), 'T02-beta'));
  } });
  const source = pathOf('A');
  complete(source, 'A', { record: false });
  put(at(source, 'A'), link(fs.readFileSync(at(source, 'A'), 'utf8'), 'T02-beta'));
  assert.equal(result(['result', source, ...keyArgs('A')]).result.status, 'recorded');
  // 준비 뒤 루트에서 선행 폴더의 이름을 바꾸고 정의도 맞췄다.
  const phase = path.dirname(taskDir(project, 'B')), root = fs.readFileSync(at(project, 'A'), 'utf8');
  fs.renameSync(taskDir(project, 'B'), path.join(phase, 'T02-renamed'));
  put(at(project, 'A'), swap(root, '../T02-beta/task.md', '../T02-renamed/task.md'));
  const before = snapshot(project, { control: true, dirs: true });
  const held = cli('collect', project, ...keyArgs('A'));
  assert.deepEqual([held.exit, held.result.status, held.result.reasons], [1, 'blocked', ['local-change']]);
  assert.deepEqual(snapshot(project, { control: true, dirs: true }), before);
  // 안내대로 결과가 가리키는 경로로 되돌리면 받는다. 다시 부르면 이미 받은 결과다.
  fs.renameSync(path.join(phase, 'T02-renamed'), taskDir(project, 'B'));
  put(at(project, 'A'), root);
  assert.equal(collectOne(project, 'A').result.status, 'collected');
  assert.equal(collectOne(project, 'A').result.status, 'duplicate');
  assert.equal(fs.readFileSync(at(project, 'A'), 'utf8'), fs.readFileSync(at(source, 'A'), 'utf8'));
});
