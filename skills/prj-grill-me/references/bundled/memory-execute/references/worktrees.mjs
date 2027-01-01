import fs from 'node:fs';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// 같은 폴더에 함께 배포된다(scripts/build-skills.mjs의 checkerImports).
import { planAppend, planAppendAll, readHistoryBody, parseHistoryBody } from './append-history.mjs';
import { treeAttributes } from './working-files.mjs';
import { decisionReferences } from './check-task-record.mjs';

// 승인된 병렬 작업 공간의 신원을 읽기 전용으로 판별한다(worktrees.md의 Identity).
// 사용법: node worktrees.mjs inspect <프로젝트 절대 경로>
// 출력: JSON 하나 {"mode","rootId","workspaceId","reason"}. 경로와 기록 원문은 옮기지 않는다.
//   exit 0: single·root·worker·integration, exit 1: 정책상 보류(blocked), exit 2: 판독·사용 오류(blocked)
// 판별 전 실행 담당이 worktrees.md의 ‘Git 조회 전제’를 확인한다. 이 조건에서 판별은 파일·Git·history를 바꾸지 않는다.
// 분할 인덱스를 읽을 때 Git이 공유 인덱스 파일의 수정 시각을 갱신하는 것만 예외다. 판별은 PATH의 절대 경로에서
// Git을 찾아 셸 없이 읽기 명령만 실행한다. 관리 공간의 쓰기(write)와 상태 읽기(status)는 아래 쓰기 관문 절에, 병렬 배정 제안(propose)과
// 영향 확인(impact)은 그 뒤 Proposal 절에, 승인한 배정의 예약(assign)은 Assignment 절에, 예약한 공간의 준비(provision)는 Provision 절에, 재개 판정(readiness)은
// Readiness 절에, 완료 결과의 기록(result)과 상태 확인(result-status)은 Result 절에, 루트의 결과 수집(collect)은 Collection 절에, 수집한 결과의
// 통합(integrate)은 Integration 절에, 통합한 결과를 승인받아 기준 브랜치에 반영하는 것(promote)은 Promotion 절에, 완료율과 통합률의 조회(progress)는 Progress 절에,
// 정리 후보 조회(preview)는 Retention 절에, 승인한 공간의 제거(remove)는 Cleanup 절에, 끝난 루트의 참여 종료(release)는 마지막 Root Release 절에 있다.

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
/**
 * 운영체제 호출이 실패한 오류(권한 부족·장치 오류 등)인지다. 출처 판별과 세션 기록 읽기가 쓰는 파일 함수에서 확인한 기준이다:
 * Node는 그런 오류에 syscall을 붙이고, 인자 오류처럼 스스로 만든 오류에는 code만 붙인다. 그래서 code로는 가르지 않는다.
 */
const systemError = error => typeof error?.syscall === 'string';
/** 사유로 바꾼 오류에 원래 오류를 남긴다. 도우미 안에서 원인을 가를 때만 쓰고 출력에는 옮기지 않는다. */
const becauseOf = (cause, error) => Object.assign(error, { cause });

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
/** 정한 키가 모두 있고 다른 키가 없는지 본다. optional은 없어도 되는 키다. */
const exactKeys = (value, keys, optional = []) => keys.every(key => Object.hasOwn(value, key)) &&
  Object.keys(value).length === keys.length + optional.filter(key => Object.hasOwn(value, key)).length;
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
 * 읽기 명령용 진입점이다. runGit을 통해 선택적 잠금·대체 객체·fsmonitor를 끄고 환경 변수로 trace2 출력을 끈다.
 * 쓰기가 없어야 하는 조회는 실행 담당이 worktrees.md의 ‘Git 조회 전제’를 먼저 확인한다. 도우미가 자동으로 확인하지 않는다.
 * 부분 클론이거나 저장소 유형이 불분명하면 실제 Git이 GIT_NO_LAZY_FETCH=1을 지원하거나 필요한 객체가 모두 로컬에
 * 있어야 한다. 지연 받기를 배제할 수 없으면 조회와 그 결과에 의존하는 작업을 보류한다.
 * 분할 인덱스를 읽을 때 Git이 sharedindex.*의 수정 시각을 갱신할 수 있다. 이 예외는 지연 받기와 별개다.
 */
function git(cwd, args, input) {
  return runGit(cwd, args, input);
}

/**
 * 이 프로세스에 콘솔이 있는지다. Windows에서만 부른다. 콘솔의 화면 버퍼는 콘솔이 있을 때만 열린다. 읽기로 열어 보고 바로 닫으므로 콘솔의 설정은 그대로다.
 * 열리지 않으면 이유와 관계없이 없는 것으로 본다. 프로세스마다 한 번만 확인한다.
 */
let consoleFound;
function hasConsole() {
  if (consoleFound === undefined) {
    try {
      fs.closeSync(fs.openSync('\\\\.\\CONOUT$', 'r'));
      consoleFound = true;
    } catch { consoleFound = false; }
  }
  return consoleFound;
}

/**
 * 도우미의 콘솔을 함께 써도 되는 Git 명령이다. 다른 프로그램을 띄우지 않는 조회만 적는다. 쓰는 명령(훅·필터)과 status(필터), merge-tree(병합 드라이버)는
 * 사용자가 정한 프로그램을 띄울 수 있어 넣지 않는다. 새로 부르는 명령도 여기 적기 전에는 콘솔을 따로 쓴다.
 */
const consoleQueries = new Set(['--exec-path', 'rev-parse', 'ls-files', 'ls-tree', 'check-ignore', 'merge-base', 'rev-list', 'for-each-ref', 'symbolic-ref', 'diff-tree',
  'show -s', 'reflog show', 'worktree list']);
const isConsoleQuery = args => consoleQueries.has(args[0]) || consoleQueries.has(args.slice(0, 2).join(' ')) ||
  args[0] === 'config' && args.includes('--get-all');

/** Git 실행의 기본 시간 제한이다. 준비·통합·반영의 쓰기 명령은 checkout·훅·필터가 길어질 수 있어 제한 없이(null) 끝날 때까지 기다린다. */
const gitTimeout = 30000;

/**
 * 셸 없이 Git을 실행하고 spawnSync 결과를 그대로 돌려준다. 시작 실패·시간 제한 초과·출력 한도 초과는 result.error에 있다.
 * Git을 찾지 못하면 git-error다. 시간 제한은 호출부가 정한다(읽기 30초, 통합·반영의 자동 병합은 mergeLimit까지, 준비·통합·반영의 쓰기 명령은 없음).
 * 조회와 쓰기 모두 GIT_NO_LAZY_FETCH=1을 전달한다. 지원하는 Git에서만 부분 클론의 지연 받기를 막는다.
 * 지원하지 않는 Git은 누락 객체를 원격에서 받아 로컬에 저장할 수 있다. 이 변수는 준비 중 훅·필터의 원격 접근을 막지 않는다.
 * 외부 Git 변수를 지운 뒤 루트 신규 전환과 기준 브랜치 갱신에만 도우미가 만든 reflog 문구를 전달한다.
 * file은 실행할 Git이다. Windows에서 시간 제한이 있는 실행은 제한에 걸렸을 때 Git이 남지 않게 본체(coreGit)를 부르고, 그 밖에는 PATH의 git을 부른다.
 * setting은 이 실행에만 쓸 설정 [이름, 값]이다. -c는 이름을 첫 `=`에서 끊으므로 `=`가 든 브랜치 이름의 설정은 이것으로 준다.
 * Windows는 창을 숨겨 시작하는 프로그램마다 새 콘솔을 만든다. 도우미에 콘솔이 있으면 consoleQueries의 조회는 그 콘솔을 함께 써서 그 시간을 줄인다.
 */
function spawnGit(cwd, args, input, timeout, reflogAction, file = process.platform === 'win32' && timeout ? coreGit() : findGit(), setting = null) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const name = key.toUpperCase();
    if (/^GIT_/.test(name) && !keptGitEnv.has(name)) delete env[key];
    else if (name === 'GIT_CONFIG_GLOBAL' || name === 'GIT_CONFIG_SYSTEM') env[key] = fixedConfigFile(env[key]);
    // 본체는 MSYSTEM이 없어야 Git과 함께 설치된 도구(병합 드라이버가 쓰는 sh 등)의 폴더를 PATH에 더한다. `cmd\git.exe`는 늘 더한다.
    else if (name === 'MSYSTEM' && file === corePath) delete env[key];
  }
  Object.assign(env, { GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0' });
  if (reflogAction !== undefined) env.GIT_REFLOG_ACTION = reflogAction;
  if (setting) Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: setting[0], GIT_CONFIG_VALUE_0: setting[1] });
  // 콘솔이 없을 때 숨기지 않으면 조회마다 창이 뜬다.
  const windowsHide = process.platform !== 'win32' || !isConsoleQuery(args) || !hasConsole();
  return spawnSync(file, ['--no-optional-locks', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-C', cwd, ...args],
    { cwd, env, input, windowsHide, timeout: timeout ?? undefined, maxBuffer: 16 * 1024 * 1024 });
}

/**
 * Git 본체의 실행 파일이다(`git --exec-path`의 git). Windows의 `cmd\git.exe`는 본체를 따로 띄우므로, 시간 제한으로 그 파일만 끝내면 본체가
 * 남아 계속 돈다. 본체를 찾지 못하면 findGit의 파일이다. 찾는 실행은 저장소와 관계없으므로 findGit의 파일을 그 폴더에서 부른다.
 * Windows에서 드라이브가 없는 답(MSYS2·Cygwin의 `/usr/…`)은 지금 드라이브의 다른 파일로 풀리므로 쓰지 않는다.
 */
let corePath;
function coreGit() {
  if (corePath) return corePath;
  const found = findGit();
  const result = spawnGit(path.dirname(found), ['--exec-path'], undefined, gitTimeout, undefined, found);
  const folder = result.error || result.status !== 0 ? '' : result.stdout.toString('utf8').replace(/\r?\n$/, '');
  const file = path.join(folder, process.platform === 'win32' ? 'git.exe' : 'git');
  return (corePath = nativeAbsolute(file) && fs.existsSync(file) ? file : found);
}

/**
 * 셸 없이 Git을 실행한다. 읽기 명령은 git()으로 부른다. 실행 오류를 나눠 보는 상태 판독(interruptedClean)과, UTF-8이 아닐 수 있는 경로나 커밋
 * 메시지(namedCommits)를 읽는 판독과, 끝난 방법을 나눠 보는 기준 브랜치 갱신(moveBase)만 spawnGit을 직접 부른다. 쓰는 명령은 배정의 최초 등록이 저장소
 * ID 설정을 쓸 때(configRepositoryId), 준비가 워크트리·작업 브랜치를 만들고 루트를 전환할 때(gitWrite), 통합과 반영이 통합 공간을 만들고
 * 옮기거나(gitWrite) 후보 커밋을 만들 때(merge-tree·commit-tree), 통합이 통합 브랜치를 옮길 때(update-ref), 반영이 기준 브랜치를 옮길 때
 * (update-ref 또는 merge --ff-only)뿐이다.
 */
function runGit(cwd, args, input, timeout = gitTimeout, reflogAction) {
  const result = spawnGit(cwd, args, input, timeout, reflogAction);
  if (result.error) throw fail('git-error');
  // 경로·브랜치를 글자 그대로 비교하므로 출력은 UTF-8로 엄격하게 읽고 BOM도 지우지 않는다.
  let stdout;
  try { stdout = strictText.decode(result.stdout); }
  catch { throw fail('git-error'); }
  // 준비 중 상태·무시 규칙 판독은 정상 종료라도 진단이 있으면 신뢰하지 않는다. 원문은 전달하지 않는다.
  return { status: result.status, stdout, hasDiagnostics: result.stderr?.length !== 0 };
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
 * 링크를 따르지 않고 연 핸들이 lstat한 그 일반 파일인지 대조하며 읽는다. 판독은 파일이 커졌는지 확인할 1바이트를 더해
 * 연 시점의 크기 + 1 바이트까지만 한다. 여는 동안·읽는 동안의 교체, 크기·수정 시각·변경 시각의 변화와 상한 초과는 모두 error 사유의 판독 오류다.
 * 변경 시각은 같은 크기로 덮어쓴 뒤 수정 시각을 되돌린 판독 중 변경을 잡는다. Windows에서는 변경 시각도 파일 API로 되돌릴 수 있어
 * 세 값을 모두 되돌린 덮어쓰기는 검출하지 못한다.
 */
function readHandle(file, before, limit, error) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)); }
  catch (caught) { throw becauseOf(caught, fail(error)); }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameFile(opened, before) || opened.size > limit) throw fail(error);
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size === buffer.length) throw fail(error);
    const read = fs.fstatSync(fd, { bigint: true });
    if (!sameFile(read, opened) || read.size !== BigInt(size)) throw fail(error);
    return Buffer.from(buffer.subarray(0, size));
  } catch (caught) {
    if (caught instanceof Stop) throw caught;
    throw becauseOf(caught, fail(error));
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
 * numbers 배열을 넘기면 깊이와 관계없이 모든 숫자 값의 원문을 차례로 더한다(중첩된 정수 값의 표기 확인용).
 * 실행 환경의 JSON.parse 확장 기능에 기대지 않고, 깊은 중첩에도 재귀 없이 훑는다.
 */
function scanJson(text, numbers) {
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
      const token = text.slice(start, i);
      if (frames.length === 1 && frames[0].keys) top[frames[0].key] = token;
      if (numbers && !['true', 'false', 'null'].includes(token)) numbers.push(token);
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
  const values = repositoryIds(project, commonDir);
  return values.length === 1 && isId(values[0]) ? values[0] : null;
}

/** 공통 저장소 로컬 설정의 저장소 ID 값 전체다(없으면 빈 배열). 판독 기준과 추가 방어는 storedRepositoryId와 같다. */
function repositoryIds(project, commonDir) {
  const config = path.join(commonDir, 'config');
  const before = gitStat(config);
  if (before && !before.isFile()) throw fail('git-error');
  const result = git(project, ['config', '--local', '--no-includes', '-z', '--get-all', 'prjMemory.repositoryId']);
  const after = gitStat(config);
  if (before ? !sameFile(after, before) : after !== null) throw fail('git-error');
  if (result.status === 1 && result.stdout === '') return [];
  if (result.status !== 0 || !result.stdout.endsWith('\0')) throw fail('git-error');
  return result.stdout.slice(0, -1).split('\0');
}

/** 참여를 끝낸 root 공간인지다(worktrees.md의 Root Release). 배정과 결과의 근거로 등록에 남지만 루트를 묶지 않는다. */
const releasedRoot = space => space.role === 'root' && Object.hasOwn(space, 'state') && space.state === 'released';

/**
 * 신원 판별이 읽는 registry 값(root 공간의 state는 루트 브랜치 조건에만 쓴다)과 등록 전체의 유일성을 확인한다. 배정의 나머지 키는 배정 절이 소유한다.
 * batchId는 글자 그대로, workspaceId와 경로는 참여를 끝낸 root 공간을 빼고 등록 전체에서 하나다. 경로는 파일시스템과 관계없이 대소문자를
 * 무시해 비교한다. 판별 대상 공간과 확인한 루트 밖의 등록 경로는 Git 작업 목록에 있든 없든 실제 경로로 확인하지 않는다. 이미 등록된 공간과 실제 위치가 같은
 * 다른 경로(별칭)는 배정을 기록하는 절차가 거부한다.
 * @returns {object|null} 참여 중인 root 공간(없거나 모두 참여를 끝냈으면 null)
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
      // 참여를 끝낸 루트는 다음 배정에 다시 참여할 수 있다. 참여 중인 root 공간은 등록 전체에서 하나다.
      if (!releasedRoot(space) && spaces.some(other => !releasedRoot(other) &&
        (other.workspaceId === space.workspaceId || samePath(other.path, space.path)))) throw hold('identity-conflict');
      spaces.push(space);
    }
  }
  return spaces.find(space => space.role === 'root' && !releasedRoot(space)) ?? null;
}

/**
 * 참여 중인 root 공간이 있으면 루트의 현재 브랜치가 그 branch와 같아야 한다. 그 공간의 state가 글자 그대로 `reserved`나 `releasing`일 때만
 * 판별에서 이 조건을 보지 않는다. 준비와 참여 종료가 루트의 브랜치를 옮기는 때다. 전환과 등록 사이의 배정 밖 실행은 재개 판정과 쓰기 관문에서
 * 확인한다.
 */
const rootBranchApplies = rootSpace => Boolean(rootSpace) && !(Object.hasOwn(rootSpace, 'state') && ['reserved', 'releasing'].includes(rootSpace.state));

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
function checkLocalPolicy(pin, preparing = false) {
  const { workspace: project, name: controlFile } = pin;
  // 대소문자만 다른 index 표기(.MEMORY/…)도 같은 기록으로 본다. 분할 인덱스에서는 Git이 index를 읽으며 공유 인덱스 파일의
  // 수정 시각을 갱신할 수 있다. 선택적 잠금을 꺼도 일어나는 이 갱신만 예외다. 파일 내용·인덱스 항목·refs는 그대로다.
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
  const record = '.memory/worktrees/' + controlFile;
  // 준비의 잠금 전후에는 정상 종료와 함께 온 진단도 실패로 보는 준비용 판독을 쓴다.
  const ignored = preparing ? allIgnored(project, [record]) : controlIgnored(project, record);
  if (!ignored) throw hold('control-not-ignored');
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
  catch (caught) { throw becauseOf(caught, fail('unreadable-control')); }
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
 * 달라졌으면 판독 오류이고, 다른 사유나 오류를 바꾼 것이면 cause에 남긴다. Git 조회를 모두 마친 뒤 Git을 실행하지 않고 부른다.
 */
function confirmControl(pin) {
  let control, name;
  try {
    checkDirs(pin);
    control = controlFolder(pin.workspace);
    name = control && controlFile(control);
  } catch (error) {
    if (error instanceof Stop) throw becauseOf(error, fail('unreadable-control'));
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
    if (error instanceof Stop) throw becauseOf(error, fail('unreadable-control'));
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
 * 입력 프로젝트의 공간 역할을 판별한다. worktrees.md의 ‘Git 조회 전제’와 분할 인덱스의 수정 시각 예외를 적용한다.
 * @param {string[]} args ['inspect', 프로젝트 절대 경로]
 * @returns {{exit:0|1|2,result:{mode:string,rootId:string|null,workspaceId:string|null,reason:string|null},
 *   detail?:{rootPath:string,batchId:string|null}|{error:Error}}}
 *   detail은 도우미 안에서만 쓰며 출력에는 옮기지 않는다. 확인한 루트 경로와 batchId이고, 막혔으면 막은 오류(error)다.
 */
export function inspect(args) {
  return inspectSpace(args, false);
}

/** 준비 진입과 잠금 뒤의 루트 판별에만 엄격한 무시 판독을 적용한다. */
function inspectSpace(args, preparing) {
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
    checkLocalPolicy(pin, preparing && name === 'registry.json');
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
      // reserved인 루트는 준비 중 전환 전후에 모두 판별할 수 있어야 한다.
      if (rootBranchApplies(rootSpace) && rootSpace.branch !== currentBranch(project)) throw hold('registration-mismatch');
      // Git 조회를 모두 마친 뒤 Git을 실행하지 않고 .git 연결·제어 기록·project.md를 마지막으로 확인한다.
      confirmLocation(project, location, listed, 'workspace-not-listed');
      confirmGit(projectGit, 'workspace-not-listed');
      confirmControl(pin);
      return { exit: 0, result: { mode: 'root', rootId: registry.rootId, workspaceId: registry.rootId, reason: null },
        detail: { rootPath: project, batchId: null } };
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
    // 루트 자신이 보류되는 상태(등록 브랜치 이탈)에서는 참여 공간도 보류한다. 예약만 한 root 공간은 루트와 같이 제외한다.
    if (rootBranchApplies(rootSpace) && rootSpace.branch !== currentBranch(identity.rootPath)) throw hold('registration-mismatch');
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
    return { exit: 0, result: { mode: identity.role, rootId: identity.rootId, workspaceId: identity.workspaceId, reason: null },
      detail: { rootPath: identity.rootPath, batchId: identity.batchId } };
  } catch (error) {
    const stop = error instanceof Stop ? error : fail('internal');
    return { exit: stop.exit, result: { mode: 'blocked', rootId: null, workspaceId: null, reason: stop.reason }, detail: { error } };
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
// status는 쓰기 잠금을 만들거나 복구하지 않는다. 관리 공간의 판별에는 inspect의 Git 조회 전제와 예외가 적용된다.

const requestKeys = ['version', 'operationId', 'workspaceId', 'kind', 'generation', 'session', 'replaces', 'task', 'files', 'folders', 'history'];
const requestFileKeys = ['path', 'before', 'after', 'source'];
const taskKeyNames = ['planId', 'phaseId', 'taskId'];
const lockKeys = ['version', 'operationId', 'workspaceId', 'ownerNonce', 'createdAt', 'expectedGeneration', 'pid', 'host'];
const markerKeys = ['version', 'operationId', 'ownerNonce', 'previousNonce', 'createdAt', 'pid', 'host'];
const journalKeys = ['version', 'operationId', 'kind', 'workspaceId', 'step', 'targets', 'history'];
const sessionKeys = ['version', 'workspaceId', 'sessionId', 'task', 'startedAt', 'startOperation'];
const writeKinds = ['task', 'result', 'plan', 'wiki', 'capture', 'history', 'cleanup', 'session-start', 'session-end'];
// journal의 종류다. 배정(assign)과 준비(provision)는 쓰기 요청의 종류가 아니며 각 절차만 쓴다.
const journalKinds = [...writeKinds, 'assign', 'provision', 'collect', 'integrate', 'remove', 'release'];
// 적용 원장에 남기는 최근 요청 수다. 그보다 오래된 요청 파일의 재실행은 세대·지문 대조만 적용된다(보장 밖).
const ledgerLimit = 1024;
const journalSteps = ['preparing', 'prepared', 'done'];
const hex64 = /^[0-9a-f]{64}$/;
const contentLimit = 32 * 1024 * 1024;
const maxEntries = 256;

class Outcome extends Error {
  /** @param {string} status @param {string|null} reason @param {object} extra operation·generation·files 등 결과에 더할 값 */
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
const broken = (reason, extra) => new Outcome('error', reason, extra);
const exitOf = status => ['applied', 'ready', 'reserved', 'prepared'].includes(status) ? 0 : status === 'error' ? 2 : 1;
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

/**
 * 엄격한 JSON 기록이다. BOM 없는 UTF-8, 객체, 정의된 키만, 중복 키 없음, version 정수 1. 아니면 null이다.
 * numbers 배열을 넘기면 모든 숫자 값의 원문을 더한다(scanJson). optional은 없어도 되는 키다.
 */
function parseStrict(bytes, keys, numbers, optional) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return null;
  let text, value, sources;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return null; }
  try { value = JSON.parse(text); }
  catch { return null; }
  try { sources = scanJson(text, numbers); }
  catch { return null; }
  if (!plainObject(value) || !exactKeys(value, keys, optional)) return null;
  numberSources.set(value, sources);
  if (value.version !== 1 || !integerText(value, 'version')) return null;
  return value;
}

/** 링크가 아닌 일반 파일을 상한 안에서 읽는다. 없으면 null이다. 링크·일반 파일 아님·판독 실패는 bad()를 던진다. 판독 실패면 원래 오류가 cause에 있다. */
function readPlain(file, limit, bad, single = false) {
  let stat;
  try { stat = lstat(file, { bigint: true }); }
  catch (caught) { throw becauseOf(caught, bad()); }
  if (!stat) return null;
  if (stat.isSymbolicLink() || !stat.isFile() || (single && stat.nlink !== 1n) || stat.size > BigInt(limit)) throw bad();
  try { return readHandle(file, stat, limit, 'unreadable-control'); }
  catch (caught) { throw becauseOf(caught, bad()); }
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
  return bytes ? ownerRecord(bytes, keys) : null;
}

/** 이 실행이 잡지 않은 잠금·이양 기록이 읽는 사이 다른 파일로 바뀌었거나 읽는 동안 바뀌었다는 표시다. */
const changedOwner = Symbol('changed-owner');

/**
 * 이 실행이 잡지 않은 잠금·이양 기록(다른 요청의 것이든, 살아 있든 끝났든 같은 요청의 다른 실행의 것이든)을 읽는다. acquire·takeover와
 * 최초 등록의 복구(resumeIncomplete)·항목 확인(onlyOwnItems)·임시 폴더 정리(clearOwnInit)가 쓴다. 확인(lstat)과 읽기 사이의 해제·재획득은 정상 경합이다.
 * 읽기에 실패하면 다시 lstat해, 기록이 없으면 null(없는 것으로 보고 다시 배타 생성), 처음 확인한 파일과 다르면 changedOwner다.
 * 처음 확인한 파일 그대로인데 읽지 못했거나, 링크·일반 파일 아님·크기 초과·형식 오류면 readOwner와 같이 owner-unknown이다.
 */
function readContended(file, keys) {
  let before;
  try { before = lstat(file, { bigint: true }); }
  catch { throw blocked('owner-unknown'); }
  if (!before) return null;
  if (before.isSymbolicLink() || !before.isFile() || before.size > BigInt(recordLimit)) throw blocked('owner-unknown');
  let bytes;
  try { bytes = readHandle(file, before, recordLimit, 'unreadable-control'); }
  catch {
    let after;
    try { after = lstat(file, { bigint: true }); }
    catch { throw blocked('owner-unknown'); }
    if (!after) return null;
    if (!sameFile(after, before)) return changedOwner;
    throw blocked('owner-unknown');
  }
  return ownerRecord(bytes, keys);
}

/** 읽은 잠금·이양 기록의 형식을 확인한다. 다르면 owner-unknown이다. */
function ownerRecord(bytes, keys) {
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

/**
 * 쓰기 잠금을 얻는다. 같은 요청의 잠금이고 소유자 종료가 확인되면 이양 기록 사슬로 넘겨받는다.
 * 있는 잠금이 읽는 사이 풀렸거나 바뀌었으면 같은 시도 횟수 안에서 다시 시도하고, 그 안에 잡지 못하면 busy(held)다.
 * 멈춘 최초 등록의 잠금은 그 등록의 재실행(first)만 넘겨받는다. 다른 명령이 넘겨받으면 멈추면서 잠금을 풀어 원래 배정이 이어 갈 수 없다.
 */
function acquire(memory, control, request, nonce, first = false) {
  const lockFile = path.join(control, 'writer.lock');
  for (let attempt = 0; attempt < 8; attempt++) {
    const record = { version: 1, operationId: request.operationId, workspaceId: request.workspaceId, ownerNonce: nonce,
      createdAt: stampOf(new Date()), expectedGeneration: request.generation, pid: process.pid, host: os.hostname() };
    if (publish(memory, lockFile, record)) {
      dropLeftMarkers(control, request.operationId, []);
      return { control, lock: record, lockNonce: nonce, nonce, markers: [], mine: null, takeover: false };
    }
    const held = readContended(lockFile, lockKeys);
    if (!held || held === changedOwner) continue;
    const state = ownerState(held);
    if (held.operationId !== request.operationId) {
      throw state === 'ended' ? busy('interrupted', held.operationId) : busy('held', request.operationId);
    }
    if (state !== 'ended') throw busy('running', request.operationId);
    if (!first && held.expectedGeneration === null && ['registry.json', 'identity.json'].every(name => vanished(path.join(control, name)))) {
      throw blocked('control-incomplete');
    }
    const own = takeover(memory, control, held, request, nonce);
    if (own) {
      dropLeftMarkers(control, request.operationId, own.markers);
      return own;
    }
  }
  throw busy('held', request.operationId);
}

/** 이 요청의 끝난 실행이 만든 이양 기록 파일들이다. 다른 요청의 것이거나 소유자 종료나 형식을 확인할 수 없으면 뺀다. */
function endedMarkers(control, operationId) {
  let names;
  try { names = fs.readdirSync(control); }
  catch { return []; }
  return names.filter(name => {
    if (!/^takeover-[0-9a-f]{32}\.json$/.test(name)) return false;
    try {
      const marker = readContended(path.join(control, name), markerKeys);
      return Boolean(marker) && marker !== changedOwner && marker.operationId === operationId && name === `takeover-${marker.previousNonce}.json` &&
        ownerState(marker) === 'ended';
    } catch { return false; }
  }).map(name => path.join(control, name));
}

/**
 * 같은 요청의 앞선 실행이 잠금만 지우고 멈춰 남긴 이양 기록을 지운다. 잠금을 잡은 채 부르며 chain은 지금 잠금의 이양 사슬이다.
 * 사슬 밖의 기록이 가리키는 잠금(previousNonce)은 이미 없고 nonce는 다시 쓰이지 않으므로, 지워도 소유자가 바뀌지 않는다.
 * 지우지 못해도 멈추지 않는다. 다음 재실행이 다시 본다.
 */
function dropLeftMarkers(control, operationId, chain) {
  for (const file of endedMarkers(control, operationId)) {
    if (chain.includes(file)) continue;
    try { fs.unlinkSync(file); }
    catch { /* 남긴다 */ }
  }
}

/**
 * 끝난 소유자의 nonce에 대한 이양 기록을 배타 생성해 차례를 얻는다. 그 기록의 소유자도 끝났으면 그 nonce로 이어 간다.
 * 얻은 뒤 잠금이 그대로인지 다시 본다. 바뀌었으면(읽는 사이 풀리거나 바뀐 경우 포함) 자기 이양 기록을 지우고 null(처음부터 다시)이다.
 * 있는 이양 기록이 읽는 사이 풀렸거나 바뀌었어도 null이다.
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
      const again = readContended(lockFile, lockKeys);
      if (!again || again === changedOwner || again.ownerNonce !== held.ownerNonce || again.operationId !== held.operationId) {
        unlinkIfPresent(markerFile);
        return null;
      }
      return { control, lock: held, lockNonce: held.ownerNonce, nonce, markers: [...chain, markerFile], mine: markerFile, takeover: true };
    }
    const existing = readContended(markerFile, markerKeys);
    if (!existing || existing === changedOwner) return null;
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
  return record;
}

/**
 * 자기 nonce(넘겨받은 경우 넘겨받은 잠금의 nonce)가 적힌 잠금을 지우고, 이어 이양 기록을 지운다. 순서를 바꾸면 끝난 소유자의 잠금만 남은 틈에
 * 같은 요청의 다른 실행이 넘겨받아 소유자가 둘이 된다. 그 사이 멈춰 남은 이양 기록은 같은 요청의 재실행이 치운다(dropLeftMarkers).
 */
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
  if (!value || !isId(value.operationId) || !journalKinds.includes(value.kind) || !isId(value.workspaceId) ||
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
function contentDigest(file, bad, limit = contentLimit) {
  const bytes = readPlain(file, limit, bad);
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
function applyTarget(memory, operationId, target, replaceRegistry) {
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
  if (replaceRegistry) return replaceRegistry(pending, file);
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

/** 판별한 공간의 배정과 나머지 배정을 나눈다. 참여를 끝낸 root 공간은 나머지다. 다른 공간의 파일은 조회하지 않는다. */
function executionAssignment(registry, identity) {
  const { mode, rootId, workspaceId } = identity.result;
  if (registry.rootId !== rootId || !Array.isArray(registry.batches)) throw blocked('assignment-unreadable');
  let batch = null, space = null;
  const others = [];
  for (const item of registry.batches) {
    if (!plainObject(item) || !Array.isArray(item.spaces)) throw blocked('assignment-unreadable');
    for (const other of item.spaces) {
      if (!plainObject(other)) throw blocked('assignment-unreadable');
      const mine = mode === 'worker' ? item.batchId === identity.detail.batchId && other.workspaceId === workspaceId
        : other.role === 'root' && !releasedRoot(other);
      if (mine) { batch = item; space = other; } else others.push(other);
    }
  }
  return { batch, space, others };
}

const tasksReadable = space => Array.isArray(space.tasks) &&
  space.tasks.every(task => plainObject(task) && isTaskKey(task.key) && Number.isSafeInteger(task.order));

/** 루트 배정 밖의 키에만 적용한다. 다른 공간 배정을 먼저 가리고 독립 검토는 브랜치 전환으로 막지 않는다. 루트가 끝낸 Task의 검토도 막지 않는다. */
function outsideRootReason(project, space, others, key, review) {
  if (others.some(other => !tasksReadable(other))) return 'assignment-unreadable';
  if (others.some(other => !(review && releasedRoot(other)) && other.tasks.some(task => sameTask(task.key, key)))) return 'not-assigned';
  if (review || space?.state !== 'reserved') return null;
  if (!branchName(space.branch)) return 'assignment-unreadable';
  // Git 전환이 registry 반영보다 먼저 끝날 수 있다. 배정 때처럼 대소문자만 다른 이름도 보호한다.
  const branch = currentBranch(project);
  return branch !== null && samePath(branch, space.branch) ? 'not-prepared' : null;
}

/** 기존 세션을 이어 쓰거나 새 세션을 열 때 루트의 독립 작업인지, 루트가 참여를 끝내는 중이 아닌지 확인한다. */
function checkReservedRootWrite(project, registry, identity, key) {
  const { space, others } = executionAssignment(registry, identity);
  // 참여 종료가 브랜치를 옮기다 멈췄으면 끝을 확인할 때까지 새 실행을 시작하지 않는다.
  if (space?.state === 'releasing') throw blocked('not-prepared');
  if (space?.state !== 'reserved') return;
  if (!tasksReadable(space)) throw blocked('assignment-unreadable');
  if (space.tasks.some(task => sameTask(task.key, key))) return;
  const reason = outsideRootReason(project, space, others, key, false);
  if (reason) throw blocked(reason);
}

/** journal을 적용하고 done으로 바꾼 뒤 잠금을 푼다. */
function applyJournal(ctx, journal) {
  const { memory, control, own, step } = ctx;
  ctx.phase = 'prepared';
  checkOwn(own);
  journal.targets.forEach((target, index) => {
    const guarded = process.platform === 'win32' && journal.kind === 'assign' && ctx.first === false &&
      target.path === assignTargets[0] && target.before !== null;
    applyTarget(memory, journal.operationId, target, guarded
      ? (pending, file) => replaceAssignmentRegistry(ctx, journal, pending, file)
      : undefined);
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

/** 루트의 정리가 이 공간을 제거하는 중이거나 제거했다고 적었는지다. 이때 쓴 기록은 공간과 함께 사라진다. */
function removingSpace({ result: { workspaceId }, detail: { rootPath } }) {
  const { batches } = readRegistry(path.join(rootPath, '.memory', 'worktrees')).value;
  return batches.some(batch => batch.spaces.some(space => space.workspaceId === workspaceId && ['removing', 'removed'].includes(space.state)));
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
  // 정리는 removing을 적은 뒤 이 공간의 잠금을 본다. 여기서는 잠금을 잡은 뒤 그 표시를 보므로 어느 순서로 겹쳐도 한쪽이 멈춘다.
  if (!ctx.root && removingSpace(identity)) throw blocked('not-prepared');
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

  // 이미 끝난 요청과 prepared journal의 복구는 위에서 끝난다. 새 실행 쓰기는 잠금 뒤의 브랜치를 본다.
  if (ctx.root && (request.kind === 'session-start' || request.kind === 'task')) {
    checkReservedRootWrite(project, registry.value, identity, request.task);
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
      // 본문의 형식은 write가 같은 시각으로 이미 확인했다. 여기의 issues는 있던 history가 읽는 사이 바뀐 것이다.
      if (error?.issues) throw broken('history-unreadable');
      throw broken(typeof error?.code === 'string' ? error.code : 'internal');
    }
    // 안전한 정수를 넘은 번호를 journal에 적으면 다시 읽지 못해 이후 모든 쓰기가 journal-conflict로 멈춘다.
    if (!isRecordNumber(plan.record)) throw broken('history-unreadable');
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

/** 이 실행이 pending을 쓰려고 만든 폴더 가운데 비어 있는 것을 깊은 것부터 지운다. 링크·폴더 아님·비지 않음이면 둔다. */
function removeCreated(folders) {
  for (const folder of [...(folders ?? [])].reverse()) {
    try {
      const stat = lstat(folder);
      if (stat && !stat.isSymbolicLink() && stat.isDirectory() && isCanonical(folder) && !fs.readdirSync(folder).length) fs.rmdirSync(folder);
    } catch { /* 남긴 빈 폴더는 다음 수집이 쓴다 */ }
  }
}

/** 중단 없이 멈출 때 이 실행이 남긴 것을 정리한다. 대상이 바뀌기 전(preparing까지)만 지우고 잠금을 푼다. */
function abandon(ctx) {
  const { own } = ctx;
  if (!own) return true;
  if (ctx.phase === 'prepared') {
    // 배정 교체 대기 중 바뀐 이양 기록은 이 실행의 실패 정리에서도 지우지 않는다.
    if (ctx.checkAssignmentMarker && own.mine) {
      try { checkAssignmentOwner(ctx); } catch { return true; }
    }
    leave(own);
    return true;
  }
  if (ctx.phase === 'done' || ctx.phase === 'released') return ctx.phase === 'released';
  // 넘겨받은 잠금은 journal을 읽기 전에 멈췄더라도 그 요청의 prepared journal이 있으면(또는 확인할 수 없으면) 남긴다.
  // 그 요청의 preparing journal이면 아직 대상이 바뀌지 않았으므로 preparing 정리와 같이 pending과 journal을 지운다. 다만 다른 명령의 journal이면
  // 같은 operationId를 잘못 쓴 것이다. 그 명령은 journal 하나로 끝나지 않을 수 있으므로 단계와 관계없이 남긴다.
  if (ctx.phase === 'checking' && own.takeover) {
    let journal;
    try { journal = readJournal(ctx.control); }
    catch { journal = { operationId: ctx.request.operationId, step: 'prepared' }; }
    if (journal && journal.operationId === ctx.request.operationId) {
      if (journal.step === 'prepared' || !(ctx.journalKind ? journal.kind === ctx.journalKind : writeKinds.includes(journal.kind))) {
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
      removeCreated(ctx.created);
      const journal = readJournal(ctx.control);
      if (journal && journal.operationId === ctx.request.operationId && journal.step === 'preparing') {
        if (ctx.idleJournal) writeJournal(ctx.control, ctx.idleJournal);
        else unlinkIfPresent(path.join(ctx.control, 'journal.json'));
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

// ---------------------------------------------------------------------------------------------------------------------
// 병렬 배정 제안과 영향 확인(worktrees.md의 Proposal). ‘Git 조회 전제’를 확인한 뒤 읽기만 한다.
// 배정·current·registry·Git 브랜치·워크트리를 바꾸지 않는다. 관리 공간의 판별에는 inspect의 분할 인덱스 예외가 적용된다.
// 사용법: node worktrees.mjs propose <프로젝트 절대 경로> <요청 파일 절대 경로>
//         node worktrees.mjs impact <프로젝트 절대 경로> <요청 파일 절대 경로>
// propose 출력: JSON 하나 {"status","reason","base","batchId","proposalHash","streams","held"}
// impact 출력: JSON 하나 {"status","reason","assigned","related"}
//   exit 0: proposed·none·checked·not-managed, exit 1: blocked·invalid, exit 2: error
// 판정 근거는 Task 계약과 요청이 선언한 값뿐이다. 선언 밖의 실제 쓰기·숨은 공유·의도적 조작·제안 뒤의 변경은 보장 밖이다.

const proposeKeys = ['version', 'batchId', 'base', 'generated', 'tasks'];
// 사용자가 별도 워크트리를 명시했을 때만 두는 키다(명시 분리 요청). 값은 'separate' 하나이고, 키가 없으면 자동 분석이다.
const proposeOptional = ['placement'];
const proposeTaskKeys = ['key', 'writes', 'reads', 'contracts', 'integrationRequired'];
const generatedKeys = ['inputs', 'outputs'];
const impactKeys = ['version', 'generated', 'tasks'];
const impactTaskKeys = ['key', 'writes', 'reads', 'contracts'];
const generatedLimit = 64;
const impactLimit = 64;
// 요청 전체의 경로·이름 수 상한이다. 생성 규칙의 출력은 Task마다 더해지므로, 요청 쪽 실효 쓰기의 합도 따로 묶는다.
// 배정 쪽은 registry 크기 상한(1 MiB)이 Task 수와 선언 경로 수를 묶고, Task마다 더해지는 생성 출력은 generated 경로 상한 안이다.
// 겹침 비교는 경로 쌍마다 이뤄지므로 비교량은 (요청 쪽 실효 범위) × (배정 쪽 실효 범위 + 다른 후보 묶음 범위)로 묶인다.
const requestEntryLimit = 4096;
const generatedEntryLimit = 1024;
const effectiveEntryLimit = 8192;
const shownLimit = 200;
const taskFileLimit = 2 * 1024 * 1024;
const sourceLimit = 8 * 1024 * 1024;
// 계약 지문에 넣는 Task 절이다. 실행 상태·보고·진행률 절(Status·Completion Check·Progress·Change Log)은 넣지 않는다.
const contractSections = new Set(['Metadata', 'Goal', 'Decision Summary', 'Bug Investigation', 'Scope', 'Dependencies', 'Constraints',
  'Guide Alignment', 'Implementation', 'Acceptance Criteria', 'Validation', 'Commit Message']);
const holdOrder = ['duplicate', 'task-not-found', 'task-ambiguous', 'task-unreadable', 'not-pending', 'writes-unknown', 'contracts-unknown',
  'integration-unknown', 'invalid-path', 'after-missing', 'after-pending', 'cycle', 'after-held', 'contract-unreadable', 'already-assigned'];
const conflictOrder = ['assigned', 'writes', 'generated', 'reads', 'contracts'];
const impactOrder = ['same-task', 'writes', 'contracts', 'reads-changed', 'depends-on', 'unknown-scope'];

/**
 * 저장소 기준 상대 경로다. `/`로 구분하고 폴더는 `/`로 끝낸다. 맞으면 끝 `/`를 뗀 비교용 경로, 아니면 null이다.
 * 축약·별칭이 되는 구성 요소(빈 이름, `.`·`..`, 끝의 점·공백)와 `\`·`:`·와일드카드·제어 문자, `.memory` 아래는 받지 않는다.
 */
function repoPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024 || value.startsWith('/')) return null;
  const body = value.endsWith('/') ? value.slice(0, -1) : value;
  const parts = body.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:*?[\]{}\p{Cc}\p{Zl}\p{Zp}]/u.test(part) || /[. ]$/.test(part))) {
    return null;
  }
  return samePath(parts[0], '.memory') ? null : body;
}
/** 같은 경로이거나 한쪽이 다른 쪽 아래면 겹친다. 대소문자는 무시한다. 파일·폴더 표기와 관계없이 보수적으로 본다. */
const pathOverlap = (a, b) => samePath(a, b) || insidePath(a, b) || insidePath(b, a);
/** 대소문자를 무시한 순서, 같으면 글자 그대로의 순서다. 실행 환경의 언어 설정에 기대지 않는다. */
const textOrder = (a, b) => {
  const x = a.toLowerCase(), y = b.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a === b ? 0 : a < b ? -1 : 1;
};
const keyOrder = (a, b) => {
  for (const name of taskKeyNames) if (a[name] !== b[name]) return a[name] < b[name] ? -1 : 1;
  return 0;
};
const sortedTexts = values => [...new Set(values)].sort(textOrder);
const pathItems = list => list.map(text => ({ text, cmp: repoPath(text), generated: false }));
const hashOf = value => digest(Buffer.from(JSON.stringify(value), 'utf8'));
/** 근거로 보여 줄 짧은 값이다. 문자열이 아니면 JSON 표기로, 길면 잘라서 둔다. */
const shown = value => {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  return text.length > shownLimit ? text.slice(0, shownLimit) + '…' : text;
};

/** 보류 사유와 근거를 더한다. 같은 사유는 근거를 합친다. 근거는 키·상대 경로·짧은 값뿐이고 기록 원문은 넣지 않는다. */
function holdTask(entry, code, { keys = [], paths = [], values = [] } = {}) {
  const found = entry.holds.get(code) ?? { keys: [], paths: [], values: [] };
  found.keys.push(...keys);
  found.paths.push(...paths);
  found.values.push(...values);
  entry.holds.set(code, found);
}

/** 근거 값의 순서다. 요청 위치(`#n`)끼리는 숫자 순서, 그 밖에는 대소문자를 무시한 글자 순서다. */
const valueOrder = (a, b) => {
  const x = /^#(\d+)$/.exec(a), y = /^#(\d+)$/.exec(b);
  return x && y ? Number(x[1]) - Number(y[1]) : textOrder(a, b);
};

/** 보류 결과다. reasons는 정해진 사유 순서, evidence는 사유마다 정렬한 근거다. */
function heldItem(entry) {
  const reasons = holdOrder.filter(code => entry.holds.has(code));
  const evidence = reasons.map(code => {
    const found = entry.holds.get(code);
    const keys = [...new Map(found.keys.map(item => [JSON.stringify(taskKeyOf(item)), taskKeyOf(item)])).values()].sort(keyOrder);
    return { code, keys, paths: sortedTexts(found.paths), values: [...new Set(found.values)].sort(valueOrder) };
  });
  return { key: taskKeyOf(entry.key), reasons, evidence };
}

function readAnalysisRequest(file, keys, optional) {
  if (typeof file !== 'string' || file.includes('\0') || !path.isAbsolute(file)) throw broken('usage');
  let bytes;
  try { bytes = readPlain(file, recordLimit, () => broken('unreadable-request')); }
  catch { throw broken('unreadable-request'); }
  if (!bytes) throw broken('unreadable-request');
  const request = parseStrict(bytes, keys, undefined, optional);
  if (!request) throw invalid('request');
  return request;
}

const pathList = (value, nullable) => nullable && value === null || Array.isArray(value) && value.length <= maxEntries;

/** 생성 규칙 배열의 형식을 확인한다. 틀리면 요청 전체가 invalid다. */
function checkGenerated(generated) {
  if (!Array.isArray(generated) || generated.length > generatedLimit) throw invalid('request');
  const rules = generated.map(rule => {
    if (!plainObject(rule) || !exactKeys(rule, generatedKeys)) throw invalid('request');
    const side = list => {
      if (!Array.isArray(list) || list.length < 1 || list.length > maxEntries) throw invalid('request');
      const items = pathItems(list);
      if (items.some(item => item.cmp === null)) throw invalid('request');
      return items;
    };
    return { inputs: side(rule.inputs), outputs: side(rule.outputs) };
  });
  if (rules.reduce((sum, rule) => sum + rule.inputs.length + rule.outputs.length, 0) > generatedEntryLimit) throw invalid('request');
  return rules;
}

/** 요청 쪽 실효 쓰기의 합을 센다. 넘는 즉시 멈춰 그 뒤 Task의 계산을 하지 않는다(Task 하나의 계산은 규칙·경로 상한 안이다). */
const effectiveCounter = () => {
  let total = 0;
  return writes => {
    total += writes?.length ?? 0;
    if (total > effectiveEntryLimit) throw invalid('request');
    return writes;
  };
};

/**
 * 제안 요청의 형식을 확인한다. 구조가 틀리면 요청 전체가 invalid이고, Task의 경로·이름 형식만 틀리면 그 Task를 보류한다.
 * 기준 브랜치 이름은 승인표에 나오므로 작업 브랜치처럼 숨은 문자를 받지 않는다. 등록부를 읽을 때는 보지 않아, 이미 배정한 묶음은 그대로 쓴다.
 */
function checkProposeRequest(request) {
  const { batchId, base, generated, tasks, placement } = request;
  if (!isId(batchId) || !branchName(base) || hiddenText.test(base) || !Array.isArray(tasks) || tasks.length < 1 ||
      tasks.length > maxEntries || placement !== undefined && placement !== 'separate') throw invalid('request');
  const rules = checkGenerated(generated);
  let total = 0;
  const counted = effectiveCounter();
  const entries = tasks.map((item, index) => {
    if (!plainObject(item) || !exactKeys(item, proposeTaskKeys) || !isTaskKey(item.key)) throw invalid('request');
    const { writes, reads, contracts, integrationRequired } = item;
    if (!pathList(writes, true) || !pathList(reads, false) || !pathList(contracts, true) ||
        ![true, false, null].includes(integrationRequired)) throw invalid('request');
    total += (writes?.length ?? 0) + reads.length + (contracts?.length ?? 0);
    if (total > requestEntryLimit) throw invalid('request');
    const entry = { index, key: taskKeyOf(item.key), writes: writes && pathItems(writes), reads: pathItems(reads), contracts,
      integrationRequired, holds: new Map(), effective: null };
    const wrong = [...entry.writes ?? [], ...entry.reads].filter(item => item.cmp === null).map(item => item.text)
      .concat((contracts ?? []).filter(name => !keyText(name)));
    if (wrong.length) holdTask(entry, 'invalid-path', { values: wrong.map(shown) });
    else if (entry.writes) entry.effective = counted(effectiveWrites(entry.writes, rules));
    return entry;
  });
  return { rules, entries };
}

function checkImpactRequest(request) {
  const { tasks } = request;
  const rules = checkGenerated(request.generated);
  if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > impactLimit) throw invalid('request');
  let total = 0;
  const counted = effectiveCounter();
  const entries = tasks.map(item => {
    if (!plainObject(item) || !exactKeys(item, impactTaskKeys) || !(item.key === null || isTaskKey(item.key))) throw invalid('request');
    const { writes, reads, contracts } = item;
    if (!pathList(writes, true) || !pathList(reads, false) || !pathList(contracts, true)) throw invalid('request');
    total += (writes?.length ?? 0) + reads.length + (contracts?.length ?? 0);
    if (total > requestEntryLimit) throw invalid('request');
    const entry = { key: item.key && taskKeyOf(item.key), writes: writes && pathItems(writes), reads: pathItems(reads), contracts };
    if ([...entry.writes ?? [], ...entry.reads].some(item => item.cmp === null) || contracts?.some(name => !keyText(name))) {
      throw invalid('request');
    }
    entry.writes = entry.writes && counted(effectiveWrites(entry.writes, rules));
    return entry;
  });
  return { rules, entries };
}

/** 제안과 영향 확인의 공간 역할이다. 제어 폴더가 없으면 single이다. 판별이 보류되면 그 사유로 멈춘다. */
function analysisSpace(project) {
  const control = controlFolder(project);
  if (!control) return { mode: 'single', control: null, rootId: null };
  const identity = inspect(['inspect', project]);
  if (identity.exit !== 0) throw identity.exit === 1 ? blocked(identity.result.reason) : broken(identity.result.reason);
  return { mode: identity.result.mode, control, rootId: identity.result.rootId };
}

/** 기준 브랜치의 커밋 ID를 읽기 명령으로 확인한다. */
function baseCommit(project, base) {
  const location = gitLocation(project);
  if (!location || location.top !== project) throw blocked('not-git-worktree');
  const ref = `refs/heads/${base}`;
  const result = git(project, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  if (result.status !== 0) throw blocked('base-unavailable');
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(result.stdout)) throw broken('git-error');
  return { ref, oid: result.stdout.slice(0, -1) };
}

/**
 * 루트 registry에서 배정된 Task의 선언(key·writes·reads·contracts)만 읽는다. 공간에 tasks가 없으면 배정된 Task가 없다.
 * 다른 키는 배정 절차의 몫이라 보지 않는다. 형식이 다르면 판단할 수 없으므로 멈춘다.
 */
function readAssignments(control, rootId) {
  const registry = readRegistry(control).value;
  const unreadable = () => blocked('assignment-unreadable');
  if (registry.rootId !== rootId || !Array.isArray(registry.batches)) throw unreadable();
  const batches = [];
  const assigned = [];
  for (const batch of registry.batches) {
    if (!plainObject(batch) || !isId(batch.batchId) || !Array.isArray(batch.spaces)) throw unreadable();
    batches.push(batch.batchId);
    for (const space of batch.spaces) {
      if (!plainObject(space) || !isId(space.workspaceId)) throw unreadable();
      if (!Object.hasOwn(space, 'tasks')) continue;
      if (!Array.isArray(space.tasks)) throw unreadable();
      for (const task of space.tasks) {
        if (!plainObject(task) || !isTaskKey(task.key) || !pathList(task.writes, false) || !pathList(task.reads, false) ||
            !pathList(task.contracts, false)) throw unreadable();
        const writes = pathItems(task.writes), reads = pathItems(task.reads);
        if ([...writes, ...reads].some(item => item.cmp === null) || task.contracts.some(name => !keyText(name))) throw unreadable();
        assigned.push({ key: taskKeyOf(task.key), workspaceId: space.workspaceId, writes, reads, contracts: task.contracts });
      }
    }
  }
  return { batches, assigned };
}

/**
 * 코드 펜스·줄 맨 앞의 HTML 주석 밖에 있는 제목만 고른다(Task 기록 검사와 같은 제목·펜스 규칙).
 * plain은 펜스·주석 밖의 줄 번호, opens는 펜스나 주석이 열리는 줄 번호, tails는 줄 안에서 닫힌 주석 뒤의 글이다.
 * 펜스나 주석이 닫히지 않은 채 끝나면 뒤 절을 가릴 수 있으므로 null이다.
 */
function markdownDoc(text) {
  const lines = text.split('\n');
  const headings = [];
  const plain = new Set();
  const opens = new Set();
  const tails = new Map();
  let fence = null;
  let comment = false;
  lines.forEach((raw, index) => {
    // 정규식의 `.`은 줄 구분자(U+2028·U+2029)를 잇지 못해 그런 줄은 펜스도 제목도 아니다. 긴 줄에서 되풀이해 대조하지 않도록 먼저 가른다.
    const whole = !/[\r\p{Zl}\p{Zp}]/u.test(raw);
    const marker = whole ? raw.match(/^ {0,3}(`{3,}|~{3,})(.*)$/) : null;
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && /^[ \t]*$/.test(marker[2])) fence = null;
      return;
    }
    if (comment || /^ {0,3}<!--/.test(raw)) {
      if (!comment) opens.add(index);
      const close = raw.indexOf('-->', comment ? 0 : raw.indexOf('<!--') + 2);
      comment = close < 0;
      // 주석이 이 줄에서 닫히면 그 뒤 글은 선언으로 읽는다(선언을 놓치지 않게). 제목으로는 보지 않는다.
      if (!comment && raw.slice(close + 3).trim()) tails.set(index, raw.slice(close + 3));
      return;
    }
    if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      fence = marker[1];
      opens.add(index);
      return;
    }
    plain.add(index);
    const match = whole ? raw.match(/^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/) : null;
    if (match) headings.push({ index, level: match[1].length, title: match[2].replace(/[ \t]#+[ \t]*$/, '').trim() });
  });
  if (fence || comment) return null;
  // 같은 단계나 상위 제목을 만나면 그 앞에서 열린 절을 닫는다. 제목마다 한 번만 넣고 뺀다.
  const sections = [];
  for (const heading of headings) {
    while (sections.length && sections.at(-1).level >= heading.level) sections.pop().end = heading.index;
    heading.end = lines.length;
    sections.push(heading);
  }
  return { lines, headings, plain, opens, tails };
}

/** 절의 본문 줄 가운데 펜스·주석 밖의 것이다. 줄 안에서 닫힌 주석 뒤의 글도 넣는다. 펜스 안의 줄은 읽지 않는다. */
const plainBody = (doc, heading) => sectionLines(doc, heading).slice(1).flatMap((line, offset) => {
  const index = heading.index + 1 + offset;
  return doc.plain.has(index) ? [line] : doc.tails.has(index) ? [doc.tails.get(index)] : [];
});

/** 제목 줄부터 같거나 높은 단계의 다음 제목 전까지다. 끝의 빈 줄은 뺀다. */
function sectionLines(doc, heading) {
  let end = heading.end;
  while (end > heading.index + 1 && /^[ \t]*$/.test(doc.lines[end - 1])) end--;
  return doc.lines.slice(heading.index, end);
}

/** BOM 없이 엄격한 UTF-8로 읽고 줄 끝을 LF로 통일한다. 아니면 null이다. */
function sourceText(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '').replace(/\r\n?/g, '\n'); }
  catch { return null; }
}

/** 링크·별칭이 아닌 경로의 일반 파일을 읽는다. 없거나 읽을 수 없으면 null이다. */
function readSourceBytes(file, limit, single = false) {
  try {
    rejectLinks(path.dirname(file));
    return readPlain(file, limit, () => fail('unreadable'), single);
  } catch {
    return null;
  }
}

function readSource(file, limit) {
  const bytes = readSourceBytes(file, limit);
  return bytes && sourceText(bytes);
}

const insideFolder = (folder, file) => {
  const relative = path.relative(folder, file);
  return Boolean(relative) && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
};

// path.resolve에 .. 대신 넘기는 표식이다. 서로게이트 쌍의 앞 절반이 둘 이어진 꼴은 UTF-8로 읽은 글에도 %XX를 푼 글에도 나올 수 없어 실제 이름과 겹치지 않는다.
// 하나만 쓰면 U+10000~U+103FF 글자의 앞 절반과 겹친다.
const parentMark = String.fromCharCode(0xd800, 0xd800);
const parentPart = process.platform === 'win32' ? /(^(?:[a-z]:)?|[\\/])\.\.(?=[\\/]|$)/gi : /(^|\/)\.\.(?=\/|$)/g;
const rootedPart = process.platform === 'win32' ? /^(?:[a-z]:|[\\/])/i : /^\//;

/**
 * path.resolve(fromDir, ...parts)와 같은 경로를 길이에 비례하는 시간으로 푼다. path.resolve는 이름 뒤에 ..가 올 때마다 앞의 경로를 모두 다시 읽으므로,
 * 긴 이름 뒤에 짧은 이름과 ..가 되풀이되면 길이의 제곱이 걸린다. ..를 표식으로 바꿔 넘기고, 푼 경로에서 바로 앞 이름과 함께 지운다.
 */
function resolveParts(fromDir, parts) {
  const marked = parts.map(part => part.replace(parentPart, `$1${parentMark}`));
  // 드라이브나 구분자로 시작하는 구성 요소가 없으면 한 글로 이어도 결과가 같고, 인자 수 한도에 걸리지 않는다.
  const file = marked.some(part => rootedPart.test(part)) ? path.resolve(fromDir, ...marked) : path.resolve(fromDir, `./${marked.join('/')}`);
  if (!file.includes(parentMark)) return file;
  const root = path.resolve(file, path.sep);
  const names = [];
  for (const name of file.slice(root.length).split(path.sep)) {
    if (name === parentMark) names.pop();
    else names.push(name);
  }
  return (root + names.join(path.sep)).replaceAll(parentMark, '..');
}

const linkScheme = /^[a-z][a-z0-9+.-]*:/i;

/** 링크 대상 하나를 푼다. 스킴·절대 경로·문서 안 앵커는 null, 풀 수 없는 표기는 broken이다. */
function linkTarget(target, fromDir) {
  if (linkScheme.test(target) || target.startsWith('/') || target.startsWith('#')) return null;
  const hash = target.indexOf('#');
  try {
    const file = resolveParts(fromDir, decodeURIComponent(hash < 0 ? target : target.slice(0, hash)).split('/'));
    return { raw: target, file, anchor: hash < 0 ? null : decodeURIComponent(target.slice(hash + 1)) };
  } catch {
    return { raw: target, broken: true };
  }
}

const inlineLink = /\]\(\s*<?([^()<>\s]+)>?[^)]*\)/g;
// 선행 선언의 인라인 링크를 대상까지만 읽는 두 꼴이다. 앞 꼴은 링크 글(대괄호 한 단계까지)도 읽는다. 닫는 괄호까지 읽으면 외부 주소마다 먼 )까지 다시 훑는다.
const fullLinkHead = /\[((?:[^[\]]|\[[^[\]]*\])*)\]\(\s*<?([^()<>\s]+)/;
const linkHead = /\]\(\s*<?([^()<>\s]+)/;
// 인라인 링크는 모두 )로 끝나므로 줄의 마지막 )까지만 찾아도 결과가 같다. 그 뒤까지 찾으면 닫히지 않은 링크의 긴 대상에서 길이의 제곱이 걸린다.
const linkSearchText = line => line.slice(0, line.lastIndexOf(')') + 1);
const referenceDefinition = /^ {0,3}\[([^\]]+)\]:[ \t]*<?([^\s<>]+)>?/;
const referenceLabel = label => label.trim().replace(/\s+/g, ' ').toLowerCase();

/** Markdown 인라인 링크 대상들이다. 스킴·절대 경로·문서 안 앵커는 뺀다. 풀 수 없는 표기는 broken이다. */
function linkTargets(lines, fromDir) {
  const targets = [];
  for (const line of lines) {
    for (const match of linkSearchText(line).matchAll(inlineLink)) {
      const target = linkTarget(match[1], fromDir);
      if (target) targets.push(target);
    }
  }
  return targets;
}

const externalAddress = raw => linkScheme.test(raw) || raw.startsWith('/');

/** 외부 주소의 꺾쇠 안에는 공백도 들어간다. 기존 상대 링크의 판독에는 적용하지 않는다. */
function declarationDefinition(line) {
  const enclosed = line.match(/^ {0,3}\[([^\]]+)\]:[ \t]*<([^<>]+)>/);
  return enclosed && externalAddress(enclosed[2]) ? enclosed : line.match(referenceDefinition);
}

/** 목적지 바로 뒤의 공백과 정상적인 제목, 닫는 괄호를 지난 위치다. 이 링크의 닫는 괄호가 아니면 -1이다. */
function linkTail(line, stop) {
  const tail = /(?:\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\)))?\s*\)/y;
  tail.lastIndex = stop;
  return tail.test(line) ? tail.lastIndex : -1;
}

/**
 * 꺾쇠로 닫지 않은 외부 주소의 끝을 줄 전체에서 한 번에 구한다. 키는 ]( 와 공백 뒤 첫 글자의 위치다.
 * 주소는 공백이나 짝이 없는 닫는 괄호, 줄 끝에서 끝난다(end). segment는 주소의 마지막 구분자 뒤, next는 이 링크가 닫힌 위치(linkTail)다.
 * 닫히지 않은 링크가 이어지면 여러 주소의 끝이 같다. 주소마다 끝까지 훑으면 길이의 제곱이 걸린다.
 */
function destinationEnds(line) {
  const ends = new Map();
  const open = [];
  let depth = 0;
  // 안쪽 주소부터 count개를 at에서 끝낸다.
  const close = (count, at) => {
    const next = count ? linkTail(line, at) : -1;
    for (const item of open.splice(open.length - count)) Object.assign(item, { end: at, next });
  };
  for (let at = 0; at < line.length; at++) {
    const c = line[at];
    if (c === '\\' && /[()\\]/.test(line[at + 1])) { at++; continue; }
    if (/\s/.test(c)) close(open.length, at);
    // 주소 중간의 [글][정의]나 [글](값)은 폴더 이름일 수 있다. 괄호 안의 구분자는 뒷 링크에 속할 수 있다.
    if ((c === '/' || c === '\\') && open.at(-1)?.depth === depth) open.at(-1).segment = at + 1;
    if (c === ')' && open.at(-1)?.depth === depth) close(1, at);
    if (c === ')') depth--;
    if (c !== '(') continue;
    depth++;
    if (line[at - 1] !== ']') continue;
    if (/\s/.test(line[at + 1])) close(open.length, at + 1);
    while (/\s/.test(line[at + 1])) at++;
    const item = { depth, segment: at + 1 };
    open.push(item);
    ends.set(at + 1, item);
  }
  close(open.length, line.length);
  return ends;
}

/**
 * 외부 주소를 첫 괄호나 공백에서 자르면 다른 파일을 task.md로 오인하거나 질의가 링크 밖 ID로 남는다.
 * 꺾쇠 안은 닫는 꺾쇠까지, 나머지는 짝이 맞는 괄호를 지나 목적지 끝까지 읽는다.
 * 돌려주는 함수에는 한 줄의 주소 시작 위치를 앞에서부터 차례로 넘긴다. 주소마다 줄을 다시 훑지 않도록 앞에서 찾은 위치를 이어 쓴다.
 */
function externalDestinations(line, definitions) {
  // 지금 주소부터 처음 나오는 >와 ?·#의 위치다. 없으면 줄 끝이다.
  const following = pattern => {
    let at = -1;
    return start => {
      if (at < start) { pattern.lastIndex = start; at = pattern.exec(line)?.index ?? line.length; }
      return at;
    };
  };
  const angleAfter = following(/>/g), queryAfter = following(/[?#]/g);
  let ends;
  return start => {
    const angled = line[start - 1] === '<';
    const angleEnd = angled ? angleAfter(start) : line.length;
    if (angleEnd < line.length && !line.slice(start, angleEnd).includes('<')) {
      // 꺾쇠가 닫혔으면 바깥 괄호의 유무와 관계없이 주소의 끝을 안다.
      const next = linkTail(line, angleEnd + 1);
      return { raw: line.slice(start, angleEnd), next: next < 0 ? angleEnd + 1 : next };
    }
    ends ??= destinationEnds(line);
    const { end, segment, next } = ends.get(angled ? start - 1 : start);
    // 닫는 괄호가 빠졌을 때 같은 줄의 다음 링크까지 삼키지 않는다.
    if (next >= 0) return { raw: line.slice(start, end), next };

    // 닫히지 않은 주소에 바로 붙은 독립 링크만 다시 읽는다.
    // 질의·조각 내부는 재검색하지 않고, 참조식은 실제 정의가 있어야 한다.
    const address = line.slice(0, Math.min(queryAfter(start), end));
    const label = /\[((?:[^[\]]|\[[^[\]]*\])*)\](?:\[([^\]]*)\])?/y;
    for (let at = address.indexOf('[', start); at >= 0; at = address.indexOf('[', at)) {
      label.lastIndex = at;
      const m = label.exec(line);
      if (!m) { at++; continue; }
      const after = line[label.lastIndex];
      // 구분자가 링크 글이나 참조 이름 안에 있을 수 있다. 앞 경로에서 끝난 후보만 제외한다.
      if (label.lastIndex >= segment && (after === '(' || (after !== '=' && definitions.has(referenceLabel(m[2] || m[1]))))) {
        return { raw: line.slice(start, at), next: at };
      }
      at = label.lastIndex;
    }
    return { raw: line.slice(start, end), next: end };
  };
}

/** 선행 선언의 인라인 링크를 읽고, 링크 밖의 글만 돌려준다. */
function readInlineDeclarations(line, head, add, definitions) {
  const re = new RegExp(head, 'gd');
  const searched = linkSearchText(line);
  const destination = externalDestinations(line, definitions);
  let rest = '', at = 0, match;
  while ((match = re.exec(searched))) {
    let raw = match.at(-1), next;
    if (externalAddress(raw)) ({ raw, next } = destination(match.indices.at(-1)[0]));
    // 찾는 글이 )로 끝나므로 대상 뒤에는 늘 )가 있다.
    else next = searched.indexOf(')', re.lastIndex) + 1;
    add(raw, match.length === 3 ? match[1] : '');
    rest += line.slice(at, match.index) + ' ';
    at = re.lastIndex = next;
  }
  return rest + line.slice(at);
}

/** 선행 선언에서만 외부 task.md를 풀지 못한 링크로 남긴다. 실제 대상은 열지 않고 근거에도 주소·질의 원문을 넣지 않는다. */
function externalTaskLink(raw) {
  const address = raw.split(/[?#]/, 1)[0].replaceAll('\\', '/');
  const scheme = linkScheme.exec(address)?.[0] ?? '';
  const rest = address.slice(scheme.length);
  const prefix = rest.startsWith('//') ? '//' : rest.startsWith('/') ? '/' : '';
  // // 뒤의 호스트 이름 자체가 task.md인 경우는 경로가 없다.
  if (prefix === '//' && !rest.includes('/', 2)) return null;
  if (rest.slice(rest.lastIndexOf('/') + 1) !== 'task.md') return null;
  return { raw: `${scheme}${prefix}…/task.md`, broken: true, external: true };
}

const docDefinitions = new WeakMap();
/** 문서 어딘가의 참조 정의들이다. 옛 Depends On 줄마다 문서 전체를 다시 읽지 않도록 문서마다 한 번만 모은다. */
function definitionsOf(doc) {
  if (docDefinitions.has(doc)) return docDefinitions.get(doc);
  const definitions = new Map();
  for (const line of [...[...doc.plain].map(index => doc.lines[index]), ...doc.tails.values()]) {
    const match = declarationDefinition(line);
    if (match && !definitions.has(referenceLabel(match[1]))) definitions.set(referenceLabel(match[1]), match[2]);
  }
  docDefinitions.set(doc, definitions);
  return definitions;
}

/**
 * 선행 선언 줄들의 링크다. 인라인 링크, 줄 안의 참조 정의, 문서 어딘가의 정의를 쓰는 참조식 링크를 모두 푼다.
 * links는 {target, text(링크 글)}이고, text는 링크를 지운 나머지 글이다. 외부 task.md를 제외한 스킴·절대 경로 링크와 문서 안 앵커의 글은 나머지 글로 둔다.
 */
function declarationTargets(doc, lines, fromDir) {
  const definitions = definitionsOf(doc);
  const links = [];
  const outside = [];
  const add = (raw, text) => {
    const target = linkTarget(raw, fromDir) ?? externalTaskLink(raw);
    if (target) links.push({ target, text });
    else outside.push(text);
  };
  for (const line of lines) {
    const definition = declarationDefinition(line);
    if (definition) {
      add(definition[2], definition[1]);
      outside.push(line.slice(definition[0].length));
      continue;
    }
    let rest = readInlineDeclarations(line, fullLinkHead, add, definitions);
    // 대괄호가 더 깊어 위 꼴로 못 읽은 링크도 대상은 푼다. 그 링크 글은 나머지 글로 남는다.
    rest = readInlineDeclarations(rest, linkHead, add, definitions);
    // [글][라벨], [라벨][], [라벨] 참조식 링크다. 정의가 없으면 링크가 아니다.
    // 마지막 ] 뒤에는 링크가 없다. 그 뒤까지 찾으면 닫히지 않은 [마다 줄 끝까지 훑어 길이의 제곱이 걸린다.
    const last = rest.lastIndexOf(']') + 1;
    outside.push(rest.slice(0, last).replace(/\[([^\]]*)\](?:\[([^\]]*)\])?/g, (whole, first, second) => {
      const label = referenceLabel(second || first);
      if (!label || !definitions.has(label)) return whole;
      add(definitions.get(label), first);
      return ' ';
    }) + rest.slice(last));
  }
  return { links, text: outside.join('\n') };
}

/** task.md 글에서 키·Revision·상태와 절을 읽는다. 필요한 값이 정확히 하나씩이 아니거나 펜스·주석이 닫히지 않으면 null이다. */
function parseTask(text) {
  const doc = markdownDoc(text);
  if (!doc) return null;
  const metadata = doc.headings.filter(heading => heading.level === 2 && heading.title === 'Metadata');
  if (metadata.length !== 1) return null;
  const metaLines = sectionLines(doc, metadata[0]).slice(1);
  const field = name => {
    const found = metaLines.filter(line => line.startsWith(`- ${name}:`));
    return found.length === 1 ? found[0].slice(name.length + 3).trim() : null;
  };
  const key = { planId: field('Plan ID'), phaseId: field('Phase ID'), taskId: field('Task ID') };
  const revision = field('Blueprint Revision');
  const statuses = doc.headings.filter(heading => heading.level === 2 && /^Status:/.test(heading.title));
  if (!isTaskKey(key) || !/^[1-9]\d{0,8}$/.test(revision ?? '') || statuses.length !== 1) return null;
  const status = statuses[0].title.slice('Status:'.length).trim();
  return { doc, key, revision: Number(revision), status,
    dependsOn: metaLines.filter(line => /^- depends on:/i.test(line)).map(line => line.replace(/^- depends on:/i, '')) };
}

/** 근거에 쓰는 프로젝트 기준 `/` 구분 상대 경로다. 폴더는 `/`로 끝낸다. */
const shownPath = (memory, file, folder = false) =>
  path.relative(path.dirname(memory), file).split(path.sep).join('/') + (folder ? '/' : '');

/** 같은 Phase 폴더 바로 아래 task.md들의 키다. 키를 읽을 수 없는 항목(unreadable)이 하나라도 있으면 키가 하나뿐임을 확인할 수 없다. */
function phaseTasks(memory, planId, phaseId, cache) {
  const folder = path.join(memory, 'phases', planId, phaseId);
  if (cache.phases.has(folder)) return cache.phases.get(folder);
  const result = { folder, missing: false, unreadable: [], tasks: [] };
  cache.phases.set(folder, result);
  try { rejectLinks(folder); }
  catch { result.unreadable.push(shownPath(memory, folder, true)); return result; }
  let entries;
  try { entries = fs.readdirSync(folder, { withFileTypes: true }); }
  catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) result.missing = true;
    else result.unreadable.push(shownPath(memory, folder, true));
    return result;
  }
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const dir = path.join(folder, entry.name);
    if (entry.isSymbolicLink()) { result.unreadable.push(shownPath(memory, dir)); continue; }
    if (!entry.isDirectory()) continue;
    const file = path.join(dir, 'task.md');
    let stat;
    try { stat = lstat(file); }
    catch { result.unreadable.push(shownPath(memory, file)); continue; }
    if (!stat) continue;
    const bytes = isCanonical(dir) ? readSourceBytes(file, taskFileLimit) : null;
    const text = bytes && sourceText(bytes);
    const parsed = text == null ? null : parseTask(text);
    if (!parsed) { result.unreadable.push(shownPath(memory, file)); continue; }
    result.tasks.push({ dir, ...parsed, recordSHA256: digest(bytes) });
  }
  return result;
}

/**
 * Task 키에 맞는 Task 폴더를 찾는다. 경로를 조립해 믿지 않고 Phase 폴더 바로 아래 task.md의 Metadata로 확인한다.
 * 찾지 못하면 reason과 근거 경로(paths)다.
 */
function locateTask(memory, key, cache) {
  if (relativeParts(key.planId)?.length !== 1 || relativeParts(key.phaseId)?.length !== 1) return { reason: 'task-not-found', paths: [] };
  const phase = phaseTasks(memory, key.planId, key.phaseId, cache);
  if (phase.missing) return { reason: 'task-not-found', paths: [shownPath(memory, phase.folder, true)] };
  const found = phase.tasks.filter(task => sameTask(task.key, key));
  if (found.length > 1) return { reason: 'task-ambiguous', paths: found.map(task => shownPath(memory, path.join(task.dir, 'task.md'))) };
  // 읽을 수 없는 task.md가 같은 키일 수 있어 하나뿐임을 확인할 수 없다.
  if (phase.unreadable.length) return { reason: 'task-unreadable', paths: phase.unreadable };
  return found.length ? { task: found[0] } : { reason: 'task-not-found', paths: [shownPath(memory, phase.folder, true)] };
}

// 없음 표시다. 체크박스(`[ ]`)는 없음이 아니다.
const noneMarker = /^\s*(?:[-*+]\s+)?(?:\[\]|없음|none)(?![\p{L}\p{N}_])/iu;
// 한국어 조사가 바로 붙는 표기(`T08과`)와 소문자 표기도 Task ID로 읽는다. 영숫자가 이어지면 다른 낱말이다.
const taskIdToken = /(?<![A-Za-z0-9_-])(?:P\d{2}-)?T\d{2,}(?![A-Za-z0-9_])/gi;
/** 링크 글의 Task ID가 그 링크로 풀린 Task를 가리키는지다. `P01-T02`는 Task ID와 같아야 하고, `T02`는 Task ID의 끝 번호와 같아야 한다. */
const idMatches = (token, key) => token.includes('-') ? key.taskId.toLowerCase() === token.toLowerCase()
  : key.taskId.toLowerCase() === token.toLowerCase() || key.taskId.toLowerCase().endsWith('-' + token.toLowerCase());

/**
 * 선행 선언을 푼다. Dependencies 절의 task.md 링크마다 그 Task의 키와 상태다.
 * 풀지 못한 선언은 missing 근거로 남긴다: 절 없음·중복, 폴더·phase.md 링크, phases 밖 task.md, 링크 글의 ID가 그 링크의 Task와 다름,
 * 링크 밖의 Task ID(어느 Plan·Phase의 Task인지 정할 수 없으므로 자기 자신 언급도 포함), 옛 Depends On의 링크 밖 ID와 Dependencies에 없는 링크.
 */
function predecessorsOf(memory, task, cache) {
  const missing = [];
  const headings = task.doc.headings.filter(item => item.level === 2 && item.title === 'Dependencies');
  if (headings.length !== 1) return { missing: [headings.length ? 'section:duplicate' : 'section:missing'], list: [] };
  const phases = path.join(memory, 'phases');
  const list = [];
  const resolve = target => {
    if (target.broken) { missing.push(`link:${shown(target.raw)}`); return null; }
    const isTask = path.basename(target.file) === 'task.md';
    if (!insideFolder(phases, target.file)) {
      if (isTask) missing.push(`link:${shown(target.raw)}`);
      return null;
    }
    if (!isTask) { missing.push(`link:${shown(target.raw)}`); return null; }
    let parsed = cache.tasks.get(target.file);
    if (parsed === undefined) {
      const text = readSource(target.file, taskFileLimit);
      parsed = text === null ? null : parseTask(text);
      cache.tasks.set(target.file, parsed);
    }
    // 링크한 task.md는 그 키로 찾은 Task 폴더 하나와 같아야 한다. 키가 겹치거나 다른 폴더면 어느 Task인지 정할 수 없다.
    const located = parsed && locateTask(memory, parsed.key, cache);
    if (!located?.task || path.relative(located.task.dir, path.dirname(target.file)) !== '') {
      missing.push(`link:${shown(target.raw)}`);
      return null;
    }
    return parsed;
  };
  const read = (lines, label) => {
    const { links, text } = declarationTargets(task.doc, lines, task.dir);
    const keys = [];
    for (const link of links) {
      const before = missing.length;
      const parsed = resolve(link.target);
      // 링크 글의 Task ID는 그 링크로 풀린 Task를 가리켜야 한다. 링크를 풀지 못해 근거를 이미 남겼으면 더하지 않는다.
      for (const match of link.text.matchAll(taskIdToken)) {
        if (parsed ? !idMatches(match[0], parsed.key) : missing.length === before) missing.push(label ?? `id:${match[0]}`);
      }
      if (!parsed) continue;
      keys.push(parsed.key);
      if (!label && !list.some(item => sameTask(item.key, parsed.key))) list.push({ key: parsed.key, status: parsed.status });
    }
    // 링크 밖의 Task ID는 어느 Plan·Phase의 Task인지 정할 수 없다. 풀린 선행과 번호가 같아도 대조하지 않고 보류한다.
    for (const match of text.matchAll(taskIdToken)) missing.push(label ?? `id:${match[0]}`);
    return keys;
  };
  const body = plainBody(task.doc, headings[0]);
  read(body);
  // 풀린 선행도, 풀지 못한 선언도, 없음 표시도 없는 절은 선언이 없는 것이다.
  if (!list.length && !missing.length && !body.some(line => noneMarker.test(line))) missing.push('section:no-entry');
  // 옛 Metadata의 Depends On은 Dependencies로 풀린 선행과 맞아야 한다.
  for (const value of task.dependsOn) {
    if (noneMarker.test(value)) {
      // 빈 링크 글 []도 없음 표시로 시작한다. 외부 task.md 선언만은 건너뛰지 않는다.
      for (const { target } of declarationTargets(task.doc, [value], task.dir).links) {
        if (target.external) resolve(target);
      }
      continue;
    }
    const keys = read([value], 'metadata:Depends On');
    // Depends On의 링크도 Dependencies로 풀린 선행이어야 한다.
    if (keys.some(key => !list.some(item => sameTask(item.key, key)))) missing.push('metadata:Depends On');
  }
  return { missing, list };
}

const docAnchors = new WeakMap();
/** GitHub 방식 제목 앵커다. 같은 앵커가 겹치면 -1, -2를 붙인다(Task 기록 검사와 같은 규칙). */
function headingAnchors(doc) {
  if (docAnchors.has(doc)) return docAnchors.get(doc);
  const anchors = new Map();
  const next = new Map();
  for (const heading of doc.headings) {
    const base = heading.title.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '').replace(/\s/g, '-');
    let anchor = base;
    while (anchors.has(anchor)) {
      const suffix = (next.get(base) ?? 0) + 1;
      next.set(base, suffix);
      anchor = base + '-' + suffix;
    }
    anchors.set(anchor, heading);
  }
  docAnchors.set(doc, anchors);
  return anchors;
}

function sourceDoc(file, cache, single = false) {
  if (!cache.docs.has(file)) {
    const bytes = readSourceBytes(file, sourceLimit, single);
    const text = bytes && sourceText(bytes);
    cache.docs.set(file, text === null ? null : markdownDoc(text));
  }
  return cache.docs.get(file);
}

/** 표 한 줄의 칸이다. 표 줄이 아니면 null이다. 이스케이프한 `\|`는 칸을 나누지 않는다. */
function tableCells(line) {
  const text = line.trim();
  if (!text.startsWith('|')) return null;
  const values = [];
  let cell = '';
  for (let index = 1; index < text.length; index++) {
    if (text[index] === '\\' && text[index + 1] === '|') { cell += '\\|'; index++; continue; }
    if (text[index] === '|') { values.push(cell.trim()); cell = ''; continue; }
    cell += text[index];
  }
  if (cell.trim()) values.push(cell.trim());
  return values;
}

/** Workflow 표는 Stage·Applicability 두 열만 남긴다. 판정 줄·상태·근거는 실행 기록이라 넣지 않는다. */
function workflowLines(doc, heading) {
  const lines = sectionLines(doc, heading);
  const cells = tableCells;
  const start = lines.findIndex(line => {
    const header = cells(line);
    return header && header[0] === 'Stage' && header[1] === 'Applicability';
  });
  if (start < 0) return null;
  const result = [lines[0]];
  for (let index = start; index < lines.length; index++) {
    const row = cells(lines[index]);
    if (!row) break;
    if (index === start + 1 && row.every(cell => /^:?-+:?$/.test(cell))) continue;
    if (row.length < 2) return null;
    result.push(`| ${row[0]} | ${row[1]} |`);
  }
  return result;
}

// 같은 번호는 한 결정 문서 안에서만 유일하다. 옛 문서에 ID 필드가 없으면 파일명과 실제 제목을 사용한다.
const decisionIndexes = new WeakMap();
function matchesDecision(doc, heading, item, id) {
  if (!decisionIndexes.has(doc)) {
    const items = new Map();
    const ids = [];
    for (const h of doc.headings) {
      if (h.level !== 2) continue;
      const key = /^(D\d{2,})(?=[. \t]|$)/.exec(h.title)?.[1];
      if (key) items.set(key, items.has(key) ? null : h);
    }
    const firstItem = doc.headings.find(h => h.level === 2 && /^D\d{2,}\b/.test(h.title));
    for (const index of doc.plain) {
      if (firstItem && index >= firstItem.index) break;
      const field = doc.lines[index].match(/^- Decision ID:(.*)$/);
      if (field) ids.push(field[1].trim());
    }
    decisionIndexes.set(doc, { items, ids });
  }
  const { items, ids } = decisionIndexes.get(doc);
  return items.get(item) === heading && (ids.length === 0 || ids.length === 1 && ids[0] === id);
}

/** 제안·재개에서는 원본, 준비에서는 실제로 전달할 사본의 같은 항목을 확인한다. */
function decisionTargets(memory, task, load) {
  const folder = path.join(memory, 'decisions');
  const { doc } = task;
  const body = title => {
    const heading = doc.headings.find(h => h.level === 2 && h.title === title);
    if (!heading) return [];
    return sectionLines(doc, heading).slice(1).map((line, offset) => {
      const index = heading.index + 1 + offset;
      return { number: index + 1, text: doc.plain.has(index) ? line : doc.tails.get(index) ?? '' };
    });
  };
  const targets = new Map();
  for (const link of decisionReferences(body('Metadata'), body('Decision Summary'))) {
    if (link.issue) return { missing: `decision:line-${link.number}:${link.issue}` };
    const target = linkTarget(link.raw, task.dir);
    if (!target) continue;
    if (target.broken) return { missing: `link:${shown(target.raw)}` };
    if (!target.anchor || !target.file.endsWith('.md') || !insideFolder(folder, target.file)) continue;
    const ref = path.relative(folder, target.file).split(path.sep).join('/') + '#' + target.anchor;
    const source = load(target.file);
    const heading = source && headingAnchors(source).get(target.anchor);
    if (!heading || link.item && !matchesDecision(source, heading, link.item, path.basename(target.file, '.md'))) {
      return { missing: `decision:${shown(ref)}` };
    }
    if (!targets.has(ref)) targets.set(ref, { source, heading });
  }
  return { targets };
}

/**
 * 계약 지문이다. 실행 계약 절, 앵커로 링크한 결정 절, 링크한 공통 검증 행, 선행 Task 키를 정해진 순서의 JSON으로 만든 SHA-256이다.
 * 대상을 찾지 못하면 {missing}에 그 근거(짧은 값)를 둔다. value는 지문을 만든 값이다(재개 판정이 항목별로 비교한다).
 */
function contractHashOf(memory, task, after, cache) {
  const { doc } = task;
  const title = doc.headings.find(heading => heading.level === 1 && doc.lines[heading.index].startsWith('# Task:'));
  if (!title) return { missing: 'title:# Task:' };
  if (doc.headings.filter(heading => heading.level === 2 && heading.title === 'Workflow').length !== 1) return { missing: 'section:Workflow' };
  const parts = [doc.lines[title.index]];
  for (const heading of doc.headings) {
    if (heading.level !== 2) continue;
    if (heading.title === 'Workflow') {
      const lines = workflowLines(doc, heading);
      if (!lines) return { missing: 'section:Workflow' };
      parts.push(...lines);
    } else if (contractSections.has(heading.title)) {
      const lines = sectionLines(doc, heading);
      parts.push(...(heading.title === 'Acceptance Criteria' ? lines.map(line => line.replace(/^(\s*[-*+] )\[[xX]\]/, '$1[ ]')) : lines));
    }
  }
  const section = name => {
    const heading = doc.headings.find(item => item.level === 2 && item.title === name);
    return heading ? sectionLines(doc, heading).slice(1) : [];
  };

  const linked = decisionTargets(memory, task, file => sourceDoc(file, cache, true));
  if (linked.missing) return { missing: linked.missing };
  const decisions = new Map();
  for (const [ref, { source, heading }] of linked.targets) decisions.set(ref, sectionLines(source, heading).join('\n'));

  const phases = path.join(memory, 'phases');
  const validation = new Map();
  for (const line of section('Validation')) {
    for (const match of line.matchAll(/\[(CV\d+)\]\(\s*<?([^()<>\s#]+)#common-validation>?\s*\)/g)) {
      let file;
      const cv = { missing: `cv:${match[1]}` };
      try { file = resolveParts(task.dir, decodeURIComponent(match[2]).split('/')); }
      catch { return cv; }
      if (path.basename(file) !== 'phase.md' || !insideFolder(phases, file)) return cv;
      const source = sourceDoc(file, cache);
      const heading = source?.headings.find(item => item.level === 2 && item.title === 'Common Validation');
      const rows = heading ? sectionLines(source, heading).filter(row => new RegExp(`^\\|\\s*${match[1]}\\s*\\|`).test(row.trim())) : [];
      if (rows.length !== 1) return cv;
      const row = rows[0].trim();
      if (validation.has(match[1]) && validation.get(match[1]) !== row) return cv;
      validation.set(match[1], row);
    }
  }
  const value = {
    version: 1,
    key: taskKeyOf(task.key),
    revision: task.revision,
    contract: parts.join('\n'),
    after: after.map(taskKeyOf).sort(keyOrder),
    decisions: [...decisions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([ref, text]) => ({ ref, text })),
    validation: [...validation].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, row]) => ({ id, row })),
  };
  return { hash: hashOf(value), value };
}

/** writes에 생성 규칙의 출력을 더한다. 입력과 겹치면 출력을 더하고, 더할 것이 없을 때까지 되풀이한다. */
function effectiveWrites(writes, rules) {
  const result = writes.map(item => ({ ...item, generated: false }));
  for (let changed = true; changed;) {
    changed = false;
    for (const rule of rules) {
      if (!rule.inputs.some(input => result.some(item => pathOverlap(item.cmp, input.cmp)))) continue;
      for (const output of rule.outputs) {
        if (result.some(item => samePath(item.text, output.text))) continue;
        result.push({ ...output, generated: true });
        changed = true;
      }
    }
  }
  return result;
}

/** 두 선언의 겹침이다. code별로 겹친 경로·계약 이름을 모은다. */
function overlapsOf(a, b) {
  const found = new Map();
  const add = (code, paths, contracts) => {
    const entry = found.get(code) ?? { paths: [], contracts: [] };
    entry.paths.push(...paths);
    entry.contracts.push(...contracts);
    found.set(code, entry);
  };
  for (const x of a.writes) for (const y of b.writes) {
    if (pathOverlap(x.cmp, y.cmp)) add(x.generated || y.generated ? 'generated' : 'writes', [x.text, y.text], []);
  }
  for (const [writes, reads] of [[a.writes, b.reads], [b.writes, a.reads]]) {
    for (const x of writes) for (const y of reads) if (pathOverlap(x.cmp, y.cmp)) add('reads', [x.text, y.text], []);
  }
  for (const x of a.contracts) for (const y of b.contracts) if (samePath(x, y)) add('contracts', [], [x, y]);
  return found;
}

/** 강하게 연결된 묶음(순환)이다. 순환에 든 노드마다 같은 순환의 노드 배열이다. 자기 자신을 선행으로 둔 것도 순환이다. */
function cyclesOf(nodes, edges) {
  const index = new Map(), low = new Map(), stack = [], onStack = new Set(), cyclic = new Map();
  let counter = 0;
  const visit = node => {
    index.set(node, counter); low.set(node, counter); counter++;
    stack.push(node); onStack.add(node);
    for (const next of edges.get(node)) {
      if (!index.has(next)) { visit(next); low.set(node, Math.min(low.get(node), low.get(next))); }
      else if (onStack.has(next)) low.set(node, Math.min(low.get(node), index.get(next)));
    }
    if (low.get(node) === index.get(node)) {
      const members = [];
      let member;
      do { member = stack.pop(); onStack.delete(member); members.push(member); } while (member !== node);
      if (members.length > 1 || edges.get(node).includes(node)) for (const item of members) cyclic.set(item, members);
    }
  };
  for (const node of nodes) if (!index.has(node)) visit(node);
  return cyclic;
}

/** 제안의 기본 작업 공간이다. 폴더는 루트 옆 `<루트 폴더 이름>.worktrees` 아래이고, ID는 batchId와 묶음의 첫 Task로 정한다. */
function proposedSpace(project, batchId, first) {
  const workspaceId = digest(Buffer.from([batchId, first.planId, first.phaseId, first.taskId].join('\0'), 'utf8')).slice(0, 32);
  return { workspaceId, role: 'worker', path: path.join(path.dirname(project), `${path.basename(project)}.worktrees`, batchId, workspaceId),
    branch: `prj/task/${batchId}/${workspaceId}`, disposable: false, autoRemove: false };
}

/** 제안 지문이다. spaces는 후보 묶음마다 제안의 공간과 Task 항목이다. 명시 분리 요청이면 placement가 더 들고, 자동 분석의 대상은 그대로다. */
const proposalHashOf = (base, batchId, placement, spaces) =>
  hashOf({ version: 1, base, batchId, ...placement === undefined ? {} : { placement }, spaces });

/** 제안 분석이다. 아무것도 쓰지 않는다. */
function analyze(project, parsed, assigned, request, base) {
  const memory = path.join(project, '.memory');
  // 한 번의 분석 안에서만 쓰는 판독 결과다. Phase 폴더, 선행 task.md, 결정·phase 문서별로 둔다.
  const cache = { phases: new Map(), tasks: new Map(), docs: new Map() };
  const { rules, entries } = parsed;
  // 배정된 Task의 쓰기에도 이번 요청의 생성 규칙을 적용한다. 같은 생성물을 다시 만드는 작업을 겹침으로 본다.
  const assignedScopes = assigned.map(task => ({ ...task, writes: effectiveWrites(task.writes, rules) }));
  for (const entry of entries) {
    const same = entries.filter(other => sameTask(other.key, entry.key));
    if (same.length > 1) holdTask(entry, 'duplicate', { values: same.map(other => `#${other.index + 1}`) });
    if (entry.writes === null) holdTask(entry, 'writes-unknown');
    if (entry.contracts === null) holdTask(entry, 'contracts-unknown');
    if (entry.integrationRequired === null) holdTask(entry, 'integration-unknown');
    const assignedTo = assigned.filter(task => sameTask(task.key, entry.key));
    if (assignedTo.length) holdTask(entry, 'already-assigned', { values: assignedTo.map(task => task.workspaceId) });
    const located = locateTask(memory, entry.key, cache);
    if (!located.task) { holdTask(entry, located.reason, { paths: located.paths }); continue; }
    entry.task = located.task;
    if (located.task.status !== 'pending') holdTask(entry, 'not-pending', { values: [shown(located.task.status)] });
    const predecessors = predecessorsOf(memory, located.task, cache);
    entry.after = predecessors.list.map(item => item.key);
    if (predecessors.missing.length) { holdTask(entry, 'after-missing', { values: predecessors.missing }); continue; }
    entry.inside = [];
    for (const item of predecessors.list) {
      const inside = entries.filter(other => sameTask(other.key, item.key));
      if (inside.length) entry.inside.push(...inside);
      else if (item.status !== 'done') holdTask(entry, 'after-pending', { keys: [item.key] });
    }
    const contract = contractHashOf(memory, located.task, entry.after, cache);
    entry.contractHash = contract.hash ?? null;
    if (contract.missing) holdTask(entry, 'contract-unreadable', { values: [contract.missing] });
  }

  const graphNodes = entries.filter(entry => entry.inside);
  const edges = new Map(graphNodes.map(entry => [entry, entry.inside.filter(other => other.inside)]));
  for (const [entry, members] of cyclesOf(graphNodes, edges)) holdTask(entry, 'cycle', { keys: members.map(member => member.key) });
  for (let changed = true; changed;) {
    changed = false;
    for (const entry of entries) {
      if (entry.holds.size || !entry.inside?.some(other => other.holds.size)) continue;
      holdTask(entry, 'after-held');
      changed = true;
    }
  }
  // 근거는 전파가 끝난 뒤 모은다. 요청 순서에 따라 나중에 보류된 선행이 빠지지 않게 한다.
  for (const entry of entries) {
    const found = entry.holds.get('after-held');
    if (found) found.keys = entry.inside.filter(other => other.holds.size).map(other => other.key);
  }

  // 선행 관계로 이어진 후보를 한 묶음으로 둔다. 묶음 안은 선행이 먼저, 그 밖에는 요청 순서다.
  const ready = entries.filter(entry => !entry.holds.size);
  const group = new Map(ready.map(entry => [entry, entry]));
  const find = entry => group.get(entry) === entry ? entry : find(group.get(entry));
  for (const entry of ready) for (const other of entry.inside) group.set(find(entry), find(other));
  const components = new Map();
  for (const entry of ready) {
    const root = find(entry);
    components.set(root, [...components.get(root) ?? [], entry]);
  }
  const streams = [...components.values()].map(members => {
    const ordered = [];
    const left = new Set(members);
    while (left.size) {
      const next = [...left].filter(entry => entry.inside.every(other => !left.has(other))).sort((a, b) => a.index - b.index)[0];
      ordered.push(next);
      left.delete(next);
    }
    const tasks = ordered.map(entry => ({ entry, writes: entry.effective }));
    // 묶음의 범위는 글자가 같은 경로·이름을 한 번만 둔다(생성 규칙으로 더해진 것은 따로 센다). 겹침 판정은 같다.
    const distinct = (items, label) => [...new Map(items.map(item => [label(item), item])).values()];
    return {
      tasks,
      first: ordered[0].index,
      scope: { writes: distinct(tasks.flatMap(item => item.writes), item => `${item.generated}\0${item.text}`),
        reads: distinct(ordered.flatMap(entry => entry.reads), item => item.text),
        contracts: distinct(ordered.flatMap(entry => entry.contracts), name => name) },
    };
  }).sort((a, b) => a.first - b.first);

  const chosen = [];
  for (const [position, stream] of streams.entries()) {
    const conflicts = [];
    for (const task of assignedScopes) {
      const found = overlapsOf(stream.scope, task);
      if (!found.size) continue;
      const all = [...found.values()];
      conflicts.push({ code: 'assigned', with: taskKeyOf(task.key), paths: sortedTexts(all.flatMap(item => item.paths)),
        contracts: sortedTexts(all.flatMap(item => item.contracts)) });
    }
    for (const other of chosen) {
      const found = overlapsOf(stream.scope, streams[other].scope);
      for (const code of conflictOrder) {
        const item = found.get(code);
        if (item) conflicts.push({ code, with: other, paths: sortedTexts(item.paths), contracts: sortedTexts(item.contracts) });
      }
    }
    stream.state = conflicts.length ? 'waiting' : 'candidate';
    stream.conflicts = conflicts;
    if (!conflicts.length) chosen.push(position);
  }

  // 자동 분석은 후보 묶음이 둘 이상일 때 제안한다. 명시 분리 요청은 하나여도 제안하지만, 고른 Task가 하나라도 보류되거나 기다리면 제안하지 않는다.
  const separate = request.placement !== undefined;
  const proposed = separate
    ? chosen.length > 0 && chosen.length === streams.length && entries.every(entry => !entry.holds.size)
    : chosen.length >= 2;
  const output = streams.map(stream => {
    const tasks = stream.tasks.map((item, order) => ({
      key: taskKeyOf(item.entry.key),
      revision: item.entry.task.revision,
      contractHash: item.entry.contractHash,
      order: order + 1,
      after: item.entry.after.map(taskKeyOf).sort(keyOrder),
      writes: sortedTexts(item.writes.map(write => write.text)),
      generated: sortedTexts(item.writes.filter(write => write.generated).map(write => write.text)),
      reads: sortedTexts(item.entry.reads.map(read => read.text)),
      contracts: sortedTexts(item.entry.contracts),
      integrationRequired: item.entry.integrationRequired,
    }));
    const space = proposed && stream.state === 'candidate' ? proposedSpace(project, request.batchId, tasks[0].key) : null;
    return { state: stream.state, tasks, conflicts: stream.conflicts, space };
  });
  const spaces = output.filter(stream => stream.space).map(stream => ({ ...stream.space, tasks: stream.tasks }));
  return {
    status: proposed ? 'proposed' : 'none',
    reason: proposed ? null : !chosen.length ? 'no-candidates' : separate ? 'incomplete-selection' : 'single-stream',
    base,
    batchId: request.batchId,
    proposalHash: proposed ? proposalHashOf(base, request.batchId, request.placement, spaces) : null,
    streams: output,
    held: entries.filter(entry => entry.holds.size).map(heldItem),
  };
}

const analysisUsage = (args, name) => args.length !== 3 || args[0] !== name || typeof args[1] !== 'string' || args[1].includes('\0') ||
  !path.isAbsolute(args[1]);
const outcomeOf = caught => caught instanceof Outcome ? caught : caught instanceof Stop ? fromStop(caught) : broken('internal');
/** 예상하지 못한 오류인지다. 도우미가 정한 사유나 운영체제 호출 실패가 아닌 것이다. 다른 오류를 사유로 바꾼 것이면 원래 오류(cause)를 본다. */
function unexpected(error) {
  while (error?.cause !== undefined) error = error.cause;
  return !(error instanceof Outcome || error instanceof Stop || systemError(error));
}

/**
 * 계획 때 병렬로 시작할 수 있는 Task 묶음이나, 사용자가 별도 워크트리로 나누어 달라고 고른 Task를 제안한다. 제안은 배정이나 승인이 아니다.
 * @param {string[]} args ['propose', 프로젝트 절대 경로, 요청 파일 절대 경로]
 */
export function propose(args) {
  const empty = { status: 'blocked', reason: null, base: null, batchId: null, proposalHash: null, streams: [], held: [] };
  try {
    if (analysisUsage(args, 'propose')) throw broken('usage');
    const project = projectPath(args[1]);
    const request = readAnalysisRequest(args[2], proposeKeys, proposeOptional);
    const parsed = checkProposeRequest(request);
    const space = analysisSpace(project);
    if (space.mode !== 'single' && space.mode !== 'root') throw blocked('not-root');
    const base = baseCommit(project, request.base);
    const assignment = space.mode === 'root' ? readAssignments(space.control, space.rootId) : { batches: [], assigned: [] };
    if (assignment.batches.includes(request.batchId)) throw invalid('request');
    return { exit: 0, result: analyze(project, parsed, assignment.assigned, request, base) };
  } catch (caught) {
    const outcome = outcomeOf(caught);
    return { exit: exitOf(outcome.status), result: { ...empty, status: outcome.status, reason: outcome.reason } };
  }
}

/**
 * 새 Task나 바뀐 Task의 선언과 루트에 배정된 Task를 대조해 다시 확인할 대상을 찾는다.
 * @param {string[]} args ['impact', 프로젝트 절대 경로, 요청 파일 절대 경로]
 */
export function impact(args) {
  const empty = { status: 'blocked', reason: null, assigned: 0, related: [] };
  try {
    if (analysisUsage(args, 'impact')) throw broken('usage');
    const project = projectPath(args[1]);
    const { rules, entries: tasks } = checkImpactRequest(readAnalysisRequest(args[2], impactKeys));
    const space = analysisSpace(project);
    if (space.mode === 'single') return { exit: 0, result: { ...empty, status: 'not-managed' } };
    if (space.mode !== 'root') throw blocked('not-root');
    const { assigned } = readAssignments(space.control, space.rootId);
    const related = [];
    for (const declared of assigned) {
      // 요청과 같은 생성 규칙을 배정 쪽 쓰기에도 적용해 실효 쓰기로 비교한다.
      const task = { ...declared, writes: effectiveWrites(declared.writes, rules) };
      const found = new Map();
      const add = (code, paths, contracts) => {
        const entry = found.get(code) ?? { paths: [], contracts: [] };
        entry.paths.push(...paths);
        entry.contracts.push(...contracts);
        found.set(code, entry);
      };
      for (const item of tasks) {
        if (item.key && sameTask(item.key, task.key)) add('same-task', [], []);
        if (item.writes === null || item.contracts === null) add('unknown-scope', [], []);
        for (const x of item.writes ?? []) {
          for (const y of task.writes) if (pathOverlap(x.cmp, y.cmp)) add('writes', [x.text, y.text], []);
          for (const y of task.reads) if (pathOverlap(x.cmp, y.cmp)) add('reads-changed', [x.text, y.text], []);
        }
        for (const x of item.reads) for (const y of task.writes) if (pathOverlap(x.cmp, y.cmp)) add('depends-on', [x.text, y.text], []);
        for (const x of item.contracts ?? []) for (const y of task.contracts) if (samePath(x, y)) add('contracts', [], [x, y]);
      }
      if (!found.size) continue;
      const reasons = impactOrder.filter(code => found.has(code)).map(code => ({ code, paths: sortedTexts(found.get(code).paths),
        contracts: sortedTexts(found.get(code).contracts) }));
      related.push({ key: task.key, workspaceId: task.workspaceId, reasons });
    }
    return { exit: 0, result: { status: 'checked', reason: null, assigned: assigned.length, related } };
  } catch (caught) {
    const outcome = outcomeOf(caught);
    return { exit: exitOf(outcome.status), result: { ...empty, status: outcome.status, reason: outcome.reason } };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 승인한 배정의 예약(worktrees.md의 Assignment). 루트와 제어 폴더가 없는 프로젝트(single)에서만 쓴다.
// 사용법: node worktrees.mjs assign <프로젝트 절대 경로> <요청 파일 절대 경로>
// 출력: JSON 하나 {"status","reason","batchId","fingerprint","generation","operation","spaces","changes"}. 기록 원문은 옮기지 않는다.
//   exit 0: ready·reserved, exit 1: busy·blocked·invalid, exit 2: error
// approval이 null이면 git()의 조회 조건 아래에서 확인만 한다.
// 승인된 배정은 쓰기 관문의 잠금·journal(kind assign)·적용 원장을 사용해 registry 끝에 하나씩
// 덧붙인다. single의 첫 배정(최초 등록)만 제어 폴더와 공통 저장소의 로컬 설정 prjMemory.repositoryId를 더 쓴다. 브랜치·워크트리·작업 폴더·
// current·Task 기록은 바꾸지 않는다. 도우미는 사용자가 실제로 승인했는지 알 수 없고, 승인 기록의 지문이 잠금 안에서 다시 계산한 지문과
// 같은지만 본다. 승인 근거·요청·기록의 의도적 위조, 관문 밖 직접 쓰기, 계약에 선언되지 않은 쓰기는 보장 밖이다.

const assignKeys = ['version', 'operationId', 'rootId', 'proposal', 'baseOid', 'proposalHash', 'spaces', 'approval'];
const assignProposalKeys = ['batchId', 'base', 'generated', 'tasks'];
const assignSpaceKeys = ['role', 'path', 'branch', 'tasks', 'disposable', 'autoRemove', 'cleanupApproval'];
const assignTaskKeys = ['key', 'revision', 'contractHash'];
const approvalKeys = ['evidence', 'fingerprint', 'checkedAt'];
const cleanupKeys = ['evidence', 'checkedAt'];
// 배정 journal의 대상 순서다(관문 처리 순서 5의 registry, 적용 원장).
const assignTargets = ['worktrees/registry.json', 'worktrees/applied.json'];
const changeOrder = ['base', 'proposal', 'held', 'waiting', 'revision', 'contract', 'table', 'path-occupied', 'path-alias', 'path-overlap',
  'branch-exists', 'branch-overlap', 'intent'];
const oidText = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const integerToken = /^(?:0|[1-9]\d{0,15})$/;
const stampPattern = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/**
 * 화면의 글자를 숨기거나 순서를 뒤집어 표를 다르게 보이게 하는 숨은 문자다(worktrees.md의 배정 요청). 제어·줄 구분·문단 구분과,
 * ZWJ(U+200D)·ZWNJ(U+200C)를 뺀 서식 문자다. ZWJ·ZWNJ는 일부 문자 체계의 정상 표기와 이모지 결합에 쓰여 받는다.
 */
const hiddenText = /[\p{Cc}\p{Zl}\p{Zp}]|(?![\u200C\u200D])\p{Cf}/u;
/** 사용자 답변에서 옮긴 근거다. 1~500자이고 숨은 문자가 없다. */
const evidenceText = value => typeof value === 'string' && value.length > 0 && [...value].length <= 500 && !hiddenText.test(value);
/** offset을 포함한 ISO 8601 시각이다(선택적 소수 초, Z 또는 ±HH:MM). 달력에 없는 날짜는 받지 않는다. */
const stampText = value => {
  const match = typeof value === 'string' && stampPattern.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return new Date(Date.UTC(year, month - 1, day)).getUTCDate() === day && !Number.isNaN(Date.parse(value));
};
/** 사용자의 승인 기록이다: 답변을 옮긴 근거, 승인한 표의 지문, 확인한 시각. */
const approvalShape = value => plainObject(value) && exactKeys(value, approvalKeys) && evidenceText(value.evidence) && isDigest(value.fingerprint) &&
  stampText(value.checkedAt);
/** 승인·정리 동의를 정해진 키 순서로 둔다. */
const approvalOf = value => value === null ? null : { evidence: value.evidence, fingerprint: value.fingerprint, checkedAt: value.checkedAt };
const cleanupOf = value => value === null ? null : { evidence: value.evidence, checkedAt: value.checkedAt };
const integrationId = batchId => digest(Buffer.from(`${batchId}\0integration`, 'utf8')).slice(0, 32);
const changed = (reason, changes) => new Outcome('blocked', reason, { changes });

/** 배정 요청 파일을 읽는다. 형식 규칙은 쓰기 요청과 같고, 중첩된 숫자(revision)도 정수 표기여야 한다. */
function readAssignRequest(file) {
  if (typeof file !== 'string' || file.includes('\0') || !path.isAbsolute(file)) throw broken('usage');
  let bytes;
  try { bytes = readPlain(file, recordLimit, () => broken('unreadable-request')); }
  catch { throw broken('unreadable-request'); }
  if (!bytes) throw broken('unreadable-request');
  const numbers = [];
  const request = parseStrict(bytes, assignKeys, numbers);
  if (!request || numbers.some(text => !integerToken.test(text))) throw invalid('request');
  return request;
}

/** 배정 요청의 형식을 확인한다. 위반이면 invalid(request)다. 아무것도 읽거나 쓰지 않는다. */
function checkAssignRequest(request, project) {
  const bad = () => invalid('request');
  const { proposal, spaces, approval } = request;
  if (!isId(request.operationId) || !isId(request.rootId) || !plainObject(proposal) || !exactKeys(proposal, assignProposalKeys, proposeOptional) ||
      typeof request.baseOid !== 'string' || !oidText.test(request.baseOid) || !isDigest(request.proposalHash)) throw bad();
  checkProposeRequest(proposal);
  if (!(approval === null || approvalShape(approval))) throw bad();
  if (!Array.isArray(spaces) || spaces.length < 2 || spaces.length > maxEntries + 1) throw bad();
  let roots = 0;
  spaces.forEach((space, index) => {
    const last = index === spaces.length - 1;
    if (!plainObject(space) || !exactKeys(space, assignSpaceKeys)) throw bad();
    const { role, tasks, disposable, autoRemove, cleanupApproval } = space;
    if (last ? role !== 'integration' : role !== 'worker' && role !== 'root') throw bad();
    // root 경로는 아래에서 프로젝트 경로와 글자 그대로 대조하므로 숨은 문자 검사를 하지 않는다. 브랜치는 공용 형식에 숨은 문자 기준을 더한다.
    if (!nativeAbsolute(space.path) || role !== 'root' && hiddenText.test(space.path) || !branchName(space.branch) ||
        hiddenText.test(space.branch) || typeof disposable !== 'boolean' || typeof autoRemove !== 'boolean') throw bad();
    if (!Array.isArray(tasks) || (last ? tasks.length !== 0 : tasks.length < 1 || tasks.length > maxEntries)) throw bad();
    for (const task of tasks) {
      if (!plainObject(task) || !exactKeys(task, assignTaskKeys) || !isTaskKey(task.key) || !Number.isSafeInteger(task.revision) ||
          task.revision < 1 || !isDigest(task.contractHash)) throw bad();
    }
    // root는 루트 작업 공간 그대로이고 정리 대상이 아니다. 명시 분리 요청의 묶음이 하나면 루트에 맡기지 않는다.
    if (role === 'root' && (++roots > 1 || space.path !== project || disposable || autoRemove ||
        proposal.placement !== undefined && spaces.length === 2)) throw bad();
    // 자동 정리는 일회용 공간에, 그 공간만의 별도 사전 동의가 있을 때만 둔다. 배정 승인의 근거를 정리 동의로 다시 쓰지 않는다.
    if (autoRemove && !disposable) throw bad();
    const consent = plainObject(cleanupApproval) && exactKeys(cleanupApproval, cleanupKeys) && evidenceText(cleanupApproval.evidence) &&
      stampText(cleanupApproval.checkedAt) && (approval === null || cleanupApproval.evidence !== approval.evidence);
    if (autoRemove ? !consent : cleanupApproval !== null) throw bad();
  });
}

/** 적용 원장의 요청 지문이다. operationId를 뺀 배정 요청 내용 전체를 정해진 키 순서의 JSON으로 만든 SHA-256이다. */
function requestFingerprint(request) {
  const { proposal } = request;
  return hashOf({
    version: 1,
    rootId: request.rootId,
    proposal: {
      batchId: proposal.batchId, base: proposal.base,
      generated: proposal.generated.map(rule => ({ inputs: rule.inputs, outputs: rule.outputs })),
      tasks: proposal.tasks.map(item => ({ key: taskKeyOf(item.key), writes: item.writes, reads: item.reads, contracts: item.contracts,
        integrationRequired: item.integrationRequired })),
      ...proposal.placement === undefined ? {} : { placement: proposal.placement },
    },
    baseOid: request.baseOid,
    proposalHash: request.proposalHash,
    spaces: request.spaces.map(space => ({ role: space.role, path: space.path, branch: space.branch,
      tasks: space.tasks.map(task => ({ key: taskKeyOf(task.key), revision: task.revision, contractHash: task.contractHash })),
      disposable: space.disposable, autoRemove: space.autoRemove, cleanupApproval: cleanupOf(space.cleanupApproval) })),
    approval: approvalOf(request.approval),
  });
}

/** 바뀐 항목을 code별로 모은다. 근거는 제안 결과의 근거와 같은 형식이다(키·경로·짧은 값, 중복 제거와 정렬). */
function changeSet() {
  const found = new Map();
  return {
    add(code, { keys = [], paths = [], values = [] } = {}) {
      const item = found.get(code) ?? { keys: [], paths: [], values: [] };
      item.keys.push(...keys);
      item.paths.push(...paths);
      item.values.push(...values);
      found.set(code, item);
    },
    list: () => changeOrder.filter(code => found.has(code)).map(code => {
      const item = found.get(code);
      const keys = [...new Map(item.keys.map(key => [JSON.stringify(taskKeyOf(key)), taskKeyOf(key)])).values()].sort(keyOrder);
      return { code, keys, paths: sortedTexts(item.paths), values: [...new Set(item.values.map(shown))].sort(valueOrder) };
    }),
  };
}

/** 다시 계산한 제안과 요청의 표를 대조한다(배정 처리 순서 4). */
function proposalChanges(result, request) {
  const changes = changeSet();
  if (result.base.oid !== request.baseOid) changes.add('base', { values: [result.base.oid] });
  if (result.status !== 'proposed' || result.proposalHash !== request.proposalHash) {
    changes.add('proposal', { values: [result.status, result.reason, result.proposalHash].filter(value => value !== null) });
  }
  const candidates = result.streams.filter(stream => stream.state === 'candidate');
  const requested = [];
  request.spaces.slice(0, -1).forEach((space, index) => space.tasks.forEach((task, position) => {
    requested.push(task.key);
    const held = result.held.find(item => sameTask(item.key, task.key));
    if (held) {
      changes.add('held', { keys: [task.key], values: held.reasons });
      return;
    }
    const stream = result.streams.find(item => item.tasks.some(other => sameTask(other.key, task.key)));
    if (!stream) {
      changes.add('table', { keys: [task.key] });
      return;
    }
    if (stream.state !== 'candidate') {
      changes.add('waiting', { keys: stream.tasks.map(other => other.key), values: stream.conflicts.map(conflict => conflict.code) });
      return;
    }
    const item = stream.tasks.find(other => sameTask(other.key, task.key));
    if (candidates.indexOf(stream) !== index || item.order !== position + 1) changes.add('table', { keys: [task.key] });
    if (item.revision !== task.revision) changes.add('revision', { keys: [task.key] });
    if (item.contractHash !== task.contractHash) changes.add('contract', { keys: [task.key] });
  }));
  // 요청 표에 없는 후보 Task(일부만 승인한 표, 더해진 묶음)다.
  for (const stream of candidates) {
    for (const item of stream.tasks) if (!requested.some(key => sameTask(key, item.key))) changes.add('table', { keys: [item.key] });
  }
  return changes.list();
}

/** 요청 표의 공간에 다시 계산한 제안의 workspaceId와 Task 항목을 붙인다. 제안 대조를 통과한 뒤에만 부른다. */
function plannedSpaces(result, request) {
  const candidates = result.streams.filter(stream => stream.state === 'candidate');
  const last = request.spaces.length - 1;
  return request.spaces.map((space, index) => ({
    workspaceId: space.role === 'root' ? request.rootId : index === last ? integrationId(request.proposal.batchId) : candidates[index].space.workspaceId,
    role: space.role,
    path: space.path,
    branch: space.branch,
    tasks: index === last ? [] : candidates[index].tasks,
    disposable: space.disposable,
    autoRemove: space.autoRemove,
    cleanupApproval: cleanupOf(space.cleanupApproval),
  }));
}

/** registry에 등록된 모든 공간의 경로·브랜치와, 참여를 끝낸 루트인지다. 형식을 읽을 수 없으면 판단할 수 없으므로 멈춘다. */
function registeredSpaces(registry) {
  const unreadable = () => blocked('assignment-unreadable');
  if (!Array.isArray(registry.batches)) throw unreadable();
  return registry.batches.flatMap(batch => {
    if (!plainObject(batch) || !Array.isArray(batch.spaces)) throw unreadable();
    return batch.spaces.map(space => {
      if (!plainObject(space) || !nativeAbsolute(space.path) || !branchName(space.branch)) throw unreadable();
      return { path: space.path, branch: space.branch, released: releasedRoot(space) };
    });
  });
}

/** a가 b 안(OS 구분자 기준 하위 경로)인지 대소문자를 무시해 본다. */
const nativeInside = (a, b) => {
  const base = b.endsWith(path.sep) ? b : b + path.sep;
  return a.toLowerCase().startsWith(base.toLowerCase()) || a.toUpperCase().startsWith(base.toUpperCase());
};
/** 같은 경로이거나 한쪽이 다른 쪽 아래면 겹친다(대소문자 무시). */
const nativeOverlap = (a, b) => samePath(a, b) || nativeInside(a, b) || nativeInside(b, a);
/** 같은 이름이거나 한쪽이 다른 쪽의 `/` 아래 이름이면 겹친다(대소문자 무시). */
const branchOverlap = (a, b) => samePath(a, b) || insidePath(a, b) || insidePath(b, a);
/**
 * 두 브랜치 이름의 폴더가 대소문자만 다르게 갈라지는지다(`Feature/a`와 `feature/b`). 대소문자를 무시하는 파일 시스템에서는 Git이 두 브랜치를 한
 * 폴더에 적어, 참조를 모을 때(pack-refs) 한쪽이 다른 폴더의 이름으로 바뀐다. 저장소를 옮길 수 있으므로 환경을 가리지 않는다. 이름을 바꿀 수 있는 새
 * 배정에서만 본다.
 */
function caseOnlyFolder(a, b) {
  const [first, second] = [a, b].map(name => name.split('/').slice(0, -1));
  const at = first.findIndex((part, index) => part !== second[index]);
  return at >= 0 && at < second.length && samePath(first[at], second[at]);
}

/**
 * 새 작업·통합 공간 경로의 문제다. 있는 구성 요소는 링크·junction이 아니고 실제 경로와 글자 그대로 같아야 한다(아니면 path-alias).
 * 경로 자체나 그 중간이 이미 있으면(중간이 폴더가 아닌 경우 포함) path-occupied다. 없는 구성 요소는 `.memory`·`.git`과 같은 이름이나,
 * Windows에서 짧은 이름 형태(`~`와 숫자)·`:`·끝의 점·공백이 든 이름이 아니어야 한다(path-alias). 조회하지 못하면 확인할 수 없어 path-alias다.
 * 뿌리도 있는 상위 폴더다. 실제 경로와 글자 그대로 같은 드라이브 뿌리여야 하고, 장치·네임스페이스·UNC 접두(`\\?\`·`\\.\`·`\\서버\`)는
 * 같은 위치를 다른 글자로 가리킬 수 있어 path-alias다.
 */
function pathProblem(target) {
  const root = path.parse(target).root;
  if (process.platform === 'win32' && root.startsWith('\\\\') || !isCanonical(root)) return 'path-alias';
  const parts = target.slice(root.length).split(path.sep).filter(Boolean);
  const aliasLike = name => reservedPart(name) || process.platform === 'win32' && (/~\d|:/.test(name) || /[. ]$/.test(name));
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    let stat;
    try { stat = lstat(current); }
    catch { return 'path-alias'; }
    if (!stat) return parts.slice(index).some(aliasLike) ? 'path-alias' : null;
    if (stat.isSymbolicLink() || !isCanonical(current)) return 'path-alias';
    if (index === parts.length - 1 || !stat.isDirectory()) return 'path-occupied';
  }
  return 'path-occupied';
}

/** 있는 가장 깊은 상위 폴더까지 실제 경로로 풀고 나머지를 이어 붙인 위치다. 실제 위치가 같은 별칭(junction·짧은 이름 등)을 찾는 데 쓴다. */
function realLocation(target) {
  const rest = [];
  for (let current = target; ; current = path.dirname(current)) {
    const real = realOrNull(current);
    if (real !== null) return path.join(real, ...rest.reverse());
    if (path.dirname(current) === current) return target;
    rest.push(path.basename(current));
  }
}

/** 지금 있는 로컬 브랜치 이름이다. */
function localBranches(project) {
  const result = git(project, ['for-each-ref', '--format=%(refname)', 'refs/heads/']);
  if (result.status !== 0) throw fail('git-error');
  if (result.stdout === '') return [];
  if (!result.stdout.endsWith('\n')) throw fail('git-error');
  return result.stdout.slice(0, -1).split('\n').map(line => {
    if (!line.startsWith('refs/heads/')) throw fail('git-error');
    return line.slice('refs/heads/'.length);
  });
}

/** 공간의 경로·브랜치를 확인한다(배정 처리 순서 5). approved면 이미 승인한 공간을 만드는 때다. 걸린 항목을 돌려준다. */
function spaceConflicts(project, commonDir, base, spaces, registered, approved = false) {
  const overlap = (a, b) => branchOverlap(a, b) || !approved && caseOnlyFolder(a, b);
  const changes = changeSet();
  const local = localBranches(project);
  // 등록된 공간 경로는 지금의 실제 위치로도 비교한다. 등록 뒤 상위 폴더가 다른 곳을 가리키게 된 별칭도 거부한다.
  const located = registered.map(item => ({ ...item, real: realLocation(item.path) }));
  spaces.forEach((space, index) => {
    const others = spaces.slice(index + 1);
    if (space.role !== 'root') {
      const problem = pathProblem(space.path);
      if (problem) changes.add(problem, { paths: [space.path] });
      for (const fixed of [project, commonDir]) if (nativeOverlap(space.path, fixed)) changes.add('path-overlap', { paths: [space.path, fixed] });
    }
    for (const other of others) if (nativeOverlap(space.path, other.path)) changes.add('path-overlap', { paths: [space.path, other.path] });
    for (const item of located) {
      if (space.role === 'root' && item.released) continue;
      if (nativeOverlap(space.path, item.path) || nativeOverlap(space.path, item.real)) changes.add('path-overlap', { paths: [space.path, item.path] });
    }
    if (overlap(space.branch, base)) changes.add('branch-overlap', { values: [space.branch, base] });
    for (const other of others) if (overlap(space.branch, other.branch)) changes.add('branch-overlap', { values: [space.branch, other.branch] });
    for (const item of registered) if (overlap(space.branch, item.branch)) changes.add('branch-overlap', { values: [space.branch, item.branch] });
    for (const name of local) if (overlap(space.branch, name)) changes.add('branch-exists', { values: [name] });
  });
  return changes.list();
}

/** Task 폴더에 커밋 의도(work/commit-intent.json)가 남았는지 본다. `work`가 링크이거나 조회하지 못하면 남은 것으로 본다. */
function hasIntent(dir) {
  try {
    const work = lstat(path.join(dir, 'work'));
    if (!work) return false;
    if (work.isSymbolicLink()) return true;
    if (!work.isDirectory()) return false;
    return lstat(path.join(dir, 'work', 'commit-intent.json')) !== null;
  } catch {
    return true;
  }
}

/** 묶음 Task 가운데 커밋 의도가 남은 Task다(배정 처리 순서 6). entries는 제안 분석이 Task 폴더를 찾은 항목이다. */
function intentChanges(entries, request) {
  const changes = changeSet();
  for (const task of request.spaces.flatMap(space => space.tasks)) {
    const entry = entries.find(item => item.task && sameTask(item.key, task.key));
    if (entry && hasIntent(entry.task.dir)) changes.add('intent', { keys: [task.key] });
  }
  return changes.list();
}

/** 최초 등록의 추적 메모리 보호다(판별과 같은 기준). 확인(ready) 전에도 한다. */
function guardMemory(project) {
  const tracked = git(project, ['ls-files', '-z', '--', ':(icase).memory']);
  if (tracked.status !== 0) throw fail('git-error');
  if (tracked.stdout !== '') throw hold('tracked-memory');
  const memory = path.join(project, '.memory');
  const memoryStat = lstat(memory, { bigint: true });
  if (memoryStat) {
    if (memoryStat.isSymbolicLink() || !directMemory(project)) throw hold('link-in-path');
    if (!memoryStat.isDirectory()) throw hold('control-incomplete');
    if (!isCanonical(memory)) throw hold('path-alias');
    const file = path.join(memory, 'project.md');
    const stat = lstat(file, { bigint: true });
    if (stat && !stat.isSymbolicLink() && !stat.ino) throw fail('unreadable-control');
    const pin = { workspace: project, top: lstat(project, { bigint: true }), memory: memoryStat, policy: { file, stat, digest: null } };
    if (stat && declaresShareException(file, stat, pin)) throw hold('share-exception');
  }
  if (!controlIgnored(project, '.memory/worktrees/registry.json')) throw hold('control-not-ignored');
}

/**
 * 기록한 배정이 이 방식(placement가 없으면 자동 분석)의 제안인지 본다. registry에는 요청 방식을 적지 않는다. 기록한 기준 커밋·Task 항목과
 * 제안의 기본 공간으로 그 방식의 제안 지문을 다시 만들어 기록한 proposalHash와 비교한다. 기록한 Task 항목이 바뀌었으면 어느 방식의 제안도
 * 아니다. 승인 때 경로나 브랜치를 바꿨어도 제안의 공간은 기본값이다.
 */
function proposedAs(project, batch, placement) {
  const spaces = batch.spaces.slice(0, -1).map(({ tasks }) => ({ ...proposedSpace(project, batch.batchId, tasks[0].key), tasks }));
  return batch.proposalHash === proposalHashOf({ ref: batch.baseRef, oid: batch.baseOid }, batch.batchId, placement, spaces);
}

/**
 * 기록한 배정이 요청과 같은지 본다(배정 처리 순서 3). 기준 브랜치·커밋, proposalHash, 승인, 공간, Task의 키·Revision·계약 지문과 순서,
 * 요청 방식과 기록한 Task 항목 전체를 대조한다. 요청 proposal의 선언(쓰기·읽기 범위 등)은 제안을 다시 계산하지 않으므로 proposalHash로만 묶인다.
 */
function sameBatch(project, batch, request) {
  const sameApproval = (a, b) => JSON.stringify(a === null ? null : plainObject(a) ? [Object.keys(a).length, approvalOf(a)] : a) ===
    JSON.stringify(b === null ? null : [Object.keys(b).length, approvalOf(b)]);
  const sameCleanup = (a, b) => JSON.stringify(a === null ? null : plainObject(a) ? [Object.keys(a).length, cleanupOf(a)] : a) ===
    JSON.stringify(b === null ? null : [Object.keys(b).length, cleanupOf(b)]);
  if (!plainObject(batch) || batch.baseRef !== `refs/heads/${request.proposal.base}` || batch.baseOid !== request.baseOid ||
      batch.proposalHash !== request.proposalHash ||
      !sameApproval(batch.approval, request.approval) || !Array.isArray(batch.spaces) || batch.spaces.length !== request.spaces.length) return false;
  const sameSpaces = request.spaces.every((space, index) => {
    const stored = batch.spaces[index];
    return plainObject(stored) && ['role', 'path', 'branch', 'disposable', 'autoRemove'].every(name => stored[name] === space[name]) &&
      Object.hasOwn(stored, 'cleanupApproval') && sameCleanup(stored.cleanupApproval, space.cleanupApproval) &&
      Array.isArray(stored.tasks) && stored.tasks.length === space.tasks.length &&
      space.tasks.every((task, position) => {
        const item = stored.tasks[position];
        return plainObject(item) && sameTask(item.key, task.key) && item.revision === task.revision && item.contractHash === task.contractHash &&
          item.order === position + 1;
      });
  });
  return sameSpaces && proposedAs(project, batch, request.proposal.placement);
}

/** 결과에 보이는 공간이다. Task는 키만 둔다. */
const shownSpaces = spaces => spaces.map(space => ({ workspaceId: space.workspaceId, role: space.role, path: space.path, branch: space.branch,
  tasks: space.tasks.map(task => taskKeyOf(task.key)), disposable: space.disposable, autoRemove: space.autoRemove }));
const reservedResult = (batch, generation) => ({ status: 'reserved', reason: null, batchId: batch.batchId,
  fingerprint: batch.approval?.fingerprint ?? null, generation, operation: null, spaces: shownSpaces(batch.spaces), changes: [] });

/**
 * 배정 처리 순서 3~7이다. 루트는 registry를, 최초 등록은 추적 메모리 보호를 먼저 본다. 같은 batchId의 같은 배정이 있거나
 * approval이 null이면 { result }(reserved·ready)다. 기록할 수 있으면 { registry, batch, commonDir }다.
 * 이 단계는 배정을 기록하지 않는다. 기준 커밋·추적 경로 등은 git()의 조회 조건을 따른다.
 */
function checkAssignment(ctx) {
  const { project, request } = ctx;
  const { proposal } = request;
  let registry = null, assigned = [], registered = [];
  if (ctx.first) guardMemory(project);
  else {
    registry = readRegistry(ctx.control);
    const { value } = registry;
    if (value.rootId !== request.rootId) throw blocked('root-changed');
    registered = registeredSpaces(value);
    const existing = value.batches.find(batch => batch.batchId === proposal.batchId);
    if (existing) {
      if (!sameBatch(project, existing, request)) throw blocked('batch-conflict');
      return { result: reservedResult(existing, value.generation) };
    }
    ({ assigned } = readAssignments(ctx.control, request.rootId));
  }
  const base = baseCommit(project, proposal.base);
  const analysis = checkProposeRequest(proposal);
  const result = analyze(project, analysis, assigned, proposal, base);
  const differences = proposalChanges(result, request);
  if (differences.length) throw changed('proposal-changed', differences);
  const spaces = plannedSpaces(result, request);
  const location = gitLocation(project);
  if (!location || location.top !== project) throw blocked('not-git-worktree');
  const conflicts = spaceConflicts(project, location.commonDir, proposal.base, spaces, registered);
  if (conflicts.length) throw changed('space-conflict', conflicts);
  const intents = intentChanges(analysis.entries, request);
  if (intents.length) throw changed('intent-unresolved', intents);
  // 지문은 approval과 공간의 state를 뺀 배정이다. 기준 커밋, Task 순서·계약 지문·쓰기 범위, 공간의 역할·경로·브랜치, 정리 선택과 동의가 든다.
  const shape = { batchId: proposal.batchId, baseRef: base.ref, baseOid: base.oid, proposalHash: request.proposalHash, spaces };
  const fingerprint = hashOf({ version: 1, rootId: request.rootId, batch: shape });
  checkRecordSize(ctx, registry, shape, location.commonDir);
  if (request.approval === null) {
    return { result: { status: 'ready', reason: null, batchId: proposal.batchId, fingerprint, generation: null, operation: null,
      spaces: shownSpaces(spaces), changes: [] } };
  }
  if (request.approval.fingerprint !== fingerprint) throw blocked('approval-mismatch');
  return { registry, batch: batchOf(shape, approvalOf(request.approval)), commonDir: location.commonDir };
}

/** 기록할 배정이다. 지문의 모양에 승인과 공간의 state(reserved)를 더한다. */
const batchOf = (shape, approval) => ({ batchId: shape.batchId, baseRef: shape.baseRef, baseOid: shape.baseOid, proposalHash: shape.proposalHash,
  approval, spaces: shape.spaces.map(space => ({ ...space, state: 'reserved' })) });

/** 크기를 잴 때 쓰는 가장 긴 승인이다. 근거 500자가 JSON에서 각 6바이트(짝 없는 서로게이트의 이스케이프)이고 시각이 가장 긴 형식이다. */
const longestApproval = { evidence: '\ud800'.repeat(500), fingerprint: '0'.repeat(64), checkedAt: '0000-01-01T00:00:00.000000000+00:00' };

/** 적용 원장에 이 요청을 더한 내용이다. 최근 ledgerLimit개만 남긴다. */
const ledgerBytesOf = (ledger, request, fingerprint) => Buffer.from(JSON.stringify({ version: 1,
  operations: [...(ledger?.value.operations ?? []), { operationId: request.operationId, fingerprint, record: null }].slice(-ledgerLimit) }) + '\n');

/**
 * 배정 처리 순서 7의 크기 확인이다. 기록할 registry나 적용 원장이 판독 한도를 넘으면 record-too-large다. registry는 generation을 가장 큰
 * 안전 정수로, 승인을 가장 긴 형태로 잡아 잰다. 그래서 승인 없는 확인과 기록이 같은 결과를 내고, 예약 뒤 관문이 generation만 올려 같은
 * 형식으로 다시 써도 한도를 넘지 않는다. 최초 등록은 저장소 ID를 32자리 값으로 잡아 저장소 ID를 쓰기 전에 잰다. 아무것도 쓰지 않는다.
 */
function checkRecordSize(ctx, registry, shape, commonDir) {
  const { project, request } = ctx;
  const batch = batchOf(shape, longestApproval);
  const generation = Number.MAX_SAFE_INTEGER;
  const value = registry
    ? { ...registry.value, generation, batches: [...registry.value.batches, batch] }
    : { version: 1, rootId: request.rootId, rootPath: project, commonDir, repositoryId: '0'.repeat(32), generation, batches: [batch] };
  const registrySize = Buffer.byteLength(JSON.stringify(value, null, 2) + '\n');
  const ledgerSize = ledgerBytesOf(registry ? readLedger(ctx.control) : null, request, requestFingerprint(request)).length;
  if (registrySize > recordLimit || ledgerSize > recordLimit) throw blocked('record-too-large');
}

/** journal이 이 배정 요청의 것인지 본다(종류·공간·대상 경로, history 없음). */
function sameAssignJournal(journal, request) {
  if (journal.kind !== 'assign' || journal.workspaceId !== request.rootId || journal.history !== null ||
      journal.targets.length !== assignTargets.length || journal.targets.some((target, index) => target.path !== assignTargets[index])) {
    throw blocked('request-mismatch');
  }
}

/**
 * 이 요청의 중단된 실행이 남긴 잠금이나 이양 기록이 있는지 본다. 있으면 이미 끝난 요청이라도 잠금을 얻어 치운다(acquire).
 * 잠금을 읽을 수 없으면 아니다(이후 잠금 획득이 판정한다).
 */
function leftByRequest(control, operationId) {
  try { return readOwner(path.join(control, 'writer.lock'), lockKeys)?.operationId === operationId || endedMarkers(control, operationId).length > 0; }
  catch { return false; }
}

/** 잠금 안에서 쓰지 않고 끝낼 때 이 실행이 남긴 것을 정리하고 잠금을 푼다(관문과 같은 정리). */
function settle(ctx, result) {
  if (!abandon(ctx)) throw broken('write-failed');
  ctx.phase = 'released';
  return result;
}

/**
 * 적용 뒤 registry를 다시 읽어 이 배정이 기록과 같은지 확인한다(배정 처리 순서 9). expected가 있으면 기록한 내용 그대로,
 * 없으면(이어 마친 journal·적용 원장) 요청과 같은지 본다. 다르면 reason으로 멈춘다.
 */
function reservedAfter(ctx, applied, expected, reason) {
  const registry = readRegistry(ctx.control).value;
  const found = Array.isArray(registry.batches)
    ? registry.batches.filter(batch => plainObject(batch) && batch.batchId === ctx.request.proposal.batchId) : [];
  const same = found.length === 1 &&
    (expected ? JSON.stringify(found[0]) === JSON.stringify(expected) : sameBatch(ctx.project, found[0], ctx.request));
  if (!same) throw blocked(reason);
  return reservedResult(found[0], applied.generation ?? registry.generation);
}

/** 최초 잠금에서 현재 실행으로 이어지는 이양 기록을 포함해 배정 교체 권한을 확인한다. */
function checkAssignmentOwner(ctx) {
  const { own, request } = ctx;
  const lock = checkOwn(own);
  const unknown = () => blocked('owner-unknown');
  if (lock.operationId !== request.operationId || lock.workspaceId !== request.rootId ||
      lock.expectedGeneration === null || hashOf(lock) !== hashOf(own.lock)) throw unknown();
  let owner = lock;
  for (const file of own.markers) {
    if (file !== path.join(own.control, 'takeover-' + owner.ownerNonce + '.json')) throw unknown();
    const marker = readOwner(file, markerKeys);
    if (!marker || marker.operationId !== request.operationId || marker.previousNonce !== owner.ownerNonce) throw unknown();
    owner = marker;
  }
  if (owner.ownerNonce !== own.nonce || owner.pid !== process.pid || owner.host !== os.hostname()) throw unknown();
}

/**
 * 같은 실행에서 거부된 교체는 아직 적용되지 않았어야 한다. registry 전체 지문에는 generation도 들어 있다.
 * 이미 반영한 대상을 건너뛰는 것은 별도 복구 진입의 applyTarget이 맡는다. 원장도 교체 전에 함께 확인한다.
 */
function checkAssignmentReplacement(ctx, journal) {
  const { memory, control, request } = ctx;
  if (hashOf(readAssignRequest(ctx.requestFile)) !== hashOf(request)) throw blocked('request-mismatch');
  if (hashOf(readJournal(control)) !== hashOf(journal)) throw blocked('journal-conflict');
  for (const target of journal.targets) {
    const file = targetPath(memory, target.path, () => blocked('external-change'));
    if (contentDigest(file, () => blocked('external-change'), recordLimit) !== target.before) throw blocked('external-change');
    const pending = pendingPath(file, request.operationId);
    if (contentDigest(pending, () => blocked('recovery-data-missing'), recordLimit) !== target.after) throw blocked('recovery-data-missing');
  }
  checkAssignmentOwner(ctx);
}

/** Windows에서 기존 배정의 registry 이름 변경이 일시적으로 거부될 때만 같은 잠금 안에서 짧게 기다린다. */
function replaceAssignmentRegistry(ctx, journal, pending, file) {
  ctx.checkAssignmentMarker = true;
  renameRetrying(pending, file, () => checkAssignmentReplacement(ctx, journal));
}

/**
 * pending을 registry로 바꾼다. Windows에서 다른 프로세스가 registry를 읽는 동안 나는 EPERM만 짧게(최대 250ms) 다시 한다.
 * 시도마다 먼저 check()로 계속해도 되는지 확인한다. 그 밖의 오류이거나 시간이 다 되면 처음 오류를 write-failed로 던진다.
 */
function renameRetrying(pending, file, check) {
  const waits = [10, 25, 50];
  let deadline = Infinity;
  let failure;
  for (let attempt = 0; ; attempt++) {
    check();
    if (performance.now() >= deadline) throw failure;
    try {
      fs.renameSync(pending, file);
      return;
    } catch (error) {
      // 최초 쓰기 오류는 내부에만 남긴다. 파일명·에러 원문은 공개 결과로 내보내지 않는다.
      failure ??= Object.assign(broken('write-failed'), { cause: error });
      if (error.code !== 'EPERM' || attempt === waits.length) throw failure;
      if (attempt === 0) deadline = performance.now() + 250;
    }
    if (performance.now() + waits[attempt] >= deadline) throw failure;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waits[attempt]);
    if (performance.now() >= deadline) throw failure;
  }
}

/** registry와 적용 원장을 관문의 처리 순서 5~7로 쓴다. 쓸 registry는 판별과 같은 기준으로 먼저 확인한다. */
function recordAssignment(ctx, value, before, ledger, fingerprint, batch) {
  const { memory, control, request, step } = ctx;
  const registryBytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const parsed = parseStrict(registryBytes, registryKeys);
  if (!parsed) throw broken('internal');
  checkRegistry(parsed);
  const ledgerBytes = ledgerBytesOf(ledger, request, fingerprint);
  // 판별·관문이 읽는 한도를 넘는 기록은 쓰지 않는다. 적용 뒤 읽지 못하면 잠금이 남고 모든 기록 쓰기가 멈추기 때문이다.
  // 처리 순서 7이 더 큰 기준으로 이미 확인했으므로 여기서 걸리지 않는다. 방어로 둔다.
  if (registryBytes.length > recordLimit || ledgerBytes.length > recordLimit) throw blocked('record-too-large');
  const items = [
    { path: assignTargets[0], before: before ? digest(before.bytes) : null, bytes: registryBytes },
    { path: assignTargets[1], before: ledger ? ledger.digest : null, bytes: ledgerBytes },
  ];
  const targets = items.map(item => ({ path: item.path, before: item.before, after: digest(item.bytes) }));
  const next = { version: 1, operationId: request.operationId, kind: 'assign', workspaceId: request.rootId, step: 'preparing', targets, history: null };
  ctx.phase = 'preparing';
  ctx.targets = targets;
  writeJournal(control, next);
  step('journal-preparing');
  for (const item of items) {
    writePending(memory, request.operationId, item.path, item.bytes, null, undefined);
    step('pending', { path: item.path });
  }
  checkOwn(ctx.own);
  writeJournal(control, { ...next, step: 'prepared' });
  step('journal-prepared');
  return reservedAfter(ctx, applyJournal(ctx, { ...next, step: 'prepared' }), batch, 'external-change');
}

/** 루트의 배정이다. 확인을 통과하고 승인이 있으면 관문의 잠금을 잡고 다시 확인한 뒤 기록한다(배정 처리 순서 3~9). */
function assignRoot(ctx) {
  const { memory, control, request } = ctx;
  // 중단된 같은 요청이 잠금이나 이양 기록을 남겼으면 읽기 전용 확인 없이 잠금으로 이어 간다. 기록이 이미 덧붙었어도 적용 원장과 잠금 해제를 마친다.
  if (!(request.approval !== null && leftByRequest(control, request.operationId))) {
    const checked = checkAssignment(ctx);
    if (checked.result) return checked.result;
  }
  const generation = readRegistry(control).value.generation;
  ctx.own = acquire(memory, control, { operationId: request.operationId, workspaceId: request.rootId, generation }, randomHex());
  ctx.step('locked', { takeover: ctx.own.takeover });
  return assignLocked(ctx);
}

/** 잠금을 잡은 뒤의 루트 배정이다. journal·적용 원장으로 같은 요청의 복구와 재실행을 가린 뒤 3~7을 다시 한다. */
function assignLocked(ctx) {
  const { project, memory, control, request } = ctx;
  const identity = inspect(['inspect', project]);
  if (identity.exit !== 0) throw identity.exit === 1 ? blocked(identity.result.reason) : broken(identity.result.reason);
  if (identity.result.mode !== 'root') throw blocked('not-root');
  const fingerprint = requestFingerprint(request);
  const lookup = () => {
    const ledger = readLedger(control);
    return { ledger, entry: ledger?.value.operations.find(item => item.operationId === request.operationId) ?? null };
  };
  const journal = readJournal(control);
  if (journal && journal.operationId === request.operationId) {
    if (journal.step === 'prepared') ctx.phase = 'prepared';
    sameAssignJournal(journal, request);
    if (journal.step === 'done') {
      const { entry } = lookup();
      if (entry && entry.fingerprint !== fingerprint) throw blocked('request-mismatch');
      ctx.phase = 'done';
      return reservedAfter(ctx, finishApplied(ctx, journal), null, 'request-mismatch');
    }
    // journal에 적힌 원래 요청을 마친다. 요청 파일이 바뀌었으면 마친 뒤의 대조가 request-mismatch로 알린다.
    if (journal.step === 'prepared') return reservedAfter(ctx, applyJournal(ctx, journal), null, 'request-mismatch');
    ctx.phase = 'preparing';
    ctx.targets = journal.targets;
    dropPendings(memory, request.operationId, journal.targets);
  } else if (journal && journal.step !== 'done') {
    throw blocked('journal-conflict');
  }
  const { ledger, entry } = lookup();
  if (entry) {
    if (entry.fingerprint !== fingerprint) throw blocked('request-mismatch');
    ctx.phase = 'done';
    return reservedAfter(ctx, finishApplied(ctx, { history: null }), null, 'external-change');
  }
  const checked = checkAssignment(ctx);
  if (checked.result) return settle(ctx, checked.result);
  const { registry, batch } = checked;
  const value = { ...registry.value, generation: registry.value.generation + 1, batches: [...registry.value.batches, batch] };
  return recordAssignment(ctx, value, registry, ledger, fingerprint, batch);
}

/**
 * 최초 등록 중인 제어 폴더에 이 요청의 항목만 있는지 본다. 이 요청의 잠금(workspaceId rootId, expectedGeneration null)이 있어야 하고,
 * 그 밖에는 이 요청의 journal·이양 기록·pending과 journal 교체용 임시 파일만 허용한다. 확인할 수 없으면 false다.
 * 나열한 뒤 확인하는 사이 폴더나 항목이 사라졌거나 잠금·이양 기록이 다른 파일로 바뀌었으면 null이다. 같은 요청의 다른 실행이 되돌리며
 * 항목을 지우는 중일 수 있으므로, 부르는 쪽이 보류 사유로 보지 않을 수 있게 false와 나눈다(false처럼 거짓 값이다). 나열하거나 읽지
 * 못한 폴더·항목이 그대로 있거나 있는지 확인할 수 없으면 false다.
 * @returns {boolean|null}
 */
function onlyOwnItems(control, request) {
  let names;
  try { names = fs.readdirSync(control); }
  catch { return vanished(control) ? null : false; }
  let locked = false;
  for (const name of names) {
    const file = path.join(control, name);
    let own;
    try { own = ownItem(control, file, name, request); }
    catch { own = false; }
    // 읽지 못한 항목이 그사이 사라졌으면 다른 실행이 지운 것이다.
    if (own === false && vanished(file)) own = null;
    if (own !== true) return own;
    if (name === 'writer.lock') locked = true;
  }
  return locked;
}

/** onlyOwnItems의 항목 하나다. 이 요청의 것이면 true, 아니면 false, 읽는 사이 다른 파일로 바뀌었으면 null이다. */
function ownItem(control, file, name, request) {
  const { operationId } = request;
  const keys = name === 'writer.lock' ? lockKeys : /^takeover-[0-9a-f]{32}\.json$/.test(name) ? markerKeys : null;
  if (keys) {
    const record = readContended(file, keys);
    if (record === changedOwner) return null;
    if (!record || record.operationId !== operationId) return false;
    return keys === markerKeys || record.workspaceId === request.rootId && record.expectedGeneration === null;
  }
  if (name === 'journal.json') {
    const journal = readJournal(control);
    return Boolean(journal) && journal.operationId === operationId && journal.kind === 'assign';
  }
  if (name === `.registry.json.${operationId}.pending` || name === `.applied.json.${operationId}.pending` ||
      /^\.journal\.json\.[0-9a-f]{32}\.tmp$/.test(name)) {
    const stat = lstat(file);
    return Boolean(stat) && !stat.isSymbolicLink() && stat.isFile();
  }
  return false;
}

/**
 * 최초 등록 임시 폴더에서 이 실행의 기록만 지우고, 빈 폴더를 지운다. 잠금은 이 실행이 잡은 nonce(넘겨받았으면 넘겨받은 잠금의 nonce)가
 * 적힌 것만 지운다. 이양 기록은 되돌림이 이름을 바꾼 제어 폴더에서 이 실행이 거치거나 만든 것이다. 거친 것은 이양할 때 같은 요청이고
 * 소유자가 끝났음을 확인했다. 이양 기록은 제어 폴더 경로에만 만들어지므로(takeover) 이름 바꾸기 뒤 임시 폴더에 같은 이름의 새 기록이
 * 생기지 않아, release처럼 그대로 지운다. 잠금은 nonce로 거르므로 같은 요청의 다른 최초 등록 실행이 이 폴더에 넣은 잠금(POSIX에서 그
 * 실행이 만든 빈 임시 폴더를 이름 바꾸기가 대체한 경우)은 남는다. 자기 이양 기록을 마지막에 지워, 그 전까지 같은 요청의 다른 실행이
 * 살아 있는 소유자를 보고 기다리게 한다. 지우지 못한 기록이 있으면 폴더도 남고, 같은 요청의 다시 실행이 소유자 종료를 확인하고 지운다.
 * @param {string} init 임시 폴더
 * @param {{lockNonce:string, markers:string[]}} own 이 실행의 잠금 nonce와 이양 기록(제어 폴더 안 경로, 거친 것 뒤에 자기 것)
 */
function dropInit(init, own) {
  try {
    const lock = path.join(init, 'writer.lock');
    if (readOwner(lock, lockKeys)?.ownerNonce === own.lockNonce) unlinkIfPresent(lock);
    for (const marker of own.markers) unlinkIfPresent(path.join(init, path.basename(marker)));
    fs.rmdirSync(init);
  } catch {
    // 같은 요청을 다시 실행하면 이 요청의 끝난 기록만 든 임시 폴더를 지우고 처음부터 한다.
  }
}

/** 이 요청의 최초 등록 임시 폴더(`.memory/.worktrees.<operationId>.init`)다. 되돌림도 제어 폴더를 이 이름으로 바꾼다. */
const initFolder = (memory, operationId) => path.join(memory, `.worktrees.${operationId}.init`);

/** 그 경로가 지금 없는지 본다. 있는지 확인할 수 없으면(lstat 오류) 있는 것으로 본다. */
function vanished(file) {
  try { return !lstat(file); }
  catch { return false; }
}

/**
 * 멈춘 같은 요청의 임시 폴더를 지운다(이름 바꾸기 전에 멈췄거나, 되돌림이 이름을 바꾼 뒤 멈춘 경우). 이 요청의 잠금·이양 기록만 들었고
 * 그 소유자가 모두 끝났을 때만이다. 지우기 직전에 각 기록의 nonce가 확인한 값 그대로인지 다시 본다. 살아 있는 소유자가 있거나 그사이
 * 기록이 바뀌거나 사라지거나 생겼으면 busy(running)다. 목록·판독·재확인 어디에서든 그사이 같은 요청의 다른 실행이 폴더까지 지웠으면
 * 그대로 진행한다. 다른 요청의 기록, 허용하지 않는 이름, 그대로 있는데 읽거나 나열할 수 없는 항목이 있으면 owner-unknown이다.
 * 빈 폴더는 잠금을 넣기 전의 실행 것일 수 있지만 지운다. 그 실행은 잠금을 넣지 못해 write-failed로 멈추거나, 이 실행이 그 자리에 폴더를
 * 다시 만든 뒤면 둘 중 먼저 잠금을 넣은 쪽만 이어 가고 다른 쪽은 busy(running)다.
 * @param {(name:string)=>void} [step] 테스트가 목록·확인·지우기 사이를 관측하는 콜백이다.
 */
function clearOwnInit(init, operationId, step) {
  const stat = lstat(init);
  if (!stat) return;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw blocked('owner-unknown');
  let names;
  try { names = fs.readdirSync(init); }
  catch {
    if (vanished(init)) return;
    throw blocked('owner-unknown');
  }
  step?.('init-listed');
  const records = [];
  for (const name of names) {
    const keys = name === 'writer.lock' ? lockKeys : /^takeover-[0-9a-f]{32}\.json$/.test(name) ? markerKeys : null;
    if (!keys) throw blocked('owner-unknown');
    const file = path.join(init, name);
    const record = readContended(file, keys);
    // 확인 사이에 사라졌거나 바뀌었으면 같은 요청의 다른 실행이 정리하는 중이다.
    if (!record || record === changedOwner) {
      if (vanished(init)) return;
      throw busy('running', operationId);
    }
    if (record.operationId !== operationId) throw blocked('owner-unknown');
    records.push({ file, keys, nonce: record.ownerNonce, state: ownerState(record) });
  }
  if (records.some(item => item.state !== 'ended')) throw busy('running', operationId);
  step?.('init-checked');
  for (const { file, keys, nonce } of records) {
    let again = null;
    try { again = readOwner(file, keys); }
    catch { again = null; }
    if (!again && vanished(init)) return;
    if (again?.ownerNonce !== nonce) throw busy('running', operationId);
    unlinkIfPresent(file);
  }
  step?.('init-cleared');
  try { fs.rmdirSync(init); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error.code === 'ENOTEMPTY' || error.code === 'EEXIST' ? busy('running', operationId) : broken('write-failed');
  }
}

/**
 * 공통 저장소의 로컬 설정에 저장소 ID를 더하거나(add) 이 실행이 더한 값만 지운다(drop). 기존 값은 바꾸지 않는다.
 * 설정 파일이 있으면 링크가 아닌 일반 파일이어야 한다.
 */
function configRepositoryId(project, commonDir, action, value) {
  const stat = gitStat(path.join(commonDir, 'config'));
  if (stat && !stat.isFile()) throw fail('git-error');
  const args = action === 'add' ? ['config', '--local', '--add', 'prjMemory.repositoryId', value]
    : ['config', '--local', '--fixed-value', '--unset', 'prjMemory.repositoryId', value];
  if (runGit(project, args).status !== 0) throw fail('git-error');
}

/**
 * 최초 등록의 저장소 ID다(최초 등록 4). 형식이 맞는 값이 하나면 그 값을 쓴다. 없으면 새 값을 더하고 다시 읽어 그 값 하나인지 확인한다.
 * 그사이 다른 값이 생겼으면 이 실행이 더한 값만 지우고 멈춘다. 값이 여럿이거나 형식이 틀리면 repository-id다.
 */
function ensureRepositoryId(project, commonDir) {
  const values = repositoryIds(project, commonDir);
  if (values.length === 1 && isId(values[0])) return values[0];
  if (values.length) throw blocked('repository-id');
  const value = randomHex();
  configRepositoryId(project, commonDir, 'add', value);
  const again = repositoryIds(project, commonDir);
  if (again.length === 1 && again[0] === value) return value;
  if (again.includes(value)) configRepositoryId(project, commonDir, 'drop', value);
  throw blocked('repository-id');
}

/**
 * single의 첫 배정이다(최초 등록). 확인을 통과하고 승인이 있으면 `.memory/.worktrees.<operationId>.init`에 잠금을 만들고
 * 그 폴더 이름을 `.memory/worktrees`로 바꿔 제어 폴더와 잠금을 함께 만든다.
 */
function firstRegistration(ctx) {
  const { memory, request, step } = ctx;
  ctx.first = true;
  const checked = checkAssignment(ctx);
  if (checked.result) return checked.result;
  const control = path.join(memory, 'worktrees');
  const init = initFolder(memory, request.operationId);
  try { fs.mkdirSync(init); }
  catch (error) { throw error.code === 'EEXIST' ? busy('running', request.operationId) : broken('write-failed'); }
  const nonce = randomHex();
  const lock = { version: 1, operationId: request.operationId, workspaceId: request.rootId, ownerNonce: nonce, createdAt: stampOf(new Date()),
    expectedGeneration: null, pid: process.pid, host: os.hostname() };
  try {
    if (!publish(memory, path.join(init, 'writer.lock'), lock)) throw busy('running', request.operationId);
    step('init-created');
    // 다른 요청이 먼저 제어 폴더를 만들었으면 바꾸지 않는다. 다시 실행하면 그때의 판별로 진행한다.
    if (lstat(control)) throw busy('held', request.operationId);
    try { fs.renameSync(init, control); }
    catch { throw lstat(control) ? busy('held', request.operationId) : broken('write-failed'); }
  } catch (caught) {
    dropInit(init, { lockNonce: nonce, markers: [] });
    throw caught;
  }
  ctx.control = control;
  ctx.own = { control, lockNonce: nonce, nonce, markers: [], mine: null, takeover: false };
  step('locked', { takeover: false });
  return firstLocked(ctx);
}

/**
 * `.memory`가 링크가 아닌 폴더이고 실제 경로가 공간 안인지 다시 본다(controlFolder의 앞 두 확인과 같은 기준). 확인할 수 없으면 false다.
 * 최초 등록 재실행의 제어 폴더 재확인이 멈췄을 때, 이것이 참일 때만 그 아래(제어 폴더가 사라졌는지)를 조회한다.
 */
function memoryInside(workspace) {
  try {
    const stat = lstat(path.join(workspace, '.memory'));
    return Boolean(stat) && !stat.isSymbolicLink() && stat.isDirectory() && directMemory(workspace);
  } catch {
    return false;
  }
}

/** 그 경로 항목의 장치·파일 번호다. 없으면 null, 확인할 수 없으면 undefined다. */
function entryMark(file) {
  try {
    const stat = lstat(file, { bigint: true });
    return stat ? `${stat.dev}:${stat.ino}` : null;
  } catch {
    return undefined;
  }
}

/** 최초 등록 재실행이 항목 확인 전후로 대조하는 기록이다. 같은 요청의 실행이 앞으로 가며 만들거나 바꿔 쓴다. */
const forwardMarks = control => ['applied.json', 'journal.json'].map(name => entryMark(path.join(control, name)));

/**
 * 같은 요청의 다른 실행이 앞으로 간 흔적이 있는지 본다(최초 등록 재실행의 항목 확인이 거짓일 때). 확인할 수 없는 것은 흔적으로 보지 않는다.
 * - 현재 registry.json이 일반 파일이고 identity.json이 없으면 진행한 흔적으로 본다. 판별 중 project.md가 폴더로 바뀌는 등의 경합을
 *   제외하면, identity.json 없이 controlFile 확인에서 control-incomplete가 됐을 때 registry.json은 없거나 일반 파일이 아니었다.
 *   identity.json이 있으면 판별 전부터 registry.json이 있었을 수 있어 그 존재만으로는 진행한 흔적으로 보지 않는다.
 * - 항목을 확인하는 사이 applied.json·journal.json이 생기거나 사라지거나 다른 파일로 바뀌었으면 true다.
 * @param {(string|null|undefined)[]} before 항목 확인 전의 forwardMarks
 */
function movedOn(control, before) {
  try {
    if (lstat(path.join(control, 'registry.json'))?.isFile() && !lstat(path.join(control, 'identity.json'))) return true;
  } catch {
    // 확인할 수 없으면 흔적이 아니다.
  }
  const after = forwardMarks(control);
  return before.some((mark, index) => mark !== undefined && after[index] !== undefined && mark !== after[index]);
}

/** 다시 읽은 잠금이 처음 읽은 잠금(lock)과 다른지 본다. 사라졌거나 다른 기록으로 바뀌었으면 true, 읽을 수 없거나 형식이 다르면 null이다. */
function lockMoved(control, lock) {
  let record;
  try { record = readContended(path.join(control, 'writer.lock'), lockKeys); }
  catch { return null; }
  return !record || record === changedOwner || record.ownerNonce !== lock.ownerNonce ? true : record;
}

/**
 * 같은 요청 잠금의 소유자 종료가 확인되지 않는지 본다(acquire·takeover와 같은 기준, 쓰지 않는다).
 * - 잠금을 다시 읽어 처음 읽은 잠금(lock)과 같으면 그 소유자를 본다. 끝났으면 그 nonce의 이양 기록 소유자를 takeover처럼 64개까지 차례로 본다.
 * - 다시 읽는 사이 잠금이 사라졌거나 다른 기록으로 바뀌었거나 이양 기록이 다른 파일로 바뀌었으면 정상 경합이므로 true다. 이어 갈 이양
 *   기록이 없을 때도 잠금을 한 번 더 읽어, 그사이 잠금이 풀렸거나 바뀌었으면(넘겨받은 실행이 끝나며 정리함) true다.
 * - 그대로인데 읽을 수 없거나 형식이 다르거나, 다른 요청의 잠금이거나 사슬이 맞지 않거나, 이어 갈 이양 기록 없이 소유자 종료가
 *   확인되거나, 64개 모두 끝났으면 false다.
 */
function ownerRunning(control, lock, request) {
  const record = lockMoved(control, lock);
  if (record === null) return false;
  if (record === true) return true;
  if (record.operationId !== request.operationId) return false;
  if (ownerState(record) !== 'ended') return true;
  let dead = record.ownerNonce;
  for (let depth = 0; depth < 64; depth++) {
    let marker;
    try { marker = readContended(path.join(control, `takeover-${dead}.json`), markerKeys); }
    catch { return false; }
    if (marker === changedOwner) return true;
    if (!marker) return lockMoved(control, lock) === true;
    if (marker.operationId !== request.operationId || marker.previousNonce !== dead) return false;
    if (ownerState(marker) !== 'ended') return true;
    dead = marker.ownerNonce;
  }
  return false;
}

/**
 * 판별이 control-incomplete일 때다. 제어 폴더에 이 요청의 최초 등록 항목만 있으면 관문과 같은 규칙(같은 operationId, 소유자 종료 확인,
 * 이양 기록)으로 이어 간다. 다른 요청의 최초 등록 잠금이면 승인 여부와 관계없이 busy(held·interrupted), 그 밖에는 보류다.
 * - 판별 뒤 제어 폴더를 다시 확인하거나 잠금을 읽거나 항목을 확인하는 사이 제어 폴더나 항목이 사라졌거나 잠금·이양 기록이 다른 파일로
 *   바뀌었으면, 대개 같은 요청의 다른 실행이 되돌리는 중이므로(다른 요청의 되돌림일 수도 있다) 아무것도 쓰지 않고 busy(running)다.
 * - 승인 없는 확인은 항목을 확인하지 않는다. 그래서 같은 요청 경합의 busy(running)는 제어 폴더를 다시 확인하거나 잠금을 읽는 사이의 경우뿐이다.
 *   다른 요청의 최초 등록 잠금이면 위와 같이 busy(held·interrupted)이고, 그 밖에는 보류다.
 * - 제어 폴더를 다시 확인하다 멈췄을 때 `.memory`가 링크이거나 실제 경로가 공간 밖이면(다시 확인할 수 없는 경우 포함) 그 아래(다른
 *   프로젝트일 수 있는 경로)를 조회하지 않고 보류다.
 * - 확인하거나 읽지 못한 제어 폴더·잠금이 그대로 있거나 있는지 확인할 수 없으면 보류다. 제어 폴더가 그대로인데 잠금이 없어도 보류다.
 * - 항목 확인이 거짓이어도, 같은 요청의 다른 실행이 앞으로 간 흔적(movedOn)이 있고 소유자 종료가 확인되지 않으면(ownerRunning) 그
 *   실행이 이어 가는 중이므로 busy(running)다. 흔적이 없으면(다른 요청의 기록, 형식이 다르거나 그대로인데 읽을 수 없는 항목) 보류다.
 *   identity.json이 있으면(일반 파일이 아닌 항목) 판별 전부터 있던 registry.json은 흔적이 아니다.
 * 넘겨받기 전에, 되돌림이 제어 폴더 이름을 바꿀 자리에 남은 이 요청의 임시 폴더(같은 요청의 다른 최초 등록 실행이 만든 뒤 멈춤)를
 * 같은 기준으로 지운다. 남겨 두면 되돌림의 이름 바꾸기가 실패를 되풀이한다.
 */
function resumeIncomplete(ctx) {
  const { project, memory, request } = ctx;
  let control = null;
  try { control = controlFolder(project); }
  catch {
    // 확인하는 사이(실제 경로 확인 등) 제어 폴더가 사라졌으면 아래와 같다. 그대로 있거나 있는지 확인할 수 없으면 보류다.
    // `.memory`가 링크이거나 공간 밖이면 그 아래를 조회하지 않는다.
    if (memoryInside(project) && vanished(path.join(memory, 'worktrees'))) throw busy('running', request.operationId);
    throw blocked('control-incomplete');
  }
  // 판별 뒤 제어 폴더가 사라졌으면 대개 같은 요청의 다른 실행이 되돌리며 이름을 바꾼 것이다(다른 요청의 되돌림일 수도 있다).
  if (!control) throw busy('running', request.operationId);
  let lock = null;
  try { lock = readContended(path.join(control, 'writer.lock'), lockKeys); }
  catch { lock = null; }
  // 읽는 사이 잠금이 다른 파일로 바뀌었거나 제어 폴더째 사라졌으면 마찬가지다.
  if (lock === changedOwner || !lock && vanished(control)) throw busy('running', request.operationId);
  if (lock && lock.expectedGeneration === null && lock.operationId !== request.operationId) {
    throw ownerState(lock) === 'ended' ? busy('interrupted', lock.operationId) : busy('held', request.operationId);
  }
  if (!lock || request.approval === null) throw blocked('control-incomplete');
  const before = forwardMarks(control);
  const own = onlyOwnItems(control, request);
  if (own === null) throw busy('running', request.operationId);
  if (!own) {
    // 같은 요청의 살아 있는 실행이 앞으로 가는 중이면(registry·적용 원장을 쓰거나 journal을 바꿔 씀) 항목 확인이 거짓일 수 있다.
    if (movedOn(control, before) && ownerRunning(control, lock, request)) throw busy('running', request.operationId);
    throw blocked('control-incomplete');
  }
  clearOwnInit(initFolder(memory, request.operationId), request.operationId, ctx.step);
  ctx.first = true;
  ctx.control = control;
  ctx.own = acquire(memory, control, { operationId: request.operationId, workspaceId: request.rootId, generation: null }, randomHex(), true);
  ctx.step('locked', { takeover: ctx.own.takeover });
  return firstLocked(ctx);
}

/** 최초 등록의 잠금 뒤 처리다(최초 등록 3~5). journal이 있으면 그 단계에 따라 이어 간다. */
function firstLocked(ctx) {
  const { project, memory, control, request } = ctx;
  if (!onlyOwnItems(control, request)) throw blocked('control-incomplete');
  const journal = readJournal(control);
  if (journal) {
    sameAssignJournal(journal, request);
    if (journal.step !== 'preparing') {
      // 대상을 바꾸기 시작한 journal이다. 적힌 대로 마치며, registry가 사라졌으면 복구 자료 소실로 멈춘다.
      ctx.phase = 'prepared';
      return reservedAfter(ctx, applyJournal(ctx, { ...journal, step: 'prepared' }), null, 'request-mismatch');
    }
    ctx.phase = 'preparing';
    ctx.targets = journal.targets;
    dropPendings(memory, request.operationId, journal.targets);
  }
  const checked = checkAssignment(ctx);
  if (checked.result) return checked.result;
  const repositoryId = ensureRepositoryId(project, checked.commonDir);
  ctx.step('repository-id');
  const value = { version: 1, rootId: request.rootId, rootPath: project, commonDir: checked.commonDir, repositoryId, generation: 0,
    batches: [checked.batch] };
  return recordAssignment(ctx, value, null, null, requestFingerprint(request), checked.batch);
}

/**
 * 최초 등록이 registry를 바꾸기 전에 멈출 때의 정리다. 제어 폴더에 이 요청의 항목만 있으면 원래 상태(single)로 돌린다.
 * pending·임시 파일을 지우고 journal을 지운 뒤, 잠금과 이양 기록만 남은 제어 폴더를 이 요청의 임시 폴더 이름으로 바꿔 한 번에
 * 제어 폴더를 없앤다. 그다음 자기 잠금, 거친 이양 기록, 임시 폴더를 지운다. 어느 지점에서 멈춰도 남는 것은 이 요청의 기록이 든 제어 폴더
 * (같은 요청이 이어 감)나 임시 폴더(같은 요청이 소유자 종료를 확인하고 지움)뿐이다. 다른 항목이 있거나 대상을 바꾸기 시작한 journal이
 * 있으면 지우지 않고 잠금을 남긴다. 이름 바꿀 자리에 이 요청의 임시 폴더가 남아 있으면 이름 바꾸기가 실패할 수 있다(Windows는 빈
 * 폴더도, POSIX는 잠금이 든 폴더). 그러면 잠금을 남기고 false(write-failed)다. 같은 요청의 다시 실행은 넘겨받기 전에 그 폴더를
 * 지운다(resumeIncomplete).
 */
function abandonFirst(ctx) {
  const { own, control, memory, request } = ctx;
  if (!own) return true;
  if (ctx.phase === 'prepared') {
    leave(own);
    return true;
  }
  if (ctx.phase === 'done' || ctx.phase === 'released') return ctx.phase === 'released';
  try {
    checkOwn(own);
    let journal;
    try { journal = readJournal(control); }
    catch { journal = { step: 'prepared' }; }
    if (!onlyOwnItems(control, request) || journal && journal.step !== 'preparing') {
      leave(own);
      return true;
    }
    // journal이 먼저 사라지면 남은 pending을 다시 실행이 정리하지 못해(배타 생성 실패) 한 번 더 멈추므로 journal을 마지막에 지운다.
    // 이양 기록은 이름 바꾸기 뒤 임시 폴더에서 지운다. 그 전에 지우면 같은 요청의 다른 실행이 새 이양 기록을 만들고, 그 기록이 임시 폴더로
    // 옮겨져 이후 같은 요청이 이어 가지 못한다. 남겨 두면 그 실행은 살아 있는 이양 기록을 보고 기다린다(busy running).
    const names = fs.readdirSync(control).filter(name => name !== 'writer.lock' && !name.startsWith('takeover-'))
      .sort((a, b) => (a === 'journal.json') - (b === 'journal.json'));
    for (const name of names) {
      unlinkIfPresent(path.join(control, name));
      ctx.step('cleared', { path: name });
    }
    ctx.step('releasing');
    const init = initFolder(memory, request.operationId);
    fs.renameSync(control, init);
    ctx.phase = 'released';
    ctx.step('control-removed');
    dropInit(init, own);
    ctx.step('released');
    return true;
  } catch {
    leave(own);
    return false;
  }
}

/**
 * 사용자가 승인한 제안의 후보 묶음 전체를 루트 registry에 배정 하나로 예약한다(worktrees.md의 Assignment).
 * approval이 null이면 worktrees.md의 ‘Git 조회 전제’를 확인한 뒤 읽기만 한다.
 * 예약은 실행 권한이 아니며 브랜치·워크트리·current·Task 기록을 바꾸지 않는다.
 * @param {string[]} args ['assign', 프로젝트 절대 경로, 요청 파일 절대 경로]
 * @param {{onStep?:(name:string, detail?:object)=>void}} [hooks] 테스트가 단계 경계를 관측하거나 중단하려고 넘기는 콜백이다.
 */
export function assign(args, hooks = {}) {
  const step = (name, detail) => hooks.onStep?.(name, detail);
  const ctx = { step, phase: 'checking', own: null, root: true, first: false, now: new Date(), journalKind: 'assign' };
  let batchId = null;
  try {
    if (analysisUsage(args, 'assign')) throw broken('usage');
    ctx.project = projectPath(args[1]);
    ctx.memory = path.join(ctx.project, '.memory');
    ctx.requestFile = args[2];
    const request = readAssignRequest(ctx.requestFile);
    checkAssignRequest(request, ctx.project);
    batchId = request.proposal.batchId;
    ctx.request = request;
    const identity = inspect(['inspect', ctx.project]);
    let result;
    // 승인한 요청은 멈춘 자기 최초 등록 임시 폴더를 먼저 지운다. 그사이 다른 요청이 루트를 만들었어도 같다. 확인(approval null)은 지우지 않는다.
    if (identity.exit === 0 && ['single', 'root'].includes(identity.result.mode) && request.approval !== null) {
      clearOwnInit(initFolder(ctx.memory, request.operationId), request.operationId, step);
    }
    if (identity.exit === 0) {
      if (identity.result.mode === 'single') result = firstRegistration(ctx);
      else if (identity.result.mode !== 'root') throw blocked('not-root');
      else {
        ctx.control = path.join(ctx.memory, 'worktrees');
        result = assignRoot(ctx);
      }
    } else if (identity.result.reason === 'control-incomplete') {
      result = resumeIncomplete(ctx);
    } else {
      throw identity.exit === 1 ? blocked(identity.result.reason) : broken(identity.result.reason);
    }
    return { exit: 0, result };
  } catch (caught) {
    let outcome = outcomeOf(caught);
    if (ctx.phase === 'done') {
      // 적용은 끝났고 잠금 해제만 못 했다. 같은 요청을 다시 실행하면 reserved로 끝난다.
      leave(ctx.own);
      if (outcome.status !== 'blocked') outcome = broken('write-failed');
    } else if (!(ctx.first ? abandonFirst(ctx) : abandon(ctx))) {
      outcome = broken('write-failed');
    }
    const { operation = null, changes = [] } = outcome.extra;
    return { exit: exitOf(outcome.status), result: { status: outcome.status, reason: outcome.reason, batchId, fingerprint: null, generation: null,
      operation, spaces: [], changes } };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 예약한 공간의 준비(worktrees.md의 Provision). 루트에서만 쓴다.
// 사용법: node worktrees.mjs provision <프로젝트 절대 경로> <요청 파일 절대 경로>
// 출력: JSON 하나 {"status","reason","batchId","generation","operation","spaces","changes"}. 기록 원문은 옮기지 않는다.
//   exit 0: prepared, exit 1: busy·blocked·invalid, exit 2: error
// 준비하는 동안 루트의 쓰기 잠금을 잡고, registry의 공간 state만 관문과 같은 journal(kind provision)로 바꾼다. 적용 원장은 쓰지 않는다.
// 쓰는 곳은 승인한 경로의 새 워크트리와 새 브랜치, 그 안의 새 `.memory`와 그것을 만드는 임시 폴더, 루트 registry, 루트가 참여하면 루트의
// 작업 브랜치 생성과 전환뿐이다. Git 명령에는 사용자가 직접 실행할 때와 같이 저장소 설정(훅·필터 포함)이 적용된다. 기록·Git 관리 정보·
// 설정의 의도적 위조, 관문 밖 직접 쓰기, 준비 중 사용자가 그 경로·브랜치에서 직접 하는 작업, 옮기는 기록의 내용 정확성은 보장 밖이다.

const provisionKeys = ['version', 'operationId', 'batchId', 'fingerprint'];
const provisionTarget = 'worktrees/registry.json';
// removing·removed는 정리(Cleanup 절)만 쓴다. removed는 제거를 확인한 공간이고 준비가 다시 만들지 않는다.
const spaceStates = ['reserved', 'preparing', 'prepared', 'removing', 'removed', 'releasing', 'released'];
/** 정리로 제거했거나 참여를 끝낸 공간인지다. 그 Task의 결과는 루트에 남긴 사본(results)으로 읽는다. */
const endedSpace = space => space.state === 'removed' || releasedRoot(space);
const commitPolicies = ['auto', 'none', 'check_only'];
// 새 `.memory`에 옮기는 루트 기록의 맨 위 폴더다.
const seedTops = ['phases', 'plans', 'decisions'];

/** 준비 요청 파일을 읽는다. 형식 규칙은 쓰기 요청과 같다. */
function readProvisionRequest(file) {
  if (typeof file !== 'string' || file.includes('\0') || !path.isAbsolute(file)) throw broken('usage');
  let bytes;
  try { bytes = readPlain(file, recordLimit, () => broken('unreadable-request')); }
  catch { throw broken('unreadable-request'); }
  if (!bytes) throw broken('unreadable-request');
  const numbers = [];
  const request = parseStrict(bytes, provisionKeys, numbers);
  if (!request || numbers.some(text => !integerToken.test(text)) || !isId(request.operationId) || !isId(request.batchId) ||
      !isDigest(request.fingerprint)) throw invalid('request');
  return request;
}

/**
 * 준비·통합·반영의 Git 쓰기 명령이다. 시간 제한 없이 끝날 때까지 기다린다(전체 checkout과 사용자 설정의 훅·필터가 이 안에서 돈다).
 * 성공하면 true다. 실패(실행 오류 포함)는 준비에서 그 공간의 create-failed, 통합과 반영에서 그 묶음의 candidate-failed다.
 */
function gitWrite(cwd, args, reflogAction) {
  try { return runGit(cwd, args, undefined, null, reflogAction).status === 0; }
  catch { return false; }
}

/** 리비전의 커밋 ID다. 없거나 커밋이 아니면 null이다. */
function commitOf(project, revision) {
  const result = git(project, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`]);
  if (result.status !== 0) return null;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})\n$/.test(result.stdout)) throw fail('git-error');
  return result.stdout.slice(0, -1);
}

/**
 * Git 작업 목록의 경로·HEAD·브랜치다. 판독 규칙은 listedWorktrees와 같다. raw는 구분자만 바꾼 경로, path는 축약이 필요 없는 절대 경로일 때만
 * 그 값(아니면 null)이다. 브랜치는 `refs/heads/` 아래가 아니면(detached 포함) null이다.
 */
function worktreeEntries(project) {
  const result = git(project, ['worktree', 'list', '--porcelain', '-z']);
  if (result.status !== 0) throw fail('git-error');
  const text = result.stdout;
  if (!text.endsWith('\0\0')) throw fail('git-error');
  const records = text.slice(0, -2).split('\0\0');
  if (records.some(record => !record.startsWith('worktree '))) throw fail('git-error');
  return records.map(record => {
    const fields = record.split('\0');
    const raw = nativeSeparators(fields[0].slice('worktree '.length));
    const head = fields.find(field => field.startsWith('HEAD '))?.slice('HEAD '.length) ?? null;
    const ref = fields.find(field => field.startsWith('branch '))?.slice('branch '.length) ?? null;
    return { raw, path: nativeAbsolute(raw) ? raw : null, head, branch: ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null };
  });
}

const trackedStatusArgs = ['status', '--porcelain=v1', '-z', '--untracked-files=no'];

/** 추적 파일의 변경·staged 변경·병합 충돌이 없으면 true다. */
function trackedClean(cwd) {
  const result = git(cwd, trackedStatusArgs);
  if (result.status !== 0 || result.hasDiagnostics) throw fail('git-error');
  return result.stdout === '';
}

/**
 * 중단된 worker 공간의 추적 파일 상태다(공간별 판정의 preparing). trackedClean과 같은 판독이다. 변경이 없으면 true다.
 * 통합은 무시되지 않는 새 파일까지 보는 인자를 넘긴다.
 * 변경·표준 오류 진단·출력 한도 초과·0이 아닌 exit·신호 종료는 false이고, 그 공간은 space-changed다.
 * ENOBUFS 외의 실행 오류(시작 실패·시간 제한 초과 등)는 준비 처리 순서 6(공간별 판정)에서 실행 전체가 git-error로 끝난다.
 */
function interruptedClean(cwd, args = trackedStatusArgs) {
  const result = spawnGit(cwd, args, undefined, gitTimeout);
  if (result.error && result.error.code !== 'ENOBUFS') throw fail('git-error');
  return !result.error && result.status === 0 && result.stdout.length === 0 && result.stderr.length === 0;
}

/** 경로들이 모두 Git ignore 대상인지 본다. controlIgnored와 같은 판독을 한 번의 Git 실행으로 한다. */
function allIgnored(cwd, files) {
  const result = git(cwd, ['check-ignore', '-v', '-n', '-z', '--no-index', '--stdin'], files.map(file => file + '\0').join(''));
  if (result.hasDiagnostics || (result.status !== 0 && result.status !== 1)) throw fail('git-error');
  const fields = result.stdout.split('\0');
  if (fields.length !== files.length * 4 + 1 || fields.at(-1) !== '') throw fail('git-error');
  let ignored = true;
  for (const [index, file] of files.entries()) {
    const [source, line, pattern, name] = fields.slice(index * 4, index * 4 + 4);
    if (name !== file) throw fail('git-error');
    if (!source && !line && !pattern) {
      ignored = false;
      continue;
    }
    if (!source || !line || !pattern || result.status !== 0) throw fail('git-error');
    if (pattern.startsWith('!')) ignored = false;
  }
  return ignored;
}

/** 조회할 수 없으면 있는 것으로 본다. */
const presentOrUnknown = file => {
  try { return lstat(file) !== null; }
  catch { return true; }
};

/** registry 사본에서 한 배정의 공간 state를 바꾸고 generation을 1 올린다. states는 공간 순서 → state다. */
const withStates = (value, batchId, states) => ({ ...value, generation: value.generation + 1,
  batches: value.batches.map(batch => batch.batchId !== batchId ? batch
    : { ...batch, spaces: batch.spaces.map((space, index) => states.has(index) ? { ...space, state: states.get(index) } : space) }) });

/**
 * 준비할 배정을 찾고 승인을 확인한다(준비 처리 순서 4). 지문은 배정이 계산한 그대로, 공간의 state와 approval을 뺀 배정이다.
 * 지문이 맞은 뒤 준비가 쓰는 값의 형식을 확인한다. 맞지 않으면 assignment-unreadable이다.
 */
function provisionBatch(value, request, rootId) {
  const unreadable = () => blocked('assignment-unreadable');
  if (value.rootId !== rootId || !Array.isArray(value.batches)) throw unreadable();
  const batch = value.batches.find(item => plainObject(item) && item.batchId === request.batchId);
  if (!batch) throw blocked('batch-not-found');
  if (!plainObject(batch.approval) || batch.approval.fingerprint !== request.fingerprint) throw blocked('approval-mismatch');
  if (!Array.isArray(batch.spaces) || batch.spaces.some(space => !plainObject(space))) throw unreadable();
  const shape = { batchId: batch.batchId, baseRef: batch.baseRef, baseOid: batch.baseOid, proposalHash: batch.proposalHash,
    spaces: batch.spaces.map(space => Object.fromEntries(Object.entries(space).filter(([name]) => name !== 'state'))) };
  if (hashOf({ version: 1, rootId, batch: shape }) !== batch.approval.fingerprint) throw blocked('assignment-changed');
  const base = typeof batch.baseRef === 'string' && batch.baseRef.startsWith('refs/heads/') ? batch.baseRef.slice('refs/heads/'.length) : null;
  if (!base || !branchName(base) || typeof batch.baseOid !== 'string' || !oidText.test(batch.baseOid)) throw unreadable();
  for (const space of batch.spaces) {
    const integration = space.role === 'integration';
    if (!Array.isArray(space.tasks) || (integration ? space.tasks.length !== 0 : space.tasks.length === 0)) throw unreadable();
    for (const task of space.tasks) {
      if (!plainObject(task) || !isTaskKey(task.key) || !Number.isSafeInteger(task.revision) || !Number.isSafeInteger(task.order) ||
          !isDigest(task.contractHash) || !Array.isArray(task.after) || !task.after.every(isTaskKey)) throw unreadable();
    }
  }
  return { batch, base };
}

/** 준비 처리 순서 5다. baseOid가 커밋이고 기준 브랜치가 그 커밋이거나 그 자손을 가리켜야 한다. */
function checkBase(project, batch) {
  const tip = commitOf(project, batch.baseRef);
  if (!tip || commitOf(project, batch.baseOid) !== batch.baseOid) throw blocked('base-changed');
  const contains = git(project, ['merge-base', '--is-ancestor', batch.baseOid, tip]);
  if (contains.status === 1) throw blocked('base-changed');
  if (contains.status !== 0) throw fail('git-error');
}

/** order 순서의 공간 Task다. */
const orderedTasks = space => [...space.tasks].sort((a, b) => a.order - b.order);

/** task.md 절의 `- 이름:` 줄 값들이다(펜스·주석 밖). 절이 없으면 빈 목록이다. */
function taskFieldValues(task, section, name) {
  const heading = task.doc.headings.find(item => item.level === 2 && item.title === section);
  if (!heading) return [];
  return plainBody(task.doc, heading).filter(line => line.startsWith(`- ${name}:`)).map(line => line.slice(name.length + 3).trim());
}

/** task.md 절의 `- 이름:` 줄 값이다. 정확히 한 줄이 아니면 null이다. */
function taskField(task, section, name) {
  const found = taskFieldValues(task, section, name);
  return found.length === 1 ? found[0] : null;
}

/** Progress의 Resume Stage다. 그 Task의 Workflow 표에 있는 단계 이름일 때만 값이고, 아니면 null이다. */
function resumeStage(task) {
  const value = taskField(task, 'Progress', 'Resume Stage');
  const heading = task.doc.headings.find(item => item.level === 2 && item.title === 'Workflow');
  const rows = heading ? workflowLines(task.doc, heading) : null;
  const stages = rows ? rows.slice(1).map(row => row.split('|')[1].trim()) : [];
  return value !== null && stages.includes(value) ? value : null;
}

/** Metadata의 Commit Policy다. 줄이 없으면 기본 auto이고, 둘 이상이거나 정해진 값으로 시작하지 않으면 null이다(값 뒤의 설명은 둔다). */
function commitPolicy(task) {
  const values = taskFieldValues(task, 'Metadata', 'Commit Policy');
  if (!values.length) return 'auto';
  if (values.length > 1) return null;
  const [value] = values;
  const match = /^([a-z_]+)(?![A-Za-z0-9_])/i.exec(value);
  const policy = match?.[1].toLowerCase();
  return commitPolicies.includes(policy) ? policy : null;
}

/** 공간의 첫 Task가 기다리는 묶음 밖 선행이다. 루트에서 찾지 못하거나 done이 아니면 기다린다. */
function waitingOf(env, space, first) {
  return first.after.filter(key => {
    if (space.tasks.some(task => sameTask(task.key, key))) return false;
    const found = locateTask(env.memory, key, env.cache);
    return !found.task || found.task.status !== 'done';
  });
}

/** Markdown 링크 대상의 경로 구성 요소다. 링크를 끊는 글자만 퍼센트 인코딩한다. */
const linkPart = part => part.replace(/[%\s()<>[\]#?]/gu, char => [...Buffer.from(char, 'utf8')]
  .map(byte => '%' + byte.toString(16).toUpperCase().padStart(2, '0')).join(''));

/** 새 공간의 current.md다(templates.md의 Current 형식). */
function seedCurrent(env, plan, first, task, stage, policy, order, waiting) {
  const link = file => './' + path.relative(env.memory, file).split(path.sep).map(linkPart).join('/');
  const label = text => text.replace(/[\\[\]]/g, '\\$&');
  const id = key => key.taskId;
  const next = waiting.length ? `선행 Task가 루트에서 done이 되기를 기다린다: ${waiting.map(id).join(', ')}. 그 뒤 ${id(first.key)}를 시작한다.`
    : stage ? `${id(first.key)}를 ${stage} 단계부터 실행한다.`
      : `${id(first.key)}의 task.md Workflow에서 첫 적용 단계를 확인해 실행한다.`;
  return [
    '# Current Context', '',
    '## Active Plan', '', `[${label(first.key.planId)}](${link(plan)})`, '',
    '## Active Phase', '', `[${label(first.key.phaseId)}](${link(path.join(path.dirname(task.dir), 'phase.md'))})`, '',
    '## Active Task', '', waiting.length ? '없음' : `[${label(first.key.taskId)}](${link(path.join(task.dir, 'task.md'))})`, '',
    '## Active Stage', '', `- ${!waiting.length && stage ? stage : '없음'}`, '',
    '## Status', '', '- Task Status: pending', '- Blocker: 없음', `- Commit Policy: ${policy}`, '',
    '## Last Completed Task', '', '없음', '',
    '## Next Step', '', `${next} 이 공간이 맡은 Task 순서: ${order.map(id).join(' → ')}.`, '',
  ].join('\n');
}

/** 놓을 신원 파일의 내용이다. */
const seedIdentity = (env, batch, space) => Buffer.from(JSON.stringify({ version: 1, rootId: env.rootId, rootPath: env.project,
  batchId: batch.batchId, workspaceId: space.workspaceId, role: space.role }, null, 2) + '\n');

/** 통합 공간의 `.memory`에 둘 파일이다. 이 공간에서는 Task를 실행하지 않으므로 신원과, 활성 Task가 없는 current.md뿐이다. */
const integrationSeed = (env, batch, space) => new Map([
  ['worktrees/identity.json', seedIdentity(env, batch, space)],
  ['current.md', Buffer.from(['# Current Context', '', '## Active Plan', '', '없음', '', '## Active Phase', '', '없음', '', '## Active Task', '', '없음', '',
    '## Active Stage', '', '- 없음', '', '## Status', '', '- Task Status: 없음', '- Blocker: 없음', '- Commit Policy: none', '',
    '## Last Completed Task', '', '없음', '',
    '## Next Step', '', '통합 전용 공간이다. 여기서 Task를 실행하거나 커밋하지 않는다. 통합은 루트나 작업 공간에서 시작한다.', ''].join('\n'))],
]);

/**
 * 새 worker 공간의 `.memory`에 둘 파일이다(worktrees.md의 새 공간의 기록). 루트 기록만 읽는다. 옮길 파일을 읽을 수 없거나 Task 폴더·
 * Plan 파일을 하나로 찾지 못하면 seed-unreadable이다. 결과의 files는 `.memory` 기준 상대 경로 → 내용이다.
 */
function buildSeed(env, batch, space) {
  if (space.role === 'integration') return integrationSeed(env, batch, space);
  const { memory, cache } = env;
  const bad = () => blocked('seed-unreadable');
  const copied = new Map();
  const add = (file, single = false) => {
    const relative = path.relative(memory, file).split(path.sep).join('/');
    if (!insideFolder(memory, file) || !seedTops.includes(relative.split('/')[0])) throw bad();
    if (copied.has(relative)) return copied.get(relative);
    let bytes;
    try {
      rejectLinks(path.dirname(file));
      bytes = readPlain(file, sourceLimit, bad, single);
    } catch { throw bad(); }
    if (!bytes || sourceText(bytes) === null || !isCanonical(file)) throw bad();
    copied.set(relative, bytes);
    return bytes;
  };
  const copiedDecisions = new Map();
  const decisionDoc = file => {
    if (!copiedDecisions.has(file)) copiedDecisions.set(file, markdownDoc(sourceText(add(file, true))));
    return copiedDecisions.get(file);
  };
  const folderMarkdown = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { throw bad(); }
    for (const entry of entries) if (entry.name.endsWith('.md') && !entry.isDirectory()) add(path.join(dir, entry.name));
  };
  const planFile = planId => {
    if (cache.plans.has(planId)) return cache.plans.get(planId);
    const folder = path.join(memory, 'plans');
    let entries;
    try {
      rejectLinks(folder);
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch { throw bad(); }
    const found = [];
    for (const entry of entries) {
      if (!entry.name.endsWith('.md') || entry.isDirectory()) continue;
      const file = path.join(folder, entry.name);
      let bytes;
      try { bytes = readPlain(file, sourceLimit, bad); }
      catch { throw bad(); }
      if (bytes && planIdOf(bytes) === planId) found.push(file);
    }
    if (found.length !== 1) throw bad();
    cache.plans.set(planId, found[0]);
    return found[0];
  };
  const tasks = orderedTasks(space);
  const located = tasks.map(item => {
    const found = locateTask(memory, item.key, cache);
    if (!found.task) throw bad();
    return found.task;
  });
  located.forEach((task, index) => {
    folderMarkdown(task.dir);
    add(path.join(path.dirname(task.dir), 'phase.md'));
    add(planFile(task.key.planId));
    if (decisionTargets(memory, task, decisionDoc).missing) throw bad();
    for (const key of tasks[index].after) {
      if (tasks.some(other => sameTask(other.key, key))) continue;
      const found = locateTask(memory, key, cache);
      if (!found.task) throw bad();
      folderMarkdown(found.task.dir);
    }
  });
  const first = tasks[0];
  const policy = commitPolicy(located[0]);
  if (policy === null) throw bad();
  const stage = resumeStage(located[0]);
  const ordered = [...copied].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const record = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const files = new Map(ordered);
  files.set('worktrees/identity.json', seedIdentity(env, batch, space));
  files.set('worktrees/seed.json', record({ version: 1, batchId: batch.batchId, workspaceId: space.workspaceId, baseOid: batch.baseOid,
    tasks: tasks.map(task => ({ key: taskKeyOf(task.key), revision: task.revision, contractHash: task.contractHash })),
    files: ordered.map(([relative, bytes]) => ({ path: relative, sha256: digest(bytes) })) }));
  files.set('current.md', Buffer.from(seedCurrent(env, planFile(first.key.planId), first, located[0], stage, policy, tasks.map(task => task.key),
    waitingOf(env, space, first))));
  return files;
}

/** worker 공간의 경로·브랜치를 배정 처리 순서 5의 규칙과 Git 작업 목록으로 다시 확인한다. attach면 승인 브랜치가 있는 것은 허용한다. */
function workerConflicts(env, space, attach) {
  const changes = changeSet();
  const others = env.registered.filter(item => !samePath(item.path, space.path));
  for (const item of spaceConflicts(env.project, env.commonDir, env.base, [space], others, true)) {
    const values = attach && item.code === 'branch-exists' ? item.values.filter(value => value !== shown(space.branch)) : item.values;
    if (item.code === 'branch-exists' && !values.length) continue;
    changes.add(item.code, { keys: item.keys, paths: item.paths, values });
  }
  if (env.entries.some(entry => samePath(entry.raw, space.path))) changes.add('path-occupied', { paths: [space.path] });
  if (!attach) for (const name of unbornBranches(env)) if (branchOverlap(space.branch, name)) changes.add('branch-exists', { values: [shown(name)] });
  return changes.list();
}

/**
 * 다른 작업 트리가 아직 커밋 없이(브랜치 ref 없이) 쓰는 브랜치 이름이다. 그 이름의 브랜치를 새로 만들면 그 작업 트리의 HEAD가
 * 바뀌므로 로컬 브랜치와 같이 겹침을 본다.
 */
const unbornBranches = env => env.entries.map(entry => entry.branch).filter(name => name !== null && !env.local.includes(name));

/** worker 공간의 판정이다(공간별 판정). 통합 공간을 만들 때도 쓴다. {go, seed}는 만들 공간, {reason, changes}는 보류, {}는 이미 준비된 공간이다. */
function judgeWorker(env, batch, space) {
  if (space.state === 'prepared' || space.state === 'removed') return {};
  if (space.state !== 'reserved' && space.state !== 'preparing') return { reason: 'state-unknown' };
  let stat;
  try { stat = lstat(space.path); }
  catch { return { reason: 'space-changed' }; }
  const branch = env.local.includes(space.branch);
  let go;
  if (space.state === 'reserved' || !stat && !branch) go = 'create';
  else if (!stat) {
    // 브랜치를 만든 뒤 멈췄다. 그 브랜치가 baseOid 그대로이고 어느 작업 트리도 쓰지 않아야 한다.
    if (env.entries.some(entry => entry.branch === space.branch) || commitOf(env.project, `refs/heads/${space.branch}`) !== env.baseOid) {
      return { reason: 'space-changed' };
    }
    go = 'attach';
  } else {
    // 워크트리를 만든 뒤 멈췄다. 목록에 글자 그대로 있고 승인 브랜치의 baseOid에 추적 파일 변경 없이 있어야 한다.
    const entry = env.entries.find(item => item.path === space.path);
    if (!entry || entry.branch !== space.branch || entry.head !== env.baseOid || stat.isSymbolicLink() || !stat.isDirectory() ||
        !isCanonical(space.path)) return { reason: 'space-changed' };
    if (!interruptedClean(space.path)) return { reason: 'space-changed' };
    go = 'seed';
  }
  if (go !== 'seed') {
    const changes = workerConflicts(env, space, go === 'attach');
    if (changes.length) return { reason: 'space-conflict', changes };
  }
  // 기록이 이미 놓인 공간은 옮길 파일을 다시 만들지 않는다(놓인 신원만 확인한다).
  if (go === 'seed' && presentOrUnknown(path.join(space.path, '.memory'))) return { go, seed: null };
  try { return { go, seed: buildSeed(env, batch, space) }; }
  catch (caught) {
    if (caught instanceof Outcome && caught.reason === 'seed-unreadable') return { reason: 'seed-unreadable' };
    throw caught;
  }
}

/** 루트의 진행 중 기록이 커밋 의도를 남겼는지 본다. 조회할 수 없거나 링크가 있으면 남은 것으로 본다. */
function rootIntent(memory) {
  const phases = path.join(memory, 'phases');
  const children = dir => fs.readdirSync(dir, { withFileTypes: true }).filter(entry => {
    if (entry.isSymbolicLink()) throw new Error('link');
    return entry.isDirectory();
  }).map(entry => path.join(dir, entry.name));
  try {
    const stat = lstat(phases);
    if (!stat) return false;
    if (stat.isSymbolicLink() || !stat.isDirectory()) return true;
    return children(phases).some(plan => children(plan).some(phase => children(phase).some(hasIntent)));
  } catch {
    return true;
  }
}

/**
 * current의 Active Task가 가리키는 진행 중(in_progress·blocked) Task 키들이다. current가 없거나 Active Task 절이 없으면 빈 목록이다.
 * current를 읽거나 링크를 풀 수 없으면(가리킨 task.md를 읽을 수 없는 경우 포함) null이다.
 */
function activeKeys(memory) {
  try {
    const file = path.join(memory, 'current.md');
    if (!lstat(file)) return [];
    const text = readSource(file, taskFileLimit);
    const doc = text === null ? null : markdownDoc(text);
    if (!doc) return null;
    const heading = doc.headings.find(item => item.level === 2 && item.title === 'Active Task');
    if (!heading) return [];
    const keys = [];
    for (const target of linkTargets(plainBody(doc, heading), memory)) {
      if (target.broken) return null;
      if (path.basename(target.file) !== 'task.md') continue;
      const source = insideFolder(path.join(memory, 'phases'), target.file) ? readSource(target.file, taskFileLimit) : null;
      const task = source === null ? null : parseTask(source);
      if (!task) return null;
      if (['in_progress', 'blocked'].includes(task.status)) keys.push(task.key);
    }
    return keys;
  } catch {
    return null;
  }
}

/** 루트 current의 Active Task가 이 배정 밖의 진행 중(in_progress·blocked) Task인지 본다. 확인할 수 없으면 그렇다고 본다. */
function rootActiveTask(memory, space) {
  const keys = activeKeys(memory);
  return keys === null || keys.some(key => !space.tasks.some(item => sameTask(item.key, key)));
}

/** 이전 브랜치 조회에 필요한 Git 전환 문구를 유지한다. 요청·승인 원문은 기록하지 않는다. */
function rootSwitchAction(request, from, to) {
  const mark = hashOf(['root-switch', request.operationId, request.batchId, request.fingerprint, from, to]);
  return `checkout: moving from ${from} to ${to} [prj-memory ${mark}]`;
}

/** HEAD의 최신 한 건만 대조한다. 전환 뒤 다른 항목이 생겼거나 기록을 읽지 못하면 재개하지 않는다. */
function latestRootSwitch(env, branch) {
  let result;
  try {
    result = git(env.project, ['reflog', 'show', '--no-show-signature', '--no-color', '--no-decorate', '--no-notes', '--no-patch',
      '-1', '--format=%H%x00%gD%x00%gs', '--end-of-options', 'HEAD', '--']);
  } catch {
    return false;
  }
  const prefix = `${env.baseOid}\0HEAD@{0}\0`;
  if (result.status !== 0 || !result.stdout.startsWith(prefix)) return false;
  const from = result.stdout.slice(prefix.length).match(/^checkout: moving from ([^\0-\x20\x7f]+) to /)?.[1];
  return from !== undefined && result.stdout === prefix + rootSwitchAction(env.request, from, branch) + '\n';
}

/** root 공간의 판정이다(공간별 판정). 전환할 수 있으면 {go:'switch'}, 전환을 마쳤으면 {go:'switched'}다. */
function judgeRoot(env, space) {
  if (space.state === 'prepared' || releasedRoot(space)) return {};
  if (space.state === 'releasing') return { reason: 'not-prepared' };
  if (space.state !== 'reserved') return { reason: 'state-unknown' };
  if (commitOf(env.project, 'HEAD') !== env.baseOid) return { reason: 'root-moved' };
  if (!trackedClean(env.project)) return { reason: 'root-dirty' };
  if (rootIntent(env.memory)) return { reason: 'intent-unresolved' };
  let session;
  try { session = readSession(env.control); }
  catch { session = true; }
  if (session) return { reason: 'session-active' };
  if (rootActiveTask(env.memory, space)) return { reason: 'active-task' };
  const switched = env.local.includes(space.branch) && currentBranch(env.project) === space.branch && latestRootSwitch(env, space.branch);
  const changes = changeSet();
  for (const name of [...env.local, ...unbornBranches(env)]) {
    // 확인된 전환 자체만 제외한다. 중단 사이에 생긴 다른 이름과의 충돌은 재개 때도 보류한다.
    if (switched && name === space.branch) continue;
    if (branchOverlap(space.branch, name)) changes.add('branch-exists', { values: [shown(name)] });
  }
  const list = changes.list();
  return list.length ? { reason: 'space-conflict', changes: list } : { go: switched ? 'switched' : 'switch' };
}

/** 놓인 `.memory`의 신원이 이 공간의 것인지 본다. */
function seededAs(env, batch, space) {
  let bytes;
  try {
    const control = path.join(space.path, '.memory', 'worktrees');
    rejectLinks(control);
    bytes = readPlain(path.join(control, 'identity.json'), recordLimit, () => broken('unreadable-control'));
  } catch { return false; }
  const value = bytes && parseStrict(bytes, identityKeys);
  return Boolean(value) && value.rootId === env.rootId && value.rootPath === env.project && value.batchId === batch.batchId &&
    value.workspaceId === space.workspaceId && value.role === space.role;
}

/** 임시 폴더를 Git이 통째로 무시하게 두는 파일이다(흔한 `/.memory/` 규칙은 임시 폴더 이름에 맞지 않는다). */
const seedIgnoreName = '.gitignore';
const seedIgnoreBytes = Buffer.from('*\n');

/** 제거할 수 있는 임시 규칙과 같은 종류·크기·내용인지 확인한다. */
function isSeedIgnore(file) {
  const stat = lstat(file);
  return stat?.isFile() && stat.size === seedIgnoreBytes.length && fs.readFileSync(file).equals(seedIgnoreBytes);
}

/**
 * 놓인 `.memory`에 남은 임시 폴더의 ignore 파일을 지운다. 지우는 것은 준비가 둔 내용 그대로인 것(링크 아닌 일반 파일, 내용 `*` 한 줄
 * 2바이트)뿐이다. 종류·크기가 다르면 내용을 읽지 않고 그대로 둔다. 신원이 이 공간인 `.memory`에서만 부르므로, 같은 배정의 이전 요청이 이름을 바꾼 직후
 * 멈춰 남긴 파일도 지운다. 없거나 지웠거나 내용·크기·종류가 다른 파일(그대로 둔다)이면 true다. 지우지 못해 남았거나, 남았는지나 내용을
 * 확인할 수 없으면 false이고 호출부는 그 공간을 create-failed로 둔다. 같은 요청으로 다시 실행하면 다시 지운다.
 */
function dropSeedIgnore(target) {
  const file = path.join(target, seedIgnoreName);
  try {
    if (!isSeedIgnore(file)) return true;
    fs.unlinkSync(file);
    return true;
  } catch {
    try { return lstat(file) === null; }
    catch { return false; }
  }
}

/**
 * 새 `.memory`를 이 요청 이름의 임시 폴더에 다 만든 뒤 이름을 바꿔 한 번에 둔다. 임시 폴더에는 먼저 그 폴더 전체를 무시하는 ignore 파일을
 * 두고 실제 무시 여부를 확인한 뒤에만 기록을 쓴다. 무시되지 않거나 이름을 바꾼 뒤 그 파일을 지우지 못하면 false다.
 * 남은 같은 이름의 임시 폴더는 이 요청이 만든 것이므로 지우고 다시 만든다.
 */
function writeSeed(ctx, space, files) {
  const name = `.memory.${ctx.request.operationId}.seed`;
  const temp = path.join(space.path, name);
  const target = path.join(space.path, '.memory');
  const stat = lstat(temp);
  if (stat) {
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw broken('write-failed');
    fs.rmSync(temp, { recursive: true });
  }
  fs.mkdirSync(temp);
  writeNew(path.join(temp, seedIgnoreName), seedIgnoreBytes);
  // Windows의 긴 경로에서는 Node가 쓴 .gitignore를 Git이 읽지 못할 수 있다. 최종 .memory 판독으로 대신할 수 없다.
  if (!allIgnored(space.path, [seedIgnoreName, ...files.keys()].map(file => `${name}/${file}`))) return false;
  for (const [relative, bytes] of files) {
    const file = path.join(temp, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeNew(file, bytes);
  }
  ctx.step('seed-written', { workspaceId: space.workspaceId });
  if (lstat(target)) throw broken('write-failed');
  fs.renameSync(temp, target);
  ctx.step('seed-placed', { workspaceId: space.workspaceId });
  return dropSeedIgnore(target);
}

/**
 * 이미 놓인 기록의 보호 여부만 확인한다. 임시 * 규칙이 자식 경로의 결과를 가리므로 끝에 / 없이 폴더 자체를 묻는다.
 * 폴더 전체가 무시되지 않으면 보호 파일을 먼저 지워서 시험하지 않는다. 제거할 규칙이 없을 때만 개별 파일 상태를 본다.
 */
function placedSeedIssue(cwd) {
  if (allIgnored(cwd, ['.memory'])) return null;
  try {
    if (isSeedIgnore(path.join(cwd, '.memory', seedIgnoreName))) return 'create-failed';
  } catch { return 'create-failed'; }
  const result = git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.memory']);
  if (result.status !== 0 || result.hasDiagnostics) throw fail('git-error');
  return result.stdout === '' ? null : 'control-not-ignored';
}

/** worker 공간이나 통합 공간을 만든다. 마치면 null, 보류하면 그 사유다. */
function prepareWorker(ctx, env, batch, item) {
  const { space } = item;
  if (item.go === 'create' || item.go === 'attach') {
    const args = item.go === 'create' ? ['worktree', 'add', '--quiet', '-b', space.branch, space.path, env.baseOid]
      : ['worktree', 'add', '--quiet', space.path, space.branch];
    if (!gitWrite(env.project, args)) return 'create-failed';
    ctx.step('worktree-added', { workspaceId: space.workspaceId });
  }
  const entry = worktreeEntries(env.project).find(other => other.path === space.path);
  if (!entry || entry.branch !== space.branch || entry.head !== env.baseOid || !isCanonical(space.path)) return 'create-failed';
  const tracked = git(space.path, ['ls-files', '-z', '--', ':(icase).memory']);
  if (tracked.status !== 0) return 'create-failed';
  if (tracked.stdout !== '') return 'tracked-memory';
  if (presentOrUnknown(path.join(space.path, '.memory'))) {
    if (!seededAs(env, batch, space)) return 'space-changed';
    const issue = placedSeedIssue(space.path);
    if (issue) return issue;
    return dropSeedIgnore(path.join(space.path, '.memory')) ? null : 'create-failed';
  }
  if (!item.seed) return 'create-failed';
  if (!allIgnored(space.path, [...item.seed.keys()].map(relative => `.memory/${relative}`))) return 'control-not-ignored';
  return writeSeed(ctx, space, item.seed) ? null : 'create-failed';
}

/** 루트를 작업 브랜치로 옮긴다. HEAD가 baseOid이므로 작업 트리의 파일은 바뀌지 않는다. 마치면 null, 보류하면 그 사유다. */
function prepareRoot(ctx, env, item) {
  const { space } = item;
  if (item.go === 'switch') {
    const action = rootSwitchAction(ctx.request, currentBranch(env.project) ?? env.baseOid, space.branch);
    if (!gitWrite(env.project, ['switch', '--quiet', '-c', space.branch, env.baseOid], action)) return 'create-failed';
    ctx.step('root-switched');
  }
  return currentBranch(env.project) === space.branch && commitOf(env.project, 'HEAD') === env.baseOid ? null : 'create-failed';
}

/** journal을 적용하고 done으로 바꾼다. 잠금은 준비를 마칠 때까지 잡고 있다. */
function finishProvision(ctx, journal) {
  checkOwn(ctx.own);
  journal.targets.forEach((target, index) => {
    applyTarget(ctx.memory, journal.operationId, target);
    ctx.step('applied', { index, path: target.path });
  });
  writeJournal(ctx.control, { ...journal, step: 'done' });
  ctx.phase = 'checking';
  ctx.step('journal-done');
}

/** registry를 관문의 처리 순서 5~7로 다시 쓴다(journal kind provision, 적용 원장 없음). 쓴 뒤의 registry를 돌려준다. */
function writeProvision(ctx, registry, value) {
  const { memory, control, request, step } = ctx;
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const parsed = parseStrict(bytes, registryKeys);
  if (!parsed) throw broken('internal');
  checkRegistry(parsed);
  // 처리 순서 7이 더 큰 기준으로 이미 확인했으므로 여기서 걸리지 않는다. 방어로 둔다.
  if (bytes.length > recordLimit) throw blocked('record-too-large');
  const targets = [{ path: provisionTarget, before: digest(registry.bytes), after: digest(bytes) }];
  const journal = { version: 1, operationId: request.operationId, kind: 'provision', workspaceId: ctx.rootId, step: 'preparing', targets,
    history: null };
  ctx.phase = 'preparing';
  ctx.targets = targets;
  writeJournal(control, journal);
  step('journal-preparing');
  writePending(memory, request.operationId, provisionTarget, bytes, null, undefined);
  step('pending', { path: provisionTarget });
  checkOwn(ctx.own);
  writeJournal(control, { ...journal, step: 'prepared' });
  ctx.phase = 'prepared';
  step('journal-prepared');
  finishProvision(ctx, { ...journal, step: 'prepared' });
  return readRegistry(control);
}

/**
 * 중단된 마지막 registry 교체에서 처음 prepared가 될 공간만 읽기 전용으로 다시 확인한다.
 * 이미 교체했거나 worker 상태만 반영하는 journal에는 루트의 전환을 요구하지 않는다.
 */
function checkPendingSpaces(ctx, target) {
  const { control, request } = ctx;
  const { value, bytes } = readRegistry(control);
  const current = digest(bytes);
  if (current === target.after) return;
  if (current !== target.before) throw blocked('external-change');
  checkRegistry(value);
  const missing = () => blocked('recovery-data-missing');
  const pending = readPlain(pendingPath(path.join(control, 'registry.json'), request.operationId), recordLimit, missing);
  if (!pending || digest(pending) !== target.after) throw missing();
  const next = parseStrict(pending, registryKeys);
  if (!next) throw missing();
  checkRegistry(next);
  // pending은 상태 변화만 가려내는 데 쓴다. 조회할 경로는 현행 registry의 승인된 배정에서 가져온다.
  // 참여를 끝낸 루트와 다시 참여한 루트는 workspaceId가 같으므로 배정까지 함께 비교한다.
  const placed = ({ batchId, spaces }) => spaces.map(space => ({ space, id: batchId + space.workspaceId }));
  const prepared = new Set(next.batches.flatMap(placed).filter(({ space }) => space.state === 'prepared').map(({ id }) => id));
  const finishing = value.batches.flatMap(placed).filter(({ space, id }) => space.state !== 'prepared' && prepared.has(id)).map(({ space }) => space);
  if (!finishing.length) return;
  const { batch, env } = provisionInputs(ctx, value);
  if (finishing.some(space => !batch.spaces.includes(space))) throw blocked('request-mismatch');
  for (const space of finishing) {
    if (space.role === 'root') {
      if (space.state !== 'reserved' || judgeRoot(env, space).go !== 'switched') throw blocked('external-change');
      continue;
    }
    if (space.role !== 'worker' || space.state !== 'preparing') throw blocked('external-change');
    const item = judgeWorker(env, batch, space);
    if (item.go !== 'seed' || item.seed !== null || !seededAs(env, batch, space) || placedSeedIssue(space.path)) {
      throw blocked('external-change');
    }
  }
}

/** 이 요청의 끝나지 않은 journal을 관문의 중단과 복구 규칙으로 마치거나 버린다(준비 처리 순서 3). */
function recoverProvision(ctx) {
  const { memory, control, request } = ctx;
  const journal = readJournal(control);
  if (!journal) return;
  if (journal.operationId !== request.operationId) {
    if (journal.step !== 'done') throw blocked('journal-conflict');
    return;
  }
  if (journal.kind !== 'provision' || journal.workspaceId !== ctx.rootId || journal.history !== null || journal.targets.length !== 1 ||
      journal.targets[0].path !== provisionTarget) throw blocked('request-mismatch');
  if (journal.step === 'prepared') {
    ctx.phase = 'prepared';
    checkPendingSpaces(ctx, journal.targets[0]);
    finishProvision(ctx, journal);
  } else if (journal.step === 'preparing') {
    // 아직 registry가 바뀌지 않았다. 이 요청의 pending과 journal을 지운다.
    ctx.phase = 'preparing';
    ctx.targets = journal.targets;
    dropPendings(memory, request.operationId, journal.targets);
    unlinkIfPresent(path.join(control, 'journal.json'));
    ctx.phase = 'checking';
  }
}

/** 결과의 공간 행이다. task·stage는 prepared 공간의 첫 Task 키와 루트 task.md의 Resume Stage(기다리는 선행이 있으면 null)다. */
function spaceRow(env, space, item) {
  const row = { workspaceId: space.workspaceId, role: space.role, path: space.path, branch: space.branch,
    state: spaceStates.includes(space.state) ? space.state : null, reason: item.reason ?? null, task: null, stage: null };
  if (space.state !== 'prepared' || space.role === 'integration') return row;
  const first = orderedTasks(space)[0];
  row.task = taskKeyOf(first.key);
  try {
    const found = locateTask(env.memory, first.key, env.cache);
    if (found.task && !waitingOf(env, space, first).length) row.stage = resumeStage(found.task);
  } catch {
    // 단계는 null로 둔다.
  }
  return row;
}

/** 새 준비와 최종 등록 복구에 같은 배정·승인·기준 커밋 확인을 적용한다. */
function provisionInputs(ctx, value) {
  const { project, memory, control, request } = ctx;
  const { batch, base } = provisionBatch(value, request, ctx.rootId);
  const location = gitLocation(project);
  if (!location || location.top !== project) throw blocked('not-git-worktree');
  checkBase(project, batch);
  const env = { project, memory, control, request, rootId: ctx.rootId, commonDir: location.commonDir, base, baseOid: batch.baseOid,
    registered: registeredSpaces(value), local: localBranches(project), entries: worktreeEntries(project),
    cache: { phases: new Map(), tasks: new Map(), docs: new Map(), plans: new Map() } };
  return { batch, env };
}

/** 잠금을 잡은 뒤의 준비다(준비 처리 순서 3~10). */
function provisionLocked(ctx) {
  const { project, control } = ctx;
  const identity = inspectSpace(['inspect', project], true);
  if (identity.exit !== 0) throw identity.exit === 1 ? blocked(identity.result.reason) : broken(identity.result.reason);
  if (identity.result.mode !== 'root' || identity.result.rootId !== ctx.rootId) throw blocked('not-root');
  recoverProvision(ctx);
  let registry = readRegistry(control);
  const { batch, env } = provisionInputs(ctx, registry.value);
  const items = batch.spaces.map((space, index) => ({ space, index,
    ...(space.role === 'root' ? judgeRoot(env, space) : space.role === 'worker' ? judgeWorker(env, batch, space) : {}) }));
  // 7. 바꿀 state를 모두 반영하고 generation을 가장 큰 안전 정수로 잡은 registry가 판독 한도 안이어야 한다.
  const planned = new Map(items.filter(item => item.go).map(item => [item.index, item.space.role === 'root' ? 'prepared' : 'preparing']));
  const largest = withStates(registry.value, batch.batchId, planned);
  if (Buffer.byteLength(JSON.stringify({ ...largest, generation: Number.MAX_SAFE_INTEGER }, null, 2) + '\n') > recordLimit) {
    throw blocked('record-too-large');
  }
  // 8. 만들 worker 공간을 preparing으로 쓴 뒤 공간마다 만든다.
  const marking = new Map(items.filter(item => item.go && item.space.role === 'worker' && item.space.state === 'reserved')
    .map(item => [item.index, 'preparing']));
  if (marking.size) registry = writeProvision(ctx, registry, withStates(registry.value, batch.batchId, marking));
  for (const item of items) {
    if (!item.go) continue;
    try {
      item.reason = item.space.role === 'root' ? prepareRoot(ctx, env, item) : prepareWorker(ctx, env, batch, item);
    } catch {
      item.reason = 'create-failed';
    }
  }
  // 9. 마친 공간을 prepared로 쓴다.
  const finished = new Map(items.filter(item => item.go && !item.reason).map(item => [item.index, 'prepared']));
  if (finished.size) registry = writeProvision(ctx, registry, withStates(registry.value, batch.batchId, finished));
  ctx.step('releasing');
  release(ctx.own);
  ctx.phase = 'released';
  ctx.step('released');
  const current = registry.value.batches.find(item => item.batchId === batch.batchId);
  const spaces = current.spaces.map((space, index) => spaceRow(env, space, items[index]));
  const changes = changeSet();
  for (const item of items) for (const change of item.changes ?? []) changes.add(change.code, change);
  const done = spaces.every(space => space.role === 'integration' || space.state === 'prepared' || endedSpace(space));
  return { status: done ? 'prepared' : 'blocked', reason: done ? null : 'space-blocked', batchId: batch.batchId,
    generation: registry.value.generation, operation: null, spaces, changes: changes.list() };
}

/**
 * 사용자가 승인한 배정의 worker·root 공간을 준비한다(worktrees.md의 Provision). 실행 세션을 시작하지 않는다.
 * @param {string[]} args ['provision', 프로젝트 절대 경로, 요청 파일 절대 경로]
 * @param {{onStep?:(name:string, detail?:object)=>void}} [hooks] 테스트가 단계 경계를 관측하거나 중단하려고 넘기는 콜백이다.
 */
export function provision(args, hooks = {}) {
  const step = (name, detail) => hooks.onStep?.(name, detail);
  const ctx = { step, phase: 'checking', own: null, root: true, now: new Date(), journalKind: 'provision' };
  let batchId = null;
  try {
    if (analysisUsage(args, 'provision')) throw broken('usage');
    ctx.project = projectPath(args[1]);
    ctx.memory = path.join(ctx.project, '.memory');
    const request = readProvisionRequest(args[2]);
    batchId = request.batchId;
    ctx.request = request;
    const identity = inspectSpace(['inspect', ctx.project], true);
    if (identity.exit !== 0) throw identity.exit === 1 ? blocked(identity.result.reason) : broken(identity.result.reason);
    if (identity.result.mode === 'single') throw blocked('not-managed');
    if (identity.result.mode !== 'root') throw blocked('not-root');
    ctx.control = path.join(ctx.memory, 'worktrees');
    ctx.rootId = identity.result.rootId;
    const generation = readRegistry(ctx.control).value.generation;
    ctx.own = acquire(ctx.memory, ctx.control, { operationId: request.operationId, workspaceId: ctx.rootId, generation }, randomHex());
    step('locked', { takeover: ctx.own.takeover });
    const result = provisionLocked(ctx);
    return { exit: exitOf(result.status), result };
  } catch (caught) {
    let outcome = outcomeOf(caught);
    if (!abandon(ctx)) outcome = broken('write-failed');
    const { operation = null } = outcome.extra;
    return { exit: exitOf(outcome.status), result: { status: outcome.status, reason: outcome.reason, batchId, generation: null, operation,
      spaces: [], changes: [] } };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 재개 판정(worktrees.md의 Readiness). ‘Git 조회 전제’ 아래 파일·Git·history·제어 기록을 바꾸지 않는다.
// 판별 중 분할 인덱스를 읽을 때 Git이 공유 인덱스 파일의 수정 시각을 갱신하는 것만 예외다.
// 사용법: node worktrees.mjs readiness <프로젝트 절대 경로> <Plan ID> <Phase ID> <Task ID> <start|stage|review>
// 출력: JSON 하나 {"status","reasons","affectedKeys"}. 경로와 기록 원문은 옮기지 않는다.
//   exit 0: ready, exit 1: waiting·stale·정책상 blocked, exit 2: 판독·사용 오류(blocked)
// 판정 근거는 이 공간의 기록·Git과 판별로 확인한 루트의 기록뿐이다. 다른 등록 공간을 찾거나 읽지 않는다.

const readinessPoints = ['start', 'stage', 'review'];
// 사유의 순서다. 결과의 reasons는 이 순서를 따른다.
const readinessOrder = ['not-managed', 'integration-space', 'assignment-unreadable', 'not-prepared', 'not-assigned', 'task-unreadable',
  'task-done', 'active-task', 'contract-unreadable', 'after-unreadable', 'evidence-missing', 'head-missing', 'base-unavailable',
  'revision-changed', 'contract-changed', 'after-changed', 'decision-changed', 'validation-changed', 'order', 'after-pending',
  'not-integrated', 'branch-behind'];
const staleReasons = new Set(['revision-changed', 'contract-changed', 'after-changed', 'decision-changed', 'validation-changed']);
const waitingReasons = new Set(['order', 'after-pending', 'not-integrated', 'branch-behind']);
// 계약 지문의 값 가운데 비교하는 항목과 그 사유다(key는 같은 Task이므로 비교하지 않는다).
const contractParts = [['revision', 'revision-changed'], ['contract', 'contract-changed'], ['after', 'after-changed'],
  ['decisions', 'decision-changed'], ['validation', 'validation-changed']];

/** 모은 사유(코드 → 영향 키)로 결과를 만든다. status는 가장 무거운 사유다(blocked > stale > waiting). */
function readinessResult(found) {
  const reasons = readinessOrder.filter(code => found.has(code));
  if (!reasons.length) return { status: 'ready', reasons: [], affectedKeys: [] };
  const status = reasons.some(code => !staleReasons.has(code) && !waitingReasons.has(code)) ? 'blocked'
    : reasons.some(code => staleReasons.has(code)) ? 'stale' : 'waiting';
  const keys = new Map();
  for (const code of reasons) for (const key of found.get(code)) keys.set(JSON.stringify(taskKeyOf(key)), taskKeyOf(key));
  return { status, reasons, affectedKeys: [...keys.values()].sort(keyOrder) };
}

/** 사유 하나로 멈추는 결과다. */
const onlyReason = (code, keys = []) => readinessResult(new Map([[code, keys]]));

/** Task 기록의 계약 지문 값이다. 선행 선언을 풀 수 없거나 지문의 대상을 찾지 못하면 null이다. */
function contractValue(memory, task, cache) {
  const after = predecessorsOf(memory, task, cache);
  if (after.missing.length) return null;
  const contract = contractHashOf(memory, task, after.list.map(item => item.key), cache);
  return contract.hash ? contract.value : null;
}

/** 빈 사유로 보는 값이다(Task 기록 검사의 workflow-row 규칙과 같다). */
const emptyReasons = new Set(['', '-', '—', '없음']);

/** Workflow 표에서 한 단계의 행이다({applicability, reason, status}). 표나 그 단계 행이 정확히 하나가 아니면 null이다. */
function workflowRow(task, stage) {
  const headings = task.doc.headings.filter(item => item.level === 2 && item.title === 'Workflow');
  if (headings.length !== 1) return null;
  const lines = sectionLines(task.doc, headings[0]);
  const start = lines.findIndex(line => {
    const header = tableCells(line);
    return header && header[0] === 'Stage' && header[1] === 'Applicability';
  });
  if (start < 0) return null;
  const header = tableCells(lines[start]);
  const reasonAt = header.indexOf('Reason / Trigger');
  const statusAt = header.indexOf('Status');
  if (reasonAt < 0 || statusAt < 0) return null;
  const rows = [];
  for (let index = start + 1; index < lines.length; index++) {
    const row = tableCells(lines[index]);
    if (!row) break;
    if (index === start + 1 && row.every(cell => /^:?-+:?$/.test(cell))) continue;
    if (row[0] === stage) rows.push(row);
  }
  if (rows.length !== 1) return null;
  const [row] = rows;
  return { applicability: row[1] ?? null, reason: row[reasonAt] ?? null, status: row[statusAt] ?? null };
}

/**
 * 커밋 없는 완료를 받는 commit 행 Applicability다. Task 기록 검사의 Applicability 열거(`필수`·`필요 시`·`해당 없음`)에서 `필수`를 뺀 값이다.
 * 회귀가 그 열거와 같음을 대조하도록 내보낸다.
 */
export const skippableApplicability = new Set(['필요 시', '해당 없음']);

/**
 * done인 선행의 완료 근거다. Verdict ready와, committed이면 이 저장소의 커밋을 가리키는 전체 커밋 ID다.
 * skipped(커밋 없는 완료)이면 그 사유 기록이 있어야 한다. Workflow의 commit 행 Applicability가 `필요 시`·`해당 없음`이고(열거 밖 값은 아니다)
 * skipped이며 Reason / Trigger가 비어 있지 않다. 아니면 null이다. 필드는 정확한 `- 이름:` 줄 하나만 읽는다.
 */
function completionEvidence(project, task) {
  if (taskField(task, 'Completion Check', 'Verdict') !== 'ready') return null;
  const status = taskField(task, 'Progress', 'Commit Status');
  if (status === 'skipped') {
    const row = workflowRow(task, 'commit');
    const reasoned = row !== null && row.status === 'skipped' && skippableApplicability.has(row.applicability) && row.reason !== null &&
      !emptyReasons.has(row.reason);
    return reasoned ? { commit: null } : null;
  }
  if (status !== 'committed') return null;
  const hash = taskField(task, 'Progress', 'Commit Hash');
  if (hash === null || !oidText.test(hash) || commitOf(project, hash) !== hash) return null;
  return { commit: hash };
}

/** 커밋이 리비전에 포함되는지다. Git 판독 실패는 git-error다. */
function containsCommit(project, commit, revision) {
  const result = git(project, ['merge-base', '--is-ancestor', commit, revision]);
  if (result.status === 0) return true;
  if (result.status === 1) return false;
  throw fail('git-error');
}

/** 판정 순서 2~8이다. */
function judgeReadiness(project, key, point) {
  if (!controlFolder(project)) return onlyReason('not-managed');
  const identity = inspect(['inspect', project]);
  if (identity.exit !== 0) throw identity.exit === 1 ? blocked(identity.result.reason) : broken(identity.result.reason);
  const { mode } = identity.result;
  if (mode === 'single') return onlyReason('not-managed');
  if (mode === 'integration') return onlyReason('integration-space');
  const memory = path.join(project, '.memory');
  const rootMemory = path.join(identity.detail.rootPath, '.memory');

  // 2. 공간의 배정을 찾는다. 루트는 참여 중인 root 공간이다(등록 전체에서 하나뿐이다).
  const registry = readRegistry(path.join(rootMemory, 'worktrees')).value;
  const unreadable = () => onlyReason('assignment-unreadable');
  const { batch, space, others } = executionAssignment(registry, identity);
  if (!space && mode !== 'root') return unreadable();
  if (space && !tasksReadable(space)) return unreadable();
  // 루트의 독립 작업: root 공간이 없거나, 예약(reserved) 중이거나 검토(review)인데 그 공간에 없는 Task다.
  // 다른 공간 배정과 예약 루트의 전환 여부를 확인한 뒤 루트 기록에서 해당 Task를 찾는다.
  if (mode === 'root' && (!space || (!space.tasks.some(task => sameTask(task.key, key)) &&
      (space.state === 'reserved' || point === 'review')))) {
    const reason = outsideRootReason(project, space, others, key, point === 'review');
    if (reason) return onlyReason(reason, reason === 'not-assigned' ? [key] : []);
    return locateTask(memory, key, { phases: new Map(), tasks: new Map(), docs: new Map() }).task ? readinessResult(new Map())
      : onlyReason('task-unreadable', [key]);
  }
  const baseRef = typeof batch.baseRef === 'string' && batch.baseRef.startsWith('refs/heads/') &&
    branchName(batch.baseRef.slice('refs/heads/'.length)) ? batch.baseRef : null;
  if (baseRef === null) return unreadable();

  // 3. 준비와 배정.
  if (space.state !== 'prepared') return onlyReason('not-prepared');
  const assigned = space.tasks.find(task => sameTask(task.key, key));
  if (!assigned) return onlyReason('not-assigned', [key]);
  const inSpace = other => space.tasks.some(task => sameTask(task.key, other));

  // 4. 이 공간의 Task 기록.
  const cache = { phases: new Map(), tasks: new Map(), docs: new Map() };
  const rootCache = mode === 'root' ? cache : { phases: new Map(), tasks: new Map(), docs: new Map() };
  const located = locateTask(memory, key, cache);
  if (!located.task) return onlyReason('task-unreadable', [key]);
  const task = located.task;
  if (point !== 'review' && task.status === 'done') return onlyReason('task-done', [key]);

  const found = new Map();
  const add = (code, keys = []) => found.set(code, [...found.get(code) ?? [], ...keys]);
  const after = predecessorsOf(memory, task, cache);

  // 5. 계약 대조(worker만). 판정할 Task와, 선행을 거슬러 이어지는 이 공간의 Task 가운데 이 공간에서 done인 것이다(선행의 선행 포함).
  if (mode === 'worker') {
    const targets = [task];
    const seen = new Set([JSON.stringify(taskKeyOf(key))]);
    const pending = [after];
    while (pending.length) {
      for (const item of pending.shift().list) {
        const id = JSON.stringify(taskKeyOf(item.key));
        if (!inSpace(item.key) || seen.has(id)) continue;
        seen.add(id);
        const other = locateTask(memory, item.key, cache).task;
        if (!other || other.status !== 'done') continue;
        targets.push(other);
        pending.push(predecessorsOf(memory, other, cache));
      }
    }
    for (const target of targets) {
      const mine = contractValue(memory, target, cache);
      const theirs = locateTask(rootMemory, target.key, rootCache).task;
      const root = theirs ? contractValue(rootMemory, theirs, rootCache) : null;
      if (!mine || !root) { add('contract-unreadable', [target.key]); continue; }
      for (const [part, code] of contractParts) if (JSON.stringify(mine[part]) !== JSON.stringify(root[part])) add(code, [target.key]);
    }
  }
  if (point === 'review') return readinessResult(found);

  // 6. current의 다른 진행 중 Task.
  const active = activeKeys(memory);
  if (active === null) add('active-task');
  else for (const other of active) if (!sameTask(other, key)) add('active-task', [other]);

  // 7. 배정 순서.
  for (const other of space.tasks) {
    if (other.order >= assigned.order) continue;
    const record = locateTask(memory, other.key, cache).task;
    if (!record) add('task-unreadable', [other.key]);
    else if (record.status !== 'done') add('order', [other.key]);
  }

  // 8. 선행. 이 공간의 Task인 선행은 이 공간 기록, 배정 밖 선행은 루트 기록으로 본다.
  if (after.missing.length) add('after-unreadable', [key]);
  let baseTip;
  for (const item of after.list) {
    const inside = inSpace(item.key);
    const record = locateTask(inside ? memory : rootMemory, item.key, inside ? cache : rootCache).task;
    if (!record) { add('after-unreadable', [item.key]); continue; }
    if (record.status !== 'done') { add('after-pending', [item.key]); continue; }
    const evidence = completionEvidence(project, record);
    if (!evidence) { add('evidence-missing', [item.key]); continue; }
    if (evidence.commit === null) continue;
    if (inside) {
      if (!containsCommit(project, evidence.commit, 'HEAD')) add('head-missing', [item.key]);
      continue;
    }
    baseTip ??= commitOf(project, baseRef);
    if (!baseTip) { add('base-unavailable'); continue; }
    if (!containsCommit(project, evidence.commit, baseRef)) add('not-integrated', [item.key]);
    else if (!containsCommit(project, evidence.commit, 'HEAD')) add('branch-behind', [item.key]);
  }
  return readinessResult(found);
}

/**
 * 승인한 배정의 공간에서 Task를 지금 진행해도 되는지 판정한다(worktrees.md의 Readiness).
 * 판별과 커밋 포함 여부 조회 모두 ‘Git 조회 전제’를 따른다. 지연 받기를 차단해도 누락 객체 때문에 조회가 실패할 수 있다.
 * @param {string[]} args ['readiness', 프로젝트 절대 경로, Plan ID, Phase ID, Task ID, 'start'|'stage'|'review']
 */
export function readiness(args) {
  try {
    if (args.length !== 6 || args[0] !== 'readiness' || typeof args[1] !== 'string' || args[1].includes('\0') || !path.isAbsolute(args[1]) ||
        !readinessPoints.includes(args[5])) throw broken('usage');
    const key = { planId: args[2], phaseId: args[3], taskId: args[4] };
    if (!isTaskKey(key)) throw broken('usage');
    const result = judgeReadiness(projectPath(args[1]), key, args[5]);
    return { exit: result.status === 'ready' ? 0 : 1, result };
  } catch (caught) {
    const outcome = outcomeOf(caught);
    return { exit: exitOf(outcome.status), result: { status: 'blocked', reasons: [outcome.reason], affectedKeys: [] } };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 결과 기록(worktrees.md의 Result). 완료한 배정 Task의 근거 목록을 제어 폴더 `outbox/`에 새 파일 하나로 남긴다.
// 사용법: node worktrees.mjs result <프로젝트 절대 경로> <Plan ID> <Phase ID> <Task ID>
//         node worktrees.mjs result-status <프로젝트 절대 경로>
// result 출력: JSON 하나 {"status","reasons","resultId","operation","issues"}. result-status: {"status","reasons","results"}.
//   exit 0: recorded·exists·listed, exit 1: busy·conflict·blocked, exit 2: error
// 기록은 쓰기 잠금을 잡은 채 확인하고 outbox 파일 하나만 만든다. journal·적용 원장·Task 기록·history·Git은 바꾸지 않는다.
// Task 기록 검사(check-task-record.mjs)는 같은 폴더에 함께 배포되며(scripts/build-skills.mjs의 checkerImports) 별도 프로세스로 실행한다.

const resultKeys = ['version', 'resultId', 'rootId', 'batchId', 'workspaceId', 'task', 'revision', 'contractHash', 'integrationRequired',
  'commitOid', 'fromOid', 'noCommitReason', 'files', 'events'];
// 5부터 모으는 사유의 순서다. 1~4의 사유는 하나로 멈춘다.
const resultReasonOrder = ['evidence-missing', 'record-check', 'intent-open', 'history-missing', 'pointer-pending', 'commit-mismatch',
  'commit-unsupported', 'head-missing', 'contract-unreadable', 'files', 'history-secret'];
const reportNames = ['reference.md', 'design-guide-update.md', 'implementation.md', 'review.md', 'review-action.md', 'test.md',
  'guide-update.md', 'final-review.md', 'commit.md'];
const evidenceFolders = { evidence: 'evidence', captures: 'capture' };
// 기존 증거 예산(conventions.md의 합계 100개·20MB)이다. MB는 memory-tidy와 같이 10진수(20,000,000바이트)다.
const evidenceBudget = { files: 100, bytes: 20_000_000 };
const taskEventKindsInOrder = ['registered', 'revision', 'blocked', 'unblocked', 'done'];
const historyFileName = /^\d{4}-\d{2}-\d{2}\.md$/;
const historyRecordTitle = /^## \[기록 (\d+)\] (.*)$/;
/** journal과 수신 기록에 적을 수 있는 이력 번호다. 제목의 판독은 0이나 안전한 정수를 넘는 수도 기록으로 읽는다. */
const isRecordNumber = value => Number.isSafeInteger(value) && value > 0;

/** history 글의 기록들이다. 기록은 제목 줄부터 다음 기록 제목 전까지이고 끝의 빈 줄은 뺀다. 첫 제목 앞의 글은 기록이 아니다. */
function historyBlocks(text) {
  const lines = text.split('\n');
  const starts = [];
  lines.forEach((line, index) => {
    const match = historyRecordTitle.exec(line);
    if (match) starts.push({ index, record: Number(match[1]), title: match[2].trim() });
  });
  return starts.map((start, position) => {
    let end = position + 1 < starts.length ? starts[position + 1].index : lines.length;
    while (end > start.index + 1 && /^[ \t]*$/.test(lines[end - 1])) end--;
    return { record: start.record, title: start.title, lines: lines.slice(start.index, end) };
  });
}
/** 기록의 지문이다. 줄을 LF로 이은 UTF-8 바이트의 SHA-256이다. */
const blockDigest = lines => digest(Buffer.from(lines.join('\n'), 'utf8'));
// 링크가 아닌 Task 기준 경로 언급이다. 근거 폴더 이름 바로 뒤는 / 또는 \이고, 앞에 ./ 또는 .\가 붙어도 된다(앞 꼴은 1번, 경로는 2번 묶음).
// 다른 경로의 일부(`../T01/evidence/…`·`..\T01\evidence\…`·`x\evidence\…`)는 앞 글자로 거른다.
// 후보는 공백·괄호·따옴표·백틱·,·;·*·| 전까지(한글 파일 이름 포함), 그 안에서 \를 포함한 ASCII 경로 글자가 끝나는 곳까지, \ 앞의 ASCII 경로 글자가 끝나는 곳까지
// 셋이다(뒤에 붙은 조사·구두점 제외, 겹치면 하나). 끝의 \는 경로가 아니다(Markdown 줄 끝 강제 줄바꿈).
const evidenceMention = /(?<![A-Za-z0-9_.\/\\-])(\.[\/\\])?((?:evidence|captures)[\/\\][^\s`'"()<>[\]{}|,;*]+)/g;
/** 끝에 이어진 marks 글자를 뗀다. 끝에서부터 한 번만 훑는다. 끝 고정 정규식은 글 중간의 긴 기호 런에서 시작 위치마다 다시 훑어 런 길이의 제곱이 걸린다. */
const trimMarks = (value, marks) => {
  let end = value.length;
  while (end > 0 && marks.includes(value[end - 1])) end--;
  return value.slice(0, end);
};
const mentionCandidates = raw => [...new Set([
  trimMarks(raw, '.:!?\\'),
  trimMarks(/^[A-Za-z0-9._\/\\-]+/.exec(raw)[0], '.\\'),
  trimMarks(/^[A-Za-z0-9._\/-]+/.exec(raw)[0], '.\\'),
])];
// 비밀 형태 값이다. 기존 Secret Check의 이름 키워드는 보고서 문구(예: Secret Check 결과)에도 걸리므로 값의 형태로 한정한다.
// 규칙은 값이 있는지만 본다. 그래서 끝의 N자 이상은 {N}으로 적는다. {N,}은 글자마다 정규식 스택을 써서 수백만 자인 값에서 예외가 난다.
// 이름 앞에는 다른 이름 글자가 붙어도 된다(DB_PASSWORD, client_secret, access_token).
// 이름 뒤에는 이 순서로만 붙는다: 비밀 접미 key·access key·value(앞에 _·- 허용), 복수형 s, 키 재료 base64·base·passphrase·hash·salt,
// 환경 이름 prod·production·dev·development·test·staging·local(이 둘은 앞에 _·- 필요), 숫자(앞에 _·- 허용).
// 예: secretKey, aws_secret_access_key, token_value, SECRET_KEY_BASE, PRIVATE_KEY_PASSPHRASE, DB_PASSWORD_PROD, DB_PASSWORD_2, password1.
// 그래서 tokenizer·secretName·secret_check·TOKEN_LIMIT·passwordless·password_policy 같은 설정·평가 키는 비밀 이름이 아니다.
const secretSuffix = /(?:[_-]?(?:access[_-]?)?key|[_-]?value)?s?(?:[_-](?:base64|base|passphrase|hash|salt))?(?:[_-](?:prod|production|dev|development|test|staging|local))?(?:[_-]?[0-9]+)?/.source;
// 값은 placeholder(<…>·*…·${…}·(…)·{…}·[…])로 시작하지 않는 공백 없는 ASCII 8자 이상이다. 그래서 "Secret Check: 0건"·"토큰 336798(누적)" 같은 보고 문구는 걸리지 않는다.
const secretAssign = /["']?\s*[:=]\s*["']?(?![<*$({[])/.source;
const secretValue = /(?:(?!["'`<>])[\x21-\x7e]){8}/.source;
// token 계열(이름 뒤 접미를 모두 뺀 이름이 token으로 끝남. ACCESS_TOKEN_PROD 포함) 값은 숫자·쉼표만이면 비밀로 보지 않는다(total_tokens: 12345678 같은 개수 제외). 숫자·쉼표 뒤에 . ; ) ] } * _ | ! ? \만 이어지고
// 값이 끝나면 그 기호는 값이 아니다(문장 끝, JSON, Markdown 강조·표·줄 끝). 숫자에 다른 기호가 섞이면(1234-5678-9012, 1234.5678, -12345678, 12345678%) 비밀로 본다.
// 다른 이름은 숫자만인 값도 비밀로 본다.
const tokenCount = /(?![0-9,]+[.;)\]}*_|!?\\]*(?:["'`<>]|[^\x21-\x7e]|$))/.source;
const secretPatterns = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /(?<![A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}/,
  /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{22}/,
  /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20}/,
  /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}/,
  /(?<![A-Za-z0-9])xox[abposr]-[A-Za-z0-9-]{10}/,
  /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])/,
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}/,
  /(?<![A-Za-z0-9])sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20}/,
  // JWT(eyJ…10자 이상.…10자 이상.)다. eyJ마다 이름 글자의 끝까지 훑으면 길이의 제곱이 걸리므로, 첫 .에서 찾고 그 앞을 한 번 본다.
  // 둘째 조각 뒤에 .이 와야 하므로 10자 이상을 {10}과 *로 나눈다.
  /\.(?<=(?<![A-Za-z0-9])(?=eyJ[A-Za-z0-9_-]{10})eyJ[A-Za-z0-9_-]*\.)[A-Za-z0-9_-]{10}[A-Za-z0-9_-]*\./,
  // URL 자격 증명(스킴://이름:값@)이다. 이름은 비어도 되고(redis 등) %XX 바로 뒤에 와도 된다. 낱말마다 스킴 글자의 끝까지 훑지 않도록, ://에서 찾고 그 앞의 스킴을 한 번 본다.
  /:\/\/(?<=(?:\b|%(?:25)*[0-7][0-9a-f])[a-z][a-z0-9+.-]*:\/\/)[^\s/:@"'<>]*:[^\s/@"'<>]+@/i,
  // 이름과 값은 :·=로 이어지고 따옴표와 이름 뒤의 ]가 붙어도 된다(JSON, 객체, headers["…"] =). 쉼표로 이으면 둘 다 따옴표가 있어야 한다.
  // 인자(setHeader)나 통신 기록(HAR)의 name·value 칸이다. 따옴표 없는 쉼표는 문장이다.
  /\bAuthorization(?:["'`]?\]?\s*[:=]\s*["'`]?|["'`]\s*,\s*(?:["']value["']\s*:\s*)?["'`])(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8}/i,
  new RegExp(`(?:password|passwd|secret|api[_-]?key|private[_-]?key|credential)${secretSuffix}${secretAssign}${secretValue}`, 'i'),
  new RegExp(`token${secretSuffix}${secretAssign}${tokenCount}${secretValue}`, 'i'),
];
// 글자를 다른 글자로 적은 표기다. escaped는 색 코드(CSI, ESC를 글자로 적은 것 포함)와 JSON·JS 이스케이프, all은 거기에 ASCII의 %XX를 더한 것이다.
const escaped = /((?:\x1b|\\u001[bB]|\\x1[bB]|\\033)\[[0-?]*[ -/]*[@-~])|\\(?:u([0-9A-Fa-f]{4})|x([0-9A-Fa-f]{2})|([nrtbf"'/\\]))/g;
const wrappedText = { escaped, all: new RegExp(escaped.source + '|%([0-7][0-9A-Fa-f])', 'g') };
const escapedLetters = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
/**
 * 표기를 한 겹 푼 글이다. 이스케이프는 원래 글자로 바꾸고 NUL은 지운다. kind가 all이면 %XX도 함께 푼다. 길어지지 않는다.
 * 색 코드는 낱말과 값의 글자 사이에 있으면 공백으로 바꾸고, 아니면 지운다. 앞 낱말에 붙은 토큰은 떨어지고, 따옴표 안쪽의 값은 따옴표에 붙는다.
 * 한도(32 MiB)의 글에는 표기가 천만 개를 넘는다. replace는 그 결과를 모두 배열로 모아 메모리를 GB 단위로 쓰므로 버퍼에 이어 쓴다.
 */
function unwrapped(text, kind) {
  if (text.search(wrappedText[kind]) < 0) return text;
  const out = Buffer.allocUnsafe(text.length * 2);
  let size = 0, from = 0;
  for (const found of text.matchAll(wrappedText[kind])) {
    const [all, color, unicode, byte, letter, percent] = found, hex = unicode ?? byte ?? percent;
    size += out.write(text.slice(from, found.index), size, 'utf16le');
    from = found.index + all.length;
    let code = 0;
    if (hex) code = parseInt(hex, 16);
    else if (letter) code = (escapedLetters[letter] ?? letter).charCodeAt(0);
    else if (color && /[\w+/~.-]/.test(text[from] ?? '') && /\w/.test(out.toString('utf16le', Math.max(0, size - 2), size))) code = 32;
    if (code) size = out.writeUInt16LE(code, size);
  }
  size += out.write(text.slice(from), size, 'utf16le');
  return out.toString('utf16le', 0, size);
}
// 로그의 JSON 안에 JSON 글이 든 경우까지 본다.
const secretLayers = 2;
/**
 * 글에 비밀 형태 값이 있는지다. 원문을 먼저 보고, 표기를 푼 글도 두 겹까지 본다. 토큰 바로 앞이나 이름과 값 사이에 표기가 끼면 원문에서는 걸리지 않는다.
 * 겹마다 모두 푼 글과 이스케이프만 푼 글을 따로 본다. 값에 %2F가 든 주소는 %XX를 풀면 값 안의 /로 끊긴다. 두 글이 같으면 한 번만 본다.
 * NUL을 지우고 본다. 그래서 UTF-8로도 읽히는 BOM 없는 UTF-16의 ASCII 값도 이어진 글로 본다.
 */
function hasSecret(text) {
  const secret = shown => secretPatterns.some(pattern => pattern.test(shown));
  let all = text.replaceAll('\0', ''), partly = all;
  if (secret(all)) return true;
  for (let layer = 0; layer < secretLayers; layer++) {
    const before = [all, partly], same = all === partly && !/%[0-7][0-9A-Fa-f]/.test(all);
    all = unwrapped(all, 'all');
    partly = same ? all : unwrapped(partly, 'escaped');
    if (all !== before[0] && secret(all)) return true;
    if (partly !== all && partly !== before[1] && secret(partly)) return true;
    if (all === before[0] && partly === before[1]) return false;
  }
  return false;
}
/** history 기록 하나(제목 줄부터의 줄 배열)에 근거 목록과 같은 비밀 형태 값이 있는지다. 결과 기록 순서 8과 수집 순서 8이 쓴다. */
const historySecret = lines => hasSecret(lines.join('\n'));
const recordChecker = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-task-record.mjs');
const resultExit = status => ['recorded', 'exists', 'listed'].includes(status) ? 0 : status === 'error' ? 2 : 1;
const newCache = () => ({ phases: new Map(), tasks: new Map(), docs: new Map() });

/** 판정 순서 1·2의 공간이다. 배정 키는 보지 않는다. 판별의 판독 오류면 원래 오류가 cause에 있다. */
function resultSpace(project) {
  const control = controlFolder(project);
  if (!control) throw blocked('not-managed');
  const identity = inspect(['inspect', project]);
  if (identity.exit !== 0) {
    throw identity.exit === 1 ? blocked(identity.result.reason) : becauseOf(identity.detail.error, broken(identity.result.reason));
  }
  const { mode, rootId, workspaceId } = identity.result;
  if (mode === 'single') throw blocked('not-managed');
  if (mode === 'integration') throw blocked('integration-space');
  const registry = readRegistry(path.join(identity.detail.rootPath, '.memory', 'worktrees')).value;
  const { batch, space } = executionAssignment(registry, identity);
  if (!space) throw blocked(mode === 'root' ? 'not-assigned' : 'assignment-unreadable');
  if (!batch || !isId(batch.batchId) || typeof batch.baseOid !== 'string' || !oidText.test(batch.baseOid) || !tasksReadable(space)) {
    throw blocked('assignment-unreadable');
  }
  return { project, memory: path.dirname(control), control, root: mode === 'root', rootId, workspaceId, batchId: batch.batchId,
    baseOid: batch.baseOid, space };
}

/** 공간이 준비됐고 그 공간에 배정된 키인지 본다(판정 순서 3과 같은 순서). */
function assignedSpace(env, key) {
  if (env.space.state !== 'prepared') throw blocked('not-prepared');
  if (!env.space.tasks.some(item => sameTask(item.key, key))) throw blocked('not-assigned');
  return env;
}

/** 최초 판독과 같은 task.md를 대상으로 완료·검증표·리뷰 대조를 한 번에 확인한다. */
function recordCheckPasses(taskFile, expected) {
  if (!lstat(recordChecker)) throw broken('internal');
  const run = spawnSync(process.execPath, [recordChecker, taskFile, '--mode', 'gate'],
    { windowsHide: true, timeout: 120000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (run.error) throw broken('internal');
  if (run.status !== 0) return false;
  try {
    const result = JSON.parse(run.stdout);
    return result.mode === 'gate' && result.status === 'passed' && result.taskSHA256 === expected;
  } catch {
    return false;
  }
}

/** current의 Active Task가 이 task.md를 가리키는지 본다. 확인할 수 없으면 가리킨다고 본다. */
function currentPointsTo(memory, taskFile) {
  try {
    const file = path.join(memory, 'current.md');
    if (!lstat(file)) return false;
    const text = readSource(file, taskFileLimit);
    const doc = text === null ? null : markdownDoc(text);
    if (!doc) return true;
    const heading = doc.headings.find(item => item.level === 2 && item.title === 'Active Task');
    if (!heading) return false;
    return linkTargets(plainBody(doc, heading), memory).some(target => target.broken || samePath(target.file, taskFile));
  } catch {
    return true;
  }
}

/**
 * 이 Task의 history 기록이다. 제목이 Task 기록이고 기록 안의 링크가 이 task.md를 가리키는 것만 둔다.
 * 지문은 제목 줄부터 다음 기록 제목 전까지(끝의 빈 줄 제외, 줄 끝 LF)의 UTF-8 바이트다. 읽을 수 없거나 번호가 잘못됐으면 history-unreadable이다.
 * 기록 객체에 원문 줄을 대응시킨다. 비밀 검사와 수집 계획에서 같은 원문을 쓰며, 정렬해도 짝이 유지된다.
 */
function taskEvents(memory, key, taskFile, blocks) {
  const folder = path.join(memory, 'history');
  const titles = new Set(taskEventKindsInOrder.map(kind => `task-${kind}-${key.planId}-${key.taskId}`));
  const events = [];
  for (const { name, text } of historyTexts(memory, () => broken('history-unreadable'))) {
    for (const block of historyBlocks(text)) {
      if (!titles.has(block.title)) continue;
      if (!linkTargets(block.lines.slice(1), folder).some(target => !target.broken && samePath(target.file, taskFile))) continue;
      // 수신 기록이 받지 않는 번호를 결과로 내면 루트의 이후 모든 수집이 receipt-unreadable로 멈춘다.
      if (!isRecordNumber(block.record)) throw broken('history-unreadable', { taskOnly: true });
      const event = { record: block.record, date: name.slice(0, 10), title: block.title, sha256: blockDigest(block.lines) };
      events.push(event);
      blocks.set(event, block.lines);
    }
  }
  return events.sort((a, b) => a.record - b.record || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** 커밋 메시지의 마지막 trailer 블록에 Plan·Phase·Task가 각각 하나이고 Task 키와 같은지 본다. */
const commitIdentity = (project, commit, key) =>
  namedCommits(project, ['--no-walk', '--end-of-options', commit]).get(commit)?.keys.some(named => sameTask(named, key)) ?? false;

/**
 * rev-list의 인자로 고른 커밋마다 {parents(부모 수), keys(trailer가 적은 Task 키들), encoded(Git이 UTF-8로 옮긴 메시지가 적은 키 또는 null)}다.
 * 커밋이 많아도 Git을 두 번만 실행한다. Git의 %(trailers)는 사용자의 trailer.*·core.commentChar 설정에 따라 답이 달라지므로, 메시지를 받아 Git의 기본
 * 규칙으로 읽는다(messageTrailers). 인코딩 머리글이 실제 글자와 맞지 않으면 옮긴 메시지를 읽을 수 없고, ASCII와 다른 인코딩으로 쓴 메시지는 옮겨야 읽을
 * 수 있다. 그래서 머리글이 있는 커밋은 원문도 보고 어느 쪽이든 적은 키를 둔다. 메시지는 UTF-8이 아닐 수 있어 대체 문자로 읽는다.
 */
function namedCommits(project, args) {
  const list = (...format) => {
    const result = spawnGit(project, ['rev-list', ...format, ...args], undefined, gitTimeout);
    if (result.error || result.status !== 0) throw fail('git-error');
    return result.stdout.toString('utf8').split('\0');
  };
  const found = new Map();
  // 원문은 커밋마다 커밋 ID의 줄, 커밋의 머리글, 빈 줄, 네 칸 들여 쓴 메시지이고 NUL로 끝난다. 줄 끝의 공백은 없다.
  for (const [commit, ...lines] of list('--encoding=none', '--header').slice(0, -1).map(text => text.split('\n'))) {
    const body = lines.indexOf(''), header = lines.slice(0, body);
    if (!header.some(line => line.startsWith('encoding '))) continue;
    const key = trailerKey(lines.slice(body + 1).map(line => line.slice(4)).join('\n'));
    found.set(commit, { parents: header.filter(line => line.startsWith('parent ')).length, keys: key ? [key] : [], encoded: null });
  }
  // 옮긴 것은 커밋마다 `<커밋> <부모들>`과 메시지가 NUL로 나뉘어 있다.
  const fields = list('--encoding=UTF-8', '--no-commit-header', '--format=%x00%H %P%x00%B').slice(1);
  for (let index = 0; index < fields.length; index += 2) {
    const [commit, ...parents] = fields[index].split(' ').filter(Boolean), encoded = trailerKey(fields[index + 1]);
    const item = remember(found, commit, () => ({ keys: [] }));
    Object.assign(item, { parents: parents.length, encoded });
    if (encoded && !item.keys.some(key => sameTask(key, encoded))) item.keys.push(encoded);
  }
  return found;
}

/** 커밋 메시지의 trailer에 Plan·Phase·Task가 각각 하나면 그 Task 키, 아니면 null이다. 이름은 대소문자까지 같아야 하고, 대소문자만 다른 것도 함께 센다. */
function trailerKey(message) {
  const found = { plan: [], phase: [], task: [] };
  for (const line of messageTrailers(message)) {
    const match = /^([^:\s]+)[ \t]*:[ \t]*(.*)$/.exec(line), name = match?.[1].toLowerCase();
    if (match && Object.hasOwn(found, name)) found[name].push({ label: match[1], value: match[2].trim() });
  }
  const [planId, phaseId, taskId] = [['plan', 'Plan'], ['phase', 'Phase'], ['task', 'Task']]
    .map(([name, label]) => found[name].length === 1 && found[name][0].label === label ? found[name][0].value : null);
  return planId === null || phaseId === null || taskId === null ? null : { planId, phaseId, taskId };
}

/**
 * 커밋 메시지의 마지막 trailer 블록에 있는 trailer 줄들이다. Git이 기본 설정에서 %(trailers:only,unfold)로 고르는 것과 같다. 이어 쓴 줄은 한 줄로 잇는다.
 * - 가위표 줄부터의 글과, 끝의 주석(`#`)·빈 줄·옛 충돌 목록은 메시지로 보지 않는다.
 * - 첫 문단은 제목이라 trailer가 아니다(앞에 빈 줄이 없다). 마지막 문단의 줄이 모두 trailer이거나, Git이 만든 줄이 있고 trailer가 4분의 1 이상이면 그 문단이 블록이다.
 */
function messageTrailers(message) {
  const blank = line => /^[ \t\r]*$/.test(line), trailer = line => /^[A-Za-z0-9-]+[ \t]*:/.test(line);
  const lines = message.split('\n');
  lines.splice(0, Math.max(0, lines.findIndex(line => !blank(line))));
  const cut = lines.findIndex(line => /^# -{24} >8 -{24}\r?$/.test(line)), limit = cut < 0 ? lines.length : cut;
  let ignored = 0, conflicts = false;
  for (let index = 0; index < limit; index++) {
    const line = lines[index];
    if (line === 'Conflicts:') conflicts = true;
    if (line === '' || line.startsWith('#') || line === 'Conflicts:') ignored ||= index;
    else if (ignored && !(conflicts && line.startsWith('\t'))) { ignored = 0; conflicts = false; }
  }
  const end = ignored || limit;
  let first = end, trailers = 0, others = 0, indented = 0, generated = false, started = false;
  for (let index = end - 1; index >= 0; index--) {
    const line = lines[index];
    if (line.startsWith('#')) { others += indented; indented = 0; }
    else if (blank(line)) {
      if (!started) continue;
      others += indented;
      if (generated && trailers * 3 >= others || trailers && !others) first = index + 1;
      break;
    } else {
      started = true;
      const made = /^(?:Signed-off-by: |\(cherry picked from commit )/.test(line);
      if (made || trailer(line)) { trailers++; indented = 0; generated ||= made; }
      else if (/^[ \t\r]/.test(line)) indented++;
      else { others += indented + 1; indented = 0; }
    }
  }
  const found = [];
  let open = false;
  for (const line of lines.slice(first, end)) {
    if (open && /^[ \t\r]/.test(line)) found.push(`${found.pop()} ${line.trimStart()}`);
    else if ((open = trailer(line))) found.push(line);
  }
  // CRLF로 쓴 메시지의 CR도 값이 아니다.
  return found.map(line => line.trimEnd());
}

/** 커밋의 부모 커밋 ID들이다. */
function commitParents(project, commit) {
  const result = git(project, ['show', '-s', '--no-show-signature', '--no-notes', '--no-color', '--format=%P', '--end-of-options', commit, '--']);
  if (result.status !== 0 || !result.stdout.endsWith('\n')) throw fail('git-error');
  const parents = result.stdout.slice(0, -1).split(' ').filter(Boolean);
  if (parents.some(parent => !oidText.test(parent))) throw fail('git-error');
  return parents;
}

/** Workflow 표 Evidence 열의 칸들이다. */
function workflowEvidenceCells(task) {
  const heading = task.doc.headings.find(item => item.level === 2 && item.title === 'Workflow');
  const lines = heading ? sectionLines(task.doc, heading) : [];
  const start = lines.findIndex(line => tableCells(line)?.[0] === 'Stage');
  if (start < 0) return [];
  const at = tableCells(lines[start]).indexOf('Evidence');
  if (at < 0) return [];
  const cells = [];
  for (let index = start + 1; index < lines.length; index++) {
    const row = tableCells(lines[index]);
    if (!row) break;
    if (!row.every(cell => /^:?-+:?$/.test(cell)) && row[at]) cells.push(row[at]);
  }
  return cells;
}

// 대소문자만 다른 이름인지 보는 두 변환이다. 하나라도 같으면 같은 이름이다(samePath와 같은 기준).
const caseFolds = [text => text.toLowerCase(), text => text.toUpperCase()];
const foldedName = name => caseFolds.map(fold => fold(name));

/**
 * 폴더 항목을 이름으로 찾는 색인이다. alike는 samePath와 같은 기준이지만, 항목마다 부르지 않고 찾는 이름을 변환한 두 글(foldedName)로 찾는다.
 * 폴더마다 긴 이름을 다시 바꾸지 않도록 변환은 부르는 쪽이 한 번만 한다.
 * 목록에 같은 이름이 둘 이상이면(UTF-8이 아닌 이름은 같은 대체 글자로 읽힐 수 있다) 모두 돌려준다.
 */
function nameIndex(entries) {
  const groupBy = convert => {
    const groups = new Map();
    for (const entry of entries) {
      const name = convert(entry.name);
      const group = groups.get(name);
      if (group) group.push(entry);
      else groups.set(name, [entry]);
    }
    return groups;
  };
  const exact = groupBy(name => name);
  let cases = null;
  return {
    lengths: [...new Set(entries.map(entry => entry.name.length))],
    exact: name => exact.get(name) ?? [],
    alike(folded) {
      cases ??= caseFolds.map(groupBy);
      return [...new Set(cases.flatMap((groups, index) => groups.get(folded[index]) ?? []))];
    },
  };
}

/**
 * 근거 목록 하나를 만드는 동안 쓰는 폴더 목록이다. 폴더마다 한 번만 읽고, 읽지 못한 폴더는 null이다.
 * names는 이름만, entries는 항목 종류까지 읽는다. 종류를 확인하다가만 실패할 수도 있어 둘을 섞지 않는다.
 */
function folderListings() {
  const once = read => {
    const listings = new Map();
    return folder => {
      if (!listings.has(folder)) {
        let entries = null;
        try { entries = read(folder); }
        catch { /* 읽지 못한 폴더다 */ }
        listings.set(folder, entries && nameIndex(entries));
      }
      return listings.get(folder);
    };
  };
  return {
    names: once(folder => fs.readdirSync(folder).map(name => ({ name }))),
    entries: once(folder => fs.readdirSync(folder, { withFileTypes: true })),
  };
}

/**
 * Task 폴더 기준 경로(구성 요소 배열)의 파일을 읽는다. 구성 요소마다 링크가 아니고 폴더 항목 이름과 글자 그대로 같아야 한다.
 * 결과는 {bytes} 또는 {issue}이고, 없으면 {absent}, 폴더면 {directory}다.
 */
function taskFileAt(folders, dir, parts) {
  let current = dir;
  for (const [index, part] of parts.entries()) {
    const names = folders.names(current);
    if (!names) return { issue: 'unreadable' };
    const next = path.join(current, part);
    if (!names.exact(part).length) {
      let other = null;
      try { other = lstat(next); } catch { /* 별칭 여부만 본다 */ }
      return other || names.alike(foldedName(part)).length ? { issue: 'path-alias' } : { absent: true };
    }
    current = next;
    let stat;
    try { stat = fs.lstatSync(current, { bigint: true }); }
    catch { return { issue: 'unreadable' }; }
    if (stat.isSymbolicLink()) return { issue: 'link' };
    if (index < parts.length - 1) {
      if (!stat.isDirectory()) return { absent: true };
      if (!isCanonical(current)) return { issue: 'link' };
      continue;
    }
    if (stat.isDirectory()) return { directory: true };
    if (!stat.isFile() || stat.nlink > 1n || !isCanonical(current)) return { issue: 'link' };
    if (stat.size > BigInt(contentLimit)) return { issue: 'unreadable' };
    try { return { bytes: readHandle(current, stat, Number(stat.size), 'unreadable-control') }; }
    catch { return { issue: 'unreadable' }; }
  }
  return { absent: true };
}

/**
 * 형식이 맞지 않는 언급 후보가 실제 항목에 닿는지 본다. 폴더 목록의 이름만 대조하고 그 이름으로 파일을 열지 않는다
 * (장치 이름·대체 스트림 표기를 파일 시스템에 넘기지 않는다). fileOnly면 마지막 항목이 폴더일 때 없는 것으로 본다.
 * 단계마다 글자 그대로 같은 항목이 있으면 그 항목만 따라간다. 없고 caseless면 대소문자만 다른 항목을 모두 시도해 하나라도 닿으면 있는 것이다
 * (`/` 언급의 path-alias와 같은 기준. \가 섞인 언급의 대조에 쓴다). 목록을 읽지 못한 갈래는 닿지 않은 것으로 본다.
 * 다음 단계는 언급 글자가 아니라 찾은 항목의 실제 이름으로 이어 가므로, 대소문자를 구분하는 파일 시스템에서도 중간 폴더가 같다.
 * 이름 바로 뒤에 #·?가 이어지는 파일에도 닿은 것이다(뒤는 줄 번호 같은 조각이고, 이름 자체에도 #·?가 들 수 있다). skip은 부르는 쪽이 따로 보는 경로다.
 * #·?마다 끊은 이름을 찾지 않고 목록에 있는 이름의 길이에서만 끊어 대조하므로, #·?가 길게 이어져도 길이의 제곱이 걸리지 않는다.
 */
function entryExists(folders, dir, parts, fileOnly = false, caseless = false, skip = null) {
  // 구성 요소마다 변환한 이름이다. 대소문자만 다른 폴더가 많아도 한 번만 바꾼다.
  const folded = [];
  const reaches = (folder, index) => {
    const entries = folders.entries(folder);
    if (!entries) return false;
    const part = parts[index];
    const named = (text, fold) => {
      const exact = entries.exact(text);
      return exact.length || !caseless ? exact : entries.alike(fold());
    };
    const cut = length => {
      const text = part.slice(0, length);
      return /[#?]/.test(part.charAt(length)) && [...parts.slice(0, index), text].join('/') !== skip &&
        named(text, () => foldedName(text)).some(item => item.name.length === length && !item.isDirectory());
    };
    if (entries.lengths.some(cut)) return true;
    const matches = named(part, () => folded[index] ??= foldedName(part));
    if (index === parts.length - 1) return matches.some(item => !fileOnly || !item.isDirectory());
    return matches.some(item => item.isDirectory() && reaches(path.join(folder, item.name), index + 1));
  };
  return reaches(dir, 0);
}

/** `evidence/`·`captures/`의 파일 수와 바이트 합이다. 링크는 따라가지 않고 한 항목으로 센다. */
function evidenceBudgetOf(dir) {
  let files = 0, bytes = 0, unreadable = false;
  const walk = folder => {
    let entries;
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); }
    catch { unreadable = true; return; }
    for (const entry of entries) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) { walk(file); continue; }
      files++;
      try { bytes += fs.lstatSync(file).size; }
      catch { unreadable = true; }
    }
  };
  for (const name of Object.keys(evidenceFolders)) {
    let stat;
    try { stat = lstat(path.join(dir, name)); }
    catch { unreadable = true; continue; }
    if (!stat) continue;
    if (stat.isDirectory() && !stat.isSymbolicLink()) walk(path.join(dir, name));
    else files++;
  }
  return { files, bytes, unreadable };
}

/**
 * 인용 표기 하나를 Task 폴더 기준 근거 경로로 푼다. 근거 폴더 밖이면 null, 형식이 틀리면 {issue}다. 링크의 % 표기를 풀 수 없으면 {broken}이다.
 * 형식이 틀린 경로는 보고 원문이라 출력하지 않는다(path null. 부르는 쪽이 인용을 담은 기록 md 경로로 바꾼다).
 * #·? 뒤는 조각·질의라 뺀다. whole이면 빼지 않는다(언급의 이름에 #·?가 들었는지 볼 때).
 */
function citedPath(dir, raw, linked, whole = false) {
  if (linkScheme.test(raw) || raw.startsWith('/') || raw.startsWith('#')) return null;
  let text = whole ? raw : raw.split('#')[0].split('?')[0];
  if (linked) {
    try { text = decodeURIComponent(text); }
    catch { return { broken: true }; }
  }
  if (!text) return null;
  const slashed = text.replaceAll('\\', '/');
  // whole이면 나누지 않고 푼다. 나눠 풀면 Windows에서 C:x 꼴 이름이 드라이브로 읽힌다.
  const file = resolveParts(dir, whole ? [slashed] : slashed.split('/'));
  if (!insideFolder(dir, file)) return null;
  const parts = path.relative(dir, file).split(path.sep);
  const folder = Object.keys(evidenceFolders).find(name => samePath(name, parts[0]));
  if (!folder || parts.length < 2) return null;
  const relative = parts.join('/');
  // \가 섞인 인용이면 literal(글자 그대로의 이름)을 함께 돌려준다. 링크는 path를 보고하고, 언급은 이름 형식과 관계없이
  // parts(\를 구분자로 읽은 경로)와 literal로 실제 파일을 대조한다.
  const literal = slashed === text ? null : text.split('/');
  if (!relativeParts(relative)) return { issue: 'path-escape', path: null, parts, literal };
  if (parts[0] !== folder) return { issue: 'path-alias', path: relative, parts, literal };
  if (literal) return { issue: 'path-escape', path: relative, parts, literal };
  return { path: relative, parts, purpose: evidenceFolders[folder] };
}

/** 근거 목록이다(worktrees.md의 근거 목록). 걸린 파일은 issues에 사유와 Task 기준 경로로 둔다. */
function evidenceList(task) {
  const dir = task.dir;
  const folders = folderListings();
  const files = new Map();
  const issues = new Map();
  const issue = (reason, relative) => issues.set(`${reason}\0${relative ?? ''}`, { reason, path: relative ?? null });
  const texts = [];
  const take = (relative, parts, purpose) => {
    if (files.has(relative)) return true;
    const found = taskFileAt(folders, dir, parts);
    if (found.issue) { issue(found.issue, relative); return true; }
    if (found.directory) return true;
    if (!found.bytes) return false;
    files.set(relative, { path: relative, purpose, bytes: found.bytes.length, sha256: digest(found.bytes) });
    const text = sourceText(found.bytes);
    // UTF-8로 읽히지 않으면(BOM 있는 UTF-16·CP949 캡처 등) latin1로 푼다.
    if (hasSecret(text ?? found.bytes.toString('latin1'))) issue('secret', relative);
    // 기록 md는 UTF-8로 읽히고 NUL이 없어야 한다. BOM 없는 UTF-16은 UTF-8로 읽혀도 NUL이 끼어 인용을 찾을 수 없다.
    if (['task', 'report'].includes(purpose)) {
      if (text === null || text.includes('\0')) issue('unreadable', relative);
      else texts.push({ record: relative, text });
    }
    return true;
  };

  // 기록 md: task.md, 표준 단계 보고 이름의 파일, Workflow Evidence 열이 상대 링크로 가리키는 Task 폴더 바로 아래의 md.
  take('task.md', ['task.md'], 'task');
  const names = folders.names(dir);
  if (!names) issue('unreadable', null);
  for (const name of reportNames) if (names?.exact(name).length) take(name, [name], 'report');
  for (const target of linkTargets(workflowEvidenceCells(task), dir)) {
    if (target.broken || path.dirname(target.file) !== dir) continue;
    const name = path.basename(target.file);
    if (!name.toLowerCase().endsWith('.md') || samePath(name, 'task.md')) continue;
    if (!relativeParts(name)) { issue('path-escape', 'task.md'); continue; }
    if (!take(name, [name], 'report')) issue('missing', name);
  }

  // 인용 증거: 기록 md의 상대 링크와 Task 기준 경로 언급.
  // 링크는 형식·별칭·누락을 issues에 둔다. 언급은 후보마다 형식이 맞고 파일(또는 걸린 항목)이 있을 때만 인용이다.
  // 형식이 맞지 않는 언급 후보가 실제 항목 이름과 같으면 옮길 수 없는 인용이므로 그 기록 md를 path-escape로 둔다.
  // \가 섞인 언급(앞에 붙은 .\ 포함)은 이름 형식과 관계없이 \를 구분자로 읽은 경로나 글자 그대로의 이름에 실제 파일이 있을 때 같다.
  // 이름이 대소문자만 다른 실제 파일도 같고(여럿이면 하나라도 파일에 닿을 때), 폴더만 가리키면 건너뛴다
  // (형식이 맞지 않는 이름이 글자 그대로 같으면 위 규칙대로 폴더여도 걸린다).
  const reachesFile = (item, skip) => [item.parts, item.literal].some(parts => entryExists(folders, dir, parts, true, true, skip));
  // 이름에도 #·?가 들 수 있으므로 그 뒤를 빼지 않은 글(whole)로도 파일을 찾는다. /만 쓴 언급은 글자 그대로 같은 이름만 본다.
  // 뺀 글이 형식에 맞는 / 경로면 그 경로(plain)는 / 언급으로 본다.
  const reachesWhole = (whole, plain) => whole.literal ? reachesFile(whole, plain)
    : whole.parts.join('/') !== plain && entryExists(folders, dir, whole.parts, true, false, plain);
  for (const { record, text } of texts) {
    for (const line of text.split('\n')) {
      // 링크 대상의 글자 범위다. 링크 쪽이 #·? 앞까지의 경로로 보고하므로, 같은 글을 언급으로 한 번 더 보고하지 않는다.
      // 링크 글·제목·참조 정의의 이름은 대상이 아니므로 그 안의 언급은 언급으로 본다. % 표기를 풀 수 없는 대상도 링크 쪽이 건너뛰므로 언급으로 본다.
      const targetSpan = (start, raw) => {
        const found = citedPath(dir, raw, true);
        if (found?.broken) return [];
        if (found?.issue) issue(found.issue, found.path ?? record);
        else if (found && !take(found.path, found.parts, found.purpose)) issue('missing', found.path);
        return [[start, start + raw.length]];
      };
      const linkSpans = [...linkSearchText(line).matchAll(inlineLink)]
        .flatMap(match => targetSpan(match.index + match[0].indexOf(match[1], 2), match[1]));
      const definition = line.match(referenceDefinition);
      const [definitionSpan] = definition ? targetSpan(definition[0].lastIndexOf(definition[2]), definition[2]) : [];
      const within = (range, index) => Boolean(range) && index >= range[0] && index < range[1];
      // 인라인 링크의 범위는 앞에서부터 서로 겹치지 않고 언급도 앞에서부터 보므로, 지나간 범위는 다시 보지 않는다.
      let passed = 0;
      const inLink = index => {
        while (passed < linkSpans.length && linkSpans[passed][1] <= index) passed++;
        return within(linkSpans[passed], index) || within(definitionSpan, index);
      };
      for (const match of line.matchAll(evidenceMention)) {
        // 앞의 .\는 \가 섞인 언급이므로 후보에 남긴다. ./는 지금처럼 뗀다.
        const mention = match[1] === '.\\' ? match[1] + match[2] : match[2];
        const linked = /[\\#?]/.test(mention) && inLink(match.index);
        for (const raw of mentionCandidates(mention)) {
          const found = citedPath(dir, raw, false);
          const whole = !linked && /[#?]/.test(raw) ? citedPath(dir, raw, false, true) : null;
          if (whole && reachesWhole(whole, found && !found.literal ? found.path : null)) { issue('path-escape', record); break; }
          if (!found) continue;
          if (found.issue) {
            const real = (found.path === null && entryExists(folders, dir, found.parts)) || (found.literal && !linked && reachesFile(found));
            if (real) { issue('path-escape', record); break; }
            continue;
          }
          if (take(found.path, found.parts, found.purpose)) break;
        }
      }
    }
  }

  const budget = evidenceBudgetOf(dir);
  if (budget.unreadable) issue('unreadable', null);
  if (budget.files > evidenceBudget.files || budget.bytes > evidenceBudget.bytes) issue('budget', null);
  const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  return {
    files: [...files.values()].sort((a, b) => order(a.path, b.path)),
    issues: [...issues.values()].sort((a, b) => order(a.path ?? '', b.path ?? '') || order(a.reason, b.reason)),
  };
}

/**
 * 기록 순서 4~8과 9의 크기 확인이다. 아무것도 쓰지 않는다. 1~4의 사유는 Outcome으로 던지고, 5부터는 reasons에 모은다.
 * 사유가 없으면 record(기록 객체)·bytes(기록할 바이트)·resultId와 수집용 blocks를 돌려준다. 크기 사유(record-too-large)에는 resultId도 함께 둔다.
 */
function buildResult(env, key, seen = {}) {
  const cache = newCache();
  const located = locateTask(env.memory, key, cache);
  if (!located.task) throw blocked('task-unreadable');
  const task = located.task;
  if (task.status !== 'done') throw blocked('not-done');
  const taskFile = path.join(task.dir, 'task.md');
  const reasons = new Set();
  // 수집 순서 6이 결과 ID 전에 멈춘 경우(사유든 예외든)의 새 완료 대조에 쓴다. 커밋은 완료 근거를 읽은 뒤에만 정한다.
  seen.revision = task.revision;

  // 5. 완료 확인.
  const evidence = completionEvidence(env.project, task);
  seen.commitOid = evidence ? evidence.commit : undefined;
  let integrationRequired = true, noCommitReason = null, fromOid = null;
  if (!evidence) reasons.add('evidence-missing');
  else if (evidence.commit === null) {
    const policy = commitPolicy(task);
    if (policy === 'auto') integrationRequired = false;
    else if (policy !== 'none') reasons.add('evidence-missing');
    noCommitReason = workflowRow(task, 'commit').reason.trim();
  }
  if (!recordCheckPasses(taskFile, task.recordSHA256)) reasons.add('record-check');
  try { if (lstat(path.join(task.dir, 'work', 'commit-intent.json'))) reasons.add('intent-open'); }
  catch { reasons.add('intent-open'); }
  const blocks = new Map();
  const events = taskEvents(env.memory, key, taskFile, blocks);
  if (events.filter(event => event.title === `task-done-${key.planId}-${key.taskId}`).length !== 1) reasons.add('history-missing');
  if (currentPointsTo(env.memory, taskFile)) reasons.add('pointer-pending');
  if (evidence?.commit) {
    if (!commitIdentity(env.project, evidence.commit, key) || containsCommit(env.project, evidence.commit, env.baseOid)) reasons.add('commit-mismatch');
    const parents = commitParents(env.project, evidence.commit);
    if (parents.length === 1) fromOid = parents[0];
    else reasons.add('commit-unsupported');
    if (!containsCommit(env.project, evidence.commit, 'HEAD')) reasons.add('head-missing');
  }

  // 6. 이 공간의 기록으로 계산한 계약 지문.
  const after = predecessorsOf(env.memory, task, cache);
  const contract = after.missing.length ? null : contractHashOf(env.memory, task, after.list.map(item => item.key), cache);
  if (!contract?.hash) reasons.add('contract-unreadable');

  // 7. 근거 목록.
  const listing = evidenceList(task);
  if (listing.issues.length) reasons.add('files');
  const recordedTask = listing.files.find(item => item.path === 'task.md');
  if (recordedTask?.sha256 !== task.recordSHA256) reasons.add('record-check');

  // 8. events로 옮길 history 기록의 비밀 형태 검사다(수집 순서 8과 같은 검사). 수집이 루트로 옮기므로 기록 전에 막는다.
  if ([...blocks.values()].some(historySecret)) reasons.add('history-secret');
  if (reasons.size) return { reasons: resultReasonOrder.filter(code => reasons.has(code)), issues: listing.issues };

  // 9. 결과 ID와 기록.
  const commitOid = evidence.commit;
  const noCommit = commitOid ? null : digest(Buffer.from(noCommitReason, 'utf8'));
  const resultId = hashOf(['prj-memory-result', 1, env.rootId, env.batchId, env.workspaceId, key.planId, key.phaseId, key.taskId,
    task.revision, commitOid, noCommit]);
  const record = { version: 1, resultId, rootId: env.rootId, batchId: env.batchId, workspaceId: env.workspaceId, task: taskKeyOf(key),
    revision: task.revision, contractHash: contract.hash, integrationRequired, commitOid, fromOid, noCommitReason, files: listing.files, events };
  const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n', 'utf8');
  // 결과 기록의 판독 한도(readOutbox)를 넘으면 쓰지 않는다. 쓴 뒤 읽지 못하면 이 공간의 결과 기록·상태 확인·수집이 모두 outbox-unreadable로 멈추기 때문이다.
  if (bytes.length > recordLimit) return { reasons: ['record-too-large'], issues: [], resultId };
  return { reasons: [], issues: [], resultId, record, bytes, blocks };
}

/** 제어 폴더 `outbox/`의 기록들이다. 없으면 빈 배열, 읽을 수 없거나 형식이 다르면 outbox-unreadable이다. */
function readOutbox(control) {
  const folder = path.join(control, 'outbox');
  const unreadable = () => broken('outbox-unreadable');
  let stat, names;
  try { stat = lstat(folder); }
  catch { throw unreadable(); }
  if (!stat) return [];
  if (stat.isSymbolicLink() || !stat.isDirectory() || !isCanonical(folder)) throw unreadable();
  try { names = fs.readdirSync(folder); }
  catch { throw unreadable(); }
  return names.sort().map(name => {
    if (!/^[0-9a-f]{64}\.json$/.test(name)) throw unreadable();
    const bytes = readPlain(path.join(folder, name), recordLimit, unreadable);
    const value = bytes && parseStrict(bytes, resultKeys);
    if (!value || value.resultId !== name.slice(0, 64) || !isTaskKey(value.task) || !Number.isSafeInteger(value.revision) ||
        !integerText(value, 'revision') || !(value.commitOid === null || typeof value.commitOid === 'string' && oidText.test(value.commitOid))) {
      throw unreadable();
    }
    return { name, bytes, value };
  });
}

/** 만든 결과를 outbox와 대조한다: same(같은 바이트), changed(같은 ID의 다른 바이트), clash(같은 Task·커밋의 다른 기록), none. */
function outboxVerdict(outbox, built) {
  const { record } = built;
  const same = outbox.find(item => item.value.resultId === built.resultId);
  if (same) return same.bytes.equals(built.bytes) ? 'same' : 'changed';
  const clash = outbox.some(item => sameTask(item.value.task, record.task) && (record.commitOid !== null
    ? item.value.commitOid === record.commitOid : item.value.commitOid === null && item.value.revision === record.revision));
  return clash ? 'clash' : 'none';
}

/** 같은 Task의 재실행이 중단된 자기 잠금을 이어받도록 정한 operationId다. */
const resultOperation = (workspaceId, key) => hashOf(['result', workspaceId, key.planId, key.phaseId, key.taskId]).slice(0, 32);

/**
 * 완료한 배정 Task의 결과를 기록한다(worktrees.md의 Result).
 * @param {string[]} args ['result', 프로젝트 절대 경로, Plan ID, Phase ID, Task ID]
 * @param {{onStep?:(name:string, detail?:object)=>void}} [hooks] 테스트가 단계 경계를 관측하거나 중단하려고 넘기는 콜백이다.
 */
export function result(args, hooks = {}) {
  const step = (name, detail) => hooks.onStep?.(name, detail);
  const ctx = { step, phase: 'checking', own: null, journalKind: 'none' };
  const finish = (status, extra = {}) => {
    if (ctx.own && ctx.phase !== 'released') {
      step('releasing');
      release(ctx.own);
      ctx.phase = 'released';
    }
    const out = { status, reasons: [], resultId: null, operation: null, issues: [], ...extra };
    return { exit: resultExit(status), result: out };
  };
  try {
    if (args.length !== 5 || args[0] !== 'result' || typeof args[1] !== 'string' || args[1].includes('\0') || !path.isAbsolute(args[1])) {
      throw broken('usage');
    }
    const key = { planId: args[2], phaseId: args[3], taskId: args[4] };
    if (!isTaskKey(key)) throw broken('usage');
    const project = projectPath(args[1]);
    let env = assignedSpace(resultSpace(project), key);
    Object.assign(ctx, { memory: env.memory, control: env.control });
    ctx.request = { operationId: resultOperation(env.workspaceId, key), workspaceId: env.workspaceId,
      generation: env.root ? readRegistry(env.control).value.generation : null };
    ctx.own = acquire(env.memory, env.control, ctx.request, randomHex());
    step('locked', { takeover: ctx.own.takeover });
    env = assignedSpace(resultSpace(project), key);
    const journal = readJournal(env.control);
    // 이 명령은 journal을 쓰지 않는다. 넘겨받은 잠금에 같은 ID의 journal이 있으면 다른 요청이 그 ID를 쓴 것이므로 잠금을 남긴다.
    if (ctx.own.takeover && journal && journal.operationId === ctx.request.operationId) throw blocked('request-mismatch');
    if (journal && journal.step !== 'done') throw blocked('journal-conflict');
    const built = buildResult(env, key);
    if (built.reasons.length) return finish('blocked', { reasons: built.reasons, issues: built.issues });
    const verdict = outboxVerdict(readOutbox(env.control), built);
    if (verdict !== 'none') {
      return finish(verdict === 'same' ? 'exists' : 'conflict', { reasons: verdict === 'same' ? [] : ['conflict'], resultId: built.resultId });
    }
    ensureFolder(env.memory, ['worktrees', 'outbox'], () => broken('outbox-unreadable'));
    step('writing', { resultId: built.resultId });
    const created = publish(env.memory, path.join(env.control, 'outbox', `${built.resultId}.json`), built.record);
    step('written', { created });
    if (created) return finish('recorded', { resultId: built.resultId });
    const again = outboxVerdict(readOutbox(env.control), built);
    return finish(again === 'same' ? 'exists' : 'conflict', { reasons: again === 'same' ? [] : ['conflict'], resultId: built.resultId });
  } catch (caught) {
    let outcome = outcomeOf(caught);
    if (ctx.phase !== 'released' && !abandon(ctx)) outcome = broken('write-failed');
    const { operation = null } = outcome.extra;
    return { exit: resultExit(outcome.status), result: { status: outcome.status, reasons: [outcome.reason], resultId: null, operation, issues: [] } };
  }
}

/** 배정 Task 하나의 상태다(worktrees.md의 결과 상태). 판독 오류는 던진다. */
function resultState(env, key, outbox) {
  const operation = resultOperation(env.workspaceId, key);
  try {
    const built = buildResult(env, key);
    if (built.reasons.length) return { key, state: 'held', resultId: null, operation, reasons: built.reasons, issues: built.issues };
    const verdict = outboxVerdict(outbox, built);
    const state = { same: 'recorded', changed: 'changed', clash: 'conflict', none: 'unrecorded' }[verdict];
    return { key, state, resultId: built.resultId, operation, reasons: [], issues: [] };
  } catch (caught) {
    const outcome = outcomeOf(caught);
    // 이 Task 기록만의 문제는 그 Task만 보류하고, 공간 전체를 읽지 못한 오류는 전체를 멈춘다.
    if (outcome.status === 'error' && !outcome.extra.taskOnly) throw caught;
    if (outcome.reason === 'not-done') return { key, state: 'pending', resultId: null, operation, reasons: [], issues: [] };
    return { key, state: 'held', resultId: null, operation, reasons: [outcome.reason], issues: [] };
  }
}

/**
 * 이 공간의 배정 Task마다 결과 기록 상태를 쓰기 없이 확인한다. 잠금을 잡지 않으므로 그 순간의 관측이다.
 * @param {string[]} args ['result-status', 프로젝트 절대 경로]
 */
export function resultStatus(args) {
  try {
    if (args.length !== 2 || args[0] !== 'result-status' || typeof args[1] !== 'string' || args[1].includes('\0') || !path.isAbsolute(args[1])) {
      throw broken('usage');
    }
    const env = resultSpace(projectPath(args[1]));
    if (env.space.state !== 'prepared') throw blocked('not-prepared');
    const outbox = readOutbox(env.control);
    const tasks = [...env.space.tasks].sort((a, b) => a.order - b.order || keyOrder(a.key, b.key));
    const results = tasks.map(item => resultState(env, taskKeyOf(item.key), outbox));
    return { exit: 0, result: { status: 'listed', reasons: [], results } };
  } catch (caught) {
    const outcome = outcomeOf(caught);
    return { exit: resultExit(outcome.status), result: { status: outcome.status, reasons: [outcome.reason], results: [] } };
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 결과 수집(worktrees.md의 Collection). 완료한 배정 Task의 결과를 루트 `.memory`로 옮기고 수신 기록을 남긴다.
// 사용법: node worktrees.mjs collect <프로젝트 절대 경로> [<Plan ID> <Phase ID> <Task ID>]
// 출력: JSON 하나 {"status","reasons","results"}. 경로와 기록 원문은 옮기지 않는다.
//   exit 0: 모든 Task가 collected·duplicate·pending, exit 1: retry·stale·blocked가 있거나 정책상 멈춤, exit 2: 사용·판독 오류
// 루트의 쓰기 잠금·journal(kind collect)·중단 복구를 관문과 같은 규칙으로 쓴다(적용 원장 없음). 출처 공간에는 쓰지 않는다.

const receiptKeys = ['version', 'resultId', 'rootId', 'batchId', 'workspaceId', 'task', 'revision', 'commitOid', 'result', 'files', 'events',
  'receivedAt'];
const receiptName = /^([0-9a-f]{64})\.json$/;
const receiptTarget = /^worktrees\/receipts\/([0-9a-f]{64})\.json$/;
const seedKeys = ['version', 'batchId', 'workspaceId', 'baseOid', 'tasks', 'files'];
const dateText = /^\d{4}-\d{2}-\d{2}$/;
const collectExit = new Set(['collected', 'duplicate', 'pending']);

/** Task 하나의 수집을 멈추는 결과다. 잠금을 잡았으면 처리 순서의 정리 규칙으로 놓는다. */
class Hold extends Error {
  constructor(status, reasons = [], operation = null) {
    super(status);
    this.status = status;
    this.reasons = reasons;
    this.operation = operation;
  }
}
const holdOn = (status, reason) => new Hold(status, [reason]);

/** 도우미의 Outcome·Stop을 Task 결과로 옮긴다. busy·끝나지 않은 journal·판독·쓰기 실패는 retry, 그 밖의 보류는 blocked다. */
function holdOf(caught) {
  if (caught instanceof Hold) return caught;
  const outcome = outcomeOf(caught);
  if (outcome.status === 'busy') return new Hold('retry', ['busy'], outcome.extra.operation ?? null);
  if (outcome.status === 'blocked' && outcome.reason !== 'journal-conflict') return holdOn('blocked', outcome.reason);
  return holdOn('retry', outcome.reason ?? 'internal');
}

/** 같은 공간·Task의 수집이 중단된 자기 잠금을 이어받도록 정한 operationId다. */
const collectOperation = (workspaceId, key) => hashOf(['collect', workspaceId, key.planId, key.phaseId, key.taskId]).slice(0, 32);
/** 루트 history의 새 기록 끝에 더해 옮긴 출처를 적는 필드 줄이다. */
const collectedFrom = (workspaceId, event) => `- Collected From: ${workspaceId} ${event.date} 기록 ${event.record} sha256:${event.sha256}`;

/** 수집 순서 1·2: 판별과 대상 Task다. 루트 잠금에 남은 수집 요청이 있으면 그 Task를 앞에 둔다. */
function collectScope(project, key) {
  if (!controlFolder(project)) throw blocked('not-managed');
  const identity = inspect(['inspect', project]);
  if (identity.exit !== 0) throw identity.exit === 1 ? blocked(identity.result.reason) : broken(identity.result.reason);
  const { mode, rootId, workspaceId } = identity.result;
  if (mode === 'single') throw blocked('not-managed');
  if (mode === 'integration') throw blocked('integration-space');
  const rootProject = identity.detail.rootPath;
  if (mode === 'worker') {
    const root = inspect(['inspect', rootProject]);
    if (root.exit === 2) throw holdOn('retry', 'root-unreachable');
    if (root.exit !== 0 || root.result.mode !== 'root' || root.result.rootId !== rootId) throw blocked('root-mismatch');
  }
  const rootMemory = path.join(rootProject, '.memory');
  const rootControl = path.join(rootMemory, 'worktrees');
  const registry = readRegistry(rootControl).value;
  if (registry.rootId !== rootId || !Array.isArray(registry.batches)) throw blocked('assignment-unreadable');
  const items = [];
  for (const batch of registry.batches) {
    if (!plainObject(batch) || !isId(batch.batchId) || !Array.isArray(batch.spaces)) throw blocked('assignment-unreadable');
    for (const space of batch.spaces) {
      if (!plainObject(space) || !isId(space.workspaceId) || !spaceRoles.includes(space.role)) throw blocked('assignment-unreadable');
      if (space.role === 'integration') continue;
      if (mode === 'worker' && (batch.batchId !== identity.detail.batchId || space.workspaceId !== workspaceId)) continue;
      if (!tasksReadable(space)) throw blocked('assignment-unreadable');
      const tasks = [...space.tasks].sort((a, b) => a.order - b.order || keyOrder(a.key, b.key));
      for (const task of tasks) items.push({ batchId: batch.batchId, workspaceId: space.workspaceId, key: taskKeyOf(task.key) });
    }
  }
  const chosen = key ? items.filter(item => sameTask(item.key, key)) : items;
  if (key && !chosen.length) throw blocked('not-assigned');
  let held = null;
  try { held = readOwner(path.join(rootControl, 'writer.lock'), lockKeys); }
  catch { held = null; }
  const first = held ? chosen.findIndex(item => collectOperation(item.workspaceId, item.key) === held.operationId) : -1;
  if (first > 0) chosen.unshift(...chosen.splice(first, 1));
  return { rootId, rootProject, rootMemory, rootControl, items: chosen };
}

/** 수집 순서 3~9를 Task 하나에 한다. 결과 항목을 돌려주며 던지지 않는다. */
function collectTask(scope, item, hooks) {
  const step = (name, detail) => hooks.onStep?.(name, { ...detail, key: item.key });
  const operation = collectOperation(item.workspaceId, item.key);
  const entry = { key: item.key, workspaceId: item.workspaceId, status: null, resultId: null, operation, reasons: [] };
  const ctx = { step, phase: 'checking', own: null, memory: scope.rootMemory, control: scope.rootControl, targets: null, now: new Date(), journalKind: 'collect',
    request: { operationId: operation, workspaceId: scope.rootId, generation: null } };
  try {
    ctx.request.generation = readRegistry(ctx.control).value.generation;
    ctx.own = acquire(ctx.memory, ctx.control, ctx.request, randomHex());
    step('locked', { takeover: ctx.own.takeover });
    entry.status = collectLocked(ctx, scope, item, entry);
  } catch (caught) {
    let hold = holdOf(caught);
    // 적용은 끝났고 잠금 해제만 못 했다. 같은 수집을 다시 실행하면 이어받아 duplicate로 끝난다.
    if (ctx.phase === 'done') {
      leave(ctx.own);
      hold = holdOn('retry', 'write-failed');
    } else if (ctx.phase !== 'released' && !abandon(ctx)) {
      hold = holdOn('retry', 'write-failed');
    }
    entry.status = hold.status;
    entry.reasons = hold.reasons;
    if (hold.operation) entry.operation = hold.operation;
  }
  return entry;
}

/** 잠금을 잡은 뒤의 수집 순서 3~9다. 결과 status를 돌려주고, 멈출 때는 Hold를 던진다. */
function collectLocked(ctx, scope, item, entry) {
  const { memory, control, request } = ctx;
  const journal = readJournal(control);
  if (journal && journal.operationId === request.operationId) {
    if (journal.kind !== 'collect' || journal.workspaceId !== request.workspaceId) throw blocked('request-mismatch');
    if (journal.step === 'prepared') {
      // 대상이 바뀌었을 수 있는 상태다. 출처를 다시 보지 않고 journal에 적힌 원래 수집을 마친다.
      ctx.phase = 'prepared';
      entry.resultId = journal.targets.map(target => receiptTarget.exec(target.path)?.[1]).find(Boolean) ?? null;
      applyCollect(ctx, journal);
      return 'collected';
    }
    if (journal.step === 'preparing') {
      // 아직 아무 대상도 바뀌지 않았다. 이 요청의 pending을 지우고 처음부터 한다(멈추면 그 journal도 지운다).
      ctx.phase = 'preparing';
      ctx.targets = journal.targets;
      dropPendings(memory, request.operationId, journal.targets);
    }
  } else if (journal && journal.step !== 'done') {
    throw holdOn('retry', 'journal-conflict');
  }

  // 4. 잠금 뒤 루트와 배정을 다시 확인한다.
  const root = inspect(['inspect', scope.rootProject]);
  if (root.exit !== 0) throw root.exit === 1 ? blocked(root.result.reason) : broken(root.result.reason);
  if (root.result.mode !== 'root' || root.result.rootId !== scope.rootId) throw blocked('root-mismatch');
  const registry = readRegistry(control);
  const space = registeredSpace(registry.value, item);
  if (endedSpace(space)) {
    // 정리나 참여 종료가 모든 결과를 받은 것을 확인했다. 없는 출처를 찾지 않는다.
    const kept = readReceipts(control).filter(receipt => sameTask(receipt.task, item.key) && receipt.workspaceId === item.workspaceId &&
      receipt.batchId === item.batchId);
    if (kept.length) {
      entry.resultId = latestReceipt(kept).resultId;
      throw new Hold('duplicate', [space.state]);
    }
  }
  if (space.state !== 'prepared') throw holdOn('retry', 'not-prepared');
  const session = readSession(control);
  if (session && sameTask(session.record.task, item.key)) throw holdOn('blocked', 'root-session');
  const receipts = readReceipts(control);
  const prior = receipts.filter(receipt => sameTask(receipt.task, item.key));
  if (prior.some(receipt => receipt.workspaceId !== item.workspaceId || receipt.batchId !== item.batchId)) throw holdOn('blocked', 'task-conflict');

  // 5·6. 출처를 확인하고 결과를 다시 만든다. 이미 받은 Task면 출처를 대조하지 못했거나 같은 완료일 때만 받은 결과로 보고한다.
  // 출처에 받은 결과와 다른 새 완료가 있거나 예상하지 못한 오류(internal)면 원래 보류를 낸다.
  let env, built, seen = null;
  try {
    env = sourceSpace(scope, item, space);
    ctx.step('source-checked');
    built = rebuildResult(env, item.key, value => { seen = value; });
    entry.resultId = built.resultId;
    const verdict = outboxVerdict(readOutbox(env.control), built);
    if (verdict === 'none') throw holdOn('retry', 'unrecorded');
    if (verdict !== 'same') throw holdOn('blocked', verdict === 'changed' ? 'changed' : 'conflict');
  } catch (caught) {
    if (!prior.length) throw caught;
    const hold = holdOf(caught);
    if (hold.reasons.includes('internal') || newCompletion(prior, seen)) throw hold;
    entry.resultId = latestReceipt(prior).resultId;
    throw new Hold('duplicate', hold.status === 'pending' ? ['not-done'] : hold.reasons);
  }

  // 7. 수신 기록을 대조한다.
  const same = receipts.find(receipt => receipt.resultId === built.resultId);
  if (same) throw same.result === digest(built.bytes) ? new Hold('duplicate') : holdOn('blocked', 'receipt-mismatch');

  // 8·9. 옮길 내용을 정하고 쓴다.
  writeCollect(ctx, planCollect(ctx, item, space, env, built, prior, registry));
  return 'collected';
}

/** registry에서 이 Task를 맡은 공간이다. 묶음·공간·Task 키가 그대로가 아니면 not-assigned다. */
function registeredSpace(registry, item) {
  if (registry.rootId === undefined || !Array.isArray(registry.batches)) throw blocked('assignment-unreadable');
  const batch = registry.batches.find(value => plainObject(value) && value.batchId === item.batchId);
  const space = batch && Array.isArray(batch.spaces) ? batch.spaces.find(value => plainObject(value) && value.workspaceId === item.workspaceId) : null;
  if (!space || !['worker', 'root'].includes(space.role) || !tasksReadable(space) || !space.tasks.some(task => sameTask(task.key, item.key))) {
    throw holdOn('blocked', 'not-assigned');
  }
  return space;
}

/** 수집 순서 5: registry 값으로 찾은 출처 공간의 결과 환경이다. 요청한 쪽이 준 경로는 쓰지 않는다. */
function sourceSpace(scope, item, space) {
  if (space.role === 'root') {
    const env = resultSpace(scope.rootProject);
    if (!env.root || env.rootId !== scope.rootId || env.batchId !== item.batchId) throw holdOn('blocked', 'source-mismatch');
    return env;
  }
  if (typeof space.path !== 'string' || !path.isAbsolute(space.path)) throw holdOn('blocked', 'source-mismatch');
  let env;
  try {
    env = resultSpace(projectPath(space.path));
  } catch (caught) {
    if (outcomeOf(caught).status !== 'error') throw holdOn('blocked', 'source-mismatch');
    // 읽을 수 없거나 형식이 틀린 신원 기록, 권한 부족 같은 파일 시스템 오류는 판독 오류다. 예상하지 못한 오류만 그대로 드러낸다.
    throw holdOn('retry', unexpected(caught) ? 'internal' : 'unreachable');
  }
  if (env.root || env.rootId !== scope.rootId || env.batchId !== item.batchId || env.workspaceId !== item.workspaceId) {
    throw holdOn('blocked', 'source-mismatch');
  }
  let session;
  try { session = readSession(env.control); }
  catch (caught) {
    // 읽을 수 없거나 형식이 다른 세션 기록은 세션이 이 Task를 아직 쥔 것으로 본다. 예상하지 못한 오류만 그대로 드러낸다.
    throw holdOn('retry', unexpected(caught) ? 'internal' : 'session-active');
  }
  if (session && sameTask(session.record.task, item.key)) throw holdOn('retry', 'session-active');
  return env;
}

/**
 * 수집 순서 6: 결과를 기록 순서 4~9와 같이 다시 만든다(쓰지 않음).
 * observe는 출처 Task를 찾아 완료를 확인한 뒤면 { resultId, revision, commitOid }를 받는다. 결과 ID 전에 멈췄으면(사유든 예외든)
 * resultId는 null이고, 커밋은 완료 근거를 읽었을 때만 있다. Task를 찾기 전이나 완료가 아니면 부르지 않는다.
 */
function rebuildResult(env, key, observe) {
  const seen = {};
  const report = resultId => {
    if (seen.revision !== undefined) observe?.({ resultId, revision: seen.revision, commitOid: seen.commitOid });
  };
  let built;
  try {
    built = buildResult(assignedSpace(env, key), key, seen);
  } catch (caught) {
    const outcome = outcomeOf(caught);
    if (outcome.reason === 'not-done') throw new Hold('pending');
    if (outcome.reason === 'not-assigned') throw holdOn('blocked', 'source-mismatch');
    report(null);
    throw holdOn('retry', outcome.reason ?? 'internal');
  }
  report(built.resultId ?? null);
  // 크기는 다시 실행해도 그대로라 기록 조건의 retry와 다르다.
  if (built.reasons.length) throw new Hold(built.reasons.includes('record-too-large') ? 'blocked' : 'retry', built.reasons);
  return built;
}

/** 가장 늦은 수신 기록이다. receivedAt이 나타내는 시각으로 고르고, 같으면 결과 ID 순(수신 기록 목록 순)으로 앞인 기록이다. */
function latestReceipt(receipts) {
  const time = receipt => {
    const value = Date.parse(receipt.receivedAt);
    return Number.isNaN(value) ? -Infinity : value;
  };
  return receipts.reduce((a, b) => time(b) > time(a) ? b : a);
}

/**
 * 이미 받은 Task의 출처에 받은 결과와 다른 새 완료가 있는지다(수집 순서 6). 다시 만든 결과 ID가 있으면 받은 결과 ID들과 대조한다.
 * 결과 ID를 만들기 전에 멈췄으면(사유든 예외든) 출처 Task의 Revision이나 커밋이 가장 늦은 수신 기록과 다른지 본다.
 * 커밋을 정할 수 없으면 Revision만 본다. 출처 공간이나 Task를 확인하기 전에 멈췄으면(built 없음) false다.
 */
function newCompletion(prior, built) {
  if (!built) return false;
  if (built.resultId) return !prior.some(receipt => receipt.resultId === built.resultId);
  const latest = latestReceipt(prior);
  return built.revision !== latest.revision || built.commitOid !== undefined && built.commitOid !== latest.commitOid;
}

/** 수신 기록 하나의 형식이다. */
const receiptShape = value => isId(value.rootId) && isId(value.batchId) && isId(value.workspaceId) && isTaskKey(value.task) &&
  Number.isSafeInteger(value.revision) && value.revision > 0 && integerText(value, 'revision') &&
  (value.commitOid === null || typeof value.commitOid === 'string' && oidText.test(value.commitOid)) && isDigest(value.result) &&
  Array.isArray(value.files) && value.files.every(item => plainObject(item) && exactKeys(item, ['path', 'source', 'sha256']) &&
    typeof item.path === 'string' && isDigest(item.source) && isDigest(item.sha256)) &&
  Array.isArray(value.events) && value.events.every(item => plainObject(item) && exactKeys(item, ['date', 'record', 'sha256', 'rootRecord']) &&
    typeof item.date === 'string' && dateText.test(item.date) && isRecordNumber(item.record) && isDigest(item.sha256) && isRecordNumber(item.rootRecord)) &&
  typeof value.receivedAt === 'string';

/** 루트 제어 폴더의 기록 폴더(수신·통합 기록)에 있는 항목 이름들이다. 폴더가 없으면 비어 있다. 중단된 쓰기의 pending은 journal 복구가 다루므로 뺀다. */
function recordNames(folder, bad) {
  let stat, names;
  try { stat = lstat(folder); }
  catch { throw bad(); }
  if (!stat) return [];
  if (stat.isSymbolicLink() || !stat.isDirectory() || !isCanonical(folder)) throw bad();
  try { names = fs.readdirSync(folder); }
  catch { throw bad(); }
  return names.filter(name => !/^\..*\.[0-9a-f]{32}\.pending$/.test(name)).sort();
}

/**
 * 루트의 수신 기록들이다. 없으면 빈 배열이다. pending이 아닌 다른 항목이 있거나 읽을 수 없거나 형식이 다르면 receipt-unreadable(blocked)이다.
 */
function readReceipts(control) {
  const folder = path.join(control, 'receipts');
  const bad = () => holdOn('blocked', 'receipt-unreadable');
  return recordNames(folder, bad).map(name => {
    const match = receiptName.exec(name);
    if (!match) throw bad();
    const bytes = readPlain(path.join(folder, name), recordLimit, bad);
    const value = bytes && parseStrict(bytes, receiptKeys);
    if (!value || value.resultId !== match[1] || !receiptShape(value)) throw bad();
    return value;
  });
}

/** 출처 공간의 준비 기록에서 `.memory` 기준 경로별 지문이다. 읽을 수 없거나 다른 공간의 기록이면 source-mismatch다. */
function readSeed(control, item) {
  const bad = () => holdOn('blocked', 'source-mismatch');
  const bytes = readPlain(path.join(control, 'seed.json'), recordLimit, bad);
  const value = bytes && parseStrict(bytes, seedKeys);
  if (!value || value.batchId !== item.batchId || value.workspaceId !== item.workspaceId || !Array.isArray(value.files)) throw bad();
  const map = new Map();
  for (const file of value.files) {
    if (!plainObject(file) || !exactKeys(file, ['path', 'sha256']) || typeof file.path !== 'string' || !isDigest(file.sha256)) throw bad();
    map.set(file.path, file.sha256);
  }
  return map;
}

/**
 * Change Log 절의 항목들이다(항목마다 줄 배열). 펜스 하나와 주석 하나는 여는 줄부터 닫는 줄까지, 나머지는 한 줄이 한 항목이다. 빈 줄은 항목이
 * 아니다. 펜스·주석은 절 안에서 열리고 닫힌다(절의 끝인 제목은 그 밖에만 있다).
 */
function logItems(doc, { heading, lines }) {
  const items = [];
  lines.slice(1).forEach((line, offset) => {
    const index = heading.index + 1 + offset;
    if (doc.plain.has(index) || doc.opens.has(index)) items.push([line]);
    else items.at(-1).push(line);
  });
  return items.filter(itemText);
}
/** 항목을 비교할 글이다. 한 줄이면 앞뒤 공백을, 여러 줄이면 줄마다 끝 공백만 뺀다(펜스 안의 들여쓰기는 뜻이 있다). */
const itemText = item => item.length === 1 ? item[0].trim() : item.map(line => line.trimEnd()).join('\n');

/**
 * 출처 task.md에 루트 Change Log에만 있는 항목(logItems)을 출처 Change Log 끝에 루트의 순서대로 통째로 덧붙인 내용이다.
 * 덧붙일 항목이 없으면 출처 바이트 그대로다. 어느 쪽이든 루트에 둘 글의 계약을 matchesContract로 대조한다. 병합할 수 없으면 null이다:
 * 어느 쪽에 같은 이름의 실행 상태 `##` 절이 둘 이상이거나(어느 절을 옮기거나 남길지 정할 수 없다), UTF-8로 읽을 수 없거나, 출처 구조를 읽을 수 없거나, 출처에 Change Log 절이 없는데
 * 덧붙일 항목이 있거나, 둘 글을 읽을 수 없거나, 절이 출처와 달라지거나(sameSections), 계약이 결과와 다르다.
 */
function mergeChangeLog(source, root, matchesContract) {
  const logOf = doc => {
    const heading = doc.headings.find(item => item.level === 2 && item.title === 'Change Log');
    return heading ? { heading, lines: sectionLines(doc, heading) } : null;
  };
  const text = sourceText(source);
  const doc = text === null ? null : markdownDoc(text);
  if (!doc || repeatsRunSection(doc)) return null;
  if (!root) return source;
  const rootText = sourceText(root);
  if (rootText === null) return null;
  // 구조를 읽지 못한 루트(닫히지 않은 펜스 등)는 지금처럼 덧붙일 항목이 없다고 본다. 루트에만 있는 글은 keepsRootText가 지킨다.
  const rootDoc = markdownDoc(rootText);
  if (rootDoc && repeatsRunSection(rootDoc)) return null;
  const rootLog = rootDoc ? logOf(rootDoc) : null;
  const log = logOf(doc);
  const have = new Set((log ? logItems(doc, log) : []).map(itemText));
  const missing = (rootLog ? logItems(rootDoc, rootLog) : []).filter(item => !have.has(itemText(item))).flat();
  if (!missing.length) {
    const task = parseTask(text);
    return task && matchesContract(task) ? source : null;
  }
  if (!log) return null;
  const lines = text.split('\n');
  const at = log.heading.index + log.lines.length;
  // 빈 절이면 제목 다음에 빈 줄을 하나 둔다.
  const added = log.lines.length === 1 ? ['', ...missing] : missing;
  const merged = Buffer.from([...lines.slice(0, at), ...added, ...lines.slice(at)].join(source.includes('\r\n') ? '\r\n' : '\n'), 'utf8');
  const next = parseTask(sourceText(merged));
  return next && sameSections(doc, next.doc, at, added.length) && matchesContract(next) ? merged : null;
}

/**
 * 합친 task.md를 루트가 읽는 방법(parseTask)으로 다시 읽어, 덧붙인 줄이 모두 Change Log 절 안에 남는지 본다. 펜스와 주석을 통째로 덧붙이므로
 * 드물게만 걸린다(예: 출처가 U+FEFF 셋이나 넷과 제목으로 시작). 여닫는 줄이 빠져 뒤가 가려지거나 절의 제목이 달라지면 루트를 잘못 읽게 되므로 확인한다.
 * doc은 출처의 구조, at은 덧붙인 자리, count는 덧붙인 줄 수다. 덧붙인 줄의 뒤는 빈 줄을 빼면 다음 절의 제목이거나 파일의 끝이다. 그래서 절의
 * 제목(`#`·`##`)이 출처의 것 그대로면 절 밖의 펜스와 주석도 그대로다.
 */
function sameSections(doc, next, at, count) {
  const titles = (headings, place) => headings.filter(item => item.level <= 2).map(item => `${place(item.index)} ${item.level} ${item.title}`).join('\n');
  return titles(next.headings, index => index) === titles(doc.headings, index => index < at ? index : index + count);
}

// 수집이 출처 것으로 두는 task.md의 실행 상태 절이다. Workflow의 Stage·Applicability 칸은 계약 지문이 대조한다.
const runSections = new Set(['Workflow', 'Completion Check', 'Progress', 'Change Log']);
/** 같은 이름의 실행 상태 `##` 절이 둘 이상인지다. 템플릿 밖 구조라 어느 절을 옮기거나 남길지 정할 수 없다. */
const repeatsRunSection = doc => {
  const titles = doc.headings.filter(item => item.level === 2 && runSections.has(item.title)).map(item => item.title);
  return new Set(titles).size !== titles.length;
};

/**
 * 준비 뒤 루트에서 바뀐 pending task.md를 새 내용으로 바꿔도 루트에만 있는 글을 잃지 않는지 본다.
 * 첫 `#`·`##` 제목 앞의 글, `#` 절, 계약 절·실행 상태 절·`## Status:` 밖의 `##` 절이 새 내용에 같은 글로 있어야 한다.
 * 계약 절은 지문이 같고, 실행 상태 절은 출처 것이 정본이며 Change Log의 루트 항목은 덧붙여 남긴다. 읽을 수 없으면 false다.
 */
function keepsRootText(root, next) {
  const blocks = bytes => {
    const text = sourceText(bytes);
    const doc = text === null ? null : markdownDoc(text);
    if (!doc) return null;
    const starts = doc.headings.filter(item => item.level <= 2);
    const list = [];
    const head = doc.lines.slice(0, starts.length ? starts[0].index : doc.lines.length).join('\n').trim();
    if (head) list.push(head);
    starts.forEach((heading, position) => {
      if (heading.level === 2 && (contractSections.has(heading.title) || runSections.has(heading.title) || /^Status:/.test(heading.title))) return;
      const end = position + 1 < starts.length ? starts[position + 1].index : doc.lines.length;
      list.push(doc.lines.slice(heading.index, end).join('\n').trimEnd());
    });
    return list;
  };
  const kept = blocks(root);
  const have = new Set(blocks(next) ?? []);
  return Boolean(kept) && kept.every(block => have.has(block));
}

/**
 * 새 수신 기록의 시각이다. 가장 늦은 결과를 이 시각으로 고르므로(latestReceipt), 시계가 뒤로 갔거나 같은 초에 다시 받았어도 같은 Task의 앞선 수신
 * 기록(prior)보다 늦게 적는다. 읽을 수 없는 시각은 무시한다.
 */
function receivedStamp(prior, now) {
  const times = prior.map(receipt => Date.parse(receipt.receivedAt) + 1000).filter(time => !Number.isNaN(time));
  return stampOf(new Date(Math.max(now.getTime(), ...times)));
}

/** 수집 순서 8: 옮길 대상(내용 포함)과 쓰기 직전에 다시 할 출처 대조다. */
function planCollect(ctx, item, space, env, built, prior, registry) {
  const { memory } = ctx;
  const { record } = built;
  const cache = newCache();
  const located = locateTask(memory, item.key, cache);
  if (!located.task) throw holdOn('blocked', 'root-task-unreadable');
  const rootTask = located.task;
  const after = predecessorsOf(memory, rootTask, cache);
  const contract = after.missing.length ? null : contractHashOf(memory, rootTask, after.list.map(value => value.key), cache);
  if (!contract?.hash) throw holdOn('blocked', 'root-task-unreadable');
  if (contract.hash !== record.contractHash) throw holdOn('stale', 'contract-changed');
  const folder = path.relative(memory, rootTask.dir).split(path.sep).join('/');
  if (!relativeParts(folder)) throw holdOn('blocked', 'path-mismatch');
  const targets = [];
  const checks = [];
  const files = [];
  let events;
  let status = rootTask.status;
  if (space.role === 'root') {
    // 루트의 Task 기록과 history는 이미 루트에 있다. 다시 복사하지 않는다.
    for (const file of record.files) files.push({ path: file.path, source: file.sha256, sha256: file.sha256 });
    events = record.events.map(event => ({ date: event.date, record: event.record, sha256: event.sha256, rootRecord: event.record }));
  } else {
    const changed = () => holdOn('retry', 'source-changed');
    const local = () => holdOn('blocked', 'local-change');
    const sourceTask = locateTask(env.memory, item.key, newCache()).task;
    if (!sourceTask) throw changed();
    if (path.relative(env.memory, sourceTask.dir).split(path.sep).join('/') !== folder) throw holdOn('blocked', 'path-mismatch');
    status = sourceTask.status;
    const seed = readSeed(env.control, item);
    // Task 기준 경로마다 이전 수신 기록이 적은 루트 지문들이다.
    const earlier = new Map();
    for (const receipt of prior) {
      for (const file of receipt.files) earlier.set(file.path, (earlier.get(file.path) ?? new Set()).add(file.sha256));
    }
    for (const file of record.files) {
      const sourceFile = path.join(sourceTask.dir, ...file.path.split('/'));
      const verify = () => {
        const bytes = readPlain(sourceFile, contentLimit, changed);
        if (!bytes || digest(bytes) !== file.sha256) throw changed();
        return bytes;
      };
      const bytes = verify();
      checks.push(verify);
      const relative = `${folder}/${file.path}`;
      const current = readPlain(targetPath(memory, relative, local), contentLimit, local);
      const before = current ? digest(current) : null;
      let next = bytes;
      if (file.path === 'task.md') {
        // 제목이 그대로여도 덧붙인 참조 정의나 출처와 다른 선행 경로가 선행 Task를 바꿀 수 있다. 루트의 경로와 문서로 다시 푼다.
        next = mergeChangeLog(bytes, current, merged => {
          const value = contractValue(memory, { ...merged, dir: rootTask.dir }, cache);
          return value && hashOf(value) === record.contractHash;
        });
        if (!next) throw local();
        const known = before === digest(next) || seed.get(relative) === before || earlier.get(file.path)?.has(before);
        if (!known && !(rootTask.status === 'pending' && keepsRootText(current, next))) throw local();
        // 출처는 한도 안이어도 루트의 Change Log 항목을 덧붙이면 넘을 수 있다. 쓰면 루트가 이 Phase의 다른 결과도 수집하지 못한다.
        if (next.length > taskFileLimit) throw holdOn('blocked', 'record-too-large');
      } else if (before !== null && before !== file.sha256 && seed.get(relative) !== before && !earlier.get(file.path)?.has(before)) {
        throw local();
      }
      const afterDigest = digest(next);
      if (before !== afterDigest) targets.push({ path: relative, before, after: afterDigest, bytes: next });
      files.push({ path: file.path, source: file.sha256, sha256: afterDigest });
    }
    events = planEvents(ctx, item, env, built, prior, targets, checks);
  }
  planProgress(ctx, item, rootTask, status, targets);
  const receipt = { version: 1, resultId: built.resultId, rootId: record.rootId, batchId: record.batchId, workspaceId: record.workspaceId,
    task: taskKeyOf(item.key), revision: record.revision, commitOid: record.commitOid, result: digest(built.bytes), files, events,
    receivedAt: receivedStamp(prior, ctx.now) };
  const receiptBytes = Buffer.from(JSON.stringify(receipt, null, 2) + '\n');
  // 수신 기록의 판독 한도(readReceipts)를 넘으면 쓰지 않는다. 쓴 뒤 읽지 못하면 이후 모든 수집이 receipt-unreadable로 멈추기 때문이다.
  // 수신 기록은 files마다 지문을 하나 더 적으므로 결과 기록이 한도 안이어도 넘을 수 있다.
  if (receiptBytes.length > recordLimit) throw holdOn('blocked', 'record-too-large');
  targets.push({ path: `worktrees/receipts/${built.resultId}.json`, before: null, after: digest(receiptBytes), bytes: receiptBytes });
  const registryBytes = Buffer.from(JSON.stringify({ ...registry.value, generation: registry.value.generation + 1 }, null, 2) + '\n');
  targets.push({ path: 'worktrees/registry.json', before: digest(registry.bytes), after: digest(registryBytes), bytes: registryBytes });
  return { targets, checks };
}

/**
 * 결과의 events마다 루트의 대응 기록을 정한다. 같은 출처를 이미 옮긴 기록(이전 수신 기록이나 `- Collected From:` 줄)은 다시 쓰고,
 * 나머지는 출처 기록을 읽어 루트 history의 오늘 파일에 새 번호로 덧붙일 대상을 targets에 더한다.
 */
function planEvents(ctx, item, env, { record, blocks }, prior, targets, checks) {
  const transfer = [];
  const earlier = new Map();
  for (const receipt of prior) {
    for (const event of receipt.events) earlier.set(`${event.date} ${event.record} ${event.sha256}`, event.rootRecord);
  }
  const marked = collectedRecords(ctx.memory);
  const events = [];
  const bodies = [];
  for (const event of record.events) {
    const line = collectedFrom(item.workspaceId, event);
    const known = earlier.get(`${event.date} ${event.record} ${event.sha256}`) ?? marked.get(line) ?? null;
    if (known !== null && !isRecordNumber(known)) throw holdOn('blocked', 'history-unreadable');
    const entry = { date: event.date, record: event.record, sha256: event.sha256, rootRecord: known };
    events.push(entry);
    if (known !== null) continue;
    const block = blocks.get(event);
    // 근거 파일과 같은 비밀 형태 검사다. 걸린 기록은 루트로 옮기지 않는다. 결과 기록과 수집 순서 6이 먼저 막으므로 이중 확인이다.
    if (historySecret(block)) throw holdOn('blocked', 'history-secret');
    transfer.push(event);
    bodies.push({ entry, text: [`title: ${event.title}`, ...block.slice(1), line, ''].join('\n') });
  }
  if (!bodies.length) return events;
  checks.push(() => verifySourceEvents(env.memory, transfer));
  let plan;
  try { plan = planAppendAll(ctx.memory, bodies.map(body => body.text), ctx.now); }
  catch { throw holdOn('blocked', 'history-unreadable'); }
  if (!plan.records.every(value => isRecordNumber(value.record))) throw holdOn('blocked', 'history-unreadable');
  plan.records.forEach((value, index) => { bodies[index].entry.rootRecord = value.record; });
  targets.push({ path: plan.file, before: plan.old ? digest(plan.old) : null, after: digest(plan.bytes), bytes: plan.bytes });
  return events;
}

/** history 폴더의 `YYYY-MM-DD.md` 파일 글이다. 폴더가 없으면 빈 배열, 읽을 수 없으면 bad()를 던진다. */
function historyTexts(memory, bad) {
  const folder = path.join(memory, 'history');
  let stat, names;
  try { stat = lstat(folder); }
  catch { throw bad(); }
  if (!stat) return [];
  if (stat.isSymbolicLink() || !stat.isDirectory() || !isCanonical(folder)) throw bad();
  try { names = fs.readdirSync(folder); }
  catch { throw bad(); }
  return names.filter(name => historyFileName.test(name)).sort().map(name => {
    const bytes = readPlain(path.join(folder, name), contentLimit, bad);
    const text = bytes === null ? null : sourceText(bytes);
    if (text === null) throw bad();
    return { name, text };
  });
}

/** 루트 history의 `- Collected From:` 줄마다 그 줄이 든 기록의 번호다. */
function collectedRecords(memory) {
  const found = new Map();
  for (const { text } of historyTexts(memory, () => holdOn('blocked', 'history-unreadable'))) {
    for (const block of historyBlocks(text)) {
      for (const line of block.lines) if (line.startsWith('- Collected From: ')) found.set(line.trimEnd(), block.record);
    }
  }
  return found;
}

/** 쓰기 직전에 출처를 새로 한 번 읽어 옮길 기록을 모두 대조한다. 같은 날짜와 번호라도 제목과 지문까지 맞아야 한다. */
function verifySourceEvents(memory, events) {
  const key = (date, record, title, sha256) => JSON.stringify([date, record, title, sha256]);
  const missing = new Set(events.map(event => key(event.date, event.record, event.title, event.sha256)));
  const dates = new Set(events.map(event => event.date));
  for (const { name, text } of historyTexts(memory, () => holdOn('blocked', 'history-unreadable'))) {
    const date = name.slice(0, 10);
    if (!dates.has(date)) continue;
    for (const block of historyBlocks(text)) {
      missing.delete(key(date, block.record, block.title, blockDigest(block.lines)));
    }
  }
  if (missing.size) throw holdOn('retry', 'source-changed');
}

/** 표 줄에서 index번째 칸(0부터)의 글을 바꾼다. 이스케이프한 `\|`는 칸을 나누지 않는다. 그 칸이 없으면 null이다. */
function replaceCell(line, index, value) {
  const pipes = [];
  for (let at = 0; at < line.length; at++) {
    if (line[at] === '\\' && line[at + 1] === '|') { at++; continue; }
    if (line[at] === '|') pipes.push(at);
  }
  if (index + 1 >= pipes.length) return null;
  return line.slice(0, pipes[index] + 1) + ` ${value} ` + line.slice(pipes[index + 1]);
}

/** 상태들을 모은 진행 상태다. 모두 done이면 done, pending이 아닌 것이 있으면 in_progress, 아니면 null(그대로 둠)이다. */
const rollUp = statuses => statuses.length && statuses.every(value => value === 'done') ? 'done'
  : statuses.some(value => value !== 'pending') ? 'in_progress' : null;

/** 집계할 기록 파일이다. 줄 끝은 LF로 읽고 쓸 때 원래 줄바꿈으로 돌린다. */
function progressDoc(memory, file, bad) {
  const relative = path.relative(memory, file).split(path.sep).join('/');
  if (!relativeParts(relative)) throw bad();
  const bytes = readPlain(targetPath(memory, relative, bad), sourceLimit, bad);
  const text = bytes === null ? null : sourceText(bytes);
  const doc = text === null ? null : markdownDoc(text);
  if (!doc) throw bad();
  const eol = bytes.includes('\r\n') ? '\r\n' : '\n';
  return { relative, bytes, doc, lines: [...doc.lines], encode: lines => Buffer.from(lines.join('\n').replace(/\n/g, eol), 'utf8') };
}

/** 절 안 첫 표의 머리 칸과, 링크가 target을 가리키는 행 하나의 줄 번호다. 하나로 찾지 못하면 bad()를 던진다. */
function linkedRow(record, title, dir, target, bad) {
  const { doc } = record;
  const headings = doc.headings.filter(heading => heading.level === 2 && heading.title === title);
  if (headings.length !== 1) throw bad();
  let header = null;
  const rows = [];
  const data = [];
  sectionLines(doc, headings[0]).forEach((line, offset) => {
    const index = headings[0].index + offset;
    if (offset === 0 || !doc.plain.has(index)) return;
    const cells = tableCells(line);
    if (!cells) return;
    if (!header) { header = cells; return; }
    if (cells.every(cell => /^:?-+:?$/.test(cell))) return;
    data.push(index);
    if (linkTargets([line], dir).some(link => !link.broken && samePath(link.file, target))) rows.push(index);
  });
  if (!header || rows.length !== 1 || !header.includes('Status')) throw bad();
  return { header, index: rows[0], data };
}

/** 머리(첫 `##` 제목 전)의 `- Status:` 줄 하나의 번호와 값이다. 하나가 아니면 bad()를 던진다. */
function headerStatus(record, bad) {
  const { doc } = record;
  const end = doc.headings.find(heading => heading.level === 2)?.index ?? doc.lines.length;
  const found = [];
  for (let index = 0; index < end; index++) {
    if (doc.plain.has(index) && /^- Status:/.test(doc.lines[index])) found.push(index);
  }
  if (found.length !== 1) throw bad();
  return { index: found[0], value: doc.lines[found[0]].slice('- Status:'.length).trim() };
}

/** Plan ID 줄이 같은 Plan 파일 하나다. */
function planFileOf(memory, planId, bad) {
  const folder = path.join(memory, 'plans');
  let entries;
  try {
    rejectLinks(folder);
    entries = fs.readdirSync(folder, { withFileTypes: true });
  } catch { throw bad(); }
  const found = [];
  for (const entry of entries) {
    if (!entry.name.endsWith('.md') || !entry.isFile()) continue;
    const file = path.join(folder, entry.name);
    const bytes = readPlain(file, sourceLimit, bad);
    if (bytes && planIdOf(bytes) === planId) found.push(file);
  }
  if (found.length !== 1) throw bad();
  return found[0];
}

/** 옮긴 뒤의 Task 상태로 Phase·Plan 진행률을 다시 세어 바뀐 파일을 targets에 더한다([옮기는 기록]의 진행 집계). */
function planProgress(ctx, item, rootTask, status, targets) {
  const { memory } = ctx;
  const bad = () => holdOn('blocked', 'progress-unreadable');
  const phase = phaseTasks(memory, item.key.planId, item.key.phaseId, newCache());
  if (phase.missing || phase.unreadable.length) throw bad();
  const statuses = phase.tasks.map(task => sameTask(task.key, item.key) ? status : task.status);
  const count = `${statuses.filter(value => value === 'done').length}/${statuses.length}`;
  const phaseFile = path.join(path.dirname(rootTask.dir), 'phase.md');
  const phaseDoc = progressDoc(memory, phaseFile, bad);
  const row = linkedRow(phaseDoc, 'Tasks', path.dirname(phaseFile), path.join(rootTask.dir, 'task.md'), bad);
  const cell = replaceCell(phaseDoc.lines[row.index], row.header.indexOf('Status'), status);
  if (cell === null) throw bad();
  phaseDoc.lines[row.index] = cell;
  const progress = phaseDoc.doc.headings.filter(heading => heading.level === 2 && heading.title === 'Progress');
  if (progress.length !== 1) throw bad();
  const doneLines = sectionLines(phaseDoc.doc, progress[0]).map((line, offset) => progress[0].index + offset)
    .filter(index => phaseDoc.doc.plain.has(index) && /^- done: \d+\/\d+[ \t]*$/.test(phaseDoc.lines[index]));
  if (doneLines.length !== 1) throw bad();
  phaseDoc.lines[doneLines[0]] = `- done: ${count}`;
  const phaseHead = headerStatus(phaseDoc, bad);
  const phaseStatus = rollUp(statuses) ?? phaseHead.value;
  phaseDoc.lines[phaseHead.index] = `- Status: ${phaseStatus}`;

  const planFile = planFileOf(memory, item.key.planId, bad);
  const planDoc = progressDoc(memory, planFile, bad);
  const phaseRow = linkedRow(planDoc, 'Phases', path.dirname(planFile), phaseFile, bad);
  let line = replaceCell(planDoc.lines[phaseRow.index], phaseRow.header.indexOf('Status'), phaseStatus);
  if (line === null) throw bad();
  const summaryAt = phaseRow.header.indexOf('Summary');
  const summary = summaryAt < 0 ? null : tableCells(line)[summaryAt];
  if (summary && (summary.match(/\(\d+\/\d+\)/g) ?? []).length === 1) {
    line = replaceCell(line, summaryAt, summary.replace(/\(\d+\/\d+\)/, `(${count})`));
    if (line === null) throw bad();
  }
  planDoc.lines[phaseRow.index] = line;
  const statusAt = phaseRow.header.indexOf('Status');
  const phaseStatuses = phaseRow.data.map(index => tableCells(planDoc.lines[index])[statusAt] ?? '');
  const planHead = headerStatus(planDoc, bad);
  planDoc.lines[planHead.index] = `- Status: ${rollUp(phaseStatuses) ?? planHead.value}`;

  for (const record of [phaseDoc, planDoc]) {
    const bytes = record.encode(record.lines);
    if (!bytes.equals(record.bytes)) targets.push({ path: record.relative, before: digest(record.bytes), after: digest(bytes), bytes });
  }
}

/** 수집 순서 9: journal(preparing) → pending → 출처 재대조 → prepared → 교체 → done → 잠금 해제. */
function writeCollect(ctx, plan) {
  const { memory, control, request, step } = ctx;
  const targets = plan.targets.map(target => ({ path: target.path, before: target.before, after: target.after }));
  const journal = { version: 1, operationId: request.operationId, kind: 'collect', workspaceId: request.workspaceId, step: 'preparing',
    targets, history: null };
  // journal 판독 한도(대상 수·경로·크기)를 넘으면 쓰지 않는다. 쓴 뒤 읽지 못하면 루트의 모든 기록 쓰기가 멈추기 때문이다.
  if (targets.length > maxEntries * 2 + 4 || targets.some(target => !relativeParts(target.path)) ||
      Buffer.byteLength(JSON.stringify(journal, null, 2) + '\n') > recordLimit) throw holdOn('blocked', 'record-too-large');
  ctx.phase = 'preparing';
  ctx.targets = targets;
  ctx.created = [];
  writeJournal(control, journal);
  step('journal-preparing');
  for (const target of plan.targets) {
    // pending을 쓰려고 새로 만드는 폴더다. 중단 없이 멈추면 비어 있는 것만 지운다.
    const parts = target.path.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const folder = path.join(memory, ...parts.slice(0, depth));
      if (!ctx.created.includes(folder) && !lstat(folder)) ctx.created.push(folder);
    }
    writePending(memory, request.operationId, target.path, target.bytes);
    step('pending', { path: target.path });
  }
  // 작업 공간의 근거는 잠그지 않는다. 대상을 바꾸기 전에 출처 파일과 history 기록을 한 번 더 대조한다.
  for (const check of plan.checks) check();
  checkOwn(ctx.own);
  writeJournal(control, { ...journal, step: 'prepared' });
  ctx.phase = 'prepared';
  step('journal-prepared');
  applyCollect(ctx, { ...journal, step: 'prepared' });
}

/** prepared journal의 대상을 순서대로 교체하고 done으로 바꾼 뒤 잠금을 푼다. */
function applyCollect(ctx, journal) {
  checkOwn(ctx.own);
  // registry는 다른 프로세스가 읽는 중이면 Windows에서 교체가 잠깐 거부된다. 배정과 같이 짧게 다시 한다.
  const replaceRegistry = (pending, file) => renameRetrying(pending, file, () => checkOwn(ctx.own));
  journal.targets.forEach((target, index) => {
    applyTarget(ctx.memory, journal.operationId, target, target.path === 'worktrees/registry.json' ? replaceRegistry : undefined);
    ctx.step('applied', { index, path: target.path });
  });
  writeJournal(ctx.control, { ...journal, step: 'done' });
  ctx.phase = 'done';
  ctx.step('journal-done');
  ctx.step('releasing');
  release(ctx.own);
  ctx.phase = 'released';
  ctx.step('released');
}

/**
 * 완료한 배정 Task의 결과를 루트로 수집한다(worktrees.md의 Collection).
 * @param {string[]} args ['collect', 프로젝트 절대 경로] 또는 ['collect', 프로젝트 절대 경로, Plan ID, Phase ID, Task ID]
 * @param {{onStep?:(name:string, detail?:object)=>void}} [hooks] 테스트가 단계 경계를 관측하거나 중단하려고 넘기는 콜백이다.
 */
export function collect(args, hooks = {}) {
  try {
    if (![2, 5].includes(args.length) || args[0] !== 'collect' || typeof args[1] !== 'string' || args[1].includes('\0') ||
        !path.isAbsolute(args[1])) throw broken('usage');
    const key = args.length === 5 ? { planId: args[2], phaseId: args[3], taskId: args[4] } : null;
    if (key && !isTaskKey(key)) throw broken('usage');
    const scope = collectScope(projectPath(args[1]), key);
    const results = scope.items.map(item => collectTask(scope, item, hooks));
    const single = key && results.length === 1 ? results[0] : null;
    return { exit: results.every(item => collectExit.has(item.status)) ? 0 : 1,
      result: { status: single ? single.status : 'listed', reasons: single ? single.reasons : [], results } };
  } catch (caught) {
    if (caught instanceof Hold) return { exit: 1, result: { status: caught.status, reasons: caught.reasons, results: [] } };
    const outcome = outcomeOf(caught);
    const failed = outcome.status === 'error';
    return { exit: failed ? 2 : 1, result: { status: failed ? 'error' : 'blocked', reasons: [outcome.reason], results: [] } };
  }
}

// 통합 심사(worktrees.md의 통합 심사). 수집한 결과를 지금 통합해도 되는지 루트 기록, 출처의 결과 기록, 실제 Git 이력으로 판정한다.
// 파일과 Git 참조는 바꾸지 않는다. 자동 병합과 대조할 때 Git 객체만 생길 수 있다.

// 기다리면 풀리는 사유다. 하나라도 그 밖의 사유가 있으면 held다.
const queuedReasons = new Set(['after-pending', 'root-overlap', 'unreachable', 'session-active', 'git-error', 'internal']);
// 통합 사유의 순서다(통합 결과 표의 순서. 마지막은 요청 전체를 멈추는 사유다).
const integrationOrder = [...queuedReasons, 'after-held', 'after-missing', 'no-commit', 'record-changed', 'commit-changed', 'contract-changed',
  'contract-unreadable', 'unapproved-commit', 'out-of-scope', 'tracked-memory', 'conflict', 'merge-timeout', 'validation-failed',
  'validation-undecided', 'external-change', 'candidate-changed', 'source-mismatch', 'root-scope',
  // 반영에만 있는 사유다(worktrees.md의 반영 결과).
  'commit-missing', 'result-changed', 'base-moved', 'evidence-changed', 'base-in-use', 'base-dirty', 'submodule-files', 'approval-mismatch', 'approval-early'];
// 다시 보려면 오래 걸리는 사유다. 이 사유로 보류한 결과는 그 Task를 지정했을 때만 다시 심사한다.
const namedReasons = new Set(['merge-timeout', 'validation-failed', 'validation-undecided']);

/** 심사 memo와 fixed의 Task 키 글자다. */
const taskText = key => JSON.stringify(taskKeyOf(key));

/** 사유를 code별로 모은다. list는 통합 결과 표의 순서이고 근거(키·경로·짧은 값)는 중복을 지우고 정렬한다. state는 사유로 정한 상태다. */
function integrationReasons(first = []) {
  const found = new Map();
  const reasons = {
    add(code, { keys = [], paths = [], values = [] } = {}) {
      if (!found.has(code)) found.set(code, { keys: new Map(), paths: new Set(), values: new Set() });
      const item = found.get(code);
      for (const key of keys) item.keys.set(taskText(key), taskKeyOf(key));
      for (const file of paths) item.paths.add(file);
      for (const value of values) item.values.add(shown(value));
    },
    list: () => integrationOrder.filter(code => found.has(code)).map(code => {
      const item = found.get(code);
      return { code, keys: [...item.keys.values()].sort(keyOrder), paths: sortedTexts(item.paths), values: sortedTexts(item.values) };
    }),
    state: () => !found.size ? 'ready' : [...found.keys()].every(code => queuedReasons.has(code)) ? 'queued' : 'held',
  };
  for (const reason of first) reasons.add(reason.code, reason);
  return reasons;
}

/** 없을 때만 만들어 둔 값이다. */
function remember(map, name, make) {
  if (!map.has(name)) map.set(name, make());
  return map.get(name);
}
// 심사 한 번 동안만 쓰는 판독값(출처 공간, 루트의 커밋하지 않은 경로 등)의 자리다. env.judged를 비우면 함께 다시 읽는다.
const judgeReads = Symbol('judgeReads');
const readsOf = env => remember(env.judged, judgeReads, () => new Map());
/**
 * 심사 결과만 지운다. env.fixed에 보류를 더한 뒤 다시 심사할 때 쓴다. 이번 심사에서 읽은 값은 그대로 쓴다. own이면 Task마다 따로 본 것(ownJudgement)도
 * 지운다. 시간 제한으로 보류한 결과가 늘면 그 결과를 기다려야 하는 Task의 답이 달라지기 때문이다.
 */
function forgetJudged(env, own = false) {
  for (const name of [...env.judged.keys()]) if (name !== judgeReads) env.judged.delete(name);
  if (own) for (const name of [...readsOf(env).keys()]) if (name.startsWith('own ')) readsOf(env).delete(name);
}
// 커밋 ID로 정해져 바뀌지 않는 Git 사실의 자리다. 요청 하나 동안 같은 커밋을 다시 묻지 않는다.
const factsOf = env => env.cache.commits ??= new Map();

/**
 * 이 결과의 커밋을 Git으로 읽거나(git-error) 시간 안에 자동 병합하지(merge-timeout) 못한 오류인지다. 그 결과만 멈추고 다른 결과는 이어서 본다.
 * 루트 자체를 읽지 못한 오류는 Outcome으로 던져 요청 전체를 멈춘다(rootChanges).
 */
const unfinishedCodes = ['git-error', 'merge-timeout'];
const resultFailure = caught => caught instanceof Stop && unfinishedCodes.includes(caught.reason);

// 한 결과의 병합 대조 전체와, 후보를 만드는 병합 한 번에 각각 쓰는 시간의 한도다(ms). 이 동안 루트의 쓰기 잠금을 잡고 있다.
const mergeLimit = 60000;
// 사용자가 확인한 병합들이 바꾼 경로를 좁히려고 한 결과가 모두 합쳐 쓰는 시간의 한도다(ms). 넘으면 넓은 경로를 쓰므로 결과를 보류하지 않는다.
const confirmedLimit = 5000;

/** Git이 사용자 설정의 병합 드라이버에 넘기려고 작업 폴더에 만드는 임시 파일의 이름들이다. 읽지 못하면 없는 것으로 본다. */
function mergeLeftovers(cwd) {
  try { return fs.readdirSync(cwd).filter(name => name.startsWith('.merge_file_')); }
  catch { return []; }
}

/**
 * 두 커밋을 Git이 자동 병합한 내용이다: {tree, clean, conflicts}. 참조·작업 트리·index는 바꾸지 않고 객체만 쓴다.
 * 충돌해도(clean이 false) tree(충돌 표시가 든 내용)가 있다. conflicts는 충돌한 경로인데, 폴더 이름 변경이 갈린 충돌처럼 비어 있을 수 있다.
 * 충돌과 객체 없음은 모두 exit 1이라 출력으로 나눈다(객체가 없으면 tree가 없다).
 * 공통 조상이 여럿인 병합을 층층이 쌓은 이력은 시간이 층마다 배로 늘 수 있고 병합 드라이버도 길어질 수 있어, limit(ms)을 넘으면 끝낸다
 * (merge-timeout). 오류의 paths는 그때 새로 남은 임시 파일의 절대 경로다. 드라이버가 아직 쓰고 있을 수 있어 지우지 않는다.
 * 병합 속성은 첫 커밋의 .gitattributes에서 읽는다. 작업 트리의 커밋하지 않은 속성(merge=union 등)이 충돌을 가리지 않게 한다.
 * attr.tree를 모르는 Git(2.43 전)은 cwd의 작업 트리에서 읽는다.
 */
function mergeTree(cwd, first, second, limit) {
  if (limit <= 0) throw fail('merge-timeout');
  const before = new Set(mergeLeftovers(cwd));
  const result = spawnGit(cwd, ['-c', `attr.tree=${first}`, 'merge-tree', '--write-tree', '-z', '--name-only', '--no-messages',
    '--allow-unrelated-histories', first, second], undefined, Math.ceil(limit), undefined, coreGit());
  if (result.error?.code === 'ETIMEDOUT') {
    throw Object.assign(fail('merge-timeout'), { paths: mergeLeftovers(cwd).filter(name => !before.has(name)).map(name => path.join(cwd, name)) });
  }
  const [tree, ...rest] = result.error ? [''] : result.stdout.toString('utf8').split('\0');
  if (!oidText.test(tree) || ![0, 1].includes(result.status)) throw fail('git-error');
  return { tree, clean: result.status === 0, conflicts: rest.filter(Boolean) };
}

/** 두 커밋(또는 tree) 사이에 달라진 경로다. 이름 변경은 삭제와 추가로 본다. UTF-8이 아닌 이름은 대체 문자로 읽는다. */
function changedPaths(cwd, from, to, ...only) {
  const result = spawnGit(cwd, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--ignore-submodules=none', ...only, from, to], undefined, gitTimeout);
  if (result.error || result.status !== 0) throw fail('git-error');
  return result.stdout.toString('utf8').split('\0').filter(Boolean);
}
const changedOnce = (env, from, to) => remember(factsOf(env), `changed ${from} ${to}`, () => changedPaths(env.project, from, to));

/**
 * 커밋이 다른 커밋에 들어 있는지다. 저장소에 없는 커밋(다시 만든 이력의 옛 커밋 등)은 들어 있지 않은 것으로 본다. 읽지 못한 것도 적어 두고 같은 오류를
 * 다시 던진다. 확인받은 커밋마다 같은 이력을 물으므로(rangeHolds), 다시 읽으면 시간 제한에 걸리는 읽기를 그 수만큼 되풀이한다.
 */
function holdsCommit(env, commit, other) {
  const found = remember(factsOf(env), `in ${commit} ${other}`, () => {
    try { return commitOf(env.project, commit) === commit && containsCommit(env.project, commit, other); }
    catch (caught) {
      if (!resultFailure(caught)) throw caught;
      return caught;
    }
  });
  if (found instanceof Stop) throw found;
  return found;
}

/** 이 묶음에서 그 Task를 맡은 worker·root 공간과 배정 항목이다. 없으면 null이다. */
function batchTask(env, key) {
  for (const space of env.batch.spaces) {
    const task = space.role === 'integration' ? null : space.tasks.find(item => sameTask(item.key, key));
    if (task) return { space, task };
  }
  return null;
}

/** 배정 항목이 선언한 쓰기·읽기·공유 계약이다(readAssignments와 같은 형식 규칙). */
function declaredScope(task) {
  if (![task.writes, task.reads, task.contracts].every(Array.isArray)) throw blocked('assignment-unreadable');
  const writes = pathItems(task.writes), reads = pathItems(task.reads);
  if ([...writes, ...reads].some(item => item.cmp === null)) throw blocked('assignment-unreadable');
  return { writes, reads, contracts: task.contracts };
}
/** 경로가 선언한 쓰기와 같거나 그 아래인지다. 대소문자까지 같아야 한다. */
const covers = (writes, file) => writes.some(({ cmp }) => file === cmp || file.startsWith(cmp + '/'));

/** 이 묶음에 배정된 Task의 수신 기록을 찾는 표다. tasks는 키 글자 → 그 Task의 수신 기록들, commits는 받은 커밋 → 그 Task의 키다. */
function receivedIndex(env) {
  return remember(readsOf(env), 'receipts', () => {
    const tasks = new Map(), commits = new Map();
    for (const receipt of env.receipts) {
      if (receipt.batchId !== env.batch.batchId || batchTask(env, receipt.task)?.space.workspaceId !== receipt.workspaceId) continue;
      remember(tasks, taskText(receipt.task), () => []).push(receipt);
      if (receipt.commitOid !== null) commits.set(receipt.commitOid, receipt.task);
    }
    return { tasks, commits };
  });
}
const receiptsOf = (env, key) => receivedIndex(env).tasks.get(taskText(key)) ?? [];
const latestOf = (env, key) => receiptsOf(env, key).length ? latestReceipt(receiptsOf(env, key)) : null;

/**
 * 심사 1의 출처 공간이다: {project, control, session(그 공간의 실행 세션이 쥔 Task 키 또는 null)}. 판별이 막히면 {code}다.
 * 정리로 제거했거나 참여를 끝낸 공간이면 removed이고, 결과는 루트에 남긴 사본(results)으로 읽는다. 모든 커밋이 반영된 뒤에만 제거한다.
 */
function integrationSource(env, space) {
  return remember(readsOf(env), `source ${space.workspaceId}`, () => {
    if (endedSpace(space)) return { project: env.project, control: null, session: null, removed: true };
    try {
      // 세션은 Task마다 따로 보므로 여기서는 키 없이 공간만 확인한다. 읽을 수 없는 세션은 sourceSpace와 같이 session-active다.
      const scope = { rootProject: env.project, rootId: env.rootId };
      const { project, control } = sourceSpace(scope, { batchId: env.batch.batchId, workspaceId: space.workspaceId, key: null }, space);
      let session;
      try { session = readSession(control); }
      catch (caught) { return { code: unexpected(caught) ? 'internal' : 'session-active' }; }
      return { project, control, session: session?.record.task ?? null };
    } catch (caught) {
      const { status, reasons: [reason] } = holdOf(caught);
      if (status === 'blocked') return { code: 'source-mismatch' };
      return { code: ['session-active', 'internal'].includes(reason) ? reason : 'unreachable' };
    }
  });
}

/** 제거한 공간의 결과를 루트에 남긴 사본의 경로다. 내용은 수신 기록의 result 지문과 같아야 한다. */
const keptResult = (control, { resultId }) => path.join(control, 'results', `${resultId}.json`);

/** 가장 늦게 받은 결과의 출처 기록이다: {value}. 출처를 읽을 수 없으면 그 사유, 기록이 없거나 수신 때와 다르면 record-changed인 {code}다. */
function receivedResult(env, key) {
  return remember(readsOf(env), `result ${taskText(key)}`, () => {
    const source = integrationSource(env, batchTask(env, key).space);
    if (source.code) return { code: source.code };
    const receipt = latestOf(env, key);
    let bytes;
    try { bytes = readPlain(source.removed ? keptResult(env.control, receipt) : path.join(source.control, 'outbox', `${receipt.resultId}.json`),
      recordLimit, () => blocked('record-changed')); }
    catch (caught) { return { code: caught.cause === undefined ? 'record-changed' : 'unreachable' }; }
    const value = bytes && digest(bytes) === receipt.result ? parseStrict(bytes, resultKeys) : null;
    return value ? { value } : { code: 'record-changed' };
  });
}

/** 루트의 지금 계약이다: {hash, after(선행 Task 키들)}. Task를 찾거나 읽을 수 없거나 지문을 계산할 수 없으면 null이다. */
function rootContract(env, key) {
  return remember(env.cache.contracts ??= new Map(), taskText(key), () => {
    const { task } = locateTask(env.memory, key, env.cache);
    const value = task ? contractValue(env.memory, task, env.cache) : null;
    return value && { hash: hashOf(value), after: value.after };
  });
}

/** 커밋이 통합 위치나 기준 브랜치에 이미 들어 있는지다. */
const isInside = (env, commit) => [env.tip, env.base].some(at => at !== null && holdsCommit(env, commit, at));

/**
 * 통합 위치와 기준 브랜치에 없고 commit에 든 이력에서, 그 Task의 trailer가 있는 커밋들이다: {commit, parents(부모 수), encoded(Git이 UTF-8로 옮긴
 * 메시지에서도 그런지)}. above가 있으면 그 커밋에 든 것은 뺀다. 키는 글자 그대로 비교한다.
 */
function taskCommits(env, key, commit, above = null) {
  const found = namedCommits(env.project, ['-F', `--grep=${key.taskId}`, commit, '--not', ...[env.tip, env.base, above].filter(Boolean)]);
  return [...found].filter(([, { keys }]) => keys.some(named => sameTask(named, key)))
    .map(([oid, { parents, encoded }]) => ({ commit: oid, parents, encoded: sameTask(encoded, key) }));
}

/**
 * 커밋 없는 완료(Task 변경 없음)에서 통합할 커밋이다. 코드가 그대로이므로 앞 완료의 커밋이다. 그 Task로 받은 커밋 가운데 통합 위치와 기준 브랜치에
 * 없고 공간 브랜치(tip)에 남은 가장 늦은 것이며, 사용자가 확인한 커밋이 그 위에 있으면 그 커밋까지다(병합 커밋만으로 충돌을 푼 경우).
 * 없으면 null이다. 통합에서 빠질 커밋이 더 있으면 모두 사유로 둔다. 그것들을 모두 담은 커밋을 확인받으면 언제나 그 커밋을 고르므로 풀린다.
 */
function earlierCommit(env, item, tip, reasons) {
  // 브랜치의 이력을 먼저 읽어 읽지 못하면 git-error로 멈춘다. 그런 이력에서는 들어 있는 커밋도 없다는 답이 나온다.
  if (tip !== null) commitsBeyond(env, tip, ...[env.tip, env.base].filter(Boolean));
  const left = commit => tip !== null && holdsCommit(env, commit, tip) && !isInside(env, commit);
  const lastOf = receipts => receipts.length ? latestReceipt(receipts).commitOid : null;
  const received = receiptsOf(env, item.key).filter(({ commitOid }) => commitOid !== null);
  // 받은 확인은 적은 순서대로이고 기록한 확인은 글자 순이다. start와 finish가 같은 커밋을 고르게 글자 순으로 본다.
  const confirmed = sortedTexts(item.confirmed?.commits ?? []);
  // 마지막으로 받은 커밋이 이미 들어가지도 않았고 브랜치에도 없으면 이력을 다시 만들었거나 뺀 것이다. 사용자가 확인했으면 넘어간다. 그보다 먼저
  // 받은 커밋은 마지막 커밋으로 대체된 것이라 보지 않는다.
  const last = lastOf(received);
  if (last !== null && !left(last) && !isInside(env, last) && !confirmed.includes(last)) reasons.add('commit-changed', { values: [last] });
  if (tip === null) return null;
  let target = lastOf(received.filter(({ commitOid }) => left(commitOid)));
  for (const commit of confirmed) {
    if (left(commit) && (target === null || holdsCommit(env, target, commit))) target = commit;
  }
  // 받았거나 확인받은 커밋이 target에 들지 않으면(갈라진 이력) 빠진다. 받은 것끼리는 뒤 커밋에 든 앞 커밋을 따로 알리지 않는다.
  const dropped = commit => left(commit) && (target === null || !holdsCommit(env, commit, target));
  const values = [...confirmed.filter(dropped), ...outermost(env, received.map(({ commitOid }) => commitOid).filter(dropped)),
    // 수집하기 전에 다시 완료했거나 이력을 다시 만들었으면, 받지 않은 그 Task의 커밋도 브랜치에 남아 있을 수 있다.
    ...taskCommits(env, item.key, tip, target).map(({ commit }) => commit).filter(commit => !receivedIndex(env).commits.has(commit))];
  if (values.length) reasons.add('unapproved-commit', { values });
  return target;
}

/** 커밋들 가운데 다른 것에 들어 있지 않은 것들이다. */
function outermost(env, commits) {
  const distinct = [...new Set(commits)];
  if (distinct.length < 2) return distinct;
  const result = git(env.project, ['merge-base', '--independent', ...distinct]);
  if (result.status !== 0) throw fail('git-error');
  return result.stdout.split('\n').filter(Boolean);
}

/**
 * 그 브랜치가 없음을 확인했는지다. commitOf는 없는 브랜치와 읽지 못한 브랜치를 가르지 못한다. symbolic-ref가 읽기 오류(exit 128)로 끝나지 않고
 * 브랜치 목록에도 없어야 없는 브랜치다. 목록은 읽을 수 없는 폴더를 말없이 빼고, symbolic-ref는 없는 커밋을 가리키는 브랜치를 알리지 않는다. 목록에
 * 대소문자만 다른 이름이 있으면, 대소문자를 무시하는 폴더에서 Git이 이 브랜치를 그 이름으로 옮겨 적은 것일 수 있다(pack-refs). Git이 답하지 못하면
 * 확인하지 못한 것이다.
 */
function branchMissing(project, branch) {
  try {
    return git(project, ['symbolic-ref', '--quiet', `refs/heads/${branch}`]).status === 1 &&
      !localBranches(project).some(name => samePath(name, branch));
  } catch (caught) {
    if (!resultFailure(caught)) throw caught;
    return false;
  }
}

/** 공간의 작업 브랜치가 가리키는 커밋이다. 브랜치가 없거나 읽지 못하면 null이다. */
const branchTip = (env, { branch }) => remember(readsOf(env), `branch ${branch}`, () => commitOf(env.project, headsRef + branch));
/**
 * 작업 브랜치의 마지막 커밋을 알 수 없는(branchTip이 null) 사유를 더하고, 브랜치가 없음을 확인했는지 답한다. 없는 것과 읽지 못하는 것은 푸는 방법이
 * 다르다.
 */
function tipHolds(env, { branch }, reasons) {
  const missing = remember(readsOf(env), `missing ${branch}`, () => branchMissing(env.project, branch));
  reasons.add(missing ? 'commit-changed' : 'git-error', { values: [branch] });
  return missing;
}

/** 심사 1·2다. 통합할 것이 없으면 true를 돌려준다. 걸리면 사유를 더한다. 커밋 없는 완료면 item.target을 앞 완료의 커밋으로 바꾼다. */
function sourceHolds(env, item, reasons) {
  const received = receivedResult(env, item.key);
  if (received.code) { reasons.add(received.code); return false; }
  const source = integrationSource(env, item.space);
  if (sameTask(source.session, item.key)) { reasons.add('session-active'); return false; }
  const { branch } = item.space, tip = branchTip(env, item.space);
  if (!received.value.integrationRequired) {
    // 제거할 때 남은 커밋이 없음을 확인했다. 그 뒤 사용자가 브랜치를 지웠어도 끝난 작업이다.
    if (source.removed && tip === null) return true;
    // 브랜치에서 남은 커밋을 확인할 수 없으면 통합할 것이 없다고 보지 않는다.
    if (tip === null && !tipHolds(env, item.space, reasons)) return false;
    try { item.target = earlierCommit(env, item, tip, reasons); }
    catch (caught) {
      if (!resultFailure(caught)) throw caught;
      // 브랜치의 이력을 읽지 못해 통합할 커밋을 정하지 못했다. 어느 브랜치인지 알린다.
      reasons.add(caught.reason, { values: [branch] });
      return false;
    }
    return item.target === null && reasons.state() === 'ready';
  }
  if (item.target === null) { reasons.add('no-commit'); return false; }
  // 받은 커밋이 그 공간의 브랜치에 그대로 있는지 본다. 이력을 다시 만들었거나 브랜치가 없으면 아니다.
  if (tip === null || !holdsCommit(env, item.target, tip) || commitParents(env.project, item.target).length !== 1) {
    reasons.add('commit-changed', { values: [item.target] });
  }
  return false;
}

/**
 * 심사 3이다. first(기본은 이 결과의 Task)와, 선행을 거슬러 이어지는 이 묶음 Task의 받은 결과가 루트의 지금 계약으로 만든 것인지 본다. 받은 결과를 읽지
 * 못한 선행에서는 더 거슬러 가지 못하므로 item.unread에 그 사유와 함께 둔다(unreadHolds). later면(alongHolds) 이 Task와 first 사이의 선행은 결과를
 * 보지 않고 더 거슬러 간다.
 */
function designHolds(env, item, reasons, first = item.key, later = false) {
  const seen = new Set();
  const visit = key => {
    if (seen.has(taskText(key)) || !batchTask(env, key)) return;
    seen.add(taskText(key));
    if (later && key !== first && followsTask(env, key, item.key)) return rootContract(env, key).after.forEach(visit);
    const latest = latestOf(env, key);
    // 아직 받지 않은 선행은 심사 4가 알린다.
    if (!latest) return;
    const contract = rootContract(env, key);
    if (!contract) { reasons.add('contract-unreadable', { keys: [key] }); return; }
    const received = receivedResult(env, key);
    if (received.code) {
      // 통합한 선행은 다시 심사하지 않으므로 여기서 알린다. 통합하지 않은 선행은 이 결과가 기다리는 Task가 없을 때 알린다.
      if (env.records.get(latest.resultId)?.state === 'integrated') reasons.add(received.code, { keys: [key] });
      else item.unread.push({ code: received.code, key });
      return;
    }
    if (received.value.contractHash !== contract.hash) reasons.add('contract-changed', { keys: [key] });
    contract.after.forEach(visit);
  };
  visit(first);
}

/**
 * 아직 통합하지 않은 묶음 안 선행과의 순서다: waits(선행이 먼저), missing(이 커밋에 선행의 완료가 없다), along(선행도 함께 들어간다), level(along
 * 가운데 통합할 커밋이 같은 선행), null(기다리지 않는다).
 * 커밋 없이 다시 완료한 선행의 커밋이 이 커밋에 들어 있으면 함께 들어간다. 그 커밋이 누구의 것이든 alongHolds가 그 선행을 본다. 그 선행이 보류 중이면
 * 기다린다. 이 요청에서 시간 제한으로 보류된 것도 그렇다(ranOut).
 * 선행의 커밋이 이 커밋을 포함하면 선행이 이 커밋 뒤에 다시 완료된 것이라 이 커밋이 먼저 들어가야 한다. 그때는 선행의 앞 완료가 이 커밋에
 * 있어야 한다. 받지 않은 앞 완료는 커밋의 trailer로 찾는다(심사 5가 따로 확인한다). Task 커밋은 부모가 하나이므로 병합 커밋은 세지 않고, Git이 옮긴
 * 메시지에서 읽을 수 없는 커밋은 알리기만 하고 앞 완료로 치지 않는다. 이 결과가 커밋 없는 완료면 먼저 넣지 않고 그 선행과 함께 들어간다.
 * 두 결과 사이에서는 이렇게 기다리는 쪽이 정해진다. 그러나 함께 들어가는 Task의 선행도 기다리므로(alongHolds) 셋 이상이면 서로 기다릴 수 있다. 앞
 * Task를 뒤 Task의 커밋 위에서 새 커밋으로 다시 완료하고, 그 뒤 Task의 다른 선행도 앞 Task를 기다리는 새 커밋으로 다시 완료한 경우와, 뒤 Task에 확인받은
 * 커밋을 그 앞 Task 둘이 저마다 담은 경우다. 한쪽 공간에서 다른 쪽의 새 커밋을 병합하고 새 커밋으로 다시 완료해야 풀린다(worktrees.md의 통합 심사 4).
 */
function predecessorOrder(env, item, key) {
  const { state, target, committed } = openResult(env, key);
  if (state === 'integrated' || state === 'not-required') return null;
  if (target === null) return 'waits';
  if (!committed && state === null && holdsCommit(env, target, item.target)) {
    return target === item.target ? 'level' : ranOut(env, key) ? 'waits' : 'along';
  }
  if (!item.committed || target === item.target || !holdsCommit(env, item.target, target)) return 'waits';
  const latest = latestOf(env, key);
  const earlier = receiptsOf(env, key).some(receipt => receipt !== latest && (receipt.commitOid === null || holdsCommit(env, receipt.commitOid, item.target)));
  return earlier || taskCommits(env, key, item.target).some(({ parents, encoded }) => parents === 1 && encoded) ? null : 'missing';
}

/** 함께 들어가는 Task를 한 번만 더하고, 더했는지 답한다. alongHolds가 item.along을 차례로 보는 동안에도 더할 수 있다. */
function joinAlong(item, key) {
  return !item.along.some(other => sameTask(other, key)) && Boolean(item.along.push(key));
}

/**
 * 심사 4다. 선행은 루트의 지금 계약에서 푼다. 먼저 통합돼야 하는 이 묶음의 선행은 item.waits에, 함께 들어가는 선행은 item.along에 둔다. later면(alongHolds)
 * 이 Task와 first 사이의 선행은 기다리지 않고, 그 선행의 선행을 이어서 본다. 사이의 선행이 기다리지 않아도 되는 상태면(predecessorOrder의 null) 더 보지
 * 않는다.
 */
function predecessorHolds(env, item, reasons, first = item.key, later = false) {
  const keys = [...rootContract(env, first).after];
  const look = key => {
    if (sameTask(key, item.key)) return;
    if (batchTask(env, key)) {
      const order = predecessorOrder(env, item, key);
      if (order !== null && later && followsTask(env, key, item.key)) {
        keys.push(...rootContract(env, key).after.filter(before => !keys.some(known => sameTask(known, before))));
        return;
      }
      if (order === 'missing') reasons.add('after-missing', { keys: [key] });
      if (order === 'waits' || order === 'level') item[order].push(key);
      if (order === 'along' || order === 'level') joinAlong(item, key);
      return;
    }
    const { task } = locateTask(env.memory, key, env.cache);
    const evidence = task?.status === 'done' ? completionEvidence(env.project, task) : null;
    const reached = evidence && (evidence.commit === null || [item.target, env.tip].some(commit => holdsCommit(env, evidence.commit, commit)));
    if (!reached) reasons.add('after-missing', { keys: [key] });
  };
  // Git이 선행 하나의 이력을 읽지 못해도 나머지를 본다. 선행은 계약에 적은 순서가 아니라 키의 순서로 온다. 여기서 멈추면 어느 사유를 알릴지가 Task의
  // 이름으로 갈린다.
  for (const key of keys) checkResult(() => look(key), env, item, reasons);
}

/**
 * 시간 제한에 걸린 병합을 적어 둔다. state는 그래서 결과를 보류하면 held, 남은 파일만 알리면 queued다. 요청이 고른 Task가 아니어도 보류는
 * 기록하고(recordTimeouts) 모두 출력에 알린다(showTimeouts).
 */
const noteTimeout = (env, { key, resultId }, state, detail) => env.timeouts.push({ key, resultId, state, reason: reasonOf('merge-timeout', detail) });
/** 이 요청에서 이 Task의 결과를 보류한 시간 제한이다. 없으면 undefined다. */
const heldTimeout = (env, key) => env.timeouts.find(note => note.state === 'held' && sameTask(note.key, key));
/**
 * 이 요청에서 시간 제한으로 보류한 결과인지다. 그 뒤 다른 Task를 기다리게 된 결과는 아니다. 다음 start가 앞서 보류된 것을 보는 것과 같은 답을 낸다. 아직
 * 심사하지 않은 결과는 이것을 물으려고 심사하지 않는다(뒤 Task만 지정한 요청은 지금처럼 앞 Task의 병합을 대조하지 않는다).
 */
const ranOut = (env, key) => Boolean(heldTimeout(env, key)) && ownJudgement(env, key).reasons.some(({ code }) => code === 'merge-timeout');

/** 병합 커밋의 두 부모를 자동 병합한 내용이다. 한 결과의 대조는 모두 합쳐 남은 시간(item의 left 값, ms) 안에 한다. */
function autoMerge(env, item, parents, left) {
  return remember(factsOf(env), `merge ${parents.join(' ')}`, () => {
    const started = performance.now();
    try { return mergeTree(integrationSource(env, item.space).project, ...parents, item[left]); }
    finally { item[left] -= performance.now() - started; }
  });
}

/**
 * 사용자가 확인한 커밋이 바꾼 경로다. 병합이면 두 부모의 자동 병합과 다르거나 충돌한 경로다. 자동 병합과 대조할 수 없으면(부모가 셋 이상이거나 시간
 * 초과) 부모마다 달라진 경로를 모두 넣어 더 넓게 본다. 요청 하나에서 같은 커밋을 다시 대조하지 않는다. 시간 초과로 남은 파일은 알리기만 한다.
 */
function confirmedPaths(env, item, commit, parents) {
  return remember(factsOf(env), `confirmed ${commit}`, () => {
    if (parents.length === 2) {
      try {
        const { tree, conflicts } = autoMerge(env, item, parents, 'confirmedLeft');
        return [...new Set([...conflicts, ...changedOnce(env, tree, commit)])];
      } catch (caught) {
        if (!resultFailure(caught)) throw caught;
        if (caught.paths?.length) noteTimeout(env, item, 'queued', { paths: caught.paths, values: [commit] });
      }
    }
    return [...new Set(parents.flatMap(parent => changedOnce(env, parent, commit)))];
  });
}

/**
 * 이 이력에 든 다른 Task의 커밋을 받아들이는 순서다: waits(그 Task가 먼저), along(그 Task도 함께 들어간다), null(커밋만 들어간다).
 * - 그 Task의 가장 늦은 결과의 커밋이면 그 Task가 먼저다.
 * - 이 결과가 커밋 없는 완료이고 그 Task가 통합할 커밋(커밋 없이 다시 완료했으면 앞 완료의 커밋)이 이 커밋 뒤에 있으면 그 Task를 기다려 함께
 *   들어간다. 앞 커밋에서 실패한 검증을 되풀이하지 않는다.
 * - 뒤에 다른 커밋으로 다시 완료했으면 커밋만 들어간다.
 * - 커밋 없이 다시 완료했고 그 Task의 커밋까지 이 이력에 있으면 함께 들어간다. 변경을 커밋하지 않은 완료(no-commit)는 커밋만 들어간다.
 */
function otherOrder(env, item, key, commit) {
  const { state, target, committed, reasons } = openResult(env, key);
  if (sameTask(key, item.key) || state === 'integrated' || state === 'not-required') return null;
  if (latestOf(env, key).commitOid === commit) return 'waits';
  if (!item.committed && target !== null && target !== item.target && holdsCommit(env, item.target, target)) return 'waits';
  if (committed) return null;
  if (target === null) return reasons.some(({ code }) => code === 'no-commit') ? null : 'along';
  return holdsCommit(env, target, item.target) ? 'along' : null;
}

/**
 * 심사 5다. 통합 위치와 기준 브랜치에 없는 커밋마다 근거를 찾는다. 받아들인 변경은 item.changes에 {key(받은 커밋의 Task 또는 null), paths()}로,
 * 먼저 통합돼야 하는 Task는 item.waits에, 커밋 없이 다시 완료돼 함께 들어가는 Task는 item.along에 둔다. 확인받은 커밋도 어느 Task의 것인지 알면 그
 * Task의 순서를 받은 커밋과 같이 본다. 다만 확인 기록으로 찾은 Task가 이 Task의 뒤 Task면 그 통합을 기다리지 않고 item.later에 둔다(alongHolds). 결과를 받지 않은 Task는
 * 순서를 정할 수 없어 뺀다. Git의 자동 병합과 대조할 병합은 item.merges에 둔다
 * (mergeHolds).
 */
function rangeHolds(env, item, reasons) {
  const listed = git(env.project, ['rev-list', '--no-commit-header', '--format=%H %T %P', item.target, '--not', ...[env.tip, env.base].filter(Boolean)]);
  if (listed.status !== 0) throw fail('git-error');
  // Git이 Task 하나의 이력을 읽지 못해도 나머지의 순서를 정한다. 그래야 등록 순서와 관계없이 답이 같다.
  const order = (key, commit, later = false) => checkResult(() => {
    const place = otherOrder(env, item, key, commit);
    if (place && later) item.later.push(key);
    else if (place === 'along') joinAlong(item, key);
    else if (place && !item.waits.some(other => sameTask(other, key))) item.waits.push(key);
  }, env, item, reasons);
  const confirmed = [];
  for (const line of listed.stdout.split('\n').filter(Boolean)) {
    const [commit, tree, ...parents] = line.trimEnd().split(' ');
    const key = receivedIndex(env).commits.get(commit);
    if (key && parents.length === 1) {
      order(key, commit);
      item.changes.push({ key, paths: () => changedOnce(env, parents[0], commit) });
    } else if (parents.length && item.confirmed?.commits.includes(commit)) {
      confirmed.push(commit);
      item.changes.push({ key: null, paths: () => confirmedPaths(env, item, commit, parents) });
    } else if (parents.length === 2) item.merges.push({ commit, tree, parents });
    else reasons.add('unapproved-commit', { values: [commit] });
  }
  for (const { key, commit } of trailerOwners(env, confirmed)) if (latestOf(env, key)) order(key, commit);
  for (const { key, commit } of recordOwners(env, item, [...confirmed, ...item.merges.map(({ commit }) => commit)])) {
    order(key, commit, followsTask(env, key, item.key));
  }
}

/** 확인받은 커밋의 trailer가 적은 이 묶음의 Task와 그 커밋들이다: {key, commit}. */
function trailerOwners(env, commits) {
  if (!commits.length) return [];
  const named = namedCommits(env.project, ['--no-walk', ...commits]);
  return commits.flatMap(commit => named.get(commit).keys.filter(key => batchTask(env, key)).map(key => ({ key, commit })));
}

/**
 * 커밋 없는 완료가 가장 늦은 결과이고 그 결과에도 이 커밋들을 확인받은 다른 Task와 그 커밋들이다: {key, commit}. trailer가 없거나 다른 Task를
 * 적었거나 자동 병합이어도 그 Task의 보류와 선행을 지나치지 않게 한다. 둘 다 아니면(이 결과에만 확인받은 손 병합 등) 어느 Task의 것인지 알 수 없다.
 */
function recordOwners(env, item, commits) {
  if (!commits.length) return [];
  return batchKeys(env.batch).filter(key => !sameTask(key, item.key) && latestOf(env, key)?.commitOid === null)
    .flatMap(key => commits.filter(commit => openResult(env, key).confirmed?.commits.includes(commit)).map(commit => ({ key, commit })));
}

/** 루트의 지금 계약에서 선행을 거슬러 가면 other가 나오는 Task인지다. 계약을 읽지 못한 Task에서는 더 거슬러 가지 않는다. */
function followsTask(env, key, other) {
  const seen = new Set();
  const visit = from => {
    if (seen.has(taskText(from)) || !batchTask(env, from)) return false;
    seen.add(taskText(from));
    return (rootContract(env, from)?.after ?? []).some(before => sameTask(before, other) || visit(before));
  };
  return visit(key);
}

/** 기다리는 Task가 없는 결과에, 읽지 못한 선행(designHolds의 item.unread)의 사유를 그 선행의 키와 함께 둔다. 기다리는 결과는 기다린다고만 알린다. */
function unreadHolds(env, item, reasons) {
  if (!item.waits.length) for (const { code, key } of item.unread) reasons.add(code, { keys: [key] });
}

/**
 * 심사 5의 병합 대조다. 병합 커밋이 두 부모를 자동 병합한 것과 같은지 본다. 오래 걸릴 수 있어 이 결과와 함께 들어가는 Task의 1~5를 모두 통과하고 기다릴
 * Task가 없을 때만 한다. 이 요청에서 이미 시간 제한에 걸린 결과는 다시 대조하지 않는다.
 * 통합할 커밋이 같은 선행(item.level)은 서로의 이력이 같아 먼저 볼 쪽을 정할 수 없다. 이 결과의 대조를 먼저 하고, 통과했는데 그 선행이 시간 제한으로 보류돼
 * 있으면 기다린다.
 */
function mergeHolds(env, item, reasons) {
  const noted = heldTimeout(env, item.key);
  if (noted) return void reasons.add('merge-timeout', noted.reason);
  for (const { commit, tree, parents } of item.merges) {
    try {
      const merged = autoMerge(env, item, parents, 'mergeLeft');
      if (!merged.clean || merged.tree !== tree) reasons.add('unapproved-commit', { values: [commit] });
    } catch (caught) {
      if (!resultFailure(caught)) throw caught;
      const detail = { paths: caught.paths, values: [commit] };
      reasons.add(caught.reason, detail);
      if (caught.reason === 'merge-timeout') noteTimeout(env, item, 'held', detail);
      return;
    }
  }
  if (reasons.state() === 'ready') item.waits.push(...item.level.filter(key => ranOut(env, key)));
}

/**
 * 함께 들어가는 Task(item.along)도 설계와 선행을 본다. 출처나 커밋을 확인하지 못한 Task는 item.waits에 둔다. 앞서 검증이나 시간 제한으로 보류된
 * Task(kept)는 기다리지 않는다. 검증에서 걸린 원인은 이 커밋이 고친 것일 수 있고 후보를 검증할 때 그 Task의 완료 조건도 확인하며(worktrees.md의 통합
 * 검증 2), 끝나지 않은 병합은 이 결과를 심사하고 후보를 만들 때 다시 해 보기 때문이다. 이 결과나 함께 들어가는 Task의 선행이면 predecessorOrder가 기다리게
 * 한다. 보류된 Task의 심사 결과에는 보류 사유만 있으므로, 출처와 커밋을 지금 다시 보고 걸리면 그 사유를 그 Task의 키와 함께 이 결과에 둔다.
 * 확인 기록으로만 찾은 뒤 Task(item.later)는 이 Task가 먼저 들어가야 그 사이의 선행이 들어갈 수 있으므로, 그 선행을 기다리면 서로 기다린다. 그래서 그
 * 선행만 빼고 본다. 다른 근거로도 찾은 뒤 Task는 온전히 봐야 하므로, 나머지를 모두 본 뒤에 남은 것만 그렇게 본다.
 * 하나에서 걸려도 나머지를 보고 사유를 합친다. 그래야 등록 순서와 관계없이 답이 같다.
 */
function alongHolds(env, item, reasons) {
  const rest = [...item.later];
  for (let at = 0; ; at++) {
    let later = false;
    while (at === item.along.length && rest.length) later = joinAlong(item, rest.shift());
    if (at === item.along.length) return;
    const key = item.along[at];
    const other = openResult(env, key), found = integrationReasons();
    if (other.kept) {
      const own = integrationReasons();
      checkResult(sourceHolds, env, { ...other }, own);
      for (const { code, paths, values } of own.list()) found.add(code, { keys: [key], paths, values });
    } else if (other.state !== null) {
      item.waits.push(key);
      continue;
    }
    // 심사 4는 계약을 읽을 수 있을 때만 본다(designHolds가 확인한다). 심사 3은 Git을 읽지 않고, 심사 4는 읽지 못한 선행의 사유를 스스로 더한다.
    for (const holds of [designHolds, predecessorHolds]) {
      if (found.state() === 'ready') holds(env, item, found, key, later);
    }
    for (const reason of found.list()) reasons.add(reason.code, reason);
  }
}

/** 심사 6이다. 받은 커밋이 바꾼 경로를 그 커밋의 Task에 배정한 쓰기 범위와 대조한다. 사용자가 그 Task나 이 Task에 확인한 경로는 허용한다. */
function scopeHolds(env, item, reasons) {
  for (const { key, paths } of item.changes) {
    if (!key) continue;
    const { writes } = declaredScope(batchTask(env, key).task);
    const allowed = [item, openResult(env, key)].flatMap(({ confirmed }) => confirmed?.paths ?? []);
    const outside = paths().filter(file => !covers(writes, file) && !allowed.includes(file));
    if (outside.length) reasons.add('out-of-scope', { paths: outside });
  }
}

/**
 * 작업 트리에 커밋하지 않은 경로다: 추적 파일과 하위 모듈의 변경, staged 변경, 무시되지 않는 새 파일. 이름 변경은 삭제와 추가로 본다.
 * args로 추적 파일만 볼 수 있다. 읽지 못하면 null이다.
 */
function uncommittedPaths(cwd, args = wholeStatusArgs) {
  const result = spawnGit(cwd, [...args, '--no-renames'], undefined, gitTimeout);
  if (result.error || result.status !== 0 || result.stderr.length) return null;
  return result.stdout.toString('utf8').split('\0').filter(Boolean).map(record => record.slice(3).replace(/\/$/, ''));
}

/** 루트에 커밋하지 않은 경로다. 읽지 못하면 어느 결과도 심사할 수 없으므로 요청 전체를 멈춘다. */
function rootChanges(env) {
  return remember(readsOf(env), 'root changes', () => {
    const paths = uncommittedPaths(env.project);
    if (!paths) throw broken('git-error');
    return paths;
  });
}

/** 주어진 경로들과 겹치는지(pathOverlap과 같은 기준) 답하는 함수다. 루트의 새 파일이 많을 수 있어 경로 쌍을 모두 비교하지 않는다. */
function overlapWith(paths) {
  const folds = caseFolds.map(fold => {
    const own = new Set(), above = new Set();
    for (const file of paths) {
      const text = fold(file);
      own.add(text);
      for (let end = text.lastIndexOf('/'); end > 0 && !above.has(text.slice(0, end)); end = text.lastIndexOf('/', end - 1)) above.add(text.slice(0, end));
    }
    return { fold, own, above };
  });
  return file => folds.some(({ fold, own, above }) => {
    const text = fold(file);
    if (above.has(text)) return true;
    for (let end = text.length; end > 0; end = text.lastIndexOf('/', end - 1)) if (own.has(text.slice(0, end))) return true;
    return false;
  });
}

/**
 * 루트의 실행 세션과 current가 가리키는 진행 중 Task 가운데 이 묶음의 root 공간 Task가 아닌 것의 키들이다. 확인할 수 없으면 null이다.
 * 세션이 쥔 Task는 상태를 아직 바꾸지 않았을 수 있어 done이 아니면 진행 중으로 본다.
 */
function outsideRootWork(env) {
  return remember(readsOf(env), 'root work', () => {
    const keys = activeKeys(env.memory);
    if (keys === null) return null;
    let session;
    try { session = readSession(env.control)?.record.task; }
    catch (caught) {
      if (unexpected(caught)) throw caught;
      return null;
    }
    if (session && locateTask(env.memory, session, env.cache).task?.status !== 'done') keys.push(taskKeyOf(session));
    const assigned = env.batch.spaces.filter(space => space.role === 'root').flatMap(space => space.tasks);
    return [...new Map(keys.map(key => [taskText(key), key])).values()].filter(key => !assigned.some(task => sameTask(task.key, key)));
  });
}

/** 범위를 요청에 적지 않은 루트의 배정 밖 진행 중 Task가 있으면 root-scope 사유다. 루트의 current나 세션을 읽을 수 없으면 키 없이 그렇다. */
function rootScopeIssue(env) {
  const active = outsideRootWork(env);
  const keys = active?.filter(key => !env.rootWork.some(work => sameTask(work.key, key))) ?? [];
  if (active && !keys.length) return null;
  const located = keys.map(key => locateTask(env.memory, key, env.cache).task).filter(Boolean);
  const reasons = integrationReasons();
  reasons.add('root-scope', { keys, paths: located.map(task => path.relative(env.memory, path.join(task.dir, 'task.md')).split(path.sep).join('/')) });
  return reasons.list()[0];
}

/** 심사 7이다. 새로 들어갈 변경이 없으면(이미 통합 위치나 기준 브랜치에 있는 커밋) 보지 않는다. 함께 들어가는 Task의 배정 범위도 넣는다. */
function rootHolds(env, item, reasons) {
  if (!item.changes.length) return;
  const changed = [...new Set(item.changes.flatMap(change => change.paths()))];
  // 루트의 HEAD에 이미 있는 커밋이면 루트의 변경은 그 위에서 이어 하는 작업이다.
  const head = remember(readsOf(env), 'root head', () => commitOf(env.project, 'HEAD'));
  if (head === null || !holdsCommit(env, item.target, head)) {
    const paths = rootChanges(env).filter(overlapWith(changed));
    if (paths.length) reasons.add('root-overlap', { paths });
  }
  const scopes = [item.key, ...item.along].map(key => declaredScope(batchTask(env, key).task));
  const [writes, reads, contracts] = ['writes', 'reads', 'contracts'].map(name => scopes.flatMap(scope => scope[name]));
  // 선언한 쓰기 아래의 경로는 그 선언과 겹침이 같으므로 선언 밖의 경로만 더한다.
  const extra = changed.filter(file => !covers(writes, file)).map(file => ({ text: file, cmp: file, generated: false }));
  const mine = { writes: [...writes, ...extra], reads, contracts };
  for (const key of outsideRootWork(env) ?? []) {
    const work = env.rootWork.find(entry => sameTask(entry.key, key));
    if (!work) continue;
    for (const found of overlapsOf(mine, { writes: pathItems(work.writes), reads: pathItems(work.reads), contracts: work.contracts }).values()) {
      reasons.add('root-overlap', { keys: [key], paths: found.paths, values: found.contracts });
    }
  }
}

/** 심사 하나를 한다. 이 결과의 커밋을 Git으로 읽지 못하면 요청 전체를 멈추지 않고 이 결과의 사유로 둔다. */
function checkResult(holds, env, item, reasons) {
  try { return holds(env, item, reasons); }
  catch (caught) {
    if (!resultFailure(caught)) throw caught;
    reasons.add(caught.reason, { values: item.target ? [item.target] : [] });
    return false;
  }
}

/**
 * 다른 Task의 심사 없이 정해지는 데까지 본 것이다(심사 1·2). state는 받은 결과가 없거나, 이미 통합했거나, 통합할 것이 없거나, 여기서 걸리면 그
 * 상태이고 아니면 null이다. 다시 보려면 오래 걸리는 사유(namedReasons)로 보류한 결과는 그 Task를 지정했을 때만 다시 보고, 아니면 기록의 상태와
 * 사유다(kept). target은 통합할 커밋이고, committed는 그것이 가장 늦은 결과 자신의 커밋인지다(커밋 없는 완료면 false).
 */
function openResult(env, key) {
  return remember(readsOf(env), `open ${taskText(key)}`, () => {
    const found = batchTask(env, key);
    if (!found) throw blocked('not-assigned');
    const receipt = latestOf(env, key);
    const record = receipt && env.records.get(receipt.resultId);
    const named = Boolean(env.named) && sameTask(env.named, key);
    const target = receipt?.commitOid ?? null;
    const item = { ...found, key: taskKeyOf(key), resultId: receipt?.resultId ?? null, target, committed: target !== null,
      confirmed: (named && env.confirmed) || (record?.confirmed ?? null), state: null, reasons: [], kept: false };
    if (!receipt) return { ...item, state: 'uncollected' };
    if (record?.state === 'integrated') return { ...item, state: 'integrated' };
    if (record && !named && record.reasons.some(reason => namedReasons.has(reason.code))) {
      // 커밋 없는 완료의 커밋이 그동안 통합 위치나 기준 브랜치에 들어갔으면 앞의 보류는 끝난 것이다. 읽지 못하면 그 사유를 더하고 보류를 그대로 둔다.
      const held = { ...item, target: record.targetOid }, unread = integrationReasons();
      const entered = !item.committed && held.target !== null && checkResult(() => isInside(env, held.target), env, held, unread);
      if (!entered) {
        // isInside는 저장소에서 읽을 수 없는 커밋을 들어 있지 않은 것으로 보므로, 보류된 커밋 자신을 읽을 수 있는지 따로 본다.
        if (held.target !== null && commitOf(env.project, held.target) !== held.target) unread.add('git-error', { values: [held.target] });
        return { ...held, state: record.state, reasons: [...unread.list(), ...record.reasons], kept: true };
      }
    }
    const reasons = integrationReasons();
    if (checkResult(sourceHolds, env, item, reasons)) return { ...item, state: 'not-required' };
    return reasons.state() === 'ready' ? item : { ...item, state: reasons.state(), reasons: reasons.list() };
  });
}

/**
 * 심사 1~7에서 이 Task만으로 정해지는 것이다. 먼저 통합돼야 하는 이 묶음의 Task는 waits에, 함께 들어가는 Task는 along에 있고, state와 reasons는
 * waits를 뺀 것이다. 기다릴지를 먼저 정하고, 오래 걸릴 수 있는 병합 대조는 기다릴 Task가 없을 때만 한다.
 */
function ownJudgement(env, key) {
  return remember(readsOf(env), `own ${taskText(key)}`, () => {
    const item = { ...openResult(env, key), ...judgedParts(), mergeLeft: env.mergeLimit, confirmedLeft: Math.min(env.mergeLimit, confirmedLimit) };
    if (item.state !== null) return item;
    const reasons = integrationReasons();
    const stopped = [designHolds, predecessorHolds, rangeHolds, alongHolds, unreadHolds, mergeHolds, scopeHolds, rootHolds].find(holds => {
      checkResult(holds, env, item, reasons);
      return reasons.state() !== 'ready' || item.waits.length;
    });
    // 다른 사유로 먼저 멈췄어도 읽지 못한 선행을 함께 알린다. 심사 3에서 멈췄으면 기다릴 Task가 있는지 아직 모르므로 알리지 않는다.
    if ([predecessorHolds, rangeHolds, alongHolds].includes(stopped)) unreadHolds(env, item, reasons);
    return { ...item, state: reasons.state(), reasons: reasons.list() };
  });
}
/** 심사 3~5가 채우는 목록들이다. */
const judgedParts = () => ({ unread: [], waits: [], level: [], along: [], later: [], changes: [], merges: [] });

/**
 * judge의 답이다. 그동안 시간 제한으로 보류한 결과가 늘었으면 다시 심사한다. 그 보류를 기다려야 하는 결과를 먼저 심사했을 수 있기 때문이다. 그래서 어느
 * Task부터 심사해도 답이 같다. 이미 걸린 결과는 다시 대조하지 않으므로(mergeHolds) Task 수만큼만 되풀이한다.
 */
function judgeSettled(env, judge) {
  const held = () => env.timeouts.filter(({ state }) => state === 'held');
  for (;;) {
    const before = held().length, found = judge();
    // 그 결과들의 행은 곧 기록하므로(recordTimeouts) 여기서 함께 심사해 둔다.
    for (const { key } of held()) judgeIntegration(env, key);
    if (held().length === before) return found;
    forgetJudged(env, true);
  }
}

/** 보류됐거나, 먼저 통합돼야 하는 Task를 거슬러 가면 보류된 것이 있는지다. 이미 본 Task(seen, 처음에는 묻는 Task)로 돌아오는 것은 세지 않는다. */
function isHeld(env, key, seen) {
  const id = taskText(key);
  if (seen.has(id)) return false;
  seen.add(id);
  const found = env.fixed.get(id) ?? ownJudgement(env, key);
  return found.state === 'held' || Boolean(found.waits?.some(next => isHeld(env, next, seen)));
}

/**
 * 이 묶음의 Task 하나를 심사한다. 통과하면 state가 ready다. 결과는 env.judged에 두고, 먼저 env.fixed를 본다.
 * 다른 Task의 보류 여부는 각자 따로 심사한 뒤에 보므로, 어느 Task부터 심사해도 결과가 같다.
 */
function judgeIntegration(env, key) {
  const id = taskText(key);
  const known = env.fixed.get(id) ?? env.judged.get(id);
  if (known) return known;
  const { space, resultId, target, confirmed, kept, waits, ...own } = ownJudgement(env, key);
  const reasons = integrationReasons(own.reasons);
  for (const next of waits) reasons.add(isHeld(env, next, new Set([id])) ? 'after-held' : 'after-pending', { keys: [next] });
  const judged = { key: taskKeyOf(key), workspaceId: space.workspaceId, resultId, state: waits.length ? reasons.state() : own.state,
    reasons: waits.length ? reasons.list() : own.reasons, target, confirmed, kept };
  env.judged.set(id, judged);
  return judged;
}

const integrateStartKeys = ['version', 'action', 'attempt', 'replaces', 'task', 'confirmed', 'rootWork'];
const integrateFinishKeys = ['version', 'action', 'attempt', 'verdict', 'evidence', 'rootWork'];
const integrationKeys = ['version', 'resultId', 'batchId', 'task', 'previousOid', 'targetOid', 'candidateOid', 'state', 'reasons',
  'affectedKeys', 'evidence', 'attempt', 'confirmed', 'updatedAt'];
const integrationTarget = /^worktrees\/(?:registry\.json|(?:integrations\/[0-9a-f]{64}|promotions\/[0-9a-f]{32})\.json|(?:integrations|promotions)\/evidence\/[0-9a-f]{32}\.md)$/;
const integrationEvidence = /^worktrees\/integrations\/evidence\/[0-9a-f]{32}\.md$/;
const finishVerdicts = ['passed', 'failed', 'undecided'];
const verificationLimit = 256 * 1024;
const integrateExit = new Set(['candidate', 'integrated', 'none']);
// 통합 공간의 Git 관리 폴더에 남는 끝나지 않은 작업의 표시다.
const unfinishedMarks = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock'];
// 하위 모듈의 ignore 설정과 관계없이 모두 본다.
const wholeStatusArgs = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'];

const reasonOf = (code, { keys = [], paths = [], values = [] } = {}) => ({ code, keys, paths, values });
const pathLimit = 1024;
/**
 * 기록과 출력에 두는 사유다. 경로와 값은 글자 순으로 100개까지 두고, 더 있으면 values 끝에 `+<나머지 수>`를 둔다. 1,024자가 넘는 경로는 잘라
 * `…`를 붙인다. 긴 경로 때문에 통합 기록이 판독 한도를 넘지 않게 한다. 이미 줄인 사유를 다시 줄이면 그 수가 달라지므로 새로 심사한 사유에만 쓴다.
 */
function cappedReason({ code, keys, paths, values }) {
  const left = [sortedTexts(paths), sortedTexts(values)];
  const rest = left.reduce((sum, list) => sum + Math.max(0, list.length - 100), 0);
  const short = file => file.length > pathLimit ? file.slice(0, pathLimit) + '…' : file;
  return { code, keys: keys.map(taskKeyOf), paths: left[0].slice(0, 100).map(short),
    values: [...left[1].slice(0, 100), ...rest ? [`+${rest}`] : []] };
}

/** 알릴 사유다. 새로 심사한 것은 줄이고, 기록에서 온 것(kept)은 기록 그대로다. 받은 쪽이 사유를 더해도 기록이 바뀌지 않게 목록을 새로 만든다. */
const shownReasons = ({ kept, reasons }) => kept ? [...reasons] : reasons.map(cappedReason);

/** 묶음 하나만 멈추는 사유다. */
class BatchHold extends Error {
  constructor(reasons) {
    super(reasons[0].code);
    this.reasons = reasons;
  }
}
const stopBatch = (code, detail) => new BatchHold([reasonOf(code, detail)]);
/** 요청 전체를 멈추는 사유다. 근거(keys·paths·values)를 함께 둔다. */
const stopRequest = (status, detail) => new Outcome(status, detail.code, { detail });

const confirmedShape = value => plainObject(value) && exactKeys(value, ['paths', 'commits']) &&
  Array.isArray(value.paths) && value.paths.length <= maxEntries &&
  value.paths.every(text => typeof text === 'string' && text.length > 0 && text.length <= pathLimit && !text.startsWith('/') && !hiddenText.test(text)) &&
  Array.isArray(value.commits) && value.commits.length <= maxEntries && value.commits.every(oid => typeof oid === 'string' && oidText.test(oid));
/** 요청의 확인이다. 기록과 달리 사용자가 본 결과의 ID도 있다. */
const confirmedRequest = value => plainObject(value) && isDigest(value.resultId) &&
  confirmedShape(Object.fromEntries(Object.entries(value).filter(([name]) => name !== 'resultId')));

/** 통합·반영 요청 파일의 내용이다. */
function requestBytes(file) {
  if (typeof file !== 'string' || file.includes('\0') || !path.isAbsolute(file)) throw broken('usage');
  let bytes;
  try { bytes = readPlain(file, recordLimit, () => broken('unreadable-request')); }
  catch { throw broken('unreadable-request'); }
  if (!bytes) throw broken('unreadable-request');
  return bytes;
}
/** 루트의 배정 밖 Task 범위다. 영향 확인 요청의 tasks와 같은 형식이다. 다만 모르는 값(null)은 받지 않는다. */
function checkRootWork(rootWork) {
  const bad = () => invalid('request');
  if (!Array.isArray(rootWork) || rootWork.some(item => !plainObject(item) || [item.key, item.writes, item.contracts].includes(null))) throw bad();
  if (rootWork.length) checkImpactRequest({ generated: [], tasks: rootWork });
  if (rootWork.some((item, index) => rootWork.slice(0, index).some(other => sameTask(other.key, item.key)))) throw bad();
}
const evidenceFile = value => typeof value === 'string' && !value.includes('\0') && path.isAbsolute(value);

/** 통합 요청 파일을 읽고 형식을 확인한다. 형식 규칙은 쓰기 요청과 같다. finish면 검증 근거 글도 읽는다(verification). */
function readIntegrateRequest(file) {
  const bytes = requestBytes(file);
  const start = parseStrict(bytes, integrateStartKeys);
  const request = start ?? parseStrict(bytes, integrateFinishKeys);
  const bad = () => invalid('request');
  if (!request || request.action !== (start ? 'start' : 'finish') || !isId(request.attempt)) throw bad();
  if (start) {
    const { replaces, task, confirmed } = request;
    if (!(replaces === null || isId(replaces) && replaces !== request.attempt) || !(task === null || isTaskKey(task)) ||
        !(confirmed === null || task !== null && confirmedRequest(confirmed))) throw bad();
  } else if (!finishVerdicts.includes(request.verdict) || !evidenceFile(request.evidence)) throw bad();
  checkRootWork(request.rootWork);
  return start ? request : { ...request, verification: readVerification(request.evidence) };
}

/** 검증 근거 글이다. 크기·인코딩·비밀 형태를 본다. 후보 ID가 있는지는 시도를 찾은 뒤에 본다. 값은 출력하지 않는다. */
function readVerification(file) {
  const bad = why => stopRequest('invalid', reasonOf('evidence', { values: [why] }));
  const bytes = readPlain(file, verificationLimit, () => bad('size'));
  if (!bytes?.length) throw bad('size');
  let text;
  try { text = strictText.decode(bytes); }
  catch { throw bad('encoding'); }
  if (text.startsWith('\uFEFF')) throw bad('encoding');
  if (hasSecret(text)) throw bad('secret');
  return { bytes, text };
}

const reasonShape = value => plainObject(value) && exactKeys(value, ['code', 'keys', 'paths', 'values']) &&
  typeof value.code === 'string' && /^[a-z][a-z-]*$/.test(value.code) && Array.isArray(value.keys) && value.keys.every(isTaskKey) &&
  [value.paths, value.values].every(list => Array.isArray(list) && list.every(text => typeof text === 'string'));
const attemptShape = value => plainObject(value) && exactKeys(value, ['id', 'candidateOid', 'startedAt', 'verdict']) && isId(value.id) &&
  oidText.test(value.candidateOid) && typeof value.startedAt === 'string' && [null, ...finishVerdicts, 'dropped'].includes(value.verdict);
/** 통합 기록 하나의 형식이다. */
const integrationShape = value => isDigest(value.resultId) && isId(value.batchId) && isTaskKey(value.task) && oidText.test(value.previousOid) &&
  (value.targetOid === null || oidText.test(value.targetOid)) && ['queued', 'held', 'integrated'].includes(value.state) &&
  (value.state === 'integrated' ? oidText.test(value.candidateOid) : value.candidateOid === null) &&
  Array.isArray(value.reasons) && value.reasons.every(reasonShape) && Array.isArray(value.affectedKeys) && value.affectedKeys.every(isTaskKey) &&
  (value.evidence === null || plainObject(value.evidence) && exactKeys(value.evidence, ['path', 'sha256']) &&
    integrationEvidence.test(value.evidence.path) && isDigest(value.evidence.sha256)) &&
  (value.attempt === null || attemptShape(value.attempt)) && (value.confirmed === null || confirmedShape(value.confirmed)) &&
  typeof value.updatedAt === 'string';

/** 루트의 통합 기록들(결과 ID → 기록)과 각 파일의 지문이다. 읽을 수 없거나 형식이 다른 항목이 있으면 integration-unreadable이다. */
function readIntegrations(control) {
  const folder = path.join(control, 'integrations');
  const bad = () => blocked('integration-unreadable');
  const records = new Map(), digests = new Map();
  for (const name of recordNames(folder, bad)) {
    if (name === 'evidence') continue;
    const match = receiptName.exec(name);
    const bytes = match && readPlain(path.join(folder, name), recordLimit, bad);
    const value = bytes && parseStrict(bytes, integrationKeys);
    if (!value || value.resultId !== match[1] || !integrationShape(value)) throw bad();
    records.set(value.resultId, value);
    digests.set(value.resultId, digest(bytes));
  }
  return { records, digests };
}

/** 시각을 빼고 같은 내용인지 본다. */
const sameIntegration = (a, b) => Boolean(a) && JSON.stringify({ ...a, updatedAt: '' }) === JSON.stringify({ ...b, updatedAt: '' });

/**
 * 통합 기록·검증 근거·registry를 관문의 처리 순서 5~7로 쓴다(journal kind integrate, 적용 원장 없음). 잠금은 요청을 마칠 때까지 잡는다.
 * files는 {path, before(지금 지문 또는 null), bytes, limit(기본은 제어 기록의 판독 한도)} 배열이다. 내용이 그대로인 대상은 뺀다.
 * 정리도 이 쓰기와 아래 복구를 journalKind(remove)와 자기 대상(journalTargets)으로 쓴다.
 */
function writeIntegration(ctx, files) {
  const { memory, control, request, step } = ctx;
  const changes = files.map(file => ({ ...file, after: digest(file.bytes) })).filter(file => file.after !== file.before);
  if (!changes.length) return;
  const targets = changes.map(file => ({ path: file.path, before: file.before, after: file.after }));
  const journal = { version: 1, operationId: request.operationId, kind: ctx.journalKind, workspaceId: request.workspaceId, step: 'preparing',
    targets, history: null };
  // 쓴 뒤 읽지 못하면 이후 통합과 루트의 모든 기록 쓰기가 멈추므로, 판독 한도를 넘으면 쓰지 않는다.
  if (targets.length > maxEntries * 2 + 4 || changes.some(file => file.bytes.length > (file.limit ?? recordLimit)) ||
      Buffer.byteLength(JSON.stringify(journal, null, 2) + '\n') > recordLimit) throw stopBatch('record-too-large');
  ctx.phase = 'preparing';
  ctx.targets = targets;
  ctx.created = [];
  writeJournal(control, journal);
  step('journal-preparing');
  for (const file of changes) {
    const parts = file.path.split('/');
    for (let depth = 1; depth < parts.length; depth++) {
      const folder = path.join(memory, ...parts.slice(0, depth));
      if (!ctx.created.includes(folder) && !lstat(folder)) ctx.created.push(folder);
    }
    writePending(memory, request.operationId, file.path, file.bytes);
    step('pending', { path: file.path });
  }
  checkOwn(ctx.own);
  writeJournal(control, { ...journal, step: 'prepared' });
  ctx.phase = 'prepared';
  step('journal-prepared');
  finishIntegrationJournal(ctx, { ...journal, step: 'prepared' });
}

/** journal을 적용하고 done으로 바꾼다. registry 교체는 배정과 같이 짧게 다시 한다. */
function finishIntegrationJournal(ctx, journal) {
  checkOwn(ctx.own);
  const replaceRegistry = (pending, file) => renameRetrying(pending, file, () => checkOwn(ctx.own));
  journal.targets.forEach((target, index) => {
    applyTarget(ctx.memory, journal.operationId, target, target.path === provisionTarget ? replaceRegistry : undefined);
    ctx.step('applied', { index, path: target.path });
  });
  writeJournal(ctx.control, { ...journal, step: 'done' });
  ctx.phase = 'checking';
  ctx.step('journal-done');
}

/** 중단된 통합의 journal을 관문의 중단과 복구 규칙으로 마치거나 버린다(통합 순서 start 2). 공간과 브랜치는 뒤의 순서가 다시 확인한다. */
function recoverIntegration(ctx) {
  const { memory, control, request } = ctx;
  const journal = readJournal(control);
  if (!journal) return;
  if (journal.operationId !== request.operationId) {
    if (journal.step !== 'done') throw blocked('journal-conflict');
    return;
  }
  if (journal.kind !== ctx.journalKind || journal.workspaceId !== request.workspaceId || journal.history !== null ||
      journal.targets.some(target => !(ctx.journalTargets ?? integrationTarget).test(target.path))) throw blocked('request-mismatch');
  if (journal.step === 'prepared') {
    ctx.phase = 'prepared';
    finishIntegrationJournal(ctx, journal);
  } else if (journal.step === 'preparing') {
    ctx.phase = 'preparing';
    ctx.targets = journal.targets;
    dropPendings(memory, request.operationId, journal.targets);
    if (ctx.idleJournal) writeJournal(control, ctx.idleJournal);
    else unlinkIfPresent(path.join(control, 'journal.json'));
    ctx.phase = 'checking';
  }
}

/** 바꿀 통합 기록이다. 다음 writeRecords가 한 번에 쓴다. 내용이 그대로면 쓰지 않는다. */
function setRecord(ctx, record) {
  if (sameIntegration(ctx.records.get(record.resultId), record)) return;
  ctx.records.set(record.resultId, { ...record, updatedAt: stampOf(new Date()) });
  ctx.dirty.add(record.resultId);
}

/** 바뀐 통합 기록·반영 기록과 함께 쓸 파일을 journal 하나로 쓴다. */
function writeRecords(ctx, files = []) {
  const changed = (folder, ids, values, digests) => [...ids].map(id => ({ path: `worktrees/${folder}/${id}.json`, id, digests,
    before: digests.get(id) ?? null, bytes: Buffer.from(JSON.stringify(values.get(id), null, 2) + '\n') }));
  const records = [...changed('integrations', ctx.dirty, ctx.records, ctx.digests),
    ...changed('promotions', ctx.dirtyPromotions, ctx.promotions, ctx.promotionDigests)];
  writeIntegration(ctx, [...files, ...records]);
  for (const { id, digests, bytes } of records) digests.set(id, digest(bytes));
  ctx.dirty.clear();
  ctx.dirtyPromotions.clear();
}

/** 디스크의 통합 기록과 반영 기록을 읽어 둔다. 쓰지 않은 변경은 버린다. */
const readRecords = ctx => Object.assign(ctx, readIntegrations(ctx.control), readPromotions(ctx.control, ctx.registry.value),
  { dirty: new Set(), dirtyPromotions: new Set() });

/**
 * 통합 위치다. baseOid에서 시작해 integrated 기록의 previousOid에서 candidateOid로 이어 간 끝이다.
 * 기록이 한 줄로 이어지지 않으면 position-changed다.
 */
function integrationPosition(batch, records) {
  const moves = new Map();
  for (const { batchId, state, previousOid, candidateOid } of records.values()) {
    if (batchId !== batch.batchId || state !== 'integrated' || previousOid === candidateOid) continue;
    if (moves.has(previousOid)) throw stopBatch('position-changed', { values: [previousOid] });
    moves.set(previousOid, candidateOid);
  }
  let tip = batch.baseOid;
  while (moves.has(tip)) {
    const next = moves.get(tip);
    moves.delete(tip);
    tip = next;
  }
  if (moves.size) throw stopBatch('position-changed', { values: [tip] });
  return tip;
}

/** 기록에 끝나지 않은 시도가 있는지다. 판정을 기록하지 않았거나(null), 통과를 기록하고 반영을 마치지 않았다. */
const isOpen = ({ state, attempt }) => state !== 'integrated' && attempt !== null && [null, 'passed'].includes(attempt.verdict);
/** 이 묶음에서 끝나지 않은 시도 가운데 판정이 verdict인 기록이다. 없으면 null이다. */
const unfinishedAttempt = (ctx, batchId, verdict) => [...ctx.records.values()]
  .find(record => record.batchId === batchId && isOpen(record) && record.attempt.verdict === verdict) ?? null;

/** 배정의 승인을 확인할 때 쓰는 값이다. 승인한 지문은 배정 자신의 것이다. */
const batchRequest = (ctx, batchId) =>
  ({ batchId, fingerprint: ctx.registry.value.batches.find(batch => batch.batchId === batchId).approval?.fingerprint });
/** 승인한 그대로인 배정의 통합 공간이다. 배정이 바뀌었거나 읽을 수 없으면 blocked다. */
function integrationSpace(ctx, batchId) {
  const { batch } = provisionBatch(ctx.registry.value, batchRequest(ctx, batchId), ctx.scope.rootId);
  const spaces = batch.spaces.filter(space => space.role === 'integration');
  if (spaces.length !== 1) throw blocked('assignment-unreadable');
  return spaces[0];
}

/** 묶음의 배정·기준 커밋·통합 위치를 확인하고 심사 문맥을 만든다(통합 순서 start 4의 1). 걸리면 그 묶음만 멈춘다. */
function openBatch(ctx, batchId, named, confirmed) {
  const { scope } = ctx;
  let space, inputs;
  try {
    space = integrationSpace(ctx, batchId);
    inputs = provisionInputs({ project: scope.rootProject, memory: ctx.memory, control: ctx.control, rootId: scope.rootId,
      request: batchRequest(ctx, batchId) }, ctx.registry.value);
  } catch (caught) {
    const outcome = outcomeOf(caught);
    if (outcome.status !== 'blocked') throw caught;
    throw stopBatch(outcome.reason === 'approval-mismatch' ? 'assignment-unreadable' : outcome.reason);
  }
  const { batch, env } = inputs;
  const work = { batch, space, env, tip: integrationPosition(batch, ctx.records), judge: null };
  const actual = integrationHead(work);
  const passed = unfinishedAttempt(ctx, batchId, 'passed');
  work.moved = passed !== null && passed.attempt.candidateOid !== work.tip && actual === passed.attempt.candidateOid;
  // 아직 만들지 않은 공간의 브랜치 이름을 다른 사용자가 쓰는 경우는 공간을 만들 때 본다.
  if ((work.space.state === 'prepared' || work.tip !== batch.baseOid) && actual !== work.tip && !work.moved) {
    throw stopBatch('position-changed', { values: [work.tip, actual ?? 'none'] });
  }
  work.judge = { project: env.project, memory: ctx.memory, control: ctx.control, rootId: scope.rootId, batch, receipts: ctx.receipts,
    records: ctx.records, tip: work.tip, base: commitOf(env.project, batch.baseRef), rootWork: ctx.rootWork, named, confirmed,
    mergeLimit: ctx.mergeLimit, timeouts: [], cache: newCache(), judged: new Map(), fixed: new Map() };
  ctx.judges.push(work.judge);
  return work;
}

/** 통합 브랜치의 지금 커밋이다. 없으면 null이다. */
const integrationHead = ({ env, space }) => commitOf(env.project, `refs/heads/${space.branch}`);

/**
 * 이미 만든 통합 공간이 그대로인지 본다. 통합 위치의 통합 브랜치에 있으면 그 브랜치 이름, 이 묶음의 통합·반영 기록에 있는 후보에 분리돼
 * 있으면 그 커밋 ID다. 하나라도 다르면 null이다. 아무것도 바꾸지 않는다.
 */
function spacePlace(ctx, { env, batch, space, tip }) {
  const entry = worktreeEntries(env.project).find(item => item.path === space.path);
  const stat = lstat(space.path);
  if (!entry || !stat || stat.isSymbolicLink() || !stat.isDirectory() || !isCanonical(space.path) || !seededAs(env, batch, space)) return null;
  const location = gitLocation(space.path);
  if (!location || location.top !== space.path || location.commonDir !== env.commonDir || location.gitDir === location.commonDir ||
      unfinishedMarks.some(name => presentOrUnknown(path.join(location.gitDir, name))) || !interruptedClean(space.path, wholeStatusArgs)) return null;
  if (entry.branch !== null) return entry.branch === space.branch && entry.head === tip ? space.branch : null;
  const candidates = [...[...ctx.records.values()].map(({ batchId, attempt }) => ({ batchId, candidateOid: attempt?.candidateOid })), ...ctx.promotions.values()];
  return candidates.some(({ batchId, candidateOid }) => batchId === batch.batchId && candidateOid === entry.head) ? entry.head : null;
}

/** 통합 공간의 HEAD를 옮긴다. to가 커밋이면 분리하고, 통합 브랜치 이름이면 그 브랜치로 돌린다. 옮겼으면 true다. */
function moveSpace({ space }, to) {
  const branch = to === space.branch;
  return gitWrite(space.path, ['switch', '--quiet', branch ? '--no-guess' : '--detach', to]) &&
    commitOf(space.path, 'HEAD') === commitOf(space.path, branch ? `refs/heads/${to}` : to);
}

/** 다른 작업 트리가 통합 브랜치를 쓰면 멈춘다. 브랜치를 옮기면 그 작업 트리의 파일과 어긋나기 때문이다. */
function checkBranchFree({ env, space }) {
  const users = worktreeEntries(env.project).filter(entry => entry.branch === space.branch && !samePath(entry.raw, space.path));
  if (users.length) throw stopBatch('branch-in-use', { paths: users.map(entry => entry.raw) });
}

/** registry의 통합 공간 state를 바꾼다. 다른 값은 그대로다. */
function writeSpaceState(ctx, work, state) {
  const at = work.batch.spaces.indexOf(work.space);
  const value = withStates(ctx.registry.value, work.batch.batchId, new Map([[at, state]]));
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  writeIntegration(ctx, [{ path: provisionTarget, before: digest(ctx.registry.bytes), bytes }]);
  ctx.registry = readRegistry(ctx.control);
  work.batch = ctx.registry.value.batches.find(batch => batch.batchId === work.batch.batchId);
  work.space = work.batch.spaces[at];
}

/**
 * 통합 공간이 달라졌다는 사유의 경로다: 공간 경로와, 그 안의 커밋하지 않은 파일들의 절대 경로. 그 폴더가 이 저장소의 작업 트리가 아니거나 읽지
 * 못하면 공간 경로만이다.
 */
function spaceChanges({ env, space }) {
  let files = null;
  try {
    const location = gitLocation(space.path);
    if (location?.top === space.path && location.commonDir === env.commonDir) files = uncommittedPaths(space.path);
  } catch { /* 공간 경로만 알린다 */ }
  return [space.path, ...(files ?? []).map(file => path.join(space.path, file))];
}
/** 통합 공간을 쓰지 못해 묶음을 멈추는 사유다. */
const stopSpace = (work, code) => stopBatch(code, { paths: code === 'space-changed' ? spaceChanges(work) : [work.space.path] });

/** 통합 공간을 만들거나 재사용할 수 있게 한다(worktrees.md의 통합 공간). 마치면 통합 위치의 통합 브랜치에 있다. */
function openSpace(ctx, work) {
  checkBranchFree(work);
  const { env, tip } = work;
  const { state } = work.space;
  if (state === 'prepared' && presentOrUnknown(work.space.path)) {
    const place = spacePlace(ctx, work);
    if (place === null) throw stopSpace(work, 'space-changed');
    if (place !== work.space.branch && !moveSpace(work, work.space.branch)) throw stopSpace(work, 'candidate-failed');
    return;
  }
  // 처음 만들거나, 중단된 생성을 잇거나, 없어진 폴더를 다시 만든다. 판정과 생성은 worker 공간과 같고 기준은 통합 위치다.
  const placed = { ...env, baseOid: tip };
  const item = judgeWorker(placed, work.batch, state === 'prepared' || state === 'removed' ? { ...work.space, state: 'preparing' } : work.space);
  if (item.reason) throw new BatchHold([...stopSpace(work, item.reason).reasons, ...item.changes ?? []]);
  // 다시 만들 때도 먼저 적는다. 만들다 끊기면 다음 start가 이어 만든다.
  if (state !== 'preparing') writeSpaceState(ctx, work, 'preparing');
  let reason;
  try { reason = prepareWorker(ctx, placed, work.batch, { ...item, space: work.space }); }
  catch { reason = 'create-failed'; }
  if (reason) throw stopSpace(work, reason);
  writeSpaceState(ctx, work, 'prepared');
}

// `.memory`나 그것을 가리킬 수 있는 이름이다(대소문자, 끝의 점·공백, Windows의 짧은 이름). 다른 환경에서도 같은 후보를 막도록 환경을 가리지 않는다.
const memoryName = /^(?:\.memory[. ]*|\.?memory~\d+)$/i;
/** 커밋의 맨 위에 그런 이름이 있는지 본다. */
function tracksMemory(project, oid) {
  const result = spawnGit(project, ['ls-tree', '-z', '--name-only', '--full-tree', oid], undefined, gitTimeout);
  if (result.error || result.status !== 0) throw fail('git-error');
  return result.stdout.toString('utf8').split('\0').some(name => memoryName.test(name));
}

/**
 * 심사를 통과한 결과의 후보 커밋이다. {oid} 또는 이 결과만 멈추는 사유 {reason}이다. 이미 통합 위치에 있으면 통합 위치, 통합 위치의 자손이면
 * 대상 커밋 그대로, 아니면 두 커밋을 자동 병합한 병합 커밋이다. 충돌은 해결하지 않는다.
 */
function makeCandidate(work, row) {
  try { return buildCandidate(work, row); }
  catch (caught) {
    if (!resultFailure(caught)) throw caught;
    const detail = { paths: caught.paths, values: [row.target] };
    if (caught.reason === 'merge-timeout') noteTimeout(work.judge, row, 'held', detail);
    return { reason: reasonOf(caught.reason, detail) };
  }
}

function buildCandidate({ env, space, tip, judge }, { target, key, resultId }) {
  let oid;
  if (containsCommit(env.project, target, tip)) oid = tip;
  else if (containsCommit(env.project, tip, target)) oid = target;
  else {
    const merged = mergeTree(space.path, tip, target, judge.mergeLimit);
    if (!merged.clean) return { reason: reasonOf('conflict', { paths: merged.conflicts }) };
    const message = [`Integrate ${key.taskId}`, '', `Integrated-Task: ${key.planId} / ${key.phaseId} / ${key.taskId}`,
      `Integrated-Result: ${resultId}`, `Integrated-Commit: ${target}`, ''].join('\n');
    const made = runGit(space.path, ['commit-tree', merged.tree, '-p', tip, '-p', target, '-F', '-'], message, null);
    oid = made.stdout.trimEnd();
    if (made.status !== 0 || !oidText.test(oid)) throw stopBatch('candidate-failed', { paths: [space.path] });
  }
  return tracksMemory(env.project, oid) ? { reason: reasonOf('tracked-memory') } : { oid };
}

/** 이 결과에 영향받는 Task 키다. 같은 공간에서 order가 뒤이고 아직 통합되지 않은 Task다. */
function affectedBy(ctx, batch, key) {
  const tasks = orderedTasks(batch.spaces.find(space => space.tasks.some(task => sameTask(task.key, key))));
  return tasks.slice(tasks.findIndex(task => sameTask(task.key, key)) + 1).map(task => taskKeyOf(task.key))
    .filter(other => !latestIntegrated(ctx, batch.batchId, other));
}

/** 이 묶음에서 Task의 가장 늦은 결과가 이미 통합됐으면 그 결과 ID, 아니면 null이다. */
function latestIntegrated(ctx, batchId, key) {
  const receipts = ctx.receipts.filter(receipt => receipt.batchId === batchId && sameTask(receipt.task, key));
  const resultId = receipts.length ? latestReceipt(receipts).resultId : null;
  return ctx.records.get(resultId)?.state === 'integrated' ? resultId : null;
}

const confirmedOf = value => value && (value.paths.length || value.commits.length)
  ? { paths: sortedTexts(value.paths), commits: [...new Set(value.commits)].sort() } : null;

/**
 * 심사 결과를 통합 기록으로 둔다. 통합할 것이 없거나 이미 통합한 결과와, 다시 심사하지 않은 보류(kept)는 그대로 둔다. 다만 이번에 받은 확인으로
 * 통합할 것이 없게 됐으면 그 확인을 남긴다. 남기지 않으면 다음 심사가 다시 보류한다.
 */
function recordRow(ctx, work, row) {
  const settled = row.state === 'not-required' && sameTask(work.judge.named, row.key) && confirmedOf(work.judge.confirmed) !== null;
  if (row.kept || !settled && !['queued', 'held', 'ready'].includes(row.state)) return;
  const old = ctx.records.get(row.resultId);
  setRecord(ctx, { version: 1, resultId: row.resultId, batchId: work.batch.batchId, task: taskKeyOf(row.key), previousOid: work.tip,
    targetOid: row.target, candidateOid: null, state: row.state === 'held' ? 'held' : 'queued', reasons: row.reasons.map(cappedReason),
    affectedKeys: settled ? [] : affectedBy(ctx, work.batch, row.key), evidence: old?.evidence ?? null, attempt: old?.attempt ?? null,
    confirmed: confirmedOf(row.confirmed), updatedAt: '' });
}

/** 출력의 결과 행이다. 통과했지만 차례를 기다리는 결과는 queued다. 통합 기록으로 만드는 행은 kept를 true로 부른다. */
const resultRow = (batchId, { key, workspaceId, resultId, state, reasons, kept }) => ({ key: taskKeyOf(key), batchId, workspaceId, resultId,
  state: state === 'ready' ? 'queued' : state, reasons: shownReasons({ kept, reasons }) });

/**
 * 병합이 시간 제한에 걸려 보류한 결과를 먼저 기록한다. 아래에서 멈춰도 다음 요청이 오래 걸린 대조를 되풀이하지 않는다. 요청이 고른 Task가 아니어도
 * (다른 Task가 보류됐는지 보다가 심사했다) 기록한다. 이 요청이 뒤에서 다시 심사할 때도 적어 둔 것을 쓰고 다시 대조하지 않는다(mergeHolds).
 * 그 뒤 보류된 다른 Task를 기다리게 된 결과는 시간 제한으로 보류된 것이 아니다. 기다린다고 기록하고, 그 병합에서 남은 파일만 알린다.
 * 반영을 마치는 중인 시도의 기록은 그 시도를 닫을 때 쓴다. 여기서 targetOid를 바꾼 채 끊기면 다음 요청이 통합할 커밋이 달라진 것을 모른다.
 */
function recordTimeouts(ctx, work) {
  const { judge } = work, held = judge.timeouts.filter(({ state }) => state === 'held');
  for (const note of held) {
    const row = judgeIntegration(judge, note.key), old = ctx.records.get(row.resultId);
    if (!row.reasons.some(({ code }) => code === 'merge-timeout')) note.state = 'queued';
    if (!old || !isOpen(old)) recordRow(ctx, work, row);
  }
  judge.timeouts = judge.timeouts.filter(({ state, reason }) => state === 'held' || reason.paths.length);
  if (held.length) writeRecords(ctx);
}

/**
 * 시간 제한에 걸린 병합을 그 결과의 행에 알린다. 요청이 고른 Task가 아니거나 심사한 결과를 알리기 전에 멈췄으면 행이 없다. 그때는 통합 기록의 상태와
 * 사유로 행을 두고, 기록이 없으면 병합이 걸렸을 때의 상태를 쓴다. 이미 행에 있는 사유는 더하지 않는다.
 */
function showTimeouts({ judges, records }, results) {
  for (const { env, key, resultId, state, reason } of judges.flatMap(env => env.timeouts.map(item => ({ env, ...item })))) {
    let row = results.find(item => item.resultId === resultId);
    if (!row) {
      results.push(row = resultRow(env.batch.batchId, { state, reasons: [], ...records.get(resultId), key, resultId, kept: true,
        workspaceId: batchTask(env, key).space.workspaceId }));
    }
    const found = cappedReason(reason);
    if (!row.reasons.some(seen => JSON.stringify(seen) === JSON.stringify(found))) row.reasons.push(found);
  }
}

/** 심사할 Task다. 지정한 Task가 있으면 그 Task와, 그보다 먼저 통합해야 하는 같은 공간의 Task(선행·조상 커밋)만 배정 순서로 고른다. */
function judgeScope(work, items, named) {
  const judged = key => judgeIntegration(work.judge, key);
  if (!named) return items.map(item => judged(item.key));
  const { workspaceId } = items.find(item => sameTask(item.key, named));
  const own = items.filter(item => item.workspaceId === workspaceId);
  const chosen = [named];
  for (const key of chosen) {
    const waited = judged(key).reasons.filter(({ code }) => code === 'after-pending' || code === 'after-held').flatMap(reason => reason.keys);
    chosen.push(...waited.filter(other => own.some(item => sameTask(item.key, other)) && !chosen.some(seen => sameTask(seen, other))));
  }
  return own.filter(item => chosen.some(key => sameTask(key, item.key))).map(item => judged(item.key));
}

/** 배정 밖 루트 Task의 범위를 모르면 요청 전체를 멈춘다. */
function checkRootScope(work) {
  const issue = rootScopeIssue(work.judge);
  if (issue) throw stopRequest('blocked', issue);
}

const candidateOf = ({ batch, space }, record) => ({ key: record.task, batchId: batch.batchId, resultId: record.resultId, attempt: record.attempt.id,
  path: space.path, branch: space.branch, previousOid: record.previousOid, targetOid: record.targetOid, candidateOid: record.attempt.candidateOid });

/** 묶음 하나의 start다(통합 순서 start 3·4). 후보가 있으면 그 후보, 없으면 null이다. 심사한 결과는 rows에 더한다. */
function startBatch(ctx, request, batchId, rows) {
  const all = ctx.scope.items.filter(item => item.batchId === batchId);
  const { attempt, replaces, task: named } = request;
  const work = openBatch(ctx, batchId, named, request.confirmed);
  const open = unfinishedAttempt(ctx, batchId, null);
  // 사용자는 그때 본 결과를 확인한 것이다. 더 늦은 결과를 받았으면 쓰지 않고 알린다.
  if (request.confirmed && open?.attempt.id !== attempt && latestOf(work.judge, named)?.resultId !== request.confirmed.resultId) {
    throw stopRequest('blocked', reasonOf('confirmed-changed', { keys: [named] }));
  }
  const passed = unfinishedAttempt(ctx, batchId, 'passed');
  if (passed) settleAttempt(ctx, work, passed);
  if (open?.attempt.id === attempt) {
    rows.push(resultRow(batchId, { ...open, key: open.task, workspaceId: all.find(item => sameTask(item.key, open.task)).workspaceId, kept: true }));
    return resumeCandidate(ctx, work, open);
  }
  if (open && open.attempt.id !== replaces) {
    throw stopBatch('attempt-active', { keys: [open.task], values: [open.attempt.id, open.attempt.startedAt] });
  }
  // 반영 후보를 검증하는 동안에도 통합 공간을 쓴다.
  const promoting = livePromotion(ctx, batchId);
  if (promoting?.state === 'open' && promoting.attempt !== replaces) {
    throw stopBatch('attempt-active', { values: [promoting.attempt, promoting.startedAt] });
  }
  if (open) setRecord(ctx, { ...open, attempt: { ...open.attempt, verdict: 'dropped' } });
  if (promoting?.state === 'open') setPromotion(ctx, replaced(promoting));
  let ready;
  work.judge.judged.clear();
  for (let opened = false; ;) {
    const judged = judgeSettled(work.judge, () => judgeScope(work, all, named));
    rows.splice(0, rows.length, ...judged.map(row => resultRow(batchId, row)));
    ready = judged.find(row => row.state === 'ready');
    recordTimeouts(ctx, work);
    if (ready && !opened) {
      checkRootScope(work);
      openSpace(ctx, work);
      ctx.step('space-ready');
      opened = true;
    }
    const made = ready ? makeCandidate(work, ready) : null;
    if (made?.reason) {
      // Git이 병합을 마치지 못했으면 통합 공간에 파일이 남았을 수 있다. 다음 후보를 만들기 전에 공간을 다시 확인한다.
      if (unfinishedCodes.includes(made.reason.code)) opened = false;
      // 시간 제한은 적어 두었으므로(makeCandidate) 다시 심사하면 그 결과가 보류되고, 그 결과의 후속은 기다린다.
      const timedOut = made.reason.code === 'merge-timeout';
      if (!timedOut) {
        work.judge.fixed.set(taskText(ready.key), { ...ready, state: queuedReasons.has(made.reason.code) ? 'queued' : 'held', reasons: [made.reason] });
      }
      forgetJudged(work.judge, timedOut);
      continue;
    }
    for (const row of judged) recordRow(ctx, work, row);
    if (ready) {
      setRecord(ctx, { ...ctx.records.get(ready.resultId),
        attempt: { id: attempt, candidateOid: made.oid, startedAt: stampOf(new Date()), verdict: null } });
    }
    writeRecords(ctx);
    break;
  }
  if (!ready) return null;
  ctx.step('recorded');
  if (!moveSpace(work, ctx.records.get(ready.resultId).attempt.candidateOid)) throw stopSpace(work, 'candidate-failed');
  return candidateOf(work, ctx.records.get(ready.resultId));
}

/** 이미 연 시도의 후보를 다시 돌려준다. */
function resumeCandidate(ctx, work, record) {
  returnToCandidate(ctx, work, record.attempt.candidateOid);
  return candidateOf(work, record);
}

/** 통합 공간을 후보로 옮기지 못한 채 멈췄으면 옮긴다. 이미 후보에 있으면 검증 중이므로 공간의 파일은 보지 않는다. */
function returnToCandidate(ctx, work, candidateOid) {
  const entry = worktreeEntries(work.env.project).find(item => item.path === work.space.path);
  if (!entry || entry.branch !== null || entry.head !== candidateOid) {
    if (spacePlace(ctx, work) === null) throw stopSpace(work, 'space-changed');
    if (!moveSpace(work, candidateOid)) throw stopSpace(work, 'candidate-failed');
  }
}

/** 후보에 분리돼 있는 통합 공간을 통합 브랜치로 돌린다. 변경이 있거나 돌리지 못하거나 묶음이 멈춰 있으면(work가 null) 그대로 둔다. */
function leaveCandidate(ctx, work, candidateOid) {
  try {
    if (work && spacePlace(ctx, work) === candidateOid) moveSpace(work, work.space.branch);
  } catch { /* 결과는 이미 기록했다 */ }
}

/** 시도를 닫고 기록한 뒤 통합 공간을 통합 브랜치로 돌린다. 돌리지 못했으면 다음 start가 다시 본다. */
function closeAttempt(ctx, work, record, files) {
  setRecord(ctx, record);
  writeRecords(ctx, files);
  ctx.step('closed');
  leaveCandidate(ctx, work, record.attempt.candidateOid);
  return ctx.records.get(record.resultId);
}

/**
 * 통과를 기록한 시도의 반영을 마친다(통합 순서 finish 4). 통합 브랜치가 이미 후보에 있으면 기록만 마친다. 다시 심사했거나 통합 공간이
 * 후보와 달라 반영하지 않으면 사유를 기록하고 시도를 닫는다. 닫은 기록을 돌려준다.
 */
function settleAttempt(ctx, work, record) {
  const { candidateOid } = record.attempt;
  if (!work.moved) {
    checkRootScope(work);
    const row = judgeSettled(work.judge, () => judgeIntegration(work.judge, record.task));
    recordTimeouts(ctx, work);
    // 이 결과의 커밋을 읽지 못해 다시 심사하지 못했을 뿐이면, 검증을 마친 시도를 버리지 않고 열어 둔다.
    if (row.resultId === record.resultId && row.reasons.length && row.reasons.every(reason => reason.code === 'git-error')) {
      throw stopBatch('git-error', { keys: [record.task], values: row.reasons.flatMap(reason => reason.values) });
    }
    const same = row.resultId === record.resultId;
    // 커밋 없는 완료는 결과가 같아도 통합할 커밋이 달라질 수 있다.
    let issue = same && ['queued', 'held'].includes(row.state) ? row
      : same && row.state === 'ready' && row.target === record.targetOid ? null : { state: 'held', reasons: [reasonOf('record-changed')] };
    if (!issue && (record.previousOid !== work.tip || spacePlace(ctx, work) !== candidateOid)) {
      issue = { state: 'held', reasons: [reasonOf('candidate-changed', { paths: spaceChanges(work) })] };
    }
    if (issue) {
      return closeAttempt(ctx, work, { ...record, state: issue.state === 'held' ? 'held' : 'queued', reasons: issue.reasons.map(cappedReason),
        attempt: { ...record.attempt, verdict: 'dropped' } });
    }
    checkBranchFree(work);
    if (candidateOid !== work.tip) moveIntegration(work, record);
    ctx.step('branch-moved');
  }
  work.tip = candidateOid;
  work.judge.tip = candidateOid;
  work.moved = false;
  return closeAttempt(ctx, work, { ...record, candidateOid, state: 'integrated', reasons: [], affectedKeys: [] });
}

/** 통합 브랜치를 이전 위치에서 후보로 옮긴다. 옮기는 순간의 값이 이전 위치가 아니면 Git이 거부한다. */
function moveIntegration(work, record) {
  const { env, space, tip } = work;
  const { candidateOid } = record.attempt;
  const moved = gitWrite(env.project, ['update-ref', '--no-deref', '-m', `integrate: ${record.resultId}`, `refs/heads/${space.branch}`, candidateOid, tip]);
  const actual = integrationHead(work);
  if (moved && actual === candidateOid) return;
  throw actual === tip ? stopBatch('candidate-failed') : stopBatch('position-changed', { values: [tip, actual ?? 'none'] });
}

/** start다. 묶음마다 순서대로 보고 첫 후보에서 끝낸다. */
function startIntegration(ctx, request, output) {
  const { items } = ctx.scope;
  if (request.task && !items.some(item => sameTask(item.key, request.task))) throw blocked('not-assigned');
  const used = [...ctx.records.values()].find(record => record.attempt?.id === request.attempt);
  if (presentOrUnknown(path.join(ctx.control, 'integrations', 'evidence', `${request.attempt}.md`)) ||
      used && (used.attempt.verdict !== null || !items.some(item => sameTask(item.key, used.task)))) throw blocked('attempt-used');
  // 열려 있는 시도를 다시 보냈으면 그 묶음만 본다.
  const asked = items.filter(item => used ? item.batchId === used.batchId : !request.task || sameTask(item.key, request.task));
  for (const batchId of new Set(asked.map(item => item.batchId))) {
    const own = asked.filter(item => item.batchId === batchId);
    const rows = [];
    if (own.every(item => latestIntegrated(ctx, batchId, item.key))) {
      // 대상이 모두 통합된 묶음은 배정·공간을 다시 확인하지 않는다.
      output.results.push(...own.map(item => resultRow(batchId, { ...item, resultId: latestIntegrated(ctx, batchId, item.key), state: 'integrated', reasons: [] })));
    } else {
      try {
        output.candidate = startBatch(ctx, request, batchId, rows);
      } catch (caught) {
        if (!(caught instanceof BatchHold)) throw caught;
        // 쓰지 않은 변경은 버린다. 다음 묶음은 디스크의 기록에서 다시 시작한다.
        if (ctx.dirty.size || ctx.dirtyPromotions.size) readRecords(ctx);
        output.batches.push({ batchId, reasons: caught.reasons.map(cappedReason) });
      } finally {
        // 요청 전체를 멈춰도(root-scope 등) 이 묶음에서 심사한 결과를 알린다.
        output.results.push(...rows);
      }
    }
    if (output.candidate) return 'candidate';
    // 시도를 기록한 뒤 멈췄으면 다른 묶음에서 같은 시도를 또 열지 않는다. 같은 요청 파일로 다시 실행하면 그 시도를 이어 간다.
    if ([...ctx.records.values()].some(record => record.attempt?.id === request.attempt)) break;
  }
  return output.batches.length || output.results.some(row => row.state === 'queued' || row.state === 'held') ? 'waiting' : 'none';
}

/** finish다. 시도의 판정을 기록하고, 통과한 후보만 통합 브랜치에 반영한다. */
function finishIntegration(ctx, request, output) {
  let record = [...ctx.records.values()].find(item => item.attempt?.id === request.attempt);
  const item = record && ctx.scope.items.find(other => other.batchId === record.batchId && sameTask(other.key, record.task));
  if (!item) throw blocked('attempt-unknown');
  if (isOpen(record)) {
    const holdBatch = caught => {
      if (!(caught instanceof BatchHold)) throw caught;
      output.batches.push({ batchId: record.batchId, reasons: caught.reasons.map(cappedReason) });
    };
    let work = null;
    try { work = openBatch(ctx, record.batchId, record.task, null); }
    catch (caught) { holdBatch(caught); }
    // 묶음이 멈춰 있어도 실패와 판정 불가는 기록한다. 기록하지 않으면 앞서 기록한 통과를 다음 start가 반영한다.
    if (work || request.verdict !== 'passed' && notMoved(ctx, record)) {
      try { record = applyVerdict(ctx, work, record, request); }
      catch (caught) { holdBatch(caught); }
    }
  }
  output.results.push(resultRow(record.batchId, { ...record, key: record.task, workspaceId: item.workspaceId, kept: true }));
  return isOpen(record) ? 'waiting' : record.state === 'integrated' ? 'integrated' : 'held';
}

/**
 * 묶음이 멈춰 openBatch로 알 수 없을 때, 시도의 후보로 통합 브랜치를 옮기지 않았음을 확인했는지다. 통과를 기록한 적이 없거나 후보가 이전 위치 그대로면
 * 옮긴 것이 없다. 배정이 승인한 것과 달라 통합 브랜치를 알 수 없거나 Git이 브랜치나 후보를 읽지 못하면 확인하지 못한 것이다. 브랜치가 없으면 옮긴 것이
 * 없지만, 없음을 확인했을 때만이다(branchMissing).
 */
function notMoved(ctx, { batchId, previousOid, attempt: { verdict, candidateOid } }) {
  if (verdict === null || candidateOid === previousOid) return true;
  const project = ctx.scope.rootProject;
  try {
    const { branch } = integrationSpace(ctx, batchId);
    const head = commitOf(project, `refs/heads/${branch}`);
    if (head !== null) {
      // 2.43 같은 오래된 Git은 이력을 읽지 못해도 진단만 남기고 들어 있지 않다고(exit 1) 답한다.
      const read = git(project, ['merge-base', '--is-ancestor', candidateOid, head]);
      return read.status === 1 && !read.hasDiagnostics;
    }
    return branchMissing(project, branch);
  } catch (caught) {
    const { status, reason } = outcomeOf(caught);
    if (status !== 'blocked' && reason !== 'git-error') throw caught;
    return false;
  }
}

/** 열린 시도에 이번 판정을 적용하고 그 기록을 돌려준다. work가 null이면 묶음이 멈춰 있는 것이고, 실패와 판정 불가만 온다. */
function applyVerdict(ctx, work, record, request) {
  const { attempt } = record, { verification } = request;
  const passed = request.verdict === 'passed';
  // 통과를 기록했어도 통합 브랜치를 옮기기 전이면 실패나 판정 불가로 바꾼다.
  if (attempt.verdict === 'passed' && (passed || work?.moved)) return settleAttempt(ctx, work, record);
  if (!verification.text.includes(attempt.candidateOid)) throw stopRequest('invalid', reasonOf('evidence', { values: ['candidate'] }));
  if (passed) checkRootScope(work);
  const file = `worktrees/integrations/evidence/${attempt.id}.md`;
  const evidence = { path: file, sha256: digest(verification.bytes) };
  const judged = { ...record, evidence, attempt: { ...attempt, verdict: request.verdict } };
  let files = [];
  try { files = [{ path: file, before: evidenceDigest(ctx, record, evidence), bytes: verification.bytes }]; }
  catch (caught) {
    // 밖에서 바뀐 근거 파일은 덮지 않는다. 실패와 판정 불가는 그 파일을 두고 판정만 기록한다.
    if (passed || !(caught instanceof Outcome) || caught.reason !== 'external-change') throw caught;
    judged.evidence = null;
  }
  if (passed) {
    setRecord(ctx, judged);
    writeRecords(ctx, files);
    ctx.step('verdict-recorded');
    return settleAttempt(ctx, work, ctx.records.get(record.resultId));
  }
  const reasons = [reasonOf(`validation-${request.verdict}`), ...judged.evidence ? [] : [reasonOf('external-change', { paths: [file] })]];
  const batch = ctx.registry.value.batches.find(item => item.batchId === record.batchId);
  return closeAttempt(ctx, work, { ...judged, state: 'held', reasons, affectedKeys: affectedBy(ctx, batch, record.task) }, files);
}

/**
 * 근거를 둘 파일의 지금 지문이다. 없으면 null이다. 근거는 시도마다 하나다. 이 시도에 기록한 근거를 바뀐 판정의 근거로 바꿀 때만 다른 내용을 덮으며,
 * 그 밖의 내용이면 external-change다.
 */
function evidenceDigest(ctx, record, { path: file, sha256 }) {
  const changed = () => blocked('external-change');
  const before = contentDigest(targetPath(ctx.memory, file, changed), changed);
  const stored = record.evidence?.path === file ? record.evidence.sha256 : null;
  if (before !== null && before !== sha256 && before !== stored) throw changed();
  return before;
}

/** 통합·반영 실행 하나의 문맥이다. hooks는 테스트가 단계 경계를 관측하거나 중단하고, 자동 병합의 시간 제한을 줄이려고 넘기는 값이다. */
const newRun = hooks => ({ step: (name, detail) => hooks.onStep?.(name, detail), phase: 'checking', own: null, targets: null, judges: [],
  journalKind: 'integrate', reasons: [], mergeLimit: hooks.mergeLimit ?? mergeLimit });

/**
 * 통합과 반영의 실행 틀이다. 요청을 읽고, 루트의 쓰기 잠금을 잡고, 중단된 기록 쓰기를 마친 뒤 act를 부른다. 둘은 operationId와 journal이 같아
 * 동시에 돌지 않으며, 한쪽이 끊긴 기록 쓰기를 다른 쪽이 마친다. act는 output과 ctx.reasons를 채우고 status를 돌려준다. single은 요청 전체가
 * 멈췄을 때 비우는 출력 키다.
 */
function runIntegration(ctx, args, { name, read, act, output, single, passes, rootOnly = false }) {
  let operation = null;
  try {
    if (analysisUsage(args, name)) throw broken('usage');
    const project = projectPath(args[1]);
    const request = read(args[2]);
    const { rootId, rootProject, rootMemory, rootControl } = collectScope(project, null);
    if (rootOnly && rootProject !== project) throw blocked('not-root');
    operation = hashOf(['integrate', rootId]).slice(0, 32);
    Object.assign(ctx, { memory: rootMemory, control: rootControl, rootWork: request.rootWork ?? [],
      request: { operationId: operation, workspaceId: rootId, generation: readRegistry(rootControl).value.generation } });
    ctx.own = acquire(ctx.memory, ctx.control, ctx.request, randomHex());
    ctx.step('locked', { takeover: ctx.own.takeover });
    recoverIntegration(ctx);
    // 잠금 뒤 판별과 배정을 다시 읽는다.
    ctx.scope = collectScope(project, null);
    if (ctx.scope.rootId !== rootId) throw blocked('root-mismatch');
    ctx.registry = readRegistry(ctx.control);
    ctx.receipts = readReceipts(ctx.control);
    readRecords(ctx);
    const status = act(ctx, request, output);
    ctx.step('done');
    release(ctx.own);
    ctx.phase = 'released';
    return { exit: passes.has(status) ? 0 : 1, result: { status, reasons: ctx.reasons, operation, ...output } };
  } catch (caught) {
    // 수집과 함께 쓰는 판독은 Hold로 멈춘다. 정책상 보류(receipt-unreadable 등)가 아니면 다시 실행하면 되는 판독 오류(root-unreachable)다.
    let outcome = caught instanceof Hold ? (caught.status === 'blocked' ? blocked : broken)(caught.reasons[0]) : outcomeOf(caught);
    if (!abandon(ctx)) outcome = broken('write-failed');
    return { exit: outcome.status === 'error' ? 2 : 1, result: { status: outcome.status,
      reasons: [cappedReason(outcome.extra.detail ?? reasonOf(outcome.reason ?? outcome.status))], operation: outcome.extra.operation ?? operation, ...output, [single]: null } };
  }
}

/**
 * 수집한 결과의 커밋을 통합 공간에서 하나씩 통합한다(worktrees.md의 Integration). start는 검증할 후보를 두고, finish는 검증 판정을 반영한다.
 * @param {string[]} args ['integrate', 프로젝트 절대 경로, 요청 파일 절대 경로]
 * @param {{onStep?:(name:string, detail?:object)=>void, mergeLimit?:number}} [hooks] newRun의 값
 */
export function integrate(args, hooks = {}) {
  const ctx = newRun(hooks);
  const output = { candidate: null, results: [], batches: [] };
  try {
    return runIntegration(ctx, args, { name: 'integrate', read: readIntegrateRequest, output, single: 'candidate', passes: integrateExit,
      act: (...rest) => (rest[1].action === 'start' ? startIntegration : finishIntegration)(...rest) });
  } finally {
    // 요청이 멈췄어도 알린다. 돌려주는 결과와 같은 배열이다.
    showTimeouts(ctx, output.results);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 기준 브랜치 반영(worktrees.md의 Promotion). 루트에서만 쓴다. start는 통합 브랜치와 기준 브랜치를 합친 후보를 통합 공간에 두고, finish는 그 후보의
// 전체 검증 결과를 기록하고, apply는 사용자가 그 후보와 결과를 승인했을 때만 기준 브랜치를 후보로 옮긴다. 원격에는 보내지 않는다.
// 사용법: node worktrees.mjs promote <프로젝트 절대 경로> <요청 파일 절대 경로>
// 출력: JSON 하나 {"status","reasons","operation","promotion","tasks"}. 기록 원문은 옮기지 않는다.
//   exit 0: candidate·verified·ready·promoted·none, exit 1: held·undecided·busy·blocked·invalid, exit 2: error
// 도우미는 사용자가 실제로 승인했는지 알 수 없고, 승인 기록의 지문과 시각이 지금 다시 만든 표와 맞는지만 본다.

const promoteKeys = {
  start: ['version', 'action', 'attempt', 'batchId', 'replaces'],
  finish: ['version', 'action', 'attempt', 'checks', 'evidence'],
  apply: ['version', 'action', 'attempt', 'approval', 'rootWork'],
};
const promotionKeys = ['version', 'attempt', 'batchId', 'baseRef', 'baseOid', 'integrationOid', 'candidateOid', 'results', 'state', 'reasons',
  'checks', 'evidence', 'verifiedAt', 'approval', 'applied', 'startedAt', 'updatedAt'];
// 끝나지 않은 시도의 상태다. 묶음마다 하나뿐이다. 끝난 시도는 applied(반영함)나 closed(반영하지 않고 닫음)다.
const liveStates = ['open', 'verified', 'applying'];
const checkResults = ['passed', 'failed', 'undecided', 'excluded'];
const promotionName = /^([0-9a-f]{32})\.json$/;
const promotionEvidence = attempt => `worktrees/promotions/evidence/${attempt}.md`;
// 같은 요청을 다시 보내면 풀릴 수 있는 사유다.
const retryReasons = new Set(['unreachable', 'session-active', 'git-error', 'internal']);
const promoteExit = new Set(['candidate', 'verified', 'ready', 'promoted', 'none']);
const headsRef = 'refs/heads/';

const checkShape = value => plainObject(value) && exactKeys(value, ['task', 'criteria', 'result', 'reason']) &&
  (value.task === null || isTaskKey(value.task)) && evidenceText(value.criteria) && checkResults.includes(value.result) &&
  (value.result === 'passed' ? value.reason === null : evidenceText(value.reason));
/** 검증 항목들이다. 같은 Task의 같은 기준은 한 번만 적는다. */
const checksShape = value => Array.isArray(value) && value.length > 0 && value.every(checkShape) &&
  new Set(value.map(({ task, criteria }) => JSON.stringify([task && taskKeyOf(task), criteria]))).size === value.length;

/** 반영 요청 파일을 읽고 형식을 확인한다. finish면 검증 근거 글도 읽는다(verification). */
function readPromoteRequest(file) {
  const bytes = requestBytes(file);
  const bad = () => invalid('request');
  const request = Object.entries(promoteKeys).map(([action, keys]) => ({ action, value: parseStrict(bytes, keys) }))
    .find(({ action, value }) => value?.action === action)?.value;
  if (!request || !isId(request.attempt)) throw bad();
  const { action, replaces, approval, checks } = request;
  if (action === 'start') {
    if (!isId(request.batchId) || !(replaces === null || isId(replaces) && replaces !== request.attempt)) throw bad();
    return request;
  }
  if (action === 'apply') {
    if (!(approval === null || approvalShape(approval))) throw bad();
    checkRootWork(request.rootWork);
    checkSecret(approval ? [approval.evidence] : []);
    return request;
  }
  if (!checksShape(checks) || !evidenceFile(request.evidence)) throw bad();
  checkSecret(checks.flatMap(({ criteria, reason }) => [criteria, reason ?? '']));
  return { ...request, verification: readVerification(request.evidence) };
}

/** 기록에 남길 글에 비밀 형태 값이 있으면 받지 않는다. history 기록과 같은 검사다. */
function checkSecret(texts) {
  if (historySecret(texts)) throw stopRequest('invalid', reasonOf('evidence', { values: ['secret'] }));
}

const oidShape = value => typeof value === 'string' && oidText.test(value);
const resultShape = value => plainObject(value) && exactKeys(value, ['key', 'resultId', 'commits']) && isTaskKey(value.key) && isDigest(value.resultId) &&
  Array.isArray(value.commits) && value.commits.length > 0 && value.commits.every(oidShape);
/** 반영 기록 하나의 형식이다. 상태마다 있어야 하는 값도 본다. */
function promotionShape(value) {
  const { attempt, baseRef, state, checks, evidence, verifiedAt, approval, applied } = value;
  const target = isId(attempt) && isId(value.batchId) && typeof baseRef === 'string' && baseRef.startsWith(headsRef) &&
    branchName(baseRef.slice(headsRef.length)) && [value.baseOid, value.integrationOid, value.candidateOid].every(oidShape) &&
    Array.isArray(value.results) && value.results.length > 0 && value.results.every(resultShape);
  const verification = evidence === null ? checks === null && verifiedAt === null
    : plainObject(evidence) && exactKeys(evidence, ['path', 'sha256']) && evidence.path === promotionEvidence(attempt) && isDigest(evidence.sha256) &&
      checksShape(checks) && stampText(verifiedAt);
  const update = (approval === null || approvalShape(approval)) &&
    (applied === null || plainObject(applied) && exactKeys(applied, ['oid', 'at']) && oidShape(applied.oid) && stampText(applied.at));
  const needs = { open: [false, false, false], verified: [true, false, false], applying: [true, true, false], applied: [true, true, true] };
  const has = [evidence, approval, applied].map(item => item !== null);
  return target && verification && update && (state === 'closed' ? applied === null : needs[state]?.every((need, index) => need === has[index])) &&
    Array.isArray(value.reasons) && value.reasons.every(reasonShape) && [value.startedAt, value.updatedAt].every(stampText);
}

/**
 * 루트의 반영 기록들(시도 ID → 기록)과 각 파일의 지문이다. 읽을 수 없거나 형식이 다르거나, 기준 브랜치가 배정과 다르거나, 한 묶음에 끝나지 않은
 * 시도가 둘이면 promotion-unreadable이다.
 */
function readPromotions(control, { batches }) {
  const folder = path.join(control, 'promotions');
  const bad = () => blocked('promotion-unreadable');
  const promotions = new Map(), promotionDigests = new Map(), live = [];
  for (const name of recordNames(folder, bad)) {
    if (name === 'evidence') continue;
    const match = promotionName.exec(name);
    const bytes = match && readPlain(path.join(folder, name), recordLimit, bad);
    const value = bytes && parseStrict(bytes, promotionKeys);
    if (!value || !promotionShape(value) || value.attempt !== match[1]) throw bad();
    if (batches.some(({ batchId, baseRef }) => batchId === value.batchId && baseRef !== value.baseRef)) throw bad();
    if (liveStates.includes(value.state)) live.push(value.batchId);
    promotions.set(value.attempt, value);
    promotionDigests.set(value.attempt, digest(bytes));
  }
  if (new Set(live).size !== live.length) throw bad();
  return { promotions, promotionDigests };
}

/** 이 묶음에서 끝나지 않은 반영 시도다. 없으면 null이다. */
const livePromotion = (ctx, batchId) => [...ctx.promotions.values()].find(item => item.batchId === batchId && liveStates.includes(item.state)) ?? null;

/** 다른 시도가 대신하거나 더 반영할 것이 없어 닫은 시도다. */
const replaced = record => ({ ...record, state: 'closed', reasons: [reasonOf('replaced')] });
/** 바꿀 반영 기록이다. 다음 writeRecords가 쓴다. */
function setPromotion(ctx, record) {
  ctx.promotions.set(record.attempt, { ...record, updatedAt: stampOf(new Date()) });
  ctx.dirtyPromotions.add(record.attempt);
}
/** 반영 기록 하나를 바로 쓰고 쓴 기록을 돌려준다. */
function savePromotion(ctx, record, files) {
  setPromotion(ctx, record);
  writeRecords(ctx, files);
  return ctx.promotions.get(record.attempt);
}

/** 승인할 표의 지문이다. 사용자가 본 대상·포함한 결과·검증 결과나 함께 바뀔 작업 트리(basePath)가 하나라도 바뀌면 달라진다. */
const promotionFingerprint = (rootId, { attempt, batchId, baseRef, baseOid, integrationOid, candidateOid, results, checks, evidence }, basePath) =>
  hashOf({ version: 1, rootId, promotion: { attempt, batchId, baseRef, baseOid, integrationOid, candidateOid, results, checks, evidence }, basePath });

/** 출력의 반영 시도다. path는 검증 중인 시도의 통합 공간, basePath는 apply가 확인한 기준 브랜치의 작업 트리다. fingerprint는 ready에서만 있다. */
function showPromotion(ctx, record, basePath = null, fingerprint = null) {
  const { version, reasons, startedAt, updatedAt, ...shown } = record;
  const batch = ctx.registry.value.batches.find(({ batchId }) => batchId === record.batchId);
  const space = record.state === 'open' ? batch?.spaces.find(({ role }) => role === 'integration') : null;
  return { ...shown, path: space?.path ?? null, basePath, fingerprint, pushed: false };
}

/** tip에는 있고 known 가운데 어디에도 없는 커밋들이다. known에 --no-merges를 넣으면 병합 커밋은 뺀다. */
const commitsBeyond = (env, tip, ...known) => remember(factsOf(env), `beyond ${tip} ${known.join(' ')}`, () => {
  const result = git(env.project, ['rev-list', tip, '--not', ...known]);
  if (result.status !== 0) throw fail('git-error');
  return new Set(result.stdout.split('\n').filter(Boolean));
});

/** 이 묶음의 Task 키들이다. 공간 순, 공간 안 order 순이다. */
const batchKeys = ({ spaces }) => spaces.filter(space => space.role !== 'integration').flatMap(orderedTasks).map(task => taskKeyOf(task.key));

/** 그 Task의 결과로 받았거나 사용자가 확인한 커밋들이다. */
function ownCommits(env, key) {
  const receipts = receiptsOf(env, key);
  return [...new Set(receipts.flatMap(({ resultId, commitOid }) =>
    [...commitOid === null ? [] : [commitOid], ...env.records.get(resultId)?.confirmed?.commits ?? []]))].sort();
}

/** 새로 들어가는(env.tip에 있고 기준 브랜치에 없는) 커밋이 있는 Task마다 가장 늦은 결과와 그 커밋들이다. */
function includedResults(env) {
  const entered = commitsBeyond(env, env.tip, env.base);
  return batchKeys(env.batch).map(key => ({ key, resultId: latestOf(env, key)?.resultId ?? null,
    commits: ownCommits(env, key).filter(commit => entered.has(commit)) })).filter(({ commits }) => commits.length);
}

/** 가장 늦은 결과의 통합 상태다. 다시 심사해야 정해지는 것은 통합 기록의 상태이고, 기록도 없으면 queued다. */
const integrationState = (env, { state, resultId }) => state ?? env.records.get(resultId)?.state ?? 'queued';
/**
 * 아직 통합되지 않은 Task를 기다리는 사유를 더한다. 커밋 없이 다시 완료한 결과를 지금 확인할 수 없어 통합할 커밋이 남았는지 모르면(queued인데 사유가
 * 있다), 기다리는 것이 아니라 확인하지 못한 그 사유다.
 */
function waitHolds(env, key, reasons) {
  const open = openResult(env, key), state = integrationState(env, open), unread = state === 'queued' && !open.committed ? open.reasons : [];
  for (const reason of unread) reasons.add(reason.code, { ...reason, keys: [key] });
  if (!unread.length) reasons.add(state === 'held' ? 'after-held' : 'after-pending', { keys: [key] });
}

/**
 * 반영 심사다. 포함한 Task 하나가 지금도 반영할 수 있는지 본다: 출처와 실행 세션, 통합하지 않은 더 늦은 결과, 후보에 빠진 커밋, 루트의 지금 계약,
 * 선행. 걸린 사유를 더한다.
 */
function includedHolds(env, { key }, reasons) {
  const { space } = batchTask(env, key), latest = openResult(env, key), source = integrationSource(env, space);
  if (source.code) return reasons.add(source.code, { keys: [key] });
  if (sameTask(source.session, key)) return reasons.add('session-active', { keys: [key] });
  if (!['integrated', 'not-required'].includes(latest.state)) return waitHolds(env, key, reasons);
  // 받은 커밋 가운데 작업 브랜치에 남은 것은 후보나 기준 브랜치에 있어야 한다. 새 커밋으로 대체돼 브랜치에서 빠진 것은 보지 않는다. 브랜치의 마지막
  // 커밋을 알 수 없으면 어느 쪽인지 가를 수 없으므로, 두 곳에 없는 커밋이 있으면 멈춘다.
  const tip = branchTip(env, space), own = ownCommits(env, key);
  if (tip === null && !own.every(commit => isInside(env, commit))) return void tipHolds(env, space, reasons);
  const left = tip === null ? new Set() : commitsBeyond(env, tip, env.tip, env.base);
  const missing = own.filter(commit => left.has(commit));
  if (missing.length) return reasons.add('commit-missing', { keys: [key], values: missing });
  const found = integrationReasons(), item = { key, target: env.tip, committed: true, ...judgedParts() };
  designHolds(env, item, found);
  if (found.state() === 'ready') {
    predecessorHolds(env, item, found);
    unreadHolds(env, item, found);
  }
  item.waits.forEach(waited => waitHolds(env, waited, reasons));
  for (const reason of found.list()) reasons.add(reason.code, reason);
}

/**
 * 포함한 Task들을 target을 기준으로 심사해 걸린 사유를 그 Task의 키와 함께 더한다. 새로 들어가는 커밋(병합 제외)은 모두 그 Task들의 것이어야
 * 한다. 통합할 때 기준 브랜치에 있어 심사하지 않은 커밋을 그 뒤 사용자가 뺐으면, 반영이 그 커밋을 되돌려 넣는다.
 */
function judgeIncluded(judge, results, target, reasons) {
  for (const { key } of results) {
    const found = integrationReasons();
    checkResult(includedHolds, judge, { key, target }, found);
    for (const reason of found.list()) reasons.add(reason.code, reason.keys.length ? reason : { ...reason, keys: [key] });
  }
  const own = new Set(results.flatMap(({ commits }) => commits));
  const strays = [...commitsBeyond(judge, judge.tip, judge.base, '--no-merges')].filter(commit => !own.has(commit));
  if (strays.length) reasons.add('unapproved-commit', { values: strays });
}

/** 루트의 지금 계약에서 그 Task의 Validation 표에 적힌 Criteria들이다. 검증 항목에 그대로 옮길 수 있게 숨은 문자는 공백으로 바꾼다. */
function requiredCriteria(env, key) {
  const { task } = locateTask(env.memory, key, env.cache);
  const heading = task?.doc.headings.find(item => item.level === 2 && item.title === 'Validation');
  const rows = [];
  let at = -1;
  for (const line of heading ? plainBody(task.doc, heading) : []) {
    const cells = tableCells(line);
    if (!cells) at = -1;
    else if (at < 0) at = cells.indexOf('Criteria');
    else if (cells[at] && !/^:?-{3,}:?$/.test(cells[at])) rows.push(shown(cells[at].replace(new RegExp(hiddenText, 'gu'), ' ').trim()));
  }
  return [...new Set(rows.filter(Boolean))];
}

/**
 * 묶음의 모든 Task를 알린다. 이번에 새로 들어가면 included이고 확인해야 하는 Criteria가 있다. 통합한 커밋이 이미 기준 브랜치에 있으면 promoted다.
 * 그 밖에는 통합의 상태(integrated는 통합했지만 이 후보에 없는 것)와 사유다.
 */
function promotionTasks(env, results) {
  return batchKeys(env.batch).map(key => {
    const { space } = batchTask(env, key), included = results.find(item => sameTask(item.key, key));
    if (included) {
      return { key, workspaceId: space.workspaceId, resultId: included.resultId, state: 'included', criteria: requiredCriteria(env, key), reasons: [] };
    }
    const latest = openResult(env, key), record = env.records.get(latest.resultId);
    const reached = latest.state === 'integrated' && holdsCommit(env, record.targetOid, env.base);
    return { key, workspaceId: space.workspaceId, resultId: latest.resultId, state: reached ? 'promoted' : integrationState(env, latest),
      criteria: [], reasons: shownReasons(latest.state === null ? { kept: true, reasons: record?.reasons ?? [] } : latest) };
  });
}

/** 검증 결과의 판정이다. 실패가 하나라도 있으면 failed, 정하지 못한 것이 있으면 undecided다. */
const verdictOf = checks => ['failed', 'undecided'].find(result => checks.some(check => check.result === result)) ?? 'passed';

/** 통과로 볼 수 없게 빠진 검증이다: 포함한 Task의 Criteria, 실제로 통과한 프로젝트 전체 항목(project). */
function missingChecks(tasks, checks) {
  const missing = tasks.filter(({ state }) => state === 'included').map(({ key, criteria }) => {
    const own = checks.filter(({ task }) => task && sameTask(task, key)).map(check => check.criteria);
    return reasonOf('check-missing', { keys: [key], values: criteria.filter(text => !own.includes(text)) });
  }).filter(({ values }) => values.length);
  if (!checks.some(({ task, result }) => task === null && result === 'passed')) missing.push(reasonOf('check-missing', { values: ['project'] }));
  return missing;
}

/**
 * 후보와 포함한 결과가 시도를 열 때 그대로인지 보고, 포함한 Task를 다시 심사한다(finish와 apply). 걸린 사유를 더한다. 심사 문맥의 위치는 후보로 바꾼다.
 */
function targetHolds(work, record, reasons) {
  const { judge, env } = work, { baseOid, integrationOid, candidateOid } = record;
  if (judge.base !== baseOid) reasons.add('base-moved', { values: [baseOid, judge.base] });
  // 후보가 기준 커밋을 포함하지 않으면 옮길 때 기준 브랜치의 이력이 빠진다.
  const holds = [[integrationOid, work.tip], [integrationOid, candidateOid], [baseOid, candidateOid]];
  if (commitOf(env.project, candidateOid) !== candidateOid || !holds.every(([commit, at]) => containsCommit(env.project, commit, at))) {
    reasons.add('candidate-changed', { values: [candidateOid] });
    return;
  }
  Object.assign(judge, { tip: candidateOid, base: baseOid });
  const results = includedResults(judge);
  const changed = [...record.results, ...results].filter(({ key }) => {
    const [before, now] = [record.results, results].map(list => list.find(item => sameTask(item.key, key)));
    return JSON.stringify(before) !== JSON.stringify(now);
  });
  if (changed.length) reasons.add('result-changed', { keys: changed.map(({ key }) => key) });
  judgeIncluded(judge, results, candidateOid, reasons);
}

/** 반영 시도의 상태를 출력에 두고 status를 돌려준다. */
function reportPromotion(ctx, output, record, basePath) {
  output.promotion = showPromotion(ctx, record, basePath);
  const project = ctx.scope.rootProject;
  ctx.reasons = record.state === 'closed' ? record.reasons : record.state !== 'applying' ? []
    : [cappedReason(reasonOf('base-unconfirmed', { paths: baseLocks(project, record), values: [commitOf(project, record.baseRef) ?? 'none'] }))];
  return { open: 'candidate', verified: 'verified', applying: 'undecided', applied: 'promoted', closed: 'held' }[record.state];
}
/** 시도를 그대로 두고 멈춘다. */
function holdPromotion(ctx, reasons) {
  ctx.reasons = reasons.map(cappedReason);
  return 'held';
}

/**
 * 갱신을 시작한 시도(applying)의 기준 브랜치를 실제로 확인해 기록을 정한다. 기준 브랜치가 후보와 포함한 커밋을 모두 가지면 applied다. 다만 이
 * 시도가 옮긴 흔적이 reflog에 있으면 그 가운데 후보로 옮긴 것이 있어야 한다. 갱신하지 않은 것이 확실하면 verified로 돌린다: 방금 Git이
 * 거부했거나(refused), 옛 위치 그대로이고 옮긴 흔적이 reflog에 없으며 옮기는 중인 Git도 없다. 그 밖에는 판정할 수 없어 그대로 둔다. 도우미만 강제로
 * 끝나면 Git이 혼자 남아 뒤늦게 옮길 수 있다. 저장소에서 사라진 후보는 들어 있지 않은 것으로 본다.
 */
function settlePromotion(ctx, record, refused = false) {
  if (record.state !== 'applying') return record;
  const project = ctx.scope.rootProject, { baseRef, baseOid, candidateOid, results } = record;
  const oid = commitOf(project, baseRef), moves = baseMoves(project, record);
  if (oid !== null && commitOf(project, candidateOid) !== null && (!moves?.length || moves.includes(candidateOid)) &&
      [candidateOid, ...results.flatMap(({ commits }) => commits)].every(commit => containsCommit(project, commit, oid))) {
    return savePromotion(ctx, { ...record, state: 'applied', applied: { oid, at: stampOf(new Date()) } });
  }
  const untouched = refused || oid === baseOid && moves?.length === 0 && !baseLocks(project, record).length;
  return untouched ? savePromotion(ctx, { ...record, state: 'verified', approval: null }) : record;
}
/** 기준 브랜치를 연 작업 트리들이다. 이름은 대소문자를 가리지 않고 찾는다. place는 폴더의 실제 경로이고, 폴더가 없으면 null이다. */
const baseUsers = (project, baseRef) => worktreeEntries(project).filter(({ branch }) => branch !== null && samePath(headsRef + branch, baseRef))
  .map(({ raw, branch }) => ({ raw, branch, place: realOrNull(raw) }));
/**
 * 기준 브랜치나 그것을 연 작업 트리의 index를 어떤 Git이 잡고 있으면 그 잠금 파일들이다. 끊긴 Git이 남긴 것일 수도 있다. 브랜치의 잠금은 참조를
 * 파일로 두는 저장소에서만 보인다.
 */
function baseLocks(project, { baseRef }) {
  const folders = baseUsers(project, baseRef).flatMap(({ place }) => (place && gitLocation(place)?.gitDir) ?? []);
  return [path.join(gitLocation(project).commonDir, `${baseRef}.lock`), ...folders.map(folder => path.join(folder, 'index.lock'))].filter(presentOrUnknown);
}
/** 기준 브랜치를 옮길 때 reflog에 남기는 표시다. */
const promoteMark = attempt => `promote: ${attempt}`;
/** reflog에 남은, 이 시도가 기준 브랜치를 옮긴 커밋들이다. 읽지 못하면 null이다. 기록이 없어진 저장소에서는 옮겼어도 비어 있다. */
function baseMoves(project, { baseRef, attempt }) {
  const result = spawnGit(project, ['reflog', 'show', '--no-show-signature', '--no-color', '--no-decorate', '--no-notes', '--no-patch', '--format=%H %gs',
    '--end-of-options', baseRef, '--'], undefined, gitTimeout);
  if (result.error || result.status !== 0) return null;
  const moved = new RegExp(`^(\\w+) ${promoteMark(attempt)}`);
  return result.stdout.toString('latin1').split('\n').flatMap(line => line.match(moved)?.[1] ?? []);
}

/** start다. 묶음의 통합 위치를 기준 브랜치에 더할 후보를 정해 통합 공간에 둔다. */
function startPromotion(ctx, request, output) {
  const { attempt, batchId, replaces } = request;
  if (!ctx.registry.value.batches.some(batch => batch.batchId === batchId)) throw blocked('batch-not-found');
  const same = ctx.promotions.get(attempt);
  if (same && (same.batchId !== batchId || same.state === 'closed')) throw blocked('attempt-used');
  if (same?.state === 'applied') return reportPromotion(ctx, output, same);
  let live = livePromotion(ctx, batchId);
  if (live) live = settlePromotion(ctx, live);
  if (live?.state === 'applying' && live.attempt !== replaces) return reportPromotion(ctx, output, live);
  if (live?.state === 'applied') {
    if (live.attempt === attempt) return reportPromotion(ctx, output, live);
    live = null;
  }
  const work = openBatch(ctx, batchId, null, null);
  const other = unfinishedAttempt(ctx, batchId, null) ?? unfinishedAttempt(ctx, batchId, 'passed');
  if (other) throw stopBatch('attempt-active', { keys: [other.task], values: [other.attempt.id, other.attempt.startedAt] });
  if (live?.state === 'open' && ![attempt, replaces].includes(live.attempt)) {
    throw stopBatch('attempt-active', { values: [live.attempt, live.startedAt] });
  }
  const { judge } = work;
  if (live?.state === 'open' && live.attempt === attempt) {
    Object.assign(judge, { tip: live.candidateOid, base: live.baseOid });
    output.tasks = promotionTasks(judge, live.results);
    const status = reportPromotion(ctx, output, live);
    returnToCandidate(ctx, work, live.candidateOid);
    return status;
  }
  const results = includedResults(judge);
  output.tasks = promotionTasks(judge, results);
  if (!results.length) {
    if (live) {
      savePromotion(ctx, replaced(live));
      leaveCandidate(ctx, work, live.candidateOid);
    }
    return 'none';
  }
  const reasons = integrationReasons();
  judgeIncluded(judge, results, work.tip, reasons);
  if (reasons.state() !== 'ready') throw new BatchHold(reasons.list());
  const target = { baseRef: work.batch.baseRef, baseOid: judge.base, integrationOid: work.tip, results };
  // 같은 대상을 이미 검증했으면 다시 검증하지 않는다. 후보가 저장소에서 사라졌으면 새로 만든다.
  if (live?.state === 'verified' && live.attempt !== replaces && sameTarget(live, target) && evidenceIntact(ctx, live) &&
      commitOf(ctx.scope.rootProject, live.candidateOid) !== null) {
    return reportPromotion(ctx, output, live);
  }
  if (same) throw blocked('attempt-used');
  openSpace(ctx, work);
  ctx.step('space-ready');
  const candidateOid = promotionCandidate(ctx, work);
  if (live) setPromotion(ctx, replaced(live));
  const record = savePromotion(ctx, { version: 1, attempt, batchId, ...target, candidateOid, state: 'open', reasons: [], checks: null, evidence: null,
    verifiedAt: null, approval: null, applied: null, startedAt: stampOf(new Date()), updatedAt: '' });
  ctx.step('recorded');
  const status = reportPromotion(ctx, output, record);
  if (!moveSpace(work, candidateOid)) throw stopSpace(work, 'candidate-failed');
  return status;
}
const sameTarget = (a, b) => [a, b].map(({ baseRef, baseOid, integrationOid, results }) => JSON.stringify([baseRef, baseOid, integrationOid, results]))
  .every((text, index, list) => text === list[0]);
/** 보관한 검증 근거가 기록할 때 그대로인지다. */
function evidenceIntact(ctx, { evidence }) {
  const changed = () => blocked('evidence-changed');
  try { return contentDigest(targetPath(ctx.memory, evidence.path, changed), changed) === evidence.sha256; }
  catch (caught) {
    if (caught instanceof Outcome && caught.reason === 'evidence-changed') return false;
    throw caught;
  }
}

/**
 * 반영할 후보 커밋이다. 통합 위치가 기준 브랜치를 포함하면 통합 위치 그대로이고, 아니면 기준 브랜치와 통합 위치를 차례로 부모로 둔 자동 병합
 * 커밋이다. 충돌은 해결하지 않는다.
 */
function promotionCandidate(ctx, { batch, env, space, tip, judge }) {
  let oid = tip;
  if (!containsCommit(env.project, judge.base, tip)) {
    let merged;
    try { merged = mergeTree(space.path, judge.base, tip, ctx.mergeLimit); }
    catch (caught) {
      if (!resultFailure(caught)) throw caught;
      throw stopBatch(caught.reason, { paths: caught.paths, values: [judge.base, tip] });
    }
    if (!merged.clean) throw stopBatch('conflict', { paths: merged.conflicts, values: [judge.base, tip] });
    const message = [`Merge verified integration into ${env.base}`, '', `Promoted-Batch: ${batch.batchId}`, `Promoted-Commit: ${tip}`, ''].join('\n');
    const made = runGit(space.path, ['commit-tree', merged.tree, '-p', judge.base, '-p', tip, '-F', '-'], message, null);
    oid = made.stdout.trimEnd();
    if (made.status !== 0 || !oidText.test(oid)) throw stopBatch('candidate-failed', { paths: [space.path] });
  }
  if (tracksMemory(env.project, oid)) throw stopBatch('tracked-memory');
  return oid;
}

/** finish다. 후보를 검증한 결과를 기록한다. 통과하지 못했거나 대상이 달라졌으면 시도를 닫는다. */
function finishPromotion(ctx, request, output) {
  const { checks, verification } = request, verdict = verdictOf(checks);
  const record = settlePromotion(ctx, knownPromotion(ctx, request.attempt));
  // 이미 끝났거나 통과를 기록한 시도는 기록을 돌려준다. 통과를 기록했어도 갱신하기 전이면 실패나 판정 불가로 바꾼다.
  if (record.state !== 'open' && !(record.state === 'verified' && verdict !== 'passed')) return reportPromotion(ctx, output, record);
  if (!verification.text.includes(record.candidateOid)) throw stopRequest('invalid', reasonOf('evidence', { values: ['candidate'] }));
  const strange = checks.filter(({ task }) => task && !record.results.some(({ key }) => sameTask(key, task))).map(({ task }) => task);
  if (strange.length) throw stopRequest('invalid', reasonOf('request', { keys: strange }));
  let work = null, stopped = null;
  try { work = openBatch(ctx, record.batchId, null, null); }
  catch (caught) {
    if (!(caught instanceof BatchHold)) throw caught;
    stopped = caught;
  }
  const evidence = { path: promotionEvidence(record.attempt), sha256: digest(verification.bytes) };
  const judged = { ...record, evidence, verifiedAt: stampOf(new Date()),
    checks: checks.map(({ task, criteria, result, reason }) => ({ task: task && taskKeyOf(task), criteria, result, reason })) };
  const files = () => [{ path: evidence.path, before: evidenceDigest(ctx, record, evidence), bytes: verification.bytes }];
  const close = reasons => {
    const closed = savePromotion(ctx, { ...judged, state: 'closed', reasons: reasons.map(cappedReason) }, files());
    ctx.step('closed');
    leaveCandidate(ctx, work, record.candidateOid);
    return reportPromotion(ctx, output, closed);
  };
  if (verdict !== 'passed') {
    const bad = checks.filter(({ result }) => result === verdict);
    return close([reasonOf(`validation-${verdict}`, { keys: uniqueKeys(bad.flatMap(({ task }) => task ?? [])), values: bad.map(({ criteria }) => criteria) })]);
  }
  output.promotion = showPromotion(ctx, record);
  if (!work) throw stopped;
  const place = spacePlace(ctx, work), reasons = integrationReasons();
  if (place !== record.candidateOid) reasons.add('candidate-changed', { paths: spaceChanges(work) });
  targetHolds(work, record, reasons);
  output.tasks = promotionTasks(work.judge, record.results);
  // 읽지 못했거나 그 Task를 잠시 쥐고 있을 뿐이면 시도를 열어 둔다. 더 늦은 결과를 기다리는 사유는 이 후보로는 풀리지 않으므로 닫는다.
  const found = reasons.list();
  if (found.length) return found.every(({ code }) => retryReasons.has(code)) ? holdPromotion(ctx, found) : close(found);
  const missing = missingChecks(output.tasks, checks);
  if (missing.length) return holdPromotion(ctx, missing);
  const verified = savePromotion(ctx, { ...judged, state: 'verified' }, files());
  ctx.step('verdict-recorded');
  leaveCandidate(ctx, work, record.candidateOid);
  return reportPromotion(ctx, output, verified);
}
const uniqueKeys = keys => [...new Map(keys.map(key => [taskText(key), taskKeyOf(key)])).values()];
function knownPromotion(ctx, attempt) {
  const record = ctx.promotions.get(attempt);
  if (!record || !ctx.scope.items.some(item => item.batchId === record.batchId)) throw blocked('attempt-unknown');
  return record;
}

/** apply다. approval이 없으면 지금 반영할 수 있는지와 승인할 지문을 알리고, 있으면 그 지문이 지금과 같을 때만 기준 브랜치를 후보로 옮긴다. */
function applyPromotion(ctx, request, output) {
  const { approval } = request;
  let record = settlePromotion(ctx, knownPromotion(ctx, request.attempt));
  if (record.state !== 'verified') {
    const status = reportPromotion(ctx, output, record);
    return record.state === 'open' ? holdPromotion(ctx, [reasonOf('not-verified')]) : status;
  }
  output.promotion = showPromotion(ctx, record);
  const work = openBatch(ctx, record.batchId, null, null), reasons = integrationReasons();
  targetHolds(work, record, reasons);
  output.tasks = promotionTasks(work.judge, record.results);
  if (!evidenceIntact(ctx, record)) reasons.add('evidence-changed', { paths: [record.evidence.path] });
  const basePath = basePlace(ctx, work, record, reasons), fingerprint = promotionFingerprint(ctx.scope.rootId, record, basePath);
  output.promotion = showPromotion(ctx, record, basePath);
  if (reasons.state() !== 'ready') return holdPromotion(ctx, reasons.list());
  if (!approval) {
    output.promotion = showPromotion(ctx, record, basePath, fingerprint);
    return 'ready';
  }
  if (approval.fingerprint !== fingerprint) reasons.add('approval-mismatch');
  // 검증을 마치기 전의 답은 이 결과를 보고 한 승인이 아니다.
  if (Date.parse(approval.checkedAt) < Date.parse(record.verifiedAt)) reasons.add('approval-early', { values: [record.verifiedAt] });
  if (reasons.state() !== 'ready') return holdPromotion(ctx, reasons.list());
  record = savePromotion(ctx, { ...record, state: 'applying', approval: approvalOf(approval) });
  ctx.step('applying');
  const refused = !moveBase(work, record, basePath);
  ctx.step('base-updated');
  record = settlePromotion(ctx, record, refused);
  const status = reportPromotion(ctx, output, record, basePath);
  if (record.state !== 'verified') return status;
  return holdPromotion(ctx, [reasonOf('update-failed', { paths: basePathsInWay(work, record, basePath) })]);
}

/**
 * 기준 브랜치를 연 작업 트리의 실제 경로다. 없으면 null이다. 안전하게 옮길 수 없으면 사유를 더한다. 그 작업 트리에 커밋하지 않은 변경이나 끝나지
 * 않은 Git 작업이 있으면 base-dirty다. 여러 곳에서 열었거나, 폴더가 없거나 다른 작업 트리의 것이거나, rebase·bisect가 잡고 있거나, 배정한 공간이면
 * base-in-use다. 후보에 없는 하위 모듈의 자리에 빈 폴더가 아닌 것이 있으면 submodule-files다. 루트면 배정 밖 Task와의 겹침도 본다.
 */
function basePlace(ctx, work, record, reasons) {
  const { env, judge } = work, { baseRef, baseOid, candidateOid, results } = record;
  const symbolic = git(env.project, ['symbolic-ref', '--quiet', baseRef]);
  if (symbolic.status !== 1) reasons.add('base-in-use', { values: symbolic.status === 0 ? [symbolic.stdout.trimEnd()] : [] });
  const holders = branchHolders(env.commonDir, baseRef);
  if (holders.length) reasons.add('base-in-use', { paths: holders });
  const users = baseUsers(env.project, baseRef);
  if (!users.length) return null;
  const [{ place, branch }] = users;
  const assigned = registeredSpaces(ctx.registry.value).filter(space => space.path !== env.project);
  const usable = users.length === 1 && branch === env.base && place !== null && !assigned.some(space => samePath(space.path, place));
  const location = usable ? gitLocation(place) : null;
  if (!location || location.top !== place || location.commonDir !== env.commonDir || currentBranch(place) !== env.base) {
    reasons.add('base-in-use', { paths: users.map(({ raw }) => raw) });
    return place;
  }
  const marks = unfinishedMarks.map(name => path.join(location.gitDir, name)).filter(presentOrUnknown), files = uncommittedPaths(place);
  if (marks.length || !files || files.length) reasons.add('base-dirty', { paths: [place, ...marks, ...(files ?? []).map(name => path.join(place, name))] });
  // 후보를 확인하지 못했으면(candidate-changed) 그 변경을 읽지 못할 수 있어 하위 모듈과 겹침은 보지 않는다. targetHolds가 확인한 후보만 심사 문맥의
  // 위치가 된다.
  if (judge.tip !== candidateOid) return place;
  for (const { code, paths } of droppedSubmodules(place, baseOid, candidateOid)) reasons.add(code, { paths: paths.map(name => path.join(place, name)) });
  if (place === env.project) {
    const issue = rootScopeIssue(judge);
    if (issue) reasons.add(issue.code, issue);
    const [first, ...along] = results.map(({ key }) => key);
    rootHolds(judge, { key: first, along, target: candidateOid, changes: [{ key: null, paths: () => changedOnce(judge, baseOid, candidateOid) }] }, reasons);
  }
  return place;
}

/**
 * 브랜치를 잡고 있는 rebase·bisect가 있는 작업 트리들이다. 그동안 HEAD가 분리돼 있어 Git 작업 목록에는 브랜치가 나오지 않는다. 다른 브랜치의
 * rebase가 함께 옮길 브랜치(update-refs)도 본다.
 */
function branchHolders(commonDir, ref) {
  const lines = file => (readPlain(file, recordLimit, () => fail('git-error'))?.toString('utf8') ?? '').split('\n').map(line => line.trimEnd());
  const linked = path.join(commonDir, 'worktrees');
  let names;
  try { names = lstat(linked) ? fs.readdirSync(linked) : []; }
  catch { throw fail('git-error'); }
  return [commonDir, ...names.map(name => path.join(linked, name))].filter(folder =>
    ['rebase-merge/head-name', 'rebase-apply/head-name', 'rebase-merge/update-refs'].some(name => lines(path.join(folder, name)).includes(ref)) ||
    lines(path.join(folder, 'BISECT_START'))[0] === ref.slice(headsRef.length));
}

/**
 * 기준 브랜치를 후보로 옮긴다. 연 작업 트리가 없으면 update-ref가 옮기는 순간의 값을 옛 위치와 비교해 다르면 거부한다. 있으면 거기서 빨리 감기
 * 병합을 해 파일도 함께 옮긴다. 병합은 옛 위치를 비교하지 않는다. 기준 브랜치가 그사이 후보와 갈라졌거나 사용자 파일(무시되는 파일 포함)을 덮어야
 * 하면 거부한다. 다만 후보에 없는 하위 모듈의 자리에 있는 파일은 거부하지 않고 지울 수 있어 basePlace가 먼저 본다. 후보가 바꾸지 않는 파일의 사용자
 * 변경은 그대로 두고 옮긴다. Git이 스스로 실패로 끝났을 때만 false다. 그때는 브랜치를 옮기지 않은 것이다. 옮겼는지는 settlePromotion이 실제
 * 브랜치로 정한다.
 * 병합 전략은 -s로 정하고(pull.twohead를 쓰지 않는다) 브랜치의 mergeOptions 설정은 덮는다. 둘 가운데 하나에라도 ours·subtree 전략이 있으면
 * --ff-only여도 Git이 후보와 다른 병합 커밋을 만든다. 병합 뒤의 자동 정리(gc)도 띄우지 않는다. 루트의 쓰기 잠금을 쥔 채 오래 걸리거나 Git이 뒤에 남을
 * 수 있다.
 */
function moveBase({ env }, { attempt, baseRef, baseOid, candidateOid }, place) {
  const mark = promoteMark(attempt);
  const args = place === null ? ['update-ref', '--no-deref', '-m', mark, baseRef, candidateOid, baseOid]
    : ['-c', 'maintenance.auto=false', 'merge', '--ff-only', '-s', 'ort', '--no-squash', '--no-autostash', '--no-overwrite-ignore', '--no-stat', '--quiet',
      candidateOid];
  const result = spawnGit(place ?? env.project, args, undefined, null, mark, undefined, [`branch.${env.base}.mergeOptions`, '--ff-only']);
  return Boolean(result.error) || result.signal !== null || result.status === 0;
}
/** 옮기지 못했을 때 살펴볼 경로다: 남은 잠금 파일, 옮기다 남은 변경, 후보가 새로 만드는 경로에 이미 있는 것(무시되는 파일). */
function basePathsInWay({ env }, record, place) {
  const locks = baseLocks(env.project, record);
  if (place === null) return locks;
  const added = changedPaths(env.project, record.baseOid, record.candidateOid, '--diff-filter=A').filter(file => presentOrUnknown(path.join(place, file)));
  return [...locks, ...[...new Set([...added, ...uncommittedPaths(place) ?? []])].map(file => path.join(place, file))];
}

/**
 * 통합 브랜치에 모은 결과를 사용자의 승인을 받아 기준 브랜치에 반영한다(worktrees.md의 Promotion).
 * @param {string[]} args ['promote', 프로젝트 절대 경로, 요청 파일 절대 경로]
 * @param {{onStep?:(name:string, detail?:object)=>void, mergeLimit?:number}} [hooks] newRun의 값
 */
export function promote(args, hooks = {}) {
  const output = { promotion: null, tasks: [] };
  const acts = { start: startPromotion, finish: finishPromotion, apply: applyPromotion };
  return runIntegration(newRun(hooks), args, { name: 'promote', read: readPromoteRequest, output, single: 'promotion', passes: promoteExit, rootOnly: true,
    act: (ctx, request) => {
      try { return acts[request.action](ctx, request, output); }
      catch (caught) {
        if (!(caught instanceof BatchHold)) throw caught;
        return holdPromotion(ctx, caught.reasons);
      }
    } });
}

// ---------------------------------------------------------------------------------------------------------------------
// 진행률(worktrees.md의 Progress). 루트에서 Plan 하나의 작업 완료율과 코드 통합률을 쓰기 없이 센다. ‘Git 조회 전제’를 확인한 뒤 읽기만 한다.
// 사용법: node worktrees.mjs progress <루트 프로젝트 절대 경로> <Plan ID>
// 출력: JSON 하나 {"status","reasons","observedAt","generation","plan","phases","tasks","spaces","batches","issues"}. 기록 원문은 옮기지 않는다.
//   exit 0: listed·not-managed, exit 1: changed·blocked, exit 2: error
// 잠금을 잡지 않으므로 읽기 앞뒤의 표시(progressMark)를 대조하고, 달라졌으면 한 번만 다시 읽는다.

const taskStatuses = ['pending', 'in_progress', 'blocked', 'done'];
// 총수를 바꾸지 않는 issues다. 그 밖의 것은 전체 Task 수를 정할 수 없게 한다.
const harmlessIssues = new Set(['duplicate-row']);
const progressExit = { listed: 0, 'not-managed': 0, changed: 1, blocked: 1 };

/** 배정에서 그 Plan의 Task를 하나라도 맡은 묶음인지다. */
const assignsPlan = (batch, planId) => batch.spaces.some(space => space.tasks.some(task => task.key.planId === planId));
/** 묶음의 worker·root 공간들이다. */
const workSpaces = batch => batch.spaces.filter(space => space.role !== 'integration');

/** 루트의 registry다. 배정한 Task를 읽을 수 없는 묶음이 있으면 어느 Plan의 것인지 알 수 없으므로 멈춘다. */
function progressRegistry(control, rootId) {
  const registry = readRegistry(control);
  const { value } = registry;
  if (value.rootId !== rootId || !Array.isArray(value.batches) || !value.batches.every(batch => plainObject(batch) && isId(batch.batchId) &&
      Array.isArray(batch.spaces) && batch.spaces.every(space => plainObject(space) && isId(space.workspaceId) && spaceRoles.includes(space.role) &&
        tasksReadable(space)))) throw blocked('assignment-unreadable');
  return registry;
}

/**
 * 읽을 기록과 브랜치의 지금 표시다. 읽기 앞뒤에 같으면 그동안 바뀌지 않은 것으로 본다. 파일은 번호·크기·수정 시각만 본다. 다른 공간은 준비를 마쳤고
 * 이 저장소의 Git 작업 목록에 있는 것만 본다. 링크가 낀 폴더는 그 아래를 보지 않는다.
 */
function progressMark(project, control, rootId, planId) {
  const marks = [];
  const mark = file => {
    let stat = null;
    try { stat = lstat(file, { bigint: true }); }
    catch { marks.push([file, 'unreadable']); return null; }
    marks.push([file, stat && [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')]);
    return stat;
  };
  const list = (folder, depth) => {
    try { rejectLinks(folder); }
    catch { marks.push([folder, 'link']); return; }
    if (!mark(folder)?.isDirectory()) return;
    let names;
    try { names = fs.readdirSync(folder).sort(); }
    catch { marks.push([folder, 'unreadable']); return; }
    for (const name of names) (depth ? list : mark)(path.join(folder, name), depth - 1);
  };
  const { batches } = progressRegistry(control, rootId).value;
  const spaces = batches.filter(batch => assignsPlan(batch, planId)).flatMap(workSpaces), entries = worktreeEntries(project);
  const others = spaces.filter(space => space.role === 'worker' && space.state === 'prepared').map(space => space.path)
    .filter(place => entries.some(entry => entry.path !== null && entry.path === place));
  // 다음 Task의 판정은 같은 공간에 배정한 다른 Plan의 기록도 읽는다.
  const plans = [...new Set([planId, ...spaces.flatMap(space => space.tasks.map(task => task.key.planId))])].filter(id => relativeParts(id)?.length === 1);
  for (const root of [project, ...others]) {
    const memory = path.join(root, '.memory');
    try { rejectLinks(memory); }
    catch { marks.push([memory, 'link']); continue; }
    mark(path.join(memory, 'current.md'));
    for (const [name, depth] of [['plans', 0], ['decisions', 2], ['worktrees', 0]]) list(path.join(memory, name), depth);
    for (const name of ['outbox', 'receipts', 'results', 'integrations', 'promotions']) list(path.join(memory, 'worktrees', name), 0);
    for (const id of plans) list(path.join(memory, 'phases', id), 2);
  }
  const refs = git(project, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', headsRef]);
  if (refs.status !== 0) throw fail('git-error');
  return hashOf([marks, entries, refs.stdout]);
}

/** 절의 첫 표에서 행마다 Blueprint 칸(그 머리가 없으면 행 전체)의 링크 대상들이다. 절이나 표를 하나로 찾지 못하면 null이다. */
function blueprintRows(doc, title, dir) {
  const headings = doc.headings.filter(heading => heading.level === 2 && heading.title === title);
  if (headings.length !== 1) return null;
  let at = null, ended = false;
  const rows = [];
  sectionLines(doc, headings[0]).forEach((line, offset) => {
    const cells = offset > 0 && doc.plain.has(headings[0].index + offset) ? tableCells(line) : null;
    if (ended || !cells) { ended ||= at !== null; return; }
    if (at === null) { at = cells.indexOf('Blueprint'); return; }
    if (cells.every(cell => /^:?-+:?$/.test(cell))) return;
    rows.push(linkTargets([at < 0 ? line : cells[at] ?? ''], dir));
  });
  return at === null ? null : rows;
}

const foldedPath = file => file.toUpperCase().toLowerCase();
/** issues에 싣는 경로다. `.memory` 밖이거나 숨은 문자가 있거나 너무 길면, 그것을 적은 기록(owner)의 경로를 대신 싣는다. */
function issuePath(memory, file, owner) {
  const text = insideFolder(memory, file) ? shownPath(memory, file) : null;
  return text !== null && text.length <= shownLimit && !hiddenText.test(text) ? text : shownPath(memory, owner);
}

/**
 * Plan 파일 → phase.md → task.md로 찾은 Task들이다: {file, phases, issues}. phases는 {phaseId, file, tasks, ambiguous(같은 키가 둘 이상인 키들),
 * known(전체 수를 정할 수 있는지)}이고, plan 전체의 known은 plan에 있다.
 */
function planTasks(memory, planId, cache) {
  const unreadable = () => blocked('plan-unreadable');
  const file = planFileOf(memory, planId, unreadable);
  const text = readSource(file, sourceLimit), doc = text === null ? null : markdownDoc(text);
  const planRows = doc && blueprintRows(doc, 'Phases', path.dirname(file));
  if (!planRows) throw unreadable();
  const issues = [], home = path.join(memory, 'phases', planId), phases = [];
  /** 행마다 이름이 name인 파일 하나를 가리키는지 보고, 같은 대상을 다시 적은 행은 뺀다. */
  const targetsOf = (rows, name, owner, code, note) => {
    const found = new Map();
    for (const row of rows) {
      const files = row.filter(target => !target.broken && path.basename(target.file) === name).map(target => target.file);
      const [first] = files;
      if (!first || files.some(other => !samePath(other, first))) note(code, owner);
      else if (found.has(foldedPath(first))) note('duplicate-row', first, owner);
      else found.set(foldedPath(first), first);
    }
    return found;
  };
  let planKnown = true;
  const planNote = (code, at, owner = file) => {
    issues.push({ code, path: issuePath(memory, at, owner) });
    if (!harmlessIssues.has(code)) planKnown = false;
  };
  for (const phaseFile of targetsOf(planRows, 'phase.md', file, 'phase-link', planNote).values()) {
    const folder = path.dirname(phaseFile), phaseId = path.basename(folder);
    if (path.dirname(folder) !== home || relativeParts(phaseId)?.length !== 1) { planNote('phase-mismatch', phaseFile); continue; }
    const phase = { phaseId, file: phaseFile, tasks: [], ambiguous: [], known: true };
    phases.push(phase);
    const note = (code, at, owner = phaseFile) => {
      issues.push({ code, path: issuePath(memory, at, owner) });
      if (!harmlessIssues.has(code)) phase.known = false;
    };
    const phaseText = readSource(phaseFile, sourceLimit), phaseDoc = phaseText === null ? null : markdownDoc(phaseText);
    const rows = phaseDoc && blueprintRows(phaseDoc, 'Tasks', folder);
    const scanned = phaseTasks(memory, planId, phaseId, cache);
    const unreadable = new Set(scanned.unreadable.map(at => foldedPath(path.join(path.dirname(memory), at))));
    for (const at of scanned.unreadable) note('task-unreadable', path.join(path.dirname(memory), at));
    const taskFileOf = task => path.join(task.dir, 'task.md'), known = new Set(scanned.tasks.map(task => foldedPath(taskFileOf(task))));
    let listed = null;
    if (!rows) note('phase-unreadable', phaseFile);
    else {
      const above = linkTargets(phaseDoc.lines.filter((line, index) => phaseDoc.plain.has(index) && line.startsWith('- Plan:')), folder);
      if (above.some(target => target.broken || !samePath(target.file, file))) note('phase-mismatch', phaseFile);
      listed = targetsOf(rows, 'task.md', phaseFile, 'task-link', note);
    }
    for (const [folded, taskFile] of listed ?? []) {
      if (known.has(folded)) continue;
      if (path.dirname(path.dirname(taskFile)) !== folder) note('task-mismatch', taskFile);
      else if (!unreadable.has(folded)) note('task-missing', taskFile);
    }
    for (const task of scanned.tasks) {
      const taskFile = taskFileOf(task);
      if (listed && !listed.has(foldedPath(taskFile))) note('task-unlisted', taskFile);
      if (task.key.planId !== planId || task.key.phaseId !== phaseId) { note('task-mismatch', taskFile); continue; }
      if (scanned.tasks.filter(other => sameTask(other.key, task.key)).length === 1) { phase.tasks.push(task); continue; }
      note('task-ambiguous', taskFile);
      if (!phase.ambiguous.some(key => sameTask(key, task.key))) phase.ambiguous.push(taskKeyOf(task.key));
    }
    // 표의 순서로 보인다. 표에 없는 것은 뒤에 둔다.
    const order = new Map([...listed?.keys() ?? []].map((folded, at) => [folded, at]));
    const place = task => order.get(foldedPath(taskFileOf(task))) ?? order.size;
    phase.tasks.sort((a, b) => place(a) - place(b));
  }
  let entries = [];
  try {
    rejectLinks(home);
    entries = lstat(home) ? fs.readdirSync(home) : [];
  }
  catch { planNote('phase-unreadable', home); }
  for (const name of entries) {
    const phaseFile = path.join(home, name, 'phase.md');
    if (presentOrUnknown(phaseFile) && !phases.some(phase => samePath(phase.file, phaseFile))) planNote('phase-unlisted', phaseFile);
  }
  return { file, phases, issues, known: planKnown && phases.every(phase => phase.known) };
}

/**
 * 묶음 하나를 쓰기 없이 확인한 것이다. judge는 통합 심사가 쓰는 문맥이고, 배정을 승인한 그대로 읽지 못하면 null이다. reason은 배정이나 통합 위치를
 * 확인하지 못한 사유다. 그때 judge가 있어도 tip과 base는 믿지 않는다.
 */
function progressBatch(scope, batch) {
  const { project, memory, control, rootId, registry, receipts, records, promotions, cache } = scope;
  const [space] = batch.spaces.filter(item => item.role === 'integration');
  const found = { batch, space: space ?? null, judge: null, reason: null };
  try {
    provisionBatch(registry.value, { batchId: batch.batchId, fingerprint: batch.approval?.fingerprint }, rootId);
    if (batch.spaces.filter(item => item.role === 'integration').length !== 1) throw blocked('assignment-unreadable');
    found.judge = { project, memory, control, rootId, batch, receipts, records, promotions, tip: null, base: null, rootWork: [], named: null, confirmed: null,
      mergeLimit: 0, timeouts: [], cache, judged: new Map(), fixed: new Map() };
    checkBase(project, batch);
    const tip = integrationPosition(batch, records), head = commitOf(project, headsRef + space.branch);
    const passed = [...records.values()].find(record => record.batchId === batch.batchId && isOpen(record) && record.attempt.verdict === 'passed');
    if ((space.state === 'prepared' || tip !== batch.baseOid) && head !== tip && !(passed && head === passed.attempt.candidateOid)) {
      throw blocked('position-changed');
    }
    Object.assign(found.judge, { tip, base: commitOf(project, batch.baseRef) });
  } catch (caught) {
    if (unexpected(caught) && !(caught instanceof BatchHold)) throw caught;
    found.reason = caught instanceof BatchHold ? caught.reasons[0].code : outcomeOf(caught).reason;
  }
  return found;
}

/** 루트에서 읽은 것을 모은다. 적용하다 멈춘 쓰기가 있으면 기록이 섞였을 수 있어 멈춘다. */
function progressScope(project, control, rootId, planId) {
  const memory = path.dirname(control), registry = progressRegistry(control, rootId);
  if (readJournal(control)?.step === 'prepared') throw blocked('journal-conflict');
  const { records } = readIntegrations(control);
  const scope = { project, memory, control, rootId, registry, receipts: readReceipts(control), records,
    promotions: readPromotions(control, registry.value).promotions, cache: newCache(), caches: new Map() };
  scope.batches = registry.value.batches.filter(batch => assignsPlan(batch, planId)).map(batch => progressBatch(scope, batch));
  scope.assigned = new Map();
  for (const found of scope.batches) for (const space of workSpaces(found.batch)) for (const task of space.tasks) {
    remember(scope.assigned, taskText(task.key), () => []).push({ found, space, task });
  }
  return scope;
}

/** 작업 공간에서 그 Task의 기록이다: {task}, 또는 출처를 확인하거나 읽을 수 없는 사유 {code}다. held는 그 공간의 세션이 이 Task를 쥐고 있는지다. */
function spaceTask(scope, { found, space }, key) {
  const source = integrationSource(found.judge, space);
  if (source.code) return { code: source.code };
  const { task } = locateTask(path.join(source.project, '.memory'), key, remember(scope.caches, space.workspaceId, newCache));
  return task ? { task, held: sameTask(source.session, key) } : { code: 'task-unreadable' };
}

/** 기록이 적은 완료 커밋이다. 커밋 없는 완료나 형식이 다른 값이면 null이다. */
const recordedCommit = task => {
  const value = taskField(task, 'Progress', 'Commit Hash');
  return value !== null && oidText.test(value) ? value : null;
};
const sameCompletion = (receipt, revision, commit) => receipt !== null && receipt.revision === revision && receipt.commitOid === commit;

/** Task 하나의 작업 상태다: {state, reasons(코드들), local(작업 공간의 상태), commit, receipt(지금 완료의 수신 기록), last(가장 늦은 수신 기록)}. */
function workState(scope, task, places) {
  const [place] = places;
  const out = { state: 'open', reasons: [], local: null, commit: null, receipt: null, last: null };
  const settle = (state, ...reasons) => { out.reasons.push(...reasons); return { ...out, state }; };
  if (places.length > 1) return settle('unknown', 'already-assigned');
  if (place && !place.found.judge) return settle('unknown', place.found.reason);
  const worker = place?.space.role === 'worker', prepared = place?.space.state === 'prepared';
  out.last = place ? latestOf(place.found.judge, task.key) : null;
  if (!taskStatuses.includes(task.status)) return settle('unknown', 'status-unknown');
  const local = worker && prepared ? spaceTask(scope, place, task.key) : null;
  if (local?.task && taskStatuses.includes(local.task.status)) out.local = local.task.status;
  const localNew = out.local === 'done' && !sameCompletion(out.last, local.task.revision, recordedCommit(local.task));

  if (task.status === 'done') {
    const evidence = completionEvidence(scope.project, task);
    if (!evidence) return settle('unknown', 'evidence-missing');
    out.commit = evidence.commit;
    if (sameCompletion(out.last, task.revision, evidence.commit)) out.receipt = out.last;
    if (worker && !out.receipt) return settle('unknown', out.last ? 'receipt-mismatch' : 'receipt-missing');
    if (localNew) out.reasons.push('new-completion');
    if (out.receipt) {
      // 출처를 읽지 못하면 설계만 대조하지 못한 것이다. 완료는 루트에 받은 근거로 확인했다.
      const received = receivedResult(place.found.judge, task.key);
      if (received.code) out.reasons.push(received.code);
      else {
        const contract = rootContract(place.found.judge, task.key);
        if (contract?.hash !== received.value.contractHash) return settle('unknown', contract ? 'contract-changed' : 'contract-unreadable');
      }
    }
    return settle('done');
  }
  if (out.last) out.reasons.push('reopened');
  if (!local) return settle('open');
  if (local.code) return settle('unknown', local.code);
  if (out.local === null) return settle('unknown', 'status-unknown');
  if (!localNew) return settle('open');
  out.commit = recordedCommit(local.task);
  if (local.held) return settle('uncollected', 'session-active');
  let outbox;
  try { outbox = readOutbox(integrationSource(place.found.judge, place.space).control); }
  catch (caught) {
    if (unexpected(caught)) throw caught;
    return settle('uncollected', 'record-changed');
  }
  const recorded = outbox.some(({ value }) => sameTask(value.task, task.key) && value.revision === local.task.revision && value.commitOid === out.commit);
  return recorded ? settle('uncollected') : settle('uncollected', 'unrecorded');
}

/** 배정하지 않은, 끝나지 않은 Task가 통합할 변경을 만들지를 계약의 Workflow로 정한다. 정할 수 없으면 null이다. */
function plansCommit(task) {
  const commit = workflowRow(task, 'commit')?.applicability, implementation = workflowRow(task, 'implementation')?.applicability;
  if (commit === '해당 없음') return false;
  return implementation === '필수' && ['필수', '필요 시'].includes(commit) && commitPolicy(task) === 'auto' ? true : null;
}

/** Task 하나의 통합 상태다: {state, reasons({code,keys}들), needed(통합이 필요한지. 모르면 null), record(통합 기록), targets(들어간 커밋들), env}. */
function codeState(scope, task, places, work) {
  const [place] = places;
  const coded = list => list.map(item => typeof item === 'string' ? { code: item, keys: [] } : { code: item.code, keys: item.keys.map(taskKeyOf) });
  const settle = (state, needed, reasons = [], more = {}) => ({ state, needed, reasons: coded(reasons), record: null, targets: [], env: null, ...more });
  const unclear = reasons => settle('unknown', null, reasons.length ? reasons : ['integration-unclear']);
  /** 완료 커밋이 확인한 묶음의 통합 브랜치나 기준 브랜치에 있는지다. 있으면 그 문맥이다. */
  const holding = (envs, commit) => envs.find(env => isInside(env, commit)) ?? null;

  if (!place) {
    if (work.state === 'unknown') return unclear(work.reasons);
    if (work.state !== 'done') {
      const needed = plansCommit(task);
      return needed === null ? unclear([]) : needed ? settle('pending', true) : settle('not-required', false);
    }
    if (work.commit === null) return commitPolicy(task) === 'auto' ? settle('not-required', false) : unclear([]);
    const env = holding(scope.batches.filter(({ judge, reason }) => judge && !reason).map(({ judge }) => judge), work.commit);
    if (env) return settle('integrated', true, [], { targets: [work.commit], env });
    const broken = scope.batches.find(({ reason }) => reason)?.reason;
    return broken ? settle('unknown', true, [broken]) : settle('not-integrated', true);
  }
  if (places.length > 1 || !place.found.judge) return unclear(work.reasons);
  const { found: { judge, reason } } = place;
  const declared = typeof place.task.integrationRequired === 'boolean' ? place.task.integrationRequired : null;
  const committed = receiptsOf(judge, task.key).some(({ commitOid }) => commitOid !== null);
  if (work.state === 'unknown') {
    // 받은 결과가 없으면 통합되지 않은 것은 분명하다. 필요한지는 배정이 정한다.
    if (work.last === null && task.status !== 'done' && declared !== null) return declared ? settle('pending', true, work.reasons) : settle('not-required', false);
    return settle('unknown', committed || work.commit !== null || declared === true ? true : null, work.reasons);
  }
  if (!work.receipt) {
    // 받기 전에는 커밋이 있으면 필요하고, 없으면 배정이 정한다. 작업 브랜치에 남은 커밋은 받은 뒤의 심사가 본다.
    const needed = work.commit !== null || committed || declared;
    if (needed === null) return unclear([]);
    if (!needed) return settle('not-required', false);
    return settle(work.state === 'open' ? 'pending' : 'uncollected', true);
  }

  // 받은 결과다. 커밋 없는 완료여도 받지 않은 앞 완료의 커밋이 작업 브랜치에 남아 있을 수 있으므로, 통합할 것이 없는지는 심사가 정한다.
  const record = scope.records.get(work.receipt.resultId) ?? null;
  const open = openResult(judge, task.key);
  const bare = work.commit === null && !committed;
  if (open.state === 'not-required' && (bare || !reason)) {
    // 앞 완료의 커밋이 이미 들어갔으면 이 Task의 코드는 통합돼 있다. 통합 위치를 모르면 남은 커밋이 없다는 것만 안다.
    const targets = reason ? [] : ownCommits(judge, task.key).filter(commit => isInside(judge, commit));
    return targets.length ? settle('integrated', true, [], { record, targets, env: judge }) : settle('not-required', false, [], { record });
  }
  // 심사가 통합할 커밋을 찾았거나(확인받은 커밋 포함), 이미 통합했거나, 변경을 커밋하지 않은 완료면 필요하다. 아니면 심사에 필요한 것을 읽지 못한
  // 것이라 필요한지도 모른다.
  const has = code => open.reasons.some(item => item.code === code);
  const found = !bare || open.state === 'integrated' || open.target !== null || has('no-commit');
  if (reason) return settle('unknown', found ? true : null, [reason], { record });
  if (!found && !has('unapproved-commit')) return settle('unknown', null, open.reasons, { record });
  if (open.state === 'integrated') {
    return isInside(judge, record.candidateOid) ? settle('integrated', true, [], { record, targets: [record.targetOid ?? record.candidateOid], env: judge })
      : settle('unknown', true, ['position-changed'], { record });
  }
  return open.state ? settle(open.state, true, open.reasons, { record }) : settle(record?.state ?? 'queued', true, record?.reasons ?? [], { record });
}

const noteOf = code => ({ code, keys: [] });
const controlPath = (kind, resultId) => `.memory/worktrees/${kind}/${resultId}.json`;
const stampOrNull = value => stampText(value) ? value : null;

/** Task 하나의 행이다. needed는 집계에만 쓴다. */
function progressRow(scope, task) {
  const places = scope.assigned.get(taskText(task.key)) ?? [];
  const work = workState(scope, task, places);
  let code = null;
  if (scope.batches.length) {
    try { code = codeState(scope, task, places, work); }
    catch (caught) {
      // 이 Task의 커밋이나 이력을 Git이 읽지 못했다. 다른 Task는 이어서 센다.
      if (!resultFailure(caught)) throw caught;
      code = { state: 'unknown', needed: work.commit !== null ? true : null, reasons: [noteOf(caught.reason)], record: null, targets: [], env: null };
    }
  }
  const { record = null, targets = [], env = null } = code ?? {};
  return { needed: code?.needed ?? null, row: {
    key: taskKeyOf(task.key), path: shownPath(scope.memory, path.join(task.dir, 'task.md')), status: taskStatuses.includes(task.status) ? task.status : null,
    workspaceId: places.length === 1 ? places[0].space.workspaceId : null, localStatus: work.local,
    work: { state: work.state, reasons: [...new Set(work.reasons)].map(noteOf) }, integration: code && { state: code.state, reasons: code.reasons },
    promoted: code?.state === 'integrated' ? env.base !== null && targets.every(commit => holdsCommit(env, commit, env.base)) : null, commit: work.commit,
    evidence: { receipt: work.last && controlPath('receipts', work.last.resultId), receivedAt: work.last && stampOrNull(work.last.receivedAt),
      integration: record && controlPath('integrations', record.resultId), judgedAt: record && stampOrNull(record.updatedAt) },
  } };
}

/** 행들의 두 집계다. known이 false면 전체 수를 정할 수 없다. ambiguous는 어느 기록인지 정할 수 없는 키들이다. */
function countRows(found, known, ambiguous, managed) {
  const keysOf = pick => [...found.filter(pick).map(({ row }) => row.key), ...ambiguous].sort(keyOrder);
  const count = pick => found.filter(pick).length;
  return {
    work: { numerator: count(({ row }) => row.work.state === 'done'), denominator: known ? found.length : null,
      unknownKeys: keysOf(({ row }) => row.work.state === 'unknown') },
    integration: managed ? { numerator: count(({ row }) => row.integration.state === 'integrated'),
      denominator: known && found.every(({ needed }) => needed !== null) ? count(({ needed }) => needed) : null,
      unknownKeys: keysOf(({ row }) => row.integration.state === 'unknown') } : null,
  };
}

/** 공간 하나의 지금 위치와 다음 Task의 재개 판정이다. */
function spaceProgress(scope, found, space) {
  const { batch, judge, reason } = found, prepared = space.state === 'prepared';
  const out = { batchId: batch.batchId, workspaceId: space.workspaceId, role: space.role, path: space.path, branch: space.branch,
    state: spaceStates.includes(space.state) ? space.state : null, reasons: [], current: null, session: null,
    lastCollectedAt: null, next: null };
  const received = scope.receipts.filter(receipt => receipt.batchId === batch.batchId && receipt.workspaceId === space.workspaceId);
  if (received.length) out.lastCollectedAt = stampOrNull(latestReceipt(received).receivedAt);
  if (!judge) return { ...out, reasons: [noteOf(reason)] };
  if (!prepared) return out;
  const source = integrationSource(judge, space);
  if (source.code) return { ...out, reasons: [noteOf(source.code)] };
  const memory = path.join(source.project, '.memory');
  const cache = space.role === 'root' ? scope.cache : remember(scope.caches, space.workspaceId, newCache);
  const active = activeKeys(memory), session = readSession(source.control)?.record ?? null;
  if (active === null) out.reasons.push(noteOf('current-unreadable'));
  const { task: current } = active?.length ? locateTask(memory, active[0], cache) : {};
  if (current && isTaskKey(current.key) && taskStatuses.includes(current.status)) {
    out.current = { key: taskKeyOf(current.key), status: current.status, stage: resumeStage(current) };
  }
  if (session) out.session = { key: taskKeyOf(session.task), startedAt: stampOrNull(session.startedAt) };
  // 루트가 다시 연 Task는 이 공간의 기록이 옛 완료여도 끝난 것이 아니다.
  const finished = ({ key }) => locateTask(memory, key, cache).task?.status === 'done' &&
    !(space.role === 'worker' && latestOf(judge, key) && ['pending', 'in_progress', 'blocked'].includes(locateTask(scope.memory, key, scope.cache).task?.status));
  const next = orderedTasks(space).find(task => !finished(task));
  if (next) {
    const { key } = next, { result } = readiness(['readiness', source.project, key.planId, key.phaseId, key.taskId, 'start']);
    out.next = { key: taskKeyOf(key), ...result };
  }
  return out;
}

/** 한 번 읽어 만든 결과다. */
function readProgress(project, control, rootId, planId) {
  const scope = progressScope(project, control, rootId, planId), managed = scope.batches.length > 0;
  const { file, phases, issues, known } = planTasks(scope.memory, planId, scope.cache);
  const counted = phases.map(phase => ({ phase, found: phase.tasks.map(task => progressRow(scope, task)) }));
  const all = counted.flatMap(({ found }) => found);
  return {
    generation: scope.registry.value.generation,
    plan: { planId, path: shownPath(scope.memory, file), ...countRows(all, known, phases.flatMap(phase => phase.ambiguous), managed) },
    phases: counted.map(({ phase, found }) => ({ phaseId: phase.phaseId, path: shownPath(scope.memory, phase.file),
      ...countRows(found, phase.known, phase.ambiguous, managed) })),
    tasks: all.map(({ row }) => row),
    spaces: scope.batches.flatMap(found => workSpaces(found.batch).filter(space => space.tasks.some(task => task.key.planId === planId))
      .map(space => spaceProgress(scope, found, space))),
    batches: scope.batches.map(({ batch, space, judge, reason }) => {
      const live = livePromotion(scope, batch.batchId);
      return { batchId: batch.batchId, baseRef: judge ? batch.baseRef : null, integrationBranch: space?.branch ?? null, integrationOid: judge?.tip ?? null,
        reasons: reason ? [noteOf(reason)] : [], promotion: live && { attempt: live.attempt, state: live.state } };
    }),
    issues,
  };
}

/**
 * 루트에서 Plan 하나의 작업 완료율과 코드 통합률을 쓰기 없이 센다(worktrees.md의 Progress).
 * @param {string[]} args ['progress', 루트 프로젝트 절대 경로, Plan ID]
 * @param {{onStep?:(name:string)=>void}} [hooks] 테스트가 읽는 도중의 변경을 만들려고 넘기는 콜백이다.
 */
export function progress(args, hooks = {}) {
  const empty = { observedAt: null, generation: null, plan: null, phases: [], tasks: [], spaces: [], batches: [], issues: [] };
  const finish = (status, reasons = [], found = {}) => ({ exit: progressExit[status] ?? 2, result: { status, reasons, ...empty, ...found } });
  try {
    const planId = args[2];
    if (analysisUsage(args, 'progress') || relativeParts(planId)?.length !== 1) throw broken('usage');
    const project = projectPath(args[1]), control = controlFolder(project);
    if (!control) return finish('not-managed');
    const { exit, result: { mode, rootId, reason } } = inspect(['inspect', project]);
    if (exit !== 0) throw exit === 1 ? blocked(reason) : broken(reason);
    if (mode !== 'root') throw blocked('not-root');
    for (let left = 2; left > 0; left--) {
      const before = progressMark(project, control, rootId, planId);
      let found = null, failure = null;
      try { found = readProgress(project, control, rootId, planId); }
      catch (caught) {
        if (unexpected(caught) && !(caught instanceof Hold)) throw caught;
        failure = caught;
      }
      hooks.onStep?.('read');
      // 다른 명령이 쓰는 도중에 읽었으면 판독 오류도 그 때문일 수 있다. 그동안 바뀌지 않았을 때만 그 오류로 멈춘다.
      if (progressMark(project, control, rootId, planId) !== before) continue;
      if (failure) throw failure;
      return finish('listed', [], { observedAt: stampOf(new Date()), ...found });
    }
    return finish('changed', ['changed']);
  } catch (caught) {
    const outcome = caught instanceof Hold ? (caught.status === 'blocked' ? blocked : broken)(caught.reasons[0]) : outcomeOf(caught);
    return finish(outcome.status === 'error' ? 'error' : 'blocked', [outcome.reason]);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 관리 루트의 정리 후보 조회(worktrees.md의 Retention). 번호·지문은 점검 결과이고 삭제 권한이 아니다.
// 사용법: node worktrees.mjs preview <관리 루트 절대 경로> [<batchId>]

const retentionMark = stat => stat && [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
/** 읽은 경로의 교체·변경과 새로 생긴 잠금을 마지막에 다시 본다. 경로와 파일명은 지문 안에서만 쓴다. */
function retentionWatch() {
  const seen = new Map();
  const mark = retentionMark;
  const observe = file => {
    const stat = lstat(file, { bigint: true });
    const value = mark(stat);
    if (seen.has(file) && seen.get(file) !== value) throw blocked('changed');
    seen.set(file, value);
    return stat;
  };
  return {
    observe,
    entries: () => [...seen],
    snapshot: () => hashOf([...seen]),
    unchanged() {
      for (const [file, value] of seen) {
        if (value !== mark(lstat(file, { bigint: true }))) return false;
      }
      return true;
    },
  };
}

/** 연결 파일이나 신원 기록을 열기 전에 마운트와 Windows 재분석 지점을 거른다. */
function retentionBoundary(dir) {
  rejectLinks(dir);
  let attributes;
  try { attributes = treeAttributes(dir); }
  catch { throw blocked('boundary-unknown'); }
  if (attributes && (!Object.hasOwn(attributes, dir) || Object.values(attributes).some(flags => flags & 1024))) {
    throw blocked('link-or-mount');
  }
  return attributes;
}

/** 실제 디렉터리를 한 번 순회한다. ignore 규칙에 가려진 항목도 빼지 않는다. 이름이 손실되면 그 경로를 열지 않는다. */
function retentionTree(dir, watch, attributes) {
  rejectLinks(dir);
  const files = new Map(), folders = new Set(), device = watch.observe(dir)?.dev;
  const queue = [''];
  let size = 0n;
  for (const relative of queue) {
    const current = relative ? path.join(dir, relative) : dir;
    const stat = watch.observe(current);
    if (!stat?.isDirectory() || !stat.ino || stat.dev !== device || !isCanonical(current)) throw blocked('path-changed');
    const names = fs.readdirSync(current, { encoding: 'buffer' }).map(name => strictText.decode(name)).sort();
    if (names.includes('HEAD') && names.includes('objects') && names.includes('refs')) throw blocked('nested-repository');
    for (const name of names) {
      const key = relative ? relative + '/' + name : name;
      const file = path.join(current, name);
      if (attributes && (!Object.hasOwn(attributes, file) || (attributes[file] & 1024))) throw blocked('link-or-mount');
      const item = watch.observe(file);
      if (!item || !item.ino || item.dev !== device || item.isSymbolicLink()) throw blocked('link-or-mount');
      if (samePath(name, '.git') && (key !== '.git' || !item.isFile())) throw blocked('nested-repository');
      if (item.isDirectory()) {
        folders.add(key);
        queue.push(key);
      } else {
        if (!item.isFile() || item.nlink < 1n) throw blocked('file-unknown');
        files.set(key, item);
        if (item.nlink === 1n) size += item.size;
      }
      if (files.size + folders.size > 250000 || size > BigInt(Number.MAX_SAFE_INTEGER)) throw blocked('size-limit');
    }
  }
  return { files, folders, estimateBytes: Number(size) };
}

/** Git 변환 필터를 실행하지 않고 실제 바이트가 index의 일반 파일 blob과 같은지 확인한다. */
function retainedBlob(file, stat, oid) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFile(stat, fs.fstatSync(fd, { bigint: true }))) return false;
    const hash = createHash(oid.length === 40 ? 'sha1' : 'sha256').update('blob ' + stat.size + '\0');
    const buffer = Buffer.allocUnsafe(65536);
    let left = stat.size;
    while (left > 0n) {
      const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(left)), null);
      if (!n) return false;
      hash.update(buffer.subarray(0, n));
      left -= BigInt(n);
    }
    return hash.digest('hex') === oid && sameFile(stat, fs.fstatSync(fd, { bigint: true }));
  } finally { fs.closeSync(fd); }
}

/** Git이 숨기는 항목과 별개로 전수 목록의 모든 경로를 소유가 확인된 경로와 대조한다. */
function retentionFiles(place, allowed, reasons) {
  const { project, tree, head } = place;
  const tracked = git(project, ['ls-files', '--stage', '-v', '-z']);
  const committed = git(project, ['ls-tree', '-r', '-z', '--full-tree', head]);
  if ([tracked, committed].some(out => out.status !== 0 || out.hasDiagnostics)) throw blocked('git-error');
  const entries = tracked.stdout.split('\0'), blobs = committed.stdout.split('\0');
  if (entries.pop() !== '' || blobs.pop() !== '' || entries.length !== blobs.length) throw blocked('index-changed');
  const expected = new Set(['.git']);
  for (const [i, line] of entries.entries()) {
    const match = /^H (100644|100755) ([0-9a-f]+) 0\t([\s\S]+)$/.exec(line);
    if (!match) throw blocked('index-unsafe');
    const [, mode, oid, name] = match;
    if (!oidText.test(oid) || blobs[i] !== mode + ' blob ' + oid + '\t' + name) throw blocked('index-changed');
    if (memoryName.test(name.split('/')[0])) throw blocked('tracked-memory');
    expected.add(name);
    const stat = tree.files.get(name);
    if (!stat || (process.platform !== 'win32' && Boolean(stat.mode & 0o100n) !== (mode === '100755')) ||
        !retainedBlob(path.join(project, name), stat, oid)) reasons.add('tracked-changed');
  }
  for (const name of allowed) expected.add('.memory/' + name);
  const dirs = new Set();
  for (const name of expected) {
    for (let parent = path.posix.dirname(name); parent !== '.' && !dirs.has(parent); parent = path.posix.dirname(parent)) dirs.add(parent);
  }
  for (const name of tree.folders) if (!dirs.has(name)) reasons.add('unknown-directory');
  const extra = [];
  for (const [name, stat] of tree.files) {
    if (name.startsWith('.memory/')) {
      if (!expected.has(name) || stat.nlink !== 1n) reasons.add('memory-unpreserved');
    } else if (!expected.has(name)) extra.push(name);
  }
  if (extra.length) {
    const result = git(project, ['check-ignore', '-z', '--stdin'], Buffer.from(extra.join('\0') + '\0'));
    if (![0, 1].includes(result.status) || result.hasDiagnostics) throw blocked('ignore-unknown');
    const ignored = new Set(result.stdout.split('\0').filter(Boolean));
    if (ignored.size) reasons.add('ignored-files');
    if (extra.some(name => !ignored.has(name))) reasons.add('untracked-files');
  }
}

/** 잠금은 소유자가 이미 끝난 것처럼 보여도 복구 전까지 보존한다. own은 정리가 스스로 잡은 루트 잠금이다. */
function retentionControl(control, workspaceId, watch, role, own = null) {
  rejectLinks(control);
  if (!watch.observe(control)?.isDirectory()) throw blocked('control-unreadable');
  if (own) checkOwn(own);
  const mine = own ? ['writer.lock', ...own.markers.map(file => path.basename(file))] : [];
  const names = fs.readdirSync(control).filter(name => !mine.includes(name));
  if (names.some(name => name === 'writer.lock' || name.startsWith('takeover-'))) throw blocked('writer-lock');
  if (watch.observe(path.join(control, 'session.json'))) throw blocked('session-active');
  for (const name of ['journal.json', 'applied.json']) watch.observe(path.join(control, name));
  const journal = readJournal(control);
  if (journal && (journal.step !== 'done' || journal.workspaceId !== workspaceId)) throw blocked('journal-conflict');
  const ledger = readLedger(control);
  // 세션을 시작하거나 세션 안에서 기록한 직후라면 파일 유실이 곧 정상 종료는 아니다.
  const sessions = journal?.targets.filter(item => item.path === 'worktrees/session.json') ?? [];
  const ended = sessions.length === 1 && isDigest(sessions[0].before) && sessions[0].after === null;
  if ((!journal && ledger) || journal?.kind === 'session-start' || journal?.kind === 'task' ||
      (journal?.kind === 'session-end' ? !ended : sessions.length !== 0)) throw blocked('session-unknown');
  // worker에서는 cleanup 등 다른 요청도 세션 도중 journal을 바꾼다. 원장에 요청 종류가 없으므로 마지막 종료와 일치해야 한다.
  if (role === 'worker' && (journal || ledger)) {
    const applied = journal?.targets.filter(item => item.path === 'worktrees/applied.json');
    if (journal?.kind !== 'session-end' || !ledger || applied.length !== 1 || applied[0].after !== ledger.digest ||
        ledger.value.operations.at(-1)?.operationId !== journal.operationId) throw blocked('session-unknown');
  }
}

/** Git이 분할 index 파일의 시각을 갱신하기 전에 멈춘다. Git 관리 영역은 용량에 넣지 않는다. */
function retentionAdmin(location, watch) {
  const { gitDir, commonDir } = location;
  rejectLinks(gitDir);
  if (fs.readdirSync(gitDir).some(name => name.startsWith('sharedindex.'))) throw blocked('split-index');
  if (gitDir !== commonDir && !watch.observe(path.join(gitDir, 'index'))?.isFile()) throw blocked('index-unsafe');
  for (const name of [...unfinishedMarks, 'locked', 'HEAD.lock', 'config.lock', 'AUTO_MERGE', 'MERGE_AUTOSTASH']) {
    if (watch.observe(path.join(gitDir, name))) throw blocked('git-busy');
  }
  for (const name of ['packed-refs.lock', 'config.lock']) if (watch.observe(path.join(commonDir, name))) throw blocked('git-busy');
  for (const name of ['shallow', 'info/grafts']) if (watch.observe(path.join(commonDir, name))) throw blocked('history-uncertain');
  for (const name of ['HEAD', 'index', 'gitdir', 'commondir']) {
    const stat = watch.observe(path.join(gitDir, name));
    if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw blocked('git-identity');
  }
}

function retentionPlace(ctx, batch, space, row, watch) {
  const project = space.path, memory = path.join(project, '.memory'), control = path.join(memory, 'worktrees');
  const entries = ctx.entries.filter(entry => entry.path === project);
  if (entries.length !== 1) throw blocked('workspace-not-listed');
  const [{ head, branch }] = entries;
  if (branch !== space.branch || !oidShape(head)) throw blocked('branch-changed');
  if (ctx.entries.some(entry => entry.path !== project && entry.branch === branch)) throw blocked('branch-in-use');
  if (watch.observe(path.join(ctx.registry.value.commonDir, headsRef + branch + '.lock'))) throw blocked('git-busy');
  rejectLinks(project);
  if (!watch.observe(project)?.isDirectory()) throw blocked('path-changed');
  const attributes = retentionBoundary(project);
  if (!watch.observe(path.join(project, '.git'))?.isFile()) throw blocked('path-changed');
  // Git이 다른 저장소의 연결을 열기 전에 양쪽 관리 경로를 먼저 대조한다.
  const commonDir = ctx.registry.value.commonDir, link = adminText(path.join(project, '.git'));
  const gitDir = link?.startsWith('gitdir: ') ? nativeSeparators(link.slice(8)) : null;
  if (!gitDir || !nativeAbsolute(gitDir) || path.dirname(gitDir) !== path.join(commonDir, 'worktrees')) throw blocked('git-identity');
  rejectLinks(gitDir);
  if (!ownsAdmin(project, { gitDir, commonDir }, ctx.entries.map(item => item.path))) throw blocked('git-identity');
  const location = candidateLocation(project, commonDir);
  if (location.gitDir !== gitDir) throw blocked('git-identity');
  ctx.admins.set(space.workspaceId, gitDir);
  retentionAdmin(location, watch);
  // 다른 루트의 index는 조사하지 않는다. inspect가 루트로 올라가기 전에 예상 신원을 확인한다.
  const bad = () => blocked('identity-mismatch');
  const identityFile = targetPath(project, '.memory/worktrees/identity.json', bad);
  if (!readPlain(identityFile, recordLimit, bad)?.equals(seedIdentity(ctx, batch, space))) throw bad();
  const identity = inspect(['inspect', project]);
  if (identity.exit !== 0 || identity.result.mode !== space.role || identity.result.workspaceId !== space.workspaceId ||
      identity.result.rootId !== ctx.rootId || identity.detail.batchId !== batch.batchId) throw blocked('identity-mismatch');
  if (commitOf(project, 'HEAD') !== head || commitOf(ctx.project, headsRef + branch) !== head) throw blocked('branch-changed');
  Object.assign(row, { path: project, branch, head });
  const tree = retentionTree(project, watch, attributes);
  if (tree.files.get('.git')?.nlink !== 1n) throw blocked('git-identity');
  row.estimateBytes = tree.estimateBytes;
  retentionControl(control, space.workspaceId, watch, space.role);
  for (const name of tree.files.keys()) if (name.endsWith('/work/commit-intent.json')) throw blocked('intent-open');
  return { project, memory, control, head, tree, space, root: false, rootId: ctx.rootId, batchId: batch.batchId,
    workspaceId: space.workspaceId, baseOid: batch.baseOid };
}

/** 승인한 때의 배정과 일회용 정리 동의는 별개다. 확인할 수 없는 경로·동의는 보고로 옮기지 않는다. */
function retentionAssignment(ctx, batch) {
  if (!approvalShape(batch.approval)) throw blocked('approval-mismatch');
  provisionBatch(ctx.registry.value, { batchId: batch.batchId, fingerprint: batch.approval.fingerprint }, ctx.rootId);
  const integrations = batch.spaces.filter(space => space.role === 'integration');
  if (integrations.length !== 1 || integrations[0].workspaceId !== integrationId(batch.batchId)) throw blocked('assignment-unreadable');
  for (const space of batch.spaces) {
    const { disposable, autoRemove, cleanupApproval: consent } = space;
    if (typeof disposable !== 'boolean' || typeof autoRemove !== 'boolean' || !spaceStates.includes(space.state) ||
        !tasksReadable(space) || hiddenText.test(space.path) || hiddenText.test(space.branch) || hasSecret(space.path) || hasSecret(space.branch)) {
      throw blocked('assignment-unreadable');
    }
    if (autoRemove ? !disposable || space.role === 'root' || !plainObject(consent) || !exactKeys(consent, cleanupKeys) ||
        !evidenceText(consent.evidence) || !stampText(consent.checkedAt) || consent.evidence === batch.approval.evidence : consent !== null) {
      throw blocked('approval-mismatch');
    }
    if (ctx.spaces.some(other => other !== space && branchOverlap(other.branch, space.branch)) ||
        batch.baseRef === headsRef + space.branch || space.tasks.some((task, i) => task.order !== i + 1)) throw blocked('assignment-changed');
    if (space.role !== 'root' && [ctx.project, ...ctx.spaces.filter(other => other !== space).map(other => other.path)]
      .some(other => nativeOverlap(space.path, other))) throw blocked('path-overlap');
  }
  return integrations[0];
}

/** 이미 루트로 옮긴 이력의 번호와 본문을 모두 대조한다. 출처 줄만 남은 기록은 근거가 아니다. */
function retentionHistory(ctx, place, built, receipt, accepted) {
  const { events } = built.record;
  if (events.length !== receipt.events.length) throw blocked('history-mismatch');
  events.forEach((event, index) => {
    const item = receipt.events[index], lines = built.blocks.get(event);
    const root = ctx.history.get(item.rootRecord);
    if (item.sha256 !== event.sha256 || item.date !== event.date || item.record !== event.record ||
        !root || root.title !== event.title) throw blocked('history-mismatch');
    if (place.root) {
      if (blockDigest(root.lines) !== event.sha256) throw blocked('history-mismatch');
    } else {
      const from = collectedFrom(place.workspaceId, event);
      const body = parseHistoryBody(['title: ' + event.title, ...lines.slice(1), from, ''].join('\n'), new Date(receipt.receivedAt));
      const expected = ['## [기록 ' + item.rootRecord + '] ' + event.title, '', ...body.record];
      if (blockDigest(root.lines) !== blockDigest(expected)) throw blocked('history-mismatch');
    }
    accepted.add(event.date + '/' + event.sha256);
  });
}

/** history의 머리말이나 다른 기록에 남은 개인 메모도 보존한다. */
function retainedEvents(place, accepted, allowed) {
  for (const { name, text } of historyTexts(place.memory, () => blocked('history-unreadable'))) {
    const blocks = historyBlocks(text), date = name.slice(0, 10);
    const lines = text.split('\n');
    const heading = lines.slice(0, lines.findIndex(line => historyRecordTitle.test(line))).join('\n').trim();
    if (!blocks.length || heading !== '# ' + date) throw blocked('history-unpreserved');
    for (const block of blocks) {
      if (!accepted.delete(date + '/' + blockDigest(block.lines))) throw blocked('history-unpreserved');
    }
    allowed.add('history/' + name);
  }
  if (accepted.size) throw blocked('history-mismatch');
}

/** 최신 완료를 출처에서 다시 만들고 루트의 수신 파일·실행 근거를 출처와 독립적으로 검사한다. */
function retentionTask(ctx, place, key, outbox, accepted, allowed) {
  const { task } = locateTask(ctx.memory, key, ctx.cache);
  if (!task || task.status !== 'done') throw blocked('task-open');
  const work = path.join(task.dir, 'work');
  const workStat = ctx.watch.observe(work);
  if (workStat && (!workStat.isDirectory() || !isCanonical(work) || ctx.watch.observe(path.join(work, 'commit-intent.json')))) {
    throw blocked('intent-open');
  }
  const receipts = ctx.receipts.filter(item => sameTask(item.task, key));
  if (!receipts.length || receipts.some(item => item.rootId !== ctx.rootId || item.batchId !== place.batchId ||
      item.workspaceId !== place.workspaceId || !stampText(item.receivedAt))) throw blocked('receipt-missing');
  const latest = latestReceipt(receipts);
  const built = buildResult(place, key);
  if (built.reasons.length) throw blocked(built.reasons[0]);
  const { record } = built;
  if (outboxVerdict(outbox, built) !== 'same' || latest.resultId !== record.resultId || latest.result !== digest(built.bytes) ||
      latest.revision !== record.revision || latest.commitOid !== record.commitOid) throw blocked('result-pending');
  const file = path.join(task.dir, 'task.md');
  const folder = path.relative(ctx.memory, task.dir).split(path.sep).join('/');
  const local = locateTask(place.memory, key, newCache()).task;
  if (!local || path.relative(place.memory, local.dir).split(path.sep).join('/') !== folder ||
      task.revision !== record.revision || completionEvidence(ctx.project, task)?.commit !== record.commitOid ||
      hashOf(contractValue(ctx.memory, task, ctx.cache)) !== record.contractHash) throw blocked('completion-mismatch');
  if (latest.files.length !== record.files.length) throw blocked('evidence-missing');
  record.files.forEach((src, i) => {
    const dst = latest.files[i], pathInMemory = folder + '/' + src.path;
    if (dst.path !== src.path || dst.source !== src.sha256 || src.path !== 'task.md' && dst.sha256 !== dst.source) {
      throw blocked('receipt-mismatch');
    }
    const bad = () => blocked('evidence-missing');
    const target = targetPath(ctx.memory, pathInMemory, bad);
    const stat = ctx.watch.observe(target);
    if (!stat?.isFile() || !stat.ino) throw bad();
    if (!place.root) {
      const source = place.tree.files.get('.memory/' + pathInMemory);
      if (!source || sameEntry(stat, source)) throw blocked('copy-not-independent');
    }
    if (stat.nlink !== 1n || contentDigest(target, bad) !== dst.sha256) throw bad();
    allowed.add(pathInMemory);
  });
  const citations = evidenceList(task);
  const copies = new Map(latest.files.map(item => [item.path, item.sha256]));
  if (citations.issues.length || citations.files.some(item => copies.get(item.path) !== item.sha256) ||
      copies.get('task.md') !== task.recordSHA256 || !recordCheckPasses(file, task.recordSHA256)) {
    throw blocked('evidence-missing');
  }
  retentionHistory(ctx, place, built, latest, accepted);
  if (record.integrationRequired && record.commitOid === null) throw blocked('no-commit');
  return latest;
}

/** 자유 메모·보류 줄은 자동으로 버릴 수 없다. 비활성 위치와 이관된 마지막 완료에서 다시 만들 수 있는 줄만 인정한다. */
function retainedCurrent(ctx, space, text) {
  if (!text) return false;
  const last = orderedTasks(space).at(-1).key;
  const task = locateTask(ctx.memory, last, ctx.cache).task;
  const folder = './' + path.relative(ctx.memory, task.dir).split(path.sep).map(linkPart).join('/');
  const plan = './' + path.relative(ctx.memory, ctx.cache.plans.get(last.planId)).split(path.sep).map(linkPart).join('/');
  const phase = folder.slice(0, folder.lastIndexOf('/')) + '/phase.md';
  const commit = recordedCommit(task);
  const values = new Map([
    ['Active Plan', ['없음', '[' + last.planId + '](' + plan + ')']],
    ['Active Phase', ['없음', '[' + last.phaseId + '](' + phase + ')']],
    ['Active Task', ['없음']], ['Active Stage', ['없음', '- 없음']],
    ['Status', ['- Task Status: 없음', '- Blocker: 없음', '- Commit Policy: ' + commitPolicy(task)]],
    ['Last Completed Task', ['없음', '- Plan: ' + last.planId, '- Task: [' + last.taskId + '](' + folder + '/task.md)',
      '- Commit: ' + (commit ?? '변경 없음'), '- Evidence: [완료](' + folder + '/task.md#completion-check)']],
    ['Next Step', ['없음', '이 공간에 남은 작업이 없다.']],
  ]);
  const lines = text.trimEnd().split('\n').filter(Boolean);
  if (lines.shift() !== '# Current Context') return false;
  let section = null, idle = false;
  for (const line of lines) {
    if (line.startsWith('## ')) {
      section = line.slice(3);
      if (!values.has(section)) return false;
    } else {
      if (!values.get(section)?.includes(line)) return false;
      if (section === 'Active Task') idle = true;
    }
  }
  return idle;
}

/** 준비 사본으로 인정할 경로는 지금 승인한 Task에서 다시 구한다. seed 자체에 임의 경로를 보태도 허용하지 않는다. */
function retainedSeed(ctx, batch, place, allowed) {
  const { space, memory, control } = place;
  const expected = buildSeed(ctx, batch, space);
  const bad = () => blocked('seed-mismatch');
  const seed = readSeed(control, place);
  const raw = readPlain(path.join(control, 'seed.json'), recordLimit, bad);
  const recorded = JSON.parse(raw), current = JSON.parse(expected.get('worktrees/seed.json'));
  if (recorded.baseOid !== batch.baseOid || JSON.stringify(recorded.tasks) !== JSON.stringify(current.tasks) ||
      recorded.files.length !== seed.size) throw bad();
  allowed.add('worktrees/seed.json');
  for (const [name, stamp] of seed) {
    if (!expected.has(name) || name.startsWith('worktrees/') || name === 'current.md') throw bad();
    if (allowed.has(name)) continue;
    const bytes = readPlain(targetPath(memory, name, bad), sourceLimit, bad);
    if (!bytes || digest(bytes) !== stamp) throw bad();
    // 수집이 집계를 바꾼 Plan·Phase는 준비 때의 사본이다. 그 밖의 사본은 지금도 루트에 같게 남아 있어야 한다.
    if (!name.startsWith('plans/') && !name.endsWith('/phase.md') && !expected.get(name).equals(bytes)) throw bad();
    allowed.add(name);
  }
  const text = readSource(path.join(memory, 'current.md'), taskFileLimit);
  if (!retainedCurrent(ctx, space, text)) throw blocked('current-unpreserved');
  allowed.add('current.md');
}

/** 관리 파일과 확인된 사본 외의 자료는 retentionFiles에서 하나도 빼지 않고 보류한다. */
function retainedMemory(ctx, batch, place, allowed) {
  const { space, memory } = place;
  const bad = () => blocked('memory-unpreserved');
  const fixed = space.role === 'integration' ? integrationSeed(ctx, batch, space)
    : new Map([['worktrees/identity.json', seedIdentity(ctx, batch, space)]]);
  for (const [name, bytes] of fixed) {
    if (!readPlain(targetPath(memory, name, bad), recordLimit, bad)?.equals(bytes)) throw bad();
    allowed.add(name);
  }
  if (space.role === 'integration') return;
  for (const name of ['journal.json', 'applied.json']) allowed.add('worktrees/' + name);
  retainedSeed(ctx, batch, place, allowed);
}

/** 검증 파일은 루트에서 지문까지 다시 본다. 기록에 쓰인 경로를 임의 파일명으로 사용하지 않는다. */
function retentionEvidence(ctx, evidence, expected) {
  const bad = () => blocked('verification-missing');
  if (!evidence || evidence.path !== expected) throw bad();
  const file = targetPath(ctx.memory, expected, bad);
  const stat = ctx.watch.observe(file);
  if (!stat?.isFile() || stat.nlink !== 1n || !stat.size || !evidenceIntact(ctx, { evidence })) throw bad();
}

/** 반영 시점의 승인표, 전체 검증과 실제 기준 이력을 대조한다. 모든 객체 ID는 Git에 넘기기 전 전체 길이를 확인한다. */
function retainedPromotion(ctx, batch, record, base) {
  const { results, candidateOid, integrationOid, approval, applied, checks } = record;
  const bad = () => blocked('promotion-mismatch');
  const holders = ctx.entries.filter(item => item.path && headsRef + item.branch === batch.baseRef);
  if (record.baseRef !== batch.baseRef || record.reasons.length || verdictOf(checks) !== 'passed' ||
      Date.parse(approval.checkedAt) < Date.parse(record.verifiedAt) ||
      ![null, ctx.project, ...holders.map(entry => entry.path)].some(p => promotionFingerprint(ctx.rootId, record, p) === approval.fingerprint)) throw bad();
  const tasks = results.map(({ key, resultId, commits }) => {
    const received = ctx.receipts.find(item => item.resultId === resultId);
    if (received?.batchId !== batch.batchId || !sameTask(received.task, key) ||
        !commits.every(oid => retainedAncestor(ctx, oid, integrationOid))) throw bad();
    return { key, state: 'included', criteria: requiredCriteria(ctx, key) };
  });
  if (missingChecks(tasks, checks).length || !retainedAncestor(ctx, record.baseOid, candidateOid) ||
      !retainedAncestor(ctx, integrationOid, candidateOid) || !retainedAncestor(ctx, candidateOid, applied.oid) ||
      !retainedAncestor(ctx, applied.oid, base)) throw bad();
  retentionEvidence(ctx, record.evidence, promotionEvidence(record.attempt));
}

function retainedAncestor(ctx, oid, tip) {
  if (!oidShape(oid) || !oidShape(tip) || oid.length !== ctx.oidLength || tip.length !== ctx.oidLength) return false;
  return remember(ctx.ancestry, oid + ':' + tip, () => containsCommit(ctx.project, oid, tip));
}

/**
 * 기록의 최종 통합 위치와 실제 참조를 구분한다. 통합·반영이 열린 동안에는 묶음 전체를 보류한다. ctx.only(루트의 참여 종료)면 다른 공간의 진행을
 * 기다리지 않는다. 열린 통합·반영과 아직 반영하지 않은 통합 위치를 보류하지 않고, 루트가 맡은 Task의 통합·반영은 retainedWork가 확인한다.
 */
function retainedIntegration(ctx, batch, integration) {
  checkBase(ctx.project, batch);
  if (ctx.watch.observe(path.join(ctx.registry.value.commonDir, batch.baseRef + '.lock'))) throw blocked('git-busy');
  const base = commitOf(ctx.project, batch.baseRef);
  const records = [...ctx.records.values()].filter(item => item.batchId === batch.batchId);
  if (!ctx.only && (livePromotion(ctx, batch.batchId) || records.some(isOpen))) throw blocked('attempt-active');
  if (!ctx.only && records.some(item => item.state !== 'integrated' && !ctx.receipts.some(receipt => receipt.resultId === item.resultId))) {
    throw blocked('integration-pending');
  }
  const integrated = records.filter(item => item.state === 'integrated');
  const tip = integrationPosition(batch, ctx.records);
  if (integrated.length || integration.state === 'prepared') {
    if (commitOf(ctx.project, headsRef + integration.branch) !== tip) throw blocked('position-changed');
    if (!ctx.only && !retainedAncestor(ctx, tip, base)) throw blocked('not-promoted');
  }
  for (const record of integrated) {
    const { attempt, candidateOid, targetOid, previousOid } = record;
    const received = ctx.receipts.find(item => item.resultId === record.resultId);
    if (!received) throw blocked('receipt-missing');
    if (attempt?.verdict !== 'passed' || attempt.candidateOid !== candidateOid || record.reasons.length ||
        received.batchId !== batch.batchId || !sameTask(received.task, record.task) ||
        !retainedAncestor(ctx, previousOid, candidateOid) || !retainedAncestor(ctx, targetOid, candidateOid) ||
        !retainedAncestor(ctx, candidateOid, tip)) throw blocked('integration-mismatch');
    retentionEvidence(ctx, record.evidence, 'worktrees/integrations/evidence/' + attempt.id + '.md');
  }
  const promotions = [...ctx.promotions.values()].filter(item => item.batchId === batch.batchId && item.state === 'applied');
  for (const record of promotions) retainedPromotion(ctx, batch, record, base);
  if (!ctx.only && integrated.length && !promotions.some(record => record.integrationOid === tip)) throw blocked('promotion-missing');
  return { base, tip, integrated, promotions };
}

/** 1개 Task의 커밋과 함께 확인받은 앞 커밋도 실제로 통합·반영됐어야 한다. */
function retainedWork(ctx, batch, place, integration, allowed) {
  const outbox = readOutbox(place.control), accepted = new Set(), known = new Map();
  const { space } = place;
  for (const { key } of orderedTasks(space)) {
    const latest = retentionTask(ctx, place, key, outbox, accepted, allowed);
    const receipts = ctx.receipts.filter(row => sameTask(row.task, key));
    for (const item of receipts) {
      if (!outbox.some(out => out.value.resultId === item.resultId && digest(out.bytes) === item.result)) throw blocked('result-pending');
      const record = ctx.records.get(item.resultId);
      if (record && record.state !== 'integrated') throw blocked('integration-pending');
      if (item.commitOid) known.set(item.commitOid, key);
      for (const oid of record?.confirmed?.commits ?? []) known.set(oid, key);
    }
    if (latest.commitOid && !integration.integrated.some(record => record.resultId === latest.resultId)) throw blocked('integration-missing');
  }
  for (const [oid, key] of known) {
    if (!retainedAncestor(ctx, oid, integration.tip) || !retainedAncestor(ctx, oid, integration.base) ||
        !integration.promotions.some(record => record.results.some(item => sameTask(item.key, key) && item.commits.includes(oid)))) {
      throw blocked('not-promoted');
    }
  }
  if (place.root) return;
  for (const out of outbox) {
    if (!space.tasks.some(item => sameTask(item.key, out.value.task)) ||
        !ctx.receipts.some(item => item.resultId === out.value.resultId && item.workspaceId === space.workspaceId)) throw blocked('result-pending');
    allowed.add('worktrees/outbox/' + out.name);
  }
  retainedEvents(place, accepted, allowed);
  if (!retainedAncestor(ctx, batch.baseOid, place.head) || !retainedAncestor(ctx, place.head, integration.base) ||
      [...commitsBeyond(ctx, place.head, batch.baseOid)].some(oid => !known.has(oid))) throw blocked('extra-commit');
}

/** 외부 기록이나 예외의 본문은 결과로 내보내지 않는다. */
function retentionReason(error) {
  if (error instanceof Hold) return error.reasons[0] ?? 'unknown';
  if (error instanceof BatchHold) return error.reasons[0]?.code ?? 'batch-unknown';
  return error instanceof Outcome || error instanceof Stop ? error.reason : 'inspection-failed';
}

/** 이미 제거했거나 참여를 끝낸 공간의 Task가 루트의 기록만으로도 끝났는지다. 다시 열렸거나 결과 사본이 없으면 통합 공간이 더 필요할 수 있다. */
function retainedRemoval(ctx, batch, space) {
  return orderedTasks(space).every(({ key }) => {
    const receipts = ctx.receipts.filter(item => item.batchId === batch.batchId && item.workspaceId === space.workspaceId && sameTask(item.task, key));
    if (!receipts.length || locateTask(ctx.memory, key, ctx.cache).task?.status !== 'done') return false;
    const latest = latestReceipt(receipts);
    return contentDigest(keptResult(ctx.control, latest), () => blocked('evidence-missing')) === latest.result &&
      (latest.commitOid === null || ctx.records.get(latest.resultId)?.state === 'integrated');
  });
}

function previewBatch(ctx, batch, offset) {
  const rows = batch.spaces.map((space, i) => ({
    number: offset + i + 1, batchId: batch.batchId, workspaceId: space.workspaceId, role: space.role,
    path: null, branch: null, head: null, eligible: false, reasons: [], estimateBytes: null, snapshotHash: null, preapproved: false,
  }));
  let assigned, integration;
  try {
    assigned = retentionAssignment(ctx, batch);
    integration = retainedIntegration(ctx, batch, assigned);
  } catch (error) {
    for (const row of rows) row.reasons.push(retentionReason(error));
  }
  let remaining = false;
  for (const [index, space] of batch.spaces.entries()) {
    const row = rows[index], reasons = new Set(row.reasons);
    const root = space.role === 'root';
    if (ctx.only && !(root && !endedSpace(space))) continue;
    if (endedSpace(space)) {
      try { if (!retainedRemoval(ctx, batch, space)) remaining = true; }
      catch { remaining = true; }
      continue;
    }
    // 정리가 막 표시한 공간(ctx.removing)만 표시하기 전과 같이 다시 판정한다.
    const ready = space.state === 'prepared' || space.state === 'removing' && ctx.removing === space.workspaceId;
    if (root) reasons.add('root');
    if (!ready) reasons.add(['removing', 'releasing'].includes(space.state) ? 'removal-incomplete' : 'not-prepared');
    if (!assigned || !ready) {
      if (space.role !== 'integration') remaining = true;
      row.reasons = [...reasons];
      continue;
    }
    row.preapproved = space.autoRemove;
    try {
      const place = root ? { ...ctx, space, root: true, workspaceId: ctx.rootId, batchId: batch.batchId, baseOid: batch.baseOid }
        : retentionPlace(ctx, batch, space, row, ctx.watch);
      if (root) {
        const entry = ctx.entries.find(item => item.path === ctx.project);
        Object.assign(row, { path: ctx.project, branch: entry.branch, head: entry.head });
      }
      if (!integration) { row.reasons = [...reasons]; continue; }
      const allowed = new Set();
      if (space.role !== 'integration') retainedWork(ctx, batch, place, integration, allowed);
      else if (place.head !== integration.tip || !integration.promotions.length) throw blocked('promotion-missing');
      if (!root) {
        retainedMemory(ctx, batch, place, allowed);
        retentionFiles(place, allowed, reasons);
      }
    } catch (error) {
      reasons.add(retentionReason(error));
      if (space.role !== 'integration') remaining = true;
    }
    row.reasons = [...reasons];
  }
  if (remaining) for (const row of rows) if (row.role === 'integration') row.reasons.push('work-remaining');
  return rows.filter((_, index) => !endedSpace(batch.spaces[index]));
}

function retentionRefs(project) {
  const result = git(project, ['for-each-ref', '--format=%(refname) %(objectname) %(symref)', headsRef]);
  if (result.status !== 0 || result.hasDiagnostics) throw blocked('git-error');
  return hashOf(result.stdout);
}

/** 루트의 기록을 읽어 두고 점검 동안 판정에 쓰인 파일과 참조의 변동을 확인한다. */
function retentionContext(project, control, watch, own = null) {
  const memory = path.dirname(control);
  const attributes = retentionBoundary(memory);
  // 작업 공간에서 잘못 호출하면 실제 루트의 공유 index에도 접근하지 않는다.
  if (controlFile(control) !== 'registry.json') throw blocked('not-root');
  const marker = pinGit(project);
  if (!marker.stat) throw blocked('not-git-worktree');
  watch.observe(project);
  watch.observe(marker.file);
  const tree = retentionTree(memory, watch, attributes);
  if ([...tree.files.keys()].some(name => name.startsWith('worktrees/') && name.endsWith('.pending'))) throw blocked('journal-conflict');
  const location = gitLocation(project);
  if (!location || location.top !== project) throw blocked('not-root');
  retentionAdmin(location, watch);
  const identity = inspect(['inspect', project]);
  if (identity.exit) throw blocked(identity.result.reason);
  const { rootId, mode } = identity.result;
  if (mode !== 'root') throw blocked('not-root');
  confirmGit(marker, 'git-identity');
  retentionControl(control, rootId, watch, 'root', own);
  const registry = progressRegistry(control, rootId);
  checkRegistry(registry.value);
  if (registry.value.rootId !== rootId || registry.value.rootPath !== project || registry.value.commonDir !== location.commonDir) {
    throw blocked('identity-mismatch');
  }
  const { batches } = registry.value, spaces = batches.flatMap(batch => batch.spaces);
  const entries = worktreeEntries(project), refs = retentionRefs(project);
  const history = new Map();
  for (const { text } of historyTexts(memory, () => blocked('history-unreadable'))) {
    for (const event of historyBlocks(text)) history.set(event.record, history.has(event.record) ? null : event);
  }
  const receipts = readReceipts(control), { records } = readIntegrations(control), { promotions } = readPromotions(control, registry.value);
  const oidLength = entries.find(item => item.path === project)?.head?.length;
  return { project, memory, rootId, control, registry, spaces, entries, refs, history, watch, receipts, records, promotions, oidLength,
    cache: { ...newCache(), plans: new Map() }, ancestry: new Map(), admins: new Map() };
}

/**
 * 조회와 정리가 함께 쓰는 판정이다. 도중에 바뀌었으면 null이다. own은 정리가 잡은 루트 잠금, removing은 정리가 지금 제거하는 공간이다.
 * watches는 루트와 묶음마다 본 파일 표시다. only면 묶음에서 루트의 몫만 판정하고 다른 작업 트리는 열지 않는다.
 */
function assessRetention(project, control, { batchId = null, own = null, removing = null, only = false, onRead } = {}) {
  const watch = retentionWatch();
  const ctx = { ...retentionContext(project, control, watch, own), removing, only };
  const { rootId, entries, refs, registry: { value: { batches, generation }, bytes } } = ctx;
  if (batchId && !batches.some(batch => batch.batchId === batchId)) throw blocked('batch-not-found');
  const rows = [], watches = [watch], marks = new Map();
  let offset = 0;
  for (const batch of batches) {
    if (!batchId || batch.batchId === batchId) {
      const local = retentionWatch();
      rows.push(...previewBatch({ ...ctx, watch: local }, batch, offset));
      watches.push(local);
      marks.set(batch.batchId, local.snapshot());
    }
    offset += batch.spaces.length;
  }
  onRead?.();
  // 루트 연결이 바뀌었으면 Git이나 registry를 다시 읽기 전에도 멈춘다.
  if (!watch.unchanged() || refs !== retentionRefs(project) || hashOf(entries) !== hashOf(worktreeEntries(project)) ||
      !bytes.equals(readRegistry(control).bytes) || !watches.every(item => item.unchanged())) return null;
  // 제거를 확인한 공간의 경로에 다시 생긴 작업 트리는 등록한 공간이 아니다.
  const unregisteredCount = entries.filter(entry => entry.path !== project &&
    !ctx.spaces.some(space => space.state !== 'removed' && space.path === entry.path)).length;
  const state = hashOf([rootId, generation, digest(bytes), refs, entries, watch.snapshot(), ctx.receipts,
    [...ctx.records.values()], [...ctx.promotions.values()]]);
  const totals = { eligible: 0, held: 0, unmeasured: 0, estimateBytes: 0 };
  for (const row of rows) {
    if (row.estimateBytes === null) totals.unmeasured++;
    row.eligible = row.reasons.length === 0 && row.estimateBytes !== null;
    if (row.eligible) {
      totals.eligible++;
      totals.estimateBytes += row.estimateBytes;
      if (!Number.isSafeInteger(totals.estimateBytes)) throw blocked('size-limit');
    } else totals.held++;
    row.snapshotHash = hashOf(['prj-memory-preview', 1, state, marks.get(row.batchId), row]);
  }
  return { ctx, watches, found: { rootId, generation, rows, unregisteredCount, totals } };
}

/**
 * 관리 루트에서 정리 가능 여부와 논리 크기만 점검한다. 실제 정리·승인·복구는 하지 않는다.
 * @param {string[]} args ['preview', 루트 절대 경로, 선택한 배정 ID(생략하면 전체)]
 * @param {{onStep?:(name:string)=>void}} [hooks] 시험에서 점검 도중의 변경을 만드는 콜백이다.
 */
export function preview(args, hooks = {}) {
  const empty = { rootId: null, generation: null, rows: [], unregisteredCount: null, totals: null };
  const finish = (status, reasons = [], found = {}) => ({ exit: ['listed', 'not-managed'].includes(status) ? 0 : status === 'error' ? 2 : 1,
    result: { status, reasons, ...empty, ...found } });
  try {
    if (![2, 3].includes(args.length) || args[0] !== 'preview' || typeof args[1] !== 'string' || args[1].includes('\0') ||
        !path.isAbsolute(args[1]) || args.length === 3 && !isId(args[2])) throw broken('usage');
    const project = projectPath(args[1]), control = controlFolder(project);
    if (!control) return finish('not-managed');
    const view = assessRetention(project, control, { batchId: args[2], onRead: () => hooks.onStep?.('read') });
    return view ? finish('listed', [], view.found) : finish('changed', ['changed']);
  } catch (error) {
    const reason = retentionReason(error);
    return finish(reason === 'changed' ? 'changed' : reason === 'usage' || reason === 'internal' ? 'error' : 'blocked', [reason]);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// 승인한 공간의 제거(worktrees.md의 Cleanup). 관리 루트에서만 쓴다. 지우는 명령은 강제 옵션 없는 git worktree remove 하나뿐이다. 폴더를 직접
// 지우거나 브랜치·잠금·등록을 따로 정리하지 않는다.
// 사용법: node worktrees.mjs remove <관리 루트 절대 경로> <요청 파일 절대 경로>
// 출력: JSON 하나 {"status","reason","operation","generation","record","items"}.
//   exit 0: removed, exit 1: partial·held·busy·blocked·invalid, exit 2: error

const removeKeys = ['version', 'operationId', 'rootId', 'items'];
const removeItemKeys = ['batchId', 'workspaceId', 'path', 'snapshotHash', 'approval'];
const removalKeys = ['version', 'operationId', 'fingerprint', 'status', 'root', 'history', 'items', 'startedAt', 'updatedAt'];
const removalItemKeys = ['batchId', 'workspaceId', 'role', 'path', 'branch', 'head', 'admin', 'folder', 'estimateBytes', 'snapshotHash',
  'approval', 'state', 'reasons', 'mark', 'seen', 'proof'];
const removalStates = ['pending', 'removing', 'removed', 'held', 'failed', 'unknown'];
const removalTarget = /^(?:worktrees\/(?:registry|results\/[0-9a-f]{64}|removals\/[0-9a-f]{32})\.json|history\/\d{4}-\d{2}-\d{2}\.md)$/;
const removalLimit = 64;
const removalShown = ['batchId', 'workspaceId', 'role', 'path', 'branch', 'state', 'reasons', 'estimateBytes'];
const removalText = { removed: '제거함', held: '보류', failed: '실패', unknown: '확인하지 못함' };

const consentShape = value => plainObject(value) && exactKeys(value, cleanupKeys) && evidenceText(value.evidence) && stampText(value.checkedAt);

/** 정리 요청 파일이다. 승인 글은 기록에 남으므로 비밀 형태를 받지 않는다. */
function readRemoveRequest(file) {
  const request = parseStrict(requestBytes(file), removeKeys);
  const bad = () => invalid('request');
  if (!request || !isId(request.operationId) || !isId(request.rootId) || !Array.isArray(request.items) || !request.items.length ||
      request.items.length > removalLimit) throw bad();
  for (const item of request.items) {
    if (!plainObject(item) || !exactKeys(item, removeItemKeys) || !isId(item.batchId) || !isId(item.workspaceId) || !nativeAbsolute(item.path) ||
        hiddenText.test(item.path) || !isDigest(item.snapshotHash) || !(item.approval === null || consentShape(item.approval))) throw bad();
    if (item.approval && hasSecret(item.approval.evidence)) throw invalid('approval');
  }
  if (new Set(request.items.map(item => item.workspaceId)).size !== request.items.length) throw bad();
  return request;
}

/** 이 요청의 정리 기록이다. 없으면 null이다. 삭제를 이어 갈 근거이므로 형식이 하나라도 다르면 쓰지 않는다. */
function readRemoval({ control, operationId }) {
  const bad = () => blocked('removal-unreadable');
  rejectLinks(path.join(control, 'removals'));
  const bytes = readPlain(path.join(control, 'removals', `${operationId}.json`), contentLimit, bad);
  if (!bytes) return null;
  const value = parseStrict(bytes, removalKeys);
  if (!value || value.operationId !== operationId || !isDigest(value.fingerprint) || !['open', 'closed'].includes(value.status) ||
      !isDigest(value.root) || !plainObject(value.history) || !exactKeys(value.history, ['date', 'record']) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(value.history.date) || !Number.isSafeInteger(value.history.record) || !Array.isArray(value.items)) throw bad();
  for (const item of value.items) {
    if (!plainObject(item) || !exactKeys(item, removalItemKeys) || !isId(item.batchId) || !isId(item.workspaceId) || !nativeAbsolute(item.path) ||
        !removalStates.includes(item.state) || !Array.isArray(item.reasons)) throw bad();
    // 제거를 시도할 수 있는 항목은 처음 본 신원이 모두 있어야 한다.
    if (item.state !== 'held' && (!['worker', 'integration'].includes(item.role) || !branchName(item.branch) || !oidShape(item.head) ||
        !nativeAbsolute(item.admin) || typeof item.folder !== 'string' || !isDigest(item.mark) ||
        typeof item.seen !== 'string' || item.seen.length % seenLength !== 0 ||
        !Array.isArray(item.proof) || !item.proof.length || !item.proof.every(isDigest))) throw bad();
  }
  return { value, digest: digest(bytes) };
}

/** 폴더가 지워진 뒤 다시 만들어졌는지 가르는 표시다. 번호(ino)는 재사용될 수 있어 만든 시각을 함께 본다. */
const folderMark = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
/** 공간 안의 경로 하나를 줄인 표시다. 목록이 커도 정리 기록에 담을 수 있게 앞 48비트만 쓴다. */
const seenLength = 8;
const seenMark = relative => Buffer.from(digest(Buffer.from(relative, 'utf8')).slice(0, 12), 'hex').toString('base64');
/** 처음 판정이 공간에서 본 경로 전체의 표시다. Git이 지우기 시작했는지를 중단 뒤에도 가른다. */
const seenPaths = ({ watches }, space) => [...new Set(watches.flatMap(watch => watch.entries())
  .filter(([file, mark]) => mark && nativeInside(file, space.path)).map(([file]) => seenMark(path.relative(space.path, file))))].sort().join('');
/** 처음 본 경로가 모두 남아 있는지다. 그 사이 새 파일이 생기거나 내용이 바뀌었어도 지워진 것이 없으면 온전하다. 링크 안은 보지 않는다. */
function removalIntact(item) {
  const stat = lstat(item.path, { bigint: true });
  if (!stat?.isDirectory() || folderMark(stat) !== item.folder) return false;
  const left = new Set(item.seen.match(/.{8}/g) ?? []), queue = [''];
  for (const folder of queue) {
    for (const entry of fs.readdirSync(path.join(item.path, folder), { withFileTypes: true })) {
      const relative = path.join(folder, entry.name);
      left.delete(seenMark(relative));
      if (entry.isDirectory()) queue.push(relative);
    }
    if (!left.size) return true;
  }
  return !left.size;
}

/** 한 공간의 파일과 Git 관리 기록에서 본 표시다. 다른 공간이나 루트가 바뀌어도 같다. */
function removalMark({ ctx, watches }, space) {
  const places = [space.path, ctx.admins.get(space.workspaceId)];
  if (!places[1]) return null;
  const seen = new Map(watches.flatMap(watch => watch.entries()).filter(([file]) => places.some(place => file === place || nativeInside(file, place))));
  return hashOf([...seen].sort(([a], [b]) => a < b ? -1 : 1));
}

/**
 * 정리하는 동안 그대로여야 하는 루트의 표시다. 이 요청이 스스로 쓰는 파일(잠금·journal·registry·정리 기록·결과 사본·오늘 history)과 그 폴더,
 * 요청한 공간의 Git 등록만 뺀다. registry의 다른 변경은 쓰기 잠금과 journal의 지문 대조가 막는다. 마지막 공간을 제거하면 Git이 worktrees 폴더를
 * 지워 .git 폴더의 시각이 바뀌므로 그 폴더는 같은 폴더인지만 본다. 안의 HEAD·index·참조는 따로 본다.
 */
function removalRoot(ctx, date, items) {
  const { memory, control } = ctx, history = path.join(memory, 'history');
  const own = new Set([memory, control, history, path.join(history, `${date}.md`),
    ...['journal.json', 'registry.json', 'writer.lock'].map(name => path.join(control, name))]);
  const folders = ['results', 'removals'].map(name => path.join(control, name));
  const mine = file => own.has(file) || folders.some(folder => file === folder || file.startsWith(folder + path.sep)) ||
    path.dirname(file) === control && path.basename(file).startsWith('takeover-');
  return hashOf([ctx.refs, ctx.entries.filter(entry => !items.some(item => samePath(item.path, entry.raw))),
    ctx.watch.entries().filter(([file]) => !mine(file)).sort(([a], [b]) => a < b ? -1 : 1)
      .map(([file, mark]) => [file, file === path.join(ctx.project, '.git') ? mark?.split(':').slice(0, 3) : mark])]);
}

/** 정리 순서 1: 요청 항목을 최신 판정과 대조한다. 맞지 않는 항목만 held다. 처리 순서는 배정 순서(작업 공간 뒤에 통합 공간)다. */
function matchRemoval(view, request) {
  const { batches } = view.ctx.registry.value, { rows } = view.found;
  const order = batches.flatMap(batch => batch.spaces.map(space => space.workspaceId));
  const position = item => order.includes(item.workspaceId) ? order.indexOf(item.workspaceId) : order.length;
  return [...request.items].sort((a, b) => position(a) - position(b)).map(asked => {
    const { batchId, workspaceId, snapshotHash, approval } = asked;
    const row = rows.find(item => item.workspaceId === workspaceId && item.batchId === batchId);
    const batch = batches.find(item => item.batchId === batchId), space = batch?.spaces.find(item => item.workspaceId === workspaceId);
    const item = { batchId, workspaceId, role: row?.role ?? null, path: asked.path, branch: row?.branch ?? null, head: row?.head ?? null,
      admin: null, folder: null, estimateBytes: row?.estimateBytes ?? null, snapshotHash, approval: null, state: 'held', reasons: [], mark: null, seen: null,
      proof: null };
    const hold = (...reasons) => ({ ...item, reasons });
    if (!row) return hold('not-listed');
    if (!row.eligible) return hold(...row.reasons.length ? row.reasons : ['size-limit']);
    if (row.path !== asked.path) return hold('path-changed');
    if (row.snapshotHash !== snapshotHash) return hold('snapshot-changed');
    // 배정 승인은 제거 승인이 아니다. 자동 정리는 배정 때 그 공간에 따로 받은 동의가 있어야 한다.
    if (approval === null ? !row.preapproved || !consentShape(space.cleanupApproval) : false) return hold('approval-missing');
    const consent = approval ?? space.cleanupApproval;
    if (approval && batches.some(other => [other.approval, ...other.spaces.map(value => value.cleanupApproval)]
      .some(value => value?.evidence === approval.evidence)) ||
        Date.parse(consent.checkedAt) < Date.parse(batch.approval.checkedAt) && approval) return hold('approval-mismatch');
    // 동의 글은 정리 기록과 history에 남는다.
    if (hasSecret(consent.evidence)) return hold('approval-secret');
    return { ...item, admin: view.ctx.admins.get(workspaceId), folder: folderMark(lstat(space.path, { bigint: true })), state: 'pending',
      mark: removalMark(view, space), seen: seenPaths(view, space), proof: preservedProof(view.ctx, batch, space),
      approval: { kind: approval ? 'selected' : 'preapproved', ...cleanupOf(consent) } };
  });
}

const removalSpace = (ctx, item) => ctx.registry.value.batches.find(batch => batch.batchId === item.batchId)?.spaces
  .find(space => space.workspaceId === item.workspaceId && space.role === item.role && space.path === item.path && space.branch === item.branch) ?? null;

/** 공간의 Task마다 가장 늦은 결과의 사본이다. 출처의 바이트를 수신 기록의 지문과 대조한다. */
function resultCopies(ctx, view, space) {
  const bad = () => blocked('result-pending');
  return orderedTasks(space).map(({ key }) => {
    const receipt = latestReceipt(view.ctx.receipts.filter(row => row.workspaceId === space.workspaceId && sameTask(row.task, key)));
    const bytes = readPlain(targetPath(space.path, `.memory/worktrees/outbox/${receipt.resultId}.json`, bad), recordLimit, bad);
    if (!bytes || digest(bytes) !== receipt.result) throw bad();
    const target = `worktrees/results/${receipt.resultId}.json`;
    return { path: target, before: contentDigest(targetPath(ctx.memory, target, bad), bad), bytes };
  });
}

/** 정리나 참여 종료의 기록(recordFolder)을 registry·history 등 함께 바꿀 파일과 한 journal로 쓴다. */
function saveRemoval(ctx, files = []) {
  ctx.record.updatedAt = stampOf(new Date());
  const bytes = Buffer.from(JSON.stringify(ctx.record, null, 2) + '\n');
  writeIntegration(ctx, [...files, { path: `worktrees/${ctx.recordFolder}/${ctx.operationId}.json`, before: ctx.saved, bytes, limit: contentLimit }]);
  ctx.saved = digest(bytes);
}

/** 항목의 결과와, 바꿀 때만 그 공간의 state를 함께 적는다. */
function settleRemoval(ctx, item, state, reasons = [], spaceState = null) {
  Object.assign(item, { state, reasons });
  const files = [];
  if (spaceState) {
    const batch = ctx.registry.value.batches.find(({ batchId }) => batchId === item.batchId);
    const value = withStates(ctx.registry.value, item.batchId, new Map([[batch.spaces.indexOf(removalSpace(ctx, item)), spaceState]]));
    files.push({ path: provisionTarget, before: digest(ctx.registry.bytes), bytes: Buffer.from(JSON.stringify(value, null, 2) + '\n') });
  }
  saveRemoval(ctx, files);
  if (files.length) ctx.registry = readRegistry(ctx.control);
}

function planRemovalHistory(ctx, lines, title = 'activity-tidy-memory') {
  let plan;
  try { plan = planAppend(ctx.memory, [`title: ${title}`, ...lines, ''].join('\n'), ctx.now); }
  catch { throw blocked('history-unreadable'); }
  return { plan, file: { path: plan.file, before: plan.old ? digest(plan.old) : null, bytes: plan.bytes, limit: contentLimit } };
}

const removalLine = item => `  - ${item.role ?? 'unknown'} ${item.workspaceId} · ${removalText[item.state]}${item.reasons.length ? ` (${item.reasons.join(', ')})` : ''}`;
const removalStatus = items => items.every(({ state }) => state === 'removed') ? '완료'
  : items.some(({ state }) => ['failed', 'unknown'].includes(state)) ? '실패' : '중단';

/** 정리 순서 2: 결과 사본·정리 기록·history 시작 기록을 함께 쓴다. 시작 기록에는 Status를 적지 않는다. */
function beginRemoval(ctx, view, items, fingerprint) {
  const targets = items.filter(({ state }) => state === 'pending');
  const results = targets.filter(({ role }) => role === 'worker').flatMap(item => resultCopies(ctx, view, removalSpace(ctx, item)));
  const { plan, file } = planRemovalHistory(ctx, [
    `- Target: 관리 워크트리 ${targets.length}개`,
    `- Operation: ${ctx.operationId}`,
    '- Approval:',
    ...targets.map(({ workspaceId, approval }) =>
      `  - ${workspaceId} · ${approval.kind === 'selected' ? '사용자 선택' : '일회용 사전 동의'} · ${approval.checkedAt} · ${approval.evidence}`),
    '- Planned:',
    ...targets.map(item => `  - ${item.role} ${item.workspaceId} · ${item.path} · 예상 ${item.estimateBytes}바이트 · 지문 ${item.snapshotHash}`),
    '- Preserved:',
    ...targets.map(item => `  - ${item.workspaceId} · 브랜치 ${item.branch} (${item.head})`),
    `  - 루트의 Task 기록·인용 증거, 수신·통합·반영 기록, 결과 사본 ${results.length}개`,
  ]);
  const date = plan.file.slice('history/'.length, -'.md'.length), startedAt = stampOf(ctx.now);
  ctx.record = { version: 1, operationId: ctx.operationId, fingerprint, status: 'open', root: removalRoot(view.ctx, date, items),
    history: { date, record: plan.record }, items, startedAt, updatedAt: startedAt };
  saveRemoval(ctx, [...results, file]);
  ctx.step('begun');
}

/** 정리 순서 7: 시작 기록의 끝에 결과와 Status를 덧붙이고 정리 기록을 닫는다. */
function closeRemoval(ctx) {
  const { record } = ctx, { date, record: number } = record.history;
  const bad = () => blocked('history-unreadable'), relative = `history/${date}.md`;
  const bytes = readPlain(targetPath(ctx.memory, relative, bad), contentLimit, bad);
  if (!bytes) throw bad();
  let text;
  try { text = strictText.decode(bytes); }
  catch { throw bad(); }
  // 외부 편집으로 줄바꿈이 섞였을 수 있어 줄마다 따로 본다.
  const raw = text.split('\n'), lines = raw.map(line => line.replace(/\r$/, ''));
  const starts = lines.flatMap((line, index) => line.startsWith(`## [기록 ${number}] activity-tidy-memory`) ? [index] : []);
  if (starts.length !== 1) throw bad();
  const next = lines.findIndex((line, index) => index > starts[0] && line.startsWith('## [기록 '));
  let end = next < 0 ? lines.length : next;
  while (lines[end - 1].trim() === '') end--;
  const own = lines.slice(starts[0], end);
  if (!own.includes(`- Operation: ${ctx.operationId}`) || own.some(line => line.startsWith('- Status:'))) throw bad();
  const eol = raw[starts[0]].endsWith('\r') ? '\r' : '';
  raw.splice(end, 0, ...['- Result:', ...record.items.map(removalLine), `- Status: ${removalStatus(record.items)}`].map(line => line + eol));
  record.status = 'closed';
  saveRemoval(ctx, [{ path: relative, before: digest(bytes), bytes: Buffer.from(raw.join('\n')), limit: contentLimit }]);
  ctx.step('closed');
}

/** 경로·Git 등록·관리 폴더의 지금 상태다: 모두 없으면 absent, 모두 있으면 present, 섞여 있으면 partial이다. */
function observeRemoval(ctx, item) {
  const there = [lstat(item.path) !== null, worktreeEntries(ctx.project).some(entry => samePath(entry.raw, item.path)), lstat(item.admin) !== null];
  return there.every(Boolean) ? 'present' : there.some(Boolean) ? 'partial' : 'absent';
}

/** 남은 것이 처음 본 폴더인지로 사유를 가른다. */
function leftoverReason(item) {
  const stat = lstat(item.path, { bigint: true });
  return stat && folderMark(stat) !== item.folder ? 'path-replaced' : 'removal-incomplete';
}

/**
 * 공간의 결과가 루트에 남았다는 근거의 지문 목록이다. 그 Task(통합 공간은 묶음의 모든 Task)의 수신 기록 전부, 통합 기록, 결과를 담은 반영 기록과
 * 이 공간에서 옮긴 이력 본문이다. 확정된 기록은 다시 쓰지 않으므로, 뒤에 새 기록이 더해져도 여기 있는 지문은 그대로 남아야 한다.
 */
function preservedProof(ctx, batch, space) {
  const tasks = space.role === 'integration' ? batch.spaces.flatMap(value => value.tasks) : space.tasks;
  const own = item => item.batchId === batch.batchId && tasks.some(task => sameTask(task.key, item.task));
  const receipts = ctx.receipts.filter(own);
  return [
    ...receipts,
    ...[...ctx.records.values()].filter(item => item.state === 'integrated' && own(item)),
    ...[...ctx.promotions.values()].filter(({ batchId, state, results }) => state === 'applied' && results.some(({ key }) => own({ batchId, task: key }))),
    ...receipts.filter(item => item.workspaceId === space.workspaceId).flatMap(item => item.events).map(({ rootRecord }) => {
      const found = ctx.history.get(rootRecord);
      return [rootRecord, found ? blockDigest(found.lines) : null];
    }),
  ].map(hashOf);
}

/**
 * 제거한 작업 공간의 결과가 루트에 온전한지다. 공간에 있던 다른 사본은 없어졌으므로 받은 파일마다 지문까지 다시 본다. 기록과 이력은
 * preservedProof가 본다.
 */
function receivedIntact(ctx, batch, space) {
  const bad = () => blocked('evidence-missing');
  return retainedRemoval(ctx, batch, space) && orderedTasks(space).every(({ key }) => {
    const receipt = latestReceipt(ctx.receipts.filter(row => row.workspaceId === space.workspaceId && sameTask(row.task, key)));
    const folder = path.relative(ctx.memory, locateTask(ctx.memory, key, ctx.cache).task.dir).split(path.sep).join('/');
    return receipt.files.every(file => contentDigest(targetPath(ctx.memory, folder + '/' + file.path, bad), bad) === file.sha256);
  });
}

/**
 * 공간이 없어진 뒤 브랜치와 루트의 보존 근거를 확인한다. 모두 맞으면 null, 아니면 사유다. root가 null이면(닫힌 요청의 재확인) 그 사이의 다른 루트
 * 기록 변경은 따지지 않고 근거만 다시 대조한다.
 */
function removalDoubt(ctx, item, root) {
  try {
    const found = retentionContext(ctx.project, ctx.control, retentionWatch(), ctx.own);
    const batch = found.registry.value.batches.find(({ batchId }) => batchId === item.batchId), space = removalSpace(ctx, item);
    if (commitOf(ctx.project, headsRef + item.branch) !== item.head) return 'branch-changed';
    if (root !== null && removalRoot(found, ctx.record.history.date, ctx.record.items) !== root) return 'root-changed';
    // 아래 함수들은 남아 있는 기록만 대조한다. 기록 자체가 없어졌는지는 승인 때 본 지문 목록으로 가른다.
    const proof = new Set(preservedProof(found, batch, space));
    if (!item.proof.every(value => proof.has(value))) return 'evidence-missing';
    retainedIntegration(found, batch, batch.spaces.find(({ role }) => role === 'integration'));
    return item.role === 'integration' || receivedIntact(found, batch, space) ? null : 'evidence-missing';
  } catch (caught) { return retentionReason(caught); }
}

/** 정리 순서 3~5를 공간 하나에 한다. resumed는 앞 실행이 removing으로 적고 멈춘 항목이다. */
function removeSpace(ctx, item) {
  const { record } = ctx, resumed = item.state === 'removing', space = removalSpace(ctx, item);
  if (!space || space.state !== (resumed ? 'removing' : 'prepared')) return settleRemoval(ctx, item, resumed ? 'unknown' : 'held', ['assignment-changed']);
  if (!resumed) {
    settleRemoval(ctx, item, 'removing', [], 'removing');
    ctx.step('marked', { workspaceId: item.workspaceId });
  }
  const gone = () => {
    const doubt = removalDoubt(ctx, item, record.root);
    return doubt ? settleRemoval(ctx, item, 'unknown', ['unconfirmed', doubt]) : settleRemoval(ctx, item, 'removed', [], 'removed');
  };
  // 제거 명령을 부르지 않았으면 무엇이 달라졌든 이 정리가 지운 것이 아니다. 앞 실행이나 이번에 불렀으면 지워진 것이 없을 때만 쓸 수 있는 공간으로
  // 되돌리고, 하나라도 없어졌으면 removing을 남긴다.
  let called = resumed;
  const kept = (state, reasons) => !called || removalIntact(item) ? settleRemoval(ctx, item, state, reasons, 'prepared')
    : settleRemoval(ctx, item, 'failed', [...new Set([leftoverReason(item), ...reasons])]);
  try {
    const before = observeRemoval(ctx, item);
    if (before === 'absent') return gone();
    if (before === 'partial') return settleRemoval(ctx, item, 'failed', [leftoverReason(item)]);
    let reasons;
    try {
      const view = assessRetention(ctx.project, ctx.control, { batchId: item.batchId, own: ctx.own, removing: item.workspaceId });
      const row = view?.found.rows.find(({ workspaceId }) => workspaceId === item.workspaceId);
      reasons = !view ? ['changed'] : !row.eligible ? row.reasons.length ? row.reasons : ['size-limit']
        : removalMark(view, space) !== item.mark ? ['snapshot-changed']
          : removalRoot(view.ctx, record.history.date, record.items) !== record.root ? ['root-changed'] : [];
    } catch (caught) { reasons = [retentionReason(caught)]; }
    if (reasons.length) return kept('held', reasons);
    checkOwn(ctx.own);
    ctx.step('removing', { workspaceId: item.workspaceId });
    // Git은 링크를 따라가 다른 작업 트리를 고를 수 있다. 부르기 직전에 처음 본 폴더인지 다시 본다.
    rejectLinks(space.path);
    if (leftoverReason(item) === 'path-replaced') return settleRemoval(ctx, item, 'failed', ['path-replaced']);
    // 사용자 설정이 미추적 파일을 숨기면 Git이 거부하지 않고 함께 지운다. 이 실행에서만 모두 보게 한다.
    called = true;
    gitWrite(ctx.project, ['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', space.path]);
    ctx.step('git-done', { workspaceId: item.workspaceId });
    const after = observeRemoval(ctx, item);
    return after === 'absent' ? gone() : after === 'present' ? kept('failed', ['git-refused']) : settleRemoval(ctx, item, 'failed', [leftoverReason(item)]);
  } catch (caught) {
    // 기록 쓰기 실패는 요청을 멈추고 같은 요청의 재실행이 이어 간다. 그 밖의 판독 오류만 확인하지 못한 결과로 적는다.
    if (!(caught instanceof Stop) && !systemError(caught)) throw caught;
    const reason = caught instanceof Stop ? caught.reason : 'unreadable';
    return called ? settleRemoval(ctx, item, 'unknown', ['unconfirmed', reason]) : settleRemoval(ctx, item, 'held', [reason], 'prepared');
  }
}

/**
 * 닫힌 요청에서 끝을 확인하지 못한 항목을 다시 본다. 제거하지 않는다. 모두 없어졌고 근거가 온전하면 removed, 지워진 것이 없으면 쓸 수 있는 공간으로
 * 되돌린다. 바뀐 항목의 상태와 새 정리 기록은 한 번에 쓴다. 그대로인 항목은 지금 확인한 사유만 결과에 싣는다.
 */
function recheckRemoval(ctx) {
  const settled = new Map(), shown = new Map();
  for (const item of ctx.record.items.filter(value => unsettledRemoval(ctx, value))) {
    const place = observeRemoval(ctx, item), doubt = place === 'absent' ? removalDoubt(ctx, item, null) : null;
    if (place === 'absent' && !doubt) settled.set(item, ['removed', [], 'removed']);
    else if (place === 'present' && removalIntact(item)) settled.set(item, ['held', ['still-present'], 'prepared']);
    else shown.set(item, doubt ? ['unconfirmed', doubt] : [leftoverReason(item)]);
  }
  if (settled.size) {
    let { value } = ctx.registry;
    for (const [item, [state, reasons, spaceState]] of settled) {
      const batch = value.batches.find(({ batchId }) => batchId === item.batchId);
      value = withStates(value, item.batchId, new Map([[batch.spaces.findIndex(space => space.workspaceId === item.workspaceId), spaceState]]));
      Object.assign(item, { state, reasons });
    }
    const { plan, file } = planRemovalHistory(ctx, ['- Target: 앞서 끝을 확인하지 못한 관리 워크트리 재확인', `- Operation: ${ctx.operationId}`,
      `- Related: 기록 ${ctx.record.history.record}`, '- Result:', ...ctx.record.items.map(removalLine), `- Status: ${removalStatus(ctx.record.items)}`]);
    ctx.record.history = { date: plan.file.slice('history/'.length, -'.md'.length), record: plan.record };
    saveRemoval(ctx, [file, { path: provisionTarget, before: digest(ctx.registry.bytes), bytes: Buffer.from(JSON.stringify(value, null, 2) + '\n') }]);
    ctx.registry = readRegistry(ctx.control);
  }
  for (const [item, reasons] of shown) item.reasons = reasons;
}
const unsettledRemoval = (ctx, item) => ['failed', 'unknown'].includes(item.state) && removalSpace(ctx, item)?.state === 'removing';

function lockRemoval(ctx) {
  ctx.own = acquire(ctx.memory, ctx.control, ctx.request, randomHex());
  ctx.step('locked', { takeover: ctx.own.takeover });
  // 쓰다 멈춘 journal을 지우면 적용 원장만 남아 다음 판정이 세션 종료를 확인하지 못한다. 그 journal을 쓰기 전에 이 요청이 루트의 세션이 없음을
  // 확인했으므로 빈 journal로 바꾼다(recoverIntegration). 그 뒤 시작한 세션은 잠금 때문에 없고, 세션 기록이 있으면 판정이 따로 막는다.
  // 쓰기에 실패해 스스로 정리할 때(abandon)도 같은 값을 남긴다. journal이 처음부터 없으면 쓰지 않는다. 명령이 다른 요청의 잠금일 수 있다.
  ctx.idleJournal = { version: 1, operationId: ctx.operationId, kind: ctx.journalKind, workspaceId: ctx.request.workspaceId, step: 'done', targets: [],
    history: null };
  recoverIntegration(ctx);
  ctx.registry = readRegistry(ctx.control);
  loadRemoval(ctx);
}
function loadRemoval(ctx) {
  const found = ctx.readSaved(ctx);
  ctx.record = found?.value ?? null;
  ctx.saved = found?.digest ?? null;
}

/**
 * 승인한 공간만 제거한다(worktrees.md의 Cleanup). 중단되면 같은 요청 파일로 실제 상태부터 확인하고 이어 간다.
 * @param {string[]} args ['remove', 관리 루트 절대 경로, 요청 파일 절대 경로]
 * @param {{onStep?:(name:string, detail?:object)=>void}} [hooks] 테스트가 단계 경계에서 중단하거나 변경을 만들려고 넘기는 콜백이다.
 */
export function remove(args, hooks = {}) {
  const ctx = { step: (name, detail) => hooks.onStep?.(name, detail), phase: 'checking', own: null, now: new Date(), record: null, saved: null,
    journalKind: 'remove', journalTargets: removalTarget, recordFolder: 'removals', readSaved: readRemoval };
  const finish = (status, reason, items = ctx.record?.items ?? [], operation = null) => ({ exit: status === 'removed' ? 0 : status === 'error' ? 2 : 1,
    result: { status, reason, operation, generation: ctx.registry?.value.generation ?? null, record: ctx.record?.history.record ?? null,
      items: items.map(item => Object.fromEntries(removalShown.map(name => [name, item[name]]))) } });
  const outcome = () => finish(ctx.record.items.every(({ state }) => state === 'removed') ? 'removed' : 'partial', null);
  const unlock = () => {
    ctx.step('releasing');
    release(ctx.own);
    Object.assign(ctx, { phase: 'released' });
  };
  try {
    if (analysisUsage(args, 'remove')) throw broken('usage');
    const project = projectPath(args[1]);
    const request = readRemoveRequest(args[2]);
    const control = controlFolder(project);
    if (!control) throw blocked('not-managed');
    const { exit, result: { mode, rootId, reason } } = inspect(['inspect', project]);
    if (exit !== 0) throw exit === 1 ? blocked(reason) : broken(reason);
    if (mode !== 'root') throw blocked('not-root');
    if (rootId !== request.rootId) throw blocked('root-mismatch');
    const cwd = realOrNull(process.cwd());
    if (!cwd || request.items.some(item => samePath(cwd, item.path) || nativeInside(cwd, item.path))) throw blocked('inside-target');
    const { operationId } = request, fingerprint = hashOf([rootId, request.items.map(item => [item.workspaceId, ...removeItemKeys.slice(0, 4)
      .map(name => item[name]), cleanupOf(item.approval)]).sort(([a], [b]) => a < b ? -1 : 1)]);
    ctx.registry = readRegistry(control);
    Object.assign(ctx, { project, memory: path.dirname(control), control, operationId,
      request: { operationId, workspaceId: rootId, generation: ctx.registry.value.generation } });
    loadRemoval(ctx);
    const left = readContended(path.join(control, 'writer.lock'), lockKeys)?.operationId === operationId || endedMarkers(control, operationId).length > 0;
    if (!ctx.record && left) {
      // 첫 기록을 쓰다 멈췄거나, 그 잠금을 풀다 멈춰 이양 기록이 남았다. 적용하던 기록이면 마치고, 아직 아무것도 바뀌지 않았으면 잠금만 풀고 처음부터 판정한다. 이때는 제어 폴더가 바뀌어
      // 지문이 다르므로 새 승인을 받게 된다.
      lockRemoval(ctx);
      if (!ctx.record) {
        unlock();
        Object.assign(ctx, { phase: 'checking', own: null });
      }
    }
    const same = () => {
      if (ctx.record && ctx.record.fingerprint !== fingerprint) throw blocked('request-mismatch');
    };
    same();
    if (!ctx.record) {
      const view = assessRetention(project, control);
      if (!view) throw blocked('changed');
      const items = matchRemoval(view, request);
      if (!items.some(({ state }) => state === 'pending')) return finish('held', null, items);
      ctx.step('matched');
      lockRemoval(ctx);
      // 판정하는 사이 같은 operationId의 다른 요청이 시작해 멈췄을 수 있다. 같은 요청의 다른 실행이 시작했거나 마쳤으면 그 기록에서 이어 간다.
      same();
      if (!ctx.record) {
        if (!ctx.registry.bytes.equals(view.ctx.registry.bytes)) throw blocked('changed');
        // 판정과 잠금 사이에 시작한 세션이 있으면 첫 기록이 그 journal을 덮기 전에 멈춘다.
        retentionControl(control, rootId, retentionWatch(), 'root', ctx.own);
        beginRemoval(ctx, view, items, fingerprint);
      }
    } else if (!ctx.own) {
      // 닫은 뒤 잠금을 풀기 전이나 푸는 도중에 멈췄으면 잠금을 얻어 남은 것까지 치운다.
      if (!left && ctx.record.status === 'closed' && !ctx.record.items.some(item => unsettledRemoval(ctx, item))) return outcome();
      lockRemoval(ctx);
    }
    if (ctx.record.status === 'closed') recheckRemoval(ctx);
    else {
      for (const item of ctx.record.items) {
        if (item.state === 'pending' && ctx.record.items.some(({ state }) => ['failed', 'unknown'].includes(state))) {
          Object.assign(item, { state: 'held', reasons: ['stopped'] });
        } else if (['pending', 'removing'].includes(item.state)) {
          removeSpace(ctx, item);
          ctx.step('settled', { workspaceId: item.workspaceId });
        }
      }
      closeRemoval(ctx);
    }
    unlock();
    return outcome();
  } catch (caught) {
    const { status, reason, operation } = stoppedRemoval(ctx, caught);
    return finish(status, reason, undefined, operation);
  }
}

/** 요청 전체를 멈춘 오류의 결과다. 이 실행이 남긴 쓰기와 잠금도 정리한다. */
function stoppedRemoval(ctx, caught) {
  let stopped = caught instanceof BatchHold ? blocked(caught.reasons[0]?.code ?? 'blocked')
    : caught instanceof Hold ? (caught.status === 'blocked' ? blocked : broken)(caught.reasons[0]) : outcomeOf(caught);
  // 넘겨받은 것은 중단된 앞 실행을 지키던 잠금이다. 내용이나 명령이 다른 요청으로 풀지 않는다. 원래 요청이 다시 넘겨받는다.
  if (ctx.own?.takeover && stopped.reason === 'request-mismatch') {
    leave(ctx.own);
    ctx.phase = 'released';
  }
  if (ctx.phase !== 'released' && !abandon(ctx)) stopped = broken('write-failed');
  return { status: stopped.status === 'stale' ? 'blocked' : stopped.status, reason: stopped.reason, operation: stopped.extra.operation ?? null };
}

// ---------------------------------------------------------------------------------------------------------------------
// 끝난 루트의 참여 종료(worktrees.md의 Root Release). 관리 루트에서만 쓴다. 루트가 맡은 Task가 모두 기준 브랜치에 반영됐고 사용자가 승인했을 때만
// 루트를 기준 브랜치로 바꾸고 참여를 끝낸다. 잠금·journal·복구는 정리와 같이 쓴다. 브랜치를 지우거나 강제로 전환하지 않는다.
// 사용법: node worktrees.mjs release <관리 루트 절대 경로> <요청 파일 절대 경로>
// 출력: JSON 하나 {"status","reason","operation","generation","record","release","reasons"}.
//   exit 0: ready·released, exit 1: held·unfinished·busy·blocked·invalid, exit 2: error

const releaseKeys = ['version', 'operationId', 'rootId', 'batchId', 'approval'];
const releaseRecordKeys = ['version', 'operationId', 'batchId', 'branch', 'head', 'baseRef', 'baseOid', 'tasks', 'approval', 'state', 'reasons', 'history',
  'startedAt', 'updatedAt'];
const releaseTarget = /^(?:worktrees\/(?:registry|results\/[0-9a-f]{64}|releases\/[0-9a-f]{32})\.json|history\/\d{4}-\d{2}-\d{2}\.md)$/;

/** 참여 종료 요청 파일이다. 승인 글은 기록에 남으므로 비밀 형태를 받지 않는다. */
function readReleaseRequest(file) {
  const request = parseStrict(requestBytes(file), releaseKeys);
  if (!request || ![request.operationId, request.rootId, request.batchId].every(isId) ||
      !(request.approval === null || approvalShape(request.approval))) throw invalid('request');
  if (request.approval && hasSecret(request.approval.evidence)) throw invalid('approval');
  return request;
}

/** 승인할 지문이다. 루트에 관한 값만 넣는다. 배정이 없으면 null이다. */
function releaseHash({ rootId, registry }, { batchId, branch, head, baseRef, baseOid, tasks }) {
  const batch = registry.value.batches.find(item => item.batchId === batchId);
  return batch ? hashOf(['prj-memory-release', 1, rootId, batch.approval, { batchId, branch, head, baseRef, baseOid, tasks }]) : null;
}

/** 이 요청의 종료 기록이다. 없으면 null이다. 브랜치 전환을 이어 갈 근거이므로 형식이 다르거나 승인한 값이 아니면 쓰지 않는다. */
function readRelease(ctx) {
  const { control, operationId } = ctx;
  const bad = () => blocked('release-unreadable');
  rejectLinks(path.join(control, 'releases'));
  const bytes = readPlain(path.join(control, 'releases', `${operationId}.json`), contentLimit, bad);
  if (!bytes) return null;
  const value = parseStrict(bytes, releaseRecordKeys);
  if (!value || value.operationId !== operationId || !isId(value.batchId) || !branchName(value.branch) || !oidShape(value.head) ||
      typeof value.baseRef !== 'string' || !value.baseRef.startsWith(headsRef) || !branchName(value.baseRef.slice(headsRef.length)) ||
      !oidShape(value.baseOid) || !Array.isArray(value.tasks) || !approvalShape(value.approval) ||
      !['releasing', 'released', 'held'].includes(value.state) || !Array.isArray(value.reasons) ||
      !(value.history === null || Number.isSafeInteger(value.history)) || releaseHash(ctx, value) !== value.approval.fingerprint) throw bad();
  return { value, digest: digest(bytes) };
}

/** 이 묶음에서 참여 중인 root 공간이다. */
function releaseSpace(ctx, batchId) {
  const batch = ctx.registry.value.batches.find(item => item.batchId === batchId);
  if (!batch) throw blocked('batch-not-found');
  const space = batch.spaces.find(({ role }) => role === 'root');
  if (!space) throw blocked('not-assigned');
  if (releasedRoot(space)) throw blocked('already-released');
  return { batch, space };
}

/** 기준 브랜치를 루트가 아닌 곳이 쓰고 있으면 그 경로들이다. 심볼릭 참조면 가리키는 이름을 values에 둔다. */
function baseTaken({ project, registry }, baseRef) {
  const symbolic = git(project, ['symbolic-ref', '--quiet', baseRef]);
  const values = symbolic.status === 0 ? [symbolic.stdout.trimEnd()] : [];
  if (![0, 1].includes(symbolic.status)) throw fail('git-error');
  const paths = [...branchHolders(registry.value.commonDir, baseRef), ...baseUsers(project, baseRef).map(({ raw }) => raw)];
  return paths.length || values.length ? [reasonOf('base-in-use', { paths, values })] : [];
}

/** 루트의 추적 변경을 보는 인자다. 사용자 설정이 숨긴 하위 모듈의 커밋과 추적 변경도 본다. 루트와 같이 새 파일은 보지 않는다. */
const rootStatusArgs = [...trackedStatusArgs, '--ignore-submodules=untracked'];
/** 커밋하지 않은 추적 변경이다. */
function rootEdits(project) {
  const files = uncommittedPaths(project, rootStatusArgs);
  if (!files) throw fail('git-error');
  return files.length ? [reasonOf('root-dirty', { paths: files })] : [];
}

/**
 * 옮길 커밋에서 없어지는데 그 자리에 빈 폴더가 아닌 것이 있는 하위 모듈이다. 그 자리나 위아래에 다른 것이 오면 Git은 하위 모듈의 새 파일·무시되는 파일과 폴더 안의
 * 저장소를 확인하지 않고 지울 수 있다. Windows에서는 junction 너머의 파일도 지운다. 무엇이 오는지에 따라 나누지 않고 모두 보류한다. 이름이 UTF-8이 아니면 폴더를 확인할 수 없어 함께 보류한다.
 */
function droppedSubmodules(project, from, to) {
  const result = spawnGit(project, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--ignore-submodules=none', from, to], undefined, gitTimeout);
  if (result.error || result.status !== 0) throw fail('git-error');
  const fields = result.stdout.toString('utf8').split('\0'), kept = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [before, after] = fields[index].slice(1).split(' '), file = fields[index + 1], folder = path.join(project, file);
    if (before !== '160000' || after === '160000') continue;
    const stat = lstat(folder), clear = !stat || (stat.isDirectory() && fs.readdirSync(folder).length === 0);
    if (!clear || file.includes('\ufffd')) kept.push(file);
  }
  return kept.length ? [reasonOf('submodule-files', { paths: kept })] : [];
}

/** 종료 순서 1: 루트의 몫이 끝났는지와 지금 바꿀 수 있는지다. 쓰지 않는다. */
function assessRelease(ctx, batchId) {
  const { project, control, memory, own } = ctx, { batch, space } = releaseSpace(ctx, batchId);
  const view = assessRetention(project, control, { batchId, own, only: true });
  if (!view || !view.ctx.registry.bytes.equals(ctx.registry.bytes)) throw blocked('changed');
  const [row] = view.found.rows.filter(({ role }) => role === 'root');
  const reasons = row.reasons.filter(code => code !== 'root').map(code => reasonOf(code));
  const { baseRef } = batch, baseOid = commitOf(project, baseRef), head = commitOf(project, 'HEAD');
  if (!baseOid || !head) throw blocked('base-changed');
  if ([...view.ctx.promotions.values()].some(item => item.baseRef === baseRef && item.state === 'applying')) reasons.push(reasonOf('attempt-active'));
  if (!containsCommit(project, head, baseOid)) reasons.push(reasonOf('extra-commit', { values: [space.branch] }));
  reasons.push(...rootEdits(project), ...baseTaken(ctx, baseRef), ...droppedSubmodules(project, head, baseOid));
  if (rootIntent(memory)) reasons.push(reasonOf('intent-unresolved'));
  const active = activeKeys(memory);
  if (!active || active.length) reasons.push(reasonOf('active-task', { keys: active ?? [] }));
  const tasks = orderedTasks(space).map(({ key }) => {
    const receipts = view.ctx.receipts.filter(item => item.batchId === batchId && sameTask(item.task, key));
    const { resultId = null, commitOid = null } = receipts.length ? latestReceipt(receipts) : {};
    return { key: taskKeyOf(key), resultId, commitOid };
  });
  const found = { batchId, branch: space.branch, head, baseRef, baseOid, tasks };
  return { view, space, found, reasons, fingerprint: releaseHash(ctx, found) };
}

/** 종료 기록과, 바꿀 때 루트 공간의 state·함께 쓸 파일을 journal 하나로 쓴다. */
function settleRelease(ctx, state, reasons, spaceState, files = []) {
  const { record } = ctx;
  Object.assign(record, { state, reasons: reasons.map(cappedReason) });
  if (spaceState) {
    const batch = ctx.registry.value.batches.find(({ batchId }) => batchId === record.batchId);
    const value = withStates(ctx.registry.value, record.batchId, new Map([[batch.spaces.findIndex(({ role }) => role === 'root'), spaceState]]));
    files = [...files, { path: provisionTarget, before: digest(ctx.registry.bytes), bytes: Buffer.from(JSON.stringify(value, null, 2) + '\n') }];
  }
  saveRemoval(ctx, files);
  if (spaceState) ctx.registry = readRegistry(ctx.control);
}

/** 전환 직전과 전환이 끝나지 않은 뒤에 보는 조건이다. partial은 멈춘 Git이 남겼을 수 있는 것(잠금과 추적 변경)만 있는지다. */
function switchIssues(ctx) {
  const { project, record } = ctx, { gitDir, commonDir } = gitLocation(project);
  const marks = [...unfinishedMarks.map(name => path.join(gitDir, name)), path.join(gitDir, 'HEAD.lock'), path.join(commonDir, record.baseRef + '.lock')]
    .filter(presentOrUnknown);
  const left = [...marks.length ? [reasonOf('git-busy', { paths: marks })] : [], ...rootEdits(project)];
  const others = [...baseTaken(ctx, record.baseRef), ...droppedSubmodules(project, record.head, record.baseOid)];
  if (readSession(ctx.control)) others.push(reasonOf('session-active'));
  if (commitOf(project, 'HEAD') !== record.head) others.push(reasonOf('branch-changed', { values: [record.branch] }));
  if (commitOf(project, record.baseRef) !== record.baseOid) others.push(reasonOf('base-changed', { values: [record.baseRef.slice(headsRef.length)] }));
  return { partial: left.length > 0, reasons: [...left, ...others] };
}

/** 종료 순서 4~5: 루트를 기준 브랜치로 바꾸고 실제 브랜치로 끝을 정한다. resumed는 앞 실행이 releasing으로 적고 멈춘 요청이다. */
function switchRoot(ctx, resumed) {
  const { project, record } = ctx, base = record.baseRef.slice(headsRef.length);
  /** 루트가 기준 브랜치에 있으면 마친다. 작업 브랜치도 아니면 되돌리지 않고 남긴다. 작업 브랜치에 있으면 null이다. */
  const settled = () => {
    const branch = currentBranch(project);
    // Git은 파일을 모두 옮긴 뒤에 HEAD를 바꾼다. 기준 브랜치에 있으면 전환은 끝난 것이고, 그 뒤의 변경은 사용자의 것이다.
    if (branch === base && containsCommit(project, record.head, 'HEAD')) return finishRelease(ctx);
    if (branch === record.branch) return null;
    settleRelease(ctx, 'releasing', [reasonOf(branch === base ? 'base-changed' : 'branch-changed', { values: [branch ?? 'HEAD'] })]);
    return 'unfinished';
  };
  /** 작업 브랜치에 그대로 있다. 멈춘 Git이 남겼을 수 있는 변경이 있으면 releasing을 남기고, 아니면 참여 중으로 되돌린다. */
  const kept = (called, { partial, reasons }) => {
    const stay = called && partial;
    settleRelease(ctx, stay ? 'releasing' : 'held', reasons, stay ? null : 'prepared');
    return stay ? 'unfinished' : 'held';
  };
  const before = settled();
  if (before) return before;
  const issues = switchIssues(ctx);
  if (issues.reasons.length) return kept(resumed, issues);
  checkOwn(ctx.own);
  ctx.step('switching');
  // 무시되는 파일도 덮지 않게 한다. 기본값은 묻지 않고 덮는다. 하위 모듈 안에는 이 보호가 닿지 않으므로 사용자 설정과 관계없이 옮기지 않는다.
  gitWrite(project, ['switch', '--quiet', '--no-guess', '--no-overwrite-ignore', '--no-recurse-submodules', base]);
  ctx.step('git-done');
  const after = settled();
  if (after) return after;
  const left = switchIssues(ctx);
  const inWay = changedPaths(project, record.head, record.baseOid, '--diff-filter=A').filter(file => presentOrUnknown(path.join(project, file)));
  return kept(true, left.reasons.length ? left : { partial: false, reasons: [reasonOf('switch-refused', { paths: inWay })] });
}

/** 참여를 끝낸 상태와 history를 함께 쓴다. */
function finishRelease(ctx) {
  const { record } = ctx, base = record.baseRef.slice(headsRef.length);
  const { plan, file } = planRemovalHistory(ctx, [
    `- What / Why: 맡은 Task ${record.tasks.length}개를 모두 반영한 루트를 ${record.branch}에서 ${base}(으)로 되돌리고 배정 참여를 끝냈다`,
    `- Commit: 없음(브랜치 전환만). 작업 브랜치 ${record.head}, 기준 브랜치 ${record.baseOid}`,
    '- Environment: 로컬 관리 루트',
    '- Verification: 결과 수집·통합·기준 브랜치 반영과 전환 뒤의 브랜치를 확인했다',
    `- Request / Approval: ${record.approval.checkedAt} · ${record.approval.evidence}`,
    `- Related: 배정 ${record.batchId} · Operation ${ctx.operationId}`,
    '- Status: 완료',
  ], 'activity-change-root-release');
  record.history = plan.record;
  settleRelease(ctx, 'released', [], 'released', [file]);
  ctx.step('finished');
  return 'released';
}

/**
 * 맡은 Task를 모두 반영한 루트를 기준 브랜치로 되돌리고 배정 참여를 끝낸다(worktrees.md의 Root Release). 승인이 없으면 확인만 한다. 중단되면 같은
 * 요청 파일로 실제 브랜치부터 확인하고 이어 간다.
 * @param {string[]} args ['release', 관리 루트 절대 경로, 요청 파일 절대 경로]
 * @param {{onStep?:(name:string, detail?:object)=>void}} [hooks] 테스트가 단계 경계에서 중단하거나 변경을 만들려고 넘기는 콜백이다.
 */
export function releaseRoot(args, hooks = {}) {
  const ctx = { step: (name, detail) => hooks.onStep?.(name, detail), phase: 'checking', own: null, now: new Date(), record: null, saved: null,
    journalKind: 'release', journalTargets: releaseTarget, recordFolder: 'releases', readSaved: readRelease };
  let shownRelease = null;
  const finish = (status, { reason = null, operation = null, reasons = [] } = {}) => ({
    exit: ['ready', 'released'].includes(status) ? 0 : status === 'error' ? 2 : 1,
    result: { status, reason, operation, generation: ctx.registry?.value.generation ?? null, record: ctx.record?.history ?? null, release: shownRelease,
      reasons: reasons.map(cappedReason) } });
  const show = ({ batchId, branch, head, baseRef, baseOid, tasks }, fingerprint) => {
    shownRelease = { batchId, path: ctx.project, branch, head, base: baseRef.slice(headsRef.length), baseOid, tasks, fingerprint };
  };
  const unlock = () => {
    ctx.step('releasing');
    release(ctx.own);
    ctx.phase = 'released';
  };
  try {
    if (analysisUsage(args, 'release')) throw broken('usage');
    const project = projectPath(args[1]), request = readReleaseRequest(args[2]), control = controlFolder(project);
    if (!control) throw blocked('not-managed');
    const { exit, result: { mode, rootId, reason } } = inspect(['inspect', project]);
    if (exit !== 0) throw exit === 1 ? blocked(reason) : broken(reason);
    if (mode !== 'root') throw blocked('not-root');
    if (rootId !== request.rootId) throw blocked('root-mismatch');
    const { operationId, batchId, approval } = request;
    ctx.registry = readRegistry(control);
    Object.assign(ctx, { project, memory: path.dirname(control), control, rootId, operationId,
      request: { operationId, workspaceId: rootId, generation: ctx.registry.value.generation } });
    if (!approval) {
      const { found, reasons, fingerprint } = assessRelease(ctx, batchId);
      show(found, reasons.length ? null : fingerprint);
      return finish(reasons.length ? 'held' : 'ready', { reasons });
    }
    const same = () => {
      if (ctx.record && (ctx.record.batchId !== batchId || hashOf(ctx.record.approval) !== hashOf(approvalOf(approval)))) throw blocked('request-mismatch');
    };
    /** 앞 실행이 끝낸 요청이면 그 결과다. */
    const settled = () => {
      if (ctx.record?.state !== 'released') return null;
      show(ctx.record, approval.fingerprint);
      if (ctx.own) unlock();
      return finish('released');
    };
    const started = () => ctx.record?.state === 'releasing';
    /** 승인한 확인 결과와 지금이 같을 때만 시작한다. */
    const check = () => {
      const seen = assessRelease(ctx, batchId), { batches } = ctx.registry.value, batch = batches.find(item => item.batchId === batchId);
      show(seen.found, null);
      if (seen.reasons.length) return { reasons: seen.reasons };
      // 배정·자동 정리·반영의 승인은 참여 종료의 승인이 아니다.
      const reused = [...batches.flatMap(item => [item.approval, ...item.spaces.map(space => space.cleanupApproval)]),
        ...[...seen.view.ctx.promotions.values()].map(item => item.approval)].some(item => item?.evidence === approval.evidence);
      if (reused || approval.fingerprint !== seen.fingerprint || Date.parse(approval.checkedAt) < Date.parse(batch.approval.checkedAt)) {
        return { reasons: [reasonOf('approval-mismatch')] };
      }
      return seen;
    };
    loadRemoval(ctx);
    same();
    if (readContended(path.join(control, 'writer.lock'), lockKeys)?.operationId === operationId || endedMarkers(control, operationId).length > 0) {
      lockRemoval(ctx);
      same();
    }
    const before = settled();
    if (before) return before;
    if (!started()) {
      const first = check();
      if (first.reasons.length) {
        if (ctx.own) unlock();
        return finish('held', { reasons: first.reasons });
      }
    }
    ctx.step('matched');
    if (!ctx.own) {
      lockRemoval(ctx);
      // 잠금을 기다리는 사이 같은 요청의 다른 실행이 끝냈을 수 있다. 여기부터는 잠금 뒤에 읽은 기록으로만 정한다.
      same();
      const meanwhile = settled();
      if (meanwhile) return meanwhile;
    }
    const resumed = started();
    if (resumed) {
      const space = ctx.registry.value.batches.find(item => item.batchId === batchId).spaces.find(({ role }) => role === 'root');
      if (space?.state !== 'releasing' || space.branch !== ctx.record.branch) throw blocked('release-unreadable');
    } else {
      retentionControl(control, rootId, retentionWatch(), 'root', ctx.own);
      const seen = check();
      if (seen.reasons.length) {
        unlock();
        return finish('held', { reasons: seen.reasons });
      }
      const startedAt = stampOf(ctx.now);
      ctx.record = { version: 1, operationId, ...seen.found, approval: approvalOf(approval), state: 'releasing', reasons: [], history: null,
        startedAt, updatedAt: startedAt };
      settleRelease(ctx, 'releasing', [], 'releasing', resultCopies(ctx, seen.view, seen.space));
      ctx.step('begun');
    }
    show(ctx.record, approval.fingerprint);
    const status = switchRoot(ctx, resumed);
    unlock();
    if (status !== 'released') return finish(status, { reasons: ctx.record.reasons });
    // 전환은 끝났지만 Git이 지우지 못한 파일 등이 남았으면 함께 알린다. 읽지 못해도 종료한 결과는 그대로다.
    const files = uncommittedPaths(project, rootStatusArgs) ?? [];
    return finish(status, { reasons: files.length ? [reasonOf('root-dirty', { paths: files })] : [] });
  } catch (caught) {
    const { status, ...rest } = stoppedRemoval(ctx, caught);
    return finish(status, rest);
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
  const commands = { write, status, propose, impact, assign, provision, readiness, result, 'result-status': resultStatus, collect, integrate, promote, progress, preview, remove, release: releaseRoot };
  const { exit, result: output } = (Object.hasOwn(commands, args[0]) ? commands[args[0]] : inspect)(args);
  process.stdout.write(JSON.stringify(output) + '\n');
  process.exitCode = exit;
}
