import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSkills, checkPublishedSkills, SkillPublishError } from '../scripts/build-skills.mjs';
import { checkSkillFrontmatter, checkLinks, readFences, rewriteMarkdownLinks } from '../scripts/validate-skills.mjs';
import { collectLocal } from '../.agents/skills/skill-audit/references/audit-core.mjs';
import { RULESET } from '../.agents/skills/skill-audit/references/audit-rules.mjs';
import { ownedTemp } from './helpers/owned-temp.mjs';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const moduleFile = path.join(repository, 'scripts/build-skills.mjs');
const names = ['grill-me', 'memory-intake', 'memory-plan', 'memory-execute', 'memory-review', 'memory-explain', 'memory-tidy', 'memory-wiki', 'page-capture', 'visualize', 'frontend-implementation', 'backend-implementation', 'tester', 'release-tester', 'skill-audit'];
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
  const root = ownedTemp(path.join(parent, 'grill-skills-test-'));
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

const pendingEvidence = [
  'TODO', 'TBD', '\x60{근거}\x60', '_TODO_', '__TBD__', '**TODO**', 'TODO: 결과 입력',
  '\x60TODO: 결과 입력\x60', '_TODO_: 결과 입력', '__tbd__: 확인 예정',
];

test('installed completion checker compares task rows and reports gate failures', async t => {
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
  // 자유 형식 키는 내부에서 구별하되 진단에 그대로 내보내지 않는다.
  const marker = 'PRIVATE-CRITERIA-NEVER-PRINT';
  for (const value of pendingEvidence) {
    const report = check(table.replace('AC1', marker), map + first.replace('AC1', marker)
      .replace('[검증](test.md)', value) + '\n' + other, 1, ['missing-evidence']);
    assert.equal(report.issues[0].criteria, null);
    assert(!JSON.stringify(report).includes(marker));
  }
  check(table + '\n\n표의 파이프 ' + '|는 설명에도 쓸 수 있다.', map + first + '\n' + other, 0);
  check(table + '\nAC3 | trailing |', map + first + '\n' + other, 2);
  check(table + '\n\nAC3 | detached |', map + first + '\n' + other, 2);
  check(table, map + '  ' + first + '\n  ' + other, 0);
  check(table, '## Completion Check\n\n### Validation Map\n\n' + first + '\n' + other, 0);
  check(table, '## Completion Check\n\n### Validation Map\n\n' + first + '\n' + other +
    '\n\n설명\n\n' + first.replace('pass', 'fail'), 2);
  check(table, map + first, 1, ['missing-result']);
  check(table, map + first.replace('[검증](test.md)', '{근거}') + '\n' + other, 1, ['missing-evidence']);
  check(table, map + first + '\n\n- 비교 기록:\n  ' + other, 1, ['result-outside-map', 'missing-result']);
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
  check(table, map + first + '\n~~~text\n' + other + '\n~~~', 1, ['fence-in-map', 'missing-result']);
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
  // map 앞이나 map이 끝난 뒤의 결과 줄은 펜스 속이어도 결과로 대조하지 않고 줄 번호로 알린다.
  const failedFirst = first.replace('pass', 'fail');
  const outside = (completion, line) => {
    const reported = check(table, completion, 1, ['result-outside-map']);
    assert.deepEqual([reported.issues[0].criteria, reported.issues[0].line], [null, line]);
  };
  outside(map + first + '\n' + other + '\n- 비교 기록: 없음\n' + failedFirst, 14);
  outside(map + first + '\n' + other + '\n- 비교 기록: 없음\n~~~\n' + failedFirst + '\n~~~', 15);
  outside('## Completion Check\n\n' + failedFirst + '\n- Validation Map:\n' + first + '\n' + other, 10);
  outside('## Completion Check\n\n~~~\n' + failedFirst + '\n~~~\n- Validation Map:\n' + first + '\n' + other, 11);
  outside('## Completion Check\n\n### Validation Map\n\n' + first + '\n' + other + '\n\n### 비교 기록\n\n' + failedFirst, 17);
  // 결과 키의 ·에는 공백류가 먼저 필요하다. 그 사이의 강조·코드 표기와 결과 키 내부의 공백·표기는 허용한다.
  for (const keyed of ['- 검증: AC1 ·결과:fail', '- 검증: AC1 · **결과**: fail', '    - 검증: AC1 · 결 과 : fail',
    '- 검증: AC1 · 결과' + char(0xff1a) + ' fail', '- 검증: AC1' + char(0xa0) + '·' + char(0xa0) + '결과: fail',
    '- 검증: AC1 · 결' + char(0x2800) + '과: fail', '- 검증: AC1' + char(0x2800) + '· 결과: fail']) {
    outside(map + first + '\n' + other + '\n- 비교 기록: 없음\n' + keyed, 14);
  }
  // 결과 키가 없는 map 밖 설명(결과 줄 모양 포함)은 지금 판정 그대로다. `·` 앞에 공백이 없는 이음 표기 라벨도 결과 키가 아니다.
  for (const described of ['- 검증 환경: Node v26 · Windows 11', '- 검증·결과: test.md 참조', '- 검증 명령·결과: 아래']) {
    check(table, map + first + '\n' + other + '\n- 비교 기록: 없음\n' + described, 0);
    check(table, '## Completion Check\n\n' + described + '\n- Validation Map:\n' + first + '\n' + other, 0);
  }
  check(table, map + first + '\n' + other + '\n- 비교 기록: 없음\n~~~\n- 검증 환경: Node v26 · Windows 11\n~~~', 0);
  // map 안 0~3칸 들여 연 코드 펜스는 여는 줄로 알리고 펜스 속 줄은 결과로 대조하지 않는다. 펜스를 빼면 기존 판정이다.
  for (const [open, close] of [['~~~', '~~~'], ['\x60\x60\x60', '\x60\x60\x60'], ['   ~~~text', '   ~~~']]) {
    const fenced = check(table, map + first + '\n' + open + '\n' + failedFirst + '\n' + close + '\n' + other, 1, ['fence-in-map']);
    assert.deepEqual([fenced.issues[0].criteria, fenced.issues[0].line], [null, 12]);
  }
  check(table, map + first + '\n' + failedFirst + '\n' + other, 1, ['failed-validation', 'duplicate-result']);
  check(table, map + first + '\n    ~~~\n    근거 보충 설명\n    ~~~\n' + other, 0);
  // map 밖 긴 줄도 5초 제한 안에 판정한다.
  check(table, map + first + '\n' + other + '\n- 비교 기록: 없음\n- 검증' + ' ·'.repeat(long) + ' 결과: fail', 1, ['result-outside-map']);
  check(table, map + first + '\n' + other + '\n- 비교 기록: 없음\n~~~\n- 검증 ' + '·'.repeat(long) + '\n~~~', 0);
  assert.match(read(guide), /실패한 Criteria와 결과 근거, 승인 권한자·출처·허용 범위, 남은 검증 조건/);
  const linkedTaskFolder = path.join(root, 'linked task');
  fs.symlinkSync(path.dirname(task), linkedTaskFolder, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedRun = spawnSync(process.execPath, [checker, path.join(linkedTaskFolder, 'task.md')], { encoding: 'utf8', timeout: 5000 });
  assert.equal(linkedRun.status, 2, linkedRun.stdout);
  assert.match(JSON.parse(linkedRun.stdout).message, /junction/);
  fs.unlinkSync(linkedTaskFolder);

  const complete = map + first + '\n' + other;
  const afterMap = complete + '\n- 비교 기록: 없음';
  await t.test('finds result keys after formatting or Hangul fillers', () => {
    const fancyKeys = ['- 검증: AC1 **· 결과: fail**', '- 검증: AC1 \x60· 결과\x60: fail', '- 검증: AC1 _·_ 결과: fail',
      '- 검증: AC1 · \x60결과\x60: fail', '- 검증: AC1' + String.fromCodePoint(0x1d159) + '· 결과: fail'];
    for (const fill of [0x115f, 0x1160, 0x3164, 0xffa0]) fancyKeys.push('- 검증: AC1' + char(fill) + '· 결과: fail');
    for (const keyed of fancyKeys) outside(afterMap + '\n' + keyed, 14);
    for (const label of ['- 검증·결과: test.md 참조', '- **검증**·결과: test.md 참조',
      '- 검증 명령·결과: 아래', '- 검증: AC1· 결과: fail']) {
      check(table, afterMap + '\n' + label, 0);
    }
    outside(afterMap + '\n- 검증: AC1 ' + '*_\x60'.repeat(25000) + '· 결과: fail', 14);
    outside(afterMap + '\n- 검증: AC1' + char(0x3164).repeat(50000) + '· 결과: fail', 14);
    check(table, afterMap + '\n- 검증: AC1' + ' '.repeat(long) + '_'.repeat(long) + ' 설명', 0);
  });
  await t.test('reports separator fragments on the original physical line', () => {
    for (const separator of ['\r', '\u2028', '\u2029']) {
      outside(afterMap + separator + failedFirst + separator + failedFirst, 13);
      outside(afterMap + '\n~~~\n설명' + separator + failedFirst + '\n~~~', 15);
      const found = check(table, map + first + '\n    설명' + separator + failedFirst + separator + failedFirst + '\n' + other,
        1, ['invalid-result', 'duplicate-result']);
      assert.deepEqual(found.issues.map(issue => [issue.criteria, issue.line]), [['AC1', 12], ['AC1', 12]]);
    }
    check(table, afterMap + ' ' + failedFirst, 0);
    check(table, map + first + '\n    설명 ' + failedFirst + '\n' + other, 0);
    outside(afterMap + '\n설명' + ('\u2028 ').repeat(30000) + failedFirst, 14);
  });
  await t.test('rejects comments opened with one to three spaces', () => {
    for (const indent of [' ', '  ', '   ']) {
      const comment = indent + '<!--\n' + failedFirst + '\n' + indent + '-->';
      variant(table, afterMap + '\n' + comment, /HTML 블록 또는 인라인 주석/);
      variant(table, map + first + '\n' + comment + '\n' + other, /HTML 블록 또는 인라인 주석/);
    }
    check(table, afterMap + '\n<!--\n' + failedFirst + '\n-->', 0);
  });
});

const emptyReviewLinks = ['[승인]()', '[TBD]()', '[확인](#)', '[검사](   )', '[참조](없음)'];

test('installed review snapshot checker compares staged content with the last reviewed snapshot', t => {
  const root = fixture(t);
  const { outputRoot } = buildSkills({ repoRoot: root });
  const skill = path.join(root, 'installed skill');
  fs.cpSync(path.join(outputRoot, 'prj-memory-execute'), skill, { recursive: true });
  const guide = path.join(skill, 'references/commit-check.md');
  const checkerLink = read(guide).match(/\[대조 검사기\]\(([^)]+)\)/)?.[1];
  assert.equal(checkerLink, 'check-review-snapshot.mjs');
  const checker = path.join(path.dirname(guide), checkerLink);
  assert.deepEqual(fs.readFileSync(checker), fs.readFileSync(sourceAt(root, 'memory-execute/references/check-review-snapshot.mjs')));
  assert.match(read(guide), /`- Review Snapshot Match: 대조 <N>개 · 불일치 <[^`]+> · 리뷰 밖 <[^`]+> · 예외 <[^`]+>`/);
  assert.match(read(path.join(skill, 'references/templates.md')), /^- Review Snapshot Match: 아직 대조하지 않음/m);
  // 리뷰 뒤 다시 만든 snapshot 파일로 대조하지 않도록 대상 줄의 sha256과 먼저 맞춰 본다.
  assert.match(read(guide), /snapshot 파일의 SHA256을 계산해 그 차수의 `대상:`\(최초 차수는 `최초 대상:`\) 줄에 적힌 `sha256:` 값과 대조한다/);

  // 상속된 GIT_* 환경과 사용자·시스템 설정(autocrlf·hook·서명)을 끊은 임시 저장소에서만 git을 실행한다.
  const repo = path.join(root, 'snapshot repo');
  fs.mkdirSync(repo);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(root, 'empty-global-config');
  write(env.GIT_CONFIG_GLOBAL, '');
  const git = (...args) => {
    const run = spawnSync('git', ['-c', 'core.hooksPath=' + path.join(root, 'empty-hooks'), '-c', 'commit.gpgsign=false',
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: repo, env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout;
  };
  const put = (file, text) => write(path.join(repo, file), text);
  // 파일 내용이 출력에 섞이면 이 표식으로 드러난다.
  const marker = 'content-marker-never-printed';
  const oldText = 'old ' + marker + '\n';
  git('init', '-q');
  put('src/.gitattributes', 'app.js text eol=crlf\n');
  put('src/app.js', 'export const reviewed = 1;\n// ' + marker + '\n');
  put('src/old.js', oldText);
  put('skills/out.md', 'generated v1\n');
  git('add', '--', 'src', 'skills');
  // 바뀌지 않은 UTF-8이 아닌 경로(옛 EUC-KR 이름 `legacy/가.txt`)는 대조와 무관하다. 작업 트리 없이 index로 base에 넣는다.
  const indexInfo = input => assert.equal(spawnSync('git', ['update-index', '--index-info'], { cwd: repo, env, input, windowsHide: true }).status, 0);
  const rawEntry = (name, mode, oid) => Buffer.concat([Buffer.from(mode + ' ' + oid + '\t'), name, Buffer.from('\n')]);
  indexInfo(rawEntry(Buffer.concat([Buffer.from('legacy/'), Buffer.from([0xb0, 0xa1]), Buffer.from('.txt')]), '100644', git('hash-object', '-w', 'src/old.js').trim()));
  git('commit', '-q', '-m', 'base');
  const v2 = 'export const reviewed = 2;\n// ' + marker + '\n';
  put('src/app.js', v2);
  git('add', '--', 'src/app.js');
  // 실제 사용처럼 `.memory`에 Git이 추적하지 않는 기록이 있다.
  put('.memory/record.md', 'local record\n');

  const evidence = path.join(root, 'evidence');
  const snapshotFile = path.join(evidence, 'snapshot-r1.txt');
  const line = (text, file) => hash(Buffer.from(text)) + '  ' + file;
  const reviewed = line(v2, 'src/app.js');
  // 실행 전후 index 바이트·`ls-files -s`·`status --porcelain`이 같아야 한다(AC2). status는 untracked 파일의 내용과
  // ignored 파일을 보지 않으므로, 저장소(.git·.memory 포함)와 snapshot 폴더의 모든 파일 내용도 함께 비교한다.
  const files = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name)).map(file => path.relative(dir, file) + ' ' + hash(fs.readFileSync(file))).sort();
  const state = () => [hash(fs.readFileSync(path.join(repo, '.git', 'index'))), git('ls-files', '--stage'),
    git('--no-optional-locks', 'status', '--porcelain', '--untracked-files=all'), files(repo), files(evidence)];
  const run = (file, args, cwd, nodeArgs = []) => {
    const before = state();
    const result = spawnSync(process.execPath, [...nodeArgs, checker, file, ...args], { cwd, env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    assert.deepEqual(state(), before);
    assert(!result.stdout.includes(marker) && !result.stderr.includes(marker));
    return result;
  };
  const check = (lines, exit, issues, { args = [], cwd = repo, nodeArgs } = {}) => {
    write(snapshotFile, lines.join('\n') + '\n');
    const result = run(snapshotFile, args, cwd, nodeArgs);
    assert.equal(result.status, exit, result.error?.message ?? result.stdout);
    const output = JSON.parse(result.stdout);
    assert(Object.keys(output).every(key => ['status', 'checked', 'issues', 'message'].includes(key)));
    for (const issue of output.issues) assert(Object.keys(issue).every(key => ['code', 'path', 'line'].includes(key)));
    assert.equal(output.status, ['matched', 'mismatched', 'error'][exit]);
    assert.deepEqual(output.issues.map(issue => [issue.code, issue.path ?? null, issue.line ?? null]), issues);
    return output;
  };

  // --report를 요청했을 때만 같은 대조에서 문장도 나온다. 예외 근거가 exit를 바꾸면 안 된다.
  const asReport = (lines, args, exit, expected) => {
    write(snapshotFile, lines.join('\n') + '\n');
    const result = run(snapshotFile, ['--report', ...args], repo);
    assert.equal(result.status, exit, result.stdout + result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.status, ['matched', 'mismatched', 'error'][exit]);
    assert.equal(data.reviewSnapshotMatch, expected && '- Review Snapshot Match: ' + expected);
    return data;
  };
  const matchText = '대조 1개 · 불일치 없음 · 리뷰 밖 없음 · 예외 없음';
  // 실제 대조 줄을 그대로 완료 검사에 넣어 출력과 판독을 함께 대조한다.
  const gate = recordRunner(root, path.join(skill, 'references/check-task-record.mjs'));
  const ready = snapshot => gate(gateFixture(root, snapshot).done, 'gate', doneFiles());
  expectRecord(ready(asReport([reviewed], [], 0, matchText).reviewSnapshotMatch), 0);
  asReport([line(v2.replace(/\n/g, '\r\n'), 'src/app.js')], [], 0, matchText);
  asReport([reviewed], ['--approval-evidence', '승인 기록'], 2);
  asReport([reviewed], ['--generated-evidence', 'test.md#build'], 2);
  asReport(['bad snapshot'], [], 2);
  const drift = line(v2.replace('2', '3'), 'src/app.js');
  asReport([drift], [], 1, '대조 1개 · 불일치 src/app.js · 리뷰 밖 없음 · 예외 없음');
  const approved = asReport([drift], ['--approval-evidence', 'task.md#approval'], 1,
    '대조 1개 · 불일치 src/app.js · 리뷰 밖 없음 · 예외 승인(task.md#approval)');
  expectRecord(ready(approved.reviewSnapshotMatch), 0);
  for (const bad of ['없음', ' ', '근거 · 예외 없음', '기록\n다른 줄', 'TODO', '**없음**', '__TBD__', '~~없음~~', '[]()', ...emptyReviewLinks]) {
    asReport([drift], ['--approval-evidence', bad], 2);
  }
  for (const bad of emptyReviewLinks) asReport([drift], ['--generated', 'src/app.js', '--generated-evidence', bad], 2);
  // Windows Git은 역슬래시 경로를 index에 넣지 않으므로 같은 비정규 경로인 DEL로 대조한다.
  const oddPath = process.platform === 'win32' ? 'odd\x7fname.js' : 'odd\\name.js';
  const rawName = Buffer.from(oddPath);
  indexInfo(rawEntry(rawName, '100644', git('hash-object', '-w', 'src/old.js').trim()));
  check([reviewed], 1, [['unreviewed-path', oddPath, null]]);
  assert.deepEqual(asReport([reviewed], [], 2).issues, [{ code: 'invalid-report-path', path: oddPath }]);
  indexInfo(rawEntry(rawName, '0', '0'.repeat(40)));

  // 일치: 소문자·대문자 hex와 sha256sum 바이너리 표시를 받는다.
  assert.equal(check([reviewed], 0, []).checked, 1);
  check([hash(Buffer.from(v2)).toUpperCase() + ' *src/app.js'], 0, []);
  // 줄바꿈만 다름: 작업 트리 CRLF로 만든 snapshot과 LF로 저장된 내용은 일치로 세고 정보 항목을 남긴다.
  check([line(v2.replace(/\n/g, '\r\n'), 'src/app.js')], 0, [['line-ending-only', 'src/app.js', null]]);
  // 섞인 줄바꿈과 리뷰 뒤 바뀐 내용은 불일치다.
  check([line(v2.replace('\n', '\r\n'), 'src/app.js')], 1, [['content-mismatch', 'src/app.js', null]]);
  check([line(v2.replace('2', '3'), 'src/app.js')], 1, [['content-mismatch', 'src/app.js', null]]);
  // 검토한 변경이 커밋에서 빠지거나(stage하지 않은 수정·새 파일) 검토한 삭제인데 index에 남아 있음.
  // 작업 트리에는 검토한 내용이 있다. 작업 트리를 읽는 검사기는 여기서 일치로 잘못 판정한다.
  put('src/old.js', 'old changed\n');
  put('src/extra.js', 'extra\n');
  check([reviewed, line('old changed\n', 'src/old.js')], 1, [['content-mismatch', 'src/old.js', null]]);
  check([reviewed, line('extra\n', 'src/extra.js')], 1, [['deleted-after-review', 'src/extra.js', null]]);
  put('src/old.js', oldText);
  fs.rmSync(path.join(repo, 'src/extra.js'));
  check([reviewed, 'deleted  src/old.js'], 1, [['content-mismatch', 'src/old.js', null]]);
  // 리뷰 밖 새 파일.
  put('src/new.js', 'new\n');
  git('add', '--', 'src/new.js');
  check([reviewed], 1, [['unreviewed-path', 'src/new.js', null]]);
  git('rm', '-q', '--cached', '--', 'src/new.js');
  // 리뷰 뒤 삭제, 검토한 삭제, 리뷰 밖 삭제.
  git('rm', '-q', '--cached', '--', 'src/old.js');
  check([reviewed, line(oldText, 'src/old.js')], 1, [['deleted-after-review', 'src/old.js', null]]);
  check([reviewed, 'deleted  src/old.js'], 0, []);
  check([reviewed], 1, [['unreviewed-path', 'src/old.js', null]]);
  git('add', '--', 'src/old.js');
  // 이름 변경도 삭제와 추가로 나눠 대조한다. 검토한 삭제와 새 경로의 내용이면 일치다.
  git('mv', 'src/old.js', 'src/moved.js');
  check([reviewed, 'deleted  src/old.js', line(oldText, 'src/moved.js')], 0, []);
  // 이름 변경의 원본 삭제를 리뷰하지 않았으면 리뷰 밖 삭제다.
  check([reviewed, line(oldText, 'src/moved.js')], 1, [['unreviewed-path', 'src/old.js', null]]);
  // 원본의 삭제만 리뷰했으면 새 경로는 여전히 리뷰 밖이다.
  check([reviewed, 'deleted  src/old.js'], 1, [['unreviewed-path', 'src/moved.js', null]]);
  git('mv', 'src/moved.js', 'src/old.js');
  // `.memory`는 staged 변경과 snapshot 줄 모두 대조에서 뺀다.
  put('.memory/note.md', 'local record\n');
  git('add', '--', '.memory/note.md');
  assert.equal(check([reviewed, line('x\n', '.memory/other.md')], 0, []).checked, 1);
  git('rm', '-q', '--cached', '--', '.memory/note.md');
  // 이름이 `.memory`로 시작할 뿐인 경로는 대조한다.
  put('.memory-old/x.js', 'x\n');
  git('add', '--', '.memory-old/x.js');
  check([reviewed], 1, [['unreviewed-path', '.memory-old/x.js', null]]);
  git('rm', '-q', '--cached', '--', '.memory-old/x.js');
  fs.rmSync(path.join(repo, '.memory-old'), { recursive: true });
  // 하위 폴더의 `.memory`는 저장소 root의 `.memory`가 아니므로 대조한다.
  put('src/.memory/x.js', 'x\n');
  git('add', '--', 'src/.memory/x.js');
  check([reviewed], 1, [['unreviewed-path', 'src/.memory/x.js', null]]);
  git('rm', '-q', '--cached', '--', 'src/.memory/x.js');
  fs.rmSync(path.join(repo, 'src/.memory'), { recursive: true });
  // 생성물 선언은 그 경로의 차이만 정보 항목으로 돌리고 원본 불일치는 그대로 둔다.
  put('skills/out.md', 'generated v2\n');
  git('add', '--', 'skills/out.md');
  check([reviewed], 1, [['unreviewed-path', 'skills/out.md', null]]);
  check([reviewed], 0, [['generated-path', 'skills/out.md', null]], { args: ['--generated', 'skills/'] });
  check([reviewed, line('generated v1\n', 'skills/out.md')], 0, [['generated-path', 'skills/out.md', null]], { args: ['--generated', 'skills/out.md'] });
  // `/`로 끝나지 않는 인자는 그 경로 하나만 뜻한다. 이름 앞부분만 같은 경로나, 있는 폴더 이름이어도 그 아래 경로는 생성물이 아니다.
  check([reviewed], 1, [['unreviewed-path', 'skills/out.md', null]], { args: ['--generated', 'skills/out'] });
  check([reviewed], 1, [['unreviewed-path', 'skills/out.md', null]], { args: ['--generated', 'skills'] });
  check([line(v2.replace('2', '3'), 'src/app.js')], 1, [['generated-path', 'skills/out.md', null], ['content-mismatch', 'src/app.js', null]], { args: ['--generated', 'skills/'] });
  asReport([reviewed], [], 1, '대조 2개 · 불일치 없음 · 리뷰 밖 skills/out.md · 예외 없음');
  const generated = ['--generated', 'skills/'];
  const linkedReport = asReport([reviewed], [...generated, '--generated-evidence', '[검사](./test.md#build)'], 0,
    '대조 2개 · 불일치 없음 · 리뷰 밖 없음 · 예외 생성물([검사](./test.md#build))');
  expectRecord(ready(linkedReport.reviewSnapshotMatch), 0);
  asReport([reviewed], generated, 2);
  asReport([reviewed], [...generated, '--generated-evidence', 'test.md#build'], 0,
    '대조 2개 · 불일치 없음 · 리뷰 밖 없음 · 예외 생성물(test.md#build)');
  asReport([drift], [...generated, '--generated-evidence', 'test.md#build', '--approval-evidence', 'task.md#approval'], 1,
    '대조 2개 · 불일치 src/app.js · 리뷰 밖 없음 · 예외 생성물(test.md#build), 승인(task.md#approval)');
  asReport([reviewed, line('absent', 'gone, 한글.md')], [], 1,
    '대조 3개 · 불일치 gone%2C 한글.md · 리뷰 밖 skills/out.md · 예외 없음');
  git('restore', '--staged', '--', 'skills/out.md');
  // 커밋할 내용은 staged blob이다. 작업 트리를 읽지 않으므로 작업 트리만 바뀌거나 지워져도 index 내용과 대조한다.
  put('src/app.js', v2.replace('2', '3'));
  check([reviewed], 0, []);
  check([line(v2.replace('2', '3'), 'src/app.js')], 1, [['content-mismatch', 'src/app.js', null]]);
  put('src/app.js', v2);
  fs.rmSync(path.join(repo, 'src/old.js'));
  check([reviewed, line(oldText, 'src/old.js')], 0, []);
  put('src/old.js', oldText);
  // submodule ignore 설정이 staged gitlink 변경을 숨기지 못한다. gitlink는 내용 해시로 대조할 수 없어 늘 불일치다.
  git('config', 'diff.ignoreSubmodules', 'all');
  git('update-index', '--add', '--cacheinfo', '160000,' + git('rev-parse', 'HEAD').trim() + ',vendor/sub');
  check([reviewed], 1, [['unreviewed-path', 'vendor/sub', null]]);
  check([reviewed, line('x\n', 'vendor/sub')], 1, [['content-mismatch', 'vendor/sub', null]]);
  git('config', '--unset', 'diff.ignoreSubmodules');
  put('.gitmodules', '[submodule "sub"]\n\tpath = vendor/sub\n\turl = ./sub\n\tignore = all\n');
  check([reviewed], 1, [['unreviewed-path', 'vendor/sub', null]]);
  fs.rmSync(path.join(repo, '.gitmodules'));
  git('update-index', '--force-remove', 'vendor/sub');
  // replace ref는 대조할 blob이나 HEAD tree를 바꾸지 못한다.
  const replacement = path.join(root, 'replacement.txt');
  write(replacement, 'replaced\n');
  const replacedBlob = git('hash-object', '-w', replacement).trim();
  const stagedBlob = git('rev-parse', ':src/app.js').trim();
  git('replace', stagedBlob, replacedBlob);
  check([line('replaced\n', 'src/app.js')], 1, [['content-mismatch', 'src/app.js', null]]);
  git('replace', '-d', stagedBlob);
  put('src/hidden.js', 'hidden\n');
  git('add', '--', 'src/hidden.js');
  const headTree = git('rev-parse', 'HEAD^{tree}').trim();
  git('replace', headTree, git('write-tree').trim());
  check([reviewed], 1, [['unreviewed-path', 'src/hidden.js', null]]);
  git('replace', '-d', headTree);
  git('rm', '-q', '--cached', '--', 'src/hidden.js');
  // UTF-8이 아닌 staged 경로는 바꿔 읽지 않고 입력 오류로 멈춘다. 바꿔 읽으면 한 경로는 snapshot 경로와 같아지고 두 경로는 하나로 합쳐진다.
  const cafe = byte => Buffer.concat([Buffer.from('src/caf'), Buffer.from([byte]), Buffer.from('.md')]);
  indexInfo(rawEntry(cafe(0xe8), '100644', replacedBlob));
  check([reviewed, line('replaced\n', 'src/caf\uFFFD.md')], 2, []);
  indexInfo(rawEntry(cafe(0xe9), '100644', replacedBlob));
  check([reviewed, line('replaced\n', 'src/caf\uFFFD.md')], 2, []);
  indexInfo(Buffer.concat([rawEntry(cafe(0xe8), '0', '0'.repeat(replacedBlob.length)), rawEntry(cafe(0xe9), '0', '0'.repeat(replacedBlob.length))]));
  // 바뀌지 않은 UTF-8이 아닌 index 경로(base의 `legacy/<B0 A1>.txt`)를 바꿔 읽은 이름이 snapshot에 있으면 입력 오류다.
  // 그 이름의 `deleted` 줄이 공허하게 일치하지 않고, 해시 줄도 리뷰 뒤 삭제로 읽히지 않는다.
  check([reviewed, 'deleted  legacy/\uFFFD\uFFFD.txt'], 2, []);
  check([reviewed, line('x\n', 'legacy/\uFFFD\uFFFD.txt')], 2, []);
  // 다른 인코딩으로 적은 이름(`legacy/가.txt`)은 바꿔 읽은 이름과 달라도, index에 없고 staged 삭제도 아닌 `deleted` 줄이라 입력 오류다.
  check([reviewed, 'deleted  legacy/\uAC00.txt'], 2, []);
  // 비 UTF-8 이름을 ASCII 물음표로 치환한 삭제 표기도 확인할 수 없다.
  check([reviewed, 'deleted  legacy/??.txt'], 2, []);
  // 저장소 root에 심은 git 실행 파일을 실행하지 않는다(Windows의 현재 폴더 우선 탐색, POSIX의 빈 PATH 항목).
  const exposed = Object.fromEntries(Object.entries(env).filter(([key]) => !/^NoDefaultCurrentDirectoryInExePath$/i.test(key)));
  const planted = path.join(repo, process.platform === 'win32' ? 'git.com' : 'git');
  if (process.platform !== 'win32') exposed.PATH = path.delimiter + exposed.PATH;
  write(snapshotFile, reviewed + '\n');
  const beforePlant = state();
  write(planted, process.platform === 'win32' ? 'not a program\r\n' : '#!/bin/sh\nexit 7\n');
  if (process.platform !== 'win32') fs.chmodSync(planted, 0o755);
  const plantedRun = spawnSync(process.execPath, [checker, snapshotFile], { cwd: repo, env: exposed, encoding: 'utf8', windowsHide: true, timeout: 15000 });
  fs.rmSync(planted);
  assert.deepEqual(state(), beforePlant);
  assert.equal(plantedRun.status, 0, plantedRun.stdout);

  // 입력 오류: 줄 형식, 중복, 저장소 밖 경로, 빈 snapshot, 실행 위치, 인자.
  check([marker + '  src/app.js', hash(Buffer.from(v2)) + ' src/app.js', 'deleted src/old.js'], 2,
    [['invalid-snapshot-line', null, 1], ['invalid-snapshot-line', null, 2], ['invalid-snapshot-line', null, 3]]);
  check([reviewed, line('a\n', 'src\\app.js'), line('a\n', 'src/../app.js'), reviewed], 2,
    [['invalid-snapshot-line', 'src\\app.js', 2], ['invalid-snapshot-line', 'src/../app.js', 3], ['invalid-snapshot-line', 'src/app.js', 4]]);
  check([line('a\n', '../outside.js'), line('a\n', '/abs.js'), line('a\n', 'C:/x.js'), line('a\n', 'src/../../x.js')], 2,
    [['outside-repo', '../outside.js', 1], ['outside-repo', '/abs.js', 2], ['outside-repo', 'C:/x.js', 3], ['outside-repo', 'src/../../x.js', 4]]);
  check([], 2, []);
  check([reviewed], 2, [], { cwd: path.join(repo, 'src') });
  check([reviewed], 2, [['outside-repo', '../x', null]], { args: ['--generated', '../x'] });
  for (const args of [['--generated'], ['--generated', '.'], ['--other'], ['--generated', '--generated', 'skills/']]) check([reviewed], 2, [], { args });
  const linked = path.join(root, 'linked evidence');
  fs.symlinkSync(evidence, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const linkedRun = run(path.join(linked, 'snapshot-r1.txt'), [], repo);
  assert.equal(linkedRun.status, 2, linkedRun.stdout);
  assert.match(JSON.parse(linkedRun.stdout).message, /junction/);
  fs.unlinkSync(linked);

  // 별도 index에만 시험 blob을 넣는다. 같은 OID라도 경로마다 속성이 다르다.
  env.GIT_INDEX_FILE = path.join(repo, '.git', 'review-index');
  git('read-tree', 'HEAD');
  git('config', 'core.autocrlf', 'true');
  git('config', 'filter.probe.clean', 'echo invoked > unexpected-filter');
  git('config', 'filter.probe.smudge', 'echo invoked > unexpected-filter');
  const attributes = [
    '*.txt text eol=crlf', '*.auto text=auto', '*.lf eol=lf',
    '*.bin -text', '*.raw binary', '*.opaque text -diff', '*.filtered text filter=probe',
    '*.encoded text working-tree-encoding=UTF-8', '*.ident text ident', '*.custom text=custom',
    '*.unknown text filter=unspecified', '*.bare text', '*.named text=set', '*.driver text diff=set', ''
  ].join('\n');
  put('cases/.gitattributes', '*.txt -text\n*.bin text\n'); // 작업 트리의 반대 규칙은 무시한다.
  const plain = Buffer.from('첫 줄\n' + marker + '\n');
  const samples = [
    ['한 글.txt', true], ['example.auto', true], ['example.lf', true],
    ['no-nul.bin'], ['data.raw'], ['binary.opaque'], ['ambiguous'], ['example.custom'],
    ['bad.txt', false, Buffer.from([0xff, 10])], ['zero.txt', false, Buffer.from([65, 0, 10])],
    ['control.txt', false, Buffer.from([65, 27, 10])], ['mixed.txt', false, Buffer.from('a\r\nb\n')],
    ['bare-cr.txt', false, Buffer.from('a\rb\n')], ['example.filtered'], ['example.encoded'],
    ['example.ident'], ['example.unknown'], ['example.bare', true], ['example.named'], ['example.driver'],
    ['link.txt', false, plain, '120000']
  ];
  // 줄 하나가 같은 폴더의 다른 표본도 막을 수 있어 폴더마다 한 줄만 더한다. 표본 sample.txt의 Git 출력은 모두 text: set이다.
  const declarations = [
    // 이름이나 값에 같은 글자가 든 무관한 속성과 그런 이름의 패턴은 선언이 아니다. 단어는 공백·탭·CR로만 나뉜다.
    ['*.txt context=set', true], ['*.txt mytext=set', true], ['*.txt note=text=set', true], ['*.txt diff mydiff=set', true],
    ['*.txt note=a\vtext=set', true], ['*.txt note=a\u00a0text=set', true], ['text=set text', true],
    ['sample.txt note\ttext=set\rmore', false],
    // 단어로 나눌 수 없는 줄은 같은 글자가 있으면 막는다. 따옴표 뒤에는 공백 없이 속성이 붙을 수 있고, Git은 NUL 앞까지만 읽는다.
    ['"other file.txt" -text', true], ['"other file.txt" context=set', false], ['"sample.txt"text=set', false],
    ['\t\r "sample.txt"diff=set', false], ['*.txt text=set\0 rest', false]
  ];
  const installBlob = (file, bytes, mode = '100644') => {
    const raw = path.join(root, 'raw');
    write(raw, bytes);
    const oid = git('hash-object', '--no-filters', '-w', raw).trim();
    indexInfo(rawEntry(Buffer.from(file), mode, oid));
    return line(bytes, file);
  };
  const rules = installBlob('cases/.gitattributes', attributes);
  const exact = [rules], converted = [rules], expectedIssues = [];
  const crlf = bytes => Buffer.from(bytes.toString('latin1').replace(/(?<!\r)\n/g, '\r\n'), 'latin1');
  const addSample = (file, allowed, bytes = plain, mode) => {
    exact.push(installBlob(file, bytes, mode));
    converted.push(line(crlf(bytes), file));
    expectedIssues.push([allowed ? 'line-ending-only' : 'content-mismatch', file, null]);
  };
  for (const [name, allowed, bytes, mode] of samples) addSample('cases/' + name, allowed, bytes, mode);
  for (const [index, [text, allowed]] of declarations.entries()) {
    const folder = 'declared/' + index + '/';
    const declared = installBlob(folder + '.gitattributes', '*.txt text\n' + text + '\n');
    exact.push(declared);
    converted.push(declared);
    addSample(folder + 'sample.txt', allowed);
  }
  expectedIssues.sort((a, b) => a[1] < b[1] ? -1 : 1);
  check(exact, 0, []);
  check(converted, 1, expectedIssues);
  assert(!fs.existsSync(path.join(repo, 'unexpected-filter')));

  // 조회가 필요 없는 정확한 일치는 통과하고, 필요한 조회 실패는 내용 불일치와 구분한다.
  const hook = path.join(root, 'fail-attr.mjs');
  write(hook, `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const spawn = cp.spawnSync;
    cp.spawnSync = (file, args, options) => args.includes('check-attr')
      ? { status: 1, stderr: Buffer.from('${marker}') }
      : spawn(file, args, options);
    syncBuiltinESMExports();
  `);
  const failAttr = { nodeArgs: ['--import', pathToFileURL(hook).href] };
  check(exact, 0, [], failAttr);
  assert.match(check(converted, 2, [], failAttr).message, /check-attr/);

  // 사용자 속성이 작업 트리를 가리켜도 text 근거가 될 수 없다. bare text와 문자열 set도 구분한다.
  git('config', 'core.autocrlf', 'false');
  put('user-attrs', 'ambiguous text\n');
  git('config', 'core.attributesFile', path.join(repo, 'user-attrs'));
  check(exact, 0, []);
  check(converted, 1, expectedIssues);
  const forced = expectedIssues.map(([, file]) => ['content-mismatch', file, null]);
  // info/attributes는 index의 -text를 덮을 수 있으므로 정확한 지문만 허용한다.
  put('.git/info/attributes', '*.bin text\n');
  check(exact, 0, []);
  check(converted, 1, forced);
  // 매크로는 root의 파일에서만 정의할 수 있고 모든 경로에 영향을 준다. index를 새로 만들어 담긴 선언별로 확인한다.
  fs.rmSync(path.join(repo, '.git/info/attributes'));
  for (const [declaration, exit, code] of [['context=set', 0, 'line-ending-only'], ['text=set', 1, 'content-mismatch']]) {
    git('read-tree', 'HEAD');
    const macro = installBlob('.gitattributes', '[attr]wrapped ' + declaration + '\n*.txt text wrapped\n');
    installBlob('macro.txt', plain);
    check([macro, line(crlf(plain), 'macro.txt')], exit, [[code, 'macro.txt', null]]);
  }
});

/** 설치본 prj-memory-execute를 fixture 안에 복사해 배포된 그대로 쓴다. */
function installedExecute(t) {
  const root = fixture(t);
  const { outputRoot } = buildSkills({ repoRoot: root });
  const skill = path.join(root, 'installed skill');
  fs.cpSync(path.join(outputRoot, 'prj-memory-execute'), skill, { recursive: true });
  return { root, skill };
}

/** 바꿀 글이 꼭 있어야 한다. 템플릿이 바뀌면 fixture가 조용히 어긋나지 않게 한다. */
function swap(text, from, to) {
  assert(typeof from === 'string' ? text.includes(from) : text.search(from) >= 0, 'fixture text not found: ' + from);
  return text.replace(from, to);
}
const linesOf = (text, needle) => text.split('\n').flatMap((line, index) => line.includes(needle) ? [index + 1] : []);
const lineOf = (text, needle) => {
  const [line] = linesOf(text, needle);
  assert(line, 'fixture line not found: ' + needle);
  return line;
};

/** templates.md Task 템플릿의 안내 값을 실제 값으로 바꾼 등록 기록이다. */
function registeredTask(root) {
  const templates = read(sourceAt(root, 'memory-execute/references/templates.md'));
  const block = templates.match(/^## Task\n[\s\S]*?^```markdown\n([\s\S]*?)^```$/m)?.[1];
  assert(block, 'Task template block');
  let text = block;
  text = swap(text, '- Plan ID: YYYY-MM-DD-feature', '- Plan ID: 2026-12-10-feature');
  text = swap(text, /\| \{판단\} \|/g, '| 필수 |');
  text = swap(text, /\| \{초기 상태\} \|/g, '| pending |');
  text = swap(text, /^- Commit Status: pending \{.*\}$/m, '- Commit Status: pending');
  text = swap(text, '- Resume Stage: {첫 적용 단계}', '- Resume Stage: reference');
  return swap(text, /^\| \{완료 조건\(예: AC1\)\} \|.*$/m, '| AC1 | 명령 | 저장소 root | 통과 |\n| AC2 | 명령 | 저장소 root | 통과 |');
}

const fixtureJudgment = '판정: 2026-12-10T10:00:01+09:00 · 규약: references/review.md#review-applicability · sha256: 0123456789ab' +
  ' · 통제·경로: 해당 없음(문서 변경) · 전담: 불필요 · 계획: 같음';
const reviewRecord = (request, extra = '') => '# 리뷰\n\n## Review Inputs\n\n' + request + '\n최초 대상: Revision 1\n' + extra;
const requestAt = at => '1단계 요청: ' + at + ' · 보류: 없음';

/** 모든 단계를 마친 done 기록이다. review 행 Reason / Trigger 끝에 판정 줄을 둔다. */
function doneTask(registered, judgment = fixtureJudgment) {
  const rows = [
    '| reference | 해당 없음 | 조사 근거가 이미 있음 | skipped | 없음 |',
    '| design-guide-update | 필수 | 정본 계약 반영 | passed | [설계 반영](./design-guide-update.md) |',
    '| implementation | 필수 | 문서 변경 | passed | [구현](./implementation.md) |',
    '| review | 필수 | 판정 기준이 바뀐다. ' + judgment + ' | passed | [리뷰](./review.md) |',
    '| review-action | 필요 시 | actionable finding 발생 | skipped | finding 없음 |',
    '| test | 필수 | 완료 조건 검증 | passed | [테스트](./test.md) |',
    '| guide-update | 필요 시 | 공유 안내 영향 | skipped | 영향 없음 |',
    '| refactor | 해당 없음 | 정리 요청 없음 | skipped | 없음 |',
    '| commit-check | 필수 | Git 변경 | passed | [Completion Check](#completion-check). ready |',
    '| commit | 필요 시 | auto 정책과 실제 변경 | passed | [커밋](./commit.md) 0123456 |',
  ];
  let text = swap(registered, '## Status: pending', '## Status: done');
  text = swap(text, /(\| Stage \| Applicability \| Reason \/ Trigger \| Status \| Evidence \|\n\|[^\n]*\n)(?:\|[^\n]*\n)+/,
    (match, head) => head + rows.join('\n') + '\n');
  text = swap(text, '- Verdict: pending', '- Verdict: ready');
  text = swap(text, '- Staging: 아직 수행하지 않음', '- Staging: 명시 후보 3개');
  text = swap(text, '- Commit Status: pending', '- Commit Status: committed');
  return swap(text, '- Resume Stage: reference', '- Resume Stage: 없음');
}

const doneFiles = (changes = {}) => ({
  'design-guide-update.md': '# 설계 반영\n\n실행 결과를 확인했다.\n',
  'implementation.md': '# 구현\n\n실행 결과를 확인했다.\n',
  'test.md': '# 테스트\n\n실행 결과를 확인했다.\n',
  'review.md': reviewRecord(requestAt('2026-12-10T10:00:05+09:00')),
  'commit.md': '# 커밋\n\n## Working File Cleanup\n\n- 지운 것: work/commit-intent.json\n',
  ...changes,
});

/** 기록 폴더 하나를 만들어 검사기를 실행한다. 검사기가 폴더를 바꾸지 않았는지도 확인한다. */
function recordRunner(root, checker) {
  let serial = 0;
  return (text, mode, files = {}, options = {}) => {
    const folder = path.join(root, 'records', 'T' + String(++serial).padStart(3, '0') + '-fixture');
    write(path.join(folder, 'task.md'), text);
    for (const [name, content] of Object.entries(files)) if (content !== null) write(path.join(folder, name), content);
    options.prepare?.(folder);
    const before = options.prepare ? null : snapshot(folder);
    const run = spawnSync(process.execPath, [...(options.nodeArgs ?? []), checker, path.join(folder, 'task.md'), '--mode', mode],
      { cwd: folder, encoding: 'utf8', timeout: 5000 });
    if (before) assert.deepEqual(snapshot(folder), before);
    assert.equal(read(path.join(folder, 'task.md')), text);
    return { run, folder };
  };
}

function expectRecord({ run }, exit, issues = [], warnings = []) {
  assert.equal(run.status, exit, run.error?.message ?? run.stdout + run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.status, ['passed', 'issues', 'error'][exit]);
  if (exit < 2) {
    assert.deepEqual(result.issues.map(({ code, line, value }) => value === undefined ? [code, line] : [code, line, value]), issues);
    assert.deepEqual(result.warnings, warnings.map(line => ({ code: 'encoding-suspect', line })));
  }
  return result;
}

test('standalone checkers run through linked paths without import.meta.main', t => {
  const { root, skill } = installedExecute(t);
  const legacy = path.join(root, 'legacy');
  const linked = path.join(root, 'linked');
  fs.mkdirSync(legacy);
  fs.symlinkSync(legacy, linked, 'junction');
  try {
    for (const [name, status] of [['check-review-snapshot.mjs', 'error'], ['check-validation-map.mjs', 'input-error']]) {
      const source = read(path.join(skill, 'references', name));
      write(path.join(legacy, name), swap(source, /import\.meta\.main/g, 'undefined'));
      // 인자가 없는 명령은 입력 오류다. 실행 경로를 못 알아보고 출력 없이 성공하면 안 된다.
      const entry = path.join(linked, name);
      const run = spawnSync(process.execPath, [entry], { cwd: root, encoding: 'utf8', windowsHide: true });
      assert.equal(run.status, 2, run.stderr);
      assert.equal(JSON.parse(run.stdout).status, status);
      const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
        'await import(' + JSON.stringify(pathToFileURL(entry).href) + ')', entry], { cwd: root, encoding: 'utf8', windowsHide: true });
      assert.equal(imported.status, 0, imported.stderr);
      assert.equal(imported.stdout, '');
    }
  } finally {
    fs.unlinkSync(linked);
  }
});

function gateFixture(root, match) {
  const first = '  - 검증: AC1 · 결과: pass · 근거: [대조](./test.md) · 예외: 없음';
  const second = first.replace('AC1', 'AC2');
  const done = swap(swap(doneTask(registeredTask(root)), /^- Validation Map:.*$/m,
    '- Validation Map:\n' + first + '\n' + second), /^- Review Snapshot Match:.*$/m, match);
  return { done, first, second };
}

test('implementation worker markers hold completion until every owner is accounted for', t => {
  const { root, skill } = installedExecute(t);
  const check = recordRunner(root, path.join(skill, 'references/check-task-record.mjs'));
  const { done } = gateFixture(root, '- Review Snapshot Match: 대조 3개 · 불일치 없음 · 리뷰 밖 없음 · 예외 없음');
  const markers = read(path.join(skill, 'references/templates.md')).match(/^- Implementation Worker: .+$/gm);
  assert.equal(markers?.length, 2);
  assert(!done.includes('Implementation Worker:'));
  const progress = lines => swap(done, '## Progress\n', '## Progress\n\n' + lines.join('\n') + '\n');
  const both = progress(markers);
  const one = progress([markers[1]]);
  const issues = text => linesOf(text, 'Implementation Worker:').map(line => ['unresolved-worker', line, 'Implementation Worker']);

  // 등록은 구조만 본다. 한 작업자만 남거나 값이 비어 있어도 완료·인계 단계에서는 점유 중이다.
  expectRecord(check(both, 'registration'), 0);
  for (const text of [both, one, progress(['- Implementation Worker:', '  * Implementation Worker: 종료',
    '> 1. Implementation Worker: PRIVATE-MARKER', '+ Implementation Worker: 없음'])]) {
    const result = expectRecord(check(text, 'gate', doneFiles()), 1, issues(text));
    assert.equal(result.taskSHA256, hash(Buffer.from(text)));
    assert(!JSON.stringify(result).includes('PRIVATE-MARKER'));
  }
  const cleared = swap(one, markers[1] + '\n', '');
  expectRecord(check(cleared, 'gate', doneFiles()), 0);
  // 진행 설명과 다른 절의 과거 기록, 주석과 예제는 점유 표시가 아니다.
  const notes = progress(['- Next: `- Implementation Worker: 예제`', '<!--', ...markers, '-->',
    '~~~text', ...markers, '~~~']) + '\n' + markers[0] + '\n';
  expectRecord(check(notes, 'gate', doneFiles()), 0);

  const single = path.join(root, 'alone', 'check-task-record.mjs');
  write(single, read(path.join(skill, 'references/check-task-record.mjs')));
  const standalone = recordRunner(path.dirname(single), single);
  expectRecord(standalone(both, 'completion', doneFiles()), 1, issues(both));
  expectRecord(standalone(done, 'completion', doneFiles()), 0);
});

test('installed gate uses one task version for completion, evidence and the validation map', t => {
  const { root, skill } = installedExecute(t);
  const checker = path.join(skill, 'references/check-task-record.mjs');
  const check = recordRunner(root, checker);
  const match = '- Review Snapshot Match: 대조 3개 · 불일치 없음 · 리뷰 밖 없음 · 예외 없음';
  const { done, first, second } = gateFixture(root, match);
  const gate = (text, files = doneFiles(), options = {}) => check(text, 'gate', files, options);
  const success = gate(done);
  const passed = expectRecord(success, 0);
  assert.equal(passed.mode, 'gate');
  assert.equal(passed.criteriaCount, 2);
  assert.equal(passed.taskSHA256, hash(Buffer.from(done)));
  const crlf = '\ufeff' + done.replace(/\n/g, '\r\n');
  assert.equal(expectRecord(gate(crlf), 0).taskSHA256, hash(Buffer.from(crlf)));
  // 단독 호출의 기존 구조 검사와 등록 모드는 이웃 검사기가 없어도 그대로 동작한다.
  const incomplete = swap(done, second, '');
  expectRecord(check(incomplete, 'completion', doneFiles()), 0);
  expectRecord(check(registeredTask(root), 'registration'), 0);
  const refusal = (text, code) => {
    const { run } = gate(text);
    assert.equal(run.status, 1, run.stdout);
    const result = JSON.parse(run.stdout);
    assert(result.issues.some(item => item.code === code && item.line > 0), run.stdout);
    assert(!run.stdout.includes('PRIVATE-MARKER'));
  };
  refusal(incomplete, 'missing-result');
  const malformed = swap(swap(done, second, '  PRIVATE-MARKER'), '- Verdict: ready', '- Verdict: pending');
  const invalid = expectRecord(gate(malformed), 2);
  assert.equal(invalid.error.code, 'validation-input');
  assert.equal(invalid.error.line, lineOf(malformed, 'PRIVATE-MARKER'));
  assert(invalid.issues.some(item => item.code === 'incomplete-at-done'));
  assert(!JSON.stringify(invalid).includes('PRIVATE-MARKER'));
  refusal(swap(done, second, second + '\n' + second), 'duplicate-result');
  refusal(swap(done, second, second.replace('결과: pass', '결과: fail')), 'failed-validation');
  refusal(swap(done, second, second.replace('결과: pass', '결과: 미실행')), 'unexecuted-without-exception');
  refusal(swap(done, second, second.replace('test.md', 'absent.md')), 'missing-evidence');
  refusal(swap(done, second, second.replace('test.md', 'test.md#없는절')), 'missing-evidence');
  const excepted = second.replace('결과: pass', '결과: 미실행').replace('예외: 없음', '예외: 승인(사용자, task.md#change-log)');
  expectRecord(gate(swap(done, second, excepted)), 0);
  for (const ref of emptyReviewLinks) {
    refusal(swap(done, match, match.replace('불일치 없음', '불일치 file.md').replace('예외 없음', '예외 승인(' + ref + ')')), 'invalid-review-match');
    refusal(swap(done, match, match.replace('예외 없음', '예외 생성물(' + ref + ')')), 'invalid-review-match');
  }
  for (const replacement of ['', match + '\n' + match, '- Review Snapshot Match: PRIVATE-MARKER',
    match.replace('3개', '0개'), match.replace('불일치 없음', '불일치 file.md'),
    match.replace('리뷰 밖 없음', '리뷰 밖 src/a'), match.replace('예외 없음', '예외 승인(없음)'),
    match.replace('불일치 없음', '불일치 file.md').replace('예외 없음', '예외 승인(**없음**)'),
    match.replace('예외 없음', '예외 생성물(__TBD__)'), match.replace('예외 없음', '예외 생성물([]())'),
    match.replace('예외 없음', '예외 승인(위치)'), match.replace('예외 없음', '예외 생성물()'),
    '- Review Snapshot Match: 해당 없음(보고 생략)', '- Review Snapshot Match: 아직 대조하지 않음(단독 commit-check)']) {
    refusal(swap(done, match, replacement), 'invalid-review-match');
  }
  for (const summary of [
    '대조 3개 · 불일치 없음 · 리뷰 밖 없음 · 예외 생성물(test.md#build)',
    '대조 3개 · 불일치 없음 · 리뷰 밖 없음 · 예외 생성물([검사](./test.md#build))',
    '대조 3개 · 불일치 src/a, src/b · 리뷰 밖 c · 예외 승인(task.md#approval)',
    '대조 3개 · 불일치 src/a · 리뷰 밖 없음 · 예외 생성물(test.md#build), 승인(task.md#approval)'
  ]) expectRecord(gate(swap(done, match, '- Review Snapshot Match: ' + summary)), 0);

  const noCommit = done.replace(/^\| commit \|.*$/m, '| commit | 필요 시 | 변경 없음 | skipped | 없음 |')
    .replace('- Commit Status: committed', '- Commit Status: skipped')
    .replace(/^- Working File Cleanup: .*$/m, '- Working File Cleanup: 남은 파일 없음')
    .replace(match, '- Review Snapshot Match: 해당 없음(변경 없음)');
  expectRecord(gate(noCommit, doneFiles({ 'commit.md': null })), 0);
  refusal(swap(noCommit, '해당 없음(변경 없음)', '해당 없음()'), 'invalid-review-match');

  const before = done.replace('## Status: done', '## Status: in_progress')
    .replace('- Commit Status: committed', '- Commit Status: pending')
    .replace(/^\| commit \|.*$/m, '| commit | 필요 시 | 검증 후 커밋 | pending | 없음 |')
    .replace(/^\| commit-check \|.*$/m, '| commit-check | 필수 | 확인 | running | 없음 |');
  expectRecord(gate(before), 0);
  const future = '| deployment | 필수 | 커밋 후 반영 | pending | 수행 시 deployment.md |';
  const withLaterStage = text => swap(text, /^(\| commit \|.*)$/m, '$1\n' + future);
  expectRecord(gate(withLaterStage(before)), 0);
  refusal(swap(before, /^(\| commit-check \|.*)$/m, future + '\n$1'), 'incomplete-at-gate');
  refusal(withLaterStage(done), 'incomplete-at-done');
  const unstaged = swap(before, match, '- Review Snapshot Match: 아직 대조하지 않음(단독 commit-check)');
  refusal(unstaged, 'invalid-review-match');
  const only = gate(unstaged).folder;
  const standalone = (dir, mode) => spawnSync(process.execPath,
    [checker, path.join(dir, 'task.md'), '--mode', mode, '--unstaged'], { cwd: root, encoding: 'utf8' });
  assert.equal(standalone(only, 'gate').status, 0);
  const occupied = swap(unstaged, '## Progress', '## Progress\n\n- Implementation Worker: w81');
  refusal(swap(before, '## Progress', '## Progress\n\n- Implementation Worker: w81'), 'unresolved-worker');
  const held = standalone(gate(occupied).folder, 'gate');
  assert.equal(held.status, 1);
  assert.deepEqual(JSON.parse(held.stdout).issues.map(item => item.code), ['unresolved-worker']);
  assert.equal(standalone(success.folder, 'gate').status, 1);
  assert.equal(standalone(only, 'completion').status, 2);
  refusal(swap(before, '| test | 필수 | 완료 조건 검증 | passed |',
    '| test | 필수 | 완료 조건 검증 | running |'), 'incomplete-at-gate');

  // 판독 중 원본이 교체되면 먼저 읽어 둔 값으로 성공 처리하지 않는다.
  const hook = path.join(root, 'change-during-gate.mjs');
  write(hook, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "const open = fs.openSync;",
    "fs.openSync = (file, ...args) => {",
    "  if (typeof file === 'string' && file.endsWith('test.md')) fs.appendFileSync(path.join(path.dirname(file), 'task.md'), '\\n');",
    "  return open(file, ...args);",
    "};",
  ].join('\n'));
  const changed = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, checker,
    path.join(success.folder, 'task.md'), '--mode', 'gate'], { encoding: 'utf8', windowsHide: true });
  assert.equal(changed.status, 2);
  assert.equal(JSON.parse(changed.stdout).error.code, 'changed-during-read');
  const copy = path.join(root, 'single', 'check-task-record.mjs');
  write(copy, fs.readFileSync(checker));
  const missing = recordRunner(root, copy)(done, 'gate', doneFiles());
  assert.equal(expectRecord(missing, 2).error.code, 'gate-unavailable');
});

test('standalone checkers agree on Validation table boundaries, escapes and keys', t => {
  const { root, skill } = installedExecute(t);
  const base = registeredTask(root);
  const original = base.match(/^\| Criteria \|[\s\S]*?^\| AC2 \| .*$/m)[0];
  const header = '| Criteria | Method |';
  const rule = '| :--- | ---: |';
  const rows = ['| AC1 | first |', '| AC2 | second |'];
  const table = [header, rule, ...rows].join('\n');
  // 두 파일을 각각 따로 복사한다. 이웃 스크립트나 개발 저장소가 없어도 실행할 수 있어야 한다.
  const standalone = name => {
    const file = path.join(root, 'tools', name, name);
    write(file, fs.readFileSync(path.join(skill, 'references', name)));
    return file;
  };
  const record = recordRunner(root, standalone('check-task-record.mjs'));
  const map = standalone('check-validation-map.mjs');
  const result = key => '  - 검증: ' + key + ' · 결과: pass · 근거: test.md · 예외: 없음';
  const pair = (input, { issue, row, keys = ['AC1', 'AC2'], mapIssue } = {}) => {
    const results = keys.map(result).join('\n');
    const task = swap(swap(base, original, input), /^- Validation Map:.*$/m,
      '- Validation Map:\n' + (mapIssue === 'failed-validation' ? results.replace('pass', 'fail') : results));
    const first = lineOf(task, '## Validation') + 2;
    const unsafeLine = issue === 'line-separator';
    for (const mode of ['registration', 'completion']) {
      const { run, folder } = record(task, mode);
      assert.equal(run.status, unsafeLine ? 2 : issue ? 1 : 0, input + '\n' + run.stdout);
      const verdict = JSON.parse(run.stdout);
      if (unsafeLine) assert.deepEqual(verdict.error, { code: issue, line: first + row, file: 'task.md' });
      else if (issue) assert(verdict.issues.some(i => i.code === issue && i.line === first + row), run.stdout);
      if (mode === 'registration') continue;
      const before = snapshot(folder);
      const checked = spawnSync(process.execPath, [map, path.join(folder, 'task.md')],
        { cwd: folder, encoding: 'utf8', timeout: 5000 });
      assert.deepEqual(snapshot(folder), before);
      const status = unsafeLine || issue === 'invalid-validation-table' ? 2 : issue || mapIssue ? 1 : 0;
      assert.equal(checked.status, status, input + '\n' + checked.stdout);
      const output = JSON.parse(checked.stdout);
      if (status === 2) assert(output.message.includes('줄 ' + (first + row) + ')'), checked.stdout);
      if (issue === 'duplicate-criteria') assert(output.issues.some(i => i.code === issue && i.line === first + row));
      if (mapIssue) assert.deepEqual(output.issues.map(i => i.code), [mapIssue]);
    }
  };
  pair(table);
  // 열 수가 다른 구분 행 때문에 직전 정상 AC를 둘째 표의 머리로 잘못 읽지 않는다.
  for (const tail of ['| --- |', '| --- | --- | --- |', '| --- | --- |']) {
    const bad = table + '\n' + tail;
    pair(bad, { issue: 'invalid-validation-table', row: 4 });
    const doc = swap(base, original, bad);
    expectRecord(record(doc, 'registration'), 1, [['invalid-validation-table', lineOf(doc, rows[1]) + 1]]);
  }
  for (const separator of ['\r', '\u2028', '\u2029']) {
    for (const [input, row] of [
      [table.replace('Method', 'Met' + separator + 'hod'), 0],
      [table.replace('---:', separator + '---:'), 1],
      [table.replace('first', 'first' + separator + 'part'), 2]
    ]) pair(input, { issue: 'line-separator', row });
  }
  const malformed = swap(base, original, table.replace(rows[0], '| AC1 |'));
  const brokenLine = lineOf(malformed, '| AC1 |');
  expectRecord(record(malformed, 'registration'), 1, [['invalid-validation-table', brokenLine]]);
  pair(table + '\n\n표 설명에만 쓰인 | 기호는 추가 표가 아니다.');
  pair(table.replace(rows[1], '| AC2 | ' + '\\'.repeat(20000) + '|'));
  pair(table, { keys: ['AC1'], mapIssue: 'missing-result' });
  pair(table, { mapIssue: 'failed-validation' });
  const suffixes = [header, rule, '| AC1a | a\\|b |', '| AC1b | c\\\\\\|d |', '| AC2 | backslashes\\\\|'].join('\n');
  pair(suffixes, { keys: ['AC1a', 'AC1b', 'AC2'] });
  pair('| Method | Criteria |\n' + rule + '\n| a\\\\| AC1 |\n| b | AC2 |');
  pair(table + '\n|  AC1  | extra |', { issue: 'duplicate-criteria', row: 4 });
  pair(suffixes + '\n| AC1a | extra |', { issue: 'duplicate-criteria', row: 5, keys: ['AC1a', 'AC1b', 'AC2'] });
  for (const [input, row] of [
    [table.replace(header, '| Criteria | Criteria |'), 0],
    [table.replace(header, 'Criteria | Method |'), 0],
    [table.replace(rule, '| - | -- |'), 1],
    [table.replace(rule, '| --- | ---'), 1],
    [table.replace(rule, '| --- |'), 1],
    [table.replace(rows[0], 'AC1 | first |'), 2],
    [table.replace(rows[0], '| AC1 | first'), 2],
    [table.replace(rows[0], '| AC1 | first \\|'), 2],
    [table.replace(rows[0], '| AC1 | first \\\\| extra |'), 2],
    [table.replace(rows[0], '| AC1 |'), 2],
    [table.replace(rows[0], '|   | first |'), 2],
    [table + '\n\n| AC3 | detached |', 5],
    [table + '\n\n| X | Notes |\n' + rule + '\n| y | other |', 5],
    [header + '\n' + rule, 0]
  ]) pair(input, { issue: 'invalid-validation-table', row });
});

test('completion validates the cited report, section and baseline criterion without echoing evidence', t => {
  const { root, skill } = installedExecute(t);
  const check = recordRunner(root, path.join(skill, 'references/check-task-record.mjs'));
  const marker = 'PRIVATE-MARKER';
  const base = swap(registeredTask(root), '## Goal\n', '## Goal\n\n실제 목표와 확인 내용\n');
  const validation = (evidence, baseline = false, key = 'AC1') => {
    const text = swap(base, '| AC1 | 명령 | 저장소 root | 통과 |',
      '| ' + key + ' | 명령 | 저장소 root | ' + (baseline ? '기준선 HEAD 대비 새 실패 0' : '통과') + ' |');
    return swap(text, /^- Validation Map:.*$/m, '- Validation Map:\n  - 검증: ' + key +
      ' · 결과: pass · 근거: ' + evidence + ' · 예외: 없음\n  - 검증: AC2 · 결과: pass · 근거: Completion Check · 예외: 없음');
  };
  const link = anchor => '[보고](./test.md' + anchor + ')';
  const citation = (doc, body, reason) => {
    const reports = body === null ? {} : { 'test.md': body };
    const observation = check(doc, 'completion', reports);
    assert(!observation.run.stdout.includes(marker));
    expectRecord(observation, reason ? 1 : 0,
      reason ? [['missing-evidence', lineOf(doc, '  - 검증: AC1'), reason]] : []);
  };
  const valid = '# 결과\n\n## 시험 기록\n첫 결과\n## 시험 기록\n두 번째 결과\n';
  const encoded = '#' + encodeURIComponent('시험-기록-1');
  citation(validation(link(encoded)), valid);
  citation(validation(link('#시험-기록-2')), valid, 'missing-section');
  citation(validation(link('#시험-기록-1')), valid.replace('두 번째 결과', '<!-- 숨김 -->\n## 다른 절\n결과'), 'empty-section');
  citation(validation(link('#누락') + ', ' + link(encoded)), valid, 'missing-section');
  citation(validation(link('#가짜')), valid + '\n~~~\n## 가짜\n출력\n~~~\n', 'missing-section');
  citation(validation(link('')), null, 'missing-file');
  const template = read(sourceAt(root, 'memory-execute/references/templates.md'))
    .split('## Stage Report\n')[1].split('```markdown\n')[1].split('\n```')[0];
  assert(template.includes('### Baseline Comparison'));
  citation(validation(link('')), template, 'empty-report');

  for (const body of ['', '  \n', '# 제목\n', '## Details\n{실행 내역}\n', '## Evidence\n- Result: {결과}\n']) {
    citation(validation(link('')), body, 'empty-report');
  }
  citation(validation('[위치](#goal)'), null);
  citation(validation('[위치](./task.md#goal)'), null);
  citation(validation('[위치](#없는-절)'), null, 'missing-section');
  citation(validation('[외부](https://invalid.example/' + marker + ')'), null, 'missing-location');
  citation(validation('[보고](./' + marker + '.md?query=' + marker + '#fragment)'), null, 'not-report');
  const plain = validation('수기 검증 기록 중 첫 번째 항목');
  const manual = check(plain, 'completion');
  assert.equal(manual.run.status, 0);
  assert.deepEqual(JSON.parse(manual.run.stdout).warnings, [{ code: 'manual-evidence', line: lineOf(plain, '  - 검증: AC1') }]);

  const baseline = '## Baseline Comparison\n- Criteria: AC1\n- 새 실패: 0\n';
  const target = validation(link('#baseline-comparison'), true);
  citation(target, baseline);
  citation(target, baseline.replace('AC1', 'AC10'), 'baseline-criteria');
  citation(target, baseline.replace('AC1', 'AC2') + baseline, 'baseline-criteria');
  citation(validation(link('#baseline-comparison-1'), true), baseline.replace('AC1', 'AC2') + baseline);
  citation(validation(link('#baseline-comparison'), true, 'AC1a'), baseline, 'baseline-criteria');
  citation(validation(link(''), true), baseline, 'baseline-criteria');
  citation(validation('Completion Check', true), baseline, 'baseline-criteria');
  citation(target, baseline.replace('새 실패: 0', '새 실패: {건수}'), 'empty-section');
  citation(target, baseline.replace('- Criteria: AC1', '~~~\n- Criteria: AC1\n~~~'), 'baseline-criteria');

  const head = '## Baseline Comparison\n- Criteria: AC1\n';
  const emptyTable = '| Command | Result |\n| --- | --- |\n';
  citation(target, head + emptyTable, 'empty-section');
  citation(target, head + emptyTable + '| check | 0 |\n');
  citation(target, head + '- 새 실패: ' + '\x60{건수}\x60\n', 'empty-section');
  for (const next of ['- Criteria: AC2', '  - Criteria: AC2', '* Criteria: AC2', '- **Criteria**: AC2']) {
    citation(target, head + next + '\n- 새 실패: 0\n', 'baseline-criteria');
  }
  citation(target, baseline + '  - Criteria: AC2\n- 새 실패: 1\n');
  // 강조나 필드 구분자가 있어도 양식만 있는 본문은 완료 근거가 아니다.
  for (const value of pendingEvidence) {
    citation(validation(value), null, 'missing-location');
    citation(validation(link('#결과')), '## 결과\n' + value + '\n', 'empty-section');
    citation(target, head + '- ' + value + '\n', 'empty-section');
    citation(target, head + '- 새 실패: ' + value + '\n', 'empty-section');
  }
  citation(target, head + '- 새 실패: 0건 (TODO 항목도 확인함)\n');

  // Unicode 소문자 변환 결과와 원래 경로를 별도 파일로 구분한다.
  const dotted = '\u0130.md', decomposed = 'i\u0307.md';
  const quoted = swap(base, '| test | 필수 |', '| custom | 필수 | 검사 | passed | [인용](./' + dotted + '#결과) |\n| test | 필수 |');
  const validReport = '## 결과\n정상 실행\n';
  const wrongReport = '## 다른 절\n별도 증거\n';
  const wrongName = { [decomposed]: validReport };
  const row = lineOf(quoted, '| custom |');
  expectRecord(check(quoted, 'completion', wrongName), 1, [['missing-evidence', row, 'missing-file']]);
  expectRecord(check(quoted, 'completion', { ...wrongName, [dotted]: wrongReport }), 1,
    [['missing-evidence', row, 'missing-section']]);
  expectRecord(check(quoted, 'completion', { [decomposed]: wrongReport, [dotted]: validReport }), 0);
  const both = swap(quoted, '[인용]', '[별도](./' + decomposed + '#결과) · [인용]');
  expectRecord(check(both, 'completion', { [decomposed]: validReport, [dotted]: wrongReport }), 1,
    [['missing-evidence', row, 'missing-section']]);
  if (process.platform === 'win32') {
    citation(validation('[목표](./TASK.md#goal)'), null);
    citation(validation('[작업](./TASK.md)'), null, 'missing-section');
    citation(validation('[비교](./TEST.md#baseline-comparison)', true), baseline);
  }
  // 서로 다른 보고서를 반복 참조해도 결과는 각 절에 한정한다.
  const group = Array.from({ length: 32 }, (_, index) => 'stage-' + index);
  const many = swap(base, '| test | 필수 |', group.map(stage =>
    '| ' + stage + ' | 필수 | 시험 | passed | [기록](./' + stage + '.md#결과) |').join('\n') + '\n| test | 필수 |');
  expectRecord(check(many, 'completion', Object.fromEntries(group.map(name => [
    name + '.md', '## 결과\n비교 완료\n' + '### 관찰\n확인\n'.repeat(100),
  ]))), 0);

  // 인용된 보고서 하드 링크는 본문을 읽기 전에 거부한다.
  const source = path.join(root, 'other-report.md');
  write(source, marker);
  const hardLink = check(target, 'completion', {}, {
    prepare: folder => fs.linkSync(source, path.join(folder, 'test.md')),
  });
  assert.deepEqual(expectRecord(hardLink, 2).error,
    { code: 'hard-link', file: 'task.md', line: lineOf(target, '  - 검증: AC1') });
  assert(!hardLink.run.stdout.includes(marker));

  const custom = swap(validation('[참조](./custom.md#확인)'), '| test | 필수 |',
    '| custom | 필수 | 직접 검증 | passed | [기록](./custom.md) |\n| test | 필수 |');
  expectRecord(check(custom, 'completion', { 'custom.md': '## 확인\n직접 확인 결과\n' }), 0);

  for (const [content, code] of [[Buffer.from([0xff]), 'invalid-utf8'], ['x'.repeat(2 * 1024 * 1024 + 1), 'too-large']]) {
    const data = { 'test.md': content };
    expectRecord(check(target, 'registration', data), 0);
    assert.deepEqual(expectRecord(check(target, 'completion', data), 2).error,
      { code, file: 'task.md', line: lineOf(target, '  - 검증: AC1') });
  }
});

test('decision references at registration validate labels and anchors without opening a decision file', t => {
  const root = fixture(t);
  const checker = path.join(root, 'standalone', 'check-task-record.mjs');
  write(checker, fs.readFileSync(sourceAt(root, 'memory-execute/references/check-task-record.mjs')));
  const check = recordRunner(root, checker);
  const task = registeredTask(root);
  const id = '2026-12-01-demo';
  const file = '../../../../decisions/' + id + '.md';
  const title = 'd01-첫-결정';
  const link = (name, to) => '[' + name + '](' + to + ')';
  const name = id + ' D01';
  const valid = link(name, file + '#' + title);
  const source = text => swap(task, /^- Source: .*$/m, '- Source: ' + text);
  const summary = text => swap(task, '## Decision Summary\n', '## Decision Summary\n\n- ' + text + '\n');
  const good = [
    source(link('D01', 'D:/notes/docs/decisions/example.md#d01-제목')),
    source(link('참고', 'D:/repo/.memory/decisions/' + id + '.md')),
    summary(link('참고', 'file:///D:/repo/.memory/decisions/' + id + '.md')),
    source(link('D01', '//example.invalid/.memory/decisions/help.md#d01-제목')),
    source(valid + '·92행'), source(valid + ',38파일'), summary(valid + '·24바이트'),
    summary(valid + '·10사례'), summary(valid + '· 30번 실행'),
    source(valid + '·100개'), summary(valid + ',373개'), source(valid + '~30.5초'),
    source(valid + '·2026.12.30'), source(valid + '·30일'), source(valid + '~31%'),
    source(link('D01', 'https://example.invalid/.memory/decisions/demo.md#d01-제목')),
    source(link('D01', '../../../docs/decisions/demo.md#d01-제목')),
    source(valid + ' — 100개 이하'), source(valid + ' · 2026.12.30 사용자 요청'),
    source(valid + ', 2026년 12월'), source(valid + ', D01의 보장을 따른다'),
    source(link(name + ' – D01의 보장', file + '#' + title)), source(valid + '~01'),
    summary(link(name + ' — 30초 제한', file + '#' + title)), summary(valid + ' (D17 대체)'),
    source(link(id + ' __D01__', file + '#' + title)), source(valid + '의 D01'),
    summary('[일반\n문서](../../../docs/decisions/item.md)'),
    summary(link(id + ' `D01`', file + '#' + title)), source(valid + ' · 2026-12-30 사용자 요청'),
    source(link(id, file) + ' 참고. D01은 예시다.'), source(link(name, file + '#' + title + ' "설명"')),
    source(valid), source('\n  - ' + valid), summary(valid), source(link(name, file + '#' + encodeURIComponent(title))),
    summary(valid + ' · ' + link(id + ' D02', file + '#d02-다른-결정')), source(link('참고 자료', file)),
    source(link('D01', '../wiki/demo.md#d01')), source(link('기사', 'https://example.invalid/decisions/demo.md#d01')),
    summary('사용자 요청으로 충분하다. D01은 예시다.'),
    summary('결정 문법\n~~~\n' + link(name, file) + '\n~~~\n<!-- ' + link(name, file) + ' -->'), summary('`' + link(name, file) + '`'),
    // 파일을 열어야 구별할 수 있는 없는 제목은 등록 담당과 인계 단계가 확인한다.
    source(link(name, file + '#d01-없는-제목'))];
  for (const text of good) expectRecord(check(text, 'registration'), 0);
  const invalid = [
    ...['~03을 따른다', '·02의 규칙', '~03.', ',02', ', D01~03을'].map(tail => [valid + tail, 'multiple']),
    ...['~03의 선택', '–03', '-03', '/02'].map(tail => [link(name + tail, file + '#' + title), 'multiple']),
    [link('D01', 'D:/repo/.memory/decisions/' + id + '.md#' + title), 'path'],
    [link('D01', 'D:/repo name/.memory/decisions/' + id + '.md#' + title), 'target'],
    [link('D01', 'file:.memory/decisions/' + id + '.md#' + title), 'path'],
    [link('D01', 'c:\\repo\\.memory\\decisions\\' + id + '.md#' + title), 'path'],
    [link('D01', 'file:///D:/repo/.memory/decisions/' + id + '.md#' + title), 'path'],
    [link('D01', 'FILE:///D:/repo%20name/.memory/decisions/' + id + '.md#' + title), 'path'],
    [link('D01', '<D:/repo name/.memory/decisions/' + id + '.md#' + title + '>'), 'path'],
    [valid + '~03번', 'multiple'], [valid + '·02번의 기준', 'multiple'],
    [link(name + '·02번', file + '#' + title), 'multiple'],
    [link('D01', '/.memory/decisions/' + id + '.md#' + title), 'path'],
    ['[필수](' + link('D01', file + '#' + title) + ')', 'target'],
    ['D01 ' + link(id, file), 'anchor'], [link(id, file) + '의 D01', 'anchor'], [link(id, file) + '(D01)', 'anchor'],
    [link(id, file) + ': D01', 'anchor'], ['**' + link(id, file) + '**의 **D01**', 'anchor'],
    ['[필수](근거 ' + valid + ')', 'target'], ['[필수](근거 ' + link('D01', file + '#' + title) + ')', 'target'],
    [link(id, file) + ' `D01`', 'anchor'], [valid + '과 D02', 'multiple'],
    [link(id, file) + ' D01', 'anchor'], [valid + '·D02', 'multiple'], [valid + '~03', 'multiple'],
    [link(name + '~03', file + '#' + title), 'multiple'], [link(name + '·02', file + '#' + title), 'multiple'],
    [link('`' + name + '`', file), 'anchor'], [link(name, file + '#' + title + ' 꼬리 글'), 'target'],
    [link('D01', '../../../decisions/' + id + '.md#' + title), 'path'],
    [link('D02', './' + file + '#' + title), 'path'], ['[열림](이전 ' + link('D01', file + '#' + title), 'target'],
    [link(name, file), 'anchor'], [link(name, file + '#'), 'anchor'],
    [link(name + '·D02', file + '#' + title), 'multiple'], [link('D01', file + '#' + title), 'label'],
    [link('결정', file + '#' + title), 'label'], [link(id + ' D02', file + '#' + title), 'number'],
    [link(name, file.replace('demo', 'other') + '#' + title), 'path'],
    [link(name, '../../../../decisions/%2e%2e/wiki/demo.md#' + title), 'path'],
    [link(name, file + '#d01-%E0%A4%A'), 'target'], [name, 'target'],
  ];
  for (const [ref, reason] of invalid) {
    const text = summary(ref);
    expectRecord(check(text, 'registration'), 1, [['invalid-decision-link', lineOf(text, '- ' + ref), reason]]);
  }
  for (const make of [source, summary]) {
    const continued = make('[D01](\n' + file + '#' + title + ')');
    expectRecord(check(continued, 'registration'), 1, [['invalid-decision-link', lineOf(continued, '[D01]('), 'target']]);
    const split = make(link(id + '\nD01', file + '#' + title));
    expectRecord(check(split, 'registration'), 1, [['invalid-decision-link', lineOf(split, 'D01]('), 'target']]);
  }
  const nested = source('\n  - ' + link(name, file));
  expectRecord(check(nested, 'registration'), 1, [['invalid-decision-link', lineOf(nested, '  - ' + link(name, file)), 'anchor']]);
  expectRecord(check(nested, 'completion'), 0);
  assert.deepEqual(fs.readdirSync(path.dirname(checker)), ['check-task-record.mjs']);
});

/** 다른 보고서·모듈 없이 검사 파일 하나만 복사해 선행 선언을 대조한다. */
test('standalone task record checker warns by line about dependency declarations only at registration', t => {
  const root = fixture(t);
  const checker = path.join(root, 'standalone', 'check-task-record.mjs');
  write(checker, fs.readFileSync(sourceAt(root, 'memory-execute/references/check-task-record.mjs')));
  const check = recordRunner(root, checker);
  const base = registeredTask(root);
  const withDependencies = lines => swap(base, /^## Dependencies\n[\s\S]*?(?=^## Constraints$)/m,
    '## Dependencies\n\n' + lines.join('\n') + '\n\n');
  const first = '[P02-T08](../T08-api/task.md)';
  const second = '[P02-T10](../T10-data/task.md)';
  const last = '[P02-T12](../T12-next/task.md)';
  const valid = [
    '    실행 순서: T99',
    '- ' + first + ' — 응답 형식이 필요하다.',
    '- ' + first + '·' + second + ' — 두 선행의 결과를 사용한다.',
    '- **' + first + '** 및 __' + second + '__',
    '- *[P02-T02][api]*, **[T04]**',
    '- ' + first + ' — **순차 실행의 기준**',
    '- [T12 실행 순서: 검사](<../T12-next/task.md> "T12")',
    '- [P02-T02][api] 및 [t03][]·[T04]',
    '[t03]: ../T03-check/task.md',
    '- 실행 순서를 검증한 결과가 필요하다.',
    '- [P01-T02](../T02-run/task.md) — 먼저 실행할 규칙을 정의한 API',
    '- [P01-T02](../T02-run/task.md) — 순차 실행의 기준',
    '- [P01-T02](../T02-run/task.md) — 실행 순서',
    '- [P01-T02](../T02-run/task.md "설명 (새): P01-T02")',
    '- [P01-T02](../T02-run/task.md "예시 ) T03")',
    '- [P01-T02](../T02-run/task.md) — 커밋 순서: 입력 데이터',
    '- START01 T123x _T08 x-P02-T08 P02-T01_name',
    '<!-- 실행 순서: T13 -->',
    '<!--', 'T14', '-->',
    '```md', '## Scope', '- T15를 먼저 진행한다.', '```',
    '~~~', '- [T16] 뒤에 실행한다.', '~~~',
  ];
  const examples = lines => swap(withDependencies(lines), '## Goal\n',
    '## Goal\n\n실행 순서: T20\n[API]: ../T02-api/task.md\n') + '\n[T04]: ../T04-schema/task.md\n- T21\n';
  for (const lines of [['- []'], ['- 없음'], ['none'], ['- ' + first], [first, second], valid]) {
    expectRecord(check(examples(lines), 'registration'), 0);
  }

  const mixed = [
    '- 실행 순서: ' + second + ' 뒤, ' + last + ' 앞에 직렬로 실행한다. P02-T09·T10과 겹친다.',
    '- 실행 순서: ' + second + '·' + last,
    '- ' + last + ' 앞에 실행한다.',
    '- ' + first + ' 뒤에 직렬로 진행한다.',
    '- ' + first + ' → ' + second,
    '- ' + second + ' **→** ' + last,
    '- ' + first + ' **실행 후** ' + second,
    '- **' + first + '** -> __' + second + '__',
    '- **[P02-T02][api]** *다음에* __[T04]__',
    '- ' + first + ' __실행__ **후** ' + last,
    '- ' + first + ' __실행__ **후** ' + second + ' **→** ' + last,
    '- [P02-T02][api] -> [T04]',
    '- **후속 Task**: ' + last,
    '### 실행 순서',
    '- 순서: ' + first,
    '- 실행 순서 ' + second + ' 다음에 ' + last,
    '- ' + first + ' 다음에 진행한다.',
    '- ' + first + ' 후에 실행한다.',
    '- ' + last + ' 전에 실행한다.',
    '- ' + second + ' 뒤, ' + last + ' 앞',
    '- ' + second + ' 실행 후 ' + last + ' 실행',
    '- Execution order: ' + last,
    '- ' + first + ' — P02-T08의 결과와 T12를 비교한다.',
    '- ' + first + ' — t03과 대조한다.',
    '- `T09`',
    '- [T19] 정의가 없다.',
    '- p02-t123',
    '[T31]: ../T31-extra/task.md T32',
  ];
  const text = examples([...valid, ...mixed]).replaceAll('\n', '\r\n');
  const expected = mixed.map(line => ({ code: 'dependency-declaration', line: lineOf(text, line) }));
  const registered = check(text, 'registration');
  assert.equal(registered.run.status, 0);
  assert.deepEqual(JSON.parse(registered.run.stdout), { status: 'passed', mode: 'registration', issues: [], warnings: expected });
  expectRecord(check(text, 'completion'), 0);

  // 독립적인 기존 오류의 줄과 종료값은 유지한다.
  const invalid = swap(text, '- Blueprint Revision: 1', '- Blueprint Revision: 0');
  const failure = check(invalid, 'registration');
  assert.equal(failure.run.status, 1);
  assert.deepEqual(JSON.parse(failure.run.stdout), { status: 'issues', mode: 'registration',
    issues: [{ code: 'invalid-metadata', line: lineOf(invalid, '- Blueprint Revision: 0'), value: 'Blueprint Revision' }], warnings: expected });
  const completed = doneTask(examples(mixed));
  expectRecord(check(completed, 'completion', doneFiles()), 0);
  assert.deepEqual(fs.readdirSync(path.dirname(checker)), ['check-task-record.mjs']);
});

test('installed task record checker reports registration and completion issues by line', async t => {
  const { root, skill } = installedExecute(t);
  const guide = path.join(skill, 'references/commit-check.md');
  assert.match(read(guide), /\[검사기\]\(check-task-record\.mjs\)/);
  const checker = path.join(skill, 'references/check-task-record.mjs');
  assert.deepEqual(fs.readFileSync(checker), fs.readFileSync(sourceAt(root, 'memory-execute/references/check-task-record.mjs')));
  const check = recordRunner(root, checker);
  const base = registeredTask(root);

  // 템플릿을 채운 기록은 두 모드 모두 통과한다.
  expectRecord(check(base, 'registration'), 0);
  expectRecord(check(base, 'completion'), 0);

  // C99: 제목 누락(줄은 다음 제목), Validation 행이 없는 AC. 펜스 안 제목은 제목이 아니다.
  let text = swap(swap(base, '## Scope\n', ''), '- [ ] AC2. ', '- [ ] AC3. 추가 조건\n- [ ] AC2. ');
  expectRecord(check(text, 'registration'), 1, [['missing-section', lineOf(text, '## Dependencies'), '## Scope'],
    ['ac-without-validation', lineOf(text, '- [ ] AC3.'), 'AC3']]);
  text = swap(base, '## Scope\n', '```text\n## Scope\n```\n');
  expectRecord(check(text, 'registration'), 1, [['missing-section', lineOf(text, '## Dependencies'), '## Scope']]);
  text = swap(base, '## Decision Summary\n', '## Goal\n\n## Decision Summary\n');
  expectRecord(check(text, 'registration'), 1, [['missing-section', linesOf(text, '## Goal')[1], '## Goal 중복']]);
  text = base.replace('## Goal\n', '## TEMP\n').replace('## Decision Summary\n', '## Goal\n').replace('## TEMP\n', '## Decision Summary\n');
  expectRecord(check(text, 'registration'), 1, [['missing-section', lineOf(text, '## Decision Summary'), '## Decision Summary 순서']]);
  text = swap(base, '### Must Not\n', '');
  expectRecord(check(text, 'registration'), 1, [['missing-section', lineOf(text, '### Ask First'), '### Must Not']]);
  expectRecord(check(swap(swap(base, '## Bug Investigation\n', ''), '### Ask First\n', ''), 'registration'), 0);

  // Metadata 키와 값
  const metadataCase = (from, to, key, needle = to.split('\n').at(-1)) => {
    const changed = swap(base, from, to);
    expectRecord(check(changed, 'registration'), 1, [['invalid-metadata', lineOf(changed, needle), key]]);
  };
  metadataCase('- Plan ID: 2026-12-10-feature', '- Plan ID: feature', 'Plan ID');
  metadataCase('- Phase ID: P01-phase', '- Phase ID: P1-phase', 'Phase ID');
  metadataCase('- Task ID: P01-T01', '- Task ID: P01-T1', 'Task ID');
  metadataCase('- Task ID: P01-T01\n', '', 'Task ID', '## Metadata');
  metadataCase('- Blueprint Revision: 1', '- Blueprint Revision: 0', 'Blueprint Revision');
  metadataCase('- Commit Policy: auto', '- Commit Policy: always', 'Commit Policy');
  metadataCase(/^- Type: .*$/m, '- Type: 기능\n- Type: 문서', 'Type');
  metadataCase(/^- Source: .*$/m, '- Source:', 'Source');
  expectRecord(check(swap(base, /^- Source: .*$/m, '- Source:\n  - [결정](../decision.md)'), 'registration'), 0);

  // 상태 칸은 enum 값 하나다. 수식어나 괄호 설명도 enum 밖이다.
  for (const value of ['complete', 'done(제한)', 'done (부분)']) {
    text = swap(base, '## Status: pending', '## Status: ' + value);
    expectRecord(check(text, 'registration'), 1, [['invalid-enum', lineOf(text, '## Status:'), 'Status']]);
  }

  // AC ID와 Validation 행
  text = swap(base, '- [ ] AC2. ', '- [ ] 2. ');
  expectRecord(check(text, 'registration'), 1, [['ac-id', lineOf(text, '- [ ] 2.')]]);
  text = swap(base, '- [ ] AC2. ', '- AC2. ');
  expectRecord(check(text, 'registration'), 1, [['ac-id', lineOf(text, '- AC2.')]]);
  text = swap(base, '- [ ] AC2. ', '- [x] AC1. ');
  expectRecord(check(text, 'registration'), 1, [['ac-id', lineOf(text, '- [x] AC1.'), 'AC1']]);
  text = base.replace(/^- \[ \] AC[12]\. .*\n/gm, '');
  expectRecord(check(text, 'registration'), 1, [['ac-id', lineOf(text, '## Acceptance Criteria')]]);
  expectRecord(check(swap(base, '| AC2 | 명령', '| AC2a | 명령'), 'registration'), 0);
  expectRecord(check(swap(base, '- [ ] AC2. ', '  - AC1의 세부 조건\n- [ ] AC2. '), 'registration'), 0);
  text = swap(base, '| AC2 | 명령', '| AC20 | 명령');
  expectRecord(check(text, 'registration'), 1, [['ac-without-validation', lineOf(text, '- [ ] AC2.'), 'AC2']]);

  // Workflow 표
  const header = '| Stage | Applicability | Reason / Trigger | Status | Evidence |';
  text = swap(base, header, '| Stage | Applicability | Reason | Status | Evidence |');
  expectRecord(check(text, 'registration'), 1, [['workflow-row', lineOf(text, '| Stage |'), '열']]);
  text = swap(base, /^\| review \| .*\n/m, '');
  expectRecord(check(text, 'registration'), 1, [['workflow-row', lineOf(text, header), 'review']]);
  text = swap(base, /^(\| test \| .*\n)/m, '$1$1');
  expectRecord(check(text, 'registration'), 1, [['workflow-row', linesOf(text, '| test |')[1], 'test 중복']]);
  text = swap(base, /^(\| implementation \| .*\n)(\| review \| .*\n)/m, '$2$1');
  expectRecord(check(text, 'registration'), 1, [['workflow-row', lineOf(text, '| implementation |'), 'implementation 순서']]);
  text = swap(base, /^(\| commit \| )/m, '| Deploy | 필수 | 배포 | pending | 수행 시 deploy.md |\n$1');
  expectRecord(check(text, 'registration'), 1, [['workflow-row', lineOf(text, '| Deploy |'), 'Deploy']]);
  text = swap(base, /^(\| commit \| )/m, '| deploy | 필수 | 표준 단계로 담을 수 없는 배포 | pending | 수행 시 deploy.md |\n$1');
  expectRecord(check(swap(text, '- Resume Stage: reference', '- Resume Stage: deploy'), 'registration'), 0);
  expectRecord(check(swap(base, '- Resume Stage: reference', '- Resume Stage: deploy'), 'registration'), 1,
    [['invalid-enum', lineOf(base, '- Resume Stage:'), 'Resume Stage']]);
  for (const reason of ['없음', '-', '']) {
    text = swap(base, /^\| refactor \| .*$/m, '| refactor | 해당 없음 | ' + reason + ' | skipped | 없음 |');
    expectRecord(check(text, 'registration'), 1, [['workflow-row', lineOf(text, '| refactor |'), 'refactor']]);
  }
  text = swap(base, /^\| refactor \| 필수 \|/m, '| refactor | 필요 |');
  expectRecord(check(text, 'registration'), 1, [['invalid-enum', lineOf(text, '| refactor |'), 'refactor Applicability']]);
  text = swap(base, /^(\| review \| 필수 \| [^|]* \| )pending/m, '$1passed (부분)');
  expectRecord(check(text, 'registration'), 1, [['invalid-enum', lineOf(text, '| review |'), 'review Status']]);
  text = swap(base, /^\| Stage \|[\s\S]*?^\| commit \| .*\n/m, '단계 표 없음\n');
  expectRecord(check(text, 'registration'), 1, [['workflow-row', lineOf(text, '## Workflow'), '표']]);

  // Progress의 상태 칸
  text = swap(base, '- Commit Status: pending', '- Commit Status: none');
  expectRecord(check(text, 'registration'), 1, [['invalid-enum', lineOf(text, '- Commit Status:'), 'Commit Status']]);
  text = swap(base, '- Commit Status: pending', '- Commit Status: pending {pending / prepared}');
  expectRecord(check(text, 'registration'), 1, [['invalid-enum', lineOf(text, '- Commit Status:'), 'Commit Status']]);
  text = swap(base, '- Resume Stage: reference', '- Resume Stage: done');
  expectRecord(check(text, 'registration'), 1, [['invalid-enum', lineOf(text, '- Resume Stage:'), 'Resume Stage']]);

  // 숨은 내용: 인라인 코드 안의 표기와 줄 맨 앞의 주석은 글이다(코드를 닫는 백틱 앞의 백슬래시도 글).
  // 그 밖의 HTML 태그·주석·자동 링크, 닫히지 않은 펜스, 줄 끝이 아닌 CR·U+2028·U+2029는 입력 오류이고 그 줄을 낸다.
  expectRecord(check(swap(base, '## Decision Summary\n', '주석 표기 `<!--`와 ``a ` <!-- b``는 설명이다. 경로 `C:\\temp\\`와 `<!--`도 글이다.\n\n' +
    '`<!--`는 [규약](./rules.md)에 있다.\n\n<!-- 메모 -->\n\n<!--\n여러 줄 메모\n-->\n\n## Decision Summary\n'), 'registration'), 0);
  // 정보 문자열에 백틱이 있는 줄은 펜스가 아니라서 뒤의 제목이 보인다.
  expectRecord(check(swap(base, '## Scope\n', '```a`b\n## Scope\n'), 'registration'), 0);
  const nbsp = String.fromCharCode(0xa0);
  const lineSeparator = String.fromCharCode(0x2028);
  for (const [added, code] of [['본문 <!-- 숨김 --> 끝\n', 'html-block'], ['<details>\n\n숨김\n\n</details>\n', 'html-block'],
    ['`열린 코드 <!-- 숨김 -->\n', 'html-block'], ['- <details>\n', 'html-block'], ['> <div hidden>\n', 'html-block'],
    ['보이는 글 <span hidden>숨김</span>\n', 'html-block'], ['자동 링크 <https://example.invalid>\n', 'html-block'],
    ['이스케이프 \\`<!-- 숨김 -->\\` 끝\n', 'html-block'], ['<!-- 메모 --> 보이는 글\n', 'html-block'],
    ['```text\n열린 펜스\n', 'unclosed-block'], ['```text\n펜스\n```' + nbsp + '\n', 'unclosed-block'], ['<!-- 열린 주석\n', 'unclosed-block'],
    ['줄 안의 CR\r끝\n', 'line-separator'], ['줄 안의 구분' + lineSeparator + '끝\n', 'line-separator']]) {
    const result = expectRecord(check(swap(base, '## Decision Summary\n', added + '\n## Decision Summary\n'), 'registration'), 2);
    assert.deepEqual(result.error, { code, file: 'task.md', line: lineOf(base, '## Decision Summary') }, JSON.stringify(added));
  }

  // 같은 필드·표가 두 번 있으면 둘째를 알린다. 다른 글머리표나 1~3칸 들여쓴 같은 키 줄도 센다.
  text = swap(base, '- Commit Status: pending', '- Commit Status: pending\n* Commit Status: committed');
  expectRecord(check(text, 'registration'), 1, [['invalid-enum', lineOf(text, '* Commit Status:'), 'Commit Status 중복']]);
  text = swap(base, '- Resume Stage: reference', ' - Resume Stage: reference');
  expectRecord(check(text, 'registration'), 1, [['invalid-enum', lineOf(text, ' - Resume Stage:'), 'Resume Stage']]);
  text = swap(base, '- Type: ', '+ Type: 문서\n- Type: ');
  expectRecord(check(text, 'registration'), 1, [['invalid-metadata', lineOf(text, '- Type:'), 'Type']]);
  const workflowTable = base.match(/^\| Stage \| Applicability \|[\s\S]*?^\| commit \| .*\n/m)[0];
  text = swap(base, workflowTable, workflowTable + '\n' + workflowTable);
  expectRecord(check(text, 'registration'), 1, [['workflow-row', linesOf(text, '| Stage | Applicability |')[1], '표 중복']]);
  const validationTable = base.match(/^\| Criteria \|[\s\S]*?^\| AC2 \| .*\n/m)[0];
  text = swap(base, validationTable, validationTable + '\n' + validationTable);
  const secondHeader = linesOf(text, '| Criteria |')[1];
  expectRecord(check(text, 'registration'), 1, [['ac-without-validation', secondHeader, '표 중복'], ['invalid-validation-table', secondHeader]]);
  // 표 칸: 바로 앞이 백슬래시인 파이프는 칸을 나누지 않는다. 탭으로 4칸 이상 들여쓴 줄은 표 행이 아니다.
  text = swap(swap(base, '- [ ] AC2. ', '- [ ] AC9. 들여쓴 행만 있음\n- [ ] AC2. '), validationTable, validationTable + ' \t| AC9 | 명령 | 저장소 root | 통과 |\n');
  expectRecord(check(text, 'registration'), 1, [['ac-without-validation', lineOf(text, '- [ ] AC9.'), 'AC9']]);

  // 완료 기록
  const done = doneTask(base);
  expectRecord(check(done, 'completion', doneFiles()), 0);
  expectRecord(check(done, 'registration', doneFiles()), 0);

  // C100: done인데 필요 시 단계가 pending. registration은 done 조건을 보지 않는다.
  text = swap(done, '| guide-update | 필요 시 | 공유 안내 영향 | skipped | 영향 없음 |', '| guide-update | 필요 시 | 공유 안내 영향 | pending | 수행 시 guide-update.md |');
  expectRecord(check(text, 'completion', doneFiles()), 1, [['incomplete-at-done', lineOf(text, '| guide-update |'), 'guide-update']]);
  expectRecord(check(text, 'registration', doneFiles()), 0);
  text = swap(done, '| test | 필수 | 완료 조건 검증 | passed | [테스트](./test.md) |', '| test | 필수 | 완료 조건 검증 | skipped | 생략 |');
  expectRecord(check(text, 'completion', doneFiles()), 1, [['incomplete-at-done', lineOf(text, '| test |'), 'test']]);
  text = swap(done, '- Verdict: ready', '- Verdict: blocked');
  expectRecord(check(text, 'completion', doneFiles()), 1, [['incomplete-at-done', lineOf(text, '- Verdict:'), 'Verdict']]);
  text = swap(done, '- Verdict: ready', '- Verdict: done');
  expectRecord(check(text, 'completion', doneFiles()), 1, [['invalid-enum', lineOf(text, '- Verdict:'), 'Verdict']]);
  expectRecord(check(text, 'registration', doneFiles()), 0);
  text = swap(done, '- Commit Status: committed', '- Commit Status: prepared');
  expectRecord(check(text, 'completion', doneFiles()), 1, [['incomplete-at-done', lineOf(text, '- Commit Status:'), 'Commit Status']]);
  // 뒤에 같은 필드가 하나 더 있으면 어느 값도 쓰지 않고 중복을 알린다.
  text = swap(done, '- Verdict: ready', '- Verdict: ready\n* Verdict: blocked');
  expectRecord(check(text, 'completion', doneFiles()), 1, [['invalid-enum', lineOf(text, '* Verdict:'), 'Verdict 중복']]);
  text = swap(done, '- Staging: 명시 후보 3개', '- Staging: 명시 후보 3개\n- Staging: 아직 수행하지 않음');
  expectRecord(check(text, 'completion', doneFiles()), 1, [['missing-cleanup-record', linesOf(text, '- Staging:')[1], 'Staging 중복']]);
  // 바로 앞이 백슬래시인 파이프는 칸을 나누지 않아 행이 다섯 칸으로 남는다.
  expectRecord(check(swap(done, '[구현](./implementation.md) |', '[구현](./implementation.md) a\\\\|b |'), 'completion', doneFiles()), 0);

  // passed 행의 근거 위치. 폴더 밖 링크와 URL은 근거로 세지 않는다.
  const evidenceCase = (row, evidence, expected, files = doneFiles()) => {
    const changed = swap(done, new RegExp('^(\\| ' + row + ' \\| [^|]* \\| [^|]* \\| passed \\| ).*$', 'm'), '$1' + evidence + ' |');
    expectRecord(check(changed, 'completion', files), expected.length ? 1 : 0,
      expected.map(value => ['missing-evidence', lineOf(changed, '| ' + row + ' |'), value]));
  };
  evidenceCase('test', '[테스트](./missing.md)', ['missing-file']);
  evidenceCase('test', '[테스트](./missing.md) · [테스트](./test.md)', ['missing-file']);
  write(path.join(root, 'records/T999-other/test.md'), '# 다른 Task\n');
  const outsideTask = swap(done, '[테스트](./test.md)', '[다른 Task](../T999-other/test.md)');
  assert.deepEqual(expectRecord(check(outsideTask, 'completion', doneFiles()), 2).error,
    { code: 'unsafe-path', file: 'task.md', line: lineOf(done, '| test |') });
  evidenceCase('test', '[검증](./test.md#없는-절)', ['missing-section']);
  evidenceCase('test', '[검증](./test.md#실행)', [], doneFiles({ 'test.md': '## 실행\n검증 완료\n' }));
  evidenceCase('test', '[검증](./test.md#실행)', ['empty-section'], doneFiles({ 'test.md': '## 실행\n{검사}\n## 기타\n기록\n' }));
  evidenceCase('test', '[검증](./test.md)', ['empty-report'], doneFiles({ 'test.md': '# 결과\n' }));
  evidenceCase('implementation', '[PR](https://example.invalid/pr/1)', ['implementation']);
  evidenceCase('commit-check', '[Completion Check](#no-such). ready', ['missing-section']);
  evidenceCase('commit-check', 'Completion Check. ready', []);
  evidenceCase('commit-check', 'Completion Checked', ['commit-check']);
  evidenceCase('test', '[스냅샷](./evidence/snapshot-r1.txt)', [], doneFiles({ 'evidence/snapshot-r1.txt': 'a\n' }));
  evidenceCase('test', '[테스트](<./test report.md>) · [같은 파일](./test%20report.md "제목")', [], doneFiles({ 'test report.md': 'a\n' }));
  evidenceCase('test', '[폴더](./evidence)', ['missing-file'], doneFiles({ 'evidence/a.txt': 'a\n' }));
  // 인용 경로·제어 문자·쿼리를 진단 값으로 노출하지 않는다.
  const emoji = String.fromCodePoint(0x1f600);
  evidenceCase('test', '[테스트](./ab' + String.fromCharCode(0x202e) + emoji.repeat(100) + '.md)', ['missing-file']);
  evidenceCase('test', '[첨부](./evidence/' + emoji.repeat(100) + '.txt)', ['missing-file'], doneFiles({ 'evidence/a.txt': 'a\n' }));
  // 너무 긴 이름만 없는 파일이다. 권한이 없어 확인하지 못한 보고서와 첨부는 판독 오류로 남는다.
  const deny = path.join(root, 'deny-hook.mjs');
  write(deny, `
import fs from 'node:fs';
const lstat = fs.lstatSync;
fs.lstatSync = (file, options) => {
  if (['denied.md', 'denied.txt'].some(name => String(file).endsWith(name))) throw Object.assign(new Error('denied'), { code: 'EACCES' });
  return lstat(file, options);
};`);
  // Windows는 보고서의 별칭을 먼저 확인하면서 같은 오류를 만난다.
  for (const [link, code] of [['./denied.md', process.platform === 'win32' ? 'unreadable' : 'EACCES'], ['./evidence/denied.txt', 'unreadable']]) {
    const denied = swap(done, '[테스트](./test.md)', '[테스트](' + link + ')');
    assert.deepEqual(expectRecord(check(denied, 'completion', doneFiles({ 'evidence/a.txt': 'a\n' }), { nodeArgs: ['--import', pathToFileURL(deny).href] }), 2).error,
      { code, file: 'task.md', line: lineOf(denied, '| test |') });
  }
  // 링크 너머에 같은 이름의 파일이 있어도 따라가지 않는다.
  write(path.join(root, 'records/T999-other/implementation.md'), '# 링크 너머\n');
  const linkedEvidence = swap(done, '[구현](./implementation.md)', '[구현](./linked/implementation.md)');
  const linkedRun = check(linkedEvidence, 'completion', doneFiles(), {
    prepare: folder => fs.symlinkSync(path.join(root, 'records/T999-other'), path.join(folder, 'linked'), process.platform === 'win32' ? 'junction' : 'dir'),
  });
  assert.deepEqual(expectRecord(linkedRun, 2).error, { code: 'link-in-path', file: 'task.md', line: lineOf(linkedEvidence, '| implementation |') });
  fs.unlinkSync(path.join(linkedRun.folder, 'linked'));

  // 판정 줄과 1단계 요청 줄(C101)
  const reviewLine = lineOf(done, '| review |');
  expectRecord(check(swap(done, ' ' + fixtureJudgment, ''), 'completion', doneFiles()), 1, [['missing-review-line', reviewLine, '판정 줄']]);
  expectRecord(check(swap(done, ' · 계획: 같음', ''), 'completion', doneFiles()), 1, [['missing-review-line', reviewLine, '판정 줄']]);
  expectRecord(check(swap(done, '전담: 불필요', '전담: 모름'), 'completion', doneFiles()), 1, [['missing-review-line', reviewLine, '판정 줄']]);
  expectRecord(check(done, 'completion', doneFiles({ 'review.md': null })), 1,
    [['missing-evidence', reviewLine, 'missing-file'], ['missing-review-line', reviewLine, 'review.md']]);
  // 요청 줄처럼 보이는 줄(목록·인용 표시 뒤 포함)은 펜스·주석 밖에 하나뿐이고, 줄 전체가 형식에 맞아야 한다.
  expectRecord(check(done, 'completion', doneFiles({ 'review.md': '# 리뷰\n\n```text\n' + requestAt('2026-12-10T10:00:05+09:00') + '\n```\n' })), 1,
    [['missing-evidence', reviewLine, 'empty-report'], ['missing-review-line', reviewLine, '1단계 요청']]);
  for (const request of ['- ' + requestAt('2026-12-10T10:00:05+09:00'), '> ' + requestAt('2026-12-10T10:00:05+09:00'),
    '1단계 요청: 2026-12-10T10:00 · 보류: 없음', '1단계 요청: 2026-12-10T10:00:05+09:00 · 보류: ', '1단계 요청: 2026-12-10T10:00:05+09:00 · 보류:  ',
    requestAt('2026-02-29T10:00:05+09:00'), requestAt('2026-12-10T24:00:00+09:00'), requestAt('2026-12-10T10:00:05+24:00'),
    '1단계 요청: 미확인() · 보류: 없음']) {
    expectRecord(check(done, 'completion', doneFiles({ 'review.md': reviewRecord(request) })), 1, [['missing-review-line', reviewLine, 'review.md:5']]);
  }
  const requestCase = (request, judgment, late) => {
    const changed = swap(done, fixtureJudgment, judgment);
    expectRecord(check(changed, 'completion', doneFiles({ 'review.md': reviewRecord(requestAt(request)) })), late ? 1 : 0,
      late ? [['judgment-after-request', reviewLine, 'review.md:5']] : []);
  };
  const judgmentAt = at => fixtureJudgment.replace('2026-12-10T10:00:01+09:00', at);
  requestCase('2026-12-10T10:00:00+09:00', fixtureJudgment, true);
  requestCase('2026-12-10T10:00:01+09:00', fixtureJudgment, true);
  requestCase('2026-12-10T01:30:00+00:00', fixtureJudgment, false);
  requestCase('2026-12-10T00:59:59+00:00', fixtureJudgment, true);
  requestCase('2026-12-10T10:00:01.50+09:00', judgmentAt('2026-12-10T10:00:01.5+09:00'), true);
  requestCase('2026-12-10T10:00:01.51+09:00', judgmentAt('2026-12-10T10:00:01.5+09:00'), false);
  requestCase('2026-12-10T10:00:00+09:00', fixtureJudgment + ' · 시점: 첫 리뷰 뒤', false);
  // 판정 줄이 여럿이면 형식이 맞는 마지막 줄을 쓴다.
  requestCase('2026-12-10T10:00:03+09:00', judgmentAt('2026-12-10T10:00:09+09:00').replace(' · 계획: 같음', '') + ' ' + fixtureJudgment, false);
  requestCase('2026-12-10T10:00:03+09:00', fixtureJudgment + ' ' + judgmentAt('2026-12-10T10:00:09+09:00'), true);
  // 두 번째 요청 줄이 있으면 어느 줄로도 비교하지 않는다(첫 줄 형식이 틀려도 뒤 줄로 대신하지 않는다).
  const twice = reviewRecord('1단계 요청: 2026-12-10T10:00:00+09:00 · 보류: ', '\n## Review Round 2\n\n' + requestAt('2026-12-10T11:00:00+09:00') + '\n');
  expectRecord(check(swap(done, fixtureJudgment, judgmentAt('2026-12-10T10:30:00+09:00')), 'completion', doneFiles({ 'review.md': twice })), 1,
    [['missing-review-line', reviewLine, 'review.md:' + linesOf(twice, '1단계 요청:')[1] + ' 중복']]);
  // 판정 시각도 실제 날짜·시각이어야 한다(윤년 반영). sha256 12자는 대소문자를 가리지 않는다.
  for (const at of ['2026-02-30T10:00:01+09:00', '2026-12-10T10:60:01+09:00', '2026-12-10T10:00:01+09:60']) {
    expectRecord(check(swap(done, fixtureJudgment, judgmentAt(at)), 'completion', doneFiles()), 1, [['missing-review-line', reviewLine, '판정 줄']]);
  }
  requestCase('2024-02-29T10:00:05+09:00', judgmentAt('2024-02-29T10:00:01+09:00'), false);
  expectRecord(check(swap(done, 'sha256: 0123456789ab', 'sha256: 0123456789AB'), 'completion', doneFiles()), 0);
  const unconfirmed = reviewRecord('1단계 요청: 미확인(전송 기록 없음) · 보류: 없음');
  expectRecord(check(done, 'completion', doneFiles({ 'review.md': unconfirmed })), 1, [['missing-review-line', reviewLine, '순서 미확인']]);
  expectRecord(check(done, 'completion', doneFiles({ 'review.md': unconfirmed + '\n## Limitations\n\n- 순서 미확인(최초 요청 기록 없음)\n' })), 0);
  // 이유가 비었거나 인라인 코드 안에만 있는 `순서 미확인(`은 기록이 아니다.
  for (const limitation of ['- 순서 미확인()\n', '- 순서 미확인( )\n', '- `순서 미확인(최초 요청 기록 없음)`\n']) {
    expectRecord(check(done, 'completion', doneFiles({ 'review.md': unconfirmed + '\n## Limitations\n\n' + limitation })), 1,
      [['missing-review-line', reviewLine, '순서 미확인']]);
  }
  expectRecord(check(done, 'registration', doneFiles({ 'review.md': null })), 0);
  // review.md·commit.md도 숨은 내용이 있으면 입력 오류다. 오류에는 그 파일과 줄을 둔다.
  const hiddenReview = reviewRecord(requestAt('2026-12-10T10:00:05+09:00'), '\n<details>\n\n' + requestAt('2026-12-10T09:00:00+09:00') + '\n\n</details>\n');
  assert.deepEqual(expectRecord(check(done, 'completion', doneFiles({ 'review.md': hiddenReview })), 2).error,
    { code: 'html-block', file: 'review.md', line: lineOf(hiddenReview, '<details>') });
  assert.deepEqual(expectRecord(check(done, 'completion', doneFiles({ 'commit.md': '# 커밋\n\n```text\n## Working File Cleanup\n\n- 지운 것: work/\n' })), 2).error,
    { code: 'unclosed-block', file: 'commit.md', line: 3 });

  // Staging과 작업 파일 정리 기록
  text = swap(done, '- Staging: 명시 후보 3개', '- Staging: 아직 수행하지 않음');
  expectRecord(check(text, 'completion', doneFiles()), 1, [['missing-cleanup-record', lineOf(text, '- Staging:'), 'Staging']]);
  const commitLine = lineOf(done, '- Commit Status:');
  expectRecord(check(done, 'completion', doneFiles({ 'commit.md': null })), 1,
    [['missing-evidence', lineOf(done, '| commit |'), 'missing-file'], ['missing-cleanup-record', commitLine, 'commit.md']]);
  for (const record of ['# 커밋\n\n- Commit: 0123456\n', '# 커밋\n\n## Working File Cleanup\n\n아직 수행하지 않음\n',
    '# 커밋\n\n## Working File Cleanup\n\n## 다음\n\n- 지운 것: work/\n', '# 커밋\n\n```text\n## Working File Cleanup\n\n- 지운 것: work/\n```\n']) {
    expectRecord(check(done, 'completion', doneFiles({ 'commit.md': record + '\n## 확인\n커밋 대조 완료\n' })), 1, [['missing-cleanup-record', commitLine, 'commit.md Working File Cleanup']]);
  }
  expectRecord(check(done, 'completion', doneFiles({ 'commit.md': '# 커밋\n\n- Working File Cleanup: work/ 지움\n' })), 0);
  expectRecord(check(done, 'completion', doneFiles({ 'commit.md': '# 커밋\n\n- Working File Cleanup:\n  - work/ 지움\n' })), 0);
  // 템플릿 안내 문구(`{`로 시작)는 기록이 아니다. commit 보고 줄은 templates.md의 Stage Report에서 가져온다.
  const templateCleanup = read(sourceAt(root, 'memory-execute/references/templates.md')).match(/^- Working File Cleanup: \{.*\}$/m)?.[0];
  assert(templateCleanup, 'Stage Report commit cleanup line');
  for (const record of ['# 커밋\n\n' + templateCleanup + '\n', '# 커밋\n\n## Working File Cleanup\n\n' + templateCleanup.slice('- Working File Cleanup: '.length) + '\n']) {
    expectRecord(check(done, 'completion', doneFiles({ 'commit.md': record + '\n## 확인\n커밋 대조 완료\n' })), 1, [['missing-cleanup-record', commitLine, 'commit.md Working File Cleanup']]);
  }
  text = swap(done, '- Staging: 명시 후보 3개', '- Staging: {명시 후보와 staged 확인}');
  expectRecord(check(text, 'completion', doneFiles()), 1, [['missing-cleanup-record', lineOf(text, '- Staging:'), 'Staging']]);
  let skipped = swap(done, '- Commit Status: committed', '- Commit Status: skipped');
  skipped = swap(skipped, '| commit | 필요 시 | auto 정책과 실제 변경 | passed | [커밋](./commit.md) 0123456 |', '| commit | 필요 시 | 커밋 정책 none | skipped | 커밋 없는 완료 |');
  expectRecord(check(skipped, 'completion', doneFiles({ 'commit.md': null })), 1,
    [['missing-cleanup-record', lineOf(skipped, '- Working File Cleanup:'), 'Working File Cleanup']]);
  expectRecord(check(swap(skipped, /^- Working File Cleanup: .*$/m, '- Working File Cleanup: work/ 지움, 끊긴 링크 없음'), 'completion', doneFiles({ 'commit.md': null })), 0);
  expectRecord(check(swap(skipped, /^- Working File Cleanup: .*$/m, '- Working File Cleanup: {정리 결과}'), 'completion', doneFiles({ 'commit.md': null })), 1,
    [['missing-cleanup-record', lineOf(skipped, '- Working File Cleanup:'), 'Working File Cleanup']]);
  text = swap(skipped, /^- Working File Cleanup: .*$/m, '- Working File Cleanup: work/ 지움\n- Working File Cleanup: 아직 수행하지 않음');
  expectRecord(check(text, 'completion', doneFiles({ 'commit.md': null })), 1,
    [['missing-cleanup-record', linesOf(text, '- Working File Cleanup:')[1], 'Working File Cleanup 중복']]);

  // C102: 인코딩 손상 의심은 completion의 경고다. exit를 바꾸지 않는다.
  const replacement = String.fromCharCode(0xfffd);
  text = swap(done, '## Change Log\n', '## Change Log\n\n- 메모: 깨진 글자 ' + replacement + ' 있음\n- 메모: 가?나 확인\n- 메모: 정말? 그렇다\n');
  expectRecord(check(text, 'completion', doneFiles()), 0, [], [lineOf(text, '깨진 글자'), lineOf(text, '가?나')]);
  expectRecord(check(text, 'registration', doneFiles()), 0);

  // 입력 오류: 인자, 파일 종류·크기·인코딩, 경로의 링크, 같은 폴더의 review.md 종류. 경로와 원문을 출력하지 않는다.
  const task = path.join(check(base, 'registration').folder, 'task.md');
  const errorRun = (args, error, options = {}) => {
    const run = spawnSync(process.execPath, [checker, ...args], { encoding: 'utf8', timeout: 5000, ...options });
    assert.equal(run.status, 2, run.stdout + run.stderr);
    const result = JSON.parse(run.stdout);
    assert.deepEqual([result.status, result.issues, result.warnings, result.error], ['error', [], [], error]);
    assert(!run.stdout.includes('records') && !run.stdout.includes('Task:'), run.stdout);
    return result;
  };
  for (const args of [[], [task], [task, '--mode'], [task, '--mode', 'final'], [task, '--mode', 'registration', 'extra'],
    ['--mode', 'registration', '--mode', 'completion', task]]) errorRun(args, { code: 'usage' });
  expectRecord({ run: spawnSync(process.execPath, [checker, '--mode', 'registration', task], { encoding: 'utf8', timeout: 5000 }) }, 0);
  errorRun([path.join(path.dirname(task), 'missing.md'), '--mode', 'registration'], { code: 'ENOENT', file: 'task.md' });
  errorRun([path.dirname(task), '--mode', 'registration'], { code: 'not-regular-file', file: 'task.md' });
  const odd = path.join(root, 'records', 'odd');
  write(path.join(odd, 'large.md'), 'a'.repeat(2 * 1024 * 1024 + 1));
  write(path.join(odd, 'binary.md'), Buffer.from([0x23, 0x20, 0xff, 0x0a]));
  errorRun([path.join(odd, 'large.md'), '--mode', 'registration'], { code: 'too-large', file: 'task.md' });
  errorRun([path.join(odd, 'binary.md'), '--mode', 'registration'], { code: 'invalid-utf8', file: 'task.md' });
  const linkedFolder = path.join(root, 'records', 'linked folder');
  fs.symlinkSync(path.dirname(task), linkedFolder, process.platform === 'win32' ? 'junction' : 'dir');
  errorRun([path.join(linkedFolder, 'task.md'), '--mode', 'registration'], { code: 'link-in-path', file: 'task.md' });
  fs.unlinkSync(linkedFolder);
  const reviewDirectory = check(done, 'completion', doneFiles({ 'review.md': null }), { prepare: folder => fs.mkdirSync(path.join(folder, 'review.md')) });
  assert.deepEqual(expectRecord(reviewDirectory, 2).error, { code: 'not-regular-file', file: 'review.md' });

  // 처리 시간은 입력 길이에 비례한다. 긴 줄도 5초 제한 안에 끝난다.
  const long = 200000;
  expectRecord(check(swap(done, '[테스트](./test.md)', '[테스트](./test.md) ' + '['.repeat(long)), 'completion', doneFiles()), 0);
  expectRecord(check(swap(done, '[테스트](./test.md)', '[테스트](./test.md) ' + '[a](b'.repeat(long / 4)), 'completion', doneFiles()), 0);
  expectRecord(check(swap(done, fixtureJudgment, '판정: 2026-12-10T10:00:01+09:00 · 규약: '.repeat(long / 40) + fixtureJudgment), 'completion', doneFiles()), 0);
  expectRecord(check(swap(base, '## Decision Summary\n', '`a'.repeat(long) + '`<!--`\n\n## Decision Summary\n'), 'registration'), 0);
  expectRecord(check(swap(base, '## Decision Summary\n', '#' + ' '.repeat(long) + 'x\n\n## Decision Summary\n'), 'registration'), 0);
  expectRecord(check(swap(base, '## Change Log\n', '## Change Log\n\n' + '### a\n'.repeat(long / 2)), 'completion'), 0);
  const many = swap(done, '## Change Log\n', '## Change Log\n\n' + '가?'.repeat(long) + '\n');
  expectRecord(check(many, 'completion', doneFiles()), 0, [], [lineOf(many, '가?가?')]);
  // AC와 Validation 행이 많아도, passed 행과 제목이 많아도 비교 횟수가 그 곱으로 늘지 않는다.
  const ids = Array.from({ length: 30000 }, (_, index) => 'AC' + (index + 3));
  text = swap(base, '- [ ] AC2. ', ids.map(id => '- [ ] ' + id + '. a\n').join('') + '- [ ] AC2. ');
  text = swap(text, '| AC2 | 명령 | 저장소 root | 통과 |\n', '| AC2 | 명령 | 저장소 root | 통과 |\n' + ids.toReversed().map(id => '| ' + id + 'a | b | c | d |\n').join(''));
  expectRecord(check(text, 'registration'), 0);
  const titles = Array.from({ length: 8000 }, (_, index) => 'h'.repeat(100) + index);
  text = swap(done, /^(\| commit \| )/m, titles.map((title, index) => '| s' + index + ' | 필수 | r | passed | ' + titles.at(-1) + ' |\n').join('') + '$1');
  text = swap(text, '## Change Log\n', '## Change Log\n\n' + titles.map(title => '### ' + title + '\n').join(''));
  assert(Buffer.byteLength(text) <= 2 * 1024 * 1024);
  expectRecord(check(text, 'completion', doneFiles()), 0);

  for (const tail of ['verify-extra | 필수 | 설명 | pending | 없음 |', 'commit | 필수 | 설명 | pending | 없음 |']) {
    await t.test('reports workflow continuation for ' + tail.split(' ')[0], () => {
      const input = swap(base, /^(\| commit \|[^\n]*)$/m, '$1\n' + tail);
      for (const mode of ['registration', 'completion']) {
        expectRecord(check(input, mode), 1, [['workflow-row', lineOf(input, tail), '표 행']]);
      }
    });
  }
  await t.test('distinguishes Markdown blank lines from Unicode spacing', () => {
    for (const spacing of ['\u00a0', '\ufeff']) {
      const table = swap(base, /^(\| commit \|[^\n]*)$/m, '$1\n' + spacing);
      expectRecord(check(table, 'registration'), 1, [['workflow-row', lineOf(table, spacing), '표 행']]);
      const code = swap(base, '## Change Log\n', '## Change Log\n\n' + spacing + '\n    <b>\n');
      const bad = expectRecord(check(code, 'registration'), 2);
      assert.deepEqual(bad.error, { code: 'html-block', file: 'task.md', line: lineOf(code, '    <b>') });
    }
    const code = swap(base, '## Change Log\n', '## Change Log\n \t\n    <b>\n');
    expectRecord(check(code, 'registration'), 0);
  });
  await t.test('checks HTML separately in each table cell', () => {
    const crosses = swap(base, /^\| test \|[^\n]+$/m,
      '| test | 필수 | 표기\x60 | pending | <!-- 표기 --> \x60 |');
    const bad = expectRecord(check(crosses, 'registration'), 2);
    assert.deepEqual(bad.error, { code: 'html-block', file: 'task.md', line: lineOf(crosses, '| test |') });
    const normal = swap(base, /^\| test \|[^\n]+$/m,
      '| test | 필수 | 표기\x60 | pending | \x60<표기는 코드> <example>\x60 |');
    expectRecord(check(normal, 'registration'), 0);
  });
  for (const mark of ['1. ', '> - ']) {
    await t.test('counts duplicate field behind ' + mark.trim(), () => {
      const input = swap(done, '- Verdict: ready', '- Verdict: ready\n' + mark + 'Verdict: blocked');
      expectRecord(check(input, 'completion', doneFiles()), 1,
        [['invalid-enum', lineOf(input, mark + 'Verdict:'), 'Verdict 중복']]);
      const single = swap(done, '- Verdict: ready', mark + 'Verdict: ready');
      expectRecord(check(single, 'completion', doneFiles()), 1, [['invalid-enum', lineOf(single, mark + 'Verdict:'), 'Verdict']]);
    });
  }
  for (const [group, fragment] of [['indented code', '## Commit Message\n\n    Co-Authored-By: Fixture <example@example.invalid>\n'],
    ['escaped angle', '## Change Log\n\n글자 \\<b>\n'], ['closed angle destination', '## Change Log\n\n[자료](<test.md>)\n']]) {
    await t.test('accepts safe ' + group, () => {
      const heading = fragment.split('\n')[0] + '\n';
      for (const mode of ['registration', 'completion']) expectRecord(check(swap(done, heading, fragment), mode, doneFiles()), 0);
    });
  }
  await t.test('uses a closed angle destination as evidence and rejects ambiguous HTML', () => {
    const linked = swap(done, '[테스트](./test.md)', '[테스트](<test report.md> "근거")');
    expectRecord(check(linked, 'completion', doneFiles({ 'test report.md': '# report\n\nObserved result.\n' })), 0);
    for (const line of ['- 항목\n    <b>', '문단\n    <b>', '[닫히지 않음](<test.md)', '\\\\<b>', '[표기](<a<b.md>)']) {
      expectRecord(check(swap(base, '## Change Log\n', '## Change Log\n\n' + line + '\n'), 'registration'), 2);
    }
    expectRecord(check(swap(base, '## Change Log\n', '## Change Log\n\na </1 b\n'), 'registration'), 0);
    const withImage = swap(base, '## Change Log\n', '## Change Log\n\n[![그림](<media.png>)](<report.md>)\n');
    expectRecord(check(withImage, 'registration'), 0);
    const nested = swap(base, '## Change Log\n', '## Change Log\n\n[[기록](<guide.md>)](<report.md>)\n');
    expectRecord(check(nested, 'registration'), 2);
    const repeated = ('[a](<b.md>) ').repeat(15000);
    expectRecord(check(swap(base, '## Change Log\n', '## Change Log\n\n' + repeated + '\n'), 'registration'), 0);
  });
});

test('task record checker value lists match the canonical Task Fields, Workflow and Verdict values', async t => {
  const { root, skill } = installedExecute(t);
  const vocabulary = await import(pathToFileURL(path.join(skill, 'references/check-task-record.mjs')).href);
  const conventions = read(sourceAt(root, 'memory-execute/references/conventions.md'));
  const field = name => {
    const match = conventions.match(new RegExp('^\\| ' + name + ' \\| `([^`]+)` \\|', 'm'));
    assert(match, 'Task Fields row: ' + name);
    return match[1].split(' / ');
  };
  assert.deepEqual([...vocabulary.taskStatuses], field('Task Status'));
  assert.deepEqual([...vocabulary.commitPolicies], field('Commit Policy'));
  assert.deepEqual([...vocabulary.applicabilities], field('Applicability'));
  assert.deepEqual([...vocabulary.executionStatuses], field('Execution Status'));
  assert.deepEqual([...vocabulary.commitStatuses], field('Commit Status'));
  const flow = conventions.match(/^## Workflow\n\n```text\n([\s\S]*?)\n```/m)?.[1];
  assert(flow, 'Workflow stage sequence');
  assert.deepEqual([...vocabulary.stages], flow.split(/→|\n/).map(stage => stage.trim()).filter(Boolean));
  const stageRows = conventions.match(/^\| Stage \| 적용 판단 \|.*\n\|.*\n((?:\|.*\n)+)/m)?.[1];
  assert.deepEqual(stageRows.trim().split('\n').map(row => row.split('|')[1].trim()), [...vocabulary.stages]);
  // Verdict: 템플릿의 초기값과 Quality Gate 7단계가 쓰는 값이다.
  assert.match(read(sourceAt(root, 'memory-execute/references/templates.md')), /^- Verdict: pending$/m);
  const gate = read(sourceAt(root, 'memory-execute/references/commit-check.md')).match(/`Verdict: ([^`]+)`/)?.[1];
  assert.deepEqual([...vocabulary.verdicts], ['pending', ...gate.split(' / ')]);
  // 가져오기만 하면 검사하지 않는다.
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e',
    'await import(' + JSON.stringify(pathToFileURL(path.join(skill, 'references/check-task-record.mjs')).href) + ')'], { encoding: 'utf8', timeout: 5000 });
  assert.deepEqual([imported.status, imported.stdout, imported.stderr], [0, '', '']);
});

/**
 * fs 호출을 기록하는 preload다. fs와 fs.promises의 함수를 모두 감싸(이름 목록을 두지 않는다),
 * 호출 이름과 대상 경로를 끝날 때 stderr에 낸다. 표준 출력·오류(fd 1·2)에 쓰는 호출은 기록하지 않는다.
 */
const fsHook = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const calls = [];
let recording = true;
const record = (name, args) => {
  if (!recording) return;
  const fd = typeof args[0] === 'number';
  if (fd && (args[0] === 1 || args[0] === 2)) return;
  const target = fd || args[0] === undefined ? null : args[0] instanceof URL ? args[0].href : String(args[0]);
  calls.push({ name, target, flags: /(?:^|\\.)open(?:Sync)?$/.test(name) ? args[1] ?? 'r' : name === 'readFileSync' ? args[1]?.flag ?? 'r' : undefined });
};
const wrap = (owner, prefix) => {
  for (const name of Object.keys(owner)) {
    const original = owner[name];
    if (typeof original !== 'function' || /^[A-Z]/.test(name)) continue;
    const wrapped = function (...args) {
      record(prefix + name, args);
      return original.apply(this, args);
    };
    Object.assign(wrapped, original);
    owner[name] = wrapped;
  }
};
wrap(fs.promises, 'promises.');
wrap(fs, '');
for (const name of ['realpathSync', 'realpath']) {
  const native = fs[name].native;
  fs[name].native = function (...args) {
    record(name + '.native', args);
    return native.apply(this, args);
  };
}
syncBuiltinESMExports();
process.on('exit', () => {
  recording = false;
  process.stderr.write('\\nFS-CALLS ' + JSON.stringify(calls) + '\\n');
});
`;

function hookedCalls(run) {
  const line = run.stderr.split('\n').find(text => text.startsWith('FS-CALLS '));
  assert(line, run.stderr);
  return JSON.parse(line.slice('FS-CALLS '.length));
}

test('task record checker and review line stamp read only declared files and write nothing', t => {
  const { root, skill } = installedExecute(t);
  const checker = path.join(skill, 'references/check-task-record.mjs');
  const stamp = path.join(skill, 'references/review-line-stamp.mjs');
  const hook = path.join(root, 'fs-hook.mjs');
  write(hook, fsHook);
  const marker = 'content-marker-never-printed';
  // 폴더 밖을 가리키는 링크(상대·퍼센트 인코딩·꺾쇠·절대 경로·file URL·UNC 형태)와 같은 폴더의 다른 파일이 있어도 열지 않는다.
  const outside = path.join(root, 'records/outside/report.md');
  write(outside, marker);
  const outsideLinks = ['../outside/report.md', '%2e%2e/outside/report.md', '<../outside/report.md>', outside.split(path.sep).join('/'),
    pathToFileURL(outside).href, '//server/share/outside/report.md', ...(process.platform === 'win32' ? ['..\\outside\\report.md'] : [])];
  const base = registeredTask(root);
  const alias = process.platform === 'win32' ? ' · [같은 보고](./TEST.md#검사)' : ' · [같은 보고](./test.md#검사)';
  const done = swap(swap(doneTask(base), '[테스트](./test.md)',
    '[테스트](./test.md) · [외부](https://example.invalid/view) · [증거](./evidence/a.txt)' + alias),
    /^- Validation Map:.*$/m, '- Validation Map:\n  - 검증: AC1 · 결과: pass · 근거: [결과](./test.md#검사) · 예외: 없음\n' +
    '  - 검증: AC2 · 결과: pass · 근거: [비교](./reference.md#비교) · 예외: 없음');
  const folder = path.join(root, 'records', 'T001-boundary');
  write(path.join(folder, 'task.md'), done + '\n- 메모: ' + marker + '\n');
  for (const [name, content] of Object.entries(doneFiles({ 'test.md': '## 검사\n실행 결과 ' + marker + '\n[자료](../outside/report.md)\n',
    'reference.md': '## 비교\n결과 확인\n', 'evidence/a.txt': marker, 'notes.md': marker }))) write(path.join(folder, name), content);
  const before = snapshot(path.join(root, 'records'));
  const same = (a, b) => process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
  // target이 file과 같거나 그 상위 폴더면 참이다.
  const ancestorOf = (target, file) => {
    const relative = path.relative(path.resolve(target), path.resolve(file));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  const writeFlags = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;
  // Node의 ESM loader가 실행할 스크립트 자신을 같은 fs로 읽고 상위 폴더의 상태를 본다. 그 호출만 따로 허용한다.
  const own = (call, script) => call.target !== null && same(call.target.startsWith('file:') ? fileURLToPath(call.target) : call.target, script);
  const fdCalls = new Set(['readSync', 'fstatSync', 'closeSync']);
  const inspectCalls = new Set(['lstatSync', 'statSync', 'realpathSync', 'realpathSync.native']);
  // 허용 밖 이름의 fs 호출(쓰기·목록·비동기·fs.promises 포함)은 모두 실패다. 읽기는 연 파일만, 상태 확인은 허용한 경로만이다.
  const classify = (calls, script, inspectAllowed) => {
    const opened = [];
    const inspected = [];
    for (const call of calls) {
      if (own(call, script)) {
        if (inspectCalls.has(call.name)) continue;
        if (call.name === 'openSync' || call.name === 'readFileSync') {
          if (typeof call.flags === 'number') assert.equal(call.flags & writeFlags, 0);
          else assert.equal(call.flags ?? 'r', 'r');
          continue;
        }
      }
      if (call.target === null) assert(fdCalls.has(call.name), 'unexpected fd call: ' + call.name);
      else if (call.name === 'openSync') {
        if (typeof call.flags === 'number') assert.equal(call.flags & writeFlags, 0);
        else assert.equal(call.flags, 'r');
        opened.push(call.target);
      } else if (inspectCalls.has(call.name) && (inspectAllowed(call.target) || ancestorOf(call.target, script))) inspected.push(call.target);
      else assert.fail('unexpected fs call: ' + call.name + ' ' + call.target);
    }
    assert(!calls.some(call => call.target?.includes('outside')), 'outside link followed');
    return { opened, inspected };
  };

  // 자기 경로도 loader 읽기 외에는 면제하지 않는다. 합성 호출은 실제 파일 작업을 하지 않는다.
  for (const name of ['writeFileSync', 'unlinkSync', 'renameSync', 'copyFileSync', 'linkSync', 'symlinkSync']) {
    assert.throws(() => classify([{ name, target: checker }], checker, () => true), /unexpected fs call/);
  }
  assert.throws(() => classify([{ name: 'readFileSync', target: checker, flags: 'w' }], checker, () => true));
  for (const flags of ['w', fs.constants.O_CREAT]) {
    assert.throws(() => classify([{ name: 'openSync', target: checker, flags }], checker, () => true));
  }
  for (const mode of ['registration', 'completion']) {
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, checker, path.join(folder, 'task.md'), '--mode', mode], { cwd: folder, encoding: 'utf8', timeout: 10000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert(!run.stdout.includes(marker));
    // 검사기는 기록 경로의 구성요소(상위 폴더 포함)와 Task 폴더 안의 근거 경로만 상태를 본다.
    const { opened } = classify(hookedCalls(run), checker, target => ancestorOf(target, folder) || ancestorOf(folder, target));
    const allowed = mode === 'completion' ? ['task.md', 'review.md', 'commit.md', 'test.md', 'implementation.md', 'design-guide-update.md', 'reference.md'] : ['task.md'];
    assert.deepEqual(opened.map(target => path.relative(folder, target)).sort(), allowed.toSorted());
  }
  // 각 탈출 시도는 따로 검사해 앞선 거부가 뒤의 파일 접근을 가리지 않게 한다.
  const selected = path.join(folder, 'task.md');
  const current = read(selected);
  // 선행 링크는 registration에서 글만 구분한다. 링크한 Task나 참조 정의의 대상은 조회하지 않는다.
  const dependency = '- 실행 순서: [P01-T02](../outside/task.md) 뒤에 [T03][later]';
  const probe = swap(done, '## Dependencies\n', '## Dependencies\n\n' + dependency + '\n[later]: https://example.invalid/outside/task.md\n');
  write(selected, probe);
  const reading = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, checker, selected, '--mode', 'registration'],
    { cwd: folder, encoding: 'utf8', timeout: 10000 });
  assert.equal(reading.status, 0, reading.stdout);
  assert.deepEqual(JSON.parse(reading.stdout).warnings, [{ code: 'dependency-declaration', line: lineOf(probe, dependency) }]);
  assert.deepEqual(classify(hookedCalls(reading), checker, target => ancestorOf(target, selected)).opened, [selected]);
  write(selected, current);
  for (const target of outsideLinks) {
    write(selected, swap(current, '[테스트](./test.md)', '[테스트](./test.md) · [밖](' + target + ')'));
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, checker, selected, '--mode', 'completion'],
      { cwd: folder, encoding: 'utf8', timeout: 10000 });
    const url = /^(?:file:|\/\/)/.test(target);
    assert.equal(run.status, url ? 0 : 2, run.stdout);
    if (!url) assert.equal(JSON.parse(run.stdout).error.code, 'unsafe-path');
    assert(!run.stdout.includes(marker));
    const { opened } = classify(hookedCalls(run), checker, file => ancestorOf(file, folder) || ancestorOf(folder, file));
    assert(!opened.some(file => file.endsWith('notes.md') || file.endsWith('a.txt')));
  }
  // map만 임의의 md를 가리키거나 실제 보고서가 재귀 링크를 포함해도 별도 본문을 열지 않는다.
  const notReport = swap(current, '[결과](./test.md#검사)', '[미선언](./notes.md#검사)');
  write(selected, notReport);
  const untrusted = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, checker, selected, '--mode', 'completion'],
    { cwd: folder, encoding: 'utf8', timeout: 10000 });
  assert.equal(untrusted.status, 1, untrusted.stdout);
  assert(!untrusted.stdout.includes(marker));
  assert.deepEqual(JSON.parse(untrusted.stdout).issues, [
    { code: 'missing-evidence', line: lineOf(notReport, '[미선언]'), value: 'not-report' },
  ]);
  const access = classify(hookedCalls(untrusted), checker, file => ancestorOf(file, folder) || ancestorOf(folder, file));
  assert(!access.opened.some(file => file.endsWith('notes.md') || file.endsWith('a.txt')));
  write(selected, current);
  // 도우미는 넘긴 규약 경로 하나만 상태를 보고 연다. 경로의 junction은 따라가 실제 파일을 읽는다.
  const rules = path.join(root, 'rules', 'review.md');
  write(rules, marker);
  const linkedRules = path.join(root, 'linked rules');
  fs.symlinkSync(path.dirname(rules), linkedRules, process.platform === 'win32' ? 'junction' : 'dir');
  for (const given of [rules, path.join(linkedRules, 'review.md')]) {
    const run = spawnSync(process.execPath, ['--import', pathToFileURL(hook).href, stamp, 'judgment', given], { cwd: root, encoding: 'utf8', timeout: 10000 });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert(!run.stdout.includes(marker));
    assert(run.stdout.includes(' · sha256: ' + hash(Buffer.from(marker)).slice(0, 12)), run.stdout);
    const { opened, inspected } = classify(hookedCalls(run), stamp, target => same(target, given));
    assert.deepEqual(opened, [given]);
    assert(inspected.some(target => same(target, given)));
  }
  fs.unlinkSync(linkedRules);
  assert.deepEqual(snapshot(path.join(root, 'records')), before);
});

test('installed review line stamp prints judgment and request prefixes that the record checker accepts', t => {
  const { root, skill } = installedExecute(t);
  const guide = path.join(skill, 'references/review.md');
  assert.equal((read(guide).match(/\[도우미\]\(review-line-stamp\.mjs\)/g) ?? []).length, 2);
  const stamp = path.join(skill, 'references/review-line-stamp.mjs');
  assert.deepEqual(fs.readFileSync(stamp), fs.readFileSync(sourceAt(root, 'memory-execute/references/review-line-stamp.mjs')));
  const rules = path.join(root, 'rules', 'review.md');
  write(rules, '# Review Applicability\n');
  const time = '(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}[+-]\\d{2}:\\d{2})';
  const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const stampRun = (args, options = {}) => spawnSync(process.execPath, [stamp, ...args], { cwd: root, encoding: 'utf8', timeout: 5000, ...options });
  const within = (at, start, end) => {
    const value = Date.parse(at);
    assert(value >= Math.floor(start / 1000) * 1000 - 1000 && value <= end + 1000, at);
  };

  let start = Date.now();
  let run = stampRun(['judgment', rules]);
  assert.equal(run.status, 0, run.stderr);
  const judgment = run.stdout.match(new RegExp('^판정: ' + time + ' · 규약: ' + escape(rules) + '#review-applicability · sha256: ([0-9a-f]{12})\\n$'));
  assert(judgment, run.stdout);
  assert.equal(judgment[2], hash(fs.readFileSync(rules)).slice(0, 12));
  within(judgment[1], start, Date.now());
  const expectedOffset = (() => {
    const minutes = -new Date(Date.parse(judgment[1])).getTimezoneOffset();
    const abs = Math.abs(minutes);
    return (minutes < 0 ? '-' : '+') + String(Math.floor(abs / 60)).padStart(2, '0') + ':' + String(abs % 60).padStart(2, '0');
  })();
  assert(judgment[1].endsWith(expectedOffset), judgment[1]);
  // 경로는 넘긴 그대로 쓴다(상대 경로 포함). 경로의 링크·junction은 따라가 실제 파일을 해시한다.
  run = stampRun(['judgment', 'rules/review.md']);
  assert.match(run.stdout, /^판정: .* · 규약: rules\/review\.md#review-applicability · sha256: [0-9a-f]{12}\n$/);
  const linked = path.join(root, 'linked rules');
  fs.symlinkSync(path.dirname(rules), linked, process.platform === 'win32' ? 'junction' : 'dir');
  run = stampRun(['judgment', path.join(linked, 'review.md')]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, new RegExp('^판정: ' + time + ' · 규약: ' + escape(path.join(linked, 'review.md')) + '#review-applicability · sha256: ' +
    hash(fs.readFileSync(rules)).slice(0, 12) + '\\n$'));
  start = Date.now();
  run = stampRun(['request']);
  assert.equal(run.status, 0, run.stderr);
  const request = run.stdout.match(new RegExp('^1단계 요청: ' + time + ' · 보류: \\n$'));
  assert(request, run.stdout);
  within(request[1], start, Date.now());

  // 출력의 키와 순서는 review.md 형식 줄의 앞부분과 같다.
  const keysOf = line => line.split(' · ').map(part => part.slice(0, part.indexOf(': ')));
  const judgmentFormat = read(guide).match(/^ *`(판정: <[^`]*)`$/m)?.[1];
  const requestFormat = read(guide).match(/^ *`(1단계 요청: <[^`]*)`$/m)?.[1];
  assert(judgmentFormat && requestFormat, 'review.md format lines');
  assert.deepEqual(keysOf(judgment[0].trimEnd()), keysOf(judgmentFormat).slice(0, 3));
  assert(judgmentFormat.split(' · ')[1].endsWith('#review-applicability') && judgment[0].split(' · ')[1].endsWith('#review-applicability'));
  assert.deepEqual(keysOf(request[0].replace(/\n$/, '') + '없음'), keysOf(requestFormat));

  // 도우미가 만든 판정 줄을 먼저, 요청 줄을 나중에 만들면 검사기가 받아들인다. 순서가 바뀌면 늦은 판정이다.
  const checker = path.join(skill, 'references/check-task-record.mjs');
  const check = recordRunner(root, checker);
  const base = registeredTask(root);
  const complete = keys => keys + ' · 통제·경로: 해당 없음(테스트) · 전담: 불필요 · 계획: 같음';
  const early = complete(stampRun(['judgment', rules]).stdout.trimEnd());
  const requested = stampRun(['request']).stdout.replace(/\n$/, '') + '없음';
  const late = complete(stampRun(['judgment', rules]).stdout.trimEnd());
  expectRecord(check(doneTask(base, early), 'completion', doneFiles({ 'review.md': reviewRecord(requested) })), 0);
  const lateTask = doneTask(base, late);
  expectRecord(check(lateTask, 'completion', doneFiles({ 'review.md': reviewRecord(requested) })), 1,
    [['judgment-after-request', lineOf(lateTask, '| review |'), 'review.md:5']]);

  // 서식 문자가 있는 실제 경로는 사용하지 않는다.
  for (const codePoint of [0x200b, 0x202e]) {
    const formatted = path.join(root, 'rules', 'note' + String.fromCodePoint(codePoint) + '.md');
    write(formatted, '# Review Applicability\n');
    const ruledOut = stampRun(['judgment', formatted]);
    assert.equal(ruledOut.status, 2);
    assert.equal(ruledOut.stdout, '');
    assert.deepEqual(JSON.parse(ruledOut.stderr), { status: 'error', error: 'unsafe-path' });
  }
  // 입력 오류는 stdout을 비우고 원인 코드만 stderr에 낸다. 키 구분자는 앞뒤 글과 합쳐 생기는 경우도 본다.
  write(path.join(root, 'rules', 'large.md'), 'a'.repeat(2 * 1024 * 1024 + 1));
  write(path.join(root, 'rules', 'a · b.md'), 'a');
  write(path.join(root, '· a.md'), 'a');
  for (const [args, code] of [[[], 'usage'], [['other'], 'usage'], [['judgment'], 'usage'], [['judgment', ''], 'usage'],
    [['judgment', rules, 'extra'], 'usage'], [['request', 'extra'], 'usage'], [['judgment', path.join(root, 'rules', 'missing.md')], 'ENOENT'],
    [['judgment', path.dirname(rules)], 'not-regular-file'], [['judgment', path.join(linked, 'large.md')], 'too-large'],
    [['judgment', path.join(root, 'rules', 'large.md')], 'too-large'], [['judgment', path.join(root, 'rules', 'a · b.md')], 'unsafe-path'],
    [['judgment', '· a.md'], 'unsafe-path'], [['judgment', 'rules/review.md · '], 'unsafe-path'],
    [['judgment', rules + '|x'], 'unsafe-path'], [['judgment', rules + '\nx'], 'unsafe-path'], [['judgment', rules + '\tx'], 'unsafe-path']]) {
    run = stampRun(args);
    assert.equal(run.status, 2, JSON.stringify(args) + run.stdout + run.stderr);
    assert.equal(run.stdout, '');
    assert.deepEqual(JSON.parse(run.stderr), { status: 'error', error: code });
  }
  fs.unlinkSync(linked);
  // 가져오기만 하면 줄을 만들지 않는다.
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(' + JSON.stringify(pathToFileURL(stamp).href) + ')'],
    { encoding: 'utf8', timeout: 5000 });
  assert.deepEqual([imported.status, imported.stdout, imported.stderr], [0, '', '']);
});

const historyPlan = '2026-11-03-agent-skills-borrowing';
const localDay = date => String(date.getFullYear()).padStart(4, '0') + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' +
  String(date.getDate()).padStart(2, '0');
const utcDay = date => date.toISOString().slice(0, 10);
const historyBody = (title, fields) => ['title: ' + title, ...Object.entries(fields).map(([key, value]) => '- ' + key + ': ' + value)].join('\n') + '\n';
const taskEvent = (event, extra = {}) => historyBody('task-' + event + '-' + historyPlan + '-P01-T22', {
  Task: '[T22](../phases/plan/phase/T22/task.md)', Result: '결과', Evidence: '[보고](../phases/plan/phase/T22/commit.md)',
  ...(event === 'blocked' ? { 'Blocker / Next Action': '환경 준비 뒤 test 재개' } : {}), Status: event === 'blocked' ? '차단' : '완료', ...extra });

/** 설치본의 도우미를 임시 프로젝트의 `.memory`에 실행한다. 본문은 매번 새 파일이다. */
function historyRunner(t) {
  const { root, skill } = installedExecute(t);
  const helper = path.join(skill, 'references/append-history.mjs');
  const memory = path.join(root, 'project', '.memory');
  fs.mkdirSync(memory, { recursive: true });
  let count = 0;
  const run = (body, { target = memory, args, env = {}, hook } = {}) => {
    const file = path.join(root, 'bodies', 'body-' + ++count + '.md');
    if (body !== undefined) write(file, body);
    const result = spawnSync(process.execPath, [...(hook ? ['--import', pathToFileURL(hook).href] : []), helper, ...(args ?? [target, file])],
      { cwd: root, encoding: 'utf8', timeout: 10000, env: { ...process.env, ...env } });
    let json = null;
    try {
      json = JSON.parse(result.stdout);
    } catch {
      // 판정은 호출한 쪽의 단언이 한다.
    }
    return { ...result, json };
  };
  return { root, skill, helper, memory, run };
}

const recordOk = result => {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(Object.keys(result.json), ['record', 'file']);
  return result.json;
};
const issuesOf = (result, expected) => {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.deepEqual(result.json, { status: 'issues', issues: expected });
};
/** exit 2의 출력 전체를 본다. target은 원인의 위치이고 file은 날짜 이름의 이력 파일이 원인일 때만 있다. 경로·본문·다른 이름은 나오지 않는다. */
const errorOf = (result, code, target, file) => {
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(result.stdout, JSON.stringify({ status: 'error', error: { code, target, file } }) + '\n');
  assert.equal(result.stderr, '');
};

/** 도우미 실행에 `--import`로 끼우는 훅이다. HISTORY_HOOK 값으로 끼울 동작을 고른다. */
function historyHook(root) {
  const hook = path.join(root, 'history-hook.mjs');
  write(hook, `import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const mode = process.env.HISTORY_HOOK;
const dir = process.env.HISTORY_DIR;
const day = () => {
  const now = new Date();
  return String(now.getFullYear()).padStart(4, '0') + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
};
if (mode === 'number' || mode === 'today' || mode === 'managed') {
  // 임시 파일을 쓴 직후 한 번, 같은 history에 다른 쓰기를 끼워 넣거나 관리 공간의 제어 폴더를 만든다.
  const original = fs.writeSync;
  let done = false;
  fs.writeSync = function (...args) {
    const result = original.apply(this, args);
    if (!done) {
      done = true;
      if (mode === 'number') fs.appendFileSync(path.join(dir, '2000-01-01.md'), '\\n## [기록 9] other\\n');
      else if (mode === 'managed') fs.mkdirSync(path.join(dir, '..', 'worktrees'));
      else fs.appendFileSync(path.join(dir, day() + '.md'), 'other\\n');
    }
    return result;
  };
} else if (mode === 'swap') {
  // 임시 파일을 닫은 직후 한 번, history를 밖을 가리키는 링크로 바꾼다.
  const original = { write: fs.writeSync, close: fs.closeSync };
  let written = false;
  let done = false;
  fs.writeSync = function (...args) {
    written = true;
    return original.write.apply(this, args);
  };
  fs.closeSync = function (...args) {
    const result = original.close.apply(this, args);
    if (written && !done) {
      done = true;
      fs.renameSync(dir, process.env.HISTORY_SAVED);
      fs.symlinkSync(process.env.HISTORY_OUTSIDE, dir, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return result;
  };
} else if (mode === 'rename') {
  fs.renameSync = () => {
    throw Object.assign(new Error('rename blocked'), { code: 'EPERM' });
  };
} else if (mode?.startsWith('deny:')) {
  // 이름이 정한 글자로 끝나는 경로에서 fs 함수 하나가 권한 오류를 낸다. 오류 문장에는 경로가 들어 있다.
  // 마지막 값을 주면 그 횟수만큼은 그대로 두고 다음부터 오류를 낸다.
  const [, name, end, allowed = 0] = mode.split(':');
  const original = fs[name];
  let count = 0;
  fs[name] = function (target, ...rest) {
    if (String(target).endsWith(end) && ++count > allowed) throw Object.assign(new Error('denied: ' + target), { code: 'EACCES' });
    return original.call(this, target, ...rest);
  };
} else if (mode === 'random') {
  crypto.randomBytes = () => {
    throw new Error('no randomness');
  };
} else if (mode === 'ghost') {
  // 목록에만 있고 찾을 수 없는 .md 하나를 더한다.
  const original = fs.readdirSync;
  fs.readdirSync = function (...args) {
    return [...original.apply(this, args), 'ghost.md'];
  };
}
`);
  return hook;
}

test('installed history helper numbers records across files, keeps earlier bytes and fills the time', t => {
  const { root, skill, helper, memory, run } = historyRunner(t);
  assert.deepEqual(fs.readFileSync(helper), fs.readFileSync(sourceAt(root, 'memory-execute/references/append-history.mjs')));
  for (const document of ['conventions.md', 'templates.md']) assert(read(path.join(skill, 'references', document)).includes('[도우미](append-history.mjs)'), document);
  const history = path.join(memory, 'history');
  const time = '(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}([+-]\\d{2}:\\d{2}))';
  const offsetOf = date => {
    const minutes = -date.getTimezoneOffset();
    const abs = Math.abs(minutes);
    return (minutes < 0 ? '-' : '+') + String(Math.floor(abs / 60)).padStart(2, '0') + ':' + String(abs % 60).padStart(2, '0');
  };

  // history 폴더가 없으면 만든다. 번호는 1부터, 오늘 파일은 `# 날짜`로 시작하고 Checked At을 첫 필드로 넣는다.
  let start = Date.now();
  let result = recordOk(run(taskEvent('registered')));
  const day = result.file.match(/^history\/(\d{4}-\d{2}-\d{2})\.md$/)?.[1];
  assert(day && [localDay(new Date(start)), localDay(new Date())].includes(day), result.file);
  assert.equal(result.record, 1);
  const today = path.join(history, day + '.md');
  let text = read(today);
  const filled = text.match(new RegExp('^- Checked At: ' + time + '$', 'm'));
  assert(filled, text);
  const at = Date.parse(filled[1]);
  assert(at >= Math.floor(start / 1000) * 1000 - 1000 && at <= Date.now() + 1000, filled[1]);
  assert.equal(filled[2], offsetOf(new Date(at)));
  const fields = taskEvent('registered').split('\n').slice(1, -1);
  assert.equal(text, '# ' + day + '\n\n## [기록 1] task-registered-' + historyPlan + '-P01-T22\n\n- Checked At: ' + filled[1] + '\n' + fields.join('\n') + '\n');

  // 번호는 history의 모든 .md에서 줄 맨 앞의 `## [기록 N]` 최대값 + 1이다. 들여 쓴 줄, 줄 중간, .md가 아닌 파일은 세지 않는다.
  write(path.join(history, '2000-01-01.md'), '# 2000-01-01\r\n\r\n## [기록 7] old\r\n\r\n- Result: x\r\n  ## [기록 90] indented\r\n');
  write(path.join(history, '2000-01-02.md'), '# 2000-01-02\n\n## [기록 12] old\n- Result: text ## [기록 80] inline\n');
  write(path.join(history, 'notes.txt'), '## [기록 99] not markdown\n');
  let before = fs.readFileSync(today);
  result = recordOk(run(taskEvent('done', { 'Checked At': '2026-12-10T10:00:00.123+09:00' })));
  assert.deepEqual(result, { record: 13, file: 'history/' + day + '.md' });
  let after = fs.readFileSync(today);
  assert.deepEqual(after.subarray(0, before.length), before);
  // 주어진 Checked At은 그대로 두고 새로 넣지 않는다. 기록 사이에는 빈 줄 하나다.
  assert.equal(after.subarray(before.length).toString('utf8'), '\n## [기록 13] task-done-' + historyPlan + '-P01-T22\n\n' +
    taskEvent('done', { 'Checked At': '2026-12-10T10:00:00.123+09:00' }).split('\n').slice(1).join('\n'));
  assert.equal((after.toString('utf8').match(/^- Checked At:/gm) ?? []).length, 2);

  // CRLF 파일은 CRLF로 잇는다. 마지막 줄바꿈이 없으면 줄을 끝내고 빈 줄을 둔다. 기존 bytes는 그대로다.
  write(today, '# ' + day + '\r\n\r\n## [기록 13] task-done-x\r\n\r\n- Status: 완료');
  before = fs.readFileSync(today);
  const multiline = 'title: activity-compaction-current\n- Target: [current](../current.md)\n- Result: current 압축 원문 보존\n' +
    '  ```text\n  ## Status\n\n  ## [기록 3] quoted\n  ```\n\n- Status: 완료\n\n\n';
  result = recordOk(run(multiline));
  assert.equal(result.record, 14);
  after = fs.readFileSync(today);
  assert.deepEqual(after.subarray(0, before.length), before);
  const added = after.subarray(before.length).toString('utf8');
  const addedStamp = added.match(new RegExp('- Checked At: ' + time))[1];
  assert.equal(added, '\r\n\r\n## [기록 14] activity-compaction-current\r\n\r\n- Checked At: ' + addedStamp + '\r\n' +
    multiline.split('\n').slice(1, -3).join('\r\n') + '\r\n');
  // 들여 쓴 원문 안의 `## [기록 3]`은 번호에 들지 않는다.
  assert.equal(recordOk(run(historyBody('activity-push-main', { Target: 'main', Result: 'push', Status: '완료' }))).record, 15);

  // TZ=UTC면 시각은 +00:00이고 파일 날짜도 UTC 날짜다.
  start = Date.now();
  result = recordOk(run(historyBody('activity-install-grill-us', { Target: '설치 위치', Result: '갱신', Status: '완료' }), { env: { TZ: 'UTC' } }));
  assert.equal(result.record, 16);
  const utcFile = result.file.match(/^history\/(\d{4}-\d{2}-\d{2})\.md$/)[1];
  assert([utcDay(new Date(start)), utcDay(new Date())].includes(utcFile), result.file);
  text = read(path.join(memory, result.file));
  assert.match(text, new RegExp('## \\[기록 16\\] activity-install-grill-us\\r?\\n\\r?\\n- Checked At: \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\+00:00\\r?\\n'));

  assert.deepEqual(fs.readdirSync(history).filter(name => !name.endsWith('.md')), ['notes.txt']);

  // 비어 있는 오늘 파일에는 머리말부터 쓴다. 다른 `.memory`의 번호는 따로 센다.
  const fresh = path.join(root, 'fresh', '.memory');
  const freshDay = localDay(new Date());
  write(path.join(fresh, 'history', freshDay + '.md'), '');
  result = recordOk(run(taskEvent('revision'), { target: fresh }));
  assert.equal(result.record, 1);
  if (result.file === 'history/' + freshDay + '.md') {
    assert.match(read(path.join(fresh, result.file)), new RegExp('^# ' + freshDay + '\\n\\n## \\[기록 1\\] task-revision-' + historyPlan + '-P01-T22\\n\\n- Checked At: '));
  }

  // 가져오기만 하면 아무것도 하지 않는다.
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', 'await import(' + JSON.stringify(pathToFileURL(helper).href) + ')'],
    { encoding: 'utf8', timeout: 5000 });
  assert.deepEqual([imported.status, imported.stdout, imported.stderr], [0, '', '']);
});

test('history helper titles and exit codes match the conventions History section', t => {
  const { skill, helper, run } = historyRunner(t);
  const conventions = read(path.join(skill, 'references/conventions.md'));
  const section = conventions.slice(conventions.indexOf('\n## History\n'));
  const rows = [...section.matchAll(/^\| [^|]+ \| `((?:task|activity)-[^`]+)` \|/gm)].map(match => match[1]);
  assert.equal(rows.length, 12, rows.join(', '));
  const values = { '<plan-id>': historyPlan, '<task-id>': 'P01-T22', '<decision-id>': '2026-12-08-history-unit', '<브랜치>': 'feature/history-1',
    '<패키지 이름>': '@scope/grill-us', '<짧은 이름>': 'fix-typo' };
  const titles = rows.map(row => row.replace(/<[^>]+>/g, placeholder => {
    assert(placeholder in values, placeholder);
    return values[placeholder];
  }));
  assert.deepEqual(titles.filter(title => title.startsWith('task-')).map(title => title.split('-')[1]), ['registered', 'revision', 'blocked', 'unblocked', 'done']);
  assert.deepEqual(titles.filter(title => title.startsWith('activity-')).map(title => title.split('-')[1]),
    ['decision', 'push', 'install', 'tidy', 'compaction', 'migration', 'change']);
  let number = 0;
  for (const title of titles) {
    const kind = title.split('-')[1];
    const body = title.startsWith('task-') ? taskEvent(kind) :
      kind === 'change' ? historyBody(title, { 'What / Why': '오타 수정', Commit: 'abc1234', Environment: 'main', Verification: '`node --test` 통과',
        'Request / Approval': '사용자 요청', Related: '없음', Status: '완료' }) :
      kind === 'tidy' ? historyBody(title, { 승인: '사용자 "2-1 지워"', 지운것: '2-1' }) :
      historyBody(title, { Target: '대상', Result: '결과', Status: '완료' });
    assert.equal(recordOk(run(body)).record, ++number, title);
  }
  // 정리 기록만 Status 없이 시작하고 `중단`·`실패`로 끝낼 수 있다.
  for (const status of ['완료', '중단', '실패']) assert.equal(recordOk(run(historyBody('activity-tidy-memory', { Status: status }))).record, ++number);
  // Blocker / Next Action은 Task 차단 기록에만 필수다. 멈춘 활동의 `차단` 기록은 그 필드 없이도 남는다.
  assert.equal(recordOk(run(historyBody('activity-push-main', { Target: 'main', Result: '거절', Status: '차단' }))).record, ++number);

  // 문서의 exit 1·2 코드 목록이 도우미가 만드는 코드와 같다. 대문자 파일 오류 코드(ENOENT 등)는 fs가 주는 값이라 빼고 본다.
  const listed = exit => [...section.slice(section.indexOf('exit ' + exit + '(')).split('\n')[0].matchAll(/`([a-z0-9-]+)`\(/g)].map(match => match[1]);
  assert.equal(listed(1).length, 9);
  assert.equal(listed(2).length, 10);
  const source = read(helper);
  const made = pattern => [...new Set([...source.matchAll(pattern)].map(match => match[1]))].sort();
  assert.deepEqual([...listed(1)].sort(), made(/\bcode: '([a-z0-9-]+)'/g));
  assert.match(source, /: 'internal'/);
  assert.deepEqual([...listed(2)].sort(), [...made(/new InputError\('([a-z0-9-]+)'\)/g), 'internal'].sort());
  // 코드는 위 두 형태로만 만든다. 오류 코드가 없을 때 다른 코드 문자열로 바꿔 내는 대체 코드(`?? 'unreadable'` 같은 것)가 없다.
  assert.deepEqual([...source.matchAll(/\?\? '[a-z][a-z0-9-]*'/g)].map(match => match[0]), []);
  // exit 2가 알리는 원인의 위치도 문서와 코드가 같다.
  const targets = [...section.slice(section.indexOf('`target`')).split('\n')[0].matchAll(/`([a-z]+)`\(/g)].map(match => match[1]);
  assert.equal(targets.length, 4);
  assert.deepEqual([...targets].sort(), made(/\bat\('([a-z]+)'/g));
  // 복구 표는 exit 2의 모든 코드와 동시 쓰기 코드마다 따를 행을 하나만 준다.
  const recovery = section.slice(section.indexOf('\n### 기록 실패와 복구\n')).split(/\n## /)[0].split('\n').filter(line => line.startsWith('| ')).slice(2);
  assert.equal(recovery.length, 8);
  for (const code of [...listed(2), 'number-collision', 'changed-during-write']) {
    assert.equal(recovery.filter(row => row.includes('`' + code + '`')).length, 1, code);
  }
});

test('history helper reports format issues with exit 1 and writes nothing', t => {
  const { root, memory, run } = historyRunner(t);
  write(path.join(memory, 'history', '2000-01-01.md'), '# 2000-01-01\n\n## [기록 4] old\n');
  const before = snapshot(path.join(root, 'project'));
  const cases = [
    // 시나리오 C109: 제목이 틀려도 `task-` 규칙으로 필드를 함께 확인한다.
    ['title: task-finished-' + historyPlan + '-P01-T22\n- Result: r\n- Evidence: e\n- Status: 완료(부분)\n',
      [{ code: 'title', line: 1 }, { code: 'status', line: 4 }, { code: 'missing-field', value: 'Task' }]],
    ['- Task: x\n', [{ code: 'title', line: 1 }]],
    ['', [{ code: 'title', line: 1 }]],
    ['title: [기록 5] task-done-' + historyPlan + '-P01-T22\n', [{ code: 'title', line: 1 }]],
    ['title: activity-unknown-x\n- Status: 완료\n', [{ code: 'title', line: 1 }]],
    ['title: activity-change-Fix_Typo\n- What / Why: x\n- Commit: a\n- Environment: e\n- Verification: v\n- Request / Approval: r\n- Related: 없음\n- Status: 완료\n',
      [{ code: 'title', line: 1 }]],
    ['title: activity-push-main\n  stray\n- Target: main\nplain text\n## [기록 9] fake\n- Result: ok\n- Status: 완료\n',
      [{ code: 'body-line', line: 2 }, { code: 'body-line', line: 4 }, { code: 'body-line', line: 5 }]],
    ['title: activity-push-main\n- Target: main\n- Result: a\n- Result: b\n- Status: 완료\n', [{ code: 'field-duplicate', line: 4, value: 'Result' }]],
    ['title: activity-push-main\n- Target: a' + String.fromCharCode(0x2028) + 'b\n- Result: a\u0007b\n- Status: 완료\n- Evidence: a\rb\n',
      [{ code: 'unsafe-char', line: 2 }, { code: 'unsafe-char', line: 3 }, { code: 'unsafe-char', line: 5 }]],
    ...['2026-12-10 10:00:00+09:00', '2026-02-30T10:00:00+09:00', '2026-12-10T10:00:00Z', '2026-12-10T10:00+09:00', '2026-12-10T24:00:00+09:00']
      .map(value => [taskEvent('done', { 'Checked At': value }), [{ code: 'checked-at', line: 6 }]]),
    [taskEvent('blocked', { 'Blocker / Next Action': '', Status: '완료' }),
      [{ code: 'missing-field', line: 5, value: 'Blocker / Next Action' }, { code: 'status', line: 6 }]],
    [taskEvent('done', { Status: '차단' }), [{ code: 'status', line: 5 }]],
    [taskEvent('done', { Evidence: '' }), [{ code: 'missing-field', line: 4, value: 'Evidence' }]],
    ['title: activity-push-main\n- Target: main\n- Result: 거절\n- Status: 중단\n', [{ code: 'status', line: 4 }]],
    ['title: activity-tidy-memory\n- Status: 차단\n', [{ code: 'status', line: 2 }]],
    ['title: activity-push-main\n- Target: main\n- Result: ok\n- Status: 완료\n  덧붙임\n', [{ code: 'status', line: 4 }]],
    ['title: activity-change-fix-typo\n- What / Why: x\n- Status: 완료\n', ['Commit', 'Environment', 'Verification', 'Request / Approval', 'Related']
      .map(value => ({ code: 'missing-field', value }))],
    // `title:` 뒤에 공백이 없으면 제목 줄이 아니다.
    ['title:task-done-' + historyPlan + '-P01-T22\n- Task: t\n- Result: r\n- Evidence: e\n- Status: 완료\n', [{ code: 'title', line: 1 }]],
    // 방향 제어 문자는 기록 경계를 잘못 보이게 할 수 있어 거른다.
    ['title: activity-push-main\n- Target: a' + String.fromCharCode(0x202e) + 'b\n- Result: a' + String.fromCharCode(0x2066) + 'b\n- Status: 완료\n',
      [{ code: 'unsafe-char', line: 2 }, { code: 'unsafe-char', line: 3 }]],
    // 공백이 아주 긴 제목도 한 번만 훑는다. 되추적하면 실행 제한 시간(10초) 안에 끝나지 않는다.
    ['title: a' + ' '.repeat(300000) + 'b\n- Status: 완료\n', [{ code: 'title', line: 1 }]],
  ];
  for (const [body, expected] of cases) {
    issuesOf(run(body), expected);
    assert.deepEqual(snapshot(path.join(root, 'project')), before, body);
  }
  // history 폴더가 없을 때 형식 위반이면 폴더도 만들지 않는다.
  fs.rmSync(path.join(memory, 'history'), { recursive: true });
  issuesOf(run('title: x\n'), [{ code: 'title', line: 1 }]);
  assert.deepEqual(fs.readdirSync(memory), []);
});

test('history helper refuses links and bad input with exit 2 and writes nothing', t => {
  const { root, memory, run } = historyRunner(t);
  const valid = taskEvent('done');
  const history = path.join(memory, 'history');
  write(path.join(history, '2000-01-01.md'), '# 2000-01-01\n\n## [기록 4] old\n');
  const outside = path.join(root, 'outside');
  write(path.join(outside, '2000-01-01.md'), '## [기록 1] outside\n');
  const dirLink = (target, link) => fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const watched = () => ({ project: snapshot(path.join(root, 'project')), outside: snapshot(outside) });
  let before = watched();
  // exit 2마다 project와 outside가 그대로인지(새 파일·임시 파일·폴더 없음) 본다. 링크가 project 안에 있는 동안은 링크를 지운 뒤 본다.
  const refused = (result, code, target, file) => {
    errorOf(result, code, target, file);
    assert.deepEqual(watched(), before, code);
  };
  const hook = historyHook(root);
  const body = path.join(root, 'bodies', 'given.md');
  write(body, valid);

  for (const args of [[], [memory], [memory, body, 'extra'], ['', body], [memory, '']]) refused(run(undefined, { args }), 'usage', 'arguments');
  fs.mkdirSync(path.join(root, 'project', 'memory'));
  write(path.join(root, 'other', '.memory'), 'file');
  before = watched();
  for (const target of [path.join(root, 'project', 'memory'), path.join(root, 'other', '.memory'), path.join(root, 'missing', '.memory')]) {
    refused(run(valid, { target }), 'not-memory-dir', 'memory');
  }
  fs.rmdirSync(path.join(root, 'project', 'memory'));
  before = watched();
  // `.memory`·history·history 안의 .md가 링크·junction이면 따라가지 않는다.
  const linkedMemory = path.join(root, 'linked', '.memory');
  fs.mkdirSync(path.dirname(linkedMemory));
  dirLink(memory, linkedMemory);
  refused(run(valid, { target: linkedMemory }), 'link-in-path', 'memory');
  fs.unlinkSync(linkedMemory);
  const saved = path.join(root, 'saved-history');
  fs.renameSync(history, saved);
  dirLink(outside, history);
  errorOf(run(valid), 'link-in-path', 'history');
  fs.unlinkSync(history);
  fs.renameSync(saved, history);
  assert.deepEqual(watched(), before);
  const mdLink = path.join(history, '2000-01-02.md');
  if (process.platform === 'win32') dirLink(outside, mdLink);
  else fs.symlinkSync(path.join(outside, '2000-01-01.md'), mdLink, 'file');
  errorOf(run(valid), 'link-in-path', 'history', '2000-01-02.md');
  fs.unlinkSync(mdLink);
  assert.deepEqual(watched(), before);
  // Windows의 볼륨 GUID junction은 lstat가 링크가 아닌 폴더로 돌려준다. 실제 경로를 부모의 실제 경로 + 이름과 대조해 거른다.
  if (process.platform === 'win32') {
    const volume = spawnSync('mountvol', [path.parse(outside).root.slice(0, 2), '/L'], { encoding: 'utf8', timeout: 10000 })
      .stdout?.match(/\\\\\?\\Volume\{[0-9A-Fa-f-]+\}\\/)?.[0];
    assert(volume, 'mountvol에서 볼륨 GUID 경로를 얻지 못함');
    const volumeJunction = (link, target) => {
      const made = spawnSync('cmd.exe', ['/d', '/c', 'mklink', '/J', link, volume + target.slice(path.parse(target).root.length)],
        { encoding: 'utf8', timeout: 10000 });
      assert.equal(made.status, 0, made.stdout + made.stderr);
    };
    fs.renameSync(history, saved);
    volumeJunction(history, outside);
    errorOf(run(valid), 'link-in-path', 'history');
    fs.rmdirSync(history);
    fs.renameSync(saved, history);
    const volumeMemory = path.join(root, 'volume', '.memory');
    fs.mkdirSync(path.dirname(volumeMemory));
    volumeJunction(volumeMemory, memory);
    errorOf(run(valid, { target: volumeMemory }), 'link-in-path', 'memory');
    fs.rmdirSync(volumeMemory);
    assert.deepEqual(watched(), before);
  }

  // 본문 파일 오류와 크기 제한이다.
  refused(run(undefined, { args: [memory, path.join(root, 'bodies', 'missing.md')] }), 'ENOENT', 'body');
  refused(run(undefined, { args: [memory, path.join(root, 'bodies')] }), 'not-regular-file', 'body');
  refused(run(valid + '- Note: ' + 'a'.repeat(1024 * 1024) + '\n'), 'too-large', 'body');
  refused(run(Buffer.concat([Buffer.from('title: task-done-' + historyPlan + '-P01-T22\n- Result: '), Buffer.from([0xff]), Buffer.from('\n')])), 'invalid-utf8', 'body');
  // 본문 파일의 이름이 날짜 형식이어도 이력 파일이 아니므로 이름을 내지 않는다.
  const datedBody = path.join(root, 'bodies', '2000-01-01.md');
  write(datedBody, Buffer.from([0xff]));
  refused(run(undefined, { args: [memory, datedBody] }), 'invalid-utf8', 'body');
  // history의 .md도 UTF-8로 엄격하게 읽는다. CP949·UTF-16으로 쓰인 `## [기록 9]` 줄을 놓쳐 번호를 겹쳐 쓰지 않는다.
  for (const bytes of [Buffer.from([0x23, 0x23, 0x20, 0x5b, 0xb1, 0xe2, 0xb7, 0xcf, 0x20, 0x39, 0x5d, 0x0a]),
    Buffer.from(String.fromCharCode(0xfeff) + '## [기록 9] other\n', 'utf16le')]) {
    // 이름이 날짜 형식인 파일이 원인일 때만 그 이름을 낸다. 다른 이름이면 위치만 낸다.
    for (const name of ['2000-01-02.md', '2000-01-02-메모.md', '2000-1-2.md']) {
      write(path.join(history, name), bytes);
      before = watched();
      refused(run(valid), 'invalid-utf8', 'history', name === '2000-01-02.md' ? name : undefined);
      fs.unlinkSync(path.join(history, name));
    }
  }
  write(path.join(history, '2000-01-03.md'), 'a'.repeat(32 * 1024 * 1024 + 1));
  before = watched();
  refused(run(valid), 'too-large', 'history', '2000-01-03.md');
  fs.unlinkSync(path.join(history, '2000-01-03.md'));
  // 덧붙인 결과가 32 MiB를 넘으면 쓰기 전에 멈춘다. 실행 중 날짜가 바뀌어도 걸리도록 다음 날 파일도 만든다.
  const near = [new Date(), new Date(Date.now() + 24 * 60 * 60 * 1000)].map(date => path.join(history, localDay(date) + '.md'));
  for (const file of near) write(file, '# x\n\n' + 'a'.repeat(32 * 1024 * 1024 - 64) + '\n');
  before = watched();
  const full = run(valid);
  refused(full, 'too-large', 'history', near.map(file => path.basename(file)).find(name => name === full.json?.error?.file) ?? path.basename(near[0]));
  for (const file of near) fs.unlinkSync(file);
  for (const name of ['folder.md', '2000-01-02.md']) {
    fs.mkdirSync(path.join(history, name));
    before = watched();
    refused(run(valid), 'not-regular-file', 'history', name === '2000-01-02.md' ? name : undefined);
    fs.rmdirSync(path.join(history, name));
  }
  fs.renameSync(history, saved);
  write(history, 'not a folder');
  before = watched();
  refused(run(valid), 'not-regular-file', 'history');
  fs.unlinkSync(history);
  fs.renameSync(saved, history);
  before = watched();
  // 목록에 있는 .md를 찾을 수 없으면(POSIX에서 이름을 UTF-8로 읽지 못한 파일도 같다) 건너뛰지 않고 멈춘다.
  refused(run(valid, { hook, env: { HISTORY_HOOK: 'ghost' } }), 'ENOENT', 'history');
  // 권한 오류는 막힌 곳의 위치로 알린다. 오류 문장의 경로는 나오지 않는다.
  for (const [name, end, target, file] of [['lstatSync', 'worktrees', 'memory'], ['openSync', 'given.md', 'body'], ['readdirSync', 'history', 'history'],
    ['openSync', '2000-01-01.md', 'history', '2000-01-01.md']]) {
    refused(run(undefined, { args: [memory, body], hook, env: { HISTORY_HOOK: 'deny:' + name + ':' + end } }), 'EACCES', target, file);
  }

  const result = recordOk(run(valid));
  assert.equal(result.record, 5);
  assert.match(read(path.join(memory, result.file)), /^# \d{4}-\d{2}-\d{2}\n\n## \[기록 5\] task-done-/);
  assert.deepEqual(fs.readdirSync(history).filter(name => !name.endsWith('.md')), []);
});

test('history helper refuses a managed workspace (control folder present) and writes nothing', t => {
  const { memory, run } = historyRunner(t);
  const history = path.join(memory, 'history');
  const body = taskEvent('done');
  // 제어 폴더가 생기면 폴더·파일 어느 형태든 관리 공간이다. 기존 history bytes와 폴더 목록이 그대로다.
  recordOk(run(body));
  const before = fs.readdirSync(history).map(name => [name, fs.readFileSync(path.join(history, name))]);
  for (const make of [() => fs.mkdirSync(path.join(memory, 'worktrees')), () => write(path.join(memory, 'worktrees'), '')]) {
    make();
    errorOf(run(body), 'managed-workspace', 'memory');
    assert.deepEqual(fs.readdirSync(history).map(name => [name, fs.readFileSync(path.join(history, name))]), before);
    fs.rmSync(path.join(memory, 'worktrees'), { recursive: true });
  }
  // 제어 폴더가 없으면 같은 호출이 그대로 이어서 번호를 매긴다.
  assert.equal(recordOk(run(body)).record, 2);
});

test('history helper stops with record-number when the next record number is not a safe integer', t => {
  const { memory, run } = historyRunner(t);
  const history = path.join(memory, 'history');
  const files = () => Object.fromEntries(fs.readdirSync(history).map(name => [name, read(path.join(history, name))]));
  const put = (number, name) => write(path.join(history, name), '# old\n\n## [기록 ' + number + '] activity-push-main\n');
  // 다른 쓰기가 없으므로 겹친 쓰기(number-collision)로 알리지 않는다. 다시 실행해도 결과가 같고 아무것도 쓰지 않는다.
  const stopped = name => {
    const before = files();
    for (let count = 0; count < 2; count++) {
      errorOf(run(taskEvent('done')), 'record-number', 'history', name);
      assert.deepEqual(files(), before);
    }
  };
  // 그 번호가 든 파일의 이름을 낸다. 나중에 읽은 파일의 이름이 아니다.
  put('9007199254740991', '2000-01-01.md');
  put('7', '2000-01-02.md');
  stopped('2000-01-01.md');
  put('7', '2000-01-01.md');
  for (const number of ['9007199254740993', '9007199254740992', '9007199254740991', '9'.repeat(400)]) {
    put(number, '2000-01-02.md');
    stopped('2000-01-02.md');
  }
  // 한도를 넘긴 번호가 날짜 이름이 아닌 파일에 있으면 이름을 내지 않는다.
  fs.renameSync(path.join(history, '2000-01-02.md'), path.join(history, 'old.md'));
  stopped();
  fs.unlinkSync(path.join(history, 'old.md'));
  // 마지막 안전한 번호까지는 쓴다. 그다음부터는 그 번호가 든 오늘 파일이 원인이다.
  put('9007199254740990', '2000-01-02.md');
  const { record, file } = recordOk(run(taskEvent('done')));
  assert.equal(record, Number.MAX_SAFE_INTEGER);
  stopped(path.basename(file));
});

test('history helper stops on other writes and failures and removes what it made', t => {
  const { root, memory, run } = historyRunner(t);
  const history = path.join(memory, 'history');
  write(path.join(history, '2000-01-01.md'), '# 2000-01-01\n\n## [기록 4] old\n');
  const hook = historyHook(root);
  const env = (mode, extra = {}) => ({ HISTORY_HOOK: mode, HISTORY_DIR: history, ...extra });
  const temporary = (dir = history) => fs.readdirSync(dir).filter(name => !name.endsWith('.md'));
  const files = () => Object.fromEntries(fs.readdirSync(history).map(name => [name, fs.readFileSync(path.join(history, name))]));
  // 임시 파일을 쓴 직후 한 번, 같은 history에 다른 쓰기를 끼워 넣는다.
  issuesOf(run(taskEvent('done'), { hook, env: env('number') }), [{ code: 'number-collision', value: 5 }]);
  assert.deepEqual(temporary(), []);
  assert.deepEqual(fs.readdirSync(history).sort(), ['2000-01-01.md']);
  issuesOf(run(taskEvent('done'), { hook, env: env('today') }), [{ code: 'changed-during-write' }]);
  assert.deepEqual(temporary(), []);
  const today = fs.readdirSync(history).find(name => name !== '2000-01-01.md');
  assert.equal(read(path.join(history, today)), 'other\n');
  const kept = files();

  // 임시 파일을 닫은 직후 history가 밖을 가리키는 링크로 바뀌면 그쪽에 쓰지 않고 멈춘다.
  // 옮겨진 원래 폴더에는 지우지 못한 임시 파일 하나가 남는다(문서의 `.tmp` 잔여). 기존 .md는 그대로다.
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  const saved = path.join(root, 'saved-history');
  issuesOf(run(taskEvent('done'), { hook, env: env('swap', { HISTORY_SAVED: saved, HISTORY_OUTSIDE: outside }) }),
    [{ code: 'changed-during-write' }]);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(history);
  const left = temporary(saved);
  assert.equal(left.length, 1);
  assert.match(left[0], /^\.\d{4}-\d{2}-\d{2}\.md\.[0-9a-f]{16}\.tmp$/);
  fs.unlinkSync(path.join(saved, left[0]));
  fs.renameSync(saved, history);
  assert.deepEqual(files(), kept);

  // 이름 바꾸기가 실패하면 임시 파일을 지우고 exit 2다. 모든 플랫폼에서 훅으로 실패시킨다.
  // 있던 오늘 파일을 바꾸지 못한 것이면 그 이름을 낸다. 임시 파일을 만들거나 쓰지 못하면 위치만 낸다.
  for (const [mode, file] of [['rename', today], ['deny:openSync:.tmp'], ['deny:writeSync:']]) {
    errorOf(run(taskEvent('done'), { hook, env: env(mode) }), 'write-failed', 'history', file);
    assert.deepEqual(temporary(), []);
    assert.deepEqual(files(), kept);
  }
  // 오늘 파일은 번호를 셀 때와 이어 쓸 때, 쓰기 직전에 같은 두 가지를 다시 볼 때 읽는다. 어느 때 막혀도 그 이름을 낸다.
  for (const allowed of [0, 1, 2, 3]) {
    errorOf(run(taskEvent('done'), { hook, env: env('deny:openSync:' + today + ':' + allowed) }), 'EACCES', 'history', today);
    assert.deepEqual(temporary(), []);
    assert.deepEqual(files(), kept);
  }
  // 쓰는 동안 관리 공간이 되면 이력이 아니라 메모리 폴더가 원인이다.
  errorOf(run(taskEvent('done'), { hook, env: env('managed') }), 'managed-workspace', 'memory');
  fs.rmdirSync(path.join(memory, 'worktrees'));
  assert.deepEqual(temporary(), []);
  assert.deepEqual(files(), kept);
  // 이번 실행이 만든 history는 실패하면 지운다.
  fs.renameSync(history, saved);
  for (const mode of ['rename', 'deny:mkdirSync:history']) {
    errorOf(run(taskEvent('done'), { hook, env: env(mode) }), 'write-failed', 'history');
    assert(!fs.existsSync(history));
  }
  // 예상하지 못한 오류는 internal이고, 폴더를 만들기 전에 멈춘다.
  errorOf(run(taskEvent('done'), { hook, env: env('random') }), 'internal');
  assert.deepEqual(fs.readdirSync(memory), []);
  fs.renameSync(saved, history);
  // 소유자 쓰기 권한이 없는(읽기 전용) 오늘 파일은 어느 플랫폼에서도 바꾸지 않는다.
  fs.chmodSync(path.join(history, today), 0o444);
  try {
    errorOf(run(taskEvent('done')), 'write-failed', 'history', today);
  } finally {
    fs.chmodSync(path.join(history, today), 0o644);
  }
  assert.deepEqual(temporary(), []);
  assert.deepEqual(files(), kept);
  assert.equal(recordOk(run(taskEvent('done'))).record, 10);
  assert.deepEqual(temporary(), []);
});

const workingFilesSource = sourceAt(repository, 'memory-execute/references/working-files.mjs');

function workingFixture(t) {
  const root = fixture(t);
  const temp = path.join(root, 'user-temp');
  const project = path.join(root, 'project');
  const records = path.join(project, 'records');
  fs.mkdirSync(records, { recursive: true });
  fs.mkdirSync(temp);
  const env = { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp };
  const task = { project, scope: 'task', plan: '2026-01-01-fixture', phase: 'P01-check', task: 'P01-T01' };
  let calls = 0;
  const call = (action, request, hook) => {
    const input = path.join(root, 'request-' + ++calls + '.json');
    write(input, JSON.stringify(request));
    const args = [...(hook ? ['--import', pathToFileURL(hook).href] : []), workingFilesSource, action, input];
    const result = spawnSync(process.execPath, args, { cwd: project, env, encoding: 'utf8', windowsHide: true, timeout: 40000 });
    assert.ifError(result.error);
    assert(result.stdout.trim(), 'working-files must emit JSON: ' + result.stderr);
    return { code: result.status, ...JSON.parse(result.stdout) };
  };
  const create = owner => {
    const result = call('create', { ...owner, purpose: 'working-files test fixture' });
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(result.status, 'ok');
    return { ...owner, path: result.path, nonce: result.nonce, fileId: result.fileId };
  };
  const prepare = identity => {
    const result = call('cleanup-plan', identity);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(result.status, 'ok');
    assert.equal(fs.existsSync(result.newPath), false);
    return { ...identity, newPath: result.newPath };
  };
  return { root, temp, project, records, task, create, prepare, call };
}

const ownerMarker = '.prj-memory-owner.json';

test('working files recognize Windows system aliases and POSIX mount boundaries without mounting anything', async () => {
  const mod = await import(pathToFileURL(workingFilesSource).href);
  assert.equal(mod.isWindowsSystemLocation('C:\\Windows', 'c:\\WINDOWS'), true);
  assert.equal(mod.isWindowsSystemLocation('C:\\WINDOWS\\Temp', 'c:\\Windows'), true);
  assert.equal(mod.isWindowsSystemLocation('C:\\Windows-other\\Temp', 'c:\\WINDOWS'), false);

  const info = [
    '24 1 0:39 / / rw - ext4 /dev/root rw',
    '25 24 0:39 /other /tmp/owned\\040area/payload rw - ext4 /dev/root rw',
  ].join('\n');
  const mounts = mod.mountPoints(info, 'linux');
  assert.deepEqual(mounts, ['/', '/tmp/owned area/payload']);
  assert.equal(mod.hasMountBoundary('/tmp/owned area', mounts), true);
  assert.equal(mod.hasMountBoundary('/tmp/owned area/payload', mounts), true);
  assert.equal(mod.hasMountBoundary('/tmp/owned', mounts), false);
  assert.throws(() => mod.mountPoints('bad mount record', 'linux'), /mount/);

  const listing = '/dev/disk1 on / (apfs, local)\n/dev/disk2 on /private/tmp/owned area/data (apfs, local)\n';
  assert.equal(mod.hasMountBoundary('/private/tmp/owned area', mod.mountPoints(listing, 'darwin')), true);
  assert.throws(() => mod.mountPoints('ambiguous listing', 'darwin'), /mount/);
});

test('working files create and remove owned task data, returning broken record links', t => {
  const f = workingFixture(t);
  const identity = f.create(f.task);
  assert.equal(path.dirname(identity.path), f.temp);
  const marker = JSON.parse(read(path.join(identity.path, ownerMarker)));
  assert.equal(marker.scope, 'task');
  assert.equal(marker.nonce, identity.nonce);
  assert.match(identity.fileId, /^\d+:\d+$/);
  const payload = path.join(identity.path, 'nested', 'input [kept].txt');
  write(payload, '내용');
  const grouped = path.join(identity.path, 'result(1).txt');
  write(grouped, 'balanced path');
  const outside = path.join(f.root, 'outside');
  const sentinel = path.join(outside, 'keep');
  write(sentinel, 'outside');
  const link = path.join(identity.path, 'nested link');
  fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  const record = path.join(f.records, 'test.md');
  const url = pathToFileURL(payload).href;
  const relative = path.relative(f.records, grouped).split(path.sep).join('/');
  const text = '[증거](' + url + ')\n[괄호](' + relative + ')\n[유지](' + pathToFileURL(sentinel).href + ')\n';
  write(record, text);

  const plan = f.prepare(identity);
  assert.equal(read(payload), '내용');
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  const result = f.call('cleanup-apply', { ...plan, recordDir: f.records });
  assert.equal(result.code, 0, JSON.stringify(result));
  assert.deepEqual(result.kept, []);
  assert(result.removed.includes(payload));
  assert(result.removed.includes(link));
  assert.deepEqual(result.brokenLinks, [{ record, target: payload }, { record, target: grouped }]);
  assert.equal(fs.existsSync(identity.path), false);
  assert.equal(fs.existsSync(plan.newPath), false);
  assert.equal(read(sentinel), 'outside');
  assert.equal(read(record), text);
});

// 정리용 접미사가 붙은 뒤에만 MAX_PATH를 넘긴다. 테스트가 만든 임시 경로 안에서만 실행한다.
if (process.platform === 'win32') {
  function longChild(plan) {
    const name = '작업 [1]'.padEnd(220 - plan.path.length - 1, 'x');
    const before = path.join(plan.path, name);
    const after = path.join(plan.newPath, name);
    assert(before.length < 260 && after.length > 260);
    return { before, after };
  }

  test('working files on Windows clean ordinary descendants that cross MAX_PATH after the move', t => {
    const f = workingFixture(t);
    const plan = f.prepare(f.create(f.task));
    const { before, after } = longChild(plan);
    const file = path.join(before, '하위', 'output.txt');
    const short = path.join(plan.path, 'short.txt');
    write(file, 'long');
    write(short, 'short');
    assert(file.length < 260);
    t.diagnostic(`directory ${before.length} -> ${after.length}, file ${file.length} -> ${file.length + after.length - before.length}`);
    const result = f.call('cleanup-apply', plan);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.kept, []);
    assert.deepEqual(result.removed.toSorted(), [file, path.dirname(file), before, short, path.join(plan.path, ownerMarker), plan.path].toSorted());
    assert(!fs.existsSync(plan.path) && !fs.existsSync(plan.newPath));
  });

  test('working files on Windows keep protected long entries and remove only the junction to an outside folder', t => {
    const f = workingFixture(t);
    const plan = f.prepare(f.create(f.task));
    const { before, after } = longChild(plan);
    const outside = path.join(f.root, 'outside');
    const sentinel = path.join(outside, 'untouched.txt');
    write(sentinel, 'outside');
    const ordinary = path.join(before, 'ordinary.txt');
    write(ordinary, 'remove');
    const protectedFiles = [['hidden.txt', '+h'], ['readonly.txt', '+r'], ['system.txt', '+s']];
    for (const [name, flag] of protectedFiles) {
      const file = path.join(before, name);
      assert(file.length < 260);
      write(file, name);
      const set = spawnSync(path.join(process.env.SystemRoot, 'System32', 'attrib.exe'), [flag, file],
        { cwd: f.root, windowsHide: true, timeout: 10000 });
      assert.ifError(set.error);
      assert.equal(set.status, 0);
    }
    const junction = path.join(before, 'link');
    const unknown = path.join(before, 'unknown');
    const held = path.join(after, 'unknown');
    fs.symlinkSync(outside, junction, 'junction');
    fs.symlinkSync(outside, unknown, 'junction');
    assert(fs.lstatSync(junction).isSymbolicLink());
    // 속성 조회는 실제 junction에 한다. Node만 이 태그를 디렉터리로 보고하는 경우를 모의한다.
    const hook = path.join(f.root, 'unknown-reparse.mjs');
    write(hook, `
import fs from 'node:fs';
const lstat = fs.lstatSync;
fs.lstatSync = (file, options) => {
  const stat = lstat(file, options);
  if (file === ${JSON.stringify(held)} && stat) {
    stat.isSymbolicLink = () => false;
    stat.isDirectory = () => true;
  }
  return stat;
};
`);
    const marker = read(path.join(plan.path, ownerMarker));
    const result = f.call('cleanup-apply', plan, hook);
    assert.equal(result.code, 0, JSON.stringify(result));
    assert.deepEqual(result.removed.toSorted(), [ordinary, junction].toSorted());
    for (const [name] of protectedFiles) {
      const moved = path.join(after, name);
      assert(result.kept.some(item => item.path === moved && item.reason === 'protected Windows attributes'));
      assert.equal(read(moved), name);
    }
    assert(result.kept.some(item => item.path === held && item.reason === 'unsupported reparse point'));
    assert(fs.lstatSync(held).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(after).sort(), [...protectedFiles.map(([name]) => name), 'unknown'].sort());
    assert.equal(read(path.join(plan.newPath, ownerMarker)), marker);
    assert.equal(read(sentinel), 'outside');
  });

  test('working files on Windows refuse a failed attribute query then resume the recorded long move', t => {
    const f = workingFixture(t);
    // 길어진 소유 폴더와 표식의 상위 경로도 읽을 수 있어야 트리 조회에 도달한다.
    const example = path.join(f.temp, 'prj-memory-' + f.task.plan + '-' + f.task.task + '-XXXXXX');
    const plan = f.prepare(f.create({ ...f.task, plan: f.task.plan + 'x'.repeat(Math.max(0, 220 - example.length)) }));
    const marker = path.join(plan.path, ownerMarker);
    const movedMarker = path.join(plan.newPath, ownerMarker);
    assert(marker.length < 260 && movedMarker.length > 260);
    t.diagnostic(`owner marker ${marker.length} -> ${movedMarker.length}`);
    const kept = read(marker);
    const file = path.join(plan.path, 'data.txt');
    write(file, 'original');
    const hook = path.join(f.root, 'refuse-query.mjs');
    const observed = path.join(f.root, 'observed.txt');
    write(hook, `
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
const run = childProcess.spawnSync;
childProcess.spawnSync = (cmd, args, options) => {
  if (options?.input && JSON.parse(options.input).tree) {
    fs.writeFileSync(${JSON.stringify(observed)}, 'tree', { flag: 'wx' });
    return { status: 1 };
  }
  return run(cmd, args, options);
};
syncBuiltinESMExports();
`);
    const refused = f.call('cleanup-apply', plan, hook);
    assert.equal(refused.code, 1, JSON.stringify(refused));
    assert.equal(refused.status, 'refused');
    assert.deepEqual(refused.removed, []);
    assert.deepEqual(refused.kept, [{ path: plan.newPath, reason: 'Windows attributes could not be verified' }]);
    assert.equal(read(observed), 'tree');
    assert(!fs.existsSync(plan.path));
    const stale = f.call('cleanup-apply', { ...plan, fileId: plan.fileId + '1' });
    assert.equal(stale.code, 1);
    assert.deepEqual(stale.removed, []);
    assert.deepEqual(stale.kept, [{ path: plan.newPath, reason: 'file identity mismatch' }]);
    const mismatch = f.call('cleanup-apply', { ...plan, nonce: crypto.randomUUID() });
    assert.equal(mismatch.code, 1);
    assert.deepEqual(mismatch.removed, []);
    assert.deepEqual(mismatch.kept, [{ path: plan.newPath, reason: 'owner marker mismatch' }]);
    assert.equal(read(movedMarker), kept);
    assert.equal(read(path.join(plan.newPath, 'data.txt')), 'original');
    const resumed = f.call('cleanup-apply', plan);
    assert.equal(resumed.code, 0, JSON.stringify(resumed));
    assert.equal(resumed.newPath, plan.newPath);
    assert.deepEqual(resumed.kept, []);
    assert.deepEqual(resumed.removed.toSorted(), [file, marker, plan.path].toSorted());
    assert(!fs.existsSync(plan.path) && !fs.existsSync(plan.newPath));
  });
}

test('working files refuse path, marker and owner mismatches without moving or deleting', t => {
  const f = workingFixture(t);
  const identity = f.create(f.task);
  const payload = path.join(identity.path, 'unchanged.txt');
  write(payload, 'keep');
  const plan = f.prepare(identity);
  const markerPath = path.join(identity.path, ownerMarker);
  const marked = read(markerPath);
  function refused(action, request) {
    const result = f.call(action, request);
    assert([1, 2].includes(result.code), JSON.stringify(result));
    assert.notEqual(result.status, 'ok');
    assert.equal(read(payload), 'keep');
    assert.equal(fs.existsSync(plan.newPath), false);
  }

  refused('cleanup-apply', { ...plan, nonce: crypto.randomUUID() });
  refused('cleanup-apply', { ...plan, fileId: '0:0' });
  refused('cleanup-apply', { ...plan, task: 'P01-T02' });
  refused('cleanup-apply', { ...plan, newPath: path.join(f.project, path.basename(plan.newPath)) });
  refused('cleanup-apply', { ...plan, recordDir: path.dirname(f.project) });

  const outside = path.join(f.project, path.basename(identity.path));
  write(path.join(outside, 'external.txt'), 'external');
  write(path.join(outside, ownerMarker), JSON.stringify({ ...JSON.parse(marked), path: outside }));
  refused('cleanup-plan', { ...identity, path: outside });
  assert.equal(read(path.join(outside, 'external.txt')), 'external');

  const alias = path.join(f.temp, path.basename(identity.path) + '-alias');
  fs.symlinkSync(identity.path, alias, process.platform === 'win32' ? 'junction' : 'dir');
  refused('cleanup-plan', { ...identity, path: alias });
  assert(fs.lstatSync(alias).isSymbolicLink());
  for (const [field, value] of [['project', f.root], ['phase', 'P02-other'], ['path', outside], ['nonce', crypto.randomUUID()]]) {
    write(markerPath, JSON.stringify({ ...JSON.parse(marked), [field]: value }));
    refused('cleanup-apply', plan);
  }
  fs.unlinkSync(markerPath);
  refused('cleanup-apply', plan);
  fs.symlinkSync(outside, markerPath, process.platform === 'win32' ? 'junction' : 'dir');
  refused('cleanup-apply', plan);
  assert.equal(read(path.join(outside, 'external.txt')), 'external');
});

test('working files keep phase data out of task cleanup and resume a recorded move', t => {
  const f = workingFixture(t);
  const phase = f.create({ ...f.task, scope: 'phase', task: null });
  assert.match(path.basename(phase.path), /^prj-memory-2026-01-01-fixture-P01-check-shared-/);
  const marker = JSON.parse(read(path.join(phase.path, ownerMarker)));
  assert.equal(marker.scope, 'phase');
  assert.equal(marker.task, null);
  const file = path.join(phase.path, 'venv.txt');
  write(file, 'environment');
  const taskAttempt = f.call('cleanup-plan', { ...phase, scope: 'task', task: f.task.task });
  assert([1, 2].includes(taskAttempt.code), JSON.stringify(taskAttempt));
  assert.equal(read(file), 'environment');

  const plan = f.prepare(phase);
  fs.renameSync(plan.path, plan.newPath);
  const result = f.call('cleanup-apply', plan);
  assert.equal(result.code, 0, JSON.stringify(result));
  assert(result.removed.includes(file));
  assert.equal(fs.existsSync(plan.newPath), false);

  const legacy = f.create(f.task);
  const legacyMarker = path.join(legacy.path, ownerMarker);
  const { scope: omitted, ...legacyOwner } = JSON.parse(read(legacyMarker));
  assert.equal(omitted, 'task');
  write(legacyMarker, JSON.stringify(legacyOwner));
  const { fileId: actualId, ...unrecordedId } = legacy;
  const legacyPlan = f.call('cleanup-plan', unrecordedId);
  assert.equal(legacyPlan.code, 0, JSON.stringify(legacyPlan));
  assert.equal(legacyPlan.fileId, actualId);
  const legacyResult = f.call('cleanup-apply', { ...legacy, newPath: legacyPlan.newPath });
  assert.equal(legacyResult.code, 0, JSON.stringify(legacyResult));
});

test('working files recheck ownership after rename and preserve failed deletions', t => {
  const f = workingFixture(t);
  const first = f.create(f.task);
  const owned = path.join(first.path, 'owned.txt');
  write(owned, 'keep after marker drift');
  const plan = f.prepare(first);
  const hook = path.join(f.root, 'rename-hook.mjs');
  write(hook, `
import fs from 'node:fs';
import path from 'node:path';
const rename = fs.renameSync;
fs.renameSync = (oldPath, newPath) => {
  rename(oldPath, newPath);
  if (newPath === ${JSON.stringify(plan.newPath)}) {
    const marker = path.join(newPath, '.prj-memory-owner.json');
    const value = JSON.parse(fs.readFileSync(marker, 'utf8'));
    fs.writeFileSync(marker, JSON.stringify({ ...value, nonce: 'mutated' }));
  }
};`);
  const refused = f.call('cleanup-apply', plan, hook);
  assert.equal(refused.code, 1, JSON.stringify(refused));
  assert.deepEqual(refused.removed, []);
  assert.equal(read(path.join(plan.newPath, 'owned.txt')), 'keep after marker drift');

  const second = f.create(f.task);
  const kept = path.join(second.path, 'keep.txt');
  const removed = path.join(second.path, 'remove.txt');
  write(kept, 'access denied');
  write(removed, 'remove');
  const secondPlan = f.prepare(second);
  const held = path.join(secondPlan.newPath, 'keep.txt');
  const unlinkHook = path.join(f.root, 'unlink-hook.mjs');
  write(unlinkHook, `
import fs from 'node:fs';
const unlink = fs.unlinkSync;
fs.unlinkSync = (file) => {
  if (file === ${JSON.stringify(held)}) throw Object.assign(new Error('denied'), { code: 'EACCES' });
  return unlink(file);
};`);
  const result = f.call('cleanup-apply', secondPlan, unlinkHook);
  assert.equal(result.code, 0, JSON.stringify(result));
  assert(result.kept.some(item => item.path === held));
  assert(result.removed.includes(removed));
  assert.equal(read(held), 'access denied');
  assert(fs.existsSync(path.join(secondPlan.newPath, ownerMarker)));

  const empty = f.create(f.task);
  const emptyPlan = f.prepare(empty);
  const markerBytes = fs.readFileSync(path.join(empty.path, ownerMarker));
  const rootHook = path.join(f.root, 'rmdir-hook.mjs');
  write(rootHook, [
    "import fs from 'node:fs';",
    'const rmdir = fs.rmdirSync;',
    'fs.rmdirSync = file => {',
    '  if (file === ' + JSON.stringify(emptyPlan.newPath) + ") throw Object.assign(new Error('denied'), { code: 'EACCES' });",
    '  return rmdir(file);',
    '};',
  ].join('\n'));
  const stillOwned = f.call('cleanup-apply', emptyPlan, rootHook);
  assert.equal(stillOwned.code, 0, JSON.stringify(stillOwned));
  assert(stillOwned.kept.some(item => item.path === emptyPlan.newPath));
  assert(!stillOwned.removed.includes(path.join(empty.path, ownerMarker)));
  assert.deepEqual(fs.readFileSync(path.join(emptyPlan.newPath, ownerMarker)), markerBytes);
});

test('working files helper is included beside its installed guide', t => {
  const root = fixture(t);
  const { outputRoot } = buildSkills({ repoRoot: root });
  const installed = path.join(outputRoot, 'prj-memory-execute/references/working-files.mjs');
  assert.deepEqual(fs.readFileSync(installed), fs.readFileSync(workingFilesSource));
  const guide = read(path.join(path.dirname(installed), 'commit-check.md'));
  assert(guide.includes('[작업 파일 도구](working-files.mjs)'));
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
  assert.match(review.slice(roundHistory), /`최초 대상: Revision <번호> · snapshot: <snapshot 파일 링크> · sha256: <[^<>`]+>`/);
  assert.match(review.slice(roundHistory), /`대상: Revision <번호> · snapshot: <snapshot 파일 링크> · sha256: <[^<>`]+>`/);
  // 수렴 점검 줄 템플릿의 키·구분자를 고정한다. 문서의 그 줄만 바꾼 사본에서는 같은 단정이 실패해야 한다.
  const convergence = /`수렴 점검: 신호 <[^<>`·]+> · 차수 <N>\/4 · 다음 <[^<>`·]+>`/;
  const history = review.slice(roundHistory);
  const convergenceLine = history.match(convergence)?.[0];
  assert(convergenceLine);
  const mutations = [['수렴 점검:', '수렴점검:'], ['신호 <', '신호값 <'], [' · 차수', ', 차수'], ['<N>/4', '<N>/5'], [' · 다음', ' / 다음'], [/`$/, ' · 근거 <x>`']];
  for (const [from, to] of mutations) {
    assert.doesNotMatch(history.replace(convergenceLine, convergenceLine.replace(from, to)), convergence);
  }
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
  // 설치본에서도 한 Task의 실행 기준과 검사 수용 조건을 직접 따라갈 수 있어야 한다.
  const entry = path.join(isolatedExecute, 'SKILL.md');
  // 기본 경로에서 필요한 기준과 관리 공간의 별도 진입점이 설치본에도 남아야 한다.
  const entryText = read(entry);
  assert(entryText.includes('references/conventions.md#경량-실행'));
  assert(entryText.includes('references/worktrees.md#관리-공간의-실행-순서'));
  for (const skill of ['prj-memory-intake', 'prj-memory-plan']) {
    const guide = read(path.join(built.outputRoot, skill, 'SKILL.md'));
    assert(guide.includes('conventions.md#검증-범위-선택'));
  }
  const section = '리뷰 중 독립 검사';
  const anchor = 'testing.md#리뷰-중-독립-검사';
  assert(read(entry).includes('references/conventions.md#한-task-안의-병렬-실행'));
  for (const file of [entry, path.join(references, 'review.md'), path.join(references, 'resume.md')]) {
    assert(read(file).includes(anchor));
  }
  const policy = read(testingGuide);
  write(testingGuide, policy.replace('### ' + section, '### removed'));
  assert(checkLinks(isolatedExecute, [entry]).diagnostics.some(d => d.severity === 'error' && d.message.includes(anchor)));
  write(testingGuide, policy);
  assert.deepEqual(checkLinks(isolatedExecute, [entry]).diagnostics.filter(d => d.severity === 'error'), []);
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

// 공개 폴더 교체 검사. 모든 쓰기는 OS temp의 소유 fixture에서만 하고, 검토·위험 후보는 실행되지 않는 문장만 쓴다.
const REVIEW_LINE = '설치 직후 `node scripts/check.mjs`를 실행하세요.';
const auditReferences = '.agents/skills/skill-audit/references';
const publishedAt = root => path.join(root, 'skills');
const compactSkill = (root, name, body = '') =>
  write(sourceAt(root, name + '/SKILL.md'), '---\nname: ' + name + '\ndescription: ' + name + ' fixture\n---\n\n# ' + name + '\n' + body);
const reviewSource = (root, name = 'grill-me', lines = 1) =>
  fs.appendFileSync(sourceAt(root, name + '/SKILL.md'), '\n' + (REVIEW_LINE + '\n\n').repeat(lines));
// 승인 ID 계약: [1, 규칙 버전, 후보 지문, 경로, 파일 SHA-256, 규칙 ID, 줄]의 UTF-8 SHA-256.
const approvalFor = (error, row, rulesVersion = error.rulesVersion, candidate = error.digest) =>
  hash(JSON.stringify([1, rulesVersion, candidate, row.path, row.sha256, row.ruleId, row.line]));
// staging·backup 폴더만 센다. fixture 표식 파일도 같은 접두어를 쓴다.
const leftovers = (root, readdir = fs.readdirSync) => readdir(root, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && entry.name.startsWith('.grill-us-skills-')).map(entry => entry.name);

/** 거절한 교체는 어떤 것도 옮기지 않아야 한다. 옮겼다가 되돌린 경우는 snapshot만으로 구별되지 않는다. */
function refused(action, category, Type = SkillPublishError) {
  const rename = fs.renameSync, moves = [];
  fs.renameSync = (...args) => { moves.push(args); return rename(...args); };
  let error;
  try { assert.throws(action, caught => { error = caught; return caught instanceof Type; }); }
  finally { fs.renameSync = rename; }
  assert.equal(error.category, category, error.message);
  assert.deepEqual(moves, [], 'a refused publication moves nothing');
  return error;
}

/** 도구 사본을 실행하고 rename 호출 수를 함께 돌려준다. preload는 시험 실패 주입이다. */
function runTool(root, module, args, preloads = []) {
  const log = path.join(root, 'renames.log'), spy = path.join(root, 'rename-spy.mjs');
  write(spy, "import fs from 'node:fs';\nconst rename = fs.renameSync;\n" +
    "fs.renameSync = (...args) => { fs.appendFileSync(process.env.RENAME_LOG, args[0] + '\\n'); return rename(...args); };\n");
  fs.rmSync(log, { force: true });
  const result = spawnSync(process.execPath, [...[spy, ...preloads].flatMap(file => ['--import', pathToFileURL(file).href]), module, ...args],
    { encoding: 'utf8', env: { ...process.env, RENAME_LOG: log } });
  return { ...result, moves: fs.existsSync(log) ? read(log).split('\n').length - 1 : 0 };
}

/** 15개 이름만 갖춘 작은 원본. 판정 조합을 빠르게 확인하며 현재 전체 원본은 첫 시험과 결정성 시험이 검사한다. */
function compactFixture(t) {
  const root = fixture(t);
  for (const name of names) compactSkill(root, name);
  changeMetadata(root, value => { value.sourceFiles = names.map(name => name + '/SKILL.md'); });
  write(path.join(root, 'canary.txt'), 'unowned');
  return root;
}

test('shared conversions ignore unused references', t => {
  const root = compactFixture(t);
  const unused = 'grill-me/references/unused/SKILL.md';
  write(sourceAt(root, unused), '---\nmetadata: {}\n---\n');
  changeMetadata(root, value => value.sourceFiles.push(unused));
  const result = buildSkills({ repoRoot: root });
  assert(!result.files.some(file => file.includes('/unused/')));
});

test('shared conversions report the first invalid document in traversal order', t => {
  const root = compactFixture(t);
  const first = sourceAt(root, 'grill-me/SKILL.md'), original = read(first);
  write(first, original + '\n[invalid](file:///blocked.md)\n');
  write(sourceAt(root, 'backend-implementation/SKILL.md'),
    '---\nname: backend-implementation\ndescription: fixture\nmetadata: {}\n---\n');
  assert.throws(() => buildSkills({ repoRoot: root }), /절대 파일 URI/);
  write(first, original);
  assert.throws(() => buildSkills({ repoRoot: root }), /metadata는 block mapping/);
});

/** 문서에서 링크한 도우미는 원시 bytes 그대로 배포되므로 읽을 수 없는 후보를 만들 때 쓴다. */
function withChecker(root, bytes) {
  const checker = 'memory-execute/references/check-validation-map.mjs';
  fs.writeFileSync(sourceAt(root, checker), bytes);
  fs.appendFileSync(sourceAt(root, 'memory-execute/SKILL.md'), '\n[도우미](references/check-validation-map.mjs)\n');
  changeMetadata(root, value => value.sourceFiles.push(checker));
}

/** 빌드 도구와 검사기를 fixture 저장소로 복사한다. 실제 저장소의 --publish는 실행하지 않는다. */
function copyTool(root, replacements = []) {
  for (const file of ['scripts/build-skills.mjs', 'scripts/validate-skills.mjs', auditReferences + '/audit-core.mjs', auditReferences + '/audit-rules.mjs']) {
    let text = read(path.join(repository, file));
    if (file.endsWith('audit-rules.mjs')) for (const [from, to] of replacements) {
      assert.equal(text.split(from).length, 2, 'indicator must appear once: ' + from);
      text = text.replace(from, to);
    }
    write(path.join(root, file), text);
  }
  return path.join(root, 'scripts/build-skills.mjs');
}

test('a review candidate does not replace the published folder without approval', t => {
  const root = fixture(t), output = buildSkills({ repoRoot: root, outDir: publishedAt(root) }).outputRoot;
  const stable = snapshot(output);
  reviewSource(root);
  const error = refused(() => buildSkills({ repoRoot: root, outDir: output }), 'approval');
  assert.deepEqual(snapshot(output), stable);
  assert.deepEqual(leftovers(root), []);
  assert.equal(error.rulesVersion, RULESET.version);
  assert(!error.message.includes('scripts/check.mjs'), 'raw content is not reported');

  // 기본 dist 생성은 검사하지 않는다. 같은 바이트이므로 지적 파일·지문·승인 ID를 계약대로 대조한다.
  // grill-me 본문은 다른 스킬의 references에도 실리며 사본마다 별도 승인이 필요하다.
  const dist = buildSkills({ repoRoot: root }).outputRoot;
  const carrying = Object.keys(snapshot(dist)).filter(file => !file.endsWith('/') && read(path.join(dist, file)).includes(REVIEW_LINE)).sort();
  assert(carrying.length > 1 && carrying.includes('prj-grill-me/SKILL.md'), carrying.join());
  assert.deepEqual(error.findings.map(row => row.path), carrying, error.message);
  assert.equal(error.digest, collectLocal(fs.realpathSync.native(dist)).digest);
  for (const row of error.findings) {
    assert.deepEqual([row.ruleId, row.level], ['REVIEW-INSTALL', 'review']);
    assert.equal(row.sha256, hash(fs.readFileSync(path.join(dist, row.path))));
    assert.equal(row.approvalId, approvalFor(error, row));
    for (const part of [row.approvalId, row.sha256, row.path, row.reason]) assert(error.message.includes(part), part);
  }

  buildSkills({ repoRoot: root, outDir: output, auditApprovals: error.findings.map(row => row.approvalId) });
  assert.equal(checkPublishedSkills({ repoRoot: root }).outputRoot, output);
  assert(read(path.join(output, 'prj-grill-me/SKILL.md')).includes(REVIEW_LINE));
  assert.deepEqual(leftovers(root), []);
});

test('review approvals must match every finding of the current candidate exactly', t => {
  const root = compactFixture(t), output = publishedAt(root);
  reviewSource(root, 'grill-me', 2);
  reviewSource(root, 'memory-intake');
  const first = refused(() => buildSkills({ repoRoot: root, outDir: output }), 'approval');
  assert(!fs.existsSync(output), 'a refused first publication creates nothing');
  assert.deepEqual(first.findings.map(row => [row.ruleId, row.path]), [['REVIEW-INSTALL', 'prj-grill-me/SKILL.md'],
    ['REVIEW-INSTALL', 'prj-grill-me/SKILL.md'], ['REVIEW-INSTALL', 'prj-memory-intake/SKILL.md']], first.message);
  const ids = first.findings.map(row => row.approvalId);
  assert.deepEqual(ids, first.findings.map(row => approvalFor(first, row)));
  assert.equal(new Set(ids).size, 3);
  for (const auditApprovals of [
    ids.slice(0, 2), // 한 파일의 두 지적 중 하나만
    [...ids, 'f'.repeat(64)], // 추가 값
    first.findings.map(row => approvalFor(first, row, '2026-01-01.1')), // 다른 규칙 버전
    first.findings.map(row => approvalFor(first, row, first.rulesVersion, 'a'.repeat(64))), // 다른 후보
    first.findings.map(row => approvalFor(first, { ...row, path: 'prj-tester/SKILL.md' })), // 다른 파일
  ]) {
    refused(() => buildSkills({ repoRoot: root, outDir: output, auditApprovals }), 'approval');
    assert(!fs.existsSync(output));
  }
  for (const auditApprovals of [[...ids, ids[0]], [ids[0].toUpperCase()], [''], ['*'], ['all'], ids[0], [null], null]) {
    assert.match(refused(() => buildSkills({ repoRoot: root, outDir: output, auditApprovals }), 'approval').message, /승인 값/);
  }
  assert.deepEqual(leftovers(root), []);

  buildSkills({ repoRoot: root, outDir: output, auditApprovals: [...ids].reverse() });
  const stable = snapshot(output);
  // 검토 문장이 다른 파일로 옮겨가면 앞 승인은 쓸 수 없다.
  compactSkill(root, 'grill-me');
  reviewSource(root, 'memory-plan', 2);
  refused(() => buildSkills({ repoRoot: root, outDir: output, auditApprovals: ids }), 'approval');
  assert.deepEqual(snapshot(output), stable);
  // 검토 지적이 없어지면 남은 승인 값은 거절하고 승인 없이 교체한다.
  compactSkill(root, 'memory-intake');
  compactSkill(root, 'memory-plan');
  assert.match(refused(() => buildSkills({ repoRoot: root, outDir: output, auditApprovals: ids }), 'approval').message, /승인할 검토 지적이 없는데/);
  assert.deepEqual(snapshot(output), stable);
  buildSkills({ repoRoot: root, outDir: output });
  assert.equal(checkPublishedSkills({ repoRoot: root }).outputRoot, output);
  // 비공개 dist 출력에는 승인 값을 받지 않는다.
  assert.match(refused(() => buildSkills({ repoRoot: root, auditApprovals: ids }), 'approval').message, /공개 skills/);
  assert(!fs.existsSync(outputAt(root)));
  assert.equal(read(path.join(root, 'canary.txt')), 'unowned');
});

test('every spelling that reaches the published folder is audited and look-alike paths are refused', t => {
  const root = compactFixture(t), output = publishedAt(root);
  buildSkills({ repoRoot: root, outDir: output });
  const stable = snapshot(output);
  reviewSource(root);
  for (const outDir of [root + '/skills/', path.join(root, 'dist') + '/../skills', root.replaceAll('\\', '/') + '//skills']) {
    refused(() => buildSkills({ repoRoot: root, outDir }), 'approval');
  }
  for (const outDir of [path.join(root, 'SKILLS'), path.join(root, 'Skills'), output + '.', output + ' ']) {
    assert.throws(() => buildSkills({ repoRoot: root, outDir }), /출력/);
  }
  assert.deepEqual(snapshot(output), stable);
  assert.deepEqual(leftovers(root), []);
  buildSkills({ repoRoot: root });
});

test('danger and incomplete candidates are refused with or without approvals', async t => {
  // 위험: 검사기의 공개 지표 하나를 fixture 파일 지문으로 바꾼 도구 사본을 쓴다. 실제 표본은 쓰지 않는다.
  const root = compactFixture(t), output = publishedAt(root);
  const marked = () => compactSkill(root, 'tester', '\n표식 문장.\n');
  marked();
  const flagged = hash(fs.readFileSync(path.join(buildSkills({ repoRoot: root }).outputRoot, 'prj-tester/SKILL.md')));
  compactSkill(root, 'tester');
  const module = copyTool(root, [[RULESET.indicators.find(item => item.id === 'file:helper-surge').value, flagged]]);
  const tool = await import(pathToFileURL(module).href);
  tool.buildSkills({ outDir: output });
  const stable = snapshot(output);
  marked();
  const danger = refused(() => tool.buildSkills({ outDir: output }), 'danger', tool.SkillPublishError);
  assert.deepEqual(danger.findings.map(row => [row.ruleId, row.level, row.path, row.approvalId]), [['IOC-FILE', 'danger', 'prj-tester/SKILL.md', null]], danger.message);
  refused(() => tool.buildSkills({ outDir: output, auditApprovals: [approvalFor(danger, danger.findings[0])] }), 'danger', tool.SkillPublishError);
  reviewSource(root);
  const mixed = refused(() => tool.buildSkills({ outDir: output }), 'danger', tool.SkillPublishError);
  assert.deepEqual(mixed.findings.map(row => [row.level, row.approvalId]), [['review', null], ['danger', null]], mixed.message);
  const cli = runTool(root, module, ['--publish']);
  assert.equal(cli.status, 1, cli.stderr);
  assert.match(cli.stderr, /위험 지적/);
  assert.equal(cli.moves, 0);
  assert.deepEqual(snapshot(output), stable);
  assert.deepEqual(leftovers(root), []);

  // 미완료: 디코딩 불가, 열지 않는 압축 형식, 판정 상한 초과.
  for (const [code, bytes] of [['undecodable', Buffer.from([0x2f, 0x2f, 0xff, 0x0a])], ['opaque', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0a])],
    ['limit', Buffer.alloc(2 * 1024 * 1024 + 1, 0x20)]]) {
    const other = compactFixture(t), target = publishedAt(other);
    buildSkills({ repoRoot: other, outDir: target });
    const before = snapshot(target);
    withChecker(other, bytes);
    const error = refused(() => buildSkills({ repoRoot: other, outDir: target }), 'incomplete');
    assert(error.gaps.some(gap => gap.code === code && gap.path === 'prj-memory-execute/references/check-validation-map.mjs'), error.message);
    assert.equal(error.digest, null);
    refused(() => buildSkills({ repoRoot: other, outDir: target, auditApprovals: ['b'.repeat(64)] }), 'incomplete');
    assert.deepEqual(snapshot(target), before);
    assert.deepEqual(leftovers(other), []);
  }

  // 미완료: 읽기 권한 거절과 검사 예외. 검사기의 읽기(숫자 플래그)만 실패시킨다.
  compactSkill(root, 'tester');
  compactSkill(root, 'grill-me', '\nUpdated.\n');
  const open = fs.openSync;
  for (const [fault, pattern] of [[() => Object.assign(new Error('simulated denial'), { errno: -4092, code: 'EACCES' }), /누락 denied/],
    [() => new Error('simulated audit defect'), /검사를 끝내지 못함/]]) {
    let error;
    fs.openSync = (file, flags, ...rest) => {
      if (typeof flags === 'number' && String(file).includes('.grill-us-skills-') && String(file).endsWith('SKILL.md')) throw fault();
      return open(file, flags, ...rest);
    };
    try { error = refused(() => buildSkills({ repoRoot: root, outDir: output }), 'incomplete'); }
    finally { fs.openSync = open; }
    assert.match(error.message, pattern);
    assert.deepEqual(snapshot(output), stable);
    assert.deepEqual(leftovers(root), []);
  }
});

test('a candidate changed around the audit is refused and the published folder stays', t => {
  const root = compactFixture(t), output = publishedAt(root), owner = '.grill-us-skills-build.json';
  buildSkills({ repoRoot: root, outDir: output });
  const stable = snapshot(output);
  compactSkill(root, 'grill-me', '\nUpdated.\n');
  const readdir = fs.readdirSync, readFile = fs.readFileSync;
  // 검사 뒤 첫 rename 전(기존 공개본의 두 번째 소유 확인 시점)에 staging을 바꾼다.
  // 소유 표식 끝의 공백 한 바이트는 소유 검사를 통과하므로 마지막 지문 대조만 잡는다.
  for (const [change, reason] of [
    [staging => fs.appendFileSync(path.join(staging, 'prj-tester/SKILL.md'), ' '), /다시 확인하지 못함/],
    [staging => fs.mkdirSync(path.join(staging, 'added')), /다시 확인하지 못함/],
    [staging => fs.appendFileSync(path.join(staging, owner), ' '), /검사 뒤 후보 바이트가 달라짐/]]) {
    let calls = 0, staging, error;
    fs.readdirSync = (folder, ...rest) => {
      if (folder === output && ++calls === 2) {
        const [name, ...others] = leftovers(root, readdir);
        assert(name && !others.length, 'one staging folder expected');
        staging = path.join(root, name);
        change(staging);
      }
      return readdir(folder, ...rest);
    };
    try { error = refused(() => buildSkills({ repoRoot: root, outDir: output }), 'changed'); }
    finally { fs.readdirSync = readdir; }
    assert(calls >= 2);
    assert.match(error.message, reason);
    assert.deepEqual(snapshot(output), stable);
    // 이번 실행이 만든 것과 다른 staging은 지우지 않고 알린다.
    assert(error.message.includes('임시 생성물 보존: ' + staging), error.message);
    assert.deepEqual(leftovers(root), [path.basename(staging)]);
    fs.rmSync(staging, { recursive: true });
  }

  // 검사 전에 파일을 바꾸거나 사용자 파일을 끼우고 build.json·소유 표식까지 맞춰 소유 검사를 통과해도,
  // 기대한 바이트와 다르면 거절하고 그 staging을 지우지 않는다.
  const relist = (staged, file) => {
    const digest = hash(readFile(path.join(staged, file)));
    const audit = JSON.parse(readFile(path.join(staged, 'build.json'), 'utf8'));
    const entry = audit.files.find(item => item.path === file);
    if (entry) entry.sha256 = digest;
    else audit.files.push({ path: file, sha256: digest });
    const bytes = JSON.stringify(audit, null, 2) + '\n';
    fs.writeFileSync(path.join(staged, 'build.json'), bytes);
    const marker = JSON.parse(readFile(path.join(staged, owner), 'utf8'));
    Object.assign(marker.files, { [file]: digest, 'build.json': hash(bytes) });
    fs.writeFileSync(path.join(staged, owner), JSON.stringify(marker, null, 2) + '\n');
  };
  for (const [file, content] of [['prj-tester/SKILL.md', 'changed\n'], ['prj-tester/notes.txt', 'user notes\n']]) {
    let staged, error;
    fs.readFileSync = (target, ...rest) => {
      if (!staged && typeof target === 'string' && path.basename(target) === owner &&
          path.basename(path.dirname(target)).startsWith('.grill-us-skills-')) {
        staged = path.dirname(target);
        fs.appendFileSync(path.join(staged, file), content);
        relist(staged, file);
      }
      return readFile(target, ...rest);
    };
    try { error = refused(() => buildSkills({ repoRoot: root, outDir: output }), 'changed'); }
    finally { fs.readFileSync = readFile; }
    assert.match(error.message, /기대와 다른 후보 바이트/);
    assert(error.message.includes('임시 생성물 보존: ' + staged + ' (이번 실행이 만든 것과 다른 항목: '), error.message);
    assert.deepEqual(snapshot(output), stable);
    assert(read(path.join(staged, file)).endsWith(content), 'changed or added data is kept');
    fs.rmSync(staged, { recursive: true });
  }

  // 첫 게시에서도 검사 뒤 바이트가 달라지면 만들지 않는다. 검사기가 staging을 읽은 뒤 첫 skills/ 확인 때 바꾼다.
  const fresh = compactFixture(t), target = publishedAt(fresh);
  const open = fs.openSync, lstat = fs.lstatSync;
  let inspected = false, staged, error;
  fs.openSync = (file, flags, ...rest) => {
    if (typeof flags === 'number' && /[\\/]\.grill-us-skills-[^\\/]+[\\/]/.test(String(file))) inspected = true;
    return open(file, flags, ...rest);
  };
  fs.lstatSync = (file, ...rest) => {
    if (inspected && !staged && file === target) {
      staged = path.join(fresh, leftovers(fresh)[0]);
      fs.appendFileSync(path.join(staged, owner), ' ');
    }
    return lstat(file, ...rest);
  };
  try { error = refused(() => buildSkills({ repoRoot: fresh, outDir: target }), 'changed'); }
  finally { fs.openSync = open; fs.lstatSync = lstat; }
  assert.match(error.message, /검사 뒤 후보 바이트가 달라짐/);
  assert(error.message.includes('임시 생성물 보존: ' + staged), error.message);
  assert(!fs.existsSync(target));

  // 백업 직후 마지막 rename이 실패하면 승인한 교체도 이전 공개본을 복원한다.
  reviewSource(root);
  const ids = refused(() => buildSkills({ repoRoot: root, outDir: output }), 'approval').findings.map(row => row.approvalId);
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (to === output && !path.basename(from).startsWith('.grill-us-skills-backup-')) throw new Error('simulated final rename failure');
    return rename(from, to);
  };
  try { assert.throws(() => buildSkills({ repoRoot: root, outDir: output, auditApprovals: ids }), /simulated/); }
  finally { fs.renameSync = rename; }
  assert.deepEqual(snapshot(output), stable);
  assert.deepEqual(leftovers(root), []);
  assert.equal(read(path.join(root, 'canary.txt')), 'unowned');
});

test('CLI publication uses the same gate and only --publish accepts repeated approvals', t => {
  const root = compactFixture(t), output = publishedAt(root), module = copyTool(root);
  const cli = (...args) => runTool(root, module, args);
  const first = cli('--publish');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.moves, 1, 'the rename log records a first publication');
  const stable = snapshot(output);
  reviewSource(root, 'grill-me', 2);
  const blocked = cli('--publish');
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.equal(blocked.moves, 0);
  const ids = [...blocked.stderr.matchAll(/승인 ID ([0-9a-f]{64})/g)].map(match => match[1]);
  assert.equal(ids.length, 2, blocked.stderr);
  for (const part of ['규칙 버전 ' + RULESET.version, 'REVIEW-INSTALL', 'prj-grill-me/SKILL.md', 'SHA-256 ']) assert(blocked.stderr.includes(part), part);
  assert(!blocked.stderr.includes('scripts/check.mjs'));
  const partial = cli('--publish', '--approve-audit', ids[0]);
  assert.deepEqual([partial.status, partial.moves], [1, 0], partial.stderr);
  for (const args of [['--approve-audit', ids[0]], ['--check-published', '--approve-audit', ids[0]], ['--publish', '--approve-audit'],
    ['--publish', '--publish'], ['--publish', '--approve-audit=' + ids[0]], ['--publish', '--force']]) {
    const result = cli(...args);
    assert.deepEqual([result.status, result.moves], [1, 0], args.join(' '));
    assert.match(result.stderr, /사용법/);
  }
  for (const values of [[''], ['all'], [ids[0].toUpperCase()], [ids.join(',')], [ids[0], ids[0]]]) {
    const result = cli('--publish', ...values.flatMap(value => ['--approve-audit', value]));
    assert.deepEqual([result.status, result.moves], [1, 0], values.join(' '));
    assert.match(result.stderr, /승인 값/);
  }
  assert.deepEqual(snapshot(output), stable);
  assert(!fs.existsSync(outputAt(root)), 'rejected arguments write nothing');
  const approved = cli('--approve-audit', ids[1], '--publish', '--approve-audit', ids[0]);
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(approved.moves, 2, 'the rename log records the backup and the swap');
  const updated = snapshot(output);
  assert.notDeepEqual(updated, stable);
  assert.equal(cli('--check-published').status, 0);
  assert.deepEqual(leftovers(root), []);

  // 읽기 권한 거절·검사 예외·판정 상한 초과·열지 않는 압축 형식도 CLI에서 승인과 무관하게 교체하지 않는다.
  const failReads = (name, error) => {
    const file = path.join(root, name);
    write(file, "import fs from 'node:fs';\nconst open = fs.openSync;\nfs.openSync = (file, flags, ...rest) => {\n" +
      "  if (typeof flags === 'number' && String(file).includes('.grill-us-skills-') && String(file).endsWith('SKILL.md')) {\n" +
      '    throw ' + error + ';\n  }\n  return open(file, flags, ...rest);\n};\n');
    return runTool(root, module, ['--publish'], [file]);
  };
  const denied = failReads('deny.mjs', "Object.assign(new Error('simulated denial'), { errno: -4092, code: 'EACCES' })");
  assert.deepEqual([denied.status, denied.moves], [1, 0], denied.stderr);
  assert.match(denied.stderr, /검사 미완료[\s\S]*누락 denied/);
  assert.doesNotMatch(denied.stderr, /다른 후보 바이트/);
  const broken = failReads('break.mjs', "new Error('simulated audit defect')");
  assert.deepEqual([broken.status, broken.moves], [1, 0], broken.stderr);
  assert.match(broken.stderr, /후보 검사를 끝내지 못함/);
  withChecker(root, Buffer.alloc(2 * 1024 * 1024 + 1, 0x20));
  for (const [code, bytes] of [['limit', null], ['opaque', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x0a])]]) {
    if (bytes) fs.writeFileSync(sourceAt(root, 'memory-execute/references/check-validation-map.mjs'), bytes);
    for (const args of [['--publish'], ['--publish', ...ids.flatMap(id => ['--approve-audit', id])]]) {
      const result = cli(...args);
      assert.deepEqual([result.status, result.moves], [1, 0], result.stderr);
      assert.match(result.stderr, new RegExp('검사 미완료[\\s\\S]*누락 ' + code));
    }
  }
  assert.deepEqual(snapshot(output), updated);
  assert.deepEqual(leftovers(root), []);
});
