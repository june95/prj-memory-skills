// Optional Windows evidence: the request gates, the trusted folders, the states of each provider,
// counting, limits, privacy and the fixed read-only commands. Providers, clock and folders are
// synthetic; no Windows log, cache, process list or user folder is read. Only this Node binary is
// started, and Windows PowerShell with synthetic providers in place of the system's, from the
// Windows folder the kernel names; that name is the one thing asked of the system.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, mock, test } from 'node:test';

import { folderEntries, inspectWindows, pathType, runProgram, windowsRoot }
  from '../.agents/skills/skill-audit/references/audit-windows.mjs';
import { RULESET } from '../.agents/skills/skill-audit/references/audit-rules.mjs';
import { ownedTemp } from './helpers/owned-temp.mjs';

const area = ownedTemp(path.join(fs.realpathSync.native(os.tmpdir()), 'skill-audit-windows-'));
const violations = [];
const inside = (target) => target === area || target.startsWith(area + path.sep);
// What the provider part of a script would name; a script still holding one is never started.
const REAL_PROVIDER = /EventLog(?:Configuration|Reader|Query|PropertySelector)\]|DnsClient|Import-Module|Get-WinEvent|wevtutil|CimInstance|WmiObject/i;
const synthetic = (args) => {
  const at = args.indexOf('-EncodedCommand');
  if (at < 0) return false;
  const script = Buffer.from(args[at + 1], 'base64').toString('utf16le');
  return script.includes('# synthetic providers') && !REAL_PROVIDER.test(script);
};

const nativeRealpath = fs.realpathSync.native;
// Windows PowerShell is taken only from the folder the kernel names. A variable may only agree
// with that name; otherwise nothing is trusted, so no PowerShell starts.
function trustedShell(lookup, env) {
  let root;
  try {
    root = lookup();
  } catch {
    return null;
  }
  if (typeof root !== 'string' || !/^[A-Za-z]:\\[^\\:]+$/.test(root)) return null;
  const agrees = (named) => named === undefined || named.replace(/\\$/, '').toLowerCase() === root.toLowerCase();
  if (![env.SystemRoot, env.windir].every(agrees)) return null;
  const system = path.win32.join(root, 'System32');
  return { root, cwd: system, file: path.win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe') };
}
const shell = trustedShell(() => nativeRealpath('\\\\?\\GLOBALROOT\\SystemRoot'), process.env);
const absent = path.join(area, 'absent.exe'); // a program that does not exist, for the transport tests

// Guards: whatever a test passes, no other program starts, no folder outside `area` is listed and
// the module is not told the user or the Windows folder.
function refuse(what) {
  violations.push(what);
  throw new Error(`unexpected ${what}`);
}
const { execFile } = childProcess;
let started = 0;
mock.method(childProcess, 'execFile', (file, args, ...rest) => {
  const system = shell !== null && file === shell.file && rest[0]?.cwd === shell.cwd && synthetic(args);
  if (file !== process.execPath && file !== absent && !system) refuse(file);
  started += 1;
  return execFile(file, args, ...rest);
});
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFileSync']) {
  mock.method(childProcess, name, () => refuse(name));
}
for (const [target, name] of [[fs, 'opendirSync'], [fs.promises, 'opendir'], [fs.promises, 'realpath'],
  [fs.promises, 'lstat']]) {
  const original = target[name];
  mock.method(target, name, (item, ...rest) => {
    if (!inside(String(item))) refuse(String(item));
    return original(item, ...rest);
  });
}
mock.method(os, 'userInfo', () => refuse('userInfo'));
mock.method(fs.realpathSync, 'native', (target, ...rest) => {
  if (String(target).startsWith('\\\\?\\GLOBALROOT')) refuse('GLOBALROOT');
  return nativeRealpath(target, ...rest);
});
after(() => {
  fs.rmSync(area, { recursive: true, force: true });
  assert.deepEqual(violations, []);
});

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-25T00:00:00.000Z');
const FROM = '2026-12-18T00:00:00.000Z';
const TO = '2026-12-25T00:00:00.000Z';
const WINDIR = 'C:\\Windows';
const PROFILE = 'C:\\Users\\synthetic';
const LOCAL = `${PROFILE}\\AppData\\Local`;
const ICM = `${LOCAL}\\Microsoft\\Windows\\ICM`;
const [HOST, OTHER] = RULESET.indicators.filter((item) => item.kind === 'host').slice(-2).map((item) => item.value);

const PROVIDERS = ['icmFiles', 'processes', 'dnsCache', 'dnsClientLog', 'sysmonDns', 'securityProcess', 'sysmonProcess'];
const LOGS = {
  'Microsoft-Windows-DNS-Client/Operational 3008': 'dnsClientLog',
  'Microsoft-Windows-Sysmon/Operational 22': 'sysmonDns',
  'Security 4688': 'securityProcess',
  'Microsoft-Windows-Sysmon/Operational 1': 'sysmonProcess',
};

const dir = (name) => ({ name, directory: true, link: false });
const file = (name) => ({ name, directory: false, link: false });
const tree = (icm = [file('sRGB Color Space Profile.icm')]) => ({
  [LOCAL]: [dir('Microsoft'), file('notes.txt')],
  [`${LOCAL}\\Microsoft`]: [dir('Windows')],
  [`${LOCAL}\\Microsoft\\Windows`]: [dir('ICM'), dir('Fonts')],
  [ICM]: icm,
});
const missing = (code = 'ENOENT') => Object.assign(new Error(code), { code, errno: -1 });

const tasks = (...names) => names.map((name, index) => `"${name}","${index + 4}","Console","1","10,000 K"`).join('\r\n');
const b64 = (text) => Buffer.from(String(text)).toString('base64');
const output = (lines) => lines.map((line) => `${line}\n`).join('');
const closing = ({ state = 'ok', truncated = false, expired = false, read = 0 }) =>
  `e ${state} ${Number(truncated)} ${Number(expired)} ${read}`;
// The DNS script's lines for [entry, name] rows; unless told otherwise, as many were read.
const cache = (rows, { end = true, ...how } = {}) => output([...rows.map(([entry, name]) => `r ${b64(entry)} ${b64(name)}`),
  ...(end ? [closing({ read: rows.length, ...how })] : [])]);
// An event script's lines, newest record first: the first at 12-24, the last at 12-19. Unless told
// otherwise it read the log's oldest record, when the log has one, and then what it reports.
const times = (count) => Array.from({ length: count }, (_, index) => new Date(Date.parse('2026-12-24T12:00:00.000Z')
  - (count === 1 ? 5 * DAY : Math.round((index * 5 * DAY) / (count - 1)))).toISOString());
const events = (values, { enabled = true, oldest = '2026-11-01T00:00:00.000Z', end = true, ...how } = {}) => {
  const at = times(values.length);
  const read = values.length + (enabled !== null && oldest !== null ? 1 : 0);
  return output([...(enabled === null ? [] : [`m ${Number(enabled)} ${oldest ?? '-'}`]),
    ...values.map((value, index) => `r ${at[index]} ${b64(value)}`),
    ...(end ? [closing({ read, ...how })] : [])]);
};

// Fake providers, clock and folders. An answer is a program's output, `{failure, stdout}` or a
// function of the query giving either; a folder is its entries, an error code or a generator.
// `lookup` and `profileLookup` are the times the Windows and profile folders take to be told.
function fakeHost({ platform = 'win32', env, answers = {}, folders = tree(), step = 0, lookup = 0, profileLookup = 0,
  root = WINDIR, profile = PROFILE, types = {}, real = {} } = {}) {
  const calls = [];
  const given = {
    processes: tasks('System Idle Process', 'System', 'explorer.exe'),
    dnsCache: cache([['example.com', 'example.com']]),
    dnsClientLog: events(['example.com']),
    sysmonDns: events(['example.org']),
    securityProcess: events(['notepad.exe']),
    sysmonProcess: events(['explorer.exe']),
    ...answers,
  };
  let clock = 0;
  const pass = (ms) => {
    clock += ms;
  };
  const host = {
    platform,
    env: env ?? { SystemRoot: WINDIR, LOCALAPPDATA: LOCAL },
    now: () => NOW,
    elapsed: () => clock,
    windowsRoot: () => {
      pass(lookup);
      return root;
    },
    profile: () => {
      pass(profileLookup);
      return profile;
    },
    async run(spec) {
      const query = spec.input ? JSON.parse(spec.input) : null;
      let provider = 'processes';
      if (query) provider = query.log ? LOGS[`${query.log} ${query.id}`] : 'dnsCache';
      calls.push({ provider, spec, query });
      pass(typeof step === 'function' ? step(provider) : step);
      const answer = typeof given[provider] === 'function' ? given[provider](query, spec) : given[provider];
      return typeof answer === 'string' ? { failure: null, stdout: answer } : { stdout: '', ...answer };
    },
    async *entries(folder) {
      calls.push({ provider: 'folder', folder });
      const listing = folders[folder];
      if (listing === undefined) throw missing();
      if (typeof listing === 'string') throw missing(listing);
      if (typeof listing === 'function') yield* listing(pass);
      else yield* listing;
    },
    async stat(target) {
      const type = types[target];
      if (typeof type === 'string') throw missing(type);
      return (typeof type === 'function' ? type(pass) : type) ?? { link: false, directory: true };
    },
    realpath: async (target) => real[target] ?? target,
  };
  return { host, calls };
}

// Invariants every report keeps: zero means a complete check, and every other state is a gap.
function consistent(report) {
  assert.deepEqual(report.checks.map((row) => row.provider), PROVIDERS);
  for (const row of report.checks) {
    if (row.matches === 0) assert.equal(row.state, 'checked', `${row.provider} reports zero`);
    assert.equal(row.ruleIds.length > 0, row.matches > 0, row.provider);
    assert.equal(report.gaps.some((gap) => gap.path === row.provider), row.state !== 'checked', row.provider);
  }
  assert.equal(report.coverage === 'complete', report.gaps.length === 0);
}

async function inspect(options, request = { requested: true }) {
  const { host, calls } = fakeHost(options);
  const report = await inspectWindows(request, host);
  consistent(report);
  return { report, calls };
}

const check = (report, provider) => report.checks.find((row) => row.provider === provider);
const summary = (report, provider) => {
  const { state, observed, matches } = check(report, provider);
  return [state, observed, matches];
};
const codes = (report, provider) => report.gaps.filter((gap) => gap.path === provider).map((gap) => gap.code);
const window = (report, provider) => [check(report, provider).windowStart, check(report, provider).windowEnd];
const listings = (calls) => calls.filter((call) => call.provider === 'folder');

describe('the guards of this file start PowerShell only from the system folder', () => {
  // a script that is only a comment, and no profile, should a guard ever let it through
  const marked = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from('# synthetic providers', 'utf16le').toString('base64')];

  test('a folder the kernel does not name, or a variable naming another one, is not trusted', () => {
    const at = () => WINDIR;
    assert.deepEqual(trustedShell(at, {}), {
      root: WINDIR,
      cwd: `${WINDIR}\\System32`,
      file: `${WINDIR}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    });
    assert.equal(trustedShell(at, { SystemRoot: 'c:\\windows\\', windir: WINDIR })?.root, WINDIR);
    const none = () => {
      throw new Error('no name');
    };
    for (const [lookup, env] of [[at, { SystemRoot: 'D:\\Windows' }], [at, { SystemRoot: WINDIR, windir: 'D:\\Fake' }],
      [none, {}], [() => '\\\\server\\Windows', {}], [() => 'Windows', {}], [() => '', {}]]) {
      assert.equal(trustedShell(lookup, env), null, JSON.stringify(env));
    }
  });

  test('a PowerShell of a fake Windows folder is refused before anything starts', async () => {
    // refusal is by name alone, so no file stands there: nothing could run even without the guard
    const fake = path.join(area, 'fake-root');
    const program = path.join(fake, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const [before, refused] = [started, violations.length];
    const attempts = [[program, path.join(fake, 'System32')], ...(shell ? [[shell.file, fake]] : [])];
    for (const [file, cwd] of attempts) {
      assert.throws(() => childProcess.execFile(file, marked, { cwd }, () => {}), /unexpected/);
    }
    const result = await runProgram({ file: program, args: marked, input: '', cwd: path.dirname(program), env: {},
      timeoutMs: 1_000, maxBytes: 1_024 });
    assert.equal(result.failure, 'error');
    assert.equal(started, before);
    assert.equal(violations.splice(refused).length, attempts.length + 1); // each was refused on purpose
  });
});

describe('AC1: nothing is read without a valid explicit request', () => {
  test('a missing, false or inherited request is null and starts nothing', async () => {
    const { host, calls } = fakeHost();
    const inherited = Object.create({ requested: true, since: FROM });
    const halfInherited = Object.assign(Object.create({ requested: true }), { since: FROM });
    for (const request of [undefined, null, {}, { requested: false }, { requested: false, since: 'x' }, { since: FROM },
      inherited, halfInherited]) {
      assert.equal(await inspectWindows(request, host), null);
      assert.equal(await inspectWindows(request), null); // built-in adapter; the guards fail any read
    }
    assert.deepEqual(calls, []);
  });

  test('a since the request only inherits is refused unread, not widened to the default', async () => {
    const { host, calls } = fakeHost();
    let reads = 0;
    const accessor = Object.create({
      get since() {
        reads += 1;
        return FROM;
      },
    });
    const inheriting = (since) => Object.create({ since });
    for (const from of [accessor, inheriting('2026-12-24T00:00:00Z'), inheriting('2027-01-01T00:00:00Z'),
      inheriting(undefined)]) {
      const request = Object.assign(from, { requested: true });
      await assert.rejects(inspectWindows(request, host), { code: 'invalidInput' });
      await assert.rejects(inspectWindows(request), { code: 'invalidInput' }); // built-in adapter
    }
    assert.equal(reads, 0);
    assert.deepEqual(calls, []);
  });

  test('other request shapes and incomplete hosts are refused before any read', async () => {
    const { host, calls } = fakeHost();
    const refused = ['requested', 1, [], { requested: 'true' }, { requested: 1 }, { requested: true, sinse: FROM },
      { requested: true, since: null }];
    for (const request of refused) await assert.rejects(inspectWindows(request, host), { code: 'invalidInput' });
    await assert.rejects(inspectWindows({ requested: true }, null), TypeError);
    for (const part of ['env', 'now', 'elapsed', 'run', 'entries', 'stat', 'realpath', 'windowsRoot', 'profile']) {
      // no fallback to the real adapter
      await assert.rejects(inspectWindows({ requested: true }, { ...host, [part]: undefined }), TypeError, part);
    }
    assert.deepEqual(calls, []);
  });

  test('since is a zoned ISO 8601 time within the last 30 days, judged before any digit is dropped', async () => {
    const { host, calls } = fakeHost();
    const refused = ['', 'yesterday', '2026-12-20', '2026-12-20T00:00:00', '2026-12-20 00:00:00Z', '2026-02-30T00:00:00Z',
      '2026-12-20T24:00:00Z', '2026-12-20T00:60:00Z', '2026-12-20T00:00:60Z', '2026-12-20T00:00:00+24:00',
      '2026-12-25T00:00:00.001Z', '2026-12-25T00:00:00.0001Z', '2026-12-25T00:00:00.000001Z',
      '2026-12-25T09:00:00.000000001+09:00', '2026-11-24T23:59:59.999Z', '2026-11-24T23:59:59.999999999Z',
      "2026-12-20T00:00:00Z'; Remove-Item C:\\", '$(whoami)', 20261220];
    for (const since of refused) {
      await assert.rejects(inspectWindows({ requested: true, since }, host), { code: 'invalidInput' }, String(since));
    }
    assert.deepEqual(calls, []);
    const from = async (request) => (await inspect({}, { requested: true, ...request })).report.from;
    assert.equal(await from({}), FROM);
    assert.equal(await from({ since: '2026-11-25T00:00:00Z' }), '2026-11-25T00:00:00.000Z'); // exactly 30 days
    assert.equal(await from({ since: '2026-12-24T09:00+09:00' }), '2026-12-24T00:00:00.000Z');
    assert.equal(await from({ since: '2026-12-23T22:00:00.5-02:00' }), '2026-12-24T00:00:00.500Z');
    assert.equal(await from({ since: '2026-12-24T00:00:00.1234567Z' }), '2026-12-24T00:00:00.123Z');
    assert.equal(await from({ since: '2026-12-25T00:00:00.000000Z' }), TO);
    assert.equal(await from({ since: TO }), TO);
  });

  test('other systems are unsupported without any read', async () => {
    for (const platform of ['linux', 'darwin']) {
      const { report, calls } = await inspect({ platform });
      assert.equal(report.coverage, 'unavailable');
      for (const row of report.checks) assert.deepEqual([row.state, row.observed, row.matches], ['unsupported', null, null]);
      assert.deepEqual(calls, []);
    }
  });

  test('programs run only from the system Windows folder; variables naming another one stop them', async () => {
    const run = async (options) => {
      const { report, calls } = await inspect(options);
      return { report, files: calls.filter((call) => call.spec).map((call) => call.spec.file) };
    };
    for (const env of [{ SystemRoot: 'D:\\Windows' }, { SystemRoot: WINDIR, windir: 'D:\\Windows' },
      { SystemRoot: 'Windows' }, { SystemRoot: 'C:\\Users\\synthetic\\Windows' }, { windir: '\\\\server\\Windows' }]) {
      const { report, files } = await run({ env: { ...env, LOCALAPPDATA: LOCAL } });
      assert.deepEqual(files, [], JSON.stringify(env));
      for (const provider of PROVIDERS.slice(1)) assert.equal(check(report, provider).state, 'unsupported');
      assert.equal(check(report, 'icmFiles').state, 'checked');
    }
    for (const root of [null, 'Windows', '\\\\server\\Windows']) assert.deepEqual((await run({ root })).files, [], String(root));
    // the system's folder is used wherever it is, whether or not a variable names it
    for (const options of [{ env: {} }, { env: { SystemRoot: 'c:\\windows\\' } }, { env: {}, root: 'D:\\WinNT' }]) {
      const { files } = await run(options);
      assert.equal(files.length, 6);
      assert.ok(files.every((name) => name.startsWith(`${options.root ?? WINDIR}\\System32\\`)), JSON.stringify(options));
    }
  });

  test('the Windows folder comes from the kernel object name, not from the environment', () => {
    const named = [];
    const answer = (value) => (target) => {
      named.push(target);
      if (value instanceof Error) throw value;
      return value;
    };
    assert.equal(windowsRoot(answer('D:\\Windows')), 'D:\\Windows');
    assert.deepEqual(named, ['\\\\?\\GLOBALROOT\\SystemRoot']);
    for (const value of ['\\\\?\\Volume{0}\\Windows', '\\\\server\\Windows', 'Windows', 'C:\\Windows\\..\\Temp', '',
      new Error('refused')]) {
      assert.equal(windowsRoot(answer(value)), null, String(value));
    }
  });

  test('each query is bounded, a late answer is not used and the total budget skips the rest', async () => {
    const { report, calls } = await inspect({ step: 15_000 });
    const runs = calls.filter((call) => call.spec);
    assert.deepEqual(runs.map((call) => call.provider), ['processes', 'dnsCache', 'dnsClientLog']);
    for (const { spec, query } of runs) {
      assert.ok(spec.timeoutMs > 0 && spec.timeoutMs < 10_000);
      assert.ok(spec.maxBytes <= 8 * 1024 * 1024);
      if (query?.log) assert.ok(query.budgetMs > 0 && query.budgetMs < spec.timeoutMs && query.limit === 10_000);
    }
    // every program answered after its deadline, and the rest were never started
    for (const provider of PROVIDERS.slice(1)) {
      assert.deepEqual(summary(report, provider), ['limited', null, null], provider);
      assert.deepEqual(codes(report, provider), ['timeout'], provider);
    }
    assert.equal(report.coverage, 'partial');
    // an answer at its deadline counts and one past it does not, for each kind and for the total
    const edge = await inspect({ step: 8_000 });
    assert.deepEqual(PROVIDERS.slice(1).map((provider) => check(edge.report, provider).state),
      ['checked', 'checked', 'checked', 'limited', 'checked', 'limited']);
    assert.equal(edge.calls.filter((call) => call.spec).length, 5);
  });

  test('time spent before a start comes out of the program\'s own time', async () => {
    const shortened = await inspect({ lookup: 6_000 });
    const [first] = shortened.calls.filter((call) => call.spec);
    assert.deepEqual([first.provider, first.spec.timeoutMs], ['processes', 3_600]);
    // a lookup that outlasts the deadline starts nothing
    const spent = await inspect({ lookup: 15_000 });
    assert.deepEqual(spent.calls.filter((call) => call.spec), []);
    for (const provider of PROVIDERS.slice(1)) assert.deepEqual(codes(spent.report, provider), ['timeout'], provider);
  });

  test('a lookup that fails after its deadline is late, not unsupported', async () => {
    // the Windows folder, no name or another one
    for (const failed of [{ root: null }, { env: { SystemRoot: 'D:\\Windows', LOCALAPPDATA: LOCAL } }]) {
      const late = await inspect({ ...failed, lookup: 15_000 });
      assert.deepEqual(late.calls.filter((call) => call.spec), []);
      for (const provider of PROVIDERS.slice(1)) {
        assert.deepEqual(summary(late.report, provider), ['limited', null, null], provider);
        assert.deepEqual(codes(late.report, provider), ['timeout'], provider);
      }
      // in time, and at the deadline itself, the same answer is what it says
      for (const [lookup, code] of [[1_000, 'unsupported'], [10_000, 'unsupported'], [10_001, 'timeout']]) {
        const { report, calls } = await inspect({ ...failed, lookup });
        assert.deepEqual(codes(report, 'processes'), [code], String(lookup));
        assert.deepEqual(calls.filter((call) => call.spec), []);
      }
    }
    // the profile folder, none or another one: the ICM folder is listed in neither case
    for (const profile of [null, 'C:\\Users\\other']) {
      for (const [profileLookup, code] of [[1_000, 'unsupported'], [10_000, 'unsupported'], [10_001, 'timeout']]) {
        const { report, calls } = await inspect({ profile, profileLookup });
        assert.deepEqual(codes(report, 'icmFiles'), [code], `${profile} ${profileLookup}`);
        assert.deepEqual(listings(calls), []);
      }
    }
  });

  test('sources of one kind share its time and items', async () => {
    const reads = {}; // what each source's script says it read, by event id
    const rows = (query) => {
      const values = Array(Math.min(6_000, query.limit - 1)).fill('cdn.invalid'); // one read is the oldest record
      reads[query.id] = values.length + 1;
      return events(values, { truncated: values.length + 1 >= query.limit });
    };
    const { report, calls } = await inspect({
      answers: { dnsClientLog: rows, sysmonDns: rows, securityProcess: rows, sysmonProcess: rows },
      step: (provider) => (provider === 'dnsClientLog' || provider === 'securityProcess' ? 7_000 : 0),
    });
    assert.deepEqual(calls.filter((call) => call.query?.log).map(({ provider, query, spec }) => [provider, query.limit, spec.timeoutMs]),
      [['dnsClientLog', 10_000, 9_000], ['sysmonDns', 3_999, 2_700], ['securityProcess', 10_000, 9_000],
        ['sysmonProcess', 3_999, 2_700]]);
    for (const [first, second] of [['dnsClientLog', 'sysmonDns'], ['securityProcess', 'sysmonProcess']]) {
      assert.deepEqual(summary(report, first), ['checked', 6_000, 0]);
      assert.deepEqual(summary(report, second), ['limited', 3_998, null]);
      assert.deepEqual(codes(report, second), ['limit']);
    }
    // the two sources of a kind read 10,000 records between them, no more
    assert.deepEqual([reads[3008] + reads[22], reads[4688] + reads[1]], [10_000, 10_000]);
    // a kind used up by its first source leaves the second unread
    for (const [options, code] of [[{ answers: { dnsClientLog: (query) => events(Array(query.limit - 1).fill('a'), { truncated: true }) } }, 'limit'],
      [{ step: (provider) => (provider === 'dnsClientLog' ? 10_000 : 0) }, 'timeout']]) {
      const used = await inspect(options);
      assert.ok(!used.calls.some((call) => call.provider === 'sysmonDns'), code);
      assert.deepEqual(summary(used.report, 'sysmonDns'), ['limited', null, null]);
      assert.deepEqual(codes(used.report, 'sysmonDns'), [code]);
    }
  });

  test('what a log read counts against its kind, whether or not it was reported', async () => {
    const limits = async (dnsClientLog) => {
      const { calls } = await inspect({ answers: { dnsClientLog } });
      return calls.filter((call) => call.query?.log && call.provider.endsWith('Dns')).map((call) => call.query.limit);
    };
    // the oldest record, then the value of the 6,000th record failed: 6,001 were read, 5,999 reported
    assert.deepEqual(await limits(events(Array(5_999).fill('a'), { state: 'error', read: 6_001 })), [3_999]);
    // without its closing count nothing tells how far it read, so its allowance counts as used
    for (const failure of ['timeout', 'overflow', 'error']) {
      const cut = await inspect({ answers: { dnsClientLog: { failure, stdout: events(['a'], { end: false }) } } });
      assert.ok(!cut.calls.some((call) => call.provider === 'sysmonDns'), failure);
      assert.deepEqual(codes(cut.report, 'sysmonDns'), ['limit'], failure);
    }
    assert.deepEqual(await limits('not lines'), []);
    // a program that never started read nothing
    for (const failure of ['missing', 'denied']) assert.deepEqual(await limits({ failure }), [10_000], failure);
  });

  test('no entry past the limit is asked of the folder', async () => {
    let asked = 0;
    const counted = async function* () {
      while (asked < 20_000) {
        asked += 1;
        yield file('x');
      }
    };
    const { report } = await inspect({ folders: tree(counted) });
    assert.deepEqual(summary(report, 'icmFiles'), ['limited', 9_997, null]);
    assert.equal(asked, 9_997); // the walk took three of the 10,000
  });

  test('folder reading stops at its time limit, and time past the total leaves none for the rest', async () => {
    const slow = (ms, entries) => async function* (pass) {
      for (const entry of entries) {
        pass(ms);
        yield entry;
      }
    };
    const walked = await inspect({ folders: { ...tree(), [LOCAL]: slow(6_000, [file('a'), file('b'), dir('Microsoft')]) } });
    assert.deepEqual(summary(walked.report, 'icmFiles'), ['limited', null, null]);
    assert.deepEqual(codes(walked.report, 'icmFiles'), ['timeout']);
    assert.ok(walked.calls.some((call) => call.provider === 'sysmonProcess'));
    // the second name arrives past the listing's time, so only the first is kept
    const listed = await inspect({ folders: tree(slow(6_000, [file('dxgibudget.exe'), file('icmhost.exe'), file('x')])) });
    assert.deepEqual(summary(listed.report, 'icmFiles'), ['limited', 1, 1]);
    assert.deepEqual(codes(listed.report, 'icmFiles'), ['timeout']);
    const stalled = await inspect({ folders: { ...tree(), [LOCAL]: slow(45_000, [dir('Microsoft')]) } });
    assert.deepEqual(codes(stalled.report, 'icmFiles'), ['timeout']);
    assert.deepEqual(stalled.calls.filter((call) => call.spec), []);
    for (const provider of PROVIDERS.slice(1)) assert.deepEqual(summary(stalled.report, provider), ['limited', null, null]);
  });

  test('a folder answer that comes after its time is not used', async () => {
    const late = (...entries) => async function* (pass) {
      yield* entries;
      pass(20_000);
    };
    // the end of an empty folder that arrives late is not a checked zero, in the walk or the listing
    for (const folders of [{ ...tree(), [LOCAL]: late() }, tree(late())]) {
      const { report } = await inspect({ folders });
      assert.deepEqual(summary(report, 'icmFiles'), ['limited', null, null]);
      assert.deepEqual(codes(report, 'icmFiles'), ['timeout']);
    }
    const held = await inspect({ folders: tree(late(file('dxgibudget.exe'))) });
    assert.deepEqual(summary(held.report, 'icmFiles'), ['limited', 1, 1]);
    assert.deepEqual(codes(held.report, 'icmFiles'), ['timeout']);
    // a late failure is late too, not its own kind of failure
    const failed = await inspect({
      folders: {
        ...tree(),
        [LOCAL]: async function* (pass) {
          pass(20_000);
          throw missing('EACCES');
        },
      },
    });
    assert.deepEqual(codes(failed.report, 'icmFiles'), ['timeout']);
    // nor is a late look at the path, and nothing is read once the listing's 9 seconds are used up
    for (const ms of [20_000, 9_000]) {
      const looked = await inspect({ types: { [LOCAL]: (pass) => pass(ms) } });
      assert.deepEqual(codes(looked.report, 'icmFiles'), ['timeout'], String(ms));
      assert.deepEqual(listings(looked.calls), [], String(ms));
    }
  });

  test('a folder read that never answers is abandoned at its time limit', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const abandoned = async (options) => {
      let reached;
      const waiting = new Promise((resolve) => {
        reached = resolve;
      });
      const never = () => {
        reached();
        return new Promise(() => {});
      };
      const hung = (...entries) => async function* () {
        yield* entries;
        await never();
      };
      const { host } = fakeHost(options(hung, never));
      let report = null;
      const pending = inspectWindows({ requested: true }, host).then((value) => {
        report = value;
      });
      await Promise.race([waiting, pending]); // a read that is never reached ends the inspection
      t.mock.timers.tick(10_000);
      // no real time passes: a few turns let every settled promise run
      for (let turn = 0; turn < 10 && !report; turn += 1) await new Promise(setImmediate);
      assert.ok(report, 'a read that never answers was not abandoned');
      consistent(report);
      return report;
    };
    const walk = await abandoned((hung) => ({ folders: { ...tree(), [LOCAL]: hung() } }));
    assert.deepEqual(summary(walk, 'icmFiles'), ['limited', null, null]);
    assert.deepEqual(codes(walk, 'icmFiles'), ['timeout']);
    assert.deepEqual(summary(walk, 'processes'), ['checked', 3, 0]);
    // names already read stay, whether the listing or the second look at the path never answers
    for (const options of [(hung) => ({ folders: tree(hung(file('dxgibudget.exe'))) }),
      (hung, never) => ({ folders: tree([file('dxgibudget.exe')]), types: { [ICM]: never } })]) {
      const listed = await abandoned(options);
      assert.deepEqual(summary(listed, 'icmFiles'), ['limited', 1, 1]);
      assert.deepEqual(codes(listed, 'icmFiles'), ['timeout']);
    }
  });
});

describe('only the designated folder is listed', () => {
  test('the environment may only agree with the current user profile', async () => {
    for (const LOCALAPPDATA of ['AppData\\Local', '\\\\server\\share', 'D:\\Users\\synthetic\\AppData\\Local',
      'C:\\Users\\..\\Local']) {
      const { report, calls } = await inspect({ env: { SystemRoot: WINDIR, LOCALAPPDATA } });
      assert.deepEqual(summary(report, 'icmFiles'), ['unsupported', null, null], LOCALAPPDATA);
      assert.deepEqual(listings(calls), []);
    }
    for (const profile of [null, '', 'Users\\x', '\\\\server\\profile']) {
      const { report, calls } = await inspect({ env: { SystemRoot: WINDIR }, profile });
      assert.equal(check(report, 'icmFiles').state, 'unsupported', String(profile));
      assert.deepEqual(listings(calls), []);
    }
    for (const env of [{ SystemRoot: WINDIR }, { SystemRoot: WINDIR, LOCALAPPDATA: `${LOCAL.toUpperCase()}\\` }]) {
      assert.deepEqual(summary((await inspect({ env })).report, 'icmFiles'), ['checked', 1, 0]);
    }
    const { host } = fakeHost();
    const unknown = () => {
      throw new Error('no profile');
    };
    const report = await inspectWindows({ requested: true }, { ...host, profile: unknown });
    assert.equal(check(report, 'icmFiles').state, 'unsupported');
  });

  test('a link or redirection at or above LOCALAPPDATA is refused before anything is listed', async () => {
    const link = { link: true, directory: false };
    for (const at of ['C:\\', 'C:\\Users', PROFILE, `${PROFILE}\\AppData`, LOCAL]) {
      const { report, calls } = await inspect({ types: { [at]: link } });
      assert.deepEqual(summary(report, 'icmFiles'), ['limited', null, null], at);
      assert.deepEqual(codes(report, 'icmFiles'), ['link']);
      assert.deepEqual(listings(calls), [], at);
    }
    // a volume mounted on a folder does not look like a link, but the path resolves elsewhere
    const mounted = await inspect({ real: { [LOCAL]: 'E:\\AppData\\Local' } });
    assert.deepEqual(codes(mounted.report, 'icmFiles'), ['link']);
    assert.deepEqual(listings(mounted.calls), []);
    // a folder redirected while it was listed: what was listed is not reported
    let redirected = false;
    const swapped = await inspect({
      folders: tree(async function* () {
        redirected = true;
        yield file('dxgibudget.exe');
      }),
      types: { [`${LOCAL}\\Microsoft\\Windows`]: () => ({ link: redirected, directory: !redirected }) },
    });
    assert.deepEqual(summary(swapped.report, 'icmFiles'), ['limited', null, null]);
    assert.deepEqual(codes(swapped.report, 'icmFiles'), ['link']);
  });
});

describe('AC2: missing, refused and partial records never become "not found"', () => {
  test('complete reads without a match are checked with zero', async () => {
    const { report } = await inspect();
    assert.equal(report.coverage, 'complete');
    assert.deepEqual([report.from, report.to], [FROM, TO]);
    for (const row of report.checks) {
      assert.deepEqual([row.state, row.matches], ['checked', 0], row.provider);
      const range = row.kind.endsWith('History') ? [FROM, TO] : [TO, TO];
      assert.deepEqual([row.windowStart, row.windowEnd], range, row.provider);
    }
  });

  test('empty, disabled, absent, refused and silent sources stay unknown', async () => {
    const { report } = await inspect({
      answers: {
        dnsCache: cache([]),
        dnsClientLog: events([], { enabled: false }),
        sysmonDns: events([], { state: 'absent', enabled: null }),
        securityProcess: events([], { state: 'denied', enabled: null }),
        sysmonProcess: events([]),
      },
    });
    assert.deepEqual(summary(report, 'dnsCache'), ['noRecords', 0, null]);
    assert.deepEqual(summary(report, 'dnsClientLog'), ['disabled', null, null]);
    assert.deepEqual(summary(report, 'sysmonDns'), ['unsupported', null, null]);
    assert.deepEqual(summary(report, 'securityProcess'), ['denied', null, null]);
    assert.deepEqual(summary(report, 'sysmonProcess'), ['noRecords', 0, null]);
    assert.equal(check(report, 'sysmonProcess').windowStart, null);
    assert.equal(report.coverage, 'partial');
    // a log that starts after `from` says so even when it holds no matching record
    const short = await inspect({ answers: { sysmonProcess: events([], { oldest: '2026-12-22T00:00:00.000Z' }) } });
    assert.deepEqual(summary(short.report, 'sysmonProcess'), ['noRecords', 0, null]);
    assert.deepEqual(codes(short.report, 'sysmonProcess'), ['noRecords', 'retention']);
    const empty = await inspect({ answers: { sysmonProcess: events([], { oldest: null }) } });
    assert.deepEqual(codes(empty.report, 'sysmonProcess'), ['noRecords']);
  });

  test('a disabled log keeps a match it still holds, but never reports zero', async () => {
    const held = await inspect({ answers: { dnsClientLog: events([HOST, 'example.com'], { enabled: false }) } });
    assert.deepEqual(summary(held.report, 'dnsClientLog'), ['limited', 2, 1]);
    assert.equal(check(held.report, 'dnsClientLog').windowEnd, '2026-12-24T12:00:00.000Z');
    assert.deepEqual(codes(held.report, 'dnsClientLog'), ['disabled']);
    const quiet = await inspect({ answers: { dnsClientLog: events(['example.com'], { enabled: false }) } });
    assert.deepEqual(summary(quiet.report, 'dnsClientLog'), ['disabled', null, null]);
  });

  test('a disabled log whose reading was also cut or refused keeps what it saw and says both', async () => {
    const read = async (values, how) => {
      const { report } = await inspect({ answers: { dnsClientLog: events(values, { enabled: false, ...how }) } });
      return [summary(report, 'dnsClientLog'), codes(report, 'dnsClientLog')];
    };
    for (const [how, code] of [[{ expired: true }, 'timeout'], [{ truncated: true }, 'limit'], [{ state: 'denied' }, 'denied'],
      [{ state: 'error' }, 'error'], [{ state: 'absent' }, 'error']]) {
      assert.deepEqual(await read(['example.com'], how), [['limited', 1, null], [code, 'disabled']], code);
    }
    assert.deepEqual(await read([], { expired: true }), [['limited', 0, null], ['timeout', 'disabled']]);
    assert.deepEqual(await read([], { state: 'denied' }), [['denied', null, null], ['denied', 'disabled']]);
    assert.deepEqual(await read([], { state: 'absent' }), [['error', null, null], ['error', 'disabled']]);
    assert.deepEqual(await read([''], { expired: true }), [['error', null, null], ['timeout', 'format', 'disabled']]);
    // as the only observation it still makes the report partial
    const refused = Object.fromEntries(PROVIDERS.slice(1).map((name) => [name, { failure: 'error' }]));
    const { report } = await inspect({
      folders: { [LOCAL]: 'EACCES' },
      answers: { ...refused, dnsClientLog: events(['example.com'], { enabled: false, expired: true }) },
    });
    assert.equal(report.coverage, 'partial');
  });

  test('a log known to start after the range did says so however its reading ended', async () => {
    const short = '2026-12-22T00:00:00.000Z';
    const read = async (values, how) => {
      const { report } = await inspect({ answers: { dnsClientLog: events(values, { oldest: short, ...how }) } });
      return [summary(report, 'dnsClientLog'), codes(report, 'dnsClientLog')];
    };
    // disabled: read whole without a match, or still holding one
    for (const values of [['example.com'], []]) {
      assert.deepEqual(await read(values, { enabled: false }), [['disabled', null, null], ['retention', 'disabled']]);
    }
    assert.deepEqual(await read([HOST], { enabled: false }), [['limited', 1, 1], ['retention', 'disabled']]);
    // stopped or refused before any record gave its value
    assert.deepEqual(await read([], { expired: true }), [['limited', 0, null], ['timeout', 'retention']]);
    assert.deepEqual(await read([], { state: 'denied' }), [['denied', null, null], ['denied', 'retention']]);
    assert.deepEqual(await read([], { enabled: false, state: 'error' }),
      [['error', null, null], ['error', 'retention', 'disabled']]);
    assert.deepEqual(await read([''], {}), [['error', null, null], ['format', 'retention']]);
    // a program stopped after the log's settings alone
    const stopped = await inspect({ answers: { dnsClientLog: { failure: 'timeout', stdout: `m 1 ${short}\n` } } });
    assert.deepEqual(summary(stopped.report, 'dnsClientLog'), ['limited', null, null]);
    assert.deepEqual(codes(stopped.report, 'dnsClientLog'), ['timeout', 'retention']);
    // a log without an oldest record says nothing of how far back it goes
    const unknown = await inspect({ answers: { dnsClientLog: events([], { oldest: null, expired: true }) } });
    assert.deepEqual(codes(unknown.report, 'dnsClientLog'), ['timeout']);
  });

  test('short retention, limits and mid-read failures keep matches and never report zero', async () => {
    const cases = {
      retention: [{ oldest: '2026-12-22T00:00:00.000Z' }, 'retention'],
      limit: [{ truncated: true }, 'limit'],
      timeout: [{ expired: true }, 'timeout'],
      error: [{ state: 'error' }, 'error'],
      denied: [{ state: 'denied' }, 'denied'],
      vanished: [{ state: 'absent' }, 'error'],
    };
    for (const [name, [how, code]] of Object.entries(cases)) {
      for (const [value, matches] of [[HOST, 1], ['example.com', null]]) {
        const { report } = await inspect({ answers: { dnsClientLog: events([value], how) } });
        assert.deepEqual(summary(report, 'dnsClientLog'), ['limited', 1, matches], name);
        assert.deepEqual(codes(report, 'dnsClientLog'), [code], name);
        assert.equal(report.coverage, 'partial');
      }
    }
    const range = async (how) => window((await inspect({ answers: { dnsClientLog: events([HOST], how) } })).report, 'dnsClientLog');
    assert.deepEqual(await range(cases.retention[0]), ['2026-12-22T00:00:00.000Z', TO]);
    // a read cut short, newest first, covers only back to the oldest record it reached
    for (const name of ['limit', 'timeout', 'error', 'denied', 'vanished']) {
      assert.deepEqual(await range(cases[name][0]), ['2026-12-19T12:00:00.000Z', TO], name);
    }
    const early = await inspect({ answers: { dnsCache: cache([], { expired: true }) } });
    assert.deepEqual(summary(early.report, 'dnsCache'), ['limited', 0, null]);
    // a list that reaches the limit may not be whole
    for (const count of [10_000, 10_001]) {
      const more = await inspect({ answers: { processes: tasks(...Array(count).fill('a.exe')) } });
      assert.deepEqual(summary(more.report, 'processes'), ['limited', 10_000, null], String(count));
      assert.deepEqual(codes(more.report, 'processes'), ['limit']);
    }
  });

  test('evidence read before a later failure stays, marked partial', async () => {
    const failing = (code, ...entries) => async function* () {
      yield* entries;
      throw missing(code);
    };
    for (const [code, gap] of [['EIO', 'error'], ['EACCES', 'denied']]) {
      const { report } = await inspect({ folders: tree(failing(code, file('dxgibudget.exe'), file('a.txt'))) });
      assert.deepEqual(summary(report, 'icmFiles'), ['limited', 2, 1], code);
      assert.deepEqual(codes(report, 'icmFiles'), [gap]);
    }
    const unmatched = await inspect({ folders: tree(failing('EIO', file('a.txt'))) });
    assert.deepEqual(summary(unmatched.report, 'icmFiles'), ['limited', 1, null]);
    // a stopped or failing program keeps the whole lines it wrote, and a cut line is dropped
    const stdout = events([HOST, 'example.com'], { end: false }).slice(0, -3);
    for (const [failure, gap] of [['timeout', 'timeout'], ['overflow', 'limit'], ['error', 'error']]) {
      const { report } = await inspect({ answers: { dnsClientLog: { failure, stdout } } });
      assert.deepEqual(summary(report, 'dnsClientLog'), ['limited', 1, 1], failure);
      assert.deepEqual(codes(report, 'dnsClientLog'), [gap]);
      assert.equal(check(report, 'dnsClientLog').windowStart, '2026-12-24T12:00:00.000Z');
    }
    const stopped = await inspect({
      answers: {
        dnsCache: { failure: 'timeout', stdout: cache([[HOST, HOST]], { end: false }) },
        processes: { failure: 'timeout', stdout: `${tasks('dxgibudget.exe')}\r\n"icm` },
      },
    });
    for (const provider of ['dnsCache', 'processes']) {
      assert.deepEqual(summary(stopped.report, provider), ['limited', 1, 1], provider);
      assert.deepEqual(codes(stopped.report, provider), ['timeout'], provider);
    }
  });

  test('records without the expected field are not counted as clean', async () => {
    const some = await inspect({ answers: { sysmonDns: events(['', 'example.com']) } });
    assert.deepEqual(summary(some.report, 'sysmonDns'), ['limited', 1, null]);
    const none = await inspect({ answers: { sysmonDns: events(['', '']) } });
    assert.deepEqual(summary(none.report, 'sysmonDns'), ['error', null, null]);
    const rows = await inspect({ answers: { dnsCache: cache([['', '']]) } });
    assert.deepEqual(summary(rows.report, 'dnsCache'), ['error', null, null]);
    const listing = await inspect({ answers: { processes: 'INFO: no tasks' } });
    assert.deepEqual(summary(listing.report, 'processes'), ['error', null, null]);
  });

  test('only a record that gave its value bounds the window', async () => {
    const range = async (values, how) => {
      const { report } = await inspect({ answers: { dnsClientLog: events(values, how) } });
      return window(report, 'dnsClientLog');
    };
    // cut short: the start is the oldest record with a value, not the blank one after it
    assert.deepEqual(await range([HOST, ''], { truncated: true }), ['2026-12-24T12:00:00.000Z', TO]);
    // disabled: the end is the newest record with a value
    assert.deepEqual(await range(['', HOST], { enabled: false }), [FROM, '2026-12-19T12:00:00.000Z']);
    // blank at both ends
    assert.deepEqual(await range(['', HOST, ''], { enabled: false, truncated: true }),
      ['2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z']);
  });

  test('program failures and unreadable answers are distinct states', async () => {
    const expected = {
      timeout: ['limited', 'timeout'],
      overflow: ['limited', 'limit'],
      missing: ['unsupported', 'unsupported'],
      denied: ['denied', 'denied'],
      error: ['error', 'error'],
    };
    for (const [failure, [state, code]] of Object.entries(expected)) {
      const answers = Object.fromEntries(PROVIDERS.slice(1).map((name) => [name, { failure }]));
      const { report } = await inspect({ answers, folders: { [LOCAL]: 'EACCES' } });
      for (const provider of PROVIDERS.slice(1)) {
        // a log that may have been read up to the limit leaves the second source of its kind unread
        const unread = ['sysmonDns', 'sysmonProcess'].includes(provider) && !['missing', 'denied'].includes(failure);
        assert.deepEqual(summary(report, provider), unread ? ['limited', null, null] : [state, null, null]);
        assert.deepEqual(codes(report, provider), [unread ? 'limit' : code]);
      }
      assert.equal(report.coverage, 'unavailable');
    }
    const unreadable = ['not lines', '', 'e clean 0 0 0\n', 'e ok 2 0 0\n', 'e ok 0 0\n', 'e ok 0 0 x\n', 'x ok\n',
      'e ok 0 0 0\nr YQ== YQ==\n', 'r !! !!\ne ok 0 0 1\n'];
    for (const answer of unreadable) {
      const { report } = await inspect({ answers: { dnsCache: answer, dnsClientLog: answer } });
      assert.equal(check(report, 'dnsCache').state, 'error', JSON.stringify(answer));
      assert.equal(check(report, 'dnsClientLog').state, 'error', JSON.stringify(answer));
    }
    const excess = await inspect({ answers: { dnsCache: cache(Array(10_001).fill(['a', 'a'])) } });
    assert.deepEqual(summary(excess.report, 'dnsCache'), ['limited', 10_000, null]);
    assert.deepEqual(codes(excess.report, 'dnsCache'), ['limit']);
    for (const answer of [events(['a'], { oldest: 'long ago' }), events(['a'], { oldest: '2026-99-99T00:00:00.000Z' }),
      events(['a'], { oldest: 1 }), `m 1 -\nr 2026-99-99T00:00:00.000Z ${b64('a')}\ne ok 0 0 1\n`, 'e ok 0 0 0\n',
      `r 2026-12-24T12:00:00.000Z ${b64('a')}\nm 1 -\ne ok 0 0 1\n`]) {
      const { report } = await inspect({ answers: { dnsClientLog: answer } });
      assert.equal(check(report, 'dnsClientLog').state, 'error', answer);
    }
  });

  test('the ICM folder is absent, refused, linked or listed as observed', async () => {
    const state = async (folders) => summary((await inspect({ folders })).report, 'icmFiles');
    const files = (count) => Array(count).fill(file('x'));
    assert.deepEqual(await state({ ...tree(), [`${LOCAL}\\Microsoft\\Windows`]: [dir('Fonts')] }), ['checked', 0, 0]);
    assert.deepEqual(await state({ [LOCAL]: [] }), ['checked', 0, 0]);
    assert.deepEqual(await state({ ...tree(), [`${LOCAL}\\Microsoft`]: 'EACCES' }), ['denied', null, null]);
    assert.deepEqual(await state({ ...tree(), [ICM]: 'EPERM' }), ['denied', null, null]);
    const junction = [{ name: 'ICM', directory: false, link: true }];
    assert.deepEqual(await state({ ...tree(), [`${LOCAL}\\Microsoft\\Windows`]: junction }), ['limited', null, null]);
    assert.deepEqual(await state({ ...tree(), [LOCAL]: files(10_001) }), ['limited', null, null]);
    // the walk and the listing share one limit
    assert.deepEqual(await state(tree(files(10_001))), ['limited', 9_997, null]);
    assert.deepEqual(await state({ ...tree(files(5_000)), [LOCAL]: [...files(6_000), dir('Microsoft')] }), ['limited', 3_997, null]);
    assert.deepEqual(await state({}), ['error', null, null]);
    const { host } = fakeHost();
    const defect = () => {
      throw new Error('defect');
    };
    await assert.rejects(inspectWindows({ requested: true }, { ...host, entries: defect }), /defect/);
  });
});

describe('AC3: current and past observations stay apart and nothing read leaks', () => {
  test('only exact indicator hosts and the two ICM names count', async () => {
    const icm = [file('DXGIBudget.exe'), file('icmhost.exe'), file('matrix-cache.bin'), file('dxgibudget.exe.txt')];
    const { report } = await inspect({
      folders: tree([...icm, dir('icmhost.exe')]),
      answers: {
        processes: tasks('dxgibudget.exe', 'ICMHOST.EXE', 'RuntimeBroker.exe', 'evil-dxgibudget.exe', 'matrix-cache.bin'),
        dnsCache: cache([[`${HOST.toUpperCase()}.`, 'cdn.example'], ['cdn.example', HOST], [`a.${HOST}`, `${HOST}.example`],
          ['example.com', 'example.com']]),
        dnsClientLog: events([HOST, OTHER, `www.${HOST}`, 'example.com']),
        securityProcess: events([`${ICM}\\dxgibudget.exe`, 'dxgibudget.exe.log']),
      },
    });
    assert.deepEqual(summary(report, 'icmFiles'), ['checked', 4, 2]);
    assert.deepEqual(check(report, 'icmFiles').ruleIds, ['artifact:dropper-file', 'artifact:dropper-file-old']);
    assert.deepEqual(summary(report, 'processes'), ['checked', 5, 2]);
    assert.deepEqual(summary(report, 'dnsCache'), ['checked', 4, 2]);
    assert.deepEqual(check(report, 'dnsCache').ruleIds, [`host:${HOST}`]);
    assert.deepEqual(summary(report, 'dnsClientLog'), ['checked', 4, 2]);
    assert.deepEqual(check(report, 'dnsClientLog').ruleIds, [`host:${HOST}`, `host:${OTHER}`].sort());
    assert.deepEqual(summary(report, 'securityProcess'), ['checked', 2, 1]);
  });

  test('one row naming two indicators counts once and keeps both rule ids', async () => {
    const { report } = await inspect({ answers: { dnsCache: cache([[HOST, OTHER], ['example.com', 'example.com']]) } });
    assert.deepEqual(summary(report, 'dnsCache'), ['checked', 2, 1]);
    assert.deepEqual(check(report, 'dnsCache').ruleIds, [`host:${HOST}`, `host:${OTHER}`].sort());
  });

  test('a snapshot never fills history and history keeps its own range', async () => {
    const now = await inspect({ answers: { dnsCache: cache([[HOST, HOST]]), processes: tasks('dxgibudget.exe') } });
    for (const provider of ['dnsClientLog', 'sysmonDns', 'securityProcess', 'sysmonProcess']) {
      assert.equal(check(now.report, provider).matches, 0, provider);
    }
    const past = await inspect({ answers: { sysmonProcess: events(['icmhost.exe']) } });
    assert.deepEqual([check(past.report, 'processes').matches, check(past.report, 'sysmonProcess').matches], [0, 1]);
  });

  test('reports hold rule ids and counts, never what was read', async () => {
    const secrets = ['SyntheticAccount', 'private-visit.example', 'C:\\Users\\SyntheticAccount\\secret-tool.exe',
      '--token=synthetic-secret'];
    const { report } = await inspect({
      folders: tree([file(secrets[0]), file('dxgibudget.exe')]),
      answers: {
        processes: tasks(secrets[0], 'dxgibudget.exe'),
        dnsCache: cache([[secrets[1], secrets[1]], [HOST, HOST]]),
        dnsClientLog: events([secrets[1], HOST]),
        securityProcess: events([secrets[2], secrets[3]]),
        sysmonDns: { failure: 'error' },
      },
    });
    const text = JSON.stringify(report);
    for (const secret of [...secrets, 'SyntheticAccount', 'secret-tool', 'synthetic', 'dxgibudget', 'private-visit']) {
      assert.ok(!text.includes(secret), secret);
    }
    assert.deepEqual(Object.keys(report), ['from', 'to', 'coverage', 'checks', 'gaps']);
    for (const row of report.checks) {
      assert.deepEqual(Object.keys(row),
        ['provider', 'kind', 'state', 'observed', 'matches', 'ruleIds', 'windowStart', 'windowEnd']);
    }
  });

  test('reads are fixed read-only programs with checked inputs and an environment from system values', async () => {
    const env = {
      SystemRoot: WINDIR,
      windir: WINDIR,
      LOCALAPPDATA: LOCAL,
      USERPROFILE: 'C:\\Users\\other',
      APPDATA: 'C:\\elsewhere',
      PSModulePath: 'C:\\Users\\synthetic\\Documents\\Modules',
      PATH: 'C:\\Users\\synthetic\\bin',
      NODE_OPTIONS: '--require=synthetic',
      COR_PROFILER: 'synthetic',
      TEMP: 'C:\\Temp',
    };
    const { calls } = await inspect({ env }, { requested: true, since: '2026-12-20T00:00:00Z' });
    const system = `${WINDIR}\\System32`;
    const runs = calls.filter((call) => call.spec);
    assert.equal(runs.length, 6);
    for (const { provider, spec, query } of runs) {
      if (provider === 'processes') {
        assert.deepEqual([spec.file, spec.args, spec.input, spec.maxLines],
          [`${system}\\tasklist.exe`, ['/FO', 'CSV', '/NH'], '', 10_000]);
      } else {
        assert.equal(spec.file, `${system}\\WindowsPowerShell\\v1.0\\powershell.exe`);
        assert.deepEqual(spec.args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
        const script = Buffer.from(spec.args.at(-1), 'base64').toString('utf16le');
        assert.doesNotMatch(script, /\b(?:Set|New|Remove|Clear|Add|Enable|Disable|Start|Stop|Restart|Invoke|Register|Write|Out|Export|Send|Install|Update)-[A-Za-z]|wevtutil|auditpol|\.SaveChanges|ClearLog|https?:|ExecutionPolicy/i);
        assert.ok(!script.includes('2026-12'), 'request data stays out of the command');
        const keys = query.log ? ['basename', 'budgetMs', 'field', 'from', 'id', 'limit', 'log', 'to'] : ['limit'];
        assert.deepEqual(Object.keys(query).sort(), keys);
        if (query.log) assert.deepEqual([query.from, query.to], ['2026-12-20T00:00:00.000Z', TO]);
      }
      assert.equal(spec.cwd, system);
      assert.deepEqual(spec.env, {
        SystemRoot: WINDIR,
        windir: WINDIR,
        SystemDrive: 'C:',
        PATH: system,
        PATHEXT: '.EXE',
        PSModulePath: `${system}\\WindowsPowerShell\\v1.0\\Modules`,
        TEMP: `${LOCAL}\\Temp`,
        TMP: `${LOCAL}\\Temp`,
        USERPROFILE: PROFILE,
        HOMEDRIVE: 'C:',
        HOMEPATH: '\\Users\\synthetic',
        LOGONSERVER: '',
        USERDOMAIN: '',
        USERNAME: '',
        APPDATA: `${PROFILE}\\AppData\\Roaming`,
        LOCALAPPDATA: LOCAL,
      });
    }
    const queried = runs.filter((call) => call.query?.log).map(({ query }) => [query.log, query.id, query.field, query.basename]);
    assert.deepEqual(queried, [
      ['Microsoft-Windows-DNS-Client/Operational', 3008, 'QueryName', false],
      ['Microsoft-Windows-Sysmon/Operational', 22, 'QueryName', false],
      ['Security', 4688, 'NewProcessName', true],
      ['Microsoft-Windows-Sysmon/Operational', 1, 'Image', true],
    ]);
    // without a profile, the variables libuv would copy are still given
    const unknown = await inspect({ profile: null });
    for (const { spec } of unknown.calls.filter((call) => call.spec)) {
      assert.deepEqual([spec.env.TEMP, spec.env.USERPROFILE, spec.env.HOMEPATH], [`${WINDIR}\\Temp`, '', '']);
      assert.equal(spec.env.APPDATA, undefined);
    }
  });
});

describe('the process transport, with synthetic Node programs only', () => {
  const node = (code, extra = {}) => runProgram({
    file: process.execPath,
    args: ['-e', code],
    input: '',
    cwd: area,
    env: shell ? { SystemRoot: shell.root } : {},
    timeoutMs: 20_000,
    maxBytes: 64 * 1024,
    ...extra,
  });

  test('success returns the output; a failure says why and keeps what arrived', async () => {
    assert.deepEqual(await node('process.stdin.pipe(process.stdout)', { input: 'synthetic' }), { failure: null, stdout: 'synthetic' });
    assert.deepEqual(await node('process.stdout.write("x\\n"); process.exitCode = 3'), { failure: 'error', stdout: 'x\n' });
    // long enough for a busy machine to start the program before it is stopped
    assert.deepEqual(await node('process.stdout.write("first\\n"); setTimeout(() => {}, 60_000)', { timeoutMs: 10_000 }),
      { failure: 'timeout', stdout: 'first\n' });
    const big = await node('process.stdout.write("x".repeat(100_000))', { maxBytes: 10_000 });
    assert.equal(big.failure, 'overflow');
    assert.ok(big.stdout.length <= 10_000);
    assert.deepEqual(await node('', { file: absent }), { failure: 'missing', stdout: '' });
  });

  test('output reaching the line limit stops the program early', async () => {
    const begun = performance.now();
    const result = await node('setInterval(() => process.stdout.write("line\\n"), 10)', { maxLines: 5, timeoutMs: 30_000 });
    assert.deepEqual(result, { failure: 'lines', stdout: 'line\n'.repeat(5) });
    assert.ok(performance.now() - begun < 20_000);
    // a program that ends at the limit is not taken to have told everything
    assert.deepEqual(await node('process.stdout.write("a\\nb\\n")', { maxLines: 2 }), { failure: 'lines', stdout: 'a\nb\n' });
  });

  test('the child sees only the environment it is given', async () => {
    const failed = Object.fromEntries(PROVIDERS.slice(1).map((name) => [name, { failure: 'error' }]));
    const { env } = (await inspect({ answers: failed })).calls.find((call) => call.spec).spec;
    process.env.AUDIT_SYNTHETIC_HOOK = 'set';
    try {
      // names only, so that a failure shows no value of this process
      const { stdout } = await node('process.stdout.write(Object.keys(process.env).filter((k) => !k.startsWith("=")).join())',
        { env });
      const upper = (names) => names.map((name) => name.toUpperCase()).sort();
      assert.deepEqual(upper(stdout.split(',')), upper(Object.keys(env)));
    } finally {
      delete process.env.AUDIT_SYNTHETIC_HOOK;
    }
  });
});

describe('folder reading on synthetic folders', () => {
  const link = (target, at) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
  const listed = async (folder) => {
    const found = [];
    for await (const entry of folderEntries(folder)) found.push(entry);
    return found.sort((left, right) => left.name.localeCompare(right.name));
  };

  test('names and types are listed without opening files, and a link stays a link', async () => {
    const folder = fs.mkdtempSync(path.join(area, 'list-'));
    fs.writeFileSync(path.join(folder, 'a.txt'), 'inert');
    fs.mkdirSync(path.join(folder, 'b'));
    link(path.join(folder, 'b'), path.join(folder, 'c'));
    assert.deepEqual((await listed(folder)).map((entry) => [entry.name, entry.directory, entry.link]),
      [['a.txt', false, false], ['b', true, false], ['c', false, true]]);
    assert.deepEqual(await pathType(path.join(folder, 'b')), { link: false, directory: true });
    assert.deepEqual(await pathType(path.join(folder, 'c')), { link: true, directory: false });
    await assert.rejects(listed(path.join(folder, 'none')), { code: 'ENOENT' });
  });

  test('the ICM walk reads synthetic folders and stops at a junction anywhere on the way',
    { skip: process.platform !== 'win32' && 'drive-letter paths' }, async () => {
      const profile = fs.mkdtempSync(path.join(area, 'profile-'));
      const icm = path.join(profile, 'AppData', 'Local', 'Microsoft', 'Windows', 'ICM');
      fs.mkdirSync(icm, { recursive: true });
      fs.writeFileSync(path.join(icm, 'icmhost.exe'), 'inert');
      const read = async (user) => {
        const opened = [];
        const { host } = fakeHost({ env: { SystemRoot: WINDIR }, profile: user });
        const report = await inspectWindows({ requested: true }, {
          ...host,
          entries: (folder) => {
            opened.push(folder);
            return folderEntries(folder);
          },
          // only the synthetic folders are looked at; the ones above them are taken as plain
          stat: (target) => (inside(target) ? pathType(target) : host.stat(target)),
          realpath: (folder) => fs.promises.realpath(folder),
        });
        consistent(report);
        return { row: summary(report, 'icmFiles'), opened };
      };
      assert.deepEqual((await read(profile)).row, ['checked', 1, 1]);
      const inner = fs.mkdtempSync(path.join(area, 'inner-')); // the ICM folder is a junction
      fs.mkdirSync(path.join(inner, 'AppData', 'Local', 'Microsoft', 'Windows'), { recursive: true });
      link(icm, path.join(inner, 'AppData', 'Local', 'Microsoft', 'Windows', 'ICM'));
      assert.deepEqual((await read(inner)).row, ['limited', null, null]);
      const root = fs.mkdtempSync(path.join(area, 'root-')); // LOCALAPPDATA itself is a junction
      fs.mkdirSync(path.join(root, 'AppData'));
      link(path.join(profile, 'AppData', 'Local'), path.join(root, 'AppData', 'Local'));
      const alias = path.join(area, 'alias'); // a folder above it is a junction
      link(profile, alias);
      for (const user of [root, alias]) {
        const { row, opened } = await read(user);
        assert.deepEqual([row, opened], [['limited', null, null], []], user);
      }
    });
});

describe('the fixed scripts in Windows PowerShell, with synthetic providers in place of the system',
  { skip: process.platform !== 'win32' && 'Windows PowerShell' }, () => {
    const PROVIDER_PART = /# provider: [\s\S]*?\n# end of provider\n/;
    let specs = null;
    // The command lines the module builds here, for the system's Windows folder and a synthetic
    // profile inside `area`.
    const captured = async () => {
      if (specs) return specs;
      assert.ok(shell, 'the system PowerShell could not be verified');
      const profile = fs.mkdtempSync(path.join(area, 'shell-'));
      fs.mkdirSync(path.join(profile, 'AppData', 'Local', 'Temp'), { recursive: true });
      const { host, calls } = fakeHost({ root: shell.root, env: {}, profile });
      await inspectWindows({ requested: true }, host);
      specs = Object.fromEntries(calls.filter((call) => call.query).map((call) => [call.provider, call]));
      return specs;
    };
    // The module's script and command line, with only the provider part replaced.
    const run = async (provider, stubs, { query = {}, tail = '' } = {}) => {
      const call = (await captured())[provider];
      const script = Buffer.from(call.spec.args.at(-1), 'base64').toString('utf16le');
      assert.match(script, PROVIDER_PART);
      const replaced = script.replace(PROVIDER_PART, () => `# synthetic providers\n${stubs}\n`) + tail;
      assert.doesNotMatch(replaced, REAL_PROVIDER);
      const args = [...call.spec.args.slice(0, -1), Buffer.from(replaced, 'utf16le').toString('base64')];
      assert.deepEqual([call.spec.file, call.spec.cwd], [shell.file, shell.cwd]);
      const result = await runProgram({ ...call.spec, args, input: JSON.stringify({ ...call.query, ...query }), timeoutMs: 60_000 });
      assert.equal(result.failure, null, provider);
      return { ...result, lines: result.stdout.trimEnd().split(/\r?\n/) };
    };
    const quoted = (value) => (value === null ? '$null' : `'${value.replaceAll("'", "''")}'`);
    // A log holding [December day, value] records, newest first; a null value cannot be read and a
    // value `slow` takes a while. `opening` is how long the log takes to open, `$reads` how many
    // records were asked for.
    const eventLog = (records, { enabled = true, opening = 0 } = {}) => `function New-Time($day) { [DateTime]::new(2026, 12, $day, 12, 0, 0, [DateTimeKind]::Utc) }
$script:reads = 0
function Open-Log($name) { [Threading.Thread]::Sleep(${opening}); @{ enabled = $${enabled}; first = [pscustomobject]@{ TimeCreated = New-Time 1 } } }
function Open-Search($name, $filter, $field) {
  $queue = [Collections.Generic.Queue[object]]::new()
${records.map(([day, value]) => `  $queue.Enqueue([pscustomobject]@{ TimeCreated = New-Time ${day}; Value = ${quoted(value)} })`).join('\n')}
  foreach ($record in $queue) {
    $record | Add-Member -MemberType ScriptMethod -Name GetPropertyValues -Value {
      if ($null -eq $this.Value) { throw 'synthetic field failure' }
      if ($this.Value -eq 'slow') { [Threading.Thread]::Sleep(4000) }
      , @($this.Value)
    }
  }
  $reader = [pscustomobject]@{ Queue = $queue }
  $reader | Add-Member -MemberType ScriptMethod -Name ReadEvent -Value { $script:reads += 1; if ($this.Queue.Count -gt 0) { $this.Queue.Dequeue() } }
  @{ reader = $reader; selector = $null }
}`;
    const reads = { tail: "[Console]::Out.WriteLine('p {0}' -f $script:reads)\n" };

    test('a record whose value cannot be read is not counted into the window', async () => {
      const { lines, stdout } = await run('dnsClientLog', eventLog([[24, HOST], [20, null], [18, OTHER]]));
      // the oldest record and two more were read, one of them without a value
      assert.deepEqual(lines, ['m 1 2026-12-01T12:00:00.000Z', `r 2026-12-24T12:00:00.000Z ${b64(HOST)}`, 'e error 0 0 3']);
      const { report } = await inspect({ answers: { dnsClientLog: stdout } });
      assert.deepEqual(summary(report, 'dnsClientLog'), ['limited', 1, 1]);
      assert.deepEqual(codes(report, 'dnsClientLog'), ['error']);
      assert.deepEqual(window(report, 'dnsClientLog'), ['2026-12-24T12:00:00.000Z', TO]);
    });

    test('record text cannot add lines, limits stop the reading and log failures are told apart', async () => {
      const forged = 'bücher.invalid\ne ok 0 0 0\nr x';
      const log = eventLog([[24, forged], [23, HOST], [22, 'example.com']], { enabled: false });
      const { lines } = await run('dnsClientLog', log, { query: { limit: 3 }, ...reads });
      // the limit counts the oldest record, and no record past it is asked for
      assert.deepEqual(lines.map((line) => line.split(' ')[0]), ['m', 'r', 'r', 'e', 'p']);
      assert.deepEqual([lines[0], lines.at(-2), lines.at(-1)], ['m 0 2026-12-01T12:00:00.000Z', 'e ok 1 0 3', 'p 2']);
      assert.equal(Buffer.from(lines[1].split(' ')[2], 'base64').toString(), forged);
      const process4688 = await run('securityProcess', eventLog([[24, 'C:\\synthetic\\dxgibudget.exe']]));
      assert.equal(process4688.lines[1], `r 2026-12-24T12:00:00.000Z ${b64('dxgibudget.exe')}`);
      const failing = (type) => `function Open-Log($name) { throw [${type}]::new('synthetic') }`;
      const gone = await run('sysmonDns', failing('System.Diagnostics.Eventing.Reader.EventLogNotFoundException'));
      assert.deepEqual(gone.lines, ['e absent 0 0 0']);
      const refused = await run('securityProcess', failing('System.UnauthorizedAccessException'));
      assert.deepEqual(refused.lines, ['e denied 0 0 0']);
    });

    test('a value that arrives past the script\'s time is not reported, and opening the log counts', async () => {
      const slow = await run('dnsClientLog', eventLog([[24, HOST], [23, 'slow'], [22, HOST]]), { query: { budgetMs: 3_000 } });
      assert.deepEqual(slow.lines.slice(1), [`r 2026-12-24T12:00:00.000Z ${b64(HOST)}`, 'e ok 0 1 3']);
      const late = await run('dnsClientLog', eventLog([[24, HOST]], { opening: 1_500 }), { query: { budgetMs: 1_000 }, ...reads });
      assert.deepEqual(late.lines.slice(1), ['e ok 0 1 1', 'p 0']);
    });

    test('the DNS cache is not read past the limit', async () => {
      const stubs = 'function Get-CacheRows { foreach ($i in 1..1000) { $script:produced = $i; [pscustomobject]@{ Entry = "s$i.invalid"; Name = \'\' } } }';
      const { lines } = await run('dnsCache', stubs, { query: { limit: 3 }, tail: "[Console]::Out.WriteLine('p {0}' -f $script:produced)\n" });
      assert.deepEqual(lines.slice(-2), ['e ok 1 0 3', 'p 3']);
      assert.equal(lines.length, 5);
      const { report } = await inspect({ answers: { dnsCache: output(lines.slice(0, -1)) } });
      assert.deepEqual(summary(report, 'dnsCache'), ['limited', 3, null]);
      assert.deepEqual(codes(report, 'dnsCache'), ['limit']);
      const denied = await run('dnsCache', "function Get-CacheRows { Write-Error 'synthetic' -Category PermissionDenied }");
      assert.deepEqual(denied.lines, ['e denied 0 0 0']);
    });
  });
