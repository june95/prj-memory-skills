import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';
import { consoleEnv } from './helpers/worktree-lifecycle.mjs';

// 검증된 커밋의 통합(worktrees.md의 Integration) 회귀. 모든 자료는 OS 임시 폴더의 격리 저장소에서만 만든다.
// 시나리오마다 저장소가 따로라 동시에 실행한다. 그래서 git과 도우미는 모두 기다리지 않는 호출로 부른다.
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const references = path.join(repository, '.agents/skills/memory-execute/references');
const helperSource = path.join(references, 'worktrees.mjs');
const helperUrl = pathToFileURL(helperSource).href;
const concurrency = Math.max(2, Math.min(4, Math.floor(os.availableParallelism() / 4)));

const id = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = file => fs.readFileSync(file, 'utf8');
const integrationIdOf = batchId => hash(Buffer.from(`${batchId}\0integration`, 'utf8')).slice(0, 32);

const planX = '2026-01-01-demo';
const phaseId = 'P01-core';
const key = taskId => ({ planId: planX, phaseId, taskId });
// C와 Y는 B의, X는 C의, Q는 F의, J는 G의 뒤 Task라 같은 공간에 배정된다. G의 선행 Z는 배정 밖이다. E는 배정하지 않는 루트의 독립 Task다.
// M은 old 폴더의 파일을 두 폴더로 나눠 옮기고, K는 그 폴더에 새 파일을 더한다. 파일 단위로는 겹치지 않는다. W는 폴더로 배정한다.
const T = {
  A: { key: key('P01-T01'), slug: 'alpha', writes: ['src/a.js'] },
  B: { key: key('P01-T02'), slug: 'beta', writes: ['src/b.js'] },
  C: { key: key('P01-T03'), slug: 'gamma', writes: ['src/c.js'], after: 'B', contracts: ['api:gamma'] },
  D: { key: key('P01-T04'), slug: 'delta', writes: ['src/d.js'], contracts: ['api:shared'] },
  E: { key: key('P01-T05'), slug: 'epsilon', writes: ['src/e.js'] },
  F: { key: key('P01-T06'), slug: 'zeta', writes: ['src/f.js'] },
  G: { key: key('P01-T07'), slug: 'eta', writes: ['src/g.js'], after: 'Z' },
  N: { key: key('P01-T08'), slug: 'nu', writes: ['src/n.js'], policy: 'none' },
  Q: { key: key('P01-T09'), slug: 'theta', writes: ['src/q.js'], after: 'F' },
  Z: { key: key('P01-T10'), slug: 'omega', writes: ['src/z.js'] },
  X: { key: key('P01-T11'), slug: 'xi', writes: ['src/x.js'], after: 'C' },
  Y: { key: key('P01-T12'), slug: 'psi', writes: ['src/y.js'], after: 'B' },
  M: { key: key('P01-T13'), slug: 'mu', writes: ['p/f1.txt', 'p/f2.txt', 'q/f3.txt', 'q/f4.txt', 'old/f1.txt', 'old/f2.txt', 'old/f3.txt', 'old/f4.txt'] },
  K: { key: key('P01-T14'), slug: 'kappa', writes: ['old/new.txt'] },
  S: { key: key('P01-T15'), slug: 'rho', writes: ['data.slow'] },
  W: { key: key('P01-T16'), slug: 'sigma', writes: ['docs/'] },
  J: { key: key('P01-T17'), slug: 'tau', writes: ['src/j.js'], after: 'G' },
};
const names = Object.keys(T);
const taskFolder = name => `T${T[name].key.taskId.slice(-2)}-${T[name].slug}`;
const folderOf = name => `phases/${planX}/${phaseId}/${taskFolder(name)}`;
const taskDir = (space, name) => path.join(space, '.memory', ...folderOf(name).split('/'));
const taskFile = (space, name) => path.join(taskDir(space, name), 'task.md');
const keyArgs = name => Object.values(T[name].key);
const sameKey = (a, b) => a.planId === b.planId && a.phaseId === b.phaseId && a.taskId === b.taskId;
const declare = name => ({ key: T[name].key, writes: T[name].writes, reads: [], contracts: T[name].contracts ?? [], integrationRequired: true });

/** 바꿀 글이 꼭 있어야 한다. 템플릿이 바뀌면 fixture가 조용히 어긋나지 않게 한다. */
function swap(text, from, to) {
  assert(typeof from === 'string' ? text.includes(from) : text.search(from) >= 0, 'fixture text not found: ' + from);
  return text.replace(from, to);
}

const templateBlock = (() => {
  const templates = read(path.join(references, 'templates.md'));
  const block = templates.match(/^## Task\n[\s\S]*?^```markdown\n([\s\S]*?)^```$/m)?.[1];
  assert(block, 'Task template block');
  return block;
})();
const judgment = '판정: 2026-12-10T10:00:01+09:00 · 규약: references/review.md#review-applicability · sha256: 0123456789ab' +
  ' · 통제·경로: 해당 없음(문서 변경) · 전담: 불필요 · 계획: 같음';
const unchanged = '바꿀 파일이 없어 커밋하지 않았다.';

/**
 * 템플릿 형식의 Task 기록이다. 계약 절은 상태와 관계없이 같다. done이면 모든 단계를 마친 기록이고,
 * commit이 있으면 그 커밋으로 committed, null이면 커밋 없는 완료(skipped)다. 루트의 등록 사본은 status pending으로 만든다. previous는 선행 Task들이다.
 */
function taskDoc(name, { commit = null, status = 'done', reason = unchanged, policy = T[name].policy ?? 'auto', revision = 1,
  previous = T[name].after ? [T[name].after] : [] } = {}) {
  const { key: k } = T[name];
  const done = status === 'done';
  let text = templateBlock;
  text = swap(text, '# Task: T01 {작업명}', `# Task: ${k.taskId} demo`);
  text = swap(text, '- Plan ID: YYYY-MM-DD-feature', `- Plan ID: ${k.planId}`);
  text = swap(text, '- Phase ID: P01-phase', `- Phase ID: ${k.phaseId}`);
  text = swap(text, '- Task ID: P01-T01', `- Task ID: ${k.taskId}`);
  text = swap(text, '- Blueprint Revision: 1', `- Blueprint Revision: ${revision}`);
  text = swap(text, '- Commit Policy: auto', `- Commit Policy: ${policy}`);
  text = swap(text, '## Status: pending', `## Status: ${status}`);
  text = swap(text, /^## Goal\n\n.*$/m, '## Goal\n\n결과를 만든다.');
  text = swap(text, /^## Dependencies\n\n.*$/m,
    `## Dependencies\n\n${previous.map(item => `- [${T[item].key.taskId}](../${taskFolder(item)}/task.md)`).join('\n') || '- []'}`);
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
      : `| commit | 필요 시 | ${reason} | ${state('skipped')} | 없음 |`,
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

/** 결과 기록이 옮기는 보고와 증거다. */
const reportFiles = (commit, name) => ({
  'design-guide-update.md': `# 설계 반영\n\n${name} 결과를 확인했다.\n`,
  'implementation.md': '# 구현\n\n실행 결과를 확인했다. [요약](./evidence/summary.json)\n',
  'test.md': '# 테스트\n\n실행 결과를 확인했다.\n',
  'review.md': '# 리뷰\n\n## Review Inputs\n\n1단계 요청: 2026-12-10T10:00:05+09:00 · 보류: 없음\n최초 대상: Revision 1\n',
  ...(commit ? { 'commit.md': '# 커밋\n\n## Working File Cleanup\n\n- 지운 것: work/commit-intent.json\n' } : {}),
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

// step에 처음 닿을 때 git이나 put이 있으면 그 일을 한 번 하고 이어 가고, 없으면 강제 종료한다. 끝까지 갔으면 결과를 찍는다(left는 닿지 못한 단계).
// trace면 도우미가 실행한 Git마다 파일, `-C <폴더>` 뒤의 인자, 시간 제한을 calls에 둔다. 그때 answer([인자, 종료값, 출력])가 있으면 그 인자가 있는
// Git은 실행하지 않고 그 종료값과 출력으로 답한다.
// driver면 자동 병합이 병합 드라이버를 부르기 전에 시간 제한에 걸렸을 때 다시 실행한다. 바쁜 컴퓨터에서는 거기까지도 제한보다 오래 걸릴 수 있다.
// Git은 드라이버에 넘길 임시 파일 셋을 먼저 만든다.
const runnerSource = [
  "import fs from 'node:fs';",
  "import childProcess from 'node:child_process';",
  "import { syncBuiltinESMExports } from 'node:module';",
  'const [helperUrl, configFile] = process.argv.slice(2);',
  "const { args, step, git, put, mergeLimit, driver, trace, answer } = JSON.parse(fs.readFileSync(configFile, 'utf8'));",
  'const { execFileSync, spawnSync } = childProcess;',
  'const calls = trace ? [] : undefined;',
  "const leftIn = cwd => fs.readdirSync(cwd).filter(name => name.startsWith('.merge_file_'));",
  'if (trace || driver) {',
  '  childProcess.spawnSync = (file, list, options) => {',
  "    if (list.includes('-C')) calls?.push({ file, args: list.slice(list.indexOf('-C') + 2), timeout: options.timeout ?? null });",
  "    if (answer && list.includes(answer[0])) return { status: answer[1], stdout: Buffer.from(answer[2]), stderr: Buffer.alloc(0) };",
  "    const before = driver && list.includes('merge-tree') ? leftIn(options.cwd) : null;",
  '    for (let more = 9; ; more--) {',
  '      const result = spawnSync(file, list, options);',
  "      if (before === null || result.error?.code !== 'ETIMEDOUT' || !more) return result;",
  '      const files = leftIn(options.cwd).filter(name => !before.includes(name));',
  '      if (files.length === 3) return result;',
  "      for (const name of files) fs.rmSync(options.cwd + '/' + name);",
  '    }',
  '  };',
  '  syncBuiltinESMExports();',
  '}',
  'const { integrate } = await import(helperUrl);',
  'let left = step ?? null;',
  'const onStep = name => {',
  '  if (name !== left) return;',
  "  if (!git && !put) process.kill(process.pid, 'SIGKILL');",
  '  left = null;',
  "  if (git) execFileSync('git', git, { stdio: 'ignore', windowsHide: true });",
  "  if (put) fs.writeFileSync(put, '');",
  '};',
  'const out = integrate(args, { onStep, mergeLimit });',
  'process.stdout.write(JSON.stringify({ ...out, left, calls }));',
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
/** 통합 브랜치가 가리키는 커밋이다. 브랜치가 없으면 빈 글이다. */
const tipOf = async ctx => (await git(ctx.project, 'for-each-ref', '--format=%(objectname)', `refs/heads/${ctx.integration.branch}`)).trim();

/** 도우미를 실행 파일로 부른다. 출력은 JSON 한 줄이어야 한다. */
async function cli(args, options) {
  const out = await exec(process.execPath, [helperSource, ...args], options);
  const lines = out.stdout.split('\n');
  assert.equal(lines.length, 2, `one JSON line: ${out.stdout}${out.stderr}`);
  return { exit: out.code, result: JSON.parse(lines[0]) };
}

function requestFile(value) {
  const file = path.join(fx.requests, `r${++fx.counter}.json`);
  put(file, JSON.stringify(value));
  return file;
}

/** 제어 폴더가 없는 새 저장소다. 루트 기록은 등록 때의 pending 사본, Phase·Plan 표와 등록 history를 둔다. */
async function newProject() {
  const dir = path.join(fx.base, `repo${++fx.counter}`);
  fs.mkdirSync(dir);
  await git(dir, 'init', '-q');
  put(path.join(dir, '.gitignore'), '/.memory/\n/build/\n');
  put(path.join(dir, 'README.md'), 'fixture\n');
  await git(dir, 'add', '.gitignore', 'README.md');
  await git(dir, 'commit', '-q', '-m', 'init');
  const memory = path.join(dir, '.memory');
  put(path.join(memory, 'current.md'), idleCurrent);
  put(path.join(memory, 'plans', `${planX}.md`), planDoc());
  put(path.join(memory, 'phases', planX, phaseId, 'phase.md'), phaseDoc());
  for (const name of names) put(taskFile(dir, name), taskDoc(name, { status: 'pending' }));
  put(path.join(memory, 'history', '2026-01-01.md'),
    '# 2026-01-01\n\n' + names.map((name, index) => historyRecord(index + 1, 'registered', name)).join('\n'));
  return dir;
}

const registryOf = project => JSON.parse(read(path.join(project, '.memory', 'worktrees', 'registry.json')));

/** 묶음 하나를 제안 → 승인한 배정 → 준비까지 한다. root면 첫 공간을 루트가 맡는다. placement를 주면 명시 분리 요청이다. */
async function reserve({ project, rootId, root = false, tasks, placement }) {
  const batchId = id();
  const proposal = { batchId, base: 'main', generated: [], tasks: tasks.map(declare), ...placement && { placement } };
  const out = await cli(['propose', project, requestFile({ version: 1, ...proposal })]);
  assert.equal(out.result.status, 'proposed', show(out));
  const spaces = out.result.streams.filter(stream => stream.state === 'candidate').map(stream => ({
    role: 'worker', path: stream.space.path, branch: stream.space.branch,
    tasks: stream.tasks.map(task => ({ key: task.key, revision: task.revision, contractHash: task.contractHash })),
    disposable: false, autoRemove: false, cleanupApproval: null,
  }));
  if (root) spaces[0] = { ...spaces[0], role: 'root', path: project, branch: `prj/root/${batchId}` };
  spaces.push({ role: 'integration', path: path.join(path.dirname(project), `${path.basename(project)}.worktrees`, batchId, integrationIdOf(batchId)),
    branch: `prj/integration/${batchId}`, tasks: [], disposable: false, autoRemove: false, cleanupApproval: null });
  const request = { version: 1, operationId: id(), rootId, proposal, baseOid: out.result.base.oid, proposalHash: out.result.proposalHash, spaces, approval: null };
  const checked = await cli(['assign', project, requestFile(request)]);
  assert.equal(checked.result.status, 'ready', show(checked));
  const { fingerprint } = checked.result;
  const reserved = await cli(['assign', project, requestFile({ ...request,
    approval: { evidence: '사용자: 전체 표와 지문을 보고 승인함', fingerprint, checkedAt: '2026-12-18T09:00:00+09:00' } })]);
  assert.equal(reserved.result.status, 'reserved', show(reserved));
  const prepared = await cli(['provision', project, requestFile({ version: 1, operationId: id(), batchId, fingerprint })]);
  assert.equal(prepared.result.status, 'prepared', show(prepared));
  const stored = registryOf(project).batches.find(batch => batch.batchId === batchId);
  const spaceOf = name => stored.spaces.find(space => space.tasks.some(task => sameKey(task.key, T[name].key)));
  return { project, rootId, batchId, baseOid: out.result.base.oid, spaceOf, pathOf: name => spaceOf(name).path,
    integration: stored.spaces.find(space => space.role === 'integration'), done: new Map(), revisions: new Map(), previous: {} };
}

async function setup({ root, tasks, prepare, placement }) {
  const project = await newProject();
  await prepare?.(project);
  return reserve({ project, rootId: id(), root, tasks, placement });
}

/** 배정한 뒤 name의 선행을 바꾼다. 다른 공간의 Task가 선행이면 그 공간에도 선행의 등록 사본을 두어 계약을 읽을 수 있게 한다. */
function follow(ctx, name, ...previous) {
  ctx.previous[name] = previous;
  put(taskFile(ctx.project, name), taskDoc(name, { status: 'pending', previous }));
  for (const item of previous) {
    const file = taskFile(ctx.pathOf(name), item);
    if (!fs.existsSync(file)) put(file, taskDoc(item, { status: 'pending' }));
  }
}

const trailersOf = name => `Plan: ${planX}\nPhase: ${phaseId}\nTask: ${T[name].key.taskId}`;

/** Task 커밋이다. 자기 파일은 커밋마다 길어진다. extra는 같은 커밋에 더 넣을 파일이고, body는 커밋 메시지의 본문이다. */
async function commitTask(space, name, extra = {}, body) {
  const [first] = T[name].writes;
  const own = first.endsWith('/') ? `${first}note.md` : first, target = path.join(space, ...own.split('/'));
  put(target, `${fs.existsSync(target) ? read(target) : ''}// ${name} ${id()}\n`);
  for (const [file, text] of Object.entries(extra)) put(path.join(space, ...file.split('/')), text);
  await git(space, 'add', '--', own, ...Object.keys(extra));
  await git(space, 'commit', '-q', '-m', `feat: ${name}`, ...body ? ['-m', body] : [], '-m', trailersOf(name));
  return oidOf(space, 'HEAD');
}

/** 브랜치에 빈 커밋을 count개 더하고 그 ID들을 글자 순으로 돌려준다. message는 커밋 메시지다. */
async function manyCommits(space, count, message) {
  const branch = await branchOf(space), before = await oidOf(space, 'HEAD'), size = Buffer.byteLength(message);
  const lines = Array.from({ length: count }, (_, n) => [`commit refs/heads/${branch}`, `committer many <many@example.invalid> ${1767350000 + n} +0000`,
    `data ${size}`, message, ...n ? [] : [`from ${before}`], ''].join('\n'));
  const out = await exec('git', ['fast-import', '--quiet'], { cwd: space, input: lines.join('') });
  assert.equal(out.code, 0, out.stderr);
  return (await git(space, 'rev-list', `${before}..HEAD`)).trim().split('\n').sort();
}

/** 다른 사람의 커밋이다. Task trailer가 없다. */
async function commitOther(space, file, text, message = 'chore: other') {
  put(path.join(space, ...file.split('/')), text);
  await git(space, 'add', '--', file);
  await git(space, 'commit', '-q', '-m', message);
  return oidOf(space, 'HEAD');
}

const collectOne = async (ctx, name) => {
  const out = await cli(['collect', ctx.project, ...keyArgs(name)]);
  assert.equal(out.result.status, 'collected', show(out));
};

/**
 * 공간에서 완료 처리(done 기록과 보고, history, current)를 마치고 결과를 기록한 뒤 루트가 수집한다. commit이 null이면 커밋 없는 완료다.
 * history에는 공간마다 Task의 완료 기록을 하나씩 두고, 다시 완료해도 그 기록을 그대로 쓴다.
 * 커밋 없이 다시 완료하는 Task는 새 Revision으로 다시 연 것이다(같은 Revision의 커밋 없는 결과는 하나뿐이다). 루트의 사본도 같게 다시 연다.
 * 다시 완료한 결과를 같은 초에 받아도 뒤에 받은 것이 더 늦으므로(수신 기록) 기다리지 않는다.
 */
async function record(ctx, name, commit, { reason, policy, collected = true } = {}) {
  const space = ctx.pathOf(name);
  const before = ctx.revisions.get(name) ?? 0;
  const revision = commit && before ? before : before + 1;
  ctx.revisions.set(name, revision);
  const { [name]: previous } = ctx.previous;
  if (before && revision > before) put(taskFile(ctx.project, name), taskDoc(name, { status: 'pending', policy, revision, previous }));
  put(taskFile(space, name), taskDoc(name, { commit, reason, policy, revision, previous }));
  for (const [file, content] of Object.entries(reportFiles(commit, name))) put(path.join(taskDir(space, name), ...file.split('/')), content);
  const done = ctx.done.get(space) ?? [];
  if (!done.includes(name)) done.push(name);
  ctx.done.set(space, done);
  const registered = space === ctx.project ? names.length : 0;
  put(path.join(space, '.memory', 'history', '2026-01-02.md'),
    '# 2026-01-02\n\n' + done.map((item, index) => historyRecord(registered + index + 1, 'done', item)).join('\n'));
  put(path.join(space, '.memory', 'current.md'), idleCurrent);
  const out = await cli(['result', space, ...keyArgs(name)]);
  assert.equal(out.result.status, 'recorded', show(out));
  if (collected) await collectOne(ctx, name);
}

/** Task를 커밋하고 완료해 수집까지 마친다. 커밋 ID를 돌려준다. */
async function complete(ctx, name, { extra, body, collected } = {}) {
  const commit = await commitTask(ctx.pathOf(name), name, extra, body);
  await record(ctx, name, commit, { collected });
  return commit;
}

/** 계약의 목표를 바꾼 글이다. */
const redesign = text => swap(text, '결과를 만든다.', '다른 결과를 만든다.');

// ---------------------------------------------------------------------------------------------------------------------

const show = out => JSON.stringify(out.result);
const startRequest = ({ attempt = id(), task = null, confirmed = null, replaces = null, rootWork = [] } = {}) =>
  ({ version: 1, action: 'start', attempt, rootWork, replaces, task: task && T[task].key, confirmed });

/** 검증 근거 글이다. 후보 커밋의 전체 ID를 넣는다. */
function evidenceFile(candidate, text = '') {
  const file = path.join(fx.requests, `e${++fx.counter}.md`);
  put(file, `# 통합 검증\n\n- 후보: ${candidate.candidateOid}\n- 명령: node --test\n- 작업 폴더: 통합 공간\n- 종료값: 0\n- 결과: 확인함\n- 하지 못한 검증: 없음\n${text}`);
  return file;
}
const finishRequest = (candidate, verdict = 'passed', { rootWork = [], evidence = evidenceFile(candidate) } = {}) =>
  ({ version: 1, action: 'finish', attempt: candidate.attempt, rootWork, verdict, evidence });

/** request는 요청 값이거나, 다시 보낼 요청 파일의 경로다. */
const integrate = (from, request, options) =>
  cli(['integrate', from, typeof request === 'string' ? request : requestFile(request)], options);
const start = (ctx, { from = ctx.project, ...fields } = {}) => integrate(from, startRequest(fields));

const codes = reasons => reasons.map(reason => reason.code);
const taskIds = keys => keys.map(item => item.taskId);
const lower = texts => texts.map(text => text.toLowerCase());
const rowOf = (out, name) => {
  const row = out.result.results.find(item => sameKey(item.key, T[name].key));
  assert(row, `no result for ${name}: ${show(out)}`);
  return row;
};
/** [state, 사유 코드…]다. */
const stateOf = (out, name) => { const row = rowOf(out, name); return [row.state, ...codes(row.reasons)]; };
const reasonOf = (out, name) => { const row = rowOf(out, name); assert.equal(row.reasons.length, 1, show(out)); return row.reasons[0]; };

/** 요청 전체를 멈춘 결과다. */
function stoppedBy(out, exit, status, code) {
  assert.deepEqual([out.exit, out.result.status, codes(out.result.reasons), out.result.candidate], [exit, status, [code], null], show(out));
}
/** 후보 없이 기다리거나 보류한 결과다. */
function waiting(out) {
  assert.deepEqual([out.exit, out.result.status, out.result.reasons, out.result.candidate], [1, 'waiting', [], null], show(out));
}
/** 그 묶음만 멈춘 결과다. 멈춘 사유를 돌려준다. */
function batchStopped(out, ctx, code) {
  waiting(out);
  const found = out.result.batches.find(item => item.batchId === ctx.batchId);
  const reason = found?.reasons.find(item => item.code === code);
  assert(reason, `${code}: ${show(out)}`);
  return reason;
}
/** name의 후보를 낸 start인지 보고 그 후보를 돌려준다. */
function candidateOf(out, name) {
  assert.deepEqual([out.exit, out.result.status, out.result.reasons], [0, 'candidate', []], show(out));
  assert(sameKey(out.result.candidate.key, T[name].key), show(out));
  return out.result.candidate;
}

const integrationsFolder = ctx => path.join(ctx.project, '.memory', 'worktrees', 'integrations');
const recordOf = (ctx, resultId) => JSON.parse(read(path.join(integrationsFolder(ctx), `${resultId}.json`)));

/** 검증을 통과한 것으로 마치고, 기록·근거·브랜치·통합 공간이 후보와 맞는지 본다. */
async function accept(ctx, candidate, { from = ctx.project, rootWork } = {}) {
  const request = finishRequest(candidate, 'passed', { rootWork });
  const out = await integrate(from, request);
  assert.deepEqual([out.exit, out.result.status, out.result.candidate], [0, 'integrated', null], show(out));
  assert.equal(await tipOf(ctx), candidate.candidateOid);
  assert.equal(await branchOf(candidate.path), ctx.integration.branch, 'the space returns to the branch');
  assert.equal(await git(candidate.path, 'status', '--porcelain'), '');
  const stored = recordOf(ctx, candidate.resultId);
  assert.deepEqual([stored.state, stored.previousOid, stored.targetOid, stored.candidateOid, stored.reasons, stored.affectedKeys, stored.attempt.id,
    stored.attempt.verdict], ['integrated', candidate.previousOid, candidate.targetOid, candidate.candidateOid, [], [], candidate.attempt, 'passed']);
  assertEvidence(ctx, stored, request);
  return out;
}

/** 근거 글이 시도 ID의 이름으로 그대로 남았는지 본다. */
function assertEvidence(ctx, stored, request) {
  const bytes = fs.readFileSync(request.evidence);
  assert.deepEqual(stored.evidence, { path: `worktrees/integrations/evidence/${request.attempt}.md`, sha256: hash(bytes) });
  assert.deepEqual(fs.readFileSync(path.join(ctx.project, '.memory', ...stored.evidence.path.split('/'))), bytes);
}

/** `.memory` 아래 파일의 지문 목록이다. control이 false면 제어 폴더를 뺀다. */
function memoryFiles(space, { control = false } = {}) {
  const memory = path.join(space, '.memory');
  const found = {};
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const relative = path.relative(memory, file).split(path.sep).join('/');
      if (!control && relative === 'worktrees') continue;
      if (entry.isDirectory()) walk(file);
      else found[relative] = hash(fs.readFileSync(file));
    }
  };
  walk(memory);
  return found;
}

/** 루트의 커밋하지 않은 파일과 그 내용의 해시다(지운 파일은 null). 상태 줄이 같아도 내용이 바뀌었을 수 있다. */
async function draftsOf(project) {
  const names = await git(project, 'ls-files', '-z', '--modified', '--others', '--exclude-standard');
  const staged = await git(project, 'diff', '--cached', '--name-only', '--no-renames', '-z');
  return Object.fromEntries([...new Set((names + staged).split('\0').filter(Boolean))].sort().map(name => {
    const file = path.join(project, ...name.split('/'));
    return [name, fs.existsSync(file) ? hash(fs.readFileSync(file)) : null];
  }));
}

/** 통합이 바꾸지 않아야 하는 루트의 상태다. */
const rootState = async project => ({
  head: await oidOf(project, 'HEAD'), branch: await branchOf(project), main: await oidOf(project, 'main'),
  index: await git(project, 'ls-files', '-s'), status: await git(project, 'status', '--porcelain', '--untracked-files=all'), drafts: await draftsOf(project),
  memory: memoryFiles(project),
});

/** 통합 공간과 브랜치를 만들지 않았다. */
async function noSpace(ctx) {
  assert.equal(await tipOf(ctx), '');
  assert.equal(fs.existsSync(ctx.integration.path), false);
  assert.equal(registryOf(ctx.project).batches.find(batch => batch.batchId === ctx.batchId).spaces.find(space => space.role === 'integration').state, 'reserved');
}

/** 끝나지 않은 쓰기의 흔적이 없다. */
function assertSettled(ctx) {
  const control = path.join(ctx.project, '.memory', 'worktrees');
  assert.deepEqual(fs.readdirSync(control).filter(name => name === 'writer.lock' || name.startsWith('takeover-')), []);
  const journal = path.join(control, 'journal.json');
  if (fs.existsSync(journal)) assert.equal(JSON.parse(read(journal)).step, 'done');
  assert.deepEqual(Object.keys(memoryFiles(ctx.project, { control: true })).filter(file => /\.(pending|tmp)$/.test(file)), []);
}

/** 작업 공간이나 그 안의 파일을 잠깐 다른 이름으로 옮긴다. Windows에서 방금 끝난 프로세스가 잡고 있을 수 있어 몇 번 다시 한다. */
async function moveFolder(from, to) {
  for (let left = 20; ; left--) {
    try { return fs.renameSync(from, to); }
    catch (error) {
      if (!left || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

/** integrate를 별도 프로세스에서 실행한다. 강제 종료됐으면 null이다. */
async function runStep(ctx, request, { from = ctx.project, env, ...options } = {}) {
  const file = typeof request === 'string' ? request : requestFile(request);
  const out = await exec(process.execPath, [fx.runner, helperUrl, requestFile({ args: ['integrate', from, file], ...options })], { env });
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

/** integrate를 별도 프로세스에서 실행해 step에 처음 닿을 때 강제 종료한다. */
async function crashAt(ctx, file, step, options) {
  const out = await runStep(ctx, file, { ...options, step });
  assert.equal(out, null, `not killed at ${step}: ${JSON.stringify(out)}`);
  endOwner(ctx.project);
}

/**
 * integrate를 별도 프로세스에서 실행하면서 step에 처음 닿을 때 다른 일(git 명령이나 빈 파일)을 하거나, 자동 병합의 시간 제한(ms)을 줄이거나,
 * 실행한 Git을 calls에 받는다(trace, driver는 runnerSource). 그 밖의 결과는 cli와 같다.
 */
async function integrateWith(ctx, request, options) {
  const { left, ...out } = await runStep(ctx, request, options);
  assert.equal(left, null, `not reached: ${show(out)}`);
  return out;
}

/** 작업 트리를 쓰지 않고 커밋을 만든다. 내용은 from 커밋에 files를 더한 것이다. parent는 부모 하나나 여럿이고, 빈 배열이면 부모가 없다. */
async function plumbCommit(project, from, files, parent, ...messages) {
  const index = path.join(fx.base, `index${++fx.counter}`);
  const inIndex = async (...args) => {
    const out = await exec('git', args, { cwd: project, env: { ...fx.env, GIT_INDEX_FILE: index } });
    assert.equal(out.code, 0, `git ${args.join(' ')}: ${out.stderr}`);
    return out.stdout.trim();
  };
  await inIndex('read-tree', from);
  for (const [name, text] of Object.entries(files)) {
    const source = path.join(fx.base, `blob${++fx.counter}`);
    put(source, text);
    await inIndex('update-index', '--add', '--cacheinfo', `100644,${await inIndex('hash-object', '-w', '--no-filters', source)},${name}`);
  }
  const tree = await inIndex('write-tree');
  return (await git(project, 'commit-tree', tree, ...[parent].flat().flatMap(oid => ['-p', oid]), ...messages.flatMap(message => ['-m', message]))).trim();
}

/** 이 저장소의 작업 공간에서 아직 도는 자동 병합의 명령줄이다. */
async function runningMerges(project) {
  const out = process.platform === 'win32'
    ? await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process -Filter "Name=\'git.exe\'" | ForEach-Object CommandLine'])
    : await exec('ps', ['-eo', 'args']);
  assert.equal(out.code, 0, out.stderr);
  return out.stdout.split('\n').filter(line => line.includes('merge-tree') && line.includes(`${project}.worktrees`));
}

/** Git 객체 하나를 잠깐 감춘다. broken이면 그 자리에 깨진 파일을 둔다. 되돌리는 함수를 돌려준다. */
async function hideObject(project, revision, { broken = false } = {}) {
  const oid = (await git(project, 'rev-parse', '--verify', revision)).trim();
  const file = path.join(project, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  fs.renameSync(file, `${file}.hidden`);
  if (broken) put(file, 'broken');
  return () => {
    fs.rmSync(file, { force: true });
    fs.renameSync(`${file}.hidden`, file);
  };
}
/** 커밋의 tree를 감춰 Git이 그 커밋의 내용을 읽지 못하게 한다. */
const hideTree = (project, commit) => hideObject(project, `${commit}^{tree}`);

/** 폴더에 남은, Git이 병합 드라이버에 넘기는 임시 파일들의 절대 경로다. 사유의 경로와 같이 대소문자를 가리지 않는 글자 순서다. */
const mergeFiles = dir => fs.readdirSync(dir).filter(name => name.startsWith('.merge_file_')).sort((a, b) => a.toLowerCase() < b.toLowerCase() ? -1 : 1)
  .map(name => path.join(dir, name));
/**
 * data.slow를 양쪽에서 바꾼 병합은 사용자 병합 드라이버가 하는 저장소의 묶음이다. 드라이버는 hold 파일이 있는 동안 끝나지 않는다. exit가 1이면
 * 충돌로, 0이면 첫 부모의 내용으로 병합하고 끝난다.
 */
async function slowSetup(tasks, exit = 1) {
  const hold = path.join(fx.base, `hold${++fx.counter}`);
  const ctx = await setup({ tasks, prepare: async project => {
    put(path.join(project, 'data.slow'), 'base\n');
    put(path.join(project, '.gitattributes'), '*.slow merge=slow\n');
    await git(project, 'add', 'data.slow', '.gitattributes');
    await git(project, 'commit', '-q', '-m', 'slow data');
    await git(project, 'config', 'merge.slow.driver',
      `i=0; while [ -e '${hold.replaceAll('\\', '/')}' ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done; exit ${exit}`);
  } });
  return { ctx, hold };
}
/** 느린 병합을 시간 제한에 걸리게 하는 실행이다(integrateWith). 드라이버가 시작하기 전에 걸렸으면 다시 실행한다. */
const slowMerge = { mergeLimit: 3000, driver: true };
/** 실행한 Git 가운데 자동 병합이다(integrateWith의 trace). */
const mergesOf = out => out.calls.filter(call => call.args.includes('merge-tree'));

/** 수신 기록과 대조하는 출처의 결과 기록이다. */
const outboxFile = (ctx, name, resultId) => path.join(ctx.pathOf(name), '.memory', 'worktrees', 'outbox', `${resultId}.json`);

// ---------------------------------------------------------------------------------------------------------------------

describe('integrate', { concurrency }, () => {
  before(() => {
    const parent = fs.realpathSync.native(os.tmpdir());
    const base = fs.realpathSync.native(ownedTemp(path.join(parent, 'grill-wt-integ-')));
    const globalConfig = path.join(base, 'global.gitconfig');
    put(globalConfig, '[init]\n\tdefaultBranch = main\n[user]\n\tname = fixture\n\temail = fixture@example.invalid\n');
    // 이름·메일이 없고, 호스트 이름으로 추측하지도 않는 설정이다.
    const nameless = path.join(base, 'nameless.gitconfig');
    put(nameless, '[init]\n\tdefaultBranch = main\n[user]\n\tuseConfigOnly = true\n');
    const runner = path.join(base, 'runner.mjs');
    put(runner, runnerSource);
    fx = { base, plain: isolatedEnv(globalConfig), env: consoleEnv(isolatedEnv(globalConfig), base), nameless: consoleEnv(isolatedEnv(nameless), base), requests: path.join(base, 'requests'), runner, counter: 0 };
    fs.mkdirSync(fx.requests);
  });

  after(() => {
    if (!fx?.base) return;
    assert.equal(path.dirname(fx.base), fs.realpathSync.native(os.tmpdir()));
    fs.rmSync(fx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('without a control folder nothing is written, and results without a usable commit never create the space', async () => {
    const plain = await newProject();
    const files = memoryFiles(plain, { control: true });
    const usage = await cli(['integrate', plain]);
    stoppedBy(usage, 2, 'error', 'usage');
    stoppedBy(await integrate(plain, path.join(fx.requests, 'missing.json')), 2, 'error', 'unreadable-request');
    const unmanaged = await integrate(plain, startRequest());
    stoppedBy(unmanaged, 1, 'blocked', 'not-managed');
    assert.deepEqual([unmanaged.result.results, unmanaged.result.batches], [[], []]);
    assert.deepEqual(memoryFiles(plain, { control: true }), files);
    assert.equal(await git(plain, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main\n');

    // A는 조사만 해서 바꾼 파일이 없고, N은 사용자 지시로 변경을 커밋하지 않았다. D는 아직 끝나지 않았다.
    const ctx = await setup({ tasks: ['A', 'D', 'N'] });
    const { project } = ctx;
    await record(ctx, 'A', null);
    await record(ctx, 'N', null, { reason: '사용자 지시로 커밋하지 않았다.' });
    const before = await rootState(project);
    const out = await start(ctx);
    waiting(out);
    assert.deepEqual([stateOf(out, 'A'), stateOf(out, 'N'), stateOf(out, 'D')], [['not-required'], ['held', 'no-commit'], ['uncollected']], show(out));
    assert.equal(rowOf(out, 'D').resultId, null);
    await noSpace(ctx);
    const kept = recordOf(ctx, rowOf(out, 'N').resultId);
    assert.deepEqual([kept.version, kept.state, codes(kept.reasons), kept.batchId, kept.task, kept.previousOid, kept.targetOid, kept.candidateOid, kept.evidence,
      kept.attempt, kept.confirmed], [1, 'held', ['no-commit'], ctx.batchId, T.N.key, ctx.baseOid, null, null, null, null, null]);
    assert.equal(fs.existsSync(path.join(integrationsFolder(ctx), `${rowOf(out, 'A').resultId}.json`)), false, 'nothing to integrate, no record');
    const none = await start(ctx, { task: 'A' });
    assert.deepEqual([none.exit, none.result.status, stateOf(none, 'A')], [0, 'none', ['not-required']], show(none));

    assert.deepEqual(await rootState(project), before);

    // 수신한 근거를 다시 확인하지 못하면 통합하지 않는다. 원인이 풀리면 그대로 이어 간다.
    const d = await complete(ctx, 'D');
    const space = ctx.pathOf('D');
    const collected = await rootState(project);
    const holds = async (state, code) => {
      const held = await start(ctx, { task: 'D' });
      waiting(held);
      assert.deepEqual(stateOf(held, 'D'), [state, code], show(held));
      await noSpace(ctx);
    };
    const outbox = path.join(space, '.memory', 'worktrees', 'outbox');
    const source = path.join(outbox, fs.readdirSync(outbox)[0]);
    const bytes = fs.readFileSync(source);
    fs.appendFileSync(source, '\n');
    await holds('held', 'record-changed');
    put(source, bytes);
    await git(space, 'reset', '-q', '--hard', 'HEAD~1');
    await holds('held', 'commit-changed');
    await git(space, 'reset', '-q', '--hard', d);
    const session = path.join(space, '.memory', 'worktrees', 'session.json');
    put(session, JSON.stringify({ version: 1, workspaceId: ctx.spaceOf('D').workspaceId, sessionId: id(), task: T.D.key,
      startedAt: '2026-01-02T10:00:00+09:00', startOperation: id() }));
    await holds('queued', 'session-active');
    fs.rmSync(session);
    await moveFolder(space, `${space}-moved`);
    await holds('queued', 'unreachable');
    await moveFolder(`${space}-moved`, space);
    assert.equal(candidateOf(await start(ctx, { task: 'D' }), 'D').targetOid, d);
    assert.deepEqual(await rootState(project), collected);
  });

  test('root and worker results are integrated one by one in one reused space, and nothing else moves', async () => {
    const ctx = await setup({ root: true, tasks: ['A', 'B', 'D'] });
    const { project } = ctx;
    assert.equal(ctx.spaceOf('A').role, 'root');
    const a = await complete(ctx, 'A');
    const b = await complete(ctx, 'B');
    const worker = ctx.pathOf('B');
    // 작업 브랜치 끝에 쌓인 커밋은 완료한 결과가 아니다.
    const trailing = await commitOther(worker, 'extra.txt', 'not verified\n', 'wip');
    // 완료·결과 기록·수집은 통합을 시작하지 않는다.
    await noSpace(ctx);
    assert.equal(fs.existsSync(integrationsFolder(ctx)), false);

    // 루트에는 통합과 겹치지 않는 사용자 작업이 남아 있다.
    put(path.join(project, 'notes.txt'), 'staged by the user\n');
    await git(project, 'add', 'notes.txt');
    put(path.join(project, 'README.md'), 'changed by the user\n');
    put(path.join(project, 'todo.txt'), 'new file\n');
    const before = await rootState(project);
    const registry = registryOf(project);

    const first = candidateOf(await start(ctx), 'A');
    assert.deepEqual([first.batchId, first.path, first.branch, first.previousOid, first.targetOid, first.candidateOid],
      [ctx.batchId, ctx.integration.path, ctx.integration.branch, ctx.baseOid, a, a]);
    // 검증하는 동안 브랜치는 그대로이고 통합 공간만 후보에 분리돼 있다. 그 공간은 세션을 열 수 없다.
    assert.deepEqual([await tipOf(ctx), await oidOf(first.path, 'HEAD'), await branchOf(first.path)], [ctx.baseOid, a, null]);
    const opened = await cli(['inspect', first.path]);
    assert.deepEqual([opened.exit, opened.result.reason], [1, 'registration-mismatch'], show(opened));
    const identity = JSON.parse(read(path.join(first.path, '.memory', 'worktrees', 'identity.json')));
    assert.deepEqual([identity.role, identity.batchId, identity.workspaceId], ['integration', ctx.batchId, ctx.integration.workspaceId]);
    for (const folder of ['phases', 'plans', 'history']) assert.equal(fs.existsSync(path.join(first.path, '.memory', folder)), false, folder);
    assert.equal(read(path.join(first.path, '.memory', 'current.md')).includes('task.md'), false);
    await accept(ctx, first);
    stoppedBy(await integrate(first.path, startRequest()), 1, 'blocked', 'integration-space');

    // PATH 앞에 `<Git>\cmd`를 둔다. Windows의 환경 변수 이름은 띄운 쪽에 따라 `Path`일 수 있다. 사본(fx.env)은 대소문자를 가리므로 process.env에서 읽는다.
    const windows = process.platform === 'win32', tool = windows ? 'git.exe' : 'git';
    const core = path.resolve((await git(project, '--exec-path')).trim(), tool);
    const front = path.resolve(path.dirname(core), '..', '..', '..', 'cmd');
    const search = [...windows && fs.existsSync(path.join(front, tool)) ? [front] : [], ...process.env.PATH.split(path.delimiter)];
    const found = path.join(search.find(dir => path.isAbsolute(dir) && fs.existsSync(path.join(dir, tool))), tool);
    const PATH = search.join(path.delimiter);

    // 작업 공간은 자기 Task만 지정한다. 병합 커밋을 만들 Git 신원이 없으면 그 묶음만 멈추고, 같은 요청으로 이어 간다.
    // Git이 본체의 폴더로 답한 곳에 본체가 없으면 PATH의 git을 부른다(Windows는 읽기 명령도 본체로 부른다).
    stoppedBy(await integrateWith(ctx, startRequest({ task: 'D' }), { from: worker, trace: true, answer: ['--exec-path', 0, `${fx.requests}\n`] }),
      1, 'blocked', 'not-assigned');
    const request = requestFile(startRequest({ task: 'B' }));
    // 본체 폴더의 답에 드라이브가 없으면(MSYS2·Cygwin의 `/usr/…`) 지금 드라이브의 다른 파일로 풀린다. 그 자리에 파일이 있어도 PATH의 git을 부른다.
    const planted = path.join(fx.base, `core${++fx.counter}`);
    put(path.join(planted, tool), 'not a program');
    const rootless = windows ? planted.slice(path.parse(planted).root.length - 1).replaceAll('\\', '/') : path.basename(planted);
    const nameless = await integrateWith(ctx, request,
      { from: worker, trace: true, env: { ...fx.nameless, PATH }, answer: ['--exec-path', 0, `${rootless}\n`] });
    batchStopped(nameless, ctx, 'candidate-failed');
    assert.deepEqual(nameless.calls.filter(call => call.file !== found), []);
    assert(nameless.calls.some(call => call.args.includes('merge-tree')), 'the merge ran');
    assert.deepEqual([await tipOf(ctx), await git(first.path, 'status', '--porcelain')], [a, '']);
    // 사용자 설정이 서명을 켜 두었어도 병합 커밋은 서명하지 않는다.
    await git(project, 'config', 'commit.gpgsign', 'true');
    await git(project, 'config', 'gpg.program', 'no-such-program');
    // PATH 앞에 `<Git>\cmd`가 있어도 Windows에서 시간 제한이 있는 실행은 Git 본체를 부른다. `cmd\git.exe`를 끝내면 본체가 남기 때문이다.
    // 제한 없는 실행과 다른 환경의 읽기 명령은 PATH의 git이다.
    const traced = await integrateWith(ctx, request, { from: worker, trace: true, env: { ...fx.env, PATH } });
    const second = candidateOf(traced, 'B');
    const limited = traced.calls.filter(call => call.timeout !== null && call.args[0] !== '--exec-path');
    const runsCore = call => limited.includes(call) && (windows || call.args.includes('merge-tree'));
    assert.deepEqual(traced.calls.filter(call => call.file !== (runsCore(call) ? core : found)), []);
    assert(limited.some(call => call.args.includes('merge-tree')) && traced.calls.some(call => call.timeout === null), 'both kinds ran');
    // 본체는 요청 하나에서 한 번만, 제한을 두고 찾는다.
    assert.deepEqual(traced.calls.filter(call => call.args[0] === '--exec-path').map(({ file, timeout }) => [file, timeout > 0]), [[found, true]]);
    assert.deepEqual([second.path, second.previousOid, second.targetOid], [first.path, a, b]);
    assert.equal((await git(project, 'show', '-s', '--format=%P', second.candidateOid)).trim(), `${a} ${b}`);
    const message = await git(project, 'show', '-s', '--format=%B', second.candidateOid);
    assert(message.includes(T.B.key.taskId) && message.includes(second.resultId), message);
    assert.deepEqual((await git(project, 'ls-tree', '-r', '--name-only', second.candidateOid)).trim().split('\n'),
      ['.gitignore', 'README.md', 'src/a.js', 'src/b.js']);
    await accept(ctx, second, { from: worker });

    // 이미 통합한 결과는 다시 통합하지 않는다.
    const again = await start(ctx);
    assert.deepEqual([again.exit, again.result.status, stateOf(again, 'A'), stateOf(again, 'B'), stateOf(again, 'D')],
      [0, 'none', ['integrated'], ['integrated'], ['uncollected']], show(again));
    assert.equal(await tipOf(ctx), second.candidateOid);
    assert.equal(await contains(project, trailing, ctx.integration.branch), false);
    assert.deepEqual(await rootState(project), before);
    assert.equal(await oidOf(worker, 'HEAD'), trailing);
    const strip = value => ({ ...value, generation: 0, batches: value.batches.map(batch => ({ ...batch,
      spaces: batch.spaces.map(space => space.role === 'integration' ? { ...space, state: '' } : space) })) });
    assert.deepEqual(strip(registryOf(project)), strip(registry));
    const listed = (await git(project, 'worktree', 'list', '--porcelain')).split('\n').filter(line => line === `branch refs/heads/${ctx.integration.branch}`);
    assert.equal(listed.length, 1);
    assertSettled(ctx);
  });

  test('one separated stream reaches its own integration branch in order, and overlapping root work holds only the later task', async () => {
    const ctx = await setup({ tasks: ['B', 'C'], placement: 'separate' });
    const { project } = ctx;
    assert.deepEqual([ctx.pathOf('B'), registryOf(project).batches[0].spaces.length], [ctx.pathOf('C'), 2]);
    // 루트는 자기 브랜치에서 다른 파일을 고치고 있다. src/c.js는 C의 결과와 겹친다.
    await git(project, 'checkout', '-q', '-b', 'work/root');
    put(path.join(project, 'notes.txt'), 'staged by the user\n');
    await git(project, 'add', 'notes.txt');
    put(path.join(project, 'README.md'), 'changed by the user\n');
    put(path.join(project, 'src', 'c.js'), 'not committed\n');
    const root = async () => { const { memory, ...rest } = await rootState(project); return rest; };
    const before = await root();
    assert.deepEqual(Object.keys(before.drafts), ['README.md', 'notes.txt', 'src/c.js']);
    const b = await complete(ctx, 'B');
    const c = await complete(ctx, 'C');
    const first = candidateOf(await start(ctx), 'B');
    assert.deepEqual([first.previousOid, first.targetOid, first.path, first.branch], [ctx.baseOid, b, ctx.integration.path, ctx.integration.branch]);
    await accept(ctx, first);
    const held = await start(ctx);
    waiting(held);
    assert.deepEqual([stateOf(held, 'B'), stateOf(held, 'C')], [['integrated'], ['queued', 'root-overlap']], show(held));
    assert.deepEqual(reasonOf(held, 'C').paths, ['src/c.js']);
    assert.deepEqual([await tipOf(ctx), await root()], [b, before]);
    // 사용자가 겹친 변경을 치우면 이어서 통합한다. 기준 브랜치에는 아무것도 반영하지 않는다.
    fs.rmSync(path.join(project, 'src', 'c.js'));
    const cleared = await root();
    const second = candidateOf(await start(ctx), 'C');
    assert.deepEqual([second.previousOid, second.targetOid], [b, c]);
    await accept(ctx, second);
    const again = await start(ctx);
    assert.deepEqual([again.exit, again.result.status, stateOf(again, 'B'), stateOf(again, 'C')], [0, 'none', ['integrated'], ['integrated']], show(again));
    assert.deepEqual([await tipOf(ctx), await root()], [c, cleared]);
    assert.equal(cleared.main, ctx.baseOid);
    assertSettled(ctx);
  });

  test('a follower waits for its predecessor, and a result held by validation comes back only when it is named', async () => {
    const ctx = await setup({ tasks: ['B', 'C', 'X', 'F', 'Q'] });
    const { project } = ctx;
    const worker = ctx.pathOf('B');
    assert.equal(ctx.pathOf('C'), worker);
    const b = await complete(ctx, 'B', { collected: false });
    const c = await complete(ctx, 'C');
    await complete(ctx, 'X');
    const early = await start(ctx, { task: 'C' });
    waiting(early);
    assert.deepEqual([stateOf(early, 'C'), taskIds(reasonOf(early, 'C').keys)], [['queued', 'after-pending'], ['P01-T02']], show(early));
    await noSpace(ctx);
    await collectOne(ctx, 'B');

    // 후속을 지정해도 선행이 먼저 후보로 나온다. 실패하면 브랜치는 그대로이고 근거와 다시 볼 Task가 남는다.
    const first = candidateOf(await start(ctx, { from: worker, task: 'C' }), 'B');
    assert.equal(first.targetOid, b);
    const failing = finishRequest(first, 'failed');
    const failed = await integrate(worker, failing);
    assert.deepEqual([failed.exit, failed.result.status, stateOf(failed, 'B')], [1, 'held', ['held', 'validation-failed']], show(failed));
    assert.equal(await tipOf(ctx), ctx.baseOid);
    const stored = recordOf(ctx, first.resultId);
    assert.deepEqual([stored.state, codes(stored.reasons), stored.previousOid, stored.targetOid, stored.candidateOid, stored.attempt.id,
      stored.attempt.candidateOid, stored.attempt.verdict, stored.affectedKeys],
    ['held', ['validation-failed'], ctx.baseOid, b, null, first.attempt, first.candidateOid, 'failed', [T.C.key, T.X.key]]);
    assertEvidence(ctx, stored, failing);

    // 지정하지 않으면 다시 검증하지 않는다. 후속은 선행의 보류 때문에 멈추고, 그 후속의 후속도 그렇다.
    for (const fields of [{}, { task: 'X' }]) {
      const out = await start(ctx, fields);
      waiting(out);
      assert.deepEqual([stateOf(out, 'B'), stateOf(out, 'C'), taskIds(reasonOf(out, 'C').keys), stateOf(out, 'X'), taskIds(reasonOf(out, 'X').keys)],
        [['held', 'validation-failed'], ['held', 'after-held'], ['P01-T02'], ['held', 'after-held'], ['P01-T03']], show(out));
    }
    // 지정해 다시 심사하다 다른 사유로 보류해도 앞의 검증 근거와 시도는 기록에 남는다.
    const design = taskFile(project, 'B'), contract = read(design);
    put(design, redesign(contract));
    const changed = await start(ctx, { task: 'B' });
    put(design, contract);
    waiting(changed);
    const carried = recordOf(ctx, first.resultId);
    assert.deepEqual([stateOf(changed, 'B'), codes(carried.reasons), carried.evidence, carried.attempt],
      [['held', 'contract-changed'], ['contract-changed'], stored.evidence, stored.attempt], show(changed));
    // B를 커밋 없이 다시 완료했지만 또 보류됐다. C의 커밋에 B의 커밋이 들어 있어도 보류된 선행과 함께 넣지 않는다.
    await record(ctx, 'B', null);
    const second = candidateOf(await start(ctx, { task: 'B' }), 'B');
    const undecided = await integrate(project, finishRequest(second, 'undecided'));
    assert.deepEqual([undecided.exit, undecided.result.status, stateOf(undecided, 'B')], [1, 'held', ['held', 'validation-undecided']], show(undecided));
    assert.equal(await tipOf(ctx), ctx.baseOid);
    const still = await start(ctx, { task: 'C' });
    waiting(still);
    assert.deepEqual([stateOf(still, 'B'), stateOf(still, 'C')], [['held', 'validation-undecided'], ['held', 'after-held']], show(still));
    const final = candidateOf(await start(ctx, { task: 'B' }), 'B');
    await accept(ctx, final);
    // 이미 통합한 선행은 다시 심사하지 않으므로, 그 결과 기록이 받은 것과 달라졌으면 후속에서 알린다.
    const source = outboxFile(ctx, 'B', final.resultId);
    const written = read(source);
    put(source, `${written}\n`);
    const altered = await start(ctx, { task: 'C' });
    waiting(altered);
    assert.deepEqual([stateOf(altered, 'C'), taskIds(reasonOf(altered, 'C').keys)], [['held', 'record-changed'], ['P01-T02']], show(altered));
    put(source, written);
    const third = candidateOf(await start(ctx, { from: worker, task: 'C' }), 'C');
    assert.deepEqual([third.previousOid, third.targetOid, third.candidateOid], [b, c, c]);
    await accept(ctx, third, { from: worker });

    // 선행 F를 후속 Q 뒤에 다시 완료했다. F를 지정해도 그 이력에 든 Q가 먼저이고, Q의 선행은 앞서 수신한 완료로 충족된다.
    await complete(ctx, 'F');
    const q = await complete(ctx, 'Q');
    const f = await complete(ctx, 'F');
    const follower = candidateOf(await start(ctx, { task: 'F' }), 'Q');
    assert.equal(follower.targetOid, q);
    await accept(ctx, follower);
    const later = candidateOf(await start(ctx, { task: 'F' }), 'F');
    assert.equal(later.targetOid, f);
    await accept(ctx, later);
    assert.equal(await contains(project, c, ctx.integration.branch), true);
  });

  test('one attempt at a time enters the space, and a repeated request gets the same answer', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const { project } = ctx;
    const other = await reserve({ project, rootId: ctx.rootId, tasks: ['F', 'N', 'W'] });
    for (const name of ['A', 'D']) await complete(ctx, name);
    await complete(other, 'F');

    // 서로 다른 요청을 동시에 보내면 하나만 들어간다. 다른 요청이 registry를 바꾸는 순간에는 판독이 잠깐 실패할 수 있다.
    const requests = [['D', requestFile(startRequest({ task: 'D' })), project], ['A', requestFile(startRequest({ task: 'A' })), ctx.pathOf('A')]];
    const outs = await Promise.all(requests.map(([, file, from]) => integrate(from, file)));
    const text = outs.map(show).join('\n');
    const won = outs.findIndex(out => out.result.status === 'candidate');
    assert.equal(outs.filter(out => out.result.status === 'candidate').length, 1, text);
    const { exit, result: lost } = outs[1 - won];
    assert(exit === 1 && (lost.status === 'busy' || lost.status === 'waiting' && codes(lost.batches[0].reasons).includes('attempt-active')) ||
      exit === 2 && lost.status === 'error' && ['unreadable-control', 'root-unreachable'].includes(codes(lost.reasons)[0]), text);
    const [winner, winnerFile, winnerFrom] = requests[won];
    const [loser, loserFile, loserFrom] = requests[1 - won];
    const open = candidateOf(outs[won], winner);
    assert.deepEqual(candidateOf(await integrate(winnerFrom, winnerFile), winner), open);
    const active = batchStopped(await integrate(loserFrom, loserFile), ctx, 'attempt-active');
    assert.deepEqual([taskIds(active.keys), active.values.includes(open.attempt)], [[T[winner].key.taskId], true], JSON.stringify(active));

    // 한 묶음의 시도는 다른 묶음을 막지 않는다.
    const elsewhere = await start(ctx);
    const f = candidateOf(elsewhere, 'F');
    assert.deepEqual([f.batchId, elsewhere.result.batches.map(item => [item.batchId, codes(item.reasons)])],
      [other.batchId, [[ctx.batchId, ['attempt-active']]]], show(elsewhere));
    await accept(other, f);
    assert.equal(await tipOf(ctx), ctx.baseOid);

    // 형식이 틀린 요청과 근거 글은 아무것도 쓰지 않고, 시도는 열려 있다.
    const before = memoryFiles(project, { control: true });
    const secret = 'ghp_' + 'A'.repeat(36);
    const bare = path.join(fx.requests, `e${++fx.counter}.md`);
    put(bare, '# 통합 검증\n\n- 후보를 적지 않았다.\n');
    const marked = path.join(fx.requests, `e${++fx.counter}.md`);
    put(marked, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(evidenceFile(open))]));
    const broken = path.join(fx.requests, `e${++fx.counter}.md`);
    put(broken, Buffer.concat([fs.readFileSync(evidenceFile(open)), Buffer.from([0xff, 0x0a])]));
    for (const [why, evidence] of [['candidate', bare], ['encoding', marked], ['encoding', broken], ['secret', evidenceFile(open, `- 값: ${secret}\n`)], ['secret', evidenceFile(open, `- 값: \\u001b[32m${secret}\n`)],
      ['size', evidenceFile(open, 'x'.repeat(256 * 1024))]]) {
      const out = await integrate(project, finishRequest(open, 'passed', { evidence }));
      stoppedBy(out, 1, 'invalid', 'evidence');
      assert.deepEqual([out.result.reasons[0].values, show(out).includes(secret)], [[why], false], show(out));
    }
    const valid = finishRequest(open);
    for (const request of [{ ...startRequest(), extra: null }, { ...startRequest(), attempt: 'A'.repeat(32) }, { ...startRequest(), rootWork: null },
      startRequest({ confirmed: { resultId: open.resultId, paths: [], commits: [] } }),
      startRequest({ task: winner, confirmed: { paths: [], commits: [] } }), { ...startRequest(), version: 2 }, { ...startRequest(), action: 'stop' },
      { ...valid, verdict: 'ok' }, { ...valid, task: null }, { ...valid, evidence: 'relative.md' }]) {
      stoppedBy(await integrate(project, request), 1, 'invalid', 'request');
    }
    stoppedBy(await integrate(project, { ...valid, attempt: id() }), 1, 'blocked', 'attempt-unknown');
    stoppedBy(await integrate(ctx.pathOf(loser), valid), 1, 'blocked', 'attempt-unknown');
    batchStopped(await start(ctx, { task: loser, replaces: id() }), ctx, 'attempt-active');
    assert.deepEqual(memoryFiles(project, { control: true }), before);

    // 이전 시도를 이어받으려던 묶음이 멈추면 그 시도를 닫지 않는다. 이어서 다른 묶음의 기록을 쓸 때도 그렇다.
    await complete(other, 'W');
    const elsewhereTree = path.join(fx.base, `other${++fx.counter}`);
    await git(project, 'worktree', 'add', '-q', elsewhereTree, ctx.integration.branch);
    const passing = await start(ctx, { replaces: open.attempt });
    const w = candidateOf(passing, 'W');
    assert.deepEqual([w.batchId, passing.result.batches.map(item => [item.batchId, codes(item.reasons)]), recordOf(ctx, open.resultId).attempt.verdict],
      [other.batchId, [[ctx.batchId, ['branch-in-use']]], null], show(passing));
    await git(project, 'worktree', 'remove', elsewhereTree);
    assert.equal((await integrate(project, finishRequest(w, 'failed'))).result.status, 'held');

    // 사용자가 끝났다고 확인한 시도는 새 시도가 이어받는다. 이전 시도로는 마칠 수 없다.
    const taken = candidateOf(await start(ctx, { task: winner, replaces: open.attempt }), winner);
    assert.deepEqual([taken.targetOid, taken.attempt === open.attempt], [open.targetOid, false]);
    stoppedBy(await integrate(project, valid), 1, 'blocked', 'attempt-unknown');
    // 판정 없이 닫힌 이전 시도의 ID는 기록에 남지 않아 새 ID와 같다. 새 시도가 열려 있으면 막히고, 새 시도를 닫은 뒤에는 그 ID로 다시 열린다.
    assert(batchStopped(await integrate(winnerFrom, winnerFile), ctx, 'attempt-active').values.includes(taken.attempt));
    assert.equal((await integrate(project, finishRequest(taken, 'failed'))).result.status, 'held');
    const reopened = candidateOf(await integrate(winnerFrom, winnerFile), winner);
    assert.equal(reopened.attempt, open.attempt);
    const finishing = requestFile(finishRequest(reopened));
    for (const round of ['first', 'repeated']) {
      const out = await integrate(project, finishing);
      assert.deepEqual([out.exit, out.result.status, stateOf(out, winner)], [0, 'integrated', ['integrated']], `${round}: ${show(out)}`);
      assert.equal(await tipOf(ctx), reopened.candidateOid);
    }
    for (const { attempt } of [taken, reopened]) stoppedBy(await start(ctx, { attempt }), 1, 'blocked', 'attempt-used');
    await accept(ctx, candidateOf(await integrate(loserFrom, loserFile), loser));
    assertSettled(ctx);
  });

  test('a text conflict holds that result and its follower while the others go on, and a confirmed hand merge resolves it', async () => {
    const ctx = await setup({ tasks: ['A', 'B', 'C', 'D'] });
    const { project } = ctx;
    // 사용자가 기준 브랜치에 B와 같은 파일을 만들었다. A는 기준 브랜치를 자동 병합한 뒤 완료했고, B는 그 커밋을 모른다.
    await commitOther(project, 'src/b.js', '// from the base branch\n');
    await git(ctx.pathOf('A'), 'merge', '-q', '--no-ff', '-m', 'take main', 'main');
    const a = await complete(ctx, 'A');
    const b = await complete(ctx, 'B');
    await complete(ctx, 'C');
    await complete(ctx, 'D');
    const before = await rootState(project);
    const first = candidateOf(await start(ctx), 'A');
    assert.equal(first.candidateOid, a, 'the automatic merge of the base branch is allowed');
    await accept(ctx, first);

    const next = await start(ctx);
    const second = candidateOf(next, 'D');
    assert.deepEqual([stateOf(next, 'B'), reasonOf(next, 'B').paths, stateOf(next, 'C'), taskIds(reasonOf(next, 'C').keys)],
      [['held', 'conflict'], ['src/b.js'], ['held', 'after-held'], ['P01-T02']], show(next));
    const held = recordOf(ctx, rowOf(next, 'B').resultId);
    assert.deepEqual([held.state, codes(held.reasons), held.previousOid, held.targetOid, held.candidateOid, held.attempt, held.affectedKeys],
      ['held', ['conflict'], a, b, null, null, [T.C.key]]);
    assert.equal(await tipOf(ctx), a);
    await accept(ctx, second);

    // 작업 공간에서 통합 브랜치를 병합해 손으로 해결했다. 그 병합은 사용자가 확인해야 들어간다. 해결한 내용이 작업 트리의 커밋하지 않은
    // 병합 속성으로 자동 병합한 것과 같아도 그렇다.
    const worker = ctx.pathOf('B');
    const sides = `${read(path.join(worker, 'src', 'b.js'))}// from the base branch\n`;
    assert.notEqual((await exec('git', ['merge', '-q', '-m', 'take the integration branch', ctx.integration.branch], { cwd: worker })).code, 0);
    put(path.join(worker, 'src', 'b.js'), sides);
    await git(worker, 'add', 'src/b.js');
    await git(worker, 'commit', '-q', '--no-edit');
    const hand = await oidOf(worker, 'HEAD');
    const fixed = await complete(ctx, 'B');
    await record(ctx, 'C', null, { reason: '앞 Task를 고친 뒤 다시 확인했고 바꿀 파일이 없다.' });
    put(path.join(worker, '.gitattributes'), '* merge=union\n');
    const asked = await start(ctx, { task: 'B' });
    waiting(asked);
    assert.deepEqual([stateOf(asked, 'B'), reasonOf(asked, 'B').values], [['held', 'unapproved-commit'], [hand]], show(asked));
    fs.rmSync(path.join(worker, '.gitattributes'));
    const third = candidateOf(await start(ctx, { task: 'B', confirmed: { resultId: rowOf(asked, 'B').resultId, paths: [], commits: [hand] } }), 'B');
    assert.deepEqual([third.previousOid, third.targetOid], [second.candidateOid, fixed]);
    // 확인한 값은 기록에 남아 다음 심사에도 쓴다.
    const fourth = candidateOf(await start(ctx, { task: 'B', replaces: third.attempt }), 'B');
    assert.deepEqual(recordOf(ctx, fourth.resultId).confirmed, { paths: [], commits: [hand] });
    await accept(ctx, fourth);
    const end = await start(ctx);
    assert.deepEqual([end.exit, end.result.status, stateOf(end, 'B'), stateOf(end, 'C')], [0, 'none', ['integrated'], ['not-required']], show(end));
    assert.equal(read(path.join(ctx.integration.path, 'src', 'b.js')).startsWith(sides), true);
    assert.deepEqual({ ...await rootState(project), memory: null }, { ...before, memory: null });
  });

  test('changed designs, foreign commits, out-of-scope files and tracked memory are held with their reasons', async () => {
    const ctx = await setup({ root: true, tasks: ['A', 'B', 'C', 'D', 'F', 'G'],
      prepare: project => put(taskFile(project, 'Z'), taskDoc('Z')) });
    const { project } = ctx;
    // A(루트가 맡은 Task): 완료 커밋 앞에 수신하지 않은 사용자 커밋이 있다.
    const foreign = await commitOther(project, 'notes.txt', 'by the user\n');
    await complete(ctx, 'A');
    const b = await complete(ctx, 'B');
    await complete(ctx, 'C');
    // D: 수집하기 전에 다시 완료해 앞 완료의 커밋은 수신하지 않았다. 다시 완료한 커밋은 배정한 범위 밖의 파일도 바꿨고, 그 파일을 되돌린 커밋으로
    // 한 번 더 완료했다. 되돌려도 앞 커밋은 이력에 남는다.
    const earlier = await complete(ctx, 'D', { collected: false });
    await complete(ctx, 'D', { extra: { 'extra/readme.txt': 'not declared\n' } });
    await git(ctx.pathOf('D'), 'rm', '-q', 'extra/readme.txt');
    await complete(ctx, 'D');
    const g = await complete(ctx, 'G');
    // F: 기준 브랜치가 `.memory`를 추적하기 시작했고 F는 그 위에서 완료했다. 작업 트리의 추적은 다음 커밋이 뺐다.
    const tracking = await plumbCommit(project, 'main', { '.memory/leak.md': 'tracked\n' }, 'main', 'track memory');
    await git(project, 'update-ref', 'refs/heads/main', tracking);
    const f = await plumbCommit(project, tracking, { 'src/f.js': '// F\n' }, tracking, 'feat: F', trailersOf('F'));
    const cleaned = await plumbCommit(project, ctx.baseOid, { 'src/f.js': '// F\n' }, f, 'stop tracking');
    await git(ctx.pathOf('F'), 'merge', '-q', '--ff-only', cleaned);
    await record(ctx, 'F', f);
    // B의 설계가 완료한 뒤 루트에서 바뀌었고, G의 배정 밖 선행 Z를 다시 열었다.
    const design = read(taskFile(project, 'B'));
    put(taskFile(project, 'B'), redesign(design));
    put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));

    const out = await start(ctx);
    waiting(out);
    assert.deepEqual(['A', 'B', 'C', 'D', 'F', 'G'].map(name => stateOf(out, name)), [['held', 'unapproved-commit'], ['held', 'contract-changed'],
      ['held', 'contract-changed'], ['held', 'unapproved-commit'], ['held', 'tracked-memory'], ['held', 'after-missing']], show(out));
    assert.deepEqual([reasonOf(out, 'A').values, taskIds(reasonOf(out, 'B').keys), taskIds(reasonOf(out, 'C').keys), reasonOf(out, 'D').values,
      taskIds(reasonOf(out, 'G').keys)], [[foreign], ['P01-T02'], ['P01-T02'], [earlier], ['P01-T10']], show(out));
    assert(['', ctx.baseOid].includes(await tipOf(ctx)));

    // 수신하지 않은 커밋과 범위 밖 파일은 사용자가 그 커밋과 경로를 확인하면 들어간다. 확인하지 않은 다른 Task에는 적용되지 않는다.
    const { resultId } = rowOf(out, 'D');
    const partly = await start(ctx, { task: 'D', confirmed: { resultId, paths: [], commits: [earlier] } });
    waiting(partly);
    assert.deepEqual([stateOf(partly, 'D'), reasonOf(partly, 'D').paths], [['held', 'out-of-scope'], ['extra/readme.txt']], show(partly));
    const confirmed = { paths: ['extra/readme.txt'], commits: [earlier] };
    const first = candidateOf(await start(ctx, { task: 'D', confirmed: { resultId, ...confirmed } }), 'D');
    await accept(ctx, first);
    assert.deepEqual(recordOf(ctx, first.resultId).confirmed, confirmed);
    assert.equal((await git(project, 'ls-tree', '-r', '--name-only', ctx.integration.branch)).includes('extra/'), false);
    // 배정 밖 선행은 done이어도 그 커밋이 이 커밋이나 통합 위치에 들어 있어야 한다.
    const apart = await plumbCommit(project, ctx.baseOid, { 'src/z.js': '// Z\n' }, ctx.baseOid, 'feat: Z', trailersOf('Z'));
    put(taskFile(project, 'Z'), taskDoc('Z', { commit: apart }));
    const outside = await start(ctx, { task: 'G' });
    waiting(outside);
    assert.deepEqual([stateOf(outside, 'G'), taskIds(reasonOf(outside, 'G').keys)], [['held', 'after-missing'], ['P01-T10']], show(outside));
    // 원인이 풀리면 다음 심사에서 통과한다. 설계가 돌아온 B는 후속 C보다 먼저다.
    put(taskFile(project, 'B'), design);
    put(taskFile(project, 'Z'), taskDoc('Z'));
    const second = candidateOf(await start(ctx, { task: 'C' }), 'B');
    assert.equal(second.targetOid, b);
    await accept(ctx, second);
    // 추적 중인 `.memory`는 사용자가 경로를 확인해도 후보가 되지 않는다.
    const forced = await start(ctx, { task: 'F', confirmed: { resultId: rowOf(out, 'F').resultId, paths: ['.memory/leak.md'], commits: [] } });
    assert.deepEqual([forced.exit, forced.result.candidate], [1, null], show(forced));
    assert.equal(candidateOf(await start(ctx, { task: 'G' }), 'G').targetOid, g);
    assert.equal(await contains(project, tracking, ctx.integration.branch), false);
    assert.equal((await git(project, 'ls-tree', '-r', '--name-only', ctx.integration.branch)).includes('.memory'), false);
  });

  test('an occupied path or branch, a changed space or a moved branch stops the batch without touching it', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const { project } = ctx;
    const { path: spot, branch } = ctx.integration;
    const a = await complete(ctx, 'A');
    await complete(ctx, 'D');
    // 예약한 경로나 브랜치를 다른 것이 차지했다.
    const mine = path.join(spot, 'mine.txt');
    put(mine, 'user file\n');
    batchStopped(await start(ctx), ctx, 'space-conflict');
    assert.deepEqual([read(mine), await tipOf(ctx)], ['user file\n', '']);
    fs.rmSync(spot, { recursive: true });
    await git(project, 'branch', branch, ctx.baseOid);
    batchStopped(await start(ctx), ctx, 'space-conflict');
    assert.equal(fs.existsSync(spot), false);
    await git(project, 'branch', '-q', '-D', branch);

    // 검증하는 동안 통합 공간이 바뀌면 반영하지 않고, 그 변경을 지우지 않는다.
    const first = candidateOf(await start(ctx), 'A');
    const tracked = path.join(spot, 'README.md');
    const original = read(tracked);
    put(tracked, 'changed while validating\n');
    const changed = await integrate(project, finishRequest(first));
    assert.deepEqual([changed.exit, changed.result.status, stateOf(changed, 'A')], [1, 'held', ['held', 'candidate-changed']], show(changed));
    assert.deepEqual([await tipOf(ctx), read(tracked)], [ctx.baseOid, 'changed while validating\n']);
    // 근거의 경로는 공간과, 그 안에서 달라진 파일이다.
    assert.deepEqual(reasonOf(changed, 'A').paths, [spot, tracked]);
    assert.deepEqual(batchStopped(await start(ctx), ctx, 'space-changed').paths, [spot, tracked]);
    assert.equal(read(tracked), 'changed while validating\n');
    put(tracked, original);
    // 통합 공간에서 만든 커밋도, 다른 공간의 신원이 놓인 폴더도 그대로 두고 멈춘다.
    await git(spot, 'commit', '-q', '--allow-empty', '-m', 'made in the integration space');
    const inside = await oidOf(spot, 'HEAD');
    assert.deepEqual(batchStopped(await start(ctx), ctx, 'space-changed').paths, [spot]);
    assert.deepEqual([await oidOf(spot, 'HEAD'), await branchOf(spot), await tipOf(ctx)], [inside, null, ctx.baseOid]);
    await git(spot, 'switch', '-q', '--detach', first.candidateOid);
    const identity = path.join(spot, '.memory', 'worktrees', 'identity.json');
    const own = read(identity);
    for (const foreign of [{ batchId: id() }, { rootPath: path.dirname(project) }]) {
      put(identity, JSON.stringify({ ...JSON.parse(own), ...foreign }));
      batchStopped(await start(ctx), ctx, 'space-changed');
    }
    put(identity, own);
    // 그 폴더가 다른 저장소의 작업 트리가 됐으면 공간의 경로만 알린다. 그 저장소의 파일 이름을 기록에 남기지 않는다.
    // Windows의 Git은 .git을 숨김 파일로 만들어 그대로는 덮어쓸 수 없다. 옮겨 두었다가 되돌린다.
    const pointer = path.join(spot, '.git'), kept = path.join(fx.base, `pointer${++fx.counter}`), foreign = path.join(fx.base, `foreign${++fx.counter}`);
    fs.mkdirSync(foreign);
    await git(foreign, 'init', '-q');
    await moveFolder(pointer, kept);
    put(pointer, `gitdir: ${path.join(foreign, '.git').replaceAll('\\', '/')}\n`);
    assert.deepEqual(batchStopped(await start(ctx), ctx, 'space-changed').paths, [spot]);
    fs.rmSync(pointer);
    await moveFolder(kept, pointer);

    // 통합 브랜치를 다른 작업 트리가 쓰면 시도를 열어 둔 채 멈춘다.
    const second = candidateOf(await start(ctx), 'A');
    const other = path.join(fx.base, `other${++fx.counter}`);
    await git(project, 'worktree', 'add', '-q', other, branch);
    const finishing = requestFile(finishRequest(second));
    const used = batchStopped(await integrate(project, finishing), ctx, 'branch-in-use');
    assert.deepEqual(lower(used.paths).map(item => path.basename(item)), [path.basename(other)], JSON.stringify(used));
    assert.equal(await tipOf(ctx), ctx.baseOid);
    await git(project, 'worktree', 'remove', other);
    const finished = await integrate(project, finishing);
    assert.deepEqual([finished.exit, finished.result.status, await tipOf(ctx)], [0, 'integrated', a], show(finished));

    // 무시되는 파일은 남겨 두고 재사용한다. 무시되지 않는 새 파일, 끝나지 않은 병합, 밖에서 옮긴 브랜치는 멈춘다.
    const build = path.join(spot, 'build', 'out.txt');
    put(build, 'cache\n');
    const stray = path.join(spot, 'stray.txt');
    put(stray, 'stray\n');
    assert.deepEqual(batchStopped(await start(ctx), ctx, 'space-changed').paths, [spot, stray]);
    assert.equal(read(stray), 'stray\n');
    fs.rmSync(stray);
    const merging = path.join((await git(spot, 'rev-parse', '--absolute-git-dir')).trim(), 'MERGE_HEAD');
    put(merging, `${ctx.baseOid}\n`);
    batchStopped(await start(ctx), ctx, 'space-changed');
    fs.rmSync(merging);
    // 기록의 위치와 실제 위치를 글자 순으로 알린다. 브랜치가 없으면 실제 위치는 none이다.
    for (const [change, actual] of [[[`refs/heads/${branch}`, ctx.baseOid], ctx.baseOid], [['-d', `refs/heads/${branch}`], 'none']]) {
      await git(project, 'update-ref', ...change);
      assert.deepEqual(batchStopped(await start(ctx), ctx, 'position-changed').values, [a, actual].sort());
      assert.equal(await tipOf(ctx), actual === 'none' ? '' : actual, 'the moved branch is left for the user');
    }
    await git(project, 'update-ref', `refs/heads/${branch}`, a);
    const third = candidateOf(await start(ctx), 'D');
    assert.equal(read(build), 'cache\n');
    assert.equal((await integrate(project, finishRequest(third, 'failed'))).result.status, 'held');

    // 사용자가 통합 공간의 폴더를 지웠어도 통합한 코드는 브랜치에 있다. 같은 경로에 다시 만든다. 만들다 끊기면 다음 요청이 이어 만든다.
    await git(project, 'worktree', 'remove', '--force', spot);
    await crashAt(ctx, requestFile(startRequest({ task: 'D' })), 'worktree-added');
    assert.equal(fs.existsSync(path.join(spot, '.memory')), false);
    const fourth = candidateOf(await start(ctx, { task: 'D' }), 'D');
    assert.deepEqual([fourth.path, fourth.previousOid], [spot, a]);
    await accept(ctx, fourth);
    assertSettled(ctx);
  });

  test('uncommitted root work and an unassigned root task hold only what they overlap, and the root keeps writing meanwhile', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const { project } = ctx;
    await complete(ctx, 'A');
    const d = await complete(ctx, 'D');
    // 루트에는 무관한 staged 파일과, A의 파일과 대소문자만 다른 새 파일이 있다. 배정 밖 Task E를 진행 중이다.
    put(path.join(project, 'notes.txt'), 'staged by the user\n');
    await git(project, 'add', 'notes.txt');
    put(path.join(project, 'Src', 'A.js'), 'root draft\n');
    put(taskFile(project, 'E'), taskDoc('E', { status: 'in_progress' }));
    put(path.join(project, '.memory', 'current.md'), `# Current Context\n\n## Active Task\n\n- [E](./${folderOf('E')}/task.md)\n`);
    const index = await git(project, 'ls-files', '-s');
    const head = await oidOf(project, 'HEAD');
    const work = (fields = {}) => [{ key: T.E.key, writes: ['docs/'], reads: [], contracts: [], ...fields }];

    // 그 Task의 범위를 모르면 묻고 아무것도 쓰지 않는다.
    const asked = await start(ctx);
    stoppedBy(asked, 1, 'blocked', 'root-scope');
    assert.deepEqual([asked.result.reasons[0].keys, asked.result.reasons[0].paths], [[T.E.key], [`${folderOf('E')}/task.md`]], show(asked));
    // 멈춰도 심사한 결과는 알린다. D는 통과했지만 후보를 만들지 않았다.
    assert.deepEqual([stateOf(asked, 'A'), stateOf(asked, 'D')], [['queued', 'root-overlap'], ['queued']], show(asked));
    await noSpace(ctx);
    assert.equal(fs.existsSync(integrationsFolder(ctx)), false);
    const shared = await start(ctx, { rootWork: work({ contracts: ['API:Shared'] }) });
    waiting(shared);
    assert.deepEqual([stateOf(shared, 'A'), stateOf(shared, 'D')], [['queued', 'root-overlap'], ['queued', 'root-overlap']], show(shared));
    assert(lower(reasonOf(shared, 'A').paths).includes('src/a.js'), show(shared));
    // 겹친 공유 계약은 양쪽 표기를 모두 둔다.
    assert.deepEqual([taskIds(reasonOf(shared, 'D').keys), [...new Set(lower(reasonOf(shared, 'D').values))]], [['P01-T05'], ['api:shared']], show(shared));
    await noSpace(ctx);

    // 겹치지 않는 결과는 이어서 통합한다. 검증하는 동안 루트의 관문 쓰기가 된다.
    const first = candidateOf(await start(ctx, { rootWork: work() }), 'D');
    const topic = path.join(fx.requests, `w${++fx.counter}.md`);
    put(topic, '# Topic\n');
    const written = await cli(['write', project, requestFile({ version: 1, operationId: id(), workspaceId: ctx.rootId, kind: 'wiki',
      generation: registryOf(project).generation, session: null, replaces: null, task: null,
      files: [{ path: 'wiki/topic.md', before: null, after: hash(fs.readFileSync(topic)), source: topic }], folders: [], history: null })]);
    assert.equal(written.result.status, 'applied', show(written));
    stoppedBy(await integrate(project, finishRequest(first)), 1, 'blocked', 'root-scope');
    assert.deepEqual([await tipOf(ctx), recordOf(ctx, first.resultId).attempt.verdict], [ctx.baseOid, null]);
    await accept(ctx, first, { rootWork: work() });
    assert.equal(await tipOf(ctx), d);

    // 루트의 새 파일이 결과의 폴더 자리를 차지하거나, 결과의 파일 자리에 루트가 폴더를 만들었어도 겹친다.
    fs.rmSync(path.join(project, 'Src'), { recursive: true });
    for (const file of ['src', 'src/a.js/inner.txt']) {
      put(path.join(project, ...file.split('/')), 'root draft\n');
      const crossed = await start(ctx, { task: 'A', rootWork: work() });
      waiting(crossed);
      assert.deepEqual([stateOf(crossed, 'A'), reasonOf(crossed, 'A').paths], [['queued', 'root-overlap'], [file]], show(crossed));
      fs.rmSync(path.join(project, 'src'), { recursive: true });
    }
    // 배정 밖 Task가 읽는 파일을 바꾸는 결과도 기다린다. 검증하는 동안 겹치는 파일이 생기면 반영하지 않는다.
    const reading = await start(ctx, { rootWork: work({ reads: ['src/'] }) });
    waiting(reading);
    assert.deepEqual([stateOf(reading, 'A'), taskIds(reasonOf(reading, 'A').keys)], [['queued', 'root-overlap'], ['P01-T05']], show(reading));
    const second = candidateOf(await start(ctx, { rootWork: work() }), 'A');
    put(path.join(project, 'src', 'a.js'), 'root draft\n');
    const late = await integrate(project, finishRequest(second, 'passed', { rootWork: work() }));
    assert.deepEqual([late.exit, late.result.status, stateOf(late, 'A')], [1, 'held', ['queued', 'root-overlap']], show(late));
    assert.deepEqual([await tipOf(ctx), read(path.join(project, 'src', 'a.js'))], [d, 'root draft\n']);
    fs.rmSync(path.join(project, 'src'), { recursive: true });
    await accept(ctx, candidateOf(await start(ctx, { rootWork: work() }), 'A'), { rootWork: work() });
    assert.deepEqual([await git(project, 'ls-files', '-s'), await oidOf(project, 'HEAD'), await branchOf(project), await oidOf(project, 'main')],
      [index, head, 'main', head]);
    assert.equal(read(path.join(project, 'notes.txt')), 'staged by the user\n');
  });

  test('an interrupted request is finished by the same or the next request, and every result lands once', async () => {
    const ctx = await setup({ tasks: ['A', 'D', 'F'] });
    const { project } = ctx;
    const a = await complete(ctx, 'A');
    for (const name of ['D', 'F']) await complete(ctx, name);
    const main = await oidOf(project, 'main');
    const reached = new Set();
    /** 같은 요청을 단계마다 끊는다. 브랜치는 이전 위치나 후보에만 있다. */
    const interrupt = async (file, steps, positions) => {
      for (const step of steps) {
        await crashAt(ctx, file, step);
        reached.add(step);
        const at = await tipOf(ctx);
        assert(positions.includes(at), `${step}: ${at}`);
      }
    };
    const resume = request => integrate(project, request);

    const starting = requestFile(startRequest({ task: 'A' }));
    await interrupt(starting, ['locked', 'journal-preparing', 'pending', 'journal-prepared', 'worktree-added', 'seed-written', 'seed-placed', 'pending',
      'applied', 'space-ready', 'journal-preparing', 'journal-done', 'done'], ['', ctx.baseOid]);
    const first = candidateOf(await resume(starting), 'A');
    assert.deepEqual([first.previousOid, first.candidateOid, await oidOf(first.path, 'HEAD')], [ctx.baseOid, a, a]);
    const finishing = requestFile(finishRequest(first));
    await interrupt(finishing, ['locked', 'pending', 'journal-prepared', 'branch-moved', 'journal-preparing', 'closed', 'done'], [ctx.baseOid, a]);
    const finished = await resume(finishing);
    assert.deepEqual([finished.exit, finished.result.status, await tipOf(ctx)], [0, 'integrated', a], show(finished));

    // 후보를 기록하고 공간을 옮기기 전에 끊기면 같은 요청이 옮긴다. 판정을 기록하고 끊기면 다음 start가 반영을 마친다.
    const second = requestFile(startRequest({ task: 'D' }));
    await interrupt(second, ['recorded'], [a]);
    const d = candidateOf(await resume(second), 'D');
    assert.equal(await oidOf(d.path, 'HEAD'), d.candidateOid);
    const judged = requestFile(finishRequest(d));
    await interrupt(judged, ['verdict-recorded'], [a]);
    const settled = await start(ctx, { task: 'D' });
    assert.deepEqual([settled.exit, settled.result.status, stateOf(settled, 'D'), await tipOf(ctx)], [0, 'none', ['integrated'], d.candidateOid], show(settled));
    const repeated = await integrate(project, judged);
    assert.deepEqual([repeated.exit, repeated.result.status], [0, 'integrated'], show(repeated));

    // 브랜치를 옮긴 뒤 끊기면 다음 요청은 기록만 마친다. 그때 보낸 실패 판정은 쓰지 않는다.
    const f = candidateOf(await start(ctx, { task: 'F' }), 'F');
    await interrupt(requestFile(finishRequest(f)), ['branch-moved'], [f.candidateOid]);
    const tooLate = await resume(finishRequest(f, 'failed'));
    assert.deepEqual([tooLate.exit, tooLate.result.status, recordOf(ctx, f.resultId).attempt.verdict], [0, 'integrated', 'passed'], show(tooLate));
    const last = await start(ctx);
    assert.deepEqual([last.exit, last.result.status, ['A', 'D', 'F'].map(name => stateOf(last, name))],
      [0, 'none', [['integrated'], ['integrated'], ['integrated']]], show(last));
    assert.deepEqual([...reached].sort(), ['applied', 'branch-moved', 'closed', 'done', 'journal-done', 'journal-prepared', 'journal-preparing', 'locked',
      'pending', 'recorded', 'seed-placed', 'seed-written', 'space-ready', 'verdict-recorded', 'worktree-added']);
    assert.deepEqual((await git(project, 'rev-list', '--first-parent', `${ctx.baseOid}..${ctx.integration.branch}`)).trim().split('\n'),
      [f.candidateOid, d.candidateOid, a]);
    assert.equal(await oidOf(project, 'main'), main);
    assertSettled(ctx);
  });

  test('a task completed again without a commit still brings its earlier commits, and never overtakes a later fix', async () => {
    const ctx = await setup({ tasks: ['D', 'F', 'Q'] });
    const { project } = ctx;
    const worker = ctx.pathOf('D');
    // D: 수집하기 전에 커밋 없이 다시 완료했다. 앞 완료의 커밋은 수신하지 않았으므로 빠뜨리지 않고 확인받는다.
    const d = await complete(ctx, 'D', { collected: false });
    await record(ctx, 'D', null);
    const asked = await start(ctx, { task: 'D' });
    waiting(asked);
    assert.deepEqual([stateOf(asked, 'D'), reasonOf(asked, 'D').values], [['held', 'unapproved-commit'], [d]], show(asked));
    // 확인한 커밋이 바꾼 경로도 루트의 작업과 비교한다.
    const old = { resultId: rowOf(asked, 'D').resultId, paths: [], commits: [d] };
    put(path.join(project, 'src', 'd.js'), 'root draft\n');
    const drafted = await start(ctx, { task: 'D', confirmed: old });
    waiting(drafted);
    assert.deepEqual([stateOf(drafted, 'D'), reasonOf(drafted, 'D').paths], [['queued', 'root-overlap'], ['src/d.js']], show(drafted));
    fs.rmSync(path.join(project, 'src'), { recursive: true });
    const first = candidateOf(await start(ctx, { task: 'D', confirmed: old }), 'D');
    assert.equal(first.targetOid, d);

    // 검증하는 동안 D를 다시 완료했다. 앞 결과를 받을 때 시계가 한 시간 빨랐어도 뒤에 받은 결과를 심사한다. 검증한 후보는 반영하지 않고, 앞
    // 결과에 받은 확인은 새 결과에 쓰지 않는다.
    const receipt = path.join(project, '.memory', 'worktrees', 'receipts', `${first.resultId}.json`);
    const ahead = new Date(Math.floor(Date.now() / 1000) * 1000 + 3600000).toISOString().replace('.000Z', '+00:00');
    put(receipt, JSON.stringify({ ...JSON.parse(read(receipt)), receivedAt: ahead }, null, 2) + '\n');
    await complete(ctx, 'D');
    const replaced = await integrate(project, finishRequest(first));
    assert.deepEqual([replaced.exit, replaced.result.status, stateOf(replaced, 'D')], [1, 'held', ['held', 'record-changed']], show(replaced));
    assert.equal(await tipOf(ctx), ctx.baseOid);
    const stale = await start(ctx, { task: 'D', confirmed: old });
    stoppedBy(stale, 1, 'blocked', 'confirmed-changed');
    assert.deepEqual(stale.result.reasons[0].keys, [T.D.key]);
    const newer = await start(ctx, { task: 'D' });
    waiting(newer);
    assert.deepEqual(reasonOf(newer, 'D').values, [d], show(newer));
    await accept(ctx, candidateOf(await start(ctx, { task: 'D', confirmed: { ...old, resultId: rowOf(newer, 'D').resultId } }), 'D'));

    // 수신한 커밋을 고쳐 쓰고 그 위에서 기준 브랜치를 손으로 병합한 뒤 커밋 없이 다시 완료했다. 사라진 커밋을 알리고, 확인한 병합까지 넣는다.
    const vanished = await complete(ctx, 'D');
    await git(worker, 'commit', '-q', '--amend', '--no-edit', '--date', '2026-01-03T00:00:00+0000');
    const rewritten = await oidOf(worker, 'HEAD');
    await commitOther(project, 'notes.txt', 'by the user\n');
    await git(worker, 'merge', '-q', '--no-ff', '-m', 'take main', 'main');
    put(path.join(worker, 'merged.txt'), 'added while merging\n');
    await git(worker, 'add', 'merged.txt');
    await git(worker, 'commit', '-q', '--amend', '--no-edit');
    const merge = await oidOf(worker, 'HEAD');
    await record(ctx, 'D', null);
    const lost = await start(ctx, { task: 'D' });
    waiting(lost);
    assert.deepEqual([rowOf(lost, 'D').state, ...rowOf(lost, 'D').reasons.map(({ code, values }) => [code, values])],
      ['held', ['commit-changed', [vanished]], ['unapproved-commit', [rewritten]]], show(lost));
    const confirmed = { resultId: rowOf(lost, 'D').resultId, paths: [], commits: [vanished, rewritten, merge] };
    put(path.join(project, 'merged.txt'), 'root draft\n');
    const merged = await start(ctx, { task: 'D', confirmed });
    waiting(merged);
    assert.deepEqual([stateOf(merged, 'D'), reasonOf(merged, 'D').paths], [['queued', 'root-overlap'], ['merged.txt']], show(merged));
    fs.rmSync(path.join(project, 'merged.txt'));
    const second = candidateOf(await start(ctx, { task: 'D' }), 'D');
    assert.equal(second.targetOid, merge);
    // 검증하는 동안 브랜치에서 그 병합을 빼면 결과는 같아도 통합할 커밋이 달라진다.
    const moveBranch = to => git(project, 'update-ref', `refs/heads/${ctx.spaceOf('D').branch}`, to);
    await moveBranch(rewritten);
    const moved = await integrate(project, finishRequest(second));
    assert.deepEqual([moved.exit, moved.result.status, stateOf(moved, 'D')], [1, 'held', ['held', 'record-changed']], show(moved));
    await moveBranch(merge);
    await accept(ctx, candidateOf(await start(ctx, { task: 'D' }), 'D'));
    assert.equal(await contains(project, merge, ctx.integration.branch), true);

    // F를 수집하기 전에 후속 Q를 완료하고 F를 다시 완료했다. 서로 기다리지 않고 수신하지 않은 앞 커밋만 확인받는다. 확인은 지정한 Task에만 쓴다.
    const early = await complete(ctx, 'F', { collected: false });
    const q = await complete(ctx, 'Q');
    const f = await complete(ctx, 'F');
    const knot = await start(ctx, { task: 'F' });
    const forF = await start(ctx, { task: 'F', confirmed: { resultId: rowOf(knot, 'F').resultId, paths: [], commits: [early] } });
    for (const [out, ...own] of [[knot, 'after-held', 'unapproved-commit'], [forF, 'after-held']]) {
      waiting(out);
      assert.deepEqual([stateOf(out, 'Q'), reasonOf(out, 'Q').values, stateOf(out, 'F'), taskIds(rowOf(out, 'F').reasons[0].keys)],
        [['held', 'unapproved-commit'], [early], ['held', ...own], ['P01-T09']], show(out));
    }
    const follower = candidateOf(await start(ctx, { task: 'Q', confirmed: { resultId: rowOf(knot, 'Q').resultId, paths: [], commits: [early] } }), 'Q');
    assert.equal(follower.targetOid, q);
    // q의 검증이 실패했고 F의 새 커밋이 원인을 고쳤다. 커밋 없이 다시 완료한 Q는 실패한 커밋을 되풀이하지 않고 F와 함께 들어간다.
    assert.equal((await integrate(project, finishRequest(follower, 'failed'))).result.status, 'held');
    await record(ctx, 'Q', null);
    const shared = await start(ctx, { task: 'Q' });
    const both = candidateOf(shared, 'F');
    assert.equal(both.targetOid, f);
    // 검증하는 동안 F도 커밋 없이 다시 완료했고, 사용자는 Q에 F의 커밋까지 확인했다. 두 결과가 같은 커밋을 통합하므로 서로 기다리지 않는다.
    await record(ctx, 'F', null);
    const confirmedTwo = { resultId: rowOf(shared, 'Q').resultId, paths: [], commits: [early, f] };
    const same = candidateOf(await start(ctx, { task: 'Q', confirmed: confirmedTwo, replaces: both.attempt }), 'Q');
    assert.equal(same.targetOid, f);
    await accept(ctx, same);
    assert.equal(await contains(project, q, ctx.integration.branch), true);
    const end = await start(ctx);
    assert.deepEqual([end.exit, end.result.status, ['D', 'F', 'Q'].map(name => stateOf(end, name))],
      [0, 'none', [['integrated'], ['not-required'], ['integrated']]], show(end));
  });

  test('a task that comes along with a later commit is still checked, and its hold ends once that commit is in', async () => {
    const ctx = await setup({ tasks: ['B', 'C', 'Y', 'D'] });
    const { project } = ctx;
    // C를 선행 B보다 먼저 완료했다. C만 먼저 넣지도, 서로 끝없이 기다리지도 않는다. B의 trailer가 있는 병합 커밋도, 본문에만 B를 적은 커밋도 B의 앞
    // 완료가 아니다.
    await commitOther(project, 'notes.txt', 'by the user\n');
    await git(ctx.pathOf('C'), 'merge', '-q', '--no-ff', '-m', 'take main', '-m', trailersOf('B'), 'main');
    const c = await complete(ctx, 'C', { body: `Before ${T.B.key.taskId}.` });
    const b = await complete(ctx, 'B');
    const reversed = await start(ctx, { task: 'B' });
    waiting(reversed);
    assert.deepEqual([stateOf(reversed, 'C'), taskIds(reasonOf(reversed, 'C').keys), stateOf(reversed, 'B'), taskIds(reasonOf(reversed, 'B').keys)],
      [['held', 'after-missing'], ['P01-T02'], ['held', 'after-held'], ['P01-T03']], show(reversed));
    // C를 B 뒤에 커밋 없이 다시 완료하면 B와 함께 들어간다. 그때도 C의 설계와, C에 배정한 공유 계약을 본다.
    await record(ctx, 'C', null);
    const design = read(taskFile(project, 'C'));
    put(taskFile(project, 'C'), redesign(design));
    const stale = await start(ctx, { task: 'B' });
    waiting(stale);
    assert.deepEqual([stateOf(stale, 'B'), taskIds(reasonOf(stale, 'B').keys)], [['held', 'contract-changed'], ['P01-T03']], show(stale));
    put(taskFile(project, 'C'), design);
    // C의 결과 기록이 받은 것과 달라도 C를 빼고 B만 넣지 않는다.
    const outbox = path.join(ctx.pathOf('C'), '.memory', 'worktrees', 'outbox');
    const [result] = fs.readdirSync(outbox).map(name => path.join(outbox, name)).filter(file => JSON.parse(read(file)).commitOid === null);
    const written = read(result);
    put(result, `${written}\n`);
    const altered = await start(ctx, { task: 'B' });
    waiting(altered);
    assert.deepEqual([stateOf(altered, 'C'), stateOf(altered, 'B'), taskIds(reasonOf(altered, 'B').keys)],
      [['held', 'record-changed'], ['held', 'after-held'], ['P01-T03']], show(altered));
    put(result, written);
    put(taskFile(project, 'E'), taskDoc('E', { status: 'in_progress' }));
    put(path.join(project, '.memory', 'current.md'), `# Current Context\n\n## Active Task\n\n- [E](./${folderOf('E')}/task.md)\n`);
    const rootWork = [{ key: T.E.key, writes: ['docs/'], reads: [], contracts: ['api:gamma'] }];
    const shared = await start(ctx, { task: 'B', rootWork });
    waiting(shared);
    assert.deepEqual([stateOf(shared, 'B'), taskIds(reasonOf(shared, 'B').keys)], [['queued', 'root-overlap'], ['P01-T05']], show(shared));
    put(path.join(project, '.memory', 'current.md'), idleCurrent);
    const first = candidateOf(await start(ctx, { task: 'C' }), 'B');
    assert.deepEqual([first.targetOid, await contains(project, c, first.candidateOid)], [b, true]);
    await accept(ctx, first);

    // C의 새 커밋 위에 Y가 쌓였다. 계획의 선행이 아니어도 C가 먼저다.
    const c2 = await complete(ctx, 'C', { extra: { 'extra/c.txt': 'not declared\n' } });
    const y = await complete(ctx, 'Y');
    const stacked = await start(ctx, { task: 'Y' });
    waiting(stacked);
    assert.deepEqual([stateOf(stacked, 'C'), stateOf(stacked, 'Y'), taskIds(reasonOf(stacked, 'Y').keys)],
      [['held', 'out-of-scope'], ['held', 'after-held'], ['P01-T03']], show(stacked));
    // C가 변경을 커밋하지 않고 다시 완료했다. Y는 C를 기다리지 않고, 앞서 수신한 C의 커밋을 C에 배정한 범위로 심사한다.
    await record(ctx, 'C', null, { reason: '사용자 지시로 커밋하지 않았다.', policy: 'none' });
    const alone = await start(ctx);
    waiting(alone);
    assert.deepEqual([stateOf(alone, 'C'), stateOf(alone, 'Y'), reasonOf(alone, 'Y').paths], [['held', 'no-commit'], ['held', 'out-of-scope'], ['extra/c.txt']],
      show(alone));
    // C를 코드 변경 없이 다시 완료하면 앞 커밋이 후보가 된다.
    await record(ctx, 'C', null);
    const wide = await start(ctx, { task: 'C' });
    const second = candidateOf(await start(ctx, { task: 'C', confirmed: { resultId: rowOf(wide, 'C').resultId, paths: ['extra/c.txt'], commits: [] } }), 'C');
    assert.equal(second.targetOid, c2);
    assert.equal((await integrate(project, finishRequest(second, 'failed'))).result.status, 'held');
    // 다만 C의 결과 기록이 받은 것과 다르거나 없으면 Y도 후보가 되지 않고 C의 사유를 알린다. 보류된 C의 행에는 검증 실패만 보인다.
    const later = outboxFile(ctx, 'C', second.resultId);
    const intact = read(later);
    for (const damage of [() => put(later, `${intact}\n`), () => fs.rmSync(later)]) {
      damage();
      const unsure = await start(ctx, { task: 'Y' });
      waiting(unsure);
      assert.deepEqual([stateOf(unsure, 'Y'), taskIds(reasonOf(unsure, 'Y').keys)], [['held', 'record-changed'], ['P01-T03']], show(unsure));
    }
    put(later, intact);
    // 받지 않은 C의 커밋이 그 위에 더 있을 때도 그렇다.
    const unknown = await commitTask(ctx.pathOf('C'), 'C');
    const early = await start(ctx, { task: 'Y' });
    waiting(early);
    assert.deepEqual([stateOf(early, 'Y'), taskIds(reasonOf(early, 'Y').keys), reasonOf(early, 'Y').values],
      [['held', 'unapproved-commit'], ['P01-T03'], [unknown]], show(early));
    await git(ctx.pathOf('C'), 'reset', '-q', '--hard', y);
    // 검증에 실패한 C의 보류는 그 위에 쌓인 Y를 막지 않고, C에 확인한 경로는 Y와 함께 들어갈 때도 쓴다. 커밋이 들어가면 C의 보류도 끝난다.
    const third = candidateOf(await start(ctx, { task: 'Y' }), 'Y');
    assert.equal(third.targetOid, y);
    await accept(ctx, third);
    const end = await start(ctx);
    assert.deepEqual([end.exit, end.result.status, ['B', 'C', 'Y'].map(name => stateOf(end, name))],
      [0, 'none', [['integrated'], ['not-required'], ['integrated']]], show(end));
  });

  test('a verdict counts only for the candidate it was given for, and one attempt never opens in two batches', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const { project } = ctx;
    const other = await reserve({ project, rootId: ctx.rootId, tasks: ['F', 'N'] });
    const a = await complete(ctx, 'A');
    await complete(other, 'F');
    const { path: spot, branch } = ctx.integration;
    // 시도를 기록한 뒤 통합 공간을 옮기지 못했다. 다른 묶음에서 같은 시도를 또 열지 않고, 같은 요청이 이어 간다.
    const request = requestFile(startRequest());
    const lock = path.join(project, '.git', 'worktrees', path.basename(spot), 'index.lock');
    const stuck = await integrateWith(ctx, request, { step: 'recorded', put: lock });
    batchStopped(stuck, ctx, 'candidate-failed');
    assert.deepEqual([stuck.result.batches.length, stuck.result.results.some(row => row.batchId === other.batchId)], [1, false], show(stuck));
    fs.rmSync(lock);
    // 그사이 통합 공간에 새 파일이 생겼으면 그 공간을 후보로 옮기지 않는다.
    const stray = path.join(spot, 'stray.txt');
    put(stray, 'stray\n');
    assert.deepEqual(batchStopped(await integrate(project, request), ctx, 'space-changed').paths, [spot, stray]);
    fs.rmSync(stray);
    const first = candidateOf(await integrate(project, request), 'A');

    // 같은 이름의 근거가 다른 내용으로 있으면 덮지 않는다.
    const passing = finishRequest(first), failing = finishRequest(first, 'failed');
    const evidenceOf = candidate => path.join(integrationsFolder(ctx), 'evidence', `${candidate.attempt}.md`);
    put(evidenceOf(first), 'from someone else\n');
    stoppedBy(await integrate(project, passing), 1, 'blocked', 'external-change');
    assert.equal(read(evidenceOf(first)), 'from someone else\n');
    fs.rmSync(evidenceOf(first));
    // 통과를 기록했지만 통합 브랜치를 옮기지 못했다. 그 뒤의 판정이 실패면 반영하지 않고, 닫은 시도의 판정은 바뀌지 않는다.
    const elsewhere = path.join(fx.base, `other${++fx.counter}`);
    await git(project, 'worktree', 'add', '-q', elsewhere, branch);
    batchStopped(await integrate(project, passing), ctx, 'branch-in-use');
    await git(project, 'worktree', 'remove', elsewhere);
    for (const again of [failing, passing]) {
      const out = await integrate(project, again);
      assert.deepEqual([out.exit, out.result.status, stateOf(out, 'A'), await tipOf(ctx)], [1, 'held', ['held', 'validation-failed'], ctx.baseOid], show(out));
      const stored = recordOf(ctx, first.resultId);
      assert.equal(stored.attempt.verdict, 'failed');
      assertEvidence(ctx, stored, failing);
    }

    // 판정을 기록하는 사이에 통합 브랜치가 밖에서 움직였으면 옮기지 않는다.
    const second = candidateOf(await start(ctx, { task: 'A' }), 'A');
    const passed = requestFile(finishRequest(second));
    const foreign = await plumbCommit(project, ctx.baseOid, { 'x.txt': 'outside\n' }, ctx.baseOid, 'outside');
    const move = ['-C', project, 'update-ref', `refs/heads/${branch}`, foreign];
    batchStopped(await integrateWith(ctx, passed, { step: 'verdict-recorded', git: move }), ctx, 'position-changed');
    assert.equal(await tipOf(ctx), foreign);
    await git(project, 'update-ref', `refs/heads/${branch}`, ctx.baseOid);
    // 반영하기 전에 Git이 그 커밋을 읽지 못하면 통과한 시도를 버리지 않는다.
    const restore = await hideTree(project, a);
    const unread = batchStopped(await integrate(project, passed), ctx, 'git-error');
    assert.deepEqual([taskIds(unread.keys), unread.values, await tipOf(ctx)], [['P01-T01'], [a], ctx.baseOid], JSON.stringify(unread));
    restore();
    const done = await integrate(project, passed);
    assert.deepEqual([done.exit, done.result.status, await tipOf(ctx)], [0, 'integrated', a], show(done));
    assertSettled(ctx);
    // 통합 기록이 기준 커밋에서 한 줄로 이어지지 않으면 통합 위치를 알 수 없어 멈춘다.
    const chained = path.join(integrationsFolder(ctx), `${second.resultId}.json`);
    put(chained, JSON.stringify({ ...JSON.parse(read(chained)), previousOid: foreign }));
    assert.deepEqual(batchStopped(await start(ctx, { task: 'D' }), ctx, 'position-changed').values, [ctx.baseOid]);
  });

  test('a rejection closes its attempt even while the batch is stopped, unless the branch has moved or cannot be known', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const { project, baseOid } = ctx;
    const { branch } = ctx.integration;
    const a = await complete(ctx, 'A');
    const setRef = (name, oid) => git(project, 'update-ref', `refs/heads/${name}`, oid);
    const evidenceOf = candidate => path.join(integrationsFolder(ctx), 'evidence', `${candidate.attempt}.md`);
    const foreign = await plumbCommit(project, baseOid, { 'x.txt': 'outside\n' }, baseOid, 'outside');
    const orphan = await plumbCommit(project, baseOid, {}, [], 'another history');
    /** 배정이 승인한 것과 달라지게 한다. 되돌리는 함수를 돌려준다. */
    const alterAssignment = () => {
      const file = path.join(project, '.memory', 'worktrees', 'registry.json'), text = read(file);
      const [{ proposalHash }] = JSON.parse(text).batches;
      put(file, swap(text, proposalHash, hash(proposalHash)));
      return () => put(file, text);
    };
    /** 통과를 기록했지만, 다른 작업 트리가 통합 브랜치를 쓰고 있어 반영하지 못한 시도다. */
    const passedOnly = async () => {
      const candidate = candidateOf(await start(ctx, { task: 'A' }), 'A');
      const elsewhere = path.join(fx.base, `other${++fx.counter}`);
      await git(project, 'worktree', 'add', '-q', elsewhere, branch);
      batchStopped(await integrate(project, finishRequest(candidate)), ctx, 'branch-in-use');
      await git(project, 'worktree', 'remove', elsewhere);
      return candidate;
    };
    /** 판정을 기록하고 시도를 닫았는지, 묶음을 되돌린(restore) 뒤의 start가 앞의 통과로 반영하지 않는지 본다. stopped는 함께 알린 묶음 사유다. */
    const rejected = async (candidate, verdict, { stopped = [], extra = [], restore } = {}) => {
      const request = finishRequest(candidate, verdict);
      const out = await integrate(project, request);
      const state = ['held', `validation-${verdict}`, ...extra];
      assert.deepEqual([out.exit, out.result.status, stateOf(out, 'A'), out.result.batches.flatMap(item => codes(item.reasons))],
        [1, 'held', state, stopped], show(out));
      await restore?.();
      const next = await start(ctx);
      waiting(next);
      const stored = recordOf(ctx, candidate.resultId);
      assert.deepEqual([stateOf(next, 'A'), stored.state, stored.attempt.verdict, stored.candidateOid, await tipOf(ctx)],
        [state, 'held', verdict, null, baseOid], show(next));
      return { out, stored, request };
    };

    // 통과를 기록한 뒤 통합 브랜치가 밖에서 움직여 묶음이 멈췄다.
    const first = await passedOnly();
    await setRef(branch, foreign);
    const moved = await rejected(first, 'failed', { stopped: ['position-changed'], restore: () => setRef(branch, baseOid) });
    assertEvidence(ctx, moved.stored, moved.request);
    // 기준 브랜치가 배정한 커밋을 벗어나 멈췄다. 통과를 기록한 적이 없는 시도도 같다. 옮긴 것이 없으므로 배정이 승인한 것과 달라 멈췄을 때도 기록한다.
    const second = candidateOf(await start(ctx, { task: 'A' }), 'A');
    await setRef('main', orphan);
    // 멈춘 묶음에 보낸 통과는 기록하지 않는다.
    batchStopped(await integrate(project, finishRequest(second)), ctx, 'base-changed');
    assert.equal(recordOf(ctx, second.resultId).attempt.verdict, null);
    await rejected(second, 'undecided', { stopped: ['base-changed'], restore: () => setRef('main', baseOid) });
    // 근거를 둘 자리에 폴더가 있으면 건드리지 않고 판정만 기록한다.
    const open = candidateOf(await start(ctx, { task: 'A' }), 'A');
    const mine = path.join(evidenceOf(open), 'mine.txt');
    put(mine, 'user file\n');
    await rejected(open, 'failed', { stopped: ['assignment-changed'], extra: ['external-change'], restore: alterAssignment() });
    assert.equal(read(mine), 'user file\n');
    // 기록한 근거 파일이 밖에서 바뀌었다. 그 파일은 덮지 않고 판정만 기록한다.
    const third = await passedOnly();
    put(evidenceOf(third), 'changed by someone else\n');
    const { out, stored } = await rejected(third, 'failed', { extra: ['external-change'] });
    assert.deepEqual([rowOf(out, 'A').reasons[1].paths, stored.evidence, read(evidenceOf(third))],
      [[`worktrees/integrations/evidence/${third.attempt}.md`], null, 'changed by someone else\n']);

    // 통과를 기록했으면 배정이 승인한 것과 달라 통합 브랜치를 알 수 없을 때 이미 옮겼을 수 있다. 시도를 열어 두고, 되돌린 뒤 다시 보낸 판정을 기록한다.
    const fourth = await passedOnly();
    const repair = alterAssignment();
    batchStopped(await integrate(project, finishRequest(fourth, 'failed')), ctx, 'assignment-changed');
    assert.equal(recordOf(ctx, fourth.resultId).attempt.verdict, 'passed');
    repair();
    // Git이 통합 브랜치나 그 이력(부모 커밋이 없는 커밋)을 읽지 못할 때도 그렇다. 브랜치가 없는 것과 다르다.
    const refFile = path.join(project, '.git', 'refs', 'heads', ...branch.split('/'));
    const absent = hash(foreign).slice(0, foreign.length), source = path.join(fx.base, `commit${++fx.counter}`);
    put(source, (await git(project, 'cat-file', 'commit', foreign)).replace(/^parent .*$/m, `parent ${absent}`));
    const severed = (await git(project, 'hash-object', '-t', 'commit', '-w', '--no-filters', source)).trim();
    for (const text of ['broken\n', `${absent}\n`, `${severed}\n`]) {
      put(refFile, text);
      batchStopped(await integrate(project, finishRequest(fourth, 'failed')), ctx, 'position-changed');
      assert.equal(recordOf(ctx, fourth.resultId).attempt.verdict, 'passed');
    }
    // 브랜치가 없어도 브랜치 목록을 읽지 못하면 없는 것을 확인하지 못한 것이다.
    fs.rmSync(refFile);
    await setRef('main', orphan);
    batchStopped(await integrateWith(ctx, finishRequest(fourth, 'failed'), { trace: true, answer: ['for-each-ref', 128, ''] }), ctx, 'base-changed');
    assert.equal(recordOf(ctx, fourth.resultId).attempt.verdict, 'passed');
    await setRef('main', baseOid);
    await rejected(fourth, 'failed', { stopped: ['position-changed'], restore: () => setRef(branch, baseOid) });

    // 통합 브랜치를 이미 옮긴 뒤에는 묶음이 멈춰 있어도 그 판정을 쓰지 않는다. 묶음이 풀리면 반영한 기록을 마친다. 참조 폴더 이름의 대소문자가 달라졌거나
    // (Git이 그 이름으로 옮겨 적은 뒤까지) 폴더를 읽지 못해 Git의 브랜치 목록에서 말없이 빠져도 브랜치가 없는 것으로 보지 않는다.
    const fifth = candidateOf(await start(ctx, { task: 'A' }), 'A');
    await crashAt(ctx, requestFile(finishRequest(fifth)), 'branch-moved');
    await setRef('main', orphan);
    const heads = path.join(project, '.git', 'refs', 'heads'), folder = path.join(heads, 'prj'), renamed = path.join(heads, 'PRJ');
    const packed = path.join(project, '.git', 'packed-refs'), copied = path.join(fx.base, `heads${++fx.counter}`);
    assert.equal(fs.existsSync(packed), false);
    fs.cpSync(heads, copied, { recursive: true });
    const pack = async () => {
      fs.renameSync(folder, renamed);
      await git(project, 'pack-refs', '--all');
    };
    const unpack = () => {
      for (const target of [packed, renamed]) fs.rmSync(target, { recursive: true, force: true });
      fs.cpSync(copied, heads, { recursive: true });
    };
    for (const [hide, restore] of [[() => {}, () => {}], [() => fs.renameSync(folder, renamed), () => fs.renameSync(renamed, folder)], [pack, unpack],
      ...process.platform === 'win32' ? [] : [[() => fs.chmodSync(folder, 0), () => fs.chmodSync(folder, 0o700)]]]) {
      await hide();
      try { batchStopped(await integrate(project, finishRequest(fifth, 'failed')), ctx, 'base-changed'); }
      finally { restore(); }
      assert.deepEqual([recordOf(ctx, fifth.resultId).attempt.verdict, await tipOf(ctx)], ['passed', a]);
    }
    await setRef('main', baseOid);
    const last = await start(ctx);
    assert.deepEqual([last.exit, last.result.status, stateOf(last, 'A'), await tipOf(ctx)], [0, 'none', ['integrated'], a], show(last));
    assertSettled(ctx);
  });

  test('a hold on a task completed again without a commit ends once it is confirmed or its commit is in, and stays its own', async () => {
    const ctx = await setup({ tasks: ['A', 'B', 'C', 'Y', 'D', 'F', 'Q'] });
    const { project } = ctx;
    await commitOther(project, 'notes.txt', 'by the user\n');
    // Y는 선행이 아닌 C의 커밋과, 그 뒤에 사용자가 다른 파일을 넣어 병합한 커밋, 그대로 병합한 커밋 위에 있다.
    const worker = ctx.pathOf('B');
    await complete(ctx, 'B');
    await complete(ctx, 'C');
    await git(worker, 'merge', '-q', '--no-ff', '--no-commit', 'main');
    put(path.join(worker, 'merged.txt'), 'added while merging\n');
    await git(worker, 'add', 'merged.txt');
    await git(worker, 'commit', '-q', '-m', 'take main and more');
    const hand = await oidOf(worker, 'HEAD');
    const main = await commitOther(project, 'more.txt', 'by the user\n');
    await git(worker, 'merge', '-q', '--no-ff', '-m', 'take main again', 'main');
    await complete(ctx, 'Y');
    // D는 두 번 완료한 뒤 커밋 없이 다시 완료했다. F는 받은 커밋을 브랜치에서 빼고 커밋 없이 다시 완료했고, 그 위에서 Q를 완료했다.
    const early = await complete(ctx, 'D');
    const d = await complete(ctx, 'D');
    await record(ctx, 'D', null);
    const dropped = await complete(ctx, 'F');
    await git(ctx.pathOf('F'), 'reset', '-q', '--hard', 'HEAD~1');
    await record(ctx, 'F', null);
    const q = await complete(ctx, 'Q');
    // A는 받은 커밋을 고쳐 쓰고 고친 커밋으로 다시 완료했다.
    const space = ctx.pathOf('A');
    await complete(ctx, 'A');
    await git(space, 'commit', '-q', '--amend', '--no-edit', '--date', '2026-01-03T00:00:00+0000');
    const a = await oidOf(space, 'HEAD');
    await record(ctx, 'A', a);

    // C를 기다리는 동안에는 Y의 이력에 든 병합을 아직 대조하지 않는다.
    await accept(ctx, candidateOf(await start(ctx, { task: 'B' }), 'B'));
    const waited = await start(ctx, { task: 'Y' });
    const c = candidateOf(waited, 'C');
    assert.deepEqual([stateOf(waited, 'Y'), taskIds(reasonOf(waited, 'Y').keys)], [['queued', 'after-pending'], ['P01-T03']], show(waited));
    await accept(ctx, c);
    const checked = await integrateWith(ctx, startRequest({ task: 'Y' }), { trace: true });
    waiting(checked);
    assert.deepEqual([stateOf(checked, 'Y'), reasonOf(checked, 'Y').values], [['held', 'unapproved-commit'], [hand]], show(checked));
    // 두 병합을 대조하는 시간은 모두 합쳐 60초다.
    const [whole, rest] = checked.calls.filter(call => call.args.includes('merge-tree')).map(call => call.timeout);
    assert(whole === 60000 && rest < whole && rest > 5000, `${whole} ${rest}`);

    // 뺀 커밋을 확인받아 통합할 것이 없게 된 결과는 확인을 기록에 남긴다. 다음 start에서도 그대로이고 후속 Q도 풀린다(아래).
    const asked = await start(ctx, { task: 'F' });
    waiting(asked);
    assert.deepEqual([stateOf(asked, 'F'), reasonOf(asked, 'F').values], [['held', 'commit-changed'], [dropped]], show(asked));
    const { resultId } = rowOf(asked, 'F');
    const settled = await start(ctx, { task: 'F', confirmed: { resultId, paths: [], commits: [dropped] } });
    assert.deepEqual([settled.exit, settled.result.status, stateOf(settled, 'F')], [0, 'none', ['not-required']], show(settled));
    const kept = recordOf(ctx, resultId);
    assert.deepEqual([kept.state, kept.reasons, kept.targetOid, kept.candidateOid, kept.affectedKeys, kept.confirmed],
      ['queued', [], null, null, [], { paths: [], commits: [dropped] }]);

    // D의 앞 커밋이 검증에서 실패했다. 그 이력을 Git이 읽지 못해도 D에만 알리고, 독립 결과는 후보가 된다. D의 기록은 바뀌지 않는다.
    const failing = candidateOf(await start(ctx, { task: 'D' }), 'D');
    assert.equal(failing.targetOid, d);
    assert.equal((await integrate(project, finishRequest(failing, 'failed'))).result.status, 'held');
    const restore = await hideObject(project, early, { broken: true });
    const partly = await start(ctx);
    restore();
    const first = candidateOf(partly, 'A');
    assert.equal(first.targetOid, a);
    assert.deepEqual([stateOf(partly, 'D'), rowOf(partly, 'D').reasons[0].values, codes(recordOf(ctx, failing.resultId).reasons), stateOf(partly, 'F')],
      [['held', 'git-error', 'validation-failed'], [d], ['validation-failed'], ['not-required']], show(partly));
    await accept(ctx, first);
    // 사용자가 D의 커밋을 기준 브랜치에 반영했다. D의 보류도 끝난다.
    const taken = { 'notes.txt': 'by the user\n', 'more.txt': 'by the user\n' };
    await git(project, 'update-ref', 'refs/heads/main', await plumbCommit(project, d, taken, [main, d], 'take D'));
    const ended = await start(ctx);
    const second = candidateOf(ended, 'Q');
    assert.deepEqual([second.targetOid, stateOf(ended, 'D'), stateOf(ended, 'F')], [q, ['not-required'], ['not-required']], show(ended));
    await accept(ctx, second);

    // 통합한 커밋과 그것으로 대체된 옛 커밋은 브랜치에 없어도 알리지 않는다.
    await git(space, 'reset', '-q', '--hard', 'HEAD~1');
    await record(ctx, 'A', null);
    const same = await start(ctx, { task: 'A' });
    assert.deepEqual([same.exit, same.result.status, stateOf(same, 'A')], [0, 'none', ['not-required']], show(same));
    // 받지 않은 A의 커밋은 trailer에 공백이 없어도, 병합 커밋이어도 찾는다. 이런 커밋이 많아져도 Git을 더 부르지 않는다.
    const trailers = trailersOf('A');
    const again = async (...args) => {
      await git(space, ...args);
      return oidOf(space, 'HEAD');
    };
    const unknown = [await again('commit', '-q', '--allow-empty', '-m', 'fix: A', '-m', trailers.replaceAll(': ', ':')),
      await again('merge', '-q', '--no-ff', '-m', 'take main', '-m', trailers, 'main')];
    const counts = [];
    for (const more of [0, 8]) {
      for (let index = 0; index < more; index++) unknown.push(await again('commit', '-q', '--allow-empty', '-m', `fix: A ${index}`, '-m', trailers));
      const out = await integrateWith(ctx, startRequest({ task: 'A' }), { trace: true });
      waiting(out);
      assert.deepEqual([stateOf(out, 'A'), reasonOf(out, 'A').values], [['held', 'unapproved-commit'], [...unknown].sort()], show(out));
      counts.push(out.calls.length);
    }
    assert.equal(counts[0], counts[1]);
    // 그 목록을 끝까지 읽지 못했으면 찾은 것이 없어도 통과시키지 않는다.
    const cut = await integrateWith(ctx, startRequest({ task: 'A' }), { trace: true, answer: [`--grep=${T.A.key.taskId}`, 128, ''] });
    waiting(cut);
    assert.deepEqual(stateOf(cut, 'A'), ['queued', 'git-error'], show(cut));
  });

  test('later commits bring the tasks completed again along with them, together with what those tasks still wait for', async () => {
    const ctx = await setup({ tasks: ['F', 'Q', 'G', 'J', 'W'], prepare: project => put(taskFile(project, 'Z'), taskDoc('Z')) });
    const { project } = ctx;
    // F와 후속 Q를 번갈아 두 번 고친 뒤, 둘 다 커밋 없이 다시 완료했다. F의 커밋만 먼저 검증하지 않고 뒤 커밋과 함께 넣는다.
    for (const name of ['F', 'Q', 'F']) await complete(ctx, name);
    const q = await complete(ctx, 'Q');
    for (const name of ['F', 'Q']) await record(ctx, name, null);
    // G를 커밋 없이 다시 완료해 J와 함께 들어간다. 그런데 G의 배정 밖 선행 Z를 다시 열었다.
    const g = await complete(ctx, 'G');
    await complete(ctx, 'J');
    await record(ctx, 'G', null);
    const w = await complete(ctx, 'W');
    put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));

    const out = await start(ctx);
    const first = candidateOf(out, 'Q');
    assert.deepEqual([first.targetOid, stateOf(out, 'F'), taskIds(reasonOf(out, 'F').keys)], [q, ['queued', 'after-pending'], ['P01-T09']], show(out));
    assert.deepEqual([stateOf(out, 'J'), taskIds(reasonOf(out, 'J').keys), stateOf(out, 'W')], [['held', 'after-missing'], ['P01-T10'], ['queued']], show(out));
    await accept(ctx, first);
    // 폴더로 배정한 Task는 그 아래의 파일을 바꿀 수 있다.
    const next = await start(ctx);
    const second = candidateOf(next, 'W');
    assert.deepEqual([second.targetOid, stateOf(next, 'F'), stateOf(next, 'Q')], [w, ['not-required'], ['integrated']], show(next));
    await accept(ctx, second);
    put(taskFile(project, 'Z'), taskDoc('Z'));
    const last = await start(ctx);
    assert.deepEqual([candidateOf(last, 'G').targetOid, stateOf(last, 'J')], [g, ['queued']], show(last));
  });

  test('a merge stopped by its time limit is remembered with the files it left, and a confirmed one is compared only briefly', async () => {
    const { ctx, hold } = await slowSetup(['A', 'S', 'D', 'W']);
    const { project } = ctx;
    const { path: spot } = ctx.integration;
    // 기준 브랜치의 새 data.slow를 A가 받아 통합했다. S는 옛 data.slow를 고쳤다. D도 고친 뒤 기준 브랜치를 손으로 병합하고 다시 완료했다.
    const main = await commitOther(project, 'data.slow', 'main\n');
    await git(ctx.pathOf('A'), 'merge', '-q', '--ff-only', 'main');
    await complete(ctx, 'A');
    await accept(ctx, candidateOf(await start(ctx), 'A'));
    const worker = ctx.pathOf('D');
    const early = await complete(ctx, 'D', { extra: { 'data.slow': 'D\n' } });
    const merge = await plumbCommit(project, early, { 'data.slow': 'main and D\n' }, [early, main], 'take main');
    await git(worker, 'merge', '-q', '--ff-only', merge);
    await complete(ctx, 'D');
    await complete(ctx, 'S');
    await complete(ctx, 'W');
    put(taskFile(project, 'E'), taskDoc('E', { status: 'in_progress' }));
    const current = path.join(project, '.memory', 'current.md'), activeE = `# Current Context\n\n## Active Task\n\n- [E](./${folderOf('E')}/task.md)\n`;
    put(current, activeE);
    const rootWork = [{ key: T.E.key, writes: ['elsewhere/'], reads: [], contracts: [] }];

    // D의 병합을 시간 안에 대조하지 못했다. 배정 밖 Task의 범위를 몰라 요청을 멈춰도 그 보류와, D의 공간에 새로 남은 파일을 기록한다.
    const old = path.join(worker, '.merge_file_old');
    put(old, 'left by another merge\n');
    put(hold, '');
    const asked = await integrateWith(ctx, startRequest(), slowMerge);
    stoppedBy(asked, 1, 'blocked', 'root-scope');
    const left = mergeFiles(worker).filter(file => file !== old);
    assert.deepEqual([stateOf(asked, 'D'), reasonOf(asked, 'D').values, reasonOf(asked, 'D').paths, left.length, stateOf(asked, 'S'), stateOf(asked, 'W')],
      [['held', 'merge-timeout'], [merge], left, 3, ['queued'], ['queued']], show(asked));
    const { resultId } = rowOf(asked, 'D');
    assert.deepEqual(recordOf(ctx, resultId).reasons, rowOf(asked, 'D').reasons);
    // 다음 start는 D를 다시 대조하지 않는다. S의 후보를 만들던 병합이 통합 공간에 파일을 남기면 다음 후보 W를 내지 않고 멈춘다.
    const stopped = await integrateWith(ctx, startRequest({ rootWork }), { ...slowMerge, trace: true });
    const files = mergeFiles(spot);
    assert.deepEqual(batchStopped(stopped, ctx, 'space-changed').paths, [spot, ...files]);
    assert.deepEqual([stateOf(stopped, 'S'), reasonOf(stopped, 'S').paths, files.length, stateOf(stopped, 'W')], [['held', 'merge-timeout'], files, 3, ['queued']],
      show(stopped));
    assert.deepEqual([mergesOf(stopped).length, codes(recordOf(ctx, rowOf(stopped, 'S').resultId).reasons)], [1, ['merge-timeout']]);
    // 드라이버가 끝난 뒤 사용자가 그 파일을 지우면 다음 후보로 간다.
    fs.rmSync(hold);
    for (const file of [old, ...left, ...files]) fs.rmSync(file);
    put(current, idleCurrent);
    const first = candidateOf(await start(ctx), 'W');
    assert.equal((await integrate(project, finishRequest(first, 'failed'))).result.status, 'held');

    // 바쁜 컴퓨터에서는 제한을 줄이지 않은 실행의 대조도 5초를 넘겨 D의 공간에 파일을 남길 수 있다. 느린 병합은 그 파일을 지우고 시작한다.
    const stall = () => {
      for (const file of mergeFiles(worker)) fs.rmSync(file);
      put(hold, '');
    };
    // 사용자가 확인한 병합은 바꾼 경로를 좁히려고만 대조하므로, 시간을 넘겨도 D를 보류하지 않고 D의 공간에 남은 파일만 알린다. 요청을 멈췄을 때도 같다.
    const known = startRequest({ task: 'D', confirmed: { resultId, paths: ['data.slow'], commits: [merge] } });
    put(current, activeE);
    stall();
    const scoped = await integrateWith(ctx, known, slowMerge);
    stoppedBy(scoped, 1, 'blocked', 'root-scope');
    assert.deepEqual([stateOf(scoped, 'D'), reasonOf(scoped, 'D').values, reasonOf(scoped, 'D').paths, mergeFiles(worker).length, recordOf(ctx, resultId).state],
      [['queued', 'merge-timeout'], [merge], mergeFiles(worker), 3, 'held'], show(scoped));
    fs.rmSync(hold);
    for (const file of mergeFiles(worker)) fs.rmSync(file);
    put(current, idleCurrent);
    // 그 대조는 짧게 제한한다. 본체의 폴더를 묻는 실행이 실패했으면 출력에 폴더가 있어도 쓰지 않고 PATH의 git을 부른다.
    const planted = path.join(fx.base, `core${++fx.counter}`);
    put(path.join(planted, process.platform === 'win32' ? 'git.exe' : 'git'), 'not a program');
    const brief = await integrateWith(ctx, known, { trace: true, answer: ['--exec-path', 1, `${planted}\n`] });
    const second = candidateOf(brief, 'D');
    const own = mergesOf(brief).filter(call => call.args.includes(early));
    assert(own.length === 1 && own[0].timeout > 0 && own[0].timeout <= 5000, JSON.stringify(own));
    // 다른 결과(S의 새 완료)의 후보를 만들지 못해 다시 심사할 때 그 대조를 되풀이하지 않는다.
    await complete(ctx, 'S');
    stall();
    const again = await integrateWith(ctx, startRequest({ rootWork, replaces: second.attempt }), { ...slowMerge, trace: true });
    batchStopped(again, ctx, 'space-changed');
    assert.deepEqual([mergesOf(again).filter(call => call.args.includes(early)).length, mergesOf(again).length, stateOf(again, 'S'), stateOf(again, 'D')],
      [1, 2, ['held', 'merge-timeout'], ['queued', 'merge-timeout']], show(again));
    fs.rmSync(hold);
    for (const file of [...mergeFiles(spot), ...mergeFiles(worker)]) fs.rmSync(file);
    // 통과를 기록하고 반영하기 전에 끊겼다. 심사한 결과를 알리기 전에 묶음이 멈춰도(다른 작업 트리가 통합 브랜치를 씀) 남은 파일은 알린다.
    const third = candidateOf(await start(ctx, { task: 'D' }), 'D');
    await crashAt(ctx, requestFile(finishRequest(third)), 'verdict-recorded');
    const elsewhere = path.join(fx.base, `other${++fx.counter}`);
    await git(project, 'worktree', 'add', '-q', elsewhere, ctx.integration.branch);
    stall();
    const inUse = await integrateWith(ctx, startRequest({ rootWork }), slowMerge);
    batchStopped(inUse, ctx, 'branch-in-use');
    assert.deepEqual([stateOf(inUse, 'D'), reasonOf(inUse, 'D').paths, mergeFiles(worker).length], [['queued', 'merge-timeout'], mergeFiles(worker), 3],
      show(inUse));
    await git(project, 'worktree', 'remove', elsewhere);
    for (const file of mergeFiles(worker)) fs.rmSync(file);
    // 통합 공간에 파일이 생겨 그 시도를 보류로 닫는다. 다른 Task를 지정했어도 D의 행이 있고, 상태와 사유는 통합 기록과 같다.
    const stray = path.join(spot, 'stray.txt');
    put(stray, 'stray\n');
    const aside = await integrateWith(ctx, startRequest({ task: 'W', rootWork }), slowMerge);
    batchStopped(aside, ctx, 'space-changed');
    assert.deepEqual([stateOf(aside, 'D'), rowOf(aside, 'D').reasons[1]?.paths, mergeFiles(worker).length, codes(recordOf(ctx, third.resultId).reasons)],
      [['held', 'candidate-changed', 'merge-timeout'], mergeFiles(worker), 3, ['candidate-changed']], show(aside));
    fs.rmSync(hold);
    for (const file of [stray, ...mergeFiles(worker)]) fs.rmSync(file);
    await crashAt(ctx, requestFile(finishRequest(candidateOf(await start(ctx, { task: 'D' }), 'D'))), 'verdict-recorded');
    stall();
    // 그사이 루트에 겹치는 변경이 생겼다. 다음 start는 그 시도와 D를 차례로 심사하지만 대조는 한 번이다. 남은 파일은 통합 기록에 두지 않는다.
    put(path.join(project, 'data.slow'), 'root draft\n');
    const twice = await integrateWith(ctx, startRequest({ rootWork }), { ...slowMerge, trace: true });
    waiting(twice);
    const [overlap, remains] = rowOf(twice, 'D').reasons;
    assert.deepEqual([stateOf(twice, 'D'), overlap.paths, remains?.paths, mergesOf(twice).length, codes(recordOf(ctx, third.resultId).reasons)],
      [['queued', 'root-overlap', 'merge-timeout'], ['data.slow'], mergeFiles(worker), 1, ['root-overlap']], show(twice));
    fs.rmSync(hold);
    put(path.join(project, 'data.slow'), 'main\n');
    for (const file of mergeFiles(worker)) fs.rmSync(file);
    // 반영하기 전에 다시 심사하면서 남은 파일도 알린다.
    const fourth = candidateOf(await start(ctx, { task: 'D' }), 'D');
    stall();
    const passed = await integrateWith(ctx, finishRequest(fourth), slowMerge);
    assert.deepEqual([passed.exit, passed.result.status, stateOf(passed, 'D'), reasonOf(passed, 'D').paths, mergeFiles(worker).length, await tipOf(ctx),
      recordOf(ctx, fourth.resultId).reasons], [0, 'integrated', ['integrated', 'merge-timeout'], mergeFiles(worker), 3, fourth.candidateOid, []], show(passed));
    fs.rmSync(hold);
    for (const file of mergeFiles(worker)) fs.rmSync(file);
    // 기준 브랜치가 지운 파일을 D가 병합하면서 남겼다. 해결한 내용이 자동 병합이 남긴 것과 같아도, 충돌한 그 파일을 루트의 작업과 비교한다.
    await git(project, 'rm', '-q', 'data.slow');
    await git(project, 'commit', '-q', '-m', 'drop the data');
    assert.notEqual((await exec('git', ['merge', '-q', '-m', 'take main again', 'main'], { cwd: worker })).code, 0);
    await git(worker, 'add', 'data.slow');
    await git(worker, 'commit', '-q', '--no-edit');
    const hand = await oidOf(worker, 'HEAD');
    const late = await complete(ctx, 'D');
    const unsure = await start(ctx, { task: 'D' });
    waiting(unsure);
    assert.deepEqual([stateOf(unsure, 'D'), reasonOf(unsure, 'D').values], [['held', 'unapproved-commit'], [hand]], show(unsure));
    put(path.join(project, 'data.slow'), 'root draft\n');
    const confirmed = { resultId: rowOf(unsure, 'D').resultId, paths: [], commits: [hand] };
    const drafted = await start(ctx, { task: 'D', confirmed });
    waiting(drafted);
    assert.deepEqual([stateOf(drafted, 'D'), reasonOf(drafted, 'D').paths], [['queued', 'root-overlap'], ['data.slow']], show(drafted));
    fs.rmSync(path.join(project, 'data.slow'));
    assert.equal(candidateOf(await start(ctx, { task: 'D' }), 'D').targetOid, late);
  });

  test('a merge that runs out of time is remembered and shown for its own task, whichever task was asked for', async () => {
    const { ctx, hold } = await slowSetup(['S', 'F', 'W'], 0);
    const { project } = ctx, worker = ctx.pathOf('S'), other = ctx.pathOf('F');
    const main = await commitOther(project, 'data.slow', 'main\n');
    const early = await complete(ctx, 'S');
    await accept(ctx, candidateOf(await start(ctx, { task: 'S' }), 'S'));
    // S가 기준 브랜치를 병합하고(자동 병합과 같다) 한 번 더 커밋했다. F가 아직 받지 않은 그 커밋들을 병합해 완료했고, 사용자가 확인해 후보가 됐다.
    const merge = await plumbCommit(project, early, {}, [early, main], 'take main');
    await git(worker, 'merge', '-q', '--ff-only', merge);
    const next = await commitTask(worker, 'S');
    await git(other, 'merge', '-q', '--ff-only', next);
    await complete(ctx, 'F');
    const unsure = await start(ctx, { task: 'F' });
    assert.deepEqual([stateOf(unsure, 'F'), reasonOf(unsure, 'F').values], [['held', 'unapproved-commit'], [next]], show(unsure));
    const confirmed = { resultId: rowOf(unsure, 'F').resultId, paths: [], commits: [merge, next] };
    // 확인한 병합을 대조할 시간이 없어도 남은 파일이 없으면 알리지 않는다. 이 후보를 만드는 데는 병합이 필요 없다.
    const quiet = await integrateWith(ctx, startRequest({ task: 'F', confirmed }), { mergeLimit: 0 });
    const open = candidateOf(quiet, 'F');
    assert.deepEqual(stateOf(quiet, 'F'), ['queued'], show(quiet));
    // 통과를 기록했지만 다른 작업 트리가 통합 브랜치를 쓰고 있어 반영하지 못했다. 그 뒤에 S의 완료를 받았다.
    const elsewhere = path.join(fx.base, `other${++fx.counter}`);
    await git(project, 'worktree', 'add', '-q', elsewhere, ctx.integration.branch);
    batchStopped(await integrate(project, finishRequest(open)), ctx, 'branch-in-use');
    await git(project, 'worktree', 'remove', elsewhere);
    await record(ctx, 'S', next);
    await complete(ctx, 'W');

    // 이제 F보다 S가 먼저여야 한다. F를 심사하면 S가 보류됐는지 보려고 S도 심사한다. 그때 S의 병합이 시간 제한에 걸리면, 어느 요청에서든 대조는 한
    // 번이고 S의 보류와 남은 파일을 알린다.
    const fileOf = resultId => path.join(integrationsFolder(ctx), `${resultId}.json`);
    const passed = read(fileOf(open.resultId));
    const slowly = async (request, options) => {
      put(hold, '');
      const out = await integrateWith(ctx, request, { ...slowMerge, trace: true, ...options });
      const row = rowOf(out, 'S'), left = mergeFiles(worker);
      assert.deepEqual([row.workspaceId, stateOf(out, 'S'), row.reasons[0]?.values, row.reasons[0]?.paths, left.length, mergesOf(out).length],
        [ctx.spaceOf('S').workspaceId, ['held', 'merge-timeout'], [merge], left, 3, 1], show(out));
      for (const file of [hold, ...left]) fs.rmSync(file);
      return { out, row };
    };
    /** 보류를 통합 기록에도 남긴 요청이다. 그 기록을 지워 다음 요청도 S를 처음 심사하게 한다. */
    const remembered = async (request, options) => {
      const { out, row } = await slowly(request, options);
      assert.deepEqual(recordOf(ctx, row.resultId).reasons, row.reasons);
      fs.rmSync(fileOf(row.resultId));
      return out;
    };
    // finish가 F를 다시 심사한다.
    const finished = await remembered(finishRequest(open));
    assert.deepEqual([finished.exit, finished.result.status, stateOf(finished, 'F')], [1, 'held', ['held', 'after-held']], show(finished));
    // start가 F의 반영을 마치려고 다시 심사한 뒤, 지정한 S를 또 심사한다.
    put(fileOf(open.resultId), passed);
    waiting(await remembered(startRequest({ task: 'S' })));
    const closed = recordOf(ctx, open.resultId);
    assert.deepEqual([closed.state, codes(closed.reasons), closed.attempt.verdict], ['held', ['after-held'], 'dropped']);
    // 루트에서 F를 지정한다.
    const named = await remembered(startRequest({ task: 'F' }));
    waiting(named);
    assert.deepEqual(stateOf(named, 'F'), ['held', 'after-held'], show(named));
    // 다른 Task를 심사하다 요청 전체가 멈추면 기록하지 못해도 알린다.
    const { out: failed, row } = await slowly(startRequest(), { answer: ['status', 128, ''] });
    assert.deepEqual([failed.exit, failed.result.status, failed.result.results.length, fs.existsSync(fileOf(row.resultId))], [2, 'error', 1, false], show(failed));
    // F의 공간에서 부르면 F만 대상이다. 다음 요청은 S를 다시 대조하지 않는다.
    const { out: asked } = await slowly(startRequest(), { from: other });
    waiting(asked);
    assert.deepEqual([stateOf(asked, 'F'), recordOf(ctx, row.resultId).reasons], [['held', 'after-held'], rowOf(asked, 'S').reasons], show(asked));
    const again = await integrateWith(ctx, startRequest({ task: 'F' }), { from: other, trace: true });
    assert.deepEqual([stateOf(again, 'F'), mergesOf(again).length], [['held', 'after-held'], 0], show(again));

    // S를 지정하면 다시 대조해 후보를 낸다. 통과를 기록하고 반영하기 전에 끊긴 뒤 S의 병합이 걸리면, 그 시도를 닫으면서 함께 기록한다. 먼저 기록하면
    // 그 사이에 또 끊겼을 때 통합할 커밋이 달라진 것을 다음 요청이 모른다.
    const second = candidateOf(await start(ctx, { task: 'S' }), 'S');
    await crashAt(ctx, requestFile(finishRequest(second)), 'verdict-recorded');
    put(hold, '');
    await crashAt(ctx, requestFile(startRequest({ task: 'W' })), 'journal-done', slowMerge);
    fs.rmSync(hold);
    const shut = recordOf(ctx, second.resultId);
    assert.deepEqual([shut.state, codes(shut.reasons), shut.attempt.verdict], ['held', ['merge-timeout'], 'dropped']);
  });

  test('a follower waits as soon as the merge of its predecessor runs out of time, and a confirmed merge can time out as the commit to integrate', async () => {
    const ctx = await setup({ tasks: ['A', 'F', 'Q'] });
    // 남은 시간이 0이면 Git을 실행하지 않고 바로 제한에 걸린다. 바쁜 컴퓨터에서도 결과가 같다.
    const { project } = ctx, noTime = { mergeLimit: 0 };
    /** 기준 브랜치에 새 커밋이 생긴 뒤 그 공간에서 병합한 커밋이다. */
    const takeMain = async (name, text, ...body) => {
      await commitOther(project, 'notes.txt', text);
      await git(ctx.pathOf(name), 'merge', '-q', '--no-ff', '-m', 'take main', ...body, 'main');
      return oidOf(ctx.pathOf(name), 'HEAD');
    };
    const ranOut = commit => ['held', [{ code: 'merge-timeout', keys: [], paths: [], values: [commit] }]];
    const heldAs = (out, name) => { const { state, reasons } = rowOf(out, name); return [state, reasons]; };
    // F가 기준 브랜치를 병합하고(메시지에 F의 trailer가 있다) 한 번 더 커밋해 완료한 뒤, 커밋 없이 다시 완료했다. 후속 Q의 커밋에는 F의 커밋이 있다.
    await complete(ctx, 'F');
    const merge = await takeMain('F', 'main\n', '-m', trailersOf('F'));
    await complete(ctx, 'F');
    await record(ctx, 'F', null);
    const q = await complete(ctx, 'Q');

    // Q를 지정하면 F의 병합 때문에 Q가 보류된다. 사용자가 그 병합을 Q에 확인했다.
    const alone = await integrateWith(ctx, startRequest({ task: 'Q' }), noTime);
    waiting(alone);
    assert.deepEqual([alone.result.results.length, heldAs(alone, 'Q')], [1, ranOut(merge)], show(alone));
    const confirmed = { resultId: rowOf(alone, 'Q').resultId, paths: [], commits: [merge] };
    const open = candidateOf(await start(ctx, { task: 'Q', confirmed }), 'Q');
    // 다음 start가 F를 처음 심사하다 시간 제한으로 보류했다. 그 요청에서도, 그 뒤에도 Q는 F의 보류를 기다린다. 이어받은 시도로는 반영하지 않는다.
    for (const out of [await integrateWith(ctx, startRequest({ replaces: open.attempt }), noTime), await start(ctx, { task: 'Q' })]) {
      waiting(out);
      assert.deepEqual([heldAs(out, 'F'), stateOf(out, 'Q'), taskIds(reasonOf(out, 'Q').keys)], [ranOut(merge), ['held', 'after-held'], [T.F.key.taskId]], show(out));
    }
    const closed = await integrate(project, finishRequest(open));
    assert.deepEqual([closed.exit, closed.result.status, stateOf(closed, 'Q'), await tipOf(ctx)], [1, 'held', ['held', 'after-held'], ctx.baseOid], show(closed));
    // F를 지정하면 다시 대조한다. 통합할 커밋에 든 병합은 자동 병합과 같으면 trailer가 있어도 확인받지 않는다.
    await accept(ctx, candidateOf(await start(ctx, { task: 'F' }), 'F'));
    await accept(ctx, candidateOf(await start(ctx, { task: 'Q' }), 'Q'));
    assert.equal(await contains(project, q, ctx.integration.branch), true);

    // A는 기준 브랜치를 병합하고 커밋 없이 다시 완료했다. 후보를 만들던 병합이 걸리면 values는 통합할 커밋이고, 확인한 병합이 그 커밋일 수 있다.
    // 확인한 병합을 대조하다 남은 파일을 알리는 것과 달리 보류이며, 남은 파일이 없으면 paths도 없다.
    const a = await complete(ctx, 'A');
    const last = await takeMain('A', 'again\n');
    await record(ctx, 'A', null);
    const asked = await integrateWith(ctx, startRequest({ task: 'A' }), noTime);
    const { resultId } = rowOf(asked, 'A');
    const stuck = await integrateWith(ctx, startRequest({ task: 'A', confirmed: { resultId, paths: [], commits: [last] } }), noTime);
    for (const [out, target] of [[asked, a], [stuck, last]]) {
      waiting(out);
      assert.deepEqual(heldAs(out, 'A'), ranOut(target), show(out));
    }
    const kept = recordOf(ctx, resultId);
    assert.deepEqual([kept.state, kept.reasons, kept.targetOid, kept.confirmed.commits], [...ranOut(last), last, [last]]);
    // 지정하지 않으면 다시 해 보지 않는다. 지정하면 확인한 병합까지 후보로 낸다.
    const idle = await start(ctx);
    waiting(idle);
    assert.deepEqual(heldAs(idle, 'A'), ranOut(last), show(idle));
    const final = candidateOf(await start(ctx, { task: 'A' }), 'A');
    assert.equal(final.targetOid, last);
    await accept(ctx, final);
  });

  test('received commits that the chosen one leaves out are all told, and a confirmed merge of them brings everything in', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const { project } = ctx, space = ctx.pathOf('A'), own = path.join(space, 'src', 'a.js');
    // A를 잇달아 두 번 완료한 뒤, 이력을 두 번 다시 만들어 완료했다. 가운데 것은 브랜치에 남지 않았다.
    const one = await complete(ctx, 'A'), two = await complete(ctx, 'A'), before = read(own);
    const again = async () => {
      await git(space, 'reset', '-q', '--hard', ctx.baseOid);
      return complete(ctx, 'A');
    };
    const gone = await again(), three = await again();
    // 앞의 완료를 충돌을 풀어 병합하고 커밋 없이 다시 완료했다.
    const joined = await plumbCommit(project, three, { 'src/a.js': before + read(own) }, [three, two], 'merge: keep both');
    await git(space, 'merge', '-q', '--ff-only', joined);
    await record(ctx, 'A', null);
    await complete(ctx, 'D');

    // 통합할 커밋은 가장 늦게 받은 three다. 거기에 들지 않은 two를 알린다. two에 든 one과 브랜치에 없는 gone은 따로 알리지 않는다.
    const told = out => [stateOf(out, 'A'), reasonOf(out, 'A').values];
    const first = await start(ctx), other = candidateOf(first, 'D');
    assert.deepEqual(told(first), [['held', 'unapproved-commit'], [two]], show(first));
    await accept(ctx, other);
    const { resultId } = rowOf(first, 'A');
    const confirm = (...commits) => start(ctx, { task: 'A', confirmed: { resultId, paths: [], commits } });
    // 빠지는 커밋만 확인받아서는 풀리지 않는다. 도우미가 둘을 합치지 않기 때문이다.
    const alone = await confirm(two);
    waiting(alone);
    assert.deepEqual(told(alone), [['held', 'unapproved-commit'], [two]], show(alone));
    const made = candidateOf(await confirm(joined), 'A');
    assert.equal(made.targetOid, joined);
    await accept(ctx, made);
    assert.deepEqual(await Promise.all([one, two, three, joined, gone].map(oid => contains(project, oid, ctx.integration.branch))),
      [true, true, true, true, false]);
  });

  test('confirmed commits beside each other are told alike in any order, and go in with the confirmed commit that holds them', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const { project } = ctx;
    const told = (out, name) => { waiting(out); return [stateOf(out, name), reasonOf(out, name).values]; };
    // A를 통합한 뒤, 사용자가 두 갈래에서 만든 커밋(Task trailer 없음)을 합치고 A를 커밋 없이 다시 완료했다.
    const a = await complete(ctx, 'A');
    await accept(ctx, candidateOf(await start(ctx), 'A'));
    const sides = [];
    for (const name of ['x', 'y']) sides.push(await plumbCommit(project, a, { [`src/${name}.js`]: `${name}\n` }, a, `feat: ${name}`));
    const joined = await plumbCommit(project, sides[0], { 'src/y.js': 'y\n' }, sides, 'take both');
    await git(ctx.pathOf('A'), 'merge', '-q', '--ff-only', joined);
    await record(ctx, 'A', null);
    const plain = await start(ctx, { task: 'A' });
    assert.deepEqual([plain.exit, plain.result.status, stateOf(plain, 'A')], [0, 'none', ['not-required']], show(plain));
    const { resultId } = rowOf(plain, 'A');
    const confirm = commits => start(ctx, { task: 'A', confirmed: { resultId, paths: ['src/x.js', 'src/y.js'], commits } });
    // 적은 순서와 관계없이 글자 순으로 앞의 커밋을 고르고, 거기에 들지 않은 커밋을 알린다.
    const [low, high] = [...sides].sort();
    for (const commits of [sides, [...sides].reverse()]) {
      assert.deepEqual([...told(await confirm(commits), 'A'), recordOf(ctx, resultId).targetOid], [['held', 'unapproved-commit'], [high], low]);
    }
    const made = candidateOf(await confirm([...sides, joined]), 'A');
    assert.equal(made.targetOid, joined);
    await accept(ctx, made);
    assert.deepEqual(await Promise.all(sides.map(oid => contains(project, oid, ctx.integration.branch))), [true, true]);
  });

  test('a confirmed commit beside the received one is told until the commit that holds both is confirmed', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const { project } = ctx;
    const a = await complete(ctx, 'A');
    const side = await plumbCommit(project, ctx.baseOid, { 'src/side.js': 'side\n' }, ctx.baseOid, 'feat: side');
    const joined = await plumbCommit(project, a, { 'src/side.js': 'side\n' }, [a, side], 'take the side');
    await git(ctx.pathOf('A'), 'merge', '-q', '--ff-only', joined);
    await record(ctx, 'A', null);
    // 확인받지 않은 다른 사람의 커밋은 이 Task의 것인지 알 수 없어 알리지 않는다.
    const open = candidateOf(await start(ctx, { task: 'A' }), 'A');
    assert.equal(open.targetOid, a);
    const confirm = (commits, replaces = null) =>
      start(ctx, { task: 'A', replaces, confirmed: { resultId: open.resultId, paths: ['src/side.js'], commits } });
    const held = await confirm([side], open.attempt);
    waiting(held);
    assert.deepEqual([stateOf(held, 'A'), reasonOf(held, 'A').values], [['held', 'unapproved-commit'], [side]], show(held));
    const made = candidateOf(await confirm([side, joined]), 'A');
    assert.equal(made.targetOid, joined);
    await accept(ctx, made);
    assert.equal(await contains(project, side, ctx.integration.branch), true);
  });

  test('a task completed again without a commit is held while its branch is missing or cannot be read', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const { project } = ctx, { branch } = ctx.spaceOf('A'), space = ctx.pathOf('A'), ref = `refs/heads/${branch}`;
    /** 정본이 알리는 방법으로 없어진 브랜치를 되돌린다. 그 공간의 HEAD 기록에서 마지막 커밋을 찾는다. */
    const rebuild = async () => {
      const log = path.resolve(space, (await git(space, 'rev-parse', '--git-path', 'logs/HEAD')).trim());
      const [before, last] = read(log).trimEnd().split('\n').at(-1).split(' ');
      await git(project, 'branch', branch, /^0+$/.test(last) ? before : last);
      return /^0+$/.test(last);
    };
    const rebuilt = async inside => {
      assert.equal(await rebuild(), inside);
      assert.equal(await oidOf(space, 'HEAD'), next);
    };
    await complete(ctx, 'A');
    await accept(ctx, candidateOf(await start(ctx), 'A'));
    // 받지 않은 완료가 브랜치에 남아 있다.
    const next = await complete(ctx, 'A', { collected: false });
    await record(ctx, 'A', null);
    await complete(ctx, 'D');
    /** A만 그 사유로 멈추고, 독립 결과 D는 후보다. */
    let open = null;
    const stops = async (state, code, values) => {
      const out = await start(ctx, { replaces: open?.attempt ?? null });
      open = candidateOf(out, 'D');
      assert.deepEqual([stateOf(out, 'A'), reasonOf(out, 'A').values], [[state, code], values], show(out));
      return out;
    };
    const { resultId } = rowOf(await stops('held', 'unapproved-commit', [next]), 'A');
    // 브랜치 끝은 읽을 수 있어도 그 앞의 커밋을 읽지 못하면 통합할 커밋을 정할 수 없다.
    await commitOther(space, 'notes.txt', 'later\n');
    const later = await hideObject(project, next);
    await stops('queued', 'git-error', [branch]);
    later();
    await git(space, 'reset', '-q', '--hard', next);
    // 브랜치가 없으면 남은 커밋이 있는지 알 수 없다. 그 공간 안에서 지웠으면 HEAD 기록의 마지막 줄이 지운 기록이다.
    for (const from of [project, space]) {
      await git(from, 'update-ref', '-d', ref);
      await stops('held', 'commit-changed', [branch]);
      await rebuilt(from === space);
    }
    // 브랜치는 있는데 가리키는 커밋이 없거나 깨졌다.
    for (const broken of [false, true]) {
      const back = await hideObject(project, next, { broken });
      await stops('queued', 'git-error', [branch]);
      back();
    }
    // 브랜치의 파일이 깨지면 그 공간부터 읽지 못한다.
    const loose = path.join(project, '.git', ...ref.split('/')), text = read(loose);
    put(loose, 'not a commit\n');
    await stops('queued', 'unreachable', []);
    put(loose, text);

    // 검증하는 동안에도 같다. 읽지 못하면 시도를 열어 두고, 없어졌으면 반영하지 않고 닫는다. 브랜치를 되돌리면 풀린다.
    const confirmed = { resultId, paths: [], commits: [next] };
    const made = candidateOf(await start(ctx, { task: 'A', confirmed, replaces: open.attempt }), 'A');
    const back = await hideObject(project, next);
    assert.deepEqual(batchStopped(await integrate(project, finishRequest(made)), ctx, 'git-error').values, [branch]);
    back();
    await git(project, 'update-ref', '-d', ref);
    const lost = await integrate(project, finishRequest(made));
    assert.deepEqual([lost.exit, lost.result.status, stateOf(lost, 'A'), reasonOf(lost, 'A').values], [1, 'held', ['held', 'commit-changed'], [branch]], show(lost));
    await rebuild();
    assert.equal(await oidOf(space, 'HEAD'), next);
    await accept(ctx, candidateOf(await start(ctx, { task: 'A' }), 'A'));
    assert.equal(await contains(project, next, ctx.integration.branch), true);
  });

  test('a held commit that Git can no longer read is told on its own result only', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const { project } = ctx;
    const a = await complete(ctx, 'A');
    await complete(ctx, 'D');
    const failed = candidateOf(await start(ctx, { task: 'A' }), 'A');
    assert.equal((await integrate(project, finishRequest(failed, 'failed'))).result.status, 'held');
    const kept = recordOf(ctx, failed.resultId);
    let open = null;
    for (const broken of [false, true]) {
      const back = await hideObject(project, a, { broken });
      const out = await start(ctx, { replaces: open?.attempt ?? null });
      back();
      open = candidateOf(out, 'D');
      assert.deepEqual([stateOf(out, 'A'), rowOf(out, 'A').reasons[0].values, recordOf(ctx, failed.resultId)],
        [['held', 'git-error', 'validation-failed'], [a], kept], show(out));
    }
    const readable = await start(ctx, { replaces: open.attempt });
    candidateOf(readable, 'D');
    assert.deepEqual(stateOf(readable, 'A'), ['held', 'validation-failed'], show(readable));
  });

  test('a predecessor whose result cannot be read holds what would otherwise go in past it', async () => {
    const ctx = await setup({ tasks: ['B', 'C', 'X', 'D'], prepare: project => put(taskFile(project, 'Z'), taskDoc('Z')) });
    const { project } = ctx, outbox = path.join(ctx.pathOf('B'), '.memory', 'worktrees', 'outbox');
    /** B의 commit 결과를 읽을 수 없는 동안 name을 지정한 start가 그 사유(와 그 Task)로만 멈추는지 본다. 결과 기록은 되돌린다. */
    const stops = async (name, commit, expected, { remove = false } = {}) => {
      const file = fs.readdirSync(outbox).map(item => path.join(outbox, item)).find(item => JSON.parse(read(item)).commitOid === commit);
      const bytes = read(file);
      if (remove) fs.rmSync(file);
      else put(file, `${bytes}\n`);
      const out = await start(ctx, { task: name });
      put(file, bytes);
      waiting(out);
      const found = Object.fromEntries(rowOf(out, name).reasons.map(({ code, keys }) => [code, taskIds(keys)]));
      const wanted = Object.fromEntries(Object.entries(expected).map(([code, item]) => [code, [T[item].key.taskId]]));
      assert.deepEqual([rowOf(out, name).state, found], ['held', wanted], show(out));
    };
    // 기다려야 하는 결과는 기다린다고만 알린다.
    const one = await complete(ctx, 'B');
    await complete(ctx, 'C');
    await stops('C', one, { 'after-held': 'B' });
    // B를 C 뒤에 다시 완료해 C가 먼저 들어간다. 그래도 B의 결과를 읽지 못하면 B와 그 위의 설계를 대조하지 못한 것이다.
    const two = await complete(ctx, 'B');
    for (const remove of [false, true]) await stops('C', two, { 'record-changed': 'B' }, { remove });
    // C의 설계가 달라졌으면 그것부터 푼다. 기다릴 Task가 있는지 아직 모르므로 B는 알리지 않는다.
    const design = taskFile(project, 'C'), contract = read(design);
    put(design, redesign(contract));
    await stops('C', two, { 'contract-changed': 'C' });
    put(design, contract);
    await accept(ctx, candidateOf(await start(ctx, { task: 'C' }), 'C'));
    await accept(ctx, candidateOf(await start(ctx, { task: 'B' }), 'B'));
    // 통합한 C의 선행 B를 X 뒤에 다시 완료했다. X의 선행은 C와 묶음 밖의 Z지만 C 위의 B까지 본다. Z 때문에 멈춰도 B를 함께 알린다.
    follow(ctx, 'X', 'C', 'Z');
    await complete(ctx, 'X');
    const three = await complete(ctx, 'B');
    await stops('X', three, { 'record-changed': 'B' });
    put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));
    await stops('X', three, { 'record-changed': 'B', 'after-missing': 'Z' });
    put(taskFile(project, 'Z'), taskDoc('Z'));
    for (const name of ['X', 'B']) await accept(ctx, candidateOf(await start(ctx, { task: name }), name));
  });

  test('a commit confirmed for one result is judged as the task that its trailers name', async () => {
    const ctx = await setup({ tasks: ['G', 'J', 'D'], prepare: project => put(taskFile(project, 'Z'), taskDoc('Z')) });
    const { project } = ctx;
    // 다른 공간의 D가 G의 커밋을 병합해 완료했다. G의 결과를 하나도 받지 않은 동안에는 G의 순서를 알 수 없으므로, 확인받으면 그 커밋만 들어간다.
    const one = await complete(ctx, 'G', { collected: false });
    await git(ctx.pathOf('D'), 'merge', '-q', '--ff-only', one);
    await complete(ctx, 'D');
    const unsure = await start(ctx, { task: 'D' });
    assert.deepEqual([stateOf(unsure, 'D'), reasonOf(unsure, 'D').values], [['held', 'unapproved-commit'], [one]], show(unsure));
    const open = candidateOf(await start(ctx, { task: 'D', confirmed: { resultId: rowOf(unsure, 'D').resultId, paths: [], commits: [one] } }), 'D');
    // G의 앞 완료를 받지 않은 채 커밋 없이 다시 완료했고, 뒤 Task J도 완료했다. 그 뒤 G의 묶음 밖 선행 Z를 다시 열었다.
    await record(ctx, 'G', null);
    await complete(ctx, 'J');
    put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));
    const first = await start(ctx, { replaces: open.attempt });
    waiting(first);
    /** 그 커밋을 name의 결과에 확인받아도 other 때문에 멈추는지 본다. */
    const stops = async (name, code, other) => {
      const out = await start(ctx, { task: name, confirmed: { resultId: rowOf(first, name).resultId, paths: [], commits: [one] } });
      waiting(out);
      assert.deepEqual([stateOf(out, name), taskIds(reasonOf(out, name).keys)], [['held', code], [T[other].key.taskId]], show(out));
    };
    // G에 확인받지 않았으면 G가 보류돼 있으므로 G를 기다린다. G에도 확인받으면 받은 커밋일 때와 같이 G의 선행을 본다. 뒤 Task만 지정해도 그렇다.
    await stops('D', 'after-held', 'G');
    await stops('G', 'after-missing', 'Z');
    for (const name of ['J', 'D']) await stops(name, 'after-missing', 'Z');
    put(taskFile(project, 'Z'), taskDoc('Z'));
    for (const name of ['J', 'D']) await accept(ctx, candidateOf(await start(ctx, { task: name }), name));
    assert.equal(await contains(project, one, ctx.integration.branch), true);
  });

  test('a commit without trailers belongs to the task it was confirmed for, and waits for the predecessors of that task', async () => {
    const ctx = await setup({ tasks: ['A', 'D', 'G', 'J'], prepare: project => put(taskFile(project, 'Z'), taskDoc('Z')) });
    const { project } = ctx;
    // 배정한 뒤 G의 선행이 다른 공간의 A로 바뀌었고, A는 검증에서 실패했다. G의 변경은 trailer 없는 커밋에 있다.
    follow(ctx, 'G', 'A');
    const a = await complete(ctx, 'A');
    const one = await commitOther(ctx.pathOf('G'), 'src/g.js', '// G\n', 'feat: eta');
    await record(ctx, 'G', null);
    await complete(ctx, 'J');
    await git(ctx.pathOf('D'), 'merge', '-q', '--ff-only', one);
    await complete(ctx, 'D');
    const failed = candidateOf(await start(ctx, { task: 'A' }), 'A');
    assert.equal((await integrate(project, finishRequest(failed, 'failed'))).result.status, 'held');
    const first = await start(ctx);
    waiting(first);
    assert.deepEqual([stateOf(first, 'G'), stateOf(first, 'J')], [['not-required'], ['held', 'unapproved-commit']], show(first));
    const confirm = name => start(ctx, { task: name, confirmed: { resultId: rowOf(first, name).resultId, paths: [], commits: [one] } });
    for (const name of ['G', 'J', 'D']) {
      const out = await confirm(name);
      waiting(out);
      assert.deepEqual([stateOf(out, name), taskIds(reasonOf(out, name).keys)], [['held', 'after-held'], [T.A.key.taskId]], show(out));
    }
    await accept(ctx, candidateOf(await start(ctx, { task: 'A' }), 'A'));
    // J와 D는 자기 커밋으로 완료했으므로, 그 커밋을 거기에도 확인받았다고 그 Task의 것이 되지는 않는다. G는 그것들을 기다리지 않는다.
    const alone = candidateOf(await start(ctx, { task: 'G' }), 'G');
    assert.equal(alone.targetOid, one);
    await accept(ctx, candidateOf(await start(ctx, { task: 'J', replaces: alone.attempt }), 'J'));
    assert.deepEqual(await Promise.all([a, one].map(oid => contains(project, oid, ctx.integration.branch))), [true, true]);
  });

  for (const [label, trailer, from] of [['an automatic merge that was confirmed for it'],
    ['an automatic merge that was confirmed for it, in another space', undefined, 'D'], ['a commit whose trailers name the later task', 'J', 'J'],
    ['a commit whose trailers name a task without results', 'A', 'J'], ['a commit whose trailers name a task outside the batch', 'E', 'J'],
    ['a commit whose trailers name a task of another space', 'D', 'D'],
    ['a commit whose trailers name a task without results, in another space', 'A', 'D'], ['a commit whose trailers name a task outside the batch, in another space', 'E', 'D'],
    ['a commit that was received for the later task', 'J']]) {
    test('a result never passes by a held task that it takes in: ' + label, async () => {
      const ctx = await setup({ tasks: ['A', 'D', 'G', 'J'], prepare: project => put(taskFile(project, 'Z'), taskDoc('Z')) });
      const { project } = ctx, space = ctx.pathOf('G'), name = from ?? 'J';
      const confirmFor = (row, task, commits, replaces = null) => start(ctx, { task, replaces, confirmed: { resultId: row.resultId, paths: [], commits } });
      let commit;
      if (!trailer) {
        // G의 앞 완료는 이미 들어갔고, 기준 브랜치를 자동 병합한 커밋만 남아 있다.
        await complete(ctx, 'G');
        await accept(ctx, candidateOf(await start(ctx, { task: 'G' }), 'G'));
        await commitOther(project, 'notes.txt', 'by the user\n');
        await git(space, 'merge', '-q', '--no-ff', '-m', 'take main', 'main');
        commit = await oidOf(space, 'HEAD');
        await record(ctx, 'G', null);
      } else if (from) {
        commit = await commitOther(space, 'src/g.js', '// G\n', 'feat: eta\n\n' + trailersOf(trailer));
        await record(ctx, 'G', null);
      } else {
        await record(ctx, 'G', null);
        commit = await complete(ctx, 'J');
      }
      const first = await start(ctx, { task: 'G' });
      const own = await confirmFor(rowOf(first, 'G'), 'G', [commit]);
      if (from === 'D') await git(ctx.pathOf('D'), 'merge', '-q', '--ff-only', commit);
      if (trailer !== 'J' || from) await complete(ctx, name);
      // G의 묶음 밖 선행을 다시 열었다. G를 함께 넣는 결과도 G의 선행을 기다린다. 뒤 Task만 지정해도 같다.
      put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));
      const open = own.result.candidate?.attempt ?? null;
      const seen = await start(ctx, { replaces: open });
      waiting(seen);
      assert.deepEqual([stateOf(seen, 'G'), taskIds(reasonOf(seen, 'G').keys)], [['held', 'after-missing'], [T.Z.key.taskId]], show(seen));
      const again = replaces => trailer && from ? confirmFor(rowOf(seen, name), name, [commit], replaces) : start(ctx, { task: name, replaces });
      const alone = await again(null);
      waiting(alone);
      assert.deepEqual([stateOf(alone, name), taskIds(reasonOf(alone, name).keys)], [['held', 'after-missing'], [T.Z.key.taskId]], show(alone));
      put(taskFile(project, 'Z'), taskDoc('Z'));
      await accept(ctx, candidateOf(await again(null), name));
      assert.equal(await contains(project, commit, ctx.integration.branch), true);
    });
  }

  test('a predecessor of a task that goes in together must be readable too', async () => {
    const ctx = await setup({ tasks: ['B', 'C', 'D'] }), { project } = ctx;
    // D는 C의 커밋 위에서 완료했고, C는 커밋 없이 다시 완료했다. C의 선행 B는 D의 커밋 위에서 다시 완료해 D와 C가 먼저 들어간다.
    await complete(ctx, 'B');
    const taken = await complete(ctx, 'C');
    await record(ctx, 'C', null);
    await git(ctx.pathOf('D'), 'merge', '-q', '--ff-only', taken);
    const middle = await complete(ctx, 'D');
    await git(ctx.pathOf('B'), 'merge', '-q', '--ff-only', middle);
    const last = await complete(ctx, 'B'), outbox = path.join(ctx.pathOf('B'), '.memory', 'worktrees', 'outbox');
    const file = fs.readdirSync(outbox).map(item => path.join(outbox, item)).find(item => JSON.parse(read(item)).commitOid === last), bytes = read(file);
    put(file, bytes + '\n');
    const out = await start(ctx, { task: 'D' });
    waiting(out);
    assert.deepEqual([stateOf(out, 'D'), taskIds(reasonOf(out, 'D').keys)], [['held', 'record-changed'], [T.B.key.taskId]], show(out));
    put(file, bytes);
    for (const name of ['D', 'B']) await accept(ctx, candidateOf(await start(ctx, { task: name }), name));
    assert.equal(await contains(project, last, ctx.integration.branch), true);
  });

  test('a later task that was confirmed for the same commit does not hold the earlier one', async () => {
    const ctx = await setup({ tasks: ['B', 'C', 'D'] });
    const { project } = ctx;
    // C는 D의, D는 B의 뒤 Task다. B의 커밋을 B와 C에 모두 확인받았다. D는 B를 기다리므로 B가 C 때문에 D를 기다리면 서로 기다린다.
    follow(ctx, 'C', 'D');
    follow(ctx, 'D', 'B');
    // C는 그 뒤의 커밋까지 확인받았다.
    const space = ctx.pathOf('B'), one = await commitOther(space, 'src/b.js', '// B\n', 'feat: beta'), two = await commitOther(space, 'src/c.js', '// C\n', 'feat: gamma');
    for (const name of ['B', 'C']) await record(ctx, name, null);
    await complete(ctx, 'D');
    const first = await start(ctx), open = candidateOf(first, 'D');
    const confirm = (name, commits, replaces = null) => start(ctx, { task: name, replaces, confirmed: { resultId: rowOf(first, name).resultId, paths: [], commits } });
    const later = await confirm('C', [one, two], open.attempt);
    waiting(later);
    assert.deepEqual(stateOf(later, 'C'), ['queued', 'after-pending'], show(later));
    // B와 C 사이에 있는 D의 설계가 바뀌어도 B는 먼저 들어간다.
    const design = read(taskFile(project, 'D'));
    put(taskFile(project, 'D'), redesign(design));
    const made = candidateOf(await confirm('B', [one]), 'B');
    assert.equal(made.targetOid, one);
    await accept(ctx, made);
    put(taskFile(project, 'D'), design);
    await accept(ctx, candidateOf(await start(ctx), 'D'));
    await accept(ctx, candidateOf(await start(ctx), 'C'));
    assert.equal(await contains(project, two, ctx.integration.branch), true);
  });

  for (const [label, own, between, code, blocker, kind] of [['a predecessor outside the batch', ['B', 'Z'], null, 'after-missing', 'Z'], ['a predecessor in the batch', ['B', 'A'], null, 'after-pending', 'A'],
    ['a predecessor of the task between them', ['D'], ['B', 'A'], 'after-pending', 'A'], ['a changed design', ['D'], ['B'], 'contract-changed', 'C'],
    ['a predecessor outside the batch, by an automatic merge', ['B', 'Z'], null, 'after-missing', 'Z', 'merge'],
    ['a predecessor outside the batch, by a commit that names the earlier task', ['B', 'Z'], null, 'after-missing', 'Z', 'trailer'],
    ['a commit of its own that is left out', ['B'], null, 'after-held', 'C', 'left'],
    ['a predecessor outside the batch, when its own commit lies further on', ['B', 'Z'], null, 'after-missing', 'Z', 'beyond']]) {
    test('a later task whose confirmed commit goes in with the earlier one holds it for ' + label, async () => {
      const ctx = await setup({ tasks: ['A', 'B', 'C', 'D'], prepare: project => put(taskFile(project, 'Z'), taskDoc('Z')) }), { project } = ctx;
      follow(ctx, 'C', ...own);
      if (between) follow(ctx, 'D', ...between);
      const space = ctx.pathOf('B'), commits = [await commitOther(space, 'src/c.js', '// C\n', 'feat: gamma' + (kind === 'trailer' ? '\n\n' + trailersOf('B') : ''))];
      if (kind === 'merge') {
        await commitOther(project, 'notes.txt', 'by the user\n');
        await git(space, 'merge', '-q', '--no-ff', '-m', 'take main', 'main');
        commits.push(await oidOf(space, 'HEAD'));
      }
      if (kind === 'beyond') commits.push(await commitOther(space, 'src/c.js', '// C\n// more\n', 'feat: more gamma'));
      await record(ctx, 'C', null);
      // 새 커밋으로 완료한 앞 Task와 커밋 없이 완료한 앞 Task를 모두 본다.
      if (between || kind === 'beyond') await record(ctx, 'B', null); else await complete(ctx, 'B');
      const left = kind === 'left' ? await commitTask(space, 'C') : null, design = read(taskFile(project, 'C'));
      if (blocker === 'Z') put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));
      if (blocker === 'C' && !left) put(taskFile(project, 'C'), redesign(design));
      const first = await start(ctx), confirm = (name, list) => start(ctx, { task: name, confirmed: { resultId: rowOf(first, name).resultId, paths: [], commits: list } });
      assert.equal(first.result.candidate, null, show(first));
      waiting(await confirm('C', commits));
      // 자동 병합은 앞 Task에 확인받지 않아도 들어간다.
      for (const out of [await confirm('B', commits.slice(0, 1)), await start(ctx)]) {
        waiting(out);
        assert.deepEqual([stateOf(out, 'B'), codes(rowOf(out, 'B').reasons), taskIds(reasonOf(out, 'B').keys)], [[code === 'after-pending' ? 'queued' : 'held', code], [code], [T[blocker].key.taskId]], show(out));
      }
      if (blocker === 'Z') put(taskFile(project, 'Z'), taskDoc('Z'));
      if (blocker === 'C' && !left) put(taskFile(project, 'C'), design);
      if (blocker === 'A') {
        await complete(ctx, 'A');
        await accept(ctx, candidateOf(await start(ctx, { task: 'A' }), 'A'));
      }
      await accept(ctx, candidateOf(left ? await confirm('C', [...commits, left]) : await start(ctx, { task: 'B' }), 'B'));
      assert.deepEqual(await Promise.all(commits.map(oid => contains(project, oid, ctx.integration.branch))), commits.map((_, index) => index === 0 || kind !== 'beyond'));
    });
  }

  test('a later task found by its confirmation still holds the earlier one fully when a received commit leads to it', async () => {
    const ctx = await setup({ tasks: ['B', 'C', 'D', 'X'] });
    // X는 C의, C는 D의, D는 B의 뒤 Task다. X의 커밋이 B의 커밋에 들어 있어 X와 그 선행 C가 함께 들어가므로 C의 선행 D도 기다린다.
    follow(ctx, 'C', 'D');
    follow(ctx, 'D', 'B');
    const one = await commitOther(ctx.pathOf('B'), 'src/c.js', '// C\n', 'feat: gamma');
    await record(ctx, 'C', null);
    await complete(ctx, 'X');
    await record(ctx, 'X', null);
    await complete(ctx, 'B');
    await complete(ctx, 'D');
    const first = await start(ctx), confirm = name => start(ctx, { task: name, confirmed: { resultId: rowOf(first, name).resultId, paths: [], commits: [one] } });
    for (const name of ['C', 'X', 'B']) waiting(await confirm(name));
    const out = await start(ctx);
    waiting(out);
    assert.deepEqual([stateOf(out, 'B'), taskIds(reasonOf(out, 'B').keys)], [['queued', 'after-pending'], [T.D.key.taskId]], show(out));
  });

  test('each later task that was confirmed for the commit is judged, not only the first', async () => {
    const ctx = await setup({ tasks: ['B', 'C', 'Y'], prepare: project => {
      put(taskFile(project, 'Z'), taskDoc('Z'));
      put(taskFile(project, 'Y'), taskDoc('Y', { status: 'pending', previous: [] }));
    } }), { project } = ctx;
    follow(ctx, 'Y', 'B', 'Z');
    const one = await commitOther(ctx.pathOf('B'), 'src/c.js', '// C\n', 'feat: gamma');
    await git(ctx.pathOf('Y'), 'merge', '-q', '--ff-only', one);
    for (const name of ['C', 'Y']) await record(ctx, name, null);
    await complete(ctx, 'B');
    put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));
    const first = await start(ctx);
    assert.equal(first.result.candidate, null, show(first));
    for (const name of ['C', 'Y', 'B']) waiting(await start(ctx, { task: name, confirmed: { resultId: rowOf(first, name).resultId, paths: [], commits: [one] } }));
    const out = await start(ctx);
    waiting(out);
    assert.deepEqual([stateOf(out, 'B'), taskIds(reasonOf(out, 'B').keys)], [['held', 'after-missing'], [T.Z.key.taskId]], show(out));
    put(taskFile(project, 'Z'), taskDoc('Z'));
    await accept(ctx, candidateOf(await start(ctx), 'B'));
    assert.equal(await contains(project, one, ctx.integration.branch), true);
  });

  for (const order of [['C', 'Y'], ['Y', 'C']]) {
    test('every task that goes in is judged even when one of them already holds the result, in any order of registration: ' + order.join(', '), async () => {
      const ctx = await setup({ tasks: ['B', ...order], prepare: project => {
        put(taskFile(project, 'Z'), taskDoc('Z'));
        for (const name of ['C', 'Y']) put(taskFile(project, name), taskDoc(name, { status: 'pending', previous: [] }));
      } }), { project } = ctx;
      follow(ctx, 'C');
      follow(ctx, 'Y', 'Z');
      const one = await commitOther(ctx.pathOf('B'), 'src/c.js', '// C\n', 'feat: gamma');
      for (const name of ['C', 'Y']) {
        await git(ctx.pathOf(name), 'merge', '-q', '--ff-only', one);
        await record(ctx, name, null);
      }
      await complete(ctx, 'B');
      put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));
      const rows = await start(ctx), confirm = name => start(ctx, { task: name, confirmed: { resultId: rowOf(rows, name).resultId, paths: [], commits: [one] } });
      // C는 검증에서 보류됐고 지금 다시 실행 중이다. Y의 묶음 밖 선행은 끝나지 않았다.
      assert.equal((await integrate(project, finishRequest(candidateOf(await confirm('C'), 'C'), 'failed'))).result.status, 'held');
      for (const name of ['Y', 'B']) waiting(await confirm(name));
      const session = path.join(ctx.pathOf('C'), '.memory', 'worktrees', 'session.json');
      put(session, JSON.stringify({ version: 1, workspaceId: ctx.spaceOf('C').workspaceId, sessionId: id(), task: T.C.key,
        startedAt: '2026-01-02T10:00:00+09:00', startOperation: id() }));
      const out = await start(ctx), row = rowOf(out, 'B');
      waiting(out);
      assert.deepEqual([row.state, ...row.reasons.map(({ code, keys }) => [code, taskIds(keys)]).sort()],
        ['held', ['after-missing', [T.Z.key.taskId]], ['session-active', [T.C.key.taskId]]], show(out));
      fs.rmSync(session);
      put(taskFile(project, 'Z'), taskDoc('Z'));
      await accept(ctx, candidateOf(await start(ctx, { task: 'B' }), 'B'));
      assert.equal(await contains(project, one, ctx.integration.branch), true);
    });
  }

  for (const order of [['C', 'Y'], ['Y', 'C']]) {
    test('a task whose history cannot be read does not hide what the other tasks say, in any order of registration: ' + order.join(', '), async () => {
      const ctx = await setup({ tasks: ['B', ...order], prepare: project => {
        for (const name of ['C', 'Y']) put(taskFile(project, name), taskDoc(name, { status: 'pending', previous: [] }));
      } }), { project } = ctx;
      for (const name of ['C', 'Y']) follow(ctx, name);
      const one = await commitOther(ctx.pathOf('B'), 'src/b.js', '// B\n', 'feat: beta'), last = {};
      for (const name of ['C', 'Y']) {
        const space = ctx.pathOf(name);
        await git(space, 'merge', '-q', '--ff-only', one);
        for (const text of ['one', 'two']) {
          last[name] = [...last[name] ?? [], await commitOther(space, `src/${name.toLowerCase()}.js`, `// ${text}\n`, `feat: ${text}`)];
        }
      }
      for (const name of ['C', 'Y', 'B']) await record(ctx, name, null);
      const rows = await start(ctx);
      // C와 Y는 B의 커밋에서 갈라진 커밋까지 확인받고 검증에서 보류됐다.
      for (const name of ['C', 'Y']) {
        const candidate = candidateOf(await start(ctx, { task: name, confirmed: { resultId: rowOf(rows, name).resultId, paths: [], commits: [one, ...last[name]] } }), name);
        assert.equal((await integrate(project, finishRequest(candidate, 'failed'))).result.status, 'held');
      }
      // C의 커밋은 읽을 수 있지만 그 앞의 커밋을 읽지 못한다. Y를 기다린다는 것은 그래도 알린다. 옛 Git은 이때 오류 없이 들어 있지 않다고 답한다.
      const back = await hideObject(project, last.C[0]), asked = await exec('git', ['merge-base', '--is-ancestor', one, last.C[1]], { cwd: project });
      const out = await start(ctx, { task: 'B', confirmed: { resultId: rowOf(rows, 'B').resultId, paths: [], commits: [one] } }), row = rowOf(out, 'B');
      // C가 B의 뒤 Task가 돼도 같다.
      follow(ctx, 'C', 'B');
      const later = await start(ctx, { task: 'B' });
      back();
      for (const [answer, { state, reasons }] of [[out, row], [later, rowOf(later, 'B')]]) {
        waiting(answer);
        assert.deepEqual([state, ...reasons.map(({ code, keys }) => [code, taskIds(keys)]).sort()],
          ['held', ['after-held', [T.Y.key.taskId]], ...asked.code > 1 ? [['git-error', []]] : []], show(answer));
      }
    });

    test('a task that goes in is judged although Git cannot read what another one waits for, in any order of registration: ' + order.join(', '), async () => {
      const ctx = await setup({ tasks: ['B', ...order, 'D'], prepare: project => {
        put(taskFile(project, 'Z'), taskDoc('Z'));
        for (const name of ['C', 'Y']) put(taskFile(project, name), taskDoc(name, { status: 'pending', previous: [] }));
      } }), { project } = ctx;
      follow(ctx, 'C', 'D');
      follow(ctx, 'Y', 'Z');
      const one = await commitOther(ctx.pathOf('B'), 'src/c.js', '// C\n', 'feat: gamma');
      for (const name of ['C', 'Y']) {
        await git(ctx.pathOf(name), 'merge', '-q', '--ff-only', one);
        await record(ctx, name, null);
      }
      const middle = await commitTask(ctx.pathOf('D'), 'D'), d = await complete(ctx, 'D'), b = await complete(ctx, 'B');
      put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));
      const rows = await start(ctx);
      for (const name of ['C', 'Y', 'B']) waiting(await start(ctx, { task: name, confirmed: { resultId: rowOf(rows, name).resultId, paths: [], commits: [one] } }));
      // C의 선행 D의 커밋은 읽을 수 있지만 그 앞의 커밋을 읽지 못한다. Y의 묶음 밖 선행은 그래도 알린다.
      const back = await hideObject(project, middle), asked = await exec('git', ['merge-base', '--is-ancestor', b, d], { cwd: project });
      const out = await start(ctx, { task: 'B' }), row = rowOf(out, 'B');
      back();
      waiting(out);
      const missing = ['after-missing', [T.Z.key.taskId]];
      assert.deepEqual([row.state, ...row.reasons.map(({ code, keys }) => [code, taskIds(keys)]).sort().filter(([code]) => asked.code > 1 || code === 'after-missing')],
        ['held', missing, ...asked.code > 1 ? [['git-error', []]] : []], show(out));
    });
  }

  test('every predecessor is judged although Git cannot read the history of one', async () => {
    const ctx = await setup({ tasks: ['B', 'D'], prepare: project => put(taskFile(project, 'Z'), taskDoc('Z')) }), { project } = ctx;
    follow(ctx, 'B', 'D', 'Z');
    const b = await complete(ctx, 'B'), middle = await commitTask(ctx.pathOf('D'), 'D'), d = await complete(ctx, 'D');
    put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));
    const back = await hideObject(project, middle, { broken: true }), asked = await exec('git', ['merge-base', '--is-ancestor', b, d], { cwd: project });
    const out = await start(ctx, { task: 'B' }), row = rowOf(out, 'B');
    back();
    waiting(out);
    assert.deepEqual([row.state, ...row.reasons.map(({ code, keys }) => [code, taskIds(keys)]).sort().filter(([code]) => asked.code > 1 || code === 'after-missing')],
      ['held', ['after-missing', [T.Z.key.taskId]], ...asked.code > 1 ? [['git-error', []]] : []], show(out));
  });

  test('a history that Git cannot read is asked for once, however many of its commits were confirmed', async () => {
    const ctx = await setup({ tasks: ['B', 'C'], prepare: project => put(taskFile(project, 'C'), taskDoc('C', { status: 'pending', previous: [] })) });
    follow(ctx, 'C');
    const { project } = ctx, [own, other] = ['B', 'C'].map(ctx.pathOf), shared = [];
    for (const text of ['one', 'two', 'three']) shared.push(await commitOther(own, 'src/b.js', `// ${text}\n`, `feat: ${text}`));
    await git(other, 'merge', '-q', '--ff-only', shared.at(-1));
    const last = [await commitOther(other, 'src/c.js', '// one\n', 'feat: one'), await commitOther(other, 'src/c.js', '// two\n', 'feat: two')];
    for (const name of ['C', 'B']) await record(ctx, name, null);
    const rows = await start(ctx), confirm = (name, commits) => ({ task: name, confirmed: { resultId: rowOf(rows, name).resultId, paths: [], commits } });
    // C는 B의 커밋들과 그 뒤의 커밋까지 확인받고 검증에서 보류됐다. C의 마지막 커밋은 읽을 수 있지만 그 앞의 커밋을 읽지 못한다.
    assert.equal((await integrate(project, finishRequest(candidateOf(await start(ctx, confirm('C', [...shared, ...last])), 'C'), 'failed'))).result.status, 'held');
    const back = await hideObject(project, last[0], { broken: true }), asked = await exec('git', ['merge-base', '--is-ancestor', shared[2], last[1]], { cwd: project });
    const out = await integrateWith(ctx, startRequest(confirm('B', shared)), { trace: true }), row = rowOf(out, 'B');
    back();
    // 옛 Git은 오류 없이 들어 있지 않다고 답한다. 그 답도 한 번만 묻는다.
    if (asked.code > 1) assert.deepEqual([row.state, row.reasons], ['queued', [{ code: 'git-error', keys: [], paths: [], values: [shared[2]] }]], show(out));
    assert.equal(out.calls.filter(({ args }) => args[0] === 'merge-base' && args.at(-1) === last[1] && args.includes(shared[2])).length, 1);
  });

  for (const order of [['C', 'Y'], ['Y', 'C']]) {
    test('a later task that is also reached through another one is judged alike in any order of registration: ' + order.join(', '), async () => {
      const ctx = await setup({ tasks: ['B', ...order, 'X', 'D'], prepare: async project => {
        put(taskFile(project, 'Z'), taskDoc('Z'));
        // B만 앞 Task로 두어 C와 Y가 다른 공간에서 등록한 순서대로 든다.
        for (const name of ['C', 'Y', 'X', 'D']) put(taskFile(project, name), taskDoc(name, { status: 'pending', previous: [] }));
      } }), { project } = ctx;
      // X는 Y의, Y는 C의, C는 D의, D는 B와 묶음 밖 Z의 뒤 Task다. X의 커밋이 B의 커밋에 들어 있어 Y와 C도 함께 들어가므로 D를 기다린다.
      for (const [name, ...previous] of [['X', 'Y'], ['Y', 'C'], ['C', 'D'], ['D', 'B', 'Z']]) follow(ctx, name, ...previous);
      const one = await commitOther(ctx.pathOf('B'), 'src/c.js', '// C\n', 'feat: gamma');
      for (const name of ['C', 'Y', 'X']) await git(ctx.pathOf(name), 'merge', '-q', '--ff-only', one);
      for (const name of ['C', 'Y']) await record(ctx, name, null);
      const taken = await complete(ctx, 'X');
      await record(ctx, 'X', null);
      await git(ctx.pathOf('B'), 'merge', '-q', '--ff-only', taken);
      await complete(ctx, 'B');
      put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));
      const first = await start(ctx);
      assert.equal(first.result.candidate, null, show(first));
      for (const name of ['C', 'Y', 'X', 'B']) waiting(await start(ctx, { task: name, confirmed: { resultId: rowOf(first, name).resultId, paths: [], commits: [one] } }));
      const out = await start(ctx);
      waiting(out);
      assert.deepEqual([stateOf(out, 'B'), taskIds(reasonOf(out, 'B').keys)], [['queued', 'after-pending'], [T.D.key.taskId]], show(out));
    });
  }

  test('earlier tasks that share a commit of one later task wait for each other until one of them takes in the other', async () => {
    const ctx = await setup({ tasks: ['A', 'B', 'C'] }), { project } = ctx, [left, right] = [ctx.pathOf('A'), ctx.pathOf('B')];
    follow(ctx, 'C', 'A', 'B');
    const one = await commitOther(right, 'src/c.js', '// C\n', 'feat: gamma');
    await git(left, 'merge', '-q', '--ff-only', one);
    await record(ctx, 'C', null);
    for (const name of ['A', 'B']) await complete(ctx, name);
    const ids = await start(ctx), confirm = (name, out) => start(ctx, { task: name, confirmed: { resultId: rowOf(out, name).resultId, paths: [], commits: [one] } });
    assert.equal(ids.result.candidate, null, show(ids));
    for (const name of ['C', 'A', 'B']) waiting(await confirm(name, ids));
    const knot = await start(ctx);
    waiting(knot);
    assert.deepEqual(['A', 'B'].map(name => [stateOf(knot, name), taskIds(reasonOf(knot, name).keys)]),
      [[['queued', 'after-pending'], [T.B.key.taskId]], [['queued', 'after-pending'], [T.A.key.taskId]]], show(knot));
    // 한쪽 공간에서 다른 쪽의 커밋을 병합하고 새 커밋으로 다시 완료한 뒤, 다른 쪽은 사유대로 커밋 없이 다시 완료한다.
    await git(left, 'merge', '-q', '--no-ff', '-m', 'take beta', await oidOf(right, 'HEAD'));
    const last = await complete(ctx, 'A');
    waiting(await confirm('A', await start(ctx)));
    const next = await start(ctx);
    waiting(next);
    assert.deepEqual([stateOf(next, 'B'), taskIds(reasonOf(next, 'B').keys)], [['held', 'after-missing'], [T.A.key.taskId]], show(next));
    await record(ctx, 'B', null);
    await accept(ctx, candidateOf(await start(ctx), 'A'));
    assert.deepEqual(await Promise.all([one, last].map(oid => contains(project, oid, ctx.integration.branch))), [true, true]);
    const end = await start(ctx);
    assert.deepEqual([end.result.candidate, ...['B', 'C'].map(name => stateOf(end, name))], [null, ['not-required'], ['not-required']], show(end));
  });

  test('predecessors that turned into a circle after the assignment do not stop the task before them', async () => {
    const ctx = await setup({ tasks: ['A', 'B', 'C', 'D'] }), { project } = ctx;
    // C는 D의, D는 B와 A의, A는 D의 뒤 Task다. 배정은 이런 순환을 거부하지만 루트의 계약은 그 뒤에 바뀔 수 있다.
    follow(ctx, 'C', 'D');
    follow(ctx, 'D', 'B', 'A');
    follow(ctx, 'A', 'D');
    const one = await commitOther(ctx.pathOf('B'), 'src/c.js', '// C\n', 'feat: gamma');
    await record(ctx, 'C', null);
    await complete(ctx, 'B');
    const first = await start(ctx), confirm = name => start(ctx, { task: name, confirmed: { resultId: rowOf(first, name).resultId, paths: [], commits: [one] } });
    waiting(await confirm('C'));
    await accept(ctx, candidateOf(await confirm('B'), 'B'));
    assert.equal(await contains(project, one, ctx.integration.branch), true);
  });

  test('an automatic merge is compared only for a result that has nothing left to wait for', async () => {
    const ctx = await setup({ tasks: ['B', 'C', 'G', 'J'], prepare: project => put(taskFile(project, 'Z'), taskDoc('Z')) });
    const { project } = ctx;
    await commitOther(project, 'notes.txt', 'by the user\n');
    /** early를 완료한 공간에서 기준 브랜치를 병합하고 late를 완료한 뒤 early를 커밋 없이 다시 완료했다. late의 이력에 그 커밋과 병합이 있다. */
    const layer = async (early, late) => {
      await complete(ctx, early);
      await git(ctx.pathOf(early), 'merge', '-q', '--no-ff', '-m', 'take main', 'main');
      await complete(ctx, late);
      await record(ctx, early, null);
    };
    await layer('C', 'B');
    await layer('G', 'J');
    /** 대조할 시간이 없는데도 병합을 대조하지 않고 그 사유로만 멈추는지 본다. */
    const stops = async (name, code, other) => {
      const out = await integrateWith(ctx, startRequest({ task: name }), { mergeLimit: 0, trace: true });
      waiting(out);
      assert.deepEqual([stateOf(out, name), taskIds(reasonOf(out, name).keys), mergesOf(out).length], [['held', code], [T[other].key.taskId], 0], show(out));
    };
    // B와 함께 들어가는 C의 결과 기록이 달라졌다. J와 함께 들어가는 G의 묶음 밖 선행 Z를 다시 열었다.
    const outbox = path.join(ctx.pathOf('C'), '.memory', 'worktrees', 'outbox');
    const source = fs.readdirSync(outbox).map(item => path.join(outbox, item)).find(item => JSON.parse(read(item)).commitOid === null), written = read(source);
    put(source, `${written}\n`);
    put(taskFile(project, 'Z'), taskDoc('Z', { status: 'in_progress' }));
    await stops('B', 'after-held', 'C');
    await stops('J', 'after-missing', 'Z');
    put(source, written);
    put(taskFile(project, 'Z'), taskDoc('Z'));
    // 시간 제한으로 보류하지 않았으므로 지정하지 않아도 다시 본다.
    const next = await integrateWith(ctx, startRequest(), { trace: true });
    await accept(ctx, candidateOf(next, 'B'));
    assert.deepEqual([stateOf(next, 'J'), mergesOf(next).length > 0], [['queued'], true], show(next));
    for (const name of ['G', 'J']) await accept(ctx, candidateOf(await start(ctx), name));
  });

  test('a follower waits for a predecessor whose merge ran out of time in the same request, whichever of them is judged first', async () => {
    const noTime = { mergeLimit: 0 };
    for (const [name, other] of [['A', 'F'], ['F', 'A']]) {
      const ctx = await setup({ tasks: ['A', 'F'] });
      const { project } = ctx, space = ctx.pathOf(name);
      // 배정한 뒤 other의 선행이 다른 공간의 name으로 바뀌었다. name은 기준 브랜치를 병합하고 한 번 더 커밋해 완료한 뒤 커밋 없이 다시 완료했고, other는 그
      // 커밋 위에서 완료했다.
      follow(ctx, other, name);
      await complete(ctx, name);
      await commitOther(project, 'notes.txt', 'by the user\n');
      await git(space, 'merge', '-q', '--no-ff', '-m', 'take main', 'main');
      const merge = await oidOf(space, 'HEAD'), last = await complete(ctx, name);
      await record(ctx, name, null);
      await git(ctx.pathOf(other), 'merge', '-q', '--ff-only', last);
      await complete(ctx, other);
      // 둘 다 그 병합을 대조하지 못한다. other는 name을 기다린다고만 알린다. 먼저 대조하다 걸렸어도 그렇다.
      const both = await integrateWith(ctx, startRequest(), noTime);
      waiting(both);
      assert.deepEqual([stateOf(both, name), reasonOf(both, name).values, stateOf(both, other), taskIds(reasonOf(both, other).keys)],
        [['held', 'merge-timeout'], [merge], ['held', 'after-held'], [T[name].key.taskId]], show(both));
      const again = candidateOf(await start(ctx, { task: name }), name);
      // 뒤 Task만 지정하면 name의 병합은 대조하지 않는다. 사용자가 그 병합을 other에만 확인했다.
      const alone = await integrateWith(ctx, startRequest({ task: other, replaces: again.attempt }), noTime);
      waiting(alone);
      assert.deepEqual([stateOf(alone, other), reasonOf(alone, other).values], [['held', 'merge-timeout'], [merge]], show(alone));
      const confirmed = { resultId: rowOf(alone, other).resultId, paths: [], commits: [merge] };
      const open = candidateOf(await start(ctx, { task: other, confirmed }), other);
      // 둘을 모두 심사하다 name을 시간 제한으로 보류했으면, 다음 start의 답과 같이 other는 name을 기다린다.
      for (const out of [await integrateWith(ctx, startRequest({ replaces: open.attempt }), noTime), await start(ctx)]) {
        waiting(out);
        assert.deepEqual([stateOf(out, name), reasonOf(out, name).values, stateOf(out, other), taskIds(reasonOf(out, other).keys)],
          [['held', 'merge-timeout'], [merge], ['held', 'after-held'], [T[name].key.taskId]], show(out));
      }
      for (const item of [name, other]) await accept(ctx, candidateOf(await start(ctx, { task: item }), item));
    }
  });

  test('the check before a finish names the same task as the next start when a merge runs out of time', async () => {
    const ctx = await setup({ tasks: ['A', 'D', 'F'] });
    const { project } = ctx, space = ctx.pathOf('A'), noTime = { mergeLimit: 0 };
    // D와 F의 선행은 다른 공간의 A다. A는 기준 브랜치를 병합하고 한 번 더 커밋해 완료한 뒤 커밋 없이 다시 완료했다. F는 A의 커밋 없이 완료했다.
    for (const name of ['D', 'F']) follow(ctx, name, 'A');
    await complete(ctx, 'A');
    await commitOther(project, 'notes.txt', 'by the user\n');
    await git(space, 'merge', '-q', '--no-ff', '-m', 'take main', 'main');
    const merge = await oidOf(space, 'HEAD'), last = await complete(ctx, 'A');
    await record(ctx, 'A', null);
    const other = await complete(ctx, 'F', { collected: false });
    // D는 두 이력을 모두 담았다. F의 결과를 아직 받지 않아 F의 커밋은 사용자가 확인했다.
    await git(ctx.pathOf('D'), 'merge', '-q', '--ff-only', last);
    await git(ctx.pathOf('D'), 'merge', '-q', '--no-ff', '-m', 'take the other', other);
    await complete(ctx, 'D');
    const { resultId } = rowOf(await start(ctx, { task: 'D' }), 'D');
    const made = candidateOf(await start(ctx, { task: 'D', confirmed: { resultId, paths: [], commits: [other] } }), 'D');
    // 검증하는 동안 F의 결과를 받았다. D는 A와 함께 들어가지만 F를 기다리고, F가 기다리는 A의 병합을 이번에는 대조하지 못한다. 그러면 D도 A를 기다린다.
    await collectOne(ctx, 'F');
    const answers = [];
    for (const request of [finishRequest(made), startRequest()]) {
      const out = await integrateWith(ctx, request, noTime);
      answers.push([out.exit, out.result.status, stateOf(out, 'D'), taskIds(reasonOf(out, 'D').keys)]);
      assert.deepEqual([recordOf(ctx, rowOf(out, 'A').resultId).state, reasonOf(out, 'A').values], ['held', [merge]], show(out));
    }
    assert.deepEqual(answers, [[1, 'held', ['held', 'after-held'], [T.A.key.taskId]], [1, 'waiting', ['held', 'after-held'], [T.A.key.taskId]]]);
  });

  test('results that bring in the same commit are each compared, and a follower among them waits for those that ran out of time', async () => {
    const ctx = await setup({ tasks: ['A', 'B', 'C', 'X'] });
    const { project } = ctx, space = ctx.pathOf('B');
    // 한 공간의 B와 C는 서로 관계없고 X의 선행은 둘 다다. B의 커밋 뒤에 기준 브랜치를 병합했다. 모두 커밋 없이 다시 완료했다.
    follow(ctx, 'C');
    follow(ctx, 'X', 'B', 'C');
    await complete(ctx, 'B');
    await commitOther(project, 'notes.txt', 'by the user\n');
    await git(space, 'merge', '-q', '--no-ff', '-m', 'take main', 'main');
    const merge = await oidOf(space, 'HEAD');
    await complete(ctx, 'C');
    const last = await complete(ctx, 'X');
    for (const name of ['B', 'C', 'X']) await record(ctx, name, null);
    // B와 C에는 X의 커밋까지 확인받아 셋이 통합할 커밋이 같다. 병합은 X에만 확인받았다.
    const first = await start(ctx);
    let open = candidateOf(first, 'B');
    for (const [name, commit] of [['B', last], ['C', last], ['X', merge]]) {
      const confirmed = { resultId: rowOf(first, name).resultId, paths: [], commits: [commit] };
      open = candidateOf(await start(ctx, { task: name, confirmed, replaces: open.attempt }), name);
      assert.equal(open.targetOid, last);
    }
    // B와 C는 저마다 대조하다 걸린다. 어느 쪽을 먼저 심사했는지에 따라 한쪽이 다른 쪽을 기다리지 않는다. X는 대조할 것이 없어도 둘을 기다린다.
    const out = await integrateWith(ctx, startRequest({ replaces: open.attempt }), { mergeLimit: 0 });
    waiting(out);
    assert.deepEqual(['B', 'C', 'X'].map(name => [stateOf(out, name), reasonOf(out, name).values, taskIds(reasonOf(out, name).keys)]),
      [[['held', 'merge-timeout'], [merge], []], [['held', 'merge-timeout'], [merge], []],
        [['held', 'after-held'], [], [T.B.key.taskId, T.C.key.taskId]]], show(out));
    // 함께 들어가는 X의 선행 C가 보류돼 있으므로 B를 지정하면 C부터 해결하라고 알린다. 그대로 C를 지정하면 풀린다.
    const named = await start(ctx, { task: 'B' });
    waiting(named);
    assert.deepEqual([stateOf(named, 'B'), taskIds(reasonOf(named, 'B').keys)], [['held', 'after-held'], [T.C.key.taskId]], show(named));
    for (const name of ['C', 'B', 'X']) {
      const next = await start(ctx, { task: name });
      if (next.result.candidate) await accept(ctx, candidateOf(next, name));
      else assert.deepEqual([name === 'C', stateOf(next, name)], [false, ['not-required']], show(next));
    }
    assert.equal(await contains(project, last, ctx.integration.branch), true);
  });

  test('the commits of a task are found whatever the trailer settings and the encoding header of the commit say', async () => {
    const ctx = await setup({ tasks: ['A', 'B', 'C', 'D'] });
    const { project } = ctx;
    await complete(ctx, 'A');
    await accept(ctx, candidateOf(await start(ctx), 'A'));
    /** 메시지의 글자는 그대로 두고 인코딩 머리글만 넣은 name의 커밋이다. */
    const headed = async (encoding, name = 'A') => {
      const file = path.join(fx.base, `commit${++fx.counter}`), space = ctx.pathOf(name);
      put(file, swap(await git(space, 'cat-file', 'commit', await commitTask(space, name)), '\n\n', `\nencoding ${encoding}\n\n`));
      await git(space, 'reset', '-q', '--soft', (await git(space, 'hash-object', '-t', 'commit', '-w', '--no-filters', file)).trim());
      return oidOf(space, 'HEAD');
    };
    const left = [await commitTask(ctx.pathOf('A'), 'A'), await headed('UTF-16'), await headed('IBM037')];
    await record(ctx, 'A', null);
    const told = async () => {
      const out = await start(ctx, { task: 'A' });
      waiting(out);
      assert.deepEqual([stateOf(out, 'A'), reasonOf(out, 'A').values], [['held', 'unapproved-commit'], [...left].sort()], show(out));
      return rowOf(out, 'A').resultId;
    };
    const resultId = await told();
    for (const [name, value] of [['trailer.separators', '#'], ['trailer.task.key', 'Task-Id'], ['trailer.plan.key', 'Plan='], ['core.commentChar', 'P']]) {
      await git(project, 'config', name, value);
      await told();
      // 완료 결과를 기록할 때도 커밋의 Task를 그대로 읽는다.
      if (name === 'trailer.separators') await complete(ctx, 'D');
      await git(project, 'config', '--unset', name);
    }
    const made = candidateOf(await start(ctx, { task: 'A', confirmed: { resultId, paths: [], commits: left } }), 'A');
    assert.equal(made.targetOid, left[2]);
    await accept(ctx, made);
    // B의 앞 완료를 받지 않은 채 C를 완료하고 B를 새 커밋으로 다시 완료했다. Git이 옮긴 메시지에서 읽을 수 없는 커밋은 앞 완료로 치지 않으므로, 확인받아도
    // C는 그대로 보류한다. B를 먼저 통합하면 C의 커밋도 들어간다.
    const one = await headed('IBM037', 'B');
    assert.doesNotMatch(await git(project, 'log', '-1', '--encoding=UTF-8', '--format=%B', one), /^Task: /m);
    await record(ctx, 'B', one, { collected: false });
    await complete(ctx, 'C');
    await complete(ctx, 'B');
    const before = await start(ctx, { task: 'C' });
    const confirm = name => start(ctx, { task: name, confirmed: { resultId: rowOf(before, 'C').resultId, paths: [], commits: [one] } });
    for (const out of [before, await confirm('C')]) {
      waiting(out);
      assert.deepEqual([stateOf(out, 'C'), taskIds(reasonOf(out, 'C').keys)], [['held', 'after-missing'], [T.B.key.taskId]], show(out));
    }
  });

  test('the last trailer block of a message names its task just as Git reads it', async () => {
    const ctx = await setup({ tasks: ['A', 'D'] });
    const space = ctx.pathOf('A'), block = trailersOf('A'), [plan, phase, task] = block.split('\n');
    await complete(ctx, 'A');
    await accept(ctx, candidateOf(await start(ctx), 'A'));
    const scissors = `# ${'-'.repeat(24)} >8 ${'-'.repeat(24)}`;
    // 앞의 것들은 A의 커밋이고, 뒤의 것들은 블록이 아니거나 이름이나 값이 다르다.
    const named = [`feat: a\r\n\r\n${block.replaceAll('\n', '\r\n')}\r\n`, `feat: a\n\n${plan}\n${phase}\nTask:\n  ${T.A.key.taskId}\n`,
      `feat: a\n\ntext\n\nRefs: 1\n${block}\nAcked-by: b\n\n\n`, `feat: a\n\ntext\ntext\n${block}\nSigned-off-by: b\n`,
      `feat: a\n\n${plan}\n# comment\n${phase}\n${task}\n`, `feat: a\n\n${block}\n\nConflicts:\n\tsrc/a.js\n# comment\n`,
      `feat: a\n\n${block}\n\n${scissors}\ndiff\n\nTask: P01-T04\n`, `feat: a\n\n${block.replace('Task:', 'Task :')}\n`,
      `feat: a\n\n${'text\n'.repeat(12)}${block}\n(cherry picked from commit ${'0'.repeat(40)})\n`];
    const others = [`feat: a\n\ntext\n${block}\n`, `feat: a\n\n${block}\n\ntext\n`, `${block}\n`, `feat: a\n${block}\n`, `feat: a\n\n${block}\nTask: P01-T04\n`,
      `feat: a\n\n${block.replace(planX, 'other')}\n`, `feat: a\n\n${block.replace('Task:', 'task:')}\n`, `feat: a\n\n${block.replace('Task:', 'X-Task:')}\n`,
      `feat: a\n\n${block.replaceAll(/^/gm, '  ')}\n`, `feat: a\n\n${scissors}\n\n${block}\n`,
      `feat: a\n\n${'text\n'.repeat(13)}${block}\nSigned-off-by: b\n`];
    const left = [];
    for (const [index, message] of [...named, ...others].entries()) {
      const file = path.join(fx.base, `message${++fx.counter}`);
      put(file, message);
      const commit = (await git(space, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-F', file)).trim();
      await git(space, 'reset', '-q', '--soft', commit);
      // 이 시험의 두 목록이 Git의 판독과 같은지도 본다.
      const lines = (await git(space, 'show', '-s', '--format=%(trailers:only=true,unfold=true)', commit)).split('\n').map(line => line.trimEnd());
      assert.equal(lines.filter(line => /^(?:plan|phase|task):/i.test(line)).join('\n') === block, index < named.length, JSON.stringify(message));
      if (index < named.length) left.push(commit);
    }
    await record(ctx, 'A', null);
    const out = await start(ctx, { task: 'A' });
    waiting(out);
    assert.deepEqual([stateOf(out, 'A'), reasonOf(out, 'A').values], [['held', 'unapproved-commit'], [...left].sort()], show(out));
  });

  test('tasks completed again can wait for one another until one of them takes in the new commit of the other', async () => {
    const ctx = await setup({ tasks: ['A', 'B', 'C'] });
    const shared = ctx.pathOf('B'), apart = ctx.pathOf('A');
    // 배정한 뒤 다른 공간의 A가 B의 뒤 Task가 되고, B와 같은 공간의 C는 A도 선행으로 두게 됐다.
    follow(ctx, 'A', 'B');
    follow(ctx, 'C', 'B', 'A');
    const done = {};
    for (const name of ['B', 'A']) {
      done[name] = await complete(ctx, name);
      await accept(ctx, candidateOf(await start(ctx, { task: name }), name));
    }
    // C를 완료한 뒤 A를, 그리고 C의 커밋 위에서 B를 새 커밋으로 다시 완료했다. C는 커밋 없이 다시 완료했다.
    await git(shared, 'merge', '-q', '--no-edit', done.A);
    await complete(ctx, 'C');
    done.A = await complete(ctx, 'A');
    await complete(ctx, 'B');
    await record(ctx, 'C', null);
    const answers = async expected => {
      const out = await start(ctx);
      waiting(out);
      assert.deepEqual(['A', 'B', 'C'].map(name => [...stateOf(out, name), ...taskIds(reasonOf(out, name).keys)]), expected, show(out));
    };
    const [a, b] = ['A', 'B'].map(name => T[name].key.taskId);
    const stuck = [['queued', 'after-pending', b], ['queued', 'after-pending', a], ['queued', 'after-pending', a, b]];
    for (let round = 0; round < 2; round++) await answers(stuck);
    // A의 이력에는 B의 앞 완료가 없으므로 B의 공간에서 A의 새 커밋을 병합해서는 풀리지 않는다.
    await git(shared, 'merge', '-q', '--no-edit', done.A);
    done.B = await complete(ctx, 'B');
    await answers([['held', 'after-missing', b], ['held', 'after-held', a], ['held', 'after-held', a, b]]);
    // A의 공간에서 B의 새 커밋을 병합하고 그 위에서 다시 완료하면 B가 먼저, A가 이어서 들어간다.
    await git(apart, 'merge', '-q', '--no-edit', done.B);
    await complete(ctx, 'A');
    for (const name of ['B', 'A']) await accept(ctx, candidateOf(await start(ctx), name));
    const end = await start(ctx);
    assert.deepEqual([end.exit, end.result.status, stateOf(end, 'C')], [0, 'none', ['not-required']], show(end));
  });

  test('a passed candidate goes in only on the position it was made for, and only when every task that comes along can be read', async () => {
    const ctx = await setup({ tasks: ['A', 'D', 'F'] });
    const { project } = ctx, worker = ctx.pathOf('D');
    await complete(ctx, 'A');
    await accept(ctx, candidateOf(await start(ctx), 'A'));
    // F의 이력에 D의 커밋이 있고, D는 커밋 없이 다시 완료해 F와 함께 들어간다. D가 앞서 검증에서 보류돼 있어도 그렇다.
    const d = await complete(ctx, 'D');
    await git(ctx.pathOf('F'), 'merge', '-q', '--ff-only', d);
    await complete(ctx, 'F');
    await record(ctx, 'D', null);
    for (const kept of [false, true]) {
      if (kept) assert.equal((await integrate(project, finishRequest(candidateOf(await start(ctx, { task: 'D' }), 'D'), 'failed'))).result.status, 'held');
      const made = candidateOf(await start(ctx, { task: 'F' }), 'F');
      // 통과를 기록하고 끊긴 뒤 D의 브랜치 이력을 읽지 못하면 반영하지 않는다. D가 앞서 보류돼 있었으면 시도를 열어 두고, 아니면 D를 기다리게 되어 닫는다.
      await crashAt(ctx, finishRequest(made), 'verdict-recorded');
      const tip = await tipOf(ctx), before = await oidOf(worker, 'HEAD');
      await commitOther(worker, 'later.txt', `${kept}\n`);
      const unread = await oidOf(worker, 'HEAD');
      await commitOther(worker, 'last.txt', `${kept}\n`);
      const back = await hideObject(project, unread);
      const stopped = await integrate(project, finishRequest(made));
      back();
      await git(worker, 'reset', '-q', '--hard', before);
      assert.deepEqual([recordOf(ctx, made.resultId).attempt.verdict, await tipOf(ctx)], [kept ? 'passed' : 'dropped', tip], show(stopped));
      if (!kept) {
        assert.deepEqual([stateOf(stopped, 'F'), taskIds(reasonOf(stopped, 'F').keys)], [['queued', 'after-pending'], [T.D.key.taskId]], show(stopped));
        continue;
      }
      batchStopped(stopped, ctx, 'git-error');
      // 기록된 이전 위치가 지금의 통합 위치와 다르면 그 위치에서 만든 후보가 아니므로 반영하지 않는다.
      const file = path.join(integrationsFolder(ctx), `${made.resultId}.json`);
      put(file, JSON.stringify({ ...JSON.parse(read(file)), previousOid: ctx.baseOid }));
      const moved = await integrate(project, finishRequest(made));
      assert.deepEqual([moved.exit, moved.result.status, stateOf(moved, 'F'), await tipOf(ctx)], [1, 'held', ['held', 'candidate-changed'], tip], show(moved));
    }
    await accept(ctx, candidateOf(await start(ctx, { task: 'F' }), 'F'));
  });

  test('the root can go on with its assigned task, while its other work, submodules and confirmed files are compared', async () => {
    const ctx = await setup({ root: true, tasks: ['A', 'B', 'D'], prepare: async project => {
      // lib는 하위 모듈로 추적하는 폴더다. 저장소의 설정은 하위 모듈의 변경을 숨긴다.
      const lib = path.join(project, 'lib');
      put(path.join(lib, 'x.txt'), 'x\n');
      await git(lib, 'init', '-q');
      await git(lib, 'add', 'x.txt');
      await git(lib, 'commit', '-q', '-m', 'lib');
      await git(project, 'add', 'lib');
      put(path.join(project, '.gitmodules'), '[submodule "lib"]\n\tpath = lib\n\turl = ./lib\n\tignore = all\n');
      await git(project, 'add', '.gitmodules');
      await git(project, 'commit', '-q', '-m', 'track lib');
    } });
    const { project } = ctx;
    const current = path.join(project, '.memory', 'current.md');
    const active = target => put(current, `# Current Context\n\n## Active Task\n\n- [진행 중](./${target}/task.md)\n`);
    // 루트는 이 묶음에서 맡은 A를 이어서 고친다. A의 커밋은 루트의 HEAD에 있으므로 그 변경은 겹치는 작업이 아니고, 배정 밖 작업도 아니다.
    const a = await complete(ctx, 'A');
    put(path.join(project, 'src', 'a.js'), `${read(path.join(project, 'src', 'a.js'))}// draft\n`);
    put(taskFile(project, 'A'), taskDoc('A', { status: 'in_progress' }));
    active(folderOf('A'));
    const first = candidateOf(await start(ctx, { task: 'A' }), 'A');
    assert.equal(first.targetOid, a);
    await accept(ctx, first);

    // D는 배정 밖의 파일과 하위 모듈이 가리키는 커밋도 바꿨다. 사용자가 확인한 경로도 루트의 작업과 비교한다. 루트에서는 추적 파일을 고쳤고,
    // 새 파일을 stage했고, 하위 모듈 안을 고쳤다.
    await git(ctx.pathOf('D'), 'update-index', '--cacheinfo', `160000,${ctx.baseOid},lib`);
    const d = await complete(ctx, 'D', { extra: { 'README.md': 'changed by D\n', 'extra/readme.txt': 'not declared\n' } });
    const outside = ['extra/readme.txt', 'lib', 'README.md'];
    const asked = await start(ctx, { task: 'D' });
    waiting(asked);
    assert.deepEqual([stateOf(asked, 'D'), reasonOf(asked, 'D').paths], [['held', 'out-of-scope'], outside], show(asked));
    put(path.join(project, 'README.md'), 'root draft\n');
    put(path.join(project, 'extra', 'readme.txt'), 'root draft\n');
    await git(project, 'add', 'extra/readme.txt');
    put(path.join(project, 'lib', 'x.txt'), 'changed\n');
    const confirmed = { resultId: rowOf(asked, 'D').resultId, paths: outside, commits: [] };
    const drafted = await start(ctx, { task: 'D', confirmed });
    waiting(drafted);
    assert.deepEqual([stateOf(drafted, 'D'), reasonOf(drafted, 'D').paths], [['queued', 'root-overlap'], outside], show(drafted));
    put(path.join(project, 'lib', 'x.txt'), 'x\n');
    await git(project, 'rm', '-q', '-f', 'extra/readme.txt');
    put(path.join(project, 'README.md'), 'fixture\n');
    // 배정 밖 Task E를 루트의 세션이 쥐고 있으면, 상태를 아직 바꾸지 않았어도 그 범위를 묻고 비교한다. 세션이나 current를 읽을 수 없어도 멈춘다.
    const session = path.join(project, '.memory', 'worktrees', 'session.json');
    put(session, JSON.stringify({ version: 1, workspaceId: ctx.rootId, sessionId: id(), task: T.E.key, startedAt: '2026-01-02T10:00:00+09:00', startOperation: id() }));
    const unknown = await start(ctx, { task: 'D' });
    stoppedBy(unknown, 1, 'blocked', 'root-scope');
    assert.deepEqual(unknown.result.reasons[0].keys, [T.E.key]);
    const near = await start(ctx, { task: 'D', rootWork: [{ key: T.E.key, writes: ['extra/'], reads: [], contracts: [] }] });
    waiting(near);
    assert.deepEqual([stateOf(near, 'D'), taskIds(reasonOf(near, 'D').keys)], [['queued', 'root-overlap'], ['P01-T05']], show(near));
    put(session, '{}');
    const damaged = await start(ctx, { task: 'D' });
    fs.rmSync(session);
    active('phases/missing');
    for (const out of [damaged, await start(ctx, { task: 'D' })]) {
      stoppedBy(out, 1, 'blocked', 'root-scope');
      assert.deepEqual(out.result.reasons[0].keys, [], show(out));
    }
    active(folderOf('A'));

    // 사용자가 D의 커밋을 기준 브랜치에 먼저 반영했고 B가 그것을 병합했다. 충돌은 없었지만 병합하면서 다른 파일을 넣어 확인을 받아야 한다.
    const worker = ctx.pathOf('B');
    await git(project, 'update-ref', 'refs/heads/main', d);
    await git(worker, 'merge', '-q', '--no-ff', '--no-commit', 'main');
    put(path.join(worker, 'merged.txt'), 'added while merging\n');
    await git(worker, 'add', 'merged.txt');
    await git(worker, 'commit', '-q', '-m', 'take main and more');
    const more = await oidOf(worker, 'HEAD');
    await complete(ctx, 'B');
    const mixed = await start(ctx, { task: 'B' });
    waiting(mixed);
    assert.deepEqual([stateOf(mixed, 'B'), reasonOf(mixed, 'B').values], [['held', 'unapproved-commit'], [more]], show(mixed));
    const known = { resultId: rowOf(mixed, 'B').resultId, paths: [], commits: [more] };
    const second = candidateOf(await start(ctx, { task: 'B', confirmed: known }), 'B');
    await accept(ctx, second);
    // 이미 들어온 D의 커밋으로 병합 커밋을 또 만들지 않는다.
    const third = candidateOf(await start(ctx, { task: 'D' }), 'D');
    assert.deepEqual([third.targetOid, third.previousOid, third.candidateOid], [d, second.candidateOid, second.candidateOid]);
    // 옮길 것이 없는 후보다. 통과를 기록한 뒤 끊기고 묶음까지 멈췄어도, 이미 옮긴 것으로 보지 않고 실패를 기록한다.
    await crashAt(ctx, requestFile(finishRequest(third)), 'verdict-recorded');
    await git(project, 'update-ref', 'refs/heads/main', await plumbCommit(project, ctx.baseOid, {}, [], 'another history'));
    const refused = await integrate(project, finishRequest(third, 'failed'));
    assert.deepEqual([refused.exit, refused.result.status, stateOf(refused, 'D'), refused.result.batches.flatMap(item => codes(item.reasons))],
      [1, 'held', ['held', 'validation-failed'], ['base-changed']], show(refused));
    await git(project, 'update-ref', 'refs/heads/main', d);
    await accept(ctx, candidateOf(await start(ctx, { task: 'D' }), 'D'));
  });

  test('a merge that Git cannot finish in time or without a conflict stops only that result', async () => {
    const roots = [];
    const ctx = await setup({ tasks: ['D', 'F', 'M', 'K'], prepare: async project => {
      for (const index of [1, 2, 3, 4]) put(path.join(project, 'old', `f${index}.txt`), `file ${index}\nline\nline\nline\n`);
      await git(project, 'add', 'old');
      await git(project, 'commit', '-q', '-m', 'old files');
      for (const index of [1, 2, 3]) roots.push(await plumbCommit(project, 'main', {}, 'main', `root ${index}`));
      await git(project, 'update-ref', 'refs/heads/main', await plumbCommit(project, 'main', {}, ['main', ...roots], 'join'));
    } });
    const { project, baseOid } = ctx;
    // D의 이력에는 공통 조상이 셋인 병합이 층층이 쌓여 있다. 내용은 모두 같지만 Git의 자동 병합은 층마다 배로 느려진다.
    const lines = [];
    let mark = 0;
    const node = (from, merge) => {
      lines.push('commit refs/heads/ladder', `mark :${++mark}`, `committer fixture <fixture@example.invalid> ${1700000000 + mark} +0000`, 'data 1', 'm',
        `from ${from}`, `merge ${merge}`, '');
      return `:${mark}`;
    };
    let tops = roots;
    for (let level = 0; level < 18; level++) {
      const [x, y, z] = tops;
      tops = [0, 1, 2].map(() => node(x, y)).map(middle => node(middle, z));
    }
    node(baseOid, tops[0]);
    const imported = await exec('git', ['fast-import', '--quiet'], { cwd: project, input: lines.join('\n') + '\n' });
    assert.equal(imported.code, 0, imported.stderr);
    await git(ctx.pathOf('D'), 'merge', '-q', '--ff-only', 'ladder');
    await git(project, 'branch', '-q', '-D', 'ladder');
    await complete(ctx, 'D');
    await complete(ctx, 'F');
    // M은 old의 파일 넷을 두 폴더로 둘씩 옮겼고, K는 old에 새 파일을 더했다.
    const mover = ctx.pathOf('M');
    for (const [to, files] of [['p', ['old/f1.txt', 'old/f2.txt']], ['q', ['old/f3.txt', 'old/f4.txt']]]) {
      fs.mkdirSync(path.join(mover, to));
      await git(mover, 'mv', ...files, to);
    }
    await git(mover, 'commit', '-q', '-m', 'feat: M', '-m', trailersOf('M'));
    const m = await oidOf(mover, 'HEAD');
    await record(ctx, 'M', m);
    const k = await complete(ctx, 'K');

    // 요청 한 번에 D는 시간 제한으로, K는 읽을 수 없는 커밋으로 멈추고 독립 결과 F는 후보가 된다. 끝난 뒤 잠금과 Git이 남지 않는다.
    // 제한에 걸린 Git이 실제로 끝나는지 보므로 제품이 원래 부르는 방식(plain)으로 실행한다.
    const restore = await hideTree(project, k);
    const limited = await integrateWith(ctx, startRequest(), { mergeLimit: 3000, env: fx.plain });
    restore();
    const first = candidateOf(limited, 'F');
    assert.deepEqual([stateOf(limited, 'D'), stateOf(limited, 'K'), reasonOf(limited, 'K').values], [['held', 'merge-timeout'], ['queued', 'git-error'], [k]],
      show(limited));
    const [unchecked] = reasonOf(limited, 'D').values;
    assert.equal((await git(project, 'show', '-s', '--format=%P', unchecked)).trim().split(' ').length, 2);
    assertSettled(ctx);
    assert.deepEqual(await runningMerges(project), []);
    await accept(ctx, first);
    // 후보를 만드는 병합도 제한을 받는다. 그 Task를 지정하면 다시 해 본다.
    const slow = await integrateWith(ctx, startRequest({ task: 'M' }), { mergeLimit: 1 });
    waiting(slow);
    assert.deepEqual([stateOf(slow, 'M'), reasonOf(slow, 'M').values], [['held', 'merge-timeout'], [m]], show(slow));
    await accept(ctx, candidateOf(await start(ctx, { task: 'M' }), 'M'));

    // K의 새 파일을 어느 폴더에 둘지 Git이 정하지 못한다. 충돌한 파일 없이 충돌한다. 지정하지 않은 D는 다시 대조하지 않는다.
    const stopped = await start(ctx);
    waiting(stopped);
    assert.deepEqual([stateOf(stopped, 'K'), reasonOf(stopped, 'K').paths, stateOf(stopped, 'D')], [['held', 'conflict'], [], ['held', 'merge-timeout']], show(stopped));
    assert.equal(recordOf(ctx, rowOf(stopped, 'D').resultId).previousOid, baseOid);
    // Git이 남긴 그대로 커밋한 병합도, 부모가 셋인 병합도 사용자가 확인해야 들어간다.
    const worker = ctx.pathOf('K');
    assert.notEqual((await exec('git', ['merge', '-q', '-m', 'take the integration branch', ctx.integration.branch], { cwd: worker })).code, 0);
    await git(worker, 'commit', '-q', '--no-edit');
    const hand = await oidOf(worker, 'HEAD');
    const octopus = await plumbCommit(project, hand, { 'octo.txt': 'three parents\n' }, [hand, roots[0], roots[1]], 'join three');
    await git(worker, 'merge', '-q', '--ff-only', octopus);
    const fixed = await complete(ctx, 'K');
    const asked = await start(ctx, { task: 'K' });
    const { resultId } = rowOf(asked, 'K');
    const partly = await start(ctx, { task: 'K', confirmed: { resultId, paths: [], commits: [octopus] } });
    for (const [out, commit] of [[asked, octopus], [partly, hand]]) {
      waiting(out);
      assert.deepEqual([stateOf(out, 'K'), reasonOf(out, 'K').values], [['held', 'unapproved-commit'], [commit]], show(out));
    }
    const confirmed = { resultId, paths: [], commits: [hand, octopus] };
    put(path.join(project, 'octo.txt'), 'root draft\n');
    const drafted = await start(ctx, { task: 'K', confirmed });
    waiting(drafted);
    assert.deepEqual([stateOf(drafted, 'K'), reasonOf(drafted, 'K').paths], [['queued', 'root-overlap'], ['octo.txt']], show(drafted));
    fs.rmSync(path.join(project, 'octo.txt'));
    const last = candidateOf(await start(ctx, { task: 'K', confirmed }), 'K');
    assert.equal(last.targetOid, fixed);
    await accept(ctx, last);
  });

  test('records that are damaged or do not match stop the request or only that result, and are never overwritten', async () => {
    const ctx = await setup({ tasks: ['A', 'D', 'F', 'K'] });
    const { project } = ctx;
    const control = path.join(project, '.memory', 'worktrees');
    await complete(ctx, 'A');
    // D의 커밋은 이름이 매우 긴 파일과, 배정한 `src/d.js`와 앞부분만 같거나 대소문자만 다른 파일도 바꿨다. 작업 트리에는 그 파일들을 뺀 다음
    // 커밋이 있다.
    const long = [...'01234567'].map(digit => digit.repeat(200)).join('/') + '/x.txt';
    const near = ['src/D.js', 'src/d.js.bak'];
    const d = await plumbCommit(project, ctx.baseOid, Object.fromEntries(['src/d.js', long, ...near].map(file => [file, '// D\n'])), ctx.baseOid, 'feat: D',
      trailersOf('D'));
    await git(ctx.pathOf('D'), 'merge', '-q', '--ff-only', await plumbCommit(project, ctx.baseOid, { 'src/d.js': '// D\n' }, d, 'drop the other files'));
    await record(ctx, 'D', d);
    // F와 K는 기준 브랜치가 `.memory`로 읽힐 수 있는 이름을 추적할 때 그 위에서 완료했다.
    for (const [name, file] of [['F', '.MEMORY/leak.md'], ['K', 'memory~1/leak.md']]) {
      const [own] = T[name].writes;
      const tracking = await plumbCommit(project, ctx.baseOid, { [file]: 'tracked\n' }, 'main', `track ${file}`);
      await git(project, 'update-ref', 'refs/heads/main', tracking);
      const commit = await plumbCommit(project, tracking, { [own]: `// ${name}\n` }, tracking, `feat: ${name}`, trailersOf(name));
      await git(ctx.pathOf(name), 'merge', '-q', '--ff-only', await plumbCommit(project, ctx.baseOid, { [own]: `// ${name}\n` }, commit, 'stop tracking'));
      await record(ctx, name, commit);
    }

    // 루트에서 찾을 수 없는 Task와 신원이 다른 출처는 그 결과만 멈춘다.
    const design = read(taskFile(project, 'A'));
    const identity = path.join(ctx.pathOf('D'), '.memory', 'worktrees', 'identity.json');
    const own = read(identity);
    fs.rmSync(taskFile(project, 'A'));
    put(identity, JSON.stringify({ ...JSON.parse(own), batchId: id() }));
    const out = await start(ctx);
    waiting(out);
    assert.deepEqual(['A', 'D', 'F', 'K'].map(name => stateOf(out, name)), [['held', 'contract-unreadable'], ['held', 'source-mismatch'],
      ['held', 'tracked-memory'], ['held', 'tracked-memory']], show(out));
    put(taskFile(project, 'A'), design);
    put(identity, own);
    // 긴 경로는 잘라 두어 통합 기록이 판독 한도를 넘지 않게 한다.
    const wide = await start(ctx, { task: 'D' });
    waiting(wide);
    const cut = `${long.slice(0, 1024)}…`;
    assert.deepEqual([stateOf(wide, 'D'), reasonOf(wide, 'D').paths], [['held', 'out-of-scope'], [cut, ...near]], show(wide));
    const { resultId } = rowOf(wide, 'D');
    assert.deepEqual(recordOf(ctx, resultId).reasons, rowOf(wide, 'D').reasons);
    // 확인한 경로는 글자 그대로 같은 파일에만 쓴다.
    const narrow = await start(ctx, { task: 'D', confirmed: { resultId, paths: ['src/D.js', 'src/d.js.b'], commits: [] } });
    waiting(narrow);
    assert.deepEqual([stateOf(narrow, 'D'), reasonOf(narrow, 'D').paths], [['held', 'out-of-scope'], [cut, 'src/d.js.bak']], show(narrow));

    // 끝나지 않은 통합의 journal이 통합이 쓰지 않는 파일을 가리키면 적용하지 않는다.
    const journal = path.join(control, 'journal.json');
    const finished = read(journal);
    const operation = hash(Buffer.from(JSON.stringify(['integrate', ctx.rootId]), 'utf8')).slice(0, 32);
    assert.equal(out.result.operation, operation);
    const current = path.join(project, '.memory', 'current.md');
    const pending = path.join(project, '.memory', `.current.md.${operation}.pending`);
    put(pending, 'changed\n');
    put(journal, JSON.stringify({ version: 1, operationId: operation, kind: 'integrate', workspaceId: ctx.rootId, step: 'prepared',
      targets: [{ path: 'current.md', before: hash(fs.readFileSync(current)), after: hash('changed\n') }], history: null }));
    stoppedBy(await start(ctx), 1, 'blocked', 'request-mismatch');
    assert.deepEqual([read(current), read(pending)], [idleCurrent, 'changed\n']);
    fs.rmSync(pending);
    put(journal, finished);

    // 루트의 수신 기록이나 통합 기록이 깨졌으면 요청 전체를 정책상 멈추고 고치지 않는다.
    const first = candidateOf(await start(ctx, { task: 'A' }), 'A');
    for (const [folder, code] of [['receipts', 'receipt-unreadable'], ['integrations', 'integration-unreadable']]) {
      const file = path.join(control, folder, `${first.resultId}.json`);
      const bytes = read(file);
      put(file, '{}');
      stoppedBy(await integrate(project, finishRequest(first)), 1, 'blocked', code);
      assert.equal(read(file), '{}');
      put(file, bytes);
    }
    // 배정 기록을 읽을 수 없는 것은 정책상 멈춤이 아니라 판독 오류다.
    const registry = path.join(control, 'registry.json');
    const assigned = read(registry);
    put(registry, assigned.slice(0, -2));
    stoppedBy(await integrate(ctx.pathOf('A'), finishRequest(first)), 2, 'error', 'unreadable-control');
    put(registry, assigned);
    await accept(ctx, first);
  });

  test('a stored reason with more than a hundred values or paths is reported as it was stored', async () => {
    const ctx = await setup({ tasks: ['A', 'B'] }), { project } = ctx;
    await complete(ctx, 'A');
    await record(ctx, 'A', null);
    const candidate = candidateOf(await start(ctx, { task: 'A' }), 'A');
    // 검증하는 동안 작업 브랜치에 그 Task의 커밋이 123개 더 생겼다.
    const more = await manyCommits(ctx.pathOf('A'), 123, `feat: more\n\n${trailersOf('A')}\n`);
    const closed = await integrate(project, finishRequest(candidate)), stored = recordOf(ctx, candidate.resultId);
    assert.equal(closed.result.status, 'held', show(closed));
    assert.deepEqual(stored.reasons.map(({ code, values }) => [code, values]), [['unapproved-commit', [...more.slice(0, 100), '+23']]]);
    assert.deepEqual(rowOf(closed, 'A').reasons, stored.reasons, 'the reasons of the closed attempt');
    // 새로 심사한 사유는 지금처럼 줄여 기록하고 같은 것을 알린다.
    const judged = await start(ctx, { task: 'A' });
    assert.deepEqual([rowOf(judged, 'A').reasons, recordOf(ctx, candidate.resultId).reasons], [stored.reasons, stored.reasons], show(judged));

    // 다시 심사하지 않는 보류도 기록에 있는 사유를 그대로 알린다. 경로가 100개를 넘었으면 values에 다른 값과 남은 수가 함께 있다.
    const file = path.join(integrationsFolder(ctx), `${candidate.resultId}.json`), paths = Array.from({ length: 100 }, (_, n) => `src/${String(n).padStart(3, '0')}.js`);
    const reasons = [...stored.reasons, { code: 'conflict', keys: [], paths, values: [ctx.baseOid, '+23'] }, { code: 'validation-failed', keys: [], paths: [], values: [] }];
    put(file, JSON.stringify({ ...stored, reasons }));
    const bytes = read(file), kept = await start(ctx);
    assert.deepEqual([rowOf(kept, 'A').state, rowOf(kept, 'A').reasons, read(file)], ['held', reasons, bytes], show(kept));
  });
});
