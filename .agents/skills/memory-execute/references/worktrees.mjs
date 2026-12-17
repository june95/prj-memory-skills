import fs from 'node:fs';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// 같은 폴더에 함께 배포된다(scripts/build-skills.mjs의 checkerImports).
import { planAppend, readHistoryBody, parseHistoryBody } from './append-history.mjs';

// 승인된 병렬 작업 공간의 신원을 읽기 전용으로 판별한다(worktrees.md의 Identity).
// 사용법: node worktrees.mjs inspect <프로젝트 절대 경로>
// 출력: JSON 하나 {"mode","rootId","workspaceId","reason"}. 경로와 기록 원문은 옮기지 않는다.
//   exit 0: single·root·worker·integration, exit 1: 정책상 보류(blocked), exit 2: 판독·사용 오류(blocked)
// 판별은 파일·Git·history를 바꾸지 않는다(분할 인덱스에서 Git이 하는 공유 인덱스 수정 시각 갱신만 예외). Git은 PATH의 절대 경로에서
// 찾아 셸 없이 읽기 명령만 실행한다. 관리 공간의 쓰기(write)와 상태 읽기(status)는 아래 쓰기 관문 절에 있다.

const recordLimit = 1024 * 1024;
const hex32 = /^[0-9a-f]{32}$/;
const identityRoles = ['worker', 'integration'];
const spaceRoles = ['root', 'worker', 'integration'];
const registryKeys = ['version', 'rootId', 'rootPath', 'commonDir', 'repositoryId', 'generation', 'batches'];
const identityKeys = ['version', 'rootId', 'rootPath', 'batchId', 'workspaceId', 'role'];
// 등록 경로의 중복은 파일시스템과 관계없이 대소문자를 무시해 보수적으로 막는다. 소문자·대문자 변환 중 하나라도 같으면
// 같은 경로다(σ·ς·Σ처럼 한쪽 변환으로만 같아지는 글자).
const samePath = (a, b) => a.toLowerCase() === b.toLowerCase() || a.toUpperCase() === b.toUpperCase();

class Stop extends Error {
  /** @param {string} reason 값 없는 사유 코드 @param {1|2} exit 1 정책상 보류, 2 판독·사용 오류 */
  constructor(reason, exit) {
    super(reason);
    this.reason = reason;
    this.exit = exit;
  }
}
const hold = reason => new Stop(reason, 1);
const fail = reason => new Stop(reason, 2);

function lstat(file, options) {
  try { return fs.lstatSync(file, options); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}

/**
 * 존재하는 경로 구성 요소마다 링크·junction을 거부한다. 다음 구성 요소를 조회하기 전에 지금 구성 요소가 실제 경로와 글자 단위로 같은지 본다.
 * 볼륨 GUID junction처럼 lstat이 링크가 아닌 폴더로 돌려주는 링크나 대소문자·짧은 이름 별칭이면 그 아래(다른 프로젝트일 수 있는 경로)를 조회하지 않는다.
 */
function rejectLinks(absolute) {
  let current = path.parse(absolute).root;
  for (const part of absolute.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = lstat(current);
    if (!stat) return;
    if (stat.isSymbolicLink()) throw hold('link-in-path');
    if (!isCanonical(current)) throw hold('path-alias');
  }
}

/** `.memory`·`.git`과 같은 항목을 가리킬 수 있는 경로 구성 요소다. 대소문자를 무시하고, Windows에서는 끝의 점·공백도 무시한다. */
const reservedPart = part => {
  const name = process.platform === 'win32' ? part.replace(/[. ]+$/, '') : part;
  return samePath(name, '.memory') || samePath(name, '.git');
};

function realOrNull(absolute) {
  try { return fs.realpathSync.native(absolute); }
  catch { return null; }
}

/** 실제 경로와 글자 단위로 같은지 본다. 대소문자·짧은 이름·마운트 지점 별칭을 거른다. */
const isCanonical = absolute => realOrNull(absolute) === absolute;
const isId = value => typeof value === 'string' && hex32.test(value);
const nativeAbsolute = value => typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value) && path.resolve(value) === value;
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
/** `git check-ref-format --branch`의 로컬 브랜치 규칙(그리고 `refs/` 접두 금지)을 따른다. */
const branchName = value => typeof value === 'string' && /^[^\0-\x20\x7f~^:?*[\\]+$/.test(value) &&
  !value.startsWith('refs/') && !value.startsWith('-') && !value.startsWith('/') && !value.endsWith('/') && !value.endsWith('.') &&
  !value.includes('..') && !value.includes('//') && !value.includes('@{') && value !== '@' && value !== 'HEAD' &&
  value.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock'));

/**
 * 입력 경로는 구분자 변환과 끝 구분자 하나만 허용한다. `.`·`..`·겹친 구분자처럼 축약되는 구성 요소는
 * 그 앞의 링크 검사를 건너뛰게 하므로 별칭으로 본다.
 */
function inputPath(raw) {
  const project = path.resolve(raw);
  let written = process.platform === 'win32' ? raw.replaceAll('/', '\\') : raw;
  if (written.length > path.parse(written).root.length && written.endsWith(path.sep)) written = written.slice(0, -1);
  if (written !== project) throw hold('path-alias');
  return project;
}

/**
 * PATH의 절대 경로 항목에서만 git 실행 파일을 찾는다. 이름만 넘기면 Windows는 현재 폴더를,
 * POSIX는 빈 PATH 항목으로 현재 폴더를 먼저 찾을 수 있다(check-review-snapshot.mjs와 같은 기준).
 */
let gitPath;
function findGit() {
  if (gitPath) return gitPath;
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
        return (gitPath = file);
      } catch {
        // 없거나 실행할 수 없는 후보는 건너뛴다.
      }
    }
  }
  throw fail('git-error');
}

// 사용자의 Git 설정 파일 선택만 상속한다(commit-check의 Ignore Result와 같은 설정). 상대 경로 선택은 호출 위치 기준으로
// 한 번 고정해 공간마다 다른 파일을 고르지 않게 한다. 저장소·작업 트리·index·객체 경로와 -c 대체 변수는 지우고 trace 출력은 끈다.
const keptGitEnv = new Set(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM']);
const fixedConfigFile = value => value && !path.isAbsolute(value) ? path.resolve(value) : value;
const strictText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * 읽기 명령만 실행한다. 선택적 잠금·대체 객체·원격 가져오기·fsmonitor를 끈다. 설정 파일의 trace2 대상은
 * 환경 변수가 우선하므로 환경 변수로 끈다.
 */
function git(cwd, args, input) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (/^GIT_/.test(name) && !keptGitEnv.has(name)) delete env[key];
    else if (name === 'GIT_CONFIG_GLOBAL' || name === 'GIT_CONFIG_SYSTEM') env[key] = fixedConfigFile(env[key]);
  }
  Object.assign(env, { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0' });
  const result = spawnSync(findGit(), ['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-C', cwd, ...args],
    { cwd, env, input, windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw fail('git-error');
  // 경로·브랜치를 글자 그대로 비교하므로 출력은 UTF-8로 엄격하게 읽고 BOM도 지우지 않는다.
  let stdout;
  try { stdout = strictText.decode(result.stdout); }
  catch { throw fail('git-error'); }
  return { status: result.status, stdout };
}

const nativeSeparators = value => process.platform === 'win32' ? value.replaceAll('/', '\\') : value;
const locationArgs = ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir'];

/**
 * Git 위치 출력의 세 줄이다. LF로만 나누고 다른 글자(경로 끝의 CR 포함)는 그대로 둔다.
 * 비어 있지 않은 세 줄이 각각 LF로 끝나는 출력이 아니면 Git 판독 오류다.
 */
function locationLines(stdout) {
  const lines = stdout.split('\n');
  if (lines.length !== 4 || lines[3] !== '' || lines.slice(0, 3).some(line => line === '')) throw fail('git-error');
  return lines.slice(0, 3);
}

/**
 * 위치에 `.git`이 있거나 상위에 있으면 Git 저장소로 본다. rev-parse 실패를 비Git과 판독 오류로 나눈다.
 * 조회 자체가 실패하면(접근 거부 등) Git 판독 오류다. 제어 폴더가 없는 공간이면 판별이 이 오류를 기존 single 흐름으로 돌린다.
 */
function hasGitMarker(directory) {
  for (let current = directory; ; current = path.dirname(current)) {
    let marker;
    try { marker = lstat(path.join(current, '.git')); }
    catch { throw fail('git-error'); }
    if (marker) return true;
    if (path.dirname(current) === current) return false;
  }
}

/**
 * 위치의 Git 작업 루트와 공통 저장소다. 확인된 비Git이면 null, 저장소인데 읽지 못하면 git-error다.
 * Git은 `.git`·`commondir`·`core.worktree`를 따라 읽고, 도우미는 그 출력 위치를 실제 경로로 푼다(입력 공간 자신의 저장소 정보).
 */
function gitLocation(directory) {
  const result = git(directory, locationArgs);
  if (result.status !== 0) {
    if (hasGitMarker(directory)) throw fail('git-error');
    return null;
  }
  const lines = locationLines(result.stdout);
  return { top: realGitPath(lines[0]), commonDir: realGitPath(lines[1]), gitDir: realGitPath(lines[2]) };
}

function realGitPath(value) {
  const resolved = realOrNull(path.resolve(value));
  if (!resolved) throw fail('git-error');
  return resolved;
}

/**
 * 아직 확인하지 않은 목록의 루트 경로의 Git 위치다. 다른 프로젝트일 수 있으므로 Git 출력을 기대한 작업 루트·공통 저장소와
 * 글자 그대로 대조한 뒤에만 실제 경로로 푼다. Git 조회가 실패해도 그 안의 `.git`을 찾지 않고 루트가 아닌 것으로 본다.
 * 이 Git은 후보의 `.git`을 따라 관리 정보를 읽는다. 글자 그대로 대조는 추가 방어이며 위조된 관리 정보는 위협 모델 밖이다.
 */
function candidateLocation(rootPath, commonDir) {
  const result = git(rootPath, locationArgs);
  if (result.status !== 0) throw hold('root-mismatch');
  const [top, common, gitDir] = locationLines(result.stdout).map(nativeSeparators);
  if (top !== rootPath) throw hold('root-mismatch');
  if (common !== commonDir) throw hold('foreign-repository');
  // 관리 폴더도 확인한 공통 저장소 자신이거나 그 worktrees 아래여야 한다.
  if (gitDir !== commonDir && path.dirname(gitDir) !== path.join(commonDir, 'worktrees')) throw hold('root-mismatch');
  return { top: realGitPath(top), commonDir: realGitPath(common), gitDir: realGitPath(gitDir) };
}

/**
 * 작업 공간이 실제로 쓰는 Git 관리 폴더가 목록의 그 공간 등록과 서로 가리키는지 본다. 다른 공간의 HEAD·index를 쓰는 `.git`을 거른다.
 * 주 작업 트리는 공통 저장소를 쓰고 목록의 첫 항목이다. 연결 작업 트리는 `<공통 저장소>/worktrees/<이름>`을 쓰고 그 gitdir 파일이 글자 그대로 `<공간>/.git`이다.
 */
function ownsAdmin(workspace, location, listed) {
  if (location.gitDir === location.commonDir) return listed[0] === workspace;
  if (path.dirname(location.gitDir) !== path.join(location.commonDir, 'worktrees')) return false;
  const back = adminText(path.join(location.gitDir, 'gitdir'));
  if (back === null) return false;
  return (process.platform === 'win32' ? back.replaceAll('/', '\\') : back) === path.join(workspace, '.git');
}

/**
 * Git 관리 폴더의 한 줄 기록이다. 없거나 일반 파일이 아니거나 4 KiB를 넘거나 형식이 맞지 않으면(BOM 포함) null, 읽기 실패·판독 중 변경은 Git 판독 오류다.
 * 판독은 상한 초과를 알아보는 1바이트를 더해 최대 4097바이트만 한다.
 */
function adminText(file) {
  const before = gitStat(file);
  if (!before || !before.isFile() || before.size > 4096n) return null;
  if (!before.ino) throw fail('git-error');
  const bytes = readHandle(file, before, 4096, 'git-error');
  if (!sameFile(gitStat(file), before)) throw fail('git-error');
  // 선두 BOM이 있으면 글자 그대로 같은 경로가 아니다.
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return null;
  let text;
  try { text = strictText.decode(bytes); }
  catch { return null; }
  return text.endsWith('\n') && !text.slice(0, -1).includes('\n') ? text.slice(0, -1) : null;
}

/**
 * 입력의 Git 작업 목록 경로다. Windows 구분자 변환만 하고, 축약이 필요한 항목(`.`·`..`·겹친 구분자)은 목록에 없는 것으로 본다.
 * 순서는 Git 그대로다(첫 항목은 주 작업 트리). 링크를 따른 실제 경로로 권한을 추론하지 않는다.
 * 출력은 빈 필드(NUL 두 개)로 끝나고 모든 레코드가 `worktree ` 필드로 시작해야 한다. 아니면(앞의 BOM 포함) 판독 오류다.
 * Git은 목록을 만들며 다른 연결 작업 트리의 `.git`이 있는지 확인한다.
 */
function listedWorktrees(project) {
  const result = git(project, ['worktree', 'list', '--porcelain', '-z']);
  if (result.status !== 0) throw fail('git-error');
  // 레코드는 NUL로 끝나는 필드들과 빈 필드 하나다. 모든 레코드가 worktree 필드로 시작해야 첫 항목을 주 작업 트리로 믿을 수 있다.
  const text = result.stdout;
  if (!text.endsWith('\0\0')) throw fail('git-error');
  const records = text.slice(0, -2).split('\0\0');
  if (records.some(record => !record.startsWith('worktree '))) throw fail('git-error');
  return records.map(record => record.split('\0')[0].slice('worktree '.length))
    .map(entry => process.platform === 'win32' ? entry.replaceAll('/', '\\') : entry)
    .map(entry => nativeAbsolute(entry) ? entry : null);
}

/** 현재 로컬 브랜치 이름이다. detached HEAD면 null이다. 출력의 끝 줄바꿈 하나만 떼고 이름은 그대로 둔다. */
function currentBranch(project) {
  const result = git(project, ['symbolic-ref', '-q', 'HEAD']);
  if (result.status === 1) return null;
  const output = result.stdout;
  if (result.status !== 0 || !output.endsWith('\n')) throw fail('git-error');
  const ref = output.slice(0, -1);
  if (!ref.startsWith('refs/heads/') || ref.includes('\n')) throw fail('git-error');
  return ref.slice('refs/heads/'.length);
}

const sameEntry = (a, b) => a.dev === b.dev && a.ino === b.ino;
const samePinned = (stat, pinned) => Boolean(stat) && sameEntry(stat, pinned) && stat.size === pinned.size && stat.mtimeNs === pinned.mtimeNs;
/** 파일은 변경 시각(ctime)까지 같아야 한다. 같은 크기로 덮어쓰고 수정 시각을 되돌려도 변경 시각은 바뀐다. */
const sameFile = (stat, pinned) => samePinned(stat, pinned) && stat.ctimeNs === pinned.ctimeNs;

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

/** Git 연결·관리 기록의 lstat이다. 없으면 null, 조회 실패는 Git 판독 오류다. */
function gitStat(file) {
  try { return lstat(file, { bigint: true }); }
  catch { throw fail('git-error'); }
}

/**
 * 링크를 따르지 않고 연 핸들이 lstat한 그 일반 파일인지 대조하며 읽는다. 판독은 상한 초과를 알아보는 1바이트를 더해
 * limit + 1 바이트까지만 한다. 여는 동안·읽는 동안의 교체, 크기·수정 시각·변경 시각의 변화와 상한 초과는 모두 error 사유의 판독 오류다.
 * 변경 시각은 같은 크기로 덮어쓴 뒤 수정 시각을 되돌린 판독 중 변경을 잡는다. Windows에서는 변경 시각도 파일 API로 되돌릴 수 있어
 * 세 값을 모두 되돌린 덮어쓰기는 검출하지 못한다.
 */
function readHandle(file, before, limit, error) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)); }
  catch { throw fail(error); }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFile(opened, before)) throw fail(error);
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > limit) throw fail(error);
    const read = fs.fstatSync(fd, { bigint: true });
    if (!sameFile(read, opened) || read.size !== BigInt(size)) throw fail(error);
    return Buffer.from(buffer.subarray(0, size));
  } catch (caught) {
    if (caught instanceof Stop) throw caught;
    throw fail(error);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 링크가 아닌 일반 파일을 크기 상한 안에서 읽는다. 읽기 전후로 상위 폴더와 파일의 장치·파일 번호를, 파일과 연 핸들의 읽기 전후
 * 크기·수정 시각·변경 시각을 대조한다. 파일 번호를 확인할 수 없거나 어느 하나라도 바뀌면 판독 오류다.
 * 상위 폴더를 원자적으로 고정하지는 못하므로 판독 중 교체는 이 대조로 검출한다. pin이 있으면 먼저 그 공간의 폴더가 고정한 그대로인지 본다.
 */
function readBounded(file, pin) {
  if (pin) checkDirs(pin);
  const parent = path.dirname(file);
  rejectLinks(parent);
  const parentBefore = lstat(parent, { bigint: true });
  const before = lstat(file, { bigint: true });
  if (!parentBefore || !before) throw fail('unreadable-control');
  // 고른 뒤(정책 검사 등) 폴더나 파일이 바뀌었으면 고정한 대상이 아니다.
  if (pin && (!samePinned(parentBefore, pin.folder) || !sameFile(before, pin.file))) throw fail('unreadable-control');
  if (before.isSymbolicLink()) throw hold('link-in-path');
  if (!before.isFile()) throw hold('control-incomplete');
  if (!before.ino || !parentBefore.ino) throw fail('unreadable-control');
  const bytes = readHandle(file, before, recordLimit, 'unreadable-control');
  rejectLinks(parent);
  const parentAfter = lstat(parent, { bigint: true });
  const after = lstat(file, { bigint: true });
  if (!parentAfter || !sameEntry(parentAfter, parentBefore) || !sameFile(after, before) || after.size !== BigInt(bytes.length)) {
    throw fail('unreadable-control');
  }
  // 고른 신원 파일은 판독 시점에도 혼자여야 하고, 그 사이 제어 폴더 항목이 바뀌지 않았어야 한다(생겼다 사라진 파일 포함).
  if (pin && (!samePinned(parentAfter, pin.folder) || lstat(path.join(pin.control, otherIdentity(pin.name))))) throw fail('unreadable-control');
  return bytes;
}

const otherIdentity = name => name === 'registry.json' ? 'identity.json' : 'registry.json';

/** BOM 없는 UTF-8 텍스트로 읽는다. */
function decodeText(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw fail('unreadable-control');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw fail('unreadable-control'); }
}

// 읽은 기록 객체별 최상위 숫자 값(version·generation)의 JSON 원문이다.
const numberSources = new WeakMap();
/** 숫자가 JSON 원문에서도 부호·소수점·지수 없는 정수 표기인지 본다. 변환 때 반올림·언더플로로 정수처럼 보이는 값을 거른다. */
const integerText = (record, key) => /^(?:0|[1-9]\d{0,15})$/.test(numberSources.get(record)?.[key] ?? '');

/**
 * JSON.parse가 받아들인 원문을 다시 훑는다. JSON.parse는 같은 객체의 중복 키에서 앞 값을 버리고 숫자는 변환한 값만 주므로,
 * 같은 객체 안의 같은 이름 키(이스케이프 표기만 다른 경우 포함)를 형식 위반으로 거르고 최상위 객체의 숫자 값 원문을 키별로 돌려준다.
 * 실행 환경의 JSON.parse 확장 기능에 기대지 않고, 깊은 중첩에도 재귀 없이 훑는다.
 */
function scanJson(text) {
  const top = Object.create(null);
  const frames = [];
  let i = 0;
  const skip = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const string = () => {
    const start = i++;
    while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    return text.slice(start, ++i);
  };
  const key = () => {
    skip();
    const name = JSON.parse(string());
    const frame = frames.at(-1);
    if (frame.keys.has(name)) throw hold('invalid-control');
    frame.keys.add(name);
    frame.key = name;
    skip();
    i++;
  };
  for (;;) {
    skip();
    const open = text[i];
    if (open === '{' || open === '[') {
      i++;
      skip();
      if (text[i] === (open === '{' ? '}' : ']')) i++;
      else {
        frames.push({ keys: open === '{' ? new Set() : null, key: null });
        if (open === '{') key();
        continue;
      }
    } else if (open === '"') string();
    else {
      const start = i;
      while (i < text.length && !',]} \t\n\r'.includes(text[i])) i++;
      if (frames.length === 1 && frames[0].keys) top[frames[0].key] = text.slice(start, i);
    }
    for (;;) {
      skip();
      if (!frames.length) return top;
      if (text[i++] === ',') {
        if (frames.at(-1).keys) key();
        break;
      }
      frames.pop();
    }
  }
}

/** 고른 신원 파일을 읽는다. 판별을 끝내기 전 같은 내용인지 대조하도록 읽은 바이트의 지문을 남긴다. */
function readRecord(pin, keys) {
  const bytes = readBounded(path.join(pin.control, pin.name), pin);
  pin.digest = digest(bytes);
  const text = decodeText(bytes);
  let value;
  try { value = JSON.parse(text); }
  catch { throw fail('unreadable-control'); }
  // 중복 키는 어느 값을 쓸지 모호하므로 다른 형식 검사보다 먼저 거른다.
  const sources = scanJson(text);
  if (!plainObject(value) || !Object.hasOwn(value, 'version')) throw hold('invalid-control');
  numberSources.set(value, sources);
  if (value.version !== 1) throw hold('unsupported-version');
  if (!integerText(value, 'version') || !exactKeys(value, keys)) throw hold('invalid-control');
  return value;
}

/**
 * 공통 저장소 로컬 설정의 저장소 ID다. 경로가 같아도 다른 저장소면 다르다. 로컬 설정만 읽고 include는 따르지 않는다.
 * 값이 없거나 여럿이거나 형식이 틀리면 null이다. Git 실행 실패와 해석할 수 없는 출력은 판독 오류다.
 * 추가 방어로, Git이 읽는 설정 파일(공통 저장소의 config)이 있으면 링크가 아닌 일반 파일인지 확인하고 조회 전후로 장치·파일 번호,
 * 크기, 수정 시각, 변경 시각을 대조해 다르면 판독 오류로 둔다. 판독 중 변경을 보장하는 대상은 도우미가 직접 열어 해석하는
 * 파일이고, Git이 내부에서 읽는 파일과 겹친 변경은 보장하지 않는다.
 */
function storedRepositoryId(project, commonDir) {
  const config = path.join(commonDir, 'config');
  const before = gitStat(config);
  if (before && !before.isFile()) throw fail('git-error');
  const result = git(project, ['config', '--local', '--no-includes', '-z', '--get-all', 'prjMemory.repositoryId']);
  const after = gitStat(config);
  if (before ? !sameFile(after, before) : after !== null) throw fail('git-error');
  if (result.status === 1 && result.stdout === '') return null;
  if (result.status !== 0 || !result.stdout.endsWith('\0')) throw fail('git-error');
  const values = result.stdout.slice(0, -1).split('\0');
  return values.length === 1 && isId(values[0]) ? values[0] : null;
}

/**
 * 신원 판별이 읽는 registry 값과 등록 전체의 유일성을 확인한다. 배정의 나머지 키는 배정 절이 소유한다.
 * batchId는 글자 그대로, workspaceId와 경로는 root를 포함해 등록 전체에서 하나다. 경로는 파일시스템과 관계없이 대소문자를
 * 무시해 비교한다. 판별 대상 공간과 확인한 루트 밖의 등록 경로는 Git 작업 목록에 있든 없든 실제 경로로 확인하지 않는다. 이미 등록된 공간과 실제 위치가 같은
 * 다른 경로(별칭)는 배정을 기록하는 절차가 거부한다.
 * @returns {object|null} 등록된 root 공간(없으면 null)
 */
function checkRegistry(registry) {
  const { rootId, rootPath, commonDir, repositoryId, generation, batches } = registry;
  if (!isId(rootId) || !nativeAbsolute(rootPath) || !nativeAbsolute(commonDir) || !isId(repositoryId) ||
      !Number.isSafeInteger(generation) || generation < 0 || !integerText(registry, 'generation') || !Array.isArray(batches)) throw hold('invalid-control');
  const batchIds = new Set();
  const spaces = [];
  for (const batch of batches) {
    if (!plainObject(batch) || !isId(batch.batchId) || !Array.isArray(batch.spaces)) throw hold('invalid-control');
    if (batchIds.has(batch.batchId)) throw hold('identity-conflict');
    batchIds.add(batch.batchId);
    for (const space of batch.spaces) {
      if (!plainObject(space) || !isId(space.workspaceId) || !spaceRoles.includes(space.role) ||
          !nativeAbsolute(space.path) || !branchName(space.branch)) throw hold('invalid-control');
      const isRoot = space.role === 'root';
      if (isRoot !== (space.workspaceId === rootId) || isRoot !== samePath(space.path, rootPath) || isRoot && space.path !== rootPath) {
        throw hold('identity-conflict');
      }
      if (spaces.some(other => other.workspaceId === space.workspaceId || samePath(other.path, space.path))) throw hold('identity-conflict');
      spaces.push(space);
    }
  }
  return spaces.find(space => space.role === 'root') ?? null;
}

const noneValues = new Set(['없음', '[]', 'none']);

/**
 * `.memory/project.md`에 공유 예외가 있으면 true다. 해석할 수 없는 선언도 있는 것으로 본다.
 * 절은 `Memory Share Exceptions` ATX 제목부터 다음 ATX 제목 직전까지다. 그 안의 비어 있지 않은 줄은 모두
 * 값 없음(없음·[]·none)을 적은 목록 항목이어야 한다. 그 제목이 아닌 줄에 이름이 나와도 선언으로 본다.
 */
function declaresShareException(file, stat, pin) {
  if (stat.isSymbolicLink()) throw hold('link-in-path');
  if (!stat.isFile()) throw fail('unreadable-control');
  // 공간 폴더와 .memory가 고정한 그대로인지 본 뒤에만 연다. pin은 신원 파일용이므로 project.md는 pin 없이 읽는다.
  checkDirs(pin);
  const bytes = readBounded(file);
  pin.policy.digest = digest(bytes);
  let inSection = false;
  for (const line of decodeText(bytes).split(/\r?\n/)) {
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) {
      inSection = /^ {0,3}#{1,6}[ \t]+Memory Share Exceptions(?:[ \t]+#+)?[ \t]*$/i.test(line);
      if (inSection) continue;
    }
    if (/Memory\s*Share\s*Exceptions/i.test(line)) return true;
    if (!inSection || !line.trim()) continue;
    const item = line.match(/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+(.*?)[ \t]*$/);
    if (!item || !noneValues.has(item[1].replace(/^`(.*)`$/, '$1').toLowerCase())) return true;
  }
  return false;
}

/**
 * 추적 기록·공유 예외·ignore 규칙을 확인한다. ignore는 commit-check와 같은 사용자 설정으로 판정한다.
 * 검사한 `.memory/project.md`의 있음/없음, 파일 지문과 내용 지문을 pin.policy에 남긴다. 판별을 끝내기 전 그대로인지 다시 본다.
 * project.md는 그 공간의 폴더가 고정한 그대로인지 대조한 뒤에만 연다(다른 프로젝트로 바뀐 경로를 읽지 않는다).
 */
function checkLocalPolicy(pin) {
  const { workspace: project, name: controlFile } = pin;
  // 대소문자만 다른 index 표기(.MEMORY/…)도 같은 기록으로 본다. 분할 인덱스에서는 Git이 index를 읽으며 공유 인덱스 파일의
  // 수정 시각을 갱신한다(내용은 그대로). 설정으로 막을 수 없어 이 갱신만 무쓰기의 예외로 둔다.
  const tracked = git(project, ['ls-files', '-z', '--', ':(icase).memory']);
  if (tracked.status !== 0) throw fail('git-error');
  if (tracked.stdout !== '') throw hold('tracked-memory');
  // 추적 조회 동안 공간 폴더나 .memory가 바뀌었으면 project.md를 조회하기 전에 멈춘다.
  checkDirs(pin);
  // 읽기 전에 고정한다. 고정 뒤 바뀐 파일은 판별을 끝내기 전 확인에서 판독 오류가 된다.
  const file = path.join(project, '.memory', 'project.md');
  const stat = lstat(file, { bigint: true });
  if (stat && !stat.isSymbolicLink() && !stat.ino) throw fail('unreadable-control');
  pin.policy = { file, stat, digest: null };
  if (stat && declaresShareException(file, stat, pin)) throw hold('share-exception');
  if (!controlIgnored(project, '.memory/worktrees/' + controlFile)) throw hold('control-not-ignored');
}

/**
 * commit-check의 Ignore Result와 같은 기계 판독이다. `check-ignore -v -z --no-index --stdin`의 4필드
 * (source, line, pattern, pathname)를 읽어, 이스케이프하지 않은 `!`로 시작하는 패턴은 제외 해제, 그 밖의 매칭은 ignored로 본다.
 * exit 1이고 출력이 없으면 매칭 없음이다. 그 밖의 종료·출력은 판독 오류다.
 */
function controlIgnored(project, file) {
  const result = git(project, ['check-ignore', '-v', '-z', '--no-index', '--stdin'], file + '\0');
  if (result.status === 1 && result.stdout === '') return false;
  if (result.status !== 0) throw fail('git-error');
  const fields = result.stdout.split('\0');
  if (fields.length !== 5 || fields[4] !== '' || fields[3] !== file || !fields[2]) throw fail('git-error');
  return !fields[2].startsWith('!');
}

/**
 * 공간 폴더 바로 아래 항목(`.memory`·`.git`)의 실제 경로가 그 항목 자신인지 본다. 같은 공간 바로 아래의 다른 이름 폴더도 다른 항목이다.
 * 실제 이름이 대소문자만 다르면 공간 폴더에 그 이름 글자 그대로의 항목이 따로 없을 때만(대소문자를 무시하는 폴더) 같은 항목이다.
 * 대소문자를 구분하는 폴더에서 그 이름의 항목이 따로 있으면(볼륨 GUID junction 등) 다른 항목을 가리키는 링크다.
 * 이 확인에서 공간 폴더 목록을 읽지 못하면 같은 항목인지 모르므로 호출부가 정한 오류(unreadable())를 던진다.
 */
function directReal(workspace, real, name, unreadable) {
  const base = path.basename(real);
  if (path.dirname(real) !== workspace || !samePath(base, name)) return false;
  if (base === name) return true;
  let entries;
  try { entries = fs.readdirSync(workspace); }
  catch { throw unreadable(); }
  return !entries.includes(name);
}

/**
 * `.memory`의 실제 경로가 공간 폴더 바로 아래의 `.memory` 자신인지 본다. 볼륨 GUID junction처럼 lstat이 링크가 아닌 폴더로 돌려주는 링크를
 * 그 아래를 조회하기 전에 거른다. 실제 경로나 공간 폴더 목록을 읽지 못해 확인할 수 없으면 링크로 보고 보류한다.
 * 실제 이름이 대소문자만 다른 같은 항목은 제어 폴더가 있으면 controlFolder의 정규성 검사(path-alias)가, 없으면 제어 폴더 없는 공간의 흐름이 맡는다.
 */
function directMemory(workspace) {
  const real = realOrNull(path.join(workspace, '.memory'));
  return real !== null && directReal(workspace, real, '.memory', () => hold('link-in-path'));
}

/** 링크가 아닌 실제 제어 폴더를 확인한다. 없으면 null이다. */
function controlFolder(workspace) {
  const memory = path.join(workspace, '.memory');
  const memoryStat = lstat(memory);
  if (memoryStat?.isSymbolicLink()) throw hold('link-in-path');
  if (!memoryStat?.isDirectory()) return null;
  // 실제 경로가 공간 밖이면 그 아래(다른 프로젝트일 수 있는 경로)를 조회하지 않는다.
  if (!directMemory(workspace)) throw hold('link-in-path');
  const control = path.join(memory, 'worktrees');
  const controlStat = lstat(control);
  if (!controlStat) return null;
  if (controlStat.isSymbolicLink()) throw hold('link-in-path');
  if (!controlStat.isDirectory()) throw hold('control-incomplete');
  if (!isCanonical(control)) throw hold('path-alias');
  return control;
}

/** 제어 폴더의 두 신원 파일 중 하나를 고른다. 둘 다면 충돌, 없으면 null이다. 이름은 폴더 항목에 글자 그대로 있어야 한다. */
function controlFile(control) {
  let entries;
  try { entries = fs.readdirSync(control); }
  catch { throw fail('unreadable-control'); }
  const found = [];
  for (const name of ['registry.json', 'identity.json']) {
    const stat = lstat(path.join(control, name));
    if (!stat) continue;
    // 대소문자를 무시하는 파일시스템에서 다른 표기의 파일(Registry.json 등)이 열리는 경우다.
    if (!entries.includes(name)) throw hold('path-alias');
    if (stat.isSymbolicLink()) throw hold('link-in-path');
    if (!stat.isFile()) throw hold('control-incomplete');
    found.push(name);
  }
  if (found.length === 2) throw hold('control-conflict');
  return found[0] ?? null;
}

/**
 * 첫 Git 조회 전의 제어 폴더다. 조회하는 동안 사라지거나 바뀐 제어 폴더를 처음부터 없던 것으로 보지 않도록 고정할 때 대조한다.
 * 링크·일반 파일 등 폴더가 아닌 것은 이후 제어 폴더 확인이 판정하므로 여기서는 null이다.
 */
function observeControl(workspace) {
  // .memory가 링크이거나 폴더가 아니거나 실제 경로가 공간 밖이면 그 아래(다른 프로젝트일 수 있는 경로)를 조회하지 않는다.
  // 링크는 이후 제어 폴더 확인이 거부한다.
  const memory = lstat(path.join(workspace, '.memory'), { bigint: true });
  if (!memory?.isDirectory() || !directMemory(workspace)) return null;
  const stat = lstat(path.join(workspace, '.memory', 'worktrees'), { bigint: true });
  return stat?.isDirectory() ? stat : null;
}

/**
 * 고른 제어 폴더·신원 파일의 장치·파일 번호와 크기·수정 시각을 고정한다. 공간 폴더(top, 확인 시작 때 고정한 것)와 `.memory`의
 * 장치·파일 번호도 함께 두어 이후 판독 전에 같은 폴더인지 본다. 첫 Git 조회 전에 관측한 제어 폴더(early)와 다르면 판독 오류다.
 */
function pinControl(workspace, control, name, top, early) {
  const folder = lstat(control, { bigint: true });
  const memory = lstat(path.dirname(control), { bigint: true });
  const file = lstat(path.join(control, name), { bigint: true });
  if (!folder || !memory || !file || !folder.ino || !memory.ino || !file.ino || !top.ino) throw fail('unreadable-control');
  if (early && !samePinned(early, folder)) throw fail('unreadable-control');
  return { workspace, control, name, folder, memory, file, top };
}

/** 공간 폴더와 `.memory`가 고정한 그대로인지 본다. 다르면 판독 오류다. 공간 폴더가 다르면 그 아래는 조회하지 않는다. */
function checkDirs(pin) {
  const top = lstat(pin.workspace, { bigint: true });
  if (!top || !sameEntry(top, pin.top)) throw fail('unreadable-control');
  const memory = lstat(path.join(pin.workspace, '.memory'), { bigint: true });
  if (!memory || !sameEntry(memory, pin.memory)) throw fail('unreadable-control');
}

/**
 * 제어 폴더가 있는 공간의 `.git` 연결이다. 없으면 null, 폴더면 장치·파일 번호, 파일이면 파일 지문과 4 KiB 안의 내용 지문이다.
 * 4 KiB를 넘는 파일은 읽지 않고 파일 지문만 둔다. 판별을 끝내기 전 그대로인지 본다. 조회·판독 실패와 판독 중 교체·변경은
 * 다른 판정에 가려지지 않도록 바로 Git 판독 오류다. `.git` 자체가 링크·junction이거나 실제 경로가 공간 바로 아래의 `.git`이
 * 아니면(lstat이 폴더로 돌려주는 볼륨 GUID junction 포함) 그 관리 정보를 따르지 않고 보류한다.
 */
function pinGit(workspace) {
  const file = path.join(workspace, '.git');
  const stat = gitStat(file);
  if (stat) {
    if (stat.isSymbolicLink()) throw hold('link-in-path');
    const real = realOrNull(file);
    if (real === null) throw fail('git-error');
    if (!directReal(workspace, real, '.git', () => fail('git-error'))) throw hold('link-in-path');
  }
  if (!stat || !stat.isFile() || stat.size > 4096n) return { file, stat, digest: null };
  if (!stat.ino) throw fail('git-error');
  return { file, stat, digest: readGitLink(file, stat) };
}

/** `.git` 파일을 읽어 내용 지문을 돌려준다. 판독 뒤 경로가 같은 파일이 아니거나(판독 중 경로 교체) 조회하지 못하면 Git 판독 오류다. */
function readGitLink(file, stat) {
  const bytes = readHandle(file, stat, 4096, 'git-error');
  if (!sameFile(gitStat(file), stat)) throw fail('git-error');
  return digest(bytes);
}

/** `.git` 연결이 고정한 그대로인지 Git을 실행하지 않고 본다. 바뀌었으면 reason의 보류, 다시 조회·판독하지 못하면 Git 판독 오류다. */
function confirmGit(pinned, reason) {
  const stat = gitStat(pinned.file);
  if (!pinned.stat || !stat) {
    if (pinned.stat || stat) throw hold(reason);
    return;
  }
  if (!sameEntry(stat, pinned.stat) || stat.isFile() !== pinned.stat.isFile() || stat.isDirectory() !== pinned.stat.isDirectory()) throw hold(reason);
  if (!stat.isFile()) return;
  if (!sameFile(stat, pinned.stat)) throw hold(reason);
  if (pinned.digest !== null && readGitLink(pinned.file, stat) !== pinned.digest) throw hold(reason);
}

/**
 * 판별을 끝내기 전에 공간 폴더·`.memory`·제어 폴더와 신원 파일이 고정한 그대로이고 다른 신원 파일이 생기지 않았는지, 정책 검사 때 고정한
 * `.memory/project.md`의 있음/없음과 지문이 그대로인지, 신원 파일·project.md의 내용 지문이 읽은 때와 같은지 다시 본다.
 * 달라졌으면 판독 오류다. Git 조회를 모두 마친 뒤 Git을 실행하지 않고 부른다.
 */
function confirmControl(pin) {
  let control, name;
  try {
    checkDirs(pin);
    control = controlFolder(pin.workspace);
    name = control && controlFile(control);
  } catch (error) {
    if (error instanceof Stop) throw fail('unreadable-control');
    throw error;
  }
  const folder = control && lstat(control, { bigint: true });
  if (control !== pin.control || name !== pin.name || !samePinned(folder, pin.folder) ||
      !sameFile(lstat(path.join(control, name), { bigint: true }), pin.file)) throw fail('unreadable-control');
  const policy = lstat(pin.policy.file, { bigint: true });
  if (pin.policy.stat ? !sameFile(policy, pin.policy.stat) : policy) throw fail('unreadable-control');
  // 크기·수정 시각을 그대로 둔 내용 변경도 다시 읽어 지문으로 본다.
  try {
    if (digest(readBounded(path.join(control, name), pin)) !== pin.digest) throw fail('unreadable-control');
    if (pin.policy.stat && digest(readBounded(pin.policy.file)) !== pin.policy.digest) throw fail('unreadable-control');
  } catch (error) {
    if (error instanceof Stop) throw fail('unreadable-control');
    throw error;
  }
}

/**
 * 판별을 끝내기 전에 Git 위치(작업 루트·공통 저장소·관리 폴더)가 처음 확인한 그대로이고 목록 등록과 서로 가리키는지 다시 본다.
 * 위치가 다르면 reason의 보류, 다시 조회할 때의 Git 실행·판독 실패는 그대로 Git 판독 오류다.
 */
function confirmLocation(workspace, location, listed, reason) {
  const again = gitLocation(workspace);
  if (!again || again.top !== location.top || again.commonDir !== location.commonDir || again.gitDir !== location.gitDir ||
      !ownsAdmin(workspace, again, listed)) throw hold(reason);
}

/**
 * 참여 공간이 가리킨 루트를 루트 자신의 판별과 같은 기준으로 확인하고 registry를 읽는다.
 * 루트 경로는 입력의 Git 작업 목록에서 글자 그대로 확인한 뒤에만 넘긴다.
 */
function rootRegistry(rootPath, location, listed) {
  // 추가 방어: 다른 프로젝트의 제어 폴더·Git 관리 폴더 안을 조회하지 않도록, 그 이름의 구성 요소가 있는 루트 경로는 조회 없이 거른다.
  // Windows에서 같은 항목을 가리킬 수 있는 짧은 이름 형태(`~`와 숫자)와 `:`(대체 스트림 표기) 구성 요소도 조회 없이 별칭으로 본다.
  // 그 밖의 구성 요소 확인(lstat·실제 경로 조회)은 소속 대조 전에 한다. 판정 근거인 registry는 루트를 확인한 뒤에만 읽는다.
  const parts = rootPath.slice(path.parse(rootPath).root.length).split(path.sep).filter(Boolean);
  if (parts.some(reservedPart)) throw hold('root-mismatch');
  if (process.platform === 'win32' && parts.some(part => /~\d|:/.test(part))) throw hold('path-alias');
  rejectLinks(rootPath);
  const stat = lstat(rootPath, { bigint: true });
  if (!stat || !stat.isDirectory()) throw hold('root-unavailable');
  if (!isCanonical(rootPath)) throw hold('path-alias');
  // 루트 폴더 안은 루트임을 확인한 뒤에만 본다. Git 출력도 기대한 값과 글자 그대로 대조한 뒤에만 실제 경로로 푼다.
  const rootLocation = candidateLocation(rootPath, location.commonDir);
  if (!ownsAdmin(rootPath, rootLocation, listed)) throw hold('root-mismatch');
  const rootGit = pinGit(rootPath);
  const control = controlFolder(rootPath);
  if (!control) throw hold('root-unavailable');
  const name = controlFile(control);
  if (!name) throw hold('root-unavailable');
  if (name !== 'registry.json') throw hold('root-mismatch');
  const pin = pinControl(rootPath, control, name, stat, null);
  checkLocalPolicy(pin);
  return { registry: readRecord(pin, registryKeys), pin, location: rootLocation, git: rootGit };
}

/**
 * 입력 프로젝트의 공간 역할을 판별한다. 아무것도 쓰지 않는다(분할 인덱스에서 Git이 하는 공유 인덱스 수정 시각 갱신만 예외).
 * @param {string[]} args ['inspect', 프로젝트 절대 경로]
 * @returns {{exit:0|1|2,result:{mode:string,rootId:string|null,workspaceId:string|null,reason:string|null}}}
 */
export function inspect(args) {
  try {
    if (args.length !== 2 || args[0] !== 'inspect' || typeof args[1] !== 'string' || args[1].includes('\0') || !path.isAbsolute(args[1])) throw fail('usage');
    const project = inputPath(args[1]);
    rejectLinks(project);
    const projectStat = lstat(project, { bigint: true });
    if (!projectStat || !projectStat.isDirectory()) throw fail('not-directory');
    if (!isCanonical(project)) throw hold('path-alias');

    // 첫 Git 조회 전에 제어 폴더를 관측한다. 조회 중 사라진 제어 폴더를 처음부터 없던 것으로 보지 않는다.
    // .git 연결은 제어 폴더를 관측한 공간만 이때 읽어 고정한다. 제어 폴더가 없는 공간은 읽지 않는다(기존 단일 흐름).
    const early = observeControl(project);
    let projectGit = early ? pinGit(project) : null;
    // Git을 실행할 수 없어도 제어 폴더가 없는 공간은 기존 단일 흐름이다.
    let location = null, gitProblem = null;
    try { location = gitLocation(project); }
    catch (error) {
      if (!(error instanceof Stop)) throw error;
      gitProblem = error;
    }
    if (location && location.top !== project) throw fail('not-worktree-root');

    const control = controlFolder(project);
    if (!control) {
      if (early) throw fail('unreadable-control');
      return single();
    }
    if (gitProblem) throw gitProblem;
    if (!location) throw hold('not-git-worktree');
    // 첫 Git 조회 뒤에 생긴 제어 폴더면 여기서 .git 연결을 고정한다.
    projectGit ??= pinGit(project);
    const name = controlFile(control);
    if (!name) throw hold('control-incomplete');
    const pin = pinControl(project, control, name, projectStat, early);
    // 기록 형식보다 로컬 보호(추적·공유 예외·ignore)를 먼저 확인한다.
    checkLocalPolicy(pin);
    // 입력 자신도 자기 Git 작업 목록에 글자 그대로 있어야 한다(옮긴 뒤 복구하지 않았거나 복사한 공간 등).
    // 입력이 쓰는 Git 관리 폴더도 목록의 그 등록과 서로 가리켜야 한다(다른 공간의 관리 정보를 가리키는 .git 등).
    const listed = listedWorktrees(project);
    if (!listed.includes(project) || !ownsAdmin(project, location, listed)) throw hold('workspace-not-listed');

    if (name === 'registry.json') {
      const registry = readRecord(pin, registryKeys);
      const rootSpace = checkRegistry(registry);
      if (registry.rootPath !== project) throw hold('root-mismatch');
      if (registry.commonDir !== location.commonDir) throw hold('foreign-repository');
      // 같은 경로를 다른 저장소가 다시 써도 저장소 ID가 다르면 등록한 저장소가 아니다.
      if (storedRepositoryId(project, location.commonDir) !== registry.repositoryId) throw hold('foreign-repository');
      // 배정에 참여한 루트는 등록한 브랜치에 있어야 한다. 초기 batches: []에는 브랜치 조건이 없다.
      if (rootSpace && rootSpace.branch !== currentBranch(project)) throw hold('registration-mismatch');
      // Git 조회를 모두 마친 뒤 Git을 실행하지 않고 .git 연결·제어 기록·project.md를 마지막으로 확인한다.
      confirmLocation(project, location, listed, 'workspace-not-listed');
      confirmGit(projectGit, 'workspace-not-listed');
      confirmControl(pin);
      return { exit: 0, result: { mode: 'root', rootId: registry.rootId, workspaceId: registry.rootId, reason: null } };
    }

    const identity = readRecord(pin, identityKeys);
    if (!isId(identity.rootId) || !nativeAbsolute(identity.rootPath) || !isId(identity.batchId) ||
        !isId(identity.workspaceId) || !identityRoles.includes(identity.role)) throw hold('invalid-control');
    if (identity.workspaceId === identity.rootId) throw hold('identity-conflict');
    if (samePath(identity.rootPath, project)) throw hold('root-mismatch');
    if (!listed.includes(identity.rootPath)) throw hold('root-not-listed');

    const { registry, pin: rootPin, location: rootLocation, git: rootGit } = rootRegistry(identity.rootPath, location, listed);
    const rootSpace = checkRegistry(registry);
    if (registry.rootId !== identity.rootId || registry.rootPath !== identity.rootPath) throw hold('root-mismatch');
    if (registry.commonDir !== location.commonDir) throw hold('foreign-repository');
    // 공통 저장소가 같으므로 입력의 로컬 설정이 곧 루트의 설정이다.
    if (storedRepositoryId(project, location.commonDir) !== registry.repositoryId) throw hold('foreign-repository');
    // 루트 자신이 보류되는 상태(등록 브랜치 이탈)에서는 참여 공간도 보류한다.
    if (rootSpace && rootSpace.branch !== currentBranch(identity.rootPath)) throw hold('registration-mismatch');
    const batch = registry.batches.find(item => item.batchId === identity.batchId);
    const space = batch?.spaces.find(item => item.workspaceId === identity.workspaceId);
    if (!space) throw hold('not-registered');
    if (space.role !== identity.role || space.path !== project || space.branch !== currentBranch(project)) throw hold('registration-mismatch');
    confirmLocation(project, location, listed, 'workspace-not-listed');
    confirmLocation(identity.rootPath, rootLocation, listed, 'root-mismatch');
    confirmGit(projectGit, 'workspace-not-listed');
    confirmGit(rootGit, 'root-mismatch');
    confirmControl(pin);
    confirmControl(rootPin);
    return { exit: 0, result: { mode: identity.role, rootId: identity.rootId, workspaceId: identity.workspaceId, reason: null } };
  } catch (error) {
    const stop = error instanceof Stop ? error : fail('internal');
    return { exit: stop.exit, result: { mode: 'blocked', rootId: null, workspaceId: null, reason: stop.reason } };
  }
}

function single() {
  return { exit: 0, result: { mode: 'single', rootId: null, workspaceId: null, reason: null } };
}

// ---------------------------------------------------------------------------------------------------------------------
// 쓰기 관문(worktrees.md의 Writes). 제어 폴더가 있는 공간의 `.memory`는 이 관문으로만 쓴다.
// 사용법: node worktrees.mjs write <프로젝트 절대 경로> <요청 파일 절대 경로>
//         node worktrees.mjs status <프로젝트 절대 경로>
// write 출력: JSON 하나 {"status","reason","operation","record","generation","files"}. 경로와 기록 원문은 옮기지 않는다.
//   exit 0: applied, exit 1: busy·stale·blocked·invalid, exit 2: error
// status는 읽기만 한다. 잠금을 만들거나 복구하지 않는다.

const requestKeys = ['version', 'operationId', 'workspaceId', 'kind', 'generation', 'session', 'replaces', 'task', 'files', 'folders', 'history'];
const requestFileKeys = ['path', 'before', 'after', 'source'];
const taskKeyNames = ['planId', 'phaseId', 'taskId'];
const lockKeys = ['version', 'operationId', 'workspaceId', 'ownerNonce', 'createdAt', 'expectedGeneration', 'pid', 'host'];
const markerKeys = ['version', 'operationId', 'ownerNonce', 'previousNonce', 'createdAt', 'pid', 'host'];
const journalKeys = ['version', 'operationId', 'kind', 'workspaceId', 'step', 'targets', 'history'];
const sessionKeys = ['version', 'workspaceId', 'sessionId', 'task', 'startedAt', 'startOperation'];
const writeKinds = ['task', 'result', 'plan', 'wiki', 'capture', 'history', 'cleanup', 'session-start', 'session-end'];
// 적용 원장에 남기는 최근 요청 수다. 그보다 오래된 요청 파일의 재실행은 세대·지문 대조만 적용된다(보장 밖).
const ledgerLimit = 1024;
const journalSteps = ['preparing', 'prepared', 'done'];
const hex64 = /^[0-9a-f]{64}$/;
const contentLimit = 32 * 1024 * 1024;
const maxEntries = 256;

class Outcome extends Error {
  /** @param {string} status @param {string|null} reason @param {object} extra operation·generation·files */
  constructor(status, reason, extra = {}) {
    super(reason ?? status);
    this.status = status;
    this.reason = reason;
    this.extra = extra;
  }
}
const busy = (reason, operation) => new Outcome('busy', reason, { operation });
const stale = (reason, extra) => new Outcome('stale', reason, extra);
const blocked = reason => new Outcome('blocked', reason);
const invalid = reason => new Outcome('invalid', reason);
const broken = reason => new Outcome('error', reason);
const exitOf = status => status === 'applied' ? 0 : status === 'error' ? 2 : 1;
/** 판별 helper의 Stop을 관문 결과로 옮긴다. 정책상 보류는 blocked, 판독·사용 오류는 error다. */
const fromStop = stop => stop.exit === 1 ? blocked(stop.reason) : broken(stop.reason);

const randomHex = () => randomBytes(16).toString('hex');
const isDigest = value => typeof value === 'string' && hex64.test(value);
const pad2 = value => String(value).padStart(2, '0');
/** 초까지와 ±hh:mm offset의 ISO 8601 시각이다. */
function stampOf(date) {
  const minutes = -date.getTimezoneOffset();
  const offset = Math.abs(minutes);
  return `${String(date.getFullYear()).padStart(4, '0')}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}` +
    `${minutes < 0 ? '-' : '+'}${pad2(Math.floor(offset / 60))}:${pad2(offset % 60)}`;
}
const keyText = value => typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value &&
  !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
const isTaskKey = value => plainObject(value) && exactKeys(value, taskKeyNames) && taskKeyNames.every(name => keyText(value[name]));
const sameTask = (a, b) => Boolean(a && b) && taskKeyNames.every(name => a[name] === b[name]);
const taskKeyOf = value => ({ planId: value.planId, phaseId: value.phaseId, taskId: value.taskId });
const reservedDevice = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;

/** `.memory` 기준 상대 경로의 구성 요소다. 형식이 틀리면 null이다(`..`·빈 구성 요소·장치 이름·끝의 점 포함). */
function relativeParts(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return null;
  const parts = value.split('/');
  for (const part of parts) {
    if (part.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part) || part.endsWith('.')) return null;
    if (reservedDevice.test(part.split('.')[0])) return null;
  }
  return parts;
}
const lowerPath = value => value.toLowerCase();
/** a가 b 안(b의 하위 경로)인지 대소문자를 무시해 본다. */
const insidePath = (a, b) => lowerPath(a).startsWith(lowerPath(b) + '/') || a.toUpperCase().startsWith(b.toUpperCase() + '/');

/** 엄격한 JSON 기록이다. BOM 없는 UTF-8, 객체, 정의된 키만, 중복 키 없음, version 정수 1. 아니면 null이다. */
function parseStrict(bytes, keys) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return null;
  let text, value, sources;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return null; }
  try { value = JSON.parse(text); }
  catch { return null; }
  try { sources = scanJson(text); }
  catch { return null; }
  if (!plainObject(value) || !exactKeys(value, keys)) return null;
  numberSources.set(value, sources);
  if (value.version !== 1 || !integerText(value, 'version')) return null;
  return value;
}

/** 링크가 아닌 일반 파일을 상한 안에서 읽는다. 없으면 null이다. 링크·일반 파일 아님·판독 실패는 bad()를 던진다. */
function readPlain(file, limit, bad) {
  let stat;
  try { stat = lstat(file, { bigint: true }); }
  catch { throw bad(); }
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > BigInt(limit)) throw bad();
  try { return readHandle(file, stat, limit, 'unreadable-control'); }
  catch { throw bad(); }
}

/** 배타 생성한 새 파일에 bytes를 쓰고 fsync한다. 실패하면 만든 파일을 지우고 write-failed다. */
function writeNew(file, bytes, mode) {
  const permission = mode === undefined || mode === null ? null : mode & 0o777;
  let fd;
  try { fd = fs.openSync(file, 'wx', permission ?? 0o666); }
  catch { throw broken('write-failed'); }
  try {
    // POSIX에서는 umask로 줄어든 권한을 기존 대상과 같게 맞춘다. Windows의 mode는 읽기 전용 표시뿐이라 건드리지 않는다.
    if (permission !== null && process.platform !== 'win32') fs.fchmodSync(fd, permission);
    let offset = 0;
    while (offset < bytes.length) offset += fs.writeSync(fd, bytes, offset, bytes.length - offset);
    fs.fsyncSync(fd);
  } catch {
    try { fs.closeSync(fd); } catch { /* 아래에서 지운다 */ }
    fd = null;
    try { fs.unlinkSync(file); } catch { /* 남은 임시 파일은 이름으로 알아볼 수 있다 */ }
    throw broken('write-failed');
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * 내용을 다 쓴 임시 파일(`.memory` 바로 아래)을 하드 링크로 target에 배타 생성한다. 이미 있으면 false다.
 * 내용 없는 기록이 남지 않고, 기다리는 요청이 제어 폴더 항목을 바꾸지 않는다.
 */
function publish(memory, target, record) {
  const temp = path.join(memory, `.${path.basename(target)}.${randomHex()}.tmp`);
  writeNew(temp, Buffer.from(JSON.stringify(record, null, 2) + '\n'));
  try {
    fs.linkSync(temp, target);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw broken('write-failed');
  } finally {
    try { fs.unlinkSync(temp); } catch { /* 이름으로 알아볼 수 있는 임시 파일만 남는다 */ }
  }
}

/** 같은 폴더의 임시 파일에 다 쓴 뒤 이름 바꾸기로 교체한다. */
function replaceFile(file, bytes) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomHex()}.tmp`);
  writeNew(temp, bytes);
  try { fs.renameSync(temp, file); }
  catch {
    try { fs.unlinkSync(temp); } catch { /* 남긴다 */ }
    throw broken('write-failed');
  }
}

function unlinkIfPresent(file) {
  try { fs.unlinkSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw broken('write-failed');
  }
}

/** 잠금·이양 기록이다. 없으면 null, 읽을 수 없거나 형식이 다르면 owner-unknown이다. */
function readOwner(file, keys) {
  const bytes = readPlain(file, recordLimit, () => blocked('owner-unknown'));
  if (!bytes) return null;
  const value = parseStrict(bytes, keys);
  const lock = keys === lockKeys;
  if (!value || !isId(value.operationId) || !isId(value.ownerNonce) || typeof value.createdAt !== 'string' ||
      !Number.isSafeInteger(value.pid) || value.pid <= 0 || !integerText(value, 'pid') ||
      typeof value.host !== 'string' || !value.host || value.host.length > 255 ||
      (lock ? !isId(value.workspaceId) || !(value.expectedGeneration === null ||
        Number.isSafeInteger(value.expectedGeneration) && value.expectedGeneration >= 0 && integerText(value, 'expectedGeneration'))
        : !isId(value.previousNonce))) throw blocked('owner-unknown');
  return value;
}

/**
 * 기록한 소유 프로세스의 상태다. 같은 컴퓨터에서 그 PID의 프로세스가 없을 때만 ended다.
 * 다른 컴퓨터의 기록이거나 프로세스가 있으면(재사용·자기 프로세스 포함, 권한 없음 포함) 확인되지 않은 것이다. 경과 시간은 보지 않는다.
 */
function ownerState(record) {
  if (record.host !== os.hostname()) return 'unknown';
  try {
    process.kill(record.pid, 0);
    return 'active';
  } catch (error) {
    return error.code === 'ESRCH' ? 'ended' : 'active';
  }
}

/** 쓰기 잠금을 얻는다. 같은 요청의 잠금이고 소유자 종료가 확인되면 이양 기록 사슬로 넘겨받는다. */
function acquire(memory, control, request, nonce) {
  const lockFile = path.join(control, 'writer.lock');
  for (let attempt = 0; attempt < 8; attempt++) {
    const record = { version: 1, operationId: request.operationId, workspaceId: request.workspaceId, ownerNonce: nonce,
      createdAt: stampOf(new Date()), expectedGeneration: request.generation, pid: process.pid, host: os.hostname() };
    if (publish(memory, lockFile, record)) return { control, lockNonce: nonce, nonce, markers: [], mine: null, takeover: false };
    const held = readOwner(lockFile, lockKeys);
    if (!held) continue;
    const state = ownerState(held);
    if (held.operationId !== request.operationId) {
      throw state === 'ended' ? busy('interrupted', held.operationId) : busy('held', request.operationId);
    }
    if (state !== 'ended') throw busy('running', request.operationId);
    const own = takeover(memory, control, held, request, nonce);
    if (own) return own;
  }
  throw busy('held', request.operationId);
}

/**
 * 끝난 소유자의 nonce에 대한 이양 기록을 배타 생성해 차례를 얻는다. 그 기록의 소유자도 끝났으면 그 nonce로 이어 간다.
 * 얻은 뒤 잠금이 그대로인지 다시 본다. 바뀌었으면 자기 이양 기록을 지우고 null(처음부터 다시)이다.
 */
function takeover(memory, control, held, request, nonce) {
  const lockFile = path.join(control, 'writer.lock');
  const chain = [];
  let dead = held.ownerNonce;
  for (let depth = 0; depth < 64; depth++) {
    const markerFile = path.join(control, `takeover-${dead}.json`);
    const marker = { version: 1, operationId: request.operationId, ownerNonce: nonce, previousNonce: dead,
      createdAt: stampOf(new Date()), pid: process.pid, host: os.hostname() };
    if (publish(memory, markerFile, marker)) {
      const again = readOwner(lockFile, lockKeys);
      if (!again || again.ownerNonce !== held.ownerNonce || again.operationId !== held.operationId) {
        unlinkIfPresent(markerFile);
        return null;
      }
      return { control, lockNonce: held.ownerNonce, nonce, markers: [...chain, markerFile], mine: markerFile, takeover: true };
    }
    const existing = readOwner(markerFile, markerKeys);
    if (!existing) return null;
    if (existing.operationId !== request.operationId || existing.previousNonce !== dead) throw blocked('owner-unknown');
    if (ownerState(existing) !== 'ended') throw busy('running', request.operationId);
    chain.push(markerFile);
    dead = existing.ownerNonce;
  }
  throw blocked('owner-unknown');
}

/** 잠금이 아직 이 실행의 것인지 본다(얻은 잠금의 nonce 그대로). */
function checkOwn(own) {
  const record = readOwner(path.join(own.control, 'writer.lock'), lockKeys);
  if (!record || record.ownerNonce !== own.lockNonce) throw blocked('owner-unknown');
}

/** 자기 nonce(넘겨받은 경우 넘겨받은 잠금의 nonce)가 적힌 잠금을 지우고, 이어 이양 기록을 지운다. */
function release(own) {
  checkOwn(own);
  unlinkIfPresent(path.join(own.control, 'writer.lock'));
  for (const marker of own.markers) unlinkIfPresent(marker);
}

/** 잠금은 남기고 이 실행이 만든 이양 기록만 지운다. 남은 상태는 같은 요청의 재실행이 이어 간다. */
function leave(own) {
  if (own.mine) {
    try { fs.unlinkSync(own.mine); } catch { /* 다음 복구가 이 기록의 소유자 종료를 확인하고 이어 간다 */ }
  }
}

/** journal이다. 없으면 null, 읽을 수 없거나 형식이 다르면 journal-conflict다. */
function readJournal(control) {
  const bytes = readPlain(path.join(control, 'journal.json'), recordLimit, () => blocked('journal-conflict'));
  if (!bytes) return null;
  const value = parseStrict(bytes, journalKeys);
  if (!value || !isId(value.operationId) || !writeKinds.includes(value.kind) || !isId(value.workspaceId) ||
      !journalSteps.includes(value.step) || !Array.isArray(value.targets) || value.targets.length > maxEntries * 2 + 4) {
    throw blocked('journal-conflict');
  }
  for (const target of value.targets) {
    if (!plainObject(target) || !exactKeys(target, ['path', 'before', 'after']) || !relativeParts(target.path)) throw blocked('journal-conflict');
    const fine = target.before === 'folder' ? target.after === null
      : (target.before === null || isDigest(target.before)) && (target.after === null || isDigest(target.after)) && target.before !== target.after;
    if (!fine) throw blocked('journal-conflict');
  }
  const history = value.history;
  if (!(history === null || plainObject(history) && exactKeys(history, ['record', 'title']) && Number.isSafeInteger(history.record) &&
      history.record > 0 && typeof history.title === 'string')) throw blocked('journal-conflict');
  return value;
}

/**
 * 적용 원장이다. 관문이 적용한 최근 요청의 operationId·요청 지문·history 번호를 둔다. 없으면 null,
 * 읽을 수 없거나 형식이 다르면 판독 오류(unreadable-control)다.
 */
function readLedger(control) {
  const bytes = readPlain(path.join(control, 'applied.json'), recordLimit, () => broken('unreadable-control'));
  if (!bytes) return null;
  const value = parseStrict(bytes, ['version', 'operations']);
  if (!value || value.version !== 1 || !Array.isArray(value.operations) || value.operations.length > ledgerLimit) {
    throw broken('unreadable-control');
  }
  for (const entry of value.operations) {
    if (!plainObject(entry) || !exactKeys(entry, ['operationId', 'fingerprint', 'record']) || !isId(entry.operationId) ||
        !isDigest(entry.fingerprint) || !(entry.record === null || Number.isSafeInteger(entry.record) && entry.record > 0)) {
      throw broken('unreadable-control');
    }
  }
  return { value, digest: digest(bytes) };
}

/** 같은 요청인지 가리는 요청 지문이다(종류·공간·세대·세션·Task·대상 경로와 전후 지문·지울 폴더·history 본문). */
function fingerprintOf(request, body) {
  return digest(Buffer.from(JSON.stringify([
    request.kind, request.workspaceId, request.generation, request.session, request.replaces,
    request.task ? taskKeyOf(request.task) : null,
    request.files.map(item => [item.path, item.before, item.after]),
    request.folders,
    body ? digest(Buffer.from(body.text)) : null,
  ])));
}

function writeJournal(control, journal) {
  replaceFile(path.join(control, 'journal.json'), Buffer.from(JSON.stringify(journal, null, 2) + '\n'));
}

/** 실행 세션 기록이다. 없으면 null, 읽을 수 없거나 형식이 다르면 session-mismatch다. */
function readSession(control) {
  const bytes = readPlain(path.join(control, 'session.json'), recordLimit, () => blocked('session-mismatch'));
  if (!bytes) return null;
  const value = parseStrict(bytes, sessionKeys);
  if (!value || !isId(value.workspaceId) || !isId(value.sessionId) || !isTaskKey(value.task) || typeof value.startedAt !== 'string' ||
      !isId(value.startOperation)) throw blocked('session-mismatch');
  return { record: value, digest: digest(bytes) };
}

/** 요청 파일을 읽고 형식·종류별 대상(정적 규칙)을 확인한다. `.memory`를 읽지 않는다. */
function readRequest(file) {
  if (typeof file !== 'string' || file.includes('\0') || !path.isAbsolute(file)) throw broken('usage');
  const bytes = readPlain(file, recordLimit, () => invalid('request'));
  if (!bytes) throw invalid('request');
  const request = parseStrict(bytes, requestKeys);
  if (!request) throw invalid('request');
  const { kind } = request;
  if (!isId(request.operationId) || !isId(request.workspaceId) || !writeKinds.includes(kind)) throw invalid('request');
  if (!(request.generation === null || Number.isSafeInteger(request.generation) && request.generation >= 0 &&
      integerText(request, 'generation'))) throw invalid('request');
  const sessionKind = ['task', 'session-start', 'session-end'].includes(kind);
  if (sessionKind ? !isId(request.session) : request.session !== null) throw invalid('request');
  if (kind === 'session-start' ? !(request.replaces === null || isId(request.replaces) && request.replaces !== request.session)
    : request.replaces !== null) throw invalid('request');
  if (['task', 'result', 'session-start'].includes(kind) ? !isTaskKey(request.task) : request.task !== null) throw invalid('request');
  if (!Array.isArray(request.files) || request.files.length > maxEntries || !Array.isArray(request.folders) ||
      request.folders.length > maxEntries) throw invalid('request');
  if (!(request.history === null || nativeAbsolute(request.history))) throw invalid('request');
  if (['history', 'session-start', 'session-end'].includes(kind) && request.files.length) throw invalid('request');
  if (!['task', 'cleanup'].includes(kind) && request.folders.length) throw invalid('request');
  if ((kind.startsWith('session-') || kind === 'capture') && request.history !== null) throw invalid('request');
  if (kind === 'history' && request.history === null) throw invalid('request');
  if (!kind.startsWith('session-') && !request.files.length && !request.folders.length && request.history === null) throw invalid('request');

  const seen = [];
  const overlaps = value => seen.some(other => samePath(other, value) || insidePath(other, value) || insidePath(value, other));
  for (const item of request.files) {
    if (!plainObject(item) || !exactKeys(item, requestFileKeys)) throw invalid('request');
    const parts = relativeParts(item.path);
    if (!parts) throw invalid('target');
    if (item.before !== null && !isDigest(item.before) || item.after !== null && !isDigest(item.after) ||
        item.before === item.after) throw invalid('request');
    if (item.after === null ? item.source !== null : !nativeAbsolute(item.source)) throw invalid('request');
    if (overlaps(item.path)) throw invalid('request');
    seen.push(item.path);
    staticTarget(kind, parts, item);
  }
  const folders = [];
  for (const folder of request.folders) {
    const parts = relativeParts(folder);
    if (!parts) throw invalid('target');
    // 안쪽 폴더부터 적는다. 앞에 적은 폴더의 하위 폴더가 뒤에 오면 앞 폴더를 지울 때 비어 있지 않다.
    if (seen.some(other => samePath(other, folder)) || folders.some(other => samePath(other, folder) || insidePath(folder, other))) {
      throw invalid('request');
    }
    // 지울 폴더 안의 파일은 같은 요청에서 지우는 것만 둔다.
    if (request.files.some(item => insidePath(item.path, folder) && item.after !== null)) throw invalid('request');
    staticFolder(kind, parts);
    folders.push(folder);
  }
  return request;
}

/** 종류별 허용 대상(경로 형태)이다. Task 폴더·Plan ID는 잠금 뒤 확인한다. */
function staticTarget(kind, parts, item) {
  const top = parts[0];
  if (samePath(top, 'worktrees') || samePath(top, 'history')) throw invalid('target');
  const name = parts.at(-1);
  const current = parts.length === 1 && top === 'current.md';
  const plan = parts.length === 2 && top === 'plans' && name.endsWith('.md');
  const phases = parts.length >= 3 && top === 'phases';
  const deleting = item.after === null;
  switch (kind) {
    case 'task':
    case 'result':
      if (!(kind === 'task' && current || plan || phases)) throw invalid('target');
      if (deleting && (current || plan || name === 'phase.md' || name === 'task.md')) throw invalid('target');
      return;
    case 'plan':
      if (deleting || !(current || plan || phases && (name === 'phase.md' || name === 'task.md') ||
          parts.length === 1 && top === 'project.md' ||
          parts.length === 2 && top === 'decisions' && name.endsWith('.md'))) throw invalid('target');
      return;
    case 'wiki':
      if (deleting || top !== 'wiki' || parts.length < 2) throw invalid('target');
      return;
    case 'capture':
      // 단독 캡처 최종본은 새 파일로만 저장한다(덮어쓰기·지우기 없음).
      if (deleting || item.before !== null || top !== 'captures' || parts.length < 2) throw invalid('target');
      return;
    case 'cleanup':
      if (current ? deleting : !deleting || item.before === null) throw invalid('target');
      // 정리로 지울 수 없는 기록이다. Task 폴더 바로 아래의 기록 md는 잠금 뒤 Task 폴더를 찾아 확인한다.
      if (deleting && (['project.md', 'decisions', 'plans', 'wiki', 'captures'].includes(top) ||
          phases && (name === 'phase.md' || name === 'task.md'))) throw invalid('target');
      return;
    default:
      throw invalid('target');
  }
}

function staticFolder(kind, parts) {
  const top = parts[0];
  if (samePath(top, 'worktrees') || samePath(top, 'history')) throw invalid('target');
  if (kind === 'task' && !(top === 'phases' && parts.length >= 4)) throw invalid('target');
}

/**
 * `.memory` 안의 대상 경로다. 있는 구성 요소마다 링크·junction이 아니고 실제 경로와 글자 그대로 같아야 하며,
 * 중간 구성 요소는 폴더여야 한다. 아니면 bad()를 던진다.
 */
function targetPath(memory, relative, bad = () => invalid('target')) {
  const parts = relative.split('/');
  let current = memory;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    let stat;
    try { stat = lstat(current); }
    catch { throw bad(); }
    if (!stat) return path.join(memory, ...parts);
    if (stat.isSymbolicLink() || index < parts.length - 1 && !stat.isDirectory() || !isCanonical(current)) throw bad();
  }
  return current;
}

/** 대상 파일의 지금 지문이다. 없으면 null이다. 링크·일반 파일 아님·상한 초과·판독 실패는 bad()를 던진다. */
function contentDigest(file, bad) {
  const bytes = readPlain(file, contentLimit, bad);
  return bytes === null ? null : digest(bytes);
}

const pendingPath = (file, operationId) => path.join(path.dirname(file), `.${path.basename(file)}.${operationId}.pending`);

function decodeLines(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '').split(/\r?\n/); }
  catch { return null; }
}

/** task.md의 Metadata 절에서 Plan ID·Phase ID·Task ID를 읽는다. 각 필드가 정확히 한 줄이 아니면 null 값이다. */
function taskMetadata(bytes) {
  const lines = decodeLines(bytes);
  if (!lines) return null;
  const start = lines.findIndex(line => /^## Metadata[ \t]*$/.test(line));
  if (start < 0) return null;
  let end = lines.findIndex((line, index) => index > start && /^#{1,2}[ \t]/.test(line));
  if (end < 0) end = lines.length;
  const section = lines.slice(start + 1, end);
  const field = name => {
    const found = section.filter(line => line.startsWith(`- ${name}:`));
    return found.length === 1 ? found[0].slice(name.length + 3).trim() : null;
  };
  return { planId: field('Plan ID'), phaseId: field('Phase ID'), taskId: field('Task ID') };
}

/** Plan 파일의 `- Plan ID:` 줄 값이다. 정확히 한 줄이 아니면 null이다. */
function planIdOf(bytes) {
  const lines = decodeLines(bytes);
  const found = lines?.filter(line => line.startsWith('- Plan ID:')) ?? [];
  return found.length === 1 ? found[0].slice('- Plan ID:'.length).trim() : null;
}

/** 폴더의 task.md Metadata다. task.md가 없으면 undefined, 링크·일반 파일 아님·판독 실패면 null이다. */
function folderTask(memory, parts) {
  const file = path.join(memory, ...parts, 'task.md');
  let bytes;
  try { bytes = readPlain(file, contentLimit, () => blocked('task-mismatch')); }
  catch { return null; }
  return bytes === null ? undefined : taskMetadata(bytes);
}

/** 대상의 상위 폴더 중 task.md가 있는 가장 가까운 폴더다(`phases/<plan>` 아래). */
function nearestTask(memory, parts) {
  for (let length = parts.length - 1; length >= 2; length--) {
    const meta = folderTask(memory, parts.slice(0, length));
    if (meta !== undefined) return { parts: parts.slice(0, length), meta };
  }
  return null;
}

/** 폴더 바로 아래에 Task 키와 Metadata가 같은 Task 폴더가 정확히 하나 있는지 본다. */
function childTaskCount(memory, parts, key) {
  let entries;
  try { entries = fs.readdirSync(path.join(memory, ...parts), { withFileTypes: true }); }
  catch { return 0; }
  return entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() &&
    sameTask(folderTask(memory, [...parts, entry.name]), key)).length;
}

/**
 * `task`·`result` 대상이 요청의 Task 키에 속하는지 본다. Task 폴더는 경로를 조립하지 않고 상위 폴더 task.md의 Metadata로 찾는다.
 * 새 내용이 필요한 확인(task.md·Plan 파일)은 newBytes(index)로 읽는다.
 */
function checkTaskTargets(memory, request, newBytes) {
  const key = request.task;
  request.files.forEach((item, index) => {
    const parts = item.path.split('/');
    if (item.path === 'current.md') return;
    if (parts[0] === 'plans') {
      if (item.before !== null) {
        const bytes = readPlain(path.join(memory, ...parts), contentLimit, () => blocked('task-mismatch'));
        if (!bytes || planIdOf(bytes) !== key.planId) throw blocked('task-mismatch');
      }
      if (planIdOf(newBytes(index)) !== key.planId) throw blocked('task-mismatch');
      return;
    }
    const owner = nearestTask(memory, parts);
    if (owner) {
      if (!sameTask(owner.meta, key)) throw blocked('task-mismatch');
      if (parts.length === owner.parts.length + 1 && parts.at(-1) === 'task.md' && !sameTask(taskMetadata(newBytes(index)), key)) {
        throw blocked('task-mismatch');
      }
      return;
    }
    if (parts.at(-1) === 'phase.md' && childTaskCount(memory, parts.slice(0, -1), key) === 1) return;
    throw blocked('task-mismatch');
  });
  for (const folder of request.folders) {
    const parts = folder.split('/');
    if (folderTask(memory, parts) !== undefined) throw blocked('task-mismatch');
    const owner = nearestTask(memory, parts);
    if (!owner || !sameTask(owner.meta, key)) throw blocked('task-mismatch');
  }
}

/**
 * cleanup 대상이 Task 폴더 바로 아래의 기록 md면 지울 수 없다(target). 실행 세션이 있으면 그 Task 폴더 안(Task를 확인할 수 없는
 * 폴더 포함)은 정리하지 않는다(session-active).
 */
function checkCleanupTargets(memory, request, session) {
  const sessionTask = session ? session.record.task : null;
  const inSession = owner => sessionTask && owner && (owner.meta === null || sameTask(owner.meta, sessionTask));
  for (const item of request.files) {
    if (item.path === 'current.md') continue;
    const parts = item.path.split('/');
    const owner = nearestTask(memory, parts);
    if (owner && parts.length === owner.parts.length + 1 && parts.at(-1).toLowerCase().endsWith('.md')) throw invalid('target');
    if (inSession(owner)) throw blocked('session-active');
  }
  for (const folder of request.folders) {
    const parts = folder.split('/');
    const meta = folderTask(memory, parts);
    if (inSession(meta !== undefined ? { parts, meta } : nearestTask(memory, parts))) throw blocked('session-active');
  }
}

/** Task 기록 제목을 담을 수 있는 종류다. 그 밖의 종류로는 Task 기록을 남기지 않는다. */
const taskEventKinds = {
  registered: ['plan'],
  revision: ['plan', 'task'],
  blocked: ['task', 'result'],
  unblocked: ['task', 'result'],
  done: ['task', 'result'],
};

/**
 * history 제목이 Task 기록이면 종류가 그 기록을 담을 수 있어야 한다(아니면 history-body).
 * task·result는 그 Plan ID·Task ID가 요청의 Task 키와도 같아야 한다.
 */
function checkHistoryTitle(request, title) {
  if (!title) return;
  const match = title.match(/^task-(registered|revision|blocked|unblocked|done)-(.+)-(P\d{2}-T\d{2})$/);
  if (!match) return;
  if (!taskEventKinds[match[1]].includes(request.kind)) throw invalid('history-body');
  if (['task', 'result'].includes(request.kind) && (match[2] !== request.task.planId || match[3] !== request.task.taskId)) {
    throw blocked('task-mismatch');
  }
}

/** 요청과 journal이 같은 요청인지 본다(종류·공간·요청 대상의 경로와 지문, history 유무). */
function sameRequest(journal, request) {
  const expected = [
    ...request.files.map(item => ({ path: item.path, before: item.before, after: item.after })),
    ...request.folders.map(folder => ({ path: folder, before: 'folder', after: null })),
  ];
  const same = journal.kind === request.kind && journal.workspaceId === request.workspaceId &&
    (journal.history !== null) === (request.history !== null) && journal.targets.length >= expected.length &&
    expected.every((item, index) => ['path', 'before', 'after'].every(name => journal.targets[index][name] === item[name]));
  if (!same) throw blocked('request-mismatch');
}

/** 폴더를 만든다(없는 구성 요소만). 링크·폴더 아닌 구성 요소는 bad()다. */
function ensureFolder(memory, parts, bad) {
  let current = memory;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = lstat(current);
    if (!stat) {
      try { fs.mkdirSync(current); }
      catch (error) { if (error.code !== 'EEXIST') throw broken('write-failed'); }
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory() || !isCanonical(current)) throw bad();
  }
}

/** journal 대상의 이 요청 pending을 지운다. */
function dropPendings(memory, operationId, targets) {
  for (const target of targets) {
    if (target.before === 'folder' || target.after === null) continue;
    const file = targetPath(memory, target.path, () => blocked('external-change'));
    const pending = pendingPath(file, operationId);
    const stat = lstat(pending);
    if (!stat) continue;
    if (stat.isSymbolicLink() || !stat.isFile()) throw blocked('external-change');
    unlinkIfPresent(pending);
  }
}

/**
 * journal 대상 하나를 적용한다. 지문이 after면 건너뛰고, before면 pending으로 교체(지우기는 지움)한다. 지울 폴더는 없으면 건너뛰고
 * 비어 있으면 지운다. 둘 다 아니면 external-change, 교체할 pending이 없거나 지문이 다르면 recovery-data-missing이다.
 */
function applyTarget(memory, operationId, target) {
  const file = targetPath(memory, target.path, () => blocked('external-change'));
  if (target.before === 'folder') {
    const stat = lstat(file);
    if (!stat) return;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw blocked('external-change');
    let entries;
    try { entries = fs.readdirSync(file); }
    catch { throw broken('write-failed'); }
    if (entries.length) throw blocked('external-change');
    try { fs.rmdirSync(file); }
    catch { throw broken('write-failed'); }
    return;
  }
  const now = contentDigest(file, () => blocked('external-change'));
  if (now === target.after) return;
  if (now !== target.before) throw blocked('external-change');
  if (target.after === null) {
    unlinkIfPresent(file);
    return;
  }
  const pending = pendingPath(file, operationId);
  if (contentDigest(pending, () => blocked('recovery-data-missing')) !== target.after) throw blocked('recovery-data-missing');
  try { fs.renameSync(pending, file); }
  catch { throw broken('write-failed'); }
}

/** 루트 registry의 지금 내용이다. */
function readRegistry(control) {
  const bytes = readPlain(path.join(control, 'registry.json'), recordLimit, () => broken('unreadable-control'));
  const value = bytes && parseStrict(bytes, registryKeys);
  if (!value || !Number.isSafeInteger(value.generation) || value.generation < 0 || !integerText(value, 'generation')) {
    throw broken('unreadable-control');
  }
  return { value, bytes };
}

/** journal을 적용하고 done으로 바꾼 뒤 잠금을 푼다. */
function applyJournal(ctx, journal) {
  const { memory, control, own, step } = ctx;
  ctx.phase = 'prepared';
  checkOwn(own);
  journal.targets.forEach((target, index) => {
    applyTarget(memory, journal.operationId, target);
    step('applied', { index, path: target.path });
  });
  writeJournal(control, { ...journal, step: 'done' });
  ctx.phase = 'done';
  step('journal-done');
  return finishApplied(ctx, journal);
}

function finishApplied(ctx, journal) {
  const generation = ctx.root ? readRegistry(ctx.control).value.generation : null;
  ctx.step('releasing');
  release(ctx.own);
  ctx.phase = 'released';
  ctx.step('released');
  return { status: 'applied', reason: null, operation: null, record: journal.history ? journal.history.record : null, generation, files: null };
}

/** 잠금을 잡은 뒤의 처리 순서(3~7)다. */
function runLocked(ctx) {
  const { project, memory, control, request, body, own, step } = ctx;
  const identity = inspect(['inspect', project]);
  if (identity.exit !== 0) throw identity.exit === 1 ? blocked(identity.result.reason) : broken(identity.result.reason);
  if (identity.result.mode === 'single') throw blocked('not-managed');
  if (identity.result.workspaceId !== request.workspaceId) throw blocked('workspace-mismatch');
  ctx.root = identity.result.mode === 'root';
  if (ctx.root !== (request.generation !== null)) throw invalid('request');

  // 적용 원장에서 이 요청을 찾는다(필요할 때 한 번만 읽는다).
  const lookup = () => {
    const ledger = readLedger(control);
    const fingerprint = fingerprintOf(request, body);
    return { ledger, fingerprint, entry: ledger?.value.operations.find(item => item.operationId === request.operationId) ?? null };
  };

  const journal = readJournal(control);
  if (journal && journal.operationId === request.operationId) {
    // 대상이 바뀌었을 수 있는 상태(prepared)는 어떤 결과로 멈춰도 잠금·journal·pending을 그대로 둔다.
    if (journal.step === 'prepared') ctx.phase = 'prepared';
    sameRequest(journal, request);
    if (journal.step === 'done') {
      // 끝난 요청은 원장의 요청 지문까지 대조한다. 본문·세대·세션만 바뀐 재실행도 시점과 관계없이 request-mismatch다.
      const { entry, fingerprint } = lookup();
      if (entry && entry.fingerprint !== fingerprint) throw blocked('request-mismatch');
      ctx.phase = 'done';
      return finishApplied(ctx, journal);
    }
    if (journal.step === 'prepared') return applyJournal(ctx, journal);
    // preparing: 아직 아무 대상도 바뀌지 않았다. 이 요청의 pending을 지우고 처음부터 한다.
    ctx.phase = 'preparing';
    ctx.targets = journal.targets;
    dropPendings(memory, request.operationId, journal.targets);
  } else if (journal && journal.step !== 'done') {
    throw blocked('journal-conflict');
  }

  // 이미 적용한 요청이면(적용 원장) 아무것도 쓰지 않는다. 다른 요청이 journal을 바꾼 뒤의 재실행도 여기서 가린다.
  const { ledger, fingerprint, entry: done } = lookup();
  if (done) {
    if (done.fingerprint !== fingerprint) throw blocked('request-mismatch');
    ctx.phase = 'done';
    return finishApplied(ctx, { history: done.record === null ? null : { record: done.record } });
  }

  // 3. 잠금 뒤 확인: generation, 세션, Task 폴더·Plan 파일, before 지문, source 지문.
  let registry = null;
  if (ctx.root) {
    registry = readRegistry(control);
    if (registry.value.generation !== request.generation) throw stale('generation', { generation: registry.value.generation });
  }
  const session = readSession(control);
  if (session && session.record.workspaceId !== request.workspaceId) throw blocked('session-mismatch');
  const writesCurrent = request.files.some(item => item.path === 'current.md');
  switch (request.kind) {
    case 'task':
      if (!session || session.record.sessionId !== request.session || !sameTask(session.record.task, request.task)) {
        throw blocked('session-mismatch');
      }
      break;
    case 'result':
      if (session && sameTask(session.record.task, request.task)) throw blocked('session-active');
      break;
    case 'plan':
    case 'cleanup':
      if (session && writesCurrent) throw blocked('session-active');
      break;
    case 'session-start':
      if (session && session.record.sessionId !== request.replaces) throw blocked('session-active');
      break;
    case 'session-end':
      if (!session || session.record.sessionId !== request.session) throw blocked('session-mismatch');
      break;
  }

  const paths = request.files.map(item => targetPath(memory, item.path));
  const folderPaths = request.folders.map(folder => targetPath(memory, folder));
  const changed = [];
  request.files.forEach((item, index) => {
    const now = contentDigest(paths[index], () => invalid('target'));
    if (now !== item.before) changed.push(index);
  });
  if (changed.length) throw stale('changed', { files: changed });
  // 지울 폴더는 없거나, 링크가 아닌 폴더이면서 안의 항목이 이 요청에서 지우는 파일과 앞에 적은 안쪽 폴더뿐이어야 한다.
  const removing = request.files.filter(item => item.after === null).map(item => item.path);
  request.folders.forEach((folder, index) => {
    const stat = lstat(folderPaths[index]);
    if (!stat) return;
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw stale('folder');
    let entries;
    try { entries = fs.readdirSync(folderPaths[index]); }
    catch { throw broken('internal'); }
    const covered = [...removing, ...request.folders.slice(0, index)];
    // 요청 경로와 있는 안쪽 폴더는 targetPath가 실제 이름과 같음을 확인했다. 그래서 항목 이름을 글자 그대로 대조한다.
    // 대소문자를 구분하는 파일시스템에서 대소문자만 다른 항목도 요청 밖이다.
    if (entries.some(name => !covered.includes(`${folder}/${name}`))) throw stale('folder');
  });
  for (const [index, item] of request.files.entries()) {
    if (item.before === null) continue;
    const stat = lstat(paths[index], { bigint: true });
    if (!(Number(stat.mode) & 0o200)) throw invalid('target');
  }
  const sourceBytes = new Map();
  const newBytes = index => {
    if (!sourceBytes.has(index)) {
      const bytes = readPlain(request.files[index].source, contentLimit, () => invalid('source'));
      if (!bytes || digest(bytes) !== request.files[index].after) throw invalid('source');
      sourceBytes.set(index, bytes);
    }
    return sourceBytes.get(index);
  };
  request.files.forEach((item, index) => {
    if (item.after !== null) newBytes(index);
  });
  if (['task', 'result'].includes(request.kind)) checkTaskTargets(memory, request, newBytes);
  if (request.kind === 'cleanup') checkCleanupTargets(memory, request, session);
  checkHistoryTitle(request, body?.title);
  sourceBytes.clear();

  // 4. 관문이 만들 내용: history, 세션 기록, registry, 적용 원장.
  const extra = [];
  let history = null;
  if (body) {
    let plan;
    try { plan = planAppend(memory, body.text, ctx.now); }
    catch (error) {
      if (error?.issues) throw invalid('history-body');
      throw broken(typeof error?.code === 'string' ? error.code : 'internal');
    }
    history = { record: plan.record, title: plan.title };
    extra.push({ path: plan.file, before: plan.old ? digest(plan.old) : null, after: digest(plan.bytes), bytes: plan.bytes, mode: plan.mode ?? undefined });
  }
  if (request.kind === 'session-start') {
    const record = { version: 1, workspaceId: request.workspaceId, sessionId: request.session, task: taskKeyOf(request.task),
      startedAt: stampOf(ctx.now), startOperation: request.operationId };
    const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n');
    extra.push({ path: 'worktrees/session.json', before: session ? session.digest : null, after: digest(bytes), bytes });
  }
  if (request.kind === 'session-end') extra.push({ path: 'worktrees/session.json', before: session.digest, after: null });
  if (registry) {
    const bytes = Buffer.from(JSON.stringify({ ...registry.value, generation: registry.value.generation + 1 }, null, 2) + '\n');
    extra.push({ path: 'worktrees/registry.json', before: digest(registry.bytes), after: digest(bytes), bytes });
  }
  {
    const operations = [...(ledger?.value.operations ?? []),
      { operationId: request.operationId, fingerprint, record: history ? history.record : null }].slice(-ledgerLimit);
    const bytes = Buffer.from(JSON.stringify({ version: 1, operations }) + '\n');
    extra.push({ path: 'worktrees/applied.json', before: ledger ? ledger.digest : null, after: digest(bytes), bytes });
  }

  // 5. journal(preparing)
  const targets = [
    ...request.files.map(item => ({ path: item.path, before: item.before, after: item.after })),
    ...request.folders.map(folder => ({ path: folder, before: 'folder', after: null })),
    ...extra.map(item => ({ path: item.path, before: item.before, after: item.after })),
  ];
  const next = { version: 1, operationId: request.operationId, kind: request.kind, workspaceId: request.workspaceId, step: 'preparing',
    targets, history };
  ctx.phase = 'preparing';
  ctx.targets = targets;
  writeJournal(control, next);
  step('journal-preparing');

  // 6. pending
  request.files.forEach((item, index) => {
    if (item.after === null) return;
    const bytes = readPlain(item.source, contentLimit, () => invalid('source'));
    if (!bytes || digest(bytes) !== item.after) throw invalid('source');
    writePending(memory, request.operationId, item.path, bytes, paths[index]);
    step('pending', { index, path: item.path });
  });
  for (const item of extra) {
    if (item.after === null) continue;
    writePending(memory, request.operationId, item.path, item.bytes, null, item.mode);
    step('pending', { path: item.path });
  }
  checkOwn(own);
  writeJournal(control, { ...next, step: 'prepared' });
  step('journal-prepared');

  // 7. 교체
  return applyJournal(ctx, { ...next, step: 'prepared' });
}

/** 대상 옆에 `.<이름>.<operationId>.pending`을 배타 생성해 새 내용을 쓰고, 다시 읽어 지문을 확인한다. */
function writePending(memory, operationId, relative, bytes, file, mode) {
  const parts = relative.split('/');
  ensureFolder(memory, parts.slice(0, -1), () => invalid('target'));
  const target = file ?? targetPath(memory, relative);
  let keep = mode;
  if (keep === undefined) {
    const stat = lstat(target);
    keep = stat ? stat.mode & 0o777 : undefined;
  }
  const pending = pendingPath(target, operationId);
  writeNew(pending, bytes, keep);
  if (contentDigest(pending, () => broken('write-failed')) !== digest(bytes)) throw broken('write-failed');
}

/** 중단 없이 멈출 때 이 실행이 남긴 것을 정리한다. 대상이 바뀌기 전(preparing까지)만 지우고 잠금을 푼다. */
function abandon(ctx) {
  const { own } = ctx;
  if (!own) return true;
  if (ctx.phase === 'prepared') {
    leave(own);
    return true;
  }
  if (ctx.phase === 'done' || ctx.phase === 'released') return ctx.phase === 'released';
  // 넘겨받은 잠금은 journal을 읽기 전에 멈췄더라도 그 요청의 prepared journal이 있으면(또는 확인할 수 없으면) 남긴다.
  // 그 요청의 preparing journal이면 아직 대상이 바뀌지 않았으므로 preparing 정리와 같이 pending과 journal을 지운다.
  if (ctx.phase === 'checking' && own.takeover) {
    let journal;
    try { journal = readJournal(ctx.control); }
    catch { journal = { operationId: ctx.request.operationId, step: 'prepared' }; }
    if (journal && journal.operationId === ctx.request.operationId) {
      if (journal.step === 'prepared') {
        leave(own);
        return true;
      }
      if (journal.step === 'preparing') {
        ctx.phase = 'preparing';
        ctx.targets = journal.targets;
      }
    }
  }
  try {
    if (ctx.phase === 'preparing') {
      dropPendings(ctx.memory, ctx.request.operationId, ctx.targets ?? []);
      const journal = readJournal(ctx.control);
      if (journal && journal.operationId === ctx.request.operationId && journal.step === 'preparing') {
        unlinkIfPresent(path.join(ctx.control, 'journal.json'));
      }
    }
    ctx.step('releasing');
    release(own);
    return true;
  } catch {
    leave(own);
    return false;
  }
}

/**
 * 관리 공간의 `.memory`에 요청 하나를 적용한다(worktrees.md의 Writes).
 * @param {string[]} args ['write', 프로젝트 절대 경로, 요청 파일 절대 경로]
 * @param {{onStep?:(name:string, detail?:object)=>void}} [hooks] 테스트가 단계 경계를 관측하거나 중단하려고 넘기는 콜백이다.
 * @returns {{exit:0|1|2,result:{status:string,reason:string|null,operation:string|null,record:number|null,generation:number|null,files:number[]|null}}}
 */
export function write(args, hooks = {}) {
  const step = (name, detail) => hooks.onStep?.(name, detail);
  const ctx = { step, phase: 'checking', own: null, root: false, now: new Date() };
  try {
    if (args.length !== 3 || args[0] !== 'write' || typeof args[1] !== 'string' || args[1].includes('\0') || !path.isAbsolute(args[1])) {
      throw broken('usage');
    }
    ctx.project = projectPath(args[1]);
    ctx.control = controlFolder(ctx.project);
    if (!ctx.control) throw blocked('not-managed');
    ctx.memory = path.dirname(ctx.control);
    ctx.request = readRequest(args[2]);
    if (ctx.request.history !== null) {
      let text, parsed;
      try {
        text = readHistoryBody(ctx.request.history);
        parsed = parseHistoryBody(text, ctx.now);
      } catch (error) {
        throw invalid(error?.issues ? 'history-body' : 'request');
      }
      ctx.body = { text, title: parsed.title };
    }
    ctx.own = acquire(ctx.memory, ctx.control, ctx.request, randomHex());
    step('locked', { takeover: ctx.own.takeover });
    const result = runLocked(ctx);
    return { exit: 0, result };
  } catch (caught) {
    let outcome = caught instanceof Outcome ? caught : caught instanceof Stop ? fromStop(caught) : broken('internal');
    if (ctx.phase === 'done') {
      // 적용은 끝났고 잠금 해제만 못 했다. 같은 요청을 다시 실행하면 applied로 끝난다.
      leave(ctx.own);
      if (outcome.status !== 'blocked') outcome = broken('write-failed');
    } else if (!abandon(ctx)) {
      outcome = broken('write-failed');
    }
    const { operation = null, generation = null, files = null } = outcome.extra;
    return { exit: exitOf(outcome.status), result: { status: outcome.status, reason: outcome.reason, operation, record: null, generation, files } };
  }
}

/** 판별과 같은 입력 경로 확인이다. */
function projectPath(raw) {
  const project = inputPath(raw);
  rejectLinks(project);
  const stat = lstat(project);
  if (!stat || !stat.isDirectory()) throw broken('not-directory');
  if (!isCanonical(project)) throw blocked('path-alias');
  return project;
}

/**
 * 공간의 쓰기 상태를 읽는다. 잠금을 만들거나 복구하지 않는다. 세션 ID는 옮기지 않는다.
 * @param {string[]} args ['status', 프로젝트 절대 경로]
 */
export function status(args) {
  const empty = { mode: 'blocked', workspaceId: null, generation: null, lock: null, journal: null, session: null, reason: null };
  try {
    if (args.length !== 2 || args[0] !== 'status' || typeof args[1] !== 'string' || args[1].includes('\0') || !path.isAbsolute(args[1])) {
      throw broken('usage');
    }
    const project = projectPath(args[1]);
    const control = controlFolder(project);
    if (!control) return { exit: 0, result: { ...empty, mode: 'single' } };
    const identity = inspect(['inspect', project]);
    if (identity.exit !== 0) return { exit: identity.exit, result: { ...empty, reason: identity.result.reason } };
    const result = { ...empty, mode: identity.result.mode, workspaceId: identity.result.workspaceId };
    if (identity.result.mode === 'root') {
      try { result.generation = readRegistry(control).value.generation; }
      catch { result.generation = null; }
    }
    try {
      const lock = readOwner(path.join(control, 'writer.lock'), lockKeys);
      result.lock = lock && { operationId: lock.operationId, owner: ownerState(lock) };
    } catch { result.lock = { operationId: null, owner: 'unknown' }; }
    try {
      const journal = readJournal(control);
      result.journal = journal && { operationId: journal.operationId, step: journal.step };
    } catch { result.journal = { operationId: null, step: null }; }
    try {
      const session = readSession(control);
      result.session = session && { task: taskKeyOf(session.record.task), startedAt: session.record.startedAt };
    } catch { result.session = { task: null, startedAt: null }; }
    return { exit: 0, result };
  } catch (caught) {
    const outcome = caught instanceof Outcome ? caught : caught instanceof Stop ? fromStop(caught) : broken('internal');
    return { exit: exitOf(outcome.status), result: { ...empty, reason: outcome.reason } };
  }
}

// 가져오기만 하면 실행하지 않는다. 링크·junction으로 설치된 경로에서 직접 실행해도 실제 경로로 대조한다.
const invoked = (() => {
  try {
    const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    return Boolean(process.argv[1]) &&
      same(fs.realpathSync(path.resolve(process.argv[1])), fs.realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
})();
if (invoked) {
  const args = process.argv.slice(2);
  const { exit, result } = args[0] === 'write' ? write(args) : args[0] === 'status' ? status(args) : inspect(args);
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = exit;
}
