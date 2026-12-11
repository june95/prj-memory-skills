import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 리뷰 판정 줄과 1단계 요청 줄의 앞부분을 지금 시각으로 만든다.
// 사용법:
//   node review-line-stamp.mjs judgment <규약 파일 경로>
//     → 판정: <시각> · 규약: <경로>#review-applicability · sha256: <앞 12자>
//   node review-line-stamp.mjs request
//     → 1단계 요청: <시각> · 보류: (보류 목록은 실행 담당이 채운다)
// 시각은 초와 밀리초, ±hh:mm offset을 가진다(UTC도 +00:00). 인자로 받은 규약 파일 하나만 읽고 파일을 쓰지 않는다.
// 그 경로의 링크·junction은 따라가 실제 파일을 해시하고, 규약 값에는 넘긴 경로를 그대로 쓴다.
// 입력 오류는 stdout에 아무것도 내지 않고 stderr에 원인 코드만 낸 뒤 exit 2로 끝난다.

const limit = 2 * 1024 * 1024;

class InputError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function stamp(date) {
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const minutes = -date.getTimezoneOffset();
  const sign = minutes < 0 ? '-' : '+';
  const offset = Math.abs(minutes);
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(offset / 60))}:${pad(offset % 60)}`;
}

// 제한된 크기의 일반 파일 한 개의 SHA256이다. 링크는 따라가고, FIFO 같은 특수 파일은 열기 전에 거절한다.
// 열기 전후와 읽은 뒤의 상태가 다르면 읽는 동안 바뀐 것으로 보고 거절한다.
function digest(file) {
  const selected = path.resolve(file);
  const status = () => {
    try {
      return fs.statSync(selected, { bigint: true });
    } catch (error) {
      throw new InputError(error.code ?? 'unreadable');
    }
  };
  const expected = status();
  if (!expected.isFile()) throw new InputError('not-regular-file');
  let fd;
  try {
    fd = fs.openSync(selected, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw new InputError(error.code ?? 'unreadable');
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || expected.dev !== opened.dev || expected.ino !== opened.ino) throw new InputError('changed-during-read');
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > limit) throw new InputError('too-large');
    const after = status();
    if (opened.dev !== after.dev || opened.ino !== after.ino ||
        opened.size !== after.size || opened.mtimeNs !== after.mtimeNs) throw new InputError('changed-during-read');
    return crypto.createHash('sha256').update(bytes.subarray(0, size)).digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function line(args) {
  const [mode, ...rest] = args;
  if (mode === 'request' && rest.length === 0) return `1단계 요청: ${stamp(new Date())} · 보류: `;
  if (mode !== 'judgment' || rest.length !== 1 || !rest[0]) throw new InputError('usage');
  const [file] = rest;
  // 표의 칸 구분자, 줄바꿈·제어 문자가 든 경로는 한 줄의 값으로 쓸 수 없다. 판정 줄의 키 구분자는 앞뒤 글과
  // 합쳐져 생길 수도 있으므로(예: `· `로 시작하는 경로) 합친 줄이 세 부분인지로 확인한다.
  const parts = `판정: 시각 · 규약: ${file}#review-applicability · sha256: 해시`.split(' · ');
  if (parts.length !== 3 || file.includes('|') || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(file)) throw new InputError('unsafe-path');
  const hex = digest(file);
  // 시각은 파일을 읽은 뒤에 잰다. 판정을 마친 직후 실행한 시점이다.
  return `판정: ${stamp(new Date())} · 규약: ${file}#review-applicability · sha256: ${hex.slice(0, 12)}`;
}

function main() {
  try {
    process.stdout.write(line(process.argv.slice(2)) + '\n');
  } catch (error) {
    // 파일 경로와 내용은 출력에 반복하지 않는다.
    process.stderr.write(JSON.stringify({ status: 'error', error: error instanceof InputError ? error.code : 'internal' }) + '\n');
    process.exitCode = 2;
  }
}

// 가져오기만 하면 실행하지 않는다. 직접 실행했을 때만 줄을 만든다.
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
