import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSkills, checkPublishedSkills } from '../scripts/build-skills.mjs';
import { checkSkillFrontmatter, checkLinks, readFences, rewriteMarkdownLinks } from '../scripts/validate-skills.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const moduleFile = path.join(repository, 'scripts/build-skills.mjs');
const names = ['grill-me', 'memory-intake', 'memory-plan', 'memory-execute', 'memory-review', 'memory-explain', 'memory-tidy', 'memory-wiki', 'page-capture', 'visualize', 'frontend-implementation', 'backend-implementation', 'tester', 'release-tester'];
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const metadata = root => JSON.parse(fs.readFileSync(path.join(root, 'packaging/grill-us.json'), 'utf8'));
const outputAt = root => path.join(root, 'dist/grill-us-skills');
const sourceAt = (root, relative) => path.join(root, '.agents/skills', relative);
const read = file => fs.readFileSync(file, 'utf8');
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

function changeMetadata(root, change) {
  const value = metadata(root);
  change(value);
  write(path.join(root, 'packaging/grill-us.json'), JSON.stringify(value, null, 2) + '\n');
}

/** 외부 root를 따라가지 않고 tests가 만든 명시 OS temp fixture만 제거한다. */
function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'grill-skills-test-'));
  write(path.join(root, '.grill-us-skills-fixture.json'), JSON.stringify({ purpose: 'grill-us independent skills tests' }));
  write(path.join(root, 'packaging/grill-us.json'), fs.readFileSync(path.join(repository, 'packaging/grill-us.json')));
  for (const relative of metadata(root).sourceFiles) write(sourceAt(root, relative), fs.readFileSync(sourceAt(repository, relative)));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), parent);
    assert(path.basename(root).startsWith('grill-skills-test-'));
    assert.equal(JSON.parse(read(path.join(root, '.grill-us-skills-fixture.json'))).purpose, 'grill-us independent skills tests');
    fs.rmSync(root, { recursive: true });
  });
  return root;
}

function documents(root) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    assert(!entry.isSymbolicLink(), 'document fixture cannot contain a link');
    if (entry.isDirectory()) files.push(...documents(file));
    else if (file.endsWith('.md')) files.push(file);
  }
  return files;
}

function snapshot(root) {
  const result = {};
  function walk(relative) {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      assert(!entry.isSymbolicLink());
      const file = relative ? relative + '/' + entry.name : entry.name;
      if (entry.isDirectory()) { result[file + '/'] = 'directory'; walk(file); }
      else result[file] = hash(fs.readFileSync(path.join(root, file)));
    }
  }
  walk('');
  return result;
}

function sourceSnapshot(root) {
  return Object.fromEntries(metadata(root).sourceFiles.map(file => [file, hash(fs.readFileSync(sourceAt(root, file)))]));
}

test('installed completion checker compares task rows and reports gate failures', t => {
  const root = fixture(t);
  const { outputRoot } = buildSkills({ repoRoot: root });
  const skill = path.join(root, 'installed skill');
  fs.cpSync(path.join(outputRoot, 'prj-memory-execute'), skill, { recursive: true });
  const guide = path.join(skill, 'references/commit-check.md');
  const checkerLink = read(guide).match(/\[검사기\]\(([^)]+)\)/)?.[1];
  assert.equal(checkerLink, 'check-validation-map.mjs');
  const checker = path.join(path.dirname(guide), checkerLink);
  assert.deepEqual(fs.readFileSync(checker), fs.readFileSync(sourceAt(root, 'memory-execute/references/check-validation-map.mjs')));
  const task = path.join(root, 'selected task', 'task.md');
  const table = '## Validation\n\n| Criteria | Method |\n| --- | --- |\n| AC1 | check |\n| AC2 | check |';
  const first = '- 검증: AC1 · 결과: pass · 근거: [검증](test.md) · 예외: 없음';
  const other = first.replace('AC1', 'AC2');
  const map = '## Completion Check\n\n- Validation Map:\n';
  const check = (validation, completion, exit, codes = []) => {
    const input = validation + '\n\n' + completion + '\n';
    write(task, input);
    const run = spawnSync(process.execPath, [checker, task], { cwd: path.dirname(task), encoding: 'utf8', timeout: 5000 });
    assert.equal(run.status, exit, run.error?.message ?? run.stdout);
    const result = JSON.parse(run.stdout);
    assert.equal(result.status, ['matched', 'blocked', 'input-error'][exit]);
    assert.deepEqual(result.issues?.map(issue => issue.code) ?? [], codes);
    assert.equal(read(task), input);
    return result;
  };
  check(table, map + first + '\n' + other, 0);
  check(table + '\n\n표의 파이프 ' + '|는 설명에도 쓸 수 있다.', map + first + '\n' + other, 0);
  check(table + '\nAC3 | trailing |', map + first + '\n' + other, 2);
  check(table + '\n\nAC3 | detached |', map + first + '\n' + other, 2);
  check(table, map + '  ' + first + '\n  ' + other, 0);
  check(table, '## Completion Check\n\n### Validation Map\n\n' + first + '\n' + other, 0);
  check(table, '## Completion Check\n\n### Validation Map\n\n' + first + '\n' + other +
    '\n\n설명\n\n' + first.replace('pass', 'fail'), 2);
  check(table, map + first, 1, ['missing-result']);
  check(table, map + first + '\n\n- 비교 기록:\n  ' + other, 1, ['missing-result']);
  check(table, '## Completion Check\n\n' + first + '\n' + other, 1, ['missing-result', 'missing-result']);
  const merged = check(table, '## Completion Check\n\n- Acceptance Evidence / Validation Map:\n' + first + '\n' + other, 1, ['invalid-map-label']);
  assert.deepEqual([merged.issues[0].criteria, merged.issues[0].line], [null, 10]);
  check(table, '## Completion Check\n\n- **Validation Map**:\n' + first + '\n' + other, 1, ['invalid-map-label']);
  check(table, '## Completion Check\n\n### Validation Map 결과\n\n' + first + '\n' + other, 1, ['invalid-map-label']);
  check(table, '## Completion Check\n\n- Applied Stages: 자체 Validation Map 확인\n' + first + '\n' + other, 1, ['missing-result', 'missing-result']);
  check(table, '## Completion Check\n\n- Validation Map: 아직 대조하지 않음', 1, ['missing-result', 'missing-result']);
  // 콜론 없는 설명 항목과 하위 항목, 이름이 단어로 들어가지 않은 라벨은 라벨 변형으로 보지 않는다.
  check(table, '## Completion Check\n\n- Validation Map 대조는 보고를 따른다\n' + first + '\n' + other, 1, ['missing-result', 'missing-result']);
  check(table, '## Completion Check\n\n- Remaining Risks:\n  - Validation Map 일부 대체\n' + first + '\n' + other, 1, ['missing-result', 'missing-result']);
  check(table, '## Completion Check\n\n- Revalidation Mapping:\n' + first + '\n' + other, 1, ['missing-result', 'missing-result']);
  check(table, '## Completion Check\n\n- **Validation Map**\n' + first + '\n' + other, 1, ['invalid-map-label']);
  // 공백이 다르거나 붙여 쓴 라벨 이름과 밑줄 강조도 같은 이름의 변형이다.
  for (const label of ['- ValidationMap:', '- Validation  Map:', '- _Validation Map_:', '### ValidationMap']) {
    const relabeled = check(table, '## Completion Check\n\n' + label + '\n' + first + '\n' + other, 1, ['invalid-map-label']);
    assert.deepEqual([relabeled.issues[0].criteria, relabeled.issues[0].line], [null, 10]);
  }
  const variant = (validation, completion, pattern) => {
    const { message } = check(validation, completion, 2);
    assert.match(message, pattern);
    assert.doesNotMatch(message, /Acceptance|Progress|기준|selected task/);
  };
  variant(table.replace('## Validation', '## Acceptance Criteria / Validation'), map + first + '\n' + other, /Validation 섹션 제목.*\(줄 1\)/);
  variant(table, map.replace('## Completion Check', '## Completion Check / Progress') + first + '\n' + other, /Completion Check 섹션 제목.*\(줄 8\)/);
  variant(table.replace('| Criteria |', '| 기준 |'), map + first + '\n' + other, /Criteria 열.*\(줄 3\)/);
  variant(table.replace('## Validation', '## Cache invalidation'), map + first + '\n' + other, /^Validation에 Criteria 헤더가 있는 단일 표가 필요합니다.$/);
  variant(table, map.replace('## Completion Check', '## Completion Checklist') + first + '\n' + other, /^Completion Check 섹션이 필요합니다.$/);
  // 긴 한 줄도 5초 제한 안에 기존과 같은 판정을 낸다.
  const long = 200000;
  check('#' + ' '.repeat(long) + '\rx\n' + table, map + first + '\n' + other, 0);
  check('\x60'.repeat(long) + '\rx\n' + table, map + first + '\n' + other, 0);
  check('## a' + ' '.repeat(long) + 'x\n' + table, map + first + '\n' + other, 0);
  check(table, '## Completion Check\n\n### Validation Map' + ' '.repeat(long) + 'x\n' + first + '\n' + other, 1, ['invalid-map-label']);
  check(table, map + first.replace('pass', '미실행').replace('예외: 없음', '예외: 대체(x' + '; AC 영향: x'.repeat(72000)) + '\n' + other,
    1, ['invalid-exception']);
  check(table.replace('## Validation', '## Validation ##'), map + first + '\n' + other, 0);
  check(table, '## Completion Check\n\n### Validation Map ###\n\n' + first + '\n' + other, 0);
  check(table, map + first + '\n' + first + '\n' + other, 1, ['duplicate-result']);
  check(table + '\n| AC1 | again |', map + first + '\n' + other, 1, ['duplicate-criteria']);
  check(table, map + first + '\n' + other + '\n' + other.replace('AC2', 'AC3'), 1, ['extra-result']);
  check(table, map + first + '\n' + other.replace('근거:', '설명:'), 1, ['invalid-result']);
  check(table, map + first + '\n' + other + '\n' + other.replace('검증: AC2', '검증 AC3'), 1, ['invalid-result', 'extra-result']);
  const failed = check(table, map + first.replace('pass', 'fail') + '\n' + other +
    '\n\n- 승인: 오너가 로컬 반영만 승인\n- 남은 검증: 전체 테스트', 1, ['failed-validation']);
  assert.equal(failed.issues[0].criteria, 'AC1');
  check(table, map + first.replace('pass', '미실행') + '\n' + other, 1, ['unexecuted-without-exception']);
  check(table, map + first.replace('pass', '미실행').replace('예외: 없음', '예외: 대체(읽기 확인; AC 영향: 없음)') + '\n' + other, 0);
  check(table, map + first.replace('pass', '미실행').replace('예외: 없음', '예외: 승인(오너, 보고의 승인 위치)') + '\n' + other, 0);
  check(table, map + first.replace('예외: 없음', '예외: 승인(오너, 보고의 승인 위치)') + '\n' + other, 1, ['invalid-exception']);
  check(table, map + first + '\n~~~text\n' + other + '\n~~~', 1, ['missing-result']);
  check(table, map + first + '\n<!--\n' + other + '\n-->', 1, ['missing-result']);
  // 더 들여쓴 결과 줄은 건너뛰지 않고 형식 오류로 알린다. 다른 들여쓴 줄은 건너뛴다.
  check(table, map + first + '\n\n    ' + other, 1, ['invalid-result']);
  const nested = check(table, map + '  ' + first + '\n    ' + first.replace('pass', 'fail') + '\n  ' + other, 1, ['invalid-result', 'duplicate-result']);
  assert.deepEqual([nested.issues[0].criteria, nested.issues[0].line], ['AC1', 12]);
  check(table, '## Completion Check\n\n### Validation Map\n\n' + first + '\n\t' + first.replace('pass', 'fail') + '\n' + other, 1, ['invalid-result', 'duplicate-result']);
  // 글머리·번호·인용·체크 상자·강조·코드 표기가 겹치거나 유니코드 공백·폭 없는 문자·제어 문자·호환 문자가 섞여도 결과 줄 모양이다.
  // `검`과 `증` 사이에 공백류(탭·줄 구분 문자 포함)나 빈칸으로 그려지는 기호(U+2800·U+1D159)가 들어가도 같다.
  const char = code => String.fromCharCode(code);
  const failedBody = first.slice(2).replace('pass', 'fail');
  const wrapped = mark => mark + '검증' + mark + failedBody.slice(2);
  const hiddenLines = [
    '    1. ' + failedBody, '    > ' + first.replace('pass', 'fail'), '    ' + failedBody,
    '    - - ' + failedBody, '    - > ' + failedBody, '    1. - ' + failedBody, '    > 1. ' + failedBody,
    '    - [ ] ' + failedBody, '    - [x] ' + failedBody,
    '    - ' + wrapped('*'), '    - ' + wrapped('__'), '    - ' + wrapped('***'), '    - ' + wrapped('\x60'),
    '    -' + char(0xa0) + failedBody, '    -' + char(0x3000) + failedBody, '    - 검' + char(0x200b) + failedBody.slice(1),
    '    - ' + failedBody.replace(':', char(0xfe55)), '    ' + char(0x30fb) + ' ' + failedBody, '    ' + char(0xff11) + '. ' + failedBody,
    '    ' + char(0x85) + '- ' + failedBody, '    - ' + char(0x1) + failedBody, '    - 검' + char(0x7f) + failedBody.slice(1),
    '    - 검' + char(0xb) + failedBody.slice(1), '    - 검' + char(0x2028) + failedBody.slice(1), '    - 검 ' + failedBody.slice(1),
    '    - 검' + char(0x2800) + failedBody.slice(1), '    - 검' + String.fromCodePoint(0x1d159) + failedBody.slice(1),
  ];
  for (const hidden of hiddenLines) {
    const reported = check(table, map + first + '\n' + hidden + '\n' + other, 1, ['invalid-result', 'duplicate-result']);
    assert.deepEqual([reported.issues[0].criteria, reported.issues[0].line], ['AC1', 12]);
  }
  const unlabeled = check(table, map + first + '\n    - 검증(AC1) · 결과: fail · 근거: [검증](test.md) · 예외: 없음\n' + other, 1, ['invalid-result', 'extra-result']);
  assert.deepEqual([unlabeled.issues[0].criteria, unlabeled.issues[0].line], ['(AC1)', 12]);
  check(table, map + first + '\n    근거 보충 설명\n' + other, 0);
  check(table, map + first + '\n    - 검증하지 않은 보충 설명\n' + other, 0);
  check(table, map + first + '\n    - 검증은 근거 보고에 남겼다\n' + other, 0);
  check(table, map + first + '\n    - 검 증하지 않은 보충 설명\n' + other, 0);
  // `검증` 뒤의 줄 구분 문자는 단어 안이 아니므로 공백으로 두어, 떨어져 보이는 결과 줄 모양을 그대로 알린다.
  check(table, map + first + '\n    - 검증' + char(0x2028) + '결과는 아래\n' + other, 1, ['invalid-result', 'extra-result']);
  check(table, map + first + '\n\t' + ' '.repeat(long) + 'x\n' + other, 0);
  // 결합 부호가 긴 결과 줄도 정규화 전에 부호를 지워 5초 제한 안에 판정한다.
  check(table, map + first + '\n    - ' + (char(0x301) + char(0x316)).repeat(long) + '검증\n' + other, 1, ['invalid-result']);
  // 목록형 map에서 형식이 다른 결과 줄 모양은 map을 끝내지 않고 형식 오류로 알린다. 다른 글머리에서는 전처럼 map이 끝난다.
  for (const shaped of ['- ' + wrapped('*'), '- ' + char(0x85) + failedBody, '- 검' + char(0xc) + failedBody.slice(1), '- 검' + char(0x2800) + failedBody.slice(1)]) {
    const continued = check(table, map + first + '\n' + shaped + '\n' + other, 1, ['invalid-result', 'duplicate-result']);
    assert.deepEqual([continued.issues[0].criteria, continued.issues[0].line], ['AC1', 12]);
  }
  for (const box of ['- [ ] ', '- [x] ']) {
    const trailing = check(table, map + first + '\n' + other + '\n' + box + failedBody, 1, ['invalid-result', 'duplicate-result']);
    assert.deepEqual([trailing.issues[0].criteria, trailing.issues[0].line], ['AC1', 13]);
  }
  // 안내의 예: 설명처럼 보여도 앞쪽을 벗기면 `검증`으로 시작하는 줄은 결과 줄 모양이다. 1~3칸 들여 이어 쓴 설명은 해석할 수 없는 기록(exit 2)이다.
  for (const shaped of ['    (검증 결과는 아래)', '    → 검증 메모', '    2026-12-08 검증 메모', '- 검증/승인: 오너 확인']) {
    check(table, map + first + '\n' + shaped + '\n' + other, 1, ['invalid-result', 'extra-result']);
  }
  check(table, map + first + '\n  이어지는 설명\n' + other, 2);
  check(table, map + first + '\n' + other + '\n- 검증하지 않은 항목: 없음', 0);
  check(table, '## Completion Check\n\n### Validation Map\n\n' + first + '\n' + other + '\n- ' + wrapped('*'), 2);
  check(table, map + first + '\n\n설명 <!--\n' + other + '\n-->', 2);
  check(table, map + first + '\n\n<div>\n' + other + '\n</div>', 2);
  check('## Validation\n\n- AC1 기존 목록', map + first, 2);
  check(table, map + first.replace('[검증](test.md)', '조사 보고의 Objective Assessment') + '\n' + other +
    '\n\n- 관측 결과: 조사 대상 실행이 실패했고 원인을 기록함', 0);
  assert.match(read(guide), /실패한 Criteria와 결과 근거, 승인 권한자·출처·허용 범위, 남은 검증 조건/);
  const linkedTaskFolder = path.join(root, 'linked task');
  fs.symlinkSync(path.dirname(task), linkedTaskFolder, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedRun = spawnSync(process.execPath, [checker, path.join(linkedTaskFolder, 'task.md')], { encoding: 'utf8', timeout: 5000 });
  assert.equal(linkedRun.status, 2, linkedRun.stdout);
  assert.match(JSON.parse(linkedRun.stdout).message, /junction/);
  fs.unlinkSync(linkedTaskFolder);
});

test('public skills resolve independently and preserve canonical inputs, descriptions and provenance', t => {
  const root = fixture(t), before = sourceSnapshot(root);
  const built = buildSkills({ repoRoot: root });
  assert.deepEqual(sourceSnapshot(root), before);
  assert.deepEqual(fs.readdirSync(built.outputRoot).filter(file => fs.statSync(path.join(built.outputRoot, file)).isDirectory()).sort(), names.map(name => 'prj-' + name).sort());
  assert.equal(built.files.filter(file => file.endsWith('/SKILL.md')).length, names.length);
  assert(!built.files.some(file => /codeburn|runtime|scripts\/|tests\/|\.memory|plugin\.json/i.test(file)));
  for (const name of names) {
    const isolated = path.join(root, 'isolated', 'prj-' + name);
    fs.mkdirSync(path.dirname(isolated), { recursive: true });
    fs.cpSync(path.join(built.outputRoot, 'prj-' + name), isolated, { recursive: true });
    const files = documents(isolated);
    const frontmatter = checkSkillFrontmatter(isolated, files, { skillRoot: '.' });
    assert.equal(frontmatter.checked, 1);
    assert.deepEqual(frontmatter.diagnostics, []);
    const checked = checkLinks(isolated, files);
    assert(!checked.diagnostics.some(d => d.severity === 'error' || /저장소 밖|fragment 판단 제외/.test(d.message)));
    const source = read(sourceAt(root, name + '/SKILL.md'));
    const installed = read(path.join(isolated, 'SKILL.md'));
    const description = source.match(/\ndescription:([\s\S]*?)(?=\n[a-z][\w-]*:|\n---)/)[1];
    assert(installed.includes('\ndescription:' + description));
    assert(installed.includes('자동 설치하지 않는다'));
  }
  assert(read(path.join(built.outputRoot, 'prj-memory-execute/SKILL.md')).includes('/prj-memory-execute --stage review'));
  const isolatedExecute = path.join(root, 'isolated', 'prj-memory-execute');
  const references = path.join(isolatedExecute, 'references');
  const review = read(path.join(references, 'review.md'));
  const firstRequest = review.indexOf('1단계 요청: <ISO 8601');
  const roundHistory = review.indexOf('### Review Round History');
  assert(firstRequest >= 0 && firstRequest < roundHistory);
  assert.match(review.slice(roundHistory), /최초 대상: Revision .+ · snapshot:/);
  assert.match(review.slice(roundHistory), /### Review Round N.+요청 시각:.+보류:/);
  assert.match(review.slice(roundHistory), /일반·보안 병렬 요청은 한 차수/);
  assert.match(review.slice(roundHistory), /가장 이른 실제 전송 시각.+최초 실제 요청:.+보류:.+근거:/);
  assert.match(review, /확인된 요청 중 하나라도 판정과 같거나 앞서면 늦음이 확정/);
  for (const file of ['commit-check.md', 'resume.md', 'templates.md']) {
    assert.match(read(path.join(references, file)), /review\.md#review-round-history/);
  }
  assert.match(read(path.join(references, 'templates.md')), /최초 요청·최초 대상은 Task당 한 번.+차수당 하나/);
  const scenarios = read(sourceAt(root, 'memory-execute/references/scenarios.md'));
  const precisionCase = scenarios.split('\n').find(line => line.startsWith('| R27 |'));
  const timestamps = precisionCase.match(/20\d{2}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+[+-]\d\d:\d\d/g);
  assert.equal(timestamps.length, 3);
  const asNanoseconds = value => {
    const [, whole, fraction, offset] = value.match(/^(.*)\.(\d+)([+-]\d\d:\d\d)$/);
    return BigInt(Date.parse(whole + offset)) * 1_000_000n + BigInt(fraction.padEnd(9, '0'));
  };
  const [decision, request, equalRequest] = timestamps.map(asNanoseconds);
  assert(decision < request);
  assert.equal(decision, equalRequest);
  for (const id of ['R25', 'R26', 'R28', 'R29', 'R30', 'R31', 'C66']) {
    assert(scenarios.includes('| ' + id + ' |'));
  }
  const testingGuide = path.join(isolatedExecute, 'references/testing.md');
  const bundledTester = path.join(isolatedExecute, 'references/bundled/tester/guide.md');
  const publicTester = read(path.join(built.outputRoot, 'prj-tester/SKILL.md'));
  assert(publicTester.startsWith(read(bundledTester)));
  assert.deepEqual(checkLinks(isolatedExecute, [testingGuide]).diagnostics.filter(d => d.severity === 'error'), []);
  fs.renameSync(bundledTester, bundledTester + '.missing');
  assert(checkLinks(isolatedExecute, [testingGuide]).diagnostics.some(d => d.severity === 'error' && d.message.includes('bundled/tester/guide.md')));
  const visualize = read(path.join(built.outputRoot, 'prj-visualize/SKILL.md'));
  assert(visualize.includes('license: MIT'));
  assert(visualize.includes('author: careerhackeralex'));
  assert.equal(read(path.join(built.outputRoot, 'prj-visualize/references/provenance.md')), read(sourceAt(root, 'visualize/references/provenance.md')));
  const html = file => readFences(read(file)).fences.filter(f => f.language === 'html').map(f => f.content);
  assert.deepEqual(html(path.join(built.outputRoot, 'prj-visualize/references/recipes.md')), html(sourceAt(root, 'visualize/references/recipes.md')));
});

test('generation is deterministic, fixture publish matches local output and freshness is read-only', t => {
  const root = fixture(t), first = buildSkills({ repoRoot: root });
  const initial = snapshot(first.outputRoot);
  buildSkills({ repoRoot: root });
  assert.deepEqual(snapshot(first.outputRoot), initial);
  const published = path.join(root, 'skills');
  buildSkills({ repoRoot: root, outDir: published });
  assert.deepEqual(snapshot(published), initial);
  const all = snapshot(root);
  assert.equal(checkPublishedSkills({ repoRoot: root }).outputRoot, published);
  assert.deepEqual(snapshot(root), all);
  fs.appendFileSync(sourceAt(root, 'grill-me/SKILL.md'), '\nSource changed.\n');
  const stale = snapshot(root);
  assert.throws(() => checkPublishedSkills({ repoRoot: root }), /stale/);
  assert.deepEqual(snapshot(root), stale);
});

test('current calls change without changing source paths, external URLs, dated prose or HTML examples', t => {
  const root = fixture(t), file = sourceAt(root, 'grill-me/SKILL.md');
  fs.appendFileSync(file, '\n## Calls\n\n$grill-us:memory-explain /memory-plan `memory-execute --stage review`\n\n2026-10-13 memory-plan, Plan: 2026-08-22-product-api, P01-T01.\n\n[Remote](https://example.invalid/memory-plan) https://example.invalid/grill-me\n\n`skills/memory-plan/SKILL.md`\n\n```html\n<a href="/memory-plan">$visualize</a>\n```\n');
  const output = buildSkills({ repoRoot: root }).outputRoot;
  const text = read(path.join(output, 'prj-grill-me/SKILL.md'));
  assert(text.includes('$prj-memory-explain /prj-memory-plan `prj-memory-execute --stage review`'));
  assert(text.includes('2026-10-13 memory-plan, Plan: 2026-08-22-product-api, P01-T01.'));
  assert(text.includes('[Remote](https://example.invalid/memory-plan) https://example.invalid/grill-me'));
  assert(text.includes('`skills/memory-plan/SKILL.md`'));
  assert(text.includes('<a href="/memory-plan">$visualize</a>'));
  for (const name of ['memory-review', 'memory-wiki', 'memory-explain']) {
    const installed = read(path.join(output, 'prj-' + name + '/SKILL.md'));
    const examples = readFences(installed).fences.filter(fence => fence.language === 'text').map(fence => fence.content).join('\n');
    assert(examples.includes('prj-' + name + ' '));
    assert(!new RegExp('^' + name + '\\s', 'm').test(examples));
  }
  assert(read(path.join(output, 'prj-memory-explain/SKILL.md')).includes('의존 관계를 prj-visualize로 HTML'));
});

test('internal discovery marker is removed while author and other nested metadata survive', t => {
  const root = fixture(t), file = sourceAt(root, 'grill-me/SKILL.md');
  write(file, read(file).replace('\nmetadata:\n  internal: true', '').replace('\n---\n', '\nmetadata:\n    "internal": true\n    author: preserved\n    extra:\n      internal: nested-value\n---\n'));
  const output = buildSkills({ repoRoot: root }).outputRoot;
  const text = read(path.join(output, 'prj-grill-me/SKILL.md'));
  assert(!text.includes('"internal": true'));
  assert(text.includes('author: preserved'));
  assert(text.includes('internal: nested-value'));
});

test('frontmatter validation explicitly accepts generated roots and detects invalid identities', t => {
  const root = fixture(t), skill = path.join(root, 'installed/prj-example/SKILL.md');
  write(skill, '---\nname: prj-example\ndescription: valid\n---\n');
  assert.equal(checkSkillFrontmatter(root, [skill]).checked, 0);
  assert.equal(checkSkillFrontmatter(root, [skill], { skillRoot: 'installed' }).checked, 1);
  write(skill, '---\nname: wrong\ndescription: valid\n---\n');
  assert(checkSkillFrontmatter(root, [skill], { skillRoot: 'installed' }).diagnostics.some(d => /디렉터리명 불일치/.test(d.message)));
  assert.throws(() => checkSkillFrontmatter(root, [skill], { skillRoot: '..' }), /내부/);
});

test('link rewriting supports references, angles and parentheses without touching prose, code or comments', () => {
  const source = '[One](<old file.md#part> "title")\n[Two](old(a).md)\n[Ref][key]\n[key]: <old%23.md#part> "title"\n`[Code](old.md)`\n<!-- [Comment](old.md) -->\n```md\n[Example](old.md)\n```\nhttps://example.invalid/old.md\n';
  const actual = rewriteMarkdownLinks(source, target => target.startsWith('old') ? 'new/' + target : target);
  assert(actual.includes('[One](<new/old file.md#part> "title")'));
  assert(actual.includes('[Two](new/old(a).md)'));
  assert(actual.includes('[key]: <new/old%23.md#part> "title"'));
  assert(actual.includes('`[Code](old.md)`'));
  assert(actual.includes('<!-- [Comment](old.md) -->'));
  assert(actual.includes('[Example](old.md)'));
  assert(actual.includes('https://example.invalid/old.md'));
});

test('missing or non-allowlisted inputs and malformed frontmatter fail before replacing a valid output', t => {
  const root = fixture(t), output = buildSkills({ repoRoot: root }).outputRoot;
  const stable = snapshot(output), file = sourceAt(root, 'grill-me/SKILL.md'), source = read(file);
  write(file, source.replace('name: grill-me', 'name: incorrect'));
  assert.throws(() => buildSkills({ repoRoot: root }), /frontmatter/);
  assert.deepEqual(snapshot(output), stable);
  write(file, source);
  changeMetadata(root, value => value.sourceFiles.push('codeburn/SKILL.md'));
  assert.throws(() => buildSkills({ repoRoot: root }), /비허용/);
  assert.deepEqual(snapshot(output), stable);
  changeMetadata(root, value => value.sourceFiles.pop());
  fs.unlinkSync(file);
  assert.throws(() => buildSkills({ repoRoot: root }));
  assert.deepEqual(snapshot(output), stable);
});

test('escaping references and missing anchors fail without damaging the previous output', t => {
  const root = fixture(t), output = buildSkills({ repoRoot: root }).outputRoot;
  const stable = snapshot(output), file = sourceAt(root, 'grill-me/SKILL.md'), source = read(file);
  for (const link of ['../../../../.memory/private.md', 'file:///private.md', '../memory-execute/SKILL.md#does-not-exist', '../memory-execute/SKILL.md%ZZ']) {
    write(file, source + '\n[Invalid](' + link + ')\n');
    assert.throws(() => buildSkills({ repoRoot: root }));
    assert.deepEqual(snapshot(output), stable);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(output)).sort(), ['grill-us-skills']);
});

test('two source documents cannot silently collide at one generated reference path', t => {
  const root = fixture(t), entry = 'grill-me/references/bundled/memory-execute/guide.md';
  write(sourceAt(root, entry), '# User reference\n');
  changeMetadata(root, value => value.sourceFiles.push(entry));
  fs.appendFileSync(sourceAt(root, 'grill-me/SKILL.md'), '\n[Own](references/bundled/memory-execute/guide.md)\n[Sibling](../memory-execute/SKILL.md)\n');
  assert.throws(() => buildSkills({ repoRoot: root }), /경로 충돌/);
});

test('unknown files, empty directories, manual edits and missing files are preserved and rejected', t => {
  const root = fixture(t), output = buildSkills({ repoRoot: root, outDir: path.join(root, 'skills') }).outputRoot;
  const file = path.join(output, 'prj-grill-me/SKILL.md'), original = read(file);
  const extra = path.join(output, 'user.txt');
  write(extra, 'keep me');
  assert.throws(() => checkPublishedSkills({ repoRoot: root }), /보호/);
  assert.throws(() => buildSkills({ repoRoot: root, outDir: output }), /보호/);
  assert.equal(read(extra), 'keep me');
  fs.unlinkSync(extra);
  fs.mkdirSync(path.join(output, 'empty-user-directory'));
  assert.throws(() => buildSkills({ repoRoot: root, outDir: output }), /디렉터리 보호/);
  fs.rmdirSync(path.join(output, 'empty-user-directory'));
  fs.appendFileSync(file, '\nmanual edit\n');
  const edited = read(file);
  assert.throws(() => checkPublishedSkills({ repoRoot: root }), /수동 변경 보호/);
  assert.throws(() => buildSkills({ repoRoot: root, outDir: output }), /수동 변경 보호/);
  assert.equal(read(file), edited);
  write(file, original);
  fs.unlinkSync(file);
  assert.throws(() => buildSkills({ repoRoot: root, outDir: output }), /누락/);
  assert(!fs.existsSync(file));
});

test('unowned output and unsafe repository/output overrides are rejected', t => {
  const root = fixture(t), output = outputAt(root);
  write(path.join(output, 'keep.txt'), 'user');
  assert.throws(() => buildSkills({ repoRoot: root }));
  assert.equal(read(path.join(output, 'keep.txt')), 'user');
  for (const outDir of [root, path.dirname(root), sourceAt(root, 'grill-me'), path.join(root, '.memory'), path.join(root, 'other')]) {
    assert.throws(() => buildSkills({ repoRoot: root, outDir }), /출력/);
  }
  assert.throws(() => buildSkills({ repoRoot: path.dirname(root) }), /repoRoot/);
});

test('source and output junctions are not followed and linked data stays intact', t => {
  const root = fixture(t), external = fixture(t), source = sourceAt(root, 'grill-me');
  const moved = path.join(root, 'source-backup');
  assert.equal(path.dirname(sourceAt(root, 'grill-me')), path.join(root, '.agents/skills'));
  assert.equal(path.dirname(moved), root);
  fs.renameSync(source, moved);
  fs.symlinkSync(moved, source, 'junction');
  assert.throws(() => buildSkills({ repoRoot: root }), /심볼릭 링크/);
  fs.unlinkSync(source);
  fs.renameSync(moved, source);
  const before = sourceSnapshot(external);
  const output = outputAt(root);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.symlinkSync(external, output, 'junction');
  assert.throws(() => buildSkills({ repoRoot: root }), /심볼릭 링크/);
  assert.deepEqual(sourceSnapshot(external), before);
});

test('failed final rename rolls back the prior owned output and removes only its own staging', t => {
  const root = fixture(t), output = buildSkills({ repoRoot: root }).outputRoot;
  const stable = snapshot(output), rename = fs.renameSync;
  fs.appendFileSync(sourceAt(root, 'grill-me/SKILL.md'), '\nUpdate\n');
  fs.renameSync = (from, to) => {
    if (to === output && path.basename(from).startsWith('.grill-us-skills-') && !path.basename(from).startsWith('.grill-us-skills-backup-')) throw new Error('simulated final rename failure');
    return rename(from, to);
  };
  try { assert.throws(() => buildSkills({ repoRoot: root }), /simulated/); }
  finally { fs.renameSync = rename; }
  assert.deepEqual(snapshot(output), stable);
  assert.deepEqual(fs.readdirSync(path.dirname(output)), ['grill-us-skills']);
});

test('import is quiet and invalid CLI options exit before touching actual outputs', () => {
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(' + JSON.stringify(new URL('../scripts/build-skills.mjs', import.meta.url).href) + ')'], { encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
  for (const args of [['--unknown'], ['--publish', '--check-published'], ['--repoRoot', 'other']]) {
    const result = spawnSync(process.execPath, [moduleFile, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /사용법/);
  }
});
