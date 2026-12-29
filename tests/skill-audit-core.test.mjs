// Inventory contract of the skill audit: safe local collection, omission reporting, stable
// digests and report aggregation. Every fixture lives in one private temporary folder; no user
// home, network or real malicious sample is used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { LIMITS, collectLocal, createBudget, inventoryFromEntries, summarize } from '../.agents/skills/skill-audit/references/audit-core.mjs';
import { ownedTemp } from './helpers/owned-temp.mjs';

const windows = process.platform === 'win32';
const runsAsRoot = !windows && process.getuid() === 0;
const area = ownedTemp(path.join(fs.realpathSync.native(os.tmpdir()), 'skill-audit-core-'));
after(() => fs.rmSync(windows ? `\\\\?\\${area}` : area, { recursive: true, force: true }));

const EPOCH = 1_000_000_000;
const sha = (value) => createHash('sha256').update(value).digest('hex');
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const digestOf = (files) => sha(JSON.stringify(Object.keys(files).sort(byBytes)
  .map((name) => [name, Buffer.from(files[name]).length, sha(files[name])])));
const paths = (inventory) => inventory.files.map((file) => file.path);
const gap = (at, code, count) => ({ path: at, code, count });
// A short form of a large inventory, so that a failed comparison does not print every row.
const outline = ({ files, gaps, digest }) => ({
  files: files.length,
  names: sha(files.map((file) => file.path).join('\n')),
  gaps: gaps.length,
  first: gaps.slice(0, 4),
  digest,
});
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const dirLink = (target, at) => fs.symlinkSync(target, at, windows ? 'junction' : 'dir');

let sequence = 0;
function makeTree(files, label = 'tree') {
  const dir = path.join(area, `${label}-${++sequence}`);
  fs.mkdirSync(dir);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, ...name.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

function snapshot(dir) {
  return fs.readdirSync(dir, { recursive: true }).map(String).sort().map((name) => {
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full, { bigint: true });
    return [name, String(stat.mode), String(stat.size), String(stat.mtimeNs), stat.isFile() ? sha(fs.readFileSync(full)) : ''];
  });
}

function inside(dir, file) {
  const relative = path.relative(dir, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

// Replaces one method for the duration of a synchronous call.
function patched(owner, name, replacement, run) {
  const original = owner[name];
  owner[name] = (...args) => replacement(original, ...args);
  try {
    return run();
  } finally {
    owner[name] = original;
  }
}

// Records every file the scan opens and every folder it lists.
function observed(run) {
  const opened = [];
  const listed = [];
  const result = patched(fs, 'openSync', (open, file, ...rest) => {
    opened.push({ file: String(file), flags: rest[0] });
    return open(file, ...rest);
  }, () => patched(fs, 'opendirSync', (list, dir, ...rest) => {
    listed.push(String(dir));
    return list(dir, ...rest);
  }, run));
  return { result, opened, listed };
}

// Makes one listed entry look like a reparse point, the way libuv reports one that lstat follows.
function listedAsLink(parent, name, run) {
  return patched(fs, 'opendirSync', (list, dir, ...rest) => {
    const handle = list(dir, ...rest);
    if (String(dir) !== parent) return handle;
    return {
      readSync() {
        const entry = handle.readSync();
        if (entry && String(entry.name) === name) {
          Object.assign(entry, { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false });
        }
        return entry;
      },
      closeSync: () => handle.closeSync(),
    };
  }, run);
}

// Runs a real file system change either right before `target` is opened or at its first read.
function during(target, moment, change, run) {
  let handle = null;
  let done = false;
  let reads = 0;
  const result = patched(fs, 'openSync', (open, file, ...rest) => {
    const match = String(file) === target;
    if (match && moment === 'open' && !done) {
      done = true;
      change();
    }
    const fd = open(file, ...rest);
    if (match && handle === null) handle = fd;
    return fd;
  }, () => patched(fs, 'readSync', (read, fd, ...rest) => {
    if (fd === handle) {
      reads += 1;
      if (moment === 'read' && !done) {
        done = true;
        change();
      }
    }
    return read(fd, ...rest);
  }, run));
  return { result, done, reads };
}

// Runs a real file system change right after `folder` has been listed once.
function afterListing(folder, change, run) {
  let done = false;
  const result = patched(fs, 'opendirSync', (list, dir, ...rest) => {
    const handle = list(dir, ...rest);
    if (String(dir) !== folder || done) return handle;
    return {
      readSync: () => handle.readSync(),
      closeSync() {
        handle.closeSync();
        done = true;
        change();
      },
    };
  }, run);
  assert.equal(done, true);
  return result;
}

// Runs a real file system change right after the handle of `target` is closed.
function afterClose(target, change, run) {
  let handle = null;
  let done = false;
  const result = patched(fs, 'openSync', (open, file, ...rest) => {
    const fd = open(file, ...rest);
    if (String(file) === target && !done) handle = fd;
    return fd;
  }, () => patched(fs, 'closeSync', (close, fd) => {
    close(fd);
    if (fd === handle) {
      handle = null;
      done = true;
      change();
    }
  }, run));
  assert.equal(done, true);
  return result;
}

// Lists `folder` in the reverse of the order the file system gives.
function listedReversed(folder, run) {
  return patched(fs, 'opendirSync', (list, dir, ...rest) => {
    const handle = list(dir, ...rest);
    if (String(dir) !== folder) return handle;
    const entries = [];
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) entries.push(entry);
    handle.closeSync();
    return { readSync: () => entries.pop() ?? null, closeSync() {} };
  }, run);
}

// Sums what every read call returns.
function bytesRead(run) {
  let total = 0;
  const result = patched(fs, 'readSync', (read, ...args) => {
    const count = read(...args);
    total += count;
    return count;
  }, run);
  return { result, total };
}

// Sums the bytes of every typed array made as a copy of another one.
function bytesCopied(run) {
  const Original = globalThis.Uint8Array;
  let total = 0;
  globalThis.Uint8Array = class extends Original {
    constructor(...args) {
      super(...args);
      if (args[0] instanceof Original) total += this.byteLength;
    }
  };
  try {
    return { result: run(), total };
  } finally {
    globalThis.Uint8Array = Original;
  }
}

// Every way the module reaches the file system throws.
function withoutFileSystem(run) {
  const refuse = () => {
    throw new Error('file system reached');
  };
  return patched(fs, 'lstatSync', refuse, () => patched(fs, 'opendirSync', refuse,
    () => patched(fs, 'openSync', refuse, () => patched(fs.realpathSync, 'native', refuse, run))));
}

function fileSymlinks() {
  const probe = path.join(area, 'symlink-probe');
  try {
    fs.symlinkSync(path.join(area, 'missing'), probe, 'file');
    fs.unlinkSync(probe);
    return true;
  } catch (error) {
    if (error.code === 'EPERM') return false;
    throw error;
  }
}

// A real permission refusal: a deny ACE for Everyone on Windows, mode 000 elsewhere.
function denyRead(target) {
  if (windows) {
    const icacls = path.join(process.env.SystemRoot, 'System32', 'icacls.exe');
    execFileSync(icacls, [target, '/deny', '*S-1-1-0:(RD)'], { stdio: 'ignore' });
    return () => execFileSync(icacls, [target, '/remove:d', '*S-1-1-0'], { stdio: 'ignore' });
  }
  const { mode } = fs.statSync(target);
  fs.chmodSync(target, 0);
  return () => fs.chmodSync(target, mode);
}

describe('normal collection', () => {
  test('collects hidden, ignored and nested node_modules files in byte order with exact hashes and no side effect', () => {
    const marker = path.join(area, 'executed-marker');
    const files = {
      'SKILL.md': '---\nname: demo\n---\n\nRun `node scripts/run.js` now.\n',
      'package.json': JSON.stringify({ scripts: { postinstall: 'node scripts/run.js' } }),
      'scripts/run.js': `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
      '.hidden': 'hidden',
      '.gitignore': 'ignored/\n',
      'ignored/kept.txt': 'kept',
      'node_modules/a/node_modules/b/index.js': 'module.exports = 1;\n',
      'a-b/c.txt': 'c',
      'a.txt': 'a',
      'Z.txt': 'z',
      'empty.bin': '',
      'sp ace/ü.txt': 'u',
    };
    const dir = makeTree(files);
    const before = snapshot(dir);
    const { result, opened } = observed(() => collectLocal(dir));
    assert.deepEqual(paths(result), ['.gitignore', '.hidden', 'SKILL.md', 'Z.txt', 'a-b/c.txt', 'a.txt', 'empty.bin',
      'ignored/kept.txt', 'node_modules/a/node_modules/b/index.js', 'package.json', 'scripts/run.js', 'sp ace/ü.txt']);
    for (const file of result.files) {
      assert.equal(Buffer.from(file.bytes).toString(), files[file.path]);
      assert.equal(file.size, Buffer.byteLength(files[file.path]));
      assert.equal(file.sha256, sha(files[file.path]));
    }
    assert.deepEqual(result.gaps, []);
    assert.equal(result.digest, digestOf(files));
    assert(opened.every(({ file, flags }) => inside(dir, file) && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0));
    assert.equal(fs.existsSync(marker), false);
    assert.deepEqual(snapshot(dir), before);
  });

  test('gives the same digest from another folder and input order, and a new one for any byte or path change', () => {
    const files = { 'SKILL.md': 'line one\nline two\n', 'b/data.txt': 'data' };
    const first = collectLocal(makeTree(files));
    const second = collectLocal(makeTree(Object.fromEntries(Object.entries(files).reverse()), 'other'));
    const entries = Object.entries(files).reverse().map(([name, content]) => ({ path: name, bytes: Buffer.from(content) }));
    assert.equal(first.digest, digestOf(files));
    assert.equal(second.digest, first.digest);
    assert.equal(inventoryFromEntries(entries, []).digest, first.digest);
    const variants = [
      { ...files, 'SKILL.md': 'line one\r\nline two\r\n' },
      { ...files, 'SKILL.md': String.fromCharCode(0xfeff) + files['SKILL.md'] },
      { ...files, 'b/data.txt': 'date' },
      { 'SKILL.md': files['SKILL.md'], 'c/data.txt': 'data' },
      { ...files, 'extra.txt': '' },
    ];
    const digests = variants.map((variant) => collectLocal(makeTree(variant)).digest);
    assert.equal(new Set([first.digest, ...digests]).size, variants.length + 1);
  });

  test('does not present an empty folder, or one holding only empty folders, as a clean result', () => {
    const empty = makeTree({});
    const nested = makeTree({});
    fs.mkdirSync(path.join(nested, 'a', 'b'), { recursive: true });
    for (const dir of [empty, nested]) {
      const result = collectLocal(dir);
      assert.deepEqual(result, { files: [], gaps: [gap(null, 'noFiles', 0)], digest: null });
      const scan = summarize(result, [], 'test');
      assert.deepEqual([scan.coverage, scan.risk], ['unavailable', 'none']);
    }
  });

  test('does not open .git or .memory folders and reports each one as excluded', () => {
    const dir = makeTree({ '.git/config': 'c', '.memory/note.md': 'm', 'sub/.GIT/hook': 'h', 'sub/file.txt': 'f', 'worktree/.git': 'gitdir: elsewhere' });
    const { result, opened, listed } = observed(() => collectLocal(dir));
    assert.deepEqual(paths(result), ['sub/file.txt', 'worktree/.git']);
    assert.deepEqual(result.gaps, [gap('.git', 'excluded', null), gap('.memory', 'excluded', null), gap('sub/.GIT', 'excluded', null)]);
    assert.equal(result.digest, null);
    const excluded = ['.git', '.memory', 'sub/.GIT'].map((name) => path.join(dir, ...name.split('/')));
    assert(!listed.some((folder) => excluded.includes(folder)));
    assert(!opened.some(({ file }) => excluded.some((folder) => inside(folder, file))));
    assert.deepEqual(collectLocal(path.join(dir, '.git')), { files: [], gaps: [gap(null, 'excluded', null)], digest: null });
  });
});

describe('AC1: links, special entries, hostile names and refusals', () => {
  test('does not follow a folder link that points outside, and keeps the sibling files', () => {
    const canary = makeTree({ 'canary.txt': 'outside-canary' }, 'canary');
    const dir = makeTree({ 'ok.txt': 'ok' });
    dirLink(canary, path.join(dir, 'out'));
    dirLink(path.join(area, 'never-created'), path.join(dir, 'broken'));
    const { result, opened, listed } = observed(() => collectLocal(dir));
    assert.deepEqual(paths(result), ['ok.txt']);
    assert.deepEqual(result.gaps, [gap('broken', 'link', null), gap('out', 'link', null)]);
    assert.equal(result.digest, null);
    assert.deepEqual(opened.map(({ file }) => file), [path.join(dir, 'ok.txt')]);
    assert(!listed.some((folder) => folder === canary || folder === path.join(dir, 'out')));
    assert(!result.files.some((file) => file.sha256 === sha('outside-canary')));
  });

  test('does not follow a file link', { skip: fileSymlinks() ? false : 'this host refuses file symlinks without a privilege' }, () => {
    const canary = makeTree({ 'canary.txt': 'outside-canary' }, 'canary');
    const dir = makeTree({ 'ok.txt': 'ok' });
    fs.symlinkSync(path.join(canary, 'canary.txt'), path.join(dir, 'link.txt'), 'file');
    const { result, opened } = observed(() => collectLocal(dir));
    assert.deepEqual(paths(result), ['ok.txt']);
    assert.deepEqual(result.gaps, [gap('link.txt', 'link', null)]);
    assert.deepEqual(opened.map(({ file }) => file), [path.join(dir, 'ok.txt')]);
  });

  test('does not read files that have more than one hard link', () => {
    const canary = makeTree({ 'canary.txt': 'outside-canary' }, 'canary');
    const dir = makeTree({ 'ok.txt': 'ok', 'a.txt': 'shared-inside' });
    fs.linkSync(path.join(canary, 'canary.txt'), path.join(dir, 'hard.txt'));
    fs.linkSync(path.join(dir, 'a.txt'), path.join(dir, 'b.txt'));
    const { result, opened } = observed(() => collectLocal(dir));
    assert.deepEqual(paths(result), ['ok.txt']);
    assert.deepEqual(result.gaps, [gap('a.txt', 'link', 1), gap('b.txt', 'link', 1), gap('hard.txt', 'link', 1)]);
    assert.deepEqual(opened.map(({ file }) => file), [path.join(dir, 'ok.txt')]);
  });

  test('refuses a root that is a link or sits below one', () => {
    const real = makeTree({ 'sub/file.txt': 'x' });
    const alias = path.join(area, `alias-${++sequence}`);
    dirLink(real, alias);
    for (const root of [alias, path.join(alias, 'sub')]) {
      const { result, opened } = observed(() => collectLocal(root));
      assert.deepEqual(result, { files: [], gaps: [gap(null, 'link', null)], digest: null });
      assert.equal(opened.length, 0);
    }
  });

  test('reports unusable roots without reading anything', () => {
    const dir = makeTree({ 'a/file.txt': 'x' });
    const cases = [
      [42, 'invalidInput'], [undefined, 'invalidInput'], ['', 'invalidInput'], ['relative/folder', 'invalidInput'],
      [dir + path.sep, 'invalidInput'], [`${dir}${path.sep}a${path.sep}..${path.sep}a`, 'invalidInput'],
      [dir + String.fromCharCode(0), 'invalidInput'], [path.join(dir, 'a', 'file.txt'), 'invalidInput'],
      [path.join(dir, 'missing'), 'notFound'], [path.join(dir, 'missing', 'deeper'), 'notFound'],
    ];
    if (windows) cases.push([`\\\\?\\${dir}`, 'invalidInput'], [`${dir}:stream`, 'invalidInput']);
    for (const [root, code] of cases) {
      const { result, opened } = observed(() => collectLocal(root));
      assert.deepEqual(result, { files: [], gaps: [gap(null, code, null)], digest: null }, String(root));
      assert.equal(opened.length, 0);
    }
  });

  test('treats an entry listed as a link as a link even when lstat calls it ordinary (injected reparse point)', () => {
    const dir = makeTree({ 'cloud.txt': 'placeholder', 'ok.txt': 'ok' });
    const { result, opened } = observed(() => listedAsLink(dir, 'cloud.txt', () => collectLocal(dir)));
    assert.deepEqual(paths(result), ['ok.txt']);
    assert.deepEqual(result.gaps, [gap('cloud.txt', 'link', null)]);
    assert(!opened.some(({ file }) => file.endsWith('cloud.txt')));
  });

  test('checks the folders above the root through their listings (injected reparse point)', { skip: windows ? false : 'Windows reparse attributes only' }, () => {
    const dir = makeTree({ 'ok.txt': 'ok' });
    const result = listedAsLink(area, path.basename(dir), () => collectLocal(dir));
    assert.deepEqual(result, { files: [], gaps: [gap(null, 'link', null)], digest: null });
  });

  test('never opens Windows device names or names ending in a dot or space', { skip: windows ? false : 'needs the Windows device namespace' }, () => {
    const dir = makeTree({ 'ok.txt': 'ok', trail: 'plain' });
    for (const name of ['NUL', 'con.txt', 'trail.', 'space ']) fs.writeFileSync(`\\\\?\\${dir}\\${name}`, 'special');
    const { result, opened } = observed(() => collectLocal(dir));
    assert.deepEqual(paths(result), ['ok.txt', 'trail']);
    assert.deepEqual(result.gaps, [gap(null, 'invalidInput', 4)]);
    assert.deepEqual(opened.map(({ file }) => path.basename(file)).sort(), ['ok.txt', 'trail']);
  });

  test('never opens a name that is not valid UTF-8, and keeps the sibling', (t) => {
    const dir = makeTree({ 'ok.txt': 'ok' });
    // An unpaired surrogate on NTFS, a lone 0xff byte elsewhere.
    const raw = Buffer.concat([Buffer.from(`${dir}${path.sep}a`), Buffer.from(windows ? [0xed, 0xa0, 0x80] : [0xff])]);
    try {
      fs.writeFileSync(raw, 'x');
    } catch {
      return t.skip('this file system refuses such a name');
    }
    try {
      const { result, opened } = observed(() => collectLocal(dir));
      assert.deepEqual(paths(result), ['ok.txt']);
      assert.deepEqual(result.gaps, [gap(null, 'invalidInput', 1)]);
      assert.deepEqual(opened.map(({ file }) => file), [path.join(dir, 'ok.txt')]);
    } finally {
      fs.rmSync(raw, { force: true });
    }
  });

  test('keeps a valid name that decodes the same as an undecodable one', (t) => {
    const dir = makeTree({ 'ok.txt': 'ok' });
    const raw = Buffer.concat([Buffer.from(`${dir}${path.sep}a`), Buffer.from(windows ? [0xed, 0xa0, 0x80] : [0xff])]);
    try {
      fs.writeFileSync(raw, 'x');
    } catch {
      return t.skip('this file system refuses such a name');
    }
    try {
      const [decoded] = fs.readdirSync(dir, { encoding: 'buffer' }).filter((name) => name[0] === 0x61).map(String);
      fs.writeFileSync(path.join(dir, decoded), 'valid');
      if (fs.readdirSync(dir).length !== 3) return t.skip('this file system folds the two names together');
      const { result, opened } = observed(() => collectLocal(dir));
      assert.deepEqual(paths(result), [decoded, 'ok.txt']);
      assert.deepEqual(result.gaps, [gap(null, 'invalidInput', 1)]);
      assert.deepEqual(opened.map(({ file }) => file), [path.join(dir, decoded), path.join(dir, 'ok.txt')]);
    } finally {
      fs.rmSync(raw, { force: true });
    }
  });

  test('reports a named pipe as special without opening it', { skip: windows ? 'Windows folders cannot hold named pipes' : false }, () => {
    const dir = makeTree({ 'ok.txt': 'ok' });
    execFileSync('mkfifo', [path.join(dir, 'pipe')]);
    const { result, opened } = observed(() => collectLocal(dir));
    assert.deepEqual(paths(result), ['ok.txt']);
    assert.deepEqual(result.gaps, [gap('pipe', 'special', 1)]);
    assert.deepEqual(opened.map(({ file }) => file), [path.join(dir, 'ok.txt')]);
  });

  test('leaves both sides of a Unicode normalization collision unverified', (t) => {
    const composed = 'caf' + String.fromCharCode(0xe9) + '.txt';
    const decomposed = 'cafe' + String.fromCharCode(0x301) + '.txt';
    const dir = makeTree({ [composed]: 'one', [decomposed]: 'two', 'ok.txt': 'ok' });
    if (fs.readdirSync(dir).length !== 3) return t.skip('this file system folds the two spellings together');
    const result = collectLocal(dir);
    assert.deepEqual(paths(result), ['ok.txt']);
    assert.deepEqual(result.gaps.map((row) => [row.code, row.count]), [['collision', 1], ['collision', 1]]);
    assert.deepEqual(result.gaps.map((row) => row.path).sort(), [composed, decomposed].sort());
  });

  test('leaves both sides of a case collision unread on a case-sensitive file system', (t) => {
    const dir = makeTree({ 'Dir/a.txt': '1', 'dir/b.txt': '2', 'ok.txt': 'ok' });
    if (fs.readdirSync(dir).length !== 3) return t.skip('this file system is case-insensitive');
    fs.mkdirSync(path.join(dir, 'Note'));
    fs.writeFileSync(path.join(dir, 'note'), 'file');
    fs.writeFileSync(path.join(dir, 'Big.bin'), Buffer.alloc(LIMITS.fileBytes + 1));
    fs.writeFileSync(path.join(dir, 'big.bin'), 'small');
    const { result, opened, listed } = observed(() => collectLocal(dir));
    assert.deepEqual(paths(result), ['ok.txt']);
    assert.deepEqual(result.gaps, [
      gap('Big.bin', 'collision', 1), gap('Dir', 'collision', null), gap('Note', 'collision', null),
      gap('big.bin', 'collision', 1), gap('dir', 'collision', null), gap('note', 'collision', 1),
    ]);
    assert.deepEqual(opened.map(({ file }) => file), [path.join(dir, 'ok.txt')]);
    assert(!listed.some((folder) => inside(dir, folder)));
  });

  test('leaves colliding names unread whatever their kind or size, and keeps the sibling', (t) => {
    const composed = 'caf' + String.fromCharCode(0xe9);
    const decomposed = 'cafe' + String.fromCharCode(0x301);
    const canary = makeTree({ 'canary.txt': 'outside-canary' }, 'canary');
    const others = [
      ['an empty folder', (at) => fs.mkdirSync(at)],
      ['an oversized file', (at) => fs.writeFileSync(at, Buffer.alloc(LIMITS.fileBytes + 1))],
      ['a folder link', (at) => dirLink(canary, at)],
    ];
    for (const [label, add] of others) {
      const dir = makeTree({ [decomposed]: 'file side', 'ok.txt': 'ok' });
      try {
        add(path.join(dir, composed));
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      if (fs.readdirSync(dir).length !== 3) return t.skip('this file system folds the two spellings together');
      const { result, opened } = observed(() => collectLocal(dir));
      assert.deepEqual(paths(result), ['ok.txt'], label);
      assert.deepEqual(result.gaps.map((row) => [row.path, row.code]), [[decomposed, 'collision'], [composed, 'collision']], label);
      assert.equal(result.digest, null, label);
      assert.deepEqual(opened.map(({ file }) => file), [path.join(dir, 'ok.txt')], label);
    }
  });

  test('refuses network share paths before any file system call', () => {
    const roots = ['\\\\server.invalid\\share\\skill', '\\\\?\\UNC\\server.invalid\\share\\skill', '//server.invalid/share/skill'];
    for (const root of roots) {
      const result = withoutFileSystem(() => collectLocal(root));
      assert.deepEqual(result, { files: [], gaps: [gap(null, 'invalidInput', null)], digest: null }, root);
    }
  });

  test('gives up on a folder above the root that is too large to search', { skip: windows ? false : 'ancestors are listed on Windows only' }, () => {
    const dir = makeTree({ 'ok.txt': 'ok' });
    let served = 0;
    // Stops at 200,000 names so that a missing limit fails here instead of running forever.
    const endless = {
      readSync: () => (served < 200_000 ? { name: Buffer.from(`other-${served++}`), isSymbolicLink: () => false } : null),
      closeSync() {},
    };
    const result = patched(fs, 'opendirSync', (list, at, ...rest) => (String(at) === area ? endless : list(at, ...rest)),
      () => collectLocal(dir));
    assert.deepEqual(result, { files: [], gaps: [gap(null, 'limit', null)], digest: null });
    assert.equal(served, 100_001);
  });

  test('reports a real permission refusal where it happened and keeps the siblings', { skip: runsAsRoot ? 'root ignores file modes' : false }, () => {
    const dir = makeTree({ 'sealed.txt': 's', 'locked/inner.txt': 'i', 'ok.txt': 'ok' });
    const restore = [denyRead(path.join(dir, 'sealed.txt')), denyRead(path.join(dir, 'locked'))];
    try {
      assert.throws(() => fs.closeSync(fs.openSync(path.join(dir, 'sealed.txt'), 'r')), { code: /^E(PERM|ACCES)$/ });
      const result = collectLocal(dir);
      assert.deepEqual(paths(result), ['ok.txt']);
      assert.deepEqual(result.gaps, [gap('locked', 'denied', null), gap('sealed.txt', 'denied', 1)]);
      assert.equal(result.digest, null);
      const scan = summarize(result, [], 'test');
      assert.deepEqual([scan.risk, scan.coverage], ['none', 'partial']);
      restore.push(denyRead(dir));
      assert.deepEqual(collectLocal(dir), { files: [], gaps: [gap(null, 'denied', null)], digest: null });
    } finally {
      for (const undo of restore.reverse()) undo();
    }
  });

  test('turns read failures into codes and lets programming errors surface (injected)', () => {
    const dir = makeTree({ 'busy.txt': 'b', 'ok.txt': 'ok' });
    const failing = (error) => patched(fs, 'openSync', (open, file, ...rest) => {
      if (String(file).endsWith('busy.txt')) throw error;
      return open(file, ...rest);
    }, () => collectLocal(dir));
    const busy = failing(Object.assign(new Error('busy: C:\\private\\path'), { code: 'EBUSY', errno: -4082 }));
    assert.deepEqual([paths(busy), busy.gaps], [['ok.txt'], [gap('busy.txt', 'readError', 1)]]);
    assert(!JSON.stringify(busy.gaps).includes('private'));
    assert.throws(() => failing(new RangeError('defect')), RangeError);
  });

  test('imports only the built-ins it reads with and calls no write or execution function', () => {
    const source = fs.readFileSync(new URL('../.agents/skills/skill-audit/references/audit-core.mjs', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/\bfrom\s+'([^']+)'|\bimport\s*\(\s*'([^']+)'/g)].map((match) => match[1] ?? match[2]);
    assert.deepEqual(imports.sort(), ['node:crypto', 'node:fs', 'node:path', 'node:util']);
    const calls = new Set([...source.matchAll(/\bfs\.(\w+)/g)].map((match) => match[1]));
    assert.deepEqual([...calls].sort(), ['closeSync', 'constants', 'fstatSync', 'lstatSync', 'openSync', 'opendirSync', 'readSync', 'realpathSync'].sort());
    assert.doesNotMatch(source, /\beval\s*\(|new Function\b|\bprocess\.(?:binding|dlopen)\b/);
  });
});

describe('AC1: files and folders that change while they are read', () => {
  const cases = [
    ['content appended during the read', 'read', ({ target }) => fs.appendFileSync(target, 'more')],
    ['its path taken by another file during the read', 'read', ({ target }) => {
      fs.renameSync(target, `${target}.old`);
      fs.writeFileSync(target, 'other');
    }],
    ['a same-size rewrite that restores the old modification time', 'read', ({ target }) => {
      fs.writeFileSync(target, 'XXXXXXXX');
      fs.utimesSync(target, EPOCH, EPOCH);
    }],
    ['its removal before the open', 'open', ({ target }) => fs.unlinkSync(target)],
    ['its folder turned into a link to the same files before the open', 'open', ({ sub }) => {
      fs.renameSync(sub, `${sub}-real`);
      dirLink(`${sub}-real`, sub);
    }],
    ['its folder turned into a link to an outside folder before the open', 'open', ({ sub, canary }) => {
      fs.renameSync(sub, `${sub}-real`);
      dirLink(canary, sub);
    }],
  ];
  for (const [label, moment, change] of cases) {
    test(`does not accept a file after ${label}`, () => {
      const canary = makeTree({ 'target.txt': 'outside-canary' }, 'canary');
      const dir = makeTree({ 'sub/target.txt': '12345678', 'ok.txt': 'ok' });
      const sub = path.join(dir, 'sub');
      const target = path.join(sub, 'target.txt');
      fs.utimesSync(target, EPOCH, EPOCH);
      pause(50);
      const { result, done, reads } = during(target, moment, () => change({ target, sub, canary }), () => collectLocal(dir));
      assert.equal(done, true);
      assert.deepEqual(paths(result), ['ok.txt']);
      assert(result.gaps.some((row) => row.path === 'sub/target.txt' && row.code === 'changed'), JSON.stringify(result.gaps));
      assert.equal(result.digest, null);
      if (moment === 'open') assert.equal(reads, 0);
    });
  }

  test('charges every byte of a rejected read against the request budget', () => {
    const dir = makeTree({ 'target.txt': '12345678', 'z.txt': 'ok' });
    const target = path.join(dir, 'target.txt');
    const budget = createBudget();
    const { result, total } = bytesRead(() => during(target, 'read', () => fs.appendFileSync(target, 'more'), () => collectLocal(dir, budget)));
    assert.equal(result.done, true);
    assert.deepEqual(paths(result.result), ['z.txt']);
    assert.deepEqual(result.result.gaps, [gap('target.txt', 'changed', 1)]);
    assert.equal(total, 11); // 8 bytes, 1 to see the growth and 2 of the sibling
    assert.equal(budget.bytes, LIMITS.totalBytes - 11);
    assert.equal(budget.files, LIMITS.files - 1);
  });

  test('never reads past the remaining byte budget, not even to see growth', () => {
    const dir = makeTree({ 'a.txt': '12345678' });
    const target = path.join(dir, 'a.txt');
    const exact = { ...createBudget(), bytes: 8 };
    const first = bytesRead(() => collectLocal(dir, exact));
    assert.deepEqual([paths(first.result), first.total, exact.bytes], [['a.txt'], 8, 0]);
    const grown = { ...createBudget(), bytes: 8 };
    const second = bytesRead(() => during(target, 'read', () => fs.appendFileSync(target, 'more'), () => collectLocal(dir, grown)));
    assert.equal(second.result.done, true);
    assert.deepEqual(second.result.result.gaps, [gap('a.txt', 'changed', 1)]);
    assert.deepEqual([second.total, grown.bytes], [8, 0]);
    const empty = bytesRead(() => collectLocal(makeTree({ 'empty.txt': '' }), { ...createBudget(), bytes: 0 }));
    assert.deepEqual([paths(empty.result), empty.total], [['empty.txt'], 0]);
  });

  test('reports a failed close like a failed read and goes on with the siblings', () => {
    const dir = makeTree({ 'a.txt': '12345678', 'b.txt': 'ok' });
    const target = path.join(dir, 'a.txt');
    const failing = (error, budget) => {
      let handle = null;
      return patched(fs, 'openSync', (open, file, ...rest) => {
        const fd = open(file, ...rest);
        if (String(file) === target) handle = fd;
        return fd;
      }, () => patched(fs, 'closeSync', (close, fd) => {
        close(fd);
        if (fd !== handle) return;
        handle = null;
        throw error;
      }, () => collectLocal(dir, budget)));
    };
    const budget = createBudget();
    const result = failing(Object.assign(new Error('close: C:\\private\\path'), { code: 'EIO', errno: -4070 }), budget);
    assert.deepEqual(paths(result), ['b.txt']);
    assert.deepEqual(result.gaps, [gap('a.txt', 'readError', 1)]);
    assert(!JSON.stringify(result.gaps).includes('private'));
    assert.deepEqual([budget.bytes, budget.files], [LIMITS.totalBytes - 10, LIMITS.files - 1]);
    assert.throws(() => failing(new RangeError('defect'), createBudget()), RangeError);
  });

  test('drops everything read under a folder that is replaced between two files', () => {
    const dir = makeTree({ 'sub/a.txt': 'original a', 'sub/b.txt': 'original b', 'z.txt': 'outside' });
    const sub = path.join(dir, 'sub');
    const replace = () => {
      fs.renameSync(sub, `${sub}-real`);
      fs.mkdirSync(sub);
      fs.writeFileSync(path.join(sub, 'a.txt'), 'swapped a');
      fs.writeFileSync(path.join(sub, 'b.txt'), 'swapped b');
    };
    const { result, opened } = observed(() => afterClose(path.join(sub, 'a.txt'), replace, () => collectLocal(dir)));
    assert.deepEqual(paths(result), ['z.txt']);
    assert(result.gaps.some((row) => row.path === 'sub' && row.code === 'changed'), JSON.stringify(result.gaps));
    assert.equal(result.digest, null);
    assert.deepEqual(opened.map(({ file }) => file), [path.join(sub, 'a.txt'), path.join(dir, 'z.txt')]);
  });

  // Moves a folder aside and puts a new, empty one in its place.
  const replaceFolder = (folder) => {
    fs.renameSync(folder, `${folder}-real`);
    fs.mkdirSync(folder);
  };

  test('gives back the file slots of a replaced folder but keeps its read bytes charged', () => {
    const dir = makeTree({ 'sub/a.txt': 'original a', 'z.txt': 'outside' });
    fs.utimesSync(dir, EPOCH, EPOCH);
    const sub = path.join(dir, 'sub');
    const budget = { ...createBudget(), files: 1 };
    const result = afterClose(path.join(sub, 'a.txt'), () => replaceFolder(sub), () => collectLocal(dir, budget));
    assert.deepEqual(paths(result), ['z.txt']);
    assert.deepEqual(result.gaps, [gap(null, 'changed', null), gap('sub', 'changed', null)]);
    assert.deepEqual([budget.files, budget.bytes, budget.entries], [0, LIMITS.totalBytes - 17, LIMITS.entries - 3]);
  });

  test('reads the siblings of a replaced folder that had used up the file budget', () => {
    const dir = makeTree({ 'sub/a.txt': 'original a', 'sub/b.txt': 'original b', 'z.txt': 'outside' });
    fs.utimesSync(dir, EPOCH, EPOCH);
    const sub = path.join(dir, 'sub');
    const budget = { ...createBudget(), files: 1 };
    let swapped = false;
    const result = patched(fs, 'lstatSync', (lstat, file, ...rest) => {
      const stat = lstat(file, ...rest);
      if (!swapped && String(file) === path.join(sub, 'b.txt')) {
        swapped = true;
        replaceFolder(sub);
      }
      return stat;
    }, () => collectLocal(dir, budget));
    assert.equal(swapped, true);
    assert.deepEqual(paths(result), ['z.txt']);
    assert.deepEqual(result.gaps, [gap(null, 'changed', null), gap('sub', 'changed', null), gap('sub/b.txt', 'limit', null)]);
    assert.equal(budget.files, 0);
  });

  // Runs `change` once `folder` has passed the check made after `file`, its last entry, so only
  // the last check of that folder can see it. Also works for a file that is never opened.
  function beforeLastCheck(folder, file, change, run) {
    let reached = false;
    let done = false;
    const result = patched(fs.realpathSync, 'native', (realpath, at, ...rest) => {
      const real = realpath(at, ...rest);
      if (reached && !done && String(at) === folder) {
        done = true;
        change();
      }
      return real;
    }, () => patched(fs, 'lstatSync', (lstat, at, ...rest) => {
      if (String(at) === file) reached = true;
      return lstat(at, ...rest);
    }, run));
    assert.equal(done, true);
    return result;
  }

  const lastChanges = [
    ['a new folder takes its path', ({ sub }) => replaceFolder(sub)],
    ['it is moved away', ({ sub }) => fs.renameSync(sub, `${sub}-real`)],
    ['a link to another folder takes its path', ({ sub, canary }) => {
      fs.renameSync(sub, `${sub}-real`);
      dirLink(canary, sub);
    }],
  ];
  for (const [label, change] of lastChanges) {
    test(`drops what was read under a folder when ${label} before its last check`, () => {
      const canary = makeTree({ 'a.txt': 'outside-canary' }, 'canary');
      const dir = makeTree({ 'sub/a.txt': 'original a', 'z.txt': 'outside' });
      fs.utimesSync(dir, EPOCH, EPOCH);
      const sub = path.join(dir, 'sub');
      const budget = { ...createBudget(), files: 1 };
      const result = beforeLastCheck(sub, path.join(sub, 'a.txt'), () => change({ sub, canary }), () => collectLocal(dir, budget));
      assert.deepEqual(paths(result), ['z.txt']);
      assert.deepEqual(result.gaps, [gap(null, 'changed', null), gap('sub', 'changed', null)]);
      assert.equal(result.digest, null);
      assert.deepEqual([budget.files, budget.bytes, budget.entries], [0, LIMITS.totalBytes - 17, LIMITS.entries - 3]);
    });
  }

  test('drops what was read under a replaced ancestor or root, and keeps what is outside it', () => {
    const dir = makeTree({ 'p/b.txt': 'original b', 'p/sub/a.txt': 'original a', 'z.txt': 'outside' });
    fs.utimesSync(dir, EPOCH, EPOCH);
    const p = path.join(dir, 'p');
    const sub = path.join(p, 'sub');
    const budget = { ...createBudget(), files: 2 };
    const result = beforeLastCheck(sub, path.join(sub, 'a.txt'), () => replaceFolder(p), () => collectLocal(dir, budget));
    assert.deepEqual(paths(result), ['z.txt']);
    assert.deepEqual(result.gaps, [gap(null, 'changed', null), gap('p', 'changed', null), gap('p/sub', 'changed', null)]);
    assert.deepEqual([budget.files, budget.bytes], [1, LIMITS.totalBytes - 27]);
    const root = makeTree({ 'a.txt': 'original a' });
    const replaced = beforeLastCheck(root, path.join(root, 'a.txt'), () => replaceFolder(root), () => collectLocal(root));
    assert.deepEqual(replaced, { files: [], gaps: [gap(null, 'changed', null)], digest: null });
  });

  test('lifts the file stop raised under a folder replaced before its last check', () => {
    const dir = makeTree({ 'sub/a.txt': 'original a', 'sub/b.txt': 'original b', 'z.txt': 'outside' });
    fs.utimesSync(dir, EPOCH, EPOCH);
    const sub = path.join(dir, 'sub');
    const budget = { ...createBudget(), files: 1 };
    const result = beforeLastCheck(sub, path.join(sub, 'b.txt'), () => replaceFolder(sub), () => collectLocal(dir, budget));
    assert.deepEqual(paths(result), ['z.txt']);
    assert.deepEqual(result.gaps, [gap(null, 'changed', null), gap('sub', 'changed', null), gap('sub/b.txt', 'limit', null)]);
    assert.deepEqual([budget.files, budget.bytes], [0, LIMITS.totalBytes - 17]);
  });

  test('drops what was read under a folder when its last check is refused', () => {
    const dir = makeTree({ 'sub/a.txt': 'original a', 'z.txt': 'outside' });
    const sub = path.join(dir, 'sub');
    const refused = Object.assign(new Error('refused: C:\\private\\path'), { code: 'EPERM', errno: -4048 });
    let refuse = false;
    const result = patched(fs, 'lstatSync', (lstat, at, ...rest) => {
      if (refuse && String(at) === sub) {
        refuse = false;
        throw refused;
      }
      return lstat(at, ...rest);
    }, () => beforeLastCheck(sub, path.join(sub, 'a.txt'), () => { refuse = true; }, () => collectLocal(dir)));
    assert.deepEqual(paths(result), ['z.txt']);
    assert.deepEqual(result.gaps, [gap('sub', 'denied', null)]);
    assert.equal(result.digest, null);
  });

  test('keeps what was read when only the entries of that folder change before its last check', () => {
    const dir = makeTree({ 'sub/a.txt': 'original a', 'z.txt': 'outside' });
    const sub = path.join(dir, 'sub');
    fs.utimesSync(sub, EPOCH, EPOCH);
    const add = () => fs.writeFileSync(path.join(sub, 'late.txt'), 'late');
    const result = beforeLastCheck(sub, path.join(sub, 'a.txt'), add, () => collectLocal(dir));
    assert.deepEqual(paths(result), ['sub/a.txt', 'z.txt']);
    assert.deepEqual(result.gaps, [gap('sub', 'changed', null)]);
    assert.equal(result.digest, null);
  });

  test('keeps the entries of a folder that changed while it was listed, and marks it', () => {
    const dir = makeTree({ 'a.txt': 'a' });
    fs.utimesSync(dir, EPOCH, EPOCH);
    const result = afterListing(dir, () => fs.writeFileSync(path.join(dir, 'late.txt'), 'late'), () => collectLocal(dir));
    assert.deepEqual(paths(result), ['a.txt']);
    assert.deepEqual(result.gaps, [gap(null, 'changed', null)]);
    assert.equal(result.digest, null);
  });

  test('drops the listing of a folder replaced by an outside link while it was listed', () => {
    const canary = makeTree({ 'target.txt': 'outside-canary' }, 'canary');
    const dir = makeTree({ 'ok.txt': 'ok', 'sub/target.txt': 'inside' });
    const sub = path.join(dir, 'sub');
    const replace = () => {
      fs.renameSync(sub, `${sub}-real`);
      dirLink(canary, sub);
    };
    const { result, opened } = observed(() => afterListing(sub, replace, () => collectLocal(dir)));
    assert.deepEqual(paths(result), ['ok.txt']);
    assert.deepEqual(result.gaps.filter((row) => row.path === 'sub'), [gap('sub', 'changed', null)]);
    assert.deepEqual(opened.map(({ file }) => file), [path.join(dir, 'ok.txt')]);
  });

  test('marks a folder that gains an entry while it is scanned', () => {
    const dir = makeTree({ 'a.txt': 'a' });
    fs.utimesSync(dir, EPOCH, EPOCH);
    const { result, done } = during(path.join(dir, 'a.txt'), 'read',
      () => fs.writeFileSync(path.join(dir, 'late.txt'), 'late'), () => collectLocal(dir));
    assert.equal(done, true);
    assert(result.gaps.some((row) => row.path === null && row.code === 'changed'), JSON.stringify(result.gaps));
    assert.equal(result.digest, null);
    assert.equal(summarize(result, [], 'test').coverage, 'partial');
  });
});

describe('AC2: limits stop reading at the boundary', () => {
  test('keeps the planned defaults', () => {
    assert(Object.isFrozen(LIMITS));
    assert.deepEqual({ ...LIMITS }, {
      fileBytes: 8 * 1024 * 1024, totalBytes: 128 * 1024 * 1024, files: 10_000, depth: 64, entries: 25_000, pathLength: 4096,
    });
    assert.deepEqual(createBudget(), { entries: 25_000, files: 10_000, bytes: 128 * 1024 * 1024 });
  });

  test('accepts a file of the largest size and never opens a larger one', () => {
    const dir = makeTree({ 'max.bin': Buffer.alloc(LIMITS.fileBytes), 'over.bin': Buffer.alloc(LIMITS.fileBytes + 1), 'ok.txt': 'ok' });
    const { result, opened } = observed(() => collectLocal(dir));
    assert.deepEqual(paths(result), ['max.bin', 'ok.txt']);
    assert.deepEqual(result.gaps, [gap('over.bin', 'limit', 1)]);
    assert(!opened.some(({ file }) => file.endsWith('over.bin')));
    assert.equal(result.digest, null);
  });

  test('accepts 128 MiB in total and stops before reading the next byte', () => {
    const dir = makeTree({});
    const block = Buffer.alloc(LIMITS.fileBytes);
    const count = LIMITS.totalBytes / LIMITS.fileBytes;
    for (let i = 0; i < count; i += 1) fs.writeFileSync(path.join(dir, `f${String(i).padStart(2, '0')}.bin`), block);
    const full = collectLocal(dir);
    assert.equal(full.files.length, count);
    assert.equal(full.files.reduce((total, file) => total + file.size, 0), LIMITS.totalBytes);
    assert.notEqual(full.digest, null);
    fs.writeFileSync(path.join(dir, 'z.bin'), 'z');
    const { result, opened } = observed(() => collectLocal(dir));
    assert.equal(result.files.length, count);
    assert.deepEqual(result.gaps, [gap('z.bin', 'limit', null)]);
    assert(!opened.some(({ file }) => file.endsWith('z.bin')));
  });

  test('counts files against the inventory limit', () => {
    const entries = Array.from({ length: LIMITS.files + 1 }, (_, i) => ({ path: `f${i}`, bytes: new Uint8Array(0) }));
    const full = inventoryFromEntries(entries.slice(0, LIMITS.files), []);
    assert.equal(full.files.length, LIMITS.files);
    assert.deepEqual(full.gaps, []);
    const over = inventoryFromEntries(entries, []);
    assert.equal(over.files.length, LIMITS.files);
    assert.deepEqual(over.gaps.map((row) => [row.code, row.count]), [['limit', 1]]);
    assert.equal(over.digest, null);
  });

  test('stops reading when the remaining file or entry budget is used up', () => {
    const dir = makeTree({ 'a.txt': '1', 'b.txt': '2', 'c.txt': '3' });
    const budget = { ...createBudget(), files: 2 };
    const { result, opened } = observed(() => collectLocal(dir, budget));
    assert.deepEqual(paths(result), ['a.txt', 'b.txt']);
    assert.deepEqual(result.gaps, [gap('c.txt', 'limit', null)]);
    assert.equal(opened.length, 2);
    assert.equal(budget.files, 0);
    assert.deepEqual(collectLocal(dir, { ...createBudget(), entries: 3 }).gaps, []);
    const few = collectLocal(dir, { ...createBudget(), entries: 2 });
    assert.deepEqual(few.gaps, [gap(null, 'limit', null)]);
    assert.equal(few.files.length, 0); // which two were listed first is up to the file system
  });

  test('leaves out a listing cut by the entry budget, in either enumeration order', () => {
    const dir = makeTree({ 'a.txt': '1', 'sub/b.txt': '2', 'sub/c.txt': '3', 'sub/d.txt': '4' });
    const run = () => collectLocal(dir, { ...createBudget(), entries: 4 });
    const forward = run();
    assert.deepEqual(listedReversed(path.join(dir, 'sub'), run), forward);
    assert.deepEqual(paths(forward), ['a.txt']);
    assert.deepEqual(forward.gaps, [gap('sub', 'limit', null)]);
  });

  test('cuts at 128 MiB in path order, whatever order the entries arrive in', () => {
    const block = new Uint8Array(LIMITS.fileBytes);
    const names = Array.from({ length: 17 }, (_, i) => `f${String(i).padStart(2, '0')}`);
    const entries = [...names.map((name) => ({ path: name, bytes: block })), { path: 'f17', bytes: new Uint8Array(1) }];
    for (const order of [entries, [...entries].reverse()]) {
      const result = inventoryFromEntries(order, []);
      assert.deepEqual(paths(result), names.slice(0, 16));
      assert.deepEqual(result.gaps, [gap('f16', 'limit', 2)]);
      assert.equal(result.digest, null);
    }
  });

  test('marks a listed path longer than the limit without repeating it', () => {
    const dir = makeTree({ 'ok.txt': 'ok' });
    let extra = true;
    const longName = { name: Buffer.from('n'.repeat(LIMITS.pathLength + 1)), isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
    const result = patched(fs, 'opendirSync', (list, at, ...rest) => {
      const handle = list(at, ...rest);
      if (String(at) !== dir) return handle;
      return {
        readSync() {
          if (!extra) return handle.readSync();
          extra = false;
          return longName;
        },
        closeSync: () => handle.closeSync(),
      };
    }, () => collectLocal(dir));
    assert.deepEqual(paths(result), ['ok.txt']);
    assert.deepEqual(result.gaps, [gap(null, 'limit', 1)]);
  });

  test('limits trees made only of folders', () => {
    const dir = makeTree({});
    for (let i = 0; i < 4; i += 1) fs.mkdirSync(path.join(dir, `d${i}`, 'e'), { recursive: true });
    assert.deepEqual(collectLocal(dir, { ...createBudget(), entries: 8 }).gaps, [gap(null, 'noFiles', 0)]);
    assert.deepEqual(collectLocal(dir, { ...createBudget(), entries: 5 }).gaps.map((row) => row.code), ['limit']);
  });

  test('accepts 64 levels and marks anything deeper', () => {
    const dir = makeTree({});
    const levels = Array(LIMITS.depth - 1).fill('d');
    fs.mkdirSync(path.join(dir, ...levels), { recursive: true });
    fs.writeFileSync(path.join(dir, ...levels, 'f'), 'deep');
    const allowed = collectLocal(dir);
    assert.deepEqual(paths(allowed), [[...levels, 'f'].join('/')]);
    assert.notEqual(allowed.digest, null);
    fs.mkdirSync(path.join(dir, ...levels, 'd'));
    fs.writeFileSync(path.join(dir, ...levels, 'd', 'f'), 'deeper');
    const result = collectLocal(dir);
    assert.deepEqual(paths(result), [[...levels, 'f'].join('/')]);
    assert.deepEqual(result.gaps, [gap([...levels, 'd'].join('/'), 'limit', null)]);
  });

  test('gives no content for an input over its copy limit and stops taking entries there', () => {
    const block = new Uint8Array(LIMITS.fileBytes);
    const count = (2 * LIMITS.totalBytes) / LIMITS.fileBytes;
    const at = (i) => `f${String(i).padStart(2, '0')}`;
    const atLimit = Array.from({ length: count }, (_, i) => ({ path: at(i), bytes: block }));
    const edge = inventoryFromEntries(atLimit, []);
    assert.deepEqual(paths(edge), atLimit.slice(0, count / 2).map((item) => item.path));
    assert.deepEqual(edge.gaps, [gap(at(count / 2), 'limit', count / 2)]);
    const over = [...atLimit, { path: 'z', bytes: new Uint8Array(1) }];
    const refused = outline({ files: [], gaps: [gap(null, 'limit', null), gap('x', 'denied', 1)], digest: null });
    for (const order of [over, [...over].reverse()]) {
      assert.deepEqual(outline(inventoryFromEntries(order, [gap('x', 'denied', 1)])), refused);
    }
    // One reused buffer under ever earlier names cannot make it copy without end.
    let taken = 0;
    function* descending() {
      for (let i = 100; i > 0; i -= 1) {
        taken += 1;
        yield { path: `g${String(i).padStart(3, '0')}`, bytes: block };
      }
    }
    const { result, total } = bytesCopied(() => inventoryFromEntries(descending(), []));
    assert.deepEqual(outline(result), outline({ files: [], gaps: [gap(null, 'limit', null)], digest: null }));
    assert.deepEqual([taken, total], [count + 1, 2 * LIMITS.totalBytes]);
  });

  test('gives the same empty result for more entries or gaps than it compares, in any order', () => {
    const entries = [{ path: 'tool/run', bytes: Buffer.from('1') }];
    const rows = Array.from({ length: LIMITS.entries }, (_, i) => gap(`g${i}`, 'remoteError', 1));
    const link = gap('Tool', 'link', null);
    const refused = outline({ files: [], gaps: [gap(null, 'limit', null)], digest: null });
    assert.deepEqual(outline(inventoryFromEntries(entries, [link, ...rows])), refused);
    assert.deepEqual(outline(inventoryFromEntries(entries, [...rows, link])), refused);
    const full = inventoryFromEntries(entries, [...rows.slice(1), link]);
    assert.equal(full.files.length, 0);
    assert(full.gaps.some((row) => row.path === 'tool' && row.code === 'collision'));
    const bytes = new Uint8Array(0);
    const many = Array.from({ length: LIMITS.entries + 1 }, (_, i) => ({ path: `e${i}`, bytes }));
    for (const order of [many, [...many].reverse()]) {
      assert.deepEqual(outline(inventoryFromEntries(order, [gap('x', 'denied', 1)])),
        outline({ files: [], gaps: [gap(null, 'limit', null), gap('x', 'denied', 1)], digest: null }));
    }
    assert.equal(inventoryFromEntries(many.slice(1), []).files.length, LIMITS.files);
  });

  test('shares one remaining budget across several scans and refuses an invalid one', () => {
    const first = makeTree({ 'a.txt': '123456' });
    const second = makeTree({ 'b.txt': '123456' });
    const budget = { ...createBudget(), bytes: 10 };
    assert.deepEqual(paths(collectLocal(first, budget)), ['a.txt']);
    const { result, opened } = observed(() => collectLocal(second, budget));
    assert.deepEqual(result, { files: [], gaps: [gap('b.txt', 'limit', null)], digest: null });
    assert.equal(opened.length, 0);
    assert.equal(budget.bytes, 4);
    for (const bad of [{ bytes: -1 }, { files: LIMITS.files + 1 }, { entries: 1.5 }]) {
      assert.throws(() => collectLocal(first, { ...createBudget(), ...bad }), TypeError);
    }
  });
});

describe('in-memory input', () => {
  test('refuses unsafe names and values without repeating them', () => {
    const c = String.fromCharCode;
    const names = ['', '/abs', 'C:/x', 'c:x', 'a\\b', 'a//b', './a', 'a/.', '../a', 'a/..', `a${c(0)}b`, 'a\nb',
      `a${c(0x7f)}`, `a${c(0x85)}`, `a${c(0xd800)}`, 'nul', 'NUL.txt', 'con', 'COM1', `LPT${c(0xb9)}`,
      'file.txt:stream', 'trail.', 'trail ', 'dir./x'];
    const entries = [
      ...names.map((name) => ({ path: name, bytes: new Uint8Array(1) })),
      { path: 42, bytes: new Uint8Array(1) }, { path: 'name', bytes: 'text' }, null,
    ];
    const result = inventoryFromEntries(entries, []);
    assert.deepEqual(result, { files: [], gaps: [gap(null, 'invalidInput', entries.length)], digest: null });
  });

  test('leaves duplicates and case or normalization collisions unverified on every side', () => {
    const c = String.fromCharCode;
    const pairs = [['a.txt', 'a.txt'], ['A.md', 'a.md'], ['Dir/x', 'dir/y'], ['file', 'file/y'],
      [`caf${c(0xe9)}`, `cafe${c(0x301)}`], [`${c(0x17f)}.txt`, 's.txt'], [c(0x212a), 'k'],
      ['p/Q/x', 'p/q/y'], ['p/r', 'p/r'], ['p/s', 'p/s/t/u']];
    for (const pair of pairs) {
      const entries = [...pair, 'keep.txt', 'p/keep.txt'].map((name) => ({ path: name, bytes: Buffer.from(name) }));
      const result = inventoryFromEntries(entries, []);
      assert.deepEqual(paths(result), ['keep.txt', 'p/keep.txt'], pair.join(' '));
      assert(result.gaps.every((row) => row.code === 'collision'));
      assert.equal(result.gaps.reduce((total, row) => total + row.count, 0), 2);
      assert.equal(result.digest, null);
    }
  });

  test('keeps caller gaps and replaces unsafe fields', () => {
    const result = inventoryFromEntries([], [
      gap('src', 'rateLimited', null), gap('src', 'rateLimited', null), gap('src/a', 'remoteError', 1),
      gap('src/a', 'remoteError', 2), gap('C:\\Users\\someone', 'bad code', -1), null,
    ]);
    assert.deepEqual(result.gaps, [gap(null, 'invalidInput', null), gap('src', 'rateLimited', null), gap('src/a', 'remoteError', 3)]);
    assert.equal(result.digest, null);
    assert.throws(() => inventoryFromEntries([], undefined), TypeError);
  });

  test('excludes a collision with an oversized or only reported item, and keeps the rest', () => {
    const big = new Uint8Array(LIMITS.fileBytes + 1);
    const small = Buffer.from('s');
    const result = inventoryFromEntries([
      { path: 'x', bytes: small }, { path: 'x', bytes: big }, { path: 'A', bytes: small }, { path: 'a', bytes: big },
      { path: 'tool/run.sh', bytes: small }, { path: 'keep', bytes: small }, { path: 'src/a', bytes: small },
    ], [gap('Tool', 'link', null), gap('src', 'rateLimited', null)]);
    assert.deepEqual(paths(result), ['keep', 'src/a']);
    assert.deepEqual(result.gaps, [
      gap('A', 'collision', 1), gap('Tool', 'collision', null), gap('Tool', 'link', null), gap('a', 'collision', 1),
      gap('a', 'limit', 1), gap('src', 'rateLimited', null), gap('tool', 'collision', 1), gap('x', 'collision', 2), gap('x', 'limit', 1),
    ]);
    assert.equal(result.digest, null);
  });

  test('leaves out what sits at or below a reported link, special file, exclusion or collision', () => {
    const body = Buffer.from('x');
    const entry = (name) => ({ path: name, bytes: body });
    for (const code of ['link', 'special', 'excluded', 'collision']) {
      for (const inner of [['tool/run.sh'], ['tool'], ['tool/a/b', 'tool/c']]) {
        const result = inventoryFromEntries([...inner, 'keep', 'p/tool.txt'].map(entry), [gap('tool', code, null)]);
        const label = `${code} ${inner.join(' ')}`;
        assert.deepEqual(paths(result), ['keep', 'p/tool.txt'], label);
        assert.equal(result.gaps.filter((row) => row.path === 'tool' && row.code === 'collision').length, 1, label);
        assert.equal(result.digest, null, label);
      }
    }
    assert.deepEqual(paths(inventoryFromEntries(['p/tool/x', 'p/keep'].map(entry), [gap('p/tool', 'link', null)])), ['p/keep']);
    // A folder that was only partly read keeps what it did deliver.
    const partly = inventoryFromEntries(['tool/run.sh', 'keep'].map(entry), [gap('tool', 'rateLimited', null)]);
    assert.deepEqual(paths(partly), ['keep', 'tool/run.sh']);
    assert.equal(partly.digest, null);
    // Reports with no content at or below a link do not collide with it.
    const alone = inventoryFromEntries(['keep'].map(entry), [gap('tool', 'link', null), gap('tool/x', 'denied', null)]);
    assert.deepEqual([paths(alone), alone.gaps], [['keep'], [gap('tool', 'link', null), gap('tool/x', 'denied', null)]]);
  });

  test('resolves collisions before the limits, so left-out items take no room from other files', () => {
    const empty = new Uint8Array(0);
    const entry = (name, bytes = empty) => ({ path: name, bytes });
    // As many copies of one name as the file limit holds: only the other file is left, in either order.
    const repeats = [...Array.from({ length: LIMITS.files }, () => entry('a')), entry('z')];
    for (const order of [repeats, [...repeats].reverse()]) {
      const result = inventoryFromEntries(order, []);
      assert.deepEqual([result.files.length, paths(result).slice(0, 4)], [1, ['z']]);
      assert.deepEqual(result.gaps.slice(0, 4), [gap('a', 'collision', LIMITS.files)]);
      assert.equal(summarize(result, [], 'test').coverage, 'partial');
    }
    // Colliding content takes no room from the byte limit, and repeats of one path are copied once.
    const block = new Uint8Array(LIMITS.fileBytes);
    const pairs = Array.from({ length: 16 }, (_, i) => [entry(`A${i}`, block), entry(`a${i}`, block)]).flat();
    const last = entry('z', new Uint8Array(1));
    for (const input of [[...pairs, last], [...Array.from({ length: 40 }, () => entry('a', block)), last]]) {
      assert.deepEqual(paths(inventoryFromEntries(input, [])), ['z']);
    }
  });

  test('gives one result for a mixed input in any order and keeps the other files up to the limit', () => {
    const empty = new Uint8Array(0);
    const entry = (name, bytes = empty) => ({ path: name, bytes });
    const kept = [...Array.from({ length: LIMITS.files - 2 }, (_, i) => `n${String(i).padStart(4, '0')}`), 'src/x', 'zz'];
    const entries = [
      ...kept.map((name) => entry(name)), entry('zzz'), entry('a'), entry('a'), entry('a'), entry('B'), entry('b'),
      entry('file'), entry('file/under'), entry('tool/run.sh'), entry('tool'),
      entry('over', new Uint8Array(LIMITS.fileBytes + 1)), entry('a\\b'),
    ];
    const gaps = [gap('tool', 'link', null), gap('src', 'rateLimited', null)];
    const shuffled = entries.map((item, i) => [sha(String(i)), item]).sort(([a], [b]) => (a < b ? -1 : 1)).map(([, item]) => item);
    const first = inventoryFromEntries(entries, gaps);
    assert.deepEqual([first.files.length, sha(paths(first).join('\n'))], [kept.length, sha(kept.join('\n'))]);
    assert.deepEqual(first.gaps.slice(0, 16), [
      gap(null, 'invalidInput', 1), gap('B', 'collision', 1), gap('a', 'collision', 3), gap('b', 'collision', 1),
      gap('file', 'collision', 2), gap('over', 'limit', 1), gap('src', 'rateLimited', null), gap('tool', 'collision', null),
      gap('tool', 'link', null), gap('zzz', 'limit', 1),
    ]);
    for (const order of [[...entries].reverse(), shuffled]) {
      assert.deepEqual(outline(inventoryFromEntries(order, [...gaps].reverse())), outline(first));
    }
  });

  test('compares a path that is left out for its depth with the folders above it', () => {
    const deep = ['a', ...Array(LIMITS.depth).fill('d')].join('/');
    const result = inventoryFromEntries(
      [{ path: deep, bytes: Buffer.from('1') }, { path: 'a', bytes: Buffer.from('2') }, { path: 'b', bytes: Buffer.from('3') }], [],
    );
    assert.deepEqual(paths(result), ['b']);
    assert.deepEqual(result.gaps, [gap('a', 'collision', 2), gap(deep, 'limit', 1)]);
  });

  test('copies each entry as it arrives, so a reused buffer cannot rewrite earlier entries', () => {
    const contents = { 'a.txt': 'aaaa', 'b.txt': 'bbbb' };
    function* reusing(names) {
      const buffer = Buffer.alloc(4);
      for (const name of names) {
        buffer.write(contents[name]);
        yield { path: name, bytes: buffer };
      }
    }
    for (const order of [['a.txt', 'b.txt'], ['b.txt', 'a.txt']]) {
      const result = inventoryFromEntries(reusing(order), []);
      assert.deepEqual(result.files.map((file) => sha(file.bytes)), [sha('aaaa'), sha('bbbb')], order.join(' '));
      assert.equal(result.digest, digestOf(contents), order.join(' '));
    }
  });

  test('bounds the number of caller gaps and the length of every path', () => {
    const many = Array.from({ length: LIMITS.entries + 5 }, (_, i) => gap(`g${i}`, 'remoteError', 1));
    const flooded = inventoryFromEntries([{ path: 'ok', bytes: Buffer.from('ok') }], many);
    assert.deepEqual(outline(flooded), outline({ files: [], gaps: [gap(null, 'limit', null)], digest: null }));
    const long = 'x'.repeat(LIMITS.pathLength + 1);
    const edge = 'y'.repeat(LIMITS.pathLength);
    const result = inventoryFromEntries(
      [{ path: long, bytes: Buffer.from('1') }, { path: edge, bytes: Buffer.from('2') }], [gap(long, 'remoteError', 1)],
    );
    assert.deepEqual(paths(result), [edge]);
    assert.deepEqual(result.gaps, [gap(null, 'limit', 1), gap(null, 'remoteError', 1)]);
    assert(!JSON.stringify(result.gaps).includes('xxxx'));
  });

  test('copies entry bytes so later changes by the caller do not alter the inventory', () => {
    const bytes = Buffer.from('abc');
    const result = inventoryFromEntries([{ path: 'a', bytes }], []);
    bytes.fill(0);
    assert.equal(sha(result.files[0].bytes), sha('abc'));
    assert.equal(result.files[0].sha256, sha('abc'));
  });

  test('hashes compressed bundles but says their contents were not inspected', () => {
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]);
    const tar = Buffer.alloc(512);
    tar.write('ustar', 257);
    const bzip2 = Buffer.from([0x42, 0x5a, 0x68, 0x39, 0x31, 0x41, 0x59, 0x26, 0x53, 0x59]);
    const entries = [
      { path: 'a.zip', bytes: zip }, { path: 'b.dat', bytes: Buffer.from([0x1f, 0x8b, 0x08, 0, 0, 0]) },
      { path: 'c.tar', bytes: tar }, { path: 'd.bz2', bytes: bzip2 },
      { path: 'e.png', bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
      { path: 'f.md', bytes: Buffer.from('BZh9 is only text here') },
    ];
    const result = inventoryFromEntries(entries, []);
    assert.deepEqual(paths(result), ['a.zip', 'b.dat', 'c.tar', 'd.bz2', 'e.png', 'f.md']);
    assert.deepEqual(result.gaps, ['a.zip', 'b.dat', 'c.tar', 'd.bz2'].map((name) => gap(name, 'opaque', 1)));
    assert.equal(result.digest, null);
    assert.deepEqual(collectLocal(makeTree({ 'pack.zip': zip })).gaps, [gap('pack.zip', 'opaque', 1)]);
  });
});

describe('AC3: risk and coverage are reported separately', () => {
  const clean = () => inventoryFromEntries([{ path: 'SKILL.md', bytes: Buffer.from('ok') }], []);
  const finding = (over = {}) => ({ ruleId: 'TEST-RULE', level: 'review', path: 'SKILL.md', sha256: sha('ok'), line: 1, reason: 'fixed rule text', ...over });

  test('reports complete and unremarkable input as none, with the digest', () => {
    const inventory = clean();
    assert.deepEqual(summarize(inventory, [], '2026-01-01.1'), {
      schemaVersion: 1, rulesVersion: '2026-01-01.1', digest: inventory.digest, checkedFiles: 1, checkedBytes: 2,
      risk: 'none', coverage: 'complete', findings: [], gaps: [],
    });
  });

  test('keeps none with partial coverage when a sibling could not be read', () => {
    const inventory = inventoryFromEntries([{ path: 'SKILL.md', bytes: Buffer.from('ok') }], [gap('sealed.txt', 'denied', 1)]);
    const scan = summarize(inventory, [], 'v1');
    assert.deepEqual([scan.risk, scan.coverage, scan.digest, scan.gaps], ['none', 'partial', null, [gap('sealed.txt', 'denied', 1)]]);
  });

  test('keeps danger together with omissions and every finding', () => {
    const inventory = inventoryFromEntries([{ path: 'SKILL.md', bytes: Buffer.from('ok') }], [gap('broken', 'link', null)]);
    const scan = summarize(inventory, [finding(), finding({ ruleId: 'IOC-FILE', level: 'danger', line: null })], 'v1');
    assert.deepEqual([scan.risk, scan.coverage, scan.digest], ['danger', 'partial', null]);
    assert.deepEqual(scan.findings.map((row) => row.ruleId), ['IOC-FILE', 'TEST-RULE']);
    assert.deepEqual(scan.gaps, [gap('broken', 'link', null)]);
  });

  test('does not let an input with nothing readable look like a success', () => {
    const inventory = inventoryFromEntries([], [gap(null, 'notFound', null)]);
    const nothing = summarize(inventory, [], 'v1');
    assert.deepEqual([nothing.risk, nothing.coverage, nothing.checkedFiles], ['none', 'unavailable', 0]);
    const source = summarize(inventory, [finding({ ruleId: 'IOC-SOURCE', level: 'danger', path: null, sha256: null, line: null })], 'v1');
    assert.deepEqual([source.risk, source.coverage], ['danger', 'unavailable']);
    const bare = summarize({ files: [], gaps: [], digest: null }, [], 'v1');
    assert.deepEqual([bare.coverage, bare.gaps], ['unavailable', [gap(null, 'noFiles', 0)]]);
  });

  test('drops repeats, keeps the stronger level and orders by path, rule and line', () => {
    const scan = summarize(clean(), [
      finding({ path: 'z.md' }), finding({ line: 2 }), finding(), finding(), finding({ level: 'danger' }), finding(),
      finding({ path: null, sha256: null, line: null, ruleId: 'IOC-SOURCE' }), finding({ ruleId: 'A-RULE', line: 9 }),
    ], 'v1');
    assert.deepEqual(scan.findings.map((row) => [row.path, row.ruleId, row.line, row.level]), [
      [null, 'IOC-SOURCE', null, 'review'], ['SKILL.md', 'A-RULE', 9, 'review'], ['SKILL.md', 'TEST-RULE', 1, 'danger'],
      ['SKILL.md', 'TEST-RULE', 2, 'review'], ['z.md', 'TEST-RULE', 1, 'review'],
    ]);
  });

  test('fails instead of reporting when rules are missing or a finding is malformed', () => {
    const inventory = clean();
    for (const rules of ['', '  ', undefined, null]) assert.throws(() => summarize(inventory, [], rules), TypeError);
    assert.throws(() => summarize(inventory, undefined, 'v1'), TypeError);
    const marker = 'UNSAFE-VALUE';
    const bad = [{ level: 'info' }, { ruleId: '' }, { ruleId: `x ${marker}` }, { path: `/abs/${marker}` }, { sha256: 'A'.repeat(64) },
      { line: 0 }, { line: 1.5 }, { reason: `${marker}\n# heading` }, { reason: 7 }, { path: undefined }];
    for (const over of bad) {
      assert.throws(() => summarize(inventory, [finding(over)], 'v1'),
        (error) => error instanceof TypeError && !error.message.includes(marker), JSON.stringify(over));
    }
  });

  test('never puts file bytes, contents or absolute paths into the report', () => {
    const marker = 'SENSITIVE-BODY-4f1c';
    const dir = makeTree({ 'SKILL.md': `body=${marker}\n` });
    const inventory = collectLocal(dir);
    const scan = summarize(inventory, [finding({ sha256: inventory.files[0].sha256, snippet: marker, bytes: inventory.files[0].bytes })], 'v1');
    const text = JSON.stringify(scan);
    assert(!text.includes(marker));
    assert(!text.includes('"bytes"'));
    assert(!text.includes(JSON.stringify(dir).slice(1, -1)));
    assert.deepEqual(Object.keys(scan.findings[0]), ['ruleId', 'level', 'path', 'sha256', 'line', 'reason']);
  });
});
