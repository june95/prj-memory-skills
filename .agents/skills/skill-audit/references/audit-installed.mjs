// Audits the skills installed in one chosen project, or in the user's home, without installing,
// updating or running anything. It reads the three host skill folders of that scope and the one
// record file the `skills` CLI keeps for it (project `skills-lock.json` version 2, global
// `.agents/.skill-lock.json` version 3, as written by skills 1.12.2) and nothing else. A record
// is a claim: no path or URL in it is followed, only the public `owner/repo` or host name of its
// source is reported, and it describes a folder only when that folder's manifest declares its
// skill. No report repeats a credential. No network connection is opened and nothing is written.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LIMITS, collectLocal, createBudget, inventoryFromEntries } from './audit-core.mjs';
import { classifySource, evaluate } from './audit-rules.mjs';

// Universal and Codex installs go to `.agents`, Claude Code installs to `.claude`, and `.codex`
// holds older or direct installs.
const HOSTS = [['shared', '.agents'], ['claude', '.claude'], ['codex', '.codex']];
const RECORDED_HOSTS = new Set(['shared', 'claude']); // where the CLI itself puts an install
const RECORDS = {
  project: { at: ['skills-lock.json'], version: 2, required: ['computedHash'] },
  global: { at: ['.agents', '.skill-lock.json'], version: 3, required: ['sourceUrl', 'skillFolderHash'] },
};
const OPTIONAL_FIELDS = ['sourceUrl', 'ref', 'commit', 'skillPath', 'skillName', 'sourceBaseUrl', 'installMode'];
const SOURCE_TYPES = new Set(['github', 'gitlab', 'git', 'download', 'well-known', 'local', 'node_modules']);
const STATE_GAPS = { diskOnly: 'unrecorded', recordOnly: 'recordOnly', conflict: 'conflict', unknown: 'unverified' };
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
// The forms that the shared rules take for a source.
const HOST_NAME = /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{1,63}$/;
const REPOSITORY = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/i;
const PLAIN_NAME = /^[\p{L}\p{M}\p{N}._ -]{1,128}$/u; // a record name that can be repeated
const EXCLUDED_FOLDER = /^\.(?:git|memory)$/i;
const UNSAFE = /[\p{Cc}\p{Cs}]/u;
// GitHub also serves a repository's files and archives from these hosts.
const GITHUB_HOSTS = new Set(['github.com', 'raw.githubusercontent.com', 'codeload.github.com']);
const DEFAULT_PORTS = { 'http:': '80', 'https:': '443', 'ssh:': '22', 'git:': '9418' };
// Token shapes of common providers, also as folder names lowercase them. Their prefix is enough
// to mask one that is written onto other text. Every part a pattern can start at is read a
// bounded number of times, so a long run costs time in proportion to its length.
const CREDENTIALS = [
  /(?:gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|gl(?:pat|dt|rt|ptt|oas|soat|cbt|ft|imt)-[a-z0-9_-]{20,}|npm_[a-z0-9]{36,}|hf_[a-z0-9]{30,})/gi,
  /(?:xox[abposr]-\d+-[a-z0-9-]{10,}|sk-(?:proj|ant|svcacct|admin)-[a-z0-9_-]{20,}|sk-[a-z0-9]{32,}|(?:sk|rk)_(?:live|test)_[a-z0-9]{16,})/gi,
  /(?:(?:akia|asia)[0-9a-z]{16}|aiza[0-9a-z_-]{35})/gi,
];
// Where a JSON Web Token can be: a run of its characters and the dots between its parts.
const TOKEN_RUN = /[a-z0-9_.-]{32,}/gi;
const REDACTED = '[redacted]';
// The `name` key of a manifest's frontmatter, and a plain YAML word the CLI does not read as text.
const NAME_KEY = /^(?:name|"name"|'name')[ \t]*:(?=[ \t]|$)/;
const YAML_NOT_TEXT = /^(?:true|false|null|~|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|0x[0-9a-f]+|0o[0-7]+|[-+]?\.inf|\.nan)$/i;
// Root gaps that do not show the folder itself was refused: unusable or overlong names below it
// leave the first two as well. The folder is checked again before its names are listed.
const OBSERVED = new Set(['invalidInput', 'limit', 'changed', 'noFiles']);
// A name that no folder has, used to tell how far a chain check got.
const ABSENT = `.skill-audit-probe-${Math.random().toString(36).slice(2)}`;
const LINK_HOPS = 40; // the usual limit of the operating systems
const ABOVE_ENTRIES = 100_000; // as far as the shared inventory searches a folder above a root
// Normalizing a long run of combining marks takes quadratic time; no skill name comes near this.
const NAME_LENGTH = 1024;
// The names a well-known index can give (skills 1.12.2, providers/wellknown.ts), and the
// spellings of them that a manifest may use.
const INDEX_NAME = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const INDEX_SPELLING = /^[A-Za-z0-9 _-]{1,128}$/;
const NOTION_PACK = 'notion://packs/';
const WINDOWS_DEVICES = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i;
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

const windows = process.platform === 'win32';
// The spelling compared for one location; Windows ignores case.
const spelled = (value) => (windows ? value.toLowerCase() : value);
const matchName = (name) => spelled(name.normalize('NFC'));
const gap = (at, code, count = null) => ({ path: at, code, count });
const place = (host, relative) => `${host}:${relative}`;
const identity = (stat) => `${stat.dev}:${stat.ino}`;
const stamp = (stat) => `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.nlink}`;
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isManifest = (name) => name.toLowerCase() === 'skill.md';
const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
// A name the shared inventory accepts, by its own rule.
const isAccepted = (name) => name !== '' && name !== '.' && name !== '..' && !UNSAFE.test(name)
  && !/[\\/:]/.test(name) && !/[. ]$/.test(name) && !WINDOWS_DEVICES.test(name.split('.')[0].trimEnd());

// A JSON Web Token is three base64url parts, of which the first two start with `eyJ`. A run is
// read part by part, so one without dots costs time in proportion to its length.
function maskWebTokens(run) {
  const parts = run.split('.');
  const kept = [];
  for (let index = 0; index < parts.length; index += 1) {
    const start = parts[index].toLowerCase().indexOf('eyj');
    const [claims, signature] = [parts[index + 1], parts[index + 2]];
    if (start >= 0 && parts[index].length - start >= 11 && claims?.length >= 11 && /^eyj/i.test(claims) && signature?.length >= 8) {
      kept.push(`${parts[index].slice(0, start)}${REDACTED}`);
      index += 2;
    } else kept.push(parts[index]);
  }
  return kept.join('.');
}

const redact = (text) => CREDENTIALS.reduce((value, pattern) => value.replace(pattern, REDACTED),
  text.replace(TOKEN_RUN, maskWebTokens));

// A report holds strings, numbers and null in arrays and plain objects.
function withoutCredentials(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(withoutCredentials);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, withoutCredentials(held)]));
}

// Only operating system failures become omissions; anything else is a defect and must surface.
function failureCode(error) {
  if (!Number.isInteger(error?.errno)) throw error;
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 'notFound';
  if (error.code === 'EACCES' || error.code === 'EPERM') return 'denied';
  return error.code === 'ELOOP' ? 'link' : 'readError';
}

// collectLocal checks a folder from the volume down before it reads anything in it, so a budget
// of nothing asks only for that check. What is left to report is why the folder cannot be used.
// A 'limit' can come from the folder's own entries, or from a folder above it that was too large
// to search before the rest of the way was checked. Only in the first case does the check of a
// name that is not there reach the end.
function folderRefusal(folder) {
  const check = (target) => collectLocal(target, { entries: 0, files: 0, bytes: 0 }).gaps[0].code;
  const code = check(folder);
  if (code !== 'limit') return code === 'noFiles' ? null : code;
  const beyond = check(path.join(folder, ABSENT));
  return beyond === 'notFound' ? null : beyond;
}

// Identity of a folder that is still a folder and not a link, or null.
function folderIdentity(folder) {
  try {
    const stat = fs.lstatSync(folder, { bigint: true });
    return stat.isDirectory() ? identity(stat) : null;
  } catch (error) {
    failureCode(error); // rethrows defects
    return null;
  }
}

// Hands each name a folder lists, with whether it is listed as a link, to `found` until that says
// to stop: listings mark every Windows reparse point as a link, which lstat does not for all of
// them. False when the folder cannot be listed or holds more than is searched above a root.
function searchListing(folder, found) {
  try {
    const handle = fs.opendirSync(folder, { encoding: 'buffer' });
    try {
      let count = 0;
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        count += 1;
        if (count > ABOVE_ENTRIES) return false;
        if (found(String(entry.name), entry.isSymbolicLink())) return true;
      }
      return true;
    } finally {
      handle.closeSync();
    }
  } catch (error) {
    failureCode(error); // rethrows defects
    return false;
  }
}

// Whether listed names hold this one, by this spelling or else in another case, which Windows takes
// for it, and not as a link. A name a listing lacks is another spelling, such as a short name.
function listedPlain(names, name) {
  if (names.has(name)) return !names.get(name);
  for (const [listed, link] of names) {
    if (listed.toLowerCase() === name.toLowerCase()) return !link;
  }
  return false;
}

// The same for one folder and name, keeping no other name and reading no further than the entry
// that is that folder: the name as spelled, or another spelling of it with the same identity.
function listsPlain(folder, name) {
  const held = folderIdentity(path.join(folder, name));
  let link = true;
  const searched = searchListing(folder, (listed, marked) => {
    if (listed !== name && (listed.toLowerCase() !== name.toLowerCase() || folderIdentity(path.join(folder, listed)) !== held)) {
      return false;
    }
    link = marked;
    return true;
  });
  return searched && held !== null && !link;
}

// All the names a folder lists, as far as it is searched.
function listedNames(folder) {
  const names = new Map();
  searchListing(folder, (listed, link) => {
    names.set(listed, link);
    return false;
  });
  return names;
}

// The folders from the volume down that were seen as plain ones, with their identities. A folder is
// reached through them one by one from the top, each still the very folder seen, so that nothing is
// asked about below one that changed; one that failed stays refused. On Windows the listing above
// each folder is read too, when it is first reached and once more after `again`. Above the install
// folders `roots` only the name in question is looked up, so that no more of a folder such as the
// home is read or kept; in them a `sweep` lists each folder once for all the folders it reaches.
function createChain(roots) {
  const seen = new Map(); // identity of a folder, or null once it is refused
  const whole = new Set(); // folders that also passed the whole check, once
  let listed = new Set(); // folders whose listing was read since `again`
  let shared = null; // the listings of the running sweep
  const installed = (folder) => roots.some((root) => spelled(root) === spelled(folder) || isInside(root, folder));
  const plain = (folder) => {
    const above = path.dirname(folder);
    if (shared === null || !installed(above)) return listsPlain(above, path.basename(folder));
    const names = shared.get(above) ?? listedNames(above);
    shared.set(above, names);
    return listedPlain(names, path.basename(folder));
  };
  const reaches = (folder) => {
    let at = path.parse(folder).root;
    for (const part of path.relative(at, folder).split(path.sep).filter(Boolean)) {
      at = path.join(at, part);
      const key = spelled(at);
      const held = folderIdentity(at);
      if (held === null || (seen.has(key) && seen.get(key) !== held) || (windows && !listed.has(key) && !plain(at))) {
        seen.set(key, null);
        return false;
      }
      seen.set(key, held);
      listed.add(key);
    }
    return true;
  };
  const sweep = (run) => {
    shared = new Map();
    try {
      run();
    } finally {
      shared = null;
    }
  };
  // Before anything below a folder is looked at, it also passes the whole check.
  const mayLookBelow = (folder) => {
    if (!reaches(folder)) return false;
    const key = spelled(folder);
    if (whole.has(key)) return true;
    if (folderRefusal(folder) || !reaches(folder)) {
      seen.set(key, null);
      return false;
    }
    whole.add(key);
    return true;
  };
  return { reaches, mayLookBelow, sweep, again: () => { listed = new Set(); } };
}

const refusedState = (code) => ({ notFound: 'absent', denied: 'denied', link: 'link' })[code] ?? 'unknown';

// The folder name skills 1.12.2 creates for a recorded name (its skills/sanitize.ts).
function folderName(name) {
  const normalized = name.toLowerCase().normalize('NFC');
  const ascii = normalized.replace(/[^a-z0-9._]+/g, '-');
  let start = 0;
  let end = ascii.length;
  while (start < end && '.-'.includes(ascii[start])) start += 1;
  while (end > start && '.-'.includes(ascii[end - 1])) end -= 1;
  const plain = ascii.slice(start, end);
  if (/[a-z0-9]/.test(plain)) return plain.slice(0, 255);
  return otherScriptName(normalized) || plain.slice(0, 255) || 'unnamed-skill';
}

// Names without ASCII letters or digits keep their script, up to 255 bytes of whole characters.
function otherScriptName(normalized) {
  const cleaned = normalized.replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/(^|-)[\p{M}-]+/gu, '$1');
  let result = '';
  let bytes = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(cleaned)) {
    bytes += Buffer.byteLength(segment);
    if (bytes > 255) break;
    result += segment;
  }
  return result.replace(/-+$/, '');
}

// The value of one `name:` line: a quoted or plain scalar that ends on that line.
function lineScalar(text) {
  if (text.length > 4 * NAME_LENGTH) return null;
  const value = text.trim();
  if (value.startsWith('"')) {
    const quoted = /^"((?:[^"\\]|\\.)*)"(?:[ \t]+#.*)?$/.exec(value);
    if (!quoted) return null;
    try {
      return JSON.parse(`"${quoted[1]}"`); // the escapes of JSON; other YAML ones are not read
    } catch {
      return null;
    }
  }
  if (value.startsWith("'")) return /^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/.exec(value)?.[1].replaceAll("''", "'") ?? null;
  const plain = value.replace(/(^|[ \t])#.*$/, '').trim();
  const special = /^(?:[,[\]{}#&*!|>'"%@`]|[-?:](?:\s|$))|:(?:\s|$)/.test(plain);
  return plain === '' || special || YAML_NOT_TEXT.test(plain) ? null : plain;
}

// The name a manifest declares in its frontmatter, found as the CLI finds it, or null when one
// line does not tell it.
function declaredName(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  // Blank lines and comments may come before the frontmatter.
  let at = 0;
  for (;;) {
    while (at < text.length && ' \t\r\n'.includes(text[at])) at += 1;
    if (!text.startsWith('<!--', at)) break;
    const closed = text.indexOf('-->', at + 4);
    if (closed < 0) return null;
    at = closed + 3;
  }
  if (at > 0 && text[at - 1] !== '\n') return null;
  const lines = text.slice(at).split(/\r?\n/);
  const end = lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/.test(line));
  if (lines[0] !== '---' || end < 0) return null;
  const body = lines.slice(1, end);
  const keys = body.flatMap((line, index) => (NAME_KEY.test(line) ? [index] : []));
  if (keys.length !== 1) return null;
  const line = body[keys[0]];
  // An indented line after it would continue the value.
  const next = body.slice(keys[0] + 1).find((other) => !/^[ \t]*(?:#|$)/.test(other));
  return /^[ \t]/.test(next ?? '') ? null : lineScalar(line.slice(NAME_KEY.exec(line)[0].length));
}

// The name a root manifest declares, cleaned as the CLI records it, or null when unknown.
function manifestName(files) {
  const manifests = files.filter((file) => isManifest(file.path));
  const manifest = manifests.find((file) => file.path === 'SKILL.md') ?? (manifests.length === 1 ? manifests[0] : null);
  const name = manifest && declaredName(manifest.bytes)?.replace(/[\r\n]+/g, ' ').trim();
  return name && name.length <= NAME_LENGTH ? name.normalize('NFC') : null;
}

// Whether a manifest declares the skill of a record. The CLI records the name the manifest
// declares and, for a renamed install, keeps the source name. A well-known index names a skill
// itself, in lowercase with hyphens, so a manifest may spell that name with other case or
// separators. Folder names drop characters and are not compared as names.
const declares = (declared, { names, indexNames }) => names.includes(declared)
  || (INDEX_SPELLING.test(declared) && indexNames.includes(declared.toLowerCase().replace(/[ _-]+/g, '-')));

const trimGit = (value) => value.replace(/\.git$/i, '');
// A repository name cannot end in `.git`; the shared rules would refuse what is left of one.
const isRepository = (value) => REPOSITORY.test(value) && !/\.git$/i.test(value);
// The bytes of a text, one character each, and the `%XX` escapes in them decoded. git decodes an
// SSH or git URL so (its connect.c) and takes a `user@host:path` path as written.
const asBytes = (text) => Buffer.from(text, 'utf8').toString('latin1');
const percentDecoded = (text) => text.replace(/%([0-9a-f]{2})/gi,
  (escape, hex) => (hex === '00' ? escape : String.fromCharCode(Number.parseInt(hex, 16))));
// For an SSH or git path with a `~` in second place, git sends it without what stands before the
// `~`, so `/~name` goes out as `~name`.
const sentByGit = (text) => (text[1] === '~' ? text.slice(1) : text);
// An SSH or git URL as git reads what follows its `://`: it decodes first and only then takes the
// account and the host from before the first slash and sends all from there on. Without a slash it
// stops.
function gitLocation(text) {
  const decoded = percentDecoded(asBytes(text));
  const slash = decoded.indexOf('/');
  const server = slash < 0 ? decoded : decoded.slice(0, slash);
  const at = server.lastIndexOf('@');
  const address = server.slice(at + 1);
  const colon = address.indexOf(':');
  const numbered = colon >= 0 && /^\d*$/.test(address.slice(colon + 1));
  const port = numbered ? address.slice(colon + 1) : '';
  return {
    host: numbered ? address.slice(0, colon) : address,
    port: port && String(Number(port)),
    account: at < 0 ? '' : server.slice(0, at),
    path: slash < 0 ? null : decoded.slice(slash),
    bracketed: /[[\]]/.test(decoded), // git looks for a host in brackets anywhere
  };
}
// A path, and the same with its dot segments and doubled slashes resolved, as a server may do.
const resolutions = (file) => [file, path.posix.normalize(file)];
// An origin holds what may be shown (host, path), the paths matched against known sources and what
// a comparison reads (the host as addressed, transport, port, exact path, query and account).
const origin = (host, file, extra = {}) => ({
  host, path: file, known: [file], address: host, transport: 'https:', port: '443', exact: file,
  query: '', account: '', ...extra,
});
const shorthand = (value) => (isRepository(trimGit(value)) ? origin('github.com', trimGit(value)) : null);
// What may be shown of a source: the repository on GitHub, otherwise the host.
const shown = ({ host, path: file }) => (host === 'github.com' && isRepository(file) ? file : host);

// By index: a pattern for trailing slashes takes quadratic time on a long run inside a path.
function trimSlashes(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '/') start += 1;
  while (end > start && value[end - 1] === '/') end -= 1;
  return value.slice(start, end);
}

// Host and path of a repository URL or of the `user@host:path` form, split on the text as written.
// A query and the account are kept only for a comparison, and a fragment only where git sends it.
// The exact path of a URL starts with its slash, the other form's is relative unless written with
// one, and a home path of either starts with its `~`. `unclear` marks a location that git or curl
// would not take, or could read otherwise. The paths matched against known sources are decoded at
// most once: as git sends them, resolved as a server may, and for `ssh://` also as the CLI reads
// owner and repository.
function urlOrigin(value) {
  if (UNSAFE.test(value)) return null;
  let host;
  let file;
  let exact;
  let account = '';
  let transport = 'ssh:';
  let port = '';
  let query = '';
  let unclear = false;
  let asked; // the path the other side is asked for, as far as it may be shown
  let known; // the paths matched against known sources
  const scp = value.includes('://') ? null : /^(?:([^@/:\s]+)@)?([^/:\s]+):(.+)$/.exec(value);
  if (scp) {
    [, account = '', host, file] = scp;
    [exact, account] = [sentByGit(asBytes(file)), asBytes(account)];
    // git takes this form as written: nothing is decoded or resolved.
    [asked, known] = [exact, [exact]];
    unclear = /[[\]]/.test(value); // git looks for a host in brackets anywhere
  } else {
    let url;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    // git still takes the old names of ssh. Their paths are matched, but they name no source.
    transport = ['git+ssh:', 'ssh+git:'].includes(url.protocol) ? 'ssh:' : url.protocol;
    if (!Object.hasOwn(DEFAULT_PORTS, transport)) return null;
    ({ hostname: host, pathname: file, port } = url);
    if (transport === 'ssh:' || transport === 'git:') {
      // git decodes the URL before it splits it at the first slash, while the URL parser ends the
      // authority at a written `/`, `?` or `#`. The location is unclear where the two could read
      // another host, port or path, also where an escaped one of these stands before that slash,
      // and where git would not take it: without a path, or with a scheme not as it knows it.
      // What git reads is still matched against known sources.
      const text = value.slice(value.indexOf('://') + 3);
      const read = gitLocation(text);
      unclear = !value.startsWith(`${transport}//`) || /^[^/]*(?:[?#]|%(?:2f|3f|23))/i.test(text) || read.path === null
        || read.bracketed || read.account.includes(':') || read.host.toLowerCase() !== host.toLowerCase() || read.port !== port;
      ({ host, port, account } = read);
      exact = sentByGit(read.path ?? '');
      // git sends the whole path, `#` and `?` included. Only of an `ssh://` source does the CLI
      // read owner and repository through the URL parser, which resolves dot segments before it
      // decodes; git decodes first.
      [asked, known] = [exact, resolutions(exact)];
      if (url.protocol === 'ssh:') known.push(percentDecoded(file));
    } else {
      unclear = value.includes('\\'); // curl does not take a backslash for a slash
      [exact, query, account] = [file, url.search, url.username];
      // The parser has resolved dot segments; an escaped slash may form more for a server.
      [asked, known] = [file, [file, ...resolutions(percentDecoded(file))]];
    }
  }
  const address = host.toLowerCase();
  host = address.replace(/\.$/, '').replace(/^(?:www|ssh)\.(?=github\.com$)/, '');
  const at = { known, address, transport, port: port || DEFAULT_PORTS[transport], exact, query, account, unclear };
  return HOST_NAME.test(host) ? origin(host, trimGit(trimSlashes(asked)), at) : null;
}

// The origin a record can be taken to name. An unclear location names none.
function publicOrigin(value, type) {
  if (type === 'github' && shorthand(value)) return shorthand(value);
  if (type === 'well-known' && HOST_NAME.test(value.toLowerCase())) return origin(value.toLowerCase(), '');
  const found = urlOrigin(value);
  return found?.unclear ? null : found;
}

// The hosts under which GitHub serves a repository: `www` on the web, `ssh` over SSH.
const isGitHub = (host, transport) => host === 'github.com'
  || (host === 'www.github.com' && transport.startsWith('http')) || (host === 'ssh.github.com' && transport === 'ssh:');

// One source by its comparison, with no more equivalence than the service or the CLI gives.
function originKey({ address, transport, port, exact, query, account }, type) {
  // A download is one file at one address, so its host counts as written. A GitHub repository is
  // served under every scheme, also at SSH port 443, and its owner and name are read without case.
  const server = type === 'download' ? address : address.replace(/\.$/, '');
  const repository = trimGit(trimSlashes(exact));
  const usual = port === DEFAULT_PORTS[transport] || (transport === 'ssh:' && port === '443');
  if (type !== 'download' && isGitHub(server, transport) && usual && isRepository(repository)) {
    return `github ${repository.toLowerCase()}`;
  }
  // GitLab serves a repository with and without `.git`, from either form of SSH path. Elsewhere
  // every part of an address counts, and so does whose home a relative SSH path starts in.
  if (type === 'gitlab') return JSON.stringify([transport, server, port, repository]);
  const inHome = !exact.startsWith('/') || exact.startsWith('/~');
  return JSON.stringify([transport, server, port, inHome ? account : '', exact, query]);
}

// A well-known record names its source by the host of the index, without `www.`.
function sameOrigin(a, b, type) {
  const bare = ({ address }) => address.replace(/\.$/, '').replace(/^www\./, '');
  return type === 'well-known' ? bare(a) === bare(b) : originKey(a, type) === originKey(b, type);
}

// The names one source is known by. On GitHub the first two segments of a path name the
// repository, and each path an origin holds counts.
function indicatorNames(origin) {
  const names = [shown(origin)];
  if (GITHUB_HOSTS.has(origin.host)) {
    for (const file of origin.known) names.push(trimGit(trimSlashes(file).split('/', 2).join('/')));
  }
  return names.filter((name) => isRepository(name) || HOST_NAME.test(name));
}

// The CLI (v1.12.2 sources/parser.ts) cuts a `#` fragment, unless it is empty, from a `git@` or
// `ssh://` source before git sees it.
const cliCutsFragment = (value) => /^(?:git@|ssh:\/\/)/i.test(value) && /#./s.test(value);

// The CLI takes `[user@]github.com:/path` for a web address only when the path as written, before
// any query or fragment, has an owner and a repository: its first two segments that are not empty,
// with something left of the second once `.git` is off. Otherwise git takes the path literally. So
// the path is split before the two are decoded, and an escape separates nothing. A URL may follow
// in a query or fragment.
function webNames(value) {
  const file = /^(?:[^@/?#]*@)?(?:www\.)?github\.com:(\/[^?#]*)/i.exec(value)?.[1];
  const [owner, repository] = file?.split('/').filter(Boolean) ?? [];
  if (!repository?.replace(/\.git$/, '')) return [];
  return [[owner, repository], [percentDecoded(owner), percentDecoded(repository)]]
    .map((read) => trimGit(read.join('/')))
    .filter(isRepository);
}

// Every source a record names is compared, also one that cannot be shown as its source or that
// is unclear, and also as the CLI hands it on. A local or package record names paths and package
// names, so only its URLs are.
function sourceFindings(claims, type) {
  const local = type === 'local' || type === 'node_modules';
  const origins = claims
    .flatMap((value) => (cliCutsFragment(value) ? [value, value.slice(0, value.indexOf('#'))] : [value]))
    .flatMap((value) => (local ? [urlOrigin(value)] : [urlOrigin(value) ?? publicOrigin(value, type), shorthand(value)]))
    .filter(Boolean);
  return [...origins.flatMap(indicatorNames), ...claims.flatMap(webNames)]
    .flatMap((name) => classifySource(name))
    .slice(0, 1);
}

// The pack id of a Notion record as the CLI writes it: encoded and not empty.
function isNotionPack(url) {
  if (!url?.startsWith(NOTION_PACK)) return false;
  try {
    return decodeURIComponent(url.slice(NOTION_PACK.length)).trim() !== '';
  } catch {
    return false; // not an encoded id
  }
}

// The claims of one record. An entry with missing, blank or unexpected fields stays incomplete,
// and so does one whose name is too long to derive a folder name from. `names` are the names a
// manifest of the install can declare: the recorded one and, for a renamed install, the one at
// its source, which a linked copy keeps.
function toRecord(name, entry, index, spec) {
  const usable = name.length <= NAME_LENGTH;
  const folder = usable ? folderName(name) : `\0${index}`; // no folder can have this name
  const record = {
    name: PLAIN_NAME.test(name) && redact(name) === name ? folder : `record-${index + 1}`,
    folder: matchName(folder),
    names: usable ? [name.normalize('NFC')] : [],
    indexNames: [],
    complete: false,
    conflict: false,
    copy: false,
    source: null,
    revision: null,
    findings: [],
  };
  if (!isObject(entry)) return record;
  const type = entry.sourceType;
  const claims = [entry.source, entry.sourceUrl, entry.sourceBaseUrl].filter((value) => typeof value === 'string' && value !== '');
  record.findings = sourceFindings(claims, type);
  if (!usable || ['source', 'sourceType', ...spec.required].some((field) => typeof entry[field] !== 'string')
    || OPTIONAL_FIELDS.some((field) => entry[field] !== undefined && typeof entry[field] !== 'string')
    || ['source', 'sourceUrl', 'sourceBaseUrl'].some((field) => entry[field]?.trim() === '')
    || !SOURCE_TYPES.has(type)) return record;
  if (entry.skillName && entry.skillName.length <= NAME_LENGTH) record.names.push(entry.skillName.normalize('NFC'));
  if (type === 'well-known') record.indexNames = record.names.filter((value) => INDEX_NAME.test(value));
  // A local or package record names no public origin, and neither does a Notion pack.
  const local = type === 'local' || type === 'node_modules'
    || (type === 'download' && entry.source === 'notion' && isNotionPack(entry.sourceUrl));
  const primary = local ? null : publicOrigin(entry.source, type);
  if (!local && !primary) return record;
  const second = type === 'well-known' ? entry.sourceBaseUrl || entry.sourceUrl : entry.sourceUrl;
  if (primary && second) {
    const other = publicOrigin(second, type);
    record.conflict = !other || !sameOrigin(primary, other, type);
  }
  record.complete = true;
  record.copy = entry.installMode === 'copy';
  if (!record.conflict) {
    record.source = primary ? shown(primary) : null;
    record.revision = COMMIT.test(entry.commit ?? '') ? entry.commit.toLowerCase() : null;
  }
  return record;
}

// Listings mark every Windows reparse point as a link, which lstat does not for all of them.
function listedRefusal(file) {
  const handle = fs.opendirSync(path.dirname(file));
  try {
    const name = spelled(path.basename(file));
    let count = 0;
    for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
      count += 1;
      if (count > LIMITS.entries) return 'limit';
      if (spelled(entry.name) === name) return entry.isSymbolicLink() ? 'link' : null;
    }
    return null;
  } finally {
    handle.closeSync();
  }
}

function closes(fd) {
  try {
    fs.closeSync(fd);
    return true;
  } catch (error) {
    failureCode(error); // rethrows defects
    return false;
  }
}

// The record file is read only when it is one regular file, small enough, under folders that pass
// the same checks as a skill folder, and unchanged while it was read.
function readRecordFile(file) {
  const refusal = folderRefusal(path.dirname(file));
  if (refusal) return refusal === 'notFound' ? { absent: true } : { code: refusal };
  let fd;
  try {
    const named = fs.lstatSync(file, { bigint: true });
    if (named.isSymbolicLink()) return { code: 'link' };
    const listed = listedRefusal(file);
    if (listed) return { code: listed };
    if (!named.isFile()) return { code: 'special' };
    if (named.nlink > 1n) return { code: 'link' };
    if (named.size > BigInt(LIMITS.fileBytes)) return { code: 'limit' };
    fd = fs.openSync(file, OPEN_FLAGS);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (stamp(opened) !== stamp(named) || spelled(fs.realpathSync.native(file)) !== spelled(file)) return { code: 'changed' };
    const bytes = Buffer.alloc(Number(opened.size) + 1); // one more byte exposes growth
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, length);
      if (count === 0) break;
      length += count;
    }
    // The folders above are checked again before the file is asked about by its path once more.
    if (length !== Number(opened.size) || stamp(fs.fstatSync(fd, { bigint: true })) !== stamp(opened)
      || folderRefusal(path.dirname(file)) || stamp(fs.lstatSync(file, { bigint: true })) !== stamp(opened)) return { code: 'changed' };
    const done = fd;
    fd = undefined;
    return closes(done) ? { bytes: bytes.subarray(0, length) } : { code: 'readError' };
  } catch (error) {
    const code = failureCode(error);
    return code === 'notFound' ? { absent: true } : { code };
  } finally {
    if (fd !== undefined) closes(fd);
  }
}

// Records of the chosen scope. `entries` is null when the file cannot be relied on.
function readRecords(base, spec) {
  const read = readRecordFile(path.join(base, ...spec.at));
  if (read.absent) return { entries: [], problem: null };
  const unusable = (problem) => ({ entries: null, problem });
  if (read.code) return unusable(read.code);
  let value;
  try {
    // A byte order mark stays in the text, where it breaks the file for the CLI as well.
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.bytes));
  } catch {
    return unusable('invalidRecords');
  }
  if (!isObject(value) || typeof value.version !== 'number') return unusable('invalidRecords');
  if (value.version !== spec.version) return unusable('unsupportedVersion');
  if (!isObject(value.skills)) return unusable('invalidRecords');
  const names = Object.keys(value.skills);
  if (names.length > LIMITS.files) return unusable('limit');
  return { entries: names.map((name, index) => toRecord(name, value.skills[name], index, spec)), problem: null };
}

// Names and kinds of the direct entries of an install folder; content is not read here.
function listChildren(folder) {
  const children = new Map();
  try {
    const handle = fs.opendirSync(folder, { encoding: 'buffer' });
    try {
      let count = 0;
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        count += 1;
        if (count > LIMITS.entries) return { children, code: 'limit' };
        const name = entry.name.toString('utf8');
        // The inventory reports an unusable name without repeating it.
        if (!Buffer.from(name, 'utf8').equals(entry.name) || !isAccepted(name)) continue;
        children.set(name, entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'folder' : 'file');
      }
    } finally {
      handle.closeSync();
    }
    return { children, code: null };
  } catch (error) {
    return { children, code: failureCode(error) };
  }
}

// One physical skill folder, or the files directly in an install folder.
function unit(root, relative, { files, gaps }, flags = {}) {
  return {
    name: relative === '.' ? '.' : relative.split('/').at(-1),
    relative,
    directory: relative === '.' ? root.directory : path.join(root.directory, ...relative.split('/')),
    files,
    gaps,
    loose: false,
    container: false,
    reached: false, // set for a skill folder that a link may stand for
    ...flags,
    locations: [{ host: root.host, relative }],
  };
}

// A direct folder is one skill, unless it only groups skill folders, such as Codex `.system` or a
// category; then each of those is one, and what is left over stays with the group.
function skillFolders(root, name, { files, gaps }) {
  const folders = new Set();
  for (const at of [...files.map((file) => file.path), ...gaps.map((row) => row.path).filter((value) => value !== null)]) {
    const parts = at.split('/');
    const parent = parts.slice(0, -1);
    if (isManifest(parts.at(-1)) && !parent.some((part) => part.toLowerCase() === 'node_modules')) folders.add(parent.join('/'));
  }
  if (folders.size === 0 || folders.has('')) return [unit(root, name, { files, gaps })];
  // The shortest leading part of a path that is one of `set`, or null.
  const owner = (set, at) => {
    let prefix = '';
    for (const part of at.split('/')) {
      prefix = prefix === '' ? part : `${prefix}/${part}`;
      if (set.has(prefix)) return prefix;
    }
    return null;
  };
  const outer = new Map([...folders].filter((folder) => owner(folders, folder) === folder)
    .map((folder) => [folder, { files: [], gaps: [] }]));
  const rest = { files: [], gaps: [] };
  for (const file of files) {
    const folder = owner(outer, file.path);
    if (folder === null) rest.files.push(file);
    else outer.get(folder).files.push({ path: file.path.slice(folder.length + 1), bytes: file.bytes });
  }
  for (const row of gaps) {
    const folder = row.path === null ? null : owner(outer, row.path);
    if (folder === null) rest.gaps.push(row);
    else outer.get(folder).gaps.push({ ...row, path: row.path === folder ? null : row.path.slice(folder.length + 1) });
  }
  const units = [...outer].map(([folder, held]) => unit(root, `${name}/${folder}`, held));
  if (rest.files.length > 0 || rest.gaps.length > 0) units.push(unit(root, name, rest, { container: true }));
  else root.others.push(name);
  return units;
}

// A skill folder that is no longer the one inspected: what was read stays an observation, with no
// further location and no record.
function replaced(root, found) {
  Object.assign(found, { unconfirmed: true, replaced: true });
  root.gaps.push(gap(place(root.host, found.relative), 'changed', 1));
}

// Splits the inventory of an install folder by its direct entries.
function splitRoot(root, inventory, children, chain) {
  // After a limit, what was not reached has no row of its own.
  const limited = inventory.gaps.some((row) => row.code === 'limit');
  const groups = new Map();
  const group = (name) => groups.get(name) ?? groups.set(name, { files: [], gaps: [] }).get(name);
  const loose = { files: [], gaps: [] };
  for (const file of inventory.files) {
    const slash = file.path.indexOf('/');
    if (slash < 0) loose.files.push(file);
    else group(file.path.slice(0, slash)).files.push({ path: file.path.slice(slash + 1), bytes: file.bytes });
  }
  for (const row of inventory.gaps) {
    if (row.path === null) {
      if (row.code !== 'noFiles') root.gaps.push(gap(root.host, row.code, row.count));
      continue;
    }
    const slash = row.path.indexOf('/');
    const name = slash < 0 ? row.path : row.path.slice(0, slash);
    if (slash < 0 && children.get(name) === 'file') loose.gaps.push(row);
    else group(name).gaps.push({ ...row, path: slash < 0 ? null : row.path.slice(slash + 1) });
  }
  const directly = new Set([...loose.files.map((file) => file.path), ...loose.gaps.map((row) => row.path)]);
  const linkable = []; // skill folders that a link may stand for
  for (const name of [...new Set([...children.keys(), ...groups.keys()])].sort(byBytes)) {
    const found = groups.get(name) ?? { files: [], gaps: [] };
    const kind = children.get(name) ?? 'folder';
    if (EXCLUDED_FOLDER.test(name)) root.gaps.push(gap(place(root.host, name), 'excluded'));
    else if (kind === 'link') {
      if (found.files.length > 0) root.gaps.push(gap(place(root.host, name), 'changed'));
      root.links.push({ host: root.host, name, path: path.join(root.directory, name) });
    } else if (kind === 'file') {
      root.others.push(name);
      if (!directly.has(name)) loose.gaps.push(gap(name, limited ? 'limit' : 'changed', 1));
    } else {
      if (limited && found.files.length === 0 && found.gaps.length === 0) found.gaps.push(gap(null, 'limit'));
      // A link can lead only to a skill folder below an entry that a complete listing showed as a
      // folder. Without that, the entry may itself be a link to anywhere. What is left over of a
      // grouping folder is not a skill folder.
      const listed = root.listed && children.get(name) === 'folder';
      for (const held of skillFolders(root, name, found)) {
        if (listed && !held.container) linkable.push(held);
        root.units.push(held);
      }
    }
  }
  chain.sweep(() => {
    for (const held of linkable) {
      held.reached = chain.reaches(held.directory);
      if (!held.reached) replaced(root, held); // no longer a folder reached as before
    }
  });
  if (loose.files.length > 0 || loose.gaps.length > 0) root.units.push(unit(root, '.', loose, { loose: true }));
}

// The entry names of an install folder, only while it is still the very folder that was checked.
// The folders above are checked first: below a redirected one, a lookup would reach elsewhere.
function listChecked(folder, checked) {
  const same = () => checked !== null && folderRefusal(folder) === null && folderIdentity(folder) === checked;
  if (same()) {
    const listing = listChildren(folder);
    if (same()) return listing;
  }
  return { children: new Map(), code: 'changed' };
}

// `collected` holds for a folder that was read and is still the same, `listed` only where its
// entries were also listed to the end, so that links can lead into it. `lost` marks one that was
// read and then could not be confirmed.
function inspectRoot(base, [host, folder], budget, chain) {
  const directory = path.join(base, folder, 'skills');
  const root = {
    host, folder, directory, state: 'checked', identity: null, collected: false, listed: false, lost: false,
    gaps: [], units: [], links: [], others: [],
  };
  const refusal = folderRefusal(directory);
  if (refusal) {
    root.state = refusedState(refusal);
    if (refusal !== 'notFound' && refusal !== 'link') root.gaps.push(gap(host, refusal));
    return root;
  }
  root.identity = folderIdentity(directory);
  chain.reaches(directory); // the folders down to it, as they are before anything below is read
  const inventory = collectLocal(directory, budget);
  // The entry names are listed apart from the inventory. A folder the inventory refused is not
  // opened again: by now it may lead somewhere else.
  const refused = inventory.gaps.some((row) => row.path === null && !OBSERVED.has(row.code));
  const listing = refused ? { children: new Map(), code: null } : listChecked(directory, root.identity);
  root.collected = !refused && listing.code !== 'changed';
  root.listed = root.collected && listing.code === null;
  root.lost = !root.collected;
  if (listing.code) root.gaps.push(gap(host, listing.code));
  if (listing.code || inventory.gaps.some((row) => row.path === null && row.code !== 'noFiles')) root.state = 'unknown';
  splitRoot(root, inventory, listing.children, chain);
  return root;
}

// Whether a manifest can be read at all as the CLI and the hosts read it.
function isBrokenManifest(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return true;
  }
  if (text.trim() === '' || text.includes('\0')) return true;
  return /^---[ \t]*\r?\n/.test(text) && !/\r?\n---[ \t]*(?:\r?\n|$)/.test(text); // never closed
}

function scanUnit({ files, gaps: found, loose }) {
  const gaps = found.filter((row) => row.code !== 'opaque'); // the inventory marks these again
  if (!loose) {
    const manifest = files.find((file) => isManifest(file.path));
    const unread = gaps.find((row) => row.path !== null && isManifest(row.path.split('/')[0]));
    if (manifest ? isBrokenManifest(manifest.bytes) : unread) {
      gaps.push(gap(manifest?.path ?? unread.path.split('/')[0], 'brokenManifest', 1));
    } else if (!manifest && !gaps.some((row) => row.path === null)) gaps.push(gap(null, 'noSkillManifest', 0));
  }
  return evaluate(inventoryFromEntries(files, gaps));
}

// Where a link points, by its own text. After a `..` that follows a name, the system could reach
// another place than the text says, so such a target is not used.
function linkTarget(link) {
  const target = fs.readlinkSync(link);
  const text = windows ? target.replace(/^\\\\\?\\/, '') : target;
  const parts = text.split(windows ? /[\\/]/ : '/').filter((part) => part !== '' && part !== '.');
  const named = parts.findIndex((part) => part !== '..');
  if (named >= 0 && parts.indexOf('..', named) >= 0) return null;
  return path.resolve(path.dirname(link), text);
}

function isInside(folder, target) {
  const relative = path.relative(folder, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// Whether something is at a path inside an inspected folder, without passing through a link.
function isPresent(folder, target, mayLookBelow) {
  let at = folder;
  let stat = null;
  for (const part of path.relative(folder, target).split(path.sep).filter(Boolean)) {
    if (stat && !stat.isDirectory()) return false;
    if (!mayLookBelow(at)) return true; // what is below cannot be told
    at = path.join(at, part);
    stat = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return true;
}

// Whether a link leads to the very folder `expected`, by real path and by file identity.
function leadsTo(link, expected) {
  const reached = fs.statSync(link, { bigint: true });
  return reached.isDirectory() && identity(reached) === identity(fs.lstatSync(expected, { bigint: true }))
    && spelled(fs.realpathSync.native(link)) === spelled(expected);
}

// An install folder that is a link counts only as another name of an inspected one. A link on the
// way may point only to a folder that was checked from the top: an inspected install folder or its
// host folder. So nothing outside is reached.
function aliasedRoot(base, root, roots, mayLookBelow) {
  const inspected = roots.filter((other) => other.collected);
  const checked = new Set(inspected.flatMap((other) => [other.directory, path.dirname(other.directory)]).map(spelled));
  try {
    let at = base;
    const holding = []; // the folders in which a link was read
    for (const part of [root.folder, 'skills']) {
      // Nothing is asked about below a folder that may not be looked below: on Windows a listing
      // can mark as a link what lstat shows as a folder.
      if (!mayLookBelow(at)) return null;
      const next = path.join(at, part);
      if (!fs.lstatSync(next).isSymbolicLink()) {
        at = next;
        continue;
      }
      holding.push(at);
      at = linkTarget(next);
      if (at === null || !checked.has(spelled(at))) return null;
    }
    const target = inspected.find((other) => other.listed && spelled(other.directory) === spelled(at));
    const same = target && mayLookBelow(target.directory) && folderIdentity(target.directory) === target.identity;
    // The system passes through those folders again when it follows the links.
    return same && holding.every(mayLookBelow) && leadsTo(root.directory, target.directory) ? target : null;
  } catch (error) {
    failureCode(error); // rethrows defects
    return null;
  }
}

// A link directly in an install folder counts only as another location of a skill folder that was
// inspected on its own and, by `holds`, is still that folder. Nothing is read through it, and a
// target outside is not touched.
function followLink(link, links, folders, roots, holds, mayLookBelow) {
  const holding = []; // the folders in which a link was read
  const read = (at) => {
    const folder = path.dirname(at);
    if (!mayLookBelow(folder)) return null;
    holding.push(folder);
    return linkTarget(at);
  };
  try {
    let target = read(link.path);
    const way = [target]; // every place the text of this link and those behind it names
    const seen = new Set([spelled(link.path)]);
    while (target !== null && links.has(spelled(target))) {
      if (seen.has(spelled(target)) || seen.size >= LINK_HOPS) return 'linkLoop';
      seen.add(spelled(target));
      target = read(links.get(spelled(target)));
      way.push(target);
    }
    if (target === null) return 'link';
    const found = folders.get(spelled(target));
    // The system passes through the folders of these links again when it follows them.
    if (found) {
      const same = holds(found, way) && holding.every(mayLookBelow);
      return same && leadsTo(link.path, found.directory) ? found : 'linkUnmatched';
    }
    const root = roots.find((other) => spelled(other.directory) === spelled(target) || isInside(other.directory, target));
    // A folder that could not be confirmed is not looked into again.
    if (!root?.collected) return root?.lost ? 'linkUnmatched' : 'linkOutside';
    return isPresent(root.directory, target, mayLookBelow) ? 'linkUnmatched' : 'linkBroken';
  } catch (error) {
    return { link: 'linkLoop', denied: 'denied', notFound: 'linkBroken' }[failureCode(error)] ?? 'link';
  }
}

// Why a folder that was read can no longer be taken for that folder, or null. The folders above
// are checked before it is asked about: below a redirected one, that would reach elsewhere.
function changedSince(root) {
  const refusal = folderRefusal(root.directory);
  if (refusal) return ['denied', 'limit', 'readError'].includes(refusal) ? refusal : 'changed';
  return folderIdentity(root.directory) === root.identity ? null : 'changed';
}

// Adds the locations that links give to inspected folders, without reading through any of them.
function resolveLinks(base, roots, chain) {
  // Each folder is checked once more before links are compared. Only one that is still the folder
  // read takes part; what was read from another stays an observation, without further locations
  // or a record.
  for (const root of roots.filter((other) => other.collected)) {
    const code = changedSince(root);
    if (!code) continue;
    Object.assign(root, { collected: false, lost: true, state: 'unknown' });
    root.gaps.push(gap(root.host, code));
  }
  for (const root of roots.filter((other) => other.lost)) {
    for (const found of root.units) found.unconfirmed = true;
  }
  const confirmed = roots.filter((other) => other.collected);
  // So is each skill folder that a link may lead to, and once more before one is followed: it has
  // to be the folder inspected, reached through the same folders. The listings above are read
  // again, as a folder may have become a reparse point that only a listing shows.
  chain.again();
  const stillThere = (found) => {
    if (found.unconfirmed) return false;
    if (chain.reaches(found.directory)) return true;
    replaced(roots.find((other) => other.host === found.locations[0].host), found); // where it was inspected
    return false;
  };
  chain.sweep(() => {
    for (const { units } of confirmed) units.filter((found) => found.reached).forEach(stillThere);
  });
  const { mayLookBelow } = chain;
  const aliases = new Map();
  for (const root of roots.filter((other) => other.state === 'link')) {
    const target = aliasedRoot(base, root, roots, mayLookBelow);
    if (target) aliases.set(root, target);
    root.state = target ? target.state : 'unknown';
    if (!target) root.gaps.push(gap(root.host, 'link'));
  }
  // The system follows a linked install folder on the way of a link, so that one is checked again
  // before the link is followed.
  const wayHolds = (way) => [...aliases].every(([root, target]) => (
    !way.some((at) => isInside(path.dirname(root.directory), at)) || aliasedRoot(base, root, roots, mayLookBelow) === target));
  // One that is no longer there stays known, so that a link to it is told apart from one to
  // somewhere else.
  const isSkillFolder = (unit) => unit.reached;
  const folders = new Map();
  for (const { units } of confirmed) {
    for (const found of units.filter(isSkillFolder)) folders.set(spelled(found.directory), found);
  }
  for (const [root, target] of aliases) {
    for (const found of target.units.filter(isSkillFolder)) {
      folders.set(spelled(path.join(root.directory, ...found.relative.split('/'))), found);
    }
  }
  const links = confirmed.flatMap((root) => root.links);
  const paths = new Map(links.map((link) => [spelled(link.path), link.path]));
  for (const [root, target] of aliases) {
    for (const link of target.links) paths.set(spelled(path.join(root.directory, link.name)), link.path);
  }
  for (const link of links) {
    const found = followLink(link, paths, folders, roots, (held, way) => stillThere(held) && wayHolds(way), mayLookBelow);
    if (typeof found === 'string') {
      const root = roots.find((other) => other.host === link.host);
      root.gaps.push(gap(place(link.host, link.name), found, 1));
      root.others.push(link.name);
    } else found.locations.push({ host: link.host, relative: link.name });
  }
  for (const [root, target] of aliases) {
    root.others.push(...target.others);
    for (const { units } of roots) {
      for (const found of units.filter((held) => !held.unconfirmed)) {
        for (const { host, relative } of [...found.locations]) {
          if (host === target.host) found.locations.push({ host: root.host, relative });
        }
      }
    }
  }
}

// Matches the records of the scope to the inspected folders by name and by recorded location.
function attribute(units, records, roots, gaps) {
  const items = [];
  const entries = records.entries ?? [];
  const recordedRoots = roots.filter((root) => RECORDED_HOSTS.has(root.host));
  const fullySeen = recordedRoots.every((root) => root.state === 'checked' || root.state === 'absent');
  const groups = new Map();
  for (const record of entries) {
    if (!groups.has(record.folder)) groups.set(record.folder, []);
    groups.get(record.folder).push(record);
  }
  const recordItem = (record, state) => {
    if (!record.complete) gaps.push(gap(`records:${record.name}`, 'incompleteRecord', 1));
    if (record.conflict) gaps.push(gap(`records:${record.name}`, 'sourceConflict', 1));
    items.push({ name: record.name, locations: [], state, source: record.source, revision: record.revision,
      sourceFindings: record.findings, scan: null });
  };
  const assign = (found, record) => {
    found.record = record;
    found.state = !record.complete ? 'unknown' : record.conflict ? 'conflict' : 'matched';
    if (!record.complete) gaps.push(gap(`records:${record.name}`, 'incompleteRecord', 1));
    if (record.conflict) gaps.push(gap(`records:${record.name}`, 'sourceConflict', 1));
  };
  // A record describes a folder only when the folder's manifest declares the recorded skill, and
  // only one in an install folder that is still the folder read.
  const identified = (found, record) => !found.unconfirmed && found.declared !== null && declares(found.declared, record);
  // Folders by their own name, and every name that something holds at a recorded location.
  const namedUnits = new Map();
  const held = new Set(recordedRoots.flatMap((root) => root.others.map(matchName)));
  for (const found of units) {
    for (const { host, relative } of found.locations) if (RECORDED_HOSTS.has(host)) held.add(matchName(relative));
    if (found.loose) continue;
    const name = matchName(found.name);
    if (!namedUnits.has(name)) namedUnits.set(name, []);
    namedUnits.get(name).push(found);
  }
  for (const [folder, group] of groups) {
    const named = namedUnits.get(folder) ?? [];
    const candidates = named.filter((found) => !found.container && found.locations.some(({ host, relative }) => (
      RECORDED_HOSTS.has(host) && matchName(relative) === folder)));
    for (const found of named) found.state = 'unknown'; // until a record is assigned
    if (group.length > 1) {
      for (const record of group) recordItem(record, 'unknown');
      gaps.push(gap(`records:${group[0].name}`, 'ambiguousRecord', group.length));
      continue;
    }
    const [record] = group;
    const digests = candidates.map((found) => found.scan.digest);
    const sameBytes = digests.every((digest) => digest !== null && digest === digests[0]);
    if (candidates.length === 1 || (candidates.length > 1 && record.copy && sameBytes)) {
      if (candidates.every((found) => identified(found, record))) {
        for (const found of candidates) assign(found, record);
        continue;
      }
      // The folders stay unattributed and keep their inspection; the record stays a claim.
      for (const found of candidates) {
        if (identified(found, record) || found.replaced) continue; // a replaced folder has its gap
        const unread = found.declared === null ? 'identityUnverified' : 'identityMismatch';
        const code = found.unconfirmed ? 'changed' : unread;
        gaps.push(gap(placesOf(found)[0], code, 1));
      }
      recordItem(record, 'unknown');
    } else if (candidates.length > 1) {
      // Separate copies of one name: which one the record means cannot be told.
      const state = digests.every(Boolean) && !sameBytes ? 'conflict' : 'unknown';
      for (const found of candidates) found.state = state;
      recordItem(record, state);
      gaps.push(gap(`records:${record.name}`, 'ambiguousRecord', 1));
    } else {
      const occupied = named.length > 0 || held.has(folder) || !fullySeen;
      recordItem(record, record.complete && !occupied ? 'recordOnly' : 'unknown');
    }
  }
  for (const found of units) found.state ??= records.entries === null ? 'unknown' : 'diskOnly';
  return items;
}

const hostOrder = (host) => HOSTS.findIndex(([name]) => name === host);

// The places of one unit, in host order.
function placesOf({ locations }) {
  const ordered = [...locations].sort((a, b) => hostOrder(a.host) - hostOrder(b.host) || byBytes(a.relative, b.relative));
  return [...new Set(ordered.map(({ host, relative }) => place(host, relative)))];
}

function unitItem(found) {
  const { name, state, record, scan } = found;
  const known = state === 'matched';
  return {
    name,
    locations: placesOf(found),
    state,
    source: known ? record.source : null,
    revision: known ? record.revision : null,
    sourceFindings: record?.findings ?? [],
    scan,
  };
}

// Common risk is the highest of the file results and the source findings.
function report(scope, roots, items, gaps) {
  const where = (item) => item.locations[0] ?? `records:${item.name}`;
  for (const item of items) {
    if (item.state !== 'matched') gaps.push(gap(where(item), STATE_GAPS[item.state], 1));
    else if (item.source === null) gaps.push(gap(where(item), 'unverifiedSource', 1));
    if (item.scan && item.scan.coverage !== 'complete') gaps.push(gap(where(item), 'partialScan', item.scan.gaps.length));
  }
  // Nothing to inspect is not a clean result; the roots tell absent folders from empty ones.
  if (items.length === 0 && gaps.length === 0) gaps.push(gap(null, 'noFiles', 0));
  const rows = new Map();
  for (const row of gaps.map((found) => ({ ...found, path: found.path === null ? null : redact(found.path) }))) {
    const key = JSON.stringify([row.path, row.code]);
    const known = rows.get(key);
    if (!known) rows.set(key, row);
    else known.count = known.count === null || row.count === null ? null : known.count + row.count;
  }
  const levels = items.flatMap((item) => [item.scan?.risk, ...item.sourceFindings.map((finding) => finding.level)]);
  const listed = [...rows.values()].sort((a, b) => byBytes(a.path ?? '', b.path ?? '') || byBytes(a.code, b.code));
  return withoutCredentials({
    scope,
    roots,
    items: items.sort((a, b) => byBytes(where(a), where(b))),
    gaps: listed,
    risk: levels.includes('danger') ? 'danger' : levels.includes('review') ? 'review' : 'none',
    coverage: listed.length === 0 ? 'complete' : items.some((item) => item.scan?.checkedFiles > 0) ? 'partial' : 'unavailable',
  });
}

// Only `{scope: 'project', root}` or `{scope: 'global'}`; nothing is searched for anything else.
function parseRequest(request) {
  if (!isObject(request)) return { scope: null, valid: false };
  const { scope, root } = request;
  if (scope !== 'project' && scope !== 'global') return { scope: null, valid: false };
  const allowed = scope === 'project' ? ['scope', 'root'] : ['scope'];
  const valid = Object.keys(request).every((key) => allowed.includes(key)) && (scope === 'global' || typeof root === 'string');
  return { scope, root, valid };
}

// Settings that move a host or the record file elsewhere. Those places are not searched.
function customLocations(home) {
  const moved = (variable, folder) => {
    const value = process.env[variable]?.trim();
    return Boolean(value) && spelled(path.resolve(value)) !== spelled(path.join(home, folder));
  };
  const gaps = [];
  if (moved('CLAUDE_CONFIG_DIR', '.claude')) gaps.push(gap('claude', 'customLocation'));
  if (moved('CODEX_HOME', '.codex')) gaps.push(gap('codex', 'customLocation'));
  if (process.env.XDG_STATE_HOME) gaps.push(gap('records', 'customLocation'));
  return gaps;
}

/**
 * Audits the skills of one project (`{scope: 'project', root}`, an absolute folder chosen by the
 * user) or of the user's home (`{scope: 'global'}`). Items keep the record's claim about their
 * source apart from the inspection of their files; `recordOnly` means no files were found at the
 * inspected locations.
 */
export function auditInstalled(request) {
  const { scope, root, valid } = parseRequest(request);
  if (!valid) return report(scope, [], [], [gap(null, 'invalidInput')]);
  const home = scope === 'global' ? os.homedir() : null;
  const base = home === null ? root : path.isAbsolute(home) ? path.resolve(home) : '';
  const refusal = folderRefusal(base);
  if (refusal) {
    const state = refusal === 'notFound' ? 'absent' : refusal === 'denied' ? 'denied' : 'unknown';
    return report(scope, HOSTS.map(([host]) => ({ host, state })), [], [gap(null, refusal)]);
  }
  const budget = createBudget();
  const chain = createChain(HOSTS.map(([, folder]) => path.join(base, folder, 'skills')));
  const roots = HOSTS.map((host) => inspectRoot(base, host, budget, chain));
  resolveLinks(base, roots, chain);
  const units = roots.flatMap((found) => found.units);
  for (const found of units) {
    found.declared = found.loose ? null : manifestName(found.files);
    found.scan = scanUnit(found);
    found.files = null;
  }
  const records = readRecords(base, RECORDS[scope]);
  const gaps = [...(scope === 'global' ? customLocations(base) : []), ...roots.flatMap((found) => found.gaps)];
  if (records.problem) gaps.push(gap('records', records.problem));
  const recorded = attribute(units, records, roots, gaps);
  const states = roots.map(({ host, state }) => ({ host, state }));
  return report(scope, states, [...units.map(unitItem), ...recorded], gaps);
}
