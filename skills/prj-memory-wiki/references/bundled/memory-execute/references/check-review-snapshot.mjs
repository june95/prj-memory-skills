// 커밋할 index의 내용(staged blob)을 마지막 리뷰 차수의 snapshot 파일과 경로별로 대조하는 읽기 전용 검사기다.
// 실행 전 commit-check.md의 ‘리뷰 snapshot 대조’와 worktrees.md의 ‘Git 조회 전제’를 확인한다.
// 사용법: node check-review-snapshot.mjs <snapshot 파일> [--generated <경로>...] [--report [--generated-evidence <근거>] [--approval-evidence <위치>]]
// exit 0 일치, 1 식별한 불일치, 2 입력 오류. 출력은 코드·경로·줄 번호만 담은 JSON이고 파일 내용은 쓰지 않는다.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const usage = '사용법: node check-review-snapshot.mjs <snapshot 파일> [--generated <경로>...] [--report [--generated-evidence <근거>] [--approval-evidence <위치>]]';
const limit = 2 * 1024 * 1024;
const blocking = new Set(['content-mismatch', 'unreviewed-path', 'deleted-after-review']);
const gitlink = '160000';
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const identity = value => process.platform === 'win32' ? value.toLowerCase() : value;
const isMemory = file => file === '.memory' || file.startsWith('.memory/');

class InputError extends Error {
  constructor(message, issues = []) {
    super(message);
    this.issues = issues;
  }
}

/** 저장소 상대 경로를 분류한다. 저장소 밖으로 나가면 outside, `/`로 구분한 정규형이 아니면 invalid다. */
function classify(value) {
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return 'invalid';
  if (value.startsWith('/') || value.startsWith('\\\\') || /^[A-Za-z]:/.test(value)) return 'outside';
  if (value.includes('\\')) return 'invalid';
  let depth = 0;
  let canonical = true;
  for (const part of value.split('/')) {
    if (part === '..') {
      canonical = false;
      if (--depth < 0) return 'outside';
    } else if (part === '' || part === '.') {
      canonical = false;
    } else {
      depth++;
    }
  }
  return canonical ? 'ok' : 'invalid';
}

/** 인자를 읽는다. `--generated` 뒤의 경로는 파일이거나 `/`로 끝나는 폴더다. 저장소 root 전체는 넘길 수 없다. */
function parseArguments(argv) {
  const [file, ...rest] = argv;
  if (!file || file.startsWith('--')) throw new InputError(usage);
  const generated = [];
  const report = { enabled: false, generated: null, approval: null };
  let inGenerated = false, pending = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (pending && arg.startsWith('--')) throw new InputError(usage);
    if (arg === '--generated') {
      inGenerated = pending = true;
      continue;
    }
    if (arg === '--report') {
      if (report.enabled) throw new InputError(usage);
      report.enabled = true;
      inGenerated = false;
      continue;
    }
    if (arg === '--generated-evidence' || arg === '--approval-evidence') {
      const key = arg === '--generated-evidence' ? 'generated' : 'approval';
      const ref = rest[++i];
      if (report[key] !== null || !evidenceRef(ref) || ref.startsWith('--')) throw new InputError(usage);
      report[key] = ref;
      inGenerated = false;
      continue;
    }
    if (!inGenerated || arg.startsWith('--')) throw new InputError(usage);
    pending = false;
    const directory = arg.endsWith('/');
    const value = directory ? arg.slice(0, -1) : arg;
    const kind = classify(value);
    if (kind === 'outside') throw new InputError('저장소 밖 생성물 경로입니다.', [{ code: 'outside-repo', path: arg }]);
    if (kind !== 'ok') throw new InputError('생성물 경로를 해석할 수 없습니다.');
    generated.push(directory ? { prefix: value + '/' } : { exact: value });
  }
  if (pending || (!report.enabled && (report.generated || report.approval))) throw new InputError(usage);
  return { file, generated, report };
}

/** 링크를 따라가지 않고 제한된 크기의 일반 파일 하나를 읽는다. FIFO는 읽기 전에 거절한다. */
function readSnapshot(file) {
  const selected = path.resolve(file);
  const checkPath = () => {
    if (identity(fs.realpathSync.native(selected)) !== identity(selected)) {
      throw new InputError('snapshot 경로에 심볼릭 링크 또는 junction을 사용할 수 없습니다.');
    }
    const entry = fs.lstatSync(selected, { bigint: true });
    if (!entry.isFile()) throw new InputError('snapshot은 일반 파일이어야 합니다.');
    return entry;
  };
  const expected = checkPath();
  const fd = fs.openSync(selected, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || expected.dev !== opened.dev || expected.ino !== opened.ino) {
      throw new InputError('선택한 snapshot 파일이 변경되었습니다.');
    }
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > limit) throw new InputError('snapshot 파일 크기가 2 MiB를 초과합니다.');
    const after = checkPath();
    if (opened.dev !== after.dev || opened.ino !== after.ino || opened.size !== after.size || opened.mtimeNs !== after.mtimeNs) {
      throw new InputError('검사 중에 snapshot 파일이 변경되었습니다.');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * sha256sum 형식 줄을 경로별 기대값으로 바꾼다. `<64자 hex>  <경로>`(바이너리 표시 ` *` 허용)는 그 내용,
 * `deleted  <경로>`는 검토한 삭제(hash null)다. 빈 줄은 건너뛰고, 문제 줄은 모두 모아 입력 오류로 알린다.
 */
function parseSnapshot(text) {
  const entries = new Map();
  const issues = [];
  const lines = text.replace(/^﻿/, '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  lines.forEach((raw, index) => {
    const line = index + 1;
    const value = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!value) return;
    const match = value.match(/^(?:([0-9A-Fa-f]{64})(?: {2}| \*)|deleted {2})(.*)$/);
    if (!match || !match[2]) {
      issues.push({ code: 'invalid-snapshot-line', line });
      return;
    }
    const file = match[2];
    const kind = classify(file);
    if (kind === 'outside') issues.push({ code: 'outside-repo', path: file, line });
    else if (kind !== 'ok' || entries.has(file)) issues.push({ code: 'invalid-snapshot-line', path: file, line });
    else entries.set(file, match[1] ? match[1].toLowerCase() : null);
  });
  if (issues.length) throw new InputError('snapshot 줄을 해석할 수 없습니다.', issues);
  if (!entries.size) throw new InputError('snapshot에 경로가 없습니다.');
  return entries;
}

/**
 * PATH의 절대 경로 항목에서만 git 실행 파일을 찾는다. 이름만 넘기면 Windows는 현재 폴더(저장소 root)를,
 * POSIX는 빈 PATH 항목으로 현재 폴더를 먼저 찾을 수 있어 저장소 안의 파일을 실행하게 된다.
 */
function findGit() {
  const windows = process.platform === 'win32';
  const names = windows ? ['git.com', 'git.exe'] : ['git'];
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    const directory = entry.replace(/^"(.*)"$/, '$1');
    if (!(windows ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(directory) : directory.startsWith('/'))) continue;
    for (const name of names) {
      const file = path.join(directory, name);
      try {
        if (!fs.statSync(file).isFile()) continue;
        if (!windows) fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        // 없거나 실행할 수 없는 후보는 건너뛴다.
      }
    }
  }
  throw new InputError('PATH의 절대 경로에서 git을 찾지 못했습니다.');
}

let gitPath;

/**
 * 선택적 잠금·대체 객체·fsmonitor를 끄고 읽기 명령만 실행한다. 외부 diff·textconv·filter를 사용하지 않는다.
 * GIT_NO_LAZY_FETCH=1은 이를 지원하는 Git에서만 부분 클론의 지연 받기를 막는다. 미지원 Git은 cat-file 등으로
 * 누락 객체를 조회할 때 원격에서 받아 로컬에 저장할 수 있다. 검사기는 지원 여부를 자동으로 확인하지 않는다.
 * 부분 클론이거나 저장소 유형이 불분명하면 실행 담당이 변수 지원 또는 필요한 객체가 모두 로컬에 있음을 먼저 확인한다.
 * 지연 받기를 배제할 수 없으면 조회와 커밋을 보류한다. 분할 인덱스를 읽을 때 Git이 sharedindex.*의 수정 시각을
 * 갱신하는 것은 별도 예외다. 인덱스 내용과 항목은 그대로다.
 */
function git(args, input) {
  gitPath ??= findGit();
  const result = spawnSync(gitPath, ['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=', ...args],
    { input, env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ATTR_NOSYSTEM: '1' }, maxBuffer: 1024 * 1024 * 1024, windowsHide: true });
  if (result.error || result.status !== 0 || (args[0] === 'check-attr' && result.stderr?.length)) {
    throw new InputError('Git 조회에 실패했습니다: ' + args[0]);
  }
  return result.stdout;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const lossyUtf8 = new TextDecoder('utf-8', { ignoreBOM: true });

/** Git의 NUL 구분 출력을 레코드 바이트로 나눈다. */
function nulChunks(bytes) {
  const records = [];
  let start = 0;
  for (let end = bytes.indexOf(0, start); end >= 0; end = bytes.indexOf(0, start)) {
    records.push(bytes.subarray(start, end));
    start = end + 1;
  }
  if (start < bytes.length) records.push(bytes.subarray(start));
  return records;
}

/** 레코드를 엄격한 UTF-8로 읽는다. 바꿔 읽으면 서로 다른 경로가 같은 문자열이 될 수 있어, UTF-8이 아니면 null이다. */
function strictRecord(record) {
  try {
    return strictUtf8.decode(record);
  } catch {
    return null;
  }
}

/** 경로 출력의 레코드가 하나라도 UTF-8이 아니면 입력 오류다. */
function nulFields(bytes) {
  const fields = nulChunks(bytes).map(strictRecord);
  if (fields.includes(null)) throw new InputError('Git 경로가 UTF-8이 아닙니다.');
  return fields;
}

function checkRepositoryRoot() {
  const top = git(['rev-parse', '--show-toplevel']).toString('utf8').trim();
  if (identity(fs.realpathSync.native(top)) !== identity(fs.realpathSync.native(process.cwd()))) {
    throw new InputError('저장소 root에서 실행해야 합니다.');
  }
}

/** HEAD 대비 staged 변경 경로다. 이름 변경은 삭제와 추가로 나누고, submodule ignore 설정이 gitlink 변경을 숨기지 못하게 한다. */
function stagedPaths() {
  const fields = nulFields(git(['diff', '--cached', '--name-status', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none']));
  if (fields.length % 2) throw new InputError('Git 출력 형식을 해석할 수 없습니다.');
  const paths = new Set();
  for (let index = 0; index < fields.length; index += 2) {
    if (fields[index] === 'U') throw new InputError('병합하지 않은 index 항목이 있습니다.');
    paths.add(fields[index + 1]);
  }
  return paths;
}

/**
 * 커밋할 index의 경로별 mode와 object ID다. UTF-8이 아닌 경로는 snapshot 경로나 staged 변경 경로로 쓸 수 없어
 * 건너뛰고, 바꿔 읽은 이름(U+FFFD)만 lossy에 모은다. 그런 경로가 staged 변경이면 stagedPaths가 입력 오류로 멈춘다.
 * snapshot이 바꿔 읽은 이름을 쓰면 compare가 입력 오류로 멈춘다(그 경로의 `deleted` 줄이 공허하게 일치하지 않게).
 * lossy가 있으면 다른 인코딩으로 적은 이름도 가려낼 수 없어, index에 없고 staged 삭제도 아닌 `deleted` 줄도 입력 오류다.
 */
function indexEntries() {
  const entries = new Map();
  const lossy = new Set();
  for (const chunk of nulChunks(git(['ls-files', '--stage', '-z']))) {
    const record = strictRecord(chunk);
    if (record === null) {
      const text = lossyUtf8.decode(chunk);
      lossy.add(text.slice(text.indexOf('\t') + 1));
      continue;
    }
    const match = record.match(/^(\d{6}) ([0-9a-f]+) (\d)\t([\s\S]+)$/);
    if (!match) throw new InputError('Git 출력 형식을 해석할 수 없습니다.');
    if (match[3] !== '0') throw new InputError('병합하지 않은 index 항목이 있습니다.');
    if (entries.has(match[4])) throw new InputError('index에 같은 경로가 두 번 있습니다.');
    entries.set(match[4], { mode: match[1], oid: match[2] });
  }
  return { entries, lossy };
}

/** blob 원본 바이트를 한 번에 읽는다. filter·textconv를 적용하지 않는다. */
function readBlobs(oids) {
  const unique = [...new Set(oids)];
  const blobs = new Map();
  if (!unique.length) return blobs;
  const output = git(['cat-file', '--batch'], unique.join('\n') + '\n');
  let at = 0;
  for (const oid of unique) {
    const end = output.indexOf(0x0a, at);
    const header = end < 0 ? '' : output.subarray(at, end).toString('utf8');
    const match = header.match(/^([0-9a-f]+) blob (\d+)$/);
    if (!match || match[1] !== oid) throw new InputError('Git 객체를 읽지 못했습니다.');
    const start = end + 1;
    blobs.set(oid, output.subarray(start, start + Number(match[2])));
    at = start + Number(match[2]) + 1;
  }
  return blobs;
}

/** 정확한 지문이 다를 때, 순수 LF 텍스트 전체를 CRLF로 바꿔야만 일치하는지 확인한다. */
function matchesCrlf(bytes, expected) {
  if (!bytes.includes(10) || bytes.includes(13) || bytes.includes(0)) return false;
  const text = strictRecord(bytes);
  if (text === null || /[\x01-\x08\x0b-\x1f\x7f-\x9f]/.test(text)) return false;
  let count = 0;
  for (const byte of bytes) if (byte === 10) count++;
  const converted = Buffer.alloc(bytes.length + count);
  let cursor = 0;
  for (const byte of bytes) {
    if (byte === 10) converted[cursor++] = 13;
    converted[cursor++] = byte;
  }
  return digest(converted) === expected;
}

function allowsNormalization(attrs) {
  const text = attrs.get('text');
  const eol = attrs.get('eol');
  if (text !== undefined && text !== 'set' && text !== 'auto') return false;
  if (eol !== undefined && eol !== 'lf' && eol !== 'crlf') return false;
  if (text === undefined && eol === undefined) return false;
  if (attrs.has('diff') && attrs.get('diff') !== 'set') return false;
  return !['binary', 'filter', 'working-tree-encoding', 'ident', 'crlf'].some(key => attrs.has(key));
}

/** --cached여도 info/attributes의 우선순위가 더 높다. 이 파일이 있으면 예외를 쓰지 않는다. */
function hasLocalOverrides() {
  const location = strictRecord(git(['rev-parse', '--path-format=absolute', '--git-path', 'info/attributes']));
  const file = location?.replace(/\n$/, '');
  if (!file || !path.isAbsolute(file)) throw new InputError('Git 속성 경로를 확인할 수 없습니다.');
  try {
    return Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
  } catch {
    throw new InputError('Git 속성 경로를 확인할 수 없습니다.');
  }
}

/**
 * 원문 한 줄이 `<속성>=set`을 선언하는지 본다. Git은 첫 단어(패턴이나 매크로 이름) 뒤를 공백·탭·CR로만 나누므로
 * 이름이나 값에 같은 글자가 들어 있을 뿐인 속성은 선언이 아니다. 따옴표 패턴은 공백을 담거나 속성과 바로 붙을 수 있고
 * Git은 NUL에서 읽기를 멈춘다. 단어로 나눌 수 없는 이런 줄은 글자가 들어 있으면 선언으로 본다.
 */
function declares(line, attribute) {
  const declaration = attribute + '=set';
  if (!line.includes(declaration)) return false;
  return /^[ \t\r]*"|\0/.test(line) || line.split(/[ \t\r]+/).filter(Boolean).slice(1).includes(declaration);
}

/** Git이 bare 속성과 문자열 "set"을 똑같이 출력한다. 후보의 상위 규칙에서 충돌을 배제한다. */
function indexedDeclarations(files, index) {
  const rules = new Map();
  const sources = new Map();
  for (const file of files) {
    const ancestors = [];
    for (let dir = path.posix.dirname(file); ; dir = path.posix.dirname(dir)) {
      const entry = index.get(path.posix.join(dir, '.gitattributes'));
      if (entry) {
        ancestors.push(entry.oid);
        rules.set(entry.oid, null);
      }
      if (dir === '.') break;
    }
    sources.set(file, ancestors);
  }
  for (const [oid, bytes] of readBlobs([...rules.keys()])) {
    const lines = bytes.toString('latin1').split('\n');
    rules.set(oid, lines.filter(line => !/^[ \t]*#/.test(line) && (declares(line, 'text') || declares(line, 'diff'))));
  }
  return (file, attrs) => {
    const ancestors = sources.get(file);
    if (!ancestors.length) return false;
    for (const oid of ancestors) {
      for (const line of rules.get(oid)) {
        // 명백히 다른 확장자만 제외하고, 매크로·복합 패턴 등 모호한 선언은 보수적으로 차단한다.
        const suffix = line.match(/^[ \t]*\*(\.[a-zA-Z0-9_-]+)[ \t]/);
        if (suffix && !file.toLowerCase().endsWith(suffix[1].toLowerCase())) continue;
        if (attrs.get('text') === 'set' && declares(line, 'text')) return false;
        if (attrs.get('diff') === 'set' && declares(line, 'diff')) return false;
      }
    }
    return true;
  };
}

/** --all은 미지정 속성을 생략한다. 따라서 이름이 "unspecified"인 필터도 놓치지 않는다. */
function normalizedPaths(files, index) {
  const allowed = new Set();
  if (!files.length || hasLocalOverrides()) return allowed;
  const attributes = new Map(files.map(file => [file, new Map()]));
  const output = git(['check-attr', '--cached', '-z', '--stdin', '--all'], files.join('\0') + '\0');
  const fields = nulFields(output);
  const invalid = 'Git check-attr 출력 형식을 해석할 수 없습니다.';
  if (fields.length % 3 || (output.length && output.at(-1) !== 0)) throw new InputError(invalid);
  for (let i = 0; i < fields.length; i += 3) {
    const attrs = attributes.get(fields[i]);
    const key = fields[i + 1];
    if (!attrs || !key || attrs.has(key)) throw new InputError(invalid);
    attrs.set(key, fields[i + 2]);
  }
  const unambiguous = indexedDeclarations(files, index);
  for (const [file, attrs] of attributes) {
    if (allowsNormalization(attrs) && unambiguous(file, attrs)) allowed.add(file);
  }
  return allowed;
}

/**
 * snapshot 경로와 staged 변경 경로를 합쳐 커밋할 index와 대조한다(`.memory` 제외).
 * 생성물로 넘긴 경로의 차이는 generated-path, 줄바꿈만 다른 경로는 line-ending-only 정보 항목이다.
 */
function compare(snapshot, generated) {
  const staged = stagedPaths();
  const { entries: index, lossy } = indexEntries();
  if ([...snapshot.keys()].some(file => lossy.has(file))) throw new InputError('snapshot 경로가 UTF-8이 아닌 index 경로를 바꿔 읽은 이름과 같습니다.');
  const paths = [...new Set([...snapshot.keys(), ...staged])].filter(file => !isMemory(file)).sort();
  if (lossy.size && paths.some(file => snapshot.get(file) === null && !staged.has(file) && !index.has(file))) {
    throw new InputError('UTF-8이 아닌 index 경로가 있어, index에 없고 staged 삭제도 아닌 `deleted` 줄을 대조할 수 없습니다.');
  }
  const blobs = readBlobs(paths.map(file => index.get(file)).filter(entry => entry && entry.mode !== gitlink).map(entry => entry.oid));
  const declared = file => generated.some(item => item.exact === file || item.prefix && file.startsWith(item.prefix));
  const issues = [];
  const candidates = [];
  for (const file of paths) {
    const entry = index.get(file);
    let code = null;
    if (!snapshot.has(file)) {
      code = 'unreviewed-path';
    } else if (snapshot.get(file) === null) {
      if (entry) code = 'content-mismatch';
    } else if (!entry) {
      code = 'deleted-after-review';
    } else if (entry.mode === gitlink) {
      code = 'content-mismatch';
    } else {
      const bytes = blobs.get(entry.oid);
      const expected = snapshot.get(file);
      if (digest(bytes) !== expected) {
        code = 'content-mismatch';
        if ((entry.mode === '100644' || entry.mode === '100755') && matchesCrlf(bytes, expected)) {
          candidates.push(file);
        }
      }
    }
    if (code) issues.push({ code, path: file });
  }
  const normalized = normalizedPaths(candidates, index);
  for (const issue of issues) {
    if (normalized.has(issue.path)) issue.code = 'line-ending-only';
    else if (declared(issue.path)) issue.code = 'generated-path';
  }
  return { status: issues.some(issue => blocking.has(issue.code)) ? 'mismatched' : 'matched', checked: paths.length, issues };
}

// 기록용 한 줄의 경로는 구분자·마크다운 문법과 겹치지 않도록 한다. 원래 JSON의 경로는 그대로 둔다.
function reportPath(file) {
  if (classify(file) !== 'ok') {
    throw new InputError('대조 기록에 넣을 수 없는 경로입니다.', [{ code: 'invalid-report-path', path: file }]);
  }
  if (file === '없음') return encodeURIComponent(file);
  return file.replace(/[%·,<>\x60\[\]\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|^\s|\s$/gu, c => encodeURIComponent(c));
}

function evidenceRef(value) {
  if (!value || value !== value.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>\x60]| · |\), /u.test(value)) return false;
  // 표시 문구가 있어도 링크 대상이 비어 있으면 확인 위치가 아니다.
  const plain = value.replace(/[*_~]/g, '').trim();
  const link = plain.indexOf('](');
  if (link !== -1 && (!plain.startsWith('[') || !plain.endsWith(')') || plain.lastIndexOf('](') !== link)) return false;
  const ref = link === -1 ? plain : plain.slice(link + 2, -1).trim();
  return /[\p{L}\p{N}]/u.test(ref) && !/^(?:없음$|미확인$|미정$|아직 |[{}]|(?:TODO|TBD)(?![a-z0-9]))/i.test(ref);
}

/** 호출자가 확인한 근거 위치만 인용한다. 승인 여부를 추측하거나 Git 판정과 exit를 바꾸지 않는다. */
function reportLine({ checked, issues }, refs) {
  const mismatched = [], unreviewed = [];
  let generated = false;
  for (const issue of issues) {
    if (issue.code === 'generated-path') generated = true;
    else if (issue.code === 'unreviewed-path') unreviewed.push(reportPath(issue.path));
    else if (blocking.has(issue.code)) mismatched.push(reportPath(issue.path));
  }
  if (generated !== Boolean(refs.generated)) throw new InputError('생성물 차이와 생성 검사 근거를 대조하세요.');
  if (refs.approval && !mismatched.length && !unreviewed.length) throw new InputError('승인할 불일치 경로가 없습니다.');
  const exceptions = [];
  if (refs.generated) exceptions.push('생성물(' + refs.generated + ')');
  if (refs.approval) exceptions.push('승인(' + refs.approval + ')');
  const list = values => values.join(', ') || '없음';
  return '- Review Snapshot Match: 대조 ' + checked + '개 · 불일치 ' + list(mismatched) +
    ' · 리뷰 밖 ' + list(unreviewed) + ' · 예외 ' + list(exceptions);
}

/** 완료에 사용할 수 있는 네 항목과 예외의 조합만 받는다. 실제 예외 근거 확인은 실행 담당의 책임이다. */
export function validReviewMatch(value) {
  const fields = value.split(' · ');
  const count = /^대조 ([1-9]\d*)개$/.exec(fields[0]);
  if (fields.length !== 4 || !count || !Number.isSafeInteger(Number(count[1])) ||
      !fields[1].startsWith('불일치 ') || !fields[2].startsWith('리뷰 밖 ') || !fields[3].startsWith('예외 ')) return false;
  const paths = new Set();
  for (const list of [fields[1].slice('불일치 '.length), fields[2].slice('리뷰 밖 '.length)]) {
    if (list === '없음') continue;
    for (const item of list.split(', ')) {
      let file;
      try { file = decodeURIComponent(item); } catch { return false; }
      if (classify(file) !== 'ok' || isMemory(file) || reportPath(file) !== item || paths.has(file)) return false;
      paths.add(file);
    }
  }
  const rest = fields[3].slice('예외 '.length);
  const entries = rest === '없음' ? [] : rest.split('), ').map((s, i, a) => i < a.length - 1 ? s + ')' : s);
  const match = (part, name) => part?.startsWith(name + '(') && part.endsWith(')') && evidenceRef(part.slice(name.length + 1, -1));
  const generated = match(entries[0], '생성물');
  if (generated) entries.shift();
  if (paths.size && match(entries[0], '승인')) entries.shift();
  else if (paths.size) return false;
  return !entries.length && paths.size + (generated ? 1 : 0) <= Number(count[1]);
}

function main() {
  try {
    const { file, generated, report } = parseArguments(process.argv.slice(2));
    const snapshot = parseSnapshot(readSnapshot(file));
    checkRepositoryRoot();
    const result = compare(snapshot, generated);
    if (report.enabled) result.reviewSnapshotMatch = reportLine(result, report);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.status === 'matched' ? 0 : 1;
  } catch (error) {
    // 파일 원문과 Git 오류 출력은 반복하지 않는다.
    console.log(JSON.stringify({ status: 'error', checked: 0, issues: error.issues ?? [], message: error.code ?? error.message }, null, 2));
    process.exitCode = 2;
  }
}

// 통합 검사에서 가져올 때는 CLI를 실행하지 않는다.
function invoked() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  // 구버전 Node에서도 설치 링크나 junction으로 실행한 명령은 실제 경로로 구분한다.
  if (!process.argv[1] || process.execArgv.some(arg => /^(?:-e|-p|-pe|--eval|--print)(?:=|$)/.test(arg))) return false;
  try {
    return fs.realpathSync.native(path.resolve(process.argv[1])) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (invoked()) main();
