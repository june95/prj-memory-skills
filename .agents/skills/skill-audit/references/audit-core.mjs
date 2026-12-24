// Skill file inventory and report aggregation shared by every input of the skill audit.
// It reads target files as plain bytes, runs nothing from them and writes nothing. Rule,
// host and build modules import this file; it imports Node built-ins only.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { types } from 'node:util';

export const LIMITS = Object.freeze({
  fileBytes: 8 * 1024 * 1024,
  totalBytes: 128 * 1024 * 1024,
  files: 10_000,
  depth: 64,
  entries: 25_000,
  pathLength: 4096, // UTF-16 code units of one root-relative path
});

/** Remaining budget that several collectLocal calls of one request can share. */
export function createBudget() {
  return { entries: LIMITS.entries, files: LIMITS.files, bytes: LIMITS.totalBytes };
}

// Most entries searched in one folder above the root; far more than such a folder holds.
const ANCESTOR_ENTRIES = 100_000;
// Most content copied from one in-memory input, counting the spellings of one path once.
const INPUT_BYTES = 2 * LIMITS.totalBytes;
// A report with one of these codes leaves no room for content at or below its path.
const CLOSED_CODES = new Set(['link', 'special', 'excluded', 'collision']);
const EXCLUDED_FOLDERS = new Set(['.git', '.memory']);
const WINDOWS_DEVICES = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i;
const UNSAFE_CHARACTERS = /[\p{Cc}\p{Cs}]/u;
const GAP_CODE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const LEVELS = new Set(['danger', 'review']);
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

// Leading signatures of compressed or archive containers whose members are not opened here.
const CONTAINERS = [
  [0, [0x50, 0x4b, 0x03, 0x04]], [0, [0x50, 0x4b, 0x05, 0x06]], [0, [0x50, 0x4b, 0x07, 0x08]], // zip
  [0, [0x1f, 0x8b, 0x08]], // gzip
  [0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]], // xz
  [0, [0x28, 0xb5, 0x2f, 0xfd]], // zstd
  [0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]], // 7z
  [0, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]], // rar
  [257, [0x75, 0x73, 0x74, 0x61, 0x72]], // tar (ustar)
];
// bzip2 also needs its block magic, so plain text starting with "BZh" is not mistaken for it.
const BZIP2_BLOCKS = [[0x31, 0x41, 0x59, 0x26, 0x53, 0x59], [0x17, 0x72, 0x45, 0x38, 0x50, 0x90]];

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const compareText = (a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
// A null path (unknown location) sorts before every known path.
const comparePath = (a, b) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : compareText(a, b));
const sameLocation = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
// Device, identity, size and both time stamps: a write that restores mtime still moves ctime.
const stamp = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.nlink}`;
const matches = (bytes, offset, signature) => signature.every((value, i) => bytes[offset + i] === value);

function isContainer(bytes) {
  return CONTAINERS.some(([offset, signature]) => matches(bytes, offset, signature))
    || (matches(bytes, 0, [0x42, 0x5a, 0x68]) && bytes[3] >= 0x31 && bytes[3] <= 0x39
      && BZIP2_BLOCKS.some((block) => matches(bytes, 4, block)));
}

function isValidName(name) {
  return name !== '' && name !== '.' && name !== '..'
    && !UNSAFE_CHARACTERS.test(name)
    && !/[\\/:]/.test(name) // separators, drive letters and alternate data streams
    && !/[. ]$/.test(name)
    && !WINDOWS_DEVICES.test(name.split('.')[0].trimEnd());
}

/** Root-relative, `/`-separated path that names the same file on every supported system. */
function isValidPath(value) {
  return typeof value === 'string' && value.length <= LIMITS.pathLength && value.split('/').every(isValidName);
}

// Spellings that a case-insensitive or normalizing file system treats as one name.
const fold = (name) => name.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');

// Repeated (path, code) rows merge; a count unknown in any of them stays unknown.
function createGaps() {
  const rows = new Map();
  return {
    add(at, code, count) {
      const key = JSON.stringify([at, code]);
      const row = rows.get(key);
      if (!row) rows.set(key, { path: at, code, count });
      else row.count = row.count === null || count === null ? null : row.count + count;
    },
    list: () => [...rows.values()]
      .map((row) => ({ ...row }))
      .sort((a, b) => comparePath(a.path, b.path) || compareText(a.code, b.code)),
    get size() {
      return rows.size;
    },
  };
}

// Gaps produced by callers: unsafe paths, codes or counts are never carried through.
// Returns the kept path and whether it closes what is below it, or null without a path.
function addForeignGap(gaps, gap) {
  const { path: at, code, count } = gap ?? {};
  const kept = isValidPath(at) ? at : null;
  const known = typeof code === 'string' && GAP_CODE.test(code) ? code : 'invalidInput';
  gaps.add(kept, known, Number.isSafeInteger(count) && count >= 0 ? count : null);
  return kept === null ? null : { path: kept, closed: CLOSED_CODES.has(known) };
}

// Each path that would merge with another, mapped to its part that collides. `files` hold
// content; `reported` paths are only known by name, which does not tell a file from a folder,
// except that a closed one collides with any content at or below it.
// Paths are cut one level at a time and only while two or more still share their prefix,
// so no tree is kept. Levels past the depth limit are never admitted and are not compared.
function findCollisions(files, reported) {
  const item = (value, content, closed) => ({ value, content, closed, start: 0, end: 0 });
  const ends = (member) => member.end === member.value.length;
  const all = [
    ...files.map((value) => item(value, true, false)),
    ...reported.map(({ path: value, closed }) => item(value, false, closed)),
  ];
  const pending = [{ members: all, depth: 0 }];
  const collided = new Map();
  while (pending.length > 0) {
    const { members, depth } = pending.pop();
    const groups = new Map();
    for (const member of members) {
      const slash = member.value.indexOf('/', member.start);
      member.end = slash < 0 ? member.value.length : slash;
      const name = member.value.slice(member.start, member.end);
      const key = fold(name);
      let group = groups.get(key);
      if (!group) groups.set(key, group = { name, mixed: false, members: [] });
      else if (group.name !== name) group.mixed = true;
      group.members.push(member);
    }
    for (const group of groups.values()) {
      const held = group.members.filter((member) => member.content && ends(member)).length;
      const deeper = group.members.filter((member) => !ends(member));
      const closedOver = group.members.some((member) => member.closed && ends(member))
        && group.members.some((member) => member.content);
      if (group.mixed || held > 1 || (held > 0 && deeper.length > 0) || closedOver) {
        for (const member of group.members) collided.set(member.value, member.value.slice(0, member.end));
      } else if (deeper.length > 1 && depth < LIMITS.depth) {
        for (const member of deeper) member.start = member.end + 1;
        pending.push({ members: deeper, depth: depth + 1 });
      }
    }
  }
  return collided;
}

// The last step for both inputs: order, hashes and digest.
function assemble(candidates, gaps) {
  const files = [...candidates].sort((a, b) => compareText(a.path, b.path)).map(({ path: at, bytes }) => {
    if (isContainer(bytes)) gaps.add(at, 'opaque', 1);
    return { path: at, bytes, size: bytes.byteLength, sha256: sha256(bytes) };
  });
  if (files.length === 0 && gaps.size === 0) gaps.add(null, 'noFiles', 0);
  const rows = gaps.list();
  const digest = rows.length === 0 ? sha256(JSON.stringify(files.map((file) => [file.path, file.size, file.sha256]))) : null;
  return { files, gaps: rows, digest };
}

/**
 * Inventory from entries already in memory (remote or build input). Collisions are resolved
 * before the file and byte limits, so what they leave out takes no room from other files. An
 * input too large to compare in full gives no content: which part would fit depends on order.
 */
export function inventoryFromEntries(entries, gaps) {
  if (!Array.isArray(gaps)) throw new TypeError('gaps must be an array');
  const found = createGaps();
  const overLimit = () => {
    found.add(null, 'limit', null);
    return assemble([], found);
  };
  if (gaps.length > LIMITS.entries) return overLimit();
  const reported = [];
  for (const gap of gaps) {
    const kept = addForeignGap(found, gap);
    if (kept) reported.push(kept);
  }
  const paths = [];
  const admitted = [];
  const omitted = []; // [path, code] rows, added once the whole input is taken
  const sizes = new Map(); // digest of the folded path to its largest size
  let total = 0;
  let seen = 0;
  for (const entry of entries) {
    seen += 1;
    if (seen > LIMITS.entries) return overLimit();
    const { path: at, bytes } = entry ?? {};
    if (typeof at === 'string' && at.length > LIMITS.pathLength) {
      omitted.push([null, 'limit']);
      continue;
    }
    if (!isValidPath(at)) {
      omitted.push([null, 'invalidInput']);
      continue;
    }
    paths.push(at); // compared for collisions even when the entry itself is left out
    if (!types.isUint8Array(bytes)) omitted.push([null, 'invalidInput']);
    else if (at.split('/').length > LIMITS.depth || bytes.byteLength > LIMITS.fileBytes) omitted.push([at, 'limit']);
    else {
      // Spellings of one path collide, so only the first needs a copy.
      const key = sha256(fold(at));
      const known = sizes.get(key);
      if (known === undefined || bytes.byteLength > known) {
        total += bytes.byteLength - (known ?? 0);
        sizes.set(key, bytes.byteLength);
      }
      if (total > INPUT_BYTES) return overLimit();
      // Copied on arrival: the source may reuse its buffer.
      if (known === undefined) admitted.push({ path: at, bytes: new Uint8Array(bytes) });
    }
  }
  for (const [at, code] of omitted) found.add(at, code, 1);
  const collided = findCollisions(paths, reported);
  for (const at of paths) if (collided.has(at)) found.add(collided.get(at), 'collision', 1);
  for (const { path: at } of reported) if (collided.has(at)) found.add(collided.get(at), 'collision', null);
  const rest = admitted.filter((item) => !collided.has(item.path)).sort((a, b) => compareText(a.path, b.path));
  let fit = 0;
  let room = LIMITS.totalBytes;
  while (fit < rest.length && fit < LIMITS.files && rest[fit].bytes.byteLength <= room) {
    room -= rest[fit].bytes.byteLength;
    fit += 1;
  }
  if (fit < rest.length) found.add(rest[fit].path, 'limit', rest.length - fit);
  return assemble(rest.slice(0, fit), found);
}

// Only operating system failures become gaps; anything else is a defect and must surface.
function failureCode(error, missing) {
  if (!Number.isInteger(error?.errno)) throw error;
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return missing;
  if (error.code === 'EACCES' || error.code === 'EPERM') return 'denied';
  if (error.code === 'ELOOP') return 'link';
  return 'readError';
}

// The listed entry of one name, or 'limit' when the folder is too large to search. Listings
// mark every Windows reparse point as a link, while lstat follows reparse points that are
// not symbolic links or junctions.
function listedEntry(folder, name) {
  const handle = fs.opendirSync(folder, { encoding: 'buffer' });
  try {
    let loose = null;
    let count = 0;
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      count += 1;
      if (count > ANCESTOR_ENTRIES) return 'limit';
      const listed = String(entry.name);
      if (listed === name) return entry;
      if (loose === null && listed.toLowerCase() === name.toLowerCase()) loose = entry;
    }
    return loose;
  } finally {
    handle.closeSync();
  }
}

// Checks the chosen root from the top: no link or reparse point and no redirected spelling.
function rootRefusal(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root || UNSAFE_CHARACTERS.test(root)) {
    return 'invalidInput';
  }
  const volume = path.parse(root).root;
  const rest = root.slice(volume.length);
  // UNC shares and device namespaces are refused before any file system call can reach them.
  if (process.platform === 'win32' && (root.startsWith('\\\\') || rest.includes(':'))) return 'invalidInput';
  try {
    let current = volume;
    for (const name of rest.split(path.sep).filter(Boolean)) {
      const next = path.join(current, name);
      const stat = fs.lstatSync(next);
      if (stat.isSymbolicLink()) return 'link';
      if (!stat.isDirectory()) return next === root ? 'invalidInput' : 'notFound';
      if (process.platform === 'win32') {
        const listed = listedEntry(current, name);
        if (listed === 'limit') return 'limit';
        if (listed === null) return 'invalidInput'; // an alias such as an 8.3 short name
        if (listed.isSymbolicLink()) return 'link';
      }
      current = next;
    }
    if (!sameLocation(fs.realpathSync.native(root), root)) return 'link';
  } catch (error) {
    return failureCode(error, 'notFound');
  }
  return EXCLUDED_FOLDERS.has(path.basename(root).toLowerCase()) ? 'excluded' : null;
}

// Identity and modification time of a folder that is not a link and resolves to itself.
function folderState(folder) {
  const stat = fs.lstatSync(folder, { bigint: true });
  if (!stat.isDirectory() || !sameLocation(fs.realpathSync.native(folder), folder)) return null;
  return { identity: `${stat.dev}:${stat.ino}`, modified: stat.mtimeNs };
}

// Lists at most the remaining number of entries; one more than that marks it truncated.
function listFolder(folder, budget) {
  const handle = fs.opendirSync(folder, { encoding: 'buffer' });
  const entries = [];
  try {
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      if (budget.entries < 1) return { entries, truncated: true };
      budget.entries -= 1;
      entries.push(entry);
    }
    return { entries, truncated: false };
  } finally {
    handle.closeSync();
  }
}

// Checks an opened file and reads it, adding every byte read to outcome.length and never
// reading more than `allowance`. Returns a gap code, or null after setting outcome.bytes.
function readOpened(fd, full, named, allowance, outcome) {
  const opened = fs.fstatSync(fd, { bigint: true });
  if (opened.ino === 0n) return 'readError'; // no identity to compare against
  if (!opened.isFile() || stamp(opened) !== stamp(named) || !sameLocation(fs.realpathSync.native(full), full)) return 'changed';
  const size = Number(opened.size);
  const bytes = Buffer.alloc(size);
  while (outcome.length < size) {
    const count = fs.readSync(fd, bytes, outcome.length, size - outcome.length, outcome.length);
    if (count === 0) break;
    outcome.length += count;
  }
  const short = outcome.length !== size;
  // One more byte exposes growth early. Without room for it, the stamps below still catch it.
  const extra = size < allowance ? fs.readSync(fd, Buffer.alloc(1), 0, 1, size) : 0;
  outcome.length += extra;
  const after = fs.fstatSync(fd, { bigint: true });
  const current = fs.lstatSync(full, { bigint: true });
  if (short || extra !== 0 || stamp(after) !== stamp(opened) || !current.isFile() || stamp(current) !== stamp(opened)
    || !sameLocation(fs.realpathSync.native(full), full)) return 'changed';
  outcome.bytes = bytes;
  return null;
}

// Reads one file and accepts it only if its name, open handle and content stayed the same.
// A failure to close is reported like any other failed read.
function readStable(full, named, allowance) {
  const outcome = { code: null, bytes: null, length: 0 };
  let fd;
  try {
    fd = fs.openSync(full, OPEN_FLAGS);
    outcome.code = readOpened(fd, full, named, allowance, outcome);
  } catch (error) {
    outcome.code = failureCode(error, 'changed');
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (error) {
        const code = failureCode(error, 'readError'); // rethrows defects
        outcome.code ??= code;
      }
    }
  }
  return outcome;
}

function readEntry(full, relative, scan) {
  const { budget, found } = scan;
  let named;
  try {
    named = fs.lstatSync(full, { bigint: true });
  } catch (error) {
    found.add(relative, failureCode(error, 'changed'), 1);
    return;
  }
  if (!named.isFile()) found.add(relative, 'changed', 1);
  else if (named.nlink > 1n) found.add(relative, 'link', 1); // another name can reach or change it
  else if (named.size > BigInt(LIMITS.fileBytes)) found.add(relative, 'limit', 1);
  else if (budget.files < 1 || Number(named.size) > budget.bytes) {
    scan.stopped = true; // stop before reading past the inventory limit
    found.add(relative, 'limit', null);
  } else {
    const outcome = readStable(full, named, budget.bytes);
    budget.bytes -= outcome.length; // rejected bytes were still read
    if (outcome.code) {
      found.add(relative, outcome.code, 1);
      return;
    }
    budget.files -= 1;
    scan.candidates.push({ path: relative, bytes: outcome.bytes });
  }
}

// The spelling of a listed name, or null when it is not valid UTF-8 or unsafe to use.
function usableName(entry) {
  const name = entry.name.toString('utf8');
  return Buffer.from(name, 'utf8').equals(entry.name) && isValidName(name) ? name : null;
}

// Folded names that two or more usable entries of one listing share. A name that is left out
// on its own takes no other name with it.
function repeatedNames(entries) {
  const seen = new Set();
  const repeated = new Set();
  for (const entry of entries) {
    const name = usableName(entry);
    if (name === null) continue;
    const key = fold(name);
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  return repeated;
}

// Whether the path still leads to the folder observed before; unconfirmed counts as replaced.
function sameFolder(folder, before) {
  try {
    return folderState(folder)?.identity === before.identity;
  } catch (error) {
    failureCode(error, 'changed'); // rethrows defects
    return false;
  }
}

function visit(folder, at, depth, entry, repeated, scan) {
  const name = usableName(entry);
  if (name === null) {
    scan.found.add(null, 'invalidInput', entry.isFile() ? 1 : null); // the name itself is not repeated
    return;
  }
  const relative = at === '' ? name : `${at}/${name}`;
  const full = path.join(folder, name);
  if (relative.length > LIMITS.pathLength) scan.found.add(null, 'limit', entry.isFile() ? 1 : null);
  else if (repeated.has(fold(name))) scan.found.add(relative, 'collision', entry.isFile() ? 1 : null); // none is opened
  else if (entry.isSymbolicLink()) scan.found.add(relative, 'link', null);
  else if (entry.isDirectory()) {
    if (EXCLUDED_FOLDERS.has(name.toLowerCase())) scan.found.add(relative, 'excluded', null);
    else walk(full, relative, depth + 1, scan);
  } else if (entry.isFile()) readEntry(full, relative, scan);
  else scan.found.add(relative, 'special', 1);
}

// Files read under a folder that cannot be confirmed are not trusted. Their file slots return
// and a stop they caused is lifted; the bytes read and the entries listed stay charged.
function discardSince(scan, mark) {
  scan.budget.files += scan.candidates.length - mark;
  scan.candidates.length = mark;
  scan.stopped = false;
}

function walk(folder, at, depth, scan) {
  if (scan.stopped || scan.exhausted) return;
  const own = at === '' ? null : at;
  const mark = scan.candidates.length;
  let before;
  let listing;
  try {
    before = folderState(folder);
    listing = before && listFolder(folder, scan.budget);
    // A folder swapped while listed may show names from elsewhere, so that listing is dropped.
    if (!listing || folderState(folder)?.identity !== before.identity) {
      scan.found.add(own, 'changed', null);
      return;
    }
  } catch (error) {
    scan.found.add(own, failureCode(error, 'changed'), null);
    return;
  }
  if (listing.truncated) {
    // Which entries fit depends on the enumeration order, so none of them is used.
    scan.found.add(own, 'limit', null);
    scan.exhausted = true;
    return;
  }
  const repeated = repeatedNames(listing.entries);
  for (const entry of listing.entries.sort((a, b) => Buffer.compare(a.name, b.name))) {
    if (scan.stopped) break;
    if (depth >= LIMITS.depth) {
      scan.found.add(own, 'limit', null);
      break;
    }
    visit(folder, at, depth, entry, repeated, scan);
    if (!sameFolder(folder, before)) {
      discardSince(scan, mark);
      scan.found.add(own, 'changed', null);
      return;
    }
  }
  try {
    // A folder replaced after its last entry is treated like one replaced earlier. Entries only
    // added or removed in the same folder leave the observation incomplete but keep its files.
    const after = folderState(folder);
    const replaced = after?.identity !== before.identity;
    if (replaced) discardSince(scan, mark);
    if (replaced || after.modified !== before.modified) scan.found.add(own, 'changed', null);
  } catch (error) {
    const code = failureCode(error, 'changed'); // rethrows defects
    discardSince(scan, mark);
    scan.found.add(own, code, null);
  }
}

/**
 * Inventory of one normalized absolute folder chosen by the user. Unreadable targets are
 * returned with reasons. `.git` and `.memory` folders are not opened.
 */
export function collectLocal(root, budget = createBudget()) {
  for (const [key, limit] of [['entries', LIMITS.entries], ['files', LIMITS.files], ['bytes', LIMITS.totalBytes]]) {
    if (!Number.isSafeInteger(budget?.[key]) || budget[key] < 0 || budget[key] > limit) throw new TypeError('invalid budget');
  }
  const scan = { budget, found: createGaps(), candidates: [], stopped: false, exhausted: false };
  const refusal = rootRefusal(root);
  if (refusal) scan.found.add(null, refusal, null);
  else walk(root, '', 0, scan);
  return assemble(scan.candidates, scan.found);
}

// Copies the report fields only; a malformed row is a rule defect and its values are not echoed.
function toFinding(finding) {
  const { ruleId, level, path: at, sha256: hash, line, reason } = finding ?? {};
  if (typeof ruleId !== 'string' || !RULE_ID.test(ruleId) || !LEVELS.has(level)
    || !(at === null || isValidPath(at))
    || !(hash === null || (typeof hash === 'string' && HASH.test(hash)))
    || !(line === null || (Number.isSafeInteger(line) && line > 0))
    || typeof reason !== 'string' || reason === '' || UNSAFE_CHARACTERS.test(reason)) {
    throw new TypeError('invalid finding');
  }
  return { ruleId, level, path: at, sha256: hash, line, reason };
}

/** Aggregates rule findings and omissions; risk and coverage are independent. */
export function summarize(inventory, findings, rulesVersion) {
  if (typeof rulesVersion !== 'string' || rulesVersion.trim() === '') throw new TypeError('rules are not loaded');
  if (!Array.isArray(findings)) throw new TypeError('findings must be an array');
  const unique = new Map();
  for (const row of findings.map(toFinding)) {
    const key = JSON.stringify([row.ruleId, row.path, row.sha256, row.line]);
    if (!unique.has(key) || row.level === 'danger') unique.set(key, row);
  }
  const rows = [...unique.values()].sort((a, b) => comparePath(a.path, b.path) || compareText(a.ruleId, b.ruleId)
    || (a.line ?? 0) - (b.line ?? 0) || compareText(a.sha256 ?? '', b.sha256 ?? ''));
  const found = createGaps();
  for (const gap of inventory.gaps) addForeignGap(found, gap);
  if (inventory.files.length === 0 && found.size === 0) found.add(null, 'noFiles', 0);
  const gaps = found.list();
  const coverage = inventory.files.length === 0 ? 'unavailable' : gaps.length > 0 ? 'partial' : 'complete';
  return {
    schemaVersion: 1,
    rulesVersion,
    digest: coverage === 'complete' ? inventory.digest : null,
    checkedFiles: inventory.files.length,
    checkedBytes: inventory.files.reduce((total, file) => total + file.size, 0),
    risk: rows.some((row) => row.level === 'danger') ? 'danger' : rows.length > 0 ? 'review' : 'none',
    coverage,
    findings: rows,
    gaps,
  };
}
