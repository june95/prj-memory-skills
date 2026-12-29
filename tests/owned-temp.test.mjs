import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { listFolder, ownedTemp } from './helpers/owned-temp.mjs';

// 자식 프로세스의 임시 폴더를 이 시험의 소유 폴더로 바꿔, 공용 임시 폴더의 다른 실행에 닿지 않는다.
const windows = process.platform === 'win32';
const area = fs.realpathSync.native(ownedTemp(path.join(fs.realpathSync.native(os.tmpdir()), 'grill-owned-temp-')));
const children = new Set();
after(async () => {
  // 시험이 중간에 실패해도 기다리는 자식을 남기지 않는다.
  await Promise.all([...children].map(child => { const closed = once(child, 'close'); child.kill('SIGKILL'); return closed; }));
  fs.rmSync(area, { recursive: true });
});
const childSource = path.join(area, 'child.mjs');
fs.writeFileSync(childSource, `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const [mode, fault] = process.argv.slice(2);
const failing = (name, code, only = () => true) => { const real = fs[name]; fs[name] = (file, ...rest) => { if (only(file)) throw Object.assign(new Error(code), { code }); return real(file, ...rest); }; };
if (fault === 'outside') { const native = fs.realpathSync.native; fs.realpathSync.native = file => path.basename(file) === 'inner' ? path.parse(file).root : native(file); }
if (fault === 'busy') failing('rmSync', 'EBUSY');
if (fault === 'moving') failing('rmSync', 'ENOENT');
if (fault === 'raced') { let first = true; failing('lstatSync', 'ENOENT', file => file.endsWith('.txt') && first && !(first = false)); }
if (fault === 'dying') fs.rmSync = () => process.kill(process.pid, 'SIGKILL');
if (fault === 'stuck') failing('unlinkSync', 'EPERM', file => file.endsWith('.txt'));
const { ownedTemp } = await import(${JSON.stringify(new URL('./helpers/owned-temp.mjs', import.meta.url).href)});
const root = ownedTemp(path.join(fs.realpathSync.native(os.tmpdir()), 'grill-wt-child-'));
fs.mkdirSync(path.join(root, 'inner'));
fs.writeFileSync(path.join(root, 'inner', 'object'), 'x', { mode: 0o444 });
process.stdout.write(path.basename(root) + '\\n');
if (mode === 'hold') process.stdin.resume();
if (mode === 'clean') { fs.unlinkSync(path.join(root, 'inner', 'object')); fs.rmdirSync(path.join(root, 'inner')); fs.rmdirSync(root); }
`);

let count = 0;
function place() {
  const temp = path.join(area, 'temp' + ++count), lists = path.join(temp, listFolder);
  fs.mkdirSync(temp);
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  const at = {
    temp,
    env,
    folder: lists,
    lists: () => fs.existsSync(lists) ? fs.readdirSync(lists).sort() : [],
    left: () => fs.readdirSync(temp).filter(name => name !== listFolder).sort(),
    /** 폴더를 만들고 스스로 끝난다. clean이면 자기 폴더를 지운다. */
    run(mode, fault = '') {
      const result = spawnSync(process.execPath, [childSource, mode, fault], { env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    },
    /** 폴더를 만든 채 기다린다. */
    async hold() {
      const child = spawn(process.execPath, [childSource, 'hold'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
      children.add(child);
      const [chunk] = await once(child.stdout, 'data');
      const end = async how => { const closed = once(child, 'close'); how(); await closed; children.delete(child); };
      return { name: String(chunk).trim(), kill: () => end(() => child.kill('SIGKILL')), finish: () => end(() => child.stdin.end()) };
    },
    /** 강제 종료된 실행 하나가 남긴 폴더와 목록이다. */
    async killed() {
      const before = at.lists(), run = await at.hold();
      await run.kill();
      const list = at.lists().filter(name => !before.includes(name));
      assert.equal(list.length, 1);
      return { name: run.name, list: list[0] };
    },
  };
  return at;
}

const outside = name => {
  const folder = path.join(area, name);
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, 'keep.txt'), 'keep');
  return { folder, kept: () => assert.equal(fs.readFileSync(path.join(folder, 'keep.txt'), 'utf8'), 'keep') };
};

test('the next run removes the folder of a killed run and nothing else', async () => {
  const at = place(), alive = await at.hold(), ended = at.run('leave'), killed = await at.killed(), linked = outside('linked');
  fs.symlinkSync(linked.folder, path.join(at.temp, killed.name, 'link'), 'junction');
  fs.mkdirSync(path.join(at.temp, 'grill-wt-child-abc123'));
  assert(at.left().includes(killed.name));
  at.run('clean');
  // 살아 있는 실행의 것, 스스로 끝난 실행이 남긴 것, 목록에 없는 것은 남는다.
  assert.deepEqual(at.left(), [alive.name, ended, 'grill-wt-child-abc123'].sort());
  linked.kept();
  assert.equal(at.lists().length, 1);
  await alive.finish();
  // 스스로 끝난 실행의 폴더는 그 뒤에도 지우지 않는다.
  assert.deepEqual(at.lists(), []);
  at.run('clean');
  assert(at.left().includes(alive.name));
});

test('a list never reaches beyond the folders that tests make', async () => {
  const at = place(), { name: gone, list } = await at.killed(), linked = outside('beyond');
  for (const name of ['other-ABC123', 'grill-short', 'grill-wt-real-ABC123', 'grill-wt-resume']) fs.mkdirSync(path.join(at.temp, name));
  fs.symlinkSync(linked.folder, path.join(at.temp, 'grill-wt-link-ABC123'), 'junction');
  fs.writeFileSync(path.join(at.temp, 'grill-wt-file-ABC123'), 'file');
  const names = ['..', '.', '', 'other-ABC123', 'grill-short', '../beyond', 'grill-wt-real-ABC123/..', linked.folder, listFolder,
    'grill-wt-link-ABC123', 'grill-wt-file-ABC123', 'grill-wt-none-ABC123', gone];
  // 마지막 줄은 적다가 끊긴 이름이다.
  fs.writeFileSync(path.join(at.folder, list), names.join('\n') + '\ngrill-wt-resume');
  fs.writeFileSync(path.join(at.folder, 'notes.txt'), 'grill-wt-real-ABC123\n');
  fs.mkdirSync(path.join(at.folder, list.replace(/.{8}\.txt$/, '00000000.txt')));
  at.run('clean');
  assert.deepEqual(at.left(), ['grill-short', 'grill-wt-file-ABC123', 'grill-wt-link-ABC123', 'grill-wt-real-ABC123', 'grill-wt-resume', 'other-ABC123']);
  linked.kept();
  assert.deepEqual(at.lists(), ['notes.txt', list.replace(/.{8}\.txt$/, '00000000.txt')].sort());
});

test('a list from another process namespace or in a folder of others is not used', async () => {
  const at = place(), killed = await at.killed();
  const foreign = killed.list.replace(/-([0-9a-f]{12})-/, (_, scope) => `-${scope.replace(/./g, digit => digit === '0' ? '1' : '0')}-`);
  fs.renameSync(path.join(at.folder, killed.list), path.join(at.folder, foreign));
  at.run('clean');
  assert.deepEqual(at.left(), [killed.name]);
  assert.deepEqual(at.lists(), [foreign]);
  // 다른 사용자가 쓸 수 있는 목록 폴더(POSIX)나 다른 곳을 가리키는 목록 폴더는 읽지도 쓰지도 않는다.
  const shared = place(), other = await shared.killed(), moved = path.join(area, 'moved');
  if (!windows) {
    fs.chmodSync(shared.folder, 0o777);
    shared.run('leave');
    fs.chmodSync(shared.folder, 0o700);
    assert.deepEqual(shared.lists(), [other.list]);
  }
  fs.renameSync(shared.folder, moved);
  fs.symlinkSync(moved, shared.folder, 'junction');
  shared.run('leave');
  assert(shared.left().includes(other.name));
  assert.deepEqual(fs.readdirSync(moved), [other.list]);
});

test('a folder that leads outside is kept, and one that cannot be removed is tried again', async () => {
  const at = place(), first = await at.killed();
  for (const fault of ['busy', 'moving']) {
    at.run('clean', fault);
    assert.deepEqual(at.left(), [first.name], fault);
    assert.equal(at.lists().length, 1, fault);
  }
  at.run('clean');
  assert.deepEqual(at.left(), []);
  assert.deepEqual(at.lists(), []);
  // 살펴보는 사이에 목록 하나가 없어져도 나머지 목록은 정리한다.
  const pair = [await at.hold(), await at.hold()];
  for (const run of pair) await run.kill();
  at.run('clean', 'raced');
  assert.equal(at.left().length, 1);
  at.run('clean');
  assert.deepEqual(at.left(), []);
  // 폴더로 보이지만 실제 경로가 밖인 경우를 흉내 낸다.
  const second = await at.killed();
  at.run('clean', 'outside');
  assert.deepEqual(at.left(), [second.name]);
});

test('a volume junction inside a folder keeps the folder and its target', { skip: !windows && 'Windows에만 있다' }, async () => {
  const at = place(), killed = await at.killed(), target = outside('volume'), link = path.join(at.temp, killed.name, 'inner', 'volume');
  const volume = spawnSync('mountvol', [path.parse(area).root.slice(0, 2), '/L'], { encoding: 'utf8' }).stdout.match(/\\\\\?\\Volume\{[0-9A-Fa-f-]+\}\\/)?.[0];
  assert(volume, 'mountvol에서 볼륨 GUID 경로를 얻지 못함');
  const made = spawnSync('cmd.exe', ['/d', '/c', 'mklink', '/J', link, volume + target.folder.slice(path.parse(area).root.length)], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stdout + made.stderr);
  assert(fs.lstatSync(link).isDirectory());
  at.run('clean');
  assert.deepEqual(at.left(), [killed.name]);
  target.kept();
  fs.rmdirSync(link);
});

test('a run that ended by itself keeps its folder even when its list cannot be deleted', () => {
  const at = place(), name = at.run('leave', 'stuck');
  assert.equal(at.lists().length, 1);
  at.run('clean');
  assert.deepEqual(at.left(), [name]);
  assert.deepEqual(at.lists(), []);
});

test('runs that start together remove the leftovers once and keep their own folders', async () => {
  const at = place();
  for (const run of await Promise.all([1, 2, 3].map(() => at.hold()))) await run.kill();
  const runs = await Promise.all([1, 2, 3, 4, 5, 6].map(() => at.hold()));
  assert.deepEqual(at.left(), runs.map(run => run.name).sort());
  assert.equal(at.lists().length, 6);
  for (const run of runs) await run.finish();
});

test('a run that is killed while it cleans up leaves nothing for good', async () => {
  const at = place();
  await at.killed();
  assert.notEqual(spawnSync(process.execPath, [childSource, 'clean', 'dying'], { env: at.env }).status, 0);
  assert.equal(at.left().length, 2);
  at.run('clean');
  assert.deepEqual(at.left(), []);
  assert.deepEqual(at.lists(), []);
});

test('a folder that a product script makes is recorded before the script fills it', async () => {
  const at = place(), source = `
import fs from 'node:fs';
import { createGitFixture } from ${JSON.stringify(new URL('../scripts/validate-skills.mjs', import.meta.url).href)};
import { prepareSkillsCutover } from ${JSON.stringify(new URL('../scripts/prepare-skills-cutover.mjs', import.meta.url).href)};
import { createRun } from ${JSON.stringify(new URL('./helpers/skills-install.mjs', import.meta.url).href)};
import { main } from ${JSON.stringify(new URL('../scripts/eval-skill-behavior.mjs', import.meta.url).href)};
const maker = { createGitFixture, prepareSkillsCutover, createRun, dryRun: () => main(['--model', 'test-model', '--dry-run', '--scenario', 'review-clean-diff']) }[process.argv[1]];
// 폴더를 만든 직후 첫 내용을 쓰기 전에 강제 종료된다.
const make = fs.mkdtempSync;
fs.mkdtempSync = (...args) => { make(...args); process.kill(process.pid, 'SIGKILL'); };
await maker();`;
  for (const maker of ['createGitFixture', 'prepareSkillsCutover', 'createRun', 'dryRun']) {
    const result = spawnSync(process.execPath, ['--import', new URL('./helpers/record-temps.mjs', import.meta.url).href, '--input-type=module', '-e', source, maker], { env: at.env, encoding: 'utf8' });
    assert.notEqual(result.status, 0, maker);
    assert.equal(at.left().length, 1, maker + result.stderr);
    at.run('clean');
    assert.deepEqual(at.left(), [], maker);
  }
});

test('a prefix that the cleanup would never recognise is refused', () => {
  const before = fs.readdirSync(area);
  for (const prefix of ['other-', 'grill-', 'grill-WT-', 'grill-wt2-']) assert.throws(() => ownedTemp(path.join(area, prefix)), /접두사/, prefix);
  assert.deepEqual(fs.readdirSync(area), before);
});
