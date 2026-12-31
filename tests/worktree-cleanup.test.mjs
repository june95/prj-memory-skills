import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupFixture } from './helpers/worktree-lifecycle.mjs';

const {
  read, put, json, id, helper, key, planId, phaseId, taskId, taskDir, control, idle, base, run, git, cli,
  finished, promoted, evidence, approval, query, rowOf, registry, stateOf, alive, gone, branchOid, ask, remove,
  tasksOf, states, during, crash, snapshot, historyOf,
} = cleanupFixture();

test('only the selected workspace is removed and its evidence, branch and progress stay', () => {
  const ctx = promoted(), table = query(ctx), before = rowOf(ctx, 'worker', table), tip = branchOid(ctx, before.branch);
  const progress = () => cli(['progress', ctx.root, planId], 'listed');
  const counted = progress();
  const file = ask(ctx, ['worker'], undefined, table), out = remove(ctx, file, 'removed');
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
  remove(ctx, ask(ctx, ['integration'], undefined, left), 'removed');
  assert.ok(gone(ctx, ctx.integration));
  const listing = () => { const { rows, unregisteredCount } = query(ctx); return [rows, unregisteredCount]; };
  assert.deepEqual(listing(), [[], 0]);
  assert.deepEqual(progress().plan, counted.plan);
  // 비워 둔 경로에 사용자가 새로 만든 작업 트리는 등록한 공간이 아니다.
  git(ctx.root, 'worktree', 'add', '-q', '--detach', ctx.worker, 'main');
  assert.deepEqual(listing(), [[], 1]);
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
  const ctx = finished({ consent: null }), before = snapshot(ctx.root), space = snapshot(ctx.worker), table = query(ctx);
  const { disposable, autoRemove, cleanupApproval } = registry(ctx).batches[0].spaces.find(({ role }) => role === 'worker');
  assert.deepEqual([disposable, autoRemove, cleanupApproval], [true, false, null]);
  const out = remove(ctx, ask(ctx, ['worker'], item => ({ ...item, approval: null }), table), 'held');
  assert.deepEqual([states(out), out.record], [[['worker', 'held', ['approval-missing']]], null]);
  assert.deepEqual([snapshot(ctx.root), snapshot(ctx.worker)], [before, space]);
  assert.ok(alive(ctx, ctx.worker));
  assert.deepEqual(states(remove(ctx, ask(ctx, ['worker'], undefined, table), 'removed')), [['worker', 'removed', []]]);
  assert.ok(gone(ctx, ctx.worker) && alive(ctx, ctx.integration));
});

test('missing, borrowed, outdated or misdirected approval removes and writes nothing', () => {
  // 거절된 요청은 아무것도 바꾸지 않으므로(끝에서 대조한다) 표는 한 번만 읽는다.
  const ctx = promoted(), before = snapshot(ctx.root), table = query(ctx);
  const assigned = registry(ctx).batches[0].approval.evidence;
  for (const [reason, change, role = 'worker'] of [
    ['approval-missing', item => ({ ...item, approval: null }), 'integration'],
    ['approval-mismatch', item => ({ ...item, approval: { ...approval, evidence: assigned } })],
    ['approval-mismatch', item => ({ ...item, approval: { ...approval, checkedAt: '2026-12-18T09:00:00+09:00' } })],
    ['path-changed', item => ({ ...item, path: ctx.integration })],
    ['snapshot-changed', item => ({ ...item, snapshotHash: '0'.repeat(64) })],
    ['not-listed', item => ({ ...item, workspaceId: id() })],
  ]) {
    const out = remove(ctx, ask(ctx, [role], change, table), 'held');
    assert.deepEqual([out.items[0].state, out.items[0].reasons, out.record], ['held', [reason], null]);
  }
  const extra = change => { const file = ask(ctx, ['worker'], undefined, table); put(file, JSON.stringify(change(json(file)))); return file; };
  for (const change of [body => ({ ...body, force: true }), body => ({ ...body, items: [] }), body => ({ ...body, items: [body.items[0], body.items[0]] }),
    body => ({ ...body, items: [{ ...body.items[0], number: 1 }] })]) assert.equal(remove(ctx, extra(change), 'invalid').reason, 'request');
  assert.equal(remove(ctx, extra(body => ({ ...body, rootId: id() })), 'blocked').reason, 'root-mismatch');
  assert.equal(cli(['remove', ctx.worker, ask(ctx, ['worker'], undefined, table)], 'blocked').reason, 'not-root');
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
  const secret = 'gh' + 'p_' + 'a1B2'.repeat(9), ctx = finished({ consent: '동의 ' + secret }), table = query(ctx);
  const out = remove(ctx, ask(ctx, ['worker'], item => ({ ...item, approval: null }), table), 'held');
  assert.deepEqual(states(out), [['worker', 'held', ['approval-secret']]]);
  assert.ok(!JSON.stringify(out).includes(secret));
  assert.equal(remove(ctx, ask(ctx, ['worker'], item => ({ ...item, approval: { ...approval, evidence: secret } }), table), 'invalid').reason, 'approval');
});

test('a consent to automatic cleanup is not a choice made by the user', () => {
  const ctx = promoted(), evidence = '시험용 일회용 공간 정리에 별도 동의';
  assert.deepEqual(states(remove(ctx, ask(ctx, ['worker'], item => ({ ...item, approval: { ...approval, evidence } })), 'held')),
    [['worker', 'held', ['approval-mismatch']]]);
});
