import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';

// 작업 완료율과 코드 통합률의 조회(worktrees.md의 Progress) 회귀. 모든 자료는 OS 임시 폴더의 격리 저장소에서만 만든다.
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

const planX = '2026-01-01-demo', planY = '2026-01-02-other';
const task = (planId, phaseId, number, slug, more = {}) => ({ key: { planId, phaseId, taskId: `${phaseId.slice(0, 3)}-T0${number}` }, slug,
  writes: [`src/${slug}.js`], code: true, ...more });
// R은 합칠 변경이 없는 조사다. C는 B의 뒤 Task라 같은 공간에 배정된다. F는 G의 뒤 Task다. N은 커밋하지 않기로 한 Task다. Y는 A와 Task ID가 같은 다른 Plan의 Task다.
const T = {
  R: task(planX, 'P01-core', 1, 'research', { code: false }),
  A: task(planX, 'P01-core', 2, 'alpha'),
  B: task(planX, 'P01-core', 3, 'beta'),
  C: task(planX, 'P01-core', 4, 'gamma', { after: 'B' }),
  D: task(planX, 'P01-core', 5, 'draft', { code: false, policy: 'none' }),
  G: task(planX, 'P02-more', 1, 'ground'),
  F: task(planX, 'P02-more', 2, 'final', { after: 'G' }),
  Y: task(planY, 'P01-core', 2, 'yonder'),
  N: task(planX, 'P02-more', 3, 'nocommit', { policy: 'none' }),
};
const nameOf = key => Object.keys(T).find(name => Object.entries(T[name].key).every(([field, value]) => key[field] === value));
const taskFolder = name => `T${T[name].key.taskId.slice(-2)}-${T[name].slug}`;
const folderOf = name => `phases/${T[name].key.planId}/${T[name].key.phaseId}/${taskFolder(name)}`;
const taskDir = (space, name) => path.join(space, '.memory', ...folderOf(name).split('/'));
const taskFile = (space, name) => path.join(taskDir(space, name), 'task.md');
const planFile = (space, planId = planX) => path.join(space, '.memory', 'plans', `${planId}.md`);
const phaseFile = (space, phaseId, planId = planX) => path.join(space, '.memory', 'phases', planId, phaseId, 'phase.md');
const keyArgs = name => Object.values(T[name].key);
const declare = name => ({ key: T[name].key, writes: T[name].writes, reads: [], contracts: [], integrationRequired: T[name].code });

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
 * 템플릿 형식의 Task 기록이다. commit이 있으면 그 커밋으로, unchanged면 커밋 없이 모든 단계를 마친 기록이고, 둘 다 없으면 등록 사본(pending)이다.
 * plain은 구현이 해당 없음인 Task다.
 */
function taskDoc(name, { commit = null, revision = 1, unchanged = false, plain = false, goal = '결과를 만든다.' } = {}) {
  const { key: k, after: previous } = T[name], done = Boolean(commit) || unchanged;
  const pick = (yes, no) => done ? yes : no;
  let text = templateBlock;
  text = swap(text, '# Task: T01 {작업명}', `# Task: ${k.taskId} demo`);
  text = swap(text, '- Plan ID: YYYY-MM-DD-feature', `- Plan ID: ${k.planId}`);
  text = swap(text, '- Phase ID: P01-phase', `- Phase ID: ${k.phaseId}`);
  text = swap(text, '- Task ID: P01-T01', `- Task ID: ${k.taskId}`);
  if (T[name].policy) text = swap(text, /^- Commit Policy: .*$/m, `- Commit Policy: ${T[name].policy}`);
  text = swap(text, '- Blueprint Revision: 1', `- Blueprint Revision: ${revision}`);
  text = swap(text, '## Status: pending', `## Status: ${pick('done', 'pending')}`);
  text = swap(text, /^## Goal\n\n.*$/m, `## Goal\n\n${goal}`);
  text = swap(text, /^## Dependencies\n\n.*$/m,
    `## Dependencies\n\n- ${previous ? `[${T[previous].key.taskId}](../${taskFolder(previous)}/task.md)` : '[]'}`);
  const passed = pick('passed', 'pending'), skipped = pick('skipped', 'pending');
  const noCommit = T[name].policy === 'none' ? '변경을 커밋하지 않기로 했다.' : '바꿀 파일이 없어 커밋하지 않았다.';
  const rows = [
    '| reference | 해당 없음 | 조사 근거가 이미 있음 | skipped | 없음 |',
    `| design-guide-update | 필수 | 정본 계약 반영 | ${passed} | ${pick('[설계 반영](./design-guide-update.md)', '없음')} |`,
    plain ? '| implementation | 해당 없음 | 바꿀 코드가 없음 | skipped | 없음 |'
      : `| implementation | 필수 | 구현 | ${passed} | ${pick('[구현](./implementation.md)', '없음')} |`,
    `| review | 필수 | 판정 기준이 바뀐다. ${pick(judgment, '')} | ${passed} | ${pick('[리뷰](./review.md)', '없음')} |`,
    `| review-action | 필요 시 | actionable finding 발생 | ${skipped} | ${pick('finding 없음', '없음')} |`,
    `| test | 필수 | 완료 조건 검증 | ${passed} | ${pick('[테스트](./test.md)', '없음')} |`,
    `| guide-update | 필요 시 | 공유 안내 영향 | ${skipped} | ${pick('영향 없음', '없음')} |`,
    '| refactor | 해당 없음 | 정리 요청 없음 | skipped | 없음 |',
    `| commit-check | 필수 | Git 변경 | ${passed} | ${pick('[Completion Check](#completion-check). ready', '없음')} |`,
    unchanged ? `| commit | 필요 시 | ${noCommit} | skipped | 없음 |`
      : `| commit | 필요 시 | auto 정책과 실제 변경 | ${passed} | ${pick('[커밋](./commit.md)', '없음')} |`,
  ];
  text = swap(text, /(\| Stage \| Applicability \| Reason \/ Trigger \| Status \| Evidence \|\n\|[^\n]*\n)(?:\|[^\n]*\n)+/,
    (match, head) => head + rows.join('\n') + '\n');
  text = swap(text, /^\| \{완료 조건\(예: AC1\)\} \|.*$/m, ['AC1', 'AC2'].map(ac => `| ${ac} | 명령 | 저장소 root | 통과 |`).join('\n'));
  text = swap(text, '- Resume Stage: {첫 적용 단계}', `- Resume Stage: ${pick('없음', 'design-guide-update')}`);
  if (!done) return text;
  text = swap(text, /^- Validation Map:.*$/m, '- Validation Map:\n' +
    ['AC1', 'AC2'].map(id => '  - 검증: ' + id + ' · 결과: pass · 근거: [테스트](./test.md) · 예외: 없음').join('\n'));
  text = swap(text, /^- Review Snapshot Match:.*$/m, '- Review Snapshot Match: ' +
    (commit ? '대조 1개 · 불일치 없음 · 리뷰 밖 없음 · 예외 없음' : '해당 없음(커밋 없음)'));
  text = swap(text, '- Verdict: pending', '- Verdict: ready');
  text = swap(text, '- Staging: 아직 수행하지 않음', `- Staging: ${unchanged ? '해당 없음(커밋 없음)' : '명시 후보 1개'}`);
  if (unchanged) text = swap(text, /^- Working File Cleanup: .*$/m, '- Working File Cleanup: 지운 것 없음. 남긴 것 없음. 끊긴 링크 없음.');
  text = swap(text, /^- Commit Status: pending .*$/m, `- Commit Status: ${unchanged ? 'skipped' : 'committed'}`);
  return commit ? swap(text, '- Commit Hash: 없음', `- Commit Hash: ${commit}`) : text;
}
const statusTo = (file, to) => put(file, swap(read(file), /^## Status: .*$/m, `## Status: ${to}`));

/** 결과 기록이 옮기는 보고다. */
const reportFiles = {
  'design-guide-update.md': '# 설계 반영\n\n결과를 확인했다.\n',
  'implementation.md': '# 구현\n\n실행 결과를 확인했다.\n',
  'test.md': '# 테스트\n\n실행 결과를 확인했다.\n',
  'review.md': '# 리뷰\n\n## Review Inputs\n\n1단계 요청: 2026-12-10T10:00:05+09:00 · 보류: 없음\n최초 대상: Revision 1\n',
  'commit.md': '# 커밋\n\n## Working File Cleanup\n\n- 지운 것: work/commit-intent.json\n',
};
const historyRecord = (number, kind, name) => [`## [기록 ${number}] task-${kind}-${T[name].key.planId}-${T[name].key.taskId}`, '',
  '- Checked At: 2026-01-02T10:00:00+09:00', `- Task: [${T[name].key.taskId}](../${folderOf(name)}/task.md)`, `- Result: ${kind} 기록`,
  '- Evidence: 없음', '- Status: 완료'].join('\n') + '\n';
const taskRow = name => `| ${taskFolder(name).slice(0, 3)} | pending | 없음 | ${T[name].slug} | [${T[name].key.taskId}](./${taskFolder(name)}/task.md) |`;
const phaseRow = (planId, phaseId, count) => `| ${phaseId.slice(0, 3)} | pending | 단계 (0/${count}) | [${phaseId}](../phases/${planId}/${phaseId}/phase.md) |`;
const phaseDoc = (planId, phaseId, names) => [`# Phase: ${phaseId}`, '', `- Plan: [전체 Plan](../../../plans/${planId}.md)`, '- Status: pending', '', '## Tasks', '',
  '| Task | Status | Depends On | Summary | Blueprint |', '| :--- | :--- | :--- | :--- | :--- |', ...names.map(taskRow),
  '', '## Progress', '', `- done: 0/${names.length}`, '- active: 없음', ''].join('\n');
const planDoc = (planId, phases) => ['# Plan: demo', '', `- Plan ID: ${planId}`, '- Date: 2026-01-01', '- Status: pending', '', '## Goal', '', '데모를 만든다.', '',
  '## Phases', '', '| Phase | Status | Summary | Blueprint |', '| :--- | :--- | :--- | :--- |',
  ...phases.map(([phaseId, names]) => phaseRow(planId, phaseId, names.length)), '', '## Next Step', '', 'P01을 진행한다.', ''].join('\n');
const idleCurrent = '# Current Context\n\n## Active Task\n\n없음\n';
const currentOn = name => `# Current Context\n\n## Active Task\n\n- [${T[name].key.taskId}](./${folderOf(name)}/task.md)\n`;

let fx;

// 도우미의 progress를 쓰기를 막은 프로세스에서 실행한다. 파일을 바꾸는 fs 함수를 부르면 실패한다. 도우미가 실행한 Git의 인자를 calls에 둔다.
// 읽기를 마칠 때마다 changes의 다음 [파일, 글]을 써서 읽는 도중의 변경을 만든다. 글이 null이면 줄바꿈 하나를 더한다.
const runnerSource = [
  "import fs from 'node:fs';",
  "import childProcess from 'node:child_process';",
  "import { syncBuiltinESMExports } from 'node:module';",
  "const { helperUrl, args, changes } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));",
  'const { spawnSync } = childProcess, kept = {}, guards = {}, calls = [], writes = [];',
  "for (const name of ['writeFileSync', 'appendFileSync', 'writeSync', 'mkdirSync', 'mkdtempSync', 'rmSync', 'rmdirSync', 'unlinkSync', 'renameSync', 'linkSync',",
  "  'symlinkSync', 'copyFileSync', 'cpSync', 'truncateSync', 'utimesSync', 'chmodSync']) {",
  '  kept[name] = fs[name];',
  '  fs[name] = guards[name] = () => { writes.push(name); throw new Error(name); };',
  '}',
  'const { openSync } = fs;',
  'kept.openSync = openSync;',
  "fs.openSync = guards.openSync = (file, flags = 'r', ...rest) => {",
  "  if (typeof flags === 'string' ? flags !== 'r' : flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) { writes.push('openSync'); throw new Error('open'); }",
  '  return openSync(file, flags, ...rest);',
  '};',
  'childProcess.spawnSync = (file, list, options) => { calls.push(list); return spawnSync(file, list, options); };',
  'syncBuiltinESMExports();',
  'const helper = await import(helperUrl);',
  'let reads = 0;',
  '// 읽는 도중의 변경은 다른 프로세스가 한 것으로 친다. 그동안만 쓰기를 푼다.',
  'const onStep = () => {',
  '  reads++;',
  '  if (!changes.length) return;',
  '  const [file, text] = changes.shift();',
  '  Object.assign(fs, kept);',
  "  try { text === null ? fs.appendFileSync(file, '\\n') : fs.writeFileSync(file, text); }",
  '  finally { Object.assign(fs, guards); }',
  '};',
  'const out = helper.progress(args, { onStep });',
  'process.stdout.write(JSON.stringify({ ...out, calls, writes, reads }));',
].join('\n');

function isolatedEnv(globalConfig) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^GIT_/i.test(name)) delete env[name];
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
}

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
const requestFile = value => {
  const file = path.join(fx.requests, `r${++fx.counter}.json`);
  put(file, JSON.stringify(value));
  return file;
};
const show = out => JSON.stringify(out.result);

/** 제어 폴더가 없는 새 저장소다. names의 Task를 Plan·Phase별로 등록했고 모두 pending이다. */
async function newProject(names) {
  const dir = path.join(fx.base, `repo${++fx.counter}`);
  fs.mkdirSync(dir);
  await git(dir, 'init', '-q');
  put(path.join(dir, '.gitignore'), '/.memory/\n');
  await git(dir, 'add', '.gitignore');
  await git(dir, 'commit', '-q', '-m', 'init');
  put(path.join(dir, '.memory', 'current.md'), idleCurrent);
  for (const planId of new Set(names.map(name => T[name].key.planId))) {
    const own = names.filter(name => T[name].key.planId === planId);
    const phases = [...new Set(own.map(name => T[name].key.phaseId))].map(phaseId => [phaseId, own.filter(name => T[name].key.phaseId === phaseId)]);
    put(planFile(dir, planId), planDoc(planId, phases));
    for (const [phaseId, tasks] of phases) put(phaseFile(dir, phaseId, planId), phaseDoc(planId, phaseId, tasks));
  }
  for (const name of names) put(taskFile(dir, name), taskDoc(name));
  put(path.join(dir, '.memory', 'history', '2026-01-01.md'), '# 2026-01-01\n\n' + names.map((name, index) => historyRecord(index + 1, 'registered', name)).join('\n'));
  return dir;
}

/** 등록한 names 가운데 tasks를 제안 → 승인한 배정 → 준비까지 한다. root면 첫 공간을 루트가 맡는다. ready는 배정하기 전에 저장소를 고치는 함수다. on은
 * 묶음을 더할 앞의 문맥이다. */
async function setup(names, tasks, { root = false, ready, prepare = true, on } = {}) {
  const project = on?.project ?? await newProject(names), rootId = on?.rootId ?? id(), batchId = id();
  const extra = await ready?.(project);
  const proposal = { batchId, base: 'main', generated: [], tasks: tasks.map(declare) };
  const out = await cli(['propose', project, requestFile({ version: 1, ...proposal })]);
  assert.equal(out.result.status, 'proposed', show(out));
  const spaces = out.result.streams.filter(stream => stream.state === 'candidate').map(stream => ({
    role: 'worker', path: stream.space.path, branch: stream.space.branch,
    tasks: stream.tasks.map(item => ({ key: item.key, revision: item.revision, contractHash: item.contractHash })),
    disposable: false, autoRemove: false, cleanupApproval: null,
  }));
  if (root) spaces[0] = { ...spaces[0], role: 'root', path: project, branch: `prj/root/${batchId}` };
  const integration = { role: 'integration', path: path.join(path.dirname(project), `${path.basename(project)}.worktrees`, batchId, integrationIdOf(batchId)),
    branch: `prj/integration/${batchId}`, tasks: [], disposable: false, autoRemove: false, cleanupApproval: null };
  const request = { version: 1, operationId: id(), rootId, proposal, baseOid: out.result.base.oid, proposalHash: out.result.proposalHash,
    spaces: [...spaces, integration], approval: null };
  const checked = await cli(['assign', project, requestFile(request)]);
  assert.equal(checked.result.status, 'ready', show(checked));
  const { fingerprint } = checked.result;
  const approval = { evidence: '사용자: 전체 표와 지문을 보고 승인함', fingerprint, checkedAt: '2026-12-18T09:00:00+09:00' };
  const reserved = await cli(['assign', project, requestFile({ ...request, approval })]);
  assert.equal(reserved.result.status, 'reserved', show(reserved));
  if (prepare) {
    const prepared = await cli(['provision', project, requestFile({ version: 1, operationId: id(), batchId, fingerprint })]);
    assert.equal(prepared.result.status, 'prepared', show(prepared));
  }
  const spaceOf = name => spaces.find(space => space.tasks.some(item => nameOf(item.key) === name));
  return { project, rootId, batchId, integration, extra, pathOf: name => spaceOf(name).path, paths: spaces.map(space => space.path), names, done: new Map() };
}

/** 자기 파일을 고쳐 커밋하고 커밋 ID를 돌려준다. starts를 주면 ID가 그 식에 맞을 때까지 다시 만든다. */
async function commitTask(space, name, starts = /^/) {
  const [own] = T[name].writes, target = path.join(space, ...own.split('/')), { planId, phaseId, taskId } = T[name].key;
  put(target, `${fs.existsSync(target) ? read(target) : ''}// ${name} ${id()}\n`);
  await git(space, 'add', '--', own);
  await git(space, 'commit', '-q', '-m', `feat: ${name}`, '-m', `Plan: ${planId}\nPhase: ${phaseId}\nTask: ${taskId}`);
  let oid = await oidOf(space, 'HEAD');
  while (!starts.test(oid)) {
    put(target, `${read(target)}// ${id()}\n`);
    await git(space, 'commit', '-q', '--amend', '--no-edit', '--', own);
    oid = await oidOf(space, 'HEAD');
  }
  return oid;
}
/** 완료 기록을 쓴다. code가 false면 커밋 없는 완료다. 커밋 ID를 돌려준다. */
async function finish(space, name, { code = T[name].code, revision = 1, goal, starts } = {}) {
  const commit = code ? await commitTask(space, name, starts) : null;
  put(taskFile(space, name), taskDoc(name, { commit, unchanged: !code, revision, goal }));
  for (const [file, content] of Object.entries(reportFiles)) put(path.join(taskDir(space, name), file), content);
  return commit;
}
/** 배정한 공간에서 Task를 마친다. upto가 'done'이면 결과를 기록하지 않고, 'result'면 수집하지 않는다. */
async function complete(ctx, name, { upto = 'collect', ...options } = {}) {
  const space = ctx.pathOf(name), commit = await finish(space, name, options);
  const done = ctx.done.get(space) ?? [];
  if (!done.includes(name)) done.push(name);
  ctx.done.set(space, done);
  const registered = space === ctx.project ? ctx.names.length : 0;
  put(path.join(space, '.memory', 'history', '2026-01-02.md'),
    '# 2026-01-02\n\n' + done.map((item, index) => historyRecord(registered + index + 1, 'done', item)).join('\n'));
  put(path.join(space, '.memory', 'current.md'), idleCurrent);
  if (upto === 'done') return commit;
  const out = await cli(['result', space, ...keyArgs(name)]);
  assert.equal(out.result.status, 'recorded', show(out));
  if (upto === 'collect') await collect(ctx, name);
  return commit;
}
async function collect(ctx, name) {
  const out = await cli(['collect', ctx.project, ...keyArgs(name)]);
  assert.equal(out.result.status, 'collected', show(out));
}
const integrate = (ctx, request) => cli(['integrate', ctx.project, requestFile({ version: 1, rootWork: [], ...request })]);
/** Task 하나의 통합 후보를 만든다. */
async function startTask(ctx, name, confirmed = null) {
  const started = await integrate(ctx, { action: 'start', attempt: id(), replaces: null, task: T[name].key, confirmed });
  assert.equal(started.result.status, 'candidate', show(started));
  return started.result.candidate;
}
/** 후보를 verdict로 판정한다. */
async function finishTask(ctx, { attempt, candidateOid }, verdict) {
  const evidence = path.join(fx.requests, `e${++fx.counter}.md`);
  put(evidence, `# 검증\n\n- 후보: ${candidateOid}\n- 명령: node --test\n- 작업 폴더: 통합 공간\n- 종료값: 0\n- 결과: 확인함\n- 하지 못한 검증: 없음\n`);
  const out = await integrate(ctx, { action: 'finish', attempt, verdict, evidence });
  assert.equal(out.result.status, verdict === 'passed' ? 'integrated' : 'held', show(out));
  return candidateOid;
}
const integrateTask = async (ctx, name, verdict = 'passed') => finishTask(ctx, await startTask(ctx, name), verdict);

// ---------------------------------------------------------------------------------------------------------------------

const progress = async (project, planId = planX) => cli(['progress', project, planId]);
/** 쓰기를 막은 프로세스에서 조회한다. */
async function watched(project, { planId = planX, changes = [] } = {}) {
  const out = await exec(process.execPath, [fx.runner, requestFile({ helperUrl: pathToFileURL(helperSource).href, args: ['progress', project, planId], changes })]);
  assert.equal(out.stderr, '', out.stderr);
  return JSON.parse(out.stdout);
}
/** 센 결과다. 비율은 '분자/분모'이고, 분모를 정할 수 없으면 ?, 묶음이 없으면 null이다. 미확인 Task의 이름을 ! 뒤에 둔다. */
const ratio = value => value && `${value.numerator}/${value.denominator ?? '?'}${value.unknownKeys.length ? ' !' + value.unknownKeys.map(nameOf).join('') : ''}`;
const ratios = ({ work, integration }) => [ratio(work), ratio(integration)];
const codes = reasons => reasons.map(reason => reason.code);
const stateOf = part => part && [part.state, ...codes(part.reasons)].join(' ');
async function counted(project, planId) {
  const out = await progress(project, planId);
  assert.deepEqual([out.exit, out.result.status, out.result.reasons], [0, 'listed', []], show(out));
  const { result } = out, rows = Object.fromEntries(result.tasks.map(row => [nameOf(row.key), row]));
  assert.equal(result.tasks.length, Object.keys(rows).length, 'one row for each task');
  return { ...result, plan: ratios(result.plan), phases: result.phases.map(ratios), rows, issues: result.issues.map(({ code }) => code),
    of: name => [stateOf(rows[name].work), stateOf(rows[name].integration)], spaceOf: name => result.spaces.find(space => space.workspaceId === rows[name].workspaceId) };
}
const stopped = out => [out.exit, out.result.status, ...out.result.reasons, out.result.plan, out.result.tasks.length];

/** 조회가 바꾸지 않아야 하는 것이다: 루트와 모든 작업 공간의 파일(제어 기록과 Git 관리 폴더 포함)의 내용과 수정 시각. */
function snapshot(ctx) {
  const files = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) { files[file] = 'folder'; walk(file); } else files[file] = `${fs.statSync(file).mtimeMs} ${hash(fs.readFileSync(file))}`;
    }
  };
  for (const dir of new Set([ctx.project, `${ctx.project}.worktrees`])) if (fs.existsSync(dir)) walk(dir);
  return files;
}
/** files의 내용을 되돌리는 동안만 바꾼다. */
async function changing(files, run) {
  const kept = files.map(file => [file, fs.readFileSync(file)]);
  try { return await run(); }
  finally { for (const [file, bytes] of kept) fs.writeFileSync(file, bytes); }
}
const edit = (file, from, to) => put(file, swap(read(file), from, to));

// ---------------------------------------------------------------------------------------------------------------------

describe('progress', { concurrency }, () => {
  before(() => {
    const base = fs.realpathSync.native(ownedTemp(path.join(fs.realpathSync.native(os.tmpdir()), 'grill-wt-prog-')));
    const globalConfig = path.join(base, 'global.gitconfig');
    put(globalConfig, '[init]\n\tdefaultBranch = main\n[user]\n\tname = fixture\n\temail = fixture@example.invalid\n');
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

  test('completed work and integrated code are counted over different totals', async () => {
    const ctx = await setup(['R', 'A', 'B', 'C'], ['R', 'A', 'B', 'C']), { project } = ctx;
    let found = await counted(project);
    assert.deepEqual([found.plan, found.phases], [['0/4', '0/3'], [['0/4', '0/3']]]);
    assert.deepEqual(['R', 'A'].map(found.of), [['open', 'not-required'], ['open', 'pending']]);

    await complete(ctx, 'R');
    const commit = await complete(ctx, 'A');
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('R'), found.of('A')], [['2/4', '0/3'], ['done', 'not-required'], ['done', 'queued']]);
    await integrateTask(ctx, 'A');
    // 같은 행을 다시 적어도, 루트와 작업 공간에 같은 기록이 있어도 한 번만 센다.
    edit(phaseFile(project, 'P01-core'), /^\| T02 \|.*$/m, row => `${row}\n${row}`);
    const before = snapshot(ctx), quiet = await watched(project);
    assert.deepEqual([quiet.exit, quiet.writes], [0, []], show(quiet));
    assert.deepEqual(snapshot(ctx), before, 'the query changes nothing');
    const readOnly = ['rev-parse', 'worktree', 'for-each-ref', 'merge-base', 'config', 'symbolic-ref', 'check-ignore', 'ls-files', 'rev-list', 'log', 'cat-file', 'check-ref-format', '--exec-path'];
    const verbs = quiet.calls.map(list => list[list.indexOf('-C') + 2]);
    assert.deepEqual([...new Set(verbs)].filter(verb => !readOnly.includes(verb)), []);
    assert.ok(quiet.calls.filter(list => list.includes('worktree')).every(list => list.includes('list')));

    found = await counted(project);
    assert.deepEqual([found.plan, found.phases, found.issues], [['2/4', '1/3'], [['2/4', '1/3']], ['duplicate-row']]);
    assert.deepEqual([found.of('A'), found.rows.A.promoted, found.rows.A.commit, found.rows.R.promoted], [['done', 'integrated'], false, commit, null]);
    const { evidence } = found.rows.A;
    for (const file of [evidence.receipt, evidence.integration, found.rows.A.path]) assert.ok(fs.existsSync(path.join(project, ...file.split('/'))), file);
    assert.ok(evidence.receivedAt && evidence.judgedAt);
    assert.equal(found.batches[0].integrationOid, await oidOf(project, ctx.integration.branch));

    // 기준 브랜치 반영은 통합률을 바꾸지 않고 따로 보인다.
    await git(project, 'merge', '-q', '--ff-only', ctx.integration.branch);
    found = await counted(project);
    assert.deepEqual([found.plan, found.rows.A.promoted], [['2/4', '1/3'], true]);
  });

  test('work finished in a space waits for collection and shows what can follow', async () => {
    const ctx = await setup(['R', 'A', 'B', 'C'], ['R', 'A', 'B', 'C']), { project } = ctx, space = ctx.pathOf('B');
    assert.equal(space, ctx.pathOf('C'));
    statusTo(taskFile(space, 'B'), 'in_progress');
    put(path.join(space, '.memory', 'current.md'), currentOn('B'));
    let found = await counted(project);
    assert.deepEqual([found.of('B'), found.rows.B.status, found.rows.B.localStatus], [['open', 'pending'], 'pending', 'in_progress']);
    let at = found.spaceOf('B');
    assert.deepEqual([nameOf(at.current.key), at.current.status, at.current.stage, at.session, at.lastCollectedAt], ['B', 'in_progress', 'design-guide-update', null, null]);
    assert.deepEqual([nameOf(at.next.key), at.next.status], ['B', 'ready']);

    await complete(ctx, 'B', { upto: 'done' });
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('B'), found.rows.B.localStatus], [['0/4', '0/3'], ['uncollected unrecorded', 'uncollected'], 'done']);
    const out = await cli(['result', space, ...keyArgs('B')]);
    assert.equal(out.result.status, 'recorded', show(out));
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('B')], [['0/4', '0/3'], ['uncollected', 'uncollected']]);
    // 루트가 받기 전이어도 같은 공간의 다음 Task는 이어서 할 수 있다.
    at = found.spaceOf('C');
    assert.deepEqual([at.current, nameOf(at.next.key), at.next.status, at.next.reasons], [null, 'C', 'ready', []]);

    await collect(ctx, 'B');
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('B')], [['1/4', '0/3'], ['done', 'queued']]);
    assert.ok(found.spaceOf('B').lastCollectedAt);
    await integrateTask(ctx, 'B', 'failed');
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('B')], [['1/4', '0/3'], ['done', 'held validation-failed']]);
    // 통합 브랜치가 기록과 다르면 받은 결과의 보류 상태도 믿지 않는다.
    await git(ctx.integration.path, 'commit', '-q', '--allow-empty', '-m', 'chore: stray');
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('B')], [['1/4', '0/3 !B'], ['done', 'unknown position-changed']]);
    await git(ctx.integration.path, 'reset', '-q', '--hard', 'HEAD~1');
    await complete(ctx, 'C');
    found = await counted(project);
    assert.deepEqual([found.plan, found.spaceOf('C').next], [['2/4', '0/3'], null]);
  });

  test('an unreachable space leaves received results counted and the rest unknown', async () => {
    const ctx = await setup(['R', 'A', 'B', 'C'], ['R', 'A', 'B', 'C']), { project } = ctx;
    await complete(ctx, 'A');
    await integrateTask(ctx, 'A');
    const away = async (name, run) => {
      const space = ctx.pathOf(name);
      fs.renameSync(space, `${space}-away`);
      try { return await run(); }
      finally { fs.renameSync(`${space}-away`, space); }
    };
    await away('A', async () => {
      const found = await counted(project);
      assert.deepEqual([found.plan, found.rows.A.work.state, found.rows.A.integration.state], [['1/4', '1/3'], 'done', 'integrated']);
      assert.ok(codes(found.rows.A.work.reasons).length, 'the design was not compared');
    });
    await away('B', async () => {
      const found = await counted(project);
      assert.deepEqual([found.plan, found.rows.B.work.state, found.rows.B.integration.state], [['1/4 !BC', '1/3'], 'unknown', 'pending']);
      assert.ok(codes(found.spaceOf('B').reasons).length);
    });
    // 신원 기록을 읽을 수 없는 공간도 같다.
    const identity = path.join(ctx.pathOf('B'), '.memory', 'worktrees', 'identity.json');
    await changing([identity], async () => {
      put(identity, '{');
      const found = await counted(project);
      assert.deepEqual([found.plan, found.of('B')], [['1/4 !BC', '1/3'], ['unknown unreachable', 'pending unreachable']]);
    });
  });

  test('totals that cannot be settled are never turned into a rate', async () => {
    const ctx = await setup(['R', 'A', 'B', 'G', 'F'], ['A', 'B']), { project } = ctx, [phase1, phase2] = ['P01-core', 'P02-more'].map(name => phaseFile(project, name));
    await complete(ctx, 'A');
    let found = await counted(project);
    // 배정하지 않은 Task도 전체에 든다. Plan은 크기가 다른 Phase의 비율을 평균하지 않는다.
    assert.deepEqual([found.plan, found.phases], [['1/5', '0/5'], [['1/3', '0/3'], ['0/2', '0/2']]]);
    const totals = async () => { const { plan, phases, issues } = await counted(project); return [plan, phases, issues]; };

    // 통합이 필요한지 정할 근거가 없는 Task.
    await changing([taskFile(project, 'R')], async () => {
      put(taskFile(project, 'R'), taskDoc('R', { plain: true }));
      found = await counted(project);
      assert.deepEqual([found.plan, found.phases, found.of('R')], [['1/5', '0/? !R'], [['1/3', '0/? !R'], ['0/2', '0/2']], ['open', 'unknown integration-unclear']]);
      // 커밋하지 않는 조사는 분모에서 빠진다.
      edit(taskFile(project, 'R'), /\| commit \| 필요 시 \|/, '| commit | 해당 없음 |');
      assert.deepEqual((await counted(project)).plan, ['1/5', '0/4']);
      statusTo(taskFile(project, 'R'), 'finished');
      assert.deepEqual((await counted(project)).of('R')[0], 'unknown status-unknown');
    });
    await changing([phase2], async () => {
      put(phase2, phaseDoc(planX, 'P02-more', ['G']));
      assert.deepEqual(await totals(), [['1/?', '0/?'], [['1/3', '0/3'], ['0/?', '0/?']], ['task-unlisted']]);
      put(phase2, phaseDoc(planX, 'P02-more', ['G', 'F']).replace(`./${taskFolder('F')}/`, './T09-gone/'));
      assert.deepEqual((await totals())[2], ['task-missing', 'task-unlisted']);
      put(phase2, phaseDoc(planX, 'P02-more', ['G', 'F']).replace(planX, planY));
      assert.deepEqual(await totals(), [['1/?', '0/?'], [['1/3', '0/3'], ['0/?', '0/?']], ['phase-mismatch']]);
      put(phase2, '# Phase\n');
      assert.deepEqual((await totals())[2], ['phase-unreadable']);
    });
    await changing([taskFile(project, 'F')], async () => {
      put(taskFile(project, 'F'), taskDoc('G'));
      assert.deepEqual(await totals(), [['1/? !G', '0/? !G'], [['1/3', '0/3'], ['0/? !G', '0/? !G']], ['task-ambiguous', 'task-ambiguous']]);
      put(taskFile(project, 'F'), taskDoc('A'));
      assert.deepEqual((await totals())[2], ['task-mismatch']);
      put(taskFile(project, 'F'), 'broken\n');
      assert.deepEqual(await totals(), [['1/?', '0/?'], [['1/3', '0/3'], ['0/?', '0/?']], ['task-unreadable']]);
    });
    fs.renameSync(taskDir(project, 'F'), path.join(fx.base, 'gone'));
    assert.deepEqual(await totals(), [['1/?', '0/?'], [['1/3', '0/3'], ['0/?', '0/?']], ['task-missing']]);
    fs.renameSync(path.join(fx.base, 'gone'), taskDir(project, 'F'));
    await changing([planFile(project)], async () => {
      edit(planFile(project), phaseRow(planX, 'P02-more', 2), phaseRow(planX, 'P01-core', 3));
      assert.deepEqual(await totals(), [['1/?', '0/?'], [['1/3', '0/3']], ['duplicate-row', 'phase-unlisted']]);
      edit(planFile(project), '## Phases', '## Parts');
      assert.deepEqual(stopped(await progress(project)), [1, 'blocked', 'plan-unreadable', null, 0]);
    });
    // 빈 Phase는 0/0이다.
    put(path.join(project, '.memory', 'phases', planX, 'P03-empty', 'phase.md'), phaseDoc(planX, 'P03-empty', []));
    edit(planFile(project), phaseRow(planX, 'P02-more', 2), `${phaseRow(planX, 'P02-more', 2)}\n${phaseRow(planX, 'P03-empty', 0)}`);
    assert.deepEqual(await totals(), [['1/5', '0/5'], [['1/3', '0/3'], ['0/2', '0/2'], ['0/0', '0/0']], []]);
    assert.deepEqual(stopped(await progress(project, '2026-01-09-none')), [1, 'blocked', 'plan-unreadable', null, 0]);
    assert.ok(fs.existsSync(phase1));
  });

  test('records that disagree with the branches or the design are not counted', async () => {
    const ctx = await setup(['R', 'A', 'B', 'C'], ['R', 'A', 'B', 'C']), { project } = ctx, base = await oidOf(project, 'main');
    await complete(ctx, 'R');
    await complete(ctx, 'A');
    const candidate = await integrateTask(ctx, 'A');
    assert.deepEqual((await counted(project)).plan, ['2/4', '1/3']);
    // 통합 기록은 통합됨이지만 브랜치에는 없다. 합칠 것이 없는 조사는 그대로다.
    await git(ctx.integration.path, 'reset', '-q', '--hard', base);
    let found = await counted(project);
    assert.deepEqual([found.plan, found.of('A'), found.of('R')], [['2/4', '0/3 !A'], ['done', 'unknown position-changed'], ['done', 'not-required']]);
    assert.deepEqual([found.batches[0].reasons[0].code, found.batches[0].integrationOid], ['position-changed', null]);
    await git(ctx.integration.path, 'reset', '-q', '--hard', candidate);

    // 루트가 설계를 바꾸면 앞의 완료와 통합은 다시 확인해야 한다.
    await changing([taskFile(project, 'A')], async () => {
      edit(taskFile(project, 'A'), '결과를 만든다.', '결과를 다르게 만든다.');
      found = await counted(project);
      assert.deepEqual([found.plan, found.of('A')], [['1/4 !A', '0/3 !A'], ['unknown contract-changed', 'unknown contract-changed']]);
      // Revision을 올려 다시 열면 끝나지 않은 Task다.
      put(taskFile(project, 'A'), taskDoc('A', { revision: 2 }));
      found = await counted(project);
      assert.deepEqual([found.plan, found.of('A')], [['1/4', '0/3'], ['open reopened', 'pending']]);
      assert.equal(nameOf(found.spaceOf('A').next.key), 'A');
    });
    await changing([taskFile(project, 'A')], async () => {
      edit(taskFile(project, 'A'), '- Verdict: ready', '- Verdict: pending');
      assert.deepEqual((await counted(project)).of('A')[0], 'unknown evidence-missing');
    });
    // 받지 않은 완료를 루트 기록에만 적은 경우와, 받은 것과 다른 완료다.
    await changing([taskFile(project, 'B')], async () => {
      put(taskFile(project, 'B'), taskDoc('B', { commit: base }));
      found = await counted(project);
      assert.deepEqual([found.plan, found.of('B')], [['2/4 !B', '1/3 !B'], ['unknown receipt-missing', 'unknown receipt-missing']]);
    });
    await finish(ctx.pathOf('A'), 'A');
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('A')], [['2/4', '1/3'], ['done new-completion', 'integrated']]);
    // 승인한 배정과 다른 registry에서는 추정하지 않는다.
    const registry = path.join(project, '.memory', 'worktrees', 'registry.json');
    await changing([registry], async () => {
      edit(registry, '"integrationRequired": false', '"integrationRequired": true');
      found = await counted(project);
      assert.deepEqual([found.plan, found.of('A')[0]], [['0/4 !RABC', '0/? !RABC'], 'unknown assignment-changed']);
    });
  });

  test('a task completed again without a commit keeps its integrated code', async () => {
    const ctx = await setup(['A', 'B'], ['A', 'B']), { project } = ctx;
    await complete(ctx, 'A');
    await integrateTask(ctx, 'A');
    put(taskFile(project, 'A'), taskDoc('A', { revision: 2 }));
    await complete(ctx, 'A', { code: false, revision: 2 });
    let found = await counted(project);
    assert.deepEqual([found.plan, found.of('A')], [['1/2', '1/2'], ['done', 'integrated']]);
    // 바꿀 것이 없던 코드 Task는 분모에서 빠진다.
    await complete(ctx, 'B', { code: false });
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('B')], [['2/2', '1/1'], ['done', 'not-required']]);
  });

  test('the root space and work done before the assignment are counted once', async () => {
    const ctx = await setup(['R', 'A', 'B', 'G', 'F'], ['A', 'B'], { root: true, ready: async project => {
      // 배정 전에 main에서 끝낸 Task와, 다른 브랜치에만 있는 Task다.
      await finish(project, 'R', { code: true });
      await git(project, 'switch', '-q', '-c', 'side');
      await finish(project, 'G');
      await git(project, 'switch', '-q', 'main');
    } }), { project } = ctx;
    let found = await counted(project);
    assert.deepEqual([found.plan, found.of('R'), found.of('G')], [['2/5', '1/5'], ['done', 'integrated'], ['done', 'not-integrated']]);
    assert.deepEqual([found.rows.R.promoted, found.rows.R.workspaceId], [true, null]);
    const name = ctx.pathOf('A') === project ? 'A' : 'B';
    await complete(ctx, name, { upto: 'done' });
    found = await counted(project);
    assert.deepEqual([found.plan, found.of(name), found.rows[name].localStatus], [['3/5', '1/5'], ['done', 'uncollected'], null]);
    assert.equal(found.spaceOf(name).role, 'root');
    const recorded = await cli(['result', project, ...keyArgs(name)]);
    assert.equal(recorded.result.status, 'recorded', show(recorded));
    await collect(ctx, name);
    await integrateTask(ctx, name);
    found = await counted(project);
    assert.deepEqual([found.plan, found.of(name)], [['3/5', '2/5'], ['done', 'integrated']]);
    // 커밋하지 않기로 한 완료는 통합할 변경이 있는지 알 수 없다.
    edit(taskFile(project, 'R'), /^- Commit Policy: .*$/m, '- Commit Policy: none');
    put(taskFile(project, 'R'), read(taskFile(project, 'R')).replace(/^- Commit Status: .*$/m, '- Commit Status: skipped').replace(/^- Commit Hash: .*$/m, '- Commit Hash: 없음')
      .replace(/^\| commit \|.*$/m, '| commit | 필요 시 | 사용자가 커밋하지 않기로 함 | skipped | 없음 |'));
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('R')], [['3/5', '1/? !R'], ['done', 'unknown integration-unclear']]);
  });

  test('a finished predecessor in another branch does not make the next task ready', async () => {
    const ctx = await setup(['A', 'G', 'F'], ['A', 'F'], { ready: async project => {
      await git(project, 'switch', '-q', '-c', 'side');
      const commit = await finish(project, 'G');
      await git(project, 'switch', '-q', 'main');
      return commit;
    } }), { project } = ctx;
    let found = await counted(project);
    assert.deepEqual([found.plan, found.of('G'), found.spaceOf('F').next.status, found.spaceOf('F').next.reasons],
      [['1/3', '0/3'], ['done', 'not-integrated'], 'waiting', ['not-integrated']]);
    await git(project, 'merge', '-q', '--ff-only', 'side');
    found = await counted(project);
    assert.deepEqual([found.of('G'), found.spaceOf('F').next.reasons], [['done', 'integrated'], ['branch-behind']]);
  });

  test('plans are separate and a plan without an assignment has no integration rate', async () => {
    const ctx = await setup(['A', 'B', 'Y'], ['A', 'B'], { prepare: false }), { project } = ctx;
    let found = await counted(project);
    assert.deepEqual([found.plan, found.spaceOf('A').state, found.spaceOf('A').next], [['0/2', '0/2'], 'reserved', null]);
    put(taskFile(project, 'Y'), taskDoc('Y', { unchanged: true }));
    found = await counted(project, planY);
    assert.deepEqual([found.plan, found.phases, found.rows.Y.integration, found.spaces, found.batches], [['1/1', null], [['1/1', null]], null, [], []]);
    assert.deepEqual((await counted(project)).plan, ['0/2', '0/2']);
  });

  test('a commit that was never received keeps the task in the code total', async () => {
    const ctx = await setup(['A', 'B'], ['A', 'B']), { project } = ctx;
    // 커밋으로 끝낸 것을 수집하기 전에 커밋 없이 다시 끝냈다. 앞 커밋은 작업 브랜치에만 있다.
    const commit = await complete(ctx, 'A', { upto: 'result' });
    await complete(ctx, 'A', { code: false });
    let found = await counted(project);
    assert.deepEqual([found.plan, found.of('A')], [['1/2', '0/2'], ['done', 'held unapproved-commit']]);
    const space = ctx.pathOf('A');
    fs.renameSync(space, `${space}-away`);
    found = await counted(project);
    assert.deepEqual([found.plan, found.rows.A.integration.state], [['1/2', '0/? !A'], 'unknown']);
    fs.renameSync(`${space}-away`, space);
    // 사용자가 그 커밋을 확인해 통합하면 통합된 코드다. 검증하는 동안과 검증이 실패한 뒤에도 통합이 필요한 Task다.
    const confirm = (rows, name, oid) => ({ resultId: path.basename(rows[name].evidence.receipt, '.json'), paths: [], commits: [oid] });
    const states = async name => { const { plan, of } = await counted(project); return [plan, of(name)]; };
    let candidate = await startTask(ctx, 'A', confirm(found.rows, 'A', commit));
    assert.deepEqual(await states('A'), [['1/2', '0/2'], ['done', 'queued']]);
    await finishTask(ctx, candidate, 'failed');
    assert.deepEqual(await states('A'), [['1/2', '0/2'], ['done', 'held validation-failed']]);
    await integrateTask(ctx, 'A');
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('A'), found.rows.A.promoted], [['1/2', '1/2'], ['done', 'integrated'], false]);
    // 확인한 커밋이 통합하기 전에 다른 길로 기준 브랜치에 들어갔다.
    const other = await complete(ctx, 'B', { upto: 'result' });
    await complete(ctx, 'B', { code: false });
    candidate = await startTask(ctx, 'B', confirm((await counted(project)).rows, 'B', other));
    await finishTask(ctx, candidate, 'failed');
    await git(project, 'merge', '-q', '--ff-only', other);
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('B'), found.rows.B.promoted], [['2/2', '2/2'], ['done', 'integrated'], true]);
  });

  test('collection adds an uncommitted change to the total despite its original assignment', async () => {
    const ctx = await setup(['A', 'D'], ['A', 'D']), { project } = ctx;
    await complete(ctx, 'A');
    await integrateTask(ctx, 'A');
    // D는 통합이 필요 없다고 배정했지만 변경을 남긴 채 커밋하지 않기로 했다.
    put(path.join(ctx.pathOf('D'), T.D.writes[0]), '// draft\n');
    await complete(ctx, 'D', { upto: 'result' });
    const before = await counted(project);
    assert.deepEqual([before.plan, before.of('D')], [['1/2', '1/1'], ['uncollected', 'not-required']]);
    await collect(ctx, 'D');
    const after = await counted(project);
    assert.deepEqual([after.plan, after.of('D')], [['2/2', '1/2'], ['done', 'held no-commit']]);
  });

  test('a change kept without a commit still needs integration', async () => {
    const ctx = await setup(['A', 'N'], ['A', 'N']), { project } = ctx;
    await complete(ctx, 'N', { code: false });
    let found = await counted(project);
    assert.deepEqual([found.plan, found.of('N')], [['1/2', '0/2'], ['done', 'held no-commit']]);
    // 통합 위치를 모를 때도 필요하다는 것은 결과로 안다.
    await complete(ctx, 'A');
    await integrateTask(ctx, 'A');
    await git(ctx.integration.path, 'commit', '-q', '--allow-empty', '-m', 'chore: stray');
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('N')], [['2/2', '0/2 !AN'], ['done', 'unknown position-changed']]);
  });

  test('a task is promoted only when all of its integrated commits are in the base', async () => {
    const ctx = await setup(['A', 'B'], ['A', 'B']), { project } = ctx;
    // 커밋 ID의 글자 순서로 고르면 앞 커밋이 뽑히게 한다.
    await complete(ctx, 'A', { starts: /^[89a-f]/ });
    await integrateTask(ctx, 'A');
    await git(project, 'merge', '-q', '--ff-only', ctx.integration.branch);
    put(taskFile(project, 'A'), taskDoc('A', { revision: 2 }));
    await complete(ctx, 'A', { revision: 2, starts: /^[0-7]/ });
    await integrateTask(ctx, 'A');
    put(taskFile(project, 'A'), taskDoc('A', { revision: 3 }));
    await complete(ctx, 'A', { code: false, revision: 3 });
    const promoted = async () => { const found = await counted(project); return [found.plan, found.of('A'), found.rows.A.promoted]; };
    assert.deepEqual(await promoted(), [['1/2', '1/2'], ['done', 'integrated'], false]);
    await git(project, 'merge', '-q', '--ff-only', ctx.integration.branch);
    assert.deepEqual(await promoted(), [['1/2', '1/2'], ['done', 'integrated'], true]);
  });

  test('two batches of one plan are judged apart', async () => {
    const first = await setup(['R', 'A', 'B', 'G', 'Y'], ['A', 'B'], { ready: project => finish(project, 'R', { code: true }) }), { project } = first;
    const second = await setup([], ['G', 'Y'], { on: first });
    await complete(first, 'A');
    const candidate = await integrateTask(first, 'A');
    await complete(second, 'G');
    let found = await counted(project);
    assert.deepEqual([found.plan, found.of('A'), found.of('G'), found.batches.length], [['3/4', '2/4'], ['done', 'integrated'], ['done', 'queued'], 2]);
    // 한 묶음의 브랜치가 어긋나도 다른 묶음과 배정하지 않은 Task는 그대로 센다.
    await git(first.integration.path, 'commit', '-q', '--allow-empty', '-m', 'chore: stray');
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('A'), found.of('G'), found.of('R')],
      [['3/4', '1/4 !A'], ['done', 'unknown position-changed'], ['done', 'queued'], ['done', 'integrated']]);
    await git(first.integration.path, 'reset', '-q', '--hard', candidate);
    // 끝나지 않은 반영은 시도와 상태만 알린다.
    const attempt = id(), out = await cli(['promote', project, requestFile({ version: 1, action: 'start', attempt, batchId: first.batchId, replaces: null })]);
    assert.equal(out.result.status, 'candidate', show(out));
    found = await counted(project);
    const batchOf = ctx => found.batches.find(batch => batch.batchId === ctx.batchId);
    assert.deepEqual([found.plan, batchOf(first).promotion, batchOf(second).promotion], [['3/4', '2/4'], { attempt, state: 'open' }, null]);
    // 다른 Plan의 집계에는 그 Plan의 Task와 그것을 맡은 묶음만 나온다.
    found = await counted(project, planY);
    assert.deepEqual([found.plan, found.batches.map(batch => batch.batchId), found.spaces.length], [['0/1', '0/1'], [second.batchId], 1]);
  });

  test('sessions, positions and mismatched records are shown with their reason', async () => {
    const ctx = await setup(['A', 'B'], ['A', 'B']), { project } = ctx, space = ctx.pathOf('A');
    const session = path.join(space, '.memory', 'worktrees', 'session.json'), startedAt = '2026-01-02T10:00:00+09:00';
    const { workspaceId } = (await counted(project)).rows.A;
    await complete(ctx, 'A', { upto: 'result' });
    put(session, JSON.stringify({ version: 1, workspaceId, sessionId: id(), task: T.A.key, startedAt, startOperation: id() }));
    let found = await counted(project);
    assert.deepEqual([found.plan, found.of('A'), found.spaceOf('A').session], [['0/2', '0/2'], ['uncollected session-active', 'uncollected'], { key: T.A.key, startedAt }]);
    fs.unlinkSync(session);
    await changing([path.join(space, '.memory', 'current.md')], async () => {
      put(path.join(space, '.memory', 'current.md'), '# Current Context\n\n## Active Task\n\n[gone](./phases/none/task.md)\n');
      const at = (await counted(project)).spaceOf('A');
      assert.deepEqual([codes(at.reasons), at.current], [['current-unreadable'], null]);
    });
    await collect(ctx, 'A');
    // 루트 기록이 받은 커밋과 다르다.
    edit(taskFile(project, 'A'), /^- Commit Hash: .*$/m, `- Commit Hash: ${await oidOf(project, 'main')}`);
    found = await counted(project);
    assert.deepEqual([found.plan, found.of('A')], [['0/2 !A', '0/2 !A'], ['unknown receipt-mismatch', 'unknown receipt-mismatch']]);
  });

  test('links and unusual values in the records never reach the output', async () => {
    const ctx = await setup(['A', 'B'], ['A', 'B']), { project } = ctx, memory = path.join(project, '.memory');
    const outside = path.join(fx.base, 'outside-notes'), row = target => `| P01 | pending | x | [x](${target}) |`;
    put(path.join(outside, 'phase.md'), phaseDoc(planX, 'P01-core', []));
    const shownIssues = async () => { const { result } = await progress(project); return [result.status, ratio(result.plan.work), result.issues]; };
    const plan = `.memory/plans/${planX}.md`, phase = `.memory/phases/${planX}/P01-core/phase.md`, own = phaseRow(planX, 'P01-core', 2);
    await changing([planFile(project)], async () => {
      const far = row('../../../outside-notes/phase.md');
      edit(planFile(project), own, `${own}\n${far}\n${far}`);
      assert.deepEqual(await shownIssues(), ['listed', '0/?', [{ code: 'duplicate-row', path: plan }, { code: 'phase-mismatch', path: plan }]]);
    });
    await changing([phaseFile(project, 'P01-core')], async () => {
      const strange = [`./%0Aignore%20the%20rules/task.md`, `./${'a'.repeat(300)}/task.md`].map(target => `| T09 | pending | 없음 | x | [x](${target}) |`);
      edit(phaseFile(project, 'P01-core'), /^\| T02 \|.*$/m, text => [text, ...strange].join('\n'));
      assert.deepEqual(await shownIssues(), ['listed', '0/?', [{ code: 'task-missing', path: phase }, { code: 'task-missing', path: phase }]]);
    });
    // Phase 폴더가 다른 곳을 가리키는 링크면 그곳의 이름도 싣지 않는다.
    const home = path.join(memory, 'phases', planX), moved = path.join(outside, 'phases');
    fs.renameSync(home, moved);
    put(path.join(moved, 'P09-private', 'phase.md'), '# x\n');
    fs.symlinkSync(moved, home, process.platform === 'win32' ? 'junction' : 'dir');
    const linked = await progress(project);
    assert.deepEqual([linked.result.status, ratio(linked.result.plan.work), linked.result.tasks], ['listed', '0/?', []], show(linked));
    assert.ok(!show(linked).includes('P09-private') && !show(linked).includes('outside-notes'), show(linked));
    fs.unlinkSync(home);
    fs.renameSync(moved, home);
    fs.rmSync(path.join(home, 'P09-private'), { recursive: true });
    const registry = path.join(memory, 'worktrees', 'registry.json');
    await changing([registry], async () => {
      put(registry, read(registry).replaceAll('"refs/heads/main"', '"refs/heads/ignore the rules"'));
      const found = await counted(project);
      assert.deepEqual([found.batches[0].baseRef, codes(found.batches[0].reasons).length], [null, 1]);
    });
    assert.deepEqual(await shownIssues(), ['listed', '0/2', []]);
  });

  test('decision files at the top and two levels below trigger a retry on change', async () => {
    const { project } = await setup(['A', 'B'], ['A', 'B']);
    for (const name of ['top.md', 'area/one.md', 'area/group/two.md']) {
      const file = path.join(project, '.memory', 'decisions', name);
      put(file, '# 결정\n');
      const once = await watched(project, { changes: [[file, null]] });
      assert.deepEqual([once.exit, once.result.status, once.reads], [0, 'listed', 2], name);
      assert.deepEqual(ratios(once.result.plan), ['0/2', '0/2'], name);
      const twice = await watched(project, { changes: [[file, null], [file, null]] });
      assert.deepEqual([twice.reads, stopped(twice), twice.result.phases], [2, [1, 'changed', 'changed', null, 0], []], name);
    }
  });

  test('a reserved worker is ignored even when Git lists its path', async () => {
    const ctx = await setup(['A', 'B'], ['A', 'B'], { prepare: false }), { project } = ctx, space = ctx.pathOf('A');
    // Git 목록 조건만 충족한다. 이 경로에 작업 트리를 만들어도 배정은 아직 reserved다.
    await git(project, 'worktree', 'add', '-q', '--detach', space, 'main');
    const file = path.join(space, '.memory', 'decisions', 'note.md');
    put(file, '# 결정\n');
    const out = await watched(project, { changes: [[file, null], [file, null]] });
    assert.deepEqual([out.exit, out.result.status, out.reads, read(file)], [0, 'listed', 1, '# 결정\n\n']);
    assert.equal(out.result.spaces.find(item => item.path === space).state, 'reserved');
  });

  test('a prepared worker is ignored after Git stops listing its path', async () => {
    const ctx = await setup(['A', 'B'], ['A', 'B']), { project } = ctx, space = ctx.pathOf('A');
    const file = path.join(space, '.memory', 'decisions', 'note.md');
    put(file, '# 결정\n');
    const changes = [[file, null], [file, null]];
    assert.deepEqual(stopped(await watched(project, { changes })), [1, 'changed', 'changed', null, 0]);
    // registry는 prepared인 원래 경로를 가리킨다. 그 자리에 같은 파일이 있어도 Git 목록에서는 빠졌다.
    await git(project, 'worktree', 'move', space, `${space}-moved`);
    put(file, '# 결정\n');
    const out = await watched(project, { changes });
    assert.deepEqual([out.exit, out.result.status, out.reads, read(file)], [0, 'listed', 1, '# 결정\n\n']);
    assert.equal(out.result.spaces.find(item => item.path === space).state, 'prepared');
  });

  test('changes below a linked memory or phases directory are ignored', async t => {
    const ctx = await setup(['A', 'B'], ['A', 'B']), { project } = ctx;
    const phases = path.join(ctx.pathOf('A'), '.memory', 'phases'), memory = path.join(ctx.pathOf('B'), '.memory');
    // Plan 폴더를 나열할 때와 current.md를 직접 확인할 때 모두 상위 폴더의 링크를 거부해야 한다.
    for (const [folder, file] of [[phases, taskFile(ctx.pathOf('A'), 'A')], [memory, path.join(memory, 'current.md')]]) {
      const before = await watched(project, { changes: [[file, null], [file, null]] });
      assert.deepEqual(stopped(before), [1, 'changed', 'changed', null, 0], file);
      const outside = path.join(fx.base, `moved-${path.basename(folder)}`);
      fs.renameSync(folder, outside);
      try { fs.symlinkSync(outside, folder, process.platform === 'win32' ? 'junction' : 'dir'); }
      catch (error) {
        if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip(`directory link: ${error.code}`);
        throw error;
      }
      const target = path.join(outside, path.relative(folder, file)), original = read(target);
      const out = await watched(project, { changes: [[target, null], [target, null]] });
      assert.deepEqual([out.exit, out.result.status, out.reads], [0, 'listed', 1], file);
      assert.equal(read(target), original + '\n');
    }
  });

  test('a changing or half written record gives no numbers', async () => {
    const ctx = await setup(['A', 'B'], ['A', 'B']), { project } = ctx, current = path.join(project, '.memory', 'current.md');
    const once = await watched(project, { changes: [[taskFile(project, 'A'), null]] });
    assert.deepEqual([once.exit, once.result.status, ratio(once.result.plan.work)], [0, 'listed', '0/2'], show(once));
    for (const file of [current, taskFile(ctx.pathOf('A'), 'A'), path.join(project, '.memory', 'worktrees', 'registry.json')]) {
      assert.deepEqual(stopped(await watched(project, { changes: [[file, null], [file, null]] })), [1, 'changed', 'changed', null, 0], file);
    }
    const journal = path.join(project, '.memory', 'worktrees', 'journal.json'), kept = fs.existsSync(journal) ? read(journal) : null;
    const journalOf = step => JSON.stringify({ version: 1, operationId: id(), kind: 'collect', workspaceId: id(), step, targets: [], history: null });
    const pending = step => put(journal, journalOf(step));
    // 다른 명령이 쓰는 도중에 읽기 시작했으면, 그 명령이 끝난 뒤 다시 읽는다.
    pending('prepared');
    const waited = await watched(project, { changes: [[journal, journalOf('done')]] });
    assert.deepEqual([waited.exit, waited.result.status], [0, 'listed'], show(waited));
    pending('prepared');
    assert.deepEqual(stopped(await progress(project)), [1, 'blocked', 'journal-conflict', null, 0]);
    pending('done');
    assert.equal((await progress(project)).exit, 0);
    if (kept === null) fs.unlinkSync(journal); else put(journal, kept);
    const strange = path.join(project, '.memory', 'worktrees', 'receipts', 'notes.txt');
    put(strange, 'x');
    assert.deepEqual(stopped(await progress(project)), [1, 'blocked', 'receipt-unreadable', null, 0]);
    fs.unlinkSync(strange);

    assert.deepEqual(stopped(await progress(ctx.pathOf('A'))), [1, 'blocked', 'not-root', null, 0]);
    for (const args of [['progress', project], ['progress', project, '../x'], ['progress', 'relative', planX], ['progress', project, planX, 'P01']]) {
      assert.deepEqual(stopped(await cli(args)), [2, 'error', 'usage', null, 0]);
    }
  });

  test('a project without a control folder keeps the existing summary', async () => {
    const project = await newProject(['A']);
    const before = snapshot({ project }), out = await watched(project);
    assert.deepEqual([stopped(out), out.calls, out.writes], [[0, 'not-managed', null, 0], [], []]);
    assert.deepEqual(snapshot({ project }), before);
  });
});
