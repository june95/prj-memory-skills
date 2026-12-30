import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { releaseFixture } from './helpers/worktree-lifecycle.mjs';

const {
  read, put, json, hash, id, key, taskId, taskDir, control, taskText, base, git, cli, ready, evidence, registry, rootKey,
  rootSpace, branchOf, rootBranch, query, codes, ask, release, look, inspected, readiness, historyOf,
  snapshot, during, crash, addToBase, session,
} = releaseFixture();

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
