import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
const base = ownedTemp(path.join(temp, 'grill-wt-preview-'));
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
  assert.equal(exit, ({ error: 2, blocked: 1, changed: 1 })[expect] ?? 0);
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

function setup({ code = true, prepare = true, second, policy = 'auto' } = {}) {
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
        disposable: true, autoRemove: true, cleanupApproval: { checkedAt: '2026-12-18T10:00:00+09:00', evidence: '시험용 일회용 공간 정리에 별도 동의' } },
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

// 검사끼리 겹치지 않는다. 정상 자료를 한 번 만들고 각 변경은 해당 검사에서만 유지한다.
let done;
function prepared() {
  if (!done) {
    const ctx = setup();
    complete(ctx);
    integrate(ctx);
    promote(ctx);
    done = ctx;
  }
  return done;
}
const query = ctx => cli(['preview', ctx.root, ctx.batchId], 'listed');
const byRole = (result, role) => result.rows.find(row => row.role === role);

test('promoted work and integration have separate numbered rows', () => {
  const ctx = prepared(), result = query(ctx);
  assert.deepEqual(result.rows.map(row => [row.number, row.role, row.eligible, row.preapproved, row.reasons]),
    [[1, 'worker', true, true, []], [2, 'integration', true, false, []]]);
  assert.deepEqual(result.rows.map(row => row.path), [ctx.worker, ctx.integration]);
  assert.equal(result.rows[0].workspaceId, ctx.spaceId);
  assert.ok(!result.rows.some(row => row.path === ctx.root));
  assert.deepEqual(cli(['preview', ctx.root], 'listed'), result);
  for (const row of result.rows) {
    assert.equal(row.head, git(row.path, 'rev-parse', 'HEAD'));
    assert.equal(row.branch, git(row.path, 'branch', '--show-current'));
    assert.match(row.snapshotHash, /^[a-f0-9]{64}$/);
  }
});

// 한 번에 한 경계만 바꾼다. 이 파일의 검사는 같은 격리 자료에 대해 순서대로 실행한다.
function changing(file, value, check) {
  const saved = fs.existsSync(file) ? fs.readFileSync(file) : null;
  if (value === null) fs.unlinkSync(file);
  else put(file, value);
  try { check(); }
  finally { if (saved) put(file, saved); else fs.unlinkSync(file); }
}
function held(ctx, reason, role = 'worker') {
  const out = query(ctx), row = byRole(out, role);
  assert.equal(row.eligible, false, JSON.stringify(row));
  assert.ok(row.reasons.includes(reason), JSON.stringify(row));
  assert.equal(out.totals.estimateBytes, out.rows.reduce((n, item) => n + (item.eligible ? item.estimateBytes : 0), 0));
  return out;
}

test('single, wrong root and invalid scope do not offer cleanup', () => {
  const local = fs.mkdtempSync(path.join(base, 'single-'));
  assert.deepEqual(cli(['preview', local], 'not-managed').rows, []);
  const ctx = prepared();
  assert.deepEqual(cli(['preview', ctx.worker], 'blocked').reasons, ['not-root']);
  assert.deepEqual(cli(['preview', ctx.root, id()], 'blocked').reasons, ['batch-not-found']);
  assert.deepEqual(cli(['preview', ctx.root, '../x'], 'error').reasons, ['usage']);
});

test('reserved work and an unknown Git checkout stay outside the eligible total', () => {
  const ctx = setup({ prepare: false });
  git(ctx.root, 'worktree', 'add', '-q', '--detach', path.join(base, 'outside-checkout'), 'main');
  const out = held(ctx, 'not-prepared');
  assert.equal(out.unregisteredCount, 1);
  assert.equal(out.totals.eligible, 0);
  assert.ok(!JSON.stringify(out).includes('outside-checkout'));
});

test('unfinished work, integration before promotion and live verification are held', () => {
  const ctx = setup();
  held(ctx, 'task-open');
  complete(ctx);
  held(ctx, 'integration-missing');
  integrate(ctx);
  const out = held(ctx, 'not-promoted');
  assert.equal(out.totals.eligible, 0);
  ctx.send('promote', { action: 'start', attempt: id(), batchId: ctx.batchId, replaces: null }, 'candidate');
  held(ctx, 'attempt-active', 'integration');
});

test('the managed root is never a removal candidate', () => {
  const ctx = setup({ second: 'root' }), rootRow = byRole(held(ctx, 'root', 'root'), 'root');
  assert.equal(rootRow.path, ctx.root);
  assert.equal(rootRow.estimateBytes, null);
});

test('a reserved successor keeps both spaces even after the first task was promoted', () => {
  const ctx = setup({ second: 'follow' });
  assert.ok(fs.existsSync(path.join(taskDir(ctx.worker), '..', 'T02-next', 'task.md')));
  complete(ctx);
  integrate(ctx);
  promote(ctx);
  const result = held(ctx, 'task-open');
  assert.ok(byRole(result, 'integration').reasons.includes('work-remaining'));
  assert.equal(result.totals.eligible, 0);
});

test('even a no-code task needs a received report and matching evidence', () => {
  const ctx = setup({ code: false });
  complete(ctx);
  const out = query(ctx);
  assert.equal(byRole(out, 'worker').eligible, true, JSON.stringify(out));
  assert.equal(byRole(out, 'integration').eligible, false);
  const file = path.join(taskDir(ctx.worker), 'task.md');
  const invalid = read(file).replace('검증: AC1 · 결과: pass', '검증: AC1 · 결과: fail');
  assert.notEqual(invalid, read(file));
  changing(file, invalid, () => held(ctx, 'record-check'));
  assert.equal(byRole(query(ctx), 'worker').eligible, true);
  changing(path.join(taskDir(ctx.root), 'evidence/proof.txt'), null, () => held(ctx, 'evidence-missing'));
});

test('a no-commit decision differs from a completion without changes', () => {
  const ctx = setup({ code: false, policy: 'none' });
  complete(ctx);
  held(ctx, 'no-commit');
});

test('a modified or missing root copy is not proof of transfer', () => {
  const ctx = prepared(), dir = taskDir(ctx.root), receipts = path.join(control(ctx.root), 'receipts');
  const file = path.join(receipts, fs.readdirSync(receipts)[0]);
  changing(file, null, () => held(ctx, 'receipt-missing'));
  changing(file, JSON.stringify({ ...json(file), files: [] }), () => held(ctx, 'evidence-missing'));
  // 루트의 task.md와 수신 지문은 일치하지만 검증 결과가 잘못된 경우다.
  const task = path.join(dir, 'task.md');
  const invalid = read(task).replace('검증: AC1 · 결과: pass', '검증: AC1 · 결과: fail');
  const receipt = json(file);
  assert.notEqual(invalid, read(task));
  receipt.files.find(item => item.path === 'task.md').sha256 = hash(invalid);
  changing(task, invalid, () => changing(file, JSON.stringify(receipt), () => held(ctx, 'evidence-missing')));
  changing(path.join(dir, 'test.md'), '다른 보고\n', () => held(ctx, 'evidence-missing'));
  changing(path.join(dir, 'evidence/proof.txt'), null, () => held(ctx, 'evidence-missing'));
  const history = path.join(ctx.root, '.memory/history');
  const moved = path.join(history, fs.readdirSync(history)[0]);
  changing(moved, read(moved).replace('결과 확인', '다른 결과'), () => held(ctx, 'history-mismatch'));
});

test('verification evidence and actual base history are both required', () => {
  const ctx = prepared();
  for (const folder of ['integrations', 'promotions']) {
    const dir = path.join(control(ctx.root), folder, 'evidence');
    changing(path.join(dir, fs.readdirSync(dir)[0]), '다른 검증\n', () => held(ctx, 'verification-missing', 'integration'));
  }
  const oid = git(ctx.root, 'rev-parse', 'main');
  git(ctx.root, 'update-ref', 'refs/heads/main', ctx.baseOid, oid);
  try { assert.equal(held(ctx, 'not-promoted').totals.eligible, 0); }
  finally { git(ctx.root, 'update-ref', 'refs/heads/main', oid, ctx.baseOid); }
});

test('a takeover record left by an interrupted release holds the preview only until the same request runs again', () => {
  const ctx = prepared();
  const before = cli(['preview', ctx.root], 'listed');
  for (const [project, name, status] of [[ctx.root, 'collect', 'duplicate'], [ctx.worker, 'result', 'exists']]) {
    const args = [name, project, ...Object.values(key)];
    const operationId = hash(JSON.stringify([name, ctx.spaceId, ...Object.values(key)])).slice(0, 32);
    const leave = extra => {
      const record = { version: 1, operationId, ownerNonce: id(), previousNonce: id(), createdAt: '2026-01-03T12:00:00+09:00',
        pid: 2 ** 31 - 4, host: os.hostname(), ...extra };
      const file = path.join(control(project), 'takeover-' + record.previousNonce + '.json');
      put(file, JSON.stringify(record));
      return file;
    };
    const holds = () => project === ctx.root ? assert.deepEqual(cli(['preview', ctx.root], 'blocked').reasons, ['writer-lock']) : held(ctx, 'writer-lock');
    const ended = leave(), foreign = leave({ operationId: id() });
    holds();
    cli(args, status);
    assert.deepEqual([fs.existsSync(ended), fs.existsSync(foreign)], [false, true], name);
    holds();
    fs.unlinkSync(foreign);
  }
  assert.deepEqual(cli(['preview', ctx.root], 'listed').rows.map(row => [row.workspaceId, row.eligible]), before.rows.map(row => [row.workspaceId, row.eligible]));
});

test('approved promotion and passing integration cannot be inferred from identical branch tips', () => {
  const ctx = prepared();
  const dir = path.join(control(ctx.root), 'promotions');
  const proof = path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.json')));
  const value = json(proof);
  changing(proof, null, () => held(ctx, 'promotion-missing'));
  value.approval.fingerprint = '0'.repeat(64);
  changing(proof, JSON.stringify(value), () => held(ctx, 'promotion-mismatch'));
  const integrations = path.join(control(ctx.root), 'integrations');
  const record = path.join(integrations, fs.readdirSync(integrations).find(name => name.endsWith('.json')));
  const state = json(record);
  state.attempt.verdict = 'failed';
  changing(record, JSON.stringify(state), () => held(ctx, 'integration-mismatch'));
});

test('sessions, unfinished writes and intent keep a finished worker', () => {
  const ctx = prepared(), dir = control(ctx.worker);
  const session = { version: 1, workspaceId: ctx.spaceId, sessionId: id(), task: key, startedAt: '2026-01-03T12:00:00+09:00', startOperation: id() };
  for (const data of [JSON.stringify(session), '{']) changing(path.join(dir, 'session.json'), data, () => held(ctx, 'session-active'));
  changing(path.join(dir, 'writer.lock'), '?', () => held(ctx, 'writer-lock'));
  const journal = path.join(dir, 'journal.json');
  changing(journal, JSON.stringify({ version: 1, operationId: id(), workspaceId: ctx.spaceId, kind: 'task',
    step: 'prepared', targets: [], history: null }), () => held(ctx, 'journal-conflict'));
  for (const project of [ctx.worker, ctx.root]) {
    const work = path.join(taskDir(project), 'work');
    changing(path.join(work, 'commit-intent.json'), '{}', () => held(ctx, 'intent-open'));
    fs.rmdirSync(work);
  }
  // 통합 공간에는 buildResult로 다시 검사할 담당 Task가 없다.
  const other = path.join(ctx.integration, '.memory', 'work');
  changing(path.join(other, 'commit-intent.json'), '{}', () => held(ctx, 'intent-open', 'integration'));
  fs.rmdirSync(other);
  changing(path.join(control(ctx.root), 'writer.lock'), '?', () => assert.deepEqual(cli(['preview', ctx.root], 'blocked').reasons, ['writer-lock']));
});

test('ignored and local files are protected without revealing names or contents', () => {
  const ctx = prepared(), secret = 'private-' + id();
  for (const [file, reason] of [['.env', 'ignored-files'], ['loose.txt', 'untracked-files'], ['.memory/my-note.md', 'memory-unpreserved'],
    ['.memory/current.md', 'current-unpreserved'], ['.memory/' + relative + '/evidence/unused.txt', 'memory-unpreserved']]) {
    changing(path.join(ctx.worker, file), secret, () => {
      if (reason !== 'untracked-files') assert.equal(git(ctx.worker, 'status', '--porcelain'), '');
      const text = JSON.stringify(held(ctx, reason));
      for (const hidden of [file, secret]) assert(!text.includes(hidden), 'unexpected disclosure');
    });
  }
  changing(path.join(ctx.integration, '.env'), secret, () => {
    const out = held(ctx, 'ignored-files', 'integration');
    assert.equal(out.totals.estimateBytes, byRole(out, 'worker').estimateBytes);
  });
});

test('staged-only, unstaged and hidden tracked changes are held separately', () => {
  const ctx = prepared(), file = path.join(ctx.worker, 'known.txt');
  const before = read(file);
  changing(file, 'changed', () => held(ctx, 'tracked-changed'));
  put(file, 'staged');
  git(ctx.worker, 'add', '--', 'known.txt');
  put(file, before);
  try { held(ctx, 'index-changed'); }
  finally { git(ctx.worker, 'restore', '--staged', '--', 'known.txt'); }
  git(ctx.worker, 'update-index', '--assume-unchanged', 'known.txt');
  try {
    changing(file, '7654321', () => {
      assert.equal(git(ctx.worker, 'status', '--porcelain'), '');
      held(ctx, 'index-unsafe');
    });
  } finally { git(ctx.worker, 'update-index', '--no-assume-unchanged', 'known.txt'); }
});

test('a later commit on the worker and a Git lock prevent eligibility', () => {
  const ctx = prepared(), head = git(ctx.worker, 'rev-parse', 'HEAD'), ref = git(ctx.worker, 'symbolic-ref', 'HEAD');
  git(ctx.root, 'worktree', 'lock', ctx.worker);
  try { held(ctx, 'git-busy'); }
  finally { git(ctx.root, 'worktree', 'unlock', ctx.worker); }
  git(ctx.worker, 'commit', '-q', '--allow-empty', '-m', 'later');
  try { held(ctx, 'extra-commit'); }
  finally { git(ctx.worker, 'update-ref', ref, head, git(ctx.worker, 'rev-parse', 'HEAD')); }
});

/** 작업 트리 Git 연결 파일도 전용 파일이다. 공통 저장소는 두 경로 밖에 있다. */
function exclusiveBytes(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).reduce((sum, item) => {
    if (!item.isFile()) return sum;
    const stat = fs.lstatSync(path.join(item.parentPath, item.name));
    return sum + (stat.nlink === 1 ? stat.size : 0);
  }, 0);
}

test('logical bytes exclude Git objects and shared file identities', () => {
  const ctx = prepared(), before = query(ctx);
  const bytes = [ctx.worker, ctx.integration].map(exclusiveBytes);
  assert.deepEqual(before.rows.map(row => row.estimateBytes), bytes);
  assert.deepEqual(before.totals, { eligible: 2, held: 0, unmeasured: 0, estimateBytes: bytes[0] + bytes[1] });
  const shared = path.join(base, 'shared');
  fs.linkSync(path.join(ctx.worker, 'known.txt'), shared);
  try {
    const after = query(ctx);
    assert.equal(after.totals.eligible, 2);
    assert.equal(after.totals.estimateBytes, before.totals.estimateBytes - 7);
    assert.notEqual(after.rows[0].snapshotHash, before.rows[0].snapshotHash);
  } finally { fs.unlinkSync(shared); }
});

test('directory links and a nested repository cannot enter the estimate', t => {
  const ctx = prepared(), folder = path.join(ctx.worker, 'cache'), outside = path.join(base, 'outside');
  put(path.join(folder, '.git', 'HEAD'), 'private\n');
  try { held(ctx, 'nested-repository'); }
  finally { fs.rmSync(folder, { recursive: true }); }
  put(path.join(outside, 'must-not-be-read'), 'external');
  try { fs.symlinkSync(outside, folder, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (e) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) return t.skip('link unavailable: ' + e.code);
    throw e;
  }
  try {
    const out = held(ctx, 'link-or-mount');
    assert.equal(byRole(out, 'worker').estimateBytes, null);
    assert.equal(out.totals.unmeasured, 1);
    assert(!JSON.stringify(out).includes('must-not-be-read'));
  } finally { fs.unlinkSync(folder); }
});

test('unavailable and replaced worker paths cannot be mistaken for a registered workspace', () => {
  const ctx = prepared(), moved = ctx.worker + '-away';
  fs.renameSync(ctx.worker, moved);
  try {
    const missing = held(ctx, 'path-changed');
    assert.equal(byRole(missing, 'worker').estimateBytes, null);
    fs.mkdirSync(ctx.worker);
    try { held(ctx, 'path-changed'); }
    finally { fs.rmdirSync(ctx.worker); }
  } finally { fs.renameSync(moved, ctx.worker); }
});

test('a foreign admin pointer, another branch or another identity cannot stand in for the worker', () => {
  const ctx = prepared();
  const foreign = path.join(base, 'another-repository');
  git(base, 'init', '-q', foreign);
  // Windows에서 Git이 숨김으로 둔 .git은 새로 만들지 않고 기존 파일을 열어 내용만 바꾼다.
  const marker = path.join(ctx.worker, '.git'), original = fs.readFileSync(marker);
  const rewrite = bytes => {
    const fd = fs.openSync(marker, 'r+');
    try { fs.ftruncateSync(fd, 0); fs.writeFileSync(fd, bytes); }
    finally { fs.closeSync(fd); }
  };
  try {
    rewrite('gitdir: ' + path.join(foreign, '.git').replaceAll('\\', '/') + '\n');
    const out = held(ctx, 'git-identity');
    assert.ok(!JSON.stringify(out).includes('another-repository'));
  } finally { rewrite(original); }
  assert.deepEqual(fs.readFileSync(marker), original);
  const identity = path.join(control(ctx.worker), 'identity.json');
  changing(identity, JSON.stringify({ ...json(identity), rootId: id() }), () => {
    held(ctx, 'identity-mismatch');
    const out = observedPreview(ctx.root);
    assert.equal(out.git.some(([cwd, verb]) => cwd === ctx.worker && verb === 'ls-files'), false);
  });
  const branch = git(ctx.worker, 'branch', '--show-current');
  git(ctx.worker, 'switch', '-q', '-c', 'unrelated');
  try { held(ctx, 'branch-changed'); }
  finally { git(ctx.worker, 'switch', '-q', branch); }
});

test('a completed position is reproducible but a personal addition is not', () => {
  const ctx = prepared(), file = path.join(ctx.worker, '.memory/current.md');
  const filled = [
    '# Current Context', '', '## Active Plan', '', '[' + planId + '](./plans/' + planId + '.md)', '',
    '## Active Phase', '', '[' + phaseId + '](./phases/' + planId + '/' + phaseId + '/phase.md)', '',
    '## Active Task', '', '없음', '', '## Active Stage', '', '- 없음', '', '## Status', '',
    '- Task Status: 없음', '- Blocker: 없음', '- Commit Policy: auto', '', '## Last Completed Task', '',
    '- Plan: ' + planId, '- Task: [' + taskId + '](./' + relative + '/task.md)', '- Commit: ' + git(ctx.worker, 'rev-parse', 'HEAD'),
    '- Evidence: [완료](./' + relative + '/task.md#completion-check)', '', '## Next Step', '', '없음', '',
  ].join('\n');
  changing(file, filled, () => assert.equal(query(ctx).totals.eligible, 2));
  changing(file, filled + '개인 메모\n', () => held(ctx, 'current-unpreserved'));
});

test('local history, a changed outbox and uncollected evidence cannot be discarded', () => {
  const ctx = prepared(), outbox = path.join(control(ctx.worker), 'outbox');
  const file = path.join(outbox, fs.readdirSync(outbox)[0]);
  changing(file, JSON.stringify(json(file)), () => held(ctx, 'result-pending'));
  const day = path.join(ctx.worker, '.memory/history/2026-01-03.md');
  changing(day, read(day).replace('# 2026-01-03', '# 2026-01-03\n\n개인 메모'), () => held(ctx, 'history-unpreserved'));
  changing(path.join(taskDir(ctx.worker), 'evidence/proof.txt'), '수집 뒤 변경\n', () => held(ctx, 'result-pending'));
});

test('a split index is held without refreshing its shared file', () => {
  const ctx = prepared(), dir = git(ctx.worker, 'rev-parse', '--absolute-git-dir');
  git(ctx.worker, 'update-index', '--split-index');
  try {
    const files = fs.readdirSync(dir).filter(name => name.startsWith('sharedindex.')).map(name => path.join(dir, name));
    assert.ok(files.length);
    const times = () => files.map(file => fs.statSync(file, { bigint: true }).mtimeNs);
    const before = times();
    held(ctx, 'split-index');
    assert.deepEqual(times(), before);
  } finally {
    git(ctx.worker, 'update-index', '--no-split-index');
    // Git은 공유 파일을 남긴다. 이 시험에서 만든 격리 저장소는 다음 시험에서 다시 쓰지 않는다.
    done = undefined;
  }
});

test('an unreadable Windows attribute map or a mounted subtree prevents measurement', t => {
  if (!['win32', 'linux'].includes(process.platform)) return t.skip('Windows attributes or Linux mountinfo required');
  const ctx = prepared();
  const script = [
    "import fs from 'node:fs';",
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const { readFileSync } = fs, { spawnSync } = cp, worker = process.argv[3];",
    "fs.readFileSync = (p, ...args) => p !== '/proc/self/mountinfo' ? readFileSync(p, ...args) :",
    "  '1 1 0:1 / / rw - mock mock rw\\n2 1 0:1 / ' + worker.replaceAll(' ', '\\\\040') + '/cache rw - mock mock rw\\n';",
    "cp.spawnSync = (file, args, options) => args.includes('-EncodedCommand') && JSON.parse(options.input).tree === worker",
    "  ? { status: 1 } : spawnSync(file, args, options);",
    "syncBuiltinESMExports();",
    "const { preview } = await import(process.argv[1]);",
    "console.log(JSON.stringify(preview(['preview', process.argv[2]]).result));",
  ].join('\n');
  const out = JSON.parse(run(base, process.execPath, ['--input-type=module', '-e', script, pathToFileURL(helper).href, ctx.root, ctx.worker]));
  const row = byRole(out, 'worker');
  assert.deepEqual([row.eligible, row.estimateBytes, row.reasons], [false, null, ['boundary-unknown']]);
});

test('the approved assignment, registration generation and local seed matter', () => {
  const ctx = prepared(), registry = path.join(control(ctx.root), 'registry.json');
  const before = query(ctx), changed = json(registry);
  changed.generation++;
  changing(registry, JSON.stringify(changed), () => {
    const newer = query(ctx);
    assert.equal(newer.generation, changed.generation);
    assert.notEqual(newer.rows[0].snapshotHash, before.rows[0].snapshotHash);
  });
  changed.batches[0].spaces[0].autoRemove = false;
  changing(registry, JSON.stringify(changed), () => {
    const row = byRole(held(ctx, 'assignment-changed'), 'worker');
    assert.equal(row.preapproved, false);
  });
  const plan = path.join(ctx.worker, '.memory/plans', planId + '.md');
  changing(plan, read(plan) + '\n내 메모\n', () => held(ctx, 'seed-mismatch'));
});

function snapshot(dir) {
  const entries = fs.readdirSync(dir, { recursive: true, withFileTypes: true });
  return entries.map(item => {
    const p = path.join(item.parentPath, item.name), stat = fs.lstatSync(p, { bigint: true });
    return [p, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.isFile() ? hash(fs.readFileSync(p)) : null];
  }).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
}

test('preview writes nothing, including Git admin, history and locks', () => {
  const ctx = prepared(), before = snapshot(base);
  const script = [
    "import fs from 'node:fs';",
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const writes = [], verbs = [], { spawnSync } = cp, open = fs.openSync;",
    "for (const name of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'renameSync', 'writeSync', 'rmdirSync', 'linkSync',",
    "    'copyFileSync', 'symlinkSync', 'utimesSync', 'chmodSync', 'truncateSync', 'mkdtempSync']) {",
    "  fs[name] = () => { writes.push(name); throw Error(name); };",
    "}",
    "fs.openSync = (file, flags, ...rest) => {",
    "  if (typeof flags === 'string' ? flags !== 'r' : flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)) {",
    "    writes.push('openSync'); throw Error('write');",
    "  }",
    "  return open(file, flags, ...rest);",
    "};",
    "cp.spawnSync = (file, args, options) => {",
    "  if (args.includes('-C')) verbs.push(args.slice(args.indexOf('-C') + 2));",
    "  return spawnSync(file, args, options);",
    "};",
    "syncBuiltinESMExports();",
    "const { preview } = await import(process.argv[1]);",
    "const { result } = preview(['preview', process.argv[2]]);",
    "console.log(JSON.stringify({ writes, verbs, result }));",
  ].join('\n');
  const probe = JSON.parse(run(base, process.execPath, ['--input-type=module', '-e', script, pathToFileURL(helper).href, ctx.root]));
  assert.deepEqual(probe.writes, []);
  assert.equal(probe.result.totals.eligible, 2);
  assert.deepEqual(snapshot(base), before);
  assert.ok(probe.verbs.length > 0);
  for (const [verb, ...args] of probe.verbs) {
    assert.ok(['--exec-path', 'rev-parse', 'rev-list', 'show', 'symbolic-ref', 'merge-base', 'check-ignore', 'ls-files', 'ls-tree', 'config',
      'worktree', 'for-each-ref'].includes(verb), verb);
    if (verb === 'show') {
      assert.deepEqual(args.slice(0, 6), ['-s', '--no-show-signature', '--no-notes', '--no-color', '--format=%P', '--end-of-options']);
      assert.match(args[6], /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
      assert.deepEqual(args.slice(7), ['--']);
    }
    if (verb === 'worktree') assert.equal(args[0], 'list');
    if (verb === 'config') assert.ok(args.includes('--get-all'));
  }
});

test('queries share the console of the helper, and without one every program stays hidden with the same answer', () => {
  const ctx = prepared(), windows = process.platform === 'win32', recorder = path.join(base, 'console.cjs');
  // 부른 프로그램마다 창 숨김 여부를 적는다. own은 도우미의 숨은 콘솔을 코드 페이지 437로 두고 끝날 때 다시 읽는다. Windows에서 콘솔이 없거나(none)
  // 확인을 거절한(refused) 경우에는 도우미가 잘못 골라도 창이 뜨지 않게 늘 숨겨 실행한다.
  put(recorder, [
    "const cp = require('node:child_process'), fs = require('node:fs'), { spawnSync } = cp, { openSync } = fs, calls = [], opens = [];",
    "const { CONSOLE_CASE, CONSOLE_RECORD } = process.env, windows = process.platform === 'win32', own = windows && CONSOLE_CASE === 'own';",
    "const chcp = own && require('node:path').join(process.env.SystemRoot, 'System32', 'chcp.com');",
    "const codePage = (...args) => own ? /\\d+/.exec(spawnSync(chcp, args, { encoding: 'latin1' }).stdout)[0] : null;",
    "codePage('437');",
    "cp.spawnSync = (file, args, options) => {",
    "  calls.push([args.includes('-C') ? 'git' : file, options.windowsHide]);",
    "  return spawnSync(file, args, windows && !own ? { ...options, windowsHide: true } : options);",
    "};",
    "fs.openSync = (file, flags, ...rest) => {",
    "  if (/CONOUT\\$$/.test(file)) opens.push(flags);",
    "  if (/CONOUT\\$$/.test(file) && CONSOLE_CASE === 'refused') throw Object.assign(new Error('refused'), { code: 'EACCES' });",
    "  return openSync(file, flags, ...rest);",
    "};",
    "process.on('exit', () => fs.writeFileSync(CONSOLE_RECORD, JSON.stringify({ calls, opens, codePage: codePage() })));",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const answers = ['own', 'none', 'refused'].map(name => [['inspect', ctx.root], ['preview', ctx.root], ['preview', ctx.root, 'f'.repeat(32)]].map(args => {
    const record = path.join(base, id() + '.json'), label = name + ' ' + args[0];
    const out = spawnSync(process.execPath, ['--require', recorder, helper, ...args], { cwd: base, encoding: 'utf8', windowsHide: true, detached: name === 'none',
      env: { ...env, CONSOLE_CASE: name, CONSOLE_RECORD: record }, timeout: 600000 });
    assert(fs.existsSync(record), label + ': ' + out.stderr);
    const { calls, opens, codePage } = json(record);
    assert(calls.some(([program]) => program === 'git'), label);
    for (const [program, hidden] of calls) {
      // macOS의 mount는 창 숨김 값 없이 부른다.
      assert.equal(hidden, program === '/sbin/mount' ? null : !(windows && name === 'own' && program === 'git'), label + ' ' + program);
    }
    assert.equal(calls.some(([program]) => /powershell/i.test(program)), windows && args[0] === 'preview', label);
    assert.deepEqual([opens, codePage], [windows ? ['r'] : [], windows && name === 'own' ? '437' : null], label);
    return [out.status, out.stdout, out.stderr];
  }));
  assert.deepEqual(answers[0].map(([status]) => status), [0, 0, 1]);
  assert.deepEqual(answers.slice(1), [answers[0], answers[0]]);
});

test('a change between reading and returning discards the entire list', () => {
  const ctx = prepared(), extra = path.join(ctx.worker, '.env');
  const script = [
    "import fs from 'node:fs';",
    "const { preview } = await import(process.argv[1]);",
    "const out = preview(['preview', process.argv[2]], { onStep() { fs.writeFileSync(process.argv[3], 'local'); } });",
    "console.log(JSON.stringify(out));",
  ].join('\n');
  try {
    const out = JSON.parse(run(base, process.execPath, ['--input-type=module', '-e', script, pathToFileURL(helper).href, ctx.root, extra]));
    assert.deepEqual([out.exit, out.result.status, out.result.rows, out.result.totals], [1, 'changed', [], null]);
    assert.equal(read(extra), 'local');
  } finally { if (fs.existsSync(extra)) fs.unlinkSync(extra); }
});

test('a lost session file is not a session end', () => {
  const ctx = prepared(), session = id();
  const send = kind => {
    const request = path.join(base, id() + '.json');
    put(request, JSON.stringify({ version: 1, operationId: id(), workspaceId: ctx.spaceId, generation: null, kind,
      session, replaces: null, task: kind === 'session-start' ? key : null, files: [], folders: [], history: null }));
    cli(['write', ctx.worker, request], 'applied');
  };
  send('session-start');
  try {
    const dir = control(ctx.worker);
    assert.equal(json(path.join(dir, 'journal.json')).kind, 'session-start');
    changing(path.join(dir, 'session.json'), null, () => held(ctx, 'session-unknown'));
    // 활성 세션이 있어도 그 Task와 무관한 파일은 정리할 수 있다. 이 요청이 마지막 journal을 바꾼다.
    const temporary = 'loose.tmp', data = 'temporary', request = path.join(base, id() + '.json');
    put(path.join(ctx.worker, '.memory', temporary), data);
    put(request, JSON.stringify({ version: 1, operationId: id(), workspaceId: ctx.spaceId, generation: null, kind: 'cleanup',
      session: null, replaces: null, task: null, folders: [], history: null,
      files: [{ path: temporary, before: hash(data), after: null, source: null }] }));
    cli(['write', ctx.worker, request], 'applied');
    assert.equal(json(path.join(dir, 'journal.json')).kind, 'cleanup');
    assert.ok(!fs.existsSync(path.join(ctx.worker, '.memory', temporary)));
    changing(path.join(dir, 'session.json'), null, () => held(ctx, 'session-unknown'));
  } finally { send('session-end'); }
  assert.equal(query(ctx).totals.eligible, 2);
  const ledger = path.join(control(ctx.worker), 'applied.json');
  const stale = json(ledger);
  stale.operations.pop();
  changing(ledger, JSON.stringify(stale), () => held(ctx, 'session-unknown'));
});

test('switching the root branch after promotion does not void the original approval', () => {
  const ctx = prepared();
  git(ctx.root, 'switch', '-q', '-c', 'next-local');
  try { assert.equal(query(ctx).totals.eligible, 2); }
  finally { git(ctx.root, 'switch', '-q', 'main'); }
});

// 마운트나 링크 밖을 열고 나서 보류한 경우까지 구분한다. 계측은 조회를 실행하는 자식에만 둔다.
function observedPreview(project, { mount, sameFile, replace } = {}) {
  const script = [
    "import fs from 'node:fs';",
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    "const { mount, sameFile, replace } = JSON.parse(process.argv[3]);",
    "const { openSync, lstatSync, fstatSync, readFileSync } = fs, { spawnSync } = cp, git = [], opened = [];",
    "fs.openSync = (file, ...args) => { opened.push(file); return openSync(file, ...args); };",
    "function asMounted(stat, ...args) {",
    "  if (sameFile && stat && stat.ino === lstatSync(sameFile[0], ...args).ino) {",
    "    const other = lstatSync(sameFile[1], ...args);",
    "    stat.dev = other.dev; stat.ino = other.ino;",
    "  }",
    "  return stat;",
    "}",
    "fs.lstatSync = (file, ...args) => asMounted(lstatSync(file, ...args), ...args);",
    "fs.fstatSync = (fd, ...args) => asMounted(fstatSync(fd, ...args), ...args);",
    "fs.readFileSync = (p, ...args) => {",
    "  if (mount && p === '/proc/self/mountinfo') return '1 1 0:1 / / rw - mock mock rw\\n2 1 0:1 / ' +",
    "    mount.replaceAll(' ', '\\\\040') + ' rw - mock mock rw\\n';",
    "  return readFileSync(p, ...args);",
    "};",
    "cp.spawnSync = (file, args, options) => {",
    "  if (args.includes('-C')) git.push(args.slice(args.indexOf('-C') + 1));",
    "  const result = spawnSync(file, args, options);",
    "  if (mount && args.includes('-EncodedCommand') && result.status === 0) {",
    "    const data = JSON.parse(result.stdout);",
    "    if (Object.hasOwn(data.attributes, mount)) data.attributes[mount] |= 1024;",
    "    result.stdout = JSON.stringify(data);",
    "  }",
    "  return result;",
    "};",
    "syncBuiltinESMExports();",
    "const { preview } = await import(process.argv[1]);",
    "const out = preview(['preview', process.argv[2]], { onStep() {",
    "  if (replace) replace.remove ? fs.unlinkSync(replace.file) : fs.appendFileSync(replace.file, '\\n');",
    "} });",
    "console.log(JSON.stringify({ ...out, opened, git }));",
  ].join('\n');
  return JSON.parse(run(base, process.execPath, ['--input-type=module', '-e', script, pathToFileURL(helper).href, project,
    JSON.stringify({ mount, sameFile, replace })]));
}

test('matching evidence bytes still need independent file identities', () => {
  const ctx = prepared();
  const sameFile = [ctx.root, ctx.worker].map(dir => path.join(taskDir(dir), 'evidence/proof.txt'));
  const out = observedPreview(ctx.root, { sameFile });
  assert.ok(byRole(out.result, 'worker').reasons.includes('copy-not-independent'));
  assert.equal(out.result.totals.estimateBytes, 0);
});

test('a mount at the receiving evidence is rejected before loading it', t => {
  if (!['linux', 'win32'].includes(process.platform)) return t.skip('Linux mountinfo or Windows attributes required');
  const { root } = prepared(), mount = path.join(taskDir(root), 'evidence');
  const out = observedPreview(root, { mount });
  assert.equal(out.opened.some(file => file.startsWith(mount + path.sep)), false);
  assert.equal(out.result.status, 'blocked');
  assert.deepEqual([out.result.rows, out.result.totals], [[], null]);
});

test('a mount at the worker memory is rejected before opening the identity or Git link', t => {
  if (!['linux', 'win32'].includes(process.platform)) return t.skip('Linux mountinfo or Windows attributes required');
  const { root, worker } = prepared(), mount = path.join(worker, '.memory');
  const out = observedPreview(root, { mount }), row = byRole(out.result, 'worker');
  assert.deepEqual([row.eligible, row.estimateBytes, out.result.totals.estimateBytes], [false, null, 0]);
  assert.equal(out.opened.some(file => file.startsWith(worker + path.sep)), false);
  assert.equal(out.git.some(([cwd]) => cwd === worker), false);
});

test('a linked root Git marker is rejected before any Git command', t => {
  const { root } = prepared(), marker = path.join(root, '.git'), moved = path.join(base, 'external-admin');
  fs.renameSync(marker, moved);
  try {
    try { fs.symlinkSync(moved, marker, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (e) {
      if (['EPERM', 'EACCES', 'ENOTSUP'].includes(e.code)) return t.skip('link unavailable: ' + e.code);
      throw e;
    }
    const out = observedPreview(root);
    assert.deepEqual([out.result.status, out.git], ['blocked', []]);
  } finally {
    if (fs.lstatSync(marker, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(marker);
    fs.renameSync(moved, marker);
  }
});

test('wrong entry does not consult the split index of the actual root', () => {
  const { root, worker } = prepared(), dir = path.join(root, '.git');
  git(root, 'update-index', '--split-index');
  try {
    const files = fs.readdirSync(dir).filter(n => n.startsWith('sharedindex.')).map(n => path.join(dir, n));
    assert.ok(files.length);
    const times = () => files.map(file => fs.statSync(file, { bigint: true }).mtimeNs);
    const before = times(), out = observedPreview(worker);
    assert.equal(out.git.some(([cwd, verb]) => cwd === root && verb === 'ls-files'), false);
    assert.deepEqual(out.result.reasons, ['not-root']);
    assert.deepEqual(times(), before);
  } finally { git(root, 'update-index', '--no-split-index'); done = undefined; }
});

test('changing root references or the sharing policy during inspection voids the result', () => {
  const { root } = prepared(), memory = path.join(root, '.memory');
  const policy = path.join(memory, 'project.md'), decision = path.join(memory, 'decisions/one.md');
  put(policy, '# Project\n');
  put(decision, '# Decision\n');
  for (const file of [path.join(memory, 'plans', planId + '.md'), path.join(taskDir(root), '..', 'phase.md'), policy, decision]) {
    const saved = read(file);
    try {
      const out = observedPreview(root, { replace: { file, remove: file.includes('plans') } });
      assert.deepEqual([out.exit, out.result.status, out.result.rows, out.result.totals], [1, 'changed', [], null], file);
    } finally { put(file, saved); }
  }
});
