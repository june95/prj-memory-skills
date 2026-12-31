import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupFixture } from './helpers/worktree-lifecycle.mjs';

const {
  read, put, json, git, cli, control, promoted, query, rowOf, stateOf, listed, alive, gone, ask, remove,
  states, during, crash, historyOf,
} = cleanupFixture();

test('a failed first write leaves the root ready for the next request', () => {
  const ctx = promoted();
  const out = during(ctx, ask(ctx, ['worker']), 'journal-preparing', "throw Object.assign(new Error('mock'), { code: 'ENOSPC', syscall: 'write' });");
  assert.notEqual(out.result.status, 'removed');
  assert.equal(historyOf(ctx).length, 0);
  const table = query(ctx);
  assert.equal(rowOf(ctx, 'worker', table).eligible, true);
  remove(ctx, ask(ctx, ['worker'], undefined, table), 'removed');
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
    const table = query(ctx);
    assert.equal(historyOf(ctx).length, status === 'removed' ? 1 : 0);
    // 다시 승인받으면 정상으로 정리한다.
    if (status === 'held') remove(ctx, ask(ctx, ['worker', 'integration'], undefined, table), 'removed');
  });
}

for (const [name, make] of [
    ['folder', ctx => put(path.join(ctx.worker, 'mine.txt'), 'mine')],
    ['worktree', (ctx, branch) => { git(ctx.root, 'worktree', 'add', '-q', ctx.worker, branch); put(path.join(ctx.worker, 'mine.txt'), 'mine'); }],
]) {
  test('something that reappears at the path is never removed: ' + name, () => {
    const ctx = promoted(), table = query(ctx), { branch } = rowOf(ctx, 'worker', table), file = ask(ctx, ['worker', 'integration'], undefined, table);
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
