import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';
import { consoleEnv, restorer, shareConsole } from './helpers/worktree-lifecycle.mjs';

// 완료 결과 기록(worktrees.md의 Result) 회귀. 모든 자료는 OS 임시 폴더의 격리 저장소에서만 만든다.
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const references = path.join(repository, '.agents/skills/memory-execute/references');
const helperSource = path.join(references, 'worktrees.mjs');
const { assign, propose, provision, result, resultStatus, write } = await import(pathToFileURL(helperSource).href);

const id = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const integrationIdOf = batchId => hash(Buffer.from(`${batchId}\0integration`, 'utf8')).slice(0, 32);

const planX = '2026-01-01-demo';
const phaseId = 'P01-core';
const key = taskId => ({ planId: planX, phaseId, taskId });
// A·B·C는 서로 독립이라 각각 다른 공간에 배정된다. D는 배정하지 않는다.
const T = {
  A: { key: key('P01-T01'), slug: 'alpha', writes: ['src/a.js'] },
  B: { key: key('P01-T02'), slug: 'beta', writes: ['src/b.js'] },
  C: { key: key('P01-T03'), slug: 'gamma', writes: ['src/c.js'] },
  D: { key: key('P01-T04'), slug: 'delta', writes: ['src/d.js'] },
};
const folderOf = name => `phases/${planX}/${phaseId}/T${T[name].key.taskId.slice(-2)}-${T[name].slug}`;
const taskDir = (space, name) => path.join(space, '.memory', ...folderOf(name).split('/'));
const declare = name => ({ key: T[name].key, writes: T[name].writes, reads: [], contracts: [], integrationRequired: true });

/** 등록 때의 짧은 Task 기록이다(제안이 읽는 pending 상태). */
const pendingDoc = name => [
  `# Task: ${T[name].key.taskId} demo`, '', '## Metadata', '',
  `- Plan ID: ${planX}`, `- Phase ID: ${phaseId}`, `- Task ID: ${T[name].key.taskId}`, '- Blueprint Revision: 1', '- Commit Policy: auto', '',
  '## Status: pending', '', '## Goal', '', '결과를 만든다.', '', '## Dependencies', '', '- []', '',
  '## Workflow', '', '| Stage | Applicability | Reason / Trigger | Status | Evidence |', '| :--- | :--- | :--- | :--- | :--- |',
  '| implementation | 필수 | 구현한다. | pending | 없음 |', '',
].join('\n');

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
 * 템플릿 형식으로 모든 단계를 마친 done 기록이다. commit이 있으면 그 커밋으로 committed, null이면 커밋 없는 완료(skipped)다.
 * status·verdict·policy·revision·goal로 상태와 계약을 바꾼다.
 */
function doneDoc(name, { commit = null, status = 'done', verdict = 'ready', policy = 'auto', revision = 1, goal = '결과를 만든다.', extra = {} } = {}) {
  const k = T[name].key;
  let text = templateBlock;
  text = swap(text, '# Task: T01 {작업명}', `# Task: ${k.taskId} demo`);
  text = swap(text, '- Plan ID: YYYY-MM-DD-feature', `- Plan ID: ${k.planId}`);
  text = swap(text, '- Phase ID: P01-phase', `- Phase ID: ${k.phaseId}`);
  text = swap(text, '- Task ID: P01-T01', `- Task ID: ${k.taskId}`);
  text = swap(text, '- Blueprint Revision: 1', `- Blueprint Revision: ${revision}`);
  text = swap(text, '- Commit Policy: auto', `- Commit Policy: ${policy}`);
  text = swap(text, '## Status: pending', `## Status: ${status}`);
  text = swap(text, /^## Goal\n\n.*$/m, `## Goal\n\n${goal}`);
  text = swap(text, /^## Dependencies\n\n.*$/m, '## Dependencies\n\n- []');
  const rows = [
    '| reference | 해당 없음 | 조사 근거가 이미 있음 | skipped | 없음 |',
    '| design-guide-update | 필수 | 정본 계약 반영 | passed | [설계 반영](./design-guide-update.md) |',
    '| implementation | 필수 | 구현 | passed | [구현](./implementation.md)' + (extra.implementation ?? '') + ' |',
    '| review | 필수 | 판정 기준이 바뀐다. ' + judgment + ' | passed | [리뷰](./review.md)' + (extra.review ?? '') + ' |',
    '| review-action | 필요 시 | actionable finding 발생 | skipped | finding 없음 |',
    '| test | 필수 | 완료 조건 검증 | passed | [테스트](./test.md) |',
    '| guide-update | 필요 시 | 공유 안내 영향 | skipped | 영향 없음 |',
    '| refactor | 해당 없음 | 정리 요청 없음 | skipped | 없음 |',
    '| commit-check | 필수 | Git 변경 | passed | [Completion Check](#completion-check). ready |',
    commit ? '| commit | 필요 시 | auto 정책과 실제 변경 | passed | [커밋](./commit.md) |'
      : '| commit | 필요 시 | 바꿀 파일이 없어 커밋하지 않았다. | skipped | 없음 |',
  ];
  text = swap(text, /(\| Stage \| Applicability \| Reason \/ Trigger \| Status \| Evidence \|\n\|[^\n]*\n)(?:\|[^\n]*\n)+/,
    (match, head) => head + rows.join('\n') + '\n');
  text = swap(text, /^\| \{완료 조건\(예: AC1\)\} \|.*$/m, '| AC1 | 명령 | 저장소 root | 통과 |\n| AC2 | 명령 | 저장소 root | 통과 |');
  text = swap(text, /^- Validation Map:.*$/m, '- Validation Map:\n' +
    ['AC1', 'AC2'].map(id => '  - 검증: ' + id + ' · 결과: pass · 근거: [테스트](./test.md) · 예외: 없음').join('\n'));
  text = swap(text, /^- Review Snapshot Match:.*$/m, '- Review Snapshot Match: ' +
    (commit ? '대조 1개 · 불일치 없음 · 리뷰 밖 없음 · 예외 없음' : '해당 없음(커밋 없음)'));
  text = swap(text, '- Verdict: pending', `- Verdict: ${verdict}`);
  text = swap(text, '- Staging: 아직 수행하지 않음', commit ? '- Staging: 명시 후보 1개' : '- Staging: 해당 없음(커밋 없음)');
  if (!commit) text = swap(text, /^- Working File Cleanup: .*$/m, '- Working File Cleanup: 지운 것 없음. 남긴 것 없음. 끊긴 링크 없음.');
  text = swap(text, /^- Commit Status: pending .*$/m, `- Commit Status: ${commit ? 'committed' : 'skipped'}`);
  text = swap(text, '- Commit Hash: 없음', `- Commit Hash: ${commit ?? '없음'}`);
  return swap(text, '- Resume Stage: {첫 적용 단계}', '- Resume Stage: 없음');
}

/** 기록 md와 증거다. null인 항목은 만들지 않는다. */
const reportFiles = (commit, changes = {}) => ({
  'design-guide-update.md': '# 설계 반영\n\n실행 결과를 확인했다.\n',
  'implementation.md': '# 구현\n\n실행 결과를 확인했다. [요약](./evidence/summary.json)\n',
  'test.md': '# 테스트\n\n실행 결과는 `evidence/results.txt`에 있다. ![화면](./captures/shot.png)\n다른 Task의 [보고](../T09-other/test.md)와 `../T09-other/evidence/x.txt`는 그 Task가 다룬다.\n',
  'review.md': '# 리뷰\n\n## Review Inputs\n\n1단계 요청: 2026-12-10T10:00:05+09:00 · 보류: 없음\n최초 대상: Revision 1\n',
  ...(commit ? { 'commit.md': '# 커밋\n\n## Working File Cleanup\n\n- 지운 것: work/commit-intent.json\n' } : {}),
  'evidence/summary.json': '{"passed":3}\n',
  'evidence/results.txt': 'pass 3\n',
  'evidence/uncited.txt': '인용하지 않은 파일\n',
  'captures/shot.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]),
  'work/note.txt': '재개 메모\n',
  ...changes,
});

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

before(() => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const base = fs.realpathSync.native(ownedTemp(path.join(parent, 'grill-worktree-completion-')));
  const globalConfig = path.join(base, 'global.gitconfig');
  put(globalConfig, '');
  const env = consoleEnv(isolatedEnv(globalConfig), base);
  if (process.platform === 'win32') shareConsole();
  // 같은 프로세스에서 부르는 도우미도 사용자 Git 설정을 읽지 않게 한다(이 테스트 프로세스 전용).
  for (const name of Object.keys(process.env)) if (/^GIT_/i.test(name)) delete process.env[name];
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig });
  fx = { base, env, git: makeGit(env), requests: path.join(base, 'requests'), counter: 0, restored: restorer(base) };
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

/** 제어 폴더가 없는 새 저장소와 pending Task 기록이다. baseTask가 있으면 그 Task의 trailer를 단 커밋을 기준에 미리 둔다. */
function newProject(baseTask = null) {
  const dir = path.join(fx.base, `repo${++fx.counter}`);
  fs.mkdirSync(dir);
  fx.git(dir, 'init', '-q');
  put(path.join(dir, '.gitignore'), '/.memory/\n');
  put(path.join(dir, 'README.md'), 'fixture\n');
  fx.git(dir, 'add', '.gitignore', 'README.md');
  fx.git(dir, 'commit', '-q', '-m', 'init');
  if (baseTask) commitTask(dir, baseTask);
  const memory = path.join(dir, '.memory');
  put(path.join(memory, 'current.md'), '# Current Context\n\n## Active Task\n\n없음\n');
  put(path.join(memory, 'plans', `${planX}.md`), `# Plan\n\n- Plan ID: ${planX}\n`);
  put(path.join(memory, 'phases', planX, phaseId, 'phase.md'), '# Phase: P01 core\n');
  for (const name of Object.keys(T)) put(path.join(taskDir(dir, name), 'task.md'), pendingDoc(name));
  return dir;
}

/** 제안 → 승인한 배정 → 준비까지 한 저장소다. 입력을 바꾸지 않은 준비는 한 번만 하고, 검사마다 그 처음 상태로 되돌린다. */
const setup = options => options ? prepared(options) : fx.restored('default', () => prepared({}));

/** 새 저장소에서 제안 → 승인한 배정 → 준비까지 한다. root면 첫 공간을 루트가 맡는다. prepare는 제안 전에 루트 기록을 바꾼다. */
function prepared({ root = false, baseTask = null, prepare }) {
  const project = newProject(baseTask);
  prepare?.(project);
  const batchId = id();
  const rootId = id();
  const proposal = { batchId, base: 'main', generated: [], tasks: ['A', 'B', 'C'].map(declare) };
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
  const provided = provision(['provision', project, requestFile({ version: 1, operationId: id(), batchId, fingerprint: checked.result.fingerprint })]);
  assert.equal(provided.result.status, 'prepared', JSON.stringify(provided.result));
  const registry = JSON.parse(fs.readFileSync(path.join(project, '.memory', 'worktrees', 'registry.json'), 'utf8'));
  const stored = registry.batches.find(batch => batch.batchId === batchId);
  const spaceOf = name => stored.spaces.find(space => space.tasks.some(task => sameKey(task.key, T[name].key)));
  return { root: project, project, batchId, rootId, spaceOf, integration: stored.spaces.at(-1).path };
}

const sameKey = (a, b) => a.planId === b.planId && a.phaseId === b.phaseId && a.taskId === b.taskId;

/** Task 커밋이다. 마지막 trailer 블록에 Plan·Phase·Task를 둔다. trailers로 바꿀 수 있다. */
function commitTask(space, name, trailers) {
  const file = T[name].writes[0];
  put(path.join(space, ...file.split('/')), `// ${name} ${id()}\n`);
  fx.git(space, 'add', '--', file);
  const k = T[name].key;
  fx.git(space, 'commit', '-q', '-m', `feat: ${name}`, '-m', trailers ?? `Plan: ${k.planId}\nPhase: ${k.phaseId}\nTask: ${k.taskId}`);
  return headOf(space);
}

/** history 기록 하나다. 링크는 history 폴더에서 이 Task 기록을 가리킨다. */
const historyRecord = (number, kind, name, link = `../${folderOf(name)}/task.md`) =>
  `## [기록 ${number}] task-${kind}-${planX}-${T[name].key.taskId}\n\n- Checked At: 2026-01-02T10:00:00+09:00\n` +
  `- Task: [${T[name].key.taskId}](${link})\n- Result: 기록\n- Evidence: 없음\n- Status: 완료\n`;

/**
 * 공간에서 Task를 완료 처리까지 마친 상태로 만든다: 커밋(또는 커밋 없음), done 기록과 보고·증거, history, current.
 * 공간의 history·current는 이 함수가 새로 쓴다.
 */
function complete(space, name, { commit = true, policy = 'auto', files = {}, history, current, doc = {} } = {}) {
  const oid = commit ? commitTask(space, name) : null;
  const dir = taskDir(space, name);
  put(path.join(dir, 'task.md'), doneDoc(name, { commit: oid, policy, ...doc }));
  for (const [name2, content] of Object.entries(reportFiles(oid, files))) if (content !== null) put(path.join(dir, ...name2.split('/')), content);
  const memory = path.join(space, '.memory');
  put(path.join(memory, 'history', '2026-01-02.md'),
    history ?? `# 2026-01-02\n\n${historyRecord(1, 'registered', name)}\n${historyRecord(2, 'done', name)}`);
  put(path.join(memory, 'current.md'), current ?? '# Current Context\n\n## Active Task\n\n없음\n');
  return { oid, dir };
}

const run = (space, name) => result(['result', space, ...Object.values(T[name].key)]);
const outboxOf = space => {
  const folder = path.join(space, '.memory', 'worktrees', 'outbox');
  return fs.existsSync(folder) ? fs.readdirSync(folder).sort() : [];
};
const recordOf = (space, resultId) => fs.readFileSync(path.join(space, '.memory', 'worktrees', 'outbox', `${resultId}.json`));
const controlEntries = space => fs.readdirSync(path.join(space, '.memory', 'worktrees')).sort();
/** 공간의 `.memory`에 있는 모든 파일(제어 폴더 포함)의 지문이다. */
const memoryFiles = space => Object.fromEntries(fs.readdirSync(path.join(space, '.memory'), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name)).sort()
  .map(file => [path.relative(space, file), hash(fs.readFileSync(file))]));

/** 대소문자를 구분하는 폴더를 만든다. Windows는 폴더별 설정을 켠다. */
function caseSensitiveFolder(folder) {
  fs.mkdirSync(folder, { recursive: true });
  if (process.platform === 'win32') spawnSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', folder, 'enable'], { windowsHide: true });
}

function expectBlocked(out, reasons, issues = []) {
  assert.deepEqual(out.result, { status: 'blocked', reasons, resultId: null, operation: null, issues }, JSON.stringify(out.result));
  assert.equal(out.exit, 1);
}

/** 실행 파일로 부른다. 출력은 JSON 한 줄이어야 한다. 끝나지 않으면 timeout(ms) 뒤에 멈추고 실패한다. */
function cliWith({ node = [], env = {}, timeout = 120000 }, ...args) {
  const out = spawnSync(process.execPath, [...node, helperSource, ...args],
    { cwd: fx.base, env: { ...fx.env, ...env }, encoding: 'utf8', windowsHide: true, timeout });
  assert.ifError(out.error);
  const lines = out.stdout.split('\n');
  assert.equal(lines.length, 2, 'one JSON line: ' + out.stdout + out.stderr);
  return { exit: out.status, result: JSON.parse(lines[0]) };
}
const cli = (...args) => cliWith({}, ...args);

// 실행 파일보다 먼저 같은 프로세스에서 2만 자를 길이의 제곱으로 훑어 기준(unit)을 재고, 끝날 때 그 뒤로 쓴 CPU 시간(spent)과 함께 적는다.
const meter = 'data:text/javascript,' + encodeURIComponent(`
import fs from 'node:fs';
const cpu = () => { const { user, system } = process.cpuUsage(); return user + system; };
const started = cpu();
/a*b/.test('a'.repeat(20_000));
const ready = cpu();
process.on('exit', () => fs.writeFileSync(process.env.METER_FILE, JSON.stringify({ unit: ready - started, spent: cpu() - ready })));
`);

/**
 * 긴 입력을 실행 파일로 부르고, 쓴 CPU 시간이 기준의 50배를 넘지 않는지 본다. 걸린 시간을 재면 바쁘거나 느린 컴퓨터에서 흔들리지만,
 * 기준은 같은 프로세스에서 재므로 함께 늘어난다. 지금 판독은 기준의 15배 안쪽이고, 길이의 제곱이 걸리는 판독은 백 배를 넘는다.
 * 5분은 그런 판독이 끝나기를 다 기다리지 않으려는 값이다.
 */
function cliInTime(...args) {
  const file = path.join(fx.base, `meter${++fx.counter}.json`);
  const out = cliWith({ node: ['--import', meter], env: { METER_FILE: file }, timeout: 300000 }, ...args);
  const { unit, spent } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert(spent <= 50 * unit, `${(spent / unit).toFixed(0)} times the base of ${(unit / 1e6).toFixed(2)} s`);
  return out;
}

/** 이름마다 글을 근거 파일로 둔다. secrets만 비밀로 걸리고, others만 두면 모두 기록된다. */
function checkForms(space, name, secrets, others) {
  const { held, recorded } = recordChecks(space, name);
  for (const [file, content] of Object.entries({ ...secrets, ...others })) put(path.join(taskDir(space, name), 'evidence', file), content + '\n');
  const cite = files => Object.keys(files).map(file => `[값](./evidence/${file})\n`).join('');
  held(cite({ ...secrets, ...others }), Object.keys(secrets).sort().map(file => ({ reason: 'secret', path: `evidence/${file}` })));
  const cited = recorded(cite(others)).files.map(item => item.path);
  assert.deepEqual(Object.keys(others).filter(file => !cited.includes(`evidence/${file}`)), []);
}
// 실제 비밀이 아닌 합성 값이다(조각을 잇는다). 비밀 이름을 붙이지 않아 다른 규칙이 대신 잡지 않는다.
const letters = count => 'Zq8xLm2Pw7rTk3VnHd5w'.repeat(6).slice(0, count);
const token = (prefix, count) => [prefix, letters(count)].join('');
const jwtOf = (head, body, tail = '.k3Vn') => ['ey', 'J', head, '.', body, tail].join('');
const urlOf = (user, value, scheme = 'https') => [scheme, '://', user, ':', value, '@db.invalid/x'].join('');
const header = (scheme, count = 8) => [scheme, ' ', letters(count)].join('');
/**
 * 완료한 Task의 test.md 끝에 글을 더해 result를 실행하고 test.md를 되돌린다. held는 files 보류와 그 issues를 대조한다.
 * recorded는 기록된 결과를 돌려주고, 다음 경우가 같은 결과 ID와 부딪치지 않게 outbox를 지운다.
 */
function recordChecks(space, name) {
  const test = path.join(taskDir(space, name), 'test.md');
  const base = fs.readFileSync(test, 'utf8');
  const resultWith = text => {
    put(test, base + text);
    const out = run(space, name);
    put(test, base);
    return out;
  };
  const held = (text, expected) => {
    const out = resultWith(text);
    expectBlocked(out, ['files'], expected);
    return out;
  };
  const recorded = text => {
    const out = resultWith(text);
    assert.equal(out.result.status, 'recorded', JSON.stringify(out.result));
    const record = JSON.parse(recordOf(space, out.result.resultId));
    fs.rmSync(path.join(space, '.memory', 'worktrees', 'outbox'), { recursive: true });
    return record;
  };
  return { held, recorded };
}

// ---------------------------------------------------------------------------------------------------------------------

test('without a control folder, with bad arguments or outside the assignment nothing is recorded', () => {
  const plain = newProject();
  for (const out of [result(['result', plain, planX, phaseId, 'P01-T01']), cli('result', plain, planX, phaseId, 'P01-T01')]) {
    expectBlocked(out, ['not-managed']);
  }
  assert.deepEqual(resultStatus(['result-status', plain]).result, { status: 'blocked', reasons: ['not-managed'], results: [] });
  for (const args of [['result', plain, planX, phaseId], ['result', 'relative', planX, phaseId, 'P01-T01'], ['result', plain, planX, phaseId, ' P01-T01'],
    ['result', plain, planX, phaseId, ''], ['inspect', plain, planX, phaseId, 'P01-T01']]) {
    const out = result(args);
    assert.deepEqual([out.exit, out.result.status, out.result.reasons], [2, 'error', ['usage']], JSON.stringify(args));
  }
  assert.equal(fs.existsSync(path.join(plain, '.memory', 'worktrees')), false);

  const fx1 = setup();
  const a = fx1.spaceOf('A').path;
  // 다른 공간의 Task와 배정하지 않은 Task. 통합 공간은 준비 단계가 만들지 않아 여기서는 판별 분기(integration-space)를 실행하지 않는다.
  expectBlocked(run(a, 'B'), ['not-assigned']);
  expectBlocked(run(a, 'D'), ['not-assigned']);
  // 루트가 참여하지 않으면 루트의 Task는 배정 밖이다.
  expectBlocked(run(fx1.project, 'A'), ['not-assigned']);
  assert.deepEqual(outboxOf(a), []);
  assert.equal(fs.existsSync(path.join(a, '.memory', 'worktrees', 'writer.lock')), false);
});

test('result holds worker markers, invalid validation maps and review records even when the task claims done', () => {
  const { spaceOf } = setup();
  const space = spaceOf('A').path;
  const { dir } = complete(space, 'A');
  const file = path.join(dir, 'task.md');
  const valid = fs.readFileSync(file, 'utf8');
  const row = valid.split('\n').find(line => line.includes('검증: AC2 · 결과: pass'));
  assert(row);
  const worker = '- Implementation Worker: w82 · 쓰기 src/b.js · 입력 spec/b · 출력 tmp/b · 조회 호스트 예약 w82';
  for (const bad of [
    swap(valid, '## Progress', '## Progress\n\n' + worker + '\n- Implementation Worker: w81 · 쓰기 src/a.js · 입력 spec/a · 출력 tmp/a · 조회 호스트 예약 w81'),
    swap(valid, '## Progress', '## Progress\n\n' + worker),
    swap(valid, row, ''),
    swap(valid, row, row + '\n' + row),
    swap(valid, row, row.replace('결과: pass', '결과: fail')),
    swap(valid, row, row.replace('결과: pass', '결과: 미실행')),
    swap(valid, row, row.replace('./test.md', './missing.md')),
    swap(valid, /^- Review Snapshot Match: .*$/m, '- Review Snapshot Match: 대조함'),
    swap(valid, /^- Review Snapshot Match: .*$/m, ''),
  ]) {
    put(file, bad);
    expectBlocked(run(space, 'A'), ['record-check']);
    assert.deepEqual(outboxOf(space), []);
    assert.equal(fs.readFileSync(file, 'utf8'), bad);
  }
  // 작업 폴더 안의 임시 사본만 바꾼다. 첫 판독 뒤 다른 유효한 버전이 되거나 검사 뒤
  // 근거 목록에서 사라지면 결과가 없어야 하고, 복원한 뒤에는 다시 기록할 수 있어야 한다.
  const change = 'data:text/javascript,' + encodeURIComponent(`
    import fs from 'node:fs';
    const stat = fs.lstatSync;
    fs.lstatSync = (target, ...args) => {
      if (target === process.env.AT_STEP) {
        fs.lstatSync = stat;
        const file = process.env.TASK_COPY;
        if (process.env.MOVE_COPY) fs.renameSync(file, file + '.saved');
        else fs.appendFileSync(file, '\\n');
      }
      return stat(target, ...args);
    };
  `);
  const changed = (at, move) => cliWith({
    node: ['--import', change], env: { AT_STEP: at, TASK_COPY: file, MOVE_COPY: move ? '1' : '' },
  }, 'result', space, ...Object.values(T.A.key));
  put(file, valid);
  expectBlocked(changed(path.join(references, 'check-task-record.mjs'), false), ['record-check']);
  assert.equal(fs.readFileSync(file, 'utf8'), valid + '\n');
  assert.deepEqual(outboxOf(space), []);
  put(file, valid);
  expectBlocked(changed(path.join(dir, 'work', 'commit-intent.json'), true), ['record-check']);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(outboxOf(space), []);
  fs.renameSync(file + '.saved', file);
  assert.equal(run(space, 'A').result.status, 'recorded');
});

test('only a fully completed task is recorded: unfinished results and pending completion steps are held', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  // pending과 ready만 있는 Task는 done이 아니다.
  expectBlocked(run(a, 'A'), ['not-done']);
  put(path.join(taskDir(a, 'A'), 'task.md'), doneDoc('A', { status: 'in_progress' }));
  expectBlocked(run(a, 'A'), ['not-done']);

  const { dir } = complete(a, 'A');
  const intent = path.join(dir, 'work', 'commit-intent.json');
  put(intent, '{}\n');
  expectBlocked(run(a, 'A'), ['intent-open']);
  fs.rmSync(intent);
  // done인데 Verdict가 ready가 아니면 완료 근거와 Task 기록 검사가 모두 걸린다.
  const doneText = fs.readFileSync(path.join(dir, 'task.md'), 'utf8');
  put(path.join(dir, 'task.md'), doneText.replace('- Verdict: ready', '- Verdict: pending'));
  expectBlocked(run(a, 'A'), ['evidence-missing', 'record-check']);
  // 끝나지 않은 단계가 있으면 Task 기록 검사가 막는다.
  put(path.join(dir, 'task.md'), doneText.replace('| test | 필수 | 완료 조건 검증 | passed |', '| test | 필수 | 완료 조건 검증 | running |'));
  expectBlocked(run(a, 'A'), ['record-check']);
  put(path.join(dir, 'task.md'), doneText);
  // 완료 기록이 없거나 다른 Task를 가리키면 history-missing, current가 아직 이 Task면 pointer-pending.
  const memory = path.join(a, '.memory');
  put(path.join(memory, 'history', '2026-01-02.md'), `# 2026-01-02\n\n${historyRecord(1, 'done', 'A', `../${folderOf('B')}/task.md`)}`);
  put(path.join(memory, 'current.md'), `# Current Context\n\n## Active Task\n\n- [A](./${folderOf('A')}/task.md)\n`);
  expectBlocked(run(a, 'A'), ['history-missing', 'pointer-pending']);
  put(path.join(memory, 'history', '2026-01-02.md'), `# 2026-01-02\n\n${historyRecord(1, 'done', 'A')}\n${historyRecord(2, 'done', 'A')}`);
  put(path.join(memory, 'current.md'), '# Current Context\n\n## Active Task\n\n- [끊긴 링크](./%E0%A4%A.md)\n');
  expectBlocked(run(a, 'A'), ['history-missing', 'pointer-pending']);
  assert.deepEqual(outboxOf(a), []);
});

test('commit evidence must name the task in its trailers, have one parent and be on the space HEAD', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  const k = T.A.key;
  const wrong = commitTask(a, 'A', `Plan: ${k.planId}\nPhase: ${k.phaseId}\nTask: P01-T09`);
  const { dir } = complete(a, 'A', { commit: false });
  const asCommitted = oid => put(path.join(dir, 'task.md'), doneDoc('A', { commit: oid }));
  asCommitted(wrong);
  put(path.join(dir, 'commit.md'), reportFiles(true)['commit.md']);
  expectBlocked(run(a, 'A'), ['commit-mismatch']);
  const doubled = commitTask(a, 'A', `Plan: ${k.planId}\nPhase: ${k.phaseId}\nTask: ${k.taskId}\nTask: ${k.taskId}`);
  asCommitted(doubled);
  expectBlocked(run(a, 'A'), ['commit-mismatch']);
  // HEAD에서 떨어진 커밋(브랜치를 되돌린 경우)은 head-missing이다.
  const good = commitTask(a, 'A');
  fx.git(a, 'reset', '-q', '--hard', 'HEAD~1');
  asCommitted(good);
  expectBlocked(run(a, 'A'), ['head-missing']);
  // 병합 커밋은 부모가 둘이라 기록하지 않는다.
  const branch = fx.git(a, 'symbolic-ref', '--short', 'HEAD').trim();
  fx.git(a, 'checkout', '-q', '-b', 'side', 'HEAD~1');
  put(path.join(a, 'src', 'side.js'), '// side\n');
  fx.git(a, 'add', '--', 'src/side.js');
  fx.git(a, 'commit', '-q', '-m', 'side');
  fx.git(a, 'checkout', '-q', branch);
  fx.git(a, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  fx.git(a, 'commit', '-q', '-m', 'merge', '-m', `Plan: ${k.planId}\nPhase: ${k.phaseId}\nTask: ${k.taskId}`);
  assert.equal(fx.git(a, 'show', '-s', '--format=%P', 'HEAD').trim().split(' ').length, 2);
  asCommitted(headOf(a));
  expectBlocked(run(a, 'A'), ['commit-unsupported']);
  assert.deepEqual(outboxOf(a), []);
});

test('a completed code task is recorded once with its verified commit, base and evidence list', () => {
  const { spaceOf, rootId, batchId } = setup();
  const space = spaceOf('A');
  const a = space.path;
  const { oid, dir } = complete(a, 'A');
  const parent = fx.git(a, 'rev-parse', `${oid}^`).trim();
  const before = controlEntries(a);
  const out = cli('result', a, ...Object.values(T.A.key));
  assert.equal(out.exit, 0, JSON.stringify(out.result));
  assert.equal(out.result.status, 'recorded');
  assert.match(out.result.resultId, /^[0-9a-f]{64}$/);
  assert.deepEqual(controlEntries(a), [...before, 'outbox'].sort(), 'only the outbox folder is added');
  assert.deepEqual(outboxOf(a), [`${out.result.resultId}.json`]);
  const bytes = recordOf(a, out.result.resultId);
  const record = JSON.parse(bytes);
  assert.deepEqual(Object.keys(record), ['version', 'resultId', 'rootId', 'batchId', 'workspaceId', 'task', 'revision', 'contractHash',
    'integrationRequired', 'commitOid', 'fromOid', 'noCommitReason', 'files', 'events']);
  assert.equal(bytes.toString('utf8'), JSON.stringify(record, null, 2) + '\n');
  assert.equal(record.resultId, hash(Buffer.from(JSON.stringify(['prj-memory-result', 1, rootId, batchId, space.workspaceId,
    planX, phaseId, 'P01-T01', 1, oid, null]), 'utf8')));
  assert.deepEqual([record.version, record.rootId, record.batchId, record.workspaceId, record.task, record.revision],
    [1, rootId, batchId, space.workspaceId, T.A.key, 1]);
  assert.match(record.contractHash, /^[0-9a-f]{64}$/);
  assert.deepEqual([record.integrationRequired, record.commitOid, record.fromOid, record.noCommitReason], [true, oid, parent, null]);
  // 기록 md와 인용한 증거만 든다. work/, 인용하지 않은 파일, 다른 Task의 보고는 넣지 않는다.
  const fileOf = relative => fs.readFileSync(path.join(dir, ...relative.split('/')));
  const expected = [['captures/shot.png', 'capture'], ['commit.md', 'report'], ['design-guide-update.md', 'report'],
    ['evidence/results.txt', 'evidence'], ['evidence/summary.json', 'evidence'], ['implementation.md', 'report'], ['review.md', 'report'],
    ['task.md', 'task'], ['test.md', 'report']].map(([relative, purpose]) =>
    ({ path: relative, purpose, bytes: fileOf(relative).length, sha256: hash(fileOf(relative)) }));
  assert.deepEqual(record.files, expected);
  const historyText = fs.readFileSync(path.join(a, '.memory', 'history', '2026-01-02.md'), 'utf8');
  const blocks = historyText.split(/(?=^## \[기록 )/m).slice(1).map(block => block.replace(/\n+$/, ''));
  assert.deepEqual(record.events, [
    { record: 1, date: '2026-01-02', title: `task-registered-${planX}-P01-T01`, sha256: hash(Buffer.from(blocks[0], 'utf8')) },
    { record: 2, date: '2026-01-02', title: `task-done-${planX}-P01-T01`, sha256: hash(Buffer.from(blocks[1], 'utf8')) },
  ]);
  // 기록은 Task 기록·history·current와 Git을 바꾸지 않는다.
  assert.equal(fs.readFileSync(path.join(a, '.memory', 'history', '2026-01-02.md'), 'utf8'), historyText);
  assert.equal(headOf(a), oid);
});

test('a retry gives the same record, and the status report finds unrecorded and changed results', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  const listed = () => resultStatus(['result-status', a]);
  assert.deepEqual(listed().result.results.map(item => item.state), ['pending']);
  const { dir } = complete(a, 'A');
  const unrecorded = listed();
  assert.equal(unrecorded.exit, 0);
  assert.equal(unrecorded.result.status, 'listed');
  assert.deepEqual(unrecorded.result.results.map(item => [item.state, item.key]), [['unrecorded', T.A.key]]);
  const first = run(a, 'A');
  assert.equal(first.result.status, 'recorded');
  assert.equal(unrecorded.result.results[0].resultId, first.result.resultId, 'the status report names the same result ID');
  const bytes = recordOf(a, first.result.resultId);
  for (let attempt = 0; attempt < 2; attempt++) {
    const again = run(a, 'A');
    assert.deepEqual([again.exit, again.result.status, again.result.resultId], [0, 'exists', first.result.resultId]);
  }
  assert.deepEqual(recordOf(a, first.result.resultId), bytes);
  assert.deepEqual(listed().result.results.map(item => item.state), ['recorded']);

  // 기록한 뒤 인용 증거가 바뀌면 같은 ID의 다른 내용이다. 기록을 바꾸지 않는다.
  put(path.join(dir, 'evidence', 'summary.json'), '{"passed":4}\n');
  const changed = run(a, 'A');
  assert.deepEqual([changed.exit, changed.result.status, changed.result.reasons, changed.result.resultId],
    [1, 'conflict', ['conflict'], first.result.resultId]);
  assert.deepEqual(recordOf(a, first.result.resultId), bytes);
  assert.deepEqual(listed().result.results.map(item => item.state), ['changed']);
  put(path.join(dir, 'evidence', 'summary.json'), '{"passed":3}\n');
  assert.deepEqual(listed().result.results.map(item => item.state), ['recorded']);

  // 같은 커밋인데 Revision이 다르면 같은 Task·커밋의 다른 결과다. 다시 연 Task의 새 커밋은 새 기록이다.
  const text = fs.readFileSync(path.join(dir, 'task.md'), 'utf8');
  put(path.join(dir, 'task.md'), text.replace('- Blueprint Revision: 1', '- Blueprint Revision: 2'));
  const clash = run(a, 'A');
  assert.deepEqual([clash.result.status, clash.result.reasons], ['conflict', ['conflict']]);
  assert.notEqual(clash.result.resultId, first.result.resultId);
  assert.deepEqual(listed().result.results.map(item => item.state), ['conflict']);
  const reopened = commitTask(a, 'A');
  put(path.join(dir, 'task.md'), doneDoc('A', { commit: reopened, revision: 2 }));
  const next = run(a, 'A');
  assert.equal(next.result.status, 'recorded');
  assert.deepEqual(outboxOf(a), [`${first.result.resultId}.json`, `${next.result.resultId}.json`].sort());
  assert.deepEqual(recordOf(a, first.result.resultId), bytes, 'the earlier record is kept');
});

test('a result record over the read limit is held before the outbox is compared or written, and one at the limit is recorded', () => {
  // B는 A의 뒤 Task라 같은 공간에 배정된다.
  const afterA = text => swap(text, '## Dependencies\n\n- []', `## Dependencies\n\n- [${T.A.key.taskId}](../${path.basename(folderOf('A'))}/task.md)`);
  const { spaceOf } = setup({ prepare: project => put(path.join(taskDir(project, 'B'), 'task.md'), afterA(pendingDoc('B'))) });
  const space = spaceOf('A').path;
  assert.equal(spaceOf('B').path, space);
  complete(space, 'A');
  const first = run(space, 'A');
  assert.equal(first.result.status, 'recorded', JSON.stringify(first.result));
  complete(space, 'B', { commit: false, history: '# 2026-01-02\n\n' +
    [historyRecord(1, 'registered', 'A'), historyRecord(2, 'done', 'A'), historyRecord(3, 'done', 'B')].join('\n') });
  // 커밋 없는 완료의 사유 글은 결과 기록에 그대로 들어간다. 그 길이로 기록의 크기를 바이트 단위로 맞춘다.
  const task = path.join(taskDir(space, 'B'), 'task.md');
  const text = afterA(fs.readFileSync(task, 'utf8'));
  const withReason = length => put(task, swap(text, '바꿀 파일이 없어 커밋하지 않았다.', 'word '.repeat(length / 5 + 1).slice(0, length - 1) + '.'));
  const states = () => resultStatus(['result-status', space]).result.results?.map(item => [item.key.taskId, item.state, item.reasons]);
  const tooLarge = () => {
    const before = memoryFiles(space);
    expectBlocked(run(space, 'B'), ['record-too-large']);
    assert.deepEqual(memoryFiles(space), before, 'nothing written');
  };
  const limit = 1024 * 1024, length = limit - 8000;
  withReason(length);
  const under = run(space, 'B');
  assert.equal(under.result.status, 'recorded', JSON.stringify(under.result));
  const atLimit = length + limit - recordOf(space, under.result.resultId).length;
  fs.rmSync(path.join(space, '.memory', 'worktrees', 'outbox', `${under.result.resultId}.json`));

  // 1바이트 넘으면 쓰지 않는다. 같은 공간의 다른 Task와 결과 상태는 계속 동작한다.
  withReason(atLimit + 1);
  tooLarge();
  assert.deepEqual(states(), [['P01-T01', 'recorded', []], ['P01-T02', 'held', ['record-too-large']]]);
  const again = run(space, 'A');
  assert.deepEqual([again.result.status, again.result.resultId], ['exists', first.result.resultId]);
  // 한도와 같으면 기록하고, 그 기록을 다시 읽는다.
  withReason(atLimit);
  const recorded = run(space, 'B');
  assert.equal(recorded.result.status, 'recorded', JSON.stringify(recorded.result));
  assert.equal(recordOf(space, recorded.result.resultId).length, limit);
  assert.deepEqual(states(), [['P01-T01', 'recorded', []], ['P01-T02', 'recorded', []]]);
  // 크기는 outbox와 대조하기 전에 본다. 대조했다면 사유만 바뀐 같은 Task의 기록이라 conflict다.
  withReason(atLimit + 1);
  tooLarge();
});

test('a no-commit completion records its reason and whether code remains to integrate', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  complete(a, 'A', { commit: false });
  const out = run(a, 'A');
  assert.equal(out.result.status, 'recorded', JSON.stringify(out.result));
  const record = JSON.parse(recordOf(a, out.result.resultId));
  assert.deepEqual([record.integrationRequired, record.commitOid, record.fromOid, record.noCommitReason],
    [false, null, null, '바꿀 파일이 없어 커밋하지 않았다.']);
  assert.equal(record.files.some(item => item.path === 'commit.md'), false);

  // 사용자 지시로 커밋하지 않고 변경을 남긴 완료(none)는 통합할 코드가 남는다.
  const b = spaceOf('B').path;
  complete(b, 'B', { commit: false, policy: 'none' });
  const kept = run(b, 'B');
  assert.equal(kept.result.status, 'recorded', JSON.stringify(kept.result));
  assert.equal(JSON.parse(recordOf(b, kept.result.resultId)).integrationRequired, true);
  // check_only는 완료 정책이 아니다.
  const c = spaceOf('C').path;
  complete(c, 'C', { commit: false, policy: 'check_only' });
  assert.deepEqual(run(c, 'C').result.reasons, ['evidence-missing']);
});

test('the evidence list is held for missing, aliased, linked, over-budget or secret-looking evidence', t => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  const { dir } = complete(a, 'A');
  const files = issues => ({ status: 'blocked', reasons: ['files'], resultId: null, operation: null, issues });
  const test = path.join(dir, 'test.md');
  const base = fs.readFileSync(test, 'utf8');
  const withTest = (text, expected) => {
    put(test, base + text);
    const out = run(a, 'A');
    assert.deepEqual(out.result, files(expected), JSON.stringify(out.result));
    put(test, base);
  };
  // 링크로 인용한 증거가 없으면 missing. 경로 언급만 있고 파일이 없으면 인용이 아니다.
  withTest('[없음](./evidence/gone.txt)\n', [{ reason: 'missing', path: 'evidence/gone.txt' }]);
  put(test, base + '`evidence/gone.txt`는 지웠다.\n');
  { const out = run(a, 'A'); assert.equal(out.result.status, 'recorded', JSON.stringify(out.result)); }
  fs.rmSync(path.join(a, '.memory', 'worktrees', 'outbox'), { recursive: true });
  put(test, base);
  // 대소문자만 다른 경로와 백슬래시 경로.
  withTest('[별칭](./Evidence/summary.json)\n', [{ reason: 'path-alias', path: 'Evidence/summary.json' }]);
  withTest('[별칭](./evidence/SUMMARY.json)\n', [{ reason: 'path-alias', path: 'evidence/SUMMARY.json' }]);
  withTest('[역슬래시](./evidence\\results.txt)\n', [{ reason: 'path-escape', path: 'evidence/results.txt' }]);
  // 하드 링크.
  const linked = path.join(dir, 'evidence', 'linked.txt');
  fs.linkSync(path.join(dir, 'evidence', 'uncited.txt'), linked);
  withTest('[링크](./evidence/linked.txt)\n', [{ reason: 'link', path: 'evidence/linked.txt' }]);
  fs.rmSync(linked);
  // 형식이 틀린 링크는 원문 대신 그 링크를 담은 기록 md를 보고한다. %3D로 이은 이름과 값은 비밀 형태이기도 하다.
  const raw = 'evidence/API_KEY%3Dzz9secret9value.txt';
  put(test, base + `[이상](./${raw})\n`);
  const escaped = run(a, 'A');
  assert.deepEqual(escaped.result, files([{ reason: 'path-escape', path: 'test.md' }, { reason: 'secret', path: 'test.md' }]));
  assert.equal(JSON.stringify(escaped.result).includes('zz9secret9value'), false);
  put(test, base);
  // 링크가 아닌 언급: 파일이 있으면 뒤에 붙은 조사·구두점을 떼고 인용한다. 없거나 형식이 틀리면 건너뛴다.
  const recordedWith = (text, check) => {
    put(test, base + text);
    const out = run(a, 'A');
    assert.equal(out.result.status, 'recorded', JSON.stringify(out.result));
    check?.(JSON.parse(recordOf(a, out.result.resultId)));
    fs.rmSync(path.join(a, '.memory', 'worktrees', 'outbox'), { recursive: true });
    put(test, base);
  };
  put(path.join(dir, 'evidence', 'plain.txt'), 'plain\n');
  recordedWith('평문 evidence/plain.txt에 남겼다.\n' +
    'evidence/와 captures/에 둔다. `evidence/…` 생략, evidence/AC·설정 묶음, evidence/env:DB_PASSWORD 설명, evidence/con 장치.\n', record => {
    assert(record.files.some(item => item.path === 'evidence/plain.txt'), JSON.stringify(record.files));
  });
  fs.rmSync(path.join(dir, 'evidence', 'plain.txt'));
  // 관리 공간 경로 형식(ASCII)에 맞지 않는 이름의 파일을 언급하면 옮길 수 없으므로 그 기록 md를 path-escape로 둔다.
  put(path.join(dir, 'evidence', '사용자자료.txt'), 'named\n');
  withTest('한글 이름 `evidence/사용자자료.txt` 참고.\n', [{ reason: 'path-escape', path: 'test.md' }]);
  fs.rmSync(path.join(dir, 'evidence', '사용자자료.txt'));
  // 비밀 형태 값. 출력에는 경로와 사유만 있다.
  const secret = 'ghp_' + 'A'.repeat(36);
  put(path.join(dir, 'evidence', 'env.txt'), `GITHUB_TOKEN=${secret}\n`);
  withTest('[환경](./evidence/env.txt)\n', [{ reason: 'secret', path: 'evidence/env.txt' }]);
  put(test, base + '[환경](./evidence/env.txt)\n');
  const shown = cli('result', a, ...Object.values(T.A.key));
  assert.deepEqual([shown.exit, shown.result.issues], [1, [{ reason: 'secret', path: 'evidence/env.txt' }]]);
  assert.equal(JSON.stringify(shown.result).includes(secret), false);
  put(test, base);
  // 이름 앞뒤에 글자가 붙은 비밀 이름, JWT와 다른 접두어, UTF-8이 아닌 캡처.
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl';
  const forms = {
    'db.env': 'DB_PASSWORD=Zq8xLm2Pw7rT\n',
    'aws.ini': 'aws_secret_access_key = wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY\n',
    'oauth.json': `{"access_token": "${jwt}"}\n`,
    'client.txt': 'client_secret=6f1e2d3c4b5a69788796\n',
    'npmrc.txt': `//registry.npmjs.org/:_authToken=npm_${'b'.repeat(36)}\n`,
    'gitlab.txt': `token ${'glpat-' + 'c'.repeat(20)}\n`,
    'camel.txt': 'secretKey: Kq9ZmW3xVb7N\n',
  };
  for (const [name, content] of Object.entries(forms)) {
    put(path.join(dir, 'evidence', name), content);
    withTest(`[값](./evidence/${name})\n`, [{ reason: 'secret', path: `evidence/${name}` }]);
    fs.rmSync(path.join(dir, 'evidence', name));
  }
  const wide = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`token ${secret}\r\n`, 'utf16le')]);
  fs.writeFileSync(path.join(dir, 'evidence', 'wide.log'), wide);
  withTest('[로그](./evidence/wide.log)\n', [{ reason: 'secret', path: 'evidence/wide.log' }]);
  fs.rmSync(path.join(dir, 'evidence', 'wide.log'));
  fs.writeFileSync(path.join(dir, 'evidence', 'legacy.log'), Buffer.concat([Buffer.from([0xb0, 0xe1, 0xb0, 0xfa, 0x20]),
    Buffer.from('AKIAIOSFODNN7EXAMPLE\n', 'latin1')]));
  withTest('[로그](./evidence/legacy.log)\n', [{ reason: 'secret', path: 'evidence/legacy.log' }]);
  fs.rmSync(path.join(dir, 'evidence', 'legacy.log'));
  fs.rmSync(path.join(dir, 'evidence', 'env.txt'));
  put(path.join(dir, 'review.md'), fs.readFileSync(path.join(dir, 'review.md'), 'utf8') + 'password = "hunter2hunter2"\n');
  const out = run(a, 'A');
  assert.deepEqual(out.result.issues, [{ reason: 'secret', path: 'review.md' }]);
  assert.equal(JSON.stringify(out).includes('hunter2'), false);
  put(path.join(dir, 'review.md'), reportFiles(true)['review.md']);
  // 보고서의 일반 문구는 비밀로 보지 않는다.
  recordedWith('Secret Check: 0건. token: 없음. api_key=${API_KEY}. password: ********. 토큰 336798(누적). ' +
    'secret_check: passed. credential: <없음>\n');
  // 기록 md가 UTF-8로 읽히지 않으면 unreadable이다.
  fs.writeFileSync(test, Buffer.concat([Buffer.from(base, 'utf8'), Buffer.from([0xb0, 0xe1, 0x0a])]));
  { const out = run(a, 'A'); assert(out.result.issues.some(item => item.reason === 'unreadable' && item.path === 'test.md'), JSON.stringify(out.result)); }
  put(test, base);
  // 증거 예산: 인용 여부와 관계없이 evidence/·captures/의 파일 수와 바이트(20MB = 20,000,000)를 센다.
  const counted = () => {
    let count = 0, bytes = 0;
    const walk = folder => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) walk(file);
        else { count++; bytes += fs.statSync(file).size; }
      }
    };
    for (const name of ['evidence', 'captures']) if (fs.existsSync(path.join(dir, name))) walk(path.join(dir, name));
    return { count, bytes };
  };
  for (let index = counted().count; index < 100; index++) put(path.join(dir, 'evidence', 'bulk', `f${index}.txt`), 'x\n');
  assert.equal(counted().count, 100);
  recordedWith('');
  put(path.join(dir, 'evidence', 'bulk', 'over.txt'), 'x\n');
  assert.deepEqual(run(a, 'A').result, files([{ reason: 'budget', path: null }]));
  fs.rmSync(path.join(dir, 'evidence', 'bulk'), { recursive: true });
  const pad = path.join(dir, 'captures', 'pad.bin');
  fs.writeFileSync(pad, '');
  fs.truncateSync(pad, 20_000_000 - counted().bytes);
  assert.equal(counted().bytes, 20_000_000);
  recordedWith('');
  fs.truncateSync(pad, fs.statSync(pad).size + 1);
  assert.deepEqual(run(a, 'A').result, files([{ reason: 'budget', path: null }]));
  fs.rmSync(pad);
  // 링크·junction 폴더. 만들 수 없는 환경이면 이 확인만 건너뛴다.
  const outside = path.join(fx.base, `outside${++fx.counter}`);
  put(path.join(outside, 'leak.txt'), 'outside\n');
  try { fs.symlinkSync(outside, path.join(dir, 'evidence', 'ext'), 'junction'); }
  catch (error) { t.diagnostic('symlink unavailable: ' + error.code); return; }
  withTest('[밖](./evidence/ext/leak.txt)\n', [{ reason: 'link', path: 'evidence/ext/leak.txt' }]);
  assert.deepEqual(outboxOf(a), []);
});

test('a JWT or a URL credential is held without a secret name, and near misses are recorded', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  complete(a, 'A');
  // 비밀 이름이나 다른 접두어를 붙이면 그 규칙에도 걸려, 이 두 규칙이 망가져도 드러나지 않는다. 값은 실제 비밀이 아닌 합성 값이다(조각을 잇는다).
  const ten = 'Zq8-Lm2_w7';
  const jwt = jwtOf, url = (scheme, value = 'Zq8xLm2P') => urlOf('demo', value, scheme);
  const secrets = {
    'jwt.txt': jwt(ten, ten), 'url.txt': url('https'), 'url-upper.txt': url('HTTPS'), 'url-colon.txt': url('https', 'Zq8x:Lm2P'),
    // 스킴의 글자·숫자·+·-·.을 하나씩 본다. 그 글자를 빼면 ://의 바로 앞에서 스킴을 찾지 못한다.
    'url-digit.txt': url('s3'), 'url-plus.txt': url('a+1'), 'url-hyphen.txt': url('a-1'), 'url-dot.txt': url('a.1'),
  };
  const others = {
    // 조각이 한 자 모자라거나 다른 낱말에 이어진 eyJ는 JWT가 아니다.
    'jwt-head.txt': jwt(ten.slice(1), ten), 'jwt-body.txt': jwt(ten, ten.slice(1)), 'jwt-letter.txt': 'x' + jwt(ten, ten), 'jwt-digit.txt': '0' + jwt(ten, ten),
    // 스킴은 글자로 시작한다. 포트 뒤의 @, 값이 없는 사용자 이름, 자리 표시는 자격 증명이 아니다.
    'url-scheme.txt': url('9a'), 'url-port.txt': 'http://localhost:5173/@vite/client', 'url-user.txt': 'ssh://git@host.invalid:22/demo',
    'url-placeholder.txt': 'https://demo:<password>@db.invalid/x',
  };
  checkForms(a, 'A', secrets, others);
});

test('each secret rule holds its shortest value and every prefix by itself, and values one character short are recorded', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  complete(a, 'A');
  // 규칙마다 최소 길이와 하나 짧은 길이다. 접두어 선택지는 하나씩 본다.
  const lengths = { ghp_: 36, gho_: 36, ghu_: 36, ghs_: 36, ghr_: 36, github_pat_: 22, 'glpat-': 20, npm_: 36, 'xoxa-': 10, 'xoxb-': 10, 'xoxp-': 10,
    'xoxo-': 10, 'xoxs-': 10, 'xoxr-': 10, AIza: 35, 'sk-': 20 };
  const secrets = {}, others = {};
  Object.entries(lengths).forEach(([prefix, count], index) => {
    secrets[`prefix-${index}.txt`] = token(prefix, count);
    others[`short-${index}.txt`] = token(prefix, count - 1);
  });
  const upper = 'ZQ8XLM2PW7RTK3VN', block = kind => ['-----BEGIN ', kind, 'PRIVATE KEY-----'].join('');
  Object.assign(secrets, {
    'akia.txt': 'AKIA' + upper, 'asia.txt': 'ASIA' + upper, 'key.txt': block(''), 'key-rsa.txt': block('RSA '),
    'bearer.txt': `Authorization: ${header('Bearer')}`, 'basic.txt': `authorization: ${header('Basic')}`,
    // 따옴표 바로 뒤, 긴 스킴, 숫자와 기호가 든 긴 이름, 기호가 든 33자 이상의 값이다.
    'url-long.txt': `DATABASE_URL="${urlOf('user_2026', `${letters(20)}-%!${letters(12)}`, 'postgresql')}"`, 'url-short.txt': urlOf('demo', 'Zq8'),
    // 따옴표 바로 뒤에 있고 머리가 101자 이상이다.
    'jwt-long.txt': `"${jwtOf(letters(110), letters(10))}"`,
  });
  Object.assign(others, {
    'akia-short.txt': 'AKIA' + upper.slice(1), 'bearer-short.txt': `Authorization: ${header('Bearer', 7)}`, 'basic-short.txt': `Authorization: ${header('Basic', 7)}`,
    'key-public.txt': ['-----BEGIN ', 'PUBLIC KEY-----'].join(''),
    // 두 조각뿐이거나 대문자가 앞에 붙은 eyJ는 JWT가 아니다.
    'jwt-two.txt': jwtOf(letters(20), letters(20), ''), 'jwt-upper.txt': 'X' + jwtOf(letters(20), letters(20)),
    // 값이 비거나 빈칸·따옴표가 든 주소, 이름 자리에 /나 @가 든 주소다.
    'url-empty.txt': urlOf('demo', ''), 'url-space.txt': urlOf('demo', 'Zq8x Lm2P'), 'url-quote.txt': urlOf('demo', 'Zq8x"Lm2P'),
    'url-path.txt': urlOf('host.invalid/a', 'Zq8xLm2P'), 'url-at.txt': urlOf('demo@host.invalid', 'Zq8xLm2P'),
  });
  checkForms(a, 'A', secrets, others);
});

test('a secret behind a color code or an escape is held in evidence and in history, up to two layers deep', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  complete(a, 'A');
  const B = '\\', E = '\x1b', name = ['pass', 'word'].join(''), value = letters(12);
  const fronts = { 'color.txt': E + '[32m', 'color-256.txt': E + '[38;5;10m', 'color-reset.txt': E + '[0m', 'color-line.txt': E + '[K', 'color-private.txt': E + '[?25h', 'color-run.txt': E + '[0m' + E + '[32m', 'color-u.txt': B + 'u001b[32m', 'color-x.txt': B + 'x1b[32m',
    'color-octal.txt': B + '033[32m', 'n.txt': B + 'n', 'r.txt': B + 'r', 't.txt': B + 't', 'b.txt': B + 'b', 'f.txt': B + 'f', 'u.txt': B + 'u003d', 'u-upper.txt': B + 'u003D', 'x.txt': B + 'x3D', 'x-lower.txt': B + 'x3d',
    'space.txt': '%20', 'equals.txt': '%3D', 'lower.txt': '%3d', 'quote.txt': '%22',
    'nested-n.txt': B + B + 'n', 'nested-u.txt': B + B + 'u003d', 'nested-percent.txt': '%2520', 'nested-color.txt': B + B + 'u001b[32m', 'nested-color-upper.txt': B + B + 'u001B[32m', 'nested-color-x.txt': B + B + 'x1b[32m', 'percent-color.txt': '%1B%5B32m' };
  // 마지막 주소는 값에 %2F가 있다. 앞의 표기와 함께 풀면 값이 /로 끊긴다. 색 코드를 %XX로 적으면서 이 값을 그대로 둔 글은 보장 밖이다.
  const encoded = urlOf('demo', `${letters(4)}%2F${letters(4)}`), values = [token('ghp_', 36), jwtOf(letters(12), letters(12)), `Authorization: ${header('Bearer')}`, urlOf('demo', letters(8)), encoded];
  // 표기마다 다섯 가지 값을 파일 하나씩에 둔다. 한 파일에 모으면 하나만 걸려도 모두 걸린 것으로 보인다.
  const secrets = Object.fromEntries(Object.entries(fronts).flatMap(([file, front]) => values.map((item, index) => [`${index}-${file}`, `x${front}${item}`])).filter(([file]) => file !== '4-percent-color.txt'));
  // 비밀 이름과 값 사이에 낀 표기다.
  const between = { 'between-color.txt': `${name}=${E}[32m${value}`, 'between-quote.txt': `{${B}"${name}${B}": ${B}"${value}${B}"}`, 'between-percent.txt': `${name}%3D${value}`,
    'between-single.txt': `{${B}'${name}${B}': ${B}'${value}${B}'}`, 'between-slash.txt': urlOf('demo', letters(8)).replaceAll('/', B + '/'), 'slash-encoded.txt': encoded.replaceAll('/', B + '/'),
    // 색 코드가 따옴표 안쪽이나 이름과 닫는 따옴표 사이에 있다.
    'color-value.txt': `"${name}": "${E}[32m${value}${E}[0m"`, 'color-name.txt': `"${E}[34m${name}${E}[0m": "${value}"`, 'color-header.txt': `"Authorization": "${E}[32m${header('Bearer')}"`,
    'color-index.txt': `headers["Authorization"${E}[0m] = "${header('Bearer')}"`, 'color-literal.txt': `${name}="${B}u001b[32m${value}`, 'color-encoded.txt': `${name}%3D%22${E}[32m${value}`,
    // 무관한 글에 두 겹 이스케이프가 있어도 겹 수가 줄지 않는다.
    'shared-color.txt': `C:${B}${B}tmp${B}${B}logs\nx%1B%5B32m${values[0]}`, 'shared-name.txt': `C:${B}${B}tmp${B}${B}logs\n${name}%5C%22%3A%5C%22${value}`, 'path-encoded.txt': `C:${B}${B}tmp${B}${B}${name}%3D${value}`,
    'color-format.txt': `%s${E}[32m${values[0]}`, 'color-letter.txt': `%41${E}[32m${values[0]}`, 'color-slash.txt': `Authorization: Bearer${E}[0m/${value}`,
    'color-percent.txt': `${name}=${E}[32m${letters(3)}%20${letters(8)}`,
    // 원문에서만 걸린다. 풀면 값 안에 /가 생겨 주소로 보이지 않는다.
    'only-raw.txt': encoded,
    'between-u.txt': `${name}${B}u003d${value}`, 'between-nul.txt': [...name].join(B + 'u0000') + `=${value}`,
    'between-nested.txt': `"{${B}"log${B}":${B}"{${B.repeat(3)}"${name}${B.repeat(3)}":${B.repeat(3)}"${value}${B.repeat(3)}"}${B}"}"` };
  // 푼 글에서도 자리 표시와 개수는 비밀이 아니다.
  const others = { 'plain-color.txt': `${E}[32m✔${E}[0m tests 12`, 'plain-color-holder.txt': `${name}="${E}[32m<token>${E}[0m" "total_tokens": ${E}[33m12345678${E}[0m`, 'plain-scheme.txt': `x%20${urlOf('demo', 'Zq8xLm2P', '9a')}`, 'plain-escape.txt': `"1${B}n2${B}t${B}u003d ${B}"3${B}"" a%20b%3Dc C:${B}new${B}test`,
    'plain-holder.txt': `${name}%3D%3Ctoken%3E {${B}"${name}${B}": ${B}"<value>${B}"}`, 'plain-count.txt': `total_tokens%3D12345678 {${B}"total_tokens${B}": 12345678}`,
    'plain-word.txt': `x${B}n${token('ghp_', 35)} %20${token('npm_', 35)}` };
  // 한 Task가 인용할 수 있는 증거는 100개까지다.
  const parts = Object.entries(secrets), groups = [{ ...between }];
  for (let from = 0; from < parts.length; from += 60) groups.push(Object.fromEntries(parts.slice(from, from + 60)));
  for (const group of groups) {
    checkForms(a, 'A', group, others);
    for (const file of Object.keys(group)) fs.rmSync(path.join(taskDir(a, 'A'), 'evidence', file));
  }
  // history 기록도 같은 검사다.
  const history = path.join(a, '.memory', 'history', '2026-01-02.md'), before = fs.readFileSync(history, 'utf8');
  for (const text of [secrets['0-color.txt'], secrets['1-n.txt'], secrets['2-space.txt'], secrets['0-nested-n.txt'], between['between-quote.txt']]) {
    put(history, swap(before, '- Evidence: 없음\n- Status: 완료', `- Evidence: ${text}\n- Status: 완료`));
    const out = run(a, 'A');
    expectBlocked(out, ['history-secret']);
    assert.equal(JSON.stringify(out.result).includes(letters(8)), false);
  }
});

test('a quoted authorization header and a URL without a user name are held, and mentions of them are recorded', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  complete(a, 'A');
  const name = ['Author', 'ization'].join(''), bearer = header('Bearer'), basic = header('Basic'), user = value => urlOf('', value, 'redis');
  checkForms(a, 'A', {
    'json.txt': `{"${name}": "${bearer}"}`, 'json-basic.txt': `{"${name}":"${basic}"}`, 'object.txt': `{ ${name}: '${bearer}' }`, 'object-quoted.txt': `{'${name}': '${bearer}'}`,
    'index.txt': `headers["${name}"] = "${bearer}"`, 'call.txt': `setHeader("${name}", "${bearer}")`, 'call-single.txt': `set('${name}', '${basic}')`,
    'template.txt': `{ ${name}: \`${bearer}\` }`, 'assigned.txt': `${name}="${bearer}"`,
    'har-single.txt': `{'name': '${name}', 'value': '${bearer}'}`, 'har.txt': `{\n  "name": "${name}",\n  "value": "${bearer}"\n}`, 'har-line.txt': `{"name":"${name.toLowerCase()}","value":"${basic}"}`,
    'user.txt': user('Zq8xLm2P'), 'user-one.txt': user('Z'), 'user-quoted.txt': `"${user('Zq8xLm2P')}"`, 'user-assigned.txt': `REDIS_URL=${user('Zq8xLm2P')}`,
    // 주소에서는 ${…}도 값이다. 예시는 <…>로 적는다.
    'user-variable.txt': user('${TOKEN}'), 'url-variable.txt': urlOf('demo', '${TOKEN}'),
  }, {
    'holder.txt': `{"${name}": "Bearer <token>"} {"${name}": "Bearer \${TOKEN}"} {"${name}": "Bearer …"}`, 'short.txt': `{"${name}": "${header('Bearer', 7)}"}`,
    'sentence.txt': `${name}, Basic knowledge of the header. "${name}" Bearer knowledge.`, 'joined.txt': `{"${name}": "Bearer " + accessToken}`,
    'ssh.txt': 'ssh://git@host.invalid/demo', 'empty.txt': user(''), 'port.txt': 'redis://:6379/0 http://localhost:5173/@vite/client', 'user-holder.txt': user('<token>'), 'url-holder.txt': urlOf('demo', '<token>'),
    'name-holder.txt': `${['pass', 'word'].join('')}=<token> ${['pass', 'word'].join('')}=\${TOKEN}`,
  });
});

test('general setting keys are not secret names, and backslash mentions or UTF-16 secrets are still held', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  const { dir } = complete(a, 'A');
  const { held, recorded } = recordChecks(a, 'A');
  // 설정·평가 출력의 일반 키는 비밀 이름이 아니다: 접미가 비밀 접미가 아니거나, token 계열 값이 숫자·쉼표만이다.
  // JSON·문장 끝의 } . ;는 값이 아니다.
  const general = [
    '"total_tokens": 12345678',
    'tokens: 1,234,567',
    'tokenizer: cl100k_base',
    'secretName: tls-cert-prod',
    '"token_type_hint": "access_token"',
    'secret_check: completed',
    'TOKEN_LIMIT=100000000',
    '{"prompt_tokens": 12345678, "total_tokens": 23456789}',
    '총 total_tokens: 12345678.',
  ].join('\n') + '\n';
  const metrics = Buffer.from(general, 'utf8');
  const wide = Buffer.from(general.replaceAll('\n', '\r\n'), 'utf16le');
  put(path.join(dir, 'evidence', 'metrics.txt'), metrics);
  put(path.join(dir, 'evidence', 'wide-metrics.log'), wide);
  const record = recorded('[지표](./evidence/metrics.txt)\n[넓은 지표](./evidence/wide-metrics.log)\n' + general);
  // 근거 목록의 bytes·sha256은 원본 바이트 그대로다(BOM 없는 UTF-16LE·CRLF 근거도 바꾸지 않는다).
  for (const [name, bytes] of [['metrics.txt', metrics], ['wide-metrics.log', wide]]) {
    assert.deepEqual(record.files.find(item => item.path === `evidence/${name}`),
      { path: `evidence/${name}`, purpose: 'evidence', bytes: bytes.length, sha256: hash(bytes) });
    fs.rmSync(path.join(dir, 'evidence', name));
  }
  // 비밀 접미·복수형과 숫자만인 비밀번호·비밀·자격 증명 값, 숫자·쉼표만이 아닌 token 계열 값은 계속 비밀이다.
  const forms = {
    'digits-password.env': 'password: 12345678\n',
    'digits-secret.env': 'APP_SECRET=87654321\n',
    'digits-credential.env': 'credential = 11223344\n',
    'digits-api.env': 'api_key=55667788\n',
    'refresh.env': 'refresh_token=Rt7kq2Lm9xWb\n',
    'plural.env': 'tokens: Mx3pQ8rLw2Zk\n',
    'value.env': 'SECRET_VALUE=Vb6nT1yHq4Ps\n',
    'access.env': 'secretAccessKey: Hd5wE9kRm2Qx\n',
    'passwords.env': 'passwords=Pw8sZ3cVn6Lm\n',
    'dashed-token.env': 'refresh_token=1234-5678-9012\n',
    'dotted-token.env': 'token=12.34.56.78\n',
  };
  for (const [name, content] of Object.entries(forms)) {
    put(path.join(dir, 'evidence', name), content);
    const out = held(`[값](./evidence/${name})\n`, [{ reason: 'secret', path: `evidence/${name}` }]);
    const value = content.split(/[:=]\s*/)[1].trim();
    assert.equal(JSON.stringify(out).includes(value), false);
    fs.rmSync(path.join(dir, 'evidence', name));
  }
  // BOM 없는 UTF-16LE 증거는 UTF-8로도 읽히지만 NUL을 지운 뒤 비밀 형태를 찾는다.
  fs.writeFileSync(path.join(dir, 'evidence', 'wide-nobom.log'), Buffer.from('password=Zq8xLm2Pw7rT\r\n', 'utf16le'));
  held('[로그](./evidence/wide-nobom.log)\n', [{ reason: 'secret', path: 'evidence/wide-nobom.log' }]);
  fs.rmSync(path.join(dir, 'evidence', 'wide-nobom.log'));
  // 링크가 아닌 언급에 \가 섞이면, 그 경로에 실제 파일이 있을 때 옮길 수 없는 인용이므로 기록 md를 path-escape로 둔다.
  put(path.join(dir, 'evidence', 'run1', 'out.txt'), 'out\n');
  const escaped = held('출력은 evidence/run1\\out.txt 참고.\n', [{ reason: 'path-escape', path: 'test.md' }]);
  assert.equal(JSON.stringify(escaped).includes('run1'), false);
  // 조사가 붙은 \ 언급도 같다.
  const particle = held('출력은 evidence/run1\\out.txt에 남겼다.\n', [{ reason: 'path-escape', path: 'test.md' }]);
  assert.equal(JSON.stringify(particle).includes('run1'), false);
  // 링크 대상이 아닌 링크 글·제목 안의 \ 언급도 언급이다.
  held('[evidence/run1\\out.txt](./evidence/run1/out.txt)\n', [{ reason: 'path-escape', path: 'test.md' }]);
  held('[로그](./evidence/run1/out.txt "evidence/run1\\out.txt")\n', [{ reason: 'path-escape', path: 'test.md' }]);
  // 줄 끝 \(Markdown 강제 줄바꿈)는 경로가 아니다.
  const hardBreak = recorded('결과는 evidence/run1/out.txt\\\n다음 줄.\n');
  assert.ok(hardBreak.files.some(item => item.path === 'evidence/run1/out.txt'), JSON.stringify(hardBreak.files));
  // 실제 파일이 없거나 폴더만 가리키면 지금처럼 건너뛴다. 링크 인용은 \를 /로 바꾼 경로를 그대로 보고한다.
  put(path.join(dir, 'evidence', 'run1', 'sub', 'a.txt'), 'a\n');
  recorded('없는 evidence/run2\\none.txt, 폴더 evidence/run1\\ 참고, 하위 폴더 evidence/run1\\sub 참고.\n');
  held('[역슬래시](./evidence/run1\\out.txt)\n', [{ reason: 'path-escape', path: 'evidence/run1/out.txt' }]);
  fs.rmSync(path.join(dir, 'evidence', 'run1'), { recursive: true });
  // \가 이름의 한 글자인 파일(POSIX)도 같은 사유다.
  if (process.platform !== 'win32') {
    put(path.join(dir, 'evidence', 'sub\\x.txt'), 'literal\n');
    held('이름 evidence/sub\\x.txt 참고.\n', [{ reason: 'path-escape', path: 'test.md' }]);
    fs.rmSync(path.join(dir, 'evidence', 'sub\\x.txt'));
  }
  assert.deepEqual(outboxOf(a), []);
});

test('backslash folder mentions, NUL record md, token end marks and extra secret suffixes follow the evidence rules', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  const { dir } = complete(a, 'A');
  const { held, recorded } = recordChecks(a, 'A');
  put(path.join(dir, 'evidence', 'out.txt'), 'out\n');
  put(path.join(dir, 'evidence', 'run1', 'out.txt'), 'run\n');
  put(path.join(dir, 'captures', 'a.png'), 'png\n');
  // 근거 폴더 이름 바로 뒤가 \이거나 앞에 .\가 붙은 언급은 \가 섞인 언급이다. 실제 파일이 있으면 그 기록 md를 path-escape로 둔다.
  for (const mention of ['evidence\\out.txt', 'captures\\a.png', '.\\evidence\\run1\\out.txt', '.\\evidence/run1/out.txt',
    '`evidence\\out.txt`', '(captures\\a.png)']) {
    const out = held(`출력은 ${mention} 참고.\n`, [{ reason: 'path-escape', path: 'test.md' }]);
    for (const part of ['out.txt', 'a.png', 'run1']) assert.equal(JSON.stringify(out).includes(part), false, mention);
  }
  // 이름이 대소문자만 다른 실제 파일을 가리키는 \ 언급도 같다(/만 쓴 언급의 path-alias와 같은 기준).
  held('출력은 evidence/run1\\OUT.TXT 참고.\n', [{ reason: 'path-escape', path: 'test.md' }]);
  held('출력은 evidence\\Out.txt 참고.\n', [{ reason: 'path-escape', path: 'test.md' }]);
  // 중간 폴더 이름만 대소문자가 다른 \ 언급도 같다. 대소문자를 구분하는 파일 시스템에서도 찾은 실제 이름으로 따라간다.
  for (const mention of ['evidence\\RUN1\\out.txt', '.\\evidence\\Run1\\out.txt', 'evidence/RUN1\\out.txt']) {
    held(`출력은 ${mention} 참고.\n`, [{ reason: 'path-escape', path: 'test.md' }]);
  }
  // 이름이 근거 경로의 형식에 맞지 않거나(한글, _·.으로 시작, +·#·?) ..를 거쳐도 같다. 이름 뒤에 #·?로 줄 번호 등을 붙여도 같다.
  // ?는 Windows 파일 이름에 쓸 수 없다. U+10348은 UTF-16 앞 절반이 경로를 풀 때 쓰는 표식의 글자와 같다.
  const query = process.platform === 'win32' ? [] : ['why?.txt'];
  const odd = [['run1', '결과.txt'], ['run1', '_build.log'], ['run1', 'a+b.txt'], ['.cache', 'x.txt'], ['run1', 'issue#3.txt'], ['C#', 'build.log'], ['run1', '\u{10348}.txt'],
    ...query.map(name => ['run1', name])].map(parts => path.join(dir, 'evidence', ...parts));
  for (const file of odd) put(file, 'odd\n');
  fs.mkdirSync(path.join(dir, 'evidence', 'run1', '폴더'));
  for (const mention of ['evidence\\Run1\\결과.txt', 'evidence/RUN1\\_build.log', 'evidence\\run1\\A+B.txt', '.\\evidence\\.Cache\\x.txt',
    'evidence\\..\\Evidence\\run1\\out.txt', 'evidence\\Run1\\issue#3.txt', '.\\evidence/c#/build.log', ...query.map(name => 'evidence\\Run1\\' + name),
    'evidence\\C#\\build.log#L10', 'evidence\\Run1\\ISSUE#3.txt?raw=1#L3/4', 'evidence\\Run1\\결과.txt#L3/../x',
    'evidence/run1/결과.txt#L3', 'evidence/run1/결과.txt?raw', 'evidence\\Run1\\\u{10348}.txt', 'evidence/run1/\u{10348}.txt']) {
    held(`출력은 ${mention} 참고.\n`, [{ reason: 'path-escape', path: 'test.md' }]);
  }
  // 링크 대상의 \는 링크 쪽이 #·? 앞까지의 경로로 한 번만 보고한다.
  held('[출력](evidence\\run1\\issue#3.txt)\n', [{ reason: 'path-escape', path: 'evidence/run1/issue' }]);
  // 파일이 없거나 폴더를 가리키면 걸리지 않는다.
  recorded('없는 evidence\\Run1\\없음.txt, evidence\\run1\\none#3.txt, evidence\\run1\\issue#3.txtx, 폴더 evidence\\Run1\\폴더, evidence\\C#, evidence\\c##L3 참고.\n');
  // #·? 앞까지의 글이 다른 파일의 경로여도 \로 이어진 실제 파일이 있으면 걸린다.
  put(path.join(dir, 'evidence', 'C'), 'other\n');
  held('출력은 evidence/C#\\build.log 참고.\n', [{ reason: 'path-escape', path: 'test.md' }]);
  for (const file of [...odd, path.join(dir, 'evidence', 'C')]) fs.rmSync(file);
  // \가 이름의 한 글자인 파일(POSIX)을 대소문자만 다르게 언급해도 같다.
  if (process.platform !== 'win32') {
    for (const [name, mention] of [['sub\\x.txt', 'sub\\X.TXT'], ['sub\\결과.txt', 'sub\\결과.txt'], ['sub\\결과.txt', 'SUB\\결과.txt'],
      ['sub\\issue#3.txt', 'sub\\issue#3.txt#L3']]) {
      put(path.join(dir, 'evidence', name), 'literal\n');
      held(`이름 evidence/${mention} 참고.\n`, [{ reason: 'path-escape', path: 'test.md' }]);
      fs.rmSync(path.join(dir, 'evidence', name));
    }
  }
  // 파일이 없거나 다른 경로의 일부이면 언급이 아니다.
  const other = recorded('없는 evidence\\none.txt와 .\\evidence\\run9\\x.txt, 다른 Task의 ..\\T01\\evidence\\out.txt·' +
    'x\\evidence\\out.txt·../T01/evidence/out.txt·C:\\work\\evidence\\out.txt 참고.\n');
  assert.equal(other.files.some(item => item.path === 'evidence/out.txt'), false, JSON.stringify(other.files));
  // /만 쓴 언급과 ./ 꼴은 지금처럼 인용이다. \가 #·? 뒤에만 있어도 같다.
  const plain = recorded('출력은 ./evidence/out.txt와 captures/a.png, evidence/run1/out.txt#a\\b 참고.\n');
  for (const name of ['evidence/out.txt', 'captures/a.png', 'evidence/run1/out.txt']) {
    assert.ok(plain.files.some(item => item.path === name), JSON.stringify(plain.files));
  }
  // 참조 정의: 대상 안의 \는 링크 경로의 path-escape 하나, 정의 이름 안의 \ 언급은 기록 md의 path-escape다.
  held('[r]: ./evidence/run1\\out.txt\n', [{ reason: 'path-escape', path: 'evidence/run1/out.txt' }]);
  held('[evidence/run1\\out.txt]: ./evidence/run1/out.txt\n', [{ reason: 'path-escape', path: 'test.md' }]);
  // 한 줄에 링크가 여럿이면 뒤쪽 링크의 대상도 언급으로 다시 보고하지 않는다. 링크 사이의 \ 언급은 언급으로 본다.
  held('[앞](./evidence/out.txt) [뒤](evidence\\run1\\out.txt)\n', [{ reason: 'path-escape', path: 'evidence/run1/out.txt' }]);
  held('[앞](./evidence/out.txt) evidence\\run1\\out.txt [뒤](./captures/a.png)\n', [{ reason: 'path-escape', path: 'test.md' }]);
  // 소문자·대문자 변환 중 하나라도 같으면 같은 이름이다. U+017F는 대문자로만 s와 같고, U+212A는 소문자로만 k와 같다.
  for (const [name, cited] of [['\u017f1.txt', 's1.txt'], ['\u212a1.txt', 'k1.txt']]) {
    put(path.join(dir, 'evidence', name), 'case\n');
    held(`출력은 evidence\\${cited} 참고.\n`, [{ reason: 'path-escape', path: 'test.md' }]);
    held(`[출력](evidence/${cited})\n`, [{ reason: 'path-alias', path: `evidence/${cited}` }]);
    fs.rmSync(path.join(dir, 'evidence', name));
  }
  // NUL을 담은 기록 md(ASCII만 있는 BOM 없는 UTF-16LE)는 UTF-8로 읽혀도 unreadable이고 인용을 찾지 않는다.
  const guide = path.join(dir, 'guide-update.md');
  fs.writeFileSync(guide, Buffer.from('# Guide\r\n\r\nSee [run](./evidence/out.txt) and evidence/run1/out.txt.\r\n', 'utf16le'));
  {
    const out = run(a, 'A');
    assert.deepEqual(out.result, { status: 'blocked', reasons: ['files'], resultId: null, operation: null,
      issues: [{ reason: 'unreadable', path: 'guide-update.md' }] }, JSON.stringify(out.result));
  }
  fs.rmSync(guide);
  // token 계열 숫자·쉼표 값 끝의 Markdown·문장 기호는 값이 아니다.
  const marks = ['**total_tokens: 12345678**', '|total_tokens:12345678|', 'total_tokens: 12345678!', 'total_tokens: 12345678?',
    'total_tokens: 12345678_', 'total_tokens: 12345678\\', '_tokens: 1,234,567_', '"total_tokens": 12345678}*'].join('\n') + '\n';
  put(path.join(dir, 'evidence', 'marks.txt'), marks);
  const markRecord = recorded('[지표](./evidence/marks.txt)\n' + marks);
  assert.ok(markRecord.files.some(item => item.path === 'evidence/marks.txt'), JSON.stringify(markRecord.files));
  fs.rmSync(path.join(dir, 'evidence', 'marks.txt'));
  // 일반 키는 접미 확대 뒤에도 비밀 이름이 아니다. ASCII만 있는 BOM 없는 UTF-16LE 근거는 UTF-8 경로로 읽혀도 비밀이 아니고 바이트는 그대로다.
  const general = ['"total_tokens": 12345678', 'tokens: 1,234,567', 'tokenizer: cl100k_base', 'secretName: tls-cert-prod',
    '"token_type_hint": "access_token"', 'secret_check: completed', 'TOKEN_LIMIT=100000000',
    'passwordless: enabled_by_default', 'password_policy: strong_policy_v2', 'secret_scanning: enabled_everywhere'].join('\n') + '\n';
  const narrow = Buffer.from(general, 'utf8');
  const wide = Buffer.from(general.replaceAll('\n', '\r\n'), 'utf16le');
  put(path.join(dir, 'evidence', 'general.txt'), narrow);
  put(path.join(dir, 'evidence', 'general-wide.log'), wide);
  const generalRecord = recorded('[일반](./evidence/general.txt)\n[넓은 일반](./evidence/general-wide.log)\n' + general);
  for (const [name, bytes] of [['general.txt', narrow], ['general-wide.log', wide]]) {
    assert.deepEqual(generalRecord.files.find(item => item.path === `evidence/${name}`),
      { path: `evidence/${name}`, purpose: 'evidence', bytes: bytes.length, sha256: hash(bytes) });
    fs.rmSync(path.join(dir, 'evidence', name));
  }
  // 더한 비밀 접미(키 재료·환경 이름·숫자)의 이름, 숫자·쉼표만이 아닌 token 값, token 계열 밖 이름의 숫자 값은 비밀이다.
  const value = 'Zq8x' + 'Lm2P' + 'w7rT';
  const forms = {
    'key-base.env': `SECRET_KEY_BASE=${value}\n`,
    'key-base-lower.env': `secret_key_base: ${value}\n`,
    'digit-sep.env': `DB_PASSWORD_2=${value}\n`,
    'digit.env': `password1: ${value}\n`,
    'digit-upper.env': `ADMIN_PASSWORD2=${value}\n`,
    'env-name.env': `DB_PASSWORD_PROD=${value}\n`,
    'passphrase.env': `PRIVATE_KEY_PASSPHRASE=${value}\n`,
    'base64.env': `PRIVATE_KEY_BASE64=${value}\n`,
    'api-base64.env': `API_KEY_BASE64=${value}\n`,
    // 뒤에 환경 이름이 붙으면 base와 숫자 64로는 맞지 않는다. base64 선택지만 이 이름을 찾는다.
    'base64-prod.env': `SECRET_KEY_BASE64_PROD=${value}\n`,
    'hash.env': `password_hash: ${value}\n`,
    'chain.env': `SECRET_KEY_BASE_STAGING_2=${value}\n`,
    'salt.env': `DB_PASSWORD_SALT=${value}\n`,
    'env-production.env': `DB_PASSWORD_PRODUCTION=${value}\n`,
    'env-development.env': `API_KEY_DEVELOPMENT=${value}\n`,
    'env-test.env': `API_KEY_TEST=${value}\n`,
    'env-local.env': `SECRET_LOCAL=${value}\n`,
    'token-env.env': `ACCESS_TOKEN_DEV=${value}\n`,
    'token-decimal.env': 'session_token: 1234.5678\n',
    'token-negative.env': 'session_token: -12345678\n',
    'token-percent.env': 'session_token: 12345678%\n',
    'token-letters.env': 'session_token: 12345678_abc\n',
    'secret-mark.env': 'APP_SECRET=12345678!\n',
  };
  for (const [name, content] of Object.entries(forms)) {
    put(path.join(dir, 'evidence', name), content);
    const out = held(`[값](./evidence/${name})\n`, [{ reason: 'secret', path: `evidence/${name}` }]);
    assert.equal(JSON.stringify(out).includes(content.split(/[:=]\s*/)[1].trim()), false, name);
    fs.rmSync(path.join(dir, 'evidence', name));
  }
  // 수치형 token 계열 값의 숫자·쉼표만인 꼴은 더한 접미에도 지금처럼 값으로 보지 않는다.
  put(path.join(dir, 'evidence', 'token-count.txt'), 'ACCESS_TOKEN_PROD: 12345678\ntokens_2: 1,234,567.\n');
  recorded('[개수](./evidence/token-count.txt)\n');
  fs.rmSync(path.join(dir, 'evidence', 'token-count.txt'));
  assert.deepEqual(outboxOf(a), []);
});

test('a mention written only with / also finds a name with # or ?, and a link target with a broken percent form is read as a mention', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  const { dir } = complete(a, 'A');
  const { held, recorded } = recordChecks(a, 'A');
  const escape = [{ reason: 'path-escape', path: 'test.md' }];
  const file = name => path.join(dir, 'evidence', ...name.split('/'));
  // ?는 Windows 파일 이름에 쓸 수 없다.
  const query = process.platform === 'win32' ? [] : ['run1/why?.txt'];
  for (const name of ['out.txt', 'run1/out.txt', 'run1/issue#3.txt', 'run1/100%.txt', 'run1/100%#3.txt', 'C#/build.log', '#1.txt', ...query]) put(file(name), 'x\n');
  // /만 쓴 언급도 #·? 뒤를 빼지 않은 글로 실제 파일을 찾는다. 이름 뒤에 #·?로 줄 번호 등을 붙여도 같다.
  for (const mention of ['evidence/run1/issue#3.txt', './evidence/run1/issue#3.txt', '`evidence/run1/issue#3.txt`', '(evidence/run1/issue#3.txt)',
    'evidence/run1/issue#3.txt.', 'evidence/run1/issue#3.txt#L10', 'evidence/run1/issue#3.txt?raw=1#L3/4', 'evidence/C#/build.log', 'evidence/C#/build.log#L10',
    'evidence/#1.txt', 'evidence/x#1/../out.txt', ...query.map(name => `evidence/${name}`), ...query.map(name => `evidence/${name}#L3`)]) {
    const out = held(`출력은 ${mention} 참고.\n`, escape);
    for (const part of ['issue#', 'build', 'why', 'out.txt']) assert.equal(JSON.stringify(out).includes(part), false, mention);
  }
  // #·? 앞까지의 글이 다른 파일의 경로여도 이름이 맞는 실제 파일이 있으면 걸린다.
  put(file('run1/issue'), 'other\n');
  held('출력은 evidence/run1/issue#3.txt 참고.\n', escape);
  fs.rmSync(file('run1/issue'));
  // 처음 나온 #·? 앞까지가 가리키는 파일은 지금처럼 인용이고, 정상 링크의 # 뒤는 조각이다.
  const cited = recorded('출력은 evidence/out.txt#L3, evidence/out.txt#L3/../x, evidence/out.txt#x/../out.txt 참고. [링크](evidence/run1/out.txt#L3)\n');
  for (const name of ['evidence/out.txt', 'evidence/run1/out.txt']) {
    assert.ok(cited.files.some(item => item.path === name), JSON.stringify(cited.files));
  }
  // 파일이 없거나 이름의 대소문자가 다르거나 폴더만 가리키면 걸리지 않는다. 앞 폴더의 대소문자가 다르면 지금처럼 #·? 앞까지의 경로가 걸린다.
  recorded('없는 evidence/run1/none#3.txt, evidence/none/issue#3.txt, evidence/run1/issue#3.txtx, 대소문자만 다른 evidence/run1/ISSUE#3.txt, ' +
    'evidence/c#/build.log, 폴더 evidence/C#, evidence/C##L3 참고.\n');
  held('출력은 evidence/RUN1/issue#3.txt 참고.\n', [{ reason: 'path-alias', path: 'evidence/RUN1/issue' }]);
  // 링크 대상은 링크 쪽이 #·? 앞까지의 경로로 한 번만 보고한다. 링크 글·제목·정의 이름 안의 언급은 언급이다.
  held('[출력](evidence/run1/issue#3.txt)\n', [{ reason: 'missing', path: 'evidence/run1/issue' }]);
  held('[r]: evidence/run1/issue#3.txt\n', [{ reason: 'missing', path: 'evidence/run1/issue' }]);
  recorded('[출력](./evidence/out.txt#evidence/run1/issue#3.txt)\n');
  held('[evidence/run1/issue#3.txt](./evidence/out.txt)\n', escape);
  held('[출력](./evidence/out.txt "evidence/run1/issue#3.txt")\n', escape);
  held('[evidence/run1/issue#3.txt]: ./evidence/out.txt\n', escape);
  // % 표기를 풀 수 없는 상대 링크 대상은 링크 쪽이 건너뛰므로 언급으로 본다. \ 언급은 대소문자만 다른 항목도 찾는다.
  for (const text of ['[x](evidence\\Run1\\100%.txt)', '[x](<.\\evidence\\RUN1\\100%.txt> "제목")', '[r]: evidence\\Run1\\100%.txt',
    '[x](evidence/run1/100%.txt)', '[x](evidence/run1/100%#3.txt)', '[r]: evidence/run1/100%#3.txt', '[x](evidence\\Run1\\100%#3.txt)']) {
    held(text + '\n', escape);
  }
  recorded('[x](evidence\\Run1\\none%.txt) [y](evidence/run1/none%#3.txt)\n[r]: evidence\\Run1\\none%.txt\n');
  // 같은 줄의 다른 링크는 링크 쪽이 한 번만 보고한다. #·? 앞의 경로를 풀 수 있으면 그 뒤의 %는 보지 않는다.
  for (const text of ['[앞](evidence\\run1\\out.txt) [뒤](evidence\\Run1\\none%.txt)', '[앞](evidence\\Run1\\none%.txt) [뒤](evidence\\run1\\out.txt)',
    '[x](evidence\\run1\\out.txt#100%)', '[r]: evidence\\run1\\out.txt?100%']) {
    held(text + '\n', [{ reason: 'path-escape', path: 'evidence/run1/out.txt' }]);
  }
  // 외부 주소와 문서 안 앵커는 %를 풀지 않으므로 지금처럼 링크 대상이다.
  recorded('[x](x:evidence\\Run1\\100%.txt) [y](#evidence\\Run1\\100%.txt) [z](x:evidence/run1/issue#3.txt)\n');
  assert.deepEqual(outboxOf(a), []);
});

test('a backslash mention follows an exact name only, and otherwise every entry that differs only in case', async t => {
  const names = ['Run', 'run'];
  const probe = path.join(fx.base, `cased${++fx.counter}`);
  caseSensitiveFolder(probe);
  for (const name of names) fs.mkdirSync(path.join(probe, name), { recursive: true });
  if (fs.readdirSync(probe).length !== 2) {
    t.skip('no case-sensitive folder on this machine');
    return;
  }
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  const { dir } = complete(a, 'A');
  const { held, recorded } = recordChecks(a, 'A');
  const evidence = path.join(dir, 'evidence');
  const mention = text => `출력은 ${text} 참고.\n`;
  const escape = [{ reason: 'path-escape', path: 'test.md' }];
  // 두 폴더에 같은 두 이름을 같은 순서로 만들고 파일이 있는 쪽만 바꾼다. 그래서 목록이 이름으로 정해지든 만든 순서로 정해지든, 한쪽은 파일에 닿지 않는 항목이 먼저다.
  // p1·p2는 중간 폴더 두 단계(다른 쪽은 빈 폴더), q1·q2는 마지막 이름(다른 쪽은 폴더)이다.
  for (const [folder, full] of [['p1', 'run'], ['p2', 'Run']]) {
    for (const parent of [path.join(evidence, folder), path.join(evidence, folder, full)]) {
      caseSensitiveFolder(parent);
      for (const name of names) fs.mkdirSync(path.join(parent, name));
    }
    for (const name of ['out.txt', '결과.txt']) put(path.join(evidence, folder, full, full, name), 'out\n');
  }
  for (const [folder, full] of [['q1', 'run'], ['q2', 'Run']]) {
    caseSensitiveFolder(path.join(evidence, folder));
    for (const name of names) {
      const entry = path.join(evidence, folder, name);
      if (name === full) put(entry, 'out\n');
      else fs.mkdirSync(entry);
    }
  }
  for (const text of ['evidence\\p1\\RUN\\RUN\\out.txt', 'evidence\\p2\\RUN\\RUN\\out.txt', 'evidence\\q1\\RUN', 'evidence\\q2\\RUN',
    'evidence\\p1\\RUN\\RUN\\결과.txt', 'evidence\\p2\\RUN\\RUN\\결과.txt']) {
    held(mention(text), escape);
  }
  // 어느 갈래도 파일에 닿지 않으면 걸리지 않는다(없는 파일, 폴더만 가리키는 언급).
  // 글자 그대로 같은 이름이 있으면 그 항목만 따른다. 대소문자만 다른 쪽의 파일은 보지 않는다.
  recorded(['evidence\\p1\\RUN\\RUN\\none.txt', 'evidence\\p1\\RUN\\RUN', 'evidence\\p1\\Run\\run\\out.txt', 'evidence\\p1\\run\\Run\\out.txt',
    'evidence\\p2\\run\\Run\\out.txt', 'evidence\\p2\\Run\\run\\out.txt', 'evidence\\q1\\Run', 'evidence\\q2\\run', 'evidence\\q1\\Run#3', 'evidence\\q2\\run#3',
    'evidence\\p1\\RUN\\RUN\\없음.txt', 'evidence\\p1\\Run\\run\\결과.txt', 'evidence\\p2\\run\\Run\\결과.txt'].map(mention).join(''));
  // 목록을 읽지 못한 갈래는 닿지 않은 것으로 보고 다른 갈래를 본다. unreadable은 증거 예산을 세다가 낸다.
  // 실제로 읽을 수 없는 폴더다. Windows와 권한을 무시하는 관리자에서는 만들 수 없다.
  const closable = process.platform !== 'win32' && process.getuid() !== 0;
  await t.test('a folder without read permission', { skip: !closable && 'permissions do not stop reads here' }, () => {
    const closed = path.join(evidence, 'p1', 'Run');
    const unreadable = { reason: 'unreadable', path: null };
    fs.chmodSync(closed, 0);
    try {
      held(mention('evidence\\p1\\RUN\\RUN\\out.txt'), [unreadable, ...escape]);
      held(mention('evidence\\p1\\RUN\\RUN\\none.txt'), [unreadable]);
      // 링크가 지나는 폴더의 목록을 읽지 못하면 없는 파일이 아니라 그 링크의 unreadable이다.
      held('[출력](evidence/p1/Run/out.txt)\n', [unreadable, { reason: 'unreadable', path: 'evidence/p1/Run/out.txt' }]);
    } finally {
      fs.chmodSync(closed, 0o755);
    }
  });
  assert.deepEqual(outboxOf(a), []);
});

test('a record md with long runs of end marks inside mentions is recorded in time with the same evidence', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  // 끝 기호 런 뒤에 다른 글자가 붙은 언급이다. 런마다 끝까지 되추적해 떼면 이 길이에서 몇 분이 걸려 제한 시간을 넘긴다.
  // 조사가 붙은 두 언급은 ASCII 경로까지의 후보로 실제 파일을 찾고, 나머지는 파일이 없는 언급이다.
  // \는 구분자로도 읽는다. 경로의 구성 요소를 인자로 펼쳐 풀면 이만한 런은 인자 수 한도로 error(internal)가 된다.
  // #·? 런이 든 \ 언급은 #·?마다 끊은 이름을 찾으면 역시 길이의 제곱이 걸린다. #·? 뒤의 구분자는 몇 개든 한도가 없다.
  const length = 500_000;
  const mentions = [`evidence/uncited.txt${'.'.repeat(length)}에`, `captures/more.png${':!?'.repeat(length / 3)}에`,
    `evidence/none${'.'.repeat(length)}x`, `evidence/none${'\\'.repeat(length)}x`,
    `evidence\\none${'#?'.repeat(length / 2)}x`, `evidence\\none#${'/'.repeat(length)}x`];
  // 닫는 괄호가 없는 링크 안의 런이다. 링크를 찾는 세 곳(기록 md의 줄, Workflow Evidence 칸, 선행 선언)에 둔다.
  const open = `[x](evidence/none${'.'.repeat(length)}x`;
  const { dir } = complete(a, 'A', { files: { 'guide-update.md': `# 안내\n\n${[...mentions, open].join('\n')}\n`, 'captures/more.png': 'png\n' },
    doc: { extra: { implementation: ' ' + open } } });
  const task = path.join(dir, 'task.md');
  put(task, swap(fs.readFileSync(task, 'utf8'), '## Dependencies\n\n- []', `## Dependencies\n\n- [] ${open}`));
  const out = cliInTime('result', a, ...Object.values(T.A.key));
  assert.deepEqual([out.exit, out.result.status, out.result.issues], [0, 'recorded', []], JSON.stringify(out.result));
  assert.deepEqual(JSON.parse(recordOf(a, out.result.resultId)).files.map(item => item.path),
    ['captures/more.png', 'captures/shot.png', 'commit.md', 'design-guide-update.md', 'evidence/results.txt', 'evidence/summary.json',
      'evidence/uncited.txt', 'guide-update.md', 'implementation.md', 'review.md', 'task.md', 'test.md']);
});

test('a long name followed by many short names with parent folders resolves in time to the same evidence', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  // 끝 기호 글자만으로 된 긴 이름 뒤에 짧은 이름과 ..가 되풀이된다. ..마다 앞의 경로를 모두 다시 읽으면 길이의 제곱이 걸려 제한 시간을 넘긴다.
  // 경로를 푸는 세 곳(기록 md의 언급과 링크, task.md 선언 줄의 링크, 공통 검증 링크)에 모두 두어, 한 곳만 옛 풀이여도 실패한다.
  // climb은 느린 풀이를 제한 시간으로 잡는다. task.md의 두 링크는 선언 줄과 공통 검증에서 한 번씩만 풀려 시간 여유가 작으므로 deep을 쓴다.
  // deep의 구성 요소는 인자 수 한도(12만 개쯤)보다 많아, 구성 요소를 인자로 펼치는 옛 풀이는 시간과 관계없이 실패한다.
  const climb = `none${'!'.repeat(750_000)}${'/!/..'.repeat(50_000)}`, deep = `none${'!'.repeat(500_000)}${'/!/..'.repeat(100_000)}`;
  const back = climb.replaceAll('/', '\\'), dotted = `none${'.'.repeat(750_000)}${'\\...\\..'.repeat(50_000)}`;
  const records = [`evidence/${climb}x`, `evidence\\${back}x`, `evidence\\?${back}x`, `evidence\\${dotted}x?x`,
    `[출력](evidence/${climb}/../uncited.txt)`];
  const { dir } = complete(a, 'A', { files: { 'guide-update.md': `# 안내\n\n${records.join('\n')}\n` } });
  put(path.join(dir, '..', 'phase.md'), '# Phase: P01 core\n\n## Common Validation\n\n| ID | Command / Method | Cwd |\n| :--- | :--- | :--- |\n| CV1 | 명령 | 루트 |\n');
  const task = path.join(dir, 'task.md');
  put(task, swap(swap(fs.readFileSync(task, 'utf8'), '## Decision Summary\n', `## Decision Summary\n\n[출력](evidence/${deep}/../uncited.txt)\n`),
    '| AC1 | 명령 |', `| AC1 | [CV1](evidence/${deep}/../../../phase.md#common-validation) |`));
  const out = cliInTime('result', a, ...Object.values(T.A.key));
  assert.deepEqual([out.exit, out.result.status, out.result.issues], [0, 'recorded', []], JSON.stringify(out.result));
  assert.deepEqual(JSON.parse(recordOf(a, out.result.resultId)).files.map(item => item.path).filter(name => !name.endsWith('.md')),
    ['captures/shot.png', 'evidence/results.txt', 'evidence/summary.json', 'evidence/uncited.txt']);
});

test('a task with many record md files, citations and folder entries is recorded in time with the same evidence', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  // 기록 md나 인용마다 폴더 목록을 다시 읽으면 그 수와 폴더 항목 수를 곱한 만큼 걸려 제한 시간을 넘긴다. 목록이 길도록 빈 폴더도 둔다.
  // 형식에 맞는 언급과 맞지 않는 언급은 서로 다른 목록을 본다. 한쪽만 다시 읽어도 실패하도록 둘 다 많이 둔다. 모두 파일이 없는 언급이다.
  const reports = Array.from({ length: 200 }, (_, index) => `r${index}.md`);
  const absent = Array.from({ length: 4000 }, (_, index) => `captures/none${index}.txt, evidence/없음${index}`).join('\n');
  const { dir } = complete(a, 'A', {
    files: { ...Object.fromEntries(reports.map(name => [name, `# 기록\n\n${name}을 확인했다.\n`])), 'guide-update.md': `# 안내\n\n${absent}\n`,
      'test.md': '# 테스트\n\n실행 결과는 `evidence/results.txt`에 있다.\n', 'captures/shot.png': null },
    doc: { extra: { implementation: ' ' + reports.map(name => `[기록](./${name})`).join(' ') } },
  });
  for (let index = 0; index < 20_000; index++) fs.mkdirSync(path.join(dir, `d${index}`));
  const out = cliInTime('result', a, ...Object.values(T.A.key));
  assert.deepEqual([out.exit, out.result.status, out.result.issues], [0, 'recorded', []], JSON.stringify(out.result));
  assert.deepEqual(JSON.parse(recordOf(a, out.result.resultId)).files.map(item => item.path), ['commit.md', 'design-guide-update.md',
    'evidence/results.txt', 'evidence/summary.json', 'guide-update.md', 'implementation.md', 'review.md', 'task.md', 'test.md', ...reports].sort());
});

test('long runs of scheme or token characters are checked for secrets in time with the same result', async t => {
  const { spaceOf } = setup();
  // 낱말 경계(URL)나 eyJ(JWT)마다 런의 끝까지 다시 훑으면 길이의 제곱이 걸려 제한 시간을 넘긴다. 두 런은 서로의 규칙에서는 바로 끝난다.
  // 근거 파일과 history 기록에 함께 둔다. 런 뒤에 붙인 값은 실제 비밀이 아닌 합성 값이다(조각을 잇는다).
  const inputs = [
    ['A', 'a URL scheme', '.a'.repeat(500_000), ['b:', '//demo:', 'Zq8x', 'Lm2P', '@db.invalid'].join('')],
    ['B', 'a JWT header', '_eyJ'.repeat(250_000), ['.', 'Zq8xLm2P', 'w7rT', '.', 'k3VnHd5w'].join('')],
  ];
  for (const [name, label, chars, value] of inputs) {
    await t.test(label, () => {
      const space = spaceOf(name).path;
      const history = text => `# 2026-01-02\n\n${historyRecord(1, 'registered', name)}\n` +
        swap(historyRecord(2, 'done', name), '- Evidence: 없음', `- Evidence: ${text}`);
      const { dir } = complete(space, name, { history: history(chars + value), files: { 'evidence/run.txt': chars + '\n',
        'evidence/value.txt': `${chars}${value}\n`, 'guide-update.md': '# 안내\n\n[런](./evidence/run.txt) [값](./evidence/value.txt)\n' } });
      const within = () => cliInTime('result', space, ...Object.values(T[name].key));
      const held = within();
      expectBlocked(held, ['files', 'history-secret'], [{ reason: 'secret', path: 'evidence/value.txt' }]);
      assert.equal(JSON.stringify(held.result).includes(value), false);
      put(path.join(dir, 'evidence', 'value.txt'), chars + '\n');
      put(path.join(space, '.memory', 'history', '2026-01-02.md'), history(chars));
      const out = within();
      assert.deepEqual([out.exit, out.result.status, out.result.issues], [0, 'recorded', []], JSON.stringify(out.result));
    });
  }
});

test('secret values of millions of characters are held as secrets instead of stopping with an error', async t => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  const { dir } = complete(a, 'A', { files: { 'evidence/value.txt': 'x\n', 'guide-update.md': '# 안내\n\n[값](./evidence/value.txt)\n' } });
  // 규칙이 값의 글자마다 정규식 스택을 쓰면 이만한 길이에서 예외가 나고, 어느 파일 때문인지 알 수 없는 error(internal)로 멈춘다.
  // 규칙마다 근거 파일과 history 기록에 함께 둔다. 값은 실제 비밀이 아닌 합성 값이다(조각을 잇는다).
  const long = 'a1'.repeat(4_000_000);
  const values = [
    ['a GitHub token', 'ghp_'], ['a fine-grained GitHub token', 'github_pat_'], ['a GitLab token', 'glpat-'], ['an npm token', 'npm_'],
    ['a Slack token', 'xoxb-'], ['an sk- key', 'sk-'], ['an Authorization header', 'Authorization: Bearer '], ['a password', 'password='],
    ['a token', 'token='], ['a JWT', ['ey', 'J', 'Zq8xLm2Pw7', '.'].join(''), '.k3Vn'],
  ];
  for (const [label, head, tail = ''] of values) {
    await t.test(label, () => {
      const value = head + long + tail;
      put(path.join(dir, 'evidence', 'value.txt'), value + '\n');
      put(path.join(a, '.memory', 'history', '2026-01-02.md'), `# 2026-01-02\n\n${historyRecord(1, 'registered', 'A')}\n` +
        swap(historyRecord(2, 'done', 'A'), '- Evidence: 없음', `- Evidence: ${value}`));
      expectBlocked(cli('result', a, ...Object.values(T.A.key)), ['files', 'history-secret'], [{ reason: 'secret', path: 'evidence/value.txt' }]);
    });
  }
});

test('declaration lines with long runs of unclosed brackets or external links are read in time with the same result', async t => {
  const { spaceOf } = setup();
  // 닫히지 않은 [마다, 외부 링크마다 남은 줄을 다시 훑거나 옛 Depends On 줄마다 문서의 정의를 다시 모으면 길이의 제곱이 걸려 제한 시간을 넘긴다.
  const inputs = [
    ['A', 'unclosed brackets', '['.repeat(500_000)],
    ['B', 'unclosed external links', '[a](//x'.repeat(200_000) + ')'],
    ['C', 'external links without text and old Depends On lines', '](<//x '.repeat(160_000) + ')', '- Depends On: 없음\n'.repeat(40_000)],
  ];
  for (const [name, label, line, metadata = ''] of inputs) {
    await t.test(label, () => {
      const space = spaceOf(name).path;
      const task = path.join(complete(space, name).dir, 'task.md');
      const done = swap(fs.readFileSync(task, 'utf8'), '- Commit Policy: auto\n', `- Commit Policy: auto\n${metadata}`);
      const declared = text => {
        put(task, swap(done, '## Dependencies\n\n- []', `## Dependencies\n\n- [] ${text}`));
        return cliInTime('result', space, ...Object.values(T[name].key));
      };
      // 같은 줄의 뒤에 풀 수 없는 선행 선언이 있으면 지금처럼 멈춘다.
      expectBlocked(declared(`${line} [P01-T09](https://example.invalid/T09-other/task.md)`), ['contract-unreadable']);
      const out = declared(line);
      assert.deepEqual([out.exit, out.result.status, out.result.issues], [0, 'recorded', []], JSON.stringify(out.result));
    });
  }
});

test('backslash mentions are checked in time against many entries, many names that differ only in case and many links', async t => {
  const { spaceOf } = setup();
  const guide = mentions => ({ 'guide-update.md': `# 안내\n\n${mentions}\n` });
  const within = name => cliInTime('result', spaceOf(name).path, ...Object.values(T[name].key));
  const recorded = out => assert.deepEqual([out.exit, out.result.status, out.result.issues], [0, 'recorded', []], JSON.stringify(out.result));

  // 항목마다 언급 이름 전체의 대소문자를 바꾸면 항목 수와 이름 길이를 곱한 만큼 걸린다. 하위 폴더는 증거 예산에 들지 않는다.
  await t.test('a long name in a folder with many entries', () => {
    const { dir } = complete(spaceOf('A').path, 'A', { files: guide(`evidence\\${'n'.repeat(500_000)}에\n`.repeat(8)) });
    for (let index = 0; index < 6000; index++) fs.mkdirSync(path.join(dir, 'evidence', `d${index}`));
    recorded(within('A'));
  });

  // 언급마다 그 줄의 링크 범위를 처음부터 훑으면 링크 수와 언급 수를 곱한 만큼 걸린다.
  await t.test('a line with many links and mentions', () => {
    complete(spaceOf('B').path, 'B', { files: guide(`${'[a](#b) '.repeat(10)}evidence\\z `.repeat(40_000)) });
    recorded(within('B'));
  });

  // 모두 소문자인 이름과 대소문자만 다른 이름들이다.
  const letters = 'abcdefghijk';
  const variants = Array.from({ length: 2 ** letters.length - 1 }, (_, number) =>
    [...letters].map((letter, index) => number + 1 >> index & 1 ? letter.toUpperCase() : letter).join(''));

  // # 앞까지의 이름과 대소문자만 다른 파일마다 목록을 다시 거르면 파일 수의 제곱이 걸린다. 그 이름은 / 언급이라 path-alias다.
  await t.test('many files that differ only in case', t => {
    const { dir } = complete(spaceOf('C').path, 'C', { files: guide(`evidence/run/${letters}#x\\y\n`.repeat(200)) });
    const folder = path.join(dir, 'evidence', 'run');
    caseSensitiveFolder(folder);
    for (const name of variants) fs.writeFileSync(path.join(folder, name), 'x\n');
    if (fs.readdirSync(folder).length !== variants.length) {
      t.skip('no case-sensitive folder on this machine');
      return;
    }
    expectBlocked(within('C'), ['files'], [{ reason: 'budget', path: null }, { reason: 'path-alias', path: `evidence/run/${letters}` }]);
  });

  // 대소문자만 다른 폴더마다 다음 이름의 대소문자를 다시 바꾸면 폴더 수와 이름 길이를 곱한 만큼 걸린다. 빈 폴더와 항목이 있는 폴더를 함께 둔다.
  await t.test('a long name under many folders that differ only in case', t => {
    const { spaceOf } = setup();
    const a = spaceOf('A').path;
    const { dir } = complete(a, 'A', { files: { ...guide(`evidence\\run\\${letters}\\${'n'.repeat(1_000_000)}에\n`.repeat(8)),
      'test.md': `# 테스트\n\n출력은 evidence\\run\\${letters}\\out.txt 참고.\n` } });
    const folder = path.join(dir, 'evidence', 'run');
    caseSensitiveFolder(folder);
    for (const [index, name] of variants.entries()) fs.mkdirSync(path.join(folder, name, ...index % 2 ? ['x'] : []), { recursive: true });
    if (fs.readdirSync(folder).length !== variants.length) {
      t.skip('no case-sensitive folder on this machine');
      return;
    }
    // 실제 파일에 닿는 언급은 test.md의 하나뿐이다.
    put(path.join(folder, variants.at(-1), 'out.txt'), 'x\n');
    expectBlocked(cliInTime('result', a, ...Object.values(T.A.key)), ['files'], [{ reason: 'path-escape', path: 'test.md' }]);
  });
});

test('the root records its own assigned task, and an interrupted or concurrent run converges', () => {
  const { project, spaceOf } = setup({ root: true });
  const rootTask = ['A', 'B', 'C'].find(name => spaceOf(name).role === 'root');
  const done = complete(project, rootTask);
  assert.equal(run(project, rootTask).result.status, 'recorded');
  const [name] = outboxOf(project);
  const bytes = recordOf(project, name.slice(0, 64));
  // 같은 Task의 기록이 끝난 뒤 잠금 해제 전에 멈춘 경우: 다시 실행하면 같은 결과다.
  fs.rmSync(path.join(project, '.memory', 'worktrees', 'outbox'), { recursive: true });
  const stopped = result(['result', project, ...Object.values(T[rootTask].key)], { onStep(step) { if (step === 'written') throw new Error('stop'); } });
  assert.deepEqual([stopped.exit, stopped.result.status], [2, 'error']);
  assert.equal(fs.existsSync(path.join(project, '.memory', 'worktrees', 'writer.lock')), false);
  assert.deepEqual(recordOf(project, name.slice(0, 64)), bytes);
  assert.equal(run(project, rootTask).result.status, 'exists');
  // 소유자가 끝난 이 Task의 잠금은 이어받고, 다른 요청이 잡고 있으면 busy다.
  const control = path.join(project, '.memory', 'worktrees');
  const registry = JSON.parse(fs.readFileSync(path.join(control, 'registry.json'), 'utf8'));
  const k = T[rootTask].key;
  const operationId = hash(Buffer.from(JSON.stringify(['result', registry.rootId, k.planId, k.phaseId, k.taskId]), 'utf8')).slice(0, 32);
  const ended = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  const lock = owner => ({ version: 1, operationId: owner, workspaceId: registry.rootId, ownerNonce: id(), createdAt: '2026-01-02T10:00:00+09:00',
    expectedGeneration: registry.generation, pid: ended, host: os.hostname() });
  put(path.join(control, 'writer.lock'), JSON.stringify(lock(operationId)));
  assert.equal(run(project, rootTask).result.status, 'exists');
  assert.equal(fs.existsSync(path.join(control, 'writer.lock')), false);
  const other = id();
  put(path.join(control, 'writer.lock'), JSON.stringify({ ...lock(other), pid: process.pid }));
  const busy = run(project, rootTask);
  assert.deepEqual([busy.exit, busy.result.status, busy.result.reasons, busy.result.operation], [1, 'busy', ['held'], operationId]);
  fs.rmSync(path.join(control, 'writer.lock'));
  // 끝나지 않은 다른 쓰기의 journal이 있으면 기록하지 않는다.
  put(path.join(control, 'journal.json'), JSON.stringify({ version: 1, operationId: other, kind: 'task', workspaceId: registry.rootId,
    step: 'prepared', targets: [], history: null }));
  expectBlocked(run(project, rootTask), ['journal-conflict']);
  fs.rmSync(path.join(control, 'journal.json'));
  // 결과 기록은 쓰기 관문의 대상이 아니다(task·cleanup으로 바꾸거나 지울 수 없다).
  const source = path.join(fx.requests, `body${++fx.counter}.json`);
  put(source, '{}\n');
  const outboxTarget = `worktrees/outbox/${name}`;
  for (const kind of ['task', 'cleanup']) {
    const denied = write(['write', project, requestFile({ version: 1, operationId: id(), workspaceId: registry.rootId, kind,
      generation: registry.generation, session: kind === 'task' ? id() : null, replaces: null, task: kind === 'task' ? k : null,
      files: [{ path: outboxTarget, before: hash(bytes), after: kind === 'task' ? hash(fs.readFileSync(source)) : null,
        source: kind === 'task' ? source : null }], folders: [], history: null })]);
    assert.deepEqual([denied.result.status, denied.result.reason], ['invalid', 'target'], kind);
  }
  assert.deepEqual(recordOf(project, name.slice(0, 64)), bytes);
  assert.equal(done.dir.startsWith(project), true);
});

test('a later commit in the same space does not change the recorded commit, and custom stage reports are listed', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  const extra = {
    implementation: ' · [조사](./investigation.md) · [작업 메모](./work/x.md)',
    review: ' · [재차수](./review-r2.md)',
  };
  const { oid, dir } = complete(a, 'A', { doc: { extra }, files: {
    'investigation.md': '# 조사\n\n[원본](./evidence/source.txt)\n',
    'review-r2.md': '# 재리뷰\n\n![두 번째](./captures/round2.png)\n',
    'work/x.md': '# 메모\n',
    'evidence/source.txt': 'source\n',
    'captures/round2.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 9]),
  } });
  // 같은 공간에서 다음 일이 커밋을 더 쌓았다. 기록할 커밋은 Task 기록의 커밋이고 HEAD가 아니다.
  put(path.join(a, 'src', 'later.js'), '// later\n');
  fx.git(a, 'add', '--', 'src/later.js');
  fx.git(a, 'commit', '-q', '-m', 'later work');
  const head = headOf(a);
  assert.notEqual(head, oid);
  const out = run(a, 'A');
  assert.equal(out.result.status, 'recorded', JSON.stringify(out.result));
  const record = JSON.parse(recordOf(a, out.result.resultId));
  assert.deepEqual([record.commitOid, record.fromOid], [oid, fx.git(a, 'rev-parse', `${oid}^`).trim()]);
  assert.notEqual(record.fromOid, fx.git(a, 'rev-parse', 'HEAD~1').trim());
  const listed = record.files.map(item => [item.path, item.purpose]);
  for (const entry of [['investigation.md', 'report'], ['review-r2.md', 'report'], ['evidence/source.txt', 'evidence'],
    ['captures/round2.png', 'capture']]) assert(listed.some(item => item[0] === entry[0] && item[1] === entry[1]), JSON.stringify(listed));
  assert.equal(listed.some(item => item[0].startsWith('work/')), false);
  assert.deepEqual(resultStatus(['result-status', a]).result.results.map(item => item.state), ['recorded']);
  fs.rmSync(path.join(a, '.memory', 'worktrees', 'outbox'), { recursive: true });
  // 커스텀 보고가 없으면 missing, 비밀이 있으면 secret이다.
  const investigation = path.join(dir, 'investigation.md');
  const kept = fs.readFileSync(investigation);
  fs.rmSync(investigation);
  const missing = run(a, 'A');
  assert(missing.result.issues.some(item => item.reason === 'missing' && item.path === 'investigation.md'), JSON.stringify(missing.result));
  put(investigation, kept.toString('utf8') + 'API_TOKEN=Rk3Vq9Lm2Xp7\n');
  const secret = run(a, 'A');
  assert.deepEqual(secret.result.issues, [{ reason: 'secret', path: 'investigation.md' }]);
  assert.equal(JSON.stringify(secret.result).includes('Rk3Vq9Lm2Xp7'), false);
});

test('a commit already in the assignment base is not this space result, and history digests ignore line endings', () => {
  const { spaceOf } = setup({ baseTask: 'A' });
  const a = spaceOf('A').path;
  const base = headOf(a);
  const { dir } = complete(a, 'A', { commit: false });
  put(path.join(dir, 'task.md'), doneDoc('A', { commit: base }));
  put(path.join(dir, 'commit.md'), reportFiles(true)['commit.md']);
  expectBlocked(run(a, 'A'), ['commit-mismatch']);
  // CRLF로 저장된 history도 같은 지문이다.
  const oid = commitTask(a, 'A');
  put(path.join(dir, 'task.md'), doneDoc('A', { commit: oid }));
  const lf = `# 2026-01-02\n\n${historyRecord(1, 'registered', 'A')}\n${historyRecord(2, 'done', 'A')}`;
  put(path.join(a, '.memory', 'history', '2026-01-02.md'), lf.replaceAll('\n', '\r\n'));
  const out = run(a, 'A');
  assert.equal(out.result.status, 'recorded', JSON.stringify(out.result));
  const blocks = lf.split(/(?=^## \[기록 )/m).slice(1).map(block => block.replace(/\n+$/, ''));
  assert.deepEqual(JSON.parse(recordOf(a, out.result.resultId)).events.map(event => event.sha256),
    blocks.map(block => hash(Buffer.from(block, 'utf8'))));
});

test('another request that meets an interrupted result lock can find the task to rerun from the status report', () => {
  const { project, spaceOf } = setup({ root: true });
  const rootTask = ['A', 'B', 'C'].find(name => spaceOf(name).role === 'root');
  const { dir } = complete(project, rootTask);
  const control = path.join(project, '.memory', 'worktrees');
  const memoryFiles = ['history/2026-01-02.md', 'current.md'].map(name => path.join(project, '.memory', ...name.split('/')));
  const before = [path.join(dir, 'task.md'), ...memoryFiles].map(file => fs.readFileSync(file));
  const registry = JSON.parse(fs.readFileSync(path.join(control, 'registry.json'), 'utf8'));
  const status = resultStatus(['result-status', project]).result.results;
  const entry = status.find(item => sameKey(item.key, T[rootTask].key));
  assert.equal(entry.state, 'unrecorded');
  assert.match(entry.operation, /^[0-9a-f]{32}$/);
  // 그 operation으로 남은 잠금(소유자 종료)을 다른 관문 요청이 만나면 interrupted이고 같은 operation을 알려 준다.
  const ended = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  put(path.join(control, 'writer.lock'), JSON.stringify({ version: 1, operationId: entry.operation, workspaceId: registry.rootId, ownerNonce: id(),
    createdAt: '2026-01-02T10:00:00+09:00', expectedGeneration: registry.generation, pid: ended, host: os.hostname() }));
  const source = path.join(fx.requests, `plan${++fx.counter}.md`);
  put(source, '# Plan\n');
  const request = requestFile({ version: 1, operationId: id(), workspaceId: registry.rootId, kind: 'plan', generation: registry.generation,
    session: null, replaces: null, task: null, files: [{ path: 'plans/extra.md', before: null, after: hash(fs.readFileSync(source)), source }],
    folders: [], history: null });
  const blockedWrite = write(['write', project, request]);
  assert.deepEqual([blockedWrite.result.status, blockedWrite.result.reason, blockedWrite.result.operation], ['busy', 'interrupted', entry.operation],
    JSON.stringify(blockedWrite.result));
  // 상태 목록의 그 Task를 다시 기록하면 잠금을 이어받아 풀고, 관문 요청은 다시 진행된다.
  assert.equal(run(project, rootTask).result.status, 'recorded');
  assert.equal(fs.existsSync(path.join(control, 'writer.lock')), false);
  assert.equal(write(['write', project, request]).result.status, 'applied');
  // 루트 자신의 기록도 Task 기록·history·current를 바꾸지 않는다.
  assert.deepEqual([path.join(dir, 'task.md'), ...memoryFiles].map(file => fs.readFileSync(file)), before);
});

test('a wrong record number holds only its own task in the status report', () => {
  // B는 A의 뒤 Task라 같은 공간에 배정된다.
  const { spaceOf } = setup({ prepare: project => put(path.join(taskDir(project, 'B'), 'task.md'), swap(pendingDoc('B'), '## Dependencies\n\n- []',
    `## Dependencies\n\n- [${T.A.key.taskId}](../${path.basename(folderOf('A'))}/task.md)`)) });
  const a = spaceOf('A').path;
  assert.equal(spaceOf('B').path, a);
  complete(a, 'A', { history: `# 2026-01-02\n\n${historyRecord(0, 'done', 'A')}` });
  const made = run(a, 'A');
  assert.deepEqual([made.exit, made.result.status, made.result.reasons], [2, 'error', ['history-unreadable']]);
  assert.deepEqual(outboxOf(a), []);
  const listed = resultStatus(['result-status', a]);
  assert.deepEqual([listed.exit, listed.result.status], [0, 'listed'], JSON.stringify(listed.result));
  assert.deepEqual(listed.result.results.map(item => [item.key.taskId, item.state, item.reasons]),
    [['P01-T01', 'held', ['history-unreadable']], ['P01-T02', 'pending', []]]);
  assert.equal(fs.existsSync(path.join(a, '.memory', 'worktrees', 'writer.lock')), false);
});

test('a task history record with a secret-looking value is held before the result is recorded, and the same command records it once fixed', () => {
  const { spaceOf } = setup();
  const a = spaceOf('A').path;
  // 실제 비밀 형태가 아닌 합성 값이다(조각을 잇는다).
  const value = ['Zq8x', 'Lm2P', 'w7rT', 'k3Vn'].join('');
  const secret = ['pass', 'word=', value].join('');
  const clean = `# 2026-01-02\n\n${historyRecord(1, 'registered', 'A')}\n${historyRecord(2, 'done', 'A')}`;
  const tainted = clean.replace(/- Evidence: 없음\n- Status: 완료\n$/, `- Evidence: ${secret}\n- Status: 완료\n`);
  assert.notEqual(tainted, clean);
  complete(a, 'A', { history: tainted });
  const held = run(a, 'A');
  expectBlocked(held, ['history-secret']);
  assert(!JSON.stringify(held.result).includes(value));
  assert.deepEqual(outboxOf(a), []);
  // 결과 상태도 같은 사유로 보류한다. 값은 출력에 없다.
  const listed = resultStatus(['result-status', a]);
  const itemA = listed.result.results.find(item => sameKey(item.key, T.A.key));
  assert.deepEqual([itemA.state, itemA.reasons], ['held', ['history-secret']]);
  assert(!JSON.stringify(listed.result).includes(value));
  // 다른 Task의 기록은 이 Task의 events가 아니다. 이 Task 기록을 바로잡으면 같은 명령이 기록한다.
  const other = historyRecord(3, 'done', 'B').replace('- Evidence: 없음', `- Evidence: ${secret}`);
  put(path.join(a, '.memory', 'history', '2026-01-02.md'), `${clean}\n${other}`);
  const fixed = run(a, 'A');
  assert.equal(fixed.result.status, 'recorded', JSON.stringify(fixed.result));
  assert.equal(outboxOf(a).length, 1);
});
