import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import Module from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';

const actions = new Set(['create', 'cleanup-plan', 'cleanup-apply']);
const ownerFile = '.prj-memory-owner.json';
const windows = process.platform === 'win32';
const directoryFlag = 16;
const reparseFlag = 1024;
const preservedFlags = 1 | 2 | 4; // Read-only, hidden and system.
const markerLimit = 64 * 1024;
const recordLimit = 2 * 1024 * 1024;
const limits = new Set(['EACCES', 'EPERM', 'EBUSY', 'EROFS']);

class Refused extends Error {}

function below(parent, child) {
  const relative = path.relative(parent, child);
  return Boolean(relative) && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.normalize(value) !== value ||
      value.includes('\0') || (windows && (/^\\\\[?.]\\/.test(value) || /:/.test(value.slice(path.parse(value).root.length))))) {
    throw new Error('expected an absolute normalized path');
  }
  return value;
}

function statOrMissing(p) {
  return fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
}

function identity(stat) {
  return stat.dev + ':' + stat.ino;
}

function matches(a, b) {
  return a && b && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode;
}

function chain(p) {
  const result = [p];
  while (path.dirname(p) !== p) {
    p = path.dirname(p);
    result.unshift(p);
  }
  return result;
}

// Node's link type does not represent every Windows reparse tag. Query attributes
// through a read-only system executable, with path data on stdin.
const windowsQuery = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)',
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  '$query = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$flags = [Collections.Generic.Dictionary[string,int]]::new([StringComparer]::Ordinal)',
  // Windows PowerShell에서도 속성 조회와 열거에만 확장 경로를 쓴다. 입력과 반환 키는 원래 절대 경로다.
  'function ConvertTo-AttributePath([string] $value) {',
  String.raw`  if ($value -cmatch '^[A-Za-z]:\\') { return '\\?\' + $value }`,
  String.raw`  if ($value -cmatch '^\\\\(?![?.]\\)[^\\]+\\[^\\]+') { return '\\?\UNC\' + $value.Substring(2) }`,
  '  throw "unexpected Windows attribute path"',
  '}',
  'function Read-SafeAttributes([string] $leaf) {',
  '  $chain = [Collections.Generic.Stack[string]]::new()',
  '  $part = ConvertTo-AttributePath $leaf',
  '  while ($part) { $chain.Push($part); $part = [IO.Path]::GetDirectoryName($part) }',
  '  while ($chain.Count) {',
  '    $part = $chain.Pop()',
  '    $a = [int][IO.File]::GetAttributes($part)',
  '    if ($chain.Count -and (($a -band 1024) -or -not ($a -band 16))) { throw "unsafe path ancestor" }',
  '  }',
  '  return $a',
  '}',
  '$userTemp = [IO.Path]::GetTempPath()',
  'foreach ($leaf in $query.paths) { $flags[$leaf] = Read-SafeAttributes $leaf }',
  'if ($query.includeTemp) {',
  '  $tempFolder = $userTemp.TrimEnd([char]92)',
  '  if ($tempFolder.Length -le 2) { throw "invalid temporary root" }',
  '  $flags[$tempFolder] = Read-SafeAttributes $tempFolder',
  '}',
  'if ($query.tree) {',
  '  $stack = [Collections.Generic.Stack[string]]::new()',
  '  $nativeRoot = ConvertTo-AttributePath $query.tree',
  '  $stack.Push($nativeRoot)',
  '  $flags[$query.tree] = Read-SafeAttributes $query.tree',
  '  while ($stack.Count) {',
  '    $leaf = $stack.Pop()',
  '    $a = [int][IO.File]::GetAttributes($leaf)',
  '    $flags[$query.tree + $leaf.Substring($nativeRoot.Length)] = $a',
  '    if (($a -band 16) -and -not ($a -band 1031)) {',
  '      foreach ($child in [IO.Directory]::EnumerateFileSystemEntries($leaf)) {',
  '        if (-not $child.StartsWith($leaf + [char]92, [StringComparison]::Ordinal)) { throw "unexpected Windows entry path" }',
  '        $stack.Push($child)',
  '      }',
  '    }',
  '  }',
  '}',
  '[Console]::Write((@{ temp = $userTemp; system = [Environment]::GetFolderPath("Windows"); attributes = $flags } | ConvertTo-Json -Compress -Depth 4))',
].join('\n');

function windowsInfo(paths = [], tree, includeTemp = false) {
  const system = absolute(process.env.SystemRoot ?? process.env.windir);
  const binary = path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const run = spawnSync(binary, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsQuery, 'utf16le').toString('base64'),
  ], { input: JSON.stringify({ paths, tree, includeTemp }), encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 60000 });
  if (run.error || run.status !== 0) throw new Refused('Windows attributes could not be verified');
  const result = JSON.parse(run.stdout);
  if (!result.system || path.resolve(result.system).toLowerCase() !== system.toLowerCase()) throw new Refused('Windows system directory could not be verified');
  return result;
}

function realEntry(p, kind, knownAttributes) {
  absolute(p);
  for (const part of chain(p)) {
    const st = statOrMissing(part);
    if (!st || st.isSymbolicLink() || (part !== p ? !st.isDirectory() : !st[kind]())) {
      throw new Refused('expected a real ' + (part === p ? kind.slice(2).toLowerCase() : 'directory'));
    }
  }
  if (windows) {
    const attributes = (knownAttributes ?? windowsInfo([p]).attributes)[p];
    if (!Number.isInteger(attributes) || attributes & reparseFlag) throw new Refused('attributes unavailable or reparse point');
  }
  if (fs.realpathSync.native(p) !== p) throw new Refused('path differs from its real location');
  const st = statOrMissing(p);
  if (!st || st.isSymbolicLink() || !st[kind]() || st.ino === 0n) throw new Refused('file identity unavailable');
  return st;
}

export function isWindowsSystemLocation(temp, system) {
  const local = path.win32.relative(system, temp);
  return local === '' || local !== '..' && !local.startsWith('..\\') && !path.win32.isAbsolute(local);
}

export function mountPoints(text, platform) {
  const rows = text.trimEnd().split('\n');
  const result = rows.map(row => {
    let target;
    if (platform === 'linux') {
      const parts = row.split(' ');
      if (parts.length < 10 || !parts.includes('-')) throw new Refused('invalid mount table');
      target = parts[4].replace(/\\([0-7]{3})/g, (_, value) => String.fromCharCode(parseInt(value, 8)));
    } else if (platform === 'darwin') {
      // The system listing places the target between " on " and the final options.
      const options = row.match(/ \([^()\r\n]*\)$/);
      const fields = options ? row.slice(0, options.index).split(' on ') : [];
      if (fields.length !== 2 || !fields[0]) throw new Refused('ambiguous mount table');
      target = fields[1];
    } else {
      throw new Refused('mount boundary check unavailable on this host');
    }
    if (!path.posix.isAbsolute(target)) throw new Refused('invalid mount point');
    return target;
  });
  if (!result.includes('/')) throw new Refused('mount table has no root');
  return result;
}

export function hasMountBoundary(folder, mounts) {
  return mounts.some(mount => {
    const inside = path.posix.relative(folder, mount);
    return inside === '' || inside !== '..' && !inside.startsWith('../') && !path.posix.isAbsolute(inside);
  });
}

function requireMountBoundary(folder) {
  if (windows) return;
  let table;
  if (process.platform === 'linux') {
    try {
      table = fs.readFileSync('/proc/self/mountinfo', 'utf8');
    } catch {
      throw new Refused('mount boundaries could not be read');
    }
  } else if (process.platform === 'darwin') {
    const result = spawnSync('/sbin/mount', [], { encoding: 'utf8', timeout: 10000 });
    if (result.error || result.status !== 0) throw new Refused('mount boundaries could not be read');
    table = result.stdout;
  } else {
    throw new Refused('mount boundary check unavailable on this host');
  }
  const mounts = mountPoints(table, process.platform);
  if (hasMountBoundary(folder, mounts)) throw new Refused('mounted path is inside the cleanup scope');
}

/** 무쓰기 점검에서 순회 전에 마운트 경계를 확인한다. Windows는 각 항목에서 재분석 지점을 거를 속성도 돌려준다. */
export function treeAttributes(folder) {
  if (windows) return windowsInfo([], folder).attributes;
  requireMountBoundary(folder);
  return null;
}

function tempDirectory(project) {
  const info = windows ? windowsInfo([project], undefined, true) : null;
  const configured = path.resolve(info ? info.temp : os.tmpdir());
  const temp = windows ? configured : fs.realpathSync(configured);
  if (temp === path.parse(temp).root || (info && isWindowsSystemLocation(temp, info.system))) {
    throw new Refused('system location is outside the user temporary scope');
  }
  realEntry(temp, 'isDirectory', info?.attributes);
  realEntry(project, 'isDirectory', info?.attributes);
  return temp;
}

function fileText(p, limit, attributes) {
  const initial = realEntry(p, 'isFile', attributes);
  if (initial.size > BigInt(limit)) throw new Error('file exceeds input limit');
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const end = fs.fstatSync(fd, { bigint: true });
    if (!matches(initial, end) || initial.size !== end.size || end.mtimeNs !== initial.mtimeNs) {
      throw new Refused('input changed during verification');
    }
    const buffer = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true });
    if (!matches(end, after) || end.size !== after.size || after.mtimeNs !== end.mtimeNs) {
      throw new Refused('input changed while reading');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } finally {
    fs.closeSync(fd);
  }
}

function requestOf(file, action) {
  const data = JSON.parse(fileText(file, markerLimit));
  const base = ['project', 'scope', 'plan', 'phase', 'task'];
  const fields = action === 'create' ? [...base, 'purpose'] : [...base, 'path', 'nonce', 'fileId'];
  if (action === 'cleanup-apply') fields.push('newPath', 'recordDir');
  if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !fields.includes(key))) {
    throw new Error('unexpected request fields');
  }
  const commonIds = typeof data.plan === 'string' && /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.plan) &&
    typeof data.phase === 'string' && /^P\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.phase);
  const ownerIds = data.scope === 'phase' ? data.task === null :
    data.scope === 'task' && typeof data.task === 'string' && /^P\d{2}-T\d{2}$/.test(data.task) && data.task.slice(0, 3) === data.phase?.slice(0, 3);
  if (!commonIds || !ownerIds) throw new Error('invalid scope or owner identity');
  absolute(data.project);
  if (action === 'create') {
    if (typeof data.purpose !== 'string' || !data.purpose.trim() || /[\x00-\x1f\x7f]/.test(data.purpose)) throw new Error('invalid purpose');
  } else {
    absolute(data.path);
    if (typeof data.nonce !== 'string' || !data.nonce || data.nonce.length > 256 || /[\x00-\x1f\x7f]/.test(data.nonce)) throw new Error('invalid nonce');
    const legacyPlan = action === 'cleanup-plan' && data.scope === 'task' && !Object.hasOwn(data, 'fileId');
    if (!legacyPlan && (typeof data.fileId !== 'string' || !/^\d+:[1-9]\d*$/.test(data.fileId))) throw new Error('invalid file identity');
    if (action === 'cleanup-apply') absolute(data.newPath);
  }
  return data;
}

function prefix(owner) {
  return 'prj-memory-' + owner.plan + '-' + (owner.scope === 'phase' ? owner.phase + '-shared-' : owner.task + '-');
}

function ownedLocation(temp, p, owner, moved = false) {
  const name = path.basename(p);
  if (path.dirname(p) !== temp || below(owner.project, p) || below(p, owner.project) || p === owner.project) {
    throw new Refused('path is outside the owned temporary scope');
  }
  if (moved) {
    if (!p.startsWith(owner.path + '.cleanup-') || !/^[a-f0-9]{32}$/.test(p.slice((owner.path + '.cleanup-').length))) {
      throw new Refused('invalid recorded move destination');
    }
  } else if (!name.startsWith(prefix(owner)) || !/^[A-Za-z0-9-]+$/.test(name.slice(prefix(owner).length))) {
    throw new Refused('folder name does not match its owner');
  }
}

function verifyOwner(folder, expected) {
  const markerPath = path.join(folder, ownerFile);
  const attributes = windows ? windowsInfo([folder, markerPath]).attributes : undefined;
  const initial = realEntry(folder, 'isDirectory', attributes);
  if (expected.fileId !== undefined && identity(initial) !== expected.fileId) throw new Refused('file identity mismatch');
  let marker;
  try {
    marker = JSON.parse(fileText(markerPath, markerLimit, attributes));
  } catch {
    throw new Refused('owner marker missing, linked or unreadable');
  }
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) throw new Refused('invalid owner marker');
  const hasScope = Object.hasOwn(marker, 'scope');
  if (hasScope && expected.fileId === undefined) throw new Refused('recorded file identity missing');
  const scope = hasScope ? marker.scope : 'task';
  if (scope !== expected.scope || ['project', 'path', 'plan', 'phase', 'task', 'nonce'].some(key => marker[key] !== expected[key]) ||
      typeof marker.purpose !== 'string' || !marker.purpose.trim() || typeof marker.createdAt !== 'string' || !Number.isFinite(Date.parse(marker.createdAt))) {
    throw new Refused('owner marker mismatch');
  }
  if (!matches(initial, statOrMissing(folder))) throw new Refused('folder changed during ownership check');
  return initial;
}

function create(request, temp, result) {
  if (temp === request.project || below(request.project, temp)) throw new Refused('temporary root is inside the project');
  const folder = fs.mkdtempSync(path.join(temp, prefix(request)));
  result.path = folder;
  ownedLocation(temp, folder, request);
  const folderStat = realEntry(folder, 'isDirectory');
  const marker = { ...request, path: folder, nonce: randomBytes(24).toString('hex'), createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(folder, ownerFile), JSON.stringify(marker, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  result.nonce = marker.nonce;
  result.fileId = identity(folderStat);
}

function inlineDestination(line, offset) {
  const input = line.slice(offset).trimStart();
  if (input.startsWith('<')) {
    const match = input.match(/^<([^>]+)>(?=\s|\))/);
    return match?.[1];
  }
  let depth = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '\\' && /[()[\] <>\\]/.test(input[i + 1] ?? '')) {
      i++;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      if (depth === 0) return input.slice(0, i);
      depth--;
    } else if (/\s/.test(ch)) {
      // Bare destinations end at whitespace; the optional title is separate.
      if (depth === 0 && /^\s+(?:(?:"[^"]*"|'[^']*'|\([^()]*\))\s*)?\)/.test(input.slice(i))) return input.slice(0, i);
      return undefined;
    }
  }
  return undefined;
}

function markdownTargets(text) {
  const output = [];
  let fence;
  for (const line of text.split(/\r?\n/)) {
    const delimiter = line.match(/^ {0,3}([~\x60]{3,})(.*)$/);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length && !delimiter[2].trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    const cleaned = line.replace(/\x60+[^\x60]*\x60+/g, '');
    const reference = cleaned.match(/^ {0,3}\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/);
    if (reference) output.push(reference[1] ?? reference[2]);
    for (const opener of cleaned.matchAll(/\]\(/g)) {
      const target = inlineDestination(cleaned, opener.index + opener[0].length);
      if (target) output.push(target.replace(/\\([()[\] <>])/g, '$1'));
    }
  }
  return output;
}

function localTarget(value, record) {
  try {
    if (/^file:/i.test(value)) return fileURLToPath(value);
    if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !path.isAbsolute(value)) return null;
    if (!value || value.startsWith('//') || value.startsWith('#')) return null;
    const target = decodeURIComponent(value.split(/[?#]/, 1)[0]);
    return target ? path.resolve(path.dirname(record), target) : null;
  } catch {
    return null;
  }
}

function recordLinks(request) {
  if (!Object.hasOwn(request, 'recordDir')) return [];
  const folder = absolute(request.recordDir);
  if (folder !== request.project && !below(request.project, folder)) throw new Refused('record folder is outside the project');
  realEntry(folder, 'isDirectory');
  const links = [];
  for (const file of fs.readdirSync(folder, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.md')) continue;
    const record = path.join(folder, file.name);
    const targets = new Set(markdownTargets(fileText(record, recordLimit)).map(value => localTarget(value, record)).filter(Boolean));
    for (const target of targets) links.push({ record, target });
  }
  return links;
}

function removeContents(folder, original, rootStat, result) {
  const flags = windows ? windowsInfo([], folder).attributes : null;
  const retain = (p, reason) => result.kept.push({ path: p, reason });
  const rootMarker = path.join(folder, ownerFile);
  const removed = p => result.removed.push(path.join(original, path.relative(folder, p)));
  const verify = (p, expected) => {
    const current = statOrMissing(p);
    if (!matches(expected, current)) throw new Refused('filesystem entry changed');
  };

  function removeEntry(p, st, parent, parentStat) {
    verify(folder, rootStat);
    verify(parent, parentStat);
    if (fs.realpathSync.native(parent) !== parent) throw new Refused('entry parent path changed');
    verify(p, st);
    if (st.dev !== rootStat.dev) throw new Refused('entry crosses a filesystem boundary');
    if (windows) {
      const attributes = flags[p];
      if (!Number.isInteger(attributes)) throw new Refused('entry missing from Windows attribute check');
      if (attributes & preservedFlags) {
        retain(p, 'protected Windows attributes');
        return;
      }
      if (attributes & reparseFlag && !st.isSymbolicLink()) {
        retain(p, 'unsupported reparse point');
        return;
      }
      if (Boolean(attributes & reparseFlag) !== st.isSymbolicLink() ||
          !st.isSymbolicLink() && Boolean(attributes & directoryFlag) !== st.isDirectory()) {
        throw new Refused('entry type changed');
      }
    }
    if (!st.isDirectory() && !st.isFile() && !st.isSymbolicLink()) throw new Refused('unsupported filesystem entry');
    try {
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(p)) {
          verify(p, st);
          const entry = path.join(p, name);
          removeEntry(entry, statOrMissing(entry), p, st);
        }
        verify(p, st);
        if (fs.readdirSync(p).length) {
          retain(p, 'directory has retained entries');
          return;
        }
        fs.rmdirSync(p);
      } else {
        fs.unlinkSync(p);
      }
      removed(p);
    } catch (error) {
      if (!limits.has(error.code)) throw error;
      retain(p, error.code);
    }
  }

  verify(folder, rootStat);
  if (windows && (!Number.isInteger(flags[folder]) || flags[folder] & reparseFlag)) throw new Refused('moved folder attributes changed');
  if (windows && flags[folder] & preservedFlags) {
    retain(folder, 'protected Windows attributes');
    return;
  }

  const markerStat = statOrMissing(rootMarker);
  if (!markerStat?.isFile() || markerStat.isSymbolicLink()) throw new Refused('owner marker changed');
  const markerText = fileText(rootMarker, markerLimit, flags ?? undefined);
  for (const name of fs.readdirSync(folder)) {
    verify(folder, rootStat);
    const entry = path.join(folder, name);
    if (entry !== rootMarker) removeEntry(entry, statOrMissing(entry), folder, rootStat);
  }
  verify(folder, rootStat);
  if (fs.readdirSync(folder).some(name => name !== ownerFile)) {
    retain(folder, 'directory has retained entries; owner marker preserved');
    return;
  }
  removeEntry(rootMarker, markerStat, folder, rootStat);
  verify(folder, rootStat);
  if (fs.readdirSync(folder).length) {
    retain(folder, 'directory has retained entries');
    return;
  }
  try {
    fs.rmdirSync(folder);
    removed(folder);
  } catch (error) {
    if (!limits.has(error.code)) throw error;
    retain(folder, error.code);
    try {
      verify(folder, rootStat);
      if (fs.realpathSync.native(folder) !== folder || fs.readdirSync(folder).length) return;
      fs.writeFileSync(rootMarker, markerText, { flag: 'wx', mode: 0o600 });
      const removedMarker = result.removed.indexOf(path.join(original, ownerFile));
      if (removedMarker >= 0) result.removed.splice(removedMarker, 1);
    } catch (restoreError) {
      retain(rootMarker, 'owner marker could not be restored: ' + (restoreError.code ?? restoreError.message));
    }
  }
}

function cleanup(request, temp, action, result) {
  ownedLocation(temp, request.path, request);
  result.path = request.path;
  result.nonce = request.nonce;
  result.fileId = request.fileId;
  if (action === 'cleanup-plan') {
    result.fileId = identity(verifyOwner(request.path, request));
    requireMountBoundary(request.path);
    do {
      result.newPath = request.path + '.cleanup-' + randomBytes(16).toString('hex');
    } while (statOrMissing(result.newPath));
    return;
  }

  ownedLocation(temp, request.newPath, request, true);
  result.newPath = request.newPath;
  result.removed = [];
  result.kept = [];
  result.brokenLinks = [];
  const original = statOrMissing(request.path);
  const moved = statOrMissing(request.newPath);
  if (Boolean(original) === Boolean(moved)) throw new Refused('expected exactly one recorded folder');
  const active = original ? request.path : request.newPath;
  const before = verifyOwner(active, request);
  requireMountBoundary(active);
  const links = recordLinks(request);

  if (original) {
    if (!matches(before, statOrMissing(active)) || statOrMissing(request.newPath)) {
      throw new Refused('move paths changed');
    }
    fs.renameSync(active, request.newPath);
  }

  try {
    const after = verifyOwner(request.newPath, request);
    if (!matches(before, after)) throw new Refused('folder identity changed after move');
    requireMountBoundary(request.newPath);
    removeContents(request.newPath, request.path, after, result);
  } finally {
    const removed = new Set(result.removed);
    result.brokenLinks = links.filter(({ target }) => removed.has(target) ||
      (target === request.newPath || below(request.newPath, target)) &&
      removed.has(path.join(request.path, path.relative(request.newPath, target))));
  }
}

function main(args) {
  const [action, file] = args;
  const result = { status: 'ok', action: action ?? null };
  let code = 0;
  try {
    if (args.length !== 2 || !actions.has(action)) throw new Error('expected <create|cleanup-plan|cleanup-apply> <request.json>');
    const request = requestOf(file, action);
    const temp = tempDirectory(request.project);
    if (action === 'create') create(request, temp, result);
    else cleanup(request, temp, action, result);
  } catch (error) {
    code = error instanceof Refused ? 1 : 2;
    result.status = code === 1 ? 'refused' : 'error';
    result.kept ??= [];
    let remaining = result.path ?? null;
    if (result.newPath) {
      try { if (statOrMissing(result.newPath)) remaining = result.newPath; }
      catch { remaining = result.newPath; }
    }
    result.kept.push({ path: remaining, reason: error.code ?? error.message });
  }
  process.stdout.write(JSON.stringify(result) + '\n');
  return code;
}

// 이 파일을 node로 직접 실행했는지 import.meta로 알려 준다. Node는 시작 파일의 링크를 풀어 열지만 argv[1]에는 부른 경로(설치 링크 등)를 그대로 둔다.
// 이 파일을 본 실행보다 먼저 불러오거나, 주소를 바꾸는 로더나 --entry-url을 쓰는 실행까지 맞추지는 않는다.
function startedDirectly({ main, url }) {
  // main은 Node 22.18보다 낮은 버전과 23, 24.0~24.1에 없고, --import로 먼저 불러온 시작 파일에서는 false다. 그때는 경로를 견준다.
  if (main) return true;
  // 표준 입력(-)이나 -e, -p로 실행하면 argv[1]은 시작 파일이 아니다. 작업자 스레드는 부모의 -e를 물려받지만 argv[1]은 자기 시작 파일이다.
  const called = process.argv[1];
  if (!called || called === '-' || (isMainThread && process.execArgv.some(arg => /^(?:-e|-p|-pe|--eval|--print)(?:=|$)/.test(arg)))) return false;
  // 링크를 풀지는 옵션마다 달라서, Node가 시작 파일을 찾을 때 쓰는 함수에 맡긴다. 문서에는 없지만 main이 없는 버전에는 모두 있다.
  const start = Module._findPath?.(path.resolve(called), null, true);
  // 주소 뒤의 ?는 로더가 붙이기도 해서 보지 않는다.
  return Boolean(start) && pathToFileURL(start).href === url.split(/[?#]/)[0];
}

if (startedDirectly(import.meta)) {
  process.exitCode = main(process.argv.slice(2));
}
