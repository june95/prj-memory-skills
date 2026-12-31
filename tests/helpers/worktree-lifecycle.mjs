import { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownedTemp } from './owned-temp.mjs';

const references = fileURLToPath(new URL('../../.agents/skills/memory-execute/references/', import.meta.url));
const helper = path.join(references, 'worktrees.mjs');
const read = file => fs.readFileSync(file, 'utf8');
const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value); };
const json = file => JSON.parse(read(file));
const hash = value => createHash('sha256').update(value).digest('hex');
const id = () => randomBytes(16).toString('hex');
const temp = fs.realpathSync.native(os.tmpdir());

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

/**
 * Windows는 창을 숨겨 시작한 콘솔 프로그램마다 새 콘솔을 띄운다. 이 프로세스가 부르는 Git·PowerShell·Node가 이 프로세스의 콘솔을 함께 쓰게 해 그 시간을 뺀다.
 * 부르는 프로그램과 인자, 환경, 입력, 시간 제한, 결과는 그대로다. 글자로 바꿔서도 쓰므로 이 함수 밖의 이름은 쓸 수 없다.
 */
export function shareConsole() {
  const childProcess = process.getBuiltinModule('node:child_process'), { spawnSync } = childProcess;
  childProcess.spawnSync = (file, args, options) => spawnSync(file, args, { ...options, windowsHide: false });
  process.getBuiltinModule('node:module').syncBuiltinESMExports();
}

/** 이 환경으로 시작하는 Node(도우미와 중단용 자식)마다 shareConsole을 먼저 실행한다. Windows에서만 바꾼다. */
export function consoleEnv(env, base) {
  if (process.platform !== 'win32') return env;
  const file = path.join(base, 'share-console.cjs');
  put(file, '(' + shareConsole + ')();\n');
  // Windows의 환경 변수 이름은 대소문자를 가리지 않는다. 다르게 적힌 이름이 있으면 거기에 덧붙인다.
  const name = Object.keys(env).find(key => /^node_options$/i.test(key)) ?? 'NODE_OPTIONS';
  return { ...env, [name]: [env[name], '--require ' + JSON.stringify(file.replaceAll('\\', '/'))].filter(Boolean).join(' ') };
}

/** 처음 만든 저장소를 따로 떠 두고, 다음부터는 같은 경로에 처음 상태로 되돌리는 함수를 준다. 기록과 지문에 절대 경로가 들어 있어 자리를 바꿀 수 없다. */
export function restorer(base) {
  const kept = new Map();
  return (name, make) => {
    if (!kept.has(name)) {
      const ctx = make(), saved = fs.mkdtempSync(path.join(base, 'saved-' + name + '-')); // 뜨다가 실패한 사본과 섞이지 않게 매번 새 폴더에 뜬다.
      fs.cpSync(ctx.root, path.join(saved, 'root'), { recursive: true });
      fs.cpSync(ctx.root + '.worktrees', path.join(saved, 'worktrees'), { recursive: true });
      kept.set(name, { ctx, saved });
      return ctx; // 처음에는 방금 만든 상태를 그대로 쓴다.
    }
    const { ctx, saved } = kept.get(name);
    for (const [from, to] of [['root', ctx.root], ['worktrees', ctx.root + '.worktrees']]) {
      assert(to.startsWith(base + path.sep));
      fs.rmSync(to, { recursive: true, force: true, maxRetries: 3 });
      fs.cpSync(path.join(saved, from), to, { recursive: true });
    }
    return ctx;
  };
}

// 시험 파일마다 전용 임시 폴더와 Git 설정, 복원용 사본을 만든다. 파일 사이에는 변경 가능한 상태를 공유하지 않는다.
function workspace(kind) {
  const base = ownedTemp(path.join(temp, 'grill-wt-' + kind + '-'));
  const env = consoleEnv(Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), base);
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
    assert.equal(exit, ({ error: 2, blocked: 1, changed: 1, held: 1, [kind === 'cleanup' ? 'partial' : 'unfinished']: 1, busy: 1, invalid: 1 })[expect] ?? 0);
    return out;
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

  // 반영까지 마친 저장소를 한 번 만들고, 검사마다 처음 상태로 되돌린다. 제거는 되돌릴 수 없기 때문이다.
  return { base, env, run, git, cli, setup, proof, promote, restored: restorer(base) };
}

export function cleanupFixture() {
  const { base, run, git, cli, setup, proof, promote, restored } = workspace('cleanup');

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
  const rowOf = (ctx, role, table = query(ctx)) => table.rows.find(row => row.role === role);
  const registry = ctx => json(path.join(control(ctx.root), 'registry.json'));
  const stateOf = (ctx, role) => registry(ctx).batches[0].spaces.find(space => space.role === role).state;
  const listed = (ctx, dir) => git(ctx.root, 'worktree', 'list', '--porcelain').replaceAll('\\', '/').includes('worktree ' + dir.replaceAll('\\', '/'));
  const alive = (ctx, dir) => fs.existsSync(dir) && listed(ctx, dir);
  const gone = (ctx, dir) => !fs.existsSync(dir) && !listed(ctx, dir);
  const branchOid = (ctx, name) => git(ctx.root, 'rev-parse', 'refs/heads/' + name);

  /** 지금 표에서 고른 공간의 요청 파일이다. change는 항목을 바꿔 잘못된 승인을 만든다. 그 사이 바뀐 것이 없으면 이미 읽은 표(table)를 준다. */
  function ask(ctx, roles, change = item => item, table = query(ctx)) {
    const { rootId, rows } = table, file = path.join(base, id() + '.json');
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

  return {
    read, put, json, hash, id, helper, key, planId, phaseId, taskId, taskDir, control, idle, taskText,
    base, run, git, cli, setup, integrate, finished, promoted, twice, evidence, approval, query, rowOf, registry,
    stateOf, listed, alive, gone, branchOid, ask, remove, tasksOf, states, during, crash, snapshot, historyOf,
  };
}

export function releaseFixture() {
  const { base, env, run, git, cli, setup, proof, promote, restored } = workspace('release');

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
  function integrate(ctx) {
    const start = { action: 'start', task: null, confirmed: null, attempt: id(), replaces: null, rootWork: [] };
    const { candidate } = ctx.send('integrate', start, 'candidate');
    ctx.send('integrate', { action: 'finish', attempt: candidate.attempt, verdict: 'passed', evidence: proof(candidate.candidateOid), rootWork: [] }, 'integrated');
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

  /** 지금 확인 결과를 승인한 요청 파일이다. 그 사이 바뀐 것이 없으면 이미 읽은 결과(shown)를 준다. */
  function ask(ctx, change = {}, shown = query(ctx)) {
    const { release: { fingerprint } } = shown, file = path.join(base, id() + '.json');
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

  return {
    read, put, json, hash, id, helper, key, planId, phaseId, taskId, taskDir, control, idle, taskText,
    base, env, git, cli, setup, complete, integrate, promote, ready, evidence, registry, rootKey, folderOf,
    rootSpace, branchOf, rootBranch, query, codes, ask, release, look, inspected, readiness, historyOf,
    snapshot, untouched, during, crash, addToBase, session,
  };
}
