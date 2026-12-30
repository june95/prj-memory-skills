import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';

// 검증한 통합 결과의 기준 브랜치 반영(worktrees.md의 Promotion) 회귀. 모든 자료는 OS 임시 폴더의 격리 저장소에서만 만든다.
// 시나리오마다 저장소가 따로라 동시에 실행한다. 그래서 git과 도우미는 모두 기다리지 않는 호출로 부른다.
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const references = path.join(repository, '.agents/skills/memory-execute/references');
const helperSource = path.join(references, 'worktrees.mjs');
const concurrency = Math.max(2, Math.min(4, Math.floor(os.availableParallelism() / 4)));

const id = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = file => fs.readFileSync(file, 'utf8');
const integrationIdOf = batchId => hash(Buffer.from(`${batchId}\0integration`, 'utf8')).slice(0, 32);

const planX = '2026-01-01-demo';
const phaseId = 'P01-core';
const key = taskId => ({ planId: planX, phaseId, taskId });
// C는 B의 뒤 Task라 같은 공간에 배정된다. D가 쓰는 build 폴더는 Git이 무시하고, D의 마지막 Criteria는 길다. E는 배정하지 않는 루트의 독립 Task다.
const T = {
  A: { key: key('P01-T01'), slug: 'alpha', writes: ['src/a.js'] },
  B: { key: key('P01-T02'), slug: 'beta', writes: ['src/b.js'] },
  C: { key: key('P01-T03'), slug: 'gamma', writes: ['src/c.js'], after: 'B' },
  D: { key: key('P01-T04'), slug: 'delta', writes: ['build/d.txt'], more: ['가'.repeat(250)] },
  E: { key: key('P01-T05'), slug: 'epsilon', writes: ['src/e.js'] },
};
const names = Object.keys(T);
const taskFolder = name => `T${T[name].key.taskId.slice(-2)}-${T[name].slug}`;
const folderOf = name => `phases/${planX}/${phaseId}/${taskFolder(name)}`;
const taskDir = (space, name) => path.join(space, '.memory', ...folderOf(name).split('/'));
const taskFile = (space, name) => path.join(taskDir(space, name), 'task.md');
const keyArgs = name => Object.values(T[name].key);
const nameOf = item => names.find(name => T[name].key.taskId === item.taskId);
const declare = name => ({ key: T[name].key, writes: T[name].writes, reads: [], contracts: [], integrationRequired: true });

/** 바꿀 글이 꼭 있어야 한다. 템플릿이 바뀌면 fixture가 조용히 어긋나지 않게 한다. */
function swap(text, from, to) {
  assert(typeof from === 'string' ? text.includes(from) : text.search(from) >= 0, 'fixture text not found: ' + from);
  return text.replace(from, to);
}

const templateBlock = (() => {
  const block = read(path.join(references, 'templates.md')).match(/^## Task\n[\s\S]*?^```markdown\n([\s\S]*?)^```$/m)?.[1];
  assert(block, 'Task template block');
  return block;
})();
const judgment = '판정: 2026-12-10T10:00:01+09:00 · 규약: references/review.md#review-applicability · sha256: 0123456789ab' +
  ' · 통제·경로: 해당 없음(문서 변경) · 전담: 불필요 · 계획: 같음';

/**
 * 템플릿 형식의 Task 기록이다. commit이 있으면 그 커밋으로, unchanged면 커밋 없이 모든 단계를 마친 기록이고, 둘 다 없으면 루트의 등록
 * 사본(pending)이다.
 */
function taskDoc(name, commit = null, { revision = 1, unchanged = false } = {}) {
  const { key: k, after: previous } = T[name];
  const pick = (done, before) => commit || unchanged ? done : before;
  let text = templateBlock;
  text = swap(text, '# Task: T01 {작업명}', `# Task: ${k.taskId} demo`);
  text = swap(text, '- Plan ID: YYYY-MM-DD-feature', `- Plan ID: ${k.planId}`);
  text = swap(text, '- Phase ID: P01-phase', `- Phase ID: ${k.phaseId}`);
  text = swap(text, '- Task ID: P01-T01', `- Task ID: ${k.taskId}`);
  text = swap(text, '- Blueprint Revision: 1', `- Blueprint Revision: ${revision}`);
  text = swap(text, '## Status: pending', `## Status: ${pick('done', 'pending')}`);
  text = swap(text, /^## Goal\n\n.*$/m, '## Goal\n\n결과를 만든다.');
  text = swap(text, /^## Dependencies\n\n.*$/m,
    `## Dependencies\n\n- ${previous ? `[${T[previous].key.taskId}](../${taskFolder(previous)}/task.md)` : '[]'}`);
  const passed = pick('passed', 'pending'), skipped = pick('skipped', 'pending');
  const rows = [
    '| reference | 해당 없음 | 조사 근거가 이미 있음 | skipped | 없음 |',
    `| design-guide-update | 필수 | 정본 계약 반영 | ${passed} | ${pick('[설계 반영](./design-guide-update.md)', '없음')} |`,
    `| implementation | 필수 | 구현 | ${passed} | ${pick('[구현](./implementation.md)', '없음')} |`,
    `| review | 필수 | 판정 기준이 바뀐다. ${pick(judgment, '')} | ${passed} | ${pick('[리뷰](./review.md)', '없음')} |`,
    `| review-action | 필요 시 | actionable finding 발생 | ${skipped} | ${pick('finding 없음', '없음')} |`,
    `| test | 필수 | 완료 조건 검증 | ${passed} | ${pick('[테스트](./test.md)', '없음')} |`,
    `| guide-update | 필요 시 | 공유 안내 영향 | ${skipped} | ${pick('영향 없음', '없음')} |`,
    '| refactor | 해당 없음 | 정리 요청 없음 | skipped | 없음 |',
    `| commit-check | 필수 | Git 변경 | ${passed} | ${pick('[Completion Check](#completion-check). ready', '없음')} |`,
    unchanged ? '| commit | 필요 시 | 바꿀 파일이 없어 커밋하지 않았다. | skipped | 없음 |'
      : `| commit | 필요 시 | auto 정책과 실제 변경 | ${passed} | ${pick('[커밋](./commit.md)', '없음')} |`,
  ];
  text = swap(text, /(\| Stage \| Applicability \| Reason \/ Trigger \| Status \| Evidence \|\n\|[^\n]*\n)(?:\|[^\n]*\n)+/,
    (match, head) => head + rows.join('\n') + '\n');
  text = swap(text, /^\| \{완료 조건\(예: AC1\)\} \|.*$/m, ['AC1', 'AC2', ...T[name].more ?? []].map(id => `| ${id} | 명령 | 저장소 root | 통과 |`).join('\n'));
  if (!commit && !unchanged) return text;
  text = swap(text, /^- Validation Map:.*$/m, '- Validation Map:\n' +
    ['AC1', 'AC2', ...T[name].more ?? []].map(id => '  - 검증: ' + id + ' · 결과: pass · 근거: [테스트](./test.md) · 예외: 없음').join('\n'));
  text = swap(text, /^- Review Snapshot Match:.*$/m, '- Review Snapshot Match: ' +
    (commit ? '대조 1개 · 불일치 없음 · 리뷰 밖 없음 · 예외 없음' : '해당 없음(커밋 없음)'));
  text = swap(text, '- Verdict: pending', '- Verdict: ready');
  text = swap(text, '- Staging: 아직 수행하지 않음', `- Staging: ${unchanged ? '해당 없음(커밋 없음)' : '명시 후보 1개'}`);
  if (unchanged) text = swap(text, /^- Working File Cleanup: .*$/m, '- Working File Cleanup: 지운 것 없음. 남긴 것 없음. 끊긴 링크 없음.');
  text = swap(text, /^- Commit Status: pending .*$/m, `- Commit Status: ${unchanged ? 'skipped' : 'committed'}`);
  if (commit) text = swap(text, '- Commit Hash: 없음', `- Commit Hash: ${commit}`);
  return swap(text, '- Resume Stage: {첫 적용 단계}', '- Resume Stage: 없음');
}

/** 결과 기록이 옮기는 보고와 증거다. */
const reportFiles = name => ({
  'design-guide-update.md': `# 설계 반영\n\n${name} 결과를 확인했다.\n`,
  'implementation.md': '# 구현\n\n실행 결과를 확인했다. [요약](./evidence/summary.json)\n',
  'test.md': '# 테스트\n\n실행 결과를 확인했다.\n',
  'review.md': '# 리뷰\n\n## Review Inputs\n\n1단계 요청: 2026-12-10T10:00:05+09:00 · 보류: 없음\n최초 대상: Revision 1\n',
  'commit.md': '# 커밋\n\n## Working File Cleanup\n\n- 지운 것: work/commit-intent.json\n',
  'evidence/summary.json': `{"task":"${name}","passed":3}\n`,
});
const historyRecord = (number, kind, name) => [`## [기록 ${number}] task-${kind}-${planX}-${T[name].key.taskId}`, '',
  '- Checked At: 2026-01-02T10:00:00+09:00', `- Task: [${T[name].key.taskId}](../${folderOf(name)}/task.md)`, `- Result: ${kind} 기록`,
  '- Evidence: 없음', '- Status: 완료'].join('\n') + '\n';
const phaseDoc = () => ['# Phase: P01 core', '', `- Plan: [전체 Plan](../../../plans/${planX}.md)`, '- Status: pending', '', '## Tasks', '',
  '| Task | Status | Depends On | Summary | Blueprint |', '| :--- | :--- | :--- | :--- | :--- |',
  ...names.map(name => `| T${T[name].key.taskId.slice(-2)} | pending | 없음 | ${T[name].slug} | [${T[name].key.taskId}](./${taskFolder(name)}/task.md) |`),
  '', '## Progress', '', `- done: 0/${names.length}`, '- active: 없음', ''].join('\n');
const planDoc = () => ['# Plan: demo', '', `- Plan ID: ${planX}`, '- Date: 2026-01-01', '- Status: pending', '', '## Goal', '', '데모를 만든다.', '',
  '## Phases', '', '| Phase | Status | Summary | Blueprint |', '| :--- | :--- | :--- | :--- |',
  `| P01 | pending | 핵심 (0/${names.length}) | [P01](../phases/${planX}/${phaseId}/phase.md) |`, '', '## Next Step', '', 'P01을 진행한다.', ''].join('\n');
const idleCurrent = '# Current Context\n\n## Active Task\n\n없음\n';

let fx;

// 도우미의 명령 하나를 실행한다. step에 처음 닿으면 git이 있을 때는 그 명령을 한 번 실행하고 이어 가고, 없으면 강제 종료한다. 도우미가 실행한 Git의
// 인자를 calls에 둔다.
const runnerSource = [
  "import fs from 'node:fs';",
  "import childProcess from 'node:child_process';",
  "import { syncBuiltinESMExports } from 'node:module';",
  "const { helperUrl, args, step, git, mergeLimit } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
  'const { execFileSync, spawnSync } = childProcess, calls = [];',
  'childProcess.spawnSync = (file, list, options) => {',
  "  if (list.includes('-C')) calls.push(list.slice(list.indexOf('-C') + 2));",
  '  return spawnSync(file, list, options);',
  '};',
  'syncBuiltinESMExports();',
  'const helper = await import(helperUrl);',
  'let left = step;',
  'const onStep = name => {',
  '  if (name !== left) return;',
  "  if (!git) process.kill(process.pid, 'SIGKILL');",
  '  left = null;',
  "  execFileSync('git', git, { stdio: 'ignore', windowsHide: true });",
  '};',
  'const out = helper[args[0]](args, { onStep, mergeLimit });',
  'process.stdout.write(JSON.stringify({ ...out, calls }));',
].join('\n');

function isolatedEnv(globalConfig) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name];
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
}

/** 정본의 반영 승인에 적힌 명령들이다. log·diff는 두 확인 명령, refs는 브랜치 목록의 `git` 뒤 글이고 script는 숨은 문자를 찾는 글이다. */
function documentedCommands() {
  const guide = read(path.join(references, 'worktrees.md')), lines = guide.split('\n');
  const checks = lines.filter(line => line.startsWith('git --no-pager ')).map(line => line.slice(4)), scripts = lines.filter(line => line.startsWith('node -e "'));
  const [log, diff, ...others] = checks, refs = /`(for-each-ref [^`]*)`/.exec(guide)?.[1], script = /^node -e "([^"]*)" -- <인자>$/.exec(scripts[0])?.[1];
  assert.ok(log?.includes(' log ') && diff?.includes(' diff ') && !others.length && refs && script && scripts.length === 1, 'documented commands');
  return { log, diff, refs, script };
}
/** 정본에 적힌 명령 하나를 인자 배열로 나누고 두 커밋을 넣는다. */
const argsOf = (line, from, to) => [...line.matchAll(/(?:"[^"]*"|[^\s"])+/g)].map(([text]) => text.replaceAll('"', '').replace('<baseOid>', from).replace('<candidateOid>', to));
/** 실행 파일을 부르고 끝날 때까지 다른 시나리오에 차례를 넘긴다. 종료값은 판단하지 않는다. */
const exec = (file, args, { cwd = fx.base, env = fx.env, input } = {}) => new Promise((resolve, reject) => {
  const child = execFile(file, args, { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26, timeout: 300000 }, (error, stdout, stderr) => {
    if (error?.killed) return reject(new Error(`time limit: ${args.join(' ')}`));
    if (error && typeof error.code !== 'number' && !error.signal) return reject(error);
    resolve({ code: error ? error.code ?? null : 0, stdout, stderr });
  });
  if (input !== undefined) child.stdin.end(input);
});
async function git(cwd, ...args) {
  const out = await exec('git', args, { cwd });
  assert.equal(out.code, 0, `git ${args.join(' ')}: ${out.stderr}`);
  return out.stdout;
}
const oidOf = async (cwd, revision) => (await git(cwd, 'rev-parse', '--verify', `${revision}^{commit}`)).trim();
const contains = async (cwd, commit, revision) => (await exec('git', ['merge-base', '--is-ancestor', commit, revision], { cwd })).code === 0;
/** 지금 브랜치 이름이다. 분리된 HEAD면 null이다. */
const branchOf = async cwd => (await exec('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd })).stdout.trim() || null;

/** 도우미를 실행 파일로 부른다. 출력은 JSON 한 줄이어야 한다. */
async function cli(args, helper = helperSource) {
  const out = await exec(process.execPath, [helper, ...args]);
  const lines = out.stdout.split('\n');
  assert.equal(lines.length, 2, `one JSON line: ${out.stdout}${out.stderr}`);
  return { exit: out.code, result: JSON.parse(lines[0]) };
}
function requestFile(value) {
  const file = path.join(fx.requests, `r${++fx.counter}.json`);
  put(file, JSON.stringify(value));
  return file;
}
const show = out => JSON.stringify(out.result);

/** 제어 폴더가 없는 새 저장소다. 기준 브랜치를 연 루트가 있고, 루트 기록은 등록 때의 pending 사본이다. */
async function newProject(base = 'main') {
  const dir = path.join(fx.base, `repo${++fx.counter}`);
  fs.mkdirSync(dir);
  await git(dir, 'init', '-q');
  put(path.join(dir, '.gitignore'), '/.memory/\n/build/\n');
  put(path.join(dir, 'README.md'), 'fixture\n');
  await git(dir, 'add', '.gitignore', 'README.md');
  await git(dir, 'commit', '-q', '-m', 'init');
  await git(dir, 'branch', '-m', base);
  const memory = path.join(dir, '.memory');
  put(path.join(memory, 'current.md'), idleCurrent);
  put(path.join(memory, 'plans', `${planX}.md`), planDoc());
  put(path.join(memory, 'phases', planX, phaseId, 'phase.md'), phaseDoc());
  for (const name of names) put(taskFile(dir, name), taskDoc(name));
  put(path.join(memory, 'history', '2026-01-01.md'),
    '# 2026-01-01\n\n' + names.map((name, index) => historyRecord(index + 1, 'registered', name)).join('\n'));
  return dir;
}

/**
 * 묶음 하나를 제안 → 승인한 배정 → 준비까지 한다. root면 첫 공간을 루트가 맡아, 기준 브랜치를 연 작업 트리가 없다. on은 묶음을 더할 앞의 문맥이고,
 * placement를 주면 명시 분리 요청이다. prepare가 false면 예약까지만 한다. helper는 제안과 배정에 쓸 도우미다. assigned는 배정의 승인이다.
 */
async function setup(tasks, { root = false, base = 'main', on, placement, prepare = true, helper } = {}) {
  const project = on?.project ?? await newProject(base), rootId = on?.rootId ?? id(), batchId = id();
  const proposal = { batchId, base, generated: [], tasks: tasks.map(declare), ...placement && { placement } };
  const out = await cli(['propose', project, requestFile({ version: 1, ...proposal })], helper);
  assert.equal(out.result.status, 'proposed', show(out));
  const spaces = out.result.streams.filter(stream => stream.state === 'candidate').map(stream => ({
    role: 'worker', path: stream.space.path, branch: stream.space.branch,
    tasks: stream.tasks.map(task => ({ key: task.key, revision: task.revision, contractHash: task.contractHash })),
    disposable: false, autoRemove: false, cleanupApproval: null,
  }));
  if (root) spaces[0] = { ...spaces[0], role: 'root', path: project, branch: `prj/root/${batchId}` };
  const integration = { role: 'integration', path: path.join(path.dirname(project), `${path.basename(project)}.worktrees`, batchId, integrationIdOf(batchId)),
    branch: `prj/integration/${batchId}`, tasks: [], disposable: false, autoRemove: false, cleanupApproval: null };
  const request = { version: 1, operationId: id(), rootId, proposal, baseOid: out.result.base.oid, proposalHash: out.result.proposalHash,
    spaces: [...spaces, integration], approval: null };
  const checked = await cli(['assign', project, requestFile(request)], helper);
  assert.equal(checked.result.status, 'ready', show(checked));
  const { fingerprint } = checked.result;
  const assigned = { evidence: '사용자: 전체 표와 지문을 보고 승인함', fingerprint, checkedAt: '2026-12-18T09:00:00+09:00' };
  const reserved = await cli(['assign', project, requestFile({ ...request, approval: assigned })], helper);
  assert.equal(reserved.result.status, 'reserved', show(reserved));
  if (prepare) {
    const prepared = await cli(['provision', project, requestFile({ version: 1, operationId: id(), batchId, fingerprint })]);
    assert.equal(prepared.result.status, 'prepared', show(prepared));
  }
  const spaceOf = name => spaces.find(space => space.tasks.some(task => task.key.taskId === T[name].key.taskId));
  return { project, base, rootId, batchId, baseOid: out.result.base.oid, request: { ...request, approval: assigned },
    assigned, integration, spaceOf, pathOf: name => spaceOf(name).path, done: new Map() };
}

/** 자기 파일을 고쳐 커밋하고 커밋 ID를 돌려준다. 파일은 커밋마다 길어진다. 이미 index에 있는 파일도 함께 들어간다. */
async function commitTask(space, name) {
  const [own] = T[name].writes, target = path.join(space, ...own.split('/'));
  put(target, `${fs.existsSync(target) ? read(target) : ''}// ${name} ${id()}\n`);
  await git(space, 'add', '-f', '--', own);
  await git(space, 'commit', '-q', '-m', `feat: ${name}`, '-m', `Plan: ${planX}\nPhase: ${phaseId}\nTask: ${T[name].key.taskId}`);
  return oidOf(space, 'HEAD');
}
/** 작업 브랜치에 받지 않을 커밋 둘을 더하고 앞 커밋의 객체 파일을 돌려준다. 그 파일을 감추면 Git이 그 브랜치의 이력을 읽지 못한다. */
async function laterCommit(ctx, name) {
  const [oid] = [await emptyCommit(ctx.pathOf(name)), await emptyCommit(ctx.pathOf(name))];
  return objectOf(ctx, oid);
}
const refLock = ({ project }) => path.join(project, '.git', 'refs', 'heads', 'main.lock');
const objectOf = (ctx, oid) => path.join(ctx.project, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
/** 브랜치에 Task를 적지 않은 빈 커밋을 count개 더하고 그 ID들을 글자 순으로 돌려준다. */
async function manyCommits(space, count) {
  const branch = await branchOf(space), before = await oidOf(space, 'HEAD');
  const lines = Array.from({ length: count }, (_, n) => [`commit refs/heads/${branch}`, `committer many <many@example.invalid> ${1767350000 + n} +0000`,
    'data 11', 'chore: many', ...n ? [] : [`from ${before}`], ''].join('\n'));
  const out = await exec('git', ['fast-import', '--quiet'], { cwd: space, input: lines.join('') });
  assert.equal(out.code, 0, out.stderr);
  return (await git(space, 'rev-list', `${before}..HEAD`)).trim().split('\n').sort();
}
const emptyCommit = async space => { await git(space, 'commit', '-q', '--allow-empty', '-m', 'chore: later'); return oidOf(space, 'HEAD'); };
/** target을 다른 이름으로 감춘 동안 run을 한다. */
async function hiding(target, run) {
  fs.renameSync(target, `${target}-away`);
  try { return await run(); }
  finally { fs.renameSync(`${target}-away`, target); }
}
/** Task를 커밋하고 완료 기록을 쓴 뒤 결과를 기록해 루트가 수집한다. 커밋 ID를 돌려준다. unchanged면 새 Revision을 커밋 없이 다시 완료한다. */
async function complete(ctx, name, { unchanged = false } = {}) {
  const space = ctx.pathOf(name), commit = unchanged ? null : await commitTask(space, name), revision = unchanged ? 2 : 1;
  if (unchanged) put(taskFile(ctx.project, name), taskDoc(name, null, { revision }));
  put(taskFile(space, name), taskDoc(name, commit, { revision, unchanged }));
  for (const [file, content] of Object.entries(reportFiles(name))) put(path.join(taskDir(space, name), ...file.split('/')), content);
  const done = ctx.done.get(space) ?? [];
  if (!done.includes(name)) done.push(name);
  ctx.done.set(space, done);
  const registered = space === ctx.project ? names.length : 0;
  put(path.join(space, '.memory', 'history', '2026-01-02.md'),
    '# 2026-01-02\n\n' + done.map((item, index) => historyRecord(registered + index + 1, 'done', item)).join('\n'));
  put(path.join(space, '.memory', 'current.md'), idleCurrent);
  const out = await cli(['result', space, ...keyArgs(name)]);
  assert.equal(out.result.status, 'recorded', show(out));
  const collected = await cli(['collect', ctx.project, ...keyArgs(name)]);
  assert.equal(collected.result.status, 'collected', show(collected));
  return commit;
}

/** 검증 근거 글이다. 후보 커밋의 전체 ID를 넣는다. */
function evidenceFile(candidateOid, text = '') {
  const file = path.join(fx.requests, `e${++fx.counter}.md`);
  put(file, `# 검증\n\n- 후보: ${candidateOid}\n- 명령: node --test\n- 작업 폴더: 통합 공간\n- 종료값: 0\n- 결과: 확인함\n- 하지 못한 검증: 없음\n${text}`);
  return file;
}
const integrate = (ctx, request) => cli(['integrate', ctx.project, requestFile({ version: 1, rootWork: [], ...request })]);
const integrateStart = (ctx, fields = {}) => integrate(ctx, { action: 'start', attempt: id(), replaces: null, task: null, confirmed: null, ...fields });
const integrateVerdict = ({ attempt, candidateOid }, verdict = 'passed') => ({ action: 'finish', attempt, verdict, evidence: evidenceFile(candidateOid) });
const integrateFinish = (ctx, candidate, verdict) => integrate(ctx, integrateVerdict(candidate, verdict));
/** 수집한 결과를 모두 통합하고 통합 브랜치의 커밋을 돌려준다. */
async function integrateAll(ctx) {
  for (;;) {
    const out = await integrateStart(ctx);
    if (out.result.status === 'none') return oidOf(ctx.project, ctx.integration.branch);
    assert.equal(out.result.status, 'candidate', show(out));
    const finished = await integrateFinish(ctx, out.result.candidate);
    assert.equal(finished.result.status, 'integrated', show(finished));
  }
}
/**
 * 묶음을 만들어 Task를 차례로 완료하고 통합한다. commits는 Task 커밋들, tip은 통합 브랜치의 커밋이다. 한 Task만으로는 묶음을 제안하지 않아서, rest의
 * Task를 배정만 하고 끝내지 않은 채 둔다.
 */
async function integrated(tasks, { rest = [], ...options } = {}) {
  const ctx = await setup([...tasks, ...rest], options);
  ctx.commits = {};
  for (const name of tasks) ctx.commits[name] = await complete(ctx, name);
  ctx.tip = await integrateAll(ctx);
  return ctx;
}

// ---------------------------------------------------------------------------------------------------------------------

/** request는 요청 값이거나, 다시 보낼 요청 파일의 경로다. */
const promote = (ctx, request) => cli(['promote', ctx.project, typeof request === 'string' ? request : requestFile(request)]);
const startRequest = (ctx, { attempt = id(), replaces = null } = {}) => ({ version: 1, action: 'start', attempt, batchId: ctx.batchId, replaces });
const finishRequest = ({ attempt, candidateOid }, checks, evidence = evidenceFile(candidateOid)) => ({ version: 1, action: 'finish', attempt, checks, evidence });
const applyRequest = ({ attempt }, approval = null, rootWork = []) => ({ version: 1, action: 'apply', attempt, approval, rootWork });
const whole = { task: null, criteria: '프로젝트 전체 회귀', result: 'passed', reason: null };
/** 출력이 알린 Criteria를 모두 통과한 것으로 적은 검증 항목이다. */
const passedChecks = out => [...out.result.tasks.filter(task => task.state === 'included')
  .flatMap(({ key: task, criteria }) => criteria.map(text => ({ task, criteria: text, result: 'passed', reason: null }))), whole];
/** 검증을 기록한 시각에 받은 승인이다. 그 시각을 그대로 써서, 시험하는 동안 시계가 뒤로 가도 결과가 같다. */
const approve = ({ fingerprint, verifiedAt }, checkedAt = verifiedAt) => ({ evidence: '사용자: 표를 보고 main에 반영을 승인함', fingerprint, checkedAt });

const codes = reasons => reasons.map(reason => reason.code);
/** [exit, status, 사유 코드…]다. */
const outcome = out => [out.exit, out.result.status, ...codes(out.result.reasons)];
const taskStates = out => Object.fromEntries(out.result.tasks.map(task => [nameOf(task.key), task.state]));
const recordFile = (ctx, attempt) => path.join(ctx.project, '.memory', 'worktrees', 'promotions', `${attempt}.json`);
const recordOf = (ctx, attempt) => JSON.parse(read(recordFile(ctx, attempt)));

/** 후보를 낸 start의 반영 시도다. 통합 공간이 후보에 분리돼 있는지도 본다. send는 요청을 보내는 함수다. */
async function candidateOf(ctx, fields, send = promote) {
  const out = await send(ctx, startRequest(ctx, fields));
  assert.deepEqual(outcome(out), [0, 'candidate'], show(out));
  const { promotion } = out.result;
  assert.deepEqual([promotion.state, promotion.path, promotion.fingerprint, promotion.pushed], ['open', ctx.integration.path, null, false]);
  assert.deepEqual([await oidOf(promotion.path, 'HEAD'), await branchOf(promotion.path)], [promotion.candidateOid, null]);
  return { ...promotion, checks: passedChecks(out) };
}
/** 승인 없는 apply가 알린 승인표다. 승인할 지문은 여기에만 있다. */
async function tableOf(ctx, promotion) {
  const out = await promote(ctx, applyRequest(promotion));
  assert.deepEqual(outcome(out), [0, 'ready'], show(out));
  assert.match(out.result.promotion.fingerprint, /^[0-9a-f]{64}$/);
  return out.result.promotion;
}
/** 후보를 만들어 모든 검증을 통과한 것으로 기록하고 승인표까지 받은 반영 시도다. */
async function verified(ctx, fields, send = promote) {
  const candidate = await candidateOf(ctx, fields, send);
  const out = await send(ctx, finishRequest(candidate, candidate.checks)), { path: space, fingerprint } = out.result.promotion;
  assert.deepEqual([...outcome(out), space, fingerprint], [0, 'verified', null, null], show(out));
  assert.equal(await branchOf(ctx.integration.path), ctx.integration.branch, 'the space returns to the branch');
  return tableOf(ctx, candidate);
}
/** 승인한 요청으로 반영한다. */
async function applied(ctx, promotion) {
  const out = await promote(ctx, applyRequest(promotion, approve(promotion)));
  assert.deepEqual(outcome(out), [0, 'promoted'], show(out));
  assert.equal(await oidOf(ctx.project, ctx.base), promotion.candidateOid);
  return out;
}

/** 아무도 열지 않은 기준 브랜치에 커밋을 더한다. text가 null이면 파일을 지운다. */
async function commitBase(ctx, file, text) {
  const dir = path.join(fx.base, `base${++fx.counter}`);
  await git(ctx.project, 'worktree', 'add', '-q', dir, 'main');
  if (text === null) await git(dir, 'rm', '-q', '--', file);
  else {
    put(path.join(dir, ...file.split('/')), text);
    await git(dir, 'add', '-f', '--', file);
  }
  await git(dir, 'commit', '-q', '-m', 'chore: base');
  await git(ctx.project, 'worktree', 'remove', dir);
  return oidOf(ctx.project, 'main');
}
/** 루트가 맡은 배정 밖의 진행 중 Task다. */
function activateRoot(ctx, name) {
  put(taskFile(ctx.project, name), swap(taskDoc(name), '## Status: pending', '## Status: in_progress'));
  put(path.join(ctx.project, '.memory', 'current.md'), `# Current Context\n\n## Active Task\n\n- [${T[name].key.taskId}](./${folderOf(name)}/task.md)\n`);
}

/** 기준 브랜치에 남은, 이 도우미가 옮긴 기록이다. */
const movesOf = async ctx => (await git(ctx.project, 'reflog', 'show', '--format=%H %gs', ctx.base, '--')).split('\n').filter(line => line.includes('promote: '));
/** 반영이 바꾸지 않아야 하는 것이다: 브랜치들, 루트의 HEAD·index·파일, 루트 기록. */
async function snapshot({ project }) {
  const files = {};
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (relative === '.git' || relative === '.memory/worktrees') continue;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), relative + '/');
      else files[relative] = hash(fs.readFileSync(path.join(dir, entry.name)));
    }
  };
  walk(project, '');
  return { refs: await git(project, 'for-each-ref', '--format=%(refname) %(objectname)'), branch: await branchOf(project),
    index: await git(project, 'ls-files', '-s'), files };
}

/** 반영(command가 있으면 그 명령) 요청을 별도 프로세스에서 실행한다. 강제 종료됐으면 null이다. */
async function runStep(ctx, request, { command = 'promote', ...options } = {}) {
  const file = requestFile({ helperUrl: pathToFileURL(helperSource).href, args: [command, ctx.project, requestFile(request)], ...options });
  const out = await exec(process.execPath, [fx.runner, file]);
  assert.equal(out.stderr, '', out.stderr);
  return out.stdout === '' ? null : JSON.parse(out.stdout);
}
/**
 * 강제 종료한 실행이 남긴 잠금과 이양 기록의 프로세스 번호를 어느 프로세스도 쓰지 않는 번호로 바꾼다. 끝난 프로세스의 번호를 다른 프로그램이 다시
 * 쓰면 도우미는 소유자가 살아 있다고 보고 이어받지 않는다(worktrees.mjs의 ownerState). 시험이 확인하는 것은 소유자가 끝난 뒤다.
 */
function endOwner(project) {
  const control = path.join(project, '.memory', 'worktrees');
  for (const name of fs.readdirSync(control).filter(name => name === 'writer.lock' || name.startsWith('takeover-'))) {
    const file = path.join(control, name), record = JSON.parse(read(file));
    put(file, JSON.stringify({ ...record, pid: 2 ** 31 - 4 }, null, 2) + '\n');
  }
}
/** 요청이 step에 처음 닿을 때 강제 종료한다. */
async function crashAt(ctx, request, step, command) {
  const out = await runStep(ctx, request, { step, command });
  assert.equal(out, null, `not killed at ${step}: ${JSON.stringify(out)}`);
  endOwner(ctx.project);
}

// ---------------------------------------------------------------------------------------------------------------------

describe('promote', { concurrency }, () => {
  before(() => {
    const base = fs.realpathSync.native(ownedTemp(path.join(fs.realpathSync.native(os.tmpdir()), 'grill-wt-promo-')));
    const globalConfig = path.join(base, 'global.gitconfig');
    put(globalConfig, '[init]\n\tdefaultBranch = main\n[user]\n\tname = fixture\n\temail = fixture@example.invalid\n[pull]\n\ttwohead = subtree\n');
    const runner = path.join(base, 'runner.mjs');
    put(runner, runnerSource);
    fx = { base, env: isolatedEnv(globalConfig), requests: path.join(base, 'requests'), runner, counter: 0 };
    fs.mkdirSync(fx.requests);
  });

  after(() => {
    if (!fx?.base) return;
    assert.equal(path.dirname(fx.base), fs.realpathSync.native(os.tmpdir()));
    fs.rmSync(fx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('only a completely verified candidate that the user approved moves the base, and only once', async () => {
    const ctx = await integrated(['A', 'B'], { base: 'rel=1' });
    const { project, base } = ctx, untouched = await snapshot(ctx);
    const held = async (request, ...expected) => {
      const out = await promote(ctx, request);
      assert.deepEqual(outcome(out), [1, 'held', ...expected], show(out));
      assert.deepEqual(await snapshot(ctx), untouched);
      return out.result;
    };

    // 개별 Task는 성공했지만 통합 결과의 검증이 실패했다.
    const failing = await candidateOf(ctx);
    assert.deepEqual([failing.batchId, failing.baseRef, failing.baseOid, failing.integrationOid, failing.candidateOid],
      [ctx.batchId, `refs/heads/${base}`, ctx.baseOid, ctx.tip, ctx.tip]);
    assert.deepEqual(failing.results.map(({ key: task, commits }) => [nameOf(task), commits]), [['A', [ctx.commits.A]], ['B', [ctx.commits.B]]]);
    assert.deepEqual(failing.checks.map(({ criteria }) => criteria), ['AC1', 'AC2', 'AC1', 'AC2', whole.criteria]);
    await held(applyRequest(failing), 'not-verified');
    const [first, ...rest] = failing.checks;
    const missing = await held(finishRequest(failing, rest.slice(0, 1)), 'check-missing', 'check-missing', 'check-missing');
    assert.deepEqual(missing.reasons.map(({ keys, values }) => [keys.map(nameOf), values]), [[['A'], ['AC1']], [['B'], ['AC1', 'AC2']], [[], ['project']]]);
    assert.equal(missing.promotion.state, 'open');
    // Task마다 통과했어도 프로젝트 전체를 본 검증이 하나도 통과하지 않았으면 부족하다.
    const skipped = await held(finishRequest(failing, [...failing.checks.slice(0, -1), { ...whole, result: 'excluded', reason: '적용하지 않음' }]), 'check-missing');
    assert.deepEqual([skipped.reasons[0].keys, skipped.reasons[0].values], [[], ['project']]);
    const broken = { ...first, result: 'failed', reason: '두 Task를 합치면 실패한다' };
    const closed = await held(finishRequest(failing, [broken]), 'validation-failed');
    assert.deepEqual([closed.promotion.state, closed.reasons[0].keys.map(nameOf), closed.reasons[0].values], ['closed', ['A'], ['AC1']]);
    assert.equal(await branchOf(ctx.integration.path), ctx.integration.branch);
    await held(applyRequest(failing), 'validation-failed');

    // 모두 통과했어도 승인이 없거나 배정의 승인뿐이거나 결과를 보기 전의 승인이면 옮기지 않는다.
    const again = await candidateOf(ctx);
    const excluded = { ...first, result: 'excluded', reason: '통합 지점에서 다시 볼 수 없는 기록 검사' };
    const finish = finishRequest(again, [excluded, ...rest]);
    const passed = await promote(ctx, finish);
    assert.deepEqual(outcome(passed), [0, 'verified'], show(passed));
    const promotion = await tableOf(ctx, again);
    assert.deepEqual([passed.result.promotion.fingerprint, promotion.basePath], [null, project]);
    assert.deepEqual(promotion.checks, [excluded, ...rest]);
    assert.deepEqual(promotion.evidence, { path: `worktrees/promotions/evidence/${again.attempt}.md`, sha256: hash(fs.readFileSync(finish.evidence)) });
    assert.equal(read(path.join(project, '.memory', ...promotion.evidence.path.split('/'))), read(finish.evidence));
    await held(applyRequest(promotion, ctx.assigned), 'approval-mismatch', 'approval-early');
    await held(applyRequest(promotion, approve(promotion, new Date(Date.parse(promotion.verifiedAt) - 1000).toISOString())), 'approval-early');
    const start = await promote(ctx, startRequest(ctx));
    assert.deepEqual([...outcome(start), start.result.promotion.attempt], [0, 'verified', promotion.attempt], 'the same target is not verified twice');

    // 저장소나 전역 설정에 병합 전략이 있어도 승인한 커밋 그대로 옮긴다. 이름에 =가 있으면 git -c로는 그 설정을 덮지 못한다.
    for (const [name, value] of [[`branch.${base}.mergeOptions`, '-s ours'], ['pull.twohead', 'ours']]) await git(project, 'config', name, value);
    // 자동 정리를 할 만큼 pack이 많아도 여기서 하지 않는다.
    for (const [name, value] of [['gc.autoPackLimit', '1'], ['gc.autoDetach', 'false']]) await git(project, 'config', name, value);
    for (const name of ['kept-a', 'kept-b']) {
      put(path.join(fx.requests, name), name);
      await git(project, 'tag', name, (await git(project, 'hash-object', '-w', path.join(fx.requests, name))).trim());
      await git(project, 'repack', '-q');
    }
    const packs = () => fs.readdirSync(path.join(project, '.git', 'objects', 'pack')).filter(name => name.endsWith('.pack')).sort();
    const kept = packs();
    assert.equal(kept.length, 2);
    const approval = approve(promotion), request = applyRequest(promotion, approval);
    const out = await promote(ctx, request);
    assert.deepEqual(outcome(out), [0, 'promoted'], show(out));
    assert.deepEqual([await oidOf(project, base), await oidOf(project, 'HEAD'), await branchOf(project)], [ctx.tip, ctx.tip, base]);
    assert.deepEqual([await git(project, 'status', '--porcelain'), packs()], ['', kept]);
    assert.ok(['src/a.js', 'src/b.js'].every(file => fs.existsSync(path.join(project, file))), 'the open base gets the files');
    const stored = recordOf(ctx, promotion.attempt);
    assert.deepEqual([stored.state, stored.approval, stored.applied.oid, out.result.promotion.pushed], ['applied', approval, ctx.tip, false]);
    for (const repeat of [request, finish, startRequest(ctx, promotion)]) assert.deepEqual(outcome(await promote(ctx, repeat)), [0, 'promoted']);
    assert.deepEqual(await movesOf(ctx), [`${ctx.tip} promote: ${promotion.attempt}: Fast-forward`]);
    const none = await promote(ctx, startRequest(ctx));
    assert.deepEqual([...outcome(none), taskStates(none)], [0, 'none', { A: 'promoted', B: 'promoted' }]);
  });

  test('a base that no worktree has open moves alone, through a merge commit once it has gone ahead', async () => {
    const ctx = await integrated(['A', 'B'], { root: true });
    const { project } = ctx;
    // 기준 브랜치가 같은 파일을 바꿨으면 후보를 만들지 않는다.
    const ahead = await commitBase(ctx, 'src/b.js', 'base\n'), before = await snapshot(ctx);
    const conflict = await promote(ctx, startRequest(ctx));
    assert.deepEqual([...outcome(conflict), conflict.result.promotion], [1, 'held', 'conflict', null], show(conflict));
    assert.deepEqual([conflict.result.reasons[0].paths, conflict.result.reasons[0].values], [['src/b.js'], [ahead, ctx.tip].sort()]);
    assert.deepEqual(taskStates(conflict), { A: 'included', B: 'included' });
    assert.deepEqual(await snapshot(ctx), before);

    await commitBase(ctx, 'src/b.js', null);
    await commitBase(ctx, '.memory/note.md', 'base\n');
    assert.deepEqual(outcome(await promote(ctx, startRequest(ctx))), [1, 'held', 'tracked-memory']);
    await commitBase(ctx, '.memory/note.md', null);
    const base = await commitBase(ctx, 'base.txt', 'base\n');
    const slow = await runStep(ctx, startRequest(ctx), { mergeLimit: 1 });
    assert.deepEqual([...outcome(slow), slow.result.reasons[0].values], [1, 'held', 'merge-timeout', [base, ctx.tip].sort()], show(slow));
    // 검증한 뒤 보관한 근거가 바뀌었으면 그 시도를 다시 쓰지 않고 새로 검증한다.
    const early = await verified(ctx);
    fs.appendFileSync(path.join(project, '.memory', ...early.evidence.path.split('/')), '\n');
    const promotion = await verified(ctx), { candidateOid } = promotion;
    assert.deepEqual([promotion.baseOid, promotion.integrationOid, recordOf(ctx, early.attempt).state], [base, ctx.tip, 'closed']);
    assert.equal(await git(project, 'show', '-s', '--format=%P%n%B', candidateOid), [`${base} ${ctx.tip}`, 'Merge verified integration into main', '',
      `Promoted-Batch: ${ctx.batchId}`, `Promoted-Commit: ${ctx.tip}`, '', ''].join('\n'));
    assert.equal(await oidOf(project, ctx.integration.branch), ctx.tip, 'the integration branch stays');

    // 기록의 후보가 앞서 나간 기준 브랜치를 포함하지 않으면, 옮길 때 그 커밋이 빠지므로 옮기지 않는다.
    const file = recordFile(ctx, promotion.attempt), kept = read(file);
    put(file, JSON.stringify({ ...JSON.parse(kept), candidateOid: ctx.tip }));
    assert.deepEqual(outcome(await promote(ctx, applyRequest(promotion))), [1, 'held', 'candidate-changed']);
    put(file, kept);

    // 갱신하기 전에 끊긴 뒤 병합 후보가 저장소에서 사라졌으면, 옮기지 않은 것으로 정하고 멈춘다.
    await crashAt(ctx, applyRequest(promotion, approve(promotion)), 'applying');
    const gone = await hiding(objectOf(ctx, candidateOid), () => promote(ctx, applyRequest(promotion, approve(promotion))));
    assert.deepEqual([...outcome(gone), gone.result.promotion.state], [1, 'held', 'candidate-changed', 'verified'], show(gone));

    // 배정한 공간이 기준 브랜치를 열었거나, 대소문자만 다른 이름으로 열려 있거나, 기준 브랜치가 다른 브랜치를 가리키기만 하면 옮기지 않는다.
    const inUse = async () => {
      const out = await promote(ctx, applyRequest(promotion, approve(promotion)));
      assert.deepEqual(outcome(out), [1, 'held', 'base-in-use'], show(out));
      return out.result.reasons[0];
    };
    await git(ctx.integration.path, 'switch', '-q', 'main');
    assert.deepEqual((await inUse()).paths, [ctx.integration.path]);
    await git(ctx.integration.path, 'switch', '-q', ctx.integration.branch);
    const cased = path.join(fx.base, `cased${++fx.counter}`);
    await git(project, 'worktree', 'add', '-q', '--detach', cased, 'main');
    await git(cased, 'symbolic-ref', 'HEAD', 'refs/heads/MAIN');
    assert.deepEqual((await inUse()).paths, [cased]);
    await git(project, 'worktree', 'remove', '--force', cased);
    await git(project, 'branch', 'real', base);
    await git(project, 'symbolic-ref', 'refs/heads/main', 'refs/heads/real');
    assert.deepEqual((await inUse()).values, ['refs/heads/real']);
    await git(project, 'symbolic-ref', '--delete', 'refs/heads/main');
    await git(project, 'branch', '-m', 'real', 'main');

    // 다른 브랜치의 rebase가 기준 브랜치를 쥐고 있거나, 끝나면서 함께 옮기려 하면 기다린다.
    const topic = path.join(fx.base, `topic${++fx.counter}`);
    await git(project, 'worktree', 'add', '-q', '-b', 'topic', topic, base);
    await git(topic, 'commit', '-q', '--allow-empty', '-m', 'chore: topic');
    assert.notEqual((await exec('git', ['rebase', '--root', '--update-refs', '--exec', 'false'], { cwd: topic })).code, 0);
    const folder = path.normalize((await git(topic, 'rev-parse', '--absolute-git-dir')).trim());
    assert.deepEqual((await inUse()).paths, [folder]);
    await git(topic, 'rebase', '--abort');
    put(path.join(folder, 'rebase-apply', 'head-name'), 'refs/heads/main\n');
    assert.deepEqual((await inUse()).paths, [folder]);
    fs.rmSync(path.join(folder, 'rebase-apply'), { recursive: true });
    await git(project, 'worktree', 'remove', topic);
    await git(project, 'branch', '-q', '-D', 'topic');

    // 기준 브랜치의 잠금이 남아 있거나, 확인한 뒤 갱신하기 전에 다른 사람이 옮겼으면 Git이 거부한다.
    put(refLock(ctx), '');
    const locked = await promote(ctx, applyRequest(promotion, approve(promotion)));
    assert.deepEqual([...outcome(locked), locked.result.reasons[0].paths], [1, 'held', 'update-failed', [refLock(ctx)]], show(locked));
    fs.rmSync(refLock(ctx));
    const moving = ref => ['-C', project, 'update-ref', 'refs/heads/main', ref];
    const late = await runStep(ctx, applyRequest(promotion, approve(promotion)), { step: 'applying', git: moving(ctx.commits.A) });
    assert.deepEqual([...outcome(late), late.result.promotion.state, await oidOf(project, 'main')], [1, 'held', 'update-failed', 'verified', ctx.commits.A], show(late));
    await git(...moving(base).slice(1));

    // 승인한 뒤 다른 작업 트리가 기준 브랜치를 열었으면, 그 파일을 바꾸는 것은 승인받지 않았으므로 옮기지 않는다.
    const { refs, ...root } = await snapshot(ctx), opened = path.join(fx.base, `open${++fx.counter}`);
    await git(project, 'worktree', 'add', '-q', opened, 'main');
    const unseen = await promote(ctx, applyRequest(promotion, approve(promotion)));
    assert.deepEqual([...outcome(unseen), unseen.result.promotion.basePath, unseen.result.promotion.fingerprint], [1, 'held', 'approval-mismatch', opened, null], show(unseen));
    assert.equal(await oidOf(opened, 'HEAD'), base);
    await git(project, 'worktree', 'remove', opened);
    const out = await applied(ctx, promotion);
    assert.equal(out.result.promotion.basePath, null);
    const { refs: now, ...left } = await snapshot(ctx);
    assert.deepEqual([left, now], [root, refs.replace(`refs/heads/main ${base}`, `refs/heads/main ${candidateOid}`)], 'the root keeps its branch and files');
    assert.deepEqual(await movesOf(ctx), [`${candidateOid} promote: ${promotion.attempt}`]);
  });

  test('whatever changes after the approval stops the update and stays as it was', async () => {
    const ctx = await integrated(['A', 'D']);
    const { project } = ctx, promotion = await verified(ctx), request = requestFile(applyRequest(promotion, approve(promotion)));
    assert.deepEqual(promotion.checks.map(({ criteria }) => criteria), ['AC1', 'AC2', 'AC1', 'AC2', `${'가'.repeat(200)}…`, whole.criteria], 'long criteria are cut');
    const git0 = (...args) => git(project, ...args), at = (...parts) => path.join(project, ...parts);
    const refused = async (sent, ...expected) => {
      const before = await snapshot(ctx);
      const out = await promote(ctx, sent ?? request);
      assert.deepEqual(outcome(out), [1, 'held', ...expected], show(out));
      assert.deepEqual([await snapshot(ctx), out.result.promotion.state], [before, 'verified']);
      const [reason] = out.result.reasons;
      return { ...reason, paths: reason.paths.sort() };
    };

    // 기준 브랜치가 움직였다.
    put(at('README.md'), 'moved\n');
    await git0('commit', '-q', '-a', '-m', 'chore: base');
    assert.deepEqual((await refused(null, 'base-moved')).values, [ctx.baseOid, await oidOf(project, 'main')].sort());
    assert.deepEqual(outcome(await promote(ctx, startRequest(ctx, promotion))), [1, 'blocked', 'attempt-used']);
    await git0('reset', '-q', '--hard', ctx.baseOid);

    // 기준 브랜치를 연 루트에 사용자 변경이나 끝나지 않은 Git 작업이 있다.
    put(at('README.md'), 'mine\n');
    put(at('staged.txt'), 'mine\n');
    await git0('add', 'staged.txt');
    put(at('notes', 'new.txt'), 'mine\n');
    assert.deepEqual((await refused(null, 'base-dirty')).paths, [project, at('README.md'), at('notes', 'new.txt'), at('staged.txt')].sort());
    await git0('rm', '-q', '--cached', 'staged.txt');
    for (const file of ['staged.txt', path.join('notes', 'new.txt')]) fs.rmSync(at(file));
    await git0('checkout', '-q', '--', 'README.md');
    await git0('merge', '-q', '-s', 'ours', '--no-commit', ctx.commits.A);
    assert.deepEqual((await refused(null, 'base-dirty')).paths, [project, at('.git', 'MERGE_HEAD')]);
    await git0('merge', '--abort');
    await git0('bisect', 'start');
    await refused(null, 'base-in-use', 'base-dirty');
    await git0('bisect', 'reset');
    assert.notEqual((await exec('git', ['rebase', '--root', '--exec', 'false'], { cwd: project })).code, 0);
    assert.equal(await branchOf(project), null, 'the rebase holds main');
    assert.deepEqual((await refused(null, 'base-in-use')).paths, [at('.git')]);
    await git0('rebase', '--abort');

    // 기준 브랜치를 여러 곳에서 열었거나, 연 작업 트리의 폴더가 없다.
    const other = path.join(fx.base, `open${++fx.counter}`);
    await git0('worktree', 'add', '-q', '--force', other, 'main');
    assert.deepEqual((await refused(null, 'base-in-use')).paths, [project, other].sort());
    await git0('switch', '-q', '-c', 'side');
    fs.renameSync(other, `${other}-gone`);
    assert.deepEqual((await refused(null, 'base-in-use')).paths, [other]);
    await git0('worktree', 'add', '-q', '-b', 'swapped', `${other}-new`, 'main');
    fs.renameSync(`${other}-new`, other);
    assert.deepEqual((await refused(null, 'base-in-use')).paths, [other], 'the folder belongs to another worktree');
    fs.renameSync(other, `${other}-new`);
    await git(fx.base, 'init', '-q', '-b', 'main', other);
    assert.deepEqual((await refused(null, 'base-in-use')).paths, [other], 'the folder belongs to another repository');
    fs.renameSync(other, `${other}-repo`);
    fs.renameSync(`${other}-gone`, other);
    for (const dir of [other, `${other}-new`]) await git0('worktree', 'remove', dir);
    await git0('switch', '-q', 'main');
    await git0('branch', '-q', '-D', 'side', 'swapped');

    // 승인한 검증 근거, 통합 브랜치, 루트의 계약이 달라졌다.
    const changed = async (file, edit, ...expected) => {
      const kept = read(file);
      put(file, edit(kept));
      const reason = await refused(null, ...expected);
      put(file, kept);
      return reason;
    };
    await changed(at('.memory', ...promotion.evidence.path.split('/')), text => text + '\n', 'evidence-changed');
    const design = await changed(taskFile(project, 'A'), text => swap(text, '결과를 만든다.', '다른 결과를 만든다.'), 'contract-changed');
    assert.deepEqual(design.keys.map(nameOf), ['A']);
    await git0('update-ref', `refs/heads/${ctx.integration.branch}`, ctx.commits.A);
    assert.deepEqual((await refused(null, 'position-changed')).values, [ctx.commits.A, ctx.tip].sort());
    await git0('update-ref', `refs/heads/${ctx.integration.branch}`, ctx.tip);

    // 포함한 Task의 작업 브랜치를 읽을 수 없거나, 그 Task를 다시 실행하고 있다.
    assert.deepEqual((await hiding(await laterCommit(ctx, 'A'), () => refused(null, 'git-error'))).keys.map(nameOf), ['A']);
    const { workspaceId, path: space } = { ...ctx.spaceOf('A'), ...JSON.parse(read(path.join(ctx.pathOf('A'), '.memory', 'worktrees', 'identity.json'))) };
    const session = path.join(space, '.memory', 'worktrees', 'session.json');
    put(session, JSON.stringify({ version: 1, workspaceId, sessionId: id(), task: T.A.key, startedAt: '2026-01-02T10:00:00+09:00', startOperation: id() }));
    assert.deepEqual((await refused(null, 'session-active')).keys.map(nameOf), ['A']);
    fs.rmSync(session);

    // 루트의 독립 Task는 범위를 알려야 하고, 반영할 변경과 겹치면 기다린다.
    activateRoot(ctx, 'E');
    assert.deepEqual((await refused(null, 'root-scope')).keys.map(nameOf), ['E']);
    const work = writes => applyRequest(promotion, approve(promotion), [{ key: T.E.key, writes, reads: [], contracts: [] }]);
    assert.deepEqual((await refused(work(['src/']), 'root-overlap')).keys.map(nameOf), ['E']);

    // 무시되는 사용자 파일이 새 파일의 자리에 있으면 Git이 옮기지 않는다. 치운 뒤 같은 요청을 다시 보내면 옮긴다.
    put(at('build', 'd.txt'), 'mine\n');
    const allowed = requestFile(work(['src/e.js']));
    assert.deepEqual((await refused(allowed, 'update-failed')).paths, [at('build', 'd.txt')]);
    fs.renameSync(at('build', 'd.txt'), at('build', 'mine.txt'));
    const out = await promote(ctx, allowed);
    assert.deepEqual(outcome(out), [0, 'promoted'], show(out));
    assert.deepEqual([await oidOf(project, 'main'), read(at('build', 'mine.txt'))], [ctx.tip, 'mine\n']);
    assert.equal(await git0('status', '--porcelain'), '');
  });

  test('an interrupted update is settled by the real branch, and nothing is ever sent to a remote', async () => {
    const ctx = await integrated(['A'], { rest: ['B'] });
    const { project } = ctx, remote = path.join(fx.base, `remote${++fx.counter}.git`);
    await git(project, 'init', '-q', '--bare', remote);
    await git(project, 'remote', 'add', 'origin', remote);
    await git(project, 'push', '-q', '-u', 'origin', 'main');
    const sent = async () => [await git(remote, 'for-each-ref'), await oidOf(project, 'origin/main')];
    const pushed = await sent(), calls = [];
    const traced = async request => {
      const out = await runStep(ctx, request);
      calls.push(...out.calls);
      return out;
    };

    // 갱신하기 전에 끊겼다. 다른 Git이 기준 작업 트리나 기준 브랜치를 잡고 있으면 갱신 중일 수 있어 정하지 않는다.
    const first = await verified(ctx, {}, (_, item) => traced(item)), request = applyRequest(first, approve(first));
    await crashAt(ctx, request, 'applying');
    assert.deepEqual([recordOf(ctx, first.attempt).state, await oidOf(project, 'main')], ['applying', ctx.baseOid]);
    for (const lock of [path.join(project, '.git', 'index.lock'), refLock(ctx)]) {
      put(lock, '');
      const locked = await traced(request);
      assert.deepEqual(outcome(locked), [1, 'undecided', 'base-unconfirmed'], show(locked));
      assert.deepEqual([locked.result.reasons[0].paths, locked.result.reasons[0].values], [[lock], [ctx.baseOid]]);
      fs.rmSync(lock);
    }
    // 이 시도가 후보가 아닌 커밋으로 옮긴 흔적만 있으면, 그 커밋에 후보가 들어 있어도 반영했다고 하지 않는다.
    const log = path.join(project, '.git', 'logs', 'refs', 'heads', 'main'), clean = read(log);
    const strange = (await git(project, 'commit-tree', `${ctx.baseOid}^{tree}`, '-p', ctx.baseOid, '-p', first.candidateOid, '-m', 'ours')).trim();
    await git(project, 'update-ref', '-m', `promote: ${first.attempt}: Merge made by the 'ours' strategy.`, 'refs/heads/main', strange);
    const other = await traced(request);
    assert.deepEqual([...outcome(other), other.result.reasons[0].values], [1, 'undecided', 'base-unconfirmed', [strange]], show(other));
    await git(project, 'update-ref', 'refs/heads/main', ctx.baseOid);
    put(log, clean);
    assert.deepEqual(outcome(await traced(request)), [0, 'promoted']);

    // 갱신한 뒤 기록하기 전에 끊겼다.
    const next = async () => {
      await complete(ctx, 'A');
      await integrateAll(ctx);
      const promotion = await verified(ctx), sending = applyRequest(promotion, approve(promotion));
      await crashAt(ctx, sending, 'base-updated');
      assert.deepEqual([recordOf(ctx, promotion.attempt).state, await oidOf(project, 'main')], ['applying', promotion.candidateOid]);
      return { promotion, sending };
    };
    const second = await next(), { candidateOid } = second.promotion, settled = await traced(second.sending);
    assert.deepEqual([...outcome(settled), settled.result.promotion.applied.oid], [0, 'promoted', candidateOid], show(settled));

    // 갱신한 뒤 사용자가 기준 브랜치를 되돌렸다. 반영했다고도 하지 않았다고도 하지 않는다.
    const third = await next();
    await git(project, 'reset', '-q', '--hard', candidateOid);
    for (const again of [third.sending, finishRequest(third.promotion, third.promotion.checks), startRequest(ctx)]) {
      const out = await traced(again);
      assert.deepEqual([...outcome(out), out.result.promotion.attempt], [1, 'undecided', 'base-unconfirmed', third.promotion.attempt], show(out));
      assert.deepEqual(out.result.reasons[0].values, [candidateOid]);
    }
    assert.equal(recordOf(ctx, third.promotion.attempt).state, 'applying');
    const fourth = await verified(ctx, { replaces: third.promotion.attempt });
    const { state, reasons, approval } = recordOf(ctx, third.promotion.attempt);
    assert.deepEqual([state, codes(reasons), approval], ['closed', ['replaced'], third.sending.approval]);
    // 후보와 검증 결과가 같아도 다른 시도에 한 승인은 쓰지 않는다.
    assert.deepEqual([fourth.candidateOid, fourth.evidence.sha256], [third.promotion.candidateOid, third.promotion.evidence.sha256]);
    assert.deepEqual(outcome(await promote(ctx, applyRequest(fourth, approve({ ...third.promotion, verifiedAt: fourth.verifiedAt })))), [1, 'held', 'approval-mismatch']);

    // 갱신한 뒤 병합 훅이 이어서 커밋했다. 그 커밋의 reflog에도 같은 표시가 붙지만 후보로 옮긴 기록이 함께 있다. 새 start도 앞의 시도를 확인해 기록을
    // 마친다.
    await crashAt(ctx, applyRequest(fourth, approve(fourth)), 'base-updated');
    const left = read(recordFile(ctx, fourth.attempt));
    const hooked = (await git(project, 'commit-tree', 'main^{tree}', '-p', 'main', '-m', 'hook')).trim();
    await git(project, 'update-ref', '-m', `promote: ${fourth.attempt}: hook`, 'refs/heads/main', hooked);
    const none = await traced(startRequest(ctx)), done = recordOf(ctx, fourth.attempt);
    assert.deepEqual([...outcome(none), done.state, done.applied.oid], [0, 'none', 'applied', await oidOf(project, 'main')], show(none));
    // 끊긴 시도의 ID로 다시 보낸 start는 확인한 결과를 알린다.
    put(recordFile(ctx, fourth.attempt), left);
    assert.deepEqual(outcome(await traced(startRequest(ctx, fourth))), [0, 'promoted']);

    assert.deepEqual(await movesOf(ctx), [`${hooked} promote: ${fourth.attempt}: hook`, ...[fourth, third.promotion, second.promotion, first]
      .map(({ attempt, candidateOid }) => `${candidateOid} promote: ${attempt}: Fast-forward`)], 'each attempt moves the base once');
    assert.ok(['--detach', '--no-guess', 'merge'].every(name => calls.some(args => args.includes(name))), 'the calls are recorded');
    assert.deepEqual(calls.filter(args => args.some(arg => ['push', 'fetch', 'pull', 'ls-remote', 'remote', 'send-pack', 'fetch-pack'].includes(arg))), []);
    assert.deepEqual(await sent(), pushed);

    // 기준 브랜치가 없어졌으면 정하지 않는다.
    put(recordFile(ctx, fourth.attempt), left);
    await git(project, 'update-ref', '-d', 'refs/heads/main');
    const gone = await promote(ctx, startRequest(ctx));
    assert.deepEqual([...outcome(gone), gone.result.reasons[0].values], [1, 'undecided', 'base-unconfirmed', ['none']], show(gone));
    assert.equal(read(recordFile(ctx, fourth.attempt)), left);
  });

  test('integration and promotion take turns in one space, and only what was approved moves', async () => {
    const ctx = await setup(['A', 'B', 'C']);
    const { project } = ctx, a1 = await complete(ctx, 'A');
    const tip = await integrateAll(ctx), first = await verified(ctx);
    assert.deepEqual([first.integrationOid, first.results.map(item => nameOf(item.key))], [tip, ['A']]);

    // 검증을 마친 뒤 통합 브랜치가 앞서 나가도, 승인한 커밋만 반영한다.
    await complete(ctx, 'B');
    const opened = await integrateStart(ctx);
    const turn = async () => {
      const out = await promote(ctx, startRequest(ctx)), [busy] = out.result.reasons;
      assert.deepEqual([...outcome(out), busy.keys.map(nameOf), busy.values.includes(opened.result.candidate.attempt)], [1, 'held', 'attempt-active', ['B'], true]);
    };
    await turn();
    await crashAt(ctx, { version: 1, rootWork: [], ...integrateVerdict(opened.result.candidate) }, 'verdict-recorded', 'integrate');
    await turn();
    assert.equal((await integrateFinish(ctx, opened.result.candidate)).result.status, 'integrated');
    const out = await applied(ctx, first);
    assert.deepEqual(taskStates(out), { A: 'included', B: 'integrated', C: 'uncollected' });

    // 끊긴 반영 기록은 통합이 마치고, 반영 후보를 검증하는 동안 통합은 기다린다. C의 작업 브랜치에는 기준 브랜치에 있던 사용자 커밋도 들어 있다.
    const request = startRequest(ctx), mine = await emptyCommit(project);
    await git(ctx.pathOf('C'), 'merge', '-q', '-s', 'ort', 'main');
    await complete(ctx, 'C');
    await crashAt(ctx, request, 'journal-prepared');
    const waiting = await integrateStart(ctx);
    const [{ reasons: [active] }] = waiting.result.batches;
    assert.deepEqual([waiting.result.status, active.code, active.keys], ['waiting', 'attempt-active', []], show(waiting));
    assert.ok(active.values.includes(request.attempt));
    const second = await candidateOf(ctx, request);
    assert.deepEqual(second.results.map(item => nameOf(item.key)), ['B']);
    assert.deepEqual(recordOf(ctx, request.attempt).state, 'open');
    const other = await promote(ctx, startRequest(ctx));
    assert.deepEqual([...outcome(other), other.result.reasons[0].values.includes(request.attempt)], [1, 'held', 'attempt-active', true], show(other));

    // 통합이 반영 시도를 대신하면 그 시도는 닫힌다.
    const taken = await integrateStart(ctx, { replaces: request.attempt });
    assert.equal(taken.result.status, 'candidate', show(taken));
    assert.deepEqual([recordOf(ctx, request.attempt).state, codes(recordOf(ctx, request.attempt).reasons)], ['closed', ['replaced']]);
    const used = await promote(ctx, request);
    assert.deepEqual([...outcome(used), used.result.promotion], [1, 'blocked', 'attempt-used', null]);
    assert.equal((await integrateFinish(ctx, taken.result.candidate)).result.status, 'integrated');

    // 통합할 때 기준 브랜치에 있던 커밋을 사용자가 그 뒤에 뺐거나 고쳤으면, 반영하면서 되돌려 넣지 않는다.
    for (const drop of [['reset', '-q', '--hard', 'HEAD~1'], ['commit', '-q', '--allow-empty', '-m', 'chore: amended']]) {
      await git(project, ...drop);
      const dropped = await promote(ctx, startRequest(ctx));
      assert.deepEqual([...outcome(dropped), dropped.result.reasons[0].values], [1, 'held', 'unapproved-commit', [mine]], show(dropped));
    }
    await git(project, 'reset', '-q', '--hard', mine);

    // 검증이 파일을 남겼으면 그 후보는 검증하지 못한 것이다. 사용자가 치울 때까지 공간을 쓰지 않는다.
    const third = await candidateOf(ctx), left = path.join(third.path, 'left.txt');
    assert.deepEqual(third.results.map(item => nameOf(item.key)), ['B', 'C']);
    put(left, 'left\n');
    const dirty = await promote(ctx, finishRequest(third, third.checks));
    assert.deepEqual([...outcome(dirty), dirty.result.promotion.state, dirty.result.reasons[0].paths], [1, 'held', 'candidate-changed', 'closed', [third.path, left]]);
    assert.deepEqual(outcome(await promote(ctx, startRequest(ctx))), [1, 'held', 'space-changed']);
    fs.rmSync(left);

    // 검증하는 동안 포함한 Task를 다시 완료했거나 선행이 다시 완료됐으면 새 후보가 필요하다.
    const fourth = await candidateOf(ctx), b2 = await complete(ctx, 'B');
    const late = await promote(ctx, finishRequest(fourth, fourth.checks));
    assert.deepEqual([...outcome(late), late.result.promotion.state], [1, 'held', 'after-pending', 'result-changed', 'closed'], show(late));
    const before = await promote(ctx, startRequest(ctx));
    assert.deepEqual([...outcome(before), before.result.reasons[0].keys.map(nameOf)], [1, 'held', 'after-pending', ['B']], show(before));
    const failed = await integrateStart(ctx);
    assert.equal((await integrateFinish(ctx, failed.result.candidate, 'failed')).result.status, 'held');
    const stuck = await promote(ctx, startRequest(ctx));
    assert.deepEqual([...outcome(stuck), stuck.result.reasons[0].keys.map(nameOf)], [1, 'held', 'after-held', ['B']], show(stuck));
    const retried = await integrateStart(ctx, { task: T.B.key });
    assert.equal((await integrateFinish(ctx, retried.result.candidate)).result.status, 'integrated');
    const last = await verified(ctx);
    assert.deepEqual(last.results.map(({ key: task, commits }) => [nameOf(task), commits.includes(b2)]), [['B', true], ['C', false]]);

    // 승인한 뒤 기준 브랜치를 연 곳이 루트에서 다른 작업 트리로 바뀌었으면 다시 묻는다. 새 표로 승인하면 거기서 파일과 함께 옮기고, 루트는 그대로 둔다.
    const place = path.join(fx.base, `open${++fx.counter}`);
    await git(project, 'switch', '-q', '-c', 'side');
    await git(project, 'worktree', 'add', '-q', place, 'main');
    const { refs, ...root } = await snapshot(ctx);
    assert.deepEqual(outcome(await promote(ctx, applyRequest(last, approve(last)))), [1, 'held', 'approval-mismatch']);
    assert.deepEqual([await oidOf(place, 'HEAD'), last.basePath], [last.baseOid, project]);
    const done = await applied(ctx, await tableOf(ctx, last));
    assert.deepEqual([taskStates(done), await contains(project, a1, 'main')], [{ A: 'promoted', B: 'included', C: 'included' }, true]);
    const { refs: now, ...left2 } = await snapshot(ctx);
    assert.deepEqual([left2, now], [root, refs.replace(/(?<=refs\/heads\/main )\w+/, last.candidateOid)]);
    assert.deepEqual([done.result.promotion.basePath, fs.existsSync(path.join(place, 'src', 'c.js')), await git(place, 'status', '--porcelain')], [place, true, '']);

    // 이미 반영한 선행을 다시 완료했으면, 그 결과를 통합할 때까지 뒤 Task만 반영하지 않는다. 범위 밖 파일이 든 결과는 통합이 보류한다.
    await complete(ctx, 'C');
    await integrateAll(ctx);
    put(path.join(ctx.pathOf('B'), 'extra.txt'), 'extra\n');
    await git(ctx.pathOf('B'), 'add', 'extra.txt');
    await complete(ctx, 'B');
    const after = await promote(ctx, startRequest(ctx));
    assert.deepEqual([...outcome(after), after.result.reasons[0].keys.map(nameOf), taskStates(after)],
      [1, 'held', 'after-pending', ['B'], { A: 'promoted', B: 'queued', C: 'included' }], show(after));
    const outside = await integrateStart(ctx);
    assert.deepEqual(outside.result.results.map(({ key: task, state, reasons }) => [nameOf(task), state, codes(reasons)]),
      [['A', 'integrated', []], ['B', 'held', ['out-of-scope']], ['C', 'integrated', []]], show(outside));
    const kept = await promote(ctx, startRequest(ctx));
    assert.deepEqual([...outcome(kept), kept.result.tasks.map(({ key: task, state, reasons }) => [nameOf(task), state, codes(reasons)])],
      [1, 'held', 'after-held', [['A', 'promoted', []], ['B', 'held', ['out-of-scope']], ['C', 'included', []]]], show(kept));

    // C를 담은 커밋으로 다시 완료한 B는 C 뒤에 들어가므로 C만 반영한다. 검증하는 동안 그 B의 결과를 읽지 못하게 됐으면 반영하지 않는다.
    await git(ctx.pathOf('B'), 'merge', '-q', '-s', 'ort', ctx.integration.branch);
    const newer = await complete(ctx, 'B'), alone = await candidateOf(ctx);
    assert.deepEqual(alone.results.map(item => nameOf(item.key)), ['C']);
    const outbox = path.join(ctx.pathOf('B'), '.memory', 'worktrees', 'outbox');
    const file = fs.readdirSync(outbox).map(name => path.join(outbox, name)).find(name => JSON.parse(read(name)).commitOid === newer), text = read(file);
    put(file, text + '\n');
    const unread = await promote(ctx, finishRequest(alone, alone.checks));
    assert.deepEqual([...outcome(unread), unread.result.reasons.map(({ keys }) => keys.map(nameOf)), unread.result.promotion.state],
      [1, 'held', 'record-changed', [['B']], 'closed'], show(unread));
    put(file, text);
    assert.deepEqual((await candidateOf(ctx)).results.map(item => nameOf(item.key)), ['C']);
  });

  test('wrong requests, foreign evidence and damaged records change nothing', async () => {
    const plain = await newProject();
    const stopped = (out, exit, status, code) => {
      assert.deepEqual([...outcome(out), out.result.promotion], [exit, status, code, null], show(out));
      return out.result.reasons[0];
    };
    stopped(await cli(['promote', plain]), 2, 'error', 'usage');
    stopped(await promote({ project: plain }, path.join(fx.requests, 'missing.json')), 2, 'error', 'unreadable-request');
    stopped(await promote({ project: plain }, startRequest({ batchId: id() })), 1, 'blocked', 'not-managed');

    const ctx = await integrated(['A'], { rest: ['B'] }), { project } = ctx;
    // 통합한 뒤 커밋 없이 다시 완료한 Task도 그 커밋으로 포함한다.
    await complete(ctx, 'A', { unchanged: true });
    const candidate = await candidateOf(ctx), before = await snapshot(ctx), kept = read(recordFile(ctx, candidate.attempt));
    assert.deepEqual(candidate.results.map(({ key: task, commits }) => [nameOf(task), commits]), [['A', [ctx.commits.A]]]);
    const [check] = candidate.checks, start = startRequest(ctx), apply = applyRequest(candidate);
    const controlFiles = () => fs.readdirSync(path.join(project, '.memory', 'worktrees'), { recursive: true }).sort(), files = controlFiles();
    for (const request of [{ ...start, version: 2 }, { ...start, replaces: start.attempt }, { ...start, task: null }, { ...apply, approval: { evidence: 'x' } },
      { ...apply, rootWork: null }, finishRequest(candidate, []), finishRequest(candidate, [check, check]), finishRequest(candidate, [{ ...check, result: 'failed' }]),
      finishRequest(candidate, [{ ...check, reason: '통과했다' }]), finishRequest(candidate, [{ ...check, task: T.E.key }]),
      // 이유를 붙여도 정한 네 값이 아닌 결과, 승인표에서 다르게 읽힐 criteria와 이유, 폴더를 벗어나거나 형식이 다른 ID다.
      finishRequest(candidate, [{ ...check, result: 'skipped', reason: '실행하지 않았다' }]), finishRequest(candidate, [{ ...check, criteria: 'AC1\u200b' }]),
      ...['excluded', 'undecided'].map(result => finishRequest(candidate, [{ ...check, result, reason: '제외\u200b' }])),
      ...['../escaped', candidate.attempt.toUpperCase()].flatMap(attempt => [{ ...start, attempt }, { ...start, replaces: attempt }, { ...apply, attempt },
        { ...finishRequest(candidate, candidate.checks), attempt }]), { ...start, batchId: ctx.batchId.toUpperCase() }, { ...start, batchId: '../escaped' }]) {
      stopped(await promote(ctx, request), 1, 'invalid', 'request');
      assert.deepEqual(controlFiles(), files, 'no file is made');
    }
    stopped(await promote(ctx, { ...start, batchId: id() }), 1, 'blocked', 'batch-not-found');
    stopped(await promote(ctx, { ...apply, attempt: id() }), 1, 'blocked', 'attempt-unknown');
    stopped(await promote({ ...ctx, project: ctx.pathOf('A') }, start), 1, 'blocked', 'not-root');
    const secret = `password=${id()}`;
    for (const [request, value] of [[finishRequest(candidate, candidate.checks, evidenceFile(ctx.baseOid)), 'candidate'],
      [finishRequest(candidate, [{ ...check, result: 'excluded', reason: secret }]), 'secret'],
      [applyRequest(candidate, { ...ctx.assigned, evidence: secret }), 'secret'],
      // 푼 글과 이름이 빈 주소도 같은 검사다.
      [finishRequest(candidate, [{ ...check, result: 'excluded', reason: secret.replace('=', '%3D') }]), 'secret'],
      [applyRequest(candidate, { ...ctx.assigned, evidence: ['redis:', '//:', id(), '@host'].join('') }), 'secret']]) {
      assert.deepEqual(stopped(await promote(ctx, request), 1, 'invalid', 'evidence').values, [value]);
    }

    // 읽을 수 없는 반영 기록이 있으면 통합도 멈춘다. 고치거나 덮지 않는다.
    const stored = JSON.parse(kept), twin = { ...stored, attempt: id() };
    for (const [attempt, value] of [[candidate.attempt, { ...stored, note: '' }], [candidate.attempt, { ...stored, state: 'verified' }],
      [candidate.attempt, { ...stored, baseRef: 'refs/heads/release' }], [twin.attempt, twin],
      // 파일 이름이 다른 시도의 것이거나, 근거가 다른 시도의 글이다.
      [twin.attempt, { ...stored, state: 'closed' }], [twin.attempt, { ...twin, state: 'closed', checks: candidate.checks, verifiedAt: stored.startedAt,
        evidence: { path: `worktrees/promotions/evidence/${candidate.attempt}.md`, sha256: '0'.repeat(64) } }]]) {
      const text = JSON.stringify(value), file = recordFile(ctx, attempt);
      put(file, text);
      stopped(await promote(ctx, start), 1, 'blocked', 'promotion-unreadable');
      assert.deepEqual([(await integrateStart(ctx)).result.reasons.map(reason => reason.code), read(file)], [['promotion-unreadable'], text]);
      if (attempt === candidate.attempt) put(file, kept);
      else fs.rmSync(file);
    }
    for (const name of ['note.txt', `${'A'.repeat(32)}.json`]) {
      const file = path.join(path.dirname(recordFile(ctx, candidate.attempt)), name);
      put(file, kept);
      stopped(await promote(ctx, start), 1, 'blocked', 'promotion-unreadable');
      assert.equal(read(file), kept);
      fs.rmSync(file);
    }
    // 다른 묶음의 끝나지 않은 시도는 이 묶음의 반영을 막지 않는다. 그 ID로는 시작하지 못한다. 이름순으로 앞선 그 기록은 끝까지 남겨 둔다.
    const foreignAttempt = '0'.repeat(32);
    put(recordFile(ctx, foreignAttempt), JSON.stringify({ ...stored, attempt: foreignAttempt, batchId: id() }));
    stopped(await promote(ctx, { ...start, attempt: foreignAttempt }), 1, 'blocked', 'attempt-used');

    const finish = finishRequest(candidate, candidate.checks);
    const evidence = path.join(project, '.memory', 'worktrees', 'promotions', 'evidence', `${candidate.attempt}.md`);
    put(evidence, 'mine\n');
    stopped(await promote(ctx, finish), 1, 'blocked', 'external-change');
    assert.equal(read(evidence), 'mine\n');
    fs.rmSync(evidence);
    assert.deepEqual([await snapshot(ctx), read(recordFile(ctx, candidate.attempt))], [before, kept]);

    // 출처나 그 브랜치의 커밋을 잠시 읽지 못했을 뿐이면 시도를 열어 둔다. 공간의 신원이 다르면 반영하지 않는다. 통과를 기록했어도 옮기기 전이면(옮기기
    // 시작하고 끊긴 것 포함) 판정 불가로 바꿔 닫는다.
    for (const [target, code] of [[ctx.pathOf('A'), 'unreachable'], [await laterCommit(ctx, 'A'), 'git-error']]) {
      const away = await hiding(target, () => promote(ctx, finish));
      assert.deepEqual([...outcome(away), away.result.promotion.state, away.result.reasons[0].keys.map(nameOf)], [1, 'held', code, 'open', ['A']], show(away));
    }
    // 통합 위치가 기록과 다르면 통과를 기록하지 않는다.
    const moveBranch = oid => git(project, 'update-ref', `refs/heads/${ctx.integration.branch}`, oid);
    await moveBranch(ctx.baseOid);
    const misplaced = await promote(ctx, finish);
    assert.deepEqual([...outcome(misplaced), misplaced.result.promotion.state], [1, 'held', 'position-changed', 'open'], show(misplaced));
    await moveBranch(ctx.tip);
    assert.deepEqual(outcome(await promote(ctx, finish)), [0, 'verified']);
    const identity = path.join(ctx.pathOf('A'), '.memory', 'worktrees', 'identity.json'), own = read(identity);
    put(identity, JSON.stringify({ ...JSON.parse(own), workspaceId: id() }));
    const foreign = await promote(ctx, applyRequest(candidate));
    assert.deepEqual([...outcome(foreign), foreign.result.reasons[0].keys.map(nameOf)], [1, 'held', 'source-mismatch', ['A']], show(foreign));
    put(identity, own);
    await crashAt(ctx, applyRequest(candidate, approve(await tableOf(ctx, candidate))), 'applying');
    await moveBranch(ctx.baseOid);
    const doubted = await promote(ctx, finishRequest(candidate, [{ ...check, result: 'undecided', reason: '실행 환경을 확인하지 못했다' }]));
    assert.deepEqual([...outcome(doubted), doubted.result.promotion.state], [1, 'held', 'validation-undecided', 'closed'], 'recorded although the batch is held');
    await moveBranch(ctx.tip);

    // 같은 대상을 다시 검증하려면 앞의 시도를 대신한다. 기준 브랜치가 앞서 나가 병합한 후보가 저장소에서 사라졌으면, 루트에 독립 Task가 있어도 그
    // 사유로 멈추고, 새로 시작하면 후보를 다시 만든다.
    await emptyCommit(project);
    const older = await verified(ctx), old = await verified(ctx, { replaces: older.attempt });
    const idle = [taskFile(project, 'E'), path.join(project, '.memory', 'current.md')].map(file => [file, read(file)]);
    activateRoot(ctx, 'E');
    fs.renameSync(objectOf(ctx, old.candidateOid), path.join(fx.requests, old.candidateOid));
    const vanished = await promote(ctx, applyRequest(old, approve(old), [{ key: T.E.key, writes: ['src/e.js'], reads: [], contracts: [] }]));
    assert.deepEqual(outcome(vanished), [1, 'held', 'candidate-changed'], show(vanished));
    idle.forEach(([file, text]) => put(file, text));

    // 그사이 사용자가 직접 병합했으면 새로 반영할 것이 없고, 남아 있던 시도는 닫힌다.
    const left = await candidateOf(ctx);
    await git(project, 'merge', '-q', '-s', 'ort', '--ff-only', left.candidateOid);
    const none = await promote(ctx, startRequest(ctx, { replaces: left.attempt }));
    assert.deepEqual([...outcome(none), taskStates(none), await branchOf(ctx.integration.path)],
      [0, 'none', { A: 'not-required', B: 'uncollected' }, ctx.integration.branch], show(none));
    for (const { attempt } of [older, old, left]) {
      const { state, reasons } = recordOf(ctx, attempt);
      assert.deepEqual([state, codes(reasons)], ['closed', ['replaced']]);
    }

    // 받은 커밋이 작업 브랜치에 남아 있는데 통합되지 않았으면 빠뜨린 것이다.
    const space = ctx.pathOf('B'), b1 = await complete(ctx, 'B');
    await git(space, 'reset', '-q', '--hard', ctx.baseOid);
    await complete(ctx, 'B');
    await git(space, 'merge', '-q', '-s', 'ours', '-m', 'keep', b1);
    const keep = await oidOf(space, 'HEAD');
    await integrateAll(ctx);
    const missing = await promote(ctx, startRequest(ctx)), [reason] = missing.result.reasons;
    assert.deepEqual([...outcome(missing), reason.keys.map(nameOf), reason.values], [1, 'held', 'commit-missing', ['B'], [b1]], show(missing));

    // 그 병합을 사용자가 확인해 통합하면 병합 커밋까지 이 Task의 커밋으로 센다.
    const b3 = await complete(ctx, 'B'), asked = await integrateStart(ctx), { resultId } = asked.result.results.find(row => nameOf(row.key) === 'B');
    const merged = await integrateStart(ctx, { task: T.B.key, confirmed: { resultId, paths: [], commits: [keep] } });
    assert.equal((await integrateFinish(ctx, merged.result.candidate)).result.status, 'integrated', show(asked) + show(merged));
    const [{ commits }] = (await candidateOf(ctx)).results;
    assert.deepEqual([b1, keep, b3].filter(commit => !commits.includes(commit)), []);
  });

  test('what was only in a merge commit of the base comes back without a reason, and the documented commands show it whatever the commit is called', async () => {
    const ctx = await setup(['A', 'B']), { project } = ctx, git0 = (...args) => git(project, ...args), at = name => path.join(project, name);
    const title = 'Merge verified integration into main', [safe, old] = ['one\ntwo\nthree\n', 'one\ntwo\nold\nthree\n'];
    const save = async text => { put(at('설정.txt'), text); await git0('add', '설정.txt'); await git0('commit', '-q', '-m', 'feat: settings'); };
    // 기준 브랜치의 옛 줄을 topic이 지운다. 이 파일은 병합하면서 어느 쪽을 골랐는지에 따라 달라진다.
    await save(old);
    await git0('switch', '-q', '-c', 'topic');
    await save(safe);
    await git0('switch', '-q', 'main');
    // 사용자가 병합하면서 파일을 하나 더하고, 하나 지우고, 하나는 옛 줄이 있는 쪽을 골랐다. 제목은 도우미가 만든 병합과 같다.
    await git0('merge', '-q', '-s', 'ort', '--no-ff', '--no-commit', 'topic');
    put(at('only.txt'), 'only in the merge\n');
    await git0('add', 'only.txt');
    await git0('rm', '-q', 'README.md');
    await git0('checkout', '-q', 'HEAD', '--', '설정.txt');
    await git0('commit', '-q', '-m', title);
    const merged = await oidOf(project, 'main');
    await git(ctx.pathOf('A'), 'merge', '-q', '--no-ff', '-s', 'ort', '-m', 'chore: take main', 'main');
    await complete(ctx, 'A');
    await integrateAll(ctx);
    // 작업 브랜치가 그 병합을 받은 뒤 사용자가 셋을 모두 되돌려 병합 커밋을 고쳤다.
    await git0('rm', '-q', 'only.txt');
    await git0('checkout', '-q', 'HEAD~1', '--', 'README.md');
    await git0('checkout', '-q', 'topic', '--', '설정.txt');
    await git0('commit', '-q', '--amend', '-m', 'Merge topic');
    assert.equal(await git0('show', 'main:설정.txt'), safe);

    const { baseOid, candidateOid } = await verified(ctx);
    assert.deepEqual([baseOid, await git0('show', `${candidateOid}:설정.txt`)], [await oidOf(project, 'main'), old]);
    /** 정본에 적힌 명령을 그대로 실행하고 줄들을 돌려준다. */
    const documented = async (command, from = baseOid, to = candidateOid) => {
      return (await git0(...argsOf(documentedCommands()[command], from, to))).split('\n').filter(Boolean).map(text => text.replaceAll('\t', ' '));
    };
    /** 병합 커밋마다 [ID, 부모의 수, 제목, 파일들]이다. */
    const mergesOf = lines => {
      const starts = lines.flatMap((line, index) => /^[0-9a-f]{40} /.test(line) ? [index] : []);
      return starts.map((start, index) => {
        const [, oid, parents, subject] = /^(\w{40})((?: [0-9a-f]{40})+) (.*)$/.exec(lines[start]);
        return [oid, parents.trim().split(' ').length, subject, lines.slice(start + 1, starts[index + 1]).filter(line => /^[A-Z] /.test(line))];
      });
    };
    // 도우미가 만든 병합과 작업 브랜치에서 그대로 한 병합에는 파일이 없다. 사용자가 고친 병합에만 있고, 제목은 도우미의 것과 같다.
    const merges = mergesOf(await documented('log')), titled = merges.filter(([, , subject]) => subject === title);
    assert.deepEqual(new Map(titled.map(([oid, , , files]) => [oid, files])), new Map([[candidateOid, []], [merged, ['D README.md', 'A only.txt', 'M 설정.txt']]]));
    assert.ok(merges.some(([, , subject]) => subject === 'chore: take main'), 'an ordinary merge is listed too');
    assert.deepEqual(merges.filter(([oid, , , files]) => files.length && oid !== merged), []);
    assert.deepEqual(await documented('diff'), ['D README.md', 'A only.txt', 'A src/a.js', 'M 설정.txt']);
    // 부모가 셋인 병합은 파일이 나오지 않는다. 부모의 수로만 알 수 있다.
    const parents = [`${merged}^1`, `${merged}^2`, `${merged}~2`].flatMap(parent => ['-p', parent]);
    const octopus = (await git0('commit-tree', `${merged}^{tree}`, ...parents, '-m', 'three')).trim();
    assert.deepEqual(mergesOf(await documented('log', `${merged}^1`, octopus)), [[octopus, 3, 'three', []]]);
  });

  test('a work branch whose last commit is unknown stops only what may have left a commit behind', async () => {
    const ctx = await setup(['A', 'B']), { project } = ctx, space = ctx.pathOf('B');
    await complete(ctx, 'A');
    // B의 첫 커밋은 새 커밋으로 대체돼 브랜치에서 빠졌다. A의 커밋은 모두 통합됐다.
    const old = await complete(ctx, 'B');
    await git(space, 'reset', '-q', '--hard', ctx.baseOid);
    await complete(ctx, 'B');
    await integrateAll(ctx);
    // 마지막 커밋을 읽지 못해도 후보는 읽을 수 있게 브랜치에 받지 않은 커밋을 더한다.
    const tips = { A: await emptyCommit(ctx.pathOf('A')), B: await emptyCommit(space) };
    const refs = path.join(project, '.git', 'refs', 'heads'), packed = path.join(project, '.git', 'packed-refs');
    const branches = Object.entries(tips).map(([name, tip]) => ({ tip, branch: ctx.spaceOf(name).branch }));
    const loose = ({ branch }) => path.join(refs, ...branch.split('/'));
    /** 두 Task의 작업 브랜치를 모두 그 상태로 만들고 되돌리는 함수를 돌려준다. */
    const broken = {
      unreadable: () => {
        const files = branches.map(({ tip }) => objectOf(ctx, tip));
        for (const file of files) fs.renameSync(file, `${file}-away`);
        return () => { for (const file of files) fs.renameSync(`${file}-away`, file); };
      },
      gone: () => {
        for (const item of branches) fs.rmSync(loose(item));
        return () => { for (const item of branches) put(loose(item), `${item.tip}\n`); };
      },
      // Git이 대소문자만 다른 이름으로 옮겨 적었다.
      renamed: () => {
        assert.equal(fs.existsSync(packed), false);
        const back = broken.gone(), lines = branches.map(({ tip, branch }) => `${tip} refs/heads/${branch.toUpperCase()}\n`);
        put(packed, '# pack-refs with: peeled fully-peeled \n' + lines.join(''));
        return () => { fs.rmSync(packed); back(); };
      },
    };
    /** 두 브랜치가 그 상태인 동안 요청이 B와 그 브랜치만 알리고 멈춘다. 커밋이 모두 들어 있는 A는 막지 않는다. */
    const stops = async (state, request, left) => {
      const back = broken[state](), out = await promote(ctx, request);
      back();
      const code = state === 'gone' ? 'commit-changed' : 'git-error';
      assert.deepEqual([...outcome(out), out.result.reasons.map(({ keys, values }) => [keys.map(nameOf), values]), out.result.promotion?.state ?? null],
        [1, 'held', code, [[['B'], [ctx.spaceOf('B').branch]]], left], `${state}: ${show(out)}`);
    };
    for (const state of Object.keys(broken)) await stops(state, startRequest(ctx), null);
    // 없는 브랜치는 시도를 닫고, 읽지 못했을 뿐이면 열어 둔다.
    const lost = await candidateOf(ctx);
    await stops('gone', finishRequest(lost, lost.checks), 'closed');
    const candidate = await candidateOf(ctx), finishing = finishRequest(candidate, candidate.checks);
    for (const state of ['unreadable', 'renamed']) await stops(state, finishing, 'open');
    assert.deepEqual(outcome(await promote(ctx, finishing)), [0, 'verified']);
    for (const state of Object.keys(broken)) await stops(state, applyRequest(candidate), 'verified');
    // 빠졌던 커밋을 사용자가 기준 브랜치에 넣으면 빠질 커밋이 없으므로, 브랜치가 없어도 새로 시작한다.
    await git(project, 'merge', '-q', '-s', 'ours', '-m', 'keep', old);
    broken.gone();
    await candidateOf(ctx);
  });

  test('the documented command shows hidden characters in subjects, file names and branch names', async () => {
    const ctx = await setup(['A', 'B']), { project } = ctx, git0 = (...args) => git(project, ...args);
    const [space, turn] = [0x200b, 0x202e].map(code => String.fromCodePoint(code)), topic = `to${space}pic`;
    await git0('switch', '-q', '-c', topic);
    put(path.join(project, '설정.txt'), 'one\n');
    await git0('add', '설정.txt');
    await git0('commit', '-q', '-m', '설정을 더한다');
    await git0('switch', '-q', 'main');
    await git0('merge', '-q', '-s', 'ort', '--no-ff', '--no-commit', topic);
    put(path.join(project, `on${space}ly.txt`), 'only\n');
    await git0('add', '--', `on${space}ly.txt`);
    await git0('commit', '-q', '-m', `Merge ${topic} 제${turn}목`);
    await git0('branch', '가지');
    const merged = await oidOf(project, 'main'), { log: logs, diff: changes, refs, script } = documentedCommands();
    // Windows에서 루트의 git.exe를 실행하지 않는다. 그 이름의 파일은 실행 파일이 아니므로 실행하면 실패한다.
    const env = Object.fromEntries(Object.entries(fx.env).filter(([name]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(name))), planted = path.join(project, 'git.exe');
    put(planted, 'not a program');
    /** 정본의 방법으로 나온 줄들이다. */
    const found = async line => {
      const out = await exec(process.execPath, ['-e', script, '--', ...argsOf(line, ctx.baseOid, merged)], { cwd: project, env });
      assert.deepEqual([out.code, out.stderr], [0, '']);
      return out.stdout.split('\n').filter(Boolean);
    };
    const git1 = path.join(project, '.git'), files = () => fs.readdirSync(git1, { recursive: true }).map(String).sort(), before = files();
    const [log, diff, branches] = [await found(logs), await found(changes), await found(refs)];
    fs.rmSync(planted);
    // 한글만 든 이름과 제목은 나오지 않는다. 임시 객체는 남지 않는다.
    assert.deepEqual([log.map(line => line.replace(/^[0-9a-f ]{122} /, '')), diff, branches],
      [['Merge to<U+200B>pic 제<U+202E>목', 'A\ton<U+200B>ly.txt'], ['A\ton<U+200B>ly.txt'], ['refs/heads/to<U+200B>pic']]);
    assert.deepEqual(files(), before);
    // 도우미가 거절하는 숨은 문자와 같다.
    const own = /const hiddenText = (\/.*\/u);/.exec(read(helperSource))[1], pattern = /replace\(\/(.*?)\/gu,/.exec(script)[1];
    const differ = [];
    for (let code = 0; code <= 0x10ffff; code++) {
      const text = String.fromCodePoint(code);
      if (new RegExp(own.slice(1, -2), 'u').test(text) !== new RegExp(pattern, 'u').test(text)) differ.push(code);
    }
    // 탭은 이름과 상태를 나누고, 줄바꿈은 줄을 나눈다.
    assert.deepEqual(differ, [9]);
  });

  // [없어지는 하위 모듈의 자리, 그 안의 사용자 파일, 기준 브랜치를 연 곳]이다. 후보는 src/a.js를 새로 둔다.
  for (const [link, mine, opened = 'the root'] of [['src/a.js', 'secret.txt'], ['src/a.js/mod', 'secret.txt'], ['src', 'a.js/inner.txt'], ['src', 'secret.txt'],
    ['src/a.js', 'secret.txt', 'another worktree']]) test(`the user file ${mine} in the submodule ${link} that the candidate drops is never deleted from ${opened}`, async () => {
    const source = path.join(fx.base, `module${++fx.counter}`);
    fs.mkdirSync(source);
    await git(source, 'init', '-q');
    await git(source, 'commit', '-q', '--allow-empty', '-m', 'one');
    /** 기준 브랜치에 하위 모듈이 있고, 그 안의 mine은 Git이 무시하는 사용자 파일이다. A의 결과는 하위 모듈을 없애고 src/a.js를 둔다. lib은 그대로 남는다. */
    const withModule = async () => {
      const project = await newProject(), at = name => path.join(project, ...name.split('/'));
      for (const [name, file] of [[link, mine], ['lib', 'secret.txt']]) {
        await git(project, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', source, name);
        fs.appendFileSync(path.join(project, '.git', 'modules', ...name.split('/'), 'info', 'exclude'), '\n*\n');
        put(path.join(at(name), ...file.split('/')), 'mine');
      }
      await git(project, 'commit', '-q', '-m', 'chore: add submodules');
      const ctx = await setup(['A', 'B'], { on: { project } }), space = ctx.pathOf('A');
      await git(space, 'rm', '-q', '--cached', link);
      fs.rmdirSync(path.join(space, ...link.split('/')));
      if (link === 'src/a.js/mod') fs.rmdirSync(path.join(space, 'src', 'a.js'));
      await complete(ctx, 'A');
      // src 자리의 하위 모듈은 A의 범위보다 넓어 사용자가 확인한 경로로 통합한다.
      let made = await integrateStart(ctx);
      if (link === 'src') {
        const { resultId, reasons } = made.result.results.find(item => nameOf(item.key) === 'A');
        assert.deepEqual(codes(reasons), ['out-of-scope'], show(made));
        made = await integrateStart(ctx, { task: T.A.key, confirmed: { resultId, paths: [link], commits: [] } });
      }
      assert.equal(made.result.status, 'candidate', show(made));
      assert.equal((await integrateFinish(ctx, made.result.candidate)).result.status, 'integrated');
      return { ctx, lib: path.join(at('lib'), 'secret.txt') };
    };
    const { ctx, lib } = await withModule(), { project } = ctx;
    const candidate = await candidateOf(ctx), checked = await promote(ctx, finishRequest(candidate, candidate.checks));
    assert.deepEqual(outcome(checked), [0, 'verified'], show(checked));
    // 다른 작업 트리가 열었으면 하위 모듈의 자리는 처음에 빈 폴더다. 루트의 같은 자리는 그대로 남는다.
    const place = opened === 'the root' ? project : path.join(fx.base, `open${++fx.counter}`), sub = path.join(place, ...link.split('/'));
    const kept = [path.join(sub, ...mine.split('/')), lib];
    if (place !== project) {
      await git(project, 'switch', '-q', '-c', 'side');
      await git(project, 'worktree', 'add', '-q', place, 'main');
      put(kept[0], 'mine');
    }
    const held = async (request, file = kept[0]) => {
      const before = await snapshot(ctx), out = await promote(ctx, request);
      assert.deepEqual([...outcome(out), out.result.reasons[0].paths, out.result.promotion.fingerprint], [1, 'held', 'submodule-files', [sub], null], show(out));
      assert.deepEqual([await snapshot(ctx), recordOf(ctx, candidate.attempt).state, read(file), read(kept[1])], [before, 'verified', 'mine', 'mine']);
    };
    await held(applyRequest(candidate));
    // 폴더를 옮기고 그 자리에 둔 링크·junction도 멈춘다. Linux는 하위 모듈이 바뀐 것으로도 본다.
    const aside = path.join(fx.base, `aside${++fx.counter}`), moved = path.join(aside, ...mine.split('/'));
    fs.renameSync(sub, aside);
    fs.rmSync(path.join(aside, '.git'), { force: true });
    fs.symlinkSync(aside, sub, 'junction');
    const linked = await promote(ctx, applyRequest(candidate));
    assert.ok(codes(linked.result.reasons).includes('submodule-files'), show(linked));
    assert.equal(read(moved), 'mine');
    // 자리까지 없애면 하위 모듈을 지운 변경이다. 빈 폴더로 두면 반영할 수 있다. 승인한 뒤 다시 채워지면 멈추고, 비우면 같은 요청으로 반영한다.
    fs.unlinkSync(sub);
    const gone = codes((await promote(ctx, applyRequest(candidate))).result.reasons);
    assert.deepEqual([gone.includes('base-dirty'), gone.includes('submodule-files')], [true, false], gone.join());
    fs.mkdirSync(sub);
    const promotion = await tableOf(ctx, candidate), request = requestFile(applyRequest(promotion, approve(promotion))), late = path.join(sub, 'late.txt');
    put(late, 'mine');
    await held(request, late);
    fs.unlinkSync(late);
    const out = await promote(ctx, request);
    assert.deepEqual([...outcome(out), await oidOf(project, 'main')], [0, 'promoted', candidate.candidateOid], show(out));
    assert.deepEqual([read(moved), read(kept[1]), fs.lstatSync(path.join(place, 'src', 'a.js')).isFile()], ['mine', 'mine', true]);
    assert.equal(out.result.promotion.basePath, place);
    if (place !== project) assert.equal(read(path.join(project, ...link.split('/'), ...mine.split('/'))), 'mine');
  });

  test('the documented commands show submodule changes and hidden characters whatever the settings are, and run no configured program', async () => {
    const { project } = await setup(['A', 'B']), git0 = (...args) => git(project, ...args), sub = digit => `160000,${digit.repeat(40)},sub`;
    // 하위 모듈의 변경을 숨기는 설정이다. 하위 모듈의 저장소는 없어도 된다.
    put(path.join(project, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = all\n');
    // 병합 때 양쪽이 바꾼 파일이고 필터 속성이 있다.
    const lines = (...changed) => Array.from({ length: 30 }, (_, i) => changed.includes(i) ? `changed ${i}\n` : `${i}\n`).join('');
    put(path.join(project, '.gitattributes'), 'kept.txt filter=mark\n');
    put(path.join(project, 'kept.txt'), lines());
    await git0('add', '.gitmodules', '.gitattributes', 'kept.txt');
    await git0('update-index', '--add', '--cacheinfo', sub('1'));
    await git0('commit', '-q', '-m', 'chore: add a submodule');
    const from = await oidOf(project, 'main');
    await git0('switch', '-q', '-c', 'topic');
    put(path.join(project, 'topic.txt'), 'topic\n');
    put(path.join(project, 'kept.txt'), lines(1));
    await git0('add', 'topic.txt', 'kept.txt');
    await git0('commit', '-q', '-m', 'feat: topic');
    await git0('switch', '-q', 'main');
    put(path.join(project, 'kept.txt'), lines(28));
    await git0('add', 'kept.txt');
    await git0('commit', '-q', '-m', 'feat: main');
    await git0('merge', '-q', '-s', 'ort', '--no-ff', '--no-commit', 'topic');
    await git0('update-index', '--cacheinfo', sub('2'));
    await git0('commit', '-q', '-m', `Merge to${String.fromCodePoint(0xad)}pic`);
    // 서명 머리가 있는 병합 커밋이다. 서명 확인 프로그램과 필터는 실행된 것만 남긴다.
    const plain = await git0('cat-file', 'commit', 'main'), signed = path.join(fx.requests, `c${++fx.counter}.txt`), slashed = file => file.replaceAll('\\', '/');
    const [ran, program, filtered, filter] = ['ran', 'sh', 'filtered', 'filter.sh'].map(end => `${signed}.${end}`);
    put(signed, swap(plain, '\n\n', '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n'));
    const to = (await git0('hash-object', '-t', 'commit', '-w', signed)).trim();
    put(program, `#!/bin/sh\necho ran > "${slashed(ran)}"\nexit 1\n`);
    put(filter, `#!/bin/sh\necho ran > "${slashed(filtered)}"\ncat\n`);
    for (const file of [program, filter]) fs.chmodSync(file, 0o755);
    for (const [name, value] of [['gpg.program', slashed(program)], ['filter.mark.clean', `"${slashed(filter)}"`], ['filter.mark.smudge', `"${slashed(filter)}"`], ['merge.renormalize', 'true'], ['log.showSignature', 'true'], ['i18n.logOutputEncoding', 'ISO-8859-1']]) await git0('config', name, value);
    // 옵션이 없으면 하위 모듈의 변경이 나오지 않고 서명 확인 프로그램과 필터가 돈다.
    assert.equal((await git0('diff', '--no-renames', '--name-status', from, to)).trim(), 'M\tkept.txt\nA\ttopic.txt');
    await git0('log', '-1', '--remerge-diff', '--format=%s', to);
    assert.deepEqual([ran, filtered].map(file => fs.existsSync(file)), [true, true], 'both programs run by default');
    for (const file of [ran, filtered]) fs.rmSync(file);
    const { log, diff, script } = documentedCommands(), shown = async line => (await git0(...argsOf(line, from, to))).split('\n').filter(Boolean);
    assert.deepEqual([(await shown(log)).slice(1), await shown(diff)], [['M\tsub'], ['M\tkept.txt', 'M\tsub', 'A\ttopic.txt']]);
    const hidden = await exec(process.execPath, ['-e', script, '--', ...argsOf(log, from, to)], { cwd: project, env: fx.env });
    assert.deepEqual([hidden.code, hidden.stderr, hidden.stdout.trimEnd().slice(123)], [0, '', 'Merge to<U+00AD>pic']);
    assert.deepEqual([ran, filtered].map(file => fs.existsSync(file)), [false, false], 'no configured program');
  });

  test('a base name that was assigned before hidden characters were refused still integrates and is promoted', async () => {
    // 이 검사가 없던 도우미다. 옆의 모듈과 함께 둔다.
    const folder = path.join(fx.base, 'older'), helper = path.join(folder, 'worktrees.mjs');
    put(helper, swap(read(helperSource), '!branchName(base) || hiddenText.test(base) ||', '!branchName(base) ||'));
    for (const file of ['append-history.mjs', 'working-files.mjs', 'check-task-record.mjs']) fs.copyFileSync(path.join(references, file), path.join(folder, file));
    const ctx = await integrated(['A'], { rest: ['B'], base: 'ma\u200bin', helper });
    await applied(ctx, await verified(ctx));
    const again = await cli(['assign', ctx.project, requestFile(ctx.request)]);
    assert.deepEqual([again.exit, again.result.status, again.result.reason], [1, 'invalid', 'request'], show(again));
    assert.equal((await cli(['assign', ctx.project, requestFile(ctx.request)], helper)).result.status, 'reserved');
  });

  test('the reasons of a task that is left out are reported as integration stored them', async () => {
    const ctx = await setup(['A', 'B']);
    await complete(ctx, 'A');
    await integrateAll(ctx);
    const more = await manyCommits(ctx.pathOf('B'), 123);
    await complete(ctx, 'B');
    const { resultId, reasons } = (await integrateStart(ctx)).result.results.find(row => nameOf(row.key) === 'B');
    assert.deepEqual(reasons.map(({ code, values }) => [code, values]), [['unapproved-commit', [...more.slice(0, 100), '+23']]]);
    const file = path.join(ctx.project, '.memory', 'worktrees', 'integrations', `${resultId}.json`), stored = JSON.parse(read(file));
    // 뒤의 것은 다시 심사하지 않는 보류의 기록이다. 경로가 100개를 넘은 사유도 함께 있다.
    const paths = Array.from({ length: 100 }, (_, n) => `src/${String(n).padStart(3, '0')}.js`);
    const kept = [...stored.reasons, { code: 'conflict', keys: [], paths, values: [ctx.baseOid, '+23'] }, { code: 'validation-failed', keys: [], paths: [], values: [] }];
    let replaces = null;
    for (const expected of [stored.reasons, kept]) {
      put(file, JSON.stringify({ ...stored, reasons: expected }));
      const bytes = read(file), out = await promote(ctx, startRequest(ctx, { replaces }));
      assert.deepEqual(outcome(out), [0, 'candidate'], show(out));
      const left = out.result.tasks.find(task => nameOf(task.key) === 'B');
      assert.deepEqual([left.state, left.reasons, read(file)], ['held', expected, bytes]);
      replaces = out.result.promotion.attempt;
    }
  });

  test('a later attempt is settled by its own traces, and a change made just before the update is not stashed away', async () => {
    const ctx = await integrated(['A'], { rest: ['B'] }), { project } = ctx, own = path.join(project, 'src', 'a.js');
    const first = await verified(ctx);
    await applied(ctx, first);
    await complete(ctx, 'A');
    await integrateAll(ctx);
    const second = await verified(ctx), request = applyRequest(second, approve(second));

    // 확인한 뒤 옮기기 전에 사용자가 후보가 바꿀 파일을 고쳤다. 사용자 설정이 켜져 있어도 그 변경을 stash로 치우지 않는다.
    await git(project, 'config', 'merge.autoStash', 'true');
    const mine = path.join(fx.requests, 'mine'), space = ctx.pathOf('B');
    put(mine, 'mine\n');
    await git(space, 'update-index', '--add', '--cacheinfo', `100644,${(await git(space, 'hash-object', '-w', mine)).trim()},src/a.js`);
    const tree = (await git(space, 'write-tree')).trim();
    await git(space, 'reset', '-q');
    const late = await runStep(ctx, request, { step: 'applying', git: ['-C', project, 'checkout', tree, '--', 'src/a.js'] });
    assert.deepEqual([...outcome(late), late.result.promotion.state], [1, 'held', 'update-failed', 'verified'], show(late));
    assert.deepEqual([await oidOf(project, 'main'), read(own), await git(project, 'stash', 'list')], [first.candidateOid, 'mine\n', '']);
    await git(project, 'reset', '-q', '--hard');

    // 옮기기 전에 끊겼다. reflog에는 앞 시도가 옮긴 기록만 있으므로 옮기지 않은 것이다.
    await crashAt(ctx, request, 'applying');
    const ready = await promote(ctx, applyRequest(second));
    assert.deepEqual([...outcome(ready), recordOf(ctx, second.attempt).state], [0, 'ready', 'verified'], show(ready));
    assert.deepEqual(await movesOf(ctx), [`${first.candidateOid} promote: ${first.attempt}: Fast-forward`]);

    // reflog를 남기지 않는 저장소에서 옮긴 뒤 끊겼다. 기준 브랜치에 후보가 있으므로 반영한 것이다.
    await git(project, 'config', 'core.logAllRefUpdates', 'false');
    fs.rmSync(path.join(project, '.git', 'logs', 'refs', 'heads', 'main'));
    await crashAt(ctx, request, 'base-updated');
    const settled = await promote(ctx, request);
    assert.deepEqual([...outcome(settled), recordOf(ctx, second.attempt).applied.oid], [0, 'promoted', second.candidateOid], show(settled));
    assert.equal(fs.existsSync(path.join(project, '.git', 'logs', 'refs', 'heads', 'main')), false);
  });

  test('integration that stops after taking over an attempt leaves that attempt open for the next batch', async () => {
    const ctx = await setup(['A', 'B']);
    await complete(ctx, 'A');
    await integrateAll(ctx);
    const attempt = await candidateOf(ctx), bytes = read(recordFile(ctx, attempt.attempt));
    await complete(ctx, 'B');
    const other = await setup(['D'], { on: ctx, placement: 'separate' });
    await complete(other, 'D');
    // 검증하던 공간에 파일이 남아 첫 묶음이 멈추고, 다음 묶음이 후보를 기록한다.
    put(path.join(attempt.path, 'left.txt'), 'left\n');
    const out = await integrateStart(ctx, { replaces: attempt.attempt });
    assert.deepEqual([out.result.status, nameOf(out.result.candidate?.key), out.result.batches.map(({ batchId, reasons }) => [batchId, codes(reasons)])],
      ['candidate', 'D', [[ctx.batchId, ['space-changed']]]], show(out));
    assert.equal(read(recordFile(ctx, attempt.attempt)), bytes);
  });

  test('a worktree whose files are somewhere else is not used to move the base, and a root that is only reserved for another batch is', async () => {
    const ctx = await integrated(['A'], { rest: ['B'] }), { project } = ctx, promotion = await verified(ctx);
    await git(project, 'switch', '-q', '-c', 'mine');
    const place = path.join(fx.base, `open${++fx.counter}`), elsewhere = `${place}-files`;
    await git(project, 'worktree', 'add', '-q', place, 'main');
    // 그 작업 트리의 파일이 같은 내용의 다른 폴더에 있다. 거기서 병합하면 승인표에 없는 폴더가 바뀐다.
    fs.mkdirSync(elsewhere);
    for (const name of ['.gitignore', 'README.md']) fs.copyFileSync(path.join(place, name), path.join(elsewhere, name));
    await git(project, 'config', 'extensions.worktreeConfig', 'true');
    await git(place, 'config', '--worktree', 'core.worktree', elsewhere);
    assert.equal(await git(place, 'status', '--porcelain'), '');
    const out = await promote(ctx, applyRequest(promotion));
    assert.deepEqual([...outcome(out), out.result.reasons[0].paths], [1, 'held', 'base-in-use', [place]], show(out));
    await git(place, 'config', '--worktree', '--unset', 'core.worktree');
    await git(project, 'worktree', 'remove', place);

    // 다른 묶음에 예약만 한 루트는 아직 기준 브랜치를 열고 있다. 배정한 공간이지만 거기서 옮긴다.
    await git(project, 'switch', '-q', 'main');
    await setup(['D', 'E'], { on: ctx, root: true, prepare: false });
    const table = await tableOf(ctx, promotion);
    assert.equal(table.basePath, project);
    await applied(ctx, table);
    assert.deepEqual([await branchOf(project), await git(project, 'status', '--porcelain')], ['main', '']);
  });
});
