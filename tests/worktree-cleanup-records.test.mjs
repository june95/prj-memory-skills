import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupFixture } from './helpers/worktree-lifecycle.mjs';

const {
  read, put, json, hash, id, helper, key, planId, phaseId, taskId, taskDir, control, taskText,
  base, git, cli, setup, integrate, finished, promoted, twice, approval, query, rowOf, registry, stateOf,
  alive, gone, branchOid, ask, remove, tasksOf, states, during, crash, historyOf,
} = cleanupFixture();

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
  const ctx = promoted(), table = query(ctx), file = ask(ctx, ['worker'], undefined, table), { branch } = rowOf(ctx, 'worker', table);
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
  const ctx = finished({ code: false });
  const before = cli(['progress', ctx.root, planId], 'listed'), table = query(ctx), { branch } = rowOf(ctx, 'worker', table);
  remove(ctx, ask(ctx, ['worker'], item => ({ ...item, approval: null }), table), 'removed');
  const after = cli(['progress', ctx.root, planId], 'listed');
  assert.deepEqual([after.plan, tasksOf(after)], [before.plan, tasksOf(before)]);
  // 남겨 둔 브랜치를 사용자가 나중에 지워도 끝난 작업이다.
  git(ctx.root, 'branch', '-q', '-D', branch);
  assert.deepEqual(cli(['progress', ctx.root, planId], 'listed').plan, before.plan);
});

test('the managed root and a workspace with a waiting task cannot be selected', () => {
  const ctx = finished({ second: 'follow' });
  const out = remove(ctx, ask(ctx, ['worker', 'integration']), 'held');
  assert.ok(out.items.every(item => item.state === 'held'));
  assert.ok(out.items[0].reasons.includes('task-open'));
  const root = setup({ second: 'root' });
  assert.ok(remove(root, ask(root, ['root']), 'held').items[0].reasons.includes('root'));
  assert.ok(fs.existsSync(root.root));
});
