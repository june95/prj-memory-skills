// Optional Windows evidence for the skill audit, read only when the caller asks for it. With the
// current user's permissions it lists one folder, the running process names, the DNS cache and
// event logs that already exist; it changes and enables nothing. Only rule ids, counts and times
// leave this module, and records that are missing or refused are never reported as not found.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { win32 } from 'node:path';
import { RULESET } from './audit-rules.mjs';

const DAY = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 7;
const MAX_DAYS = 30;
// The sources of one kind share its time and items; the total covers the whole inspection.
const KIND_MS = 10_000;
const KIND_ITEMS = 10_000;
const TOTAL_MS = 40_000;
const OUTPUT_BYTES = 8 * 1024 * 1024;
// The end of a time budget is kept back for finishing: a second look at the listed path, or the
// answer of a program stopped at its limit.
const reserve = (ms) => Math.max(0, Math.min(1_000, ms / 10));

const HOSTS = new Map(RULESET.indicators.filter((item) => item.kind === 'host').map((item) => [item.value, item.id]));
// The report names these two, the current and the earlier executable, in the ICM folder.
const FILES = new Map(['artifact:dropper-file', 'artifact:dropper-file-old'].map((id) => {
  const item = RULESET.indicators.find((entry) => entry.id === id);
  if (!item) throw new Error('invalid ruleset');
  return [item.value.toLowerCase(), item.id];
}));

const DNS_CLIENT = 'Microsoft-Windows-DNS-Client/Operational';
const SYSMON = 'Microsoft-Windows-Sysmon/Operational';
const SOURCES = [
  { provider: 'icmFiles', kind: 'artifact', read: readFolder },
  { provider: 'processes', kind: 'process', read: readProcesses },
  { provider: 'dnsCache', kind: 'dnsCache', read: readDnsCache },
  { provider: 'dnsClientLog', kind: 'dnsHistory', read: readEvents, log: DNS_CLIENT, id: 3008, field: 'QueryName' },
  { provider: 'sysmonDns', kind: 'dnsHistory', read: readEvents, log: SYSMON, id: 22, field: 'QueryName' },
  { provider: 'securityProcess', kind: 'processHistory', read: readEvents, log: 'Security', id: 4688, field: 'NewProcessName', basename: true },
  { provider: 'sysmonProcess', kind: 'processHistory', read: readEvents, log: SYSMON, id: 1, field: 'Image', basename: true },
];

// Fixed scripts for Windows PowerShell. Times and names arrive as JSON on standard input and are
// only ever parameters; only system modules can load. Each record leaves as its own flushed line,
// so a stopped process keeps what it read, and text goes as base64, so nothing a record holds can
// end a line or pose as another one. Only the `provider` part reaches the system.
const PROLOGUE = String.raw`$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$query = [Console]::In.ReadToEnd() | ConvertFrom-Json
$state = 'ok'
$truncated = $false
$expired = $false
$count = 0
function Format-Text($text) { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$text)) }
`;
const EPILOGUE = String.raw`[Console]::Out.WriteLine(('e {0} {1} {2} {3}' -f $state, [int]$truncated, [int]$expired, $count))
`;
const DNS_CACHE_SCRIPT = PROLOGUE + String.raw`# provider: the system's DNS client cache
function Get-CacheRows {
  Import-Module -Name ([IO.Path]::Combine($PSHOME, 'Modules', 'DnsClient', 'DnsClient.psd1'))
  DnsClient\Get-DnsClientCache
}
# end of provider
try {
  # No row past the limit is read, so reaching it may leave some unread.
  Get-CacheRows | Select-Object -First ([int]$query.limit) | ForEach-Object {
    $count += 1
    [Console]::Out.WriteLine(('r {0} {1}' -f (Format-Text $_.Entry), (Format-Text $_.Name)))
  }
  if ($count -ge $query.limit) { $truncated = $true }
} catch {
  $state = if ($_.CategoryInfo.Category -eq 'PermissionDenied') { 'denied' } else { 'error' }
}
` + EPILOGUE;
// Newest records first, so a limit or a time budget keeps the most recent ones.
const EVENTS_SCRIPT = PROLOGUE + String.raw`function Format-Utc($time) { $time.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', [Globalization.CultureInfo]::InvariantCulture) }
function Read-Utc($text) { [DateTime]::Parse($text, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind) }
# provider: the existing event logs
function Open-Log($name) {
  $path = [System.Diagnostics.Eventing.Reader.PathType]::LogName
  $enabled = [System.Diagnostics.Eventing.Reader.EventLogConfiguration]::new($name).IsEnabled
  $oldest = [System.Diagnostics.Eventing.Reader.EventLogReader]::new([System.Diagnostics.Eventing.Reader.EventLogQuery]::new($name, $path, '*'))
  @{ enabled = $enabled; first = $oldest.ReadEvent() }
}
function Open-Search($name, $filter, $field) {
  $search = [System.Diagnostics.Eventing.Reader.EventLogQuery]::new($name, [System.Diagnostics.Eventing.Reader.PathType]::LogName, $filter)
  $search.ReverseDirection = $true
  @{
    reader = [System.Diagnostics.Eventing.Reader.EventLogReader]::new($search)
    selector = [System.Diagnostics.Eventing.Reader.EventLogPropertySelector]::new([string[]]@("Event/EventData/Data[@Name='$field']"))
  }
}
# end of provider
try {
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $log = [string]$query.log
  $opened = Open-Log $log
  $oldest = '-'
  # The oldest record is a read like any other and counts toward the limit.
  if ($null -ne $opened.first) { $count = 1; $oldest = Format-Utc $opened.first.TimeCreated }
  [Console]::Out.WriteLine(('m {0} {1}' -f [int][bool]$opened.enabled, $oldest))
  $filter = "*[System[(EventID={0}) and TimeCreated[@SystemTime>='{1}' and @SystemTime<='{2}']]]" -f [int]$query.id, (Format-Utc (Read-Utc $query.from)), (Format-Utc (Read-Utc $query.to))
  $search = Open-Search $log $filter ([string]$query.field)
  # No record past the limit is read, so reaching it may leave some unread.
  while ($true) {
    if ($count -ge $query.limit) { $truncated = $true; break }
    if ($watch.ElapsedMilliseconds -ge $query.budgetMs) { $expired = $true; break }
    $record = $search.reader.ReadEvent()
    if ($null -eq $record) { break }
    $count += 1
    # A record's time leaves only with the value read from it, and only if that came in time.
    $value = [string]$record.GetPropertyValues($search.selector)[0]
    if ($watch.ElapsedMilliseconds -ge $query.budgetMs) { $expired = $true; break }
    if ($query.basename) { $value = ($value -split '\\')[-1] }
    [Console]::Out.WriteLine(('r {0} {1}' -f (Format-Utc $record.TimeCreated), (Format-Text $value)))
  }
} catch [System.Diagnostics.Eventing.Reader.EventLogNotFoundException] {
  $state = 'absent'
} catch [System.UnauthorizedAccessException] {
  $state = 'denied'
} catch {
  $state = 'error'
}
` + EPILOGUE;

const TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const isUtc = (time) => typeof time === 'string' && UTC_TIME.test(time) && Number.isFinite(Date.parse(time));

// The millisecond a zoned ISO 8601 time falls in, or NaN, and whether it lies past that
// millisecond's start; parts out of range are not rolled over.
function instant(text) {
  const parts = typeof text === 'string' ? TIME.exec(text) : null;
  if (!parts) return { time: NaN, later: false };
  const [, year, month, day, hour, minute, second = '0', fraction = '', sign, offsetHour = '0', offsetMinute = '0'] = parts;
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  if (date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)
    || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return { time: NaN, later: false };
  date.setUTCHours(Number(hour), Number(minute), Number(second), Number(fraction.slice(0, 3).padEnd(3, '0')));
  const offset = (Number(offsetHour) * 60 + Number(offsetMinute)) * 60_000;
  return { time: date.getTime() - (sign === '-' ? -offset : offset), later: /[1-9]/.test(fraction.slice(3)) };
}

const iso = (time) => new Date(time).toISOString();

const invalid = () => Object.assign(new TypeError('invalid Windows inspection request'), { code: 'invalidInput' });

// Only an own `requested: true` asks for evidence; nothing inherited counts.
const asked = (request) => typeof request === 'object' && request !== null
  && Object.hasOwn(request, 'requested') && request.requested === true;

// The caller's side of the opt-in: only an own `requested: true` leads to any read.
function parseRequest(request, now) {
  if (request === undefined || request === null) return null;
  if (typeof request !== 'object' || Array.isArray(request)) throw invalid();
  const requested = Object.hasOwn(request, 'requested') ? request.requested : undefined;
  if (requested === undefined || requested === false) return null;
  if (requested !== true || Object.keys(request).some((key) => key !== 'requested' && key !== 'since')) throw invalid();
  // A `since` the request only inherits is neither read nor replaced by the default.
  if ('since' in request && !Object.hasOwn(request, 'since')) throw invalid();
  const since = Object.hasOwn(request, 'since') ? request.since : undefined;
  const to = now();
  const from = since === undefined ? { time: to - DEFAULT_DAYS * DAY, later: false } : instant(since);
  if (!(from.time + (from.later ? 1 : 0) <= to && to - from.time <= MAX_DAYS * DAY)) throw invalid();
  return { from: from.time, to };
}

// A path on a local drive, spelled without `..`; shares and device paths are not used.
const localPath = (value) => typeof value === 'string' && /^[A-Za-z]:\\/.test(value)
  && !value.slice(2).includes(':') && win32.normalize(value) === value;
const sameFolder = (named, folder) => typeof named === 'string'
  && win32.normalize(named).replace(/\\$/, '').toLowerCase() === folder.replace(/\\$/, '').toLowerCase();

/** The Windows folder under the name the kernel keeps for it, or null; the environment is not asked. */
export function windowsRoot(realpath = fs.realpathSync.native) {
  try {
    const root = realpath('\\\\?\\GLOBALROOT\\SystemRoot');
    return localPath(root) ? root : null;
  } catch {
    return null;
  }
}

// The current user's profile folder as the system gives it, not as the environment says.
function userProfile(host) {
  try {
    const profile = host.profile();
    return localPath(profile) ? profile.replace(/(?<!:)\\$/, '') : null;
  } catch {
    return null;
  }
}

/** The entries of one folder by name and type, one at a time; no file is opened. */
export async function* folderEntries(folder) {
  for await (const entry of await fs.promises.opendir(folder)) {
    yield { name: entry.name, directory: entry.isDirectory(), link: entry.isSymbolicLink() };
  }
}

/** A path itself, not what it links to. */
export async function pathType(folder) {
  const stats = await fs.promises.lstat(folder);
  return { link: stats.isSymbolicLink(), directory: stats.isDirectory() };
}

const LATE = Symbol('late');

// The result of `start()`, unless the host clock passes `deadline` first: what it started is then
// no longer waited for, and whatever comes or fails after the deadline is only late.
async function within(host, deadline, start) {
  const ms = deadline - host.elapsed();
  if (!(ms > 0)) throw LATE;
  let timer;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(reject, Math.ceil(ms), LATE);
  });
  let result;
  try {
    result = await Promise.race([start(), late]);
  } catch (error) {
    throw host.elapsed() > deadline ? LATE : error;
  } finally {
    clearTimeout(timer);
  }
  if (host.elapsed() > deadline) throw LATE;
  return result;
}

// Reads up to `limit` items before `deadline`, passing each to `visit` until it returns false.
// Returns how the reading ended: 'done', 'stopped', 'limit' or 'timeout'. No item past the limit
// is read.
async function take(host, deadline, items, limit, visit) {
  const iterator = items[Symbol.asyncIterator]();
  try {
    for (let count = 0; ; count += 1) {
      if (count >= limit) return 'limit';
      const step = await within(host, deadline, () => iterator.next());
      if (step.done) return 'done';
      if (visit(step.value) === false) return 'stopped';
    }
  } catch (error) {
    if (error !== LATE) throw error;
    return 'timeout';
  } finally {
    iterator.return?.().catch(() => {}); // not awaited: an abandoned read may never end
  }
}

// Looks at each part from the drive down without following any: 'folder' only when every part is
// a plain folder and the path resolves to itself.
async function plainFolder(host, deadline, folder) {
  let current = win32.parse(folder).root;
  for (const part of ['', ...folder.slice(current.length).split('\\').filter(Boolean)]) {
    if (part) current = win32.join(current, part);
    const type = await within(host, deadline, () => host.stat(current));
    if (type.link) return 'link';
    if (!type.directory) return 'other';
  }
  const resolved = await within(host, deadline, () => host.realpath(folder));
  return resolved.toLowerCase() === folder.toLowerCase() ? 'folder' : 'link';
}

const systemFailure = (error) => {
  if (error === LATE) return 'timeout';
  if (!Number.isInteger(error?.errno)) throw error; // not an operating system failure
  return error.code === 'EACCES' || error.code === 'EPERM' ? 'denied' : 'error';
};

/**
 * Runs one program within its time, output and line limits. `stdout` is what arrived, whole or
 * not; `failure` says why it may be partial.
 */
export function runProgram({ file, args, input, cwd, env, timeoutMs, maxBytes, maxLines }) {
  return new Promise((resolve) => {
    let lines = 0;
    let capped = false;
    const finish = (error, stdout) => {
      const text = String(stdout ?? '');
      if (capped) resolve({ failure: 'lines', stdout: text.split('\n').slice(0, maxLines).map((line) => `${line}\n`).join('') });
      else resolve({ failure: error ? failureOf(error) : null, stdout: text });
    };
    try {
      const options = { cwd, env, timeout: timeoutMs, maxBuffer: maxBytes, windowsHide: true, encoding: 'utf8' };
      const child = childProcess.execFile(file, args, options, finish);
      if (maxLines !== undefined) {
        child.stdout?.on('data', (chunk) => {
          lines += String(chunk).split('\n').length - 1;
          if (!capped && lines >= maxLines) {
            capped = true;
            child.kill();
          }
        });
      }
      child.stdin?.on('error', () => {}); // a program may end before reading all of its input
      child.stdin?.end(input);
    } catch (error) {
      finish(error);
    }
  });
}

function failureOf(error) {
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'overflow';
  if (error.killed) return 'timeout';
  if (error.code === 'ENOENT') return 'missing';
  return error.code === 'EACCES' || error.code === 'EPERM' ? 'denied' : 'error';
}

const SYSTEM = {
  platform: process.platform,
  env: process.env,
  now: Date.now,
  elapsed: () => performance.now(),
  run: runProgram,
  entries: folderEntries,
  stat: pathType,
  realpath: (folder) => fs.promises.realpath(folder),
  windowsRoot,
  profile: () => os.userInfo().homedir,
};

// A substituted host must be whole, so that nothing missing from it reaches this computer.
function completeHost(host) {
  const methods = ['now', 'elapsed', 'run', 'entries', 'stat', 'realpath', 'windowsRoot', 'profile'];
  if (typeof host?.platform !== 'string' || !host.env || methods.some((name) => typeof host[name] !== 'function')) {
    throw new TypeError('incomplete host');
  }
  return host;
}

// Counts the rows that match an indicator; what the rows say is not kept.
function count(rows, rulesOf) {
  const ids = new Set();
  let matched = 0;
  for (const row of rows) {
    const found = rulesOf(row);
    if (found.length > 0) matched += 1;
    for (const id of found) ids.add(id);
  }
  return { matched, ruleIds: [...ids].sort() };
}

const known = (table, name) => (table.has(name) ? [table.get(name)] : []);
const hostRules = (name) => known(HOSTS, name.toLowerCase().replace(/\.$/, ''));
const fileRules = (name) => known(FILES, name.slice(Math.max(name.lastIndexOf('\\'), name.lastIndexOf('/')) + 1).toLowerCase());

const read = (rows, rulesOf, reasons, start, end, used) => (
  { state: reasons.length > 0 ? 'limited' : 'checked', observed: rows.length, ...count(rows, rulesOf), reasons, start, end, used });

const FAILURES = { timeout: 'timeout', overflow: 'limit', lines: 'limit', missing: 'unsupported', denied: 'denied', error: 'error' };

// Nothing was read: only why is known. `answered` means the script closed its own answer.
function unread(reasons, answered = false) {
  if (reasons.includes('unsupported') || reasons.includes('absent')) return { state: 'unsupported' };
  const state = ['denied', 'error'].find((code) => reasons.includes(code));
  return state ? { state, reasons } : { state: 'limited', observed: answered ? 0 : null, reasons };
}

// Only names are listed, down one fixed path below the current user's profile. Nothing that is a
// link or resolves elsewhere is opened. The path is checked again after the listing, and a link
// found then discards the names; a check that cannot finish leaves them marked partial.
async function readFolder(source, scope, budget, host) {
  const profile = userProfile(host);
  // A lookup that ends after the deadline is only late, whatever it found.
  if (host.elapsed() > budget.deadline) return unread(['timeout']);
  const local = profile === null ? null : win32.join(profile, 'AppData', 'Local');
  const named = host.env.LOCALAPPDATA;
  if (local === null || (named !== undefined && !sameFolder(named, local))) return { state: 'unsupported' };
  // The last part of the time is kept for checking the path again.
  const deadline = budget.deadline - reserve(budget.deadline - host.elapsed());
  const at = iso(host.now());
  const absent = { state: 'checked', observed: 0, start: at, end: at };
  const linked = { state: 'limited', reasons: ['link'] };
  const names = [];
  let used = 0;
  let folder = local;
  let listed = false;
  let failure = null;
  try {
    const root = await plainFolder(host, deadline, local);
    if (root !== 'folder') return root === 'link' ? linked : { state: 'error' };
    for (const name of ['microsoft', 'windows', 'icm']) {
      let found = null;
      const ended = await take(host, deadline, host.entries(folder), budget.items - used, (entry) => {
        used += 1;
        if (entry.name.toLowerCase() === name) found = entry;
        return found === null;
      });
      if (found === null) return ended === 'done' ? { ...absent, used } : { state: 'limited', reasons: [ended], used };
      if (found.link) return { ...linked, used };
      if (!found.directory) return { ...absent, used };
      folder = win32.join(folder, found.name);
    }
    listed = true;
    const ended = await take(host, deadline, host.entries(folder), budget.items - used, (entry) => {
      used += 1;
      if (!entry.directory) names.push(entry.name);
    });
    if (ended !== 'done') failure = ended;
  } catch (error) {
    failure = systemFailure(error);
  }
  if (listed) {
    const again = await plainFolder(host, budget.deadline, folder).catch(systemFailure);
    if (again === 'link') return { ...linked, used };
    if (again !== 'folder') failure ??= again === 'other' ? 'error' : again;
  }
  const reasons = failure === null ? [] : [failure];
  if (names.length === 0 && failure !== null) return { ...unread(reasons), used };
  return read(names, fileRules, reasons, at, at, used);
}

// The environment of a started program, from system values only. On Windows libuv copies some
// variables from the parent when they are missing, so each of those is given, empty if unused.
function toolEnv(root, system, profile) {
  const local = profile === null ? null : win32.join(profile, 'AppData', 'Local');
  const temp = win32.join(local ?? root, 'Temp');
  return {
    SystemRoot: root,
    windir: root,
    SystemDrive: root.slice(0, 2),
    PATH: system,
    PATHEXT: '.EXE',
    PSModulePath: win32.join(system, 'WindowsPowerShell', 'v1.0', 'Modules'),
    TEMP: temp,
    TMP: temp,
    USERPROFILE: profile ?? '',
    HOMEDRIVE: profile?.slice(0, 2) ?? '',
    HOMEPATH: profile?.slice(2) ?? '',
    LOGONSERVER: '',
    USERDOMAIN: '',
    USERNAME: '',
    ...(local === null ? {} : { APPDATA: win32.join(profile, 'AppData', 'Roaming'), LOCALAPPDATA: local }),
  };
}

// Programs come only from the system's own Windows folder, never from PATH, a profile or the
// current folder, and variables naming another folder stop the run. The time left is worked out
// just before the start, and a lookup or an answer that ends after the deadline is only late.
async function runTool(host, deadline, { program, args, input, maxLines }) {
  const late = { failure: 'timeout', stdout: '' };
  const root = host.windowsRoot();
  if (host.elapsed() > deadline) return late;
  const named = [host.env.SystemRoot, host.env.windir].filter((value) => value !== undefined);
  if (!localPath(root) || named.some((value) => !sameFolder(value, root))) return { failure: 'missing', stdout: '' };
  const system = win32.join(root, 'System32');
  const env = toolEnv(root, system, userProfile(host));
  const left = deadline - host.elapsed();
  const timeoutMs = Math.floor(left - reserve(left));
  if (!(timeoutMs >= 1)) return late;
  const result = await host.run({ file: win32.join(system, ...program), args, input: input(timeoutMs), cwd: system,
    env, timeoutMs, maxBytes: OUTPUT_BYTES, maxLines });
  return host.elapsed() > deadline ? late : result;
}

const powershell = (host, deadline, script, query) => runTool(host, deadline, {
  program: ['WindowsPowerShell', 'v1.0', 'powershell.exe'],
  args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  input: (timeoutMs) => JSON.stringify(query(timeoutMs)),
});

async function readProcesses(source, scope, budget, host) {
  const result = await runTool(host, budget.deadline, { program: ['tasklist.exe'], args: ['/FO', 'CSV', '/NH'],
    input: () => '', maxLines: budget.items });
  const lines = result.stdout.split('\n');
  if (result.failure) lines.pop(); // the last piece of a stopped output may be cut
  const rows = lines.map((line) => line.replace(/\r$/, '')).filter((line) => line.trim() !== '');
  const kept = rows.slice(0, budget.items);
  const names = kept.map((line) => /^"([^"]*)",/.exec(line)?.[1]).filter(Boolean);
  const reasons = result.failure ? [FAILURES[result.failure] ?? 'error'] : [];
  if (rows.length >= budget.items && !reasons.includes('limit')) reasons.push('limit');
  if (names.length < kept.length) reasons.push('format');
  const used = kept.length;
  // A process list is never empty, so a whole answer without a name is not one.
  if (names.length === 0) return result.failure ? { ...unread(reasons), used } : { state: 'error', used };
  const at = iso(host.now());
  return read(names, fileRules, reasons, at, at, used);
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const decoded = (field) => (BASE64.test(field) ? Buffer.from(field, 'base64').toString('utf8') : null);
const eventRecord = (fields) => {
  if (fields.length !== 2 || !isUtc(fields[0])) return null;
  const value = decoded(fields[1]);
  return value === null ? null : { time: fields[0], value };
};
const cacheRecord = (fields) => {
  const names = fields.map(decoded);
  return fields.length === 2 && !names.includes(null) ? names : null;
};
const logSettings = (fields) => (fields.length === 2 && /^[01]$/.test(fields[0]) && (fields[1] === '-' || isUtc(fields[1]))
  ? { enabled: fields[0] === '1', oldest: fields[1] === '-' ? null : fields[1] } : null);
const closing = (fields) => (fields.length === 4 && ['ok', 'absent', 'denied', 'error'].includes(fields[0])
  && /^[01]$/.test(fields[1]) && /^[01]$/.test(fields[2]) && /^\d{1,9}$/.test(fields[3])
  ? { state: fields[0], truncated: fields[1] === '1', expired: fields[2] === '1', records: Number(fields[3]) } : null);

// The lines of a fixed script: `m` the log's settings, `r` one record, `e` how it ended and how
// many records were read. Only whole lines of that shape count, the first other one ends the
// answer as broken, and records past the limit are dropped.
function answer(text, record, limit, settings = false) {
  const lines = text.split('\n');
  lines.pop(); // what follows the last line end is not a whole line
  const result = { meta: null, rows: [], end: null, broken: false, over: false };
  for (const line of lines) {
    const [tag, ...fields] = line.replace(/\r$/, '').split(' ');
    const open = result.end === null;
    // Records of a log follow its settings line.
    const row = open && tag === 'r' && (!settings || result.meta !== null) ? record(fields) : null;
    const meta = open && tag === 'm' && settings && result.meta === null ? logSettings(fields) : null;
    const end = open && tag === 'e' ? closing(fields) : null;
    if (row && result.rows.length < limit) result.rows.push(row);
    else if (row) result.over = true;
    else if (meta) result.meta = meta;
    // A log that was read names its settings first.
    else if (end && (end.state !== 'ok' || !settings || result.meta)) result.end = end;
    else {
      result.broken = true;
      break;
    }
  }
  return result;
}

// Why a reading may be short: how the program ended, else how the script closed its answer.
function ends(failure, { end, broken, over }) {
  const reasons = [];
  if (failure) reasons.push(FAILURES[failure] ?? 'error');
  else if (broken || !end) reasons.push('error');
  else {
    if (end.state !== 'ok') reasons.push(end.state);
    if (end.truncated) reasons.push('limit');
    if (end.expired) reasons.push('timeout');
  }
  if (over && !reasons.includes('limit')) reasons.push('limit');
  return reasons;
}

// How many records a program read. Without its closing count nothing tells how far it got, so the
// whole allowance counts as used, unless the program could not be started.
function consumed(failure, { rows, end, broken }, limit) {
  if (end && !broken) return Math.max(end.records, rows.length);
  return (failure === 'missing' || failure === 'denied') && rows.length === 0 ? 0 : limit;
}

async function readDnsCache(source, scope, budget, host) {
  const result = await powershell(host, budget.deadline, DNS_CACHE_SCRIPT, () => ({ limit: budget.items }));
  const data = answer(result.stdout, cacheRecord, budget.items);
  const rows = data.rows.filter((row) => row.some(Boolean));
  const reasons = ends(result.failure, data);
  const used = consumed(result.failure, data, budget.items);
  if (rows.length < data.rows.length) reasons.push('format');
  const at = iso(host.now());
  if (data.rows.length === 0) {
    if (reasons.length === 0) return { state: 'noRecords', observed: 0, start: at, end: at, used };
    return { ...unread(reasons, data.end !== null), used };
  }
  if (rows.length === 0) return { state: 'error', reasons, used };
  return read(rows, ([entry, name]) => [...hostRules(entry), ...hostRules(name)], reasons, at, at, used);
}

async function readEvents(source, scope, budget, host) {
  const { log, id, field, basename = false } = source;
  // The script stops reading before the process limit, so that it can close its answer.
  const result = await powershell(host, budget.deadline, EVENTS_SCRIPT, (ms) => ({ log, id, field, basename,
    from: iso(scope.from), to: iso(scope.to), limit: budget.items, budgetMs: Math.max(Math.floor(ms / 2), ms - 2_000) }));
  const data = answer(result.stdout, eventRecord, budget.items, true);
  const used = consumed(result.failure, data, budget.items);
  // A log that vanished after it was opened is a failed read, not an unsupported source.
  const reasons = ends(result.failure, data).map((code) => (code === 'absent' && data.meta ? 'error' : code));
  // Records are read newest first: a read cut short reaches back only to its last record.
  const cut = reasons.length > 0;
  // Only records that gave their value are evidence, and only they bound the window.
  const valid = data.rows.filter((row) => row.value !== '');
  if (valid.length < data.rows.length) reasons.push('format');
  const values = valid.map((row) => row.value);
  const rules = basename ? fileRules : hostRules;
  const disabled = data.meta?.enabled === false;
  const oldest = data.meta?.oldest ?? null;
  // The log starts after the requested range does: a gap of its own, however the reading ended.
  const late = oldest !== null && Date.parse(oldest) > scope.from;
  // A disabled log says nothing about the time after it stopped: without a match it never reports
  // zero, and only a whole reading of it is reported as just disabled.
  if (disabled && reasons.length === 0 && count(values, rules).matched === 0) {
    return { state: 'disabled', reasons: late ? ['retention', 'disabled'] : [], used };
  }
  if (data.rows.length === 0 && reasons.length === 0) {
    return { state: 'noRecords', observed: 0, reasons: late ? ['noRecords', 'retention'] : [], used };
  }
  // Values without any oldest record cannot show how far back the log goes.
  if (late || (oldest === null && values.length > 0)) reasons.push('retention');
  if (disabled) reasons.push('disabled');
  if (values.length === 0) {
    return data.rows.length > 0 ? { state: 'error', reasons, used } : { ...unread(reasons, data.end !== null), used };
  }
  const last = valid.at(-1).time;
  const start = cut ? last : iso(Math.max(scope.from, Date.parse(oldest ?? last)));
  return read(values, rules, reasons, start, disabled ? valid[0].time : iso(scope.to), used);
}

// A state other than `checked` never reports zero: without a match its count stays unknown.
function toCheck({ provider, kind }, { state, observed = null, matched = 0, ruleIds = [], start = null, end = null }) {
  const matches = state === 'checked' || matched > 0 ? matched : null;
  return { provider, kind, state, observed, matches, ruleIds: matched > 0 ? ruleIds : [], windowStart: start, windowEnd: end };
}

async function collect(request, scope, host) {
  // The collection side of the opt-in: without it no source is read at all.
  if (!asked(request)) throw new Error('Windows evidence needs an explicit request');
  const started = host.elapsed();
  const remaining = new Map();
  const checks = [];
  const gaps = [];
  for (const source of SOURCES) {
    if (!remaining.has(source.kind)) remaining.set(source.kind, { ms: KIND_MS, items: KIND_ITEMS });
    const kind = remaining.get(source.kind);
    const before = host.elapsed();
    // A source has what its kind has left and never runs past the total.
    const deadline = Math.min(before + kind.ms, started + TOTAL_MS);
    let outcome;
    if (host.platform !== 'win32') outcome = { state: 'unsupported' };
    else if (deadline - before < 1) outcome = { state: 'limited', reasons: ['timeout'] };
    else if (kind.items < 1) outcome = { state: 'limited', reasons: ['limit'] };
    else {
      outcome = await source.read(source, scope, { deadline, items: kind.items }, host);
      kind.ms -= host.elapsed() - before;
      kind.items -= outcome.used ?? 0;
    }
    const check = toCheck(source, outcome);
    checks.push(check);
    if (check.state === 'checked') continue;
    for (const code of outcome.reasons?.length ? outcome.reasons : [check.state]) {
      gaps.push({ path: source.provider, code, count: null });
    }
  }
  const complete = checks.every((check) => check.state === 'checked');
  const seen = checks.some((check) => check.state === 'checked' || check.observed > 0);
  const coverage = complete ? 'complete' : seen ? 'partial' : 'unavailable';
  return { from: iso(scope.from), to: iso(scope.to), coverage, checks, gaps };
}

/**
 * Windows evidence for `{requested: true, since?}`; null when not requested, before anything is
 * read. `since` is a zoned ISO 8601 time at most 30 days ago (default 7). A request of another
 * shape is refused with `code: 'invalidInput'`. `host` substitutes the system for tests.
 */
export async function inspectWindows(request, host = SYSTEM) {
  const system = completeHost(host);
  const scope = parseRequest(request, system.now);
  return scope === null ? null : collect(request, scope, system);
}
