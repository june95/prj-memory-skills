import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// .memory/history의 오늘 파일 끝에 기록 하나를 덧붙인다.
// 사용법: node append-history.mjs <.memory 경로> <본문 파일>
//   본문 파일(UTF-8)의 첫 줄은 `title: <번호 없는 제목>`이고, 나머지는 `- <키>: <값>` 필드 줄과
//   그 아래 두 칸 이상(또는 탭)을 들여 쓴 줄이다.
// 성공: exit 0, stdout {"record":N,"file":"history/YYYY-MM-DD.md"}
// 형식 위반·겹친 쓰기: exit 1, stdout {"status":"issues","issues":[{code,line?,value?}]}
// 입력 오류: exit 2, stdout {"status":"error","error":{code,target?,file?}}
//   target은 원인의 위치(arguments·memory·body·history)이고, 예상하지 못한 오류(internal)에는 없다.
//   file은 날짜 이름(YYYY-MM-DD.md)의 이력 파일이 원인일 때의 그 이름이다. 다른 파일 이름은 적지 않는다.
// exit 1·2는 history의 .md를 바꾸지 않는다. 만든 임시 파일과 history 폴더는 지우며, 지우지 못한 `.tmp`는 남을 수 있다.
// 출력에 경로와 본문 원문을 옮기지 않는다. field-duplicate의 값만 본문의 키 이름이다.
// 잠금은 두지 않는다(State Ownership). 이름을 바꾸기 직전에 다시 읽어 그사이의 다른 쓰기를 거른다.
// `.memory/worktrees`가 있는 관리 공간에서는 아무것도 쓰지 않고 exit 2 managed-workspace로 멈춘다. 그 공간은 쓰기 관문
// (worktrees.mjs write)이 잠금 안에서 planAppend로 같은 번호·형식을 정해 덧붙인다.

const bodyLimit = 1024 * 1024;
const historyLimit = 32 * 1024 * 1024;

class InputError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

class RecordIssues extends Error {
  constructor(issues) {
    super('issues');
    this.issues = issues;
  }
}

const datedName = /^\d{4}-\d{2}-\d{2}\.md$/;

// action이 낸 입력 오류에 원인의 위치를 적는다. 안쪽에서 먼저 적은 위치는 그대로 둔다.
// 본문과 이력이 같은 함수로 읽으므로 위치는 부르는 쪽이 정한다.
function at(target, action, name = '') {
  try {
    return action();
  } catch (error) {
    if (error instanceof InputError && !error.target) {
      error.target = target;
      if (datedName.test(name)) error.file = name;
    }
    throw error;
  }
}

const pad = (value, width = 2) => String(value).padStart(width, '0');
const dayOf = date => `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

// 초까지와 ±hh:mm offset이다. UTC도 +00:00으로 쓴다.
function stamp(date) {
  const minutes = -date.getTimezoneOffset();
  const offset = Math.abs(minutes);
  return `${dayOf(date)}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${minutes < 0 ? '-' : '+'}${pad(Math.floor(offset / 60))}:${pad(offset % 60)}`;
}

function validStamp(value) {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?[+-](\d{2}):(\d{2})$/);
  if (!match) return false;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return year >= 1000 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day &&
    hour < 24 && minute < 60 && second < 60 && offsetHour <= 14 && offsetMinute < 60;
}

// 제목 형식은 conventions.md History 표와 같다.
const planId = '\\d{4}-\\d{2}-\\d{2}-[A-Za-z0-9][A-Za-z0-9._-]*';
const taskTitle = new RegExp(`^task-(registered|revision|blocked|unblocked|done)-${planId}-P\\d{2}-T\\d{2}$`);
const activityTargets = {
  decision: new RegExp(`^${planId}$`),
  push: /^[\p{L}\p{N}][\p{L}\p{N}._/+-]*$/u,
  install: /^[\p{L}\p{N}@][\p{L}\p{N}._/@+-]*$/u,
  tidy: /^memory$/,
  compaction: /^current$/,
  migration: new RegExp(`^${planId}$`),
  change: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
};
const taskFields = ['Task', 'Result', 'Evidence', 'Status'];
const activityFields = ['Target', 'Result', 'Status'];
const changeFields = ['What / Why', 'Commit', 'Environment', 'Verification', 'Request / Approval', 'Related', 'Status'];

// 제목에 맞는 필수 필드와 Status 허용 값이다. 제목이 틀려도 앞부분(task-, activity-<kind>-)으로 종류를 알 수 있으면
// 그 규칙으로 필드를 함께 확인해 한 번에 알린다.
function rulesFor(title) {
  const task = title.match(taskTitle);
  if (task) {
    const blocked = task[1] === 'blocked';
    return { valid: true, required: blocked ? [...taskFields, 'Blocker / Next Action'] : taskFields, statuses: blocked ? ['차단'] : ['완료'] };
  }
  if (title.startsWith('task-')) return { valid: false, required: taskFields, statuses: ['완료', '차단'] };
  const activity = title.match(/^activity-([a-z]+)-(.+)$/);
  if (activity && Object.hasOwn(activityTargets, activity[1])) {
    const [, kind, target] = activity;
    const valid = activityTargets[kind].test(target);
    if (kind === 'tidy') return { valid, required: [], statuses: ['완료', '중단', '실패'] };
    if (kind === 'change') return { valid, required: changeFields, statuses: ['완료', '차단'] };
    return { valid, required: activityFields, statuses: ['완료', '차단'] };
  }
  return { valid: false, required: [], statuses: null };
}

// 탭 밖의 제어 문자(줄 끝이 아닌 CR 포함), 줄·문단 구분 문자, 방향 제어 문자다.
const unsafe = /(?!\t)[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u;

// 본문을 확인해 제목과 기록에 넣을 줄을 돌려준다. 문제는 모두 모아 RecordIssues로 알린다.
function parseBody(text, now) {
  const issues = [];
  const lines = text.split('\n');
  while (lines.length > 1 && lines.at(-1).trim() === '') lines.pop();
  lines.forEach((line, index) => {
    if (unsafe.test(line)) issues.push({ code: 'unsafe-char', line: index + 1 });
  });
  // 줄 구분 문자가 든 줄도 필드로 읽고, 그 문자는 위 unsafe-char로만 알린다.
  // 제목 줄은 정규식 되추적 없이 앞에서 한 번만 자른다.
  const head = lines[0].startsWith('title: ') ? lines[0].slice('title: '.length).trim() : null;
  const title = head ?? '';
  const rules = rulesFor(title);
  if (head === null || !rules.valid) issues.push({ code: 'title', line: 1 });

  const fields = new Map();
  let last = null;
  let first = -1;
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index];
    const number = index + 1;
    if (line.trim() === '') continue;
    const field = line.match(/^- (\S[^:]*?):(?: (.*))?$/s);
    if (field) {
      const key = field[1].trim();
      if (first < 0) first = index;
      last = { line: number, value: field[2] ?? '', more: [] };
      if (fields.has(key)) issues.push({ code: 'field-duplicate', line: number, value: key });
      else fields.set(key, last);
      continue;
    }
    if (last && /^(?: {2,}|\t)/.test(line)) {
      last.more.push(line);
      continue;
    }
    issues.push({ code: 'body-line', line: number });
  }

  const filled = entry => Boolean(entry) && (entry.value.trim() !== '' || entry.more.some(line => line.trim() !== ''));
  for (const key of rules.required) {
    const entry = fields.get(key);
    if (!filled(entry)) issues.push(entry ? { code: 'missing-field', line: entry.line, value: key } : { code: 'missing-field', value: key });
  }
  // Status·Checked At은 한 줄 값이다. 비어 있는 필수 Status는 위 missing-field로 이미 알렸다.
  const single = entry => entry.more.every(line => line.trim() === '') ? entry.value.trim() : null;
  const status = fields.get('Status');
  if (status && rules.statuses && !(rules.required.includes('Status') && !filled(status)) && !rules.statuses.includes(single(status))) {
    issues.push({ code: 'status', line: status.line });
  }
  const checkedAt = fields.get('Checked At');
  if (checkedAt && !validStamp(single(checkedAt) ?? '')) issues.push({ code: 'checked-at', line: checkedAt.line });
  const order = issue => issue.line ?? Number.MAX_SAFE_INTEGER;
  if (issues.length) throw new RecordIssues(issues.sort((a, b) => order(a) - order(b)));

  const record = first < 0 ? [] : lines.slice(first);
  if (!checkedAt) record.unshift(`- Checked At: ${stamp(now)}`);
  return { title, record };
}

// 파일 오류는 그 코드(예: ENOENT)로 알린다. 코드가 없는 오류는 그대로 던져 internal이 된다.
const fsError = error => error instanceof InputError || typeof error?.code !== 'string' ? error : new InputError(error.code);

function lstat(file) {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw fsError(error);
  }
}

function realPath(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (error) {
    throw fsError(error);
  }
}

// 제한된 크기의 일반 파일 하나를 읽는다. 링크는 부르는 쪽이 먼저 거른다.
function readLimited(file, limit) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw fsError(error);
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile()) throw new InputError('not-regular-file');
    if (opened.size > limit) throw new InputError('too-large');
    // 읽는 동안 늘어난 파일의 앞부분만 받아들이지 않도록 한 바이트 더 읽는다.
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const read = fs.fstatSync(fd, { bigint: true });
    if (size > limit || read.size > limit) throw new InputError('too-large');
    if (BigInt(size) !== opened.size || read.size !== opened.size || read.dev !== opened.dev || read.ino !== opened.ino ||
        read.mtimeNs !== opened.mtimeNs || read.ctimeNs !== opened.ctimeNs) {
      throw new RecordIssues([{ code: 'changed-during-write' }]);
    }
    return Buffer.from(bytes.subarray(0, size));
  } catch (error) {
    throw fsError(error);
  } finally {
    fs.closeSync(fd);
  }
}

// 본문과 history의 .md는 UTF-8로 엄격하게 읽는다. 맨 앞 BOM 하나는 뺀다.
function decode(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new InputError('invalid-utf8');
  }
}

// 본문 파일은 어디에 있어도 읽기만 한다. FIFO 같은 특수 파일은 열기 전에 거절한다.
function readBody(file) {
  let status;
  try {
    status = fs.statSync(file);
  } catch (error) {
    throw fsError(error);
  }
  if (!status.isFile()) throw new InputError('not-regular-file');
  return decode(readLimited(file, bodyLimit)).replace(/\r\n/g, '\n');
}

const identity = value => process.platform === 'win32' ? value.toLowerCase() : value;

// Windows의 볼륨 GUID junction·마운트 지점은 lstat가 링크가 아닌 폴더로 돌려준다.
// 실제 경로가 부모의 실제 경로 + 이름과 다르면 링크로 보고 거절한다.
function assertDirect(dir, parentReal) {
  if (identity(realPath(dir)) !== identity(path.join(parentReal, path.basename(dir)))) throw new InputError('link-in-path');
}

function memoryDir(given) {
  const resolved = path.resolve(given);
  if (path.basename(resolved) !== '.memory') throw new InputError('not-memory-dir');
  const status = lstat(resolved);
  if (status?.isSymbolicLink()) throw new InputError('link-in-path');
  if (!status?.isDirectory()) throw new InputError('not-memory-dir');
  const parentReal = realPath(path.dirname(resolved));
  assertDirect(resolved, parentReal);
  return { dir: resolved, real: path.join(parentReal, '.memory') };
}

// history 폴더의 상태다. 없으면 null이고, 링크·junction이면 거절한다.
function historyDir(dir, memoryReal) {
  const status = lstat(dir);
  if (status?.isSymbolicLink()) throw new InputError('link-in-path');
  if (status && !status.isDirectory()) throw new InputError('not-regular-file');
  if (status) assertDirect(dir, memoryReal);
  return status;
}

// .md 하나에서 줄 맨 앞의 `## [기록 N]` 중 가장 큰 N이다. 들여 쓴 줄은 세지 않는다.
function maxRecordIn(file) {
  const status = lstat(file);
  // 목록에 있는데 찾을 수 없으면(이름을 UTF-8로 읽지 못한 POSIX 파일 포함) 건너뛰지 않고 멈춘다.
  if (!status) throw new InputError('ENOENT');
  if (status.isSymbolicLink()) throw new InputError('link-in-path');
  if (!status.isFile()) throw new InputError('not-regular-file');
  let max = 0;
  for (const match of decode(readLimited(file, historyLimit)).matchAll(/^## \[기록 (\d+)\]/gm)) {
    max = Math.max(max, Number(match[1]));
  }
  return max;
}

// history의 모든 .md에서 가장 큰 기록 번호와 그 번호가 든 파일 이름이다. .md가 아닌 파일은 세지 않는다.
// 다른 인코딩으로 쓰인 기록 줄을 놓쳐 번호가 겹치지 않도록, UTF-8이 아닌 .md가 있으면 멈춘다.
function lastRecord(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    throw fsError(error);
  }
  let last = { number: 0, name: '' };
  for (const name of names) {
    if (!/\.md$/i.test(name)) continue;
    const number = at('history', () => maxRecordIn(path.join(dir, name)), name);
    if (number > last.number) last = { number, name };
  }
  return last;
}

// 오늘 파일의 지금 bytes와 권한이다. 없으면 null이다.
function readToday(file) {
  const status = lstat(file);
  if (!status) return null;
  if (status.isSymbolicLink()) throw new InputError('link-in-path');
  if (!status.isFile()) throw new InputError('not-regular-file');
  return { bytes: readLimited(file, historyLimit), mode: Number(status.mode) };
}

const sameDir = (before, after) => Boolean(after) && !after.isSymbolicLink() && after.isDirectory() &&
  before.dev === after.dev && before.ino === after.ino;

// 정리 중의 확인이다. 확인할 수 없으면 같은 폴더로 보지 않는다.
function stillSameDir(before, dir) {
  try {
    return sameDir(before, lstat(dir));
  } catch {
    return false;
  }
}

// 관리 공간(제어 폴더가 있는 `.memory`)인지 본다. 링크·파일이어도 있으면 관리 공간으로 보고 쓰지 않는다.
const managed = memory => lstat(path.join(memory.dir, 'worktrees')) !== null;

// 덧붙일 기록을 정한다. 본문 확인, 번호(전체 최대 + 1), 오늘 파일의 지금 bytes와 덧붙인 결과다. 아무것도 쓰지 않는다.
function compose(memory, body, now) {
  const { title, record } = parseBody(body, now);

  const dir = path.join(memory.dir, 'history');
  const before = historyDir(dir, memory.real);
  const last = before ? lastRecord(dir) : { number: 0, name: '' };
  const next = last.number + 1;
  const today = dayOf(now);
  const name = today + '.md';
  const target = path.join(dir, name);
  return at('history', () => {
    const old = before ? readToday(target) : null;
    // 소유자 쓰기 권한이 없는(읽기 전용) 오늘 파일은 어느 플랫폼에서도 바꾸지 않는다.
    if (old && !(old.mode & 0o200)) throw new InputError('write-failed');

    const bytes = appendRecord(old ? old.bytes : Buffer.alloc(0), today, next, title, record);
    // 덧붙인 결과가 history 파일 한도를 넘으면 이후 실행이 모두 막히므로 쓰기 전에 멈춘다.
    if (bytes.length > historyLimit) throw new InputError('too-large');
    return { dir, before, last: last.name, next, title, today, name, target, old, bytes };
  }, name);
}

// bytes 끝에 기록 하나를 덧붙인 내용이다. 기존 파일의 줄바꿈을 따르고, 앞 기록과는 빈 줄 하나로 나눈다. 빈 내용은 머리말부터 쓴다.
function appendRecord(bytes, today, next, title, record) {
  const eol = bytes.includes('\r\n') ? '\r\n' : '\n';
  const tail = bytes.subarray(-4).toString('latin1');
  let prefix = '';
  if (bytes.length === 0) prefix = `# ${today}${eol}${eol}`;
  else if (!tail.endsWith('\n')) prefix = eol + eol;
  else if (!tail.endsWith('\n\n') && !tail.endsWith('\r\n\r\n')) prefix = eol;
  const text = prefix + [`## [기록 ${next}] ${title}`, '', ...record].join(eol) + eol;
  return Buffer.concat([bytes, Buffer.from(text, 'utf8')]);
}

const refuseManaged = memory => at('memory', () => {
  if (managed(memory)) throw new InputError('managed-workspace');
});

function append(args) {
  at('arguments', () => {
    if (args.length !== 2 || !args[0] || !args[1]) throw new InputError('usage');
  });
  const memory = at('memory', () => memoryDir(args[0]));
  refuseManaged(memory);
  const body = at('body', () => readBody(args[1]));
  return at('history', () => writeRecord(memory, body, new Date()));
}

// 본문을 오늘 파일 끝에 기록 하나로 덧붙인다.
function writeRecord(memory, body, now) {
  const { dir, last, next, today, name, target, old, bytes, ...rest } = compose(memory, body, now);
  // 안전한 정수를 넘은 번호는 반올림돼 다른 번호와 구분되지 않는다. 쓰기 관문은 planAppend의 번호를 스스로 확인하므로 여기서만 멈춘다.
  at('history', () => {
    if (!Number.isSafeInteger(next)) throw new InputError('record-number');
  }, last);
  let { before } = rest;
  // 폴더를 만들기 전에 이름을 정해, 여기서 실패해도 남는 것이 없다.
  const temp = path.join(dir, `.${today}.md.${crypto.randomBytes(8).toString('hex')}.tmp`);

  let created = false;
  let pending = false;
  try {
    if (!before) {
      try {
        fs.mkdirSync(dir);
      } catch {
        throw new InputError('write-failed');
      }
      created = true;
      before = historyDir(dir, memory.real);
      if (!before) throw new RecordIssues([{ code: 'changed-during-write' }]);
    }
    // 임시 파일을 만들기 직전과 이름을 바꾸기 직전에 history가 처음 본 그 폴더인지 확인한다.
    if (!sameDir(before, lstat(dir))) throw new RecordIssues([{ code: 'changed-during-write' }]);
    let fd;
    try {
      // 처음부터 기존 오늘 파일의 권한(없으면 기본값)으로 만들어, 더 넓은 권한으로 열려 있는 틈을 두지 않는다.
      fd = fs.openSync(temp, 'wx', old ? old.mode & 0o777 : 0o666);
    } catch {
      throw new InputError('write-failed');
    }
    pending = true;
    try {
      // POSIX에서는 umask로 줄어든 권한을 기존 오늘 파일과 같게 맞춘다. Windows의 mode는 읽기 전용 표시뿐이라 건드리지 않는다.
      if (old && process.platform !== 'win32') fs.fchmodSync(fd, old.mode & 0o777);
      let offset = 0;
      while (offset < bytes.length) offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
      fs.fsyncSync(fd);
    } catch {
      throw new InputError('write-failed');
    } finally {
      fs.closeSync(fd);
    }
    if (!sameDir(before, lstat(dir))) throw new RecordIssues([{ code: 'changed-during-write' }]);
    if (lastRecord(dir).number >= next) throw new RecordIssues([{ code: 'number-collision', value: next }]);
    const current = at('history', () => readToday(target), name);
    if (Boolean(current) !== Boolean(old) || (current && !current.bytes.equals(old.bytes))) {
      throw new RecordIssues([{ code: 'changed-during-write' }]);
    }
    // 그사이 관리 공간이 되었으면 쓰지 않는다(추가 방어).
    refuseManaged(memory);
    at('history', () => {
      try {
        fs.renameSync(temp, target);
      } catch {
        throw new InputError('write-failed');
      }
    }, old ? name : '');
    pending = false;
  } catch (error) {
    if (pending) {
      try {
        fs.unlinkSync(temp);
      } catch {
        // 지우지 못한 임시 파일은 .md가 아니어서 번호 계산에 들지 않는다.
      }
    }
    // 이번 실행이 만든 history가 그대로일 때만 지운다. 그사이 다른 파일이 생겨 비어 있지 않으면 남긴다.
    if (created && before && stillSameDir(before, dir)) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // 남긴다.
      }
    }
    throw error;
  }
  return { record: next, file: `history/${today}.md` };
}

/** 쓰기 관문이 읽는 본문이다. 형식은 CLI의 본문 파일과 같다(UTF-8, 1 MiB 이하, CRLF는 LF로). */
export const readHistoryBody = readBody;
/** 본문을 확인해 제목과 기록 줄을 돌려준다. 문제는 issues를 가진 오류로 알린다. */
export const parseHistoryBody = parseBody;

/**
 * 쓰기 관문이 잠금 안에서 부르는 계획 함수다. CLI와 같은 규칙으로 번호와 덧붙인 내용을 정하고 아무것도 쓰지 않는다.
 * 오류는 code(입력·파일 오류) 또는 issues(본문 형식)를 가진다.
 * @returns {{record:number,title:string,day:string,file:string,old:Buffer|null,mode:number|null,bytes:Buffer}}
 */
export function planAppend(memoryPath, text, now) {
  const memory = memoryDir(memoryPath);
  const { next, title, today, old, bytes } = compose(memory, text, now);
  return { record: next, title, day: today, file: `history/${today}.md`, old: old ? old.bytes : null, mode: old ? old.mode : null, bytes };
}

/**
 * 여러 기록을 순서대로 덧붙이는 계획이다(루트의 결과 수집). planAppend와 같은 규칙으로 첫 번호(전체 최대 + 1)부터 하나씩 늘리며
 * 오늘 파일 하나에 모두 덧붙인 내용을 정한다. 아무것도 쓰지 않는다. 본문 하나라도 형식이 틀리면 issues를 가진 오류다.
 * @returns {{records:{record:number,title:string}[],day:string,file:string,old:Buffer|null,mode:number|null,bytes:Buffer}}
 */
export function planAppendAll(memoryPath, texts, now) {
  const memory = memoryDir(memoryPath);
  const parsed = texts.map(text => parseBody(text, now));
  const dir = path.join(memory.dir, 'history');
  const before = historyDir(dir, memory.real);
  let next = (before ? lastRecord(dir).number : 0) + 1;
  const today = dayOf(now);
  const old = before ? readToday(path.join(dir, today + '.md')) : null;
  if (old && !(old.mode & 0o200)) throw new InputError('write-failed');
  let bytes = old ? old.bytes : Buffer.alloc(0);
  const records = [];
  for (const { title, record } of parsed) {
    bytes = appendRecord(bytes, today, next, title, record);
    records.push({ record: next, title });
    next++;
  }
  if (bytes.length > historyLimit) throw new InputError('too-large');
  return { records, day: today, file: `history/${today}.md`, old: old ? old.bytes : null, mode: old ? old.mode : null, bytes };
}

function main() {
  let result;
  try {
    result = append(process.argv.slice(2));
  } catch (error) {
    if (error instanceof RecordIssues) {
      process.stdout.write(JSON.stringify({ status: 'issues', issues: error.issues }) + '\n');
      process.exitCode = 1;
      return;
    }
    // 경로와 본문은 출력에 반복하지 않는다. 예상하지 못한 오류에는 위치를 적지 않는다.
    const { target, file } = error instanceof InputError ? error : {};
    process.stdout.write(JSON.stringify({ status: 'error', error: { code: error instanceof InputError ? error.code : 'internal', target, file } }) + '\n');
    process.exitCode = 2;
    return;
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

// 가져오기만 하면 실행하지 않는다. 직접 실행했을 때만 덧붙인다.
const invoked = (() => {
  try {
    const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    return Boolean(process.argv[1]) &&
      same(fs.realpathSync(path.resolve(process.argv[1])), fs.realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
})();
if (invoked) main();
