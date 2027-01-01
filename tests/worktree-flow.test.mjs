import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkLinks } from '../scripts/validate-skills.mjs';
import { ownedTemp } from './helpers/owned-temp.mjs';

// 병렬 작업의 처음부터 끝까지와 기존 단일 작업의 호환 회귀다. 단계마다의 세부 경계는 각 worktree-*.test.mjs가 본다.
// 사용자의 승인과 세션은 명시적인 요청 값과 별도 프로세스로 대신한다. 모든 저장소와 설치 사본은 OS 임시 폴더에만 만든다.
const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const references = path.join(repository, '.agents/skills/memory-execute/references');
const helperBytes = fs.readFileSync(path.join(references, 'worktrees.mjs'));

const id = () => crypto.randomBytes(16).toString('hex');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const read = file => fs.readFileSync(file, 'utf8');
const show = out => JSON.stringify(out.result);

const planId = '2026-01-01-demo', phaseId = 'P01-core';
const key = taskId => ({ planId, phaseId, taskId });
// C는 A의 뒤 Task라 같은 공간에서 이어 한다. E는 루트가 맡는다. G의 선행 Z는 배정하지 않는다.
const T = {
  A: { key: key('P01-T01'), slug: 'alpha', writes: ['src/a.js'] },
  B: { key: key('P01-T02'), slug: 'beta', writes: ['src/b.js'] },
  C: { key: key('P01-T03'), slug: 'gamma', writes: ['src/c.js'], after: 'A' },
  D: { key: key('P01-T04'), slug: 'delta', writes: ['src/d.js'] },
  E: { key: key('P01-T05'), slug: 'epsilon', writes: ['src/e.js'] },
  F: { key: key('P01-T06'), slug: 'zeta', writes: ['src/f.js'] },
  G: { key: key('P01-T07'), slug: 'eta', writes: ['src/g.js'], after: 'Z' },
  Z: { key: key('P01-T08'), slug: 'omega', writes: ['src/z.js'] },
};
const nameOf = found => Object.keys(T).find(name => T[name].key.taskId === found.taskId);
const taskFolder = name => `T${T[name].key.taskId.slice(-2)}-${T[name].slug}`;
const folderOf = name => `phases/${planId}/${phaseId}/${taskFolder(name)}`;
const taskDir = (space, name) => path.join(space, '.memory', ...folderOf(name).split('/'));
const taskFile = (space, name) => path.join(taskDir(space, name), 'task.md');
const keyArgs = name => Object.values(T[name].key);
const idle = '# Current Context\n\n## Active Task\n\n없음\n';

/** 바꿀 글이 꼭 있어야 한다. 템플릿이 바뀌면 fixture가 조용히 어긋나지 않게 한다. */
function swap(text, from, to) {
  assert(typeof from === 'string' ? text.includes(from) : text.search(from) >= 0, 'fixture text not found: ' + from);
  return text.replace(from, to);
}
const template = read(path.join(references, 'templates.md')).match(/^## Task\n[\s\S]*?^```markdown\n([\s\S]*?)^```$/m)[1];

/** 템플릿 형식의 Task 기록이다. commit이 있으면 그 커밋으로 모든 단계를 마친 기록이고, 없으면 등록 때의 pending이다. 계약 절은 같다. */
function taskDoc(name, commit = null) {
  const state = commit ? 'passed' : 'pending', link = file => commit ? `[근거](./${file})` : '없음';
  const skip = stage => `| ${stage} | 해당 없음 | 사전 확인 | skipped | 없음 |`;
  const rows = [skip('reference'), skip('design-guide-update'), `| implementation | 필수 | 구현 | ${state} | ${link('implementation.md')} |`,
    skip('review'), skip('review-action'), `| test | 필수 | 완료 조건 검증 | ${state} | ${link('test.md')} |`, skip('guide-update'), skip('refactor'),
    `| commit-check | 필수 | 후보 대조 | ${state} | [완료](#completion-check) |`, `| commit | 필요 시 | 변경 | ${state} | ${link('commit.md')} |`];
  let text = swap(template, '# Task: T01 {작업명}', `# Task: ${T[name].key.taskId} demo`);
  text = swap(text, '- Plan ID: YYYY-MM-DD-feature', `- Plan ID: ${planId}`);
  text = swap(text, '- Phase ID: P01-phase', `- Phase ID: ${phaseId}`);
  text = swap(text, '- Task ID: P01-T01', `- Task ID: ${T[name].key.taskId}`);
  text = swap(text, /^## Goal\n\n.*$/m, '## Goal\n\n결과를 만든다.');
  const previous = T[name].after;
  text = swap(text, /^## Dependencies\n\n.*$/m, `## Dependencies\n\n- ${previous ? `[${T[previous].key.taskId}](../${taskFolder(previous)}/task.md)` : '[]'}`);
  text = swap(text, /(\| Stage \| Applicability \| Reason \/ Trigger \| Status \| Evidence \|\n\|[^\n]*\n)(?:\|[^\n]*\n)+/, (match, head) => head + rows.join('\n') + '\n');
  text = swap(text, /^\| \{완료 조건\(예: AC1\)\} \|.*$/m, '| AC1 | 명령 | 저장소 root | 통과 |\n| AC2 | 명령 | 저장소 root | 통과 |');
  text = swap(text, '- Resume Stage: {첫 적용 단계}', `- Resume Stage: ${commit ? '없음' : 'implementation'}`);
  if (!commit) return text;
  text = swap(text, '## Status: pending', '## Status: done');
  text = swap(text, /^- Validation Map:.*$/m, '- Validation Map:\n' +
    ['AC1', 'AC2'].map(id => '  - 검증: ' + id + ' · 결과: pass · 근거: [테스트](./test.md) · 예외: 없음').join('\n'));
  text = swap(text, /^- Review Snapshot Match:.*$/m, '- Review Snapshot Match: 해당 없음(리뷰 생략)');
  text = swap(text, '- Verdict: pending', '- Verdict: ready');
  text = swap(text, /^- Staging: .*$/m, '- Staging: 후보 1개');
  text = swap(text, /^- Commit Status: .*$/m, '- Commit Status: committed');
  return swap(text, '- Commit Hash: 없음', `- Commit Hash: ${commit}`);
}
const historyRecord = (number, kind, name) => [`## [기록 ${number}] task-${kind}-${planId}-${T[name].key.taskId}`, '',
  '- Checked At: 2026-01-02T10:00:00+09:00', `- Task: [${T[name].key.taskId}](../${folderOf(name)}/task.md)`, `- Result: ${kind} 기록`,
  '- Evidence: 없음', '- Status: 완료'].join('\n') + '\n';

// ---------------------------------------------------------------------------------------------------------------------

let fx;
// step에 처음 닿으면 강제 종료한다. 응답을 돌려주지 못하고 끊긴 세션을 대신한다.
const runnerSource = [
  'const [helper, command, step, ...args] = process.argv.slice(2);',
  'const module = await import(helper);',
  'let left = step;',
  "module[command]([command, ...args], { onStep: name => { if (name === left) process.kill(process.pid, 'SIGKILL'); } });",
  "process.stdout.write('finished');",
].join('\n');

// 도우미가 부르는 프로그램마다 인자와 창 숨김 여부를 적고 그대로 실행한다.
const recorderSource = [
  "const childProcess = require('node:child_process'), fs = require('node:fs'), { spawnSync } = childProcess;",
  "const file = __dirname + '/calls/' + require('node:crypto').randomUUID();",
  'childProcess.spawnSync = (program, args, options) => {',
  "  fs.appendFileSync(file, JSON.stringify({ argv: process.argv, program, args, hidden: options.windowsHide }) + '\\n');",
  '  return spawnSync(program, args, options);',
  '};',
  "require('node:module').syncBuiltinESMExports();",
].join('\n');
// Windows에서 도우미의 콘솔을 함께 쓰는 조회다. 도우미의 목록과 대조하려고 여기에 따로 적는다.
const shared = ['--exec-path', 'rev-parse', 'ls-files', 'ls-tree', 'check-ignore', 'merge-base', 'rev-list', 'for-each-ref', 'symbolic-ref', 'diff-tree',
  'show -s', 'reflog show', 'worktree list', 'config --get-all'];
/** 도우미가 그 프로젝트에서 부른 프로그램의 이름이다. Git은 하위 명령까지 적는다. Windows의 위 조회만 콘솔을 함께 쓰고 나머지는 모두 창을 숨겼는지 확인한다. */
function programsOf(project) {
  const names = new Set(), calls = fs.readdirSync(fx.calls).flatMap(file => read(path.join(fx.calls, file)).split('\n').slice(0, -1).map(line => JSON.parse(line)));
  for (const { argv, program, args, hidden } of calls) {
    if (!argv.some(arg => arg.startsWith(project))) continue;
    let words = args.includes('-C') ? args.slice(args.indexOf('-C') + 2) : [path.parse(program).name.toLowerCase()];
    while (words[0] === '-c') words = words.slice(2);
    const name = words[0] === 'config' ? 'config ' + words.find(word => /^--(get-all|add|unset)$/.test(word))
      : words.slice(0, /^(show|reflog|worktree)$/.test(words[0]) ? 2 : 1).join(' ');
    // macOS의 mount는 창 숨김 값 없이 부른다.
    assert.equal(hidden, name === 'mount' ? undefined : process.platform !== 'win32' || !shared.includes(name), name);
    names.add(name);
  }
  return names;
}

const exec = (file, args, cwd = fx.base) => new Promise((resolve, reject) => {
  execFile(file, args, { cwd, env: fx.env, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 26, timeout: 300000 }, (error, stdout, stderr) => {
    if (error && typeof error.code !== 'number' && !error.signal || error?.signal && error.signal !== 'SIGKILL') return reject(error);
    resolve({ code: error ? error.code ?? null : 0, stdout, stderr });
  });
});
async function git(cwd, ...args) {
  assert(cwd.startsWith(fx.base + path.sep), 'only the isolated repositories');
  const out = await exec('git', args, cwd);
  assert.equal(out.code, 0, `git ${args.join(' ')}: ${out.stderr}`);
  return out.stdout.trimEnd();
}
const oidOf = (cwd, revision) => git(cwd, 'rev-parse', '--verify', `${revision}^{commit}`);

/** 배포 폴더의 스킬 하나만 복사한 설치 사본의 도우미다. 그 단계의 진입 스킬이 가진 사본을 쓴다. */
const helperOf = skill => {
  const own = path.join(fx.install, skill, `prj-memory-${skill}`, 'references');
  return path.join(own, ...skill === 'execute' ? [] : ['bundled', 'memory-execute', 'references'], 'worktrees.mjs');
};
const owner = { propose: 'plan', preview: 'tidy', remove: 'tidy', progress: 'explain', inspect: 'intake' };
/** 도우미를 별도 프로세스로 부른다. inspect는 단계를 가리지 않는 판별이라 스킬을 고를 수 있다. */
async function cli(args, skill = owner[args[0]] ?? 'execute') {
  const out = await exec(process.execPath, ['--require', fx.recorder, helperOf(skill), ...args]);
  assert.match(out.stdout, /^\{.*\}\n$/, out.stdout + out.stderr);
  return { exit: out.code, result: JSON.parse(out.stdout) };
}
const transient = ['busy', 'journal-conflict', 'root-unreachable', 'unreadable-control'];
/** 다른 세션이 쓰는 순간에 걸리면 안내대로 같은 명령을 다시 보낸다. 그 밖의 결과는 그대로 돌려준다. */
async function settled(run) {
  for (let left = 50; ; left--) {
    const out = await run(), { reasons } = out.result;
    if (!left || !['error', 'retry', 'blocked'].includes(out.result.status) || !reasons.length || !reasons.every(reason => transient.includes(reason))) return out;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
function requestFile(value) {
  const file = path.join(fx.base, 'requests', `${id()}.json`);
  put(file, JSON.stringify({ version: 1, ...value }));
  return file;
}
/** 요청 값이나 이미 쓴 요청 파일을 보내고 상태를 확인한다. */
async function send(command, project, value, status) {
  const out = await cli([command, project, typeof value === 'string' ? value : requestFile(value)]);
  assert.equal(out.result.status, status, show(out));
  return out.result;
}
/** 명령을 step에서 강제 종료하고, 그 프로세스 번호를 아무도 쓰지 않는 번호로 바꾼다. 번호가 다시 쓰이면 소유자가 살아 있는 것으로 보인다. */
async function crash(step, project, args) {
  const out = await exec(process.execPath, ['--require', fx.recorder, fx.runner, pathToFileURL(helperOf('execute')).href, args[0], step, ...args.slice(1)]);
  assert.deepEqual([out.stdout, out.stderr], ['', ''], `not killed at ${step}`);
  const lock = path.join(project, '.memory/worktrees/writer.lock');
  put(lock, JSON.stringify({ ...JSON.parse(read(lock)), pid: 2 ** 31 - 4 }, null, 2) + '\n');
}

/** 폴더 안의 모든 항목이다. skip에 든 상대 경로와 그 아래는 뺀다. */
function snapshot(root, skip = []) {
  const found = {};
  (function walk(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (skip.includes(relative)) continue;
      if (entry.isDirectory()) { found[relative + '/'] = null; walk(path.join(dir, entry.name), relative + '/'); }
      else found[relative] = hash(fs.readFileSync(path.join(dir, entry.name)));
    }
  })(root, '');
  return found;
}
const historyOf = space => {
  const dir = path.join(space, '.memory/history');
  return fs.readdirSync(dir).sort().map(name => read(path.join(dir, name))).join('\n');
};
const doneRecords = (space, name) => historyOf(space).split('\n').filter(line => line.endsWith(` task-done-${planId}-${T[name].key.taskId}`)).length;
const registryOf = project => JSON.parse(read(path.join(project, '.memory/worktrees/registry.json')));

async function newProject(names) {
  const project = path.join(fx.base, `repo-${id().slice(0, 8)}`), memory = path.join(project, '.memory');
  fs.mkdirSync(project);
  await git(project, 'init', '-q');
  put(path.join(project, '.gitignore'), '/.memory/\n');
  put(path.join(project, 'README.md'), 'fixture\n');
  await git(project, 'add', '--', '.gitignore', 'README.md');
  await git(project, 'commit', '-q', '-m', 'init');
  put(path.join(memory, 'current.md'), idle);
  put(path.join(memory, 'plans', `${planId}.md`), ['# Plan: demo', '', `- Plan ID: ${planId}`, '- Date: 2026-01-01', '- Status: pending', '', '## Goal', '',
    '데모를 만든다.', '', '## Phases', '', '| Phase | Status | Summary | Blueprint |', '| :--- | :--- | :--- | :--- |',
    `| P01 | pending | 핵심 (0/${names.length}) | [P01](../phases/${planId}/${phaseId}/phase.md) |`, '', '## Next Step', '', 'P01을 진행한다.', ''].join('\n'));
  put(path.join(memory, 'phases', planId, phaseId, 'phase.md'), ['# Phase: P01 core', '', `- Plan: [전체 Plan](../../../plans/${planId}.md)`, '- Status: pending', '',
    '## Tasks', '', '| Task | Status | Depends On | Summary | Blueprint |', '| :--- | :--- | :--- | :--- | :--- |',
    ...names.map(name => `| T${T[name].key.taskId.slice(-2)} | pending | 없음 | ${T[name].slug} | [${T[name].key.taskId}](./${taskFolder(name)}/task.md) |`),
    '', '## Progress', '', `- done: 0/${names.length}`, '- active: 없음', ''].join('\n'));
  for (const name of names) put(taskFile(project, name), taskDoc(name));
  put(path.join(memory, 'history/2026-01-01.md'), '# 2026-01-01\n\n' + names.map((name, index) => historyRecord(index + 1, 'registered', name)).join('\n'));
  return project;
}

const declare = name => ({ key: T[name].key, writes: T[name].writes, reads: [], contracts: [], integrationRequired: true });
const approvedAt = '2026-12-18T09:00:00+09:00';
/** 제안의 후보 흐름으로 배정 요청을 만든다. root에 든 Task의 흐름은 루트가 맡는다. */
function assignment(project, proposal, proposed, root) {
  const spaces = proposed.streams.filter(stream => stream.state === 'candidate').map(({ space, tasks }) => ({
    ...root && tasks.some(task => nameOf(task.key) === root) ? { role: 'root', path: project, branch: `prj/root/${proposal.batchId}` }
      : { role: 'worker', path: space.path, branch: space.branch },
    tasks: tasks.map(({ key: task, revision, contractHash }) => ({ key: task, revision, contractHash })), disposable: false, autoRemove: false, cleanupApproval: null,
  }));
  const integrationId = hash(`${proposal.batchId}\0integration`).slice(0, 32);
  spaces.push({ role: 'integration', path: path.join(`${project}.worktrees`, proposal.batchId, integrationId), branch: `prj/integration/${proposal.batchId}`,
    tasks: [], disposable: false, autoRemove: false, cleanupApproval: null });
  return { version: 1, operationId: id(), rootId: id(), proposal, baseOid: proposed.base.oid, proposalHash: proposed.proposalHash, spaces, approval: null };
}
/** 승인한 배정을 예약하고 공간을 준비한다. */
async function prepare(project, request) {
  const { fingerprint } = await send('assign', project, request, 'ready');
  assert.equal(fs.existsSync(path.join(project, '.memory/worktrees')), false, 'nothing is written before the approval');
  await send('assign', project, { ...request, approval: { evidence: '사용자: 배정표와 지문을 보고 승인함', fingerprint, checkedAt: approvedAt } }, 'reserved');
  await send('provision', project, { operationId: id(), batchId: request.proposal.batchId, fingerprint }, 'prepared');
  const { spaces } = registryOf(project).batches[0];
  assert.deepEqual(spaces.filter(space => space.role !== 'integration' && space.state !== 'prepared'), []);
  return { project, batchId: request.proposal.batchId, base: request.baseOid, commits: {}, records: new Map(),
    pathOf: name => spaces.find(space => space.tasks.some(task => nameOf(task.key) === name)).path, integration: spaces.find(space => space.role === 'integration') };
}

/** 한 세션이 자기 공간에서 Task를 커밋하고 완료 기록까지 남긴다. 결과 기록과 수집은 하지 않는다. */
async function finishTask(ctx, name) {
  const space = ctx.pathOf(name), dir = taskDir(space, name);
  put(path.join(space, ...T[name].writes[0].split('/')), `export const ${name.toLowerCase()} = 1;\n`);
  await git(space, 'add', '--', ...T[name].writes);
  await git(space, 'commit', '-q', '-m', `feat: ${name}`, '-m', `Plan: ${planId}\nPhase: ${phaseId}\nTask: ${T[name].key.taskId}`);
  const commit = ctx.commits[name] = await oidOf(space, 'HEAD');
  put(path.join(dir, 'task.md'), taskDoc(name, commit));
  put(path.join(dir, 'implementation.md'), `# 구현\n\n${name}를 만들었다. [증거](./evidence/proof.txt)\n`);
  put(path.join(dir, 'test.md'), '# 검증\n\n시험 통과\n');
  put(path.join(dir, 'commit.md'), `# 커밋\n\n${commit}\n\n## Working File Cleanup\n\n- 지운 것 없음\n`);
  put(path.join(dir, 'evidence/proof.txt'), `${name}의 검증을 마쳤다.\n`);
  const records = ctx.records.get(space) ?? [];
  records.push(name);
  ctx.records.set(space, records);
  const registered = space === ctx.project ? (historyOf(space).match(/^## \[기록 \d+\] task-registered/gm) ?? []).length : 0;
  put(path.join(space, '.memory/history/2026-01-02.md'), '# 2026-01-02\n\n' + records.map((item, index) => historyRecord(registered + index + 1, 'done', item)).join('\n'));
  put(path.join(space, '.memory/current.md'), idle);
  return commit;
}
const resultOf = (ctx, name) => settled(() => cli(['result', ctx.pathOf(name), ...keyArgs(name)]));
const collect = (ctx, name, from = ctx.pathOf(name)) => cli(['collect', from, ...keyArgs(name)]);
const ready = async (ctx, name) => {
  const { result } = await cli(['readiness', ctx.pathOf(name), ...keyArgs(name), 'start']);
  return [result.status, ...(result.reasons ?? []).map(reason => reason.code ?? reason)];
};
/** 옮기기 전 보고와 증거의 지문이다. */
const reportsOf = (ctx, name) => Object.fromEntries(['implementation.md', 'test.md', 'commit.md', 'evidence/proof.txt']
  .map(file => [file, hash(fs.readFileSync(path.join(taskDir(ctx.pathOf(name), name), file)))]));
async function finishAndCollect(ctx, name) {
  await finishTask(ctx, name);
  const reports = reportsOf(ctx, name);
  assert.equal((await resultOf(ctx, name)).result.status, 'recorded');
  assert.equal((await collect(ctx, name)).result.status, 'collected');
  return reports;
}

/** 사용자가 세션에서 실행한 검증을 적은 근거다. */
function evidence(oid) {
  const file = path.join(fx.base, 'requests', `${id()}.md`);
  put(file, `# 검증\n\n- 후보: ${oid}\n- 명령: node --test\n- 작업 폴더: 통합 공간\n- 종료값: 0\n- 결과: 확인함\n- 하지 못한 검증: 없음\n`);
  return file;
}
const startIntegration = (ctx, status, task = null) =>
  send('integrate', ctx.project, { action: 'start', attempt: id(), task: task && T[task].key, confirmed: null, replaces: null, rootWork: [] }, status);
const finishIntegration = (ctx, candidate, verdict, status) =>
  send('integrate', ctx.project, { action: 'finish', attempt: candidate.attempt, rootWork: [], verdict, evidence: evidence(candidate.candidateOid) }, status);
const statesOf = result => Object.fromEntries(result.results.map(item => [nameOf(item.key), [item.state, ...item.reasons.map(reason => reason.code)].join(' ')]));

/** 통합 브랜치의 후보를 만들어 전체 검증을 기록한다. */
async function verifyPromotion(ctx) {
  const { tasks, promotion } = await send('promote', ctx.project, { action: 'start', attempt: id(), batchId: ctx.batchId, replaces: null }, 'candidate');
  const checks = tasks.filter(task => task.state === 'included')
    .flatMap(({ key: task, criteria }) => criteria.map(text => ({ task, criteria: text, result: 'passed', reason: null })));
  checks.push({ task: null, criteria: '프로젝트 전체 회귀', result: 'passed', reason: null });
  await send('promote', ctx.project, { action: 'finish', attempt: promotion.attempt, checks, evidence: evidence(promotion.candidateOid) }, 'verified');
  return { attempt: promotion.attempt, tasks: Object.fromEntries(tasks.map(task => [nameOf(task.key), task.state])) };
}
const applyRequest = (attempt, approval = null) => ({ action: 'apply', attempt, rootWork: [], approval });

const progressOf = async project => {
  const out = await cli(['progress', project, planId]);
  assert.equal(out.result.status, 'listed', show(out));
  const { work, integration } = out.result.plan, ratio = ({ numerator, denominator, unknownKeys }) => `${numerator}/${denominator}` + '?'.repeat(unknownKeys.length);
  return { ...out.result, counted: [ratio(work), ratio(integration)] };
};
const preview = async project => (await cli(['preview', project])).result;
/** 후보표에서 고른 공간의 정리 요청이다. */
function removalOf({ rootId, rows }, paths) {
  const items = paths.map(space => {
    const row = rows.find(item => item.path === space);
    return { batchId: row.batchId, workspaceId: row.workspaceId, path: row.path, snapshotHash: row.snapshotHash,
      approval: { evidence: '사용자: 후보표에서 이 공간을 고름', checkedAt: '2026-12-18T11:00:00+09:00' } };
  });
  return { operationId: id(), rootId, items };
}

// ---------------------------------------------------------------------------------------------------------------------

describe('parallel flow', { concurrency: true }, () => {
  before(() => {
    const base = fs.realpathSync.native(ownedTemp(path.join(fs.realpathSync.native(os.tmpdir()), 'grill-wt-flow-')));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    const config = path.join(base, 'global.gitconfig');
    put(config, '[init]\n\tdefaultBranch = main\n[user]\n\tname = fixture\n\temail = fixture@example.invalid\n');
    fx = { base, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config, GIT_CEILING_DIRECTORIES: base }, install: path.join(base, 'install'), runner: path.join(base, 'runner.mjs'),
      recorder: path.join(base, 'recorder.cjs'), calls: path.join(base, 'calls') };
    put(fx.runner, runnerSource);
    put(fx.recorder, recorderSource);
    fs.mkdirSync(fx.calls);
    for (const skill of ['plan', 'intake', 'execute', 'review', 'explain', 'tidy']) {
      const name = `prj-memory-${skill}`;
      fs.cpSync(path.join(repository, 'skills', name), path.join(fx.install, skill, name), { recursive: true });
    }
  });
  after(() => {
    if (!fx?.base) return;
    assert.equal(path.dirname(fx.base), fs.realpathSync.native(os.tmpdir()));
    fs.rmSync(fx.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test('approved work runs side by side, comes back once and is cleaned up only where the user chose', async () => {
    const project = await newProject(['A', 'B', 'C', 'E']), memory = path.join(project, '.memory');
    put(path.join(memory, 'notes.md'), '사용자 메모\n');

    // 제안은 읽기만 하고, 승인 전의 배정 확인도 아무것도 쓰지 않는다.
    const untouched = snapshot(project);
    const proposal = { batchId: id(), base: 'main', generated: [], tasks: ['A', 'B', 'C', 'E'].map(declare) };
    const proposed = await send('propose', project, proposal, 'proposed');
    assert.deepEqual(proposed.streams.map(stream => stream.tasks.map(task => nameOf(task.key)).join()), ['A,C', 'B', 'E']);
    const request = assignment(project, proposal, proposed, 'E');
    await send('assign', project, request, 'ready');
    assert.deepEqual(snapshot(project), untouched);
    const ctx = await prepare(project, request);
    assert.equal(ctx.pathOf('E'), project);
    assert.equal(ctx.pathOf('A'), ctx.pathOf('C'));

    // 세 세션이 함께 시작한다. C는 A가 끝날 때까지 기다린다.
    assert.deepEqual(await Promise.all(['A', 'B', 'E'].map(name => ready(ctx, name))), [['ready'], ['ready'], ['ready']]);
    assert.equal((await ready(ctx, 'C'))[0], 'waiting');
    await Promise.all(['A', 'B', 'E'].map(name => finishTask(ctx, name)));
    for (const out of await Promise.all(['A', 'B', 'E'].map(name => resultOf(ctx, name)))) assert.equal(out.result.status, 'recorded', show(out));
    // 같은 공간의 다음 작업은 루트가 결과를 받기 전에도 이어 간다.
    assert.deepEqual(await ready(ctx, 'C'), ['ready']);
    assert.deepEqual((await progressOf(project)).counted, ['1/4', '0/4']);

    // A의 결과를 옮기던 실행이 끊기고, 그동안 B는 기다린다. 다시 연 루트가 남은 일을 한 번만 마친다.
    const reports = Object.fromEntries(['A', 'B', 'E'].map(name => [name, reportsOf(ctx, name)]));
    await crash('applied', project, ['collect', ctx.pathOf('A'), ...keyArgs('A')]);
    const waiting = (await collect(ctx, 'B')).result;
    assert.deepEqual([waiting.status, waiting.reasons], ['retry', ['busy']]);
    assert.equal((await cli(['status', project])).result.lock.owner, 'ended');
    const resumed = await cli(['collect', project]);
    assert.equal(resumed.result.results.filter(item => item.status === 'collected').length, 3, show(resumed));

    // C의 응답을 받지 못해 다시 보내도, 두 세션이 함께 보내도 더 쓰지 않는다.
    reports.C = await finishAndCollect(ctx, 'C');
    const received = snapshot(project);
    const repeats = [['C'], ['C', project], ['B']].map(([name, from]) => settled(() => collect(ctx, name, from)));
    for (const out of await Promise.all(repeats)) assert.equal(out.result.status, 'duplicate', show(out));
    assert.deepEqual(snapshot(project), received);
    const names = ['A', 'B', 'C', 'E'], receipts = path.join(memory, 'worktrees/receipts');
    const collected = fs.readdirSync(receipts).map(file => JSON.parse(read(path.join(receipts, file))));
    assert.deepEqual(collected.map(receipt => nameOf(receipt.task)).sort(), names);
    assert.deepEqual(names.map(name => doneRecords(project, name)), [1, 1, 1, 1]);
    // 결과 ID는 안내에 적힌 값으로 직접 계산한 것과 같고, 수신 기록이 가리키는 번호는 루트 이력의 그 작업 완료 기록이다.
    for (const { resultId, task, commitOid, workspaceId, events } of collected) {
      const name = nameOf(task), { spaces } = registryOf(project).batches[0];
      assert.equal(workspaceId, spaces.find(space => space.path === ctx.pathOf(name)).workspaceId);
      assert.equal(commitOid, ctx.commits[name]);
      assert.equal(resultId, hash(JSON.stringify(['prj-memory-result', 1, request.rootId, ctx.batchId, workspaceId, planId, phaseId, task.taskId, 1, commitOid, null])));
      const done = historyOf(project).match(new RegExp(`^## \\[기록 (\\d+)\\] task-done-${planId}-${task.taskId}$`, 'm'));
      assert(events.some(event => event.rootRecord === Number(done[1])), JSON.stringify({ events, done: done[0] }));
    }
    assert.deepEqual((await progressOf(project)).counted, ['4/4', '0/4']);

    // 검증을 통과한 결과만 하나씩 통합한다. 기준 브랜치는 움직이지 않는다.
    for (let left = names.length; left; left--) {
      const { candidate } = await startIntegration(ctx, 'candidate');
      await finishIntegration(ctx, candidate, 'passed', 'integrated');
    }
    assert.deepEqual(statesOf(await startIntegration(ctx, 'none')), { A: 'integrated', B: 'integrated', C: 'integrated', E: 'integrated' });
    assert.deepEqual((await progressOf(project)).counted, ['4/4', '4/4']);
    assert.equal(await oidOf(project, 'main'), ctx.base);

    // 반영은 결과를 본 뒤의 승인으로만 한다. 배정의 승인은 반영의 승인이 아니다.
    const { attempt } = await verifyPromotion(ctx);
    const { promotion } = await send('promote', project, applyRequest(attempt), 'ready');
    // 배정의 승인을 그대로 다시 쓴 것과, 지문만 바꾸고 시각은 배정 때인 것 모두 멈춘다.
    const { approval: assigned } = registryOf(project).batches[0];
    for (const [approval, reasons] of [[{ evidence: assigned.evidence, fingerprint: assigned.fingerprint, checkedAt: assigned.checkedAt }, ['approval-mismatch', 'approval-early']],
      [{ evidence: '사용자: 배정 때의 승인', fingerprint: promotion.fingerprint, checkedAt: approvedAt }, ['approval-early']]]) {
      const refused = await send('promote', project, applyRequest(attempt, approval), 'held');
      assert.deepEqual(refused.reasons.map(item => item.code), reasons);
    }
    assert.equal(await oidOf(project, 'main'), ctx.base);
    const rows = (await progressOf(project)).tasks;
    assert(rows.every(row => row.promoted === false), JSON.stringify(rows));
    const applied = await send('promote', project, applyRequest(attempt, { evidence: '사용자: 표를 보고 main에 반영을 승인함', fingerprint: promotion.fingerprint, checkedAt: promotion.verifiedAt }), 'promoted');
    assert.deepEqual([applied.promotion.pushed, await oidOf(project, 'main')], [false, promotion.candidateOid]);
    for (const name of names) await git(project, 'merge-base', '--is-ancestor', ctx.commits[name], 'main');
    const counted = await progressOf(project);
    assert.deepEqual([counted.counted, counted.tasks.every(row => row.promoted)], [['4/4', '4/4'], true]);

    // 정리는 후보표를 보고 고른 공간만 한다. 고르지 않은 공간, 브랜치, 루트의 기록과 증거는 남는다.
    const table = await preview(project), chosen = ctx.pathOf('B'), refs = await git(project, 'for-each-ref', '--format=%(refname) %(objectname)');
    assert.deepEqual(table.rows.map(row => [row.role, row.eligible, ...row.reasons]), [['worker', true], ['worker', true], ['root', false, 'root'], ['integration', true]]);
    const recordsBefore = snapshot(memory, ['worktrees', 'history']), unapproved = removalOf(table, [chosen]);
    unapproved.items[0].approval = null;
    const kept = await send('remove', project, unapproved, 'held');
    assert.deepEqual([kept.items.map(item => [item.state, ...item.reasons]), fs.existsSync(chosen)], [[['held', 'approval-missing']], true]);
    await send('remove', project, removalOf(table, [chosen]), 'removed');
    assert.deepEqual([fs.existsSync(chosen), fs.existsSync(ctx.pathOf('A')), fs.existsSync(ctx.integration.path)], [false, true, true]);
    assert.equal(await git(project, 'for-each-ref', '--format=%(refname) %(objectname)'), refs);
    assert.deepEqual(snapshot(memory, ['worktrees', 'history']), recordsBefore);

    // 원래 폴더도 확인 결과를 보고 승인한 뒤에만 기준 브랜치로 돌아간다. 남은 작업 폴더와 브랜치는 그대로다.
    const back = approval => ({ operationId: id(), rootId: request.rootId, batchId: ctx.batchId, approval });
    const { release: shown } = await send('release', project, back(null), 'ready');
    assert.deepEqual([shown.base, shown.tasks.map(task => nameOf(task.key)), await git(project, 'branch', '--show-current')], ['main', ['E'], shown.branch]);
    await send('release', project, back({ evidence: '사용자: 원래 폴더를 main으로 되돌리기로 함', fingerprint: shown.fingerprint, checkedAt: promotion.verifiedAt }), 'released');
    assert.deepEqual([await git(project, 'branch', '--show-current'), await oidOf(project, 'HEAD')], ['main', promotion.candidateOid]);
    assert.equal(await git(project, 'for-each-ref', '--format=%(refname) %(objectname)'), refs);
    assert.deepEqual(snapshot(memory, ['worktrees', 'history']), recordsBefore);
    assert.deepEqual((await preview(project)).rows.map(row => [row.role, row.eligible]), [['worker', true], ['integration', true]]);

    // 끝난 뒤의 루트: 보고와 커밋이 맞고, 사용자 파일과 등록 기록은 처음 그대로다.
    for (const name of names) {
      const text = read(taskFile(project, name));
      assert.match(text, /^## Status: done$/m);
      assert(text.includes(`- Commit Hash: ${ctx.commits[name]}`));
      // 작업 폴더가 남긴 보고와 증거가 바이트까지 그대로 왔다. 작업 폴더의 것은 옮기기 전에 읽어 둔 값과 비교한다.
      for (const [file, bytes] of Object.entries(reports[name])) assert.equal(hash(fs.readFileSync(path.join(taskDir(project, name), file))), bytes, `${name} ${file}`);
      assert.equal(doneRecords(project, name), 1);
    }
    assert.match(read(path.join(memory, 'phases', planId, phaseId, 'phase.md')), /^- done: 4\/4$/m);
    for (const file of ['notes.md', 'history/2026-01-01.md']) assert.equal(hash(fs.readFileSync(path.join(memory, file))), untouched[`.memory/${file}`], file);
    assert.deepEqual((await progressOf(project)).counted, ['4/4', '4/4']);
    assert.equal(await git(project, 'remote'), '');

    // 콘솔을 함께 쓰는 조회와 창을 숨기는 프로그램이 이 흐름에 모두 나온다.
    const programs = programsOf(project), hidden = ['status', 'merge-tree', 'commit-tree', 'update-ref', 'switch', 'worktree add', 'worktree remove', 'config --add', 'node'];
    if (process.platform === 'win32') hidden.push('powershell');
    assert.deepEqual([...shared, ...hidden].filter(name => !programs.has(name)), []);
  });

  test('each problem holds only its own work while the rest reaches the base', async () => {
    const names = ['A', 'B', 'D', 'F', 'G', 'Z'], project = await newProject(names);

    // 외부 선행 Z가 끝나지 않은 G는 배정되지 않고, 나머지는 후보가 된다.
    const proposal = { batchId: id(), base: 'main', generated: [], tasks: ['A', 'B', 'D', 'F', 'G'].map(declare) };
    const proposed = await send('propose', project, proposal, 'proposed');
    assert.deepEqual(proposed.streams.map(stream => stream.tasks.map(task => nameOf(task.key)).join()), ['A', 'B', 'D', 'F']);
    assert.deepEqual(proposed.held.map(item => [nameOf(item.key), item.reasons, item.evidence[0].keys.map(nameOf)]), [['G', ['after-pending'], ['Z']]]);
    proposal.tasks.pop();
    const ctx = await prepare(project, assignment(project, proposal, await send('propose', project, proposal, 'proposed')));

    // 시작한 뒤 D의 설계가 바뀌었다. D만 멈추고 나머지는 그대로 한다.
    put(taskFile(project, 'D'), swap(read(taskFile(project, 'D')), '결과를 만든다.', '다른 결과를 만든다.'));
    assert.deepEqual(await Promise.all(['A', 'B', 'D', 'F'].map(name => ready(ctx, name))), [['ready'], ['ready'], ['stale', 'contract-changed'], ['ready']]);
    for (const name of ['A', 'B', 'F']) await finishAndCollect(ctx, name);
    // 바뀐 설계를 모르고 마친 D의 결과는 루트가 받지 않고 등록 기록을 그대로 둔다.
    await finishTask(ctx, 'D');
    assert.equal((await resultOf(ctx, 'D')).result.status, 'recorded');
    const { result: stale } = await collect(ctx, 'D');
    assert.deepEqual([stale.status, stale.reasons], ['stale', ['contract-changed']]);
    assert.match(read(taskFile(project, 'D')), /^## Status: pending$/m);
    assert.deepEqual((await progressOf(project)).counted, ['3/6', '0/6']);

    // F는 합친 상태의 검증에 실패했다. F만 보류되고 통합 브랜치에는 들어가지 않는다.
    for (const name of ['A', 'F', 'B']) {
      const { candidate } = await startIntegration(ctx, 'candidate', name);
      await finishIntegration(ctx, candidate, name === 'F' ? 'failed' : 'passed', name === 'F' ? 'held' : 'integrated');
    }
    assert.deepEqual(statesOf(await startIntegration(ctx, 'waiting')), { A: 'integrated', B: 'integrated', D: 'uncollected', F: 'held validation-failed' });
    assert.deepEqual((await progressOf(project)).counted, ['3/6', '2/6']);

    // 반영 승인표는 빠지는 작업을 알리고, 승인하면 통합한 것만 기준 브랜치에 들어간다.
    const { attempt, tasks } = await verifyPromotion(ctx);
    assert.deepEqual(tasks, { A: 'included', B: 'included', D: 'uncollected', F: 'held' });
    const { promotion } = await send('promote', project, applyRequest(attempt), 'ready');
    await send('promote', project, applyRequest(attempt, { evidence: '사용자: 보류를 알고 반영을 승인함', fingerprint: promotion.fingerprint, checkedAt: promotion.verifiedAt }), 'promoted');
    const inMain = async name => (await exec('git', ['merge-base', '--is-ancestor', ctx.commits[name], 'main'], project)).code === 0;
    assert.deepEqual(await Promise.all(['A', 'B', 'D', 'F'].map(inMain)), [true, true, false, false]);

    // 끝나지 않은 공간은 정리 후보가 아니다. 후보표를 본 뒤 A에 새 파일이 생기면 그 표로는 아무것도 지우지 않는다.
    const rowsOf = found => found.rows.map(row => [row.role, row.eligible, ...row.reasons]);
    const table = await preview(project), spaces = ['A', 'B', 'D', 'F'].map(ctx.pathOf), held = [['worker', false, 'task-open'], ['worker', false, 'integration-pending'], ['integration', false, 'work-remaining']];
    assert.deepEqual(rowsOf(table), [['worker', true], ['worker', true], ...held]);
    const draft = path.join(ctx.pathOf('A'), 'draft.txt');
    put(draft, '아직 옮기지 않은 메모\n');
    const refused = await send('remove', project, removalOf(table, spaces.slice(0, 2)), 'held');
    assert.deepEqual(refused.items.map(item => item.reasons), [['untracked-files'], ['snapshot-changed']]);
    assert(spaces.every(space => fs.existsSync(space)));
    // 다시 조회하면 A만 보류되고 B는 정리할 수 있다.
    const again = await preview(project);
    assert.deepEqual(rowsOf(again), [['worker', false, 'untracked-files'], ['worker', true], ...held]);
    await send('remove', project, removalOf(again, [ctx.pathOf('B')]), 'removed');
    assert.deepEqual(spaces.map(space => fs.existsSync(space)), [true, false, true, true]);
    assert.equal(read(draft), '아직 옮기지 않은 메모\n');
    assert.deepEqual((await progressOf(project)).counted, ['3/6', '2/6']);
    // 원래 폴더가 기준 브랜치에 있으면 반영은 merge로 한다.
    assert(programsOf(project).has('merge'));
  });

  test('single work, old records and unregistered worktrees stay as they were in every separately installed skill', async () => {
    // 병렬 기능을 쓰지 않는 프로젝트다. 완료·보류한 옛 기록과 옛 상태 파일, 등록하지 않은 linked worktree가 있다.
    const project = await newProject(['A', 'B']), linked = project + '-linked', memory = path.join(project, '.memory');
    put(taskFile(project, 'A'), '# Task: 예전 형식\n\n## Status: done\n\n- Commit Hash: 0123456\n');
    put(taskFile(project, 'B'), swap(taskDoc('B'), '## Status: pending', '## Status: blocked'));
    put(path.join(memory, 'state', planId, 'plan.json'), '{"old":true}\n');
    await git(project, 'worktree', 'add', '-q', '-b', 'topic', linked);
    put(path.join(linked, '.memory/current.md'), idle);
    const before = [snapshot(project), snapshot(linked)];
    const calls = [['inspect'], ['status'], ['progress', planId], ['preview'], ['collect'], ['readiness', ...keyArgs('B'), 'start'], ['result', ...keyArgs('B')]];
    const expected = [['single', null], ['single', null], ['not-managed'], ['not-managed'], ['blocked', 'not-managed'], ['blocked', 'not-managed'], ['blocked', 'not-managed']];
    const skills = fs.readdirSync(fx.install);
    assert.equal(skills.length, 6);
    await Promise.all(skills.map(async skill => {
      assert.deepEqual(fs.readFileSync(helperOf(skill)), helperBytes, skill + ': the installed helper is the current one');
      for (const at of [project, linked]) for (const [index, [command, ...rest]] of calls.entries()) {
        const { result } = await cli([command, at, ...rest], skill);
        assert.deepEqual(command === 'inspect' || command === 'status' ? [result.mode, result.reason] : [result.status, ...result.reasons], expected[index], `${skill} ${command}`);
      }
    }));
    // 단일 작업의 이력 기록은 그대로 되고, 있던 기록은 한 바이트도 바뀌지 않는다.
    const body = path.join(fx.base, 'requests', 'body.md');
    put(body, `title: task-registered-${planId}-P01-T02\n- Task: [P01-T02](../${folderOf('B')}/task.md)\n- Result: 단일 작업\n- Evidence: 없음\n- Status: 완료\n`);
    const added = await exec(process.execPath, [path.join(path.dirname(helperOf('execute')), 'append-history.mjs'), memory, body]);
    assert.equal(added.code, 0, added.stdout + added.stderr);
    const after = snapshot(project), extra = Object.keys(after).filter(file => !(file in before[0]));
    assert.deepEqual([extra.length, extra.every(file => file.startsWith('.memory/history/'))], [1, true]);
    assert.deepEqual([Object.fromEntries(Object.entries(after).filter(([file]) => !extra.includes(file))), snapshot(linked)], before);

    // Git이 추적하는 .memory에서는 읽기만 하는 제안까지만 되고, 승인한 배정도 쓰지 않는다.
    const shared = await newProject(['A', 'B']);
    await git(shared, 'add', '-f', '--', '.memory');
    await git(shared, 'commit', '-q', '-m', 'share memory');
    const tracked = snapshot(shared), proposal = { batchId: id(), base: 'main', generated: [], tasks: ['A', 'B'].map(declare) };
    const request = assignment(shared, proposal, await send('propose', shared, proposal, 'proposed')), checked = await cli(['assign', shared, requestFile(request)]);
    assert.deepEqual([checked.exit, checked.result.status, checked.result.reason, checked.result.fingerprint], [1, 'blocked', 'tracked-memory', null]);
    const approval = { evidence: '사용자: 배정표와 지문을 보고 승인함', fingerprint: '0'.repeat(64), checkedAt: approvedAt };
    assert.equal((await send('assign', shared, { ...request, approval }, 'blocked')).reason, 'tracked-memory');
    assert.deepEqual(snapshot(shared), tracked);
  });

  test('each skill installed alone keeps every link inside itself, and a missing guide is found', () => {
    const documents = dir => fs.readdirSync(dir, { recursive: true }).map(file => path.join(dir, file)).filter(file => file.endsWith('.md'));
    const problems = dir => checkLinks(dir, documents(dir)).diagnostics.filter(({ severity, message }) => severity === 'error' || message.includes('저장소 밖'));
    for (const skill of fs.readdirSync(fx.install)) {
      const dir = path.join(fx.install, skill, `prj-memory-${skill}`);
      assert.deepEqual(problems(dir), [], skill);
      // 병렬 안내와 단일 작업의 규약이 한 묶음에 있다. 고르지 않은 스킬은 설치 폴더에 생기지 않는다.
      for (const file of ['worktrees.md', 'conventions.md', 'resume.md']) assert(fs.existsSync(path.join(path.dirname(helperOf(skill)), file)), `${skill} ${file}`);
      assert.deepEqual(fs.readdirSync(path.join(fx.install, skill)), [`prj-memory-${skill}`]);
    }
    const damaged = path.join(fx.base, 'damaged');
    fs.cpSync(path.join(fx.install, 'explain', 'prj-memory-explain'), damaged, { recursive: true });
    assert.deepEqual(problems(damaged), []);
    fs.rmSync(path.join(damaged, 'references/bundled/memory-execute/references/worktrees.md'));
    assert(problems(damaged).some(({ message }) => message.includes('worktrees.md')));
  });
});
