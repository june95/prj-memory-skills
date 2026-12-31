import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { releaseFixture } from './helpers/worktree-lifecycle.mjs';

const {
  read, put, json, id, helper, key, planId, phaseId, taskId, taskDir, control, taskText, base, env,
  git, cli, setup, complete, integrate, promote, ready, evidence, registry, rootKey, folderOf, rootSpace,
  branchOf, rootBranch, query, codes, ask, release, look, inspected, readiness, historyOf, untouched,
  during, crash, addToBase,
} = releaseFixture();

test('without approval the root is only described; with approval it returns to the base branch and leaves the batch', () => {
  const ctx = ready(), before = untouched(ctx), tip = git(ctx.root, 'rev-parse', 'main'), head = git(ctx.root, 'rev-parse', 'HEAD');
  const table = query(ctx), { release: shown, reasons } = table;
  assert.deepEqual(untouched(ctx), before);
  assert.deepEqual(reasons, []);
  assert.deepEqual({ ...shown, tasks: shown.tasks.map(({ key: mine, commitOid }) => [mine, commitOid]), fingerprint: shown.fingerprint.length },
    { batchId: ctx.batchId, path: ctx.root, branch: rootBranch(ctx), head, base: 'main', baseOid: tip, tasks: [[rootKey, head]], fingerprint: 64 });
  const file = ask(ctx, {}, table), refs = git(ctx.root, 'for-each-ref'), out = release(ctx, file, 'released');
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
  const row = cli(['progress', ctx.root, planId], 'listed').tasks.find(task => task.key.taskId === 'P01-T02');
  assert.deepEqual([row.status ?? row.state, row.integration.state], ['done', 'integrated']);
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
  const own = setup({ second: 'root' });
  complete(own, 'root');
  integrate(own);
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
  const batchEvidence = registry(ctx).batches[0].approval.evidence, shown = query(ctx);
  for (const change of [{ fingerprint: '0'.repeat(64) }, { evidence: batchEvidence }, { evidence: '시험용 반영 승인' }, { evidence: '시험용 일회용 공간 정리에 별도 동의' }, { checkedAt: '2026-12-18T09:00:00+09:00' }]) {
    assert.deepEqual(codes(release(ctx, ask(ctx, change, shown), 'held')), ['approval-mismatch'], JSON.stringify(change));
  }
  // 승인한 뒤 기준 브랜치가 움직였으면 돌아갈 파일이 달라진다. 새 확인표로 다시 승인받는다.
  const file = ask(ctx, {}, shown);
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
