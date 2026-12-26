// The single built-in entry of the prj-skill-audit skill. It reads one JSON request from standard
// input, runs the audit modules next to it and writes one JSON object to standard output.
// Importing it runs nothing and loads no audit module; it only notes the folders it was loaded from
// and the fingerprints of its modules there. It takes no command-line arguments and never installs,
// changes or runs what it inspects. Only an explicit `windows: true` reads this computer's traces.
// Right before loading its modules it checks, in this order, that the folders are still those, that
// the modules are plain files and that their bytes are unchanged, and loads none otherwise. Nothing in
// a folder put in place of the loaded one is read. A direct run also checks the folder it was called
// in before it reads the request.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const MAX_REQUEST_BYTES = 64 * 1024;

const ENTRY = fileURLToPath(import.meta.url);
const MODULES = ['run-audit.mjs', 'audit-core.mjs', 'audit-rules.mjs', 'audit-github.mjs', 'audit-installed.mjs',
  'audit-windows.mjs'];
const FIELDS = {
  local: ['mode', 'root'],
  github: ['mode', 'repository', 'ref', 'subdir'],
  installed: ['mode', 'scope', 'root', 'windows', 'since'],
};
const NO_SOURCE = Object.freeze({ repository: null, commit: null, subdir: null });

// A request refused before anything is inspected (exit 2), or an installation whose modules are not
// read (exit 1).
class Refusal extends Error {
  constructor(code, exitCode = 2) {
    super(code);
    this.code = code;
    this.exitCode = exitCode;
  }
}

const refuse = (code, exitCode) => {
  throw new Refusal(code, exitCode);
};

// The skill folder may itself be reached through a link or junction. Nothing inside it may be one,
// or a second name of a file elsewhere (a hard link), so that the modules read are the files whose
// fingerprints were compared. A Windows listing marks every reparse point as a link, which lstat
// does not for all of them, and a redirect that both miss still changes the resolved path.
// Describes the installation reached from `called`: its folders (the resolved skill folder, and which
// directory it and `references/` are) and the fingerprints of the modules. No file is read unless the
// folders are those of `expected` and everything in them is plain; otherwise the result is null.
function installation(called, expected) {
  try {
    const root = fs.realpathSync.native(path.dirname(path.dirname(called)));
    const folder = path.join(root, 'references');
    const folders = JSON.stringify([root, ...[root, folder].map((directory) => {
      const { dev, ino } = fs.statSync(directory, { bigint: true });
      return `${dev}:${ino}`;
    })]);
    if (expected && folders !== expected.folders) return null;
    const plain = (parent, names, type) => {
      const listed = new Map(fs.readdirSync(parent, { withFileTypes: true }).map((entry) => [entry.name, entry]));
      return names.every((name) => {
        const file = path.join(parent, name);
        const stat = fs.lstatSync(file);
        return listed.get(name)?.[type]() === true && stat[type]() && (type === 'isDirectory' || stat.nlink === 1)
          && fs.realpathSync.native(file) === file;
      });
    };
    if (!(plain(root, ['references'], 'isDirectory') && plain(folder, MODULES, 'isFile')
      && fs.realpathSync.native(ENTRY) === path.join(folder, 'run-audit.mjs'))) return null;
    const digests = MODULES.map((name) => createHash('sha256').update(fs.readFileSync(path.join(folder, name))).digest('hex'));
    return { folders, digests: digests.join() };
  } catch {
    return null;
  }
}

// The installation this entry was loaded from. A link, another folder or other bytes put in its place
// later, while a request is awaited or before `runAudit` is called, are refused.
const LOADED = installation(ENTRY);
const isAsLoaded = (called) => LOADED !== null && installation(called, LOADED)?.digests === LOADED.digests;

let loading;
// The modules next to this file, read when a request first needs them. Right before, their folder is
// compared with the loaded installation, for a direct run and for a call of `runAudit` alike.
function load() {
  if (!loading) {
    if (!isAsLoaded(ENTRY)) refuse('untrustedInstall', 1);
    loading = Promise.all([import('./audit-rules.mjs'), import('./audit-github.mjs'), import('./audit-installed.mjs'),
      import('./audit-windows.mjs')]).then(([rules, github, installed, windows]) => ({
      rulesVersion: rules.RULESET.version,
      engines: { auditLocal: rules.auditLocal, auditGitHub: github.auditGitHub, auditInstalled: installed.auditInstalled,
        inspectWindows: windows.inspectWindows },
    }));
  }
  return loading;
}

const optionalString = (value) => value === undefined || typeof value === 'string';

// The folder grammar the collectors accept, applied before any of them or any Windows query runs.
function folderPath(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.resolve(value) !== value
    || /[\p{Cc}\p{Cs}]/u.test(value)) return false;
  // Shares, device names and alternate streams are refused on Windows as the collectors refuse them.
  return process.platform !== 'win32'
    || !(value.startsWith('\\\\') || value.slice(path.parse(value).root.length).includes(':'));
}

// Exactly one UTF-8 JSON object with the keys of its mode.
function parseRequest(bytes) {
  if (bytes.length > MAX_REQUEST_BYTES) refuse('requestTooLarge');
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); // drops a byte order mark
  } catch {
    refuse('invalidEncoding');
  }
  let request;
  try {
    request = JSON.parse(text);
  } catch {
    refuse('invalidJson');
  }
  if (request === null || typeof request !== 'object' || Array.isArray(request)) refuse('invalidRequest');
  const { mode } = request;
  if (typeof mode !== 'string' || !Object.hasOwn(FIELDS, mode)) refuse('invalidRequest');
  if (Object.keys(request).some((key) => !FIELDS[mode].includes(key))) refuse('invalidRequest');
  if (mode === 'local' && !folderPath(request.root)) refuse('invalidRequest');
  if (mode === 'github' && !(typeof request.repository === 'string' && optionalString(request.ref)
    && optionalString(request.subdir))) refuse('invalidRequest');
  if (mode === 'installed') {
    const project = request.scope === 'project';
    if (!project && request.scope !== 'global') refuse('invalidRequest');
    if (project ? !folderPath(request.root) : Object.hasOwn(request, 'root')) refuse('invalidRequest');
    if (!(request.windows === undefined || typeof request.windows === 'boolean')) refuse('invalidRequest');
    if (Object.hasOwn(request, 'since') && !(request.windows === true && typeof request.since === 'string')) {
      refuse('invalidRequest');
    }
  }
  return request;
}

// The installation advice. A Windows result can only hold it back and never replaces the file verdict.
function disposition(files, windows) {
  if (files.risk === 'danger') return 'avoid';
  if (files.coverage !== 'complete') return 'hold';
  if (windows && (windows.coverage !== 'complete' || windows.checks.some((check) => check.matches > 0))) return 'hold';
  return files.risk === 'review' ? 'review' : 'no-indicator';
}

/**
 * Runs one request given as UTF-8 JSON bytes and returns its report. A refused request, or an
 * installation whose modules are not read, throws an error with a `code` before anything is
 * inspected. `engines` substitutes the audits for tests.
 */
export async function runAudit(bytes, engines) {
  const request = parseRequest(bytes);
  const loaded = await load();
  const audits = engines ?? loaded.engines;
  const report = (mode, files, source = NO_SOURCE, windows = null) => ({
    schemaVersion: 1,
    mode,
    rulesVersion: loaded.rulesVersion,
    source,
    files,
    windows,
    disposition: disposition(files, windows),
  });
  if (request.mode === 'local') return report('local', audits.auditLocal(request.root));
  if (request.mode === 'github') {
    const { mode, ...target } = request;
    const { repository, commit, subdir, scan } = await audits.auditGitHub(target);
    // The adapter answers a value outside its grammar this way, without sending a request.
    if (repository === null && scan.gaps.some((row) => row.code === 'invalidInput')) refuse('invalidInput');
    return report('github', scan, { repository, commit, subdir });
  }
  let windows = null;
  if (request.windows === true) {
    // Collected first: a time window that is refused stops the request before any folder is read.
    const since = Object.hasOwn(request, 'since') ? { since: request.since } : {};
    try {
      windows = await audits.inspectWindows({ requested: true, ...since });
    } catch (error) {
      if (error?.code === 'invalidInput') refuse('invalidInput');
      throw error;
    }
  }
  const scope = request.scope === 'project' ? { scope: 'project', root: request.root } : { scope: 'global' };
  return report('installed', audits.auditInstalled(scope), NO_SOURCE, windows);
}

async function readRequest(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) refuse('requestTooLarge');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Only fixed codes leave the process on failure: no stack, message or environment text.
async function main() {
  let written = false;
  const output = (value, exitCode, done) => {
    written = true;
    process.exitCode = exitCode;
    process.stdout.write(`${JSON.stringify(value)}\n`, done);
  };
  const failure = (code, exitCode, done) => output({ schemaVersion: 1, error: { code } }, exitCode, done);
  process.on('uncaughtException', () => {
    if (!written) failure('engineFailure', 1, () => process.exit(1));
  });
  // Node options from the environment can preload code into this process, so no report is made.
  if (process.env.NODE_OPTIONS?.trim()) return failure('inheritedNodeOptions', 1);
  if (process.argv.length > 2) return failure('unexpectedArgument', 2);
  if (process.stdin.isTTY) return failure('missingRequest', 2);
  // The folder that was called is checked before the request is read; `load` checks again.
  if (!isAsLoaded(path.resolve(process.argv[1]))) return failure('untrustedInstall', 1);
  try {
    output(await runAudit(await readRequest(process.stdin)), 0);
  } catch (error) {
    if (error instanceof Refusal) failure(error.code, error.exitCode);
    else failure('engineFailure', 1);
  }
}

// `import.meta.main` is missing before Node 22.18 and in Node 23 and 24.0–24.1. There the resolved
// paths are compared, and an eval that got this path as its argument is told apart by its flag.
export function ranAsProgram(metaMain, argv = process.argv, execArgv = process.execArgv) {
  if (typeof metaMain === 'boolean') return metaMain;
  if (execArgv.some((flag) => /^(?:-e|-p|-pe|--eval|--print)(?:=|$)/.test(flag))) return false;
  try {
    return fs.realpathSync.native(path.resolve(argv[1])) === fs.realpathSync.native(ENTRY);
  } catch {
    return false;
  }
}

if (ranAsProgram(import.meta.main)) await main();
