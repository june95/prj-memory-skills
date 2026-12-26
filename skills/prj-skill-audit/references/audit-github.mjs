// Reads one public GitHub repository at one commit for the skill audit, without installing or
// checking it out. This is the only audit module that opens a network connection; local and build
// input never import it. It sends unauthenticated HTTPS GET requests to api.github.com and
// raw.githubusercontent.com only, follows no redirect, ignores proxy settings of the environment,
// writes no file and runs nothing it receives. Response bytes are held only for the request.
import { createHash } from 'node:crypto';
import https from 'node:https';
import { LIMITS, inventoryFromEntries } from './audit-core.mjs';
import { evaluate } from './audit-rules.mjs';

const API_HOST = 'api.github.com';
const RAW_HOST = 'raw.githubusercontent.com';
const API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'Accept-Encoding': 'identity',
  'User-Agent': 'skill-audit',
  'X-GitHub-Api-Version': '2022-11-28',
};
const RAW_HEADERS = { 'Accept-Encoding': 'identity', 'User-Agent': 'skill-audit' };
const REQUEST_MS = 15_000;
const AUDIT_MS = 180_000;
const METADATA_BYTES = 16 * 1024 * 1024; // all body bytes from the API in one audit
const REFUSAL_BYTES = 64 * 1024; // the wording of one 403 answer
const CONCURRENCY = 4;

const URL_PREFIX = 'https://github.com/';
const REPOSITORY = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
// A short commit id, which git allows from 4 hex digits on, also as the end of a `git describe`
// name. The service may answer either with a commit although no branch or tag has that name.
const SHORT_SHA = /^(?:[0-9a-f]{4,39}|[0-9a-f]{41,63})$|-g[0-9a-f]{4,}$/i;
const QUALIFIED_REF = /^(?:refs\/)?(?:heads|tags)\//;
const UNSAFE = /[\p{Cc}\p{Cs}]/u;
// Characters git refuses in ref names, and `%`, which could pass for an encoded separator.
const REF_REFUSED = /[ ~^:?*[\\%]/;
const LFS_POINTER = /^version https:\/\/(?:git-lfs|hawser)\.github\.com\/spec\//;
const NO_BYTES = new Uint8Array(0);

const gap = (code, path = null, count = null) => ({ path, code, count });
const isObjectId = (value) => typeof value === 'string' && OBJECT_ID.test(value);
// A `/`-separated path whose parts cannot leave their folder in a URL.
const isTreePath = (value) => value.split('/').every((part) => part !== '' && part !== '.' && part !== '..'
  && !part.includes('\\') && !UNSAFE.test(part));
// The spellings a case-insensitive or normalizing file system takes for one name, folded the way
// the shared inventory folds them.
const fold = (name) => name.normalize('NFC').toUpperCase().toLowerCase().normalize('NFC');
// A name the shared inventory accepts, by its own rule.
const WINDOWS_DEVICES = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i;
const isAccepted = (name) => name !== '' && name !== '.' && name !== '..' && !UNSAFE.test(name)
  && !/[\\/:]/.test(name) && !/[. ]$/.test(name) && !WINDOWS_DEVICES.test(name.split('.')[0].trimEnd());

// The leading names of a path that the inventory accepts, within its limit on a path.
function acceptedPart(full) {
  let end = -1;
  for (const name of full.split('/')) {
    // The length first, as the inventory does: the checks of a name are for short ones.
    if (end + 1 + name.length > LIMITS.pathLength || !isAccepted(name)) break;
    end += 1 + name.length;
  }
  return full.slice(0, Math.max(end, 0));
}

function parseRepository(value) {
  if (typeof value !== 'string') return null;
  let text = value.startsWith(URL_PREFIX) ? value.slice(URL_PREFIX.length) : value;
  if (text.endsWith('/')) text = text.slice(0, -1);
  if (text.toLowerCase().endsWith('.git')) text = text.slice(0, -4);
  const match = REPOSITORY.exec(text);
  if (!match) return null;
  const [, owner, name] = match;
  return name === '.' || name === '..' || name.toLowerCase().endsWith('.git') ? null : { owner, name };
}

/** One branch or tag name, or a commit id, by the rules of git ref names. */
function isRef(value) {
  return typeof value === 'string' && value !== '' && value.length <= 255 && value !== '@'
    && !UNSAFE.test(value) && !REF_REFUSED.test(value) && !value.includes('..') && !value.includes('@{')
    && !value.endsWith('.')
    && value.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

// A ref the user names: a full commit id, or a branch or tag that is not read as something else.
// `heads/<name>` or `tags/<name>` names one that looks like a commit id or is called HEAD; other
// `refs/` names are neither a branch nor a tag.
const isRequestedRef = (value) => isRef(value)
  && (QUALIFIED_REF.test(value) || (value !== 'HEAD' && !value.startsWith('refs/') && !SHORT_SHA.test(value)));

function parseSubdir(value) {
  if (typeof value !== 'string' || value.length > LIMITS.pathLength) return null;
  if (value === '') return '';
  const folder = value.endsWith('/') ? value.slice(0, -1) : value;
  return folder !== '' && isTreePath(folder) ? folder : null;
}

// Refused before anything is sent: any other key, form or character.
function parseRequest(request) {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) return null;
  if (Object.keys(request).some((key) => !['repository', 'ref', 'subdir'].includes(key))) return null;
  const repository = parseRepository(request.repository);
  const subdir = request.subdir === undefined ? '' : parseSubdir(request.subdir);
  if (!repository || subdir === null || !(request.ref === undefined || isRequestedRef(request.ref))) return null;
  return { ...repository, ref: request.ref, subdir };
}

function openSession() {
  // `proxyEnv: null` keeps proxy addresses, and credentials in them, out of these requests.
  const agent = new https.Agent({ keepAlive: true, maxSockets: CONCURRENCY, rejectUnauthorized: true, proxyEnv: null });
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), AUDIT_MS);
  const close = () => {
    clearTimeout(timer);
    agent.destroy();
  };
  // What may still arrive from the API and from the file host.
  return { agent, signal: deadline.signal, metadata: { left: METADATA_BYTES }, content: { left: LIMITS.totalBytes }, close };
}

// The body of one answer, held only while it stays within `cap` bytes. Every byte that arrives is
// charged to the shared budget, also when the answer is then dropped. Nothing is taken of a body
// once that budget is spent, or of one that says it holds more than is left.
function readBody(response, cap, budget, done) {
  const length = Number(response.headers['content-length']); // NaN without the header
  if (length > cap) {
    done({ code: 'oversize' });
    return;
  }
  if (length !== 0 && (budget.left <= 0 || length > budget.left)) {
    done({ code: 'exhausted' });
    return;
  }
  const chunks = [];
  let size = 0;
  response.on('data', (chunk) => {
    size += chunk.length;
    budget.left -= chunk.length;
    if (budget.left < 0) done({ code: 'exhausted' });
    else if (size > cap) done({ code: 'oversize' });
    else chunks.push(chunk);
  });
  response.on('end', () => done(response.complete ? { bytes: Buffer.concat(chunks) } : { code: 'remoteError' }));
  response.on('error', () => done({ code: 'remoteError' }));
  response.on('close', () => done({ code: 'remoteError' }));
}

function refusalCode(status, headers) {
  if (status >= 300 && status < 400) return 'redirect';
  if (status === 429 || (status === 403 && (headers['x-ratelimit-remaining'] === '0' || headers['retry-after'] !== undefined))) {
    return 'rateLimited';
  }
  if (status === 401 || status === 403 || status === 404 || status === 422) return 'privateOrMissing';
  return status === 409 ? 'noFiles' : 'remoteError'; // 409: a repository with no commit
}

// One GET of at most `cap` body bytes. It never follows a redirect and never retries, and any
// failure closes the connection, so nothing more of a refused answer is read.
function get(session, host, target, cap) {
  const budget = host === API_HOST ? session.metadata : session.content;
  return new Promise((resolve) => {
    if (session.signal.aborted) {
      resolve({ code: 'timeout' });
      return;
    }
    let settled = false;
    let request;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.signal.removeEventListener('abort', expire);
      if (result.code) request.destroy();
      resolve(result);
    };
    const expire = () => finish({ code: 'timeout' });
    request = https.request({
      protocol: 'https:', hostname: host, port: 443, method: 'GET', path: target,
      headers: { ...(host === API_HOST ? API_HEADERS : RAW_HEADERS) },
      agent: session.agent, rejectUnauthorized: true,
    }, (response) => {
      const status = response.statusCode;
      const encoding = response.headers['content-encoding'];
      if (status === 200 && (encoding === undefined || encoding === 'identity')) {
        readBody(response, cap, budget, finish);
      } else if (status === 403 && refusalCode(status, response.headers) !== 'rateLimited') {
        // A secondary rate limit can come with no header that says so, so the wording is read. A
        // wording that cannot be read in full keeps its own reason.
        readBody(response, REFUSAL_BYTES, budget, (body) => {
          if (body.code) finish({ code: body.code === 'oversize' ? 'limit' : body.code });
          else finish({ code: /rate limit/i.test(body.bytes.toString('utf8')) ? 'rateLimited' : 'privateOrMissing' });
        });
      } else {
        finish({ code: status === 200 ? 'remoteError' : refusalCode(status, response.headers) });
      }
    });
    timer = setTimeout(expire, REQUEST_MS);
    session.signal.addEventListener('abort', expire, { once: true });
    request.on('error', () => finish({ code: 'remoteError' }));
    request.end();
  });
}

// One JSON value from the API, at most as large as its budget still allows. Nothing is asked for
// once that budget is spent.
async function getJson(session, target) {
  if (session.metadata.left <= 0) return { code: 'limit' };
  const result = await get(session, API_HOST, target, session.metadata.left);
  if (result.code) return { code: result.code === 'oversize' || result.code === 'exhausted' ? 'limit' : result.code };
  try {
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result.bytes)) };
  } catch {
    return { code: 'remoteError' };
  }
}

// Only a repository that the answer itself calls public, under the requested name, is read.
function checkRepository(value, requested) {
  if (typeof value?.full_name !== 'string' || typeof value.private !== 'boolean') return { code: 'remoteError' };
  if (value.private || (value.visibility !== undefined && value.visibility !== 'public')) return { code: 'privateOrMissing' };
  // The name goes into later URLs; a non-ASCII look-alike must not pass the case-blind match.
  if (!REPOSITORY.test(value.full_name) || value.full_name.toLowerCase() !== requested.toLowerCase()) return { code: 'remoteError' };
  return { repository: value.full_name, branch: value.default_branch };
}

// Why a listed selection, or a folder above it, is not a plain folder.
const folderCode = (mode, type) => (mode === '120000' ? 'link' : type === 'commit' ? 'unsupportedEntry'
  : type === 'blob' ? 'invalidInput' : 'remoteError');

// Whether an entry outside the selected folder takes the name of it, or of a folder above it, in
// another spelling (`folded`), which a file system that ignores case treats as the same. A folder
// above matters only when something other than a folder takes its name.
function isRivalSpelling(at, type, subdir, folded) {
  const parts = at.split('/', folded.length);
  const spelled = parts.join('/');
  return (parts.length === folded.length || type !== 'tree')
    && spelled !== subdir && !subdir.startsWith(`${spelled}/`)
    && parts.every((part, i) => fold(part) === folded[i]);
}

// Whether one of the sorted names lies below `name`, at any depth. Those that do stand together,
// starting where `name/` would be sorted in.
function hasBelow(sorted, name) {
  const below = `${name}/`;
  let first = 0;
  for (let end = sorted.length; first < end;) {
    const middle = (first + end) >> 1;
    if (sorted[middle] < below) first = middle + 1;
    else end = middle;
  }
  return sorted[first]?.startsWith(below) === true;
}

// Whether the path, or a folder on it, is one of the clashing names.
function isClashing(name, clashes) {
  for (let end = name.indexOf('/'); end >= 0; end = name.indexOf('/', end + 1)) {
    if (clashes.has(name.slice(0, end))) return true;
  }
  return clashes.has(name);
}

/**
 * Which listed entries are files of the selected folder, keyed from that folder, and why the
 * others are left out. Clashing names and the shared limits apply before anything is downloaded.
 */
function planFiles({ tree: items, truncated }, subdir, idLength) {
  const prefix = subdir === '' ? '' : `${subdir}/`;
  const folded = subdir === '' ? [] : subdir.split('/').map(fold);
  const omitted = []; // one row for each selected path that is not read
  const files = [];
  let selected = 0;
  let unreadable = 0; // entries without a usable path
  let unsafe = 0; // paths that could leave their folder
  let rivals = 0; // entries in other spellings of the selected folder
  let manifest = false;
  let found = subdir === '';
  let blocked = null;
  const plain = new Set(); // the selected folder and those above it that are listed as folders
  const folders = new Set(); // the plain folders listed inside the selected one
  const others = new Set(); // what is listed there as anything but a plain folder
  const parents = new Set(); // the folders that listed entries lie in
  const conflicts = new Set(); // paths that are listed as two things
  const listed = []; // every name of the selection, whether or not it can be read
  const refused = new Set(); // the names the inventory does not accept
  const above = new Set(); // the folders it does accept on the way to those
  for (const item of items) {
    const { path: at, mode, type, sha, size } = item ?? {};
    if (typeof at !== 'string') {
      unreadable += 1;
      continue;
    }
    // The selected folder and every folder above it must be listed once, as plain folders.
    if (subdir !== '' && (at === subdir || subdir.startsWith(`${at}/`))) {
      found ||= at === subdir;
      if (type !== 'tree' || mode !== '040000') blocked = folderCode(mode, type);
      else if (plain.has(at)) blocked ??= 'collision';
      else plain.add(at);
      continue;
    }
    if (!at.startsWith(prefix)) {
      if (isRivalSpelling(at, type, subdir, folded)) rivals += 1;
      continue;
    }
    found = true;
    selected += 1;
    const name = at.slice(prefix.length);
    const safe = isTreePath(name);
    const regular = type === 'blob' && (mode === '100644' || mode === '100755');
    manifest ||= safe && regular && (name === 'SKILL.md' || name.endsWith('/SKILL.md'));
    // Past the entry limit nothing can be compared, so only the reasons are still collected.
    if (selected > LIMITS.entries) continue;
    listed.push(name);
    const part = acceptedPart(name);
    if (part !== name) {
      refused.add(name);
      if (part !== '') above.add(part);
    }
    const folder = type === 'tree' && mode === '040000';
    if (safe) {
      if (folders.has(name) || others.has(name)) conflicts.add(name);
      (folder ? folders : others).add(name);
      if (name.includes('/')) parents.add(name.slice(0, name.lastIndexOf('/')));
    }
    if (folder) continue;
    if (!safe) unsafe += 1;
    else if (mode === '120000') omitted.push(gap('link', name, 1));
    else if (!regular) omitted.push(gap('unsupportedEntry', name, 1));
    else if (!isObjectId(sha) || sha.length !== idLength || !Number.isSafeInteger(size) || size < 0) {
      omitted.push(gap('remoteError', name, 1));
    } else if (name.length > LIMITS.pathLength || name.split('/').length > LIMITS.depth || size > LIMITS.fileBytes) {
      omitted.push(gap('limit', name, 1));
    } else files.push({ path: name, source: at, sha, size });
  }

  // A complete listing with an entry but without a folder it lies in contradicts itself. Past the
  // entry limit not every folder is kept, and nothing is read anyway.
  const orphaned = !truncated && selected <= LIMITS.entries && [...parents].some((parent) => !folders.has(parent));
  if (orphaned || (selected > 0 && plain.size < folded.length)) blocked ??= 'remoteError';
  const reasons = [];
  if (unreadable > 0) reasons.push(gap('remoteError', null, unreadable));
  if (unsafe > 0) reasons.push(gap('invalidInput', null, unsafe));
  if (found && rivals > 0) reasons.push(gap('collision', null, rivals));
  // A cut listing is never a success, and what it lacks is not asserted to be absent.
  if (truncated) reasons.push(gap('truncatedTree'));
  else {
    if (!found && blocked === null) reasons.push(gap('notFound'));
    // Without a SKILL.md the selection is not a skill, so it is never reported as a clean one.
    if (!manifest || blocked !== null) reasons.push(gap('notSkillTarget', null, 0));
  }
  if (blocked !== null) return { files: [], gaps: [gap(blocked), ...reasons] };
  // Too many to compare in full: which of them would fit depends on their order.
  if (selected > LIMITS.entries) return { files: [], gaps: [gap('limit'), ...reasons] };

  // A path listed twice, or listed as no folder while entries lie below it, clashes with itself. A
  // cut listing can lack the folders in between, so the names are searched at every depth.
  listed.sort();
  for (const name of others) if (hasBelow(listed, name)) conflicts.add(name);
  // Clashing names are found over the whole selection before any limit applies, as for a local
  // copy: the shared inventory compares the names here, without content. Folders take part under
  // their own names. The inventory passes over a path it does not accept and with it the folders
  // on that path, so the folders above the rejected name take part by themselves, as a cut listing
  // may show them nowhere else. Each entry gives one row at most, within the limit on rows.
  const named = [...omitted, ...Array.from(folders, (path) => gap('folder', path))]
    .filter((row) => !refused.has(row.path))
    .concat(Array.from(above, (path) => gap('folder', path)));
  const collisions = [
    ...Array.from(conflicts, (path) => gap('collision', path)),
    ...inventoryFromEntries(files.map(({ path }) => ({ path, bytes: NO_BYTES })), named)
      .gaps.filter((row) => row.code === 'collision'),
  ];
  const clashes = new Set(collisions.map((row) => row.path));
  const readable = files.filter((file) => !isClashing(file.path, clashes));
  // The files of the common limits are taken in the order the inventory counts them.
  readable.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  let room = LIMITS.totalBytes;
  let kept = 0;
  while (kept < readable.length && kept < LIMITS.files && readable[kept].size <= room) room -= readable[kept++].size;
  if (kept < readable.length) reasons.push(gap('limit', readable[kept].path, readable.length - kept));
  return { files: readable.slice(0, kept), gaps: [...omitted, ...collisions, ...reasons] };
}

const blobId = (bytes, length) => createHash(length === 64 ? 'sha256' : 'sha1')
  .update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

function contentGap(bytes, file) {
  if (bytes.length !== file.size || blobId(bytes, file.sha.length) !== file.sha) return 'blobMismatch';
  // A pointer is not the file a Git LFS checkout would hold, so it is not inspected as one.
  return LFS_POINTER.test(bytes.toString('latin1', 0, 64)) ? 'unsupportedEntry' : null;
}

// Downloads the planned files of the pinned commit, a few at a time. A rate limit, a spent byte
// budget or the audit deadline ends further requests; the files never asked for are counted
// together.
async function fetchFiles(session, repository, commit, files) {
  const entries = [];
  const gaps = [];
  let next = 0;
  let halted = null;
  async function worker() {
    while (next < files.length && halted === null) {
      // A spent budget asks for no file that has content.
      if (files[next].size > 0 && session.content.left <= 0) {
        halted = 'limit';
        break;
      }
      const file = files[next++];
      const target = `/${repository}/${commit}/${file.source.split('/').map(encodeURIComponent).join('/')}`;
      const result = await get(session, RAW_HOST, target, file.size);
      // A body longer than the listed size is not the listed blob.
      const code = result.code === 'oversize' ? 'blobMismatch' : result.code === 'exhausted' ? 'limit'
        : result.code ?? contentGap(result.bytes, file);
      if (code) gaps.push(gap(code, file.path, 1));
      else entries.push({ path: file.path, bytes: result.bytes });
      if (session.signal.aborted) halted ??= 'timeout';
      else if (result.code === 'exhausted') halted ??= 'limit';
      else if (code === 'rateLimited') halted ??= code;
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (next < files.length) gaps.push(gap(halted, null, files.length - next));
  return { entries, gaps };
}

// The inventory reads the content. The rows about names and transfers are added to its result, so
// that the limit on the rows of one input cannot replace many of them with one.
function report(repository, commit, subdir, entries, gaps, source) {
  const inventory = inventoryFromEntries(entries, []);
  const rows = [...gaps, ...inventory.gaps.filter((row) => row.code !== 'noFiles')];
  return { repository, commit, subdir, scan: evaluate({ ...inventory, gaps: rows }, source) };
}

async function collect(session, { owner, name, ref, subdir }) {
  const requested = `${owner}/${name}`;
  let repository = null;
  let commit = null;
  // What the source itself is known for is reported even when nothing could be read.
  const stop = (code) => report(repository, commit, subdir, [], [gap(code)], repository ?? requested);

  const meta = await getJson(session, `/repos/${requested}`);
  if (meta.code) return stop(meta.code);
  const checked = checkRepository(meta.value, requested);
  if (checked.code) return stop(checked.code);
  repository = checked.repository;

  // `heads/` keeps a tag of the same name from standing in for the default branch.
  const wanted = ref ?? (isRef(checked.branch) ? `heads/${checked.branch}` : null);
  if (wanted === null) return stop('remoteError');
  const head = await getJson(session, `/repos/${repository}/commits/${encodeURIComponent(wanted)}?per_page=1`);
  if (head.code) return stop(head.code);
  const sha = head.value?.sha;
  const tree = head.value?.commit?.tree?.sha;
  if (!isObjectId(sha) || !isObjectId(tree) || tree.length !== sha.length) return stop('remoteError');
  // A requested commit id must be the commit that answers.
  if (ref !== undefined && FULL_SHA.test(ref) && ref.toLowerCase() !== sha) return stop('remoteError');
  commit = sha;

  const listing = await getJson(session, `/repos/${repository}/git/trees/${tree}?recursive=1`);
  if (listing.code) return stop(listing.code);
  const { value } = listing;
  if (value?.sha !== tree || !Array.isArray(value.tree) || typeof value.truncated !== 'boolean') return stop('remoteError');

  const plan = planFiles(value, subdir, commit.length);
  const fetched = await fetchFiles(session, repository, commit, plan.files);
  return report(repository, commit, subdir, fetched.entries, [...plan.gaps, ...fetched.gaps], repository);
}

/**
 * Audits one public GitHub repository at one commit. `repository` is `owner/repo` or its exact
 * `https://github.com/` address and `ref` one branch, tag or full commit id (the default branch
 * without it). A branch or tag called HEAD, or one that reads as a short commit id, is named as
 * `heads/<name>` or `tags/<name>`. `subdir` is one folder whose files are keyed from it, like a
 * local copy of it.
 *
 * The result holds for `commit` only: another commit or other files need a new audit. A request
 * outside this grammar sends nothing; other failures are gaps of the returned scan, which keeps
 * what was already found. `repository` and `commit` stay null until the service confirms them.
 *
 * @param {{repository: string, ref?: string, subdir?: string}} request
 * @returns {Promise<{repository: string|null, commit: string|null, subdir: string, scan: object}>}
 */
export async function auditGitHub(request) {
  const input = parseRequest(request);
  if (input === null) return report(null, null, '', [], [gap('invalidInput')], null);
  const session = openSession();
  try {
    return await collect(session, input);
  } finally {
    session.close();
  }
}
