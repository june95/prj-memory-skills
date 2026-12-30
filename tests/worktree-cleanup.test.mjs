import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './helpers/owned-temp.mjs';

// 실제 배정·수집·통합·반영을 거친 격리 저장소다. 실행하는 명령의 cwd와 Git 설정은 이 임시 폴더 안에서만 고른다.
const references = fileURLToPath(new URL('../.agents/skills/memory-execute/references/', import.meta.url));
const helper = path.join(references, 'worktrees.mjs');
const read = file => fs.readFileSync(file, 'utf8');
const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
const json = file => JSON.parse(read(file));
const hash = value => createHash('sha256').update(value).digest('hex');
const id = () => randomBytes(16).toString('hex');
const temp = fs.realpathSync.native(os.tmpdir());
const base = ownedTemp(path.join(temp, 'grill-wt-cleanup-'));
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
  assert.equal(exit, ({ error: 2, blocked: 1, changed: 1, held: 1, partial: 1, busy: 1, invalid: 1 })[expect] ?? 0);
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
  return { root, batchId, worker: space.path, integration, send, baseOid: proposed.base.oid, spaceId: space.workspaceId, code, policy, fingerprint };
}

function complete(ctx) {
  const { root, worker, code } = ctx;
  if (code) {
    put(path.join(worker, 'code.txt'), 'code\n');
    git(worker, 'add', '--', 'code.txt');
    git(worker, 'commit', '-q', '-m', 'feat: work', '-m', 'Plan: ' + planId + '\nPhase: ' + phaseId + '\nTask: ' + taskId);
  }
  const dir = taskDir(worker);
  put(path.join(dir, 'task.md'), taskText(code ? git(worker, 'rev-parse', 'HEAD') : null, ctx.policy));
  put(path.join(dir, 'implementation.md'), '# 구현\n\n[증거](./evidence/proof.txt)\n');
  put(path.join(dir, 'test.md'), '# 검증\n\n시험 통과\n');
  if (code) put(path.join(dir, 'commit.md'), '# 커밋\n\n## Working File Cleanup\n\n- 지운 것 없음\n');
  put(path.join(dir, 'evidence', 'proof.txt'), '검증을 마쳤다.\n');
  put(path.join(worker, '.memory', 'current.md'), idle);
  put(path.join(worker, '.memory', 'history', '2026-01-03.md'), [
    '# 2026-01-03', '', '## [기록 1] task-done-' + planId + '-' + taskId, '',
    '- Checked At: 2026-01-03T10:00:00+09:00', '- Task: [T01](../' + relative + '/task.md)',
    '- Result: 결과 확인', '- Evidence: [검증](../' + relative + '/test.md)', '- Status: 완료', '',
  ].join('\n'));
  cli(['result', worker, ...Object.values(key)], 'recorded');
  cli(['collect', root, ...Object.values(key)], 'collected');
}

function integrate(ctx) {
  const send = body => ({ rootWork: [], ...body });
  const { candidate } = ctx.send('integrate', send({ action: 'start', task: null, confirmed: null, attempt: id(), replaces: null }), 'candidate');
  ctx.send('integrate', send({ action: 'finish', attempt: candidate.attempt, verdict: 'passed', evidence: proof(candidate.candidateOid) }), 'integrated');
}
function proof(oid) {
  const file = path.join(base, id() + '.md');
  put(file, '# 검증\n\n- 후보: ' + oid + '\n- 명령: node --test\n- 작업 폴더: 통합 공간\n- 종료값: 0\n- 결과: 통과\n');
  return file;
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

// 반영까지 마친 저장소를 한 번 만들고, 검사마다 같은 경로에 처음 상태로 되돌린다. 제거는 되돌릴 수 없기 때문이다.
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
function finished(options) {
  const ctx = setup(options);
  complete(ctx);
  if (ctx.code) { integrate(ctx); promote(ctx); }
  return ctx;
}
const promoted = () => restored('promoted', () => finished());

/** 같은 작업 공간의 다음 Task까지 마쳐 묶음을 두 번 반영한 저장소다. 앞 반영 기록에는 첫 Task만, 뒤 기록에는 다음 Task만 있다. */
const twice = () => restored('twice', () => {
  const ctx = finished({ second: 'follow' }), { root, worker } = ctx, next = { ...key, taskId: 'P01-T02' };
  put(path.join(worker, 'other.txt'), 'other\n');
  git(worker, 'add', '--', 'other.txt');
  git(worker, 'commit', '-q', '-m', 'feat: next', '-m', 'Plan: ' + planId + '\nPhase: ' + phaseId + '\nTask: P01-T02');
  const dir = path.join(taskDir(worker), '..', 'T02-next');
  for (const name of ['implementation.md', 'test.md', 'commit.md', 'evidence/proof.txt']) put(path.join(dir, name), read(path.join(taskDir(worker), name)));
  put(path.join(dir, 'task.md'), taskText(git(worker, 'rev-parse', 'HEAD'), ctx.policy).replaceAll(taskId, 'P01-T02').replace('# Task: T01', '# Task: T02')
    .replace('## Dependencies\n\n- []', '## Dependencies\n\n- [P01-T01](../T01-first/task.md)'));
  const history = path.join(worker, '.memory/history/2026-01-03.md');
  put(history, read(history).trimEnd() + '\n\n' + read(history).slice(read(history).indexOf('## [')).replace('[기록 1]', '[기록 2]')
    .replaceAll(taskId, 'P01-T02').replaceAll('T01-first', 'T02-next').replace('[T01]', '[T02]'));
  cli(['result', worker, ...Object.values(next)], 'recorded');
  cli(['collect', root, ...Object.values(next)], 'collected');
  integrate(ctx);
  promote(ctx);
  return ctx;
});

const evidence = '시험용 정리 표에서 사용자가 고름';
const approval = { evidence, checkedAt: '2026-12-18T11:00:00+09:00' };
const query = ctx => cli(['preview', ctx.root], 'listed');
const rowOf = (ctx, role) => query(ctx).rows.find(row => row.role === role);
const registry = ctx => json(path.join(control(ctx.root), 'registry.json'));
const stateOf = (ctx, role) => registry(ctx).batches[0].spaces.find(space => space.role === role).state;
const listed = (ctx, dir) => git(ctx.root, 'worktree', 'list', '--porcelain').replaceAll('\\', '/').includes('worktree ' + dir.replaceAll('\\', '/'));
const alive = (ctx, dir) => fs.existsSync(dir) && listed(ctx, dir);
const gone = (ctx, dir) => !fs.existsSync(dir) && !listed(ctx, dir);
const branchOid = (ctx, name) => git(ctx.root, 'rev-parse', 'refs/heads/' + name);

/** 지금 표에서 고른 공간의 요청 파일이다. change는 항목을 바꿔 잘못된 승인을 만든다. */
function ask(ctx, roles, change = item => item) {
  const { rootId, rows } = query(ctx), file = path.join(base, id() + '.json');
  const items = roles.map(role => rows.find(row => row.role === role))
    .map(({ batchId, workspaceId, path: at, snapshotHash }, index) => change({ batchId, workspaceId, path: at, snapshotHash, approval }, roles[index]));
  put(file, JSON.stringify({ version: 1, operationId: id(), rootId, items }));
  return file;
}
const remove = (ctx, file, expect) => cli(['remove', ctx.root, file], expect);
// 작업 공간 안의 상태(localStatus)만 읽을 곳이 없어 null이 된다.
const tasksOf = out => out.tasks.map(({ localStatus, ...rest }) => rest);
const states = out => out.items.map(item => [item.role, item.state, item.reasons]);

/** 단계 경계에서 바깥 변경이나 중단을 만드는 자식 실행이다. git에는 실행한 worktree 제거 명령만 모은다. */
function during(ctx, file, step, body, role = 'worker', command = 'remove') {
  const script = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const [, helper, root, file, step, target, space, command] = process.argv, { spawnSync } = cp, git = [];",
    "cp.spawnSync = (program, args, options) => {",
    "  const at = args.indexOf('worktree');",
    "  if (at >= 0 && args[at + 1] !== 'list') git.push(args.slice(at));",
    "  return spawnSync(program, args, options);",
    "};",
    "syncBuiltinESMExports();",
    "const run = (cwd, ...args) => cp.execFileSync('git', args, { cwd });",
    "const [boundary, nth] = step.split('#');",
    "let hit = false, left = Number(nth ?? 1);",
    "const change = (detail = {}) => { " + body + " };",
    "const { [command]: start } = await import(helper);",
    "const out = start([command, root, file], { onStep(name, detail) {",
    "  if (hit || name !== boundary || detail?.workspaceId && detail.workspaceId !== target || --left) return;",
    "  hit = true; change(detail);",
    "} });",
    "console.log(JSON.stringify({ ...out, git, hit }));",
  ].join('\n');
  const { workspaceId, path: at } = registry(ctx).batches[0].spaces.find(space => space.role === role);
  try {
    return JSON.parse(run(base, process.execPath, ['--input-type=module', '-e', script, pathToFileURL(helper).href, ctx.root, file, step, workspaceId, at, command]));
  } catch (error) {
    if (error.status === 86) return { crashed: true };
    throw error;
  }
}
const crash = 'process.exit(86);';

function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map(item => {
    const at = path.join(item.parentPath, item.name), stat = fs.lstatSync(at, { bigint: true });
    return [at, stat.ino, stat.size, stat.mtimeNs, stat.isFile() ? hash(fs.readFileSync(at)) : null];
  }).sort(([a], [b]) => a < b ? -1 : 1);
}
function historyOf(ctx) {
  const dir = path.join(ctx.root, '.memory/history');
  return fs.readdirSync(dir).sort().map(name => read(path.join(dir, name))).join('\n').split(/^(?=## \[기록 )/m)
    .filter(text => text.includes('activity-tidy-memory'));
}

test('only the selected workspace is removed and its evidence, branch and progress stay', () => {
  const ctx = promoted(), before = rowOf(ctx, 'worker'), tip = branchOid(ctx, before.branch);
  const progress = () => cli(['progress', ctx.root, planId], 'listed');
  const counted = progress();
  const file = ask(ctx, ['worker']), out = remove(ctx, file, 'removed');
  assert.deepEqual(states(out), [['worker', 'removed', []]]);
  assert.equal(out.items[0].estimateBytes, before.estimateBytes);
  assert.ok(gone(ctx, ctx.worker));
  assert.ok(alive(ctx, ctx.integration));
  assert.equal(branchOid(ctx, before.branch), tip);
  assert.ok(fs.existsSync(path.join(taskDir(ctx.root), 'evidence/proof.txt')));
  assert.deepEqual([stateOf(ctx, 'worker'), stateOf(ctx, 'integration')], ['removed', 'prepared']);
  assert.ok(!fs.existsSync(path.join(control(ctx.root), 'writer.lock')));
  const [record, ...others] = historyOf(ctx);
  assert.equal(others.length, 0);
  for (const part of [evidence, ctx.worker, '예상 ' + before.estimateBytes, before.snapshotHash, before.branch, '- Status: 완료']) {
    assert.ok(record.includes(part), part);
  }
  // 없어진 출처 때문에 끝난 작업의 분모가 사라지거나 다시 세지 않는다.
  const after = progress();
  assert.deepEqual([after.plan, tasksOf(after)], [counted.plan, tasksOf(counted)]);
  assert.equal(after.spaces.find(space => space.role === 'worker').state, 'removed');
  const [collected] = cli(['collect', ctx.root, planId, phaseId, taskId], 'duplicate').results;
  assert.deepEqual(collected.reasons, ['removed']);
  const { batchId, approval: { fingerprint } } = registry(ctx).batches[0];
  const provided = ctx.send('provision', { operationId: id(), batchId, fingerprint }, 'prepared');
  assert.deepEqual(provided.spaces.map(space => [space.role, space.state, space.reason]), [['worker', 'removed', null], ['integration', 'prepared', null]]);
  assert.ok(gone(ctx, ctx.worker));
  // 응답을 잃은 재요청은 같은 결과만 돌려준다.
  const settled = snapshot(ctx.root);
  assert.deepEqual(remove(ctx, file, 'removed'), out);
  assert.deepEqual(snapshot(ctx.root), settled);
  const left = query(ctx);
  assert.deepEqual(left.rows.map(row => [row.number, row.role, row.eligible]), [[2, 'integration', true]]);
  remove(ctx, ask(ctx, ['integration']), 'removed');
  assert.ok(gone(ctx, ctx.integration));
  assert.deepEqual([query(ctx).rows, query(ctx).unregisteredCount], [[], 0]);
  assert.deepEqual(progress().plan, counted.plan);
  // 비워 둔 경로에 사용자가 새로 만든 작업 트리는 등록한 공간이 아니다.
  git(ctx.root, 'worktree', 'add', '-q', '--detach', ctx.worker, 'main');
  assert.deepEqual([query(ctx).rows, query(ctx).unregisteredCount], [[], 1]);
});

test('an automatic request needs the separate consent of a disposable workspace', () => {
  const ctx = promoted();
  const file = ask(ctx, ['integration', 'worker'], item => ({ ...item, approval: null }));
  const out = remove(ctx, file, 'partial');
  assert.deepEqual(states(out), [['worker', 'removed', []], ['integration', 'held', ['approval-missing']]]);
  assert.ok(gone(ctx, ctx.worker));
  assert.ok(alive(ctx, ctx.integration));
  const [record] = historyOf(ctx);
  assert.ok(record.includes('시험용 일회용 공간 정리에 별도 동의'));
  assert.ok(record.includes('- Status: 중단'));
});

test('a disposable workspace without the consent to automatic cleanup waits for the choice of the user', () => {
  const ctx = restored('undecided', () => finished({ consent: null })), before = snapshot(ctx.root), space = snapshot(ctx.worker);
  const { disposable, autoRemove, cleanupApproval } = registry(ctx).batches[0].spaces.find(({ role }) => role === 'worker');
  assert.deepEqual([disposable, autoRemove, cleanupApproval], [true, false, null]);
  const out = remove(ctx, ask(ctx, ['worker'], item => ({ ...item, approval: null })), 'held');
  assert.deepEqual([states(out), out.record], [[['worker', 'held', ['approval-missing']]], null]);
  assert.deepEqual([snapshot(ctx.root), snapshot(ctx.worker)], [before, space]);
  assert.ok(alive(ctx, ctx.worker));
  assert.deepEqual(states(remove(ctx, ask(ctx, ['worker']), 'removed')), [['worker', 'removed', []]]);
  assert.ok(gone(ctx, ctx.worker) && alive(ctx, ctx.integration));
});

test('missing, borrowed, outdated or misdirected approval removes and writes nothing', () => {
  const ctx = promoted(), before = snapshot(ctx.root);
  const assigned = registry(ctx).batches[0].approval.evidence;
  for (const [reason, change, role = 'worker'] of [
    ['approval-missing', item => ({ ...item, approval: null }), 'integration'],
    ['approval-mismatch', item => ({ ...item, approval: { ...approval, evidence: assigned } })],
    ['approval-mismatch', item => ({ ...item, approval: { ...approval, checkedAt: '2026-12-18T09:00:00+09:00' } })],
    ['path-changed', item => ({ ...item, path: ctx.integration })],
    ['snapshot-changed', item => ({ ...item, snapshotHash: '0'.repeat(64) })],
    ['not-listed', item => ({ ...item, workspaceId: id() })],
  ]) {
    const out = remove(ctx, ask(ctx, [role], change), 'held');
    assert.deepEqual([out.items[0].state, out.items[0].reasons, out.record], ['held', [reason], null]);
  }
  const extra = change => { const file = ask(ctx, ['worker']); put(file, JSON.stringify(change(json(file)))); return file; };
  for (const change of [body => ({ ...body, force: true }), body => ({ ...body, items: [] }), body => ({ ...body, items: [body.items[0], body.items[0]] }),
    body => ({ ...body, items: [{ ...body.items[0], number: 1 }] })]) assert.equal(remove(ctx, extra(change), 'invalid').reason, 'request');
  assert.equal(remove(ctx, extra(body => ({ ...body, rootId: id() })), 'blocked').reason, 'root-mismatch');
  assert.equal(cli(['remove', ctx.worker, ask(ctx, ['worker'])], 'blocked').reason, 'not-root');
  assert.deepEqual(snapshot(ctx.root), before);
  assert.ok(alive(ctx, ctx.worker) && alive(ctx, ctx.integration));
});

test('the removal never starts from inside the selected workspace or beside another writer', () => {
  const ctx = promoted(), file = ask(ctx, ['worker']);
  assert.throws(() => run(ctx.worker, process.execPath, [helper, 'remove', ctx.root, file]),
    error => error.status === 1 && JSON.parse(error.stdout).reason === 'inside-target');
  const lock = path.join(control(ctx.root), 'writer.lock');
  put(lock, JSON.stringify({ version: 1, operationId: id(), workspaceId: registry(ctx).rootId, ownerNonce: id(), createdAt: approval.checkedAt,
    expectedGeneration: 1, pid: process.pid, host: os.hostname() }));
  assert.notEqual(remove(ctx, file, 'blocked').status, 'removed');
  fs.unlinkSync(lock);
  assert.ok(alive(ctx, ctx.worker));
});

// 승인한 뒤 정리를 시작하기 전에 생긴 위험이다.
for (const [name, make] of Object.entries({
    ignored: ctx => put(path.join(ctx.worker, '.env'), 'local'),
    untracked: ctx => put(path.join(ctx.worker, 'note.txt'), 'local'),
    commit: ctx => git(ctx.worker, 'commit', '-q', '--allow-empty', '-m', 'later'),
    'next task': ctx => put(path.join(taskDir(ctx.worker), 'task.md'), read(path.join(taskDir(ctx.worker), 'task.md')).replace('## Status: done', '## Status: in_progress')),
    'validation map': ctx => {
      const file = path.join(taskDir(ctx.worker), 'task.md');
      const failed = read(file).replace('검증: AC1 · 결과: pass', '검증: AC1 · 결과: fail');
      assert.notEqual(failed, read(file));
      put(file, failed);
    },
    session: ctx => put(path.join(control(ctx.worker), 'session.json'), '{'),
    receipt: ctx => { const dir = path.join(control(ctx.root), 'receipts'); fs.unlinkSync(path.join(dir, fs.readdirSync(dir)[0])); },
    evidence: ctx => fs.unlinkSync(path.join(taskDir(ctx.root), 'evidence/proof.txt')),
    'root record': ctx => put(path.join(ctx.root, '.memory/current.md'), idle + '\n'),
    path: ctx => { fs.renameSync(ctx.worker, ctx.worker + '-away'); put(path.join(ctx.worker, 'mine.txt'), 'mine'); },
})) {
  test('a change after the approval keeps the workspace: ' + name, () => {
    const ctx = promoted(), file = ask(ctx, ['worker']);
    make(ctx);
    const out = remove(ctx, file, 'held');
    assert.equal(out.items[0].state, 'held', name);
    assert.ok(out.items[0].reasons.length > 0, name);
    if (name === 'validation map') assert.ok(out.items[0].reasons.includes('record-check'), JSON.stringify(out));
    assert.ok(fs.existsSync(ctx.worker), name);
    assert.equal(stateOf(ctx, 'worker'), 'prepared', name);
    if (name === 'path') assert.equal(read(path.join(ctx.worker, 'mine.txt')), 'mine');
  });
}

// 잠금을 잡고 그 공간을 표시한 뒤, Git을 부르기 전에 생긴 위험이다.
for (const [name, body, reason] of [
    ['ignored file', "fs.writeFileSync(path.join(space, '.env'), 'local');", 'ignored-files'],
    ['new file', "fs.writeFileSync(path.join(space, 'note.txt'), 'local');", 'untracked-files'],
    ['new commit', "run(space, 'commit', '-q', '--allow-empty', '-m', 'later');", 'extra-commit'],
    ['rewritten file', "const file = path.join(space, 'known.txt'); fs.utimesSync(file, 1000, 1000);", 'snapshot-changed'],
    ['deleted file', "fs.unlinkSync(path.join(space, 'code.txt'));", 'tracked-changed'],
    ['renamed file', "fs.renameSync(path.join(space, 'code.txt'), path.join(space, 'moved.txt'));", 'tracked-changed'],
    ['session', "fs.writeFileSync(path.join(space, '.memory/worktrees/session.json'), '{');", 'session-active'],
    ['root record', "fs.appendFileSync(path.join(root, '.memory/current.md'), '\\n');", 'root-changed'],
    ['other branch', "run(root, 'branch', 'someone-else');", 'root-changed'],
]) {
  test('the final check holds a workspace that changed: ' + name, () => {
    const ctx = promoted(), out = during(ctx, ask(ctx, ['worker']), 'marked', body);
    assert.equal(out.hit, true);
    assert.equal(out.result.status, 'partial', reason);
    assert.equal(out.result.items[0].state, 'held', JSON.stringify(out));
    assert.ok(out.result.items[0].reasons.includes(reason), JSON.stringify(out));
    assert.deepEqual(out.git, []);
    assert.ok(alive(ctx, ctx.worker));
    assert.equal(stateOf(ctx, 'worker'), 'prepared');
  });
}

test('one held workspace does not stop another approved one', () => {
  const ctx = promoted();
  const out = during(ctx, ask(ctx, ['worker', 'integration']), 'marked', "fs.writeFileSync(path.join(space, '.env'), 'local');", 'integration');
  assert.deepEqual(states(out.result), [['worker', 'removed', []], ['integration', 'held', ['ignored-files']]]);
  assert.deepEqual(out.git.map(args => args.slice(0, 2)), [['worktree', 'remove']]);
  assert.ok(gone(ctx, ctx.worker) && alive(ctx, ctx.integration));
  assert.equal(read(path.join(ctx.integration, '.env')), 'local');
});

for (const [name, body, hidden] of [['new file with a setting that hides it', "fs.writeFileSync(path.join(space, 'late.txt'), 'late');", true], ['locked', "run(root, 'worktree', 'lock', space);"], ['new file', "fs.writeFileSync(path.join(space, 'late.txt'), 'late');"]]) {
  test('a Git refusal is reported and never forced: ' + name, () => {
    const ctx = promoted();
    if (hidden) git(ctx.root, 'config', 'status.showUntrackedFiles', 'no');
    const out = during(ctx, ask(ctx, ['worker', 'integration']), 'removing', body);
    assert.deepEqual(states(out.result), [['worker', 'failed', ['git-refused']], ['integration', 'held', ['stopped']]]);
    // 거부 뒤에 다른 방법이나 옵션을 시도하지 않는다. 훅이 부른 잠금은 execFileSync라 여기에 들지 않는다.
    assert.deepEqual(out.git, [['worktree', 'remove', ctx.worker]]);
    assert.ok(alive(ctx, ctx.worker) && alive(ctx, ctx.integration));
    assert.deepEqual([stateOf(ctx, 'worker'), stateOf(ctx, 'integration')], ['prepared', 'prepared']);
    assert.ok(historyOf(ctx)[0].includes('- Status: 실패'));
    if (body.includes('late')) assert.equal(read(path.join(ctx.worker, 'late.txt')), 'late');
  });
}

test('a path that is swapped right before Git runs is left alone', () => {
  const ctx = promoted();
  const out = during(ctx, ask(ctx, ['worker']), 'removing', "fs.renameSync(space, space + '-away'); fs.mkdirSync(space); fs.writeFileSync(path.join(space, 'mine.txt'), 'mine');");
  assert.deepEqual([states(out.result), out.git], [[['worker', 'failed', ['path-replaced']]], []]);
  assert.equal(read(path.join(ctx.worker, 'mine.txt')), 'mine');
  assert.ok(fs.existsSync(path.join(ctx.worker + '-away', 'code.txt')));
});

for (const [name, reason, make, clear] of [
  ['a file made meanwhile', 'ignored-files', ctx => put(path.join(ctx.worker, '.env'), 'local'), ctx => fs.unlinkSync(path.join(ctx.worker, '.env'))],
  ['a passing Git lock', 'git-busy', ctx => put(path.join(ctx.root, '.git/index.lock'), ''), ctx => fs.unlinkSync(path.join(ctx.root, '.git/index.lock'))],
]) {
  test('an untouched workspace is usable again when the resumed check holds it: ' + name, () => {
    const ctx = promoted(), file = ask(ctx, ['worker']);
    assert.equal(during(ctx, file, 'marked', crash).crashed, true);
    make(ctx);
    const out = during(ctx, file, 'none', '');
    assert.deepEqual([states(out.result), out.git], [[['worker', 'held', [reason]]], []]);
    assert.equal(stateOf(ctx, 'worker'), 'prepared');
    clear(ctx);
    remove(ctx, ask(ctx, ['worker']), 'removed');
  });
}

test('an interrupted reading leaves an untouched workspace that the same request gives back', () => {
  const ctx = promoted(), file = ask(ctx, ['worker']);
  const mock = "throw Object.assign(new Error('mock'), { code: 'EIO', syscall: 'read' });";
  // Git이 거부한 뒤 사후 확인을 한 번 읽지 못한 경우다.
  const out = during(ctx, file, 'removing', `run(root, 'worktree', 'lock', space);
    const real = cp.spawnSync; let once = true;
    cp.spawnSync = (...args) => { if (once && git.some(([, name]) => name === 'remove')) { once = false; ${mock} } return real(...args); };
    syncBuiltinESMExports();`);
  assert.deepEqual(states(out.result), [['worker', 'unknown', ['unconfirmed', 'unreadable']]]);
  assert.equal(stateOf(ctx, 'worker'), 'removing');
  assert.deepEqual(states(remove(ctx, file, 'partial')), [['worker', 'held', ['still-present']]]);
  assert.equal(stateOf(ctx, 'worker'), 'prepared');
  assert.ok(alive(ctx, ctx.worker));
  // Git을 부르기 전에 읽지 못했으면 바로 돌려준다.
  const other = promoted(), early = during(other, ask(other, ['worker']), 'removing', mock);
  assert.deepEqual([states(early.result), early.git], [[['worker', 'held', ['unreadable']]], []]);
  assert.equal(stateOf(other, 'worker'), 'prepared');
});

test('a workspace that is being removed takes no new session or record', () => {
  const ctx = promoted(), file = ask(ctx, ['worker']);
  const start = path.join(base, id() + '.json');
  put(start, JSON.stringify({ version: 1, operationId: id(), workspaceId: ctx.spaceId, generation: null, kind: 'session-start',
    session: id(), replaces: null, task: key, files: [], folders: [], history: null }));
  assert.equal(during(ctx, file, 'marked', crash).crashed, true);
  assert.equal(cli(['write', ctx.worker, start], 'blocked').reason, 'not-prepared');
  assert.ok(!fs.existsSync(path.join(control(ctx.worker), 'session.json')));
  // 거부된 요청도 잠금을 잡았다 풀어 제어 폴더가 바뀐다. 정리는 새 승인을 받게 하고 공간을 돌려준다.
  assert.deepEqual(states(remove(ctx, file, 'partial')), [['worker', 'held', ['snapshot-changed']]]);
  cli(['write', ctx.worker, start], 'applied');
  // 관문이 먼저 잠금을 잡았으면 정리가 멈춘다.
  const other = promoted();
  const out = during(other, ask(other, ['worker']), 'marked', "fs.writeFileSync(path.join(space, '.memory/worktrees/writer.lock'), '?');");
  assert.deepEqual([states(out.result), out.git], [[['worker', 'held', ['writer-lock']]], []]);
});

test('a consent that looks like a secret is not copied into the records', () => {
  const secret = 'gh' + 'p_' + 'a1B2'.repeat(9), ctx = restored('secret', () => finished({ consent: '동의 ' + secret }));
  const out = remove(ctx, ask(ctx, ['worker'], item => ({ ...item, approval: null })), 'held');
  assert.deepEqual(states(out), [['worker', 'held', ['approval-secret']]]);
  assert.ok(!JSON.stringify(out).includes(secret));
  assert.equal(remove(ctx, ask(ctx, ['worker'], item => ({ ...item, approval: { ...approval, evidence: secret } })), 'invalid').reason, 'approval');
});

test('a consent to automatic cleanup is not a choice made by the user', () => {
  const ctx = restored('auto-consent', () => finished()), evidence = '시험용 일회용 공간 정리에 별도 동의';
  assert.deepEqual(states(remove(ctx, ask(ctx, ['worker'], item => ({ ...item, approval: { ...approval, evidence } })), 'held')),
    [['worker', 'held', ['approval-mismatch']]]);
});

test('a failed first write leaves the root ready for the next request', () => {
  const ctx = promoted();
  const out = during(ctx, ask(ctx, ['worker']), 'journal-preparing', "throw Object.assign(new Error('mock'), { code: 'ENOSPC', syscall: 'write' });");
  assert.notEqual(out.result.status, 'removed');
  assert.equal(historyOf(ctx).length, 0);
  assert.equal(rowOf(ctx, 'worker').eligible, true);
  remove(ctx, ask(ctx, ['worker']), 'removed');
});

test('a history file with mixed line endings is still closed', () => {
  const ctx = promoted(), dir = path.join(ctx.root, '.memory/history'), name = path.join(dir, fs.readdirSync(dir).sort().at(-1));
  put(name, read(name).replace('\n', '\r\n').trimEnd() + '\n\n');
  remove(ctx, ask(ctx, ['worker']), 'removed');
  assert.ok(historyOf(ctx)[0].includes('- Status: 완료'));
});

for (const [step, finished] of [['journal-prepared', false], ['applied', false],
    ['begun', false], ['journal-preparing#2', false], ['journal-prepared#2', false], ['marked', false], ['removing', false], ['git-done', true],
    ['journal-preparing#3', true], ['journal-prepared#3', true], ['applied#5', false], ['applied#6', true], ['settled', true], ['closed', true], ['releasing', true]]) {
  test('a stop resumes from the actual state with the same request: ' + step, () => {
    const ctx = promoted(), file = ask(ctx, ['worker', 'integration']);
    assert.equal(during(ctx, file, step, crash).crashed, true, step);
    assert.equal(gone(ctx, ctx.worker), finished, step);
    const [reason] = cli(['preview', ctx.root], 'blocked').reasons;
    assert.ok(['writer-lock', 'journal-conflict'].includes(reason), step + reason);
    const out = during(ctx, file, 'none', '');
    assert.deepEqual(states(out.result), [['worker', 'removed', []], ['integration', 'removed', []]], step + JSON.stringify(out));
    // 이미 끝난 제거를 다시 실행하지 않는다.
    assert.equal(out.git.filter(args => args.includes(ctx.worker)).length, finished ? 0 : 1, step);
    assert.equal(historyOf(ctx).length, 1, step);
    assert.equal(historyOf(ctx)[0].match(/^- Status: /gm).length, 1, step);
    assert.ok(!fs.existsSync(path.join(control(ctx.root), 'writer.lock')), step);
  });
}

for (const [label, first, status] of [['after closing', 'closed', 'removed'], ['before the first record', 'locked', 'held']]) {
  test('a release stopped after the lock is gone is cleaned by the same cleanup request: ' + label, () => {
    const ctx = promoted(), file = ask(ctx, ['worker', 'integration']), dir = control(ctx.root);
    const left = () => fs.readdirSync(dir).filter(name => name === 'writer.lock' || name.startsWith('takeover-'));
    // 끝난 PID가 곧바로 다시 쓰여도 결과가 같도록, 남은 기록의 소유자를 없는 PID로 바꾼다.
    const end = () => { for (const name of left()) put(path.join(dir, name), JSON.stringify({ ...json(path.join(dir, name)), pid: 2 ** 31 - 4 })); };
    assert.equal(during(ctx, file, first, crash).crashed, true);
    end();
    const stop = "const unlink = fs.unlinkSync; fs.unlinkSync = file => { unlink(file); if (path.basename(file) === 'writer.lock') " + crash + ' };';
    assert.equal(during(ctx, file, 'releasing', stop).crashed, true);
    end();
    assert.equal(left().length, 1);
    assert.ok(left()[0].startsWith('takeover-'));
    assert.deepEqual(cli(['preview', ctx.root], 'blocked').reasons, ['writer-lock']);
    const out = during(ctx, file, 'none', '');
    assert.equal(out.result.status, status, JSON.stringify(out));
    assert.deepEqual([left(), out.git], [[], []]);
    cli(['preview', ctx.root], 'listed');
    assert.equal(historyOf(ctx).length, status === 'removed' ? 1 : 0);
    // 다시 승인받으면 정상으로 정리한다.
    if (status === 'held') remove(ctx, ask(ctx, ['worker', 'integration']), 'removed');
  });
}

for (const [name, make] of [
    ['folder', ctx => put(path.join(ctx.worker, 'mine.txt'), 'mine')],
    ['worktree', (ctx, branch) => { git(ctx.root, 'worktree', 'add', '-q', ctx.worker, branch); put(path.join(ctx.worker, 'mine.txt'), 'mine'); }],
]) {
  test('something that reappears at the path is never removed: ' + name, () => {
    const ctx = promoted(), { branch } = rowOf(ctx, 'worker'), file = ask(ctx, ['worker', 'integration']);
    assert.equal(during(ctx, file, 'git-done', crash).crashed, true);
    make(ctx, branch);
    const out = during(ctx, file, 'none', '');
    assert.deepEqual(states(out.result), [['worker', 'failed', out.result.items[0].reasons], ['integration', 'held', ['stopped']]]);
    assert.equal(out.result.items[0].reasons[0], 'path-replaced');
    assert.deepEqual(out.git, []);
    assert.equal(read(path.join(ctx.worker, 'mine.txt')), 'mine');
    assert.equal(stateOf(ctx, 'worker'), 'removing');
    assert.ok(rowOf(ctx, 'worker').reasons.includes('removal-incomplete'));
    // 닫힌 요청을 다시 보내도 지우지 않고, 사용자가 직접 치운 뒤에만 끝난 것으로 확인한다.
    assert.deepEqual(states(remove(ctx, file, 'partial'))[0], ['worker', 'failed', ['path-replaced']]);
    fs.rmSync(ctx.worker, { recursive: true });
    if (listed(ctx, ctx.worker)) git(ctx.root, 'worktree', 'prune');
    assert.deepEqual(states(remove(ctx, file, 'partial'))[0], ['worker', 'removed', []]);
    assert.equal(stateOf(ctx, 'worker'), 'removed');
    assert.equal(historyOf(ctx).length, 2);
  });
}

test('a removal that Git left half done is reported and not finished by other means', () => {
  const ctx = promoted(), file = ask(ctx, ['worker', 'integration']);
  assert.equal(during(ctx, file, 'removing', "fs.unlinkSync(path.join(space, 'known.txt')); " + crash).crashed, true);
  const out = during(ctx, file, 'none', '');
  assert.deepEqual(states(out.result), [['worker', 'failed', ['removal-incomplete', 'tracked-changed']], ['integration', 'held', ['stopped']]]);
  assert.deepEqual(out.git, []);
  assert.ok(fs.existsSync(path.join(ctx.worker, 'code.txt')));
  assert.equal(stateOf(ctx, 'worker'), 'removing');
});

for (const step of ['locked', 'journal-preparing', 'pending']) {
  test('a stop before the first record removes nothing and asks for a new approval: ' + step, () => {
    const ctx = promoted(), file = ask(ctx, ['worker']);
    assert.equal(during(ctx, file, step, crash).crashed, true);
    const out = during(ctx, file, 'none', '');
    assert.deepEqual([out.result.status, states(out.result), out.git], ['held', [['worker', 'held', ['snapshot-changed']]], []]);
    assert.deepEqual([historyOf(ctx).length, stateOf(ctx, 'worker')], [0, 'prepared']);
    assert.ok(!fs.existsSync(path.join(control(ctx.root), 'writer.lock')));
    remove(ctx, ask(ctx, ['worker']), 'removed');
  });
}

test('a session that starts just before the lock stops the request before any record', () => {
  const ctx = promoted();
  const out = during(ctx, ask(ctx, ['worker']), 'locked', "fs.writeFileSync(path.join(root, '.memory/worktrees/session.json'), '{');");
  assert.deepEqual([out.result.status, out.result.reason, out.git], ['blocked', 'session-active', []]);
  assert.equal(historyOf(ctx).length, 0);
  assert.ok(alive(ctx, ctx.worker));
});

test('lost root evidence after the removal is not reported as success', () => {
  const ctx = promoted();
  const out = during(ctx, ask(ctx, ['worker', 'integration']), 'git-done',
    "const dir = path.join(root, '.memory/worktrees/results'); fs.unlinkSync(path.join(dir, fs.readdirSync(dir)[0]));");
  assert.deepEqual(states(out.result), [['worker', 'unknown', ['unconfirmed', 'evidence-missing']], ['integration', 'held', ['stopped']]]);
  assert.equal(stateOf(ctx, 'worker'), 'removing');
  assert.ok(alive(ctx, ctx.integration));
});

for (const [name, role, folder] of [['a cited file', 'worker', ''], ['the integration check', 'integration', 'integrations/evidence'],
  ['the promotion check', 'integration', 'promotions/evidence']]) {
  test('a repeated request does not turn lost evidence into success: ' + name, () => {
    const ctx = promoted(), file = ask(ctx, [role]);
    const dir = folder ? path.join(control(ctx.root), folder) : path.join(taskDir(ctx.root), 'evidence');
    const lost = path.join(dir, fs.readdirSync(dir)[0]), saved = fs.readFileSync(lost);
    during(ctx, file, 'git-done', 'fs.unlinkSync(' + JSON.stringify(lost) + ');', role);
    const again = remove(ctx, file, 'partial');
    assert.equal(again.items[0].state, 'unknown');
    assert.deepEqual(again.items[0].reasons, ['unconfirmed', folder ? 'verification-missing' : 'evidence-missing']);
    assert.equal(historyOf(ctx).length, 1);
    put(lost, saved);
    assert.deepEqual(states(remove(ctx, file, 'removed')), [[role, 'removed', []]]);
    assert.ok(historyOf(ctx)[1].includes('- Status: 완료'));
  });
}

for (const [name, role, reason, lose] of [
  ['every integration record', 'integration', 'evidence-missing', ctx => [path.join(control(ctx.root), 'integrations')]],
  ['integration and promotion records', 'integration', 'evidence-missing', ctx => ['integrations', 'promotions'].map(dir => path.join(control(ctx.root), dir))],
  ['promotion records', 'integration', 'evidence-missing', ctx => [path.join(control(ctx.root), 'promotions')]],
  ['receipts', 'integration', 'evidence-missing', ctx => [path.join(control(ctx.root), 'receipts')]],
]) {
  test('a repeated request does not turn lost records into success: ' + name, () => {
    const ctx = promoted(), file = ask(ctx, [role]);
    const lost = lose(ctx).flatMap(dir => fs.readdirSync(dir).filter(item => item.endsWith('.json')).map(item => path.join(dir, item)));
    assert.ok(lost.length > 0);
    const saved = lost.map(item => fs.readFileSync(item));
    during(ctx, file, 'git-done', JSON.stringify(lost) + '.forEach(item => fs.unlinkSync(item));', role);
    assert.deepEqual(states(remove(ctx, file, 'partial')), [[role, 'unknown', ['unconfirmed', reason]]]);
    lost.forEach((item, index) => put(item, saved[index]));
    assert.deepEqual(states(remove(ctx, file, 'removed')), [[role, 'removed', []]]);
  });
}

for (const [name, dir, role] of [
  ['promotion, worker', 'promotions', 'worker'], ['promotion, integration', 'promotions', 'integration'],
  ['receipt, worker', 'receipts', 'worker'], ['integration record, worker', 'integrations', 'worker'],
]) {
  test('losing only the earlier of two records is not success: ' + name, () => {
    const ctx = twice(), folder = path.join(control(ctx.root), dir);
    const first = fs.readdirSync(folder).filter(item => item.endsWith('.json')).map(item => path.join(folder, item))
      .filter(item => !read(item).includes('P01-T02'));
    assert.equal(first.length, 1);
    const file = ask(ctx, [role]), [lost] = first, saved = fs.readFileSync(lost);
    during(ctx, file, 'git-done', 'fs.unlinkSync(' + JSON.stringify(lost) + ');', role);
    assert.deepEqual(states(remove(ctx, file, 'partial')), [[role, 'unknown', ['unconfirmed', 'evidence-missing']]]);
    assert.equal(historyOf(ctx).length, 1);
    put(lost, saved);
    assert.deepEqual(states(remove(ctx, file, 'removed')), [[role, 'removed', []]]);
  });
}

test('records that were added later do not hold back a repeated request', () => {
  const ctx = twice(), folder = path.join(control(ctx.root), 'receipts'), file = ask(ctx, ['worker']);
  // 확인이 끊긴 뒤 같은 묶음의 새 수신 기록이 생긴 상태를 만든다.
  const old = json(path.join(folder, fs.readdirSync(folder).find(item => item.endsWith('.json') && !read(path.join(folder, item)).includes('P01-T02'))));
  const added = { ...old, resultId: hash('later'), receivedAt: '2026-01-02T00:00:00+09:00' };
  during(ctx, file, 'git-done', 'fs.writeFileSync(' + JSON.stringify(path.join(folder, added.resultId + '.json')) + ', ' + JSON.stringify(JSON.stringify(added)) + ');');
  assert.equal(stateOf(ctx, 'worker'), 'removing');
  assert.deepEqual(states(remove(ctx, file, 'removed')), [['worker', 'removed', []]]);
});

test('a workspace that vanished before Git was called stays marked', () => {
  const ctx = promoted(), file = ask(ctx, ['worker', 'integration']);
  const out = during(ctx, file, 'marked', "fs.renameSync(space, space + '-away');");
  assert.deepEqual([states(out.result), out.git], [[['worker', 'failed', ['removal-incomplete']], ['integration', 'held', ['stopped']]], []]);
  assert.equal(stateOf(ctx, 'worker'), 'removing');
});

test('a repeated request notices a moved history record that lost its body', () => {
  const ctx = promoted(), file = ask(ctx, ['worker']), dir = path.join(ctx.root, '.memory/history');
  const name = fs.readdirSync(dir).map(item => path.join(dir, item)).find(item => read(item).includes('- Collected From:'));
  const cut = 'const file = ' + JSON.stringify(name) + "; fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^- Collected From:.*$/m, '- 지워짐'));";
  during(ctx, file, 'git-done', cut);
  assert.deepEqual(states(remove(ctx, file, 'partial')), [['worker', 'unknown', ['unconfirmed', 'evidence-missing']]]);
});

test('a request rebuilt in another order is the same request', () => {
  const ctx = promoted(), file = ask(ctx, ['integration', 'worker']);
  const first = remove(ctx, file, 'removed'), asked = JSON.parse(read(file));
  put(file, JSON.stringify({ ...asked, items: asked.items.reverse() }));
  assert.deepEqual(remove(ctx, file, 'removed'), first);
});

test('a later branch change is told when a removal cannot be confirmed', () => {
  const ctx = promoted(), file = ask(ctx, ['worker']), { branch } = rowOf(ctx, 'worker');
  during(ctx, file, 'git-done', "run(root, 'branch', '-D', " + JSON.stringify(branch) + ');');
  assert.deepEqual(states(remove(ctx, file, 'partial')), [['worker', 'unknown', ['unconfirmed', 'branch-changed']]]);
});

for (const step of ['journal-preparing', 'journal-prepared', 'applied']) {
  test('a stop while a repeated request confirms the end leaves one more record: ' + step, () => {
    const ctx = promoted(), file = ask(ctx, ['worker']);
    during(ctx, file, 'git-done', "fs.mkdirSync(space);");
    assert.equal(stateOf(ctx, 'worker'), 'removing');
    fs.rmdirSync(ctx.worker);
    assert.equal(during(ctx, file, step, crash).crashed, true);
    assert.deepEqual(states(remove(ctx, file, 'removed')), [['worker', 'removed', []]]);
    const records = historyOf(ctx);
    assert.equal(records.length, 2);
    assert.ok(records[1].includes('- Status: 완료'));
  });
}

test('the same operation cannot be reused for other targets', () => {
  const ctx = promoted(), file = ask(ctx, ['worker']);
  remove(ctx, file, 'removed');
  const other = { ...json(file), items: json(ask(ctx, ['integration'])).items };
  put(file, JSON.stringify(other));
  assert.equal(remove(ctx, file, 'blocked').reason, 'request-mismatch');
  assert.ok(alive(ctx, ctx.integration));
});

/** 예약한 배정의 준비 요청 파일이다. */
function order({ batchId, fingerprint }) {
  const file = path.join(base, id() + '.json');
  put(file, JSON.stringify({ version: 1, operationId: id(), batchId, fingerprint }));
  return file;
}
for (const [name, command, step, make] of [
    ['another approval of the same cleanup', 'remove', 'journal-prepared', () => { const ctx = promoted(); return { ctx, file: ask(ctx, ['worker', 'integration']) }; }],
    ['a cleanup under the id of a preparation', 'provision', 'journal-done', () => { const ctx = setup({ prepare: false }); return { ctx, file: order(ctx) }; }],
    ['a cleanup under the id of a preparation that wrote nothing yet', 'provision', 'journal-preparing', () => { const ctx = setup({ prepare: false }); return { ctx, file: order(ctx) }; }],
]) {
  test('a wrong request never frees the lock of an interrupted one: ' + name, () => {
    const { ctx, file } = make(), dir = control(ctx.root), wrong = path.join(base, id() + '.json'), { operationId } = json(file);
    const [batch] = registry(ctx).batches, { workspaceId, path: at } = batch.spaces.find(space => space.role === 'worker');
    const items = command === 'remove' ? json(file).items.map(item => ({ ...item, approval: { ...approval, checkedAt: '2026-12-18T11:00:01+09:00' } }))
      : [{ batchId: batch.batchId, workspaceId, path: at, snapshotHash: '0'.repeat(64), approval }];
    put(wrong, JSON.stringify({ version: 1, operationId, rootId: registry(ctx).rootId, items }));
    assert.deepEqual(during(ctx, file, step, crash, 'worker', command), { crashed: true });
    const guards = () => fs.readdirSync(dir).filter(entry => entry === 'writer.lock' || entry === 'journal.json' || entry.startsWith('takeover-')).sort(), left = guards();
    // 되풀이해도 잠금과 journal이 남고 이양 기록이 쌓이지 않는다. 원래 요청은 끝까지 마친다.
    for (let turn = 0; turn < 2; turn++) {
      assert.equal(remove(ctx, wrong, 'blocked').reason, 'request-mismatch');
      assert.deepEqual(guards(), left);
    }
    cli([command, ctx.root, file], command === 'remove' ? 'removed' : 'prepared');
    assert.ok(!fs.existsSync(path.join(dir, 'writer.lock')));
    if (command === 'remove') assert.equal(historyOf(ctx).length, 1);
  });
}

for (const has of [true, false]) test('a request that stopped before its first record can still finish after a wrong one, ' + (has ? 'beside an older journal' : 'without any journal'), () => {
  // 잠금에는 명령 종류가 없어 잘못된 요청이 잠금을 푼다. 앞 실행이 쓰다 멈춘 journal을 버린 뒤 다시 멈췄으면 journal도 없다.
  const ctx = setup({ prepare: false }), file = order(ctx), wrong = path.join(base, id() + '.json'), journal = path.join(control(ctx.root), 'journal.json');
  const [batch] = registry(ctx).batches, { workspaceId, path: at } = batch.spaces.find(space => space.role === 'worker');
  put(wrong, JSON.stringify({ version: 1, operationId: json(file).operationId, rootId: registry(ctx).rootId,
    items: [{ batchId: batch.batchId, workspaceId, path: at, snapshotHash: '0'.repeat(64), approval }] }));
  if (!has) fs.unlinkSync(journal);
  const kept = has && read(journal);
  assert.deepEqual(during(ctx, file, 'locked', crash, 'worker', 'provision'), { crashed: true });
  const out = during(ctx, wrong, 'none', '');
  assert.notEqual(out.result.status, 'removed', JSON.stringify(out));
  assert.deepEqual([out.git, fs.existsSync(journal) && read(journal)], [[], kept], JSON.stringify(out));
  cli(['provision', ctx.root, file], 'prepared');
});

test('a cleanup that was interrupted while another one with the same id was being judged keeps its lock and record', () => {
  const ctx = promoted(), file = ask(ctx, ['worker', 'integration']), wrong = path.join(base, id() + '.json'), value = json(file);
  put(wrong, JSON.stringify({ ...value, items: value.items.map(item => ({ ...item, approval: { ...approval, checkedAt: '2026-12-18T11:00:01+09:00' } })) }));
  const first = 'const { remove } = await import(' + JSON.stringify(pathToFileURL(helper).href) + '); remove(' + JSON.stringify(['remove', ctx.root, file]) +
    ", { onStep: name => { if (name === 'marked') process.exit(86); } });";
  const out = during(ctx, wrong, 'matched', "cp.spawnSync(process.execPath, ['--input-type=module', '-e', " + JSON.stringify(first) + ']);');
  assert.deepEqual([out.result.reason, out.git, stateOf(ctx, 'worker')], ['request-mismatch', [], 'removing'], JSON.stringify(out));
  assert.ok(fs.existsSync(path.join(control(ctx.root), 'writer.lock')));
  remove(ctx, file, 'removed');
  assert.equal(historyOf(ctx).length, 1);
});

for (const [step, name] of [['begun', 'was interrupted after its first record'], ['marked', 'was interrupted before a removal'], ['none', 'finished']]) {
  test('two runs of one cleanup keep one record: the other run ' + name + ' meanwhile', () => {
    const ctx = promoted(), file = ask(ctx, ['worker', 'integration']);
    const other = 'const { remove } = await import(' + JSON.stringify(pathToFileURL(helper).href) + '); remove(' + JSON.stringify(['remove', ctx.root, file]) +
      ', { onStep: name => { if (name === ' + JSON.stringify(step) + ') process.exit(86); } });';
    const out = during(ctx, file, 'matched', "cp.spawnSync(process.execPath, ['--input-type=module', '-e', " + JSON.stringify(other) + ']);');
    assert.equal(out.result.status, 'removed', JSON.stringify(out));
    // 다른 실행이 이미 제거한 공간에는 제거 명령을 다시 실행하지 않는다.
    assert.equal(out.git.length, step === 'none' ? 0 : 2, JSON.stringify(out.git));
    assert.deepEqual([stateOf(ctx, 'worker'), stateOf(ctx, 'integration')], ['removed', 'removed']);
    const records = historyOf(ctx);
    assert.deepEqual([records.length, records.filter(text => text.includes('- Status:')).length], [1, 1], records.join('\n'));
    assert.deepEqual(fs.readdirSync(control(ctx.root)).filter(name => /^(?:writer|takeover)|pending$/.test(name)), []);
    assert.deepEqual(remove(ctx, file, 'removed').record, out.result.record);
  });
}

test('an integration space that is needed again is made again from its branch', () => {
  const ctx = promoted(), old = branchOid(ctx, 'prj/integration/' + ctx.batchId);
  remove(ctx, ask(ctx, ['integration']), 'removed');
  assert.ok(gone(ctx, ctx.integration) && alive(ctx, ctx.worker));
  put(path.join(ctx.worker, 'code.txt'), 'more\n');
  git(ctx.worker, 'add', '--', 'code.txt');
  git(ctx.worker, 'commit', '-q', '-m', 'fix: work', '-m', 'Plan: ' + planId + '\nPhase: ' + phaseId + '\nTask: ' + taskId);
  const head = git(ctx.worker, 'rev-parse', 'HEAD');
  put(path.join(taskDir(ctx.worker), 'task.md'), taskText(head));
  cli(['result', ctx.worker, ...Object.values(key)], 'recorded');
  cli(['collect', ctx.root, ...Object.values(key)], 'collected');
  integrate(ctx);
  assert.equal(git(ctx.root, 'merge-base', old, head), old);
  assert.equal(branchOid(ctx, 'prj/integration/' + ctx.batchId), head);
  assert.ok(alive(ctx, ctx.integration));
  assert.equal(stateOf(ctx, 'integration'), 'prepared');
});

test('a no-code task still counts as finished after its workspace is gone', () => {
  const ctx = restored('no-code', () => finished({ code: false }));
  const before = cli(['progress', ctx.root, planId], 'listed'), { branch } = rowOf(ctx, 'worker');
  remove(ctx, ask(ctx, ['worker'], item => ({ ...item, approval: null })), 'removed');
  const after = cli(['progress', ctx.root, planId], 'listed');
  assert.deepEqual([after.plan, tasksOf(after)], [before.plan, tasksOf(before)]);
  // 남겨 둔 브랜치를 사용자가 나중에 지워도 끝난 작업이다.
  git(ctx.root, 'branch', '-q', '-D', branch);
  assert.deepEqual(cli(['progress', ctx.root, planId], 'listed').plan, before.plan);
});

test('the managed root and a workspace with a waiting task cannot be selected', () => {
  const ctx = restored('follow', () => finished({ second: 'follow' }));
  const out = remove(ctx, ask(ctx, ['worker', 'integration']), 'held');
  assert.ok(out.items.every(item => item.state === 'held'));
  assert.ok(out.items[0].reasons.includes('task-open'));
  const root = restored('root', () => setup({ second: 'root' }));
  assert.ok(remove(root, ask(root, ['root']), 'held').items[0].reasons.includes('root'));
  assert.ok(fs.existsSync(root.root));
});
