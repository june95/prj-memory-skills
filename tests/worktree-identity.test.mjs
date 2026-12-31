import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSkills } from '../scripts/build-skills.mjs';
import { ownedTemp } from './helpers/owned-temp.mjs';
import { consoleEnv } from './helpers/worktree-lifecycle.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helperSource = path.join(repository, '.agents/skills/memory-execute/references/worktrees.mjs');
const prefix = 'grill-worktree-test-';
const id = () => crypto.randomBytes(16).toString('hex');
/** 형식이 틀린 ID다. 무작위 ID가 숫자로만 되어 있어도 대문자를 하나 넣어 정상 값과 다르게 한다. */
const upperId = value => value.slice(0, -1).toUpperCase() + 'A';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const json = value => JSON.stringify(value, null, 2) + '\n';
/** 경로의 마지막 구성 요소 대소문자만 바꾼 별칭이다. */
const caseAlias = file => path.join(path.dirname(file), path.basename(file).toUpperCase());
/** 대소문자 별칭이 실제로 같은 폴더를 가리키는지(파일시스템이 대소문자를 무시하는지) 직접 확인한다. */
const aliasExists = file => { try { return fs.statSync(caseAlias(file)).ino === fs.statSync(file).ino; } catch { return false; } };

let fx;

/** 사용자 Git 설정과 상속 GIT_* 환경을 끊은 환경이다. 도우미도 같은 설정 파일만 읽는다. */
function isolatedEnv(globalConfig) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
}

function makeGit(env) {
  return (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'init.defaultBranch=main', ...args],
      { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, args.join(' ') + ': ' + result.stderr);
    return result.stdout;
  };
}

/** 링크를 따라가지 않고 파일 내용 지문을 모은다. */
function snapshot(root) {
  const result = {};
  (function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const key = path.relative(root, file);
      if (entry.isSymbolicLink()) result[key] = 'link';
      else if (entry.isDirectory() && fs.realpathSync.native(file) !== file) result[key] = 'link';
      else if (entry.isDirectory()) { result[key + path.sep] = 'directory'; walk(file); }
      else result[key] = hash(fs.readFileSync(file));
    }
  })(root);
  return result;
}

function removeLink(file) {
  try { fs.unlinkSync(file); }
  catch { fs.rmdirSync(file); }
}

/** Windows에서 볼륨 GUID 경로로 폴더 junction을 만든다. lstat은 이것을 링크가 아닌 폴더로 돌려준다. */
function volumeJunction(link, target) {
  const volume = spawnSync('mountvol', [path.parse(target).root.slice(0, 2), '/L'], { encoding: 'utf8', timeout: 10000 })
    .stdout?.match(/\\\\\?\\Volume\{[0-9A-Fa-f-]+\}\\/)?.[0];
  assert(volume, 'mountvol에서 볼륨 GUID 경로를 얻지 못함');
  const made = spawnSync('cmd.exe', ['/d', '/c', 'mklink', '/J', link, volume + target.slice(path.parse(target).root.length)],
    { encoding: 'utf8', timeout: 10000 });
  assert.equal(made.status, 0, made.stdout + made.stderr);
  const entry = fs.lstatSync(link);
  assert(entry.isDirectory() && !entry.isSymbolicLink(), 'volume junction must look like a folder to lstat');
}

before(() => {
  const parent = fs.realpathSync.native(os.tmpdir());
  const base = fs.realpathSync.native(ownedTemp(path.join(parent, prefix)));
  const globalConfig = path.join(base, 'global.gitconfig');
  write(globalConfig, '');
  const env = consoleEnv(isolatedEnv(globalConfig), base);
  const git = makeGit(env);
  const root = path.join(base, 'repo');
  const spaces = path.join(base, 'repo.worktrees');
  fs.mkdirSync(root);
  // 판별마다 전후로 모든 파일을 읽어 비교한다. Git이 저장소마다 복사하는, 쓰지 않는 훅 예제는 만들지 않는다.
  git(root, 'init', '-q', '--template=');
  write(path.join(root, '.gitignore'), '/.memory/\n');
  write(path.join(root, 'README.md'), 'fixture\n');
  git(root, 'add', '.gitignore', 'README.md');
  git(root, 'commit', '-q', '-m', 'init');

  const rootId = id(), batchId = id(), workerId = id(), integrationId = id();
  const worker = path.join(spaces, 'worker'), integration = path.join(spaces, 'integration'), plain = path.join(spaces, 'plain');
  const workerBranch = `prj/task/${batchId}/${workerId}`, integrationBranch = `prj/integration/${batchId}`;
  fs.mkdirSync(spaces);
  git(root, 'worktree', 'add', '-q', '-b', workerBranch, worker);
  git(root, 'worktree', 'add', '-q', '-b', integrationBranch, integration);
  git(root, 'worktree', 'add', '-q', '-b', 'plain', plain);
  const commonDir = fs.realpathSync.native(path.join(root, '.git'));
  /** 등록 절차처럼 저장소 ID를 만들어 그 저장소의 로컬 설정에 쓰고 돌려준다. */
  const registerRepository = repo => { const value = id(); git(repo, 'config', '--local', 'prjMemory.repositoryId', value); return value; };
  const registry = {
    version: 1, rootId, rootPath: root, commonDir, repositoryId: registerRepository(root), generation: 0,
    batches: [{ batchId, spaces: [
      { workspaceId: rootId, role: 'root', path: root, branch: 'main' },
      { workspaceId: workerId, role: 'worker', path: worker, branch: workerBranch },
      { workspaceId: integrationId, role: 'integration', path: integration, branch: integrationBranch },
    ] }],
  };
  const control = place => path.join(place, '.memory', 'worktrees');
  write(path.join(control(root), 'registry.json'), json(registry));
  const identity = (workspaceId, role) => ({ version: 1, rootId, rootPath: root, batchId, workspaceId, role });
  write(path.join(control(worker), 'identity.json'), json(identity(workerId, 'worker')));
  write(path.join(control(integration), 'identity.json'), json(identity(integrationId, 'integration')));

  // 다른 저장소: 같은 루트를 가리키는 identity를 갖지만 루트의 Git 작업 목록에는 없다.
  const other = path.join(base, 'other');
  fs.mkdirSync(other);
  git(other, 'init', '-q', '--template=');
  write(path.join(other, '.gitignore'), '/.memory/\n');
  git(other, 'add', '.gitignore');
  git(other, 'commit', '-q', '-m', 'init');
  const nogit = path.join(base, 'nogit');
  fs.mkdirSync(nogit);
  fx = { base, env, git, root, worker, integration, plain, other, nogit, rootId, batchId, workerId, integrationId, registry, identity, control, registerRepository };
});

after(() => {
  if (!fx) return;
  const { base } = fx;
  assert.equal(path.dirname(base), fs.realpathSync.native(os.tmpdir()));
  assert(path.basename(base).startsWith(prefix));
  fs.rmSync(base, { recursive: true });
});

/** 격리 자료 전체 지문에서 allowed 경로(그 아래 포함)만 뺀다. */
function snapshotOutside(allowed = []) {
  const skip = allowed.filter(Boolean).map(item => path.relative(fx.base, item));
  const inside = key => skip.some(prefix => key === prefix || key === prefix + path.sep || key.startsWith(prefix + path.sep));
  return Object.fromEntries(Object.entries(snapshot(fx.base)).filter(([key]) => !inside(key)));
}

/**
 * 도우미를 한 번 실행한다. 정상이든 위반이든 판별 전후로 격리 자료 전체를 비교해 아무것도 쓰지 않았음을 확인한다.
 * options.allowChange는 테스트가 의도적으로 주입하거나 관측 기록을 남기는 경로다.
 */
function inspectWith(helper, target, extra = ['inspect'], options = {}) {
  const kept = snapshotOutside(options.allowChange);
  const result = spawnSync(process.execPath, [...(options.node ?? []), helper, ...extra, ...(target === undefined ? [] : [target])],
    { cwd: options.cwd ?? fx.base, env: options.env ?? fx.env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.ifError(result.error);
  assert.deepEqual(snapshotOutside(options.allowChange), kept, 'helper must not change isolated data: ' + target);
  const lines = result.stdout.trim().split('\n');
  assert.equal(lines.length, 1, 'helper must print one JSON line: ' + result.stdout + result.stderr);
  const parsed = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(parsed), ['mode', 'rootId', 'workspaceId', 'reason']);
  return { exit: result.status, ...parsed };
}
const inspect = target => inspectWith(helperSource, target);

function expectStop(target, reason, exit = 1, options) {
  const result = inspectWith(helperSource, target, ['inspect'], options);
  assert.deepEqual(result, { exit, mode: 'blocked', rootId: null, workspaceId: null, reason }, target);
}

/** 파일을 잠시 바꾸고 원래 bytes로 되돌린다. 원래 없던 파일은 지운다. */
function withFile(file, content, check) {
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  write(file, content);
  try { check(); }
  finally {
    if (before === null) fs.rmSync(file);
    else fs.writeFileSync(file, before);
  }
}

const registryFile = () => path.join(fx.control(fx.root), 'registry.json');
const changedRegistry = change => { const value = structuredClone(fx.registry); change(value); return json(value); };

test('unmanaged repositories, unregistered worktrees and plain folders stay single without any write', () => {
  const before = snapshot(fx.base);
  for (const target of [fx.other, fx.plain, fx.nogit]) {
    assert.deepEqual(inspect(target), { exit: 0, mode: 'single', rootId: null, workspaceId: null, reason: null }, target);
  }
  assert.deepEqual(snapshot(fx.base), before);
});

test('registered root, worker and integration spaces are told apart without any write', () => {
  const before = snapshot(fx.base);
  assert.deepEqual(inspect(fx.root), { exit: 0, mode: 'root', rootId: fx.rootId, workspaceId: fx.rootId, reason: null });
  assert.deepEqual(inspect(fx.worker), { exit: 0, mode: 'worker', rootId: fx.rootId, workspaceId: fx.workerId, reason: null });
  assert.deepEqual(inspect(fx.integration), { exit: 0, mode: 'integration', rootId: fx.rootId, workspaceId: fx.integrationId, reason: null });
  assert.deepEqual(snapshot(fx.base), before);
});

test('with a split index the three roles are told apart and only the shared index modification time may change', t => {
  // D28: 분할 인덱스에서 index를 읽는 Git 읽기 명령은 Git 자신의 관리로 공유 인덱스 파일(sharedindex.*)의 수정 시각을 갱신한다.
  // 그 갱신만 무쓰기의 예외다. 판별 전후로 격리 자료 전체의 내용·항목(inspect가 비교)과, 격리 자료 폴더 자신을 포함해 각 공간의 index가
  // 가리키는 공유 인덱스 파일을 뺀 모든 파일·폴더의 수정 시각이 같아야 한다. 공유 인덱스 파일은 각 작업 트리의 Git 관리 폴더에 생긴다.
  const spaces = [fx.root, fx.worker, fx.integration];
  const sharedFiles = () => {
    const list = [];
    (function walk(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory() && !entry.isSymbolicLink()) walk(file);
        else if (entry.name.startsWith('sharedindex.')) list.push(file);
      }
    })(fx.registry.commonDir);
    return list;
  };
  // 링크를 따라가지 않고, 격리 자료 폴더 자신과 그 아래 모든 항목의 수정 시각을 모은다. 각 공간의 index가 가리키는 공유 인덱스 파일만 뺀다.
  const times = exclude => {
    const result = { '.': fs.lstatSync(fx.base, { bigint: true }).mtimeNs };
    (function walk(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (!exclude.includes(file.toLowerCase())) result[path.relative(fx.base, file)] = fs.lstatSync(file, { bigint: true }).mtimeNs;
        if (entry.isDirectory() && !entry.isSymbolicLink() && fs.realpathSync.native(file) === file) walk(file);
      }
    })(fx.base);
    return result;
  };
  const expected = {
    [fx.root]: { exit: 0, mode: 'root', rootId: fx.rootId, workspaceId: fx.rootId, reason: null },
    [fx.worker]: { exit: 0, mode: 'worker', rootId: fx.rootId, workspaceId: fx.workerId, reason: null },
    [fx.integration]: { exit: 0, mode: 'integration', rootId: fx.rootId, workspaceId: fx.integrationId, reason: null },
  };
  assert.deepEqual(sharedFiles(), [], 'the fixture starts without a split index');
  const refreshed = new Set();
  try {
    for (const space of spaces) fx.git(space, 'update-index', '--split-index');
    // 각 공간의 index가 실제로 가리키는 공유 인덱스 파일이다(공간 폴더 기준 상대 경로를 풀어 실제 경로로 비교한다).
    const referenced = spaces.map(space => {
      const shared = fx.git(space, 'rev-parse', '--shared-index-path').trim();
      assert.notEqual(shared, '', 'split index in use: ' + space);
      return fs.realpathSync.native(path.resolve(space, shared)).toLowerCase();
    });
    assert.equal(new Set(referenced).size, spaces.length, 'each space references its own shared index');
    for (const file of referenced) assert(sharedFiles().some(found => found.toLowerCase() === file), 'referenced shared index is under the common directory: ' + file);
    const past = Math.floor(Date.now() / 1000) - 86400;
    for (const space of spaces) {
      const shared = sharedFiles();
      for (const file of shared) fs.utimesSync(file, past, past);
      const sharedBefore = new Map(shared.map(file => [file, fs.lstatSync(file, { bigint: true }).mtimeNs]));
      const before = times(referenced);
      assert.deepEqual(inspect(space), expected[space], space);
      assert.deepEqual(times(referenced), before, 'only referenced shared index modification times may change: ' + space);
      assert.deepEqual(sharedFiles(), shared, 'no shared index is added or removed: ' + space);
      for (const file of shared) if (fs.lstatSync(file, { bigint: true }).mtimeNs !== sharedBefore.get(file)) refreshed.add(path.relative(fx.base, file));
    }
  } finally {
    for (const space of spaces) fx.git(space, 'update-index', '--no-split-index');
    // 분할을 꺼도 공유 인덱스 파일은 남으므로 지운다(index는 더 이상 가리키지 않는다).
    for (const file of sharedFiles()) fs.rmSync(file);
  }
  t.diagnostic('Git이 수정 시각을 갱신한 공유 인덱스(D28 예외): ' + ([...refreshed].join('; ') || '없음'));
  for (const space of spaces) assert.equal(fx.git(space, 'rev-parse', '--shared-index-path').trim(), '', 'split index removed: ' + space);
  for (const space of spaces) assert.deepEqual(inspect(space), expected[space], 'control ' + space);
});

test('usage, missing folders and non-root locations are read errors', () => {
  expectStop(undefined, 'usage', 2);
  expectStop('relative/path', 'usage', 2);
  assert.equal(inspectWith(helperSource, fx.root, ['check']).reason, 'usage');
  assert.equal(inspectWith(helperSource, fx.root, ['inspect', fx.root, 'extra']).reason, 'usage');
  expectStop(path.join(fx.base, 'missing'), 'not-directory', 2);
  fs.mkdirSync(path.join(fx.root, 'sub'));
  try { expectStop(path.join(fx.root, 'sub'), 'not-worktree-root', 2); }
  finally { fs.rmdirSync(path.join(fx.root, 'sub')); }
});

/**
 * 도우미를 실행하며 watched 경로 아래의 파일 조회·읽기와 그 경로를 넘긴 Git 실행을 기록한다.
 * 기록은 fs·child_process 함수를 감싸 남긴다(도우미 자체는 바꾸지 않는다). 링크·대소문자 별칭을 거친 접근도 잡도록
 * 조회 경로는 존재하는 가장 긴 상위 경로의 실제 경로로 풀어 감시 경로의 실제 경로와 대조한다.
 */
function inspectObserved(target, watched, helper = helperSource) {
  const folder = fs.mkdtempSync(path.join(fx.base, 'observe-'));
  const observer = path.join(folder, 'observer.mjs');
  const log = path.join(folder, 'hits.json');
  write(observer, `import fs from 'node:fs';
import childProcess from 'node:child_process';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const native = fs.realpathSync.native;
/** 존재하는 가장 긴 상위 경로를 실제 경로로 풀고 나머지를 붙인다(감싸기 전 원래 함수만 쓴다). */
const real = value => {
  let current = path.resolve(value);
  const rest = [];
  for (;;) {
    try { return path.join(native(current), ...rest).toLowerCase(); }
    catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(value).toLowerCase();
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
};
const watched = [process.env.WATCH_PATH.toLowerCase(), real(process.env.WATCH_PATH)];
const hits = new Set();
const under = (value, root) => value === root || value.startsWith(root + path.sep);
const touch = (kind, value) => {
  if (typeof value !== 'string' || value === '' || value.includes('\\0')) return;
  const forms = [path.resolve(value).toLowerCase(), real(value)];
  if (forms.some(form => watched.some(root => under(form, root)))) hits.add(kind);
};
for (const name of ['openSync', 'readFileSync', 'lstatSync', 'statSync', 'readdirSync', 'existsSync', 'accessSync']) {
  const original = fs[name];
  fs[name] = function (file, ...rest) { touch(name, file); return original.call(this, file, ...rest); };
}
fs.realpathSync.native = function (file, ...rest) { touch('realpath', file); return native.call(this, file, ...rest); };
const spawn = childProcess.spawnSync;
childProcess.spawnSync = function (command, args = [], options = {}) {
  for (const value of [...args, options.cwd]) touch('git', value);
  return spawn.call(this, command, args, options);
};
syncBuiltinESMExports();
const write = fs.writeFileSync;
process.on('exit', () => write(process.env.WATCH_LOG, JSON.stringify([...hits].sort())));
`);
  try {
    const result = inspectWith(helper, target, ['inspect'], {
      node: ['--import', pathToFileURL(observer).href],
      env: { ...fx.env, WATCH_PATH: watched, WATCH_LOG: log },
      allowChange: [folder],
    });
    return { result, hits: JSON.parse(fs.readFileSync(log, 'utf8')) };
  } finally {
    fs.rmSync(folder, { recursive: true });
  }
}

/**
 * 도우미가 file을 열 때(replace-file·replace-parent·add-sibling·flash-sibling), 읽는 중(grow), file을 가진 공간의 ignore 검사 때(replace-folder·swap-git)
 * 브랜치 조회 때(late-sibling) 또는 저장소 ID 조회 때(config-replace·config-rewrite)
 * 그 파일·상위 폴더를 바꾸거나 같은 폴더에 다른 신원 파일을 만드는 간섭을 넣어 실행한다.
 * 간섭은 fs·child_process 함수를 감싸 한 번만 한다. 원래 상태는 호출한 쪽이 되돌린다(restoreControl).
 */
function inspectInterfered(target, file, mode, extraEnv = {}) {
  const folder = fs.mkdtempSync(path.join(fx.base, 'interfere-'));
  const hook = path.join(folder, 'hook.mjs');
  write(hook, `import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const target = process.env.INTERFERE_FILE.toLowerCase();
const mode = process.env.INTERFERE_MODE;
const matches = file => typeof file === 'string' && path.resolve(file).toLowerCase() === target;
let done = false;
let targetFd = null;
// record-opens: 도우미가 연 파일을 연 순서대로 INTERFERE_REPORT에 남긴다(파일은 바꾸지 않는다).
const recordedOpens = [];
process.on('exit', () => { if (mode === 'record-opens') fs.writeFileSync(process.env.INTERFERE_REPORT, JSON.stringify(recordedOpens)); });
/** 간섭 전후로 달라진 값(장치·파일 번호, 크기, 수정 시각, 변경 시각)의 이름을 INTERFERE_META에 남긴다. */
const recordChanged = before => {
  if (!process.env.INTERFERE_META) return;
  const after = fs.lstatSync(process.env.INTERFERE_FILE, { bigint: true });
  fs.writeFileSync(process.env.INTERFERE_META, JSON.stringify(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].filter(key => before[key] !== after[key])));
};
/** 파일 번호는 그대로 두고(하드 링크) 상위 폴더만 새 폴더로 바꾼다. */
const replaceParent = file => {
  const parent = path.dirname(file);
  fs.renameSync(parent, parent + '.old');
  fs.mkdirSync(parent);
  for (const name of fs.readdirSync(parent + '.old')) fs.linkSync(path.join(parent + '.old', name), path.join(parent, name));
};
const spawn = childProcess.spawnSync;
const workspace = process.env.INTERFERE_WORKSPACE || path.dirname(path.dirname(path.dirname(process.env.INTERFERE_FILE)));
/** Git이 숨김으로 둔 .git 파일은 연 채로 내용만 바꾼다. */
const rewrite = (file, text) => {
  const fd = fs.openSync(file, 'r+');
  try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, text, 0); }
  finally { fs.closeSync(fd); }
};
childProcess.spawnSync = function (command, args = [], options = {}) {
  // config-replace·config-rewrite: 저장소 ID 조회 때 Git이 설정을 읽어 정상 값을 낸 직후, file(공통 저장소 설정)을
  // 같은 내용의 새 파일로 바꾸거나 제자리에서 다시 쓴다. 다른 세션의 설정 저장이 겹친 경우다. 수정 시각은 INTERFERE_MTIME(초)으로
  // 되돌린다. 간섭 전후로 달라진 값(장치·파일 번호, 크기, 수정 시각, 변경 시각)의 이름을 INTERFERE_META에 남긴다.
  if (!done && ['config-replace', 'config-rewrite'].includes(mode) && args.includes('prjMemory.repositoryId') && args.includes(workspace)) {
    done = true;
    const result = spawn.call(this, command, args, options);
    const file = process.env.INTERFERE_FILE;
    const bytes = fs.readFileSync(file);
    const before = fs.lstatSync(file, { bigint: true });
    if (mode === 'config-replace') {
      fs.writeFileSync(file + '.new', bytes);
      fs.renameSync(file + '.new', file);
    } else rewrite(file, bytes);
    const time = Number(process.env.INTERFERE_MTIME);
    fs.utimesSync(file, time, time);
    const after = fs.lstatSync(file, { bigint: true });
    fs.writeFileSync(process.env.INTERFERE_META, JSON.stringify(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].filter(key => before[key] !== after[key])));
    return result;
  }
  // late-sibling: 판독을 마친 뒤(브랜치 조회 때) 다른 신원 파일을 만든다. 반환 직전 재확인만 잡을 수 있다.
  if (!done && mode === 'late-sibling' && args.includes('symbolic-ref') && args.includes(workspace)) {
    done = true;
    fs.writeFileSync(sibling(process.env.INTERFERE_FILE), '{}');
  }
  if (!done && ['replace-folder', 'swap-git', 'policy-project', 'policy-content'].includes(mode) && args.includes('check-ignore') && args.includes(workspace)) {
    done = true;
    if (mode === 'swap-git') rewrite(process.env.INTERFERE_FILE, process.env.INTERFERE_TEXT);
    else if (mode === 'policy-project') fs.writeFileSync(process.env.INTERFERE_FILE, process.env.INTERFERE_TEXT);
    else if (mode === 'policy-content') sameMetadata(process.env.INTERFERE_FILE, process.env.INTERFERE_TEXT);
    else replaceParent(process.env.INTERFERE_FILE);
  }
  // swap-*: 정책 검사의 추적 조회 때 공간의 .memory나 공간 폴더 자체를 다른 폴더로 바꿔 둔다. 그 뒤 그 경로 아래에서 연 파일을 남긴다.
  if (!done && ['swap-memory', 'swap-top'].includes(mode) && args.includes('ls-files') && args.includes(workspace)) {
    done = true;
    const moved = mode === 'swap-top' ? workspace : path.join(workspace, '.memory');
    fs.renameSync(moved, moved + '.away');
    fs.mkdirSync(moved);
    if (mode === 'swap-top') spawn.call(this, command, ['init', '-q', workspace], { windowsHide: true });
    fs.mkdirSync(path.join(workspace, '.memory', 'worktrees'), { recursive: true });
    fs.writeFileSync(path.join(workspace, '.memory', 'project.md'), process.env.INTERFERE_TEXT);
    swappedRoot = moved.toLowerCase() + path.sep;
  }
  // first-git-fail-lstat: 그 공간의 첫 Git 위치 조회를 실패로 돌려주고, 이어지는 file의 lstat 한 번을 접근 오류로 바꾼다.
  if (!done && mode === 'first-git-fail-lstat' && args.includes('rev-parse') && args.includes(workspace)) {
    done = true;
    lstatTrap = true;
    const result = spawn.call(this, command, args, options);
    return { ...result, status: 128, stdout: Buffer.alloc(0) };
  }
  // first-*: 그 공간의 첫 Git 위치 조회 때 제어 폴더를 옮기거나 잠금 파일을 만들고 그대로 둔다.
  if (!done && mode.startsWith('first-') && args.includes('rev-parse') && args.includes(workspace)) {
    done = true;
    const control = path.join(workspace, '.memory', 'worktrees');
    if (mode === 'first-remove-control') fs.renameSync(control, control + '.gone');
    else fs.writeFileSync(path.join(control, 'writer.lock'), '{}');
  }
  // final-*: 그 공간의 마지막 Git 위치 재조회(두 번째 rev-parse) 때 바꾸고 그대로 둔다. Git 조회 뒤의 마지막 확인만 잡을 수 있다.
  if (!done && mode.startsWith('final-') && args.includes('rev-parse') && args.includes(workspace) && ++locationQueries === 2) {
    done = true;
    if (mode === 'final-sibling') fs.writeFileSync(sibling(process.env.INTERFERE_FILE), '{}');
    else if (mode === 'final-lock') fs.writeFileSync(path.join(path.dirname(process.env.INTERFERE_FILE), 'writer.lock'), '{}');
    else if (mode === 'final-folder') replaceParent(process.env.INTERFERE_FILE);
    else if (mode === 'final-project') fs.writeFileSync(process.env.INTERFERE_FILE, process.env.INTERFERE_TEXT);
    else if (mode === 'final-git-file') rewrite(process.env.INTERFERE_FILE, process.env.INTERFERE_TEXT);
    else if (mode === 'final-content') sameMetadata(process.env.INTERFERE_FILE, process.env.INTERFERE_TEXT);
    else if (mode === 'final-lstat-error') lstatTrap = true;
    else {
      // 처음 조회는 성공시키고 마지막 재조회만 실패나 예상 밖 출력으로 바꾼다.
      const result = spawn.call(this, command, args, options);
      return mode === 'final-git-fail' ? { ...result, status: 128, stdout: Buffer.alloc(0) } : { ...result, stdout: Buffer.from('x\\n') };
    }
  }
  // location-crlf·location-blank·location-empty: 그 공간의 모든 Git 위치 조회 출력에서 줄 끝을 CRLF로 바꾸거나, 첫 줄 뒤에 빈 줄을 끼우거나, 둘째 줄을 비운다.
  if (['location-crlf', 'location-blank', 'location-empty'].includes(mode) && args.includes('--show-toplevel') && args.includes(workspace)) {
    const result = spawn.call(this, command, args, options);
    const text = result.stdout.toString('utf8');
    if (mode === 'location-empty') return { ...result, stdout: Buffer.from(text.split('\\n').map((line, index) => index === 1 ? '' : line).join('\\n')) };
    return { ...result, stdout: Buffer.from(mode === 'location-crlf' ? text.replaceAll('\\n', '\\r\\n') : text.replace('\\n', '\\n\\n')) };
  }
  // list-bom·list-stray·list-cut: 그 공간의 Git 작업 목록 출력 앞에 BOM을 붙이거나, 첫 레코드 뒤에 worktree로 시작하지 않는 레코드를 끼우거나, 끝의 NUL 하나를 뗀다.
  if (['list-bom', 'list-stray', 'list-cut'].includes(mode) && args.includes('list') && args.includes('--porcelain') && args.includes(workspace)) {
    const result = spawn.call(this, command, args, options);
    const text = result.stdout.toString('utf8');
    const changed = mode === 'list-bom' ? '\\uFEFF' + text : mode === 'list-stray' ? text.replace('\\0\\0', '\\0\\0stray\\0\\0') : text.slice(0, -1);
    return { ...result, stdout: Buffer.from(changed) };
  }
  return spawn.call(this, command, args, options);
};
let locationQueries = 0;
/** 같은 파일 번호·크기로 내용만 바꾸고 수정 시각을 INTERFERE_MTIME(초)으로 되돌린다. */
const sameMetadata = (file, text) => {
  rewrite(file, text);
  const time = Number(process.env.INTERFERE_MTIME);
  fs.utimesSync(file, time, time);
};
let swappedRoot = null;
const opened = [];
process.on('exit', () => { if (process.env.INTERFERE_REPORT && swappedRoot !== null) fs.writeFileSync(process.env.INTERFERE_REPORT, JSON.stringify(opened)); });
/** swap-*: 바뀐 폴더 아래의 경로를 열거나 조회하면 남긴다. */
const recordSwapped = (kind, file) => {
  if (swappedRoot !== null && typeof file === 'string' && path.resolve(file).toLowerCase().startsWith(swappedRoot)) opened.push(kind + ' ' + path.resolve(file));
};
// final-lstat-error: 마지막 Git 위치 재조회 뒤 file의 lstat을 INTERFERE_LSTAT_SKIP번 지나보낸 다음 한 번 접근 오류로 바꾼다.
// lstat-fail: 처음부터 같은 방식으로 file의 lstat 한 번을 접근 오류로 바꾼다.
let lstatTrap = mode === 'lstat-fail';
let lstatSkip = Number(process.env.INTERFERE_LSTAT_SKIP || 0);
for (const name of ['lstatSync', 'statSync', 'readdirSync', 'existsSync', 'readFileSync']) {
  const original = fs[name];
  fs[name] = function (file, ...rest) {
    // record-opens: 핸들 없이 한 번에 읽는 판독도 따로 남긴다(판독 중 변경을 대조할 수 없는 판독이다).
    if (name === 'readFileSync' && mode === 'record-opens' && typeof file === 'string') recordedOpens.push('readFileSync ' + path.resolve(file));
    // readdir-fail: file의 폴더 목록 읽기를 접근 오류로 바꾼다.
    if (name === 'readdirSync' && mode === 'readdir-fail' && matches(file)) throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' });
    if (name === 'lstatSync' && lstatTrap && matches(file) && lstatSkip-- <= 0) {
      lstatTrap = false;
      throw Object.assign(new Error('EACCES: permission denied, lstat'), { code: 'EACCES' });
    }
    recordSwapped(name, file);
    return original.call(this, file, ...rest);
  };
}
// realpath-fail: file의 실제 경로 풀기를 접근 오류로 바꾼다.
const nativeReal = fs.realpathSync.native;
fs.realpathSync.native = function (file, ...rest) {
  if (mode === 'realpath-fail' && matches(file)) throw Object.assign(new Error('EACCES: permission denied, realpath'), { code: 'EACCES' });
  return nativeReal.call(this, file, ...rest);
};
const sibling = file => path.join(path.dirname(file), path.basename(file) === 'registry.json' ? 'identity.json' : 'registry.json');
const open = fs.openSync;
fs.openSync = function (file, ...rest) {
  if (mode === 'record-opens' && typeof file === 'string') recordedOpens.push('open ' + path.resolve(file));
  if (!done && matches(file) && ['replace-file', 'replace-parent', 'add-sibling', 'flash-sibling'].includes(mode)) {
    done = true;
    if (mode === 'add-sibling' || mode === 'flash-sibling') {
      fs.writeFileSync(sibling(file), '{}');
    } else if (mode === 'replace-file') {
      const bytes = fs.readFileSync(file);
      fs.rmSync(file);
      fs.writeFileSync(file, bytes);
    } else {
      replaceParent(file);
    }
  }
  recordSwapped('openSync', file);
  const fd = open.call(this, file, ...rest);
  if (matches(file) && targetFd === null) targetFd = fd;
  // read-replace: file의 INTERFERE_OPEN_INDEX번째 열기에서 첫 판독 때 경로를 다른 파일로 바꾸고 그대로 둔다(원래 파일은 .old).
  if (matches(file) && ++targetOpens === Number(process.env.INTERFERE_OPEN_INDEX || 1)) replaceFd = fd;
  return fd;
};
let targetOpens = 0;
let replaceFd = null;
// flash-sibling: 연 순간 만든 다른 신원 파일을 판독 핸들을 닫을 때 지운다(일시적 충돌).
const close = fs.closeSync;
fs.closeSync = function (fd, ...rest) {
  if (fd === targetFd && process.env.INTERFERE_REPORT) fs.writeFileSync(process.env.INTERFERE_REPORT, String(readBytes));
  const result = close.call(this, fd, ...rest);
  if (mode === 'flash-sibling' && fd === targetFd) { targetFd = null; fs.rmSync(sibling(process.env.INTERFERE_FILE), { force: true }); }
  return result;
};
const read = fs.readSync;
// grow-big: 연 뒤 첫 판독 직전에 상한보다 훨씬 크게 키우고, 그 핸들에서 실제로 읽은 양을 INTERFERE_REPORT에 남긴다.
let readBytes = 0;
fs.readSync = function (...args) {
  if (!done && mode === 'read-replace' && args[0] === replaceFd) {
    done = true;
    const before = fs.lstatSync(process.env.INTERFERE_FILE, { bigint: true });
    fs.renameSync(process.env.INTERFERE_FILE, process.env.INTERFERE_FILE + '.old');
    fs.writeFileSync(process.env.INTERFERE_FILE, process.env.INTERFERE_TEXT);
    recordChanged(before);
  }
  if (!done && mode === 'grow-big' && args[0] === targetFd) {
    done = true;
    fs.appendFileSync(process.env.INTERFERE_FILE, Buffer.alloc(10000, 0x20));
  }
  const count = read.apply(this, args);
  if (args[0] === targetFd) readBytes += count;
  // read-rewrite: file의 INTERFERE_OPEN_INDEX번째 열기에서 처음 읽은 직후 같은 파일 번호·크기로 덮어쓰고 수정 시각을 되돌린다.
  // 덮어쓰기 전후로 달라진 값(장치·파일 번호, 크기, 수정 시각, 변경 시각)의 이름을 INTERFERE_META에 남긴다.
  if (!done && mode === 'read-rewrite' && args[0] === replaceFd && count > 0) {
    done = true;
    const before = fs.lstatSync(process.env.INTERFERE_FILE, { bigint: true });
    sameMetadata(process.env.INTERFERE_FILE, process.env.INTERFERE_TEXT);
    const after = fs.lstatSync(process.env.INTERFERE_FILE, { bigint: true });
    fs.writeFileSync(process.env.INTERFERE_META, JSON.stringify(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].filter(key => before[key] !== after[key])));
  }
  if (!done && mode === 'grow' && args[0] === targetFd && count > 0) {
    done = true;
    fs.appendFileSync(process.env.INTERFERE_FILE, ' ');
  }
  // read-grow: file의 INTERFERE_OPEN_INDEX번째 열기에서 처음 읽은 직후 1바이트를 덧붙이고 달라진 값을 남긴다.
  if (!done && mode === 'read-grow' && args[0] === replaceFd && count > 0) {
    done = true;
    const before = fs.lstatSync(process.env.INTERFERE_FILE, { bigint: true });
    fs.appendFileSync(process.env.INTERFERE_FILE, ' ');
    recordChanged(before);
  }
  return count;
};
syncBuiltinESMExports();
`);
  // flash-sibling은 폴더 항목을 만들었다 지운다. 시각 해상도가 낮은 파일 시스템에서도 폴더 수정 시각이 달라지도록 먼저 과거로 둔다.
  if (mode === 'flash-sibling') {
    const past = new Date(Date.UTC(2000, 0, 1));
    fs.utimesSync(path.dirname(file), past, past);
  }
  // 간섭 모드마다 실제로 바꾸는 경로만 비교에서 뺀다. 훅 폴더와 관측 파일(INTERFERE_META·INTERFERE_REPORT)도 뺀다.
  // 나머지 격리 자료(같은 공간의 다른 파일·.memory·공통 저장소 포함)는 판별 전후로 모두 같아야 한다. 표에 없는 모드는 테스트 오류다.
  const workspace = extraEnv.INTERFERE_WORKSPACE || path.dirname(path.dirname(path.dirname(file)));
  const parent = path.dirname(file);
  const other = path.join(parent, path.basename(file) === 'registry.json' ? 'identity.json' : 'registry.json');
  const control = path.join(workspace, '.memory', 'worktrees');
  const memory = path.join(workspace, '.memory');
  const changed = {
    // 파일 하나를 고치거나 같은 내용의 새 파일로 바꾼다.
    'replace-file': [file], grow: [file], 'grow-big': [file], 'read-grow': [file], 'read-rewrite': [file], 'swap-git': [file], 'final-git-file': [file],
    'policy-project': [file], 'policy-content': [file], 'final-project': [file], 'final-content': [file],
    'config-replace': [file], 'config-rewrite': [file],
    // 파일을 .old로 옮기고 그 자리에 다른 파일을 둔다.
    'read-replace': [file, file + '.old'],
    // 폴더를 .old로 옮기고 같은 파일(하드 링크)로 새 폴더를 만든다. 새 폴더의 내용은 그대로 비교한다.
    'replace-parent': [parent + '.old'], 'replace-folder': [parent + '.old'], 'final-folder': [parent + '.old'],
    // 같은 폴더에 다른 신원 파일이나 잠금 파일을 만든다(flash-sibling은 만들었다 지운다).
    'add-sibling': [other], 'flash-sibling': [other], 'late-sibling': [other], 'final-sibling': [other],
    'final-lock': [path.join(parent, 'writer.lock')], 'first-lock': [path.join(control, 'writer.lock')],
    // 폴더를 옮기거나 다른 폴더로 바꾼다. 이 모드만 폴더 전체를 뺀다.
    'first-remove-control': [control, control + '.gone'],
    'swap-memory': [memory, memory + '.away'],
    'swap-top': [workspace, workspace + '.away'],
  };
  // 파일을 바꾸지 않고 조회 실패나 Git 출력만 바꾸는 모드다.
  const unchanged = ['record-opens', 'final-lstat-error', 'lstat-fail', 'readdir-fail', 'realpath-fail', 'first-git-fail-lstat', 'final-git-fail', 'final-git-garbage',
    'location-crlf', 'location-blank', 'location-empty', 'list-bom', 'list-stray', 'list-cut'];
  assert(Object.hasOwn(changed, mode) || unchanged.includes(mode), 'unknown interference mode: ' + mode);
  const allowChange = [folder, extraEnv.INTERFERE_META, extraEnv.INTERFERE_REPORT, ...(changed[mode] ?? [])];
  try {
    return inspectWith(helperSource, target, ['inspect'], {
      node: ['--import', pathToFileURL(hook).href],
      env: { ...fx.env, INTERFERE_FILE: file, INTERFERE_MODE: mode, ...extraEnv },
      allowChange,
    });
  } finally {
    fs.rmSync(folder, { recursive: true });
  }
}

/** 간섭으로 바뀐 루트 제어 폴더를 되돌린다. */
function restoreControl(original) {
  const control = fx.control(fx.root);
  if (fs.existsSync(control + '.old')) {
    fs.rmSync(control, { recursive: true });
    fs.renameSync(control + '.old', control);
  }
  fs.rmSync(path.join(control, 'identity.json'), { force: true });
  fs.writeFileSync(registryFile(), original);
}

/** 간섭으로 바뀐 공간의 제어 폴더를 되돌린다. 고른 신원 파일 말고는 남기지 않는다. */
function restoreSpaceControl(space, name, original) {
  const control = fx.control(space);
  if (fs.existsSync(control + '.old')) {
    fs.rmSync(control, { recursive: true });
    fs.renameSync(control + '.old', control);
  }
  for (const other of fs.readdirSync(control)) if (other !== name) fs.rmSync(path.join(control, other), { force: true });
  fs.writeFileSync(path.join(control, name), original);
}

const unreadable = { exit: 2, mode: 'blocked', rootId: null, workspaceId: null, reason: 'unreadable-control' };
const gitError = { exit: 2, mode: 'blocked', rootId: null, workspaceId: null, reason: 'git-error' };

test('control files replaced or changed while being read are read errors', () => {
  const original = fs.readFileSync(registryFile());
  // 세 역할이 읽는 루트 registry와, 참여 공간이 읽는 자기 identity를 각각 읽는 동안 바꾼다.
  for (const target of [fx.root, fx.worker, fx.integration]) {
    for (const mode of ['replace-file', 'replace-parent', 'grow']) {
      try { assert.deepEqual(inspectInterfered(target, registryFile(), mode), unreadable, mode + ' ' + target); }
      finally { restoreSpaceControl(fx.root, 'registry.json', original); }
    }
  }
  for (const space of [fx.worker, fx.integration]) {
    const own = path.join(fx.control(space), 'identity.json');
    const ownOriginal = fs.readFileSync(own);
    for (const mode of ['replace-file', 'replace-parent', 'grow']) {
      try { assert.deepEqual(inspectInterfered(space, own, mode), unreadable, mode + ' ' + own); }
      finally { restoreSpaceControl(space, 'identity.json', ownOriginal); }
    }
  }
  assert.equal(inspect(fx.root).mode, 'root');
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

test('a control folder replaced after it is chosen or a second identity file appearing before the answer is a read error', () => {
  const original = fs.readFileSync(registryFile());
  // 로컬 보호 검사 중 루트 제어 폴더가 교체되거나, 루트 registry를 읽는 동안 다른 신원 파일이 생기면 세 역할 모두 승인하지 않는다.
  for (const target of [fx.root, fx.worker, fx.integration]) {
    for (const mode of ['replace-folder', 'add-sibling', 'flash-sibling', 'late-sibling']) {
      try { assert.deepEqual(inspectInterfered(target, registryFile(), mode), unreadable, mode + ' ' + target); }
      finally { restoreControl(original); }
    }
  }
  // 참여 공간 자신의 identity를 읽는 동안 registry가 생기거나 생겼다 사라지는 경우.
  for (const space of [fx.worker, fx.integration]) {
    const own = path.join(fx.control(space), 'identity.json');
    for (const mode of ['add-sibling', 'flash-sibling', 'late-sibling']) {
      try { assert.deepEqual(inspectInterfered(space, own, mode), unreadable, mode + ' ' + own); }
      finally { fs.rmSync(path.join(fx.control(space), 'registry.json'), { force: true }); }
    }
  }
  assert.equal(inspect(fx.root).mode, 'root');
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

test('control changes left in place until the last Git query are caught before the answer', () => {
  // Git 조회를 모두 마친 뒤 마지막으로 제어 기록을 확인한다. 마지막 Git 위치 재조회 때 생긴 변경도 남아 있으면 승인하지 않는다.
  const original = fs.readFileSync(registryFile());
  for (const target of [fx.root, fx.worker, fx.integration]) {
    for (const mode of ['final-sibling', 'final-lock', 'final-folder']) {
      try { assert.deepEqual(inspectInterfered(target, registryFile(), mode, { INTERFERE_WORKSPACE: fx.root }), unreadable, mode + ' ' + target); }
      finally { restoreSpaceControl(fx.root, 'registry.json', original); }
    }
  }
  for (const space of [fx.worker, fx.integration]) {
    const own = path.join(fx.control(space), 'identity.json');
    const ownOriginal = fs.readFileSync(own);
    for (const mode of ['final-sibling', 'final-lock', 'final-folder']) {
      try { assert.deepEqual(inspectInterfered(space, own, mode, { INTERFERE_WORKSPACE: space }), unreadable, mode + ' ' + own); }
      finally { restoreSpaceControl(space, 'identity.json', ownOriginal); }
    }
  }
  assert.equal(inspect(fx.root).mode, 'root');
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

test('a share exception added to project.md after the policy check is caught before the answer', () => {
  const declared = '# Project Profile\n\n## Memory Share Exceptions\n- .memory/decisions/\n';
  const none = '# Project Profile\n\n## Memory Share Exceptions\n- 없음\n';
  // 정책 검사 직후(ignore 조회 때)와 마지막 Git 위치 재조회 때, 입력 자신과 조회한 루트의 project.md에 선언을 넣는다.
  const cases = [[fx.root, fx.root], [fx.worker, fx.worker], [fx.worker, fx.root], [fx.integration, fx.integration], [fx.integration, fx.root]];
  for (const before of [null, none]) {
    for (const [target, owner] of cases) {
      const profile = path.join(owner, '.memory', 'project.md');
      for (const mode of ['policy-project', 'final-project']) {
        if (before !== null) fs.writeFileSync(profile, before);
        try {
          assert.deepEqual(inspectInterfered(target, profile, mode, { INTERFERE_WORKSPACE: owner, INTERFERE_TEXT: declared }),
            unreadable, [mode, target, owner, before === null ? 'new' : 'changed'].join(' '));
        } finally { fs.rmSync(profile, { force: true }); }
      }
    }
  }
  assert.equal(inspect(fx.root).mode, 'root');
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

test('content changed with the same size and modification time is caught before the answer', () => {
  // 크기와 수정 시각을 그대로 두고 내용만 바꾸면 파일 지문으로는 같아 보이므로 읽은 내용의 지문으로 본다.
  const time = Math.floor(Date.now() / 1000) - 3600;
  const swapId = text => text.replace(fx.workerId, fx.workerId.split('').reverse().join(''));
  const runs = [];
  const original = fs.readFileSync(registryFile(), 'utf8');
  for (const target of [fx.root, fx.worker, fx.integration]) runs.push([target, registryFile(), original, swapId(original), fx.root]);
  for (const space of [fx.worker, fx.integration]) {
    const own = path.join(fx.control(space), 'identity.json');
    const text = fs.readFileSync(own, 'utf8');
    runs.push([space, own, text, text.replace(fx.rootId, fx.rootId.split('').reverse().join('')), space]);
  }
  for (const [target, file, before, after, owner] of runs) {
    assert.notEqual(after, before);
    assert.equal(Buffer.byteLength(after), Buffer.byteLength(before));
    try {
      fs.utimesSync(file, time, time);
      assert.deepEqual(inspectInterfered(target, file, 'final-content', { INTERFERE_WORKSPACE: owner, INTERFERE_TEXT: after, INTERFERE_MTIME: String(time) }),
        unreadable, 'final-content ' + target + ' ' + file);
    } finally { fs.writeFileSync(file, before); }
  }
  // project.md의 값 없음 선언을 같은 길이의 선언으로 바꾼다(정책 검사 직후와 마지막 Git 위치 재조회 때).
  const none = '# Project Profile\n\n## Memory Share Exceptions\n- none\n';
  const declared = '# Project Profile\n\n## Memory Share Exceptions\n- nope\n';
  for (const [target, owner] of [[fx.root, fx.root], [fx.worker, fx.worker], [fx.integration, fx.integration], [fx.worker, fx.root], [fx.integration, fx.root]]) {
    const profile = path.join(owner, '.memory', 'project.md');
    for (const mode of ['policy-content', 'final-content']) {
      try {
        fs.writeFileSync(profile, none);
        fs.utimesSync(profile, time, time);
        assert.deepEqual(inspectInterfered(target, profile, mode, { INTERFERE_WORKSPACE: owner, INTERFERE_TEXT: declared, INTERFERE_MTIME: String(time) }),
          unreadable, [mode, target, owner].join(' '));
      } finally { fs.rmSync(profile, { force: true }); }
    }
  }
  assert.equal(inspect(fx.root).mode, 'root');
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

/** 숨김 .git도 쓸 수 있게 연 채로 내용을 되돌린다. */
function restoreText(file, text) {
  const fd = fs.openSync(file, 'r+');
  try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, text, 0); }
  finally { fs.closeSync(fd); }
}

test('content rewritten in place while it is read, keeping size and modification time, is a read error', t => {
  // 처음 읽은 직후 같은 길이로 덮어쓰고 수정 시각을 되돌린다. 마지막 판독(두 번째 열기)은 고정한 지문과 같은 바이트를 읽었으므로
  // 판독 중 변경은 변경 시각 대조(연 핸들의 판독 전후와 판독 뒤 경로가 함께 본다)로만 잡힌다. 간섭 전후로 네 값(장치·파일 번호,
  // 크기, 수정 시각, 변경 시각)이 모두 같게 보고되는 사례는 D20의 판정 대상이 아니므로 판정하지 않고 알린다. 변경 시각이 바뀌는
  // 파일시스템에서는 모든 사례를 판정한다. 크기가 바뀌는 판독 중 변경(grow)은 앞 회귀가 언제나 판정한다.
  const meta = path.join(fx.base, 'read-rewrite-meta.json');
  const unjudged = [];
  let judged = 0;
  const time = Math.floor(Date.now() / 1000) - 3600;
  const reverse = value => value.split('').reverse().join('');
  const registryText = fs.readFileSync(registryFile(), 'utf8');
  const runs = [];
  for (const target of [fx.root, fx.worker, fx.integration]) {
    runs.push([target, registryFile(), registryText, registryText.replace(fx.workerId, reverse(fx.workerId)), unreadable, target === fx.root ? ['1', '2'] : ['2']]);
  }
  for (const space of [fx.worker, fx.integration]) {
    const own = path.join(fx.control(space), 'identity.json');
    const text = fs.readFileSync(own, 'utf8');
    runs.push([space, own, text, text.replace(fx.rootId, reverse(fx.rootId)), unreadable, ['2']]);
    const dotGit = path.join(space, '.git');
    const link = fs.readFileSync(dotGit, 'utf8');
    runs.push([space, dotGit, link, link.replace(path.basename(space) + '\n', reverse(path.basename(space)) + '\n'), gitError, ['1', '2']]);
  }
  const none = '# Project Profile\n\n## Memory Share Exceptions\n- none\n';
  const declared = '# Project Profile\n\n## Memory Share Exceptions\n- nope\n';
  for (const [target, owner] of [[fx.root, fx.root], [fx.worker, fx.worker], [fx.integration, fx.integration], [fx.worker, fx.root], [fx.integration, fx.root]]) {
    runs.push([target, path.join(owner, '.memory', 'project.md'), none, declared, unreadable, ['2'], true]);
  }
  for (const [target, file, before, after, expected, indexes, created] of runs) {
    assert.notEqual(after, before);
    assert.equal(Buffer.byteLength(after), Buffer.byteLength(before));
    for (const index of indexes) {
      try {
        if (created) fs.writeFileSync(file, before);
        fs.utimesSync(file, time, time);
        const label = ['read-rewrite', index, target, file].join(' ');
        fs.rmSync(meta, { force: true });
        const result = inspectInterfered(target, file, 'read-rewrite',
          { INTERFERE_OPEN_INDEX: index, INTERFERE_TEXT: after, INTERFERE_MTIME: String(time), INTERFERE_META: meta });
        assert(fs.existsSync(meta), '간섭이 일어나지 않음: ' + label);
        const changed = JSON.parse(fs.readFileSync(meta, 'utf8'));
        if (changed.length) {
          judged++;
          assert.deepEqual(result, expected, label + ' (' + changed.join(',') + ')');
        } else unjudged.push(label);
      } finally {
        if (created) fs.rmSync(file, { force: true });
        else restoreText(file, before);
      }
    }
  }
  fs.rmSync(meta, { force: true });
  if (unjudged.length) t.diagnostic('네 값이 모두 같게 보고되어 판정하지 않은 사례(D20): ' + unjudged.join('; '));
  if (!judged) t.skip('이 파일시스템은 같은 크기 덮어쓰기에서 네 값을 모두 같게 보고한다(D20 판정 대상 아님)');
  assert.equal(inspect(fx.root).mode, 'root');
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

test('every control and Git admin file the helper reads is checked for changes made while it is read, in every observed role and read', t => {
  // 판독 중 변경(D20·D27)의 역할별 주입(Validation AC2)을 관측으로 정한다. 공간 상태마다 정상 판별에서 도우미가 실제로 연 파일과
  // 그 순번을 기록하고, 기록한 판독마다 세 가지 변경을 하나씩 주입한다: 같은 내용의 다른 파일로 교체(파일 번호), 1바이트 덧붙임(크기),
  // 같은 바이트로 제자리 재작성하고 수정 시각 복원(변경 시각). 직접 판독 대상은 신원 파일·project.md·.git 파일·gitdir 기록뿐이므로
  // 그 밖의 파일을 열면 이 표에 없는 판독이라 실패한다. 재작성에서 네 값이 모두 같게 보고된 사례는 판정하지 않고 알린다(D20).
  const directNames = ['registry.json', 'identity.json', 'project.md', '.git', 'gitdir'];
  const expectedFor = file => ['.git', 'gitdir'].includes(path.basename(file)) ? gitError : unreadable;
  const inside = file => file.toLowerCase().startsWith(fx.base.toLowerCase() + path.sep);
  const profile = '# Project Profile\n\n## Memory Share Exceptions\n- none\n';
  const profiles = [fx.root, fx.worker, fx.integration, fx.plain].map(space => path.join(space, '.memory', 'project.md'));
  // 연결 작업 트리(plain)를 루트로 삼은 별도 등록과, 그 루트를 가리키는 worker·integration 신원이다.
  const plainRootId = id(), batchId = id(), workerId = id(), integrationId = id();
  const [, workerSpace, integrationSpace] = fx.registry.batches[0].spaces;
  const plainRegistry = {
    version: 1, rootId: plainRootId, rootPath: fx.plain, commonDir: fx.registry.commonDir, repositoryId: fx.registry.repositoryId, generation: 0,
    batches: [{ batchId, spaces: [
      { workspaceId: workerId, role: 'worker', path: fx.worker, branch: workerSpace.branch },
      { workspaceId: integrationId, role: 'integration', path: fx.integration, branch: integrationSpace.branch },
    ] }],
  };
  const identityFiles = [fx.worker, fx.integration].map(space => path.join(fx.control(space), 'identity.json'));
  const identityTexts = identityFiles.map(file => fs.readFileSync(file));
  const linkedIdentities = [[workerId, 'worker'], [integrationId, 'integration']]
    .map(([workspaceId, role]) => json({ version: 1, rootId: plainRootId, rootPath: fx.plain, batchId, workspaceId, role }));
  /** 연결 루트 시나리오면 두 참여 공간의 신원을 연결 루트로, 아니면 원래 신원으로 둔다. */
  const useIdentities = linked => identityFiles.forEach((file, index) => fs.writeFileSync(file, linked ? linkedIdentities[index] : identityTexts[index]));
  const plainGit = path.join(fx.plain, '.git');
  const plainAdmin = path.join(fx.registry.commonDir, 'worktrees', path.basename(fx.plain), 'gitdir');
  const report = path.join(fx.base, 'matrix-opens.json');
  const meta = path.join(fx.base, 'matrix-meta.json');
  const time = Math.floor(Date.now() / 1000) - 3600;
  const scenarios = [
    { name: 'root', target: fx.root, linked: false, expected: { exit: 0, mode: 'root', rootId: fx.rootId, workspaceId: fx.rootId, reason: null } },
    { name: 'worker', target: fx.worker, linked: false, expected: { exit: 0, mode: 'worker', rootId: fx.rootId, workspaceId: fx.workerId, reason: null } },
    { name: 'integration', target: fx.integration, linked: false, expected: { exit: 0, mode: 'integration', rootId: fx.rootId, workspaceId: fx.integrationId, reason: null } },
    { name: 'linked root', target: fx.plain, linked: true, expected: { exit: 0, mode: 'root', rootId: plainRootId, workspaceId: plainRootId, reason: null } },
    { name: 'worker of a linked root', target: fx.worker, linked: true, expected: { exit: 0, mode: 'worker', rootId: plainRootId, workspaceId: workerId, reason: null } },
    { name: 'integration of a linked root', target: fx.integration, linked: true, expected: { exit: 0, mode: 'integration', rootId: plainRootId, workspaceId: integrationId, reason: null } },
  ];
  const matrix = [];
  const unjudged = [];
  let judged = 0;
  const profileOriginals = profiles.map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
  for (const file of profiles) write(file, profile);
  write(path.join(fx.control(fx.plain), 'registry.json'), json(plainRegistry));
  try {
    // 관측: 간섭 없이 판별하며 연 파일과 순번을 모은다.
    for (const scenario of scenarios) {
      useIdentities(scenario.linked);
      fs.rmSync(report, { force: true });
      const result = inspectInterfered(scenario.target, path.join(fx.base, 'matrix-none'), 'record-opens', { INTERFERE_REPORT: report });
      assert.deepEqual(result, scenario.expected, 'control ' + scenario.name);
      const reads = JSON.parse(fs.readFileSync(report, 'utf8')).map(entry => {
        const space = entry.indexOf(' ');
        return { kind: entry.slice(0, space), file: entry.slice(space + 1) };
      }).filter(entry => inside(entry.file));
      fs.rmSync(report);
      const seen = new Map();
      for (const { kind, file } of reads) {
        assert.equal(kind, 'open', 'a read without a held handle in ' + scenario.name + ': ' + file);
        assert(directNames.includes(path.basename(file)), 'a read outside the direct read table in ' + scenario.name + ': ' + file);
        const key = file.toLowerCase();
        const index = (seen.get(key) ?? 0) + 1;
        seen.set(key, index);
        matrix.push({ scenario, file, index });
      }
    }
    t.diagnostic('관측한 직접 판독 ' + matrix.length + '건: ' + scenarios.map(scenario => scenario.name + ' [' +
      matrix.filter(entry => entry.scenario === scenario).map(entry => path.relative(fx.base, entry.file) + '#' + entry.index).join(', ') + ']').join('; '));
    const has = (name, file, index) => matrix.some(entry => entry.scenario.name === name && entry.file.toLowerCase() === file.toLowerCase() && entry.index === index);
    for (const index of [1, 2]) {
      for (const name of directNames) assert(matrix.some(entry => path.basename(entry.file) === name && entry.index === index), 'observed ' + name + ' read ' + index);
      // 연결 루트의 .git·gitdir는 루트 자신과 두 참여 공간의 판별 모두에서 처음과 마지막에 읽는다.
      for (const name of ['linked root', 'worker of a linked root', 'integration of a linked root']) {
        assert(has(name, plainGit, index), name + ' reads the root .git ' + index);
        assert(has(name, plainAdmin, index), name + ' reads the root gitdir ' + index);
      }
    }
    // 주입: 관측한 판독마다 세 가지 변경을 하나씩 넣는다.
    for (const { scenario, file, index } of matrix) {
      useIdentities(scenario.linked);
      const original = fs.readFileSync(file);
      for (const kind of ['read-replace', 'read-grow', 'read-rewrite']) {
        const label = [scenario.name, kind, index, path.relative(fx.base, file)].join(' ');
        fs.rmSync(meta, { force: true });
        if (kind === 'read-rewrite') fs.utimesSync(file, time, time);
        let result;
        try {
          result = inspectInterfered(scenario.target, file, kind,
            { INTERFERE_OPEN_INDEX: String(index), INTERFERE_TEXT: original.toString('utf8'), INTERFERE_MTIME: String(time), INTERFERE_META: meta });
        } finally {
          if (fs.existsSync(file + '.old')) {
            fs.rmSync(file, { force: true });
            fs.renameSync(file + '.old', file);
          } else restoreText(file, original);
        }
        assert.deepEqual(fs.readFileSync(file), original, 'restored ' + label);
        assert(fs.existsSync(meta), '간섭이 일어나지 않음: ' + label);
        const changed = JSON.parse(fs.readFileSync(meta, 'utf8'));
        if (kind === 'read-replace') assert(changed.includes('ino'), 'replacement gives a new file: ' + label);
        if (kind === 'read-grow') assert(changed.includes('size'), 'growth changes the size: ' + label);
        if (changed.length) {
          judged++;
          assert.deepEqual(result, expectedFor(file), label + ' (' + changed.join(',') + ')');
        } else unjudged.push(label);
      }
    }
  } finally {
    useIdentities(false);
    fs.rmSync(meta, { force: true });
    fs.rmSync(report, { force: true });
    profiles.forEach((file, index) => {
      if (profileOriginals[index] === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, profileOriginals[index]);
    });
    fs.rmSync(path.join(fx.plain, '.memory'), { recursive: true, force: true });
  }
  t.diagnostic('주입 ' + matrix.length * 3 + '건 중 판정 ' + judged + '건');
  if (unjudged.length) t.diagnostic('네 값이 모두 같게 보고되어 판정하지 않은 사례(D20): ' + unjudged.join('; '));
  assert.equal(inspect(fx.root).mode, 'root');
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
  assert.equal(inspect(fx.plain).mode, 'single');
});

test('a control folder that disappears or changes during the first Git query is a read error, not single', () => {
  for (const space of [fx.root, fx.worker, fx.integration]) {
    const control = fx.control(space);
    for (const mode of ['first-remove-control', 'first-lock']) {
      try { assert.deepEqual(inspectInterfered(space, path.join(control, 'registry.json'), mode, { INTERFERE_WORKSPACE: space }), unreadable, mode + ' ' + space); }
      finally {
        if (fs.existsSync(control + '.gone')) fs.renameSync(control + '.gone', control);
        fs.rmSync(path.join(control, 'writer.lock'), { force: true });
      }
    }
    assert.equal(inspect(space).reason, null, space);
  }
});

test('a .git link of the input changed while the root is checked last is caught before the answer', () => {
  const asGitPath = value => value.replaceAll('\\', '/');
  const adminOf = space => path.join(fx.registry.commonDir, 'worktrees', path.basename(space));
  const notListed = { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason: 'workspace-not-listed' };
  const time = Math.floor(Date.now() / 1000) - 3600;
  for (const [space, other] of [[fx.worker, fx.integration], [fx.integration, fx.worker]]) {
    const dotGit = path.join(space, '.git');
    const original = fs.readFileSync(dotGit, 'utf8');
    // 다른 공간의 관리 폴더로 바꾸거나, 같은 길이의 다른 내용으로 바꾸고 수정 시각을 되돌린다.
    const sameLength = original.replace(path.basename(space) + '\n', path.basename(space).split('').reverse().join('') + '\n');
    assert.equal(Buffer.byteLength(sameLength), Buffer.byteLength(original));
    const cases = [
      ['final-git-file', { INTERFERE_TEXT: 'gitdir: ' + asGitPath(adminOf(other)) + '\n' }],
      ['final-content', { INTERFERE_TEXT: sameLength, INTERFERE_MTIME: String(time) }],
    ];
    for (const workspace of [space, fx.root]) {
      for (const [mode, extra] of cases) {
        try {
          if (mode === 'final-content') fs.utimesSync(dotGit, time, time);
          // 입력 자신의 마지막 재조회 때 없는 관리 폴더를 가리키게 하면 그 Git 조회가 실패한다(Git 판독 오류).
          const expected = mode === 'final-content' && workspace === space ? gitError : notListed;
          assert.deepEqual(inspectInterfered(space, dotGit, mode, { INTERFERE_WORKSPACE: workspace, ...extra }), expected, [mode, space, workspace].join(' '));
        } finally {
          const fd = fs.openSync(dotGit, 'r+');
          try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, original, 0); }
          finally { fs.closeSync(fd); }
        }
      }
    }
    // .git은 그대로 두고 그 공간의 Git 관리 기록(gitdir)만 마지막 위치 재조회 때 바꾸면, 재조회가 목록 대응을 다시 보아 막는다.
    const admin = path.join(adminOf(space), 'gitdir');
    const adminOriginal = fs.readFileSync(admin);
    try {
      assert.deepEqual(inspectInterfered(space, admin, 'final-git-file', { INTERFERE_WORKSPACE: space, INTERFERE_TEXT: asGitPath(path.join(fx.base, 'elsewhere', '.git')) + '\n' }),
        notListed, 'final admin record ' + space);
    } finally { fs.writeFileSync(admin, adminOriginal); }
    assert.equal(inspect(space).reason, null, space);
  }
});

test('a .git link replaced while it is read last, or that cannot be looked up last, is a Git read error', () => {
  const asGitPath = value => value.replaceAll('\\', '/');
  const adminOf = space => path.join(fx.registry.commonDir, 'worktrees', path.basename(space));
  for (const [space, other] of [[fx.worker, fx.integration], [fx.integration, fx.worker]]) {
    const dotGit = path.join(space, '.git');
    const original = fs.readFileSync(dotGit, 'utf8');
    // 첫 Git 조회 전 고정 때 한 번, 마지막 확인 때 한 번 연다. 각 판독 중 다른 관리 폴더를 가리키는 파일로 바꿔 둔다.
    // 첫 판독의 교체도 뒤의 정책 보류(목록 대응 등)에 가려지지 않고 Git 판독 오류다.
    for (const index of ['1', '2']) {
      try {
        assert.deepEqual(inspectInterfered(space, dotGit, 'read-replace', { INTERFERE_WORKSPACE: space, INTERFERE_OPEN_INDEX: index, INTERFERE_TEXT: 'gitdir: ' + asGitPath(adminOf(other)) + '\n' }),
          gitError, ['read-replace', index, space].join(' '));
      } finally {
        if (fs.existsSync(dotGit + '.old')) {
          fs.rmSync(dotGit, { force: true });
          fs.renameSync(dotGit + '.old', dotGit);
        }
      }
      assert.equal(fs.readFileSync(dotGit, 'utf8'), original);
    }
    assert.equal(inspect(space).reason, null, space);
  }
  // 입력과 조회한 루트의 마지막 .git 조회가 접근 오류로 실패하면 내부 오류가 아니라 Git 판독 오류다.
  // .git 파일은 판독 전 조회(첫 lstat)와 판독 뒤 경로 대조(두 번째 lstat)를 각각 실패시킨다.
  const cases = [[fx.root, fx.root, '0'], [fx.worker, fx.root, '0'], [fx.integration, fx.root, '0']];
  for (const space of [fx.worker, fx.integration]) cases.push([space, space, '0'], [space, space, '1']);
  for (const [target, workspace, skip] of cases) {
    assert.deepEqual(inspectInterfered(target, path.join(workspace, '.git'), 'final-lstat-error', { INTERFERE_WORKSPACE: workspace, INTERFERE_LSTAT_SKIP: skip }),
      gitError, [target, workspace, skip].join(' '));
  }
  // 제어 폴더가 없는 공간은 .git을 열거나 조회하지 않는다(기존 단일 흐름은 .git 판독에 기대지 않는다).
  assert.deepEqual(inspectObserved(fx.plain, path.join(fx.plain, '.git')),
    { result: { exit: 0, mode: 'single', rootId: null, workspaceId: null, reason: null }, hits: [] });
});

test('a space folder or its .memory replaced during the policy check is not read', () => {
  const declared = '# Project Profile\n\n## Memory Share Exceptions\n- .memory/decisions/\n';
  const report = path.join(fx.base, 'swap-opened.json');
  for (const [target, workspace] of [[fx.root, fx.root], [fx.worker, fx.root], [fx.integration, fx.root], [fx.worker, fx.worker]]) {
    for (const mode of ['swap-memory', 'swap-top']) {
      const moved = mode === 'swap-top' ? workspace : path.join(workspace, '.memory');
      try {
        assert.deepEqual(inspectInterfered(target, registryFile(), mode, { INTERFERE_WORKSPACE: workspace, INTERFERE_TEXT: declared, INTERFERE_REPORT: report }),
          unreadable, [mode, target, workspace].join(' '));
        // 바뀐 폴더 아래의 파일(다른 프로젝트의 project.md·registry)은 열거나 조회하지 않는다.
        assert.deepEqual(JSON.parse(fs.readFileSync(report, 'utf8')), [], [mode, target, workspace].join(' '));
      } finally {
        if (fs.existsSync(moved + '.away')) {
          fs.rmSync(moved, { recursive: true, force: true });
          fs.renameSync(moved + '.away', moved);
        }
        fs.rmSync(report, { force: true });
      }
    }
  }
  assert.equal(inspect(fx.root).mode, 'root');
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

test('a Git query that fails only when the location is checked again is a Git read error, not a hold', () => {
  for (const [target, workspace] of [[fx.root, fx.root], [fx.worker, fx.worker], [fx.worker, fx.root], [fx.integration, fx.integration], [fx.integration, fx.root]]) {
    for (const mode of ['final-git-fail', 'final-git-garbage']) {
      assert.deepEqual(inspectInterfered(target, registryFile(), mode, { INTERFERE_WORKSPACE: workspace }), gitError, [mode, target, workspace].join(' '));
    }
  }
  assert.equal(inspect(fx.worker).mode, 'worker');
});

test('Git admin records changed while being read are Git read errors and oversized ones are not trusted', () => {
  // worker와 integration 각자의 gitdir 기록을 도우미가 직접 읽는 동안 바꾼다(D27 직접 판독 대상, 역할별 주입).
  const report = path.join(fx.base, 'admin-read-bytes.txt');
  for (const space of [fx.worker, fx.integration]) {
    const admin = path.join(fx.registry.commonDir, 'worktrees', path.basename(space), 'gitdir');
    const original = fs.readFileSync(admin);
    try {
      for (const mode of ['replace-file', 'grow']) {
        try { assert.deepEqual(inspectInterfered(space, admin, mode), gitError, mode + ' ' + space); }
        finally { fs.writeFileSync(admin, original); }
      }
      // 연 뒤 크게 늘어나도 열었을 때의 크기에 한 바이트만 더 읽어 변경을 알아낸다.
      try {
        assert.deepEqual(inspectInterfered(space, admin, 'grow-big', { INTERFERE_REPORT: report }), gitError, 'grow-big ' + space);
        const bytes = Number(fs.readFileSync(report, 'utf8'));
        assert.equal(bytes, original.length + 1);
        assert(bytes <= 4097);
      } finally {
        fs.writeFileSync(admin, original);
        fs.rmSync(report, { force: true });
      }
      // 4 KiB를 넘는 기록은 그 공간의 등록으로 보지 않는다.
      fs.writeFileSync(admin, Buffer.concat([original, Buffer.alloc(5000, 0x20)]));
      expectStop(space, 'workspace-not-listed');
    } finally {
      fs.writeFileSync(admin, original);
    }
  }
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

test('the Git admin record of a root registered as a linked worktree changed while being read is a Git read error for the root and its space', () => {
  // plain(연결 작업 트리)을 루트로 삼은 별도 등록을 만들고 worker의 신원을 잠시 그쪽으로 바꾼다.
  // 루트 자신의 판별과, 참여 공간이 그 루트를 확인할 때 도우미가 루트의 gitdir 기록을 직접 읽는 동안 바꾼다.
  const plainRootId = id(), batchId = id(), workerId = id();
  const workerBranch = fx.registry.batches[0].spaces[1].branch;
  const plainRegistry = {
    version: 1, rootId: plainRootId, rootPath: fx.plain, commonDir: fx.registry.commonDir, repositoryId: fx.registry.repositoryId, generation: 0,
    batches: [{ batchId, spaces: [{ workspaceId: workerId, role: 'worker', path: fx.worker, branch: workerBranch }] }],
  };
  const identityFile = path.join(fx.control(fx.worker), 'identity.json');
  const admin = path.join(fx.registry.commonDir, 'worktrees', path.basename(fx.plain), 'gitdir');
  const original = fs.readFileSync(admin);
  const memory = path.join(fx.plain, '.memory');
  write(path.join(fx.control(fx.plain), 'registry.json'), json(plainRegistry));
  try {
    withFile(identityFile, json({ version: 1, rootId: plainRootId, rootPath: fx.plain, batchId, workspaceId: workerId, role: 'worker' }), () => {
      // 대조군: 간섭이 없으면 연결 작업 트리 루트와 그 참여 공간이 정상이다.
      assert.deepEqual(inspect(fx.plain), { exit: 0, mode: 'root', rootId: plainRootId, workspaceId: plainRootId, reason: null });
      assert.deepEqual(inspect(fx.worker), { exit: 0, mode: 'worker', rootId: plainRootId, workspaceId: workerId, reason: null });
      for (const target of [fx.plain, fx.worker]) {
        for (const mode of ['replace-file', 'grow']) {
          try { assert.deepEqual(inspectInterfered(target, admin, mode), gitError, mode + ' ' + target); }
          finally { fs.writeFileSync(admin, original); }
        }
      }
    });
  } finally {
    fs.writeFileSync(admin, original);
    fs.rmSync(memory, { recursive: true, force: true });
  }
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.plain).mode, 'single');
});

test('an identity file whose real name differs only in case is not trusted, even where Git ignore is case-sensitive', () => {
  const control = fx.control(fx.root);
  const lower = path.join(control, 'registry.json'), upper = path.join(control, 'REGISTRY.JSON'), step = path.join(control, 'registry.step');
  const folds = aliasExists(lower);
  const toUpper = () => { fs.renameSync(lower, step); fs.renameSync(step, upper); };
  const toLower = () => { if (fs.readdirSync(control).includes('REGISTRY.JSON')) { fs.renameSync(upper, step); fs.renameSync(step, lower); } };
  toUpper();
  try {
    // 대소문자를 무시하는 파일시스템에서는 다른 표기의 파일이 열리므로 별칭이다. 구분하는 곳에서는 신원 파일이 없다.
    expectStop(fx.root, folds ? 'path-alias' : 'control-incomplete');
    for (const target of [fx.worker, fx.integration]) expectStop(target, folds ? 'path-alias' : 'root-unavailable');
  } finally {
    toLower();
  }
  if (!folds) return;
  // Git ignore가 대소문자를 구분하고 소문자 이름만 제외해도, 다른 표기의 실제 파일은 그 판정으로 보호되지 않는다.
  const config = spawnSync('git', ['config', '--local', '--get', 'core.ignorecase'], { cwd: fx.root, env: fx.env, encoding: 'utf8', windowsHide: true });
  const previous = config.status === 0 ? config.stdout.trim() : null;
  fx.git(fx.root, 'config', '--local', 'core.ignorecase', 'false');
  try {
    withFile(path.join(fx.root, '.gitignore'), '/.memory/worktrees/registry.json\n', () => {
      assert.equal(inspect(fx.root).mode, 'root');
      toUpper();
      try { expectStop(fx.root, 'path-alias'); }
      finally { toLower(); }
    });
  } finally {
    if (previous === null) fx.git(fx.root, 'config', '--local', '--unset', 'core.ignorecase');
    else fx.git(fx.root, 'config', '--local', 'core.ignorecase', previous);
  }
  assert.equal(inspect(fx.root).mode, 'root');
});

test('a space whose .git uses the Git admin folder of another listed space is held, and such a root is not read', () => {
  const asGitPath = value => value.replaceAll('\\', '/');
  // Git이 숨김으로 둔 .git 파일은 새로 만들 수 없어(Windows EPERM) 연 채로 내용만 바꾼다.
  const rewrite = (file, bytes) => {
    const fd = fs.openSync(file, 'r+');
    try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, bytes, 0, bytes.length, 0); }
    finally { fs.closeSync(fd); }
  };
  const adminOf = space => path.join(fx.registry.commonDir, 'worktrees', path.basename(space));
  const dotGit = path.join(fx.worker, '.git');
  const workerGit = fs.readFileSync(dotGit);
  try {
    // integration의 관리 폴더(HEAD·index)를 쓰는 worker, 주 작업 트리의 관리 폴더(공통 저장소)를 쓰는 worker.
    for (const admin of [adminOf(fx.integration), fx.registry.commonDir]) {
      rewrite(dotGit, Buffer.from('gitdir: ' + asGitPath(admin) + '\n'));
      expectStop(fx.worker, 'workspace-not-listed');
    }
  } finally {
    rewrite(dotGit, workerGit);
  }
  assert.equal(inspect(fx.worker).mode, 'worker');

  // 루트 쪽: plain을 루트로 삼은 등록에서 plain의 .git이 integration의 관리 폴더를 쓰면 그 루트를 믿지 않고 기록도 열지 않는다.
  const plainRootId = id(), batchId = id(), workerId = id();
  const workerBranch = fx.registry.batches[0].spaces[1].branch;
  const plainRegistry = {
    version: 1, rootId: plainRootId, rootPath: fx.plain, commonDir: fx.registry.commonDir, repositoryId: fx.registry.repositoryId, generation: 0,
    batches: [{ batchId, spaces: [{ workspaceId: workerId, role: 'worker', path: fx.worker, branch: workerBranch }] }],
  };
  const identityFile = path.join(fx.control(fx.worker), 'identity.json');
  const plainDotGit = path.join(fx.plain, '.git');
  const plainGit = fs.readFileSync(plainDotGit);
  const memory = path.join(fx.plain, '.memory');
  write(path.join(fx.control(fx.plain), 'registry.json'), json(plainRegistry));
  try {
    // 판별 중(ignore 검사 때) 루트의 .git이 다른 공간의 관리 폴더로 바뀌면, 루트 자신의 판별도 그 루트를 쓰는 worker도 승인하지 않는다.
    const swap = { INTERFERE_WORKSPACE: fx.plain, INTERFERE_TEXT: 'gitdir: ' + asGitPath(adminOf(fx.integration)) + '\n' };
    assert.equal(inspect(fx.plain).mode, 'root');
    try {
      assert.deepEqual(inspectInterfered(fx.plain, plainDotGit, 'swap-git', swap), { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason: 'workspace-not-listed' });
    } finally { rewrite(plainDotGit, plainGit); }
    withFile(identityFile, json({ version: 1, rootId: plainRootId, rootPath: fx.plain, batchId, workspaceId: workerId, role: 'worker' }), () => {
      assert.equal(inspect(fx.worker).mode, 'worker');
      try {
        assert.deepEqual(inspectInterfered(fx.worker, plainDotGit, 'swap-git', swap), { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason: 'root-mismatch' });
      } finally { rewrite(plainDotGit, plainGit); }
      assert.equal(inspect(fx.worker).mode, 'worker');
      rewrite(plainDotGit, Buffer.from('gitdir: ' + asGitPath(adminOf(fx.integration)) + '\n'));
      const crossed = inspectObserved(fx.worker, memory);
      assert.deepEqual(crossed.result, { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason: 'root-mismatch' });
      assert.deepEqual(crossed.hits, []);
    });
  } finally {
    rewrite(plainDotGit, plainGit);
    fs.rmSync(memory, { recursive: true, force: true });
  }
  assert.equal(inspect(fx.worker).mode, 'worker');
});

test('a root path through a .memory or .git folder is held before any part of it is looked up', () => {
  // 추가 방어 회귀(보장 아님): 목록과 identity가 같은 다른 프로젝트의 제어·관리 폴더 아래 경로를 루트로 가리켜도 그 프로젝트 안을 조회하지 않는다.
  const other = path.join(fx.base, 'nested-other');
  fs.mkdirSync(path.join(other, '.memory', 'worktrees'), { recursive: true });
  fs.mkdirSync(path.join(other, '.git'));
  const holder = path.join(fx.base, 'nest-holder');
  const nest = path.join(holder, 'nest');
  fs.mkdirSync(holder);
  fx.git(fx.root, 'worktree', 'add', '-q', '-b', 'nest', nest);
  const gitdirFile = path.join(fx.registry.commonDir, 'worktrees', 'nest', 'gitdir');
  const gitdirBefore = fs.readFileSync(gitdirFile);
  const identityFile = path.join(fx.control(fx.plain), 'identity.json');
  const cases = [[['.memory', 'worktrees', 'old-root'], 'root-mismatch'], [['.MEMORY', 'worktrees', 'old-root'], 'root-mismatch'], [['.git', 'worktrees', 'old-root'], 'root-mismatch']];
  if (process.platform === 'win32') {
    cases.push([['.memory.', 'worktrees', 'old-root'], 'root-mismatch'], [['MEMORY~1', 'worktrees', 'old-root'], 'path-alias'],
      [['.memory::$INDEX_ALLOCATION', 'worktrees', 'old-root'], 'path-alias']);
  }
  try {
    for (const [parts, reason] of cases) {
      const candidate = path.join(other, ...parts);
      fs.writeFileSync(gitdirFile, candidate.replaceAll('\\', '/') + '/.git\n');
      withFile(identityFile, json({ version: 1, rootId: id(), rootPath: candidate, batchId: id(), workspaceId: id(), role: 'worker' }), () => {
        const observed = inspectObserved(fx.plain, other);
        assert.deepEqual(observed.result, { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason }, parts.join('/'));
        assert.deepEqual(observed.hits, [], parts.join('/'));
      });
    }
  } finally {
    fs.writeFileSync(gitdirFile, gitdirBefore);
    fx.git(fx.root, 'worktree', 'remove', '--force', nest);
    fx.git(fx.root, 'branch', '-q', '-D', 'nest');
    fs.rmSync(holder, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(path.join(fx.plain, '.memory'), { recursive: true, force: true });
  }
  // 정상 대조군: 등록된 루트는 그대로 읽는다.
  assert.equal(inspect(fx.worker).mode, 'worker');
});

test('a root path through ordinary folders of another project never reaches its control folder or Git admin data', () => {
  // 추가 방어 회귀(보장 아님): 루트 후보 경로의 구성 요소 확인은 다른 프로젝트 안의 일반 폴더를 지난다.
  // 지금 구현은 그 프로젝트의 제어 폴더·Git 관리 정보와 후보 폴더 안의 제어 폴더를 소속 확인 전에 조회하지 않는다.
  const other = path.join(fx.base, 'plain-other');
  fs.mkdirSync(path.join(other, '.memory', 'worktrees'), { recursive: true });
  fs.mkdirSync(path.join(other, 'src'));
  fx.git(other, 'init', '-q');
  const holder = path.join(fx.base, 'plain-holder');
  const nest = path.join(holder, 'nest');
  fs.mkdirSync(holder);
  fx.git(fx.root, 'worktree', 'add', '-q', '-b', 'plain-nest', nest);
  const gitdirFile = path.join(fx.registry.commonDir, 'worktrees', 'nest', 'gitdir');
  const gitdirBefore = fs.readFileSync(gitdirFile);
  const identityFile = path.join(fx.control(fx.plain), 'identity.json');
  const candidate = path.join(other, 'src', 'old-root');
  try {
    for (const [exists, reason] of [[false, 'root-unavailable'], [true, 'root-mismatch']]) {
      if (exists) fs.mkdirSync(path.join(candidate, '.memory', 'worktrees'), { recursive: true });
      fs.writeFileSync(gitdirFile, candidate.replaceAll('\\', '/') + '/.git\n');
      withFile(identityFile, json({ version: 1, rootId: id(), rootPath: candidate, batchId: id(), workspaceId: id(), role: 'worker' }), () => {
        for (const watched of [path.join(other, '.memory'), path.join(other, '.git'), path.join(candidate, '.memory')]) {
          const observed = inspectObserved(fx.plain, watched);
          const label = (exists ? 'existing ' : 'missing ') + path.relative(other, watched);
          assert.deepEqual(observed.result, { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason }, label);
          assert.deepEqual(observed.hits, [], label);
        }
        // 이 사례가 실제로 그 프로젝트의 일반 폴더를 지나 구성 요소를 확인하는지 본다.
        assert.notDeepEqual(inspectObserved(fx.plain, path.join(other, 'src')).hits, [], exists ? 'existing src' : 'missing src');
      });
    }
  } finally {
    fs.writeFileSync(gitdirFile, gitdirBefore);
    fx.git(fx.root, 'worktree', 'remove', '--force', nest);
    fx.git(fx.root, 'branch', '-q', '-D', 'plain-nest');
    fs.rmSync(holder, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(path.join(fx.plain, '.memory'), { recursive: true, force: true });
  }
  // 정상 대조군: 등록된 루트는 그대로 읽는다.
  assert.equal(inspect(fx.worker).mode, 'worker');
});

test('a Git worktree list must end its records and start every record with a worktree field', () => {
  const blocked = { exit: 2, mode: 'blocked', rootId: null, workspaceId: null, reason: 'git-error' };
  const identityFile = path.join(fx.control(fx.worker), 'identity.json');
  for (const mode of ['list-bom', 'list-stray', 'list-cut']) {
    // 앞의 BOM은 주 작업 트리 레코드를 다른 레코드로 바꾸고, 끼운 레코드와 잘린 끝은 형식이 다르다. 모두 Git 판독 오류다.
    assert.deepEqual(inspectInterfered(fx.worker, identityFile, mode), blocked, 'worker ' + mode);
    assert.deepEqual(inspectInterfered(fx.root, registryFile(), mode), blocked, 'root ' + mode);
  }
  // 정상 대조군
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.root).mode, 'root');
});

test('Git location output keeps every character of each line and must be exactly three LF-terminated lines', () => {
  const identityFile = path.join(fx.control(fx.worker), 'identity.json');
  const blocked = (reason, exit) => ({ exit, mode: 'blocked', rootId: null, workspaceId: null, reason });
  for (const mode of ['location-crlf', 'location-blank', 'location-empty']) {
    // 입력 쪽: 끝의 CR이 남은 경로는 실제 경로로 풀리지 않고, 빈 줄이 끼거나 한 줄이 빈 출력은 형식이 다르다. 모두 Git 판독 오류다.
    assert.deepEqual(inspectInterfered(fx.worker, identityFile, mode), blocked('git-error', 2), 'worker ' + mode);
    assert.deepEqual(inspectInterfered(fx.root, registryFile(), mode), blocked('git-error', 2), 'root ' + mode);
  }
  // 루트 후보 쪽: 끝의 CR이 남으면 작업 루트가 글자 그대로 다르고, 빈 줄이 낀 출력은 Git 판독 오류다.
  assert.deepEqual(inspectInterfered(fx.worker, identityFile, 'location-crlf', { INTERFERE_WORKSPACE: fx.root }), blocked('root-mismatch', 1));
  assert.deepEqual(inspectInterfered(fx.worker, identityFile, 'location-blank', { INTERFERE_WORKSPACE: fx.root }), blocked('git-error', 2));
  assert.deepEqual(inspectInterfered(fx.worker, identityFile, 'location-empty', { INTERFERE_WORKSPACE: fx.root }), blocked('git-error', 2));
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.root).mode, 'root');
});

test('a Git admin gitdir record that starts with a BOM does not point back to the space', () => {
  const asGitPath = value => value.replaceAll('\\', '/');
  const rewrite = (file, bytes) => {
    const fd = fs.openSync(file, 'r+');
    try { fs.ftruncateSync(fd, 0); fs.writeSync(fd, bytes, 0, bytes.length, 0); }
    finally { fs.closeSync(fd); }
  };
  const admin = path.join(fx.registry.commonDir, 'worktrees', path.basename(fx.integration));
  const files = [path.join(fx.worker, '.git'), path.join(admin, 'gitdir'), path.join(admin, 'HEAD')];
  const before = files.map(file => fs.readFileSync(file));
  const workerBranch = fx.registry.batches[0].spaces[1].branch;
  const back = Buffer.from(asGitPath(path.join(fx.worker, '.git')) + '\n');
  try {
    // worker가 integration의 관리 폴더를 쓰고, 그 관리 폴더의 HEAD가 worker의 등록 브랜치를 가리킨다. worker의 원래 등록은 목록에 남는다.
    rewrite(files[0], Buffer.from('gitdir: ' + asGitPath(admin) + '\n'));
    rewrite(files[2], Buffer.from('ref: refs/heads/' + workerBranch + '\n'));
    // 대조군: 그 관리 폴더의 역방향 기록이 글자 그대로 worker를 가리키면 서로 가리키는 등록이다.
    rewrite(files[1], back);
    assert.equal(inspect(fx.worker).mode, 'worker');
    // 선두 BOM이 붙은 역방향 기록은 글자 그대로 같은 경로가 아니다.
    rewrite(files[1], Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), back]));
    expectStop(fx.worker, 'workspace-not-listed');
  } finally {
    files.forEach((file, index) => rewrite(file, before[index]));
  }
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

test('an identity that names a root outside its own Git worktree list is not trusted and that root is not read', () => {
  // 관측이 실제로 동작하는지: 정상 worker 판별은 등록된 루트를 읽는다.
  const allowed = inspectObserved(fx.worker, fx.root);
  assert.equal(allowed.result.mode, 'worker');
  assert(allowed.hits.includes('openSync') && allowed.hits.includes('git'), allowed.hits.join(','));

  const rootBefore = snapshot(fx.root);
  const file = path.join(fx.control(fx.other), 'identity.json');
  withFile(file, json(fx.identity(fx.workerId, 'worker')), () => {
    const refused = inspectObserved(fx.other, fx.root);
    assert.deepEqual(refused.result, { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason: 'root-not-listed' });
    assert.deepEqual(refused.hits, []);
  });
  fs.rmSync(path.join(fx.other, '.memory'), { recursive: true });
  assert.deepEqual(snapshot(fx.root), rootBefore);
});

test('a listed root path that is no longer the real root of this repository is not trusted', () => {
  const stale = path.join(path.dirname(fx.worker), 'stale');
  fx.git(fx.root, 'worktree', 'add', '-q', '-b', 'stale', stale);
  const staleId = id(), plainId = id(), staleBatch = id();
  const registry = {
    version: 1, rootId: staleId, rootPath: stale, commonDir: fx.registry.commonDir, repositoryId: fx.registry.repositoryId, generation: 0,
    batches: [{ batchId: staleBatch, spaces: [{ workspaceId: plainId, role: 'worker', path: fx.plain, branch: 'plain' }] }],
  };
  const identityFile = path.join(fx.control(fx.plain), 'identity.json');
  try {
    // Git 목록에는 남았지만 그 자리를 다른 저장소가 차지했다.
    fs.rmSync(stale, { recursive: true });
    fs.mkdirSync(stale);
    fx.git(stale, 'init', '-q');
    write(path.join(stale, '.gitignore'), '/.memory/\n');
    write(path.join(fx.control(stale), 'registry.json'), json(registry));
    withFile(identityFile, json({ version: 1, rootId: staleId, rootPath: stale, batchId: staleBatch, workspaceId: plainId, role: 'worker' }), () => {
      // 소속 확인을 위한 루트 자체의 Git 조회는 허용하되, 그 기록(.memory)은 열지 않는다.
      // 다른 프로젝트의 파일과 Git 기록(.git 포함)도 판별 전후로 그대로다.
      // 그 저장소의 .git도 소속을 대조하기 전에는 조회하거나 실제 경로로 풀지 않는다.
      const staleBefore = snapshot(stale);
      for (const inside of ['.memory', '.git']) {
        const foreign = inspectObserved(fx.plain, path.join(stale, inside));
        assert.deepEqual(foreign.result, { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason: 'foreign-repository' });
        assert.deepEqual(foreign.hits, [], inside);
      }
      assert.deepEqual(snapshot(stale), staleBefore);
      // Git 작업 트리가 아닌 일반 폴더로 바뀐 경우. Git 조회가 실패해도 그 안의 .git을 찾지 않는다.
      fs.rmSync(path.join(stale, '.git'), { recursive: true, force: true });
      const folderBefore = snapshot(stale);
      for (const inside of ['.memory', '.git']) {
        const plainFolder = inspectObserved(fx.plain, path.join(stale, inside));
        assert.deepEqual(plainFolder.result, { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason: 'root-mismatch' });
        assert.deepEqual(plainFolder.hits, [], inside);
      }
      assert.deepEqual(snapshot(stale), folderBefore);
    });
  } finally {
    fs.rmSync(stale, { recursive: true, force: true });
    fs.rmSync(path.join(fx.plain, '.memory'), { recursive: true, force: true });
    fx.git(fx.root, 'worktree', 'prune');
    fx.git(fx.root, 'branch', '-q', '-D', 'stale');
  }
});

test('a root listed only through a collapsed or linked Git path is not trusted and its records are not read', () => {
  // plain을 루트로 삼은 별도 등록을 만들고 worker의 신원을 잠시 그쪽으로 바꾼다.
  const plainRootId = id(), batchId = id(), workerId = id();
  const workerBranch = fx.registry.batches[0].spaces[1].branch;
  const plainRegistry = {
    version: 1, rootId: plainRootId, rootPath: fx.plain, commonDir: fx.registry.commonDir, repositoryId: fx.registry.repositoryId, generation: 0,
    batches: [{ batchId, spaces: [{ workspaceId: workerId, role: 'worker', path: fx.worker, branch: workerBranch }] }],
  };
  const identityFile = path.join(fx.control(fx.worker), 'identity.json');
  const admin = path.join(fx.registry.commonDir, 'worktrees', path.basename(fx.plain), 'gitdir');
  const adminBefore = fs.readFileSync(admin);
  const linkedSpaces = path.join(fx.base, 'linked-list');
  const memory = path.join(fx.plain, '.memory');
  const asGit = value => value.replaceAll('\\', '/') + '\n';
  write(path.join(fx.control(fx.plain), 'registry.json'), json(plainRegistry));
  try {
    const identity = rootPath => json({ version: 1, rootId: plainRootId, rootPath, batchId, workspaceId: workerId, role: 'worker' });
    withFile(identityFile, identity(fx.plain), () => {
      // 대조군: 목록에 글자 그대로 있으면 그 루트로 판별한다.
      assert.equal(inspect(fx.worker).mode, 'worker');
      // 루트로 등록한 연결 작업 트리의 .git을 처음 읽는 동안 다른 관리 폴더를 가리키는 파일로 바꾸면, 뒤의 루트 대응 보류가 아니라 Git 판독 오류다.
      const plainGit = path.join(fx.plain, '.git');
      const plainGitText = fs.readFileSync(plainGit, 'utf8');
      try {
        assert.deepEqual(inspectInterfered(fx.worker, plainGit, 'read-replace',
          { INTERFERE_OPEN_INDEX: '1', INTERFERE_TEXT: 'gitdir: ' + asGit(path.join(fx.registry.commonDir, 'worktrees', path.basename(fx.integration))) }), gitError);
      } finally {
        if (fs.existsSync(plainGit + '.old')) {
          fs.rmSync(plainGit, { force: true });
          fs.renameSync(plainGit + '.old', plainGit);
        }
      }
      assert.equal(fs.readFileSync(plainGit, 'utf8'), plainGitText);
      // Git 관리 정보에 축약이 필요한 경로로 기록된 경우.
      fs.writeFileSync(admin, asGit([fx.worker, '..', path.basename(fx.plain), '.git'].join(path.sep)));
      const collapsed = inspectObserved(fx.worker, memory);
      assert.equal(collapsed.result.reason, 'root-not-listed');
      assert.deepEqual(collapsed.hits, []);
    });
    // Git 관리 정보에 링크를 거친 경로로 기록되고 identity도 그 경로를 적은 경우.
    fs.symlinkSync(path.dirname(fx.plain), linkedSpaces, 'junction');
    const viaLink = path.join(linkedSpaces, path.basename(fx.plain));
    fs.writeFileSync(admin, asGit(path.join(viaLink, '.git')));
    // 관측기 대조군: 링크를 거쳐 그 registry를 읽는 프로그램은 실제 경로 감시에 잡힌다.
    const probe = path.join(fx.base, 'probe-read.mjs');
    write(probe, `import fs from 'node:fs';
import path from 'node:path';
fs.readFileSync(path.join(process.argv[3], '.memory', 'worktrees', 'registry.json'));
process.stdout.write(JSON.stringify({ mode: 'blocked', rootId: null, workspaceId: null, reason: 'probe' }) + '\\n');
`);
    try {
      const control = inspectObserved(viaLink, memory, probe);
      assert.equal(control.result.reason, 'probe');
      assert(control.hits.includes('readFileSync'), control.hits.join(','));
    } finally {
      fs.rmSync(probe);
    }
    withFile(identityFile, identity(viaLink), () => {
      const linked = inspectObserved(fx.worker, memory);
      assert.deepEqual(linked.result, { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason: 'link-in-path' });
      assert.deepEqual(linked.hits, []);
    });
  } finally {
    fs.writeFileSync(admin, adminBefore);
    if (fs.existsSync(linkedSpaces)) removeLink(linkedSpaces);
    fs.rmSync(memory, { recursive: true, force: true });
  }
  assert.equal(inspect(fx.worker).mode, 'worker');
});

test('a space that is not in its own Git worktree list under its real path is held', () => {
  const spaces = path.dirname(fx.worker);
  const source = path.join(spaces, 'moving'), moved = path.join(spaces, 'moved'), copy = path.join(spaces, 'copied');
  const movedId = id();
  fx.git(fx.root, 'worktree', 'add', '-q', '-b', 'moving', source);
  try {
    // 옮긴 뒤 Git에 알리지 않은 공간: 다른 검사는 모두 맞아도 보류한다.
    fs.renameSync(source, moved);
    withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces.push({ workspaceId: movedId, role: 'worker', path: moved, branch: 'moving' }); }), () => {
      write(path.join(fx.control(moved), 'identity.json'), json(fx.identity(movedId, 'worker')));
      expectStop(moved, 'workspace-not-listed');
      fx.git(fx.root, 'worktree', 'repair', moved);
      assert.equal(inspect(moved).mode, 'worker');
    });
    // 등록된 공간을 통째로 복사한 폴더도 목록에 없다.
    fs.cpSync(fx.worker, copy, { recursive: true });
    expectStop(copy, 'workspace-not-listed');
  } finally {
    for (const folder of [source, moved, copy]) fs.rmSync(folder, { recursive: true, force: true });
    fx.git(fx.root, 'worktree', 'prune');
    fx.git(fx.root, 'branch', '-q', '-D', 'moving');
  }
});

test('missing registrations, mismatched registrations and duplicates are held', () => {
  const plainFile = path.join(fx.control(fx.plain), 'identity.json');
  withFile(plainFile, json(fx.identity(id(), 'worker')), () => expectStop(fx.plain, 'not-registered'));
  withFile(plainFile, json({ ...fx.identity(id(), 'worker'), batchId: id() }), () => expectStop(fx.plain, 'not-registered'));
  // plain 공간에 worker의 신원을 복사하면 등록 경로·브랜치와 다르다.
  withFile(plainFile, json(fx.identity(fx.workerId, 'worker')), () => expectStop(fx.plain, 'registration-mismatch'));
  fs.rmSync(path.join(fx.plain, '.memory'), { recursive: true });
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[1].branch = 'other-branch'; }), () => expectStop(fx.worker, 'registration-mismatch'));
  withFile(path.join(fx.control(fx.worker), 'identity.json'), json(fx.identity(fx.workerId, 'integration')), () => expectStop(fx.worker, 'registration-mismatch'));
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[2].path = fx.worker; }), () => {
    expectStop(fx.root, 'identity-conflict');
    expectStop(fx.worker, 'identity-conflict');
  });
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[1].workspaceId = fx.rootId; }), () => expectStop(fx.root, 'identity-conflict'));
  withFile(registryFile(), changedRegistry(value => { value.batches.push({ batchId: id(), spaces: [{ ...value.batches[0].spaces[1], path: fx.plain }] }); }),
    () => expectStop(fx.root, 'identity-conflict'));
  // 등록 전체에서 workspaceId·경로는 하나다. 다른 배정에 같은 공간을 다시 적거나 루트를 두 배정에 넣으면 보류한다.
  withFile(registryFile(), changedRegistry(value => { value.batches.push({ batchId: id(), spaces: [value.batches[0].spaces[1]] }); }), () => {
    expectStop(fx.root, 'identity-conflict');
    expectStop(fx.worker, 'identity-conflict');
  });
  withFile(registryFile(), changedRegistry(value => { value.batches.push({ batchId: id(), spaces: [value.batches[0].spaces[0]] }); }),
    () => expectStop(fx.root, 'identity-conflict'));
  // batchId도 등록 전체에서 글자 그대로 하나다. 공간 ID·경로가 모두 달라도 batchId만 같으면 보류하고, 다르면 그대로다.
  const extraSpace = () => ({ workspaceId: id(), role: 'worker', path: path.join(path.dirname(fx.worker), 'batch-' + id().slice(0, 8)), branch: 'batch-extra' });
  withFile(registryFile(), changedRegistry(value => { value.batches.push({ batchId: value.batches[0].batchId, spaces: [extraSpace()] }); }), () => {
    expectStop(fx.root, 'identity-conflict');
    expectStop(fx.worker, 'identity-conflict');
  });
  withFile(registryFile(), changedRegistry(value => { value.batches.push({ batchId: id(), spaces: [extraSpace()] }); }), () => {
    assert.equal(inspect(fx.root).mode, 'root');
    assert.equal(inspect(fx.worker).mode, 'worker');
  });
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces.push({ ...value.batches[0].spaces[1], workspaceId: id(), branch: 'other-branch' }); }),
    () => expectStop(fx.worker, 'identity-conflict'));
  // 경로 중복은 파일시스템과 관계없이 대소문자를 무시해 막는다.
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[2].path = caseAlias(fx.worker); }), () => {
    expectStop(fx.root, 'identity-conflict');
    expectStop(fx.integration, 'identity-conflict');
  });
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[1].path = caseAlias(fx.root); }), () => expectStop(fx.root, 'identity-conflict'));
  // 소문자 변환으로는 다르고 대문자 변환으로만 같아지는 글자(σ·ς)도 같은 경로로 본다.
  withFile(registryFile(), changedRegistry(value => {
    value.batches[0].spaces[1].path = path.join(path.dirname(fx.worker), 'σ');
    value.batches[0].spaces[2].path = path.join(path.dirname(fx.worker), 'ς');
  }), () => expectStop(fx.root, 'identity-conflict'));
});

test('a root that takes part in a batch must be on its registered branch', () => {
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[0].branch = 'other-branch'; }), () => {
    for (const space of [fx.root, fx.worker, fx.integration]) expectStop(space, 'registration-mismatch');
  });
  fx.git(fx.root, 'checkout', '-q', '--detach');
  try {
    for (const space of [fx.root, fx.worker, fx.integration]) expectStop(space, 'registration-mismatch');
    // 배정에 참여하지 않은 루트(초기 batches: [])에는 브랜치 조건이 없다.
    withFile(registryFile(), changedRegistry(value => { value.batches = []; }), () => assert.equal(inspect(fx.root).mode, 'root'));
  } finally {
    fx.git(fx.root, 'checkout', '-q', 'main');
  }
  // 이름 끝 문자만 다른 브랜치(예: NBSP)를 등록 브랜치로 보지 않는다.
  const lookalike = 'main\u00a0';
  fx.git(fx.root, 'branch', lookalike);
  fx.git(fx.root, 'checkout', '-q', lookalike);
  try {
    for (const space of [fx.root, fx.worker, fx.integration]) expectStop(space, 'registration-mismatch');
  } finally {
    fx.git(fx.root, 'checkout', '-q', 'main');
    fx.git(fx.root, 'branch', '-q', '-D', lookalike);
  }
  assert.equal(inspect(fx.root).mode, 'root');
});

test('a root space that is only reserved skips the branch condition for the root and its spaces; any other state keeps it', () => {
  // 예약만 한 root 공간이다. 루트는 아직 작업 브랜치로 옮기지 않아 기준 브랜치(main)에 있다.
  const rootBranch = `prj/task/${fx.batchId}/${fx.rootId}`;
  const rootSpace = (state, change = () => {}) => changedRegistry(value => {
    value.batches[0].spaces[0].branch = rootBranch;
    if (state !== undefined) value.batches[0].spaces[0].state = state;
    change(value);
  });
  withFile(registryFile(), rootSpace('reserved'), () => {
    assert.deepEqual(inspect(fx.root), { exit: 0, mode: 'root', rootId: fx.rootId, workspaceId: fx.rootId, reason: null });
    assert.deepEqual(inspect(fx.worker), { exit: 0, mode: 'worker', rootId: fx.rootId, workspaceId: fx.workerId, reason: null });
    assert.deepEqual(inspect(fx.integration), { exit: 0, mode: 'integration', rootId: fx.rootId, workspaceId: fx.integrationId, reason: null });
    // 루트가 어느 브랜치에 있든(detached HEAD 포함) reserved인 동안은 같다.
    fx.git(fx.root, 'checkout', '-q', '--detach');
    try {
      for (const space of [fx.root, fx.worker, fx.integration]) assert.equal(inspect(space).exit, 0, space);
    } finally {
      fx.git(fx.root, 'checkout', '-q', 'main');
    }
  });
  // state가 없거나, 다른 값이거나, 글자가 조금이라도 다르거나, 문자열이 아니면 조건을 적용한다.
  for (const state of [undefined, 'preparing', 'prepared', 'Reserved', 'reserved ', ' reserved', ['reserved'], { state: 'reserved' }, null, true]) {
    withFile(registryFile(), rootSpace(state), () => {
      for (const space of [fx.root, fx.worker, fx.integration]) expectStop(space, 'registration-mismatch');
    });
  }
  // 등록 브랜치에 있으면 state와 관계없이 조건을 만족한다.
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[0].state = 'prepared'; }), () => {
    for (const space of [fx.root, fx.worker, fx.integration]) assert.equal(inspect(space).exit, 0, space);
  });
  // 예외는 root 공간의 루트 브랜치 조건뿐이다. 참여 공간의 state가 reserved여도 자기 등록 브랜치와 같아야 한다.
  withFile(registryFile(), changedRegistry(value => {
    value.batches[0].spaces[1].state = 'reserved';
    value.batches[0].spaces[1].branch = 'other-branch';
  }), () => expectStop(fx.worker, 'registration-mismatch'));
  // 다른 배정의 공간이 reserved여도 그 배정에 root 공간이 없으면 루트 브랜치 조건은 그대로다.
  withFile(registryFile(), changedRegistry(value => {
    value.batches[0].spaces[0].branch = rootBranch;
    value.batches.push({ batchId: id(), spaces: [{ workspaceId: id(), role: 'worker', path: path.join(path.dirname(fx.worker), 'later'),
      branch: `prj/task/later/${id()}`, state: 'reserved' }] });
  }), () => expectStop(fx.root, 'registration-mismatch'));
});

test('ids must be strings of the fixed form, not arrays, numbers or objects', () => {
  withFile(registryFile(), changedRegistry(value => { value.rootId = [value.rootId]; value.batches = []; }), () => expectStop(fx.root, 'invalid-control'));
  withFile(registryFile(), changedRegistry(value => { value.batches[0].batchId = [value.batches[0].batchId]; }), () => expectStop(fx.root, 'invalid-control'));
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[1].workspaceId = { id: fx.workerId }; }), () => expectStop(fx.root, 'invalid-control'));
  withFile(registryFile(), changedRegistry(value => { value.generation = 1.5; }), () => expectStop(fx.root, 'invalid-control'));
  withFile(registryFile(), changedRegistry(value => { value.repositoryId = [value.repositoryId]; }), () => expectStop(fx.root, 'invalid-control'));
  withFile(registryFile(), changedRegistry(value => { value.repositoryId = upperId(value.repositoryId); }), () => expectStop(fx.root, 'invalid-control'));
  withFile(registryFile(), changedRegistry(value => { delete value.repositoryId; }), () => expectStop(fx.root, 'invalid-control'));
  const identityFile = path.join(fx.control(fx.worker), 'identity.json');
  withFile(identityFile, json({ ...fx.identity(fx.workerId, 'worker'), workspaceId: [fx.workerId] }), () => expectStop(fx.worker, 'invalid-control'));
  withFile(identityFile, json({ ...fx.identity(fx.workerId, 'worker'), batchId: 1 }), () => expectStop(fx.worker, 'invalid-control'));
  withFile(identityFile, json({ ...fx.identity(fx.workerId, 'worker'), role: ['worker'] }), () => expectStop(fx.worker, 'invalid-control'));
  // 등록 전체의 branch는 로컬 브랜치 이름 규칙을 따라야 한다(판별 대상이 아닌 공간도).
  for (const branch of ['topic..bad', 'topic//bad', 'topic.lock', 'a/.b', 'end.', 'end/', '/start', 'x@{y', '@', 'HEAD', 'refs/heads/x', '-x', 'a b']) {
    withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[2].branch = branch; }), () => expectStop(fx.root, 'invalid-control'));
  }
  // 크기 상한(1 MiB)을 넘는 기록은 읽지 않는다.
  withFile(registryFile(), json(fx.registry) + ' '.repeat(1024 * 1024), () => expectStop(fx.root, 'unreadable-control', 2));
});

test('control files with conflicts, unknown versions, extra keys or broken JSON are not read as approval', () => {
  withFile(path.join(fx.control(fx.root), 'identity.json'), json(fx.identity(fx.workerId, 'worker')), () => expectStop(fx.root, 'control-conflict'));
  withFile(registryFile(), changedRegistry(value => { value.version = 2; }), () => expectStop(fx.root, 'unsupported-version'));
  withFile(registryFile(), changedRegistry(value => { value.version = '1'; }), () => expectStop(fx.root, 'unsupported-version'));
  // 숫자는 JSON 원문도 부호·소수점·지수 없는 정수 표기여야 한다. 변환하면 1이나 0이 되는 표기(반올림·언더플로)도 형식 위반이다.
  const registryText = json(fx.registry);
  for (const [from, to] of [['"version": 1', '"version": 1.0000000000000001'], ['"version": 1', '"version": 1.0'], ['"generation": 0', '"generation": -1e-400'], ['"generation": 0', '"generation": 0e5']]) {
    const text = registryText.replace(from, to);
    assert.notEqual(text, registryText);
    withFile(registryFile(), text, () => expectStop(fx.root, 'invalid-control'));
  }
  withFile(path.join(fx.control(fx.worker), 'identity.json'), json(fx.identity(fx.workerId, 'worker')).replace('"version": 1', '"version": 1e0'),
    () => expectStop(fx.worker, 'invalid-control'));
  // 같은 객체 안의 중복 키는 JSON.parse가 앞 값을 버리므로 원문에서 거른다(이스케이프 표기만 다른 키, 중첩 객체의 키 포함).
  const duplicated = [
    ['"version": 1', '"version": 2, "version": 1'],
    ['"version": 1', '"ver\\u0073ion": 1, "version": 1'],
    ['"generation": 0', '"generation": 1.0, "generation": 0'],
    ['"rootId": ', '"rootId": "' + id() + '", "rootId": '],
    ['"role": "worker"', '"role": "root", "role": "worker"'],
  ];
  for (const [from, to] of duplicated) {
    const text = registryText.replace(from, to);
    assert.notEqual(text, registryText);
    withFile(registryFile(), text, () => {
      expectStop(fx.root, 'invalid-control');
      expectStop(fx.worker, 'invalid-control');
    });
  }
  withFile(path.join(fx.control(fx.worker), 'identity.json'), json(fx.identity(fx.workerId, 'worker')).replace('"role": "worker"', '"role": "integration", "role": "worker"'),
    () => expectStop(fx.worker, 'invalid-control'));
  withFile(registryFile(), changedRegistry(value => { value.approved = true; }), () => expectStop(fx.root, 'invalid-control'));
  withFile(registryFile(), changedRegistry(value => { delete value.generation; }), () => expectStop(fx.root, 'invalid-control'));
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[1].role = 'admin'; }), () => expectStop(fx.root, 'invalid-control'));
  withFile(registryFile(), changedRegistry(value => { value.rootId = upperId(value.rootId); }), () => expectStop(fx.root, 'invalid-control'));
  withFile(registryFile(), '{"version":1,', () => {
    expectStop(fx.root, 'unreadable-control', 2);
    expectStop(fx.worker, 'unreadable-control', 2);
  });
  withFile(registryFile(), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(registryFile())]), () => expectStop(fx.root, 'unreadable-control', 2));
  fs.mkdirSync(fx.control(fx.plain), { recursive: true });
  try { expectStop(fx.plain, 'control-incomplete'); }
  finally { fs.rmSync(path.join(fx.plain, '.memory'), { recursive: true }); }
});

test('records from another repository or root path are held', () => {
  withFile(registryFile(), changedRegistry(value => { value.commonDir = path.join(fx.other, '.git'); }), () => {
    expectStop(fx.root, 'foreign-repository');
    expectStop(fx.worker, 'foreign-repository');
  });
  // rootPath만 바꾸면 root 공간과 어긋나 identity-conflict다. 둘 다 바꿔 실제 루트와의 불일치만 본다.
  withFile(registryFile(), changedRegistry(value => { value.rootPath = fx.other; }), () => expectStop(fx.root, 'identity-conflict'));
  withFile(registryFile(), changedRegistry(value => {
    value.rootPath = fx.other;
    value.batches[0].spaces[0].path = fx.other;
  }), () => expectStop(fx.root, 'root-mismatch'));
  withFile(path.join(fx.control(fx.worker), 'identity.json'), json({ ...fx.identity(fx.workerId, 'worker'), rootId: id() }), () => expectStop(fx.worker, 'root-mismatch'));
  withFile(path.join(fx.control(fx.worker), 'identity.json'), json({ ...fx.identity(fx.workerId, 'worker'), rootPath: fx.worker }), () => expectStop(fx.worker, 'root-mismatch'));
  // 루트 registry가 사라지면 하위 공간은 단일로 우회하지 않는다.
  const moved = registryFile() + '.moved';
  fs.renameSync(registryFile(), moved);
  try { expectStop(fx.worker, 'root-unavailable'); }
  finally { fs.renameSync(moved, registryFile()); }
});

test('a reused root path holding another repository is held even when the old records were restored unchanged', () => {
  // 같은 경로를 다른 저장소가 다시 쓰고 예전 .memory가 바이트 그대로 남은 상태다. rootPath·commonDir 문자열은 그대로 맞는다.
  const place = path.join(fx.base, 'reused');
  const make = () => {
    fs.mkdirSync(place);
    fx.git(place, 'init', '-q');
    write(path.join(place, '.gitignore'), '/.memory/\n');
    fx.git(place, 'add', '.gitignore');
    fx.git(place, 'commit', '-q', '-m', 'init');
  };
  make();
  const registry = {
    version: 1, rootId: id(), rootPath: place, commonDir: fs.realpathSync.native(path.join(place, '.git')),
    repositoryId: fx.registerRepository(place), generation: 0, batches: [],
  };
  const file = path.join(fx.control(place), 'registry.json');
  write(file, json(registry));
  assert.deepEqual(inspect(place), { exit: 0, mode: 'root', rootId: registry.rootId, workspaceId: registry.rootId, reason: null });
  const saved = fs.readFileSync(file);
  fs.rmSync(place, { recursive: true, force: true });
  make();
  fs.mkdirSync(fx.control(place), { recursive: true });
  fs.writeFileSync(file, saved);
  assert.equal(fs.realpathSync.native(path.join(place, '.git')), registry.commonDir);
  expectStop(place, 'foreign-repository');
  // 다른 ID, 여러 값, 형식이 틀린 값, 값 없는 키, include로만 둔 값도 등록한 저장소의 근거가 아니다.
  const config = (...args) => fx.git(place, 'config', '--local', ...args);
  config('prjMemory.repositoryId', id());
  expectStop(place, 'foreign-repository');
  // 여러 값은 등록한 값이 먼저 있어도 보류다.
  config('--replace-all', 'prjMemory.repositoryId', registry.repositoryId);
  config('--add', 'prjMemory.repositoryId', id());
  expectStop(place, 'foreign-repository');
  config('--unset-all', 'prjMemory.repositoryId');
  config('prjMemory.repositoryId', upperId(registry.repositoryId));
  expectStop(place, 'foreign-repository');
  config('--unset-all', 'prjMemory.repositoryId');
  fs.appendFileSync(path.join(place, '.git', 'config'), '[prjMemory]\n\trepositoryId\n');
  expectStop(place, 'foreign-repository');
  config('--unset-all', 'prjMemory.repositoryId');
  write(path.join(place, '.git', 'extra.cfg'), '[prjMemory]\n\trepositoryId = ' + registry.repositoryId + '\n');
  config('include.path', 'extra.cfg');
  expectStop(place, 'foreign-repository');
  // 대조군: 로컬 설정에 같은 값 하나를 두면 다시 루트다.
  config('prjMemory.repositoryId', registry.repositoryId);
  assert.equal(inspect(place).mode, 'root');
  // 숫자로만 된 ID도 형식이 맞는 정상 값이다.
  const digits = '0123456789'.repeat(3) + '01';
  write(file, json({ ...registry, repositoryId: digits }));
  config('--replace-all', 'prjMemory.repositoryId', digits);
  assert.deepEqual(inspect(place), { exit: 0, mode: 'root', rootId: registry.rootId, workspaceId: registry.rootId, reason: null });
});

test('the repository id in the shared Git configuration must match the registry for every role', () => {
  const config = (...args) => fx.git(fx.root, 'config', '--local', ...args);
  try {
    // 참여 공간은 공통 저장소의 로컬 설정을 함께 쓴다. 다른 값이나 값 없음은 세 역할 모두 보류다.
    config('--replace-all', 'prjMemory.repositoryId', id());
    for (const target of [fx.root, fx.worker, fx.integration]) expectStop(target, 'foreign-repository');
    config('--unset-all', 'prjMemory.repositoryId');
    for (const target of [fx.root, fx.worker, fx.integration]) expectStop(target, 'foreign-repository');
  } finally {
    config('--replace-all', 'prjMemory.repositoryId', fx.registry.repositoryId);
  }
  assert.equal(inspect(fx.root).mode, 'root');
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

test('the shared Git configuration replaced or rewritten while its repository id is read is a Git read error for every role', t => {
  // 추가 방어(D27): 판독 중 변경 보장 대상은 도우미가 직접 읽는 파일이고, 이 대조는 그 밖의 방어다.
  // Git이 설정을 읽어 정상 ID를 낸 직후 같은 내용의 새 파일로 바뀌거나 제자리에서 다시 쓰인다. 다른 세션의 설정 저장이 겹친 경우다.
  // 크기와 수정 시각은 되돌린다. 실제로 달라진 값은 훅이 남기며, 이 환경에서는 보통 새 파일은 파일 번호와 변경 시각이, 다시 쓴 파일은
  // 변경 시각만 달라진다. 하나라도 달라진 사례만 판정하고(어느 값이든 Git 판독 오류), 네 값이 모두 같게 보고된 사례는 판정하지 않고 알린다.
  const config = path.join(fs.realpathSync.native(path.join(fx.root, '.git')), 'config');
  const original = fs.readFileSync(config);
  const meta = path.join(fx.base, 'config-meta.json');
  const time = Math.floor(Date.now() / 1000) - 3600;
  const unjudged = [];
  let judged = 0;
  for (const target of [fx.root, fx.worker, fx.integration]) {
    for (const mode of ['config-replace', 'config-rewrite']) {
      const label = [mode, target].join(' ');
      fs.utimesSync(config, time, time);
      fs.rmSync(meta, { force: true });
      const result = inspectInterfered(target, config, mode, { INTERFERE_WORKSPACE: target, INTERFERE_MTIME: String(time), INTERFERE_META: meta });
      assert(fs.existsSync(meta), '간섭이 일어나지 않음: ' + label);
      assert.deepEqual(fs.readFileSync(config), original, 'interference keeps the same configuration bytes');
      const changed = JSON.parse(fs.readFileSync(meta, 'utf8'));
      if (changed.length) {
        judged++;
        assert.deepEqual(result, gitError, label + ' (' + changed.join(',') + ')');
      } else unjudged.push(label);
    }
  }
  fs.rmSync(meta, { force: true });
  if (unjudged.length) t.diagnostic('네 값이 모두 같게 보고되어 판정하지 않은 사례(D20): ' + unjudged.join('; '));
  if (!judged) t.skip('이 파일시스템은 설정 교체·재작성에서 네 값을 모두 같게 보고한다(D20 판정 대상 아님)');
  // 대조군: 설정이 그대로면 세 역할이 정상이다.
  assert.equal(inspect(fx.root).mode, 'root');
  assert.equal(inspect(fx.worker).mode, 'worker');
  assert.equal(inspect(fx.integration).mode, 'integration');
});

test('case aliases of the input and of recorded paths are refused', () => {
  const alias = caseAlias(fx.root);
  if (aliasExists(fx.root)) expectStop(alias, 'path-alias');
  else expectStop(alias, 'not-directory', 2);
  withFile(registryFile(), changedRegistry(value => {
    value.rootPath = alias;
    value.batches[0].spaces[0].path = alias;
  }), () => expectStop(fx.root, 'root-mismatch'));
  withFile(path.join(fx.control(fx.worker), 'identity.json'), json({ ...fx.identity(fx.workerId, 'worker'), rootPath: alias }), () => {
    const result = inspect(fx.worker);
    assert.equal(result.exit, 1);
    assert(['root-not-listed', 'path-alias'].includes(result.reason), result.reason);
  });
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces[1].path = caseAlias(fx.worker); }), () => expectStop(fx.worker, 'registration-mismatch'));
});

test('links in the input or control path are refused and their targets are left alone', () => {
  // 폴더 링크(Windows junction, POSIX symlink)는 이 검사의 필수 조건이다. 만들 수 없으면 실패로 둔다.
  const target = path.join(fx.base, 'link-target');
  write(path.join(target, 'identity.json'), json(fx.identity(fx.workerId, 'worker')));
  const before = snapshot(target);
  const link = fx.control(fx.plain);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, 'junction');
  try { expectStop(fx.plain, 'link-in-path'); }
  finally {
    removeLink(link);
    fs.rmSync(path.join(fx.plain, '.memory'), { recursive: true });
  }
  assert.deepEqual(snapshot(target), before);
  fs.rmSync(target, { recursive: true });

  // .memory 자체가 다른 프로젝트의 .memory로 연결된 경우 그 아래(worktrees·project.md)는 조회하지도 않는다.
  // 관측기는 링크 항목 자체의 조회도 대상의 실제 경로로 풀어 기록하므로, 감시는 링크 대상 안의 경로로 한다.
  const otherMemory = path.join(fx.root, '.memory');
  const memoryLink = path.join(fx.plain, '.memory');
  fs.symlinkSync(otherMemory, memoryLink, 'junction');
  try {
    for (const inside of ['worktrees', 'project.md']) {
      const crossed = inspectObserved(fx.plain, path.join(otherMemory, inside));
      assert.equal(crossed.result.reason, 'link-in-path');
      assert.deepEqual(crossed.hits, [], inside);
    }
  } finally { removeLink(memoryLink); }
  // 볼륨 GUID 경로로 만든 junction은 Windows의 lstat가 링크가 아닌 폴더로 돌려준다. 실제 경로로 걸러 그 아래를 조회하지 않는다.
  // 대상에 제어 폴더가 있을 때와 없을 때를 모두 본다.
  if (process.platform === 'win32') {
    // 같은 공간 바로 아래의 다른 이름 폴더(부모 경로 비교만으로는 통과한다)도 대상으로 두고, 네 대상마다 두 경로를 모두 감시한다.
    const bare = path.join(fx.base, 'bare-memory');
    const sibling = path.join(fx.plain, 'other-memory');
    const siblingBare = path.join(fx.plain, 'empty-memory');
    fs.mkdirSync(bare);
    write(path.join(sibling, 'worktrees', 'registry.json'), json({ ...fx.registry, rootPath: fx.plain }));
    write(path.join(sibling, 'project.md'), '# Project\n');
    fs.mkdirSync(siblingBare);
    try {
      for (const targetMemory of [otherMemory, bare, sibling, siblingBare]) {
        for (const inside of ['worktrees', 'project.md']) {
          volumeJunction(memoryLink, targetMemory);
          try {
            const crossed = inspectObserved(fx.plain, path.join(targetMemory, inside));
            assert.equal(crossed.result.reason, 'link-in-path', [targetMemory, inside].join(' '));
            assert.deepEqual(crossed.hits, [], [targetMemory, inside].join(' '));
          } finally { fs.rmdirSync(memoryLink); }
        }
      }
      // junction 항목 이름이 대소문자만 다른 경우(.Memory)도 같은 공간의 다른 이름 폴더를 가리키면 거른다.
      // 폴더가 대소문자를 구분하면 .memory 조회가 이 항목에 닿지 않으므로 제어 폴더 없는 공간(single)이다. 어느 쪽이든 그 아래는 조회하지 않는다.
      const caseLink = path.join(fx.plain, '.Memory');
      volumeJunction(caseLink, sibling);
      try {
        const folds = fs.existsSync(path.join(fx.plain, '.memory'));
        for (const inside of ['worktrees', 'project.md']) {
          const crossed = inspectObserved(fx.plain, path.join(sibling, inside));
          if (folds) assert.equal(crossed.result.reason, 'link-in-path', '.Memory ' + inside);
          else assert.equal(crossed.result.mode, 'single', '.Memory ' + inside);
          assert.deepEqual(crossed.hits, [], '.Memory ' + inside);
        }
      } finally { fs.rmdirSync(caseLink); }
    } finally {
      for (const folder of [bare, sibling, siblingBare]) fs.rmSync(folder, { recursive: true, force: true });
    }

    // 경로 중간의 볼륨 GUID junction은 그 아래를 조회하기 전에 거른다. 입력 경로와 목록의 루트 경로가 같은 확인을 거친다.
    const middle = path.join(fx.base, 'volume-middle');
    volumeJunction(middle, fx.base);
    try {
      const crossed = inspectObserved(path.join(middle, path.basename(fx.root)), fx.root);
      assert.equal(crossed.result.reason, 'path-alias');
      assert.deepEqual(crossed.hits, []);
    } finally { fs.rmdirSync(middle); }
    const holder = path.join(fx.base, 'volume-holder');
    const realRoot = path.join(holder, 'jroot');
    const holderLink = path.join(fx.base, 'volume-holder-link');
    const viaRoot = path.join(holderLink, 'jroot');
    fs.mkdirSync(holder);
    fx.git(fx.root, 'worktree', 'add', '-q', '-b', 'jroot', realRoot);
    const gitdirFile = path.join(fx.registry.commonDir, 'worktrees', 'jroot', 'gitdir');
    const gitdirBefore = fs.readFileSync(gitdirFile);
    volumeJunction(holderLink, holder);
    try {
      // Git 작업 목록에 중간이 볼륨 GUID junction인 경로로 남은 연결 작업 트리를 루트로 가리킨다. 그 아래(실제 루트 폴더)는 조회하지 않는다.
      fs.writeFileSync(gitdirFile, viaRoot.replaceAll('\\', '/') + '/.git\n');
      withFile(path.join(fx.control(fx.plain), 'identity.json'), json({ ...fx.identity(id(), 'worker'), rootPath: viaRoot }), () => {
        const crossed = inspectObserved(fx.plain, realRoot);
        assert.equal(crossed.result.reason, 'path-alias');
        assert.deepEqual(crossed.hits, []);
      });
    } finally {
      fs.writeFileSync(gitdirFile, gitdirBefore);
      fs.rmdirSync(holderLink);
      fs.rmSync(path.join(fx.plain, '.memory'), { recursive: true, force: true });
      fx.git(fx.root, 'worktree', 'remove', '--force', realRoot);
      fx.git(fx.root, 'branch', '-q', '-D', 'jroot');
      fs.rmSync(holder, { recursive: true, force: true });
    }
  }

  // 입력 자체가 링크를 거치거나, 링크 뒤의 `..`로 다른 공간을 가리키는 경우.
  const linkedRoot = path.join(fx.base, 'linked-root');
  const linkedSpaces = path.join(fx.base, 'linked-spaces');
  fs.symlinkSync(fx.root, linkedRoot, 'junction');
  fs.symlinkSync(path.dirname(fx.worker), linkedSpaces, 'junction');
  try {
    expectStop(linkedRoot, 'link-in-path');
    expectStop(path.join(linkedSpaces, 'worker'), 'link-in-path');
    expectStop(linkedSpaces + path.sep + '..' + path.sep + 'repo', 'path-alias');
  } finally {
    removeLink(linkedRoot);
    removeLink(linkedSpaces);
  }
});

test('collapsed segments in the input are aliases while separators and one trailing separator are accepted', () => {
  expectStop(fx.root + path.sep + '.', 'path-alias');
  expectStop(fx.worker + path.sep + '..' + path.sep + 'worker', 'path-alias');
  expectStop(path.dirname(fx.root) + path.sep + path.sep + path.basename(fx.root), 'path-alias');
  assert.equal(inspect(fx.root + path.sep).mode, 'root');
  if (process.platform === 'win32') assert.equal(inspect(fx.root.replaceAll('\\', '/')).mode, 'root');
});

test('share exceptions are found in any list form and unreadable declarations are held', () => {
  const profile = path.join(fx.root, '.memory', 'project.md');
  const declared = [
    '- .memory/decisions/', '* .memory/decisions/', '+ .memory/decisions/', '1. .memory/decisions/', '2) .memory/decisions/',
    'see .memory/decisions/', '<!-- .memory/decisions/ -->', '- 없음\n- .memory/decisions/',
  ];
  for (const body of declared) {
    withFile(profile, '# Project Profile\n\n## Memory Share Exceptions\n' + body + '\n\n## Notes\n- x\n', () => expectStop(fx.root, 'share-exception'));
  }
  withFile(profile, '# Project Profile\n\n## Memory Share Exceptions ##\n+ .memory/decisions/\n', () => expectStop(fx.root, 'share-exception'));
  withFile(profile, '# Project Profile\n\n**Memory Share Exceptions**: .memory/decisions/\n', () => expectStop(fx.root, 'share-exception'));
  // `#` 뒤가 공백·탭이 아닌 줄(예: NBSP)은 제목이 아니라 절 안의 해석할 수 없는 줄이다.
  withFile(profile, '# Project Profile\n\n## Memory Share Exceptions\n#\u00a0note\n- .memory/decisions/\n', () => {
    for (const space of [fx.root, fx.worker, fx.integration]) expectStop(space, 'share-exception');
  });
  for (const body of ['- 없음', '* `[]`', '1. none', '- None', '']) {
    withFile(profile, '# Project Profile\n\n## Memory Share Exceptions\n' + body + '\n\n## Notes\n- x\n', () => assert.equal(inspect(fx.root).mode, 'root', body));
  }
});

test('protections of the root also hold its worker and integration spaces', () => {
  const held = reason => {
    expectStop(fx.root, reason);
    expectStop(fx.worker, reason);
    expectStop(fx.integration, reason);
  };
  withFile(path.join(fx.control(fx.root), 'identity.json'), json(fx.identity(fx.workerId, 'worker')), () => held('control-conflict'));
  withFile(path.join(fx.root, '.memory', 'project.md'), '# Project Profile\n\n## Memory Share Exceptions\n- .memory/decisions/\n', () => held('share-exception'));
  withFile(path.join(fx.root, '.gitignore'), '', () => held('control-not-ignored'));
  fx.git(fx.root, 'add', '-f', '.memory/worktrees/registry.json');
  try {
    held('tracked-memory');
    // 기록이 깨져 있어도 로컬 보호를 먼저 판정한다.
    withFile(registryFile(), '{"version":1,', () => held('tracked-memory'));
  } finally { fx.git(fx.root, 'rm', '-q', '--cached', '.memory/worktrees/registry.json'); }
  // 대소문자만 다른 index 표기도 추적 기록이다.
  const blob = fx.git(fx.root, 'rev-parse', 'HEAD:README.md').trim();
  fx.git(fx.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},.MEMORY/shared.md`);
  try { held('tracked-memory'); }
  finally { fx.git(fx.root, 'update-index', '--force-remove', '.MEMORY/shared.md'); }
  withFile(path.join(fx.root, '.memory', 'project.md'), '# Project Profile\n\n## Memory Share Exceptions\n- .memory/decisions/\n', () => {
    withFile(registryFile(), changedRegistry(value => { value.version = 2; }), () => held('share-exception'));
  });
  for (const space of [fx.root, fx.worker, fx.integration]) assert.equal(inspect(space).reason, null, space);
});

test('tracked memory and unignored control files keep the single protections', () => {

  const repo = path.join(fx.base, 'tracked');
  fs.mkdirSync(repo);
  fx.git(repo, 'init', '-q');
  write(path.join(repo, 'README.md'), 'tracked\n');
  fx.git(repo, 'add', 'README.md');
  fx.git(repo, 'commit', '-q', '-m', 'init');
  const registry = { ...fx.registry, rootId: id(), rootPath: repo, commonDir: fs.realpathSync.native(path.join(repo, '.git')), repositoryId: fx.registerRepository(repo), batches: [] };
  write(path.join(fx.control(repo), 'registry.json'), json(registry));
  expectStop(repo, 'control-not-ignored');
  write(path.join(repo, '.gitignore'), '/.memory/\n');
  assert.equal(inspect(repo).mode, 'root');
  write(path.join(repo, '.memory', 'decisions', 'shared.md'), '# shared\n');
  fx.git(repo, 'add', '-f', '.memory/decisions/shared.md');
  expectStop(repo, 'tracked-memory');
});

test('a control folder outside Git is held instead of read as single', () => {
  write(path.join(fx.control(fx.nogit), 'registry.json'), json({ ...fx.registry, rootPath: fx.nogit }));
  try { expectStop(fx.nogit, 'not-git-worktree'); }
  finally { fs.rmSync(path.join(fx.nogit, '.memory'), { recursive: true }); }
});

test('Git comes from absolute PATH entries only and Git environment or trace settings neither redirect nor write', () => {
  const expected = inspect(fx.root);
  assert.equal(expected.mode, 'root');
  // 작업 폴더에 심은 git 실행 파일을 실행하지 않는다(Windows의 현재 폴더 우선 탐색, POSIX의 빈 PATH 항목).
  const exposed = Object.fromEntries(Object.entries(fx.env).filter(([key]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(key)));
  if (process.platform !== 'win32') exposed.PATH = path.delimiter + exposed.PATH;
  const planted = [fx.root, fx.base].flatMap(folder => (process.platform === 'win32' ? ['git.com', 'git.exe'] : ['git']).map(name => path.join(folder, name)));
  for (const file of planted) {
    write(file, process.platform === 'win32' ? 'not a program\r\n' : '#!/bin/sh\nexit 7\n');
    if (process.platform !== 'win32') fs.chmodSync(file, 0o755);
  }
  try {
    assert.deepEqual(inspectWith(helperSource, fx.root, ['inspect'], { env: exposed, cwd: fx.root }), expected);
  } finally {
    for (const file of planted) fs.rmSync(file);
  }
  // Git을 찾을 수 없으면 제어 폴더 없는 공간은 단일 흐름, 있는 공간은 판독 오류다.
  const noGit = { ...fx.env, PATH: '' };
  assert.deepEqual(inspectWith(helperSource, fx.plain, ['inspect'], { env: noGit }), { exit: 0, mode: 'single', rootId: null, workspaceId: null, reason: null });
  expectStop(fx.root, 'git-error', 2, { env: noGit });
  // 상속된 저장소 재지정 변수는 쓰지 않는다.
  assert.deepEqual(inspectWith(helperSource, fx.root, ['inspect'], { env: { ...fx.env, GIT_DIR: path.join(fx.other, '.git'), GIT_WORK_TREE: fx.other } }), expected);
  // 사용자 설정의 trace2 대상이 있어도 기록 파일을 만들지 않는다.
  const traces = path.join(fx.base, 'traces');
  const config = path.join(fx.base, 'trace.gitconfig');
  write(config, `[trace2]\n\teventTarget = ${path.join(traces, 'event.json').replaceAll('\\', '/')}\n\tnormalTarget = ${path.join(traces, 'normal.txt').replaceAll('\\', '/')}\n\tperfTarget = ${path.join(traces, 'perf.txt').replaceAll('\\', '/')}\n`);
  fs.mkdirSync(traces);
  try {
    assert.deepEqual(inspectWith(helperSource, fx.worker, ['inspect'], { env: { ...fx.env, GIT_CONFIG_GLOBAL: config } }).mode, 'worker');
    assert.deepEqual(fs.readdirSync(traces), []);
  } finally {
    fs.rmSync(traces, { recursive: true });
    fs.rmSync(config);
  }
});

test('ignore comes from the user Git configuration like commit-check and relative selections are fixed at the caller', () => {
  const gitignore = path.join(fx.root, '.gitignore');
  const excludes = path.join(fx.base, 'user.exclude');
  const config = path.join(fx.base, 'user.gitconfig');
  write(excludes, '/.memory/\n');
  write(config, `[core]\n\texcludesFile = ${excludes.replaceAll('\\', '/')}\n`);
  const decoy = path.join(fx.root, 'user.gitconfig');
  try {
    withFile(gitignore, '', () => {
      expectStop(fx.root, 'control-not-ignored');
      // 사용자 전역 설정의 excludesFile로 ignore되면 commit-check와 같이 ignore로 본다.
      assert.equal(inspectWith(helperSource, fx.root, ['inspect'], { env: { ...fx.env, GIT_CONFIG_GLOBAL: config } }).mode, 'root');
      // 상대 경로 선택은 호출 위치(fx.base) 기준이다. 판별 대상 공간의 같은 이름 파일(빈 설정)을 고르지 않는다.
      write(decoy, '');
      assert.equal(inspectWith(helperSource, fx.root, ['inspect'], { env: { ...fx.env, GIT_CONFIG_GLOBAL: 'user.gitconfig' }, cwd: fx.base }).mode, 'root');
      expectStop(fx.root, 'control-not-ignored', 1, { env: { ...fx.env, GIT_CONFIG_GLOBAL: 'user.gitconfig' }, cwd: fx.root });
    });
    // 제외를 해제(!)한 제어 파일은 ignore 대상이 아니다. Git이 `!` 패턴을 매칭으로 보고하는 경우와 매칭 없음 모두.
    withFile(gitignore, '/.memory/*\n!/.memory/worktrees/\n', () => expectStop(fx.root, 'control-not-ignored'));
    withFile(gitignore, '/.memory/worktrees/*\n!/.memory/worktrees/registry.json\n', () => expectStop(fx.root, 'control-not-ignored'));
    // 부모가 제외된 아래의 해제 줄은 적용되지 않으므로(Git이 반환한 실제 패턴) ignore다.
    withFile(gitignore, '/.memory/**\n!/.memory/worktrees/registry.json\n', () => assert.equal(inspect(fx.root).mode, 'root'));
  } finally {
    for (const item of [excludes, config, decoy]) fs.rmSync(item, { force: true });
  }
});

test('a Git repository that cannot be read is a read error when a control folder exists', () => {
  const broken = path.join(fx.base, 'broken');
  write(path.join(broken, '.git'), 'gitdir: ' + path.join(fx.base, 'missing-gitdir') + '\n');
  try {
    assert.equal(inspect(broken).mode, 'single');
    write(path.join(fx.control(broken), 'registry.json'), json({ ...fx.registry, rootPath: broken }));
    expectStop(broken, 'git-error', 2);
  } finally {
    fs.rmSync(broken, { recursive: true });
  }
});

test('a failed Git query followed by a failed .git lookup stays single without a control folder and is a Git read error with one', () => {
  // Git 위치 조회가 실패한 뒤 .git 유무 조회도 접근 오류로 실패하는 경우다. 제어 폴더가 없으면 기존 단일 흐름, 있으면 Git 판독 오류다.
  assert.deepEqual(inspectInterfered(fx.plain, path.join(fx.plain, '.git'), 'first-git-fail-lstat', { INTERFERE_WORKSPACE: fx.plain }),
    { exit: 0, mode: 'single', rootId: null, workspaceId: null, reason: null });
  for (const space of [fx.root, fx.worker]) {
    assert.deepEqual(inspectInterfered(space, path.join(space, '.git'), 'first-git-fail-lstat', { INTERFERE_WORKSPACE: space }), gitError, space);
  }
});

test('a .git that is itself a link is refused in managed spaces and in the root they name', () => {
  // 폴더 링크(Windows junction, POSIX symlink)와 Windows 볼륨 GUID junction(lstat이 폴더로 돌려준다)을 모두 본다.
  const makers = [(link, target) => fs.symlinkSync(target, link, 'junction')];
  if (process.platform === 'win32') makers.push(volumeJunction);
  // 연결 작업 트리의 .git 파일 대신 그 관리 폴더를 가리키는 링크를 두면 Git은 그대로 읽는다. 관리 정보를 따르지 않고 보류한다.
  const dotGit = path.join(fx.worker, '.git');
  const admin = path.join(fx.registry.commonDir, 'worktrees', path.basename(fx.worker));
  fs.renameSync(dotGit, dotGit + '.file');
  try {
    for (const make of makers) {
      make(dotGit, admin);
      try { expectStop(fx.worker, 'link-in-path'); }
      finally { removeLink(dotGit); }
    }
  } finally { fs.renameSync(dotGit + '.file', dotGit); }
  assert.equal(inspect(fx.worker).mode, 'worker');

  // 주 작업 트리 루트의 .git 폴더 자체가 링크인 경우: 루트 자신은 보류하고, 그 루트를 가리키는 참여 공간도 루트 기록을 읽지 않고 보류한다.
  const lroot = path.join(fx.base, 'link-root'), lw = path.join(fx.base, 'link-root-worker'), store = path.join(fx.base, 'link-root-store');
  fs.mkdirSync(lroot);
  fx.git(lroot, 'init', '-q');
  write(path.join(lroot, '.gitignore'), '/.memory/\n');
  fx.git(lroot, 'add', '.gitignore');
  fx.git(lroot, 'commit', '-q', '-m', 'init');
  const lrootId = id(), lwId = id(), lbatch = id();
  const lbranch = 'prj/task/' + lbatch + '/' + lwId;
  fx.git(lroot, 'worktree', 'add', '-q', '-b', lbranch, lw);
  write(path.join(fx.control(lroot), 'registry.json'), json({
    version: 1, rootId: lrootId, rootPath: lroot, commonDir: fs.realpathSync.native(path.join(lroot, '.git')), repositoryId: fx.registerRepository(lroot), generation: 0,
    batches: [{ batchId: lbatch, spaces: [{ workspaceId: lwId, role: 'worker', path: lw, branch: lbranch }] }],
  }));
  write(path.join(fx.control(lw), 'identity.json'), json({ version: 1, rootId: lrootId, rootPath: lroot, batchId: lbatch, workspaceId: lwId, role: 'worker' }));
  assert.equal(inspect(lroot).mode, 'root');
  assert.equal(inspect(lw).mode, 'worker');
  const rootGit = path.join(lroot, '.git');
  fs.mkdirSync(store);
  fs.renameSync(rootGit, path.join(store, '.git'));
  try {
    for (const make of makers) {
      make(rootGit, path.join(store, '.git'));
      try {
        expectStop(lroot, 'link-in-path');
        const viaWorker = inspectObserved(lw, path.join(lroot, '.memory'));
        assert.equal(viaWorker.result.mode, 'blocked');
        assert.equal(viaWorker.result.exit, 1, viaWorker.result.reason);
        assert.deepEqual(viaWorker.hits, []);
      } finally { removeLink(rootGit); }
    }
  } finally { fs.renameSync(path.join(store, '.git'), rootGit); }
  assert.equal(inspect(lroot).mode, 'root');
});

test('a .git or .memory that links to an entry differing only in case is refused where the folder keeps the names apart', t => {
  if (process.platform !== 'win32') return t.skip('Windows 볼륨 GUID junction과 폴더별 대소문자 구분 설정 사례');
  const cs = path.join(fx.base, 'case-root');
  fs.mkdirSync(cs);
  const set = spawnSync('fsutil.exe', ['file', 'setCaseSensitiveInfo', cs, 'enable'], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  if (set.status !== 0) return t.skip('폴더별 대소문자 구분을 켤 수 없음');
  fx.git(cs, 'init', '-q');
  write(path.join(cs, '.gitignore'), '/.memory/\n/.MEMORY/\n');
  fx.git(cs, 'add', '.gitignore');
  fx.git(cs, 'commit', '-q', '-m', 'init');
  write(path.join(fx.control(cs), 'registry.json'), json({
    version: 1, rootId: id(), rootPath: cs, commonDir: fs.realpathSync.native(path.join(cs, '.git')), repositoryId: fx.registerRepository(cs), generation: 0, batches: [],
  }));
  assert.equal(inspect(cs).mode, 'root');
  // .git을 대소문자만 다른 .GIT으로 옮기고 .git을 그것을 가리키는 볼륨 GUID junction으로 둔다(lstat은 대상과 같은 폴더로 돌려준다).
  const dotGit = path.join(cs, '.git');
  const upperGit = path.join(cs, '.GIT');
  fs.renameSync(dotGit, upperGit);
  try {
    volumeJunction(dotGit, upperGit);
    try {
      expectStop(cs, 'link-in-path');
      // 같은 항목인지 보려고 공간 폴더 목록을 읽는데 그것을 읽지 못하면 링크로 단정하지 않고 Git 판독 오류다.
      assert.deepEqual(inspectInterfered(cs, cs, 'readdir-fail'),
        { exit: 2, mode: 'blocked', rootId: null, workspaceId: null, reason: 'git-error' });
    } finally { removeLink(dotGit); }
  } finally { fs.renameSync(upperGit, dotGit); }
  assert.equal(inspect(cs).mode, 'root');
  // .memory도 같다. 대상에 제어 폴더가 있으면 그 아래를 조회하지 않고, 없어도 single로 넘어가지 않는다.
  const memory = path.join(cs, '.memory');
  const upper = path.join(cs, '.MEMORY');
  fs.renameSync(memory, upper);
  try {
    volumeJunction(memory, upper);
    try {
      const observed = inspectObserved(cs, path.join(upper, 'worktrees'));
      assert.equal(observed.result.reason, 'link-in-path');
      assert.deepEqual(observed.hits, []);
      fs.renameSync(path.join(upper, 'worktrees'), path.join(cs, 'worktrees.away'));
      try { expectStop(cs, 'link-in-path'); }
      finally { fs.renameSync(path.join(cs, 'worktrees.away'), path.join(upper, 'worktrees')); }
    } finally { removeLink(memory); }
  } finally { fs.renameSync(upper, memory); }
  assert.equal(inspect(cs).mode, 'root');
});

test('a .git whose real name differs only in case is the same entry where the folder ignores case, and an unreadable folder list there is a Git read error', t => {
  const dotGit = path.join(fx.worker, '.git');
  if (!aliasExists(dotGit)) return t.skip('대소문자를 구분하는 파일 시스템');
  // 대소문자를 무시하는 폴더에서 실제 이름만 .GIT인 연결 파일은 같은 항목이다. 같은 항목인지 보려고 공간 폴더 목록을 읽지 못하면 Git 판독 오류다.
  const upper = path.join(fx.worker, '.GIT');
  fs.renameSync(dotGit, upper);
  try {
    assert.equal(inspect(fx.worker).mode, 'worker');
    assert.deepEqual(inspectInterfered(fx.worker, fx.worker, 'readdir-fail'),
      { exit: 2, mode: 'blocked', rootId: null, workspaceId: null, reason: 'git-error' });
  } finally { fs.renameSync(upper, dotGit); }
  assert.equal(inspect(fx.worker).mode, 'worker');
});

test('registered paths of other spaces are not looked up, whether or not Git lists them', () => {
  // 추가 방어 회귀(보장 아님): 지금 구현은 판별 대상 공간과 확인한 루트 밖의 등록 경로를 조회하지 않는다. 그 실제 위치 별칭은 배정을 기록하는 절차가 거부한다.
  // 관측은 도우미의 Node 파일 API와 Git 실행 인자·작업 디렉터리다. 도우미가 실행한 Git 자식 프로세스 내부 접근은 관측하지 않는다.
  const holder = path.join(fx.base, 'listed-holder');
  const twin = path.join(holder, 'twin');
  const other = path.join(fx.base, 'listed-other');
  fs.mkdirSync(holder);
  fs.mkdirSync(path.join(other, 'inside'), { recursive: true });
  fx.git(fx.root, 'worktree', 'add', '-q', '-b', 'twin', twin);
  const unchanged = () => {
    assert.equal(inspect(fx.root).mode, 'root');
    assert.equal(inspect(fx.worker).mode, 'worker');
  };
  try {
    withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces.push({ workspaceId: id(), role: 'worker', path: twin, branch: 'twin' }); }), () => {
      unchanged();
      // 목록에 있는 등록 경로의 조회·실제 경로 풀기·폴더 목록이 모두 실패하게 해도 판별은 그 경로를 건드리지 않는다.
      for (const [target, role] of [[fx.root, 'root'], [fx.worker, 'worker']]) {
        for (const mode of ['realpath-fail', 'lstat-fail', 'readdir-fail']) {
          assert.equal(inspectInterfered(target, twin, mode).mode, role, mode + ' ' + target);
        }
      }
      fs.renameSync(twin, twin + '.away');
      try {
        // 정리되지 않은 목록 항목(경로 없음)도 그대로다.
        unchanged();
        // 목록에 있는 등록 경로가 이미 등록된 공간의 별칭이어도(같은 공간이 둘) 판별은 그 경로를 조회하지 않는다.
        fs.symlinkSync(fx.worker, twin, 'junction');
        try {
          const observed = inspectObserved(fx.root, twin);
          assert.equal(observed.result.mode, 'root');
          assert.deepEqual(observed.hits, []);
          assert.equal(inspect(fx.worker).mode, 'worker');
        } finally { removeLink(twin); }
        // 마지막 구성 요소가 다른 프로젝트 안을 가리키는 링크여도 그 아래를 조회하지 않는다.
        const makers = [(link, target) => fs.symlinkSync(target, link, 'junction')];
        if (process.platform === 'win32') makers.push(volumeJunction);
        for (const make of makers) {
          make(twin, path.join(other, 'inside'));
          try {
            for (const [target, role] of [[fx.root, 'root'], [fx.worker, 'worker']]) {
              const observed = inspectObserved(target, other);
              assert.equal(observed.result.mode, role, target);
              assert.deepEqual(observed.hits, [], target);
            }
          } finally { removeLink(twin); }
        }
      } finally { fs.renameSync(twin + '.away', twin); }
      // 목록 밖 등록 경로(예약 공간)가 목록에 있는 등록 경로의 상위 폴더여도 둘 다 조회하지 않는다.
      withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces.push({ workspaceId: id(), role: 'worker', path: twin, branch: 'twin' }, { workspaceId: id(), role: 'worker', path: holder, branch: 'held' }); }), () => {
        for (const [target, role] of [[fx.root, 'root'], [fx.worker, 'worker']]) {
          const observed = inspectObserved(target, holder);
          assert.equal(observed.result.mode, role, target);
          assert.deepEqual(observed.hits, [], target);
        }
      });
    });
  } finally {
    fx.git(fx.root, 'worktree', 'remove', '--force', twin);
    fx.git(fx.root, 'branch', '-q', '-D', 'twin');
    fs.rmSync(holder, { recursive: true, force: true });
  }
  // 중간 구성 요소가 다른 프로젝트를 가리키는 링크인 목록 경로도 조회하지 않는다.
  // Git 작업 목록에 중간이 링크인 경로로 남은 연결 작업 트리를 세 번째 공간으로 등록한다.
  const thirdHolder = path.join(fx.base, 'third-holder');
  const realThird = path.join(thirdHolder, 'third');
  const holderLink = path.join(fx.base, 'third-link');
  const viaThird = path.join(holderLink, 'third');
  fs.mkdirSync(thirdHolder);
  fs.mkdirSync(path.join(other, 'third'), { recursive: true });
  fx.git(fx.root, 'worktree', 'add', '-q', '-b', 'third', realThird);
  const gitdirFile = path.join(fx.registry.commonDir, 'worktrees', 'third', 'gitdir');
  const gitdirBefore = fs.readFileSync(gitdirFile);
  try {
    fs.writeFileSync(gitdirFile, viaThird.replaceAll('\\', '/') + '/.git\n');
    withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces.push({ workspaceId: id(), role: 'worker', path: viaThird, branch: 'third' }); }), () => {
      const makers = [(link, target) => fs.symlinkSync(target, link, 'junction')];
      if (process.platform === 'win32') makers.push(volumeJunction);
      for (const make of makers) {
        make(holderLink, other);
        try {
          for (const [target, role] of [[fx.root, 'root'], [fx.worker, 'worker']]) {
            const observed = inspectObserved(target, path.join(other, 'third'));
            assert.equal(observed.result.mode, role, target);
            assert.deepEqual(observed.hits, [], target);
          }
        } finally { removeLink(holderLink); }
      }
    });
  } finally {
    fs.writeFileSync(gitdirFile, gitdirBefore);
    fx.git(fx.root, 'worktree', 'remove', '--force', realThird);
    fx.git(fx.root, 'branch', '-q', '-D', 'third');
    fs.rmSync(thirdHolder, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
  unchanged();
  // 목록에 없는 등록 경로(아직 만들지 않은 예약 공간)도 조회하지 않는다.
  const reserved = path.join(path.dirname(fx.worker), 'reserved-' + id().slice(0, 8));
  withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces.push({ workspaceId: id(), role: 'worker', path: reserved, branch: 'reserved' }); }), () => {
    for (const [target, role] of [[fx.root, 'root'], [fx.worker, 'worker']]) {
      const observed = inspectObserved(target, reserved);
      assert.equal(observed.result.mode, role, target);
      assert.deepEqual(observed.hits, [], target);
    }
  });
  // 목록에 없는 등록 경로가 실제 링크여도(다른 프로젝트 안이나 이미 등록된 공간을 가리켜도) 그 경로와 링크 대상을 조회하지 않는다.
  const outsider = path.join(fx.base, 'unlisted-other');
  const unlisted = path.join(fx.base, 'unlisted-' + id().slice(0, 8));
  fs.mkdirSync(path.join(outsider, 'inside'), { recursive: true });
  try {
    withFile(registryFile(), changedRegistry(value => { value.batches[0].spaces.push({ workspaceId: id(), role: 'worker', path: unlisted, branch: 'unlisted' }); }), () => {
      const makers = [(link, target) => fs.symlinkSync(target, link, 'junction')];
      if (process.platform === 'win32') makers.push(volumeJunction);
      for (const make of makers) {
        make(unlisted, path.join(outsider, 'inside'));
        try {
          for (const [target, role] of [[fx.root, 'root'], [fx.worker, 'worker']]) {
            for (const watched of [unlisted, outsider]) {
              const observed = inspectObserved(target, watched);
              assert.equal(observed.result.mode, role, target);
              assert.deepEqual(observed.hits, [], target + ' ' + watched);
            }
          }
        } finally { removeLink(unlisted); }
      }
      // 이미 등록된 공간을 가리키는 목록 밖 링크(같은 공간이 둘)도 그 링크를 조회하지 않는다.
      fs.symlinkSync(fx.worker, unlisted, 'junction');
      try {
        const observed = inspectObserved(fx.root, unlisted);
        assert.equal(observed.result.mode, 'root');
        assert.deepEqual(observed.hits, []);
        assert.equal(inspect(fx.worker).mode, 'worker');
      } finally { removeLink(unlisted); }
    });
  } finally { fs.rmSync(outsider, { recursive: true, force: true }); }
  unchanged();
});

test('a listed root whose Git admin folder lies outside this repository is held before that folder is resolved', () => {
  const cand = path.join(path.dirname(fx.worker), 'cand');
  fx.git(fx.root, 'worktree', 'add', '-q', '-b', 'cand', cand);
  const candId = id(), plainId = id(), candBatch = id();
  const identityFile = path.join(fx.control(fx.plain), 'identity.json');
  const admin = path.join(fx.registry.commonDir, 'worktrees', 'cand');
  const stray = path.join(fx.base, 'stray-admin');
  const dotGit = path.join(cand, '.git');
  const dotGitBefore = fs.readFileSync(dotGit);
  try {
    write(path.join(fx.control(cand), 'registry.json'), json({
      version: 1, rootId: candId, rootPath: cand, commonDir: fx.registry.commonDir, repositoryId: fx.registry.repositoryId, generation: 0,
      batches: [{ batchId: candBatch, spaces: [{ workspaceId: plainId, role: 'worker', path: fx.plain, branch: 'plain' }] }],
    }));
    withFile(identityFile, json({ version: 1, rootId: candId, rootPath: cand, batchId: candBatch, workspaceId: plainId, role: 'worker' }), () => {
      // 정상 대조군: 저장소의 관리 폴더를 쓰는 연결 작업 트리는 루트로 확인된다.
      assert.equal(inspect(fx.plain).mode, 'worker');
      // 같은 내용의 관리 폴더를 저장소 밖에 두고 그 .git이 가리키게 한다. Git은 작업 루트·공통 저장소를 기대한 그대로 보고한다.
      // 관리 폴더 경로를 기대한 위치와 먼저 대조하므로, 그 폴더를 실제 경로로 풀거나 조회하지 않고 보류한다.
      fs.cpSync(admin, stray, { recursive: true });
      write(path.join(stray, 'commondir'), fx.registry.commonDir.replaceAll('\\', '/') + '\n');
      restoreText(dotGit, 'gitdir: ' + stray.replaceAll('\\', '/') + '\n');
      const observed = inspectObserved(fx.plain, stray);
      assert.deepEqual(observed.result, { exit: 1, mode: 'blocked', rootId: null, workspaceId: null, reason: 'root-mismatch' });
      assert.deepEqual(observed.hits, []);
    });
  } finally {
    restoreText(dotGit, dotGitBefore.toString('utf8'));
    fs.rmSync(stray, { recursive: true, force: true });
    fs.rmSync(path.join(fx.plain, '.memory'), { recursive: true, force: true });
    fx.git(fx.root, 'worktree', 'remove', '--force', cand);
    fx.git(fx.root, 'branch', '-q', '-D', 'cand');
  }
});

test('single-skill installs carry the same helper and give the same answers without a public entry', t => {
  const parent = fs.realpathSync(os.tmpdir());
  const source = ownedTemp(path.join(parent, 'grill-skills-test-'));
  const install = ownedTemp(path.join(parent, prefix));
  t.after(() => {
    for (const root of [source, install]) {
      assert.equal(path.dirname(fs.realpathSync(root)), parent);
      fs.rmSync(root, { recursive: true });
    }
  });
  write(path.join(source, '.grill-us-skills-fixture.json'), JSON.stringify({ purpose: 'grill-us independent skills tests' }));
  write(path.join(source, 'packaging/grill-us.json'), fs.readFileSync(path.join(repository, 'packaging/grill-us.json')));
  const metadata = JSON.parse(fs.readFileSync(path.join(source, 'packaging/grill-us.json'), 'utf8'));
  for (const relative of metadata.sourceFiles) write(path.join(source, '.agents/skills', relative), fs.readFileSync(path.join(repository, '.agents/skills', relative)));
  const { outputRoot } = buildSkills({ repoRoot: source });
  const publicNames = fs.readdirSync(outputRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  assert.equal(publicNames.length, 15);
  assert(publicNames.every(name => name.startsWith('prj-') && !name.includes('worktree')));

  const helpers = {};
  for (const name of ['prj-memory-execute', 'prj-memory-plan']) {
    // 그 스킬 폴더 하나만 따로 설치한 것처럼 복사한다.
    fs.cpSync(path.join(outputRoot, name), path.join(install, name, name), { recursive: true });
    const found = [];
    (function walk(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.name === 'worktrees.mjs') found.push(file);
      }
    })(path.join(install, name, name));
    assert.equal(found.length, 1, name);
    const helper = found[0];
    assert.deepEqual(fs.readFileSync(helper), fs.readFileSync(helperSource));
    const guide = fs.readFileSync(path.join(path.dirname(helper), 'worktrees.md'), 'utf8');
    assert(guide.includes('[도우미](worktrees.mjs)'));
    const conventions = fs.readFileSync(path.join(path.dirname(helper), 'conventions.md'), 'utf8');
    assert(conventions.includes('(worktrees.md#identity)'));
    helpers[name] = helper;
  }
  const before = snapshot(fx.base);
  for (const target of [fx.root, fx.worker, fx.integration, fx.plain, fx.other, path.join(fx.base, 'missing')]) {
    const expected = inspect(target);
    for (const helper of Object.values(helpers)) assert.deepEqual(inspectWith(helper, target), expected, target);
  }
  withFile(registryFile(), changedRegistry(value => { value.version = 2; }), () => {
    for (const helper of Object.values(helpers)) assert.equal(inspectWith(helper, fx.root).reason, 'unsupported-version');
  });
  // 링크(junction)로 설치한 폴더를 거쳐 실행해도 같은 판정을 출력한다. import만 하면 실행하지 않는다.
  const linked = path.join(install, 'linked');
  fs.symlinkSync(path.join(install, 'prj-memory-execute'), linked, 'junction');
  try {
    const viaLink = path.join(linked, path.relative(path.join(install, 'prj-memory-execute'), helpers['prj-memory-execute']));
    for (const target of [fx.root, fx.worker, path.join(fx.base, 'missing')]) assert.deepEqual(inspectWith(viaLink, target), inspect(target), target);
    const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(viaLink).href)});`],
      { cwd: fx.base, env: fx.env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.stdout, '');
  } finally {
    removeLink(linked);
  }
  assert.deepEqual(snapshot(fx.base), before);
});
