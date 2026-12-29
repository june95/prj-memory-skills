// GitHub input contract of the skill audit: one public repository read at one commit. A fake in
// this file answers every request and logs it, so the transport code runs without a network. No
// real host, account or sample is used; local copies live in one private temporary folder.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, describe, mock, test } from 'node:test';

import { RULESET, auditLocal } from '../.agents/skills/skill-audit/references/audit-rules.mjs';
import { ownedTemp } from './helpers/owned-temp.mjs';

// Any real request, connection or name lookup fails the run: only the fake may answer. One
// loopback test restores sockets and the lookup of 127.0.0.1 for its own local server.
const realNetwork = [];
const refuse = (what) => () => {
  realNetwork.push(what);
  throw new Error(`real network: ${what}`);
};
const connectSocket = net.Socket.prototype.connect;
const lookupName = dns.lookup;
mock.method(net.Socket.prototype, 'connect', refuse('connect'));
mock.method(dns, 'lookup', refuse('lookup'));
mock.method(https, 'request', refuse('request'));
mock.method(https, 'get', refuse('get'));
const { auditGitHub } = await import('../.agents/skills/skill-audit/references/audit-github.mjs');
afterEach(() => assert.deepEqual(realNetwork, []));

const area = ownedTemp(path.join(fs.realpathSync.native(os.tmpdir()), 'skill-audit-github-'));
after(() => fs.rmSync(area, { recursive: true, force: true }));

const API = 'api.github.com';
const RAW = 'raw.githubusercontent.com';
const EVIL = 'https://evil.example.test';
const MiB = 1024 * 1024;

const sha1 = (value) => createHash('sha1').update(value).digest('hex');
const blobId = (content) => sha1(Buffer.concat([Buffer.from(`blob ${content.length}\0`), content]));
const json = (value, extra) => ({ status: 200, body: Buffer.from(JSON.stringify(value)), ...extra });
const status = (code, headers = {}, body = '') => ({ status: code, headers, body: Buffer.from(body) });

// A header-only image: enough to be flagged as a bundled executable, with nothing to run.
function peImage() {
  const bytes = Buffer.alloc(0x100);
  bytes.write('MZ', 0);
  bytes.writeUInt32LE(0x40, 0x3c);
  bytes.write('PE\0\0', 0x40);
  return bytes;
}

const DEMO = {
  'README.md': '# Demo skills\n',
  'skills/demo/SKILL.md': '# Demo\n\nReads the build log.\n',
  'skills/demo/tool.bin': peImage(),
  'skills/demo/scripts/list.sh': { mode: '100755', content: Buffer.from('#!/bin/sh\nls\n') },
  'skills/demo/read me #1.md': 'notes\n',
  'skills/demo/설명.md': '설명\n',
  'skills/demo-extra/SKILL.md': '# Extra\n',
  'skills/demo-extra/other.bin': peImage(),
};

/** One commit: files by path, each a string, a Buffer or tree entry fields with `content`. */
function commitOf(files, label = 'a') {
  const folders = new Set();
  const tree = [];
  const contents = new Map();
  for (const [name, spec] of Object.entries(files)) {
    const parts = name.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) folders.add(parts.slice(0, depth).join('/'));
    const item = typeof spec === 'string' || Buffer.isBuffer(spec) ? { content: Buffer.from(spec) } : spec;
    const content = item.content ?? Buffer.alloc(0);
    // The url fields point elsewhere on purpose: the audit must build its own addresses.
    tree.push({
      path: name, mode: item.mode ?? '100644', type: item.type ?? 'blob',
      sha: item.sha ?? blobId(content), size: item.size ?? content.length, url: `${EVIL}/blob`,
    });
    contents.set(name, content);
  }
  for (const folder of folders) tree.push({ path: folder, mode: '040000', type: 'tree', sha: sha1(`tree ${folder}`), url: `${EVIL}/tree` });
  return { sha: sha1(`commit ${label}`), tree: { sha: sha1(`root ${label}`), entries: tree }, contents };
}

function respond(reply, release) {
  const chunks = reply.chunks ?? (reply.body?.length ? [reply.body] : []);
  const iterator = chunks[Symbol.iterator]();
  let sent = 0;
  const stream = new Readable({
    read() {
      const next = iterator.next();
      if (!next.done) {
        sent += next.value.length;
        this.push(next.value);
        return;
      }
      if (reply.hang === 'body') return;
      if (reply.abort) {
        this.destroy(reply.abort === 'silent' ? undefined : new Error('aborted'));
        return;
      }
      stream.complete = !reply.incomplete;
      this.push(null);
      release();
    },
  });
  stream.statusCode = reply.status ?? 200;
  stream.headers = reply.headers ?? {};
  stream.complete = false;
  stream.once('close', release);
  Object.defineProperty(stream, 'sent', { get: () => sent });
  return stream;
}

/**
 * The fake service. It knows only the four requests the audit may send; `override` may replace
 * one answer, and every request is kept with the options it was sent with.
 */
function github({ owner = 'acme', name = 'demo-skills', head = commitOf(DEMO), commits = [], refs = {}, meta = {}, override = () => undefined }) {
  const server = { head, requests: [], active: 0, peak: 0 };
  const base = `/repos/${owner}/${name}`;
  const known = () => [server.head, head, ...commits];
  const reply = (host, target) => {
    if (host === API && target.toLowerCase() === base.toLowerCase()) {
      return json({ full_name: `${owner}/${name}`, private: false, visibility: 'public', default_branch: 'main', ...meta });
    }
    if (host === API && target.startsWith(`${base}/commits/`) && target.endsWith('?per_page=1')) {
      const ref = decodeURIComponent(target.slice(`${base}/commits/`.length, -'?per_page=1'.length));
      const commit = ref === 'heads/main' || ref === `heads/${meta.default_branch}` ? server.head
        : refs[ref] ?? known().find((item) => item.sha === ref.toLowerCase());
      if (!commit) return status(422, {}, '{"message":"No commit found"}');
      return json({ sha: commit.sha, url: `${EVIL}/commit`, commit: { tree: { sha: commit.tree.sha, url: `${EVIL}/tree` } } });
    }
    if (host === API && target.startsWith(`${base}/git/trees/`) && target.endsWith('?recursive=1')) {
      const sha = target.slice(`${base}/git/trees/`.length, -'?recursive=1'.length);
      const commit = known().find((item) => item.tree.sha === sha);
      if (commit) return json({ sha, truncated: false, tree: commit.tree.entries });
    }
    if (host === RAW && target.startsWith(`/${owner}/${name}/`)) {
      const [ref, ...parts] = target.slice(`/${owner}/${name}/`.length).split('/');
      // A request by branch name would get the moved branch, so the difference would show.
      const commit = known().find((item) => item.sha === ref) ?? server.head;
      const content = commit.contents.get(parts.map(decodeURIComponent).join('/'));
      return content === undefined ? status(404) : { status: 200, body: content };
    }
    return status(599);
  };
  server.request = (options, onResponse) => {
    const entry = { host: options.hostname, target: options.path, options };
    server.requests.push(entry);
    const handle = new EventEmitter();
    let open = true;
    const release = () => {
      if (open) server.active -= 1;
      open = false;
    };
    server.active += 1;
    server.peak = Math.max(server.peak, server.active);
    handle.destroy = () => {
      handle.destroyed = true;
      release();
      entry.response?.destroy();
    };
    handle.end = () => {
      const answer = override(entry, server) ?? reply(entry.host, entry.target);
      const deliver = () => {
        if (handle.destroyed) return;
        if (answer.error) {
          handle.emit('error', new Error('socket hang up'));
          return;
        }
        entry.response = respond(answer, release);
        onResponse(entry.response);
      };
      if (answer.delay) setTimeout(deliver, answer.delay);
      else if (answer.hang !== 'headers') setImmediate(deliver);
      return handle;
    };
    entry.handle = handle;
    return handle;
  };
  return server;
}

function audit(t, server, request = { repository: 'acme/demo-skills' }) {
  t.mock.method(https, 'request', server.request);
  return auditGitHub(request);
}

const urls = (server) => server.requests.map((entry) => `${entry.host}${entry.target}`);
const rawFiles = (server) => server.requests.filter((entry) => entry.host === RAW)
  .map((entry) => entry.target.split('/').slice(4).map(decodeURIComponent).join('/')).sort();
const gaps = (result) => result.scan.gaps.map((row) => [row.code, row.path, row.count]);
const findings = (result) => result.scan.findings.map((row) => `${row.ruleId} ${row.path}`);
const rawOf = (name, reply) => (entry) => (entry.host === RAW && entry.target.endsWith(`/${name}`) ? reply : undefined);
const apiOf = (part, reply) => (entry) => (entry.host === API && entry.target.includes(part) ? reply : undefined);
const turns = async (count = 30) => {
  for (let i = 0; i < count; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

let copies = 0;
function localCopy(files) {
  const root = path.join(area, `copy-${++copies}`);
  fs.mkdirSync(root);
  for (const [name, spec] of Object.entries(files)) {
    const target = path.join(root, ...name.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof spec === 'string' || Buffer.isBuffer(spec) ? spec : spec.content);
  }
  return root;
}

const rejected = { repository: null, commit: null, subdir: '', coverage: 'unavailable', gaps: [['invalidInput', null, null]] };
const summary = (result) => ({
  repository: result.repository, commit: result.commit, subdir: result.subdir,
  coverage: result.scan.coverage, gaps: gaps(result),
});

describe('AC1 input grammar and sources that need permission', () => {
  test('owner/repo and the exact github.com address are accepted and normalized', async (t) => {
    for (const repository of [
      'acme/demo-skills', 'acme/demo-skills/', 'acme/demo-skills.git', 'https://github.com/acme/demo-skills',
      'https://github.com/Acme/Demo-Skills.git/',
    ]) {
      const server = github({});
      const result = await audit(t, server, { repository });
      assert.equal(result.repository, 'acme/demo-skills', repository);
      assert.equal(result.scan.coverage, 'complete', repository);
      assert.equal(server.requests[0].host, API);
      assert.equal(server.requests[0].target.toLowerCase(), '/repos/acme/demo-skills', repository);
    }
  });

  test('any other spelling of a repository is refused before a request is sent', async (t) => {
    const server = github({});
    for (const repository of [
      'http://github.com/acme/demo-skills', 'HTTPS://GitHub.com/acme/demo-skills', 'https://github.com:443/acme/demo-skills',
      'https://user:pw@github.com/acme/demo-skills', 'https://github.com/acme/demo-skills?tab=1',
      'https://github.com/acme/demo-skills#readme', 'https://github.com/acme/demo-skills/tree/main',
      'https://evil.example.test/acme/demo-skills', 'https://github.com.evil.example.test/acme/demo-skills',
      'https://github.com@evil.example.test/acme/demo-skills', '//github.com/acme/demo-skills',
      'github.com/acme/demo-skills', 'git@github.com:acme/demo-skills.git', 'ssh://git@github.com/acme/demo-skills',
      'https://api.github.com/repos/acme/demo-skills', 'acme', 'acme/', '/acme/demo-skills', 'acme//demo-skills',
      'acme/demo-skills//', 'acme/../demo-skills', 'acme/demo-skills/../other', 'acme/..', 'acme/.', 'acme/.git',
      'acme/demo-skills.git.git', 'acme/%2e%2e', 'acme%2Fdemo-skills', 'acme\\demo-skills', 'acme/demo skills',
      ' acme/demo-skills', 'acme/demo-skills ', 'acme/demo-skills\n', 'acme/demo:skills', '-acme/demo-skills',
      'a_b/demo', `${'a'.repeat(40)}/demo`, `acme/${'a'.repeat(101)}`, '', 42, null, undefined,
      ['acme/demo-skills'],
    ]) {
      assert.deepEqual(summary(await audit(t, server, { repository })), rejected, JSON.stringify(repository));
    }
    assert.deepEqual(server.requests, []);
  });

  test('a ref or folder that could leave the chosen tree, and unknown fields, send nothing', async (t) => {
    const server = github({});
    const repository = 'acme/demo-skills';
    const refs = [
      '', '..', 'a..b', '../main', 'a b', 'a~1', 'a^', 'a:b', 'a?b', 'a*', 'a[b]', 'a\\b', 'a%2Fb', '@', 'a@{u}',
      '/main', 'main/', 'a//b', '.hidden', 'a/.b', 'main.lock', 'main.', 'a\u0007', 'x'.repeat(256), 7, null,
    ];
    const subdirs = ['/', '/skills', '..', 'skills/../..', 'skills//demo', 'skills/.', 'skills\\demo', 'skills\u0000', 7, null];
    for (const request of [
      ...refs.map((ref) => ({ repository, ref })), ...subdirs.map((subdir) => ({ repository, subdir })),
      { repository, path: 'skills/demo' }, { repository, token: 'synthetic' }, null, 'acme/demo-skills', [repository],
    ]) {
      assert.deepEqual(summary(await audit(t, server, request)), rejected, JSON.stringify(request));
    }
    assert.deepEqual(server.requests, []);
  });

  test('a ref that reads as a short commit id, or HEAD, is refused before a request is sent', async (t) => {
    const commit = commitOf(DEMO);
    // The service would answer such a ref with a commit although no branch or tag has that name.
    const override = apiOf('/commits/', json({ sha: commit.sha, commit: { tree: { sha: commit.tree.sha } } }));
    const server = github({ head: commit, override });
    const repository = 'acme/demo-skills';
    for (const ref of [
      'abcd', 'CAFE', '1234', commit.sha.slice(0, 7), commit.sha.slice(0, 39), 'a'.repeat(41), 'a'.repeat(63),
      `v1.0-3-g${commit.sha.slice(0, 7)}`, 'fix-gABCD', 'HEAD', 'refs/pull/1/head', 'refs/remotes/origin/main',
    ]) {
      assert.deepEqual(summary(await audit(t, server, { repository, ref })), rejected, ref);
    }
    assert.deepEqual(server.requests, []);
    // A qualified name, or one that is no short commit id, is sent as one ref.
    for (const ref of ['heads/cafe', 'tags/abc1234', 'refs/tags/1234', 'refs/heads/HEAD', 'heads/fix-gabcd', 'abc', 'cafes', 'head', 'v1.2', 'fix-gabc']) {
      const named = github({ head: commit, override });
      const result = await audit(t, named, { repository, ref });
      assert.equal(result.commit, commit.sha, ref);
      assert.equal(urls(named)[1], `${API}/repos/acme/demo-skills/commits/${encodeURIComponent(ref)}?per_page=1`, ref);
    }
  });

  test('a repository that is not confirmed public is never read', async (t) => {
    for (const [label, options, code] of [
      ['not found', { override: apiOf('/repos/', status(404, {}, '{"message":"Not Found"}')) }, 'privateOrMissing'],
      ['sign-in asked', { override: apiOf('/repos/', status(401)) }, 'privateOrMissing'],
      ['forbidden', { override: apiOf('/repos/', status(403, {}, '{"message":"Repository access blocked"}')) }, 'privateOrMissing'],
      ['private', { meta: { private: true, visibility: 'private' } }, 'privateOrMissing'],
      ['internal', { meta: { visibility: 'internal' } }, 'privateOrMissing'],
      ['another name', { meta: { full_name: 'acme/other' } }, 'remoteError'],
      // U+212A lowers to `k`, so only the grammar tells it apart.
      ['look-alike name', { meta: { full_name: 'acme/demo-s\u212Aills' } }, 'remoteError'],
      ['no privacy flag', { meta: { private: undefined } }, 'remoteError'],
      ['server fault', { override: apiOf('/repos/', status(500)) }, 'remoteError'],
      ['not JSON', { override: apiOf('/repos/', { status: 200, body: Buffer.from('<html>') }) }, 'remoteError'],
    ]) {
      const server = github(options);
      const result = await audit(t, server);
      assert.deepEqual(summary(result), { repository: null, commit: null, subdir: '', coverage: 'unavailable', gaps: [[code, null, null]] }, label);
      assert.equal(result.scan.risk, 'none', label);
      assert.equal(server.requests.length, 1, label);
    }
  });

  test('an empty repository or a missing ref gives no commit', async (t) => {
    for (const [override, code] of [
      [apiOf('/commits/', status(409, {}, '{"message":"Git Repository is empty."}')), 'noFiles'],
      [apiOf('/commits/', status(404)), 'privateOrMissing'],
      [apiOf('/commits/', json({ sha: 'main', commit: { tree: { sha: sha1('x') } } })), 'remoteError'],
      [apiOf('/commits/', json({ sha: sha1('y') })), 'remoteError'],
    ]) {
      const server = github({ override });
      assert.deepEqual(summary(await audit(t, server)),
        { repository: 'acme/demo-skills', commit: null, subdir: '', coverage: 'unavailable', gaps: [[code, null, null]] });
      assert.equal(server.requests.length, 2);
    }
    const server = github({});
    const result = await audit(t, server, { repository: 'acme/demo-skills', ref: 'no-such-branch' });
    assert.deepEqual([result.commit, gaps(result)], [null, [['privateOrMissing', null, null]]]);
    assert.equal(urls(server)[1], `${API}/repos/acme/demo-skills/commits/no-such-branch?per_page=1`);
  });

  test('a redirect is recorded and never followed', async (t) => {
    const moved = status(301, { location: `${EVIL}/repos/acme/demo-skills` });
    for (const [part, commit, count] of [['/repos/acme/demo-skills', null, 1], ['/commits/', null, 2], ['/git/trees/', commitOf(DEMO).sha, 3]]) {
      const server = github({ override: apiOf(part, moved) });
      const result = await audit(t, server);
      assert.deepEqual([result.commit, result.scan.coverage, gaps(result)], [commit, 'unavailable', [['redirect', null, null]]], part);
      assert.equal(server.requests.length, count, part);
    }
    const server = github({ override: rawOf('tool.bin', status(302, { location: `${EVIL}/tool.bin` })) });
    const result = await audit(t, server);
    assert.deepEqual(gaps(result), [['redirect', 'skills/demo/tool.bin', 1]]);
    assert.equal(result.scan.coverage, 'partial');
    assert.deepEqual(findings(result), ['REVIEW-BUNDLE skills/demo-extra/other.bin']);
    assert.ok(server.requests.every((entry) => entry.host === API || entry.host === RAW));
  });

  test('requests carry no credentials and take no proxy or TLS setting from the environment', async (t) => {
    const environment = {
      GITHUB_TOKEN: 'synthetic-token-1', GH_TOKEN: 'synthetic-token-2', HTTPS_PROXY: 'http://synthetic-user:synthetic-pw@proxy.example.test:8080',
      https_proxy: 'http://synthetic-user:synthetic-pw@proxy.example.test:8080', NODE_USE_ENV_PROXY: '1', NODE_TLS_REJECT_UNAUTHORIZED: '0',
    };
    const before = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
    t.after(() => {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    Object.assign(process.env, environment);
    const destroy = t.mock.method(https.Agent.prototype, 'destroy');
    const server = github({});
    const result = await audit(t, server);
    assert.equal(result.scan.coverage, 'complete');
    const agents = new Set();
    for (const { host, options } of server.requests) {
      const headers = host === API
        ? { Accept: 'application/vnd.github+json', 'Accept-Encoding': 'identity', 'User-Agent': 'skill-audit', 'X-GitHub-Api-Version': '2022-11-28' }
        : { 'Accept-Encoding': 'identity', 'User-Agent': 'skill-audit' };
      assert.deepEqual(options.headers, headers);
      assert.deepEqual(Object.keys(options).sort(), ['agent', 'headers', 'hostname', 'method', 'path', 'port', 'protocol', 'rejectUnauthorized']);
      assert.deepEqual([options.protocol, options.port, options.method, options.rejectUnauthorized], ['https:', 443, 'GET', true]);
      assert.equal(options.agent.options.proxyEnv, null);
      assert.equal(options.agent.options.rejectUnauthorized, true);
      agents.add(options.agent);
    }
    assert.equal(agents.size, 1);
    assert.equal(destroy.mock.callCount(), 1);
    assert.equal(destroy.mock.calls[0].this, [...agents][0]);
    assert.doesNotMatch(JSON.stringify([urls(server), result]), /synthetic|proxy\.example/);
  });
});

describe('AC2 one pinned commit that matches a local copy', () => {
  test('a branch that moves after the lookup changes nothing that is read', async (t) => {
    const first = commitOf(DEMO, 'a');
    const moved = commitOf({ ...DEMO, 'README.md': '# Moved\n', 'skills/demo/added.md': 'x\n' }, 'b');
    const server = github({
      head: first, commits: [moved],
      override: (entry, self) => {
        if (entry.target.includes('/git/trees/')) self.head = moved;
        return undefined;
      },
    });
    const result = await audit(t, server);
    assert.deepEqual([result.repository, result.commit, result.subdir], ['acme/demo-skills', first.sha, '']);
    assert.deepEqual(urls(server).slice(0, 3), [
      `${API}/repos/acme/demo-skills`,
      `${API}/repos/acme/demo-skills/commits/heads%2Fmain?per_page=1`,
      `${API}/repos/acme/demo-skills/git/trees/${first.tree.sha}?recursive=1`,
    ]);
    const files = server.requests.slice(3);
    assert.ok(files.every((entry) => entry.host === RAW && entry.target.startsWith(`/acme/demo-skills/${first.sha}/`)));
    assert.deepEqual(rawFiles(server), Object.keys(DEMO).sort());
    assert.ok(urls(server).includes(`${RAW}/acme/demo-skills/${first.sha}/skills/demo/read%20me%20%231.md`));
    // Every field, digest included, equals the audit of the same bytes in a local folder.
    assert.deepEqual(result.scan, auditLocal(localCopy(DEMO)));
    assert.equal(result.scan.coverage, 'complete');
    assert.deepEqual(findings(result), ['REVIEW-BUNDLE skills/demo-extra/other.bin', 'REVIEW-BUNDLE skills/demo/tool.bin']);
  });

  test('a folder audit reads only that folder and keys its files from it', async (t) => {
    const local = Object.fromEntries(Object.entries(DEMO)
      .filter(([name]) => name.startsWith('skills/demo/')).map(([name, spec]) => [name.slice('skills/demo/'.length), spec]));
    for (const subdir of ['skills/demo', 'skills/demo/']) {
      const server = github({});
      const result = await audit(t, server, { repository: 'acme/demo-skills', subdir });
      assert.equal(result.subdir, 'skills/demo');
      assert.ok(rawFiles(server).every((name) => name.startsWith('skills/demo/')), rawFiles(server).join());
      assert.equal(rawFiles(server).length, Object.keys(local).length);
      assert.deepEqual(result.scan, auditLocal(localCopy(local)));
      assert.deepEqual(findings(result), ['REVIEW-BUNDLE tool.bin']);
    }
  });

  test('a selection without a SKILL.md is not reported as a clean skill', async (t) => {
    for (const [subdir, expected, files] of [
      ['skills/demo/scripts', [['notSkillTarget', null, 0]], 1],
      ['skills/absent', [['notFound', null, null], ['notSkillTarget', null, 0]], 0],
      ['README.md', [['invalidInput', null, null], ['notSkillTarget', null, 0]], 0],
      ['skills/Demo', [['notFound', null, null], ['notSkillTarget', null, 0]], 0],
    ]) {
      const server = github({});
      const result = await audit(t, server, { repository: 'acme/demo-skills', subdir });
      assert.deepEqual(gaps(result), expected, subdir);
      assert.equal(result.scan.coverage, files ? 'partial' : 'unavailable', subdir);
      assert.equal(result.scan.checkedFiles, files, subdir);
      assert.equal(result.scan.digest, null);
    }
    const bare = github({ head: commitOf({ 'docs/SKILL.md.txt': 'x\n', 'notes.md': 'y\n' }) });
    assert.deepEqual(gaps(await audit(t, bare)), [['notSkillTarget', null, 0]]);
  });

  test('a selected folder and every folder above it must be listed as plain folders', async (t) => {
    const commit = commitOf(DEMO);
    const listing = (entries) => apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: false, tree: entries }));
    const changed = (folder, fields) => commit.tree.entries.map((entry) => (entry.path === folder ? { ...entry, ...fields } : entry));
    const subdir = 'skills/demo';
    const link = { path: subdir, mode: '120000', type: 'blob', sha: sha1('link'), size: 1 };
    for (const [label, entries, code] of [
      ['folder with a link mode', changed(subdir, { mode: '120000' }), 'link'],
      ['folder with a file mode', changed(subdir, { mode: '100644' }), 'remoteError'],
      ['folder of type commit', changed(subdir, { type: 'commit' }), 'unsupportedEntry'],
      ['file in place of the folder', changed(subdir, { type: 'blob', mode: '100644' }), 'invalidInput'],
      ['parent that is a link', changed('skills', { type: 'blob', mode: '120000' }), 'link'],
      ['parent with a link mode', changed('skills', { mode: '120000' }), 'link'],
      ['listed as a folder and as a link', [link, ...commit.tree.entries], 'link'],
      ['folder itself not listed', commit.tree.entries.filter((entry) => entry.path !== subdir), 'remoteError'],
      ['parent not listed', commit.tree.entries.filter((entry) => entry.path !== 'skills'), 'remoteError'],
      ['folder listed twice', [...commit.tree.entries, commit.tree.entries.find((entry) => entry.path === subdir)], 'collision'],
      ['parent listed twice', [...commit.tree.entries, commit.tree.entries.find((entry) => entry.path === 'skills')], 'collision'],
    ]) {
      const server = github({ head: commit, override: listing(entries) });
      const result = await audit(t, server, { repository: 'acme/demo-skills', subdir });
      // Rows without a path are ordered by code.
      const expected = [[code, null, null], ['notSkillTarget', null, 0]].sort(([a], [b]) => (a < b ? -1 : 1));
      assert.deepEqual(gaps(result), expected, label);
      assert.deepEqual([result.scan.coverage, rawFiles(server)], ['unavailable', []], label);
    }
  });

  test('another spelling of the selected folder is reported', async (t) => {
    const inFolder = { 'skills/demo/SKILL.md': '# Demo\n', 'skills/demo/tool.bin': peImage() };
    for (const [other, count] of [['skills/Demo/extra.sh', 2], ['Skills/demo/extra.sh', 2], ['skills/DEMO', 1], ['Skills', 1]]) {
      const server = github({ head: commitOf({ ...inFolder, [other]: 'x\n' }) });
      const result = await audit(t, server, { repository: 'acme/demo-skills', subdir: 'skills/demo' });
      assert.deepEqual(gaps(result), [['collision', null, count]], other);
      assert.deepEqual([result.scan.coverage, findings(result)], ['partial', ['REVIEW-BUNDLE tool.bin']], other);
      assert.deepEqual(rawFiles(server), Object.keys(inFolder), other);
    }
    // A folder that only shares a parent's spelling takes nothing from the selected one.
    const apart = github({ head: commitOf({ ...inFolder, 'Skills/other.txt': 'x\n' }) });
    assert.deepEqual(gaps(await audit(t, apart, { repository: 'acme/demo-skills', subdir: 'skills/demo' })), []);
  });

  test('a requested commit, tag or slash branch is read as one ref', async (t) => {
    const first = commitOf(DEMO, 'a');
    const moved = commitOf({ 'SKILL.md': '# Moved\n' }, 'b');
    const options = { head: moved, commits: [first], refs: { 'release/v1': first, 'v1.0.0': first } };
    for (const [ref, encoded] of [[first.sha, first.sha], [first.sha.toUpperCase(), first.sha.toUpperCase()], ['release/v1', 'release%2Fv1'], ['v1.0.0', 'v1.0.0']]) {
      const server = github(options);
      const result = await audit(t, server, { repository: 'acme/demo-skills', ref });
      assert.equal(result.commit, first.sha, ref);
      assert.equal(urls(server)[1], `${API}/repos/acme/demo-skills/commits/${encoded}?per_page=1`);
      assert.equal(result.scan.coverage, 'complete', ref);
    }
    const renamed = github({ meta: { default_branch: 'dev' } });
    assert.equal((await audit(t, renamed)).scan.coverage, 'complete');
    assert.equal(urls(renamed)[1], `${API}/repos/acme/demo-skills/commits/heads%2Fdev?per_page=1`);
    const unusable = github({ meta: { default_branch: 'a..b' } });
    assert.deepEqual(gaps(await audit(t, unusable)), [['remoteError', null, null]]);
    assert.equal(unusable.requests.length, 1);
  });

  test('an answer for another commit than the requested one stops the audit', async (t) => {
    const other = commitOf(DEMO, 'b');
    const server = github({ override: apiOf('/commits/', json({ sha: other.sha, commit: { tree: { sha: other.tree.sha } } })) });
    const result = await audit(t, server, { repository: 'acme/demo-skills', ref: sha1('wanted') });
    assert.deepEqual([result.commit, result.scan.coverage, gaps(result)], [null, 'unavailable', [['remoteError', null, null]]]);
    assert.equal(server.requests.length, 2);
  });
});

describe('AC3 omissions are told apart and known risks stay', () => {
  test('a truncated listing is partial even when every listed file is read', async (t) => {
    const commit = commitOf(DEMO);
    const server = github({ override: apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: true, tree: commit.tree.entries })) });
    const result = await audit(t, server);
    assert.deepEqual(gaps(result), [['truncatedTree', null, null]]);
    assert.equal(result.scan.coverage, 'partial');
    assert.equal(result.scan.digest, null);
    assert.equal(result.scan.risk, 'review');
    assert.equal(rawFiles(server).length, Object.keys(DEMO).length);
    // What a cut listing may have left out is not asserted to be absent.
    const bare = github({ override: apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: true, tree: [] })) });
    assert.deepEqual(gaps(await audit(t, bare)), [['truncatedTree', null, null]]);
    const folder = await audit(t, bare, { repository: 'acme/demo-skills', subdir: 'skills/demo' });
    assert.deepEqual(gaps(folder), [['truncatedTree', null, null]]);
  });

  test('the shared limits apply before anything is downloaded', async (t) => {
    const many = (count, spec = 'x\n') => Object.fromEntries(Array.from({ length: count }, (_, i) => [`f${String(i).padStart(5, '0')}`, spec]));
    const crowded = github({ head: commitOf(many(25_001)) });
    const over = await audit(t, crowded);
    assert.deepEqual([over.scan.coverage, gaps(over)], ['unavailable', [['limit', null, null], ['notSkillTarget', null, 0]]]);
    assert.deepEqual(rawFiles(crowded), []);
    const skill = github({ head: commitOf({ ...many(25_000), 'SKILL.md': '# Demo\n' }) });
    assert.deepEqual(gaps(await audit(t, skill)), [['limit', null, null]]);

    const long = github({ head: commitOf({ ...many(10_005), 'SKILL.md': '# Demo\n' }) });
    const counted = await audit(t, long);
    assert.equal(rawFiles(long).length, 10_000);
    assert.equal(counted.scan.checkedFiles, 10_000);
    assert.deepEqual(gaps(counted), [['limit', 'f09999', 6]]);

    // Sizes come from the listing: 20 files of 8 MiB leave room for 16.
    const heavy = github({
      head: commitOf({ ...many(20, { content: Buffer.from('x'), size: 8 * MiB }) }),
      override: (entry) => (entry.host === RAW ? status(404) : undefined),
    });
    const sized = await audit(t, heavy);
    assert.equal(rawFiles(heavy).length, 16);
    assert.deepEqual(gaps(sized).filter(([code]) => code === 'limit'), [['limit', 'f00016', 4]]);

    const deep = `${'d/'.repeat(64)}x`;
    const wide = `${'w'.repeat(200)}/`.repeat(21) + 'x';
    const nested = github({ head: commitOf({ 'SKILL.md': '# Demo\n', [deep]: 'x\n', [wide]: 'x\n' }) });
    const result = await audit(t, nested);
    assert.deepEqual(rawFiles(nested), ['SKILL.md']);
    assert.deepEqual(gaps(result), [['limit', null, 1], ['limit', deep, 1]]);
  });

  test('a listing that is not the pinned tree is not used', async (t) => {
    const commit = commitOf(DEMO);
    for (const body of [
      { sha: sha1('other'), truncated: false, tree: commit.tree.entries },
      { sha: commit.tree.sha, tree: commit.tree.entries },
      { sha: commit.tree.sha, truncated: false, tree: {} },
      { message: 'Not a tree' },
      null,
    ]) {
      const server = github({ override: apiOf('/git/trees/', json(body)) });
      const result = await audit(t, server);
      assert.deepEqual([result.commit, result.scan.coverage, gaps(result)], [commit.sha, 'unavailable', [['remoteError', null, null]]]);
      assert.equal(server.requests.length, 3);
    }
  });

  test('entries that are not plain files are named and not downloaded', async (t) => {
    const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 12\n`;
    const head = commitOf({
      'SKILL.md': '# Demo\n',
      'tool.bin': peImage(),
      'data.bin': pointer,
      'link': { mode: '120000', content: Buffer.from('../../outside') },
      'vendor': { mode: '160000', type: 'commit', sha: sha1('module') },
      'group.txt': { mode: '100664', content: Buffer.from('x\n') },
      'huge.bin': { content: Buffer.from('x'), size: 9 * MiB },
      'bad-id.txt': { content: Buffer.from('x'), sha: 'abc' },
      'a/../b.txt': 'x\n',
      'c\\d.txt': 'x\n',
      'Notes.md': 'upper\n',
      'notes.md': 'lower\n',
      'Link/inside.txt': 'x\n',
    });
    const server = github({ head });
    const result = await audit(t, server);
    // Names that clash are not downloaded, like a folder of a local copy that is not opened.
    assert.deepEqual(rawFiles(server), ['SKILL.md', 'data.bin', 'tool.bin']);
    assert.deepEqual(gaps(result), [
      ['invalidInput', null, 2],
      ['collision', 'Link', null], // a folder: its files are not counted, as for a local copy
      ['collision', 'Notes.md', 1],
      ['remoteError', 'bad-id.txt', 1],
      ['unsupportedEntry', 'data.bin', 1],
      ['unsupportedEntry', 'group.txt', 1],
      ['limit', 'huge.bin', 1],
      ['collision', 'link', null],
      ['link', 'link', 1],
      ['collision', 'notes.md', 1],
      ['unsupportedEntry', 'vendor', 1],
    ]);
    assert.equal(result.scan.checkedFiles, 2);
    assert.equal(result.scan.coverage, 'partial');
    assert.deepEqual(findings(result), ['REVIEW-BUNDLE tool.bin']);
  });

  test('a subfolder that is a link or a submodule gives nothing to read', async (t) => {
    const head = commitOf({ 'SKILL.md': '# Demo\n', 'skills/linked': { mode: '120000', content: Buffer.from('..') }, 'skills/module': { mode: '160000', type: 'commit', sha: sha1('m') } });
    for (const [subdir, expected] of [
      ['skills/linked', [['link', null, null], ['notSkillTarget', null, 0]]],
      ['skills/module', [['notSkillTarget', null, 0], ['unsupportedEntry', null, null]]],
    ]) {
      const server = github({ head });
      const result = await audit(t, server, { repository: 'acme/demo-skills', subdir });
      assert.deepEqual(gaps(result), expected, subdir);
      assert.equal(result.scan.coverage, 'unavailable');
      assert.deepEqual(rawFiles(server), []);
    }
  });

  test('a file that is not the listed blob is not evaluated', async (t) => {
    const size = peImage().length;
    const altered = peImage();
    altered[size - 1] = 1;
    const endless = () => (function* bytes() {
      for (let i = 0; i < 64; i += 1) yield Buffer.alloc(MiB, 0x41);
    }());
    for (const [label, reply, code] of [
      ['altered bytes', { status: 200, body: altered }, 'blobMismatch'],
      ['shorter body', { status: 200, body: peImage().subarray(0, size - 1) }, 'blobMismatch'],
      ['longer stream', { status: 200, chunks: endless() }, 'blobMismatch'],
      ['longer header', { status: 200, headers: { 'content-length': String(size + 1) }, body: peImage() }, 'blobMismatch'],
      ['broken stream', { status: 200, chunks: [peImage().subarray(0, 10)], abort: true }, 'remoteError'],
      ['closed stream', { status: 200, chunks: [peImage().subarray(0, 10)], abort: 'silent' }, 'remoteError'],
      ['incomplete body', { status: 200, body: peImage(), incomplete: true }, 'remoteError'],
      ['socket error', { error: true }, 'remoteError'],
      ['compressed', { status: 200, headers: { 'content-encoding': 'gzip' }, body: peImage() }, 'remoteError'],
      ['partial content', { status: 206, body: peImage() }, 'remoteError'],
      ['gone', status(404), 'privateOrMissing'],
    ]) {
      const server = github({ override: rawOf('skills/demo/tool.bin', reply) });
      const result = await audit(t, server);
      assert.deepEqual(gaps(result), [[code, 'skills/demo/tool.bin', 1]], label);
      assert.equal(result.scan.coverage, 'partial', label);
      assert.equal(result.scan.checkedFiles, Object.keys(DEMO).length - 1, label);
      assert.deepEqual(findings(result), ['REVIEW-BUNDLE skills/demo-extra/other.bin'], label);
      assert.equal(rawFiles(server).length, Object.keys(DEMO).length, label);
      if (label === 'longer stream') {
        const entry = server.requests.find((item) => item.target.endsWith('tool.bin') && item.target.includes('/demo/'));
        assert.ok(entry.handle.destroyed);
        assert.ok(entry.response.sent < 8 * MiB, String(entry.response.sent));
      }
    }
  });

  test('a rate limit ends further requests and keeps what was already found', async (t) => {
    const files = { 'SKILL.md': '# Demo\n' };
    for (let i = 0; i < 12; i += 1) files[`f${String(i).padStart(2, '0')}.bin`] = i === 1 ? peImage() : `file ${i}\n`;
    for (const reply of [
      status(429),
      status(403, { 'x-ratelimit-remaining': '0' }),
      status(403, { 'retry-after': '60' }),
      status(403, {}, '{"message":"You have exceeded a secondary rate limit."}'),
    ]) {
      const server = github({ head: commitOf(files), override: rawOf('SKILL.md', reply) });
      const result = await audit(t, server);
      // The requests already in flight finish; none is started after the refusal.
      assert.deepEqual(rawFiles(server), ['SKILL.md', 'f00.bin', 'f01.bin', 'f02.bin']);
      assert.deepEqual(gaps(result), [['rateLimited', null, 9], ['rateLimited', 'SKILL.md', 1]]);
      assert.deepEqual(findings(result), ['REVIEW-BUNDLE f01.bin']);
      assert.equal(result.scan.coverage, 'partial');
    }
    for (const part of ['/repos/acme/demo-skills', '/commits/', '/git/trees/']) {
      const server = github({ override: apiOf(part, status(403, { 'x-ratelimit-remaining': '0' })) });
      const result = await audit(t, server);
      assert.deepEqual([result.scan.coverage, gaps(result)], ['unavailable', [['rateLimited', null, null]]], part);
      assert.equal(server.requests.filter((entry) => entry.host === RAW).length, 0);
    }
  });

  test('metadata beyond the shared 16 MiB is cut off while it arrives', async (t) => {
    const endless = () => (function* bytes() {
      for (let i = 0; i < 32; i += 1) yield Buffer.alloc(MiB, 0x20);
    }());
    for (const [reply, read] of [
      [{ status: 200, chunks: endless() }, true],
      [{ status: 200, headers: { 'content-length': String(16 * MiB + 1) }, chunks: endless() }, false],
    ]) {
      const server = github({ override: apiOf('/git/trees/', reply) });
      const result = await audit(t, server);
      assert.deepEqual([result.scan.coverage, gaps(result)], ['unavailable', [['limit', null, null]]]);
      const entry = server.requests[2];
      assert.ok(entry.handle.destroyed);
      assert.ok(read ? entry.response.sent < 24 * MiB : entry.response.sent <= MiB, String(entry.response.sent));
    }
    // The budget is shared: two answers that fit alone do not fit together.
    const padding = 'x'.repeat(9 * MiB);
    const commit = commitOf(DEMO);
    const server = github({
      meta: { description: padding },
      override: apiOf('/commits/', json({ sha: commit.sha, commit: { tree: { sha: commit.tree.sha }, message: padding } })),
    });
    const result = await audit(t, server);
    assert.deepEqual([result.commit, gaps(result)], [null, [['limit', null, null]]]);
  });

  test('names that clash are left out before the limits, in either listing order', async (t) => {
    // 'A.bin' and 'Docs' sort before the 10,000th file, 'a.bin', 'docs' and both 'w' names after it.
    const files = { 'SKILL.md': '# Demo\n', 'A.bin': peImage(), 'B.bin': peImage(), 'Docs/x': 'x\n' };
    for (let i = 0; i < 10_000; i += 1) files[`Z${String(i).padStart(4, '0')}`] = 'x\n';
    Object.assign(files, { 'a.bin': peImage(), 'docs/y': 'y\n', 'w.bin': 'w\n', 'w.BIN': 'w\n' });
    const commit = commitOf(files);
    const reversed = apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: false, tree: [...commit.tree.entries].reverse() }));
    for (const override of [undefined, reversed]) {
      const server = github({ head: commit, override });
      const result = await audit(t, server);
      assert.deepEqual(gaps(result), [
        ['collision', 'A.bin', 1], ['collision', 'Docs', null], ['limit', 'Z9998', 2], ['collision', 'a.bin', 1],
        ['collision', 'docs', null], ['collision', 'w.BIN', 1], ['collision', 'w.bin', 1],
      ]);
      assert.deepEqual(findings(result), ['REVIEW-BUNDLE B.bin']);
      const read = rawFiles(server);
      assert.deepEqual([read.length, result.scan.checkedFiles], [10_000, 10_000]);
      assert.ok(!read.some((name) => /^(a\.bin|docs\/|w\.bin)/i.test(name)));
    }
  });

  test('a folder name is compared even when nothing below it has a comparable path', async (t) => {
    const long = `${`${'y'.repeat(200)}/`.repeat(21)}x`; // past the shared path limit
    // One spelling holds a readable file, the other only an entry that is never compared.
    for (const [short, other] of [['Docs', 'docs'], ['docs', 'Docs']]) {
      for (const [below, rows] of [[long, [['limit', null, 1]]], ['CON', []]]) {
        const commit = commitOf({ 'SKILL.md': '# Demo\n', 'B.bin': peImage(), [`${short}/tool.bin`]: peImage(), [`${other}/${below}`]: 'x\n' });
        const reversed = apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: false, tree: [...commit.tree.entries].reverse() }));
        for (const override of [undefined, reversed]) {
          const server = github({ head: commit, override });
          const result = await audit(t, server);
          assert.deepEqual(rawFiles(server), ['B.bin', 'SKILL.md'], `${short} ${below.length}`);
          assert.deepEqual(gaps(result), [...rows, ['collision', 'Docs', null], ['collision', 'docs', null]]);
          assert.deepEqual(findings(result), ['REVIEW-BUNDLE B.bin']);
        }
      }
    }
    // The same holds for a file and a folder of one name.
    const server = github({ head: commitOf({ 'SKILL.md': '# Demo\n', 'Docs': peImage(), [`docs/${long}`]: 'x\n' }) });
    const result = await audit(t, server);
    assert.deepEqual(rawFiles(server), ['SKILL.md']);
    assert.deepEqual(gaps(result), [['limit', null, 1], ['collision', 'Docs', 1], ['collision', 'docs', null]]);
  });

  test('one path listed as two things is a clash, and nothing at or below it is read', async (t) => {
    const base = commitOf({ 'SKILL.md': '# Demo\n', 'B.bin': peImage(), 'a/x.md': 'x\n' });
    const blob = (path, content, mode = '100644') => ({ path, mode, type: 'blob', sha: blobId(Buffer.from(content)), size: content.length });
    const tree = (path) => ({ path, mode: '040000', type: 'tree', sha: sha1(`another ${path}`) });
    const module = (path) => ({ path, mode: '160000', type: 'commit', sha: sha1('module') });
    const clash = (path) => ['collision', path, null];
    for (const [label, extra, read, rows] of [
      ['a file and an empty folder', [tree('SKILL.md')], ['B.bin', 'a/x.md'], [clash('SKILL.md')]],
      ['a folder and a file', [blob('a', 'n\n')], ['B.bin', 'SKILL.md'], [clash('a')]],
      ['a folder listed twice', [tree('a')], ['B.bin', 'SKILL.md'], [clash('a')]],
      ['a folder and a submodule', [module('a')], ['B.bin', 'SKILL.md'], [clash('a'), ['unsupportedEntry', 'a', 1]]],
      ['a file and a submodule', [module('SKILL.md')], ['B.bin', 'a/x.md'],
        [clash('SKILL.md'), ['unsupportedEntry', 'SKILL.md', 1]]],
      ['a file and a second mode of it', [blob('SKILL.md', '# Demo\n', '100664')], ['B.bin', 'a/x.md'],
        [clash('SKILL.md'), ['unsupportedEntry', 'SKILL.md', 1]]],
      ['a file listed twice', [blob('SKILL.md', '# Demo\n')], ['B.bin', 'a/x.md'], [clash('SKILL.md')]],
      // A name the inventory does not accept is still not requested.
      ['a file and a folder named CON', [blob('CON', 'n\n'), tree('CON')], ['B.bin', 'SKILL.md', 'a/x.md'], [clash(null)]],
    ]) {
      // Reversed, the added entry comes before the one it clashes with.
      for (const entries of [[...base.tree.entries, ...extra], [...base.tree.entries, ...extra].reverse()]) {
        const server = github({ head: base, override: apiOf('/git/trees/', json({ sha: base.tree.sha, truncated: false, tree: entries })) });
        const result = await audit(t, server);
        assert.deepEqual([rawFiles(server), gaps(result)], [read, rows], label);
        assert.deepEqual([result.scan.coverage, findings(result)], ['partial', ['REVIEW-BUNDLE B.bin']], label);
      }
    }
  });

  test('a cut listing with entries below a submodule does not read them', async (t) => {
    const commit = commitOf({ 'SKILL.md': '# Demo\n', 'vendor/x.md': 'x\n' });
    const tree = commit.tree.entries.map((entry) => (entry.path === 'vendor' ? { ...entry, mode: '160000', type: 'commit' } : entry));
    const server = github({ head: commit, override: apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: true, tree })) });
    const result = await audit(t, server);
    assert.deepEqual(rawFiles(server), ['SKILL.md']);
    assert.deepEqual(gaps(result), [['truncatedTree', null, null], ['collision', 'vendor', null], ['unsupportedEntry', 'vendor', 1]]);
  });

  test('a cut listing reads nothing below what is no folder, also with folders missing in between', async (t) => {
    const commit = commitOf({ 'SKILL.md': '# Demo\n', 'B.bin': peImage(), 'vendor/pkg/x.md': 'x\n' });
    const rest = commit.tree.entries.filter((entry) => entry.path !== 'vendor' && entry.path !== 'vendor/pkg');
    const vendor = (mode, type, size) => ({ path: 'vendor', mode, type, sha: sha1('vendor'), size });
    for (const [label, entry, own] of [
      ['a submodule', vendor('160000', 'commit'), 'unsupportedEntry'],
      ['a link', vendor('120000', 'blob', 1), 'link'],
      ['another file mode', vendor('100664', 'blob', 1), 'unsupportedEntry'],
      ['a tree of another mode', vendor('100644', 'tree'), 'unsupportedEntry'],
      ['a file past the size limit', vendor('100644', 'blob', 8 * MiB + 1), 'limit'],
    ]) {
      for (const entries of [[entry, ...rest], [...rest, entry]]) {
        const server = github({ head: commit, override: apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: true, tree: entries })) });
        const result = await audit(t, server);
        assert.deepEqual(rawFiles(server), ['B.bin', 'SKILL.md'], label);
        assert.deepEqual(gaps(result), [['truncatedTree', null, null], ['collision', 'vendor', null], [own, 'vendor', 1]], label);
        assert.deepEqual([result.scan.coverage, findings(result)], ['partial', ['REVIEW-BUNDLE B.bin']], label);
      }
    }
  });

  test('only a path listed as no folder closes what lies below it, at any level', async (t) => {
    const folder = (path) => ({ path, mode: '040000', type: 'tree', sha: sha1(`another ${path}`) });
    const module = (path) => ({ path, mode: '160000', type: 'commit', sha: sha1('module') });
    const cut = ['truncatedTree', null, null];
    const clash = (path) => ['collision', path, null];
    const skipped = (path) => ['unsupportedEntry', path, 1];
    const deep = `vendor/${'d/'.repeat(70)}x.md`;
    // `names` are the files of the commit beside SKILL.md, `listed` the entries the cut listing
    // shows beside its files.
    for (const [label, names, listed, read, rows, subdir] of [
      ['a folder missing below a folder', ['vendor/pkg/x.md'], [folder('vendor')], ['SKILL.md', 'vendor/pkg/x.md'], [cut]],
      ['no folder listed at all', ['vendor/pkg/x.md'], [], ['SKILL.md', 'vendor/pkg/x.md'], [cut]],
      ['names that only start alike', ['vendor-docs/pkg/y.md', 'vendorx/z.md'], [module('vendor')],
        ['SKILL.md', 'vendor-docs/pkg/y.md', 'vendorx/z.md'], [cut, skipped('vendor')]],
      ['two folders missing below a third level', ['a/b/vendor/p/q/r.md'], [folder('a'), folder('a/b'), module('a/b/vendor')],
        ['SKILL.md'], [cut, clash('a/b/vendor'), skipped('a/b/vendor')]],
      ['another spelling of the submodule', ['vendor/pkg/x.md'], [module('Vendor')], ['SKILL.md'],
        [cut, clash('Vendor'), skipped('Vendor'), ['collision', 'vendor', 1]]],
      ['nothing but folders below', [], [module('vendor'), folder('vendor/pkg/lib')], ['SKILL.md'],
        [cut, clash('vendor'), skipped('vendor')]],
      ['a path past the depth limit', [deep], [module('vendor')], ['SKILL.md'],
        [cut, clash('vendor'), skipped('vendor'), ['limit', deep, 1]]],
      ['a name the inventory does not accept', ['CON/pkg/x.md'], [module('CON')], ['SKILL.md'],
        [clash(null), cut, skipped(null)]],
      ['inside a selected folder', ['skills/demo/SKILL.md', 'skills/demo/vendor/pkg/x.md'],
        [folder('skills'), folder('skills/demo'), module('skills/demo/vendor')], ['skills/demo/SKILL.md'],
        [cut, clash('vendor'), skipped('vendor')], 'skills/demo'],
    ]) {
      const commit = commitOf(Object.fromEntries(['SKILL.md', ...names].map((name) => [name, 'x\n'])));
      const entries = [...commit.tree.entries.filter((entry) => entry.type === 'blob'), ...listed];
      for (const tree of [entries, [...entries].reverse()]) {
        const server = github({ head: commit, override: apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: true, tree })) });
        const result = await audit(t, server, { repository: 'acme/demo-skills', subdir });
        assert.deepEqual([rawFiles(server), gaps(result)], [read, rows], label);
      }
    }
  });

  const clashing = (result) => result.scan.gaps.filter((row) => row.code === 'collision').map((row) => row.path);

  test('a name the inventory does not accept does not hide the folders above it', async (t) => {
    // One of every kind of name the shared inventory rejects.
    const rejected = ['CON', 'nul.txt', `COM${String.fromCharCode(0xb9)}`, 'x.', 'x ', 'a:b', 'a\\b',
      `a${String.fromCharCode(1)}`, '', '.', '..', 'y'.repeat(4097)];
    for (const leaf of rejected) {
      const commit = commitOf({ 'SKILL.md': '# Demo\n', 'B.bin': peImage(), 'Vendor': 'v\n', [`vendor/pkg/${leaf}`]: 'x\n' });
      for (const [kind, fields, own] of [
        ['a file', {}, []],
        ['a submodule', { mode: '160000', type: 'commit' }, ['unsupportedEntry']],
        ['a link', { mode: '120000' }, ['link']],
        ['another file mode', { mode: '100664' }, ['unsupportedEntry']],
      ]) {
        // The cut listing shows no folder, so `vendor` is seen only in the path of the rejected name.
        const listed = commit.tree.entries.filter((entry) => entry.type === 'blob')
          .map((entry) => (entry.path === 'Vendor' ? { ...entry, ...fields } : entry));
        for (const tree of [listed, [...listed].reverse()]) {
          const server = github({ head: commit, override: apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: true, tree })) });
          const result = await audit(t, server);
          const label = `${kind} ${leaf.slice(0, 8)}`;
          assert.deepEqual(rawFiles(server), ['B.bin', 'SKILL.md'], label);
          assert.deepEqual(clashing(result), ['Vendor', 'vendor'], label);
          assert.deepEqual([result.scan.coverage, findings(result)], ['partial', ['REVIEW-BUNDLE B.bin']], label);
          assert.ok(['truncatedTree', ...own].every((code) => result.scan.gaps.some((row) => row.code === code)), label);
        }
      }
    }
  });

  test('a folder seen only above a rejected name is compared like a listed one', async (t) => {
    const folder = (path) => ({ path, mode: '040000', type: 'tree', sha: sha1(`another ${path}`) });
    const module = (path) => ({ path, mode: '160000', type: 'commit', sha: sha1('module') });
    const composed = `caf${String.fromCharCode(0xe9)}`;
    const decomposed = `cafe${String.fromCharCode(0x301)}`;
    // `names` are the files of the commit beside SKILL.md, `listed` the entries the listing shows
    // beside its files.
    for (const [label, names, listed, read, paths, { truncated = true, subdir } = {}] of [
      ['rejected names on both sides', ['Docs/CON', 'docs/NUL', 'docs/x.md'], [], ['SKILL.md'], ['Docs', 'docs']],
      ['the rejected name on the other side', ['Vendor/pkg/CON'], [module('vendor')], ['SKILL.md'], ['Vendor', 'vendor']],
      ['a level further down', ['a/vendor/pkg/CON'], [module('a/Vendor')], ['SKILL.md'], ['a/Vendor', 'a/vendor']],
      ['a rejected folder on the way down', ['vendor/CON/x.md'], [module('Vendor')], ['SKILL.md'], ['Vendor', 'vendor']],
      ['a folder above a readable file', ['A/x.md', 'a/y/CON'], [], ['SKILL.md'], ['A', 'a']],
      ['two normalization forms', [`${decomposed}/pkg/CON`], [module(composed)], ['SKILL.md'], [decomposed, composed]],
      ['an unsafe name in a complete listing', ['Docs', 'docs/a\\b'], [], ['SKILL.md'], ['Docs', 'docs'],
        { truncated: false }],
      ['an unsafe name right below a file', ['vendor', 'vendor/a\\b'], [], ['SKILL.md'], ['vendor']],
      ['inside a selected folder', ['skills/demo/SKILL.md', 'skills/demo/vendor/pkg/CON'],
        [folder('skills'), folder('skills/demo'), module('skills/demo/Vendor')], ['skills/demo/SKILL.md'], ['Vendor', 'vendor'],
        { subdir: 'skills/demo' }],
      // Nothing clashes: one folder, names that only start alike, or a name that is itself rejected.
      ['a listed folder with a rejected name in it', ['vendor/CON', 'vendor/x.md'], [folder('vendor')],
        ['SKILL.md', 'vendor/CON', 'vendor/x.md'], []],
      ['a folder that nothing lists', ['vendor/pkg/CON', 'vendor/x.md'], [], ['SKILL.md', 'vendor/pkg/CON', 'vendor/x.md'], []],
      ['names that only start alike', ['vendor/pkg/CON'], [module('Vendor-docs'), module('vendorx')],
        ['SKILL.md', 'vendor/pkg/CON'], []],
      ['a rejected name takes no other with it', ['vendor/x.md'], [module('Vendor.')], ['SKILL.md', 'vendor/x.md'], []],
    ]) {
      const commit = commitOf(Object.fromEntries(['SKILL.md', ...names].map((name) => [name, 'x\n'])));
      const entries = [...commit.tree.entries.filter((entry) => entry.type === 'blob'), ...listed];
      for (const tree of [entries, [...entries].reverse()]) {
        const server = github({ head: commit, override: apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated, tree })) });
        const result = await audit(t, server, { repository: 'acme/demo-skills', subdir });
        assert.deepEqual([rawFiles(server), clashing(result)], [read, paths], label);
      }
    }
  });

  test('a rejected name takes one row in the comparison of names', async (t) => {
    const commit = commitOf({ 'SKILL.md': '# Demo\n', 'Vendor': 'v\n', 'vendor/pkg/CON': 'x\n' });
    // Two rows for each of these would pass the shared limit on rows, and nothing would be compared.
    const links = Array.from({ length: 13_000 }, (_, i) => ({ path: `l${i}/CON`, mode: '120000', type: 'blob', sha: sha1('l'), size: 1 }));
    const tree = [...commit.tree.entries.filter((entry) => entry.type === 'blob'), ...links];
    const server = github({ head: commit, override: apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: true, tree })) });
    const result = await audit(t, server);
    assert.deepEqual([rawFiles(server), clashing(result)], [['SKILL.md'], ['Vendor', 'vendor']]);
  });

  test('a complete listing that misses the folder of an entry is not used', async (t) => {
    const commit = commitOf({ 'SKILL.md': '# Demo\n', 'a/b/c.txt': 'c\n' });
    const tree = commit.tree.entries.filter((entry) => entry.path !== 'a');
    for (const [truncated, read, expected] of [
      [false, [], [['notSkillTarget', null, 0], ['remoteError', null, null]]],
      // What a cut listing lacks is not asserted to be absent.
      [true, ['SKILL.md', 'a/b/c.txt'], [['truncatedTree', null, null]]],
    ]) {
      const server = github({ head: commit, override: apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated, tree })) });
      const result = await audit(t, server);
      assert.deepEqual([rawFiles(server), gaps(result)], [read, expected], String(truncated));
    }
  });

  test('a 403 answer is charged to the metadata budget and keeps why it was not read', async (t) => {
    const commit = commitOf(DEMO);
    const meta = (padding) => Buffer.from(JSON.stringify({
      full_name: 'acme/demo-skills', private: false, default_branch: 'main', description: 'x'.repeat(padding),
    }));
    const head = Buffer.from(JSON.stringify({ sha: commit.sha, commit: { tree: { sha: commit.tree.sha } } }));
    for (const [label, spare, reply, code] of [
      ['past what is left', 1, status(403, {}, 'x'.repeat(100)), 'limit'],
      ['longer than a refusal', MiB, status(403, {}, 'x'.repeat(64 * 1024 + 1)), 'limit'],
      ['cut off', MiB, { status: 403, chunks: [Buffer.from('{"message":')], abort: true }, 'remoteError'],
      ['within what is left', 100, status(403, {}, 'x'.repeat(100)), 'privateOrMissing'],
    ]) {
      // The first two answers leave `spare` bytes of the 16 MiB for the third.
      const first = meta(16 * MiB - spare - head.length - meta(0).length);
      const server = github({
        override: (entry) => (entry.target === '/repos/acme/demo-skills' ? { status: 200, body: first }
          : entry.target.includes('/commits/') ? { status: 200, body: head }
            : entry.target.includes('/git/trees/') ? reply : undefined),
      });
      const result = await audit(t, server);
      assert.deepEqual([result.commit, gaps(result)], [commit.sha, [[code, null, null]]], label);
      assert.equal(server.requests.length, 3, label);
    }
  });

  test('refused and overlong downloads count against the shared byte budget', async (t) => {
    const raw = (server) => server.requests.filter((entry) => entry.host === RAW);
    const delivered = (server) => raw(server).reduce((total, entry) => total + (entry.response?.sent ?? 0), 0);
    const count = (result, code) => result.scan.gaps.filter((row) => row.code === code).reduce((total, row) => total + row.count, 0);

    // 2,048 refusals of 64 KiB fill 128 MiB.
    const many = Object.fromEntries(Array.from({ length: 3_000 }, (_, i) => [`f${String(i).padStart(4, '0')}`, 'x\n']));
    const refusal = status(403, {}, ' '.repeat(64 * 1024));
    const refused = github({ head: commitOf(many), override: (entry) => (entry.host === RAW ? refusal : undefined) });
    const first = await audit(t, refused);
    assert.deepEqual([count(first, 'privateOrMissing'), count(first, 'limit')], [2_048, 952]);
    assert.ok(raw(refused).length <= 2_048 + 4, String(raw(refused).length));
    assert.ok(delivered(refused) <= 128 * MiB + 4 * 64 * 1024, String(delivered(refused)));

    // Every other file answers with 1 MiB instead of its 1 KiB; the 1 KiB files count too, so
    // the 128th overrun no longer fits.
    const mixed = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${String(i).padStart(3, '0')}`, Buffer.alloc(1024, 0x61)]));
    const long = { status: 200, body: Buffer.alloc(MiB, 0x41) };
    const overrun = github({
      head: commitOf(mixed),
      override: (entry) => (entry.host === RAW && Number(entry.target.slice(-3)) % 2 ? long : undefined),
    });
    const second = await audit(t, overrun);
    assert.equal(count(second, 'blobMismatch'), 127);
    assert.equal(count(second, 'blobMismatch') + count(second, 'limit') + second.scan.checkedFiles, 300);
    assert.ok(raw(overrun).length < 300, String(raw(overrun).length));
    assert.ok(delivered(overrun) <= 128 * MiB + 4 * MiB, String(delivered(overrun)));
  });

  test('a spent byte budget asks for nothing more, also when lengths are declared', async (t) => {
    const raw = (server) => server.requests.filter((entry) => entry.host === RAW);
    const count = (result, code) => result.scan.gaps.filter((row) => row.code === code).reduce((total, row) => total + row.count, 0);
    const files = (length) => Object.fromEntries(Array.from({ length }, (_, i) => [`f${String(i).padStart(4, '0')}`, 'x\n']));
    const refusal = (size) => status(403, { 'content-length': String(size) }, ' '.repeat(size));

    // 2,048 refusals of 64 KiB spend 128 MiB exactly; 2,064 of 65,000 bytes leave too few for one more.
    for (const [size, refused] of [[64 * 1024, 2_048], [65_000, 2_064]]) {
      const answer = refusal(size);
      const server = github({ head: commitOf(files(3_000)), override: (entry) => (entry.host === RAW ? answer : undefined) });
      const result = await audit(t, server);
      assert.deepEqual([count(result, 'privateOrMissing'), count(result, 'limit')], [refused, 3_000 - refused], String(size));
      assert.ok(raw(server).length <= refused + 4, `${size}: ${raw(server).length}`);
      // Nothing is read of a body that says it cannot fit.
      const delivered = raw(server).reduce((total, entry) => total + (entry.response?.sent ?? 0), 0);
      assert.ok(delivered <= 128 * MiB, `${size}: ${delivered}`);
    }

    // Also answers that would not touch the budget are no longer asked for.
    const full = refusal(64 * 1024);
    const later = github({
      head: commitOf(files(3_000)),
      override: (entry) => (entry.host !== RAW ? undefined : Number(entry.target.slice(-4)) < 2_048 ? full : status(404)),
    });
    const second = await audit(t, later);
    assert.ok(raw(later).length <= 2_048 + 4, String(raw(later).length));
    assert.equal(count(second, 'privateOrMissing') + count(second, 'limit'), 3_000);
    assert.ok(count(second, 'limit') >= 3_000 - 2_048 - 4, String(count(second, 'limit')));

    // An empty file costs nothing, so it is still read after the budget is spent.
    const empty = status(200, { 'content-length': '0' });
    const names = Array.from({ length: 8 }, (_, i) => [`z${i}`, '']);
    const server = github({
      head: commitOf({ ...files(2_048), ...Object.fromEntries(names) }),
      override: (entry) => (entry.host !== RAW ? undefined : /\/z\d$/.test(entry.target) ? empty : full),
    });
    const third = await audit(t, server);
    assert.deepEqual([third.scan.checkedFiles, count(third, 'privateOrMissing'), count(third, 'limit')], [8, 2_048, 0]);
  });

  test('a spent metadata budget sends no further API request', async (t) => {
    const meta = (padding) => Buffer.from(JSON.stringify({
      full_name: 'acme/demo-skills', private: false, default_branch: 'main', description: 'x'.repeat(padding),
    }));
    const first = { status: 200, body: meta(16 * MiB - meta(0).length) };
    const server = github({ override: (entry) => (entry.target === '/repos/acme/demo-skills' ? first : undefined) });
    const result = await audit(t, server);
    assert.deepEqual([result.commit, gaps(result), server.requests.length], [null, [['limit', null, null]], 1]);
  });

  test('many omissions keep every reason and the files that were read', async (t) => {
    const links = (length) => Object.fromEntries(Array.from({ length }, (_, i) => [`l${String(i).padStart(5, '0')}`, { mode: '120000', content: Buffer.from('x') }]));
    const byCode = (result) => result.scan.gaps.reduce((all, row) => ({ ...all, [row.code]: (all[row.code] ?? 0) + 1 }), {});
    const cut = (commit, entries = commit.tree.entries) => apiOf('/git/trees/', json({ sha: commit.tree.sha, truncated: true, tree: entries }));

    const full = commitOf(links(25_000));
    assert.deepEqual(byCode(await audit(t, github({ head: full, override: cut(full) }))), { link: 25_000, truncatedTree: 1 });
    // Nor is the missing SKILL.md of a whole listing lost.
    assert.deepEqual(byCode(await audit(t, github({ head: full }))), { link: 25_000, notSkillTarget: 1 });

    const mixed = commitOf({ ...links(24_999), 'tool.bin': peImage() });
    const server = github({ head: mixed, override: cut(mixed, [{}, ...mixed.tree.entries]) });
    const result = await audit(t, server);
    assert.deepEqual(byCode(result), { link: 24_999, remoteError: 1, truncatedTree: 1 });
    assert.deepEqual([findings(result), result.scan.checkedFiles], [['REVIEW-BUNDLE tool.bin'], 1]);
  });

  test('values of the wrong type are refused where they are and never fail the whole audit', async (t) => {
    const hostile = { toString: null, valueOf: null };
    const commit = commitOf(DEMO);
    const repository = { full_name: 'acme/demo-skills', private: false, default_branch: 'main' };
    const head = { sha: commit.sha, commit: { tree: { sha: commit.tree.sha } } };
    const tree = { sha: commit.tree.sha, truncated: false, tree: commit.tree.entries };
    for (const [part, body, code] of [
      ['/repos/', { ...repository, full_name: hostile }, 'remoteError'],
      ['/repos/', { ...repository, private: hostile }, 'remoteError'],
      ['/repos/', { ...repository, visibility: hostile }, 'privateOrMissing'],
      ['/repos/', { ...repository, default_branch: hostile }, 'remoteError'],
      ['/repos/', 7, 'remoteError'],
      ['/commits/', { ...head, sha: hostile }, 'remoteError'],
      ['/commits/', { ...head, commit: hostile }, 'remoteError'],
      ['/commits/', { ...head, commit: { tree: { sha: hostile } } }, 'remoteError'],
      ['/git/trees/', { ...tree, sha: hostile }, 'remoteError'],
      ['/git/trees/', { ...tree, truncated: hostile }, 'remoteError'],
    ]) {
      const result = await audit(t, github({ override: apiOf(part, json(body)) }));
      assert.deepEqual([result.scan.coverage, gaps(result)], ['unavailable', [[code, null, null]]], JSON.stringify(body));
    }
    const readme = (fields) => commit.tree.entries.map((entry) => (entry.path === 'README.md' ? { ...entry, ...fields } : entry));
    for (const [entries, expected] of [
      [readme({ size: hostile }), ['remoteError', 'README.md', 1]],
      [readme({ size: '5' }), ['remoteError', 'README.md', 1]],
      [readme({ sha: hostile }), ['remoteError', 'README.md', 1]],
      [readme({ mode: hostile }), ['unsupportedEntry', 'README.md', 1]],
      [readme({ type: hostile }), ['unsupportedEntry', 'README.md', 1]],
      [readme({ path: hostile }), ['remoteError', null, 1]],
      [[...commit.tree.entries, 5, null, 'x', hostile], ['remoteError', null, 4]],
    ]) {
      const result = await audit(t, github({ override: apiOf('/git/trees/', json({ ...tree, tree: entries })) }));
      assert.deepEqual([result.scan.coverage, gaps(result)], ['partial', [expected]], JSON.stringify(expected));
      assert.deepEqual(findings(result), ['REVIEW-BUNDLE skills/demo-extra/other.bin', 'REVIEW-BUNDLE skills/demo/tool.bin']);
    }
  });

  test('a silent answer times out after 15 seconds', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const [part, reply] of [['/repos/', { hang: 'headers' }], ['/git/trees/', { status: 200, chunks: [Buffer.from('{')], hang: 'body' }]]) {
      const server = github({ override: apiOf(part, reply) });
      let result;
      const pending = audit(t, server).then((value) => (result = value));
      await turns();
      t.mock.timers.tick(14_999);
      await turns();
      assert.equal(result, undefined, part);
      t.mock.timers.tick(1);
      await pending;
      assert.deepEqual([result.scan.coverage, gaps(result)], ['unavailable', [['timeout', null, null]]], part);
      assert.ok(server.requests.at(-1).handle.destroyed);
    }
    const server = github({ override: rawOf('README.md', { hang: 'headers' }) });
    const pending = audit(t, server);
    await turns();
    t.mock.timers.tick(15_000);
    const result = await pending;
    assert.deepEqual(gaps(result), [['timeout', 'README.md', 1]]);
    assert.equal(result.scan.checkedFiles, Object.keys(DEMO).length - 1);
    assert.equal(result.scan.risk, 'review');
  });

  test('the whole audit stops at 180 seconds', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const files = { 'SKILL.md': '# Demo\n', 'A.bin': peImage() };
    for (let i = 0; i < 78; i += 1) files[`f${String(i).padStart(2, '0')}.txt`] = `file ${i}\n`;
    const commit = commitOf(files);
    // Each file answers within the request limit; only the sum passes the audit limit.
    const server = github({
      head: commit,
      override: (entry) => (entry.host === RAW
        ? { status: 200, body: commit.contents.get(entry.target.split('/').slice(4).join('/')), delay: 11_000 }
        : undefined),
    });
    let result;
    const pending = audit(t, server).then((value) => (result = value));
    let elapsed = 0;
    while (!result && elapsed < 400_000) {
      await turns();
      if (result) break;
      const step = Math.min(11_000, elapsed < 180_000 ? 180_000 - elapsed : 11_000);
      t.mock.timers.tick(step);
      elapsed += step;
    }
    await pending;
    assert.equal(elapsed, 180_000);
    // 16 rounds of four finish in 176 seconds, the 17th is cut and the rest are never asked.
    assert.equal(server.requests.length, 3 + 68);
    assert.equal(result.scan.checkedFiles, 64);
    assert.deepEqual(result.scan.gaps.map((row) => [row.code, row.count]), [['timeout', 12], ...Array(4).fill(['timeout', 1])]);
    assert.equal(result.scan.coverage, 'partial');
    assert.deepEqual(findings(result), ['REVIEW-BUNDLE A.bin']);
  });

  test('at most four requests are open at once', async (t) => {
    const files = { 'SKILL.md': '# Demo\n' };
    for (let i = 0; i < 40; i += 1) files[`f${String(i).padStart(2, '0')}.txt`] = `file ${i}\n`;
    const server = github({ head: commitOf(files) });
    const result = await audit(t, server);
    assert.equal(result.scan.checkedFiles, 41);
    assert.equal(server.peak, 4);
    assert.equal(server.active, 0);
  });

  test('a known bad source is reported even when nothing can be read', async (t) => {
    const [owner, name] = RULESET.indicators.find((item) => item.kind === 'source').value.split('/');
    const server = github({ owner, name, override: apiOf('/repos/', status(404)) });
    const result = await audit(t, server, { repository: `${owner}/${name}` });
    assert.deepEqual([result.repository, result.scan.risk, result.scan.coverage], [null, 'danger', 'unavailable']);
    assert.deepEqual(findings(result), ['IOC-SOURCE null']);
  });

  // The same requests over real Node sockets, to a server of this test on 127.0.0.1 only, so
  // chunked bodies, early closes and aborted downloads behave as they do with the service.
  test('real stream endings are read the same way', async (t) => {
    const files = { 'SKILL.md': '# Demo\n', 'tool.bin': peImage(), 'cut.txt': 'cut off\n', 'long.txt': 'long\n', 'moved.txt': 'moved\n' };
    const commit = commitOf(files);
    const seen = [];
    let flooded;
    const floodEnded = new Promise((resolve) => (flooded = resolve));
    const server = http.createServer((incoming, outgoing) => {
      seen.push(incoming.url);
      const name = incoming.url.split('/').at(-1);
      if (incoming.headers['x-host'] === API) {
        const body = incoming.url.startsWith('/repos/acme/demo-skills/git/trees/')
          ? { sha: commit.tree.sha, truncated: false, tree: commit.tree.entries }
          : incoming.url.includes('/commits/')
            ? { sha: commit.sha, commit: { tree: { sha: commit.tree.sha } } }
            : { full_name: 'acme/demo-skills', private: false, default_branch: 'main' };
        const text = JSON.stringify(body); // sent chunked, without a length
        outgoing.write(text.slice(0, 10));
        outgoing.end(text.slice(10));
      } else if (name === 'cut.txt') {
        outgoing.writeHead(200, { 'content-length': '8' });
        outgoing.write('cut', () => outgoing.socket.destroy());
      } else if (name === 'long.txt') {
        let sent = 0;
        const more = () => {
          while (!outgoing.destroyed && sent < 64 * MiB) {
            sent += 64 * 1024;
            if (!outgoing.write(Buffer.alloc(64 * 1024, 0x41))) return outgoing.once('drain', more);
          }
          return outgoing.end();
        };
        outgoing.on('close', () => flooded(sent));
        more();
      } else if (name === 'moved.txt') {
        outgoing.writeHead(302, { location: '/followed' });
        outgoing.end();
      } else {
        outgoing.end(commit.contents.get(name));
      }
    });
    t.mock.method(net.Socket.prototype, 'connect', connectSocket);
    t.mock.method(dns, 'lookup', (host, ...rest) => (host === '127.0.0.1' ? lookupName(host, ...rest) : refuse('lookup')()));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
    t.after(() => {
      agent.destroy();
      server.closeAllConnections();
      server.close();
    });
    const send = http.request;
    t.mock.method(https, 'request', (options, onResponse) => send({
      protocol: 'http:', hostname: '127.0.0.1', port: server.address().port, method: options.method,
      path: options.path, headers: { ...options.headers, 'x-host': options.hostname }, agent,
    }, onResponse));
    const result = await auditGitHub({ repository: 'acme/demo-skills' });
    assert.deepEqual(gaps(result), [['remoteError', 'cut.txt', 1], ['blobMismatch', 'long.txt', 1], ['redirect', 'moved.txt', 1]]);
    assert.deepEqual([result.commit, result.scan.coverage, result.scan.checkedFiles], [commit.sha, 'partial', 2]);
    assert.deepEqual(findings(result), ['REVIEW-BUNDLE tool.bin']);
    assert.ok(await floodEnded < 8 * MiB, 'the download was not dropped at the listed size');
    assert.ok(!seen.includes('/followed'), seen.join());
    assert.equal(seen.length, 8);
  });

  test('the report keeps no file content and leaves no timer behind', async (t) => {
    const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
    const before = timers();
    const server = github({ head: commitOf({ 'SKILL.md': '# Demo\n', 'secret.sh': '#!/bin/sh\n# synthetic-marker-value\nls\n' }) });
    const result = await audit(t, server);
    assert.equal(result.scan.coverage, 'complete');
    assert.doesNotMatch(JSON.stringify(result), /synthetic-marker-value|evil\.example/);
    assert.equal(timers(), before);
  });
});
