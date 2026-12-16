import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// 승인된 병렬 작업 공간의 신원을 읽기 전용으로 판별한다(worktrees.md의 Identity).
// 사용법: node worktrees.mjs inspect <프로젝트 절대 경로>
// 출력: JSON 하나 {"mode","rootId","workspaceId","reason"}. 경로와 기록 원문은 옮기지 않는다.
//   exit 0: single·root·worker·integration, exit 1: 정책상 보류(blocked), exit 2: 판독·사용 오류(blocked)
// 파일·Git·history를 바꾸지 않는다(분할 인덱스에서 Git이 하는 공유 인덱스 수정 시각 갱신만 예외). Git은 PATH의 절대 경로에서
// 찾아 셸 없이 읽기 명령만 실행한다.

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
  const { exit, result } = inspect(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = exit;
}
