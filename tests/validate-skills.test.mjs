import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import {
  collectDocuments, readFences, checkLinks, checkTaskMessages, checkExamples, checkSkillFrontmatter, checkHtmlIds,
  identifyMessage, decodeIgnoreOutput, cleanupGitDirectory, createGitFixture, checkGitCases, extractSecretScanCommand, runSecretScanCheck,
  extractMarkdownAnchors, extractTaskTemplateContract, checkMemoryExamples, checkOfflineHtmlResources,
  allPassed, main, manualSuites, regressionSuites, runGroup, runSelected, runSuites, suiteFamilies, suiteGroups, suiteListIssues
} from '../scripts/validate-skills.mjs';
import { listFolder, ownedTemp } from './helpers/owned-temp.mjs';
import './helpers/record-temps.mjs';

const moduleURL = new URL('../scripts/validate-skills.mjs', import.meta.url).href;
// 자식이 만드는 임시 폴더도 목록에 적는다.
const recording = ['--import', new URL('./helpers/record-temps.mjs', import.meta.url).href];
const errors = out => out.diagnostics.filter(d => d.severity === 'error');
const ticks = '`'.repeat(3);
const readProject = file => fs.readFileSync(path.join(path.dirname(import.meta.dirname), file), 'utf8');
const guideFile = '.agents/skills/memory-execute/references/validation-scope.md';

test('offline HTML allows source links and rejects runtime script and stylesheet loads', t => {
  const html = [
    '<style>/* @import is text here */ main::before { content: "@import"; }</style>',
    '<script>var sample = \'<link rel="stylesheet" href="example.css">\';</script>',
    '<!-- <script src="example.js"></script> -->',
    '<main><a href="https://example.org/source">Source</a></main>'
  ];
  const markdown = tags => [ticks + 'html', ...tags, ticks].join('\n');
  const root = fixture(t, {
    'valid.md': markdown(html),
    'invalid.md': markdown([
      ...html,
      '<SCRIPT SRC="https://example.org/remote.js"></SCRIPT>',
      '<link href=relative.css rel="alternate StyleSheet">',
      '<link rel=preconnect href="https://example.org">',
      '<style>\n@import "theme.css";\n</style>'
    ])
  });
  const valid = checkOfflineHtmlResources([path.join(root, 'valid.md')]);
  assert.equal(valid.checked, 1);
  assert.deepEqual(errors(valid), []);
  const invalid = errors(checkOfflineHtmlResources([path.join(root, 'invalid.md')]));
  assert.deepEqual(invalid.map(entry => entry.line), [6, 7, 8, 10]);
});

// 회귀 fixture는 OS temp에만 두며 원본 저장소를 실패 상태로 바꾸지 않는다.
function fixture(t, documents = {}) {
  const root = ownedTemp(path.join(os.tmpdir(), 'grill-skills-fixture-'));
  for (const [file, contents] of Object.entries({ 'AGENTS.md': '# Instructions\n', 'README.md': '# Readme\n', ...documents })) {
    const absolute = path.join(root, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, contents);
  }
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
    assert(path.basename(root).startsWith('grill-skills-fixture-'));
    fs.rmSync(root, { recursive: true });
  });
  return root;
}

test('collection excludes memory/runtime and rejects missing required documents', t => {
  const root = fixture(t, {
    '.memory/private.md': '[bad](missing)',
    '.codeburn/runtime.md': '[bad](missing)',
    '.agents/skills/a/SKILL.md': '# A',
    '.agents/skills/a/node_modules/foreign.md': '[bad](missing)',
    'examples/a.md': '# Example',
    'docs/install.md': '# Install',
    'packaging/README.md': '# Packaging',
    'skills/prj-a/SKILL.md': '# Public'
  });
  assert.equal(collectDocuments(root).length, 7);
  fs.unlinkSync(path.join(root, 'AGENTS.md'));
  assert.throws(() => collectDocuments(root), /필수 문서/);
});

test('skill frontmatter accepts quoted, folded, literal, BOM and CRLF declarations', t => {
  const documents = {
    '.agents/skills/plain/SKILL.md': '---\nname: plain\ndescription: Useful instructions # note\n---\n',
    '.agents/skills/quoted/SKILL.md': '---\nname: "quoted" # note\ndescription: "Keep # and : inside quotes"\n---\n',
    '.agents/skills/single/SKILL.md': "---\nname: 'single'\ndescription: 'Owner''s # guide: useful'\n---\n",
    '.agents/skills/folded/SKILL.md': '\uFEFF---\r\nname: folded\r\ndescription: >-\r\n  Explain behavior\r\n  with real evidence.\r\nmetadata:\r\n  name: unrelated\r\n  description: nested\r\n---\r\n',
    '.agents/skills/literal/SKILL.md': '---\nname: literal\ndescription: |+ # note\n  First line\n\n  Second line\n---\n',
    '.agents/skills/escape/SKILL.md': '---\nname: escape\ndescription: "Unicode \\uD55C and newline \\n"\n---\n'
  };
  const root = fixture(t, documents);
  const out = checkSkillFrontmatter(root, collectDocuments(root));
  assert.equal(out.checked, 6);
  assert.deepEqual(errors(out), []);
});

test('skill frontmatter reports missing delimiters, keys and exact duplicate field lines', t => {
  const documents = {
    '.agents/skills/no-start/SKILL.md': '# No frontmatter',
    '.agents/skills/no-end/SKILL.md': '---\nname: no-end\ndescription: Useful\n',
    '.agents/skills/missing/SKILL.md': '---\nmetadata:\n  name: missing\n  description: nested\n---\n',
    '.agents/skills/duplicate/SKILL.md': '---\nname: duplicate\ndescription: Useful\nname: duplicate\n---\n'
  };
  const root = fixture(t, documents);
  const out = checkSkillFrontmatter(root, collectDocuments(root));
  const issues = errors(out);
  assert.equal(out.checked, 4);
  assert.equal(issues.length, 5);
  assert(issues.some(d => /문서 시작/.test(d.message)));
  assert(issues.some(d => /종료/.test(d.message)));
  assert.equal(issues.filter(d => /top-level 필드 없음/.test(d.message)).length, 2);
  assert.equal(issues.find(d => /중복/.test(d.message)).line, 4);
});

test('required frontmatter values reject empty, typed and unsupported scalars', t => {
  const values = ['', '# comment', '""', "''", 'null', '~', 'false', '42', '1e3', '0xFF', '[one]', '{a: b}', '*alias', '&anchor text', '!tag text', 'key: value', '"unterminated', "'unterminated", '"valid" trailing', '"unsupported\\N"', '>2'];
  for (const [index, value] of values.entries()) {
    const name = 'invalid-' + index;
    const file = `.agents/skills/${name}/SKILL.md`;
    const root = fixture(t, { [file]: `---\nname: ${name}\ndescription: ${value}\n---\n` });
    const out = checkSkillFrontmatter(root, collectDocuments(root));
    assert.equal(errors(out).length, 1, value);
    assert.equal(errors(out)[0].line, 3, value);
    assert.match(errors(out)[0].message, /description:/, value);
  }
});

test('frontmatter blocks reject invalid indentation and plain continuations', t => {
  for (const body of ['description: |\n', 'description: >\n    first\n  second\n', 'description: >\n\ttext\n', 'description: Plain\n  continuation\n', 'name: |\n  block\ndescription: Useful\n']) {
    const root = fixture(t, { '.agents/skills/block/SKILL.md': `---\n${body.startsWith('name:') ? '' : 'name: block\n'}${body}---\n` });
    assert(errors(checkSkillFrontmatter(root, collectDocuments(root))).length > 0, body);
  }
});

test('skill identity rejects folder mismatch, bad names and cross-file duplicates', t => {
  const documents = {
    '.agents/skills/folder/SKILL.md': '---\nname: different\ndescription: Useful\n---\n',
    '.agents/skills/Upper/SKILL.md': '---\nname: Upper\ndescription: Useful\n---\n',
    '.agents/skills/group-a/shared/SKILL.md': '---\nname: shared\ndescription: Useful\n---\n',
    '.agents/skills/group-b/shared/SKILL.md': '---\nname: shared\ndescription: Useful\n---\n'
  };
  const root = fixture(t, documents);
  const issues = errors(checkSkillFrontmatter(root, collectDocuments(root)));
  assert.equal(issues.length, 3);
  assert(issues.some(d => /디렉터리명/.test(d.message)));
  assert(issues.some(d => /kebab-case/.test(d.message)));
  assert(issues.some(d => /스킬 name 중복: shared; 최초/.test(d.message)));
});

test('frontmatter checking ignores ordinary and private markdown', t => {
  const root = fixture(t, { 'examples/SKILL.md': 'not a skill', '.memory/SKILL.md': 'private', '.agents/skills/real/reference.md': 'reference' });
  const out = checkSkillFrontmatter(root, collectDocuments(root));
  assert.equal(out.checked, 0);
  assert.deepEqual(errors(out), []);
});

test('HTML duplicate main IDs report the actual ID attribute and first source line', t => {
  const root = fixture(t, { 'README.md': `${ticks}html\n<main\n id=main-content></main>\n<main\n ID="main-content"></main>\n${ticks}\n` });
  const out = checkHtmlIds([path.join(root, 'README.md')]);
  assert.equal(out.checked, 2);
  assert.equal(errors(out).length, 1);
  assert.equal(errors(out)[0].line, 5);
  assert.match(errors(out)[0].message, /main-content.*최초 3행/);
});

test('HTML quoted attributes and data-id do not manufacture DOM identifiers', t => {
  const html = '<div title="a > b; id=shared; <span id=shared>" data-id="shared"></div>\n<span id=shared></span>\n<b id="Shared"></b>\n<i id=first id=shared></i>';
  const root = fixture(t, { 'README.md': `${ticks}html\n${html}\n${ticks}\n` });
  const out = checkHtmlIds([path.join(root, 'README.md')]);
  assert.equal(out.checked, 3);
  assert.deepEqual(errors(out), []);
});

test('non-ASCII whitespace remains part of HTML attribute names and unquoted values', t => {
  const html = '<div data\u00A0id=ghost></div><span id=ghost></span><div id=a\u00A0b></div><span id=a></span>';
  const root = fixture(t, { 'README.md': `${ticks}html\n${html}\n${ticks}\n` });
  const out = checkHtmlIds([path.join(root, 'README.md')]);
  assert.equal(out.checked, 3);
  assert.deepEqual(errors(out), []);
});

test('HTML tag tokenization does not treat non-ASCII whitespace as an attribute separator', t => {
  const html = '<div\u00A0id=shared></div\u00A0id=shared><span id=shared></span><custom-é id=unicode></custom-é>';
  const root = fixture(t, { 'README.md': `${ticks}html\n${html}\n${ticks}\n` });
  const out = checkHtmlIds([path.join(root, 'README.md')]);
  assert.equal(out.checked, 2);
  assert.deepEqual(errors(out), []);
});

test('raw text closing-tag quotes do not expose fake IDs after a greater-than sign', t => {
  const html = '<div id=actual></div><script>var text = 1;</script data="a > <span id=actual>"><p id=next></p>';
  const root = fixture(t, { 'README.md': `${ticks}html\n${html}\n${ticks}\n` });
  const out = checkHtmlIds([path.join(root, 'README.md')]);
  assert.equal(out.checked, 2);
  assert.deepEqual(errors(out), []);
});

test('empty and boolean ID attributes still take part in duplicate detection', t => {
  const root = fixture(t, { 'README.md': `${ticks}html\n<div id></div>\n<span id=""></span>\n${ticks}\n` });
  const out = checkHtmlIds([path.join(root, 'README.md')]);
  assert.equal(out.checked, 2);
  assert.equal(errors(out).length, 1);
});

test('HTML comments and raw text contents cannot create duplicate IDs', t => {
  const html = '<div id="actual"></div>\n<!-- <i id=actual></i> -->\n<script id="script-node">var source = "<i id=actual>";</script>\n<style>.rule { content: "<i id=actual>"; }</style>\n<textarea><i id=actual></textarea>\n<title><i id=actual></title>\n<plaintext><i id=actual>\n';
  const root = fixture(t, { 'README.md': `${ticks}html\n${html}\n${ticks}\n` });
  const out = checkHtmlIds([path.join(root, 'README.md')]);
  assert.equal(out.checked, 2);
  assert.deepEqual(errors(out), []);
  fs.writeFileSync(path.join(root, 'README.md'), `${ticks}html\n<div id=actual></div><!-- unfinished <span id=actual>\n${ticks}\n`);
  assert.deepEqual(errors(checkHtmlIds([path.join(root, 'README.md')])), []);
});

test('raw text element IDs themselves participate in HTML duplicate checking', t => {
  const root = fixture(t, { 'README.md': `${ticks}html\n<script id=shared type="text/plain"><div id=shared></script>\n<span id=shared></span>\n${ticks}\n` });
  const out = checkHtmlIds([path.join(root, 'README.md')]);
  assert.equal(out.checked, 2);
  assert.equal(errors(out).length, 1);
});

test('HTML fences have independent ID scopes and text fences are not HTML', t => {
  const root = fixture(t, { 'README.md': `${ticks}html\n<div id=shared></div>\n${ticks}\n${ticks}html\n<div id=shared></div>\n${ticks}\n${ticks}text\n<div id=shared><span id=shared></span></div>\n${ticks}\n` });
  const out = checkHtmlIds([path.join(root, 'README.md')]);
  assert.equal(out.checked, 2);
  assert.deepEqual(errors(out), []);
});

test('HTML IDs normalize numeric and common named references exactly once', t => {
  const pairs = [
    ['a&amp;b', 'a&#38;b'], ['A', '&#65'], ['&#x41;', 'A'], ['&quot;quoted', '&#34;quoted'], ['&nbsp;x', '\u00A0x'],
    ['&#x80;', '€'], ['&#0;', '\uFFFD'], ['&#xD800;', '\uFFFD'], ['&#x110000;', '\uFFFD'], ['&amp;lt;', '&#38;lt;']
  ];
  for (const [first, second] of pairs) {
    const root = fixture(t, { 'README.md': `${ticks}html\n<div id='${first}'></div>\n<span id='${second}'></span>\n${ticks}\n` });
    const out = checkHtmlIds([path.join(root, 'README.md')]);
    assert.equal(out.checked, 2);
    assert.equal(errors(out).length, 1, first + ' / ' + second);
  }
});

test('unsupported named ID references produce explicit partial-check diagnostics', t => {
  const root = fixture(t, { 'README.md': `${ticks}html\n<div id="&copy;"></div>\n<span id="©"></span>\n${ticks}\n` });
  const out = checkHtmlIds([path.join(root, 'README.md')]);
  assert.equal(out.checked, 1);
  assert.equal(out.skipped, 1);
  assert.equal(errors(out).length, 0);
  assert.match(out.diagnostics[0].message, /&copy;.*비교 제외/);
});

test('HTML fragments require an explicit reason and unclosed fences fail', t => {
  const root = fixture(t, { 'README.md': `<!-- skill-check: fragment — intentionally duplicated alternatives -->\n${ticks}html\n<div id=a><span id=a></span></div>\n${ticks}\n` });
  const file = path.join(root, 'README.md');
  const skipped = checkHtmlIds([file]);
  assert.equal(skipped.checked, 0);
  assert.equal(skipped.skipped, 1);
  fs.writeFileSync(file, `<!-- skill-check: fragment -->\n${ticks}html\n<div id=a></div>\n${ticks}\n`);
  assert.match(errors(checkHtmlIds([file]))[0].message, /구체적인 이유/);
  fs.writeFileSync(file, `${ticks}html\n<div id=a>\n`);
  assert.match(errors(checkHtmlIds([file]))[0].message, /닫히지 않은 HTML fence/);
});

test('broken local links report source line and normal links succeed', t => {
  const root = fixture(t, { 'README.md': '# Readme\n\n[missing](absent.md)\n[valid](AGENTS.md)\n' });
  const out = checkLinks(root, [path.join(root, 'README.md')]);
  assert.equal(errors(out).length, 1);
  assert.equal(errors(out)[0].line, 3);
  assert.match(errors(out)[0].message, /absent.md/);
  assert.equal(out.checked, 2);
});

test('reference links, angle paths, encoded spaces and hash characters', t => {
  const root = fixture(t, {
    'README.md': '[first](<a space.md>)\n[second](a%23b.md#heading)\n[manual][Guide]\n[guide]: <a space.md> "Manual"\n[missing][unknown]\n',
    'a space.md': '# Title', 'a#b.md': '# Heading'
  });
  const out = checkLinks(root, [path.join(root, 'README.md')]);
  assert.equal(out.checked, 3);
  assert.equal(errors(out).length, 1);
  assert.match(errors(out)[0].message, /reference 정의 없음/);
});

test('parentheses in local paths and link titles are handled', t => {
  const root = fixture(t, { 'README.md': '[manual](guide(v2).md "Version 2")', 'guide(v2).md': '# Guide' });
  assert.equal(errors(checkLinks(root, [path.join(root, 'README.md')])).length, 0);
});

test('long/nested/indented fences and inline code do not become real links', t => {
  const text = '````markdown\n```\n[fiction](missing.md)\n```\n````\n  ~~~text\n[fiction](also-missing.md)\n  ~~~\n`[code](missing.md)`\n[real](AGENTS.md)\n';
  const root = fixture(t, { 'README.md': text });
  assert.equal(readFences(text).fences.length, 2);
  const out = checkLinks(root, [path.join(root, 'README.md')]);
  assert.equal(out.checked, 1);
  assert.equal(errors(out).length, 0);
  assert.equal(out.skipped, 2);
});

test('repeated links reuse path resolution but keep each diagnostic and refresh on the next check', t => {
  const root = fixture(t, {
    'README.md': [
      '[first][bad]', '[ok](guide.md#title)', '[wrong](./guide.md#missing)',
      '[again](guide.md#missing)', '', '[bad]: guide.md#missing'
    ].join('\r\n'),
    'guide.md': '# Title\n'
  });
  const source = path.join(root, 'README.md'), guide = path.join(root, 'guide.md');
  const lookup = t.mock.method(fs, 'realpathSync');
  const out = checkLinks(root, [source]);
  assert.equal(out.checked, 4);
  assert.deepEqual(errors(out).map(d => d.line), [3, 4, 1]);
  assert(errors(out).every(d => d.file === source && d.message.includes('guide.md#missing')));
  assert.equal(lookup.mock.calls.filter(call => call.arguments[0] === guide).length, 1);

  fs.writeFileSync(guide, '# Title\n# Missing\n');
  assert.deepEqual(checkLinks(root, [source]), { checked: 4, skipped: 0, diagnostics: [] });
  fs.unlinkSync(guide);
  const absent = checkLinks(root, [source]);
  assert.equal(errors(absent).length, 4);
  assert(errors(absent).every(d => d.message.includes('링크 대상 없음')));
});

test('repeated link checks re-evaluate junction targets and never read excluded documents', t => {
  const external = fixture(t, { 'page.md': '# Public\n' });
  const root = fixture(t, {
    'README.md': '[first](alias/page.md#public)\n[again](alias/page.md#public)\n',
    'inside/page.md': '# Public\n',
    '.memory/page.md': '# Public\n'
  });
  const source = path.join(root, 'README.md'), link = path.join(root, 'alias');
  const reads = t.mock.method(fs, 'readFileSync');
  for (const [target, message] of [[path.join(root, 'inside'), null], [external, '저장소 밖'], [path.join(root, '.memory'), '사용자 .memory']]) {
    try { fs.symlinkSync(target, link, 'junction'); }
    catch (error) {
      if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('이 환경에서 junction 생성 불가'); return; }
      throw error;
    }
    try {
      const start = reads.mock.callCount();
      const out = checkLinks(root, [source]);
      assert.deepEqual(errors(out), []);
      assert.equal(out.checked, message ? 0 : 2);
      assert.equal(out.skipped, message ? 2 : 0);
      if (message) {
        assert(out.diagnostics.every(d => d.message.includes(message)));
        assert.deepEqual(reads.mock.calls.slice(start).map(c => c.arguments[0]), [source]);
      }
    } finally { fs.unlinkSync(link); }
  }
});

test('external URLs, placeholder paths and outside-repo links skip while supported anchors are checked', t => {
  const root = fixture(t, { 'README.md': '# Title\n[web](https://example.invalid)\n[mail](mailto:x@example.invalid)\n[plan](plans/{id}.md)\n[outside](../foreign.md)\n[heading](#title)' });
  const out = checkLinks(root, [path.join(root, 'README.md')]);
  assert.equal(errors(out).length, 0);
  assert.equal(out.skipped, 4);
  assert.equal(out.checked, 1);
  assert(out.diagnostics.every(d => d.message && d.line));
});

const target = { plan: '2026-09-30-example', phase: 'P01-core', task: 'P01-T01', folder: 'T01-work' };
const message = `fix(example): fixture\n\nPlan: ${target.plan}\nPhase: ${target.phase}\nTask: ${target.task}\n`;
function blueprint(commitMessage = message, taskID = target.task) {
  return `# Task\n\n- Plan ID: ${target.plan}\n- Phase ID: ${target.phase}\n- Task ID: ${taskID}\n\n## Commit Message\n\n~~~text\n${commitMessage.trimEnd()}\n~~~\n\n## Progress\n`;
}

test('task metadata and terminal trailers match their actual folders', t => {
  const file = `examples/phases/${target.plan}/${target.phase}/${target.folder}/task.md`;
  const root = fixture(t, { [file]: blueprint() });
  assert.equal(errors(checkTaskMessages(root, collectDocuments(root))).length, 0);
  fs.writeFileSync(path.join(root, file), blueprint(message, 'P02-T01'));
  const out = checkTaskMessages(root, collectDocuments(root));
  assert(out.diagnostics.some(d => /폴더 불일치/.test(d.message)));
  assert(out.diagnostics.some(d => /Task 식별자 불일치/.test(d.message)));
});

test('new messages reject nonterminal identifiers and duplicate keys', () => {
  assert(identifyMessage(message, target).ok);
  assert(!identifyMessage(message + '\n- More body\n', target).ok);
  assert(!identifyMessage(message + `\nPlan: ${target.plan}\n`, target).ok);
  assert(!identifyMessage(message.split('\n\n')[1], target).ok);
});

test('legacy identity accepts exact folder and rejects other phase or slug', () => {
  const old = message.replace(target.task, target.folder) + '\n- Body after identifiers\n';
  assert(identifyMessage(old, target, { legacy: true }).ok);
  assert(!identifyMessage(old, target).ok);
  assert(!identifyMessage(old, { ...target, phase: 'P02-core' }, { legacy: true }).ok);
  assert(!identifyMessage(old, { ...target, folder: 'T01-different' }, { legacy: true }).ok);
});

test('common template isolates its Task from later Plan metadata', t => {
  const file = '.agents/skills/memory-execute/references/templates.md';
  const root = fixture(t, { [file]: `## Task\n${blueprint()}\n## Plan\n- Plan ID: YYYY-MM-DD-feature\n` });
  const out = checkTaskMessages(root, collectDocuments(root));
  assert.equal(errors(out).length, 0);
  assert.equal(out.checked, 1);
  assert.equal(out.skipped, 1);
  fs.writeFileSync(path.join(root, file), `# Templates\n\n## Task\n${blueprint(message, 'T01-work')}\n## Plan\n- Plan ID: YYYY-MM-DD-feature\n`);
  const broken = checkTaskMessages(root, collectDocuments(root));
  assert(broken.diagnostics.some(d => /Task ID는 P01-T01/.test(d.message) && d.line === 8));
});

test('collection refuses an ancestor junction escaping the repository', t => {
  const root = fixture(t);
  const foreign = fixture(t, { 'skills/foreign.md': 'private' });
  const link = path.join(root, '.agents');
  try { fs.symlinkSync(foreign, link, 'junction'); }
  catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('이 환경에서 junction 생성 불가'); return; }
    throw error;
  }
  assert.throws(() => collectDocuments(root), /저장소 밖/);
  fs.unlinkSync(link);
  assert.equal(fs.readFileSync(path.join(foreign, 'skills/foreign.md'), 'utf8'), 'private');
});

test('git cleanup refuses a root symlink and leaves its target intact', t => {
  const targetRoot = fixture(t, { 'keep.md': 'keep' });
  const link = path.join(fixture(t), 'grill-skills-check-link');
  try { fs.symlinkSync(targetRoot, link, 'junction'); }
  catch (error) {
    if (['EPERM', 'EACCES'].includes(error.code)) { t.skip('이 환경에서 junction 생성 불가'); return; }
    throw error;
  }
  assert.throws(() => cleanupGitDirectory(link), /심볼릭 링크/);
  assert.equal(fs.readFileSync(path.join(targetRoot, 'keep.md'), 'utf8'), 'keep');
});

test('complete JavaScript is parsed without executing it; syntax errors fail', t => {
  const root = fixture(t, { 'README.md': `${ticks}javascript\nglobalThis.__skillExampleDidRun = true;\n${ticks}\n${ticks}js\nfunction broken( {\n${ticks}\n` });
  delete globalThis.__skillExampleDidRun;
  const out = checkExamples([path.join(root, 'README.md')]);
  assert.equal(out.checked, 2);
  assert.equal(errors(out).length, 1);
  assert.equal(globalThis.__skillExampleDidRun, undefined);
});

test('fragment requires a concrete reason; unmarked broken examples cannot skip', t => {
  const root = fixture(t, { 'README.md': `<!-- skill-check: fragment — options property only -->\n${ticks}javascript\noptions: { plugins: { tooltip: {} } }\n${ticks}\n` });
  let out = checkExamples([path.join(root, 'README.md')]);
  assert.equal(errors(out).length, 0);
  assert.equal(out.skipped, 1);
  assert.match(out.diagnostics[0].message, /options property/);
  fs.writeFileSync(path.join(root, 'README.md'), `<!-- skill-check: fragment -->\n${ticks}javascript\ninvalid {\n${ticks}\n`);
  out = checkExamples([path.join(root, 'README.md')]);
  assert.equal(errors(out).length, 1);
  assert.equal(out.skipped, 0);
  fs.writeFileSync(path.join(root, 'README.md'), `${ticks}javascript\nfunction broken( {\n${ticks}\n`);
  assert.equal(errors(checkExamples([path.join(root, 'README.md')])).length, 1);
});

test('HTML inline JS, external/data scripts, module and unclosed scripts are classified', t => {
  const html = '<script>var okay = 1;</script>\n<script>function broken( {</script>\n<script src="https://example.invalid/never-fetched.js"></script>\n<script type="application/json">{"a":1}</script>\n<script type="module">import x from "never-resolved-package";</script>';
  const root = fixture(t, { 'README.md': `${ticks}html\n${html}\n${ticks}\n` });
  const out = checkExamples([path.join(root, 'README.md')]);
  assert.equal(out.checked, 3);
  assert.equal(out.skipped, 2);
  assert.equal(errors(out).length, 1);
  fs.writeFileSync(path.join(root, 'README.md'), `${ticks}html\n<script type="module">import { from "broken";</script>\n${ticks}\n`);
  assert.equal(errors(checkExamples([path.join(root, 'README.md')])).length, 1);
  fs.writeFileSync(path.join(root, 'README.md'), `${ticks}html\n<script>var okay = 1;\n${ticks}\n`);
  assert.match(errors(checkExamples([path.join(root, 'README.md')]))[0].message, /닫히지 않은 HTML script/);
});

test('unclosed fence is an explicit failure', t => {
  const root = fixture(t, { 'README.md': `${ticks}javascript\nvar okay = 1;\n` });
  assert.match(errors(checkExamples([path.join(root, 'README.md')]))[0].message, /닫히지 않은 코드 fence/);
});

test('data attributes and quoted attribute text cannot hide broken JavaScript', t => {
  const html = '<script data-src="metadata" data-type="application/json" title=" src=fake type=application/json ">function broken( {</script>';
  const root = fixture(t, { 'README.md': `${ticks}html\n${html}\n${ticks}\n` });
  const out = checkExamples([path.join(root, 'README.md')]);
  assert.equal(out.checked, 1);
  assert.equal(out.skipped, 0);
  assert.equal(errors(out).length, 1);
});

test('legacy classic JavaScript MIME aliases report syntax errors instead of skipping them', t => {
  const aliases = ['application/x-javascript', 'text/javascript1.5', 'text/jscript', 'text/x-ecmascript', 'TEXT/LIVESCRIPT'];
  const html = aliases.map(type => `<script type="${type}">function broken( {</script>`).join('\n');
  const root = fixture(t, { 'README.md': `${ticks}html\n${html}\n${ticks}\n` });
  const out = checkExamples([path.join(root, 'README.md')]);
  assert.equal(out.checked, aliases.length);
  assert.equal(errors(out).length, aliases.length);
  assert.equal(out.skipped, 0);
});

test('quoted greater-than and script text inside JavaScript do not create false failures', t => {
  const html = '<script title="a > b">var source = "<script>";</script>\n<script-holder>metadata</script-holder>';
  const root = fixture(t, { 'README.md': `${ticks}html\n${html}\n${ticks}\n` });
  const out = checkExamples([path.join(root, 'README.md')]);
  assert.equal(out.checked, 1);
  assert.equal(errors(out).length, 0);
});

test('NUL ignore records distinguish negation, escaped literal and malformed output', () => {
  const records = decodeIgnoreOutput('.gitignore\0' + '1\0!keep.txt\0keep.txt\0.gitignore\0' + '2\0\\!literal\0!literal\0');
  assert.equal(records.get('keep.txt').ignored, false);
  assert.equal(records.get('!literal').ignored, true);
  assert.equal(decodeIgnoreOutput('').size, 0);
  assert.throws(() => decodeIgnoreOutput('.gitignore\0' + '1\0*.txt\0'), /NUL/);
});

test('cleanup refuses directories it does not own', t => {
  const root = fixture(t, { 'keep.md': 'keep' });
  assert.throws(() => cleanupGitDirectory(root), /소유한 OS temp/);
  assert.equal(fs.readFileSync(path.join(root, 'keep.md'), 'utf8'), 'keep');
});

test('module import is quiet and does not trigger validation', t => {
  const root = fixture(t);
  const run = spawnSync(process.execPath, [...recording, '--input-type=module', '-e', `await import(${JSON.stringify(moduleURL)});`], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, '');
  assert.deepEqual(fs.readdirSync(root).sort(), ['AGENTS.md', 'README.md']);
});

test('fixture process returns exit 1 for a broken link and preserves its files', t => {
  const root = fixture(t, { 'README.md': '[broken](absent.md)', '.memory/current.md': 'unchanged' });
  const before = fs.readFileSync(path.join(root, '.memory/current.md'), 'utf8');
  const source = `import { main } from ${JSON.stringify(moduleURL)}; process.exitCode = main({root:${JSON.stringify(root)},runRegressionTests:false});`;
  const run = spawnSync(process.execPath, [...recording, '--input-type=module', '-e', source], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stdout, /\[FAIL links\].*README.md:1/);
  assert.match(run.stdout, /git: checked=21, skipped=0, errors=0/);
  assert.equal(fs.readFileSync(path.join(root, '.memory/current.md'), 'utf8'), before);
  assert.equal(fs.existsSync(path.join(root, '.git')), false);
});

test('main reports frontmatter and HTML failures without mutating source documents', t => {
  const runMain = root => spawnSync(process.execPath, [...recording, '--input-type=module', '-e', `import { main } from ${JSON.stringify(moduleURL)}; process.exitCode = main({root:${JSON.stringify(root)},runRegressionTests:false});`], { cwd: root, encoding: 'utf8', timeout: 30000 });
  const skill = '.agents/skills/sample/SKILL.md';
  const root = fixture(t, { [skill]: '---\nname: sample\ndescription: Useful test fixture\n---\n', 'README.md': `${ticks}html\n<main id=main-content></main>\n${ticks}\n`, '.memory/current.md': 'must stay unchanged' });
  const sources = [skill, 'README.md', '.memory/current.md'];
  const before = sources.map(file => fs.readFileSync(path.join(root, file), 'utf8'));
  const valid = runMain(root);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  assert.match(valid.stdout, /frontmatter: checked=1, skipped=0, errors=0/);
  assert.match(valid.stdout, /html-ids: checked=1, skipped=0, errors=0/);
  sources.forEach((file, index) => assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), before[index]));
  fs.writeFileSync(path.join(root, skill), '---\nname: sample\ndescription: null\n---\n');
  const badFrontmatter = runMain(root);
  assert.equal(badFrontmatter.status, 1);
  assert.match(badFrontmatter.stdout, /\[FAIL frontmatter\].*SKILL.md:3/);
  fs.writeFileSync(path.join(root, skill), before[0]);
  fs.writeFileSync(path.join(root, 'README.md'), `${ticks}html\n<main id=main-content><main id=main-content></main></main>\n${ticks}\n`);
  const badIds = runMain(root);
  assert.equal(badIds.status, 1);
  assert.match(badIds.stdout, /\[FAIL html-ids\].*README.md:2.*main-content/);
  assert.equal(fs.readFileSync(path.join(root, '.memory/current.md'), 'utf8'), before[2]);
  assert.equal(fs.existsSync(path.join(root, '.git')), false);
});

test('public CLI rejects test-only root options before running checks', t => {
  const root = fixture(t);
  const run = spawnSync(process.execPath, [...recording, fileURLToPath(moduleURL), '--root', root], { cwd: root, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /CLI 옵션 없음/);
  assert.equal(run.stdout, '');
});

// 실제 작업이 시작되지 않도록 사용법 오류로 끝나는 인자만 쓴다.
for (const [script, status, ...args] of [
  ['scripts/validate-skills.mjs', 1, '--no-such-option'],
  ['scripts/build-skills.mjs', 1, '--no-such-option'],
  ['scripts/eval-skill-behavior.mjs', 1, '--no-such-option'],
  ['scripts/measure-skill-routing.mjs', 1, '--no-such-option'],
  ['scripts/prepare-skills-cutover.mjs', 1, '--no-such-option'],
  ['.agents/skills/memory-execute/references/working-files.mjs', 2],
  // 판별 함수는 두 파일에만 있다. 나머지 네 파일은 validate-skills.mjs의 함수를 쓴다.
]) for (const old of /validate-skills|working-files/.test(script) ? [false, true] : [false]) test('a linked path runs the same command and an import runs nothing: ' + path.basename(script) + (old ? ' without import.meta.main' : ''), t => {
  const project = path.dirname(import.meta.dirname), audit = '.agents/skills/skill-audit/references/audit-';
  const modules = ['scripts', 'tests/helpers'].flatMap(folder => fs.readdirSync(path.join(project, folder)).map(name => folder + '/' + name));
  const parent = fs.realpathSync(fixture(t, Object.fromEntries([script, audit + 'core.mjs', audit + 'rules.mjs', ...modules]
    .map(file => ['copy/' + file, fs.readFileSync(path.join(project, file))]))));
  const copy = path.join(parent, 'copy'), real = path.join(copy, script), linked = path.join(parent, 'linked'), file = path.join(parent, '-');
  const url = pathToFileURL(real).href, linkedURL = pathToFileURL(path.join(linked, script)).href;
  const load = 'import(' + JSON.stringify(url) + ')', source = 'await ' + load;
  const worker = (...call) => 'new (require("node:worker_threads").Worker)(' + call.map(value => JSON.stringify(value)).join(', ') + ').on("exit", code => { process.exitCode = code; })';
  fs.writeFileSync(path.join(parent, 'app.js'), load);
  // 시험을 부른 쪽의 Node 설정은 물려주지 않는다. 링크를 다루는 옵션이 섞이면 시작 파일의 주소가 달라진다.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^NODE_/i.test(name)));
  const run = (cwd, ...argv) => {
    const env = typeof argv[0] === 'object' ? { ...clean, ...argv.shift() } : clean;
    const { status, stdout, stderr } = spawnSync(process.execPath, argv, { cwd, env, input: source, encoding: 'utf8', timeout: 30000 });
    return { status, stdout, stderr };
  };
  const plain = run(parent, real, ...args), text = fs.readFileSync(real, 'utf8'), call = 'startedDirectly(import.meta)';
  assert.equal(plain.status, status, plain.stderr);
  assert.notEqual(plain.stdout + plain.stderr, '');
  // 이제 사본은 시작할 때 자기 주소를 먼저 출력한다. 나머지는 고치기 전과 같아야 한다.
  // Node 22.18보다 낮은 버전과 23, 24.0~24.1에는 import.meta.main이 없다. 로더가 시작 파일의 주소 뒤에 ?를 붙여도 실행한다.
  assert.equal(text.split(call).length, 2);
  fs.writeFileSync(real, text.replace(call, () => (old ? 'startedDirectly({ url: import.meta.url + "?old" })' : call) + ' && !console.log(import.meta.url)'));
  // 정확히 한 번, Node가 시작 파일로 연 모듈만 시작해야 한다.
  const from = address => ({ ...plain, stdout: address + '\n' + plain.stdout }), direct = from(url), silent = { status: 0, stdout: '', stderr: '' };
  // 링크는 저장소 폴더, 스크립트가 든 폴더, 스크립트 파일에 건다. Windows에서는 파일 링크를 만들 권한이 따로 필요하다.
  const links = [[copy, linked], [path.dirname(real), path.join(parent, 'folder')], ...process.platform === 'win32' ? [] : [[real, file], [real, path.join(parent, 'file.mjs')]]];
  const inner = links.slice(1).map(([target, link]) => target === real ? link : path.join(link, path.basename(script)));
  const cases = [
    [direct, parent, real, ...args],
    [direct, parent, path.join(linked, script), ...args],
    [direct, linked, script, ...args],
    ...inner.map(start => [direct, parent, start, ...args]),
    // 시작 파일을 같은 주소로 미리 불러오면 Node는 그 파일을 다시 실행하지 않는다. 그래서 미리 불러올 때 실행한다.
    [direct, parent, '--import', url, real, ...args],
    // 다른 모듈을 먼저 불러오거나 링크를 그대로 두는 옵션을 써도 시작한다. --preserve-symlinks-main은 여러 곳에 적을 수 있고 뒤집을 수도 있다. 저장소 폴더의 링크에서는 옆 파일을 찾으므로 안내까지 같다.
    ...[[url, '--import', 'data:text/javascript,'], [url, '--preserve-symlinks'], [linkedURL, '--preserve-symlinks-main'], [linkedURL, '--preserve_symlinks_main'], [linkedURL, { NODE_PRESERVE_SYMLINKS_MAIN: '1' }], [linkedURL, { NODE_OPTIONS: '--no-warnings --preserve-symlinks-main' }],
      [linkedURL, { NODE_OPTIONS: '"--preserve-symlinks-main"' }], [url, { NODE_OPTIONS: '--preserve-symlinks-main' }, '--no-preserve-symlinks-main']]
      .map(([address, ...option]) => [from(address), parent, ...option, path.join(linked, script), ...args]),
    // 작업자 스레드는 부모의 -e를 물려받는다.
    ...[[url, real], [url, path.join(linked, script)], [linkedURL, path.join(linked, script), '--preserve-symlinks-main']]
      .map(([address, start, ...option]) => [from(address), parent, ...option, '-e', worker(start, { argv: args })]),
    // 불러오기만 하면 조용하다. 이때 argv[1]은 없거나, -e 뒤의 첫 인자거나, 표준 입력을 뜻하는 -거나, 확장자를 뺀 시작 파일이다. 이름이 -인 파일 링크가 있어도 같다.
    ...[[], ['-e', source], ['-e', source, real, ...args], ['-', ...args]].map(argv => [silent, parent, '--input-type=module', ...argv]),
    [silent, parent, 'app'], [silent, parent, '--import', url, 'app'], [silent, parent, '-e', worker(load, { eval: true })],
  ];
  let results, kept;
  // 링크는 임시 사본만 가리킨다. 사본을 지우기 전에 링크를 먼저 지운다.
  try {
    for (const [target, link] of links) fs.symlinkSync(target, link, 'junction');
    results = cases.map(([, ...call]) => run(...call));
    kept = inner.map(start => run(parent, '--preserve-symlinks-main', start, ...args));
  } finally {
    for (const [, link] of links) if (fs.lstatSync(link, { throwIfNoEntry: false })) fs.unlinkSync(link);
  }
  assert.deepEqual(results, cases.map(([expected]) => expected));
  // --preserve-symlinks-main을 쓰면 Node는 옆 파일을 링크가 놓인 자리에서 찾는다. 옆 파일이 없어 오류로 끝나더라도, 아무 일 없이 성공하면 안 된다.
  for (const { status, stdout, stderr } of kept) assert.ok(status > 0 && stdout + stderr, 'exit ' + status);
});

test('isolated Git checks discard inherited repository/config/index environment', t => {
  const root = fixture(t);
  const index = path.join(root, 'must-not-be-created');
  const source = `import { checkGitCases } from ${JSON.stringify(moduleURL)}; const out = checkGitCases(); console.log(JSON.stringify(out)); process.exitCode = out.diagnostics.some(d=>d.severity==='error')?1:0;`;
  const run = spawnSync(process.execPath, [...recording, '--input-type=module', '-e', source], {
    cwd: root, encoding: 'utf8', timeout: 30000,
    env: {
      ...process.env, GIT_DIR: path.join(root, 'not-a-repo'), git_work_tree: root,
      GIT_INDEX_FILE: index, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'invalid', GIT_CONFIG_VALUE_0: 'bad'
    }
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(JSON.parse(run.stdout).checked, 21);
  assert.equal(fs.existsSync(index), false);
  assert.equal(fs.existsSync(path.join(root, '.git')), false);
});

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(moduleURL)), '..');
const referenceSource = file => fs.readFileSync(path.join(repositoryRoot, '.agents/skills/memory-execute/references', file), 'utf8');
const commitCheckSource = () => referenceSource('commit-check.md');

test('documented secret scan command is extracted once and missing, duplicate or unsafe forms fail', () => {
  assert.deepEqual(extractSecretScanCommand(commitCheckSource()),
    ['diff', '--cached', '--no-textconv', '--no-ext-diff', '-i', '-Gpassword|passwd|secret|api[_-]?key|token|private[_-]?key|credential', '--name-only']);
  const command = "`git diff --cached -i -G'token' --name-only`";
  assert.deepEqual(extractSecretScanCommand(`Run ${command}.\n<!-- ${command} -->\n`), ['diff', '--cached', '-i', '-Gtoken', '--name-only']);
  for (const [text, message] of [
    ['Use `git diff --cached --name-status` only.', /정확히 하나.*0개/],
    [`${command}\n\n${command}`, /정확히 하나.*2개/],
    [`${command}\n\n${ticks}sh\ngit diff --cached -G'token' --name-only\n${ticks}\n`, /정확히 하나.*2개/],
    ["`git diff --cached -G'token' --name-only; cat .env`", /shell 연산자/],
    ["`git diff --cached -G'token' --name-only --output=leak.txt`", /허용하지 않는 인자/],
    ["`git diff --cached --textconv -G'token' --name-only`", /허용하지 않는 인자/],
    ['`git diff --cached --name-only`', /-G 패턴/],
    ["`git diff --cached -G'token --name-only`", /닫히지 않은 따옴표/]
  ]) assert.throws(() => extractSecretScanCommand(text), message);
});

// 변환기·외부 diff를 막은 형태에서 한 가지 조건만 바꿔 위반 대조를 만든다.
const safeScan = ['diff', '--cached', '--no-textconv', '--no-ext-diff'];
/** run이 도는 동안만 임시 폴더를 이 시험의 소유 폴더로 바꾼다. 같은 때에 도는 다른 검사의 폴더는 보이지 않는다. run은 동기여야 한다. */
function withoutLeftovers(run) {
  const own = ownedTemp(path.join(fs.realpathSync(os.tmpdir()), 'grill-skills-left-'));
  const names = ['TEMP', 'TMP', 'TMPDIR'], before = names.map(name => process.env[name]);
  try {
    for (const name of names) process.env[name] = own;
    assert.equal(os.tmpdir(), own);
    run();
    assert.deepEqual(fs.readdirSync(own).filter(name => name !== listFolder), []);
  } finally {
    names.forEach((name, index) => { if (before[index] === undefined) delete process.env[name]; else process.env[name] = before[index]; });
    fs.rmSync(own, { recursive: true });
  }
}

test('leftover checks see only the folders of their own run', t => {
  const shared = os.tmpdir();
  withoutLeftovers(() => {
    // 같은 때에 도는 다른 검사가 공용 임시 폴더에 만든 것이다.
    const other = ownedTemp(path.join(shared, 'grill-skills-check-'));
    t.after(() => fs.rmSync(other, { recursive: true }));
    const { directory } = createGitFixture();
    cleanupGitDirectory(directory);
  });
  assert.equal(os.tmpdir(), shared);
  let left;
  assert.throws(() => withoutLeftovers(() => { left = createGitFixture().directory; }), error => error.code === 'ERR_ASSERTION' && error.actual.length === 1 && error.actual[0] === path.basename(left));
  assert.equal(fs.existsSync(left), false);
  assert.equal(os.tmpdir(), shared);
});

test('documented tracked-memory queries find records in any letter case', () => {
  const references = path.join(repositoryRoot, '.agents/skills/memory-execute/references');
  const { directory, git } = createGitFixture();
  try {
    const ok = args => { const run = git(args); assert.equal(run.status, 0, run.stderr); return run.stdout; };
    ok(['init', '-q']);
    const blob = git(['hash-object', '-w', '--stdin'], { input: 'record\n' }).stdout.trim();
    // 대소문자를 구분하지 않는 파일 시스템에서도 같은 자료가 되도록 index에 바로 적는다.
    for (const file of ['.MEMORY/history/a.md', '.memory/current.md', '.memory-old/b.md', 'sub/.memory/c.md']) ok(['update-index', '--add', '--cacheinfo', '100644,' + blob + ',' + file]);
    const found = ['.MEMORY/history/a.md', '.memory/current.md'];
    for (const [file, wanted, expected] of [
      ['conventions.md', 1, found.join('\0') + '\0'],
      ['scenarios.md', 1, found.join('\0') + '\0'],
      ['commit-check.md', 1, found.map(name => '100644 ' + blob + ' 0\t' + name + '\0').join('')],
    ]) {
      const text = fs.readFileSync(path.join(references, file), 'utf8');
      const commands = [...text.matchAll(/`git ([^`]*ls-files [^`]*-- \.memory)`/g)].map(match => match[1].split(' '));
      assert.equal(commands.length, wanted, file);
      for (const args of commands) {
        assert.equal(ok(args), expected, file);
        // 경로를 글자 그대로 읽게 한 환경에서는 0개가 아니라 오류여야 한다.
        const literal = git(['--literal-pathspecs', ...args]);
        assert.notEqual(literal.status, 0, file);
        assert.equal(literal.stdout, '', file);
      }
    }
  } finally { cleanupGitDirectory(directory); }
});

test('Git candidate guidance requires literal staging and recovery queries', () => {
  const commitCheckText = commitCheckSource().replace('--literal-pathspecs add --', 'add --');
  const resumeText = fs.readFileSync(path.join(repositoryRoot, '.agents/skills/memory-execute/references/resume.md'), 'utf8')
    .replace('--literal-pathspecs ls-tree', 'ls-tree');
  for (const input of [{ commitCheckText }, { resumeText }]) {
    assert.match(errors(checkGitCases(input)).map(d => d.message).join('\n'), /리터럴 경로 명령 누락/);
  }
});

function candidateFixture(t) {
  const { directory, git } = createGitFixture();
  t.after(() => cleanupGitDirectory(directory));
  const run = (args, options) => {
    const result = git(args, options);
    assert.equal(result.status, 0, result.error?.message || result.stderr);
    return result.stdout;
  };
  const records = (args, options) => {
    const fields = run(args, options).split('\0');
    assert.equal(fields.pop(), '');
    return fields.sort();
  };
  const selected = ['[id]/page.ts', '한 글/샘플 파일.ts'];
  const neighbours = ['d/page.ts', 'i/page.ts'];
  const user = 'i/page.ts';
  const all = [...selected, ...neighbours];
  const write = (file, value) => fs.writeFileSync(path.join(directory, file), value + '\n');
  const literal = ['--literal-pathspecs'];
  const add = files => run([...literal, 'add', '--', ...files]);
  const staged = options => records(['diff', '--cached', '--no-renames', '--name-only', '-z'], options);
  const index = (files, options) => records([...literal, 'ls-files', '--stage', '-z', '--', ...files], options);
  const working = () => all.map(file => fs.readFileSync(path.join(directory, file)));
  run(['init', '-q']);
  run(['config', 'user.name', 'fixture']);
  run(['config', 'user.email', 'fixture@example.invalid']);
  for (const file of all) {
    fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    write(file, 'base');
  }
  add(all);
  run(['commit', '-qm', 'base']);
  write(user, 'user staged');
  add([user]);
  for (const file of all) write(file, 'working ' + file);
  return { directory, write, run, records, selected, neighbours, user, all, add, staged, index, working, literal };
}

for (const mode of ['path-limited', 'temporary index']) {
  test('literal Git candidates preserve partial staging: ' + mode, t => {
    const { run, records, selected, neighbours, user, add, staged, index, working, literal } = candidateFixture(t);
    const initial = index(neighbours);
    const bytes = working();
    assert.deepEqual(staged(), [user]);
    assert.deepEqual(records([...literal, 'ls-files', '-z', '--', ...selected]), selected);

    add(selected);
    const reviewed = index(selected);
    assert.deepEqual(staged(), [...selected, user].sort());
    assert.deepEqual(index(neighbours), initial);
    assert.deepEqual(working(), bytes);
    const temporary = { taskIndex: true };
    run(['read-tree', 'HEAD'], temporary);
    run(['update-index', '-z', '--index-info'], { ...temporary, input: reviewed.join('\0') + '\0' });
    assert.deepEqual(index(selected, temporary), reviewed);
    assert.deepEqual(staged(temporary), selected);
    if (mode === 'path-limited') {
      run([...literal, '-c', 'core.fsmonitor=false', 'diff', '--quiet', '--ignore-submodules=none', '--', ...selected]);
      assert.deepEqual(records([...literal, 'ls-files', '-v', '-z', '--', ...selected]), selected.map(file => 'H ' + file));
      run([...literal, 'commit', '--only', '-F', '-', '--', ...selected], { input: 'selected\n' });
    } else {
      run(['commit', '-qm', 'selected'], temporary);
    }

    // 복구 시에도 전체 변경 집합과 저장해 둔 stage 0 mode·OID를 각각 확인한다.
    assert.deepEqual(records(['diff', '--no-renames', '--name-status', '-z', 'HEAD^', 'HEAD']),
      ['M', 'M', ...selected].sort());
    const tree = records(['--no-replace-objects', ...literal, 'ls-tree', '-z', 'HEAD', '--', ...selected]);
    assert.deepEqual(tree, reviewed.map(row => row.replace(/^(\d+) (\w+) 0\t/, '$1 blob $2\t')));
    assert.deepEqual(staged(), [user]);
    assert.deepEqual(index(neighbours), initial);
    assert.deepEqual(working(), bytes);
  });
}

test('mixed candidates stop before add and a broad pathspec fails the index comparison', t => {
  const { run, records, selected, neighbours, user, all, index, working, staged, literal } = candidateFixture(t);
  const before = index(all);
  const bytes = working();
  const preflight = files => {
    const existing = new Set(staged());
    if (files.some(file => existing.has(file))) throw new Error('mixed user staging');
  };
  assert.throws(() => preflight([user]), /mixed user staging/);
  assert.deepEqual(index(all), before);
  preflight(selected);
  // 의도적인 위반 대조는 임시 저장소의 조회와 별도 index에만 적용한다.
  const expanded = records(['ls-files', '-z', '--', ...selected]);
  assert.deepEqual(expanded, [...all].sort());
  const temporary = { taskIndex: true };
  run(['read-tree', 'HEAD'], temporary);
  run(['add', '--', ...selected], temporary);
  assert.deepEqual(staged(temporary), [...all].sort());
  assert.notDeepEqual(staged(temporary), selected);
  assert.notDeepEqual(index(neighbours, temporary), index(neighbours));
  // 이웃에도 staged 변경이 있을 때 소유가 분명한 후보만 되돌린다.
  run([...literal, 'add', '--', ...selected]);
  run([...literal, 'restore', '--staged', '--', ...selected]);
  assert.deepEqual(index(all), before);
  assert.deepEqual(staged(), [user]);
  assert.deepEqual(working(), bytes);

  // 승인된 추적 해제 역시 실제 파일과 이웃의 index를 보존한다.
  const preserved = index(neighbours);
  run([...literal, 'rm', '--cached', '--', ...selected]);
  assert.deepEqual(index(selected), []);
  assert.deepEqual(index(neighbours), preserved);
  assert.deepEqual(staged(), [...selected, user].sort());
  assert.deepEqual(working(), bytes);
});

const sha256 = value => createHash('sha256').update(value).digest('hex');
const preservedGroups = ['index', 'staged', '작업 트리'];

/** 기록 형식, 조회, 결과별 행동을 규칙 문서에서 읽는다. 문서가 바뀌면 아래 시험도 바뀐 내용으로 실행된다. */
function preservedGuide() {
  const section = (file, heading) => {
    const found = referenceSource(file).split('\n' + heading + '\n');
    assert.equal(found.length, 2, file + ' ' + heading);
    return found[1].split(/\n#{2,3} /)[0];
  };
  const only = (text, pattern) => {
    const found = [...text.matchAll(pattern)];
    assert.equal(found.length, 1, String(pattern));
    return found[0][1];
  };
  const rule = section('commit-check.md', '### 보존 지문'), formatLine = /^`- (보존 지문: [^`]+)`$/gm;
  const format = only(rule, formatLine), suffix = only(rule, /`( · 읽지 못함 <N>개)`/g), finished = only(rule, /`( · 끝남)`/g);
  assert.equal(only(referenceSource('templates.md'), formatLine), format);
  assert.deepEqual(format.match(/<[^>]+>/g), ['<시각>', '<SHA>', '<N>', '<목록 링크>', ...preservedGroups.flatMap(() => ['<N>', '<64자리>'])]);
  for (const value of ['file:<내용 SHA256>', 'link:<대상 문자열 SHA256>', 'absent', 'unread']) assert(rule.includes('`' + value + '`'), value);
  // 아래 계산이 따르는 문장이다. 문서에서 빠지거나 바뀌면 계산도 함께 고친다.
  for (const text of ['후보(승인된 추적 해제 경로 포함)를 빼고', '`.memory` 아래(대소문자 무시)도 뺀다', '`HEAD 없음`', '상태 코드를 넣지 않는다', '이전 경로도 넣고', '한 번만 넣는다', '같은 실행의 대조에서는 `unread`도 값으로 비교해 계속하고', '소문자 16진수', '`<경로>` NUL `<값>` NUL을 경로의 바이트 순서로', '후보와 같은 파일에 남은 사용자 변경']) assert(rule.includes(text), text);
  assert(section('commit-check.md', '## Staging').includes('후보와 같은 파일에 남은 사용자 변경은 그 값에 없으므로 작업 트리 지문을 따로 대조한다'));
  // 표시를 붙이고 지우는 때는 정의와 그 절차에 모두 있어야 한다.
  for (const [heading, text] of [['### 보존 지문', '커밋을 확인해 Commit Status를 committed로 바꾸거나 커밋 없이 Task를 끝낼 때는, 같은 편집에서 줄 끝에 ` · 끝남`을 붙인다. 후보를 다시 추가할 때 새로 적는 줄에는 표시가 없다. 커밋 단계가 끝나지 않은 것이 나중에 드러나면 표시를 지운다. 표시가 있으면 커밋 단계가 끝난 것이고, 없으면 아직 끝나지 않은 것이다.'], ['### 완료 직후 Task 기록 재검사', '커밋 단계가 끝나지 않은 것이면 같은 교체에서 [보존 지문](#보존-지문) 줄의 `끝남`도 지운다.'], ['## Commit Intent', 'Commit Status `committed`. 같은 편집에서 [보존 지문](#보존-지문) 줄에 `끝남`을 붙인다'], ['## No Commit', '[보존 지문](#보존-지문) 줄이 있고 `끝남`이 없으면 done을 쓸 때 붙인다.']]) assert(section('commit-check.md', heading).includes(text), heading);
  const query = name => only(rule, new RegExp('^\\| ' + name + ' \\| `git ([^`]+)` \\|', 'gm')).split(' ');
  const compare = section('resume.md', '### 보존 지문 대조');
  // 두 완료 처리 절로 곧장 들어와도 표시가 없는 줄이면 이 표를 먼저 본다.
  for (const heading of ['### 커밋 확인 뒤 완료 처리 중단', '### done 뒤 완료 처리 중단']) assert(section('resume.md', heading).includes('[보존 지문](commit-check.md#보존-지문) 줄이 있는데 `끝남`이 없으면 [대조](#보존-지문-대조)부터 한다.'), heading);
  for (const text of ['세 묶음을 다시 계산한다. 해결되지 않은 커밋 의도 때문에 대조할 때는 줄에 `끝남` 표시가 있어도 그 줄로 계산한다', '늘어난 경로도 작업 트리에서 뺀다']) assert(compare.includes(text), text);
  const rows = [...compare.matchAll(/^\| ([^|]+) \| ([^|]+) \| \*\*([^*]+)\*\* — ([^|]+) \|$/gm)].map(row => row.slice(1));
  assert.deepEqual(rows, [
    ['커밋 단계 끝남', '보존 지문 줄에 `끝남` 표시가 있다. 줄이 없으면 Commit Status가 committed이고 commit 보고에 대조 결과가 있거나, Task가 이미 done이다. 해결되지 않은 커밋 의도(prepared·failed)가 있으면 이 행이 아니다', '대조 안 함', 'Task가 done이면 [done 뒤](#done-뒤-완료-처리-중단), done이 아니고 Commit Status가 committed면 [커밋 확인 뒤](#커밋-확인-뒤-완료-처리-중단) 완료 처리 절을 따른다. 둘 다 아니면(다시 열었거나 재검사로 되돌린 Task) task.md의 재개 단계로 이어 간다'],
    ['추가 전', '이 Task가 후보를 추가했다는 기록(보존 지문 줄이나 추가했다고 적은 Staging 결과), 커밋 의도, 이 Task의 커밋이 모두 없다. 사용자가 직접 stage한 후보와 그 index를 점검한 기록만 있어도 같다', '다음 단계', '대조하지 않고 Task의 다음 적용 단계로 진행한다'],
    ['확인할 수 없음', '줄이 없거나 형식이 다르다. 후보 목록을 읽을 수 없거나, 줄에 적힌 후보 수와 목록의 경로 수가 다르다. 기록이나 지금 계산에 읽지 못한 항목이 있다', '차단', '사용자 변경을 그대로 두고 복구와 재시도를 멈춘다. 빠진 근거와 필요한 확인을 blocker로 남긴다. 사용자가 지금 상태로 이어 가도 된다고 확인하면 `다름`과 같이 적고 이어 간다'],
    ['다름', '개수나 SHA256이 다른 묶음이 있다', '보류', '다른 묶음의 이름을 알리고 아무것도 되돌리지 않는다. 사용자가 나중에 한 변경이라고 확인하면 그 확인을 task.md에 적고, 커밋 전이면 지문을 새로 쓴 뒤 이어 간다. 응답할 사용자가 없으면 blocker로 남긴다'],
    ['같음', '세 묶음이 모두 같다', '계속', '남은 단계를 이어 간다']
  ]);
  const forms = { '<시각>': '(\\S+)', '<SHA>': '([0-9a-f]{40}|없음)', '<N>': '(\\d+)', '<목록 링크>': '\\[[^\\]]+\\]\\(([^)]+)\\)', '<64자리>': '([0-9a-f]{64})' };
  const source = value => value.replace(/[()]/g, '\\$&').replace(/<[^>]+>/g, name => forms[name]);
  return {
    format, suffix, finished, action: Object.fromEntries(rows.map(([name, , action]) => [name, action])),
    pattern: new RegExp('^' + source(format) + '(?:' + source(suffix) + ')?(?:' + finished + ')?$'),
    queries: [query('index'), query('staged'), only(section('project-profile.md', '## Change Inventory'), /^git (.+)$/gm).split(' ')]
  };
}

/** 문서의 조회를 그대로 실행해 후보 밖의 세 묶음을 [개수, SHA256]으로 만든다. `later`는 줄을 적은 뒤 늘어난 후보다. */
function preservedWork({ run, directory }, { queries }, candidates, later = []) {
  const [index, staged, status] = queries.map(args => {
    const fields = run(args).split('\0');
    assert.equal(fields.pop(), '');
    return fields;
  });
  const outside = file => !candidates.includes(file), files = new Set();
  while (status.length) {
    const row = status.shift(), previous = /^.?[RC]/.test(row) && status.shift();
    files.add(row.slice(3));
    if (previous && /^.?R/.test(row)) files.add(previous);
  }
  const value = file => {
    const target = path.join(directory, file), stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return 'absent';
    if (stat.isSymbolicLink()) return 'link:' + sha256(fs.readlinkSync(target));
    return stat.isFile() ? 'file:' + sha256(fs.readFileSync(target)) : 'unread';
  };
  const values = [...files].filter(file => outside(file) && !later.includes(file) && !/^\.memory\//i.test(file))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(file => [file, value(file)]);
  const pairs = staged.flatMap((state, at) => at % 2 || !outside(staged[at + 1]) ? [] : [state + '\0' + staged[at + 1]]);
  const group = items => [items.length, sha256(items.map(item => item + '\0').join(''))];
  return {
    groups: [group(index.filter(row => outside(row.slice(row.indexOf('\t') + 1)))), group(pairs), group(values.map(item => item.join('\0')))],
    unread: values.filter(item => item[1] === 'unread').length
  };
}

/** 사용자 작업이 남은 저장소와, 실제 Task 양식에 보존 지문 한 줄을 적은 기록이다. */
function preservedFixture(t, { change = () => {}, record = true } = {}) {
  const fixture = candidateFixture(t), guide = preservedGuide(), { directory, run, records, selected, literal } = fixture;
  fs.mkdirSync(path.join(directory, '.git/info'), { recursive: true });
  fs.writeFileSync(path.join(directory, '.git/info/exclude'), '/global.gitconfig\n');
  change(fixture);
  const folder = path.join(directory, '.memory/task'), task = path.join(folder, 'task.md'), list = path.join(folder, 'evidence/r1.sha256');
  fs.mkdirSync(path.dirname(list), { recursive: true });
  const listed = file => fs.existsSync(path.join(directory, file)) ? sha256(fs.readFileSync(path.join(directory, file))) : 'deleted';
  fs.writeFileSync(list, selected.map(file => listed(file) + '  ' + file + '\n').join(''));
  const template = referenceSource('templates.md'), work = () => preservedWork(fixture, guide, selected);
  assert.equal(template.split('\n- Staging: 아직 수행하지 않음\n').length, 2);
  fs.writeFileSync(task, template);
  /** 지금 상태를 한 줄로 만들어 Staging 줄 바로 아래에 적는다. 이미 있으면 바꾼다. */
  const note = () => {
    const before = work(), head = run(['for-each-ref', '--format=%(objectname)', 'refs/heads']).trim() || '없음';
    const values = ['2027-01-02T13:00:00+09:00', head, selected.length, '[후보](./evidence/r1.sha256)', ...before.groups.flat(), before.unread];
    const line = (guide.format + (before.unread ? guide.suffix : '')).replace(/<[^>]+>/g, () => values.shift());
    fs.writeFileSync(task, fs.readFileSync(task, 'utf8').replace(/^(- Staging: .*\n)(?: {2}- .+\n)?/m, (_, row) => row + '  - ' + line + '\n'));
    return { before, head, line };
  };
  const { before, head, line } = record ? note() : { before: work() };
  /** 커밋을 확인하거나 커밋 없이 끝낼 때처럼, 상태를 바꾸는 편집에서 줄에 표시를 붙인다. 줄이 없으면 상태만 바꾼다. */
  const finish = (from, to) => {
    const text = fs.readFileSync(task, 'utf8');
    assert.equal(text.split(from).length, 2, from);
    fs.writeFileSync(task, text.replace(from, () => to).replace(/^ {2}- 보존 지문: .+$/m, row => row + guide.finished));
  };
  /** 새 세션처럼 기록과 저장소만 읽어 행동과 달라진 묶음을 정한다. 커밋은 메시지로 찾는다. */
  const compare = later => {
    const read = name => fs.existsSync(path.join(folder, name)) ? fs.readFileSync(path.join(folder, name), 'utf8') : '', text = read('task.md'), { action } = guide;
    const [row, written] = /^- Staging: .*\n(?: {2}- (.+)\n)?/m.exec(text), committed = run(['log', '--all', '--format=%s']).split('\n').includes('selected');
    const recorded = guide.pattern.exec(written ?? ''), intent = read('work/commit-intent.json'), report = read('commit.md');
    // 커밋 단계가 끝났는지는 줄의 표시로 정하고, 줄이 없을 때만 상태를 본다. 해결되지 않은 커밋 의도가 있으면 끝난 것이 아니다.
    const confirmed = /^## Status: done$/m.test(text) || /^- Commit Status: committed\b/m.test(text) && /^- Commit: [0-9a-f]{40}$/m.test(report);
    const ended = written ? written.endsWith(guide.finished) : confirmed, unresolved = intent && JSON.parse(intent).status !== 'committed';
    if (ended && !unresolved) return [action['커밋 단계 끝남']];
    if (!written && !row.includes('추가') && !intent && !committed) return [action['추가 전']];
    if (!recorded) return [action['확인할 수 없음']];
    const [count, link, ...rest] = recorded.slice(3), known = path.join(folder, link);
    const candidates = fs.existsSync(known) ? fs.readFileSync(known, 'utf8').split('\n').slice(0, -1).map(row => row.replace(/^(?:[0-9a-f]{64}|deleted) {2}/, '')) : [];
    if (!candidates.length || candidates.length !== Number(count) || rest[6]) return [action['확인할 수 없음']];
    const now = preservedWork(fixture, guide, candidates, later);
    if (now.unread) return [action['확인할 수 없음']];
    const changed = preservedGroups.filter((name, at) => now.groups[at].join() !== rest.slice(at * 2, at * 2 + 2).join());
    return changed.length ? [action['다름'], ...changed] : [action['같음']];
  };
  /** 대조는 사용자 파일과 `.git`을 포함해 저장소의 어떤 파일도 바꾸지 않는다. */
  const resume = later => {
    const state = () => fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
      .map(entry => path.join(entry.parentPath, entry.name)).sort().map(file => [file, sha256(fs.readFileSync(file))]);
    const expected = state(), result = compare(later);
    assert.deepEqual(state(), expected);
    return result;
  };
  /** 이미 stage한 삭제는 작업 트리와 index에 없어 다시 추가할 수 없으므로 뺀다. */
  const add = temporary => {
    const known = records([...literal, 'ls-files', '-z'], temporary);
    run([...literal, 'add', '--', ...selected.filter(file => known.includes(file) || fs.existsSync(path.join(directory, file)))], temporary);
  };
  /** 경로 한정 커밋이 기본이다. 임시 index로 커밋하면 실제 index의 후보는 옛 내용 그대로다. */
  const commit = temporary => {
    if (temporary) run(['read-tree', 'HEAD'], temporary);
    add(temporary);
    assert.deepEqual(work(), before);
    run(temporary ? ['commit', '-qm', 'selected'] : [...literal, 'commit', '--only', '-qm', 'selected', '--', ...selected], temporary);
  };
  return { ...fixture, task, list, line, before, work, head, note, finish, add, commit, resume };
}

/** staged·unstaged·새 파일·삭제·이름 바꾸기가 한글과 공백이 든 이름에 섞인 사용자 작업이다. */
function mixedUserWork({ directory, write, run, literal, selected }) {
  const tracked = ['뺀 파일.txt', '원래 이름.txt', '지운 파일.txt', '추적만 뺀 파일.txt', '지울 후보.txt', '그대로 둔 파일.txt'];
  for (const file of tracked) write(file, 'tracked ' + file);
  run([...literal, 'add', '--', ...tracked]);
  run([...literal, 'commit', '-qm', 'more files', '--only', '--', ...tracked]);
  run([...literal, 'rm', '-q', '--', '뺀 파일.txt']);
  run([...literal, 'mv', '--', '원래 이름.txt', '새 이름.txt']);
  // 파일을 남기고 추적에서만 빼면 같은 경로가 삭제와 새 파일로 두 번 나온다.
  run([...literal, 'rm', '-q', '--cached', '--', '추적만 뺀 파일.txt']);
  fs.unlinkSync(path.join(directory, '지운 파일.txt'));
  fs.mkdirSync(path.join(directory, '새 폴더'));
  write('새 폴더/메모 하나.txt', 'memo');
  write('새로 stage한 파일.txt', 'tracked 지울 후보.txt');
  run([...literal, 'add', '--', '새로 stage한 파일.txt']);
  // 이름이 후보와 비슷할 뿐인 사용자 파일이다.
  write('한 글/샘플 파일.ts.orig', 'not a candidate');
  // 이 두 후보를 추가하면 Git은 사용자가 빼거나 더한 파일과 짝지어 이름 바꾸기로 보여 준다.
  selected.push('새 후보.ts', '지울 후보.txt');
  write('새 후보.ts', 'tracked 뺀 파일.txt');
  fs.unlinkSync(path.join(directory, '지울 후보.txt'));
}

test('preserved-work fingerprints record empty groups when the user has no other changes', t => {
  const { line, before, commit, resume } = preservedFixture(t, {
    change: ({ run, literal, neighbours }) => run([...literal, 'restore', '--staged', '--worktree', '--', ...neighbours])
  });
  const empty = [0, sha256('')];
  assert(commitCheckSource().includes('`' + empty[1] + '`'));
  assert.deepEqual(before.groups.slice(1), [empty, empty]);
  assert.equal(line.split('0개 sha256:' + empty[1]).length, 3);
  // 사용자 변경이 없어도 index에는 후보 밖의 두 파일이 있다.
  assert.equal(before.groups[0][0], 2);
  commit();
  assert.deepEqual(resume(), ['계속']);
});

test('preserved-work fingerprints also cover a repository without commits', t => {
  const { line, before, commit, resume } = preservedFixture(t, { change: ({ run }) => run(['update-ref', '-d', 'HEAD']) });
  assert(line.includes(' · HEAD 없음 · '));
  // 커밋이 없으면 index의 파일이 모두 새 파일로 나온다.
  assert.deepEqual([before.groups[0][0], before.groups[1][0]], [2, 2]);
  assert.deepEqual(resume(), ['계속']);
  commit();
  assert.deepEqual(resume(), ['계속']);
});

test('preserved-work fingerprints cover mixed user changes without naming any user file', t => {
  const { directory, run, selected, literal, line, before, work, add, commit } = preservedFixture(t, { change: mixedUserWork });
  const file = (name, text) => [name, 'file:' + sha256(text + '\n')];
  // 계산 함수를 거치지 않고 손으로 적은 기대값이며 경로는 바이트 순서다.
  const working = [file('d/page.ts', 'working d/page.ts'), file('i/page.ts', 'working i/page.ts'), ['뺀 파일.txt', 'absent'],
    file('새 이름.txt', 'tracked 원래 이름.txt'), file('새 폴더/메모 하나.txt', 'memo'), file('새로 stage한 파일.txt', 'tracked 지울 후보.txt'),
    ['원래 이름.txt', 'absent'], ['지운 파일.txt', 'absent'], file('추적만 뺀 파일.txt', 'tracked 추적만 뺀 파일.txt'),
    file('한 글/샘플 파일.ts.orig', 'not a candidate')];
  const staged = [['M', 'i/page.ts'], ['D', '뺀 파일.txt'], ['A', '새 이름.txt'], ['A', '새로 stage한 파일.txt'], ['D', '원래 이름.txt'], ['D', '추적만 뺀 파일.txt']];
  const index = run([...literal, 'ls-files', '--stage', '-z', '--', 'd', 'i', '그대로 둔 파일.txt', '새 이름.txt', '새로 stage한 파일.txt', '지운 파일.txt']);
  const bytes = rows => [rows.length, sha256(rows.map(row => row.join('\0') + '\0').join(''))];
  assert.deepEqual(before, { groups: [[6, sha256(index)], bytes(staged), bytes(working)], unread: 0 });
  // 기록에는 사용자 파일과 후보의 경로, 사용자 파일의 해시가 없다.
  for (const name of [...selected, ...working.map(([name]) => name)]) assert(!line.includes(path.basename(name)), name);
  for (const [, value] of working) assert(!line.includes(value.replace('file:', '')), value);
  // Task 기록을 더 쓰거나 후보를 추가하고 커밋해도 값은 같다.
  fs.writeFileSync(path.join(directory, '.memory/task/implementation.md'), 'later record\n');
  add();
  const shown = run(['status', '--porcelain=v1', '-z']);
  for (const pair of ['R  새 후보.ts\0뺀 파일.txt\0', 'R  새로 stage한 파일.txt\0지울 후보.txt\0']) assert(shown.includes(pair), pair);
  commit();
  assert.deepEqual(work(), before);
});

test('preserved-work fingerprints let a new session continue before and right after the commit', t => {
  const { directory, write, run, records, selected, literal, head, add, commit, resume } = preservedFixture(t, { change: mixedUserWork });
  // 지문만 적고 끊긴 경우와, 후보를 추가했지만 커밋 의도를 적기 전에 끊긴 경우다.
  assert.deepEqual(resume(), ['계속']);
  add();
  assert.deepEqual(resume(), ['계속']);
  // 줄을 적은 뒤 이 Task가 더한 후보는 사용자 변경으로 세지 않는다.
  write('더한 후보.ts', 'added by the task');
  assert.deepEqual(resume(['더한 후보.ts']), ['계속']);
  assert.deepEqual(resume(), ['보류', '작업 트리']);
  fs.unlinkSync(path.join(directory, '더한 후보.ts'));
  commit();
  assert.deepEqual(resume(), ['계속']);
  // 지문은 커밋 전에도 같았으므로 커밋 성공의 근거가 아니다. 커밋은 부모와 바뀐 경로로 따로 확인한다.
  const committed = () => records(['diff', '--no-renames', '--name-status', '-z', head, 'HEAD']);
  assert.deepEqual(committed(), ['A', 'D', 'M', 'M', ...selected].sort());
  run(['reset', '-q', '--soft', head]);
  run([...literal, 'reset', '-q', '--', ...selected]);
  commit({ taskIndex: true });
  assert.deepEqual(committed(), ['A', 'D', 'M', 'M', ...selected].sort());
  assert.deepEqual(resume(), ['계속']);
});

test('preserved-work fingerprints hold when the user edits files later', t => {
  const { directory, write, selected, commit, resume } = preservedFixture(t, { change: mixedUserWork });
  const edits = {
    'd/page.ts': 'edited later', '그대로 둔 파일.txt': 'edited later', '지운 파일.txt': 'tracked 지운 파일.txt',
    '새 폴더/메모 하나.txt': null, '나중에 만든 파일.txt': 'later'
  };
  for (const stage of [() => {}, commit]) {
    stage();
    for (const [name, text] of Object.entries(edits)) {
      const file = path.join(directory, name), saved = fs.existsSync(file) && fs.readFileSync(file);
      if (text) write(name, text); else fs.unlinkSync(file);
      assert.deepEqual(resume(), ['보류', '작업 트리'], name);
      if (saved) fs.writeFileSync(file, saved); else fs.unlinkSync(file);
    }
    assert.deepEqual(resume(), ['계속']);
  }
  // 후보와 같은 파일에 남은 변경은 이 값에 없어서 Staging이 따로 대조한다.
  write(selected[0], 'edited later');
  assert.deepEqual(resume(), ['계속']);
});

test('preserved-work fingerprints hold when the user only stages existing changes later', t => {
  const { directory, run, literal, commit, resume } = preservedFixture(t, { change: mixedUserWork });
  const index = path.join(directory, '.git/index');
  for (const stage of [() => {}, commit]) {
    stage();
    const saved = fs.readFileSync(index);
    for (const name of ['d/page.ts', 'i/page.ts', '새 폴더/메모 하나.txt', '지운 파일.txt']) {
      run([...literal, 'add', '--all', '--', name]);
      // 이미 stage한 i는 상태가 그대로 M이라 index만 다르다.
      assert.deepEqual(resume(), ['보류', 'index', ...name === 'i/page.ts' ? [] : ['staged']], name);
      fs.writeFileSync(index, saved);
    }
    assert.deepEqual(resume(), ['계속']);
  }
});

test('preserved-work fingerprints are not compared before any recorded add or after the commit is confirmed', t => {
  const { write, run, task, add, commit, resume } = preservedFixture(t, { change: mixedUserWork, record: false });
  const folder = path.dirname(task), intent = path.join(folder, 'work/commit-intent.json'), text = fs.readFileSync(task, 'utf8');
  const staging = value => text.replace('- Staging: 아직 수행하지 않음\n', () => '- Staging: ' + value + '\n');
  // 추가했다는 기록, 커밋 의도, 커밋이 모두 없다. 사용자가 후보를 직접 stage했고 그 index를 점검하기만 해도 같다.
  assert.deepEqual(resume(), ['다음 단계']);
  add();
  assert.deepEqual(resume(), ['다음 단계']);
  fs.writeFileSync(task, staging('사용자가 stage한 index를 대조함'));
  assert.deepEqual(resume(), ['다음 단계']);
  // Staging 결과, 커밋 의도, 커밋 가운데 하나라도 있는데 줄이 없으면 확인할 수 없다.
  fs.writeFileSync(task, staging('후보 추가'));
  assert.deepEqual(resume(), ['차단']);
  fs.writeFileSync(task, text);
  fs.mkdirSync(path.dirname(intent));
  fs.writeFileSync(intent, '{"status":"prepared"}\n');
  assert.deepEqual(resume(), ['차단']);
  fs.rmSync(path.dirname(intent), { recursive: true });
  commit();
  assert.deepEqual(resume(), ['차단']);
  // 커밋 확인을 이미 기록했으면 사용자가 다른 파일을 고쳤어도 남은 완료 처리만 한다. 상태나 보고 하나만으로는 확인한 것이 아니다.
  const pending = '\n- Commit Status: pending ', report = path.join(folder, 'commit.md');
  assert.equal(text.split(pending).length, 2);
  write('d/page.ts', 'edited later');
  for (const [status, reported, expected] of [['pending', true, '차단'], ['committed', false, '차단'], ['committed', true, '대조 안 함']]) {
    fs.writeFileSync(task, text.replace(pending, () => '\n- Commit Status: ' + status + ' '));
    if (reported) fs.writeFileSync(report, '- Commit: ' + run(['rev-parse', 'HEAD'])); else fs.unlinkSync(report);
    assert.deepEqual(resume(), [expected], status);
  }
  // 후보를 추가한 뒤 커밋하지 않기로 하고 끝낸 Task는 commit 보고가 없어도 done이면 같다.
  const open = '\n## Status: pending\n';
  assert.equal(text.split(open).length, 2);
  fs.unlinkSync(report);
  fs.writeFileSync(task, staging('후보 추가').replace(open, () => '\n## Status: done\n'));
  assert.deepEqual(resume(), ['대조 안 함']);
});

test('preserved-work fingerprints are compared again when the task prepares another commit', t => {
  const { write, run, task, selected, note, finish, add, commit, resume } = preservedFixture(t, { change: mixedUserWork });
  const folder = path.dirname(task), intent = path.join(folder, 'work/commit-intent.json');
  commit();
  fs.writeFileSync(path.join(folder, 'commit.md'), '- Commit: ' + run(['rev-parse', 'HEAD']));
  write('d/page.ts', 'edited after the commit');
  // 보고까지 쓰고 Commit Status를 바꾸기 전에 끊기면 줄에 표시가 없어 다시 대조한다.
  assert.deepEqual(resume(), ['보류', '작업 트리']);
  finish('\n- Commit Status: pending ', '\n- Commit Status: committed ');
  assert.deepEqual(resume(), ['대조 안 함']);
  // 다시 연 Task가 바꿀 파일 없이 끝나면 Commit Status가 skipped로 바뀐다. 그래도 커밋 단계는 이미 끝나 있다.
  const confirmed = fs.readFileSync(task, 'utf8');
  fs.writeFileSync(task, confirmed.replace('\n- Commit Status: committed ', () => '\n- Commit Status: skipped '));
  assert.deepEqual(resume(), ['대조 안 함']);
  fs.writeFileSync(task, confirmed);
  // 정리하기 전에 남은 committed 의도는 해결된 것이다. 새 줄이 없어도 해결되지 않은 의도가 있으면 다음 커밋이 끝나지 않았다.
  fs.mkdirSync(path.dirname(intent));
  for (const [status, expected] of [['committed', ['대조 안 함']], ['prepared', ['보류', '작업 트리']], ['failed', ['보류', '작업 트리']]]) {
    fs.writeFileSync(intent, JSON.stringify({ status }) + '\n');
    assert.deepEqual(resume(), expected, status);
  }
  fs.rmSync(path.dirname(intent), { recursive: true });
  // 사용자가 그 커밋을 고쳐 써서 보고한 커밋이 HEAD의 이력에 없다. Task는 후보를 또 고치고 새 줄을 적었고 앞선 committed와 commit 보고는 남아 있다.
  run(['commit', '--amend', '--only', '-qm', 'reworded by the user']);
  write(selected[0], 'second commit');
  note();
  add();
  assert.deepEqual(resume(), ['계속']);
  write('d/page.ts', 'edited later');
  assert.deepEqual(resume(), ['보류', '작업 트리']);
});

test('preserved-work fingerprints follow the mark when a task finished without a commit goes on', t => {
  // 추가한 적 없이 끝낸 Task와, 추가한 뒤 커밋하지 않기로 하고 끝낸 Task다. 둘 다 commit 보고가 없다.
  for (const record of [false, true]) {
    const { write, task, note, finish, add, resume } = preservedFixture(t, { change: mixedUserWork, record });
    const folder = path.join(path.dirname(task), 'work'), prepare = () => fs.writeFileSync(path.join(folder, 'commit-intent.json'), '{"status":"prepared"}\n');
    if (record) add();
    const edit = (from, to) => { const text = fs.readFileSync(task, 'utf8'), next = text.replace(from, to); assert.notEqual(next, text, String(from)); fs.writeFileSync(task, next); };
    edit('\n- Commit Status: pending ', '\n- Commit Status: skipped ');
    finish('\n## Status: pending\n', '\n## Status: done\n');
    write('d/page.ts', 'edited after done');
    assert.deepEqual(resume(), ['대조 안 함']);
    // 사용자가 다시 열거나(blocked) 재검사가 다른 단계로 되돌려도(in_progress) 표시가 있으면 끝난 커밋 단계다. 추가한 적이 없으면 추가 전이다.
    const done = fs.readFileSync(task, 'utf8');
    for (const status of ['blocked', 'in_progress']) {
      edit(/^## Status: \w+$/m, '## Status: ' + status);
      assert.deepEqual(resume(), [record ? '대조 안 함' : '다음 단계'], status);
    }
    // 재검사가 커밋 단계로 되돌리면 표시를 지우므로 커밋 전에 끊긴 것과 같다.
    if (record) {
      edit(/^( {2}- 보존 지문: .+) · 끝남$/m, '$1');
      assert.deepEqual(resume(), ['보류', '작업 트리']);
    }
    fs.writeFileSync(task, done);
    // 새 줄이 없어도 해결되지 않은 커밋 의도가 있으면 끝난 것이 아니다. 견줄 줄이 없으면 차단한다.
    fs.mkdirSync(folder);
    prepare();
    assert.deepEqual(resume(), record ? ['보류', '작업 트리'] : ['차단']);
    fs.unlinkSync(path.join(folder, 'commit-intent.json'));
    // 사용자가 나중에 커밋을 요청해 새 줄을 적고 후보를 추가했다. 의도를 적은 뒤에 끊겨도 같다.
    note();
    add();
    assert.deepEqual(resume(), ['계속']);
    prepare();
    assert.deepEqual(resume(), ['계속']);
    write('d/page.ts', 'edited later');
    assert.deepEqual(resume(), ['보류', '작업 트리']);
    // 다시 연 Task가 새 줄을 적은 뒤 의도를 적기 전에 끊겨도 같다.
    fs.unlinkSync(path.join(folder, 'commit-intent.json'));
    for (const status of ['blocked', 'in_progress']) {
      edit(/^## Status: \w+$/m, '## Status: ' + status);
      assert.deepEqual(resume(), ['보류', '작업 트리'], status);
    }
  }
});

test('preserved-work fingerprints block without a usable record', t => {
  // 중첩 저장소는 폴더로 나와 내용을 읽지 않는다. 같은 실행에서는 비교하지만 새 세션에서는 확인할 수 없다.
  const nested = preservedFixture(t, { change: ({ run }) => run(['init', '-q', '중첩 저장소']) });
  assert.match(nested.line, / · 읽지 못함 1개$/);
  nested.commit();
  assert.deepEqual(nested.work(), nested.before);
  assert.deepEqual(nested.resume(), ['차단']);
  fs.rmSync(path.join(nested.directory, '중첩 저장소'), { recursive: true });
  assert.deepEqual(nested.resume(), ['차단']);

  const { run, task, list, line, resume } = preservedFixture(t), text = fs.readFileSync(task, 'utf8'), rows = fs.readFileSync(list, 'utf8');
  for (const broken of [line.replace(/ · staged [^·]+/, ''), line.replace(/[0-9a-f]{64}$/, '0'), line.replace('후보 2개', '후보 3개'), line.replace('r1.sha256', 'r2.sha256')]) {
    assert.notEqual(broken, line);
    fs.writeFileSync(task, text.replace(line, () => broken));
    assert.deepEqual(resume(), ['차단'], broken);
  }
  fs.writeFileSync(task, text);
  fs.writeFileSync(list, rows.split('\n').slice(1).join('\n'));
  assert.deepEqual(resume(), ['차단']);
  fs.writeFileSync(list, rows);
  assert.deepEqual(resume(), ['계속']);
  // 적을 때는 읽었지만 지금 읽을 수 없는 항목이 생겨도 다름으로 단정하지 않는다.
  run(['init', '-q', '중첩 저장소']);
  assert.deepEqual(resume(), ['차단']);
});

if (process.platform !== 'win32') test('preserved-work fingerprints read a link as its target text', t => {
  let link;
  const change = ({ directory, write }) => {
    link = path.join(directory, '바로 가기');
    write('원본.txt', 'same');
    fs.symlinkSync('원본.txt', link);
  };
  // 임시 저장소 정리는 링크를 거부하므로 시험 안에서 먼저 지운다.
  try {
    const { directory, resume } = preservedFixture(t, { change });
    assert.deepEqual(resume(), ['계속']);
    // 내용이 같은 다른 파일을 가리키게만 바꿔도 다르다.
    fs.writeFileSync(path.join(directory, '.memory/같은 내용.txt'), 'same\n');
    fs.unlinkSync(link);
    fs.symlinkSync('.memory/같은 내용.txt', link);
    assert.deepEqual(resume(), ['보류', '작업 트리']);
  } finally { if (link) fs.rmSync(link, { force: true }); }
});

test('secret scan prints staged file names only and value-printing forms fail', () => withoutLeftovers(() => {
  const valid = runSecretScanCheck(extractSecretScanCommand(commitCheckSource()));
  assert.equal(valid.checked, 3);
  assert.deepEqual(errors(valid), []);
  // 위반 대조: --name-only가 없으면 patch에 값이 나오므로 검사가 실패해야 하며, 실패 메시지에도 값이 없어야 한다.
  assert.throws(() => runSecretScanCheck([...safeScan, '-i', '-Gpassword|api[_-]?key']), error => {
    assert.match(error.message, /가짜 비밀 값이 노출/);
    assert.doesNotMatch(error.message, /grill-sentinel-/);
    return true;
  });
  // 위반 대조: 대소문자 무시가 빠지거나 파일명 외 상태가 섞이면 통과하지 않는다.
  assert.throws(() => runSecretScanCheck([...safeScan, '-Gpassword|api[_-]?key', '--name-only']), /파일명 출력 불일치/);
  assert.throws(() => runSecretScanCheck([...safeScan, '-i', '-Gpassword|api[_-]?key', '--name-status']), /파일명 출력 불일치/);
}));

test('secret scan must not run textconv converters configured in the repository', () => withoutLeftovers(() => {
  // 위반 대조: textconv를 막지 않으면 저장소 설정의 변환기가 실행되어 stderr 노출과 탐지 누락이 생긴다.
  assert.throws(() => runSecretScanCheck(['diff', '--cached', '-i', '-Gpassword|api[_-]?key', '--name-only']), /textconv 변환기를 실행함/);
}));

test('secret scan treats blank lines or stderr from a clean repository as output', () => withoutLeftovers(() => {
  // 위반 대조: exit 0이어도 stdout 빈 줄이나 stderr 안내가 있으면 무출력이 아니다.
  assert.throws(() => runSecretScanCheck(['rev-parse', '--show-prefix']), /깨끗한 staged diff에서 secret 검사 출력이 있음/);
  assert.throws(() => runSecretScanCheck(['fsck']), /깨끗한 staged diff에서 secret 검사 출력이 있음/);
}));

test('git category fails when commit-check loses its name-only secret command', () => {
  const broken = checkGitCases({ commitCheckText: commitCheckSource().replace(/ --name-only`/g, '`') });
  assert.match(errors(broken).map(d => d.message).join('\n'), /정확히 하나.*0개/);
  // 위반 대조: 문서 명령에서 --no-textconv가 빠지면 git 범주가 실패한다.
  const converter = checkGitCases({ commitCheckText: commitCheckSource().replace(' --no-textconv --no-ext-diff -i -G', ' --no-ext-diff -i -G') });
  assert.match(errors(converter).map(d => d.message).join('\n'), /textconv 변환기를 실행함/);
  const valid = checkGitCases({ commitCheckText: commitCheckSource() });
  assert.deepEqual(errors(valid), []);
  assert.equal(valid.checked, 21);
});


test('Markdown anchors preserve Unicode, inline display and collision suffixes', () => {
  const source = [
    '---', 'name: hidden', 'description: hidden', '---',
    '# 한글 ' + String.fromCharCode(96) + 'my_key' + String.fromCharCode(96) + ' **Bold** &amp; [Link](dest.md)',
    '# Repeat', '# Repeat', '# Repeat-1', '# Repeat',
    'A setext', 'second line', '===', '### Plain_under_score ###',
    ticks + 'markdown', '# Hidden', ticks, '<!-- # Also hidden -->'
  ].join('\n');
  assert.deepEqual([...extractMarkdownAnchors(source)], [
    '한글-my_key-bold--link', 'repeat', 'repeat-1', 'repeat-1-1', 'repeat-2',
    'a-setext-second-line', 'plain_under_score'
  ]);
});

test('same-file and cross-file percent-encoded anchors report broken fragments at source lines', t => {
  const root = fixture(t, {
    'README.md': '# 한글 제목\n[local](#%ED%95%9C%EA%B8%80-%EC%A0%9C%EB%AA%A9)\n[other](guide.md#repeat-1)\n[bad](guide.md#absent)\n[encoding](#%ZZ)\n[start](#)\n',
    'guide.md': '# Repeat\n# Repeat'
  });
  const out = checkLinks(root, [path.join(root, 'README.md')]);
  assert.equal(out.checked, 4);
  assert.deepEqual(errors(out).map(d => d.line), [4, 5]);
  assert.match(errors(out)[0].message, /anchor 없음/);
  assert.match(errors(out)[1].message, /percent encoding/);
});

test('reference links can point at supported headings and fenced headings do not count', t => {
  const root = fixture(t, {
    'README.md': '[ok][target]\n[target]: guide.md#visible\n[bad](guide.md#hidden)\n',
    'guide.md': '# Visible\n' + ticks + 'markdown\n# Hidden\n' + ticks
  });
  const out = checkLinks(root, [path.join(root, 'README.md')]);
  assert.equal(out.checked, 2);
  assert.equal(errors(out).length, 1);
  assert.match(errors(out)[0].message, /hidden/);
});

test('raw HTML and unsupported heading entities remain explicit partial checks', t => {
  const root = fixture(t, {
    'README.md': '[known](html.md#known)\n[id](html.md#manual)\n[unknown](complex.md#copy)\n[data](file.txt#fragment)\n',
    'html.md': '# Known\n<a id="manual"></a>',
    'complex.md': '# &copy; Unknown\n', 'file.txt': 'data'
  });
  const out = checkLinks(root, [path.join(root, 'README.md')]);
  assert.equal(out.checked, 1);
  assert.equal(out.skipped, 3);
  assert.deepEqual(errors(out), []);
  assert(out.diagnostics.every(d => /제외/.test(d.message)));
});

test('private memory targets are excluded without parsing their headings', t => {
  const root = fixture(t, {
    'README.md': '[private](.memory/private.md#absent)\n', '.memory/private.md': '# Secret\n'
  });
  const out = checkLinks(root, [path.join(root, 'README.md')]);
  assert.equal(out.checked, 0);
  assert.equal(out.skipped, 1);
  assert.match(out.diagnostics[0].message, /사용자 .memory/);
});

// 실제 교육용 문서의 독립 fixture를 변형하여 검사 기준과 사례의 drift를 검증한다.
const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const templateRelative = '.agents/skills/memory-execute/references/templates.md';
const exampleTaskRelative = 'examples/phases/2026-08-22-product-api/P01-core-crud/T01-product-schema/task.md';
const examplePhaseRelative = 'examples/phases/2026-08-22-product-api/P01-core-crud/phase.md';
const examplePlanRelative = 'examples/plans/2026-08-22-product-api.md';
const memoryFixtureFiles = [
  templateRelative, 'examples/current.md', examplePlanRelative, examplePhaseRelative,
  exampleTaskRelative, 'examples/phases/2026-08-22-product-api/P01-core-crud/T02-crud-handler/task.md'
];
function memoryFixture(t) {
  return fixture(t, Object.fromEntries(memoryFixtureFiles.map(file => [file, fs.readFileSync(path.join(sourceRoot, file), 'utf8')])));
}
function changeDocument(root, file, transform) {
  const absolute = path.join(root, file);
  const before = fs.readFileSync(absolute, 'utf8');
  const after = transform(before);
  assert.notEqual(after, before, 'fixture mutation must change ' + file);
  fs.writeFileSync(absolute, after);
}
const checkMemory = root => checkMemoryExamples(root, collectDocuments(root));

test('aligned examples accept educational sections and nonbug optional omission', t => {
  const root = memoryFixture(t);
  const out = checkMemory(root);
  assert.equal(out.checked, 5);
  assert.deepEqual(errors(out), []);
  assert(!fs.readFileSync(path.join(root, exampleTaskRelative), 'utf8').includes('## Bug Investigation'));
});

test('template contract is extracted from canonical headings, fields and columns', t => {
  const root = memoryFixture(t);
  const contract = extractTaskTemplateContract(fs.readFileSync(path.join(root, templateRelative), 'utf8'));
  assert(contract.metadata.includes('Blueprint Revision'));
  assert.deepEqual(contract.validationColumns, ['Criteria', 'Command / Method', 'Cwd', 'Expected Result']);
  assert(contract.currentFields.includes('Commit Policy'));
  assert(!contract.currentFields.includes('Checkpoint'));
  assert(contract.lastFields.includes('Commit'));
});

test('missing or duplicate required example headings and fields are detected', t => {
  for (const [mutate, expected] of [
    [s => s.replace('## Goal', '## Renamed Goal'), /필수 heading 없음: Goal/],
    [s => s.replace('## Goal', '## Scope\n\nDuplicated\n\n## Goal'), /중복 heading: Scope/],
    [s => s.replace('- Source: 스타터의 상품 API 문서 예시', ''), /필수 필드 없음.*Source/],
    [s => s.replace('- Type: 기능', '- Type: 기능\n- Type: 기능'), /중복 필드: Type/]
  ]) {
    const root = memoryFixture(t);
    changeDocument(root, exampleTaskRelative, mutate);
    assert(errors(checkMemory(root)).some(d => expected.test(d.message)), String(expected));
  }
});

test('invalid policy, revision, status and path identity cannot pass example checks', t => {
  for (const [mutate, expected] of [
    [s => s.replace('- Commit Policy: auto', '- Commit Policy: always'), /Commit Policy enum/],
    [s => s.replace('- Blueprint Revision: 1', '- Blueprint Revision: 0'), /Blueprint Revision/],
    [s => s.replace('## Status: pending', '## Status: complete'), /Task Status enum/],
    [s => s.replace('- Task ID: P01-T01', '- Task ID: P01-T010'), /경로와 Plan\/Phase\/Task/]
  ]) {
    const root = memoryFixture(t);
    changeDocument(root, exampleTaskRelative, mutate);
    assert(errors(checkMemory(root)).some(d => expected.test(d.message)), String(expected));
  }
});

test('constraints omissions, duplicate subheadings and empty lists fail in examples and template', t => {
  const mutations = [
    [s => s.replace('## Constraints', '## Other Constraints'), /Constraints/],
    [s => s.replace('### Must Not', '### Other'), /heading 누락\/중복: Must Not/],
    [s => s.replace('### Must\n', '### Other\n'), /heading 누락\/중복: Must$/],
    [s => s.replace('### Must Not', '### Must\n- duplicate\n\n### Must Not'), /heading 누락\/중복: Must/],
    [s => s.replace(/(### Must\n)[\s\S]*?(?=### Must Not)/, '$1\n'), /비어 있는 목록: Must/],
    [s => s.replace(/(### Must Not\n)[\s\S]*?(?=\n## )/, '$1\n-   \n'), /비어 있는 목록: Must Not/],
    [s => s.replace(/(### Must\n)[\s\S]*?(?=### Must Not)/, '$1\n<!-- - hidden -->\n\n'), /비어 있는 목록: Must/]
  ];
  for (const file of [exampleTaskRelative, templateRelative]) {
    for (const [mutate, expected] of mutations) {
      const root = memoryFixture(t);
      changeDocument(root, file, s => mutate(s.replace(/\r\n/g, '\n')));
      const findings = errors(checkMemory(root));
      assert(findings.some(d => d.file === path.join(root, file) && expected.test(d.message)), `${file}: ${expected}`);
    }
  }
});

test('fenced fake constraint headings or items cannot satisfy example requirements', t => {
  for (const [replacement, expected] of [
    ['```markdown\n### Must\n- fake\n```\n\n', /heading 누락\/중복: Must$/],
    ['### Must\n\n```markdown\n- fake\n```\n\n', /비어 있는 목록: Must/]
  ]) {
    const root = memoryFixture(t);
    changeDocument(root, exampleTaskRelative, s => s.replace(/### Must\r?\n[\s\S]*?(?=### Must Not)/, replacement));
    assert(errors(checkMemory(root)).some(d => expected.test(d.message)));
  }
});

test('explicit no-applicable constraints and ordinary inline code remain valid', t => {
  const root = memoryFixture(t);
  changeDocument(root, exampleTaskRelative, s => s.replace(/## Constraints[\s\S]*?(?=\n## )/,
    '## Constraints\n\n### Must\n\n- `Product` 공유 타입을 유지한다.\n\n### Must Not\n\n- 없음 — 이 문서 비교 작업에 추가 금지 사항이 없다.\n'));
  assert.deepEqual(errors(checkMemory(root)), []);
});

test('workflow and validation column drift and progress duplication fail', t => {
  for (const [mutate, expected] of [
    [s => s.replace('| Stage | Applicability |', '| Step | Applicability |'), /표 열 불일치: Workflow/],
    [s => s.replace('| Criteria | Command / Method |', '| Actual Result | Command / Method |'), /표 열 불일치: Validation/],
    [s => s.replace('- Commit Hash: 없음', '- commit: pending\n- Commit Hash: 없음'), /legacy commit/],
    [s => s.replace('- Commit Status: pending', '- Commit Status: pending\n- Commit Status: pending'), /중복 필드: Commit Status/],
    [s => s.replace('- Commit Hash: 없음', ''), /필수 필드 없음.*Commit Hash/]
  ]) {
    const root = memoryFixture(t);
    changeDocument(root, exampleTaskRelative, mutate);
    assert(errors(checkMemory(root)).some(d => expected.test(d.message)), String(expected));
  }
});

test('bug investigation is conditional and obsolete Execution metadata is rejected', t => {
  const root = memoryFixture(t);
  changeDocument(root, exampleTaskRelative, s => s.replace('- Type: 기능', '- Type: 버그'));
  assert(errors(checkMemory(root)).some(d => /Bug Investigation 없음/.test(d.message)));
  changeDocument(root, exampleTaskRelative, s => s.replace('## Scope', '## Bug Investigation\n\n관찰 근거 예시\n\n## Scope'));
  assert.deepEqual(errors(checkMemory(root)), []);
  changeDocument(root, exampleTaskRelative, s => s.replace('- Type: 버그', '- Type: 버그\n- Execution: 교육용'));
  assert(errors(checkMemory(root)).some(d => /Execution metadata/.test(d.message)));
});

test('damaged template cannot silently weaken example validation', t => {
  for (const mutate of [
    s => s.replace('## Task', '## Not Task'),
    s => s.replace('- Blueprint Revision: 1', ''),
    s => s.replace('- Type: {추론한 작업 유형}', '- Type: {추론한 작업 유형}\n- Type: duplicate'),
    s => s.replace('| Criteria | Command / Method |', '| Other | Command / Method |'),
    s => s.replace('## Last Completed Task', '## Removed Last Task'),
    s => s.replace('## Phases\n', '## Phases\n\n## Phases\n'),
    s => s.replace(/(- Blocker: 없음\r?\n- Commit Policy: auto\r?\n)(\r?\n## Last Completed Task)/, '$1- Checkpoint: 없음\n$2')
  ]) {
    const root = memoryFixture(t);
    changeDocument(root, templateRelative, mutate);
    const out = checkMemory(root);
    assert.equal(errors(out).length, 1);
    assert.equal(errors(out)[0].file, path.join(root, templateRelative));
    assert.match(errors(out)[0].message, /템플릿/);
  }
});

test('current missing fields, bogus completion and task status drift fail', t => {
  for (const [mutate, expected] of [
    [s => s.replace('## Last Completed Task', '## Missing Last'), /필수 heading 없음: Last Completed Task/],
    [s => s.replace('- Commit Policy: auto (예시)', '- Commit Policy: auto (예시)\n- Checkpoint: 없음'), /Checkpoint 칸을 두지 않음/],
    [s => s.replace('- Commit Policy: auto (예시)', '- Commit Policy: auto (예시)\n- Checkpoint: [보존 state](../state.md)'), /Checkpoint 칸을 두지 않음/],
    [s => s.replace('- Task Status: pending', '- Task Status: done'), /Current Task Status/],
    [s => s.replace(/없음 — 구현·검증·커밋 또는 no-commit 완료 이력이 없는 예시다\./, '- Plan: test\n- Task: P01-T01\n- Commit: pending\n- Evidence: none'), /마지막 완료 Commit/]
  ]) {
    const root = memoryFixture(t);
    changeDocument(root, 'examples/current.md', mutate);
    assert(errors(checkMemory(root)).some(d => expected.test(d.message)), String(expected));
  }
});

test('no-active current can record an explicit no-commit completion', t => {
  const root = memoryFixture(t);
  changeDocument(root, 'examples/current.md', s => s
    .replace(/\[T01 Product\/Variant 스키마\]\([^)]+\)/, '없음')
    .replace('- Task Status: pending', '- Task Status: 없음')
    .replace('- implementation (구조 설명을 위한 값)', '- 없음')
    .replace('없음 — 구현·검증·커밋 또는 no-commit 완료 이력이 없는 예시다.',
      '- Plan: 2026-08-22-product-api\n- Task: P01-T01\n- Commit: no-commit — 로컬 조사 보고만 작성\n- Evidence: [Task](./phases/2026-08-22-product-api/P01-core-crud/T01-product-schema/task.md)'));
  assert.deepEqual(errors(checkMemory(root)), []);
});

test('plan and phase summaries reject stale states, missing rows and duplicate fields', t => {
  for (const [file, mutate, expected] of [
    [examplePhaseRelative, s => s.replace('| T01 | pending |', '| T01 | done |'), /Phase의 Task ID\/상태/],
    [examplePhaseRelative, s => s.replace('- done: 0/2', '- done: 1/2'), /Phase done 집계/],
    [examplePhaseRelative, s => s.replace(/^\| T01 \|.*\r?\n/m, ''), /Phase 표의 Task 누락/],
    [examplePlanRelative, s => s.replace('| P01 | pending |', '| P01 | done |'), /Plan의 Phase ID\/상태/],
    [examplePlanRelative, s => s.replace('- Status: pending', '- Status: pending\n- Status: done'), /중복 필드: Status/],
    ['examples/current.md', s => s.replace('./plans/2026-08-22-product-api.md', './plans/other.md'), /Current Active Plan/]
  ]) {
    const root = memoryFixture(t);
    changeDocument(root, file, mutate);
    assert(errors(checkMemory(root)).some(d => expected.test(d.message)), String(expected));
  }
});

test('no memory examples means no user-memory or optional template scan', t => {
  const root = fixture(t, { '.memory/phases/private/task.md': 'broken', 'examples/unrelated.md': '# General' });
  const out = checkMemory(root);
  assert.equal(out.checked, 0);
  assert.equal(out.skipped, 1);
  assert.deepEqual(errors(out), []);
});

test('every suite file is listed once, and a missing, unknown or repeated entry is reported', () => {
  const files = fs.readdirSync(import.meta.dirname);
  assert.deepEqual(suiteListIssues(files), []);
  assert(files.filter(file => /^worktree-.*\.test\.mjs$/.test(file)).every(file => regressionSuites.includes(file.slice(0, -'.test.mjs'.length))));
  const without = regressionSuites.filter(name => name !== 'worktree-flow');
  assert.deepEqual(suiteListIssues(files, without), ['목록에 없는 시험 파일: worktree-flow']);
  assert.deepEqual(suiteListIssues(files.filter(file => file !== 'worktree-flow.test.mjs')), ['시험 파일이 없는 이름: worktree-flow']);
  assert.deepEqual(suiteListIssues(files, [...regressionSuites, 'build-skills']), ['두 번 적힌 이름: build-skills']);
  assert.deepEqual(suiteListIssues(files, [...regressionSuites, manualSuites[0]]), ['두 번 적힌 이름: ' + manualSuites[0]]);
  // 두 묶음은 목록 전체를 한 번씩 실행하고, 시간 제한이 있는 설치 시험을 병렬 작업 시험과 섞지 않는다.
  assert.deepEqual(suiteGroups.flat().sort(), [...regressionSuites].sort());
  const [first, second] = suiteGroups;
  assert(first.includes('skills-install') && first.includes('repository-skills'));
  assert(second.length > 0 && second.every(name => name.startsWith('worktree-')) && !first.some(name => name.startsWith('worktree-')));
});

test('the worktree commands in the guide select all and only the requested suites', () => {
  const root = path.dirname(import.meta.dirname), guide = readProject(guideFile);
  for (const name of ['worktree-assignment', 'worktree-resume', 'worktree-cleanup', 'worktree-release', 'worktree']) {
    const family = name === 'worktree' || name === 'worktree-cleanup' || name === 'worktree-release';
    const pattern = 'tests/' + name + (name === 'worktree' ? '-*' : family ? '*' : '') + '.test.mjs';
    const choice = path.basename(pattern, '.test.mjs');
    assert(guide.includes('| `' + choice + '` | `node --test ' + (family ? '"' + pattern + '"' : pattern) + '` |'), pattern);
    const selected = fs.globSync(pattern, { cwd: root }).map(file => path.basename(file, '.test.mjs'));
    const expected = regressionSuites.filter(file => file === name || file.startsWith(name + '-'));
    assert(expected.length > 0);
    assert.deepEqual(selected.sort(), expected.sort());
    let chosen;
    assert.equal(runSelected([choice], group => { chosen = group; return { status: allPassed }; }), 0);
    assert.deepEqual(chosen.sort(), expected);
  }
  // 여러 파일을 고르는 이름은 안내에 적은 것과 실제로 받는 것이 같다.
  assert.deepEqual([...new Set(guide.match(/(?<=`)(?:skill|worktree)-[a-z-]*\*(?=`)/g))].sort(), suiteFamilies.toSorted());
});

const suiteFiles = group => group.map(name => path.join(import.meta.dirname, name + '.test.mjs'));
/** 시작 안내를 붙잡고 묶음을 실행한다. 가짜 실행의 안내가 전체 검사의 기록에 섞이면 실제로 시작한 묶음을 알아볼 수 없다. */
const quietGroup = (...call) => {
  const { log } = console;
  console.log = () => {};
  try { return runGroup(...call); } finally { console.log = log; }
};

test('the two regression groups run each file once even with one slot and reject invalid schedules', t => {
  t.mock.method(console, 'error', () => {});
  const [general, worktrees] = suiteGroups;
  for (const groups of [
    [general, worktrees.slice(1)],
    [general, [...worktrees, worktrees[0]]],
    [general, [worktrees[1], ...worktrees.slice(1)]],
    [general, [...worktrees, manualSuites[0]]],
    [general.filter(name => name !== 'skills-install'), ['skills-install', ...worktrees]],
    [general.concat(worktrees)],
    [general, []],
  ]) {
    let calls = 0;
    assert.equal(runSuites(groups, () => { calls++; return { status: allPassed }; }), false);
    assert.equal(calls, 0);
  }
  assert.throws(() => runGroup([]), /빈 시험 묶음/);
  const never = () => assert.fail('거절할 묶음을 시작했다.');
  assert.throws(() => runGroup([...worktrees, worktrees[1]], { probe: never, launch: never }), new RegExp('두 번 적힌 시험이 있습니다: ' + worktrees[1] + '$'));
  const seen = [];
  let probes = 0;
  const probe = () => { probes++; throw new Error('statfs unavailable'); };
  const launch = (executable, args, options) => {
    assert.equal(executable, process.execPath);
    assert.deepEqual(args.slice(0, 2), ['-', '1']);
    assert.equal(options.cwd, path.dirname(import.meta.dirname));
    assert.equal(options.timeout, 4 * 60 * 60 * 1000);
    seen.push(args.slice(2));
    return { status: allPassed };
  };
  assert.equal(runSuites(suiteGroups, group => quietGroup(group, { probe, launch })), true);
  assert.equal(probes, 2);
  assert.deepEqual(seen, suiteGroups.map(suiteFiles));
});

test('group concurrency respects CPU load, memory, temporary space and the number of files', () => {
  const GiB = 1024 ** 3;
  const available = { cpus: 16, idle: 1, memory: 8 * GiB, storage: 20 * GiB };
  const slots = (changes, group = suiteGroups[1]) => quietGroup(group, {
    probe: () => ({ ...available, ...changes }),
    launch: (_, args) => {
      assert.deepEqual(args.slice(2), suiteFiles(group));
      return Number(args[1]);
    },
  });
  for (const [change, limit] of [
    [{}, 8], [{ cpus: 128 }, 8], [{ cpus: 6 }, 3], [{ cpus: 1 }, 1],
    [{ memory: 2 * GiB }, 2], [{ storage: 3 * GiB }, 4], [{ idle: 0.1 }, 1],
    [{ memory: 0 }, 1], [{ idle: 0.25 }, 1], [{ idle: 1.1 }, 1], [{ idle: 0.4 }, 6], [{ storage: 0 }, 1], [{ idle: NaN }, 1],
    ...Object.keys(available).map(key => [{ [key]: undefined }, 1]),
  ]) assert.equal(slots(change), limit);
  assert.equal(slots({}, ['worktree-resume']), 1);
});

test('a brief wrong resource reading does not decide the concurrency of a whole group', () => {
  const GiB = 1024 ** 3;
  const slots = readings => {
    let index = 0;
    return quietGroup(suiteGroups[1], {
      probe: () => {
        const change = readings[index++];
        if (change instanceof Error) throw change;
        return { cpus: 16, idle: 0.9, memory: 8 * GiB, storage: 20 * GiB, ...change };
      },
      launch: (_, args) => Number(args[1]),
    });
  };
  for (const idle of [0, 0.1, -0.2, 1.5, NaN, undefined]) {
    const bad = { idle };
    assert.equal(slots([bad]), 8);
    assert.equal(slots([{}, bad, {}, bad]), 8);
    // 절반을 넘으면 실제로 바쁘거나 판단할 수 없는 상태다.
    assert.equal(slots([bad, {}, bad, {}, bad]), 1);
    assert.equal(slots([bad, bad, {}, bad, {}]), 1);
  }
  // 메모리, 임시 공간, CPU 수는 한 번이라도 모자라면 그 값을 따르고, 하나라도 알 수 없는 값이면 한 파일씩 실행한다.
  for (const key of ['memory', 'storage']) {
    assert.equal(slots([{}, {}, { [key]: 2.5 * GiB }]), 3);
    for (const unknown of [NaN, Infinity, undefined]) assert.equal(slots([{}, {}, {}, { [key]: unknown }]), 1);
  }
  assert.equal(slots([{}, { cpus: 6 }]), 3);
  for (const unknown of [NaN, Infinity, undefined, 16.5, 0]) assert.equal(slots([{}, { cpus: unknown }]), 1);
  assert.equal(slots([{}, {}, {}, {}, new Error('statfs unavailable')]), 1);
});

test('each launch is announced in one line with the limit it passes and what decided that limit', t => {
  const lines = t.mock.method(console, 'log', () => {}).mock, GiB = 1024 ** 3, [general, worktrees] = suiteGroups;
  const start = (group, change = {}, options = {}) => {
    const before = lines.callCount();
    const limit = runGroup(group, { ...options,
      probe: () => { if (change instanceof Error) throw change; return { cpus: 16, idle: 1, memory: 8 * GiB, storage: 20 * GiB, ...change }; },
      launch: (_, args) => { assert.equal(lines.callCount(), before + 1, '시작하기 직전에 알려야 한다.'); return args[1]; } });
    assert.equal(lines.callCount(), before + 1);
    return [limit, ...lines.calls.at(-1).arguments];
  };
  for (const [change, limit, reason] of [
    [{}, 8, '최대 8개'], [{ cpus: 6 }, 3, 'CPU 수'], [{ cpus: 1 }, 1, 'CPU 수'], [{ idle: 0.4 }, 6, 'CPU 부하'], [{ idle: 0.25 }, 1, 'CPU 부하'],
    [{ memory: 2 * GiB }, 2, '메모리'], [{ memory: 0 }, 1, '메모리'], [{ storage: 3 * GiB }, 4, '임시 공간'],
    // 같은 수를 정한 제한이 여럿이면 앞의 것이다.
    [{ memory: 2 * GiB, storage: 2 * GiB }, 2, '메모리'], [{ cpus: 6, idle: 0.5 }, 3, 'CPU 수'],
    [{ cpus: undefined }, 1, '측정 불가'], [{ storage: NaN }, 1, '측정 불가'], [{ idle: NaN }, 1, '측정 불가'], [{ idle: 1.1 }, 1, '측정 불가'],
    // 오류 원문은 출력하지 않는다.
    [new Error('/home/someone SECRET=value'), 1, '측정 불가'],
  ]) assert.deepEqual(start(worktrees, change), [String(limit), '[선별] 파일 ' + worktrees.length + '개, 동시 실행 ' + limit + '개, 근거: ' + reason]);
  assert.deepEqual(start(worktrees.slice(0, 2)), ['2', '[선별] 파일 2개, 동시 실행 2개, 근거: 파일 수']);
  const reasons = new Set(lines.calls.map(call => call.arguments[0].split('근거: ')[1]));
  assert.deepEqual(/근거는 ((?:`[^`]+`(?:, )?)+) 중 하나/.exec(readProject(guideFile))[1].split(', ').sort(), [...reasons].map(reason => '`' + reason + '`').sort());
  assert.deepEqual(start(worktrees.slice(0, 1), new Error('unknown')), ['1', '[선별] 파일 1개, 동시 실행 1개, 근거: 파일 수']);
  const seen = [];
  assert.equal(runSuites(suiteGroups, (group, options) => { seen.push(start(group, {}, options)[1]); return { status: allPassed }; }), true);
  assert.deepEqual(seen, ['[설치·일반] 파일 ' + general.length, '[워크트리] 파일 ' + worktrees.length].map(head => head + '개, 동시 실행 8개, 근거: 최대 8개'));
});

const oneAtATime = () => { throw new Error('one at a time'); };
/**
 * 가짜 시험을 실제로 실행한다. 출력만 붙잡고, 멈추면 60초 뒤에 끝낸다.
 * 실행하는 사람의 NODE_OPTIONS는 빼고 nodeOptions만 넘긴다. 그대로 두면 그 안의 이름 거르기가 가짜 시험도 건너뛴다.
 * preload는 실행기보다 먼저 읽을 모듈의 옵션이다. 그 밖에 준 값은 자식 프로세스의 실행 옵션을 덮어쓴다.
 */
function realRun(group, root, { nodeOptions, probe = oneAtATime, preload = [], ...change } = {}) {
  const own = process.env.NODE_OPTIONS;
  const use = value => { if (value === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = value; };
  use(nodeOptions);
  try {
    return quietGroup(group, { root, probe, launch: (command, args, options) => spawnSync(command, [...preload, ...args],
      { ...options, stdio: [options.stdio[0], 'pipe', 'pipe'], encoding: 'utf8', timeout: 60000, ...change }) });
  } finally { use(own); }
}
const suiteHead = 'import test from "node:test";\nimport fs from "node:fs";\nimport path from "node:path";\n';

test('a real run starts each listed file once in the listed order and fails when one is missing or fails', t => {
  // 이름순과 다른 순서다.
  const group = ['worktree-sync', 'worktree-flow', 'worktree-proposal', 'worktree-integration'];
  // 시험은 저장소 루트에서 실행된다.
  const suite = suiteHead + 'test("one", () => { if (fs.realpathSync.native(".") !== fs.realpathSync.native(path.dirname(import.meta.dirname))) throw new Error("cwd"); });\n' +
    'fs.appendFileSync(path.join(import.meta.dirname, "started.txt"), path.basename(import.meta.filename, ".test.mjs") + "\\n");\n';
  // 다른 시험 안에서 실행한 상태다. 실행기가 이 값을 그대로 넘기면 파일을 하나도 실행하지 않고 성공한다.
  const context = process.env.NODE_TEST_CONTEXT;
  process.env.NODE_TEST_CONTEXT = 'child-v8';
  t.after(() => { if (context === undefined) delete process.env.NODE_TEST_CONTEXT; else process.env.NODE_TEST_CONTEXT = context; });
  // 글롭으로 읽으면 [work]는 옆 폴더 w의 파일이, w*는 두 폴더의 파일이 맞는다. Windows 폴더 이름에는 *를 쓸 수 없다.
  for (const folder of process.platform === 'win32' ? ['plain', '[work]'] : ['plain', '[work]', 'w*']) {
    const parent = path.resolve(fixture(t, Object.fromEntries([folder, 'w'].flatMap(name =>
      group.map(file => [name + '/tests/' + file + '.test.mjs', suite])))));
    const root = path.join(parent, folder), log = path.join(root, 'tests/started.txt'), file = path.join(root, 'tests', group[1] + '.test.mjs');
    const run = () => {
      fs.rmSync(log, { force: true });
      const { status, stdout, stderr } = realRun(group, root);
      return { status, stdout: stripVTControlCharacters(stdout), output: stdout + stderr, started: fs.readFileSync(log, 'utf8').trim().split('\n') };
    };
    const passed = run();
    assert.equal(passed.status, allPassed, passed.output);
    assert.deepEqual(passed.started, group);
    // 터미널이 아닌 곳의 기본 출력 형식이다. 결과는 표준 출력으로 나온다. Node 22는 tap, 그 뒤 버전은 spec이다.
    assert.match(passed.stdout, Number(process.versions.node.split('.')[0]) > 22 ? /^ℹ tests 4$/m : /^# tests 4$/m);

    fs.appendFileSync(file, 'test("two", () => { throw new Error("broken"); });\n');
    const failed = run();
    assert.equal(failed.status, 1, failed.output);
    assert.deepEqual(failed.started, group);

    fs.rmSync(file);
    const missing = run();
    assert.equal(missing.status, 1, missing.output);
    assert.deepEqual(missing.started, group.toSpliced(1, 1));
    assert(!fs.existsSync(path.join(parent, 'w/tests/started.txt')), '옆 폴더의 시험을 실행하면 안 된다.');
  }
});

test('a real run starts no suite when its working folder is not the repository', t => {
  const suite = suiteHead + 'test("one", () => {});\nfs.writeFileSync("ran.txt", "");\n', windows = process.platform === 'win32';
  const parent = path.resolve(fixture(t, { 'w/tests/worktree-flow.test.mjs': suite, 'w./tests/worktree-flow.test.mjs': suite }));
  const run = (name, change) => realRun(['worktree-flow'], path.join(parent, name), change);
  // Windows는 작업 폴더 이름 끝의 점을 지운다. 저장소가 w.이면 옆 폴더 w에서 시작한다.
  for (const [refused, { status, stdout, stderr }] of [[true, run('w', { cwd: parent })], [windows, run('w.')]]) {
    assert.equal(status, refused ? 1 : allPassed, stdout + stderr);
    assert.equal(/저장소를 작업 폴더로 쓸 수 없어/.test(stderr), refused, stderr);
  }
  assert.deepEqual(['.', 'w', 'w.'].map(name => fs.existsSync(path.join(parent, name, 'ran.txt'))), [false, false, !windows]);
});

test('a real run fails when anything but a skipped or todo test did not pass, whatever the total says', t => {
  const hook = 'test.after(() => { throw new Error("cleanup"); });\ntest("one", () => {});\n';
  const todo = 'test("later", { todo: true }, () => { throw new Error("later"); });\ntest("skipped", t => { t.skip(); throw new Error("skipped"); });\n';
  for (const [suite, expected] of [[todo, allPassed], [hook, 1], ['test.describe("suite", () => {\n' + hook + '});\n', 1], [todo + 'test("one", () => { process.exitCode = 3; });\n', 1]]) {
    const root = path.resolve(fixture(t, { 'tests/worktree-flow.test.mjs': suiteHead + suite, 'tests/worktree-sync.test.mjs': suiteHead + 'test("one", () => {});\n' }));
    const { status, stdout } = realRun(['worktree-flow', 'worktree-sync'], root);
    assert.equal(status, expected, stdout);
  }
});

const uncounted = '집계를 확인할 수 없는 파일(시험을 등록하지 않았거나 도중에 끝남): worktree-flow';

test('a real run fails for a file without tests or counts, and when every test was skipped', t => {
  const one = suiteHead + 'test("one", () => {});\n', skipped = suiteHead + 'test("one", { skip: "here" }, () => {});\n', todo = suiteHead + 'test("one", { todo: true }, () => {});\n';
  const empty = '시험이 0건인 파일: worktree-flow', idle = '건너뛴 시험과 todo만 있는 파일: worktree-flow';
  for (const [first, second, status, cause, nodeOptions] of [
    // Node는 이 세 파일을 통과한 시험 1건으로 센다.
    ['', one, 1, uncounted], [suiteHead, one, 1, uncounted], [one + 'test("two", () => process.exit(0));\n', one, 1, uncounted],
    [suiteHead + 'test.describe("suite", () => {});\n', one, 1, empty], [one, one, 1, empty + ', worktree-sync', '--test-name-pattern=absent'],
    [skipped, one, allPassed, idle], [skipped, todo, 1, idle + ', worktree-sync'], [one, one, allPassed, ''],
    // 시험이 통과해도 파일이 오류로 끝나면 실패다. Node는 그 파일을 합계에 한 건 더 센다.
    [one + 'process.exitCode = 3;\n', one, 1, ''],
    // 취소된 시험은 건너뛴 것이 아니라 실패다.
    [suiteHead + 'test("one", { signal: AbortSignal.abort() }, () => {});\n', one, 1, ''],
  ]) {
    const root = path.resolve(fixture(t, { 'tests/worktree-flow.test.mjs': first, 'tests/worktree-sync.test.mjs': second }));
    const run = realRun(['worktree-flow', 'worktree-sync'], root, { nodeOptions });
    assert.deepEqual([run.status, run.stderr.trim()], [status, cause], run.stdout);
  }
});

test('a repeated, missing or incomplete summary never counts as a pass', t => {
  // Node 대신 정해 둔 요약만 보내는 run이다. 시험 파일은 실행하지 않는다.
  const root = path.resolve(fixture(t, { 'run.cjs': `const { EventEmitter } = require('node:events');
  require('node:test').run = () => {
    const stream = new EventEmitter();
    stream.compose = () => stream;
    stream.pipe = () => {
      for (const summary of JSON.parse(require('node:fs').readFileSync('summaries.json', 'utf8'))) stream.emit('test:summary', summary);
      stream.emit('end');
    };
    return stream;
  };` }));
  const summary = (tests, skipped = 0, todo = 0) => ({ success: true, counts: { tests, skipped, todo } }), total = summary(2), unknown = 'Node의 합계를 확인할 수 없습니다.';
  const [flow, sync] = ['worktree-flow', 'worktree-sync'].map(name => ({ ...summary(1), file: path.join(root, 'tests', name + '.test.mjs') }));
  for (const [summaries, status, cause] of [
    [[flow, sync, total], allPassed, ''], [[flow, flow, sync, total], 1, uncounted], [[sync, total], 1, uncounted],
    [[{ ...flow, counts: undefined }, sync, total], 1, uncounted], [[{ ...flow, counts: {} }, sync, total], 1, uncounted],
    [[{ ...flow, counts: { tests: 1 } }, sync, total], 1, uncounted],
    // 건수는 0 이상의 정수다. 건너뛴 시험과 todo도 시험으로 센다.
    ...[[null], ['1'], [0.5], [-1, -1], [1, null], [1, 0, null], [1, 1, 1]].map(counts => [[{ ...flow, ...summary(...counts) }, sync, total], 1, uncounted]),
    // 합계는 파일별 건수의 합과 같다. 파일의 실패를 성공한 합계로 덮지 않는다.
    ...[[0], [1], [3], [2, 1], [2, 0, 1], [null]].map(counts => [[flow, sync, summary(...counts)], 1, unknown]),
    [[{ ...flow, success: false }, sync, total], 1, ''],
    // 합계도 한 번만 와야 한다. 먼저 온 합계의 실패를 뒤에 온 성공으로 덮지 않는다.
    [[flow, sync], 1, unknown], [[flow, sync, { success: true }], 1, unknown], [[flow, sync, { ...total, success: false }, total], 1, unknown],
    [[flow, sync, { ...total, success: false }], 1, ''], [[], 1, unknown + '\n' + uncounted + ', worktree-sync'],
  ]) {
    fs.writeFileSync(path.join(root, 'summaries.json'), JSON.stringify(summaries));
    const run = realRun(['worktree-flow', 'worktree-sync'], root, { preload: ['--require', path.join(root, 'run.cjs')] });
    assert.deepEqual([run.status, run.stdout, run.stderr.trim()], [status, '', cause]);
  }
});

test('NODE_OPTIONS reaches the suite files and cannot make the runner skip them', t => {
  // 실행기가 읽으면 표준 입력의 코드를 먼저 비우는 모듈과, 파일을 통째로 건너뛰게 하는 이름 거르기다.
  // package.json이 없으면 Node 26은 네트워크 경로의 상위 폴더를 뒤지다 오류를 내고 모듈을 읽지 못한다.
  const root = path.resolve(fixture(t, {
    'package.json': '{}\n',
    'drain.cjs': 'if (!process.env.NODE_TEST_CONTEXT) require("fs").readFileSync(0);\n',
    'tests/worktree-flow.test.mjs': suiteHead + 'for (const name of ["broken", "fine"]) test(name, () => {\n' +
      '  fs.appendFileSync(path.join(import.meta.dirname, "ran.txt"), name + "\\n");\n  if (name === "broken") throw new Error(name);\n});\n' }));
  const { status, stdout, stderr } = realRun(['worktree-flow'], root, { nodeOptions: '--test-name-pattern=broken --require=./drain.cjs' });
  assert.equal(status, 1, stdout + stderr);
  assert.equal(fs.readFileSync(path.join(root, 'tests/ran.txt'), 'utf8'), 'broken\n');
});

test('a real run keeps exactly the chosen number of files running at once', t => {
  const group = ['worktree-sync', 'worktree-flow', 'worktree-proposal'];
  // +는 시작, -는 끝이다. 둘씩 실행하면 하나가 끝난 뒤에야 세 번째가 시작한다.
  for (const [limit, orders] of [[1, ['+-+-+-']], [2, ['++-+--', '++--+-']], [3, ['+++---']]]) {
    // limit개가 시작할 때까지 기다린 뒤 0.5초 더 실행한다.
    // 시작과 끝은 다음 번호의 파일을 새로 만들어 남긴다. 여럿이 한 파일에 덧붙이면 네트워크 드라이브에서는 글자가 사라진다.
    const suite = suiteHead + `const step = number => path.join(import.meta.dirname, 'step' + number), wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function mark(kind) {
  for (let number = 1; ; number++) {
    try { return fs.writeFileSync(step(number), kind + path.basename(import.meta.filename), { flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}
mark('+');
test('one', async () => {
  for (let i = 0; i < 200 && !fs.existsSync(step(${limit})); i++) await wait(100);
  await wait(500);
  mark('-');
});
`;
    const root = path.resolve(fixture(t, Object.fromEntries(group.map(file => ['tests/' + file + '.test.mjs', suite]))));
    const { status, stdout } = realRun(group, root, { probe: () => ({ cpus: 2 * limit, idle: 1, memory: 8 * 1024 ** 3, storage: 20 * 1024 ** 3 }) });
    assert.equal(status, allPassed, stdout);
    const steps = fs.readdirSync(path.join(root, 'tests')).filter(name => name.startsWith('step')).sort()
      .map(name => fs.readFileSync(path.join(root, 'tests', name), 'utf8'));
    assert(orders.includes(steps.map(step => step[0]).join('')), limit + ': ' + steps.join(' '));
    // 세 파일은 한 번씩만 실행한다.
    assert.equal(new Set(steps).size, 6, steps.join(' '));
  }
});

test('stopping a real run fails it and also stops the suite that is still running', t => {
  const size = file => fs.statSync(file).size;
  for (const signal of ['SIGTERM', 'SIGINT']) {
    // 자기를 실행한 프로세스에 신호를 보낸 뒤 30초 동안 계속 쓰는 시험이다. 시간 초과 때도 실행기는 SIGTERM을 받는다.
    const root = path.resolve(fixture(t, { 'tests/worktree-flow.test.mjs': suiteHead + 'test("long", async () => {\n' +
      '  for (let i = 0; i < 300; i++) {\n    fs.appendFileSync(path.join(import.meta.dirname, "alive.txt"), ".");\n' +
      '    if (i === 0) process.kill(process.ppid, "' + signal + '");\n    await new Promise(resolve => setTimeout(resolve, 100));\n  }\n});\n' }));
    const { status, stderr } = realRun(['worktree-flow'], root);
    assert.equal(status, 1, stderr);
    const alive = path.join(root, 'tests/alive.txt'), until = Date.now() + 10000;
    let before;
    do {
      before = size(alive);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    } while (size(alive) !== before && Date.now() < until);
    assert.equal(size(alive), before, '시험 파일이 계속 실행되고 있다.');
  }
});

test('a selection runs registered suites in up to two groups and starts nothing when any choice is wrong', t => {
  const messages = t.mock.method(console, 'error', () => {}).mock;
  const select = (choices, first = { status: allPassed }) => {
    const before = messages.callCount(), started = [];
    const status = runSelected(choices, group => {
      if (started.push(group) > 1) return { status: allPassed };
      if (first instanceof Error) throw first;
      return first;
    });
    return { status, started, errors: messages.calls.slice(before).map(call => call.arguments[0]) };
  };
  const [general, worktrees] = suiteGroups, cleanup = worktrees.filter(name => name.startsWith('worktree-cleanup'));
  for (const [choices, started] of [
    ['worktree-resume', [['worktree-resume']]], [['worktree-cleanup*'], [cleanup]], [['worktree-*'], [worktrees]],
    [['skill-audit-*'], [general.filter(name => name.startsWith('skill-audit-'))]], [manualSuites, [manualSuites]],
    // 적은 순서와 관계없이 일반 시험을 먼저, 실행 목록의 순서대로 시작한다.
    [['worktree-flow', manualSuites[0], 'worktree-cleanup*', 'validate-skills'], [['validate-skills', manualSuites[0]], [...cleanup, 'worktree-flow']]],
  ]) assert.deepEqual(select(choices), { status: 0, started, errors: [] });

  const unknown = place => 'FAIL: ' + place + '번째 이름이 실행 목록에 없습니다(폴더와 .test.mjs는 빼고 적는다).', twice = 'FAIL: 겹치게 고른 이름: worktree-flow';
  for (const [choices, ...errors] of [
    [undefined, 'FAIL: 고른 시험이 없습니다.'], [[], 'FAIL: 고른 시험이 없습니다.'],
    [['worktree-resume', 'worktree-resum'], unknown(2)], [[''], unknown(1)], [[null], unknown(1)],
    [['worktree-flow', 'worktree-flow'], twice], [['worktree-*', 'worktree-flow'], twice],
    // 안내에 없는 묶음과 경로는 받지 않는다. 적은 값에는 사용자 경로나 비밀값이 들어 있을 수 있어 출력하지 않는다.
    [['*'], unknown(1)], [['worktree-c*'], unknown(1)], [['tests/worktree-flow.test.mjs'], unknown(1)],
    [['C:\\Users\\someone\\a', '/home/someone/b', '../worktree-flow'], unknown(1), unknown(2), unknown(3)],
    [['C:\\Users\\someone', 'worktree-flow', '../worktree-flow', 'TOKEN=value'], unknown(1), unknown(3), unknown(4)],
  ]) assert.deepEqual(select(choices), { status: 1, started: [], errors });

  const timedOut = Object.assign(new Error('spawnSync /home/someone/node ETIMEDOUT'), { code: 'ETIMEDOUT' });
  for (const [result, cause] of [
    [{ status: 1 }, ''], [{ status: 0 }, ''], [{ status: null, signal: 'SIGTERM' }, ': SIGTERM'], [{ status: null, signal: 'SIGTERM', error: timedOut }, ': ETIMEDOUT'],
    // 시작하다 난 오류도 원문 대신 코드만 적는다. 이 파일이 직접 낸 오류는 코드가 없다.
    [timedOut, ': ETIMEDOUT'], [new Error('start failed'), ': start failed'],
  ]) assert.deepEqual(select(['validate-skills', 'worktree-flow'], result), { status: 1, started: [['validate-skills'], ['worktree-flow']], errors: ['회귀 검사 실패' + cause] });
});

test('the documented selection command runs each chosen file once and fails without tests or a matching list', t => {
  const [line, source] = /^node --input-type=module -e "(.+)"$/m.exec(readProject(guideFile));
  assert(readProject('README.md').split('\n').includes(line));
  // 같은 파일을 두 번 실행하면 두 번째는 표시를 만들지 못해 실패한다.
  const suite = suiteHead + 'test("one", () => {});\nfs.writeFileSync("ran-" + path.basename(import.meta.filename, ".test.mjs"), "", { flag: "wx" });\n';
  const file = name => 'tests/' + name + '.test.mjs';
  // 전체 명령의 문서 검사가 읽는 파일이다.
  const documents = ['commit-check.md', 'resume.md'].map(name => '.agents/skills/memory-execute/references/' + name);
  const root = path.resolve(fixture(t, { ...Object.fromEntries(['scripts/validate-skills.mjs', ...documents].map(name => [name, readProject(name)])),
    ...Object.fromEntries([...regressionSuites, ...manualSuites].map(name => [file(name), suite])) }));
  const run = (...choices) => {
    const code = source.replace("'worktree-resume'", choices.map(name => "'" + name + "'").join(', '));
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code],
      { cwd: root, encoding: 'utf8', timeout: 60000, env: { ...process.env, NODE_OPTIONS: undefined } });
    const ran = fs.readdirSync(root).filter(name => name.startsWith('ran-')).map(name => name.slice('ran-'.length));
    for (const name of ran) fs.rmSync(path.join(root, 'ran-' + name));
    return { status, ran, notices: stdout.split('\n').filter(line => line.startsWith('[')), stderr: stderr.trim() };
  };
  const notice = '[선별] 파일 1개, 동시 실행 1개, 근거: 파일 수';
  assert.deepEqual(run('worktree-resume'), { status: 0, ran: ['worktree-resume'], notices: [notice], stderr: '' });
  const { notices, ...mixed } = run('worktree-cleanup*', 'build-skills');
  assert.deepEqual(mixed, { status: 0, ran: ['build-skills', 'worktree-cleanup', 'worktree-cleanup-records', 'worktree-cleanup-recovery'], stderr: '' });
  assert.equal(notices[0], notice);
  assert.match(notices.slice(1).join('\n'), /^\[선별\] 파일 3개, 동시 실행 [1-3]개, 근거: [^\n]+$/);

  fs.writeFileSync(path.join(root, file('worktree-resume')), '');
  assert.deepEqual(run('worktree-resume'), { status: 1, ran: [], notices: [notice],
    stderr: '집계를 확인할 수 없는 파일(시험을 등록하지 않았거나 도중에 끝남): worktree-resume\n회귀 검사 실패' });

  // 실행 목록과 파일이 다르면 고른 시험이나 먼저 시작할 묶음이 멀쩡해도 시작하지 않는다.
  const [flow, other, absent] = ['worktree-flow', 'worktree-new'].map(name => path.join(root, file(name))).concat(path.join(root, 'absent'));
  // 전체 검사는 목록만 다르면 두 묶음을 실행하고 실패로 끝난다. 시험 파일을 쓸 수 없으면 시작하지 않는다.
  const documentRoot = fixture(t), whole = () => {
    const code = "import { main } from './scripts/validate-skills.mjs'; process.exitCode = main({ root: " + JSON.stringify(documentRoot) + ", suites: () => { console.log('두 묶음 실행'); return true; } });";
    const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, encoding: 'utf8', timeout: 60000 });
    return { status, starts: stdout.includes('두 묶음 실행'), stderr: stderr.trim() };
  };
  assert.deepEqual(whole(), { status: 0, starts: true, stderr: '' });
  const refuses = (starts, ...issues) => {
    const stderr = issues.map(issue => 'FAIL: ' + issue).join('\n');
    for (const choices of [['build-skills'], ['build-skills', 'worktree-flow']]) assert.deepEqual(run(...choices), { status: 1, ran: [], notices: [], stderr });
    assert.deepEqual(whole(), { status: 1, starts, stderr });
  };
  fs.renameSync(flow, other);
  refuses(true, '목록에 없는 시험 파일: worktree-new', '시험 파일이 없는 이름: worktree-flow');
  fs.rmSync(other);
  fs.mkdirSync(flow);
  refuses(false, '폴더나 링크인 시험: worktree-flow');
  fs.rmdirSync(flow);
  // 링크는 임시 사본 안만 가리킨다. 하나는 끊긴 링크다. Windows에서는 파일 링크를 만들 권한이 따로 필요하다.
  for (const target of [absent, ...process.platform === 'win32' ? [] : [path.join(root, file('worktree-sync'))]]) {
    fs.symlinkSync(target, flow, 'junction');
    try { refuses(false, '폴더나 링크인 시험: worktree-flow'); } finally { fs.unlinkSync(flow); }
  }
  fs.renameSync(path.join(root, 'tests'), absent);
  refuses(false, 'tests 폴더를 읽을 수 없습니다: ENOENT');
});

test('one failed suite group fails the whole validation and never skips the other group', t => {
  const messages = t.mock.method(console, 'error', () => {}).mock, ok = { status: allPassed };
  const outcomes = [
    [[ok, ok], true], [[{ status: 1 }, ok], false], [[ok, { status: 1 }], false],
    // 코드를 받지 못해 아무것도 실행하지 않은 node는 0으로 끝난다.
    [[{ status: 0 }, ok], false], [[ok, { status: 0 }], false],
    // 신호로 끝나면 status가 null이고, 시간 초과나 시작 실패는 error가 있다.
    [[{ status: null, signal: 'SIGTERM' }, ok], false], [[{ status: null, error: new Error('timed out') }, ok], false],
    [[{ status: allPassed, signal: 'SIGTERM' }, ok], false],
  ];
  for (const [results, expected] of outcomes) {
    const ran = [], before = messages.callCount();
    assert.equal(runSuites(suiteGroups, group => { ran.push(group); return results[ran.length - 1]; }), expected);
    assert.deepEqual(ran, suiteGroups);
    assert.equal(messages.callCount() - before, expected ? 0 : 1);
  }
  const before = messages.callCount();
  assert.equal(runSuites(suiteGroups, () => ({ status: 1 })), false);
  assert.equal(messages.callCount() - before, 2);

  const started = [];
  assert.equal(runSuites(suiteGroups, group => {
    started.push(group);
    if (group === suiteGroups[0]) throw new Error('start failed');
    return ok;
  }), false);
  assert.deepEqual(started, suiteGroups);
});

test('main fails when a suite group fails even though every document check passes', t => {
  const root = fixture(t, { 'README.md': '# Present\n' });
  t.mock.method(console, 'log', () => {});
  assert.deepEqual([true, false].map(passed => main({ root, suites: () => passed })), [0, 1]);
});

test('main exits 1 for a broken supported anchor and preserves memory', t => {
  const root = fixture(t, { 'README.md': '# Present\n[broken](#absent)\n', '.memory/current.md': 'preserve' });
  const source = 'import { main } from ' + JSON.stringify(moduleURL) +
    '; process.exitCode=main({root:' + JSON.stringify(root) + ',runRegressionTests:false});';
  const run = spawnSync(process.execPath, [...recording, '--input-type=module', '-e', source], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /\[FAIL links\].*README.md:2.*anchor 없음/);
  assert.equal(fs.readFileSync(path.join(root, '.memory/current.md'), 'utf8'), 'preserve');
});

test('main reports example drift separately from links and leaves source files intact', t => {
  const root = memoryFixture(t);
  changeDocument(root, exampleTaskRelative, s => s.replace('- Commit Hash: 없음', ''));
  const before = fs.readFileSync(path.join(root, exampleTaskRelative), 'utf8');
  const source = 'import { main } from ' + JSON.stringify(moduleURL) +
    '; process.exitCode=main({root:' + JSON.stringify(root) + ',runRegressionTests:false});';
  const run = spawnSync(process.execPath, [...recording, '--input-type=module', '-e', source], { cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.equal(run.status, 1);
  assert.match(run.stdout, /\[FAIL memory-examples\].*Commit Hash/);
  assert.equal(fs.readFileSync(path.join(root, exampleTaskRelative), 'utf8'), before);
});


test('escaped literal underscores and code are preserved in heading slugs', () => {
  const source = '# \\_literal\\_ and ' + String.fromCharCode(96) + '<body>' + String.fromCharCode(96);
  assert.deepEqual([...extractMarkdownAnchors(source)], ['_literal_-and-body']);
});

test('unsupported nested headings do not falsely pass or fail unknown anchors', t => {
  const root = fixture(t, { 'README.md': '[nested](other.md#nested)', 'other.md': '> # Nested\n' });
  const out = checkLinks(root, [path.join(root, 'README.md')]);
  assert.equal(out.checked, 0);
  assert.equal(out.skipped, 1);
  assert.deepEqual(errors(out), []);
});

test('example source junctions cannot make the exported checker read private memory', t => {
  const root = memoryFixture(t);
  const source = path.join(root, '.memory');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'task.md'), 'must not parse this');
  const alias = path.join(root, 'examples/phases/alias');
  fs.symlinkSync(source, alias, 'junction');
  t.after(() => { if (fs.existsSync(alias)) fs.unlinkSync(alias); });
  const out = checkMemoryExamples(root, [path.join(alias, 'task.md')]);
  assert(errors(out).some(d => /검사 범위 밖/.test(d.message)));
});


test('nested blockquote and mixed list prefixes keep unsupported heading checks partial', t => {
  for (const heading of ['> > # Nested', '> - > # Nested', '- > # Nested', '- - # Nested', '> > Nested\n> > ---']) {
    const root = fixture(t, { 'README.md': '[nested](other.md#nested)', 'other.md': heading });
    const out = checkLinks(root, [path.join(root, 'README.md')]);
    assert.deepEqual(errors(out), [], heading);
    assert.equal(out.checked, 0, heading);
    assert.equal(out.skipped, 1, heading);
  }
});

test('phase rejects a known foreign task extra row and a wrong parent Plan backlink', t => {
  const root = memoryFixture(t);
  const foreignTask = 'examples/phases/2026-08-22-product-api/P02-other/T01-foreign/task.md';
  fs.mkdirSync(path.dirname(path.join(root, foreignTask)), { recursive: true });
  fs.writeFileSync(path.join(root, foreignTask), fs.readFileSync(path.join(root, exampleTaskRelative), 'utf8')
    .replace('- Phase ID: P01-core-crud', '- Phase ID: P02-other')
    .replace('- Task ID: P01-T01', '- Task ID: P02-T01'));
  changeDocument(root, examplePhaseRelative, s => s.replace(/^(\| T01 \|.*)$/m,
    '$1\n| T01 | pending | 없음 | foreign | [Foreign](../P02-other/T01-foreign/task.md) |'));
  assert(errors(checkMemory(root)).some(d => /Phase의 Task 소속/.test(d.message)));
  const backlinkRoot = memoryFixture(t);
  changeDocument(backlinkRoot, examplePhaseRelative, s => s.replace(
    '../../../plans/2026-08-22-product-api.md', '../../../plans/other-plan.md'));
  assert(errors(checkMemory(backlinkRoot)).some(d => /Phase 상단 Plan 링크 소속/.test(d.message)));
});

test('plan rejects a known foreign pending Phase even if its own Phase is listed', t => {
  const root = memoryFixture(t);
  const otherId = '2026-08-23-other-api';
  const otherPhase = 'examples/phases/' + otherId + '/P01-core-crud/phase.md';
  const otherPlan = 'examples/plans/' + otherId + '.md';
  fs.mkdirSync(path.dirname(path.join(root, otherPhase)), { recursive: true });
  fs.writeFileSync(path.join(root, otherPhase), fs.readFileSync(path.join(root, examplePhaseRelative), 'utf8')
    .replace('../../../plans/2026-08-22-product-api.md', '../../../plans/' + otherId + '.md')
    .replace(/^\| T0[12] \|.*\n/gm, '').replace('- done: 0/2', '- done: 0/0'));
  fs.writeFileSync(path.join(root, otherPlan), fs.readFileSync(path.join(root, examplePlanRelative), 'utf8')
    .replaceAll('2026-08-22-product-api', otherId).replace('- done: 0/2', '- done: 0/0'));
  changeDocument(root, examplePlanRelative, s => s.replace(/^(\| P01 \|.*)$/m,
    '$1\n| P01 | pending | foreign | [Foreign](../phases/' + otherId + '/P01-core-crud/phase.md) |'));
  const out = checkMemory(root);
  assert(errors(out).some(d => /Plan의 Phase 소속/.test(d.message)));
});

test('Active Stage accepts a custom stage only when the active task declares it in Workflow', t => {
  const root = memoryFixture(t);
  const activeStageError = () => errors(checkMemory(root)).some(d => /Active Stage 값/.test(d.message));
  const customNameError = () => errors(checkMemory(root)).some(d => /커스텀 단계 이름/.test(d.message));
  // 선언하지 않은 커스텀 단계는 거부한다.
  changeDocument(root, 'examples/current.md', s => s.replace('- implementation (구조 설명을 위한 값)', '- deployment'));
  assert.equal(activeStageError(), true);
  // 활성 Task의 Workflow 표에 선언하면 허용한다.
  changeDocument(root, exampleTaskRelative, s => s.replace(/^(\| commit \|.*)$/m, '$1\n| deployment | 필수 | 표준 단계로 담을 수 없는 배포 실행 | pending | 수행 시 deployment.md |'));
  assert.equal(activeStageError(), false);
  assert.equal(customNameError(), false);
  // 다른 Task(T02)에만 선언한 단계는 활성 Task의 선언이 아니다.
  const otherRoot = memoryFixture(t);
  changeDocument(otherRoot, 'examples/current.md', s => s.replace('- implementation (구조 설명을 위한 값)', '- deployment'));
  changeDocument(otherRoot, 'examples/phases/2026-08-22-product-api/P01-core-crud/T02-crud-handler/task.md', s => s.replace(/^(\| commit \|.*)$/m, '$1\n| deployment | 필수 | 배포 | pending | 수행 시 deployment.md |'));
  assert(errors(checkMemory(otherRoot)).some(d => /Active Stage 값/.test(d.message)));
  // 커스텀 단계 이름이 소문자 kebab-case가 아니면 거부한다.
  changeDocument(root, exampleTaskRelative, s => s.replace('| deployment | 필수', '| Deploy_Step | 필수'));
  assert.equal(customNameError(), true);
});

test('invalid or stale Active Stage is rejected when no task is active', t => {
  for (const [mutate, expected] of [
    [s => s.replace('- implementation (구조 설명을 위한 값)', '- unknown-stage'), /Active Stage 값/],
    [s => s.replace(/\[T01 Product\/Variant 스키마\]\([^)]+\)/, '없음')
      .replace('- Task Status: pending', '- Task Status: 없음'), /활성 Task 없음의 Active Stage/]
  ]) {
    const root = memoryFixture(t);
    changeDocument(root, 'examples/current.md', mutate);
    assert(errors(checkMemory(root)).some(d => expected.test(d.message)), String(expected));
  }
});
