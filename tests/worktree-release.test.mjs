import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';

// 루트가 Task 하나를 맡은 배정을 실제로 준비·수집·통합·반영한 격리 저장소다. 실행하는 명령의 cwd와 Git 설정은 이 임시 폴더 안에서만 고른다.
const references = fileURLToPath(new URL('../.agents/skills/memory-execute/references/', import.meta.url));
const helper = path.join(references, 'worktrees.mjs');
const read = file => fs.readFileSync(file, 'utf8');
const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
const json = file => JSON.parse(read(file));
const hash = value => createHash('sha256').update(value).digest('hex');
const id = () => randomBytes(16).toString('hex');
const temp = fs.realpathSync.native(os.tmpdir());
const base = ownedTemp(path.join(temp, 'grill-wt-release-'));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
env.GIT_CONFIG_NOSYSTEM = '1';
env.GIT_CONFIG_GLOBAL = path.join(base, 'global.gitconfig');
put(env.GIT_CONFIG_GLOBAL, '[init]\n\tdefaultBranch = main\n[user]\n\tname = fixture\n\temail = fixture@example.invalid\n');
after(() => {
  assert.equal(fs.realpathSync.native(base), base);
  assert.equal(path.dirname(base), temp);
  fs.rmSync(base, { recursive: true, maxRetries: 3 });
});
const run = (cwd, program, args) => {
  assert(cwd === base || cwd.startsWith(base + path.sep));
  return execFileSync(program, args, { cwd, env, windowsHide: true, encoding: 'utf8', timeout: 600000 });
};
const git = (cwd, ...args) => run(cwd, 'git', args).trimEnd();
function cli(args, expect) {
  let stdout, exit = 0;
  try { stdout = run(base, process.execPath, [helper, ...args]); }
  catch (error) { if (!error.stdout) throw error; exit = error.status; stdout = error.stdout; }
  const out = JSON.parse(stdout);
  assert.equal(out.status, expect, stdout);
  assert.equal(exit, ({ error: 2, blocked: 1, changed: 1, held: 1, unfinished: 1, busy: 1, invalid: 1 })[expect] ?? 0);
  return out;
}

const key = { planId: '2026-01-01-demo', phaseId: 'P01-core', taskId: 'P01-T01' };
const { planId, phaseId, taskId } = key;
const relative = 'phases/' + planId + '/' + phaseId + '/T01-first';
const taskDir = dir => path.join(dir, '.memory', relative);
const control = dir => path.join(dir, '.memory', 'worktrees');
const idle = '# Current Context\n\n## Active Task\n\n없음\n';
const template = read(path.join(references, 'templates.md')).match(/^## Task\n[\s\S]*?^```markdown\n([\s\S]*?)^```$/m)[1];

/** 완료 시에도 배정의 계약 지문은 같다. 실제 완료 검사기와 이관을 통과하는 보고·증거를 둔다. */
function taskText(commit, policy = 'auto') {
  const done = commit !== undefined;
  const state = done ? 'passed' : 'pending';
  const step = name => '| ' + name + ' | 필수 | 수행 | ' + state + ' | ' + (done ? '[근거](./' + name + '.md)' : '없음') + ' |';
  const skip = name => '| ' + name + ' | 해당 없음 | 사전 확인 | skipped | 없음 |';
  const rows = [skip('reference'), skip('design-guide-update'), step('implementation'), skip('review'), skip('review-action'),
    step('test'), skip('guide-update'), skip('refactor'),
    '| commit-check | 필수 | 후보 대조 | ' + state + ' | [완료](#completion-check) |',
    commit === null ? '| commit | 필요 시 | ' + (policy === 'none' ? '변경을 커밋하지 않기로 했다.' : '변경 없음') + ' | skipped | 없음 |'
      : '| commit | 필요 시 | 변경 | ' + state + ' | ' + (done ? '[반영](./commit.md)' : '없음') + ' |'];
  let text = template.replace('YYYY-MM-DD-feature', planId).replace('P01-phase', phaseId)
    .replace('- Commit Policy: auto', '- Commit Policy: ' + policy)
    .replace(/^## Dependencies\n\n.*$/m, '## Dependencies\n\n- []')
    .replace(/(\| Stage \| Applicability \| Reason \/ Trigger \| Status \| Evidence \|\n\|[^\n]*\n)(?:\|[^\n]*\n)+/,
      (_, header) => header + rows.join('\n') + '\n')
    .replace(/^\| \{완료 조건\(예: AC1\)\} \|.*$/m, '| AC1 | 명령 | 루트 | 통과 |\n| AC2 | 명령 | 루트 | 통과 |')
    .replace('- Resume Stage: {첫 적용 단계}', '- Resume Stage: ' + (done ? '없음' : 'implementation'));
  if (!done) return text;
  text = text.replace('## Status: pending', '## Status: done').replace('- Verdict: pending', '- Verdict: ready')
    .replace(/^- Validation Map:.*$/m, '- Validation Map:\n' +
      ['AC1', 'AC2'].map(id => '  - 검증: ' + id + ' · 결과: pass · 근거: [테스트](./test.md) · 예외: 없음').join('\n'))
    .replace(/^- Review Snapshot Match:.*$/m, '- Review Snapshot Match: 해당 없음(리뷰 생략)')
    .replace(/^- Staging: .*$/m, '- Staging: ' + (commit ? '후보 1개' : '해당 없음(변경 없음)'))
    .replace(/^- Commit Status: .*$/m, '- Commit Status: ' + (commit ? 'committed' : 'skipped'))
    .replace(/^- Working File Cleanup: .*$/m, '- Working File Cleanup: 지운 것 없음. 남긴 것 없음. 끊긴 링크 없음.');
  return commit ? text.replace('- Commit Hash: 없음', '- Commit Hash: ' + commit) : text;
}

function setup({ code = true, prepare = true, second, policy = 'auto', consent = '시험용 일회용 공간 정리에 별도 동의' } = {}) {
  const root = fs.mkdtempSync(path.join(base, 'repo-')), batchId = id(), rootId = id();
  git(root, 'init', '-q');
  put(path.join(root, '.gitignore'), '/.memory/\n/cache/\n.env\n');
  put(path.join(root, 'known.txt'), '1234567');
  git(root, 'add', '--', '.gitignore', 'known.txt');
  git(root, 'commit', '-q', '-m', 'init');
  put(path.join(root, '.memory', 'current.md'), idle);
  put(path.join(root, '.memory', 'plans', planId + '.md'), [
    '# Plan: demo', '', '- Plan ID: ' + planId, '- Status: pending', '', '## Phases', '',
    '| Phase | Status | Summary | Blueprint |', '| :--- | :--- | :--- | :--- |',
    '| P01 | pending | 단계 (0/1) | [P01](../phases/' + planId + '/' + phaseId + '/phase.md) |', '',
  ].join('\n'));
  put(path.join(taskDir(root), '..', 'phase.md'), [
    '# Phase: P01 core', '', '- Status: pending', '', '## Tasks', '',
    '| Task | Status | Depends On | Summary | Blueprint |', '| :--- | :--- | :--- | :--- | :--- |',
    '| T01 | pending | 없음 | 첫 작업 | [P01-T01](./T01-first/task.md) |', '', '## Progress', '', '- done: 0/1', '- active: 없음', '',
  ].join('\n'));
  put(path.join(taskDir(root), 'task.md'), taskText(undefined, policy));
  const send = (name, body, expected) => {
    const request = path.join(base, id() + '.json');
    put(request, JSON.stringify({ version: 1, ...body }));
    return cli([name, root, request], expected);
  };
  const proposal = { batchId, base: 'main', placement: 'separate', generated: [],
    tasks: [{ key, writes: ['code.txt'], reads: [], contracts: [], integrationRequired: code }] };
  if (second) {
    const phase = path.join(taskDir(root), '..', 'phase.md');
    put(phase, read(phase).replace('0/1', '0/2').replace('\n\n## Progress',
      '\n| T02 | pending | 없음 | 다음 작업 | [P01-T02](./T02-next/task.md) |\n\n## Progress'));
    const next = taskText().replaceAll(taskId, 'P01-T02').replace('# Task: T01', '# Task: T02');
    put(path.join(taskDir(root), '..', 'T02-next', 'task.md'), second === 'follow'
      ? next.replace('## Dependencies\n\n- []', '## Dependencies\n\n- [P01-T01](../T01-first/task.md)') : next);
    proposal.tasks.push({ ...proposal.tasks[0], key: { ...key, taskId: 'P01-T02' }, writes: ['other.txt'] });
  }
  const proposed = send('propose', proposal, 'proposed');
  const [{ space, tasks }] = proposed.streams;
  const integrationId = hash(batchId + '\0integration').slice(0, 32);
  const integration = path.join(root + '.worktrees', batchId, integrationId);
  const assigned = { operationId: id(), rootId, proposal, baseOid: proposed.base.oid, proposalHash: proposed.proposalHash,
    spaces: [
      { role: 'worker', path: space.path, branch: space.branch, tasks: tasks.map(({ key, revision, contractHash }) => ({ key, revision, contractHash })),
        disposable: true, autoRemove: consent !== null, cleanupApproval: consent && { checkedAt: '2026-12-18T10:00:00+09:00', evidence: consent } },
      { role: 'integration', path: integration, branch: 'prj/integration/' + batchId, tasks: [],
        disposable: false, autoRemove: false, cleanupApproval: null },
    ], approval: null };
  if (second === 'root') {
    const rest = proposed.streams[1].tasks.map(({ key, revision, contractHash }) => ({ key, revision, contractHash }));
    assigned.spaces.splice(1, 0, { role: 'root', path: root, branch: 'prj/root/' + batchId, tasks: rest,
      disposable: false, autoRemove: false, cleanupApproval: null });
  }
  const { fingerprint } = send('assign', assigned, 'ready');
  assigned.approval = { fingerprint, evidence: '시험용 배정표와 지문 승인', checkedAt: '2026-12-18T10:00:00+09:00' };
  send('assign', assigned, 'reserved');
  if (prepare) send('provision', { operationId: id(), batchId, fingerprint }, 'prepared');
  return { root, batchId, worker: space.path, integration, send, baseOid: proposed.base.oid, spaceId: space.workspaceId, code, policy };
}

const rootKey = { ...key, taskId: 'P01-T02' };
const second = text => text.replaceAll(taskId, 'P01-T02').replace('# Task: T01', '# Task: T02');
const spaceDir = (ctx, who) => who === 'root' ? ctx.root : ctx.worker;
const folderOf = (dir, who) => who === 'root' ? path.join(taskDir(dir), '..', 'T02-next') : taskDir(dir);
const keyOf = who => who === 'root' ? rootKey : key;

/** 맡은 공간에서 Task를 끝내고 결과를 기록·수집한다. 루트의 이력은 이미 루트에 있다. */
function complete(ctx, who) {
  const dir = spaceDir(ctx, who), folder = folderOf(dir, who), mine = keyOf(who), name = who === 'root' ? 'other.txt' : 'code.txt';
  put(path.join(dir, name), who + '\n');
  git(dir, 'add', '--', name);
  git(dir, 'commit', '-q', '-m', 'feat: ' + who, '-m', 'Plan: ' + planId + '\nPhase: ' + phaseId + '\nTask: ' + mine.taskId);
  const text = taskText(git(dir, 'rev-parse', 'HEAD'));
  put(path.join(folder, 'task.md'), who === 'root' ? second(text) : text);
  put(path.join(folder, 'implementation.md'), '# 구현\n\n[증거](./evidence/proof.txt)\n');
  put(path.join(folder, 'test.md'), '# 검증\n\n시험 통과\n');
  put(path.join(folder, 'commit.md'), '# 커밋\n\n## Working File Cleanup\n\n- 지운 것 없음\n');
  put(path.join(folder, 'evidence', 'proof.txt'), '검증을 마쳤다.\n');
  put(path.join(dir, '.memory', 'current.md'), idle);
  const at = 'phases/' + planId + '/' + phaseId + '/' + path.basename(folder);
  put(path.join(dir, '.memory', 'history', '2026-01-03.md'), [
    '# 2026-01-03', '', '## [기록 1] task-done-' + planId + '-' + mine.taskId, '',
    '- Checked At: 2026-01-03T10:00:00+09:00', '- Task: [Task](../' + at + '/task.md)',
    '- Result: 결과 확인', '- Evidence: [검증](../' + at + '/test.md)', '- Status: 완료', '',
  ].join('\n'));
  cli(['result', dir, ...Object.values(mine)], 'recorded');
  cli(['collect', ctx.root, ...Object.values(mine)], 'collected');
}
function proof(oid) {
  const file = path.join(base, id() + '.md');
  put(file, '# 검증\n\n- 후보: ' + oid + '\n- 명령: node --test\n- 작업 폴더: 통합 공간\n- 종료값: 0\n- 결과: 통과\n');
  return file;
}
function integrate(ctx) {
  const start = { action: 'start', task: null, confirmed: null, attempt: id(), replaces: null, rootWork: [] };
  const { candidate } = ctx.send('integrate', start, 'candidate');
  ctx.send('integrate', { action: 'finish', attempt: candidate.attempt, verdict: 'passed', evidence: proof(candidate.candidateOid), rootWork: [] }, 'integrated');
}
function promote(ctx) {
  const { batchId, send } = ctx, attempt = id();
  const { tasks, promotion } = send('promote', { action: 'start', attempt, batchId, replaces: null }, 'candidate');
  const checks = tasks.flatMap(item => item.criteria.map(criteria => ({ task: item.key, criteria, result: 'passed', reason: null })));
  checks.push({ task: null, criteria: '전체 검사', result: 'passed', reason: null });
  send('promote', { action: 'finish', attempt, checks, evidence: proof(promotion.candidateOid) }, 'verified');
  const apply = { action: 'apply', attempt, rootWork: [], approval: null };
  const { fingerprint, verifiedAt } = send('promote', apply, 'ready').promotion;
  send('promote', { ...apply, approval: { evidence: '시험용 반영 승인', checkedAt: verifiedAt, fingerprint } }, 'promoted');
}

// 반영까지 마친 저장소를 한 번 만들고 검사마다 같은 경로에 처음 상태로 되돌린다.
const kept = new Map();
function restored(name, make) {
  if (!kept.has(name)) {
    const ctx = make(), saved = path.join(base, 'saved-' + name);
    fs.cpSync(ctx.root, path.join(saved, 'root'), { recursive: true });
    fs.cpSync(ctx.root + '.worktrees', path.join(saved, 'worktrees'), { recursive: true });
    kept.set(name, { ctx, saved });
  }
  const { ctx, saved } = kept.get(name);
  for (const [from, to] of [['root', ctx.root], ['worktrees', ctx.root + '.worktrees']]) {
    assert(to.startsWith(base + path.sep));
    fs.rmSync(to, { recursive: true, force: true, maxRetries: 3 });
    fs.cpSync(path.join(saved, from), to, { recursive: true });
  }
  return ctx;
}
/** 루트의 몫만 반영했다. 작업 공간의 Task는 아직 시작하지 않았다. */
const ready = () => restored('ready', () => {
  const ctx = setup({ second: 'root' });
  complete(ctx, 'root');
  integrate(ctx);
  promote(ctx);
  return ctx;
});

const evidence = '시험용 확인표를 보고 원래 폴더를 되돌리기로 함';
const registry = ctx => json(path.join(control(ctx.root), 'registry.json'));
const rootSpace = (ctx, index = 0) => registry(ctx).batches[index].spaces.find(space => space.role === 'root');
const branchOf = dir => git(dir, 'symbolic-ref', '--short', 'HEAD');
const rootBranch = ctx => 'prj/root/' + ctx.batchId;
const query = (ctx, expect = 'ready') => ctx.send('release', { operationId: id(), rootId: registry(ctx).rootId, batchId: ctx.batchId, approval: null }, expect);
const codes = out => out.reasons.map(({ code }) => code);

/** 지금 확인 결과를 승인한 요청 파일이다. */
function ask(ctx, change = {}) {
  const { release: { fingerprint } } = query(ctx), file = path.join(base, id() + '.json');
  put(file, JSON.stringify({ version: 1, operationId: id(), rootId: registry(ctx).rootId, batchId: ctx.batchId,
    approval: { evidence, fingerprint, checkedAt: '2026-12-18T11:00:00+09:00', ...change } }));
  return file;
}
const release = (ctx, file, expect) => cli(['release', ctx.root, file], expect);
/** 결과 상태를 정하지 않고 실행한다. */
function look(args) {
  try { return JSON.parse(run(base, process.execPath, [helper, ...args])); }
  catch (error) { if (!error.stdout) throw error; return JSON.parse(error.stdout); }
}
const inspected = dir => look(['inspect', dir]);
const readiness = (dir, mine, point = 'start') => look(['readiness', dir, ...Object.values(mine), point]);
function historyOf(ctx) {
  const dir = path.join(ctx.root, '.memory/history');
  return fs.readdirSync(dir).sort().map(name => read(path.join(dir, name))).join('\n').split(/^(?=## \[기록 )/m)
    .filter(text => text.includes('activity-change-root-release'));
}

/** 폴더 안의 모든 파일과 내용이다. Git이 조회하며 갱신하는 index의 시각은 보지 않는다. */
function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(item => item.isFile() && item.name !== 'index')
    .map(item => path.join(item.parentPath, item.name)).sort().map(file => [path.relative(dir, file), hash(fs.readFileSync(file))]);
}
/** 보류한 요청이 바꾸지 않아야 하는 것이다. */
const untouched = ctx => [branchOf(ctx.root), git(ctx.root, 'for-each-ref'), git(ctx.root, 'status', '--porcelain'), registry(ctx), snapshot(path.join(ctx.root, '.memory'))];

/**
 * 단계 경계에서 중단하거나 바깥 변경을 만드는 자식 실행이다. git에는 실행한 전환 명령만 모은다.
 * file은 요청 파일이다. 요청 파일이 없는 명령이면 인자들을 |로 이어 넘긴다.
 */
function during(ctx, file, step, body, command = 'releaseRoot') {
  const script = [
    "import fs from 'node:fs';", "import path from 'node:path';", "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const [, helper, root, file, step, command] = process.argv, { spawnSync } = cp, git = [];",
    "cp.spawnSync = (program, args, options) => {",
    "  const at = args.indexOf('switch');",
    "  if (at >= 0) git.push(args.slice(at));",
    "  return spawnSync(program, args, options);",
    "};",
    "syncBuiltinESMExports();",
    "const run = (...args) => cp.execFileSync('git', args, { cwd: root });",
    "const [boundary, nth] = step.split('#');",
    "let hit = false, left = Number(nth ?? 1);",
    "const change = () => { " + body + " };",
    "const out = (await import(helper))[command]([command === 'releaseRoot' ? 'release' : command, root, ...file.split('|')], { onStep(name) {",
    "  if (hit || name !== boundary || --left) return;",
    "  hit = true; change();",
    "} });",
    "console.log(JSON.stringify({ ...out, git, hit }));",
  ].join('\n');
  try { return JSON.parse(run(base, process.execPath, ['--input-type=module', '-e', script, pathToFileURL(helper).href, ctx.root, file, step, command])); }
  catch (error) {
    if (error.status === 86) return { crashed: true };
    throw error;
  }
}
const crash = 'process.exit(86);';

test('without approval the root is only described; with approval it returns to the base branch and leaves the batch', () => {
  const ctx = ready(), before = untouched(ctx), tip = git(ctx.root, 'rev-parse', 'main'), head = git(ctx.root, 'rev-parse', 'HEAD');
  const { release: shown, reasons } = query(ctx);
  assert.deepEqual(untouched(ctx), before);
  assert.deepEqual(reasons, []);
  assert.deepEqual({ ...shown, tasks: shown.tasks.map(({ key: mine, commitOid }) => [mine, commitOid]), fingerprint: shown.fingerprint.length },
    { batchId: ctx.batchId, path: ctx.root, branch: rootBranch(ctx), head, base: 'main', baseOid: tip, tasks: [[rootKey, head]], fingerprint: 64 });
  const file = ask(ctx), refs = git(ctx.root, 'for-each-ref'), out = release(ctx, file, 'released');
  assert.equal(branchOf(ctx.root), 'main');
  assert.equal(git(ctx.root, 'status', '--porcelain'), '');
  assert.equal(git(ctx.root, 'for-each-ref'), refs);
  assert.equal(rootSpace(ctx).state, 'released');
  assert.ok(!fs.existsSync(path.join(control(ctx.root), 'writer.lock')));
  const [record, ...others] = historyOf(ctx);
  assert.equal(others.length, 0);
  for (const part of [evidence, rootBranch(ctx), ctx.batchId, '- Status: 완료']) assert.ok(record.includes(part), part);
  // 응답을 잃은 재요청은 같은 결과만 돌려준다. 새 확인은 이미 끝났다고 알린다.
  const settled = untouched(ctx);
  assert.deepEqual(release(ctx, file, 'released'), out);
  assert.deepEqual(untouched(ctx), settled);
  assert.equal(query(ctx, 'blocked').reason, 'already-released');
});

test('a released root runs new Tasks while the rest of the batch goes on to the end', () => {
  const ctx = ready();
  release(ctx, ask(ctx), 'released');
  assert.equal(inspected(ctx.root).mode, 'root');
  assert.equal(inspected(ctx.worker).mode, 'worker');
  // 끝낸 Task는 다시 시작하지 않고 검토만 할 수 있다. 다른 공간의 Task는 그대로 그 공간의 것이다.
  assert.deepEqual(readiness(ctx.root, rootKey).reasons, ['not-assigned']);
  assert.equal(readiness(ctx.root, rootKey, 'review').status, 'ready');
  assert.equal(readiness(ctx.root, key).status, 'blocked');
  const next = { ...key, taskId: 'P01-T03' };
  put(path.join(taskDir(ctx.root), '..', 'T03-new', 'task.md'), taskText().replaceAll(taskId, 'P01-T03').replace('# Task: T01', '# Task: T03'));
  assert.equal(readiness(ctx.root, next).status, 'ready');
  git(ctx.root, 'switch', '-q', '-c', 'mine');
  assert.equal(readiness(ctx.root, next).status, 'ready');
  git(ctx.root, 'switch', '-q', 'main');
  // 루트의 완료와 통합은 그대로 센다.
  const row = () => cli(['progress', ctx.root, planId], 'listed').tasks.find(task => task.key.taskId === 'P01-T02');
  assert.deepEqual([row().status ?? row().state, row().integration.state], ['done', 'integrated']);
  assert.deepEqual(cli(['collect', ctx.root, ...Object.values(rootKey)], 'duplicate').results[0].reasons, ['released']);
  assert.equal(readiness(ctx.worker, key).status, 'ready');
  complete(ctx, 'worker');
  integrate(ctx);
  promote(ctx);
  assert.equal(read(path.join(ctx.root, 'code.txt')), 'worker\n');
  assert.equal(read(path.join(ctx.root, 'other.txt')), 'root\n');
  const { rows, rootId } = cli(['preview', ctx.root], 'listed');
  assert.deepEqual(rows.map(({ role, eligible, reasons }) => [role, eligible, reasons]), [['worker', true, []], ['integration', true, []]]);
  ctx.send('remove', { operationId: id(), rootId, items: rows.map(({ batchId, workspaceId, path: at, snapshotHash }) =>
    ({ batchId, workspaceId, path: at, snapshotHash, approval: { evidence: '시험용 정리 승인', checkedAt: '2026-12-18T12:00:00+09:00' } })) }, 'removed');
  assert.deepEqual(registry(ctx).batches[0].spaces.map(space => space.state), ['removed', 'released', 'removed']);
});

/** 기준 브랜치에 파일 하나를 더한 커밋을 만든다. 어느 작업 트리의 파일도 바꾸지 않는다. */
function addToBase(ctx, name, text) {
  const file = path.join(base, id()), index = path.join(base, id() + '.index');
  put(file, text);
  const blob = git(ctx.root, 'hash-object', '-w', file);
  const inIndex = (...args) => execFileSync('git', args, { cwd: ctx.root, env: { ...env, GIT_INDEX_FILE: index }, windowsHide: true, encoding: 'utf8' }).trim();
  inIndex('read-tree', 'main');
  inIndex('update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + name);
  const commit = git(ctx.root, 'commit-tree', inIndex('write-tree'), '-p', 'main', '-m', 'base');
  git(ctx.root, 'update-ref', 'refs/heads/main', commit);
}
const session = (ctx, mine) => {
  const { rootId, generation } = registry(ctx), file = path.join(base, id() + '.json');
  put(file, JSON.stringify({ version: 1, operationId: id(), workspaceId: rootId, kind: 'session-start', generation, session: id(), replaces: null, task: mine,
    files: [], folders: [], history: null }));
  return look(['write', ctx.root, file]);
};

test('anything unfinished in the root or on the base branch holds the release and nothing changes', () => {
  const task3 = ctx => path.join(taskDir(ctx.root), '..', 'T03-new');
  const running = () => taskText().replaceAll(taskId, 'P01-T03').replace('# Task: T01', '# Task: T03').replace('## Status: pending', '## Status: in_progress');
  for (const [reason, change] of [
    ['root-dirty', ctx => put(path.join(ctx.root, 'known.txt'), 'edited')],
    ['root-dirty', ctx => { put(path.join(ctx.root, 'staged.txt'), 'new'); git(ctx.root, 'add', '--', 'staged.txt'); }],
    ['extra-commit', ctx => git(ctx.root, 'commit', '-q', '--allow-empty', '-m', 'later')],
    ['base-in-use', ctx => git(ctx.root, 'worktree', 'add', '-q', ctx.root + '.worktrees/main', 'main')],
    ['git-busy', ctx => put(path.join(ctx.root, '.git', 'MERGE_HEAD'), git(ctx.root, 'rev-parse', 'HEAD') + '\n')],
    ['intent-unresolved', ctx => put(path.join(folderOf(ctx.root, 'root'), 'work', 'commit-intent.json'), '{}')],
    ['active-task', ctx => {
      put(path.join(task3(ctx), 'task.md'), running());
      put(path.join(ctx.root, '.memory', 'current.md'), '# Current Context\n\n## Active Task\n\n[T03](./phases/' + planId + '/' + phaseId + '/T03-new/task.md)\n');
    }],
  ]) {
    const ctx = ready(), file = ask(ctx);
    change(ctx);
    const before = untouched(ctx);
    // 다른 확인을 모두 멈추는 상태(끝나지 않은 Git 작업 등)는 요청 전체의 사유로 알린다.
    for (const out of [look(['release', ctx.root, file]), query(ctx, reason === 'git-busy' ? 'blocked' : 'held')]) {
      assert.ok([out.reason, ...codes(out)].includes(reason), reason + ' ' + JSON.stringify(out));
      assert.ok(['held', 'blocked'].includes(out.status));
      assert.equal(out.release?.fingerprint ?? null, null);
    }
    assert.deepEqual(untouched(ctx), before, reason);
    assert.equal(rootSpace(ctx).state, 'prepared');
  }
});

test('the root waits for its own Tasks only', () => {
  const own = restored('integrated', () => {
    const ctx = setup({ second: 'root' });
    complete(ctx, 'root');
    integrate(ctx);
    return ctx;
  });
  assert.ok(codes(query(own, 'held')).includes('not-promoted'));
  assert.equal(branchOf(own.root), rootBranch(own));
  // 다른 공간이 고치는 중이거나, 끝낸 Task를 통합만 하고 반영하지 않았어도 루트는 돌아간다.
  const other = ready();
  put(path.join(other.worker, 'known.txt'), 'in progress');
  assert.deepEqual(query(other).reasons, []);
  git(other.worker, 'checkout', '-q', '--', 'known.txt');
  complete(other, 'worker');
  integrate(other);
  release(other, ask(other), 'released');
  promote(other);
  assert.equal(read(path.join(other.root, 'code.txt')), 'worker\n');
});

test('only an approval of the shown result counts', () => {
  const ctx = ready(), before = untouched(ctx);
  const batchEvidence = registry(ctx).batches[0].approval.evidence;
  for (const change of [{ fingerprint: '0'.repeat(64) }, { evidence: batchEvidence }, { evidence: '시험용 반영 승인' }, { evidence: '시험용 일회용 공간 정리에 별도 동의' }, { checkedAt: '2026-12-18T09:00:00+09:00' }]) {
    assert.deepEqual(codes(release(ctx, ask(ctx, change), 'held')), ['approval-mismatch'], JSON.stringify(change));
  }
  // 승인한 뒤 기준 브랜치가 움직였으면 돌아갈 파일이 달라진다. 새 확인표로 다시 승인받는다.
  const file = ask(ctx);
  assert.deepEqual(untouched(ctx), before);
  addToBase(ctx, 'late.txt', 'late');
  assert.deepEqual(codes(release(ctx, file, 'held')), ['approval-mismatch']);
  const last = ask(ctx);
  release(ctx, last, 'released');
  assert.equal(read(path.join(ctx.root, 'late.txt')), 'late');
  put(file, JSON.stringify({ ...json(last), batchId: id() }));
  assert.equal(release(ctx, file, 'blocked').reason, 'request-mismatch');
});

test('a request with other content never takes over an interrupted release, and a changed record is not followed', () => {
  const ctx = ready(), lock = path.join(control(ctx.root), 'writer.lock');
  for (const step of ['journal-prepared', 'switching']) {
    const file = ask(ready()), other = path.join(base, id() + '.json'), value = json(file);
    put(other, JSON.stringify({ ...value, approval: { ...value.approval, checkedAt: '2026-12-18T11:00:01+09:00' } }));
    assert.deepEqual(during(ctx, file, step, crash), { crashed: true });
    assert.equal(release(ctx, other, 'blocked').reason, 'request-mismatch', step);
    assert.ok(fs.existsSync(lock), step);
    assert.equal(branchOf(ctx.root), rootBranch(ctx));
    release(ctx, file, 'released');
    assert.ok(!fs.existsSync(lock));
    assert.equal(historyOf(ctx).length, 1);
  }
  const file = ask(ready()), saved = path.join(control(ctx.root), 'releases', json(file).operationId + '.json');
  assert.deepEqual(during(ctx, file, 'switching', crash), { crashed: true });
  put(saved, JSON.stringify({ ...json(saved), baseOid: git(ctx.root, 'rev-parse', 'HEAD~1') }));
  assert.equal(release(ctx, file, 'blocked').reason, 'release-unreadable');
  assert.equal(branchOf(ctx.root), rootBranch(ctx));
});

test('two runs of one unfinished request end it once, and what the other run left is judged again', () => {
  const twin = "cp.spawnSync(process.execPath, [" + JSON.stringify(helper) + ", 'release', root, file]);";
  const stuck = () => {
    const ctx = ready(), file = ask(ctx), known = path.join(ctx.root, 'known.txt'), text = read(known);
    assert.deepEqual(during(ctx, file, 'switching', crash), { crashed: true });
    put(known, 'half');
    release(ctx, file, 'unfinished');
    put(known, text);
    return { ctx, file };
  };
  const once = stuck(), same = during(once.ctx, once.file, 'matched', twin);
  assert.deepEqual([same.hit, same.result.status, same.git, historyOf(once.ctx).length], [true, 'released', [], 1]);
  // 다른 실행이 보류로 끝낸 뒤 처리하지 않은 커밋 의도가 생겼다. 처음부터 다시 판정해 바꾸지 않는다.
  const held = stuck(), intent = path.join(folderOf(held.ctx.root, 'root'), 'work', 'commit-intent.json');
  const out = during(held.ctx, held.file, 'matched', "run('commit', '-q', '--allow-empty', '-m', 'late');" + twin +
    "run('reset', '-q', '--soft', 'HEAD~1'); fs.mkdirSync(" + JSON.stringify(path.dirname(intent)) + ", { recursive: true }); fs.writeFileSync(" + JSON.stringify(intent) + ", '{}');");
  assert.deepEqual([out.result.status, out.git, branchOf(held.ctx.root), rootSpace(held.ctx).state], ['held', [], rootBranch(held.ctx), 'prepared']);
  assert.ok(codes(out.result).includes('intent-unresolved'), JSON.stringify(out.result));
});

/** 루트의 작업 브랜치에 하위 모듈을 두고, 기준 브랜치는 그 커밋을 받은 뒤 change로 고친 커밋을 가리키게 한다. */
function withSubmodule(name, change) {
  const ctx = ready(), { root } = ctx, source = path.join(base, id()), sub = path.join(root, name), local = ['-c', 'protocol.file.allow=always'];
  fs.mkdirSync(source);
  git(source, 'init', '-q', '-b', 'main');
  git(source, 'commit', '-q', '--allow-empty', '-m', 'one');
  const one = git(source, 'rev-parse', 'HEAD');
  put(path.join(source, 'secret.txt'), 'from base');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'two');
  const two = git(source, 'rev-parse', 'HEAD');
  git(root, ...local, 'submodule', '--quiet', 'add', source, name);
  git(sub, 'checkout', '-q', one);
  git(root, 'add', '.gitmodules', name);
  git(root, 'commit', '-q', '-m', 'sub');
  const index = path.join(base, id() + '.index');
  const inIndex = (...args) => execFileSync('git', args, { cwd: root, env: { ...env, GIT_INDEX_FILE: index }, windowsHide: true, encoding: 'utf8' }).trim();
  inIndex('read-tree', 'main');
  inIndex('update-index', '--add', '--cacheinfo', '100644,' + git(root, 'rev-parse', 'HEAD:.gitmodules') + ',.gitmodules');
  change(inIndex, two);
  git(root, 'update-ref', 'refs/heads/main', git(root, 'commit-tree', inIndex('write-tree'), '-p', 'main', '-p', 'HEAD', '-m', 'bump'));
  fs.appendFileSync(path.join(root, '.git/modules', name, 'info/exclude'), 'secret.txt\n');
  put(path.join(sub, 'secret.txt'), 'mine');
  return { ctx, root, sub, one };
}

test('files inside a submodule are never moved, and its hidden changes still hold the release', () => {
  // 하위 모듈의 다음 커밋에는 사용자의 무시되는 파일과 같은 이름의 파일이 있다.
  const { ctx, root, sub, one } = withSubmodule('sub', (inIndex, two) => inIndex('update-index', '--add', '--cacheinfo', '160000,' + two + ',sub'));
  git(root, 'config', 'submodule.recurse', 'true');
  git(root, 'config', 'submodule.sub.ignore', 'all');
  put(path.join(sub, 'draft.txt'), 'draft');
  git(sub, 'add', 'draft.txt');
  assert.deepEqual(codes(query(ctx, 'held')), ['root-dirty']);
  git(sub, 'reset', '-q', '--', 'draft.txt');
  const out = release(ctx, ask(ctx), 'released');
  assert.deepEqual(out.reasons.map(({ code, paths }) => [code, paths]), [['root-dirty', ['sub']]]);
  assert.deepEqual([read(path.join(sub, 'secret.txt')), read(path.join(sub, 'draft.txt')), git(sub, 'rev-parse', 'HEAD'), branchOf(root)], ['mine', 'draft', one, 'main']);
});

test('a submodule folder that the base branch drops or replaces is never deleted', () => {
  // 기준 브랜치에서 하위 모듈이 없어지고 그 자리, 상위 자리, 안쪽 자리에 다른 것이 오거나 아무것도 오지 않는다.
  for (const [name, taken, blob] of [['sub', 'sub', '100644'], ['sub', 'sub', '120000'], ['mods/sub', 'mods', '100644'], ['sub', 'sub/secret.txt', '100644'], ['sub']]) {
    const { ctx, root, sub } = withSubmodule(name, inIndex => {
      if (taken) inIndex('update-index', '--add', '--cacheinfo', blob + ',' + inIndex('rev-parse', 'main:known.txt') + ',' + taken);
    });
    if (taken === 'sub/secret.txt') {
      // 사용자의 폴더 자리에 기준 브랜치의 파일이 온다.
      fs.unlinkSync(path.join(sub, 'secret.txt'));
      put(path.join(sub, 'secret.txt', 'inner'), 'mine');
      assert.deepEqual(codes(query(ctx, 'held')), ['submodule-files']);
      assert.deepEqual([read(path.join(sub, 'secret.txt', 'inner')), branchOf(root)], ['mine', rootBranch(ctx)]);
      continue;
    }
    const held = query(ctx, 'held');
    assert.deepEqual(held.reasons.map(({ code, paths }) => [code, paths]), [['submodule-files', [name]]]);
    assert.deepEqual([read(path.join(sub, 'secret.txt')), branchOf(root)], ['mine', rootBranch(ctx)]);
    // 사용자가 폴더를 비우면 되돌린다. 확인한 뒤 전환 직전에 다시 채워지면 멈춘다.
    const aside = path.join(base, id());
    fs.renameSync(sub, aside);
    // 폴더를 옮기고 그 자리에 둔 링크·junction도 보류한다. Windows의 Git은 junction 너머의 파일까지 지운다.
    fs.unlinkSync(path.join(aside, '.git'));
    fs.symlinkSync(aside, sub, 'junction');
    assert.ok(codes(query(ctx, 'held')).includes('submodule-files'));
    assert.deepEqual([read(path.join(aside, 'secret.txt')), branchOf(root)], ['mine', rootBranch(ctx)]);
    // 링크만 치우면 하위 모듈을 지운 변경이 남고, 빈 폴더를 다시 두면 풀린다.
    fs.unlinkSync(sub);
    const gone = codes(query(ctx, 'held'));
    assert.deepEqual([gone.includes('root-dirty'), gone.includes('submodule-files')], [true, false], gone.join());
    fs.mkdirSync(sub);
    query(ctx, 'ready');
    const late = during(ctx, ask(ctx), 'begun', 'fs.writeFileSync(' + JSON.stringify(path.join(sub, 'secret.txt')) + ", 'again');");
    assert.deepEqual([late.result.status, codes(late.result), late.git, read(path.join(sub, 'secret.txt'))], ['held', ['submodule-files'], [], 'again']);
    fs.unlinkSync(path.join(sub, 'secret.txt'));
    release(ctx, ask(ctx), 'released');
    assert.ok(!fs.existsSync(sub) || !fs.lstatSync(sub).isDirectory());
  }
  if (process.platform !== 'linux') return;
  // 이름이 UTF-8이 아닌 하위 모듈은 폴더를 확인할 수 없으므로 보류한다.
  const ctx = ready(), { root } = ctx, raw = Buffer.from('sub\xff', 'latin1'), folder = Buffer.concat([Buffer.from(root + '/'), raw]);
  execFileSync('git', ['update-index', '-z', '--index-info'], { cwd: root, env, input: Buffer.concat([Buffer.from('160000 ' + git(root, 'rev-parse', 'HEAD') + '\t'), raw, Buffer.from('\0')]) });
  git(root, 'commit', '-q', '-m', 'sub');
  git(root, 'update-ref', 'refs/heads/main', git(root, 'commit-tree', 'main^{tree}', '-p', 'main', '-p', 'HEAD', '-m', 'drop'));
  fs.mkdirSync(folder);
  fs.writeFileSync(Buffer.concat([folder, Buffer.from('/mine')]), 'mine');
  assert.deepEqual(codes(query(ctx, 'held')), ['submodule-files']);
});

test('user files that Git would have to overwrite stay, ignored ones too, and the same request works once they are gone', () => {
  for (const name of ['.env', 'late.txt']) {
    const ctx = ready(), mine = path.join(ctx.root, name);
    addToBase(ctx, name, 'from base');
    put(mine, 'mine');
    const file = ask(ctx), out = release(ctx, file, 'held');
    assert.deepEqual(out.reasons.map(({ code, paths }) => [code, paths]), [['switch-refused', [name]]]);
    assert.equal(read(mine), 'mine');
    assert.deepEqual([branchOf(ctx.root), rootSpace(ctx).state, git(ctx.root, 'status', '--porcelain', '--untracked-files=no')], [rootBranch(ctx), 'prepared', '']);
    assert.equal(historyOf(ctx).length, 0);
    fs.renameSync(mine, mine + '.kept');
    release(ctx, file, 'released');
    assert.equal(read(mine), 'from base');
    assert.equal(historyOf(ctx).length, 1);
  }
});

test('a release interrupted at any point is finished once by the same request and no new run starts meanwhile', () => {
  const next = { ...key, taskId: 'P01-T03' };
  for (const step of ['locked', 'journal-preparing', 'pending#2', 'journal-prepared', 'applied', 'journal-done', 'begun', 'switching', 'git-done',
    'applied#2', 'journal-prepared#2', 'applied#4', 'applied#5', 'finished', 'releasing']) {
    const ctx = ready(), file = ask(ctx);
    put(path.join(taskDir(ctx.root), '..', 'T03-new', 'task.md'), taskText().replaceAll(taskId, 'P01-T03').replace('# Task: T01', '# Task: T03'));
    assert.deepEqual(during(ctx, file, step, crash), { crashed: true }, step);
    // 끝을 등록하기 전에는 재개 판정도 막힌다. 등록한 뒤에는 남은 잠금이 새 세션을 막는다.
    if (rootSpace(ctx).state !== 'released') assert.notEqual(readiness(ctx.root, next).status, 'ready', step);
    assert.notEqual(session(ctx, next).status, 'applied', step);
    const out = during(ctx, file, 'none', '');
    assert.equal(out.result.status, 'released', step + JSON.stringify(out.result));
    assert.deepEqual([branchOf(ctx.root), rootSpace(ctx).state, historyOf(ctx).length], ['main', 'released', 1], step);
    assert.ok(out.git.length <= 1, step);
    assert.deepEqual(fs.readdirSync(control(ctx.root)).filter(name => /^(?:writer|takeover)|pending$/.test(name)), [], step);
    assert.equal(readiness(ctx.root, next).status, 'ready', step);
  }
});

test('a switch that Git left half done stays open until the root is clean again', () => {
  const ctx = ready(), file = ask(ctx), next = { ...key, taskId: 'P01-T03' }, known = path.join(ctx.root, 'known.txt'), text = read(known);
  put(path.join(taskDir(ctx.root), '..', 'T03-new', 'task.md'), taskText().replaceAll(taskId, 'P01-T03').replace('# Task: T01', '# Task: T03'));
  assert.deepEqual(during(ctx, file, 'switching', crash), { crashed: true });
  put(known, 'half');
  const out = release(ctx, file, 'unfinished');
  assert.deepEqual(codes(out), ['root-dirty']);
  assert.equal(read(known), 'half');
  assert.equal(rootSpace(ctx).state, 'releasing');
  // 잠금은 풀렸지만 루트의 새 실행은 막힌다. 다른 작업 공간은 이어서 진행한다.
  assert.deepEqual(readiness(ctx.root, next).reasons, ['not-prepared']);
  assert.equal(session(ctx, next).reason, 'not-prepared');
  assert.equal(readiness(ctx.worker, key).status, 'ready');
  // 사용자가 다른 브랜치로 옮겼으면 되돌리지 않고 알린다.
  put(known, text);
  git(ctx.root, 'switch', '-q', '-c', 'elsewhere');
  assert.deepEqual(codes(release(ctx, file, 'unfinished')), ['branch-changed']);
  assert.equal(branchOf(ctx.root), 'elsewhere');
  // 직접 기준 브랜치로 옮겨 마쳤으면 그대로 인정한다.
  git(ctx.root, 'switch', '-q', 'main');
  assert.equal(release(ctx, file, 'released').status, 'released');
  assert.equal(historyOf(ctx).length, 1);
});

test('what changes right before the switch stops it and the root keeps taking part', () => {
  for (const [body, reason] of [
    ["fs.writeFileSync(path.join(root, 'known.txt'), 'late edit');", 'root-dirty'],
    ["run('commit', '-q', '--allow-empty', '-m', 'late commit');", 'branch-changed'],
    ["run('worktree', 'add', '-q', root + '.worktrees/main', 'main');", 'base-in-use'],
  ]) {
    const ctx = ready(), out = during(ctx, ask(ctx), 'begun', body);
    assert.ok(out.hit);
    assert.deepEqual([out.result.status, codes(out.result), out.git], ['held', [reason], []]);
    assert.deepEqual([branchOf(ctx.root), rootSpace(ctx).state, historyOf(ctx).length], [rootBranch(ctx), 'prepared', 0]);
    assert.ok(!fs.existsSync(path.join(control(ctx.root), 'writer.lock')));
  }
});

/** 루트가 남은 채로 새 Task 하나를 작업 공간에 맡기는 다음 배정이다. 승인까지 마친 요청과 준비에 쓸 값을 돌려준다. */
function nextBatch(ctx) {
  const { root, send } = ctx, batchId = id(), name = 'P01-T03', phase = path.join(taskDir(root), '..', 'phase.md');
  put(path.join(taskDir(root), '..', 'T03-new', 'task.md'), taskText().replaceAll(taskId, name).replace('# Task: T01', '# Task: T03'));
  put(phase, read(phase).replace('\n\n## Progress', '\n| T03 | pending | 없음 | 새 작업 | [' + name + '](./T03-new/task.md) |\n\n## Progress'));
  const proposal = { batchId, base: 'main', placement: 'separate', generated: [],
    tasks: [{ key: { ...key, taskId: name }, writes: ['new.txt'], reads: [], contracts: [], integrationRequired: true }] };
  const { base: from, proposalHash, streams: [{ space, tasks }] } = send('propose', proposal, 'proposed');
  const rest = { disposable: false, autoRemove: false, cleanupApproval: null };
  const assignment = { operationId: id(), rootId: registry(ctx).rootId, proposal, baseOid: from.oid, proposalHash, approval: null, spaces: [
    { role: 'worker', path: space.path, branch: space.branch, tasks: tasks.map(({ key: mine, revision, contractHash }) => ({ key: mine, revision, contractHash })), ...rest },
    { role: 'integration', path: path.join(root + '.worktrees', batchId, hash(batchId + '\0integration').slice(0, 32)), branch: 'prj/integration/' + batchId, tasks: [], ...rest },
  ] };
  const { fingerprint } = send('assign', assignment, 'ready');
  assignment.approval = { fingerprint, evidence: '시험용 다음 배정 승인', checkedAt: '2026-12-18T13:00:00+09:00' };
  return { assignment, batchId, fingerprint };
}
const saveRequest = body => { const file = path.join(base, id() + '.json'); put(file, JSON.stringify({ version: 1, ...body })); return file; };
/** 루트의 project.md를 만드는 쓰기 요청이다. */
function gateWrite(ctx, operationId, text = '# Project\n') {
  const source = path.join(base, id() + '.md');
  put(source, text);
  return saveRequest({ operationId, workspaceId: registry(ctx).rootId, kind: 'plan', generation: registry(ctx).generation, session: null, replaces: null, task: null,
    files: [{ path: 'project.md', before: null, after: hash(text), source }], folders: [], history: null });
}
const full = "throw Object.assign(new Error('full'), { code: 'ENOSPC' });";
/** 대상과 바꾸려고 옆에 만들어 둔 파일이다. */
const pendings = ctx => fs.readdirSync(path.join(ctx.root, '.memory'), { recursive: true }).filter(name => name.endsWith('.pending')).sort();
const lockOf = ctx => path.join(control(ctx.root), 'writer.lock');

test('a release that ran under the id of a stopped preparation used that id up, even when it was held, cut off or could not write', () => {
  for (const status of ['released', 'held', 'cut', 'unwritten', 'stuck']) {
    const ctx = ready(), { root, send } = ctx;
    if (status === 'held') { addToBase(ctx, 'late.txt', 'from base'); put(path.join(root, 'late.txt'), 'mine'); }
    const { assignment, batchId, fingerprint } = nextBatch(ctx), operationId = id();
    send('assign', assignment, 'reserved');
    const order = saveRequest({ operationId, batchId, fingerprint }), wrong = saveRequest({ ...json(ask(ctx)), operationId });
    assert.deepEqual(during(ctx, order, 'locked', crash, 'provision'), { crashed: true });
    if (status === 'cut') assert.deepEqual(during(ctx, wrong, 'journal-preparing', crash), { crashed: true });
    else if (['unwritten', 'stuck'].includes(status)) {
      const out = during(ctx, wrong, status === 'stuck' ? 'journal-prepared' : 'journal-preparing', full);
      assert.equal(out.result.status, 'error', JSON.stringify(out.result));
    } else release(ctx, wrong, status);
    // 원래 요청부터 다시 보낸다. 잘못 보낸 요청이 ID를 썼으면 멈추고, 그 요청이 남긴 잠금은 그대로다.
    const left = ['cut', 'stuck'].includes(status);
    assert.equal(fs.existsSync(lockOf(ctx)), left, status);
    assert.equal(cli(['provision', root, order], 'blocked').reason, 'request-mismatch');
    assert.equal(fs.existsSync(lockOf(ctx)), left, status);
    if (left) {
      const { reason, operation } = send('provision', { operationId: id(), batchId, fingerprint }, 'busy');
      assert.deepEqual([reason, operation], ['interrupted', operationId]);
      assert.equal(look(['status', root]).lock.operationId, operationId);
      release(ctx, wrong, 'released');
    }
    assert.equal(fs.existsSync(path.join(control(root), 'releases', operationId + '.json')), status !== 'unwritten');
    assert.ok(!fs.existsSync(lockOf(ctx)), status);
    send('provision', { operationId: id(), batchId, fingerprint }, 'prepared');
  }
});

for (const command of ['provision', 'assign', 'write']) test('a request under the id of an interrupted release never frees its lock: ' + command, () => {
  for (const step of ['journal-preparing', 'pending', 'switching']) {
    const ctx = ready(), { root, send } = ctx, { assignment, batchId, fingerprint } = nextBatch(ctx), { operationId } = assignment;
    if (command === 'provision') send('assign', { ...assignment, operationId: id() }, 'reserved');
    const file = saveRequest({ ...json(ask(ctx)), operationId });
    const wrong = command === 'provision' ? saveRequest({ operationId, batchId, fingerprint }) : command === 'assign' ? saveRequest(assignment) : gateWrite(ctx, operationId);
    assert.deepEqual(during(ctx, file, step, crash), { crashed: true });
    const guards = () => fs.readdirSync(control(root)).filter(name => /^(?:writer\.lock|journal\.json|takeover-)/.test(name)).sort(), left = guards();
    assert.ok(left.includes('writer.lock') && left.includes('journal.json'), left.join());
    if (step === 'pending') assert.ok(pendings(ctx).length);
    const waiting = pendings(ctx);
    for (let turn = 0; turn < 2; turn++) {
      assert.equal(cli([command, root, wrong], 'blocked').reason, 'request-mismatch', step);
      assert.deepEqual(guards(), left, step);
      assert.deepEqual(pendings(ctx), waiting, step);
    }
    release(ctx, file, 'released');
    assert.ok(!fs.existsSync(lockOf(ctx)));
    assert.equal(historyOf(ctx).length, 1);
  }
});

test('the applied ledger also keeps the id of a wrong request, so only the result tells whether the original one finished', () => {
  // 끝난 쓰기: 사이에 다른 요청이 끝난 뒤 그 ID로 참여 종료가 실행됐다. 원래 요청은 멈추고, 그 결과는 뒤의 쓰기가 바꿔 놓았다.
  {
    const ctx = ready(), operationId = id(), file = gateWrite(ctx, operationId), wrong = saveRequest({ ...json(ask(ctx)), operationId });
    cli(['write', ctx.root, file], 'applied');
    // 바로 이어서는 journal이 쓰기의 것이라 거부된다.
    assert.equal(release(ctx, wrong, 'blocked').reason, 'request-mismatch');
    assert.ok(!fs.existsSync(lockOf(ctx)));
    const { path: at, after } = json(file).files[0], source = path.join(base, id() + '.md'), text = '# Project 2\n';
    put(source, text);
    cli(['write', ctx.root, saveRequest({ ...json(file), operationId: id(), generation: registry(ctx).generation, files: [{ path: at, before: after, after: hash(text), source }] })], 'applied');
    release(ctx, wrong, 'released');
    assert.equal(cli(['write', ctx.root, file], 'blocked').reason, 'request-mismatch');
    // 새 ID로 그대로 보내도 두 번 적용되지 않고 뒤의 내용이 남는다.
    assert.equal(look(['write', ctx.root, saveRequest({ ...json(file), operationId: id(), generation: registry(ctx).generation })]).status, 'stale');
    assert.equal(read(path.join(ctx.root, '.memory', at)), text);
  }
  // 끝나지 않은 쓰기: 같은 ID의 배정이 끝나 원장에 그 ID가 있어도 대상 파일은 없다. 새 ID로 보내면 적용된다.
  {
    const ctx = ready(), { assignment, batchId } = nextBatch(ctx), { operationId } = assignment, file = gateWrite(ctx, operationId);
    assert.deepEqual(during(ctx, file, 'locked', crash, 'write'), { crashed: true });
    cli(['assign', ctx.root, saveRequest(assignment)], 'reserved');
    assert.equal(cli(['write', ctx.root, file], 'blocked').reason, 'request-mismatch');
    assert.ok(json(path.join(control(ctx.root), 'applied.json')).operations.some(item => item.operationId === operationId));
    assert.ok(registry(ctx).batches.some(item => item.batchId === batchId));
    assert.ok(!fs.existsSync(path.join(ctx.root, '.memory', 'project.md')) && !fs.existsSync(lockOf(ctx)));
    cli(['write', ctx.root, gateWrite(ctx, id())], 'applied');
  }
});

test('recording a result never frees the lock of another request that used the same id', () => {
  for (const step of ['journal-preparing', 'journal-prepared', 'journal-done']) {
    const ctx = ready(), { root } = ctx, args = [root, ...Object.values(rootKey)], [{ operation }] = look(['result-status', root]).results;
    const file = gateWrite(ctx, operation), kept = () => snapshot(path.join(root, '.memory'));
    const recorded = () => { assert.equal(look(['result', ...args]).status, 'exists', step); assert.ok(!fs.existsSync(lockOf(ctx))); };
    recorded();
    assert.deepEqual(during(ctx, file, step, crash, 'write'), { crashed: true });
    const left = kept();
    for (let turn = 0; turn < 2; turn++) {
      const out = look(['result', ...args]);
      assert.deepEqual(kept(), left, step);
      assert.deepEqual([out.status, out.reasons], ['blocked', ['request-mismatch']], step);
    }
    cli(['write', root, file], 'applied');
    recorded();
    // 끝난 쓰기의 journal이 남은 채 결과 기록이 끊기면 누구의 잠금인지 알 수 없다. 그 쓰기를 다시 보내면 풀린다.
    assert.deepEqual(during(ctx, Object.values(rootKey).join('|'), 'locked', crash, 'result'), { crashed: true });
    assert.deepEqual(look(['result', ...args]).reasons, ['request-mismatch'], step);
    cli(['write', root, file], 'applied');
    recorded();
  }
  // 작업 공간의 잠금도 세대가 없지만 최초 등록의 잠금이 아니다. 끊긴 결과 기록을 이어 가 판정까지 한다(이 Task는 시작 전이다).
  const { worker } = ready();
  assert.deepEqual(during({ root: worker }, Object.values(key).join('|'), 'locked', crash, 'result'), { crashed: true });
  assert.equal(json(path.join(control(worker), 'writer.lock')).expectedGeneration, null);
  assert.deepEqual(look(['result', worker, ...Object.values(key)]).reasons, ['not-done']);
  assert.ok(!fs.existsSync(path.join(control(worker), 'writer.lock')));
});

test('a released root can take part in the next batch, and only one root space takes part at a time', () => {
  const ctx = ready(), { root, send } = ctx, batchId = id(), names = ['P01-T03', 'P01-T04'];
  for (const [index, name] of names.entries()) {
    put(path.join(taskDir(root), '..', 'T0' + (index + 3) + '-new', 'task.md'), taskText().replaceAll(taskId, name).replace('# Task: T01', '# Task: ' + name.slice(4)));
  }
  const phase = path.join(taskDir(root), '..', 'phase.md');
  put(phase, read(phase).replace('\n\n## Progress', names.map((name, index) => '\n| ' + name.slice(4) + ' | pending | 없음 | 새 작업 | [' + name + '](./T0' + (index + 3) +
    '-new/task.md) |').join('') + '\n\n## Progress'));
  const plan = () => {
    const proposal = { batchId, base: 'main', placement: 'separate', generated: [],
      tasks: names.map(name => ({ key: { ...key, taskId: name }, writes: [name + '.txt'], reads: [], contracts: [], integrationRequired: true })) };
    const { base: from, proposalHash, streams } = send('propose', proposal, 'proposed');
    const picked = streams.map(({ tasks }) => tasks.map(({ key: mine, revision, contractHash }) => ({ key: mine, revision, contractHash })));
    const rest = { disposable: false, autoRemove: false, cleanupApproval: null };
    return { operationId: id(), rootId: registry(ctx).rootId, proposal, baseOid: from.oid, proposalHash, spaces: [
      { role: 'root', path: root, branch: 'prj/root/' + batchId, tasks: picked[0], ...rest },
      { role: 'worker', path: streams[1].space.path, branch: streams[1].space.branch, tasks: picked[1], ...rest },
      { role: 'integration', path: path.join(root + '.worktrees', batchId, hash(batchId + '\0integration').slice(0, 32)), branch: 'prj/integration/' + batchId,
        tasks: [], ...rest },
    ], approval: null };
  };
  // 참여를 끝내기 전에는 루트를 다시 맡길 수 없다.
  assert.equal(send('assign', plan(), 'blocked').reason, 'space-conflict');
  release(ctx, ask(ctx), 'released');
  const request = plan(), { fingerprint } = send('assign', request, 'ready');
  request.approval = { fingerprint, evidence: '시험용 다음 배정 승인', checkedAt: '2026-12-18T13:00:00+09:00' };
  send('assign', request, 'reserved');
  // 준비가 registry를 쓰는 때마다 끊겨도 같은 요청으로 이어서 마친다. 참여를 끝낸 root 공간은 그대로다.
  const order = path.join(base, id() + '.json');
  put(order, JSON.stringify({ version: 1, operationId: id(), batchId, fingerprint }));
  const again = () => during(ctx, order, 'journal-prepared', crash, 'provision');
  let out = again(), cuts = 0;
  // 끊긴 준비와 같은 요청 ID를 이 명령에 써도 그 준비를 지키는 잠금을 풀지 않는다.
  const wrong = path.join(base, id() + '.json'), lock = path.join(control(root), 'writer.lock');
  put(wrong, JSON.stringify({ version: 1, operationId: json(order).operationId, rootId: request.rootId, batchId,
    approval: { evidence, fingerprint, checkedAt: '2026-12-18T14:00:00+09:00' } }));
  assert.deepEqual(during(ctx, order, 'journal-done', crash, 'provision'), { crashed: true });
  assert.equal(json(path.join(control(root), 'journal.json')).step, 'done');
  const owners = () => fs.readdirSync(control(root)).filter(name => name.startsWith('takeover'));
  const left = owners();
  assert.equal(release(ctx, wrong, 'blocked').reason, 'request-mismatch');
  assert.ok(fs.existsSync(lock));
  assert.deepEqual(owners(), left);
  for (; out.crashed; out = again()) cuts++;
  assert.equal(out.result.status, 'prepared', JSON.stringify(out.result));
  assert.ok(cuts >= 2, String(cuts));
  assert.equal(branchOf(root), 'prj/root/' + batchId);
  assert.deepEqual([rootSpace(ctx, 0).state, rootSpace(ctx, 1).state], ['released', 'prepared']);
  assert.equal(readiness(root, { ...key, taskId: names[0] }).status, 'ready');
  // 앞 배정의 작업 공간은 새 배정과 관계없이 이어 간다. 루트는 새 배정의 브랜치에 있어야 한다.
  assert.equal(readiness(ctx.worker, key).status, 'ready');
  assert.equal(query(ctx, 'blocked').reason, 'already-released');
  git(root, 'switch', '-q', 'main');
  assert.equal(inspected(root).reason, 'registration-mismatch');
  git(root, 'switch', '-q', 'prj/root/' + batchId);
  const file = path.join(control(root), 'registry.json'), value = json(file);
  value.batches[0].spaces.find(space => space.role === 'root').state = 'prepared';
  put(file, JSON.stringify(value));
  assert.equal(inspected(root).reason, 'identity-conflict');
});
