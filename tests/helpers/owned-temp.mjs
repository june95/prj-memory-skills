// 시험이 OS 임시 폴더에 만든 폴더를 프로세스별 목록에 적고, 강제 종료된 실행이 남긴 것을 다음 실행이 치운다.
// 스스로 끝난 프로세스는 목록을 지운다. 그때 남아 있는 폴더는 실패 근거일 수 있어 아무도 지우지 않는다.
// 시험만 종료되고 그 자식이 잠시 더 도는 동안에도 정리할 수 있다. 지워지는 것은 그 시험의 임시 폴더뿐이다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

export const listFolder = 'grill-us-test-runs';
const listName = /^([1-9]\d*)-([0-9a-f]{12})-[0-9a-f]{16}\.txt$/;
// mkdtemp가 끝에 붙인 여섯 글자까지 맞는 이름만 지운다.
const ownedName = /^(?:grill|skill-audit|release-tester)-[a-z-]*-[A-Za-z0-9]{6}$/;
const lists = new Map();
const user = process.getuid?.();
const make = fs.mkdtempSync;

/** 프로세스 번호가 통하는 범위다. 임시 폴더를 함께 쓰는 컨테이너의 번호를 이 범위의 것으로 보지 않는다. 알 수 없으면 null이다. */
const scope = (() => {
  try {
    const space = process.platform === 'linux' ? fs.readlinkSync('/proc/self/ns/pid') : '';
    return createHash('sha256').update(os.hostname() + '\0' + space).digest('hex').slice(0, 12);
  } catch { return null; }
})();

const long = file => path.toNamespacedPath(file);
const mine = stat => user === undefined || stat.uid === user;
const newList = folder => path.join(folder, `${process.pid}-${scope}-${randomBytes(8).toString('hex')}.txt`);

/** 확인할 수 없으면 살아 있는 것으로 본다. 번호가 다른 프로그램에 다시 쓰였어도 지우지 않는다. */
function running(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

/** 목록 폴더를 이 사용자만 쓸 수 있을 때만 true다. 공용 임시 폴더에서는 다른 계정이 같은 이름을 먼저 만들 수 있다. */
function trusted(folder) {
  try { fs.mkdirSync(folder, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(folder);
  return stat.isDirectory() && fs.realpathSync.native(folder) === folder && mine(stat) && (user === undefined || (stat.mode & 0o022) === 0);
}

/**
 * 안의 모든 폴더가 실제로 그 자리에 있을 때만 true다. 볼륨을 가리키는 junction은 폴더 목록에는 링크로,
 * lstat에는 폴더로 보이므로 항목마다 lstat로 가린다. 보통 링크는 삭제가 링크 자체만 지운다.
 */
function contained(folder, device) {
  if (fs.realpathSync.native(long(folder)) !== folder) return false;
  return fs.readdirSync(long(folder)).every(name => {
    const item = path.join(folder, name), stat = fs.lstatSync(long(item));
    return !stat.isDirectory() || stat.dev === device && contained(item, device);
  });
}

/** 사라진 프로세스의 목록을 이름 바꾸기로 하나씩 넘겨받는다. 지우지 못한 폴더는 넘겨받은 목록에 남겨 다음 실행이 다시 본다. */
function sweep(parent, folder) {
  for (const name of fs.readdirSync(folder)) {
    const [, pid, where] = listName.exec(name) ?? [];
    if (!pid || where !== scope || running(Number(pid))) continue;
    const list = path.join(folder, name), taken = newList(folder);
    // 다른 실행이 먼저 가져갔거나 스스로 끝나며 지운 목록이면 다음 목록을 본다.
    try {
      if (!fs.lstatSync(list).isFile()) continue;
      fs.renameSync(list, taken);
    } catch { continue; }
    // 줄바꿈으로 끝나지 않은 줄은 적다가 끊긴 것이라 쓰지 않는다.
    const left = fs.readFileSync(taken, 'utf8').split('\n').slice(0, -1).filter(item => ownedName.test(item)).filter(item => {
      const root = path.join(parent, item);
      try {
        const stat = fs.lstatSync(root);
        if (stat.isDirectory() && mine(stat) && contained(root, stat.dev)) fs.rmSync(long(root), { recursive: true, maxRetries: 2 });
        return false;
      } catch { return fs.existsSync(root); }
    });
    if (left.length) fs.writeFileSync(taken, left.join('\n') + '\n');
    else fs.unlinkSync(taken);
  }
}

/** 이미 만든 임시 폴더를 이 프로세스의 목록에 적는다. 목록을 다루지 못해도 시험은 계속한다. */
export function recordTemp(root) {
  try {
    const real = fs.realpathSync.native(root), parent = path.dirname(real);
    if (!scope || parent !== fs.realpathSync.native(os.tmpdir()) || !ownedName.test(path.basename(real))) return root;
    const folder = path.join(parent, listFolder), first = !lists.has(parent);
    if (first) {
      if (!trusted(folder)) return root;
      lists.set(parent, newList(folder));
    }
    // 정리하는 동안 종료돼도 이 폴더가 남지 않게 먼저 적는다.
    fs.appendFileSync(lists.get(parent), path.basename(real) + '\n');
    if (first) try { sweep(parent, folder); } catch { /* 다음 실행이 다시 본다 */ }
  } catch { /* 적지 못한 폴더는 지금처럼 시험의 after가 치운다 */ }
  return root;
}

/** fs.mkdtempSync와 같다. OS 임시 폴더 바로 아래에 만들었으면 목록에 적는다. 정리할 수 없는 접두사는 거절한다. */
export function ownedTemp(prefix) {
  if (!ownedName.test(path.basename(prefix) + 'aaaaaa')) throw new Error('정리할 수 없는 임시 폴더 접두사: ' + path.basename(prefix));
  return recordTemp(make(prefix));
}

process.on('exit', () => {
  for (const list of lists.values()) {
    try { fs.unlinkSync(list); } catch {
      // 지우지 못한 목록이 강제 종료로 보이지 않게 비운다.
      try { fs.truncateSync(list); } catch { /* 적은 폴더가 없으면 목록도 없다 */ }
    }
  }
});
