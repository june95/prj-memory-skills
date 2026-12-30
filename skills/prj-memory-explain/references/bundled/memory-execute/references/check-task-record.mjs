import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// task.md 한 개의 구조와 상태 값을 읽기 전용으로 점검한다.
// 사용법: node check-task-record.mjs <task.md> --mode <registration|completion|gate> [--unstaged]
// exit 0 통과, 1 식별한 문제, 2 입력 오류. 출력은 JSON 하나이고 코드·줄 번호·짧은 값만 담는다.

// 값 목록은 conventions.md Task Fields·Workflow와 같다. Verdict는 templates.md Task 템플릿의 초기값과
// commit-check.md Quality Gate 7단계의 값이다. 정본이 바뀌면 테스트가 이 목록과의 차이를 알린다.
export const taskStatuses = Object.freeze(['pending', 'in_progress', 'blocked', 'done']);
export const commitPolicies = Object.freeze(['auto', 'none', 'check_only']);
export const stages = Object.freeze(['reference', 'design-guide-update', 'implementation', 'review', 'review-action',
  'test', 'guide-update', 'refactor', 'commit-check', 'commit']);
export const applicabilities = Object.freeze(['필수', '필요 시', '해당 없음']);
export const executionStatuses = Object.freeze(['pending', 'running', 'passed', 'skipped', 'failed', 'blocked', 'stale']);
export const commitStatuses = Object.freeze(['pending', 'prepared', 'committed', 'failed', 'skipped']);
export const verdicts = Object.freeze(['pending', 'ready', 'blocked']);

const modes = ['registration', 'completion', 'gate'];
const limit = 2 * 1024 * 1024;
const initial = '아직 수행하지 않음';
const workflowHeader = ['Stage', 'Applicability', 'Reason / Trigger', 'Status', 'Evidence'];
const emptyReasons = new Set(['', '-', '—', '없음']);
// U+FFFD(대체 문자)다. 원문에 그 문자를 직접 두지 않는다.
const replacementCharacter = String.fromCharCode(0xfffd);
const time = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?[+-]\d{2}:\d{2}`;
const judgmentStart = new RegExp(`판정: ${time} · 규약: `, 'g');
const requestLine = new RegExp(`^1단계 요청: (?:(${time})|미확인\\(.+\\)) · 보류: (.+)$`);
// 요청 줄처럼 보이는 줄이다. 인용·목록 표시 뒤에 둔 줄도 센다.
const requestLike = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?1단계 요청:/;
// 인라인 코드 밖에서 HTML 태그·주석·처리 명령이나 자동 링크를 여는 표기다.
const htmlOpen = /<[!?]|<\/?[A-Za-z]/g;
const blankLine = /^[ \t]*$/;

// 템플릿 제목과 순서다. optional은 있을 때만 순서와 중복을 본다. 3단계 제목은 Constraints 절 안에서만 찾는다.
const outline = [
  { level: 1, title: 'Task:', prefix: true },
  { level: 2, title: 'Metadata' },
  { level: 2, title: 'Status:', prefix: true },
  { level: 2, title: 'Goal' },
  { level: 2, title: 'Decision Summary' },
  { level: 2, title: 'Bug Investigation', optional: true },
  { level: 2, title: 'Scope' },
  { level: 2, title: 'Dependencies' },
  { level: 2, title: 'Constraints' },
  { level: 3, title: 'Must' },
  { level: 3, title: 'Must Not' },
  { level: 3, title: 'Ask First', optional: true },
  { level: 2, title: 'Guide Alignment' },
  { level: 2, title: 'Implementation' },
  { level: 2, title: 'Acceptance Criteria' },
  { level: 2, title: 'Workflow' },
  { level: 2, title: 'Validation' },
  { level: 2, title: 'Commit Message' },
  { level: 2, title: 'Completion Check' },
  { level: 2, title: 'Progress' },
  { level: 2, title: 'Change Log' },
].map(item => ({ ...item, display: '#'.repeat(item.level) + ' ' + item.title }));

const metadataFormats = [
  ['Plan ID', value => /^\d{4}-\d{2}-\d{2}-\S+$/.test(value)],
  ['Phase ID', value => /^P\d{2}-\S+$/.test(value)],
  ['Task ID', value => /^P\d{2}-T\d{2}$/.test(value)],
  ['Type', value => value !== ''],
  ['Source', value => value !== ''],
  ['Blueprint Revision', value => /^[1-9]\d*$/.test(value)],
  ['Commit Policy', value => commitPolicies.includes(value)],
];

class InputError extends Error {
  constructor(code, file, line) {
    super(code);
    this.code = code;
    this.file = file;
    this.line = line;
  }
}

// 출력 값은 짧게 자르고 제어·서식 문자와 줄·문단 구분 문자를 지운다. 기록의 문단을 출력에 옮기지 않기 위해서다.
// 대리 쌍을 가르지 않도록 코드 포인트 단위로 자른다.
function short(value) {
  const characters = [...String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')];
  return characters.length > 80 ? characters.slice(0, 80).join('') + '…' : characters.join('');
}

// 경로를 위에서부터 구성요소마다 lstat해, 링크·junction이 있으면 대상을 열기 전에 거절한다.
function rejectLinks(selected, fail) {
  const { root } = path.parse(selected);
  let current = root;
  for (const part of selected.slice(root.length).split(path.sep)) {
    if (!part) continue;
    current = path.join(current, part);
    let entry;
    try {
      entry = fs.lstatSync(current);
    } catch (error) {
      fail(error.code ?? 'unreadable');
    }
    if (entry.isSymbolicLink()) fail('link-in-path');
  }
}

// 제한된 크기의 일반 파일 한 개만 읽는다. 경로의 링크·junction은 따라가지 않고, FIFO는 읽기 전에 거절한다.
// 구성요소 검사 뒤 realpath로 한 번 더 대조한다. 인용 보고서는 하드 링크도 받지 않는다.
function readRecord(file, label, gate) {
  const selected = path.resolve(file);
  const identity = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const fail = code => { throw new InputError(code, label); };
  const checkPath = () => {
    rejectLinks(selected, fail);
    let real;
    let entry;
    try {
      real = fs.realpathSync.native(selected);
      entry = fs.lstatSync(selected, { bigint: true });
    } catch (error) {
      fail(error.code ?? 'unreadable');
    }
    if (identity(real) !== identity(selected)) fail('link-in-path');
    if (!entry.isFile()) fail('not-regular-file');
    if (label !== 'task.md' && entry.nlink !== 1n) fail('hard-link');
    return entry;
  };
  const expected = checkPath();
  let fd;
  try {
    fd = fs.openSync(selected, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    fail(error.code ?? 'unreadable');
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || expected.dev !== opened.dev || expected.ino !== opened.ino) fail('changed-during-read');
    if (opened.size > BigInt(limit)) fail('too-large');
    const bytes = Buffer.alloc(Number(opened.size) + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > limit) fail('too-large');
    const after = checkPath();
    if (size !== Number(opened.size) || opened.dev !== after.dev || opened.ino !== after.ino ||
        opened.size !== after.size || opened.mtimeNs !== after.mtimeNs) fail('changed-during-read');
    if (gate) {
      gate.taskSHA256 = createHash('sha256').update(bytes.subarray(0, size)).digest('hex');
      // 보고서를 확인하는 동안 task.md가 교체되거나 바뀌었으면 이전 결과로 통과시키지 않는다.
      gate.verify = () => {
        const current = checkPath();
        if (['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => current[key] !== opened[key])) fail('changed-during-read');
      };
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
    } catch {
      fail('invalid-utf8');
    }
  } finally {
    fs.closeSync(fd);
  }
}

// 이름이 파일 시스템의 한도보다 길면 그런 파일은 있을 수 없으므로 없는 것으로 본다. Windows는 이 경우에도 ENOENT를 준다.
const absent = error => ['ENOENT', 'ENAMETOOLONG'].includes(error.code);

// 같은 폴더의 인용 보고서는 없으면 null이다. 있으면 task.md와 같은 조건으로 읽는다.
function readSibling(directory, name, label = name) {
  try {
    fs.lstatSync(path.join(directory, name));
  } catch (error) {
    if (absent(error)) return null;
    throw new InputError(error.code ?? 'unreadable', label);
  }
  return readRecord(path.join(directory, name), label);
}

// 인라인 코드(같은 길이의 백틱 열로 닫힌 부분)를 뺀 글이다. 닫히지 않은 백틱 열은 글자로 둔다.
// 홀수 개의 백슬래시 바로 뒤 백틱은 글자라서 코드를 열지 못하고, 그 열의 나머지 백틱이 코드를 연다.
// 닫는 열은 코드 안이라 이스케이프가 없다(CommonMark). 링크 대상·제목 안의 백틱은 구별하지 않는다.
// 길이마다 다음 백틱 열의 위치를 앞으로만 옮겨, 줄 길이에 비례하는 시간에 끝난다.
function withoutCode(text, replacement = '') {
  const runs = [];
  for (let index = 0; index < text.length;) {
    if (text[index] !== '`') {
      index++;
      continue;
    }
    let slashes = 0;
    while (text[index - slashes - 1] === '\\') slashes++;
    const start = index;
    while (text[index] === '`') index++;
    runs.push({ start, length: index - start, escaped: slashes % 2 === 1 });
  }
  const byLength = new Map();
  runs.forEach((run, index) => {
    if (!byLength.has(run.length)) byLength.set(run.length, { list: [], next: 0 });
    byLength.get(run.length).list.push(index);
  });
  let result = '';
  let cursor = 0;
  for (let index = 0; index < runs.length;) {
    const run = runs[index];
    const length = run.escaped ? run.length - 1 : run.length;
    const same = byLength.get(length);
    if (same) while (same.next < same.list.length && same.list[same.next] <= index) same.next++;
    if (!same || same.next >= same.list.length) {
      index++;
      continue;
    }
    const closing = same.list[same.next];
    const start = run.start + run.length - length;
    const end = runs[closing].start + runs[closing].length;
    // null은 원문과 같은 인덱스로 링크의 표시 이름을 읽어야 할 때만 쓴다.
    result += text.slice(cursor, start) + (replacement === null ? '\x00'.repeat(end - start) : replacement);
    cursor = end;
    index = closing + 1;
  }
  return result + text.slice(cursor);
}

// 줄마다 해석할 글을 둔다. 코드 펜스와 줄 맨 앞에서 연 HTML 주석 안의 줄은 빈 줄로 둔다.
// 렌더링에서 숨거나 해석이 갈릴 수 있는 내용은 해석하지 않고 입력 오류로 멈춘다. 오류에는 그 줄 번호를 둔다.
// - html-block: 인라인 코드 밖에서 HTML 태그·주석·처리 명령이나 자동 링크를 여는 표기, 주석을 닫은 뒤 같은 줄의 글
// - unclosed-block: 닫히지 않은 코드 펜스·주석(줄은 연 줄)
// - line-separator: 줄 끝이 아닌 CR, U+2028·U+2029
function scan(text, label) {
  const lines = [];
  let fence;
  let comment = false;
  let opened = 0;
  let afterHeading = false;
  let inTable = false;
  let inValidation = false;
  const scanCells = line => inValidation ? validationCells(line)?.values : cells(line);
  const physical = text.split(/\r?\n/);
  for (const [index, raw] of physical.entries()) {
    const number = index + 1;
    const fail = code => { throw new InputError(code, label, number); };
    if (/[\r\p{Zl}\p{Zp}]/u.test(raw)) fail('line-separator');
    const blank = { number, text: '', raw };
    if (afterHeading && (blankLine.test(raw) || indentation(raw).column >= 4)) {
      lines.push(blank);
      continue;
    }
    afterHeading = false;
    const marker = raw.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      inTable = false;
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && /^[ \t]*$/.test(marker[2])) fence = undefined;
      lines.push(blank);
      continue;
    }
    if (comment || /^ {0,3}<!--/.test(raw)) {
      inTable = false;
      if (!comment) opened = number;
      const close = raw.indexOf('-->', comment ? 0 : raw.indexOf('<!--') + 2);
      if (close >= 0) {
        if (raw.slice(close + 3).trim()) fail('html-block');
        comment = false;
      } else {
        comment = true;
      }
      lines.push(blank);
      continue;
    }
    // 백틱 펜스의 정보 문자열에 백틱이 있으면 펜스가 아니다(CommonMark).
    if (marker && !(marker[1][0] === '`' && marker[2].includes('`'))) {
      inTable = false;
      fence = marker[1];
      opened = number;
      lines.push(blank);
      continue;
    }
    const heading = headingOf(raw);
    if (heading && heading.level <= 2) inValidation = heading.level === 2 && heading.title === 'Validation';
    afterHeading = raw.startsWith('#') && Boolean(heading);
    const row = scanCells(raw);
    inTable = Boolean(row) && (inTable || delimiterRow(row, scanCells(physical[index + 1] ?? '')));
    if (raw.includes('<')) {
      const views = inTable ? row : [raw, ...(row ?? [])];
      if (views.some(s => containsHtml(withoutCode(s, '\x00')))) fail('html-block');
    }
    lines.push({ number, text: raw, raw });
  }
  if (fence || comment) throw new InputError('unclosed-block', label, opened);
  return lines;
}

function headingOf(text) {
  const match = text.match(/^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/);
  if (!match) return null;
  return { level: match[1].length, title: match[2].replace(/[ \t]#+[ \t]*$/, '').trim() };
}

// GFM 표 행을 칸으로 나눈다. 바로 앞 글자가 백슬래시인 파이프는 칸 구분자가 아니다(cmark-gfm·markdown-it과 같다).
// 들여쓰기가 4칸 이상(탭은 4칸 단위로 펼침)인 줄과 파이프로 시작하지 않는 줄은 행이 아니다.
function indentation(text) {
  let column = 0;
  let start = 0;
  while (text[start] === ' ' || text[start] === '\t') {
    column = text[start] === '\t' ? column + 4 - (column % 4) : column + 1;
    start++;
  }
  return { column, start };
}

function cells(text) {
  const { column, start } = indentation(text);
  if (column >= 4 || text[start] !== '|') return null;
  let end = text.length;
  while (end > start && (text[end - 1] === ' ' || text[end - 1] === '\t')) end--;
  const values = [];
  let current = '';
  let closed = false;
  for (let index = start + 1; index < end; index++) {
    const char = text[index];
    if (char === '\\' && index + 1 < end && text[index + 1] === '|') {
      current += '|';
      index++;
      closed = false;
    } else if (char === '|') {
      values.push(current);
      current = '';
      closed = true;
    } else {
      current += char;
      closed = false;
    }
  }
  if (!closed) values.push(current);
  return values.map(value => value.trim());
}

// 두 CLI를 각각 한 파일로 배포하므로 Validation 전용 판독 규칙은 같은 입력으로 회귀 검사한다.
function validationCells(line) {
  if (!line.includes('|') || /^(?: {4}| {0,3}\t)/.test(line)) return null;
  const values = [];
  let start = 0;
  for (let i = line.indexOf('|'); i >= 0; i = line.indexOf('|', i + 1)) {
    let slashes = 0;
    while (line[i - slashes - 1] === '\\') slashes++;
    if (slashes % 2) continue;
    values.push(line.slice(start, i).trim().replaceAll('\\|', '|'));
    start = i + 1;
  }
  if (!start) return null;
  const left = /^ {0,3}\|/.test(line);
  const right = /^[ \t]*$/.test(line.slice(start));
  if (left) values.shift();
  if (!right) values.push(line.slice(start).trim().replaceAll('\\|', '|'));
  return { values, left, right };
}

function validationTable(lines) {
  const result = { rows: [] };
  const candidates = lines.map(({ line }) => validationCells(line));
  const divider = row => row && row.values.length && row.values.every(value => /^:?-{3,}:?$/.test(value));
  const start = candidates.findIndex((row, i) => row &&
    (row.left || row.right || row.values.includes('Criteria') || divider(candidates[i + 1])));
  // 첫 구조 오류로 통과를 막되 뒤에 남은 Criteria를 누락된 AC로 잘못 보고하지 않는다.
  function invalid(index, message, duplicate = false) {
    result.error ??= { number: lines[index]?.number, message, duplicate };
    return result;
  }
  // 셀 trim()이 단독 CR이나 유니코드 줄 구분자를 지우기 전에 원래 물리 줄을 확인한다.
  const broken = candidates.findIndex((row, i) => row && (row.left || row.right) && /[\r\u2028\u2029]/.test(lines[i].line));
  if (broken >= 0) return invalid(broken, 'Validation 표 행에 줄 구분 문자가 있습니다');
  if (start < 0) return invalid(start, 'Validation에 Criteria 헤더가 있는 단일 표가 필요합니다.');
  const header = candidates[start];
  const width = header.values.length;
  const expected = header.values.indexOf('Expected Result');
  const column = header.values.indexOf('Criteria');
  if (!header.left || !header.right) invalid(start, 'Validation 표의 양끝에 파이프가 필요합니다');
  if (column < 0 || column !== header.values.lastIndexOf('Criteria')) return invalid(start, '표에 Criteria 열이 한 개 필요합니다');
  const rule = candidates[start + 1];
  if (!rule) return invalid(start, 'Validation 표 구분 행이 필요합니다');
  if (!divider(rule) || !rule.left || !rule.right || rule.values.length !== width) {
    invalid(start + 1, 'Validation 표 구분 행 형식 오류');
  }
  let ended = false;
  for (let i = start + 2; i < lines.length; i++) {
    const row = candidates[i];
    if (!row) {
      ended = true;
      continue;
    }
    const next = candidates[i + 1];
    if (row.values.includes('Criteria') && divider(next) && next.values.length === row.values.length) {
      return invalid(i, 'Validation 표 중복', true);
    }
    if (divider(row)) return invalid(i, 'Validation 표에 구분 행이 더 있습니다');
    if (ended) {
      if (row.left || row.right) return invalid(i, 'Validation 표 뒤에 분리된 표 행이 있습니다');
      continue;
    }
    const criteria = row.values[column];
    if (!row.left || !row.right || row.values.length !== width || !criteria) invalid(i, 'Validation 표 행 형식 오류');
    if (criteria) result.rows.push({ criteria, number: lines[i].number, expected: row.values[expected] ?? '' });
  }
  return result.rows.length ? result : invalid(start, 'Validation 표에 데이터 행이 필요합니다');
}

const delimiterRow = (header, rule) => Boolean(rule && rule.length === header.length && rule.every(value => /^:?-+:?$/.test(value)));

// 절 안의 표(머리 행과 구분 행이 있는 것)를 차례로 모두 찾는다. accept로 머리 행을 고를 수 있다.
function tablesIn(lines) {
  const tables = [];
  for (let index = 0; index + 1 < lines.length; index++) {
    const header = cells(lines[index].text);
    const rule = header && cells(lines[index + 1].text);
    if (!header || !delimiterRow(header, rule)) continue;
    const rows = [];
    let row = index + 2;
    for (; row < lines.length; row++) {
      const values = cells(lines[row].text);
      if (!values) break;
      rows.push({ values, number: lines[row].number });
    }
    tables.push({ header, number: lines[index].number, rows, following: lines[row] });
    index = row - 1;
  }
  return tables;
}

// GitHub 방식의 제목 앵커다. 같은 앵커가 겹치면 뒤에 -1, -2를 붙인다.
// 앵커마다 다음 번호를 기억해, 같은 제목이 많아도 앞의 번호를 처음부터 다시 세지 않는다.
function anchorsOf(headings) {
  const anchors = new Map();
  const next = new Map();
  for (const heading of headings) {
    const base = heading.title.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '').replace(/\s/g, '-');
    let anchor = base;
    while (anchors.has(anchor)) {
      const suffix = (next.get(base) ?? 0) + 1;
      next.set(base, suffix);
      anchor = base + '-' + suffix;
    }
    anchors.set(anchor, heading);
  }
  return anchors;
}

// 제목을 UTF-16 단위로 잇는 표(trie)다. 칸 앞부분을 한 번만 훑어 어떤 제목으로 시작하는지 본다.
// 노드 번호와 글자 단위를 한 수로 합쳐 Map 하나에 둔다.
function titleTrie(titles) {
  const edges = new Map();
  const ends = new Set();
  let nodes = 1;
  for (const title of titles) {
    let node = 0;
    for (let index = 0; index < title.length; index++) {
      const key = node * 0x10000 + title.charCodeAt(index);
      let next = edges.get(key);
      if (next === undefined) {
        next = nodes++;
        edges.set(key, next);
      }
      node = next;
    }
    ends.add(node);
  }
  return { edges, ends };
}

// 칸이 어떤 제목으로 시작하고 그 바로 뒤가 글자·숫자가 아니면 참이다.
function startsWithTitle(trie, cell) {
  let node = 0;
  for (let index = 0; index < cell.length; index++) {
    node = trie.edges.get(node * 0x10000 + cell.charCodeAt(index));
    if (node === undefined) return false;
    if (trie.ends.has(node) && !/^[\p{L}\p{N}]/u.test(cell.slice(index + 1, index + 3))) return true;
  }
  return false;
}

// 닫힌 꺾쇠 링크 대상만 허용한다. 잘못된 대상이나 제목에서 멈춘 위치도 반환해 같은 구간을 다시 훑지 않는다.
function angleDestination(text, start) {
  let index = start + 1;
  for (; index < text.length; index++) {
    const char = text[index];
    if (char === '\\' && /[<>\\]/.test(text[index + 1] ?? '')) index++;
    else if (char === '<' || char === '\x00') return { next: index };
    else if (char === '>') break;
  }
  if (index === text.length) return { next: index };
  const end = index + 1;
  index = end;
  while (text[index] === ' ' || text[index] === '\t') index++;
  if (text[index] !== ')' && index > end) {
    const quote = text[index];
    if (quote !== '"' && quote !== "'" && quote !== '(') return { next: index };
    const closing = quote === '(' ? ')' : quote;
    index++;
    for (; index < text.length; index++) {
      const char = text[index];
      if (char === '\x00' || (quote === '(' && char === '(')) return { next: index };
      if (char === '\\' && /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_\x60{|}~]/.test(text[index + 1] ?? '')) index++;
      else if (char === closing) break;
    }
    if (index === text.length) return { next: index };
    index++;
    while (text[index] === ' ' || text[index] === '\t') index++;
  }
  if (text[index] !== ')') return { next: index };
  return { next: index + 1, start, end, target: text.slice(start + 1, end - 1) };
}

// 링크 대상과 꺾쇠 구간을 앞에서 뒤로 읽는다. 대상을 엿보거나 해석하려고 파일 경로를 열지 않는다.
function linkSpans(text, closingIndex = (line, start) => line.indexOf(')', start)) {
  const links = [];
  const brackets = [];
  // 보통 링크 안에 다른 링크를 둘 수 없다. 이미지를 닫을 때는 바깥 링크가 계속 유효하다.
  let lastLinkStart = -1;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '\\') {
      index++;
    } else if (char === '!' && text[index + 1] === '[') {
      brackets.push({ index, image: true });
      index++;
    } else if (char === '[') {
      brackets.push({ index, image: false });
    } else if (char === ']' && brackets.length) {
      const opener = brackets.pop();
      if (text[index + 1] !== '(' || (!opener.image && opener.index <= lastLinkStart)) continue;
      const close = index;
      const start = index + 2;
      let link;
      if (text[start] === '<') {
        const angle = angleDestination(text, start);
        if (angle.target !== undefined) link = angle;
        index = angle.next - 1;
      } else {
        const end = closingIndex(text, start);
        if (end < 0) break;
        const target = text.slice(start, end).trim().split(/[ \t]/)[0];
        if (!target.includes('\x00')) link = { target };
        index = end;
      }
      if (link) {
        links.push({ ...link, open: opener.index, close, after: index + 1 });
        if (!opener.image) lastLinkStart = opener.index;
      }
    }
  }
  return links;
}

const linkTargets = text => linkSpans(text).map(link => link.target);

// 선행 판독과 같은 번호 경계다. 한글 조사가 바로 붙어도 번호이며 링크 밖의 반복 언급도 해당한다.
const dependencyId = /(?<![A-Za-z0-9_-])(?:P\d{2}-)?T\d{2,}(?![A-Za-z0-9_])/i;
const orderLabel = /(?:(?:실행|작업|진행|처리)[ \t]*순서|후속(?:[ \t]*Task)?|\b(?:execution|run)[ \t]+order)[*_\x60 \t]*[:：]/i;
const orderHeading = /^[ \t#>*+_\x60\d.)-]*(?:(?:실행|작업|진행|처리)[ \t]*)?순서[*_\x60 \t]*(?:[:：]|\x00|$)/;
const orderAction = /(?:앞에|앞서|뒤에|전에|후에|다음에|먼저|나중에|직렬(?:로)?|순차(?:로|적으로)?)[ \t]*(?:실행|진행|처리|수행)(?:한다|합니다|하고|해야|하자|하세요)?(?![가-힣])/;
const betweenLinks = /\x00[ \t*_]*(?:→|⇒|->|=>|←|<-|(?:실행|진행)[ \t*_]*[전후]|[앞뒤][ \t*_]*[,·]|다음에|뒤에|앞에)[ \t*_]*\x00/;
const dependencyDefinition = /^ {0,3}\[([^[\]]+)\]:[ \t]*(?:<[^<>]+>|[^\s<>]+)/;
const referenceKey = label => label.trim().replace(/\s+/g, ' ').toLowerCase();

// 선행 링크의 일반 대상에서 괄호 쌍과 따옴표 제목 안의 닫는 괄호를 건너뛴다.
// 기존 HTML·완료 근거 판독은 linkSpans의 기본 경계를 그대로 사용한다.
function dependencyLinkEnd(text, start) {
  let depth = 0;
  let quote = '';
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (char === '\\') i++;
    else if (quote) {
      if (char === quote) quote = '';
    } else if ((char === '"' || char === "'") && !depth && /[ \t]/.test(text[i - 1])) quote = char;
    else if (char === '(') depth++;
    else if (char === ')') {
      if (!depth) return i;
      depth--;
    }
  }
  return -1;
}

// 한 줄의 링크를 구분자 하나씩으로 바꾼다. 참조식은 같은 문서의 정의만 보고 대상은 열지 않는다.
function dependencyText(line, definitions) {
  const text = line.replace(dependencyDefinition, '').replaceAll('\x00', ' ');
  if (!text.includes('[')) return text;
  const parts = [];
  let end = text.length;
  // 닫힌 순서의 역순으로 읽어 링크 안 이미지가 바깥 링크에 포함되면 한 번만 뺀다.
  for (const { open, after } of linkSpans(text, dependencyLinkEnd).reverse()) {
    if (after > end) continue;
    parts.push(text.slice(after, end), '\x00');
    end = open;
  }
  parts.push(text.slice(0, end));
  return parts.reverse().join('').replace(/\[([^[\]]*)\](?:\[([^[\]]*)\])?/g, (whole, first, second) =>
    definitions.has(referenceKey(second || first)) ? '\x00' : whole);
}

// 등록할 때만 표시한다. 기존 구조 오류가 있는 중복 절에서도 각 본문 줄을 한 번씩 확인한다.
function warnDependencies(lines, headings, warnings) {
  const definitions = new Set();
  for (const { text } of lines) {
    const match = text.match(dependencyDefinition);
    if (match) definitions.add(referenceKey(match[1]));
  }
  const sections = headings.filter(heading => heading.level <= 2);
  for (const [index, heading] of sections.entries()) {
    if (heading.level !== 2 || heading.title !== 'Dependencies') continue;
    const end = sections[index + 1]?.index ?? lines.length;
    for (let i = heading.index + 1; i < end; i++) {
      const { text, number } = lines[i];
      if (!text) continue;
      const outside = dependencyText(text, definitions);
      if (dependencyId.test(outside) || orderLabel.test(outside) || orderHeading.test(outside) || orderAction.test(outside) || betweenLinks.test(outside)) {
        warnings.push({ code: 'dependency-declaration', line: number });
      }
    }
  }
}

// 경로·앵커를 추측하거나 파일을 열지 않는다. 실제 문서는 등록 담당과 worktrees가 확인한다.
const decisionId = /\d{4}-\d{2}-\d{2}-[\p{L}\p{N}\p{M}_.-]+/gu;
const decisionNumber = /(?<![a-z0-9])D\d{2,}(?![a-z0-9])/gi;
// Task 폴더에서 올라가는 결정 경로를 찾는다. docs/decisions/ 같은 일반 자료는 제외한다.
// 상위 이동 횟수와 실제 파일명은 decisionLink에서 따로 검증한다.
// 드라이브 문자와 file:도 로컬 경로다. 해당 결정의 표기 오류만 알리고 그 경로는 열지 않는다.
const externalDecision = file => /^(?:[a-z][a-z0-9+.-]+:|\/\/)/i.test(file) && !/^file:/i.test(file);
function decisionPath(file) {
  if (externalDecision(file)) return false;
  const local = file.replace(/^(?:file|[a-z]):/i, '');
  return /(?:^|(?:^|[/\\])(?:\.{1,2}|\.memory)[/\\])decisions[/\\]/i.test(local);
}

function decisionDestination(raw) {
  let file = raw.split('#', 1)[0];
  try { file = decodeURIComponent(file); } catch { /* 인코딩이 틀리면 원문으로 판정한다. */ }
  return decisionPath(file);
}

// 닫히지 않은 링크와 줄이 나뉜 링크는 임의로 조합하지 않는다.
function unresolvedDecision(text, nextLine = '') {
  if (/(?<![\p{L}\p{N}\p{M}_.-])\d{4}-\d{2}-\d{2}-[\p{L}\p{N}\p{M}_.-]+[ \t]+D\d{2,}(?![a-z0-9_])/iu.test(text)) return true;
  for (const [, raw] of text.matchAll(/\]\(\s*<?([^()\s<>\x00]+)/g)) {
    if (decisionDestination(raw)) return true;
  }
  if (/\]\([ \t]*$/.test(text)) {
    const continued = /^[ \t]*<?([^()\s<>\x00]+)/.exec(nextLine);
    if (continued && decisionDestination(continued[1])) return true;
  }
  return false;
}

// D01~03, D01·02의, D01/02처럼 구분자에 붙인 번호다. 날짜·소수·단위는 설명에 남긴다.
const shortRange = /^[·~–—,/-](\d{2,3})(?![0-9A-Za-z_%％]|[.-]\d|개월|시간|가지|이하|이상|파일|바이트|사례|[년월주일분초개건회명줄장자쪽행열])/u;

// 문서 전체에 붙인 DNN도 링크 안에 적어야 한다. 항목 링크의 "(D17 대체)"는 설명이다.
// 같은 번호를 되풀이하면 뒤에 다른 번호까지 붙어 있는지 계속 확인한다.
function followingNumber(suffix, item) {
  let tail = suffix.replace(/^[*_]+/, '');
  if (!item) tail = tail.trimStart().replace(/^(?:의\s*)?(?:[:：(（]\s*)?/, '');
  while (tail) {
    const short = item && shortRange.exec(tail);
    if (short) {
      const number = 'd' + short[1];
      if (number !== item) return number;
      tail = tail.slice(short[0].length);
      continue;
    }
    tail = tail.trimStart();
    const next = /^(?:(?:[·,~–—/+&-]|과|와|및|또는)\s*)?[*_\x60]*(D\d{2,})(?![a-z0-9])/i.exec(tail);
    if (!next) return;
    const number = next[1].toLowerCase();
    if (number !== item) return number;
    tail = tail.slice(next[0].length);
  }
}

const linkTitle = /^\s+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))$/;

function decisionLink(label, raw, markup, { prefix, suffix, registration }) {
  const ids = label.match(decisionId) ?? [];
  const rest = label.replace(decisionId, ' ');
  const numbers = new Set();
  for (const match of rest.matchAll(decisionNumber)) {
    numbers.add(match[0]);
    const end = shortRange.exec(rest.slice(match.index + match[0].length));
    if (end) numbers.add('D' + end[1]);
    if (numbers.size > 1) break;
  }
  const [number] = numbers;
  const named = ids.length > 0 && Boolean(number);
  // 꺾쇠 대상은 angleDestination이 검사한다. 잘못된 바깥 링크에 가려진 결정도 보류한다.
  const trailing = markup.slice(raw.length);
  const malformed = !markup.startsWith('<') && trailing !== '' && !linkTitle.test(trailing);
  if (malformed && (unresolvedDecision(markup) || (number && decisionDestination(markup)))) return { issue: 'target' };
  if (raw.includes('](') && !externalDecision(raw) && unresolvedDecision(raw)) return { issue: 'target' };

  const hash = raw.indexOf('#');
  let file, anchor;
  try {
    file = decodeURIComponent(hash < 0 ? raw : raw.slice(0, hash));
    anchor = hash < 0 ? '' : decodeURIComponent(raw.slice(hash + 1));
  } catch {
    return named || decisionDestination(raw) && number ? { issue: 'target' } : {};
  }
  const item = /^(d\d{2,})(?:-|$)/.exec(anchor)?.[1];
  const adjacent = followingNumber(suffix, item);
  const before = !anchor && ids.length && /(?:^|[^a-z0-9_])D\d{2,}\s*$/i.test(prefix);
  if (!named && !(decisionPath(file) && (number || item || adjacent || before))) return {};
  if (malformed) return { issue: 'target' };
  if (ids.length > 1 || numbers.size > 1) return { issue: 'multiple' };
  if (number && adjacent && adjacent !== number.toLowerCase()) return { issue: 'multiple' };
  if (!anchor) return { issue: 'anchor' };
  if (named && file !== '../../../../decisions/' + ids[0] + '.md') return { issue: 'path' };
  if (!/^(?:\.\.\/){4}decisions\/[^/\\:\p{Cc}]+\.md$/u.test(file)) return { issue: 'path' };
  if (registration && (!named || !number.startsWith('D'))) return { issue: 'label' };
  if (!item || (number && number.toLowerCase() !== item) || (adjacent && adjacent !== item)) return { issue: 'number' };
  return { item: item.toUpperCase() };
}

/** Source(들여쓴 목록 포함)와 Decision Summary에서 보이는 링크만 문서 순서대로 읽는다. */
export function* decisionReferences(metadata, summary, registration = false) {
  let source = false;
  const sources = metadata.filter(({ text }) => {
    if (!text.trim()) return false;
    // 다음 메타데이터 항목 전에는 줄바꿈으로 끊긴 링크의 나머지도 확인한다.
    if (/^(?:[-*+]|\d+[.)])[ \t]/.test(text)) source = text.startsWith('- Source:');
    return source;
  });
  const lines = [...sources, ...summary];
  for (const [index, { text, number }] of lines.entries()) {
    // 인라인 코드 안의 예시는 가리되 링크 글에 서식으로 넣은 ID와 DNN은 원문에서 읽는다.
    const visible = withoutCode(text, null);
    let offset = 0;
    for (const { open, close, after, target } of linkSpans(visible, dependencyLinkEnd)) {
      const prefix = visible.slice(offset, open);
      if (unresolvedDecision(prefix)) yield { number, issue: 'target' };
      offset = after;
      if (visible[open] === '!') continue;
      const label = text.slice(open + 1, close);
      const markup = visible.slice(close + 2, after - 1).trim();
      const context = { prefix, suffix: text.slice(after), registration };
      yield { number, raw: target, ...decisionLink(label, target, markup, context) };
    }
    const next = lines[index + 1];
    if (unresolvedDecision(visible.slice(offset), next?.number === number + 1 ? next.text : '')) {
      yield { number, issue: 'target' };
    }
  }
}

function containsHtml(text) {
  if (!text.includes('<')) return false;
  const angles = linkSpans(text).filter(link => link.start !== undefined);
  let angle = 0;
  for (const match of text.matchAll(htmlOpen)) {
    const index = match.index;
    while (angles[angle]?.end <= index) angle++;
    if (angles[angle]?.start <= index) continue;
    let slashes = 0;
    while (text[index - slashes - 1] === '\\') slashes++;
    if (slashes % 2 === 0) return true;
  }
  return false;
}

// 빈칸·양식 안내를 수기 근거로 취급하지 않는다.
function emptyEvidence(value) {
  // 강조 표시는 단어 경계가 아닌 밑줄을 포함한다. 양끝만 선형으로 벗긴다.
  const text = value.trim();
  let start = 0, end = text.length;
  while (start < end && /[\x60*_\s]/.test(text[start])) start++;
  while (end > start && /[\x60*_\s]/.test(text[end - 1])) end--;
  const plain = text.slice(start, end);
  return !plain || /^(?:\{|<|아직 수행하지 않음|아직 대조하지 않음|(?:TODO|TBD)(?![a-z0-9])|(?:없음|-|—)$)/i.test(plain);
}

function evidenceBody(text) {
  const value = text.trim().replace(/^[-*+]\s+/, '');
  if (emptyEvidence(value) || /^(?:Task|Stage|Blueprint Revision|Checked At|Evidence Files|Criteria):/.test(value)) return false;
  const body = value.replace(/^[^:]+:[ \t]*/, '');
  return !emptyEvidence(body) && /[\p{L}\p{N}]/u.test(body);
}

// 표 머리와 구분선은 내용이 아니다. 데이터 셀에 실제 값이 있을 때만 결과로 센다.
function evidenceTableRow(text) {
  if (!text.includes('|')) return null;
  const row = text.trim();
  return cells(row.startsWith('|') ? row : '|' + row);
}

function headingsOf(lines) {
  const headings = [];
  for (const [index, line] of lines.entries()) {
    const heading = line.text && headingOf(line.text);
    if (heading) headings.push({ ...heading, index, number: line.number });
  }
  return headings;
}

// 보고서를 한 번만 훑어 실제 본문이 있는 절과 그 절의 비교 대상을 묶는다.
function evidenceIndex(lines, headings = headingsOf(lines)) {
  const anchors = anchorsOf(headings);
  const active = [];
  let at = 0;
  let content = false;
  for (const [index, { text }] of lines.entries()) {
    if (headings[at]?.index === index) {
      const heading = headings[at++];
      while (active.length && active.at(-1).level >= heading.level) active.pop();
      if (heading.title === 'Baseline Comparison') heading.compared = new Set();
      active.push(heading);
      continue;
    }
    const current = active.at(-1);
    if (current?.compared && /^[\s>*_+\x60.\d)-]*Criteria[*_\x60]*\s*[:：]/i.test(text)) {
      // 새 항목이 시작되면 앞 항목으로 결과를 넘기지 않는다. 모호한 표기는 키를 해제한다.
      const field = text.match(/^ {0,3}- Criteria: +(.+)$/);
      current.key = field?.[1].trim().replace(/^\x60([^\x60]+)\x60$/, '$1');
      continue;
    }
    const row = evidenceTableRow(text);
    if (row && delimiterRow(row, evidenceTableRow(lines[index + 1]?.text ?? ''))) continue;
    if (row && /^ {0,3}\|/.test(text) ? !row.some(evidenceBody) : !evidenceBody(text)) continue;
    content = true;
    for (const heading of active) heading.content = true;
    if (current?.key) current.compared.add(current.key);
  }
  return { anchors, content };
}

// URL은 열지 않는다. 로컬 경로와 fragment는 분리한 뒤 한 번만 디코딩한다.
function evidenceTarget(raw, number) {
  const unsafe = () => { throw new InputError('unsafe-path', 'task.md', number); };
  if (raw.startsWith('//') || /^[a-z][a-z0-9+.-]+:/i.test(raw)) return null;
  const hash = raw.indexOf('#');
  const file = hash < 0 ? raw : raw.slice(0, hash);
  let relative, anchor;
  try {
    relative = decodeURIComponent(file.split('?')[0]);
    anchor = hash < 0 ? null : decodeURIComponent(raw.slice(hash + 1));
  } catch {
    unsafe();
  }
  if (relative.startsWith('/') || /[\\:\x00-\x1f]/.test(relative)) unsafe();
  const parts = relative.split('/').filter(part => part !== '.' && part !== '');
  for (const part of parts) {
    if (part === '..' || /[. ]$/.test(part) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)) unsafe();
  }
  if (file && (!parts.length || relative.endsWith('/'))) return null;
  return { parts, anchor };
}

// 첨부 파일은 lstat만 허용한다. 링크와 판독 오류를 파일 부재와 구분한다.
function attachmentExists(directory, parts, number) {
  let current = directory;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    let entry;
    try {
      entry = fs.lstatSync(current, { throwIfNoEntry: false });
    } catch (error) {
      if (absent(error)) return false;
      throw new InputError('unreadable', 'task.md', number);
    }
    if (!entry) return false;
    if (entry.isSymbolicLink()) throw new InputError('link-in-path', 'task.md', number);
    if (index < parts.length - 1 ? !entry.isDirectory() : !entry.isFile()) return false;
  }
  return true;
}

// 결과의 형식·중복·누락은 별도 map 검사기가 판정한다. 여기서는 유효한 pass의 근거만 읽는다.
function* passedEvidence(lines) {
  let depth;
  for (const { text, number } of lines) {
    if (depth === undefined) {
      const label = text.match(/^ {0,3}(?:- Validation Map:[ \t]*|(#{3,6}) Validation Map[ \t]*(?:#+[ \t]*)?)$/);
      if (label) depth = label[1]?.length ?? 0;
      continue;
    }
    const heading = headingOf(text);
    if (heading && (!depth || heading.level <= depth)) break;
    if (!depth && /^[-*+][ \t]+/.test(text) && !text.startsWith('- 검증: ')) break;
    if (!/^ {0,3}- 검증: /.test(text)) continue;
    const parts = text.trim().split(' · ');
    if (parts.length !== 4 || parts[1] !== '결과: pass' || !parts[2].startsWith('근거: ') || parts[3] !== '예외: 없음') continue;
    yield { key: parts[0].slice('- 검증: '.length), evidence: parts[2].slice('근거: '.length), number };
  }
}

// Windows의 대소문자 별칭만 같은 보고서로 묶는다. 읽을 파일명은 인용한 철자를 유지한다.
function reportIdentity(directory, standard) {
  if (process.platform !== 'win32') return name => name;
  const ids = new Map();
  const names = new Map();
  function fileId(name, number) {
    if (ids.has(name)) return ids.get(name);
    let stat;
    try {
      stat = fs.lstatSync(path.join(directory, name), { bigint: true, throwIfNoEntry: false });
    } catch {
      throw new InputError('unreadable', 'task.md', number);
    }
    const id = stat?.isFile() && stat.nlink === 1n && stat.ino !== 0n ? stat.dev + ':' + stat.ino : null;
    ids.set(name, id);
    return id;
  }
  return (name, number) => {
    const id = fileId(name, number);
    if (!id) return name;
    if (!names.has(id)) {
      // 표준 이름은 ASCII다. 파일시스템이 같은 항목으로 확인한 경우에만 표준 키를 쓴다.
      const lower = name.replace(/[A-Z]/g, c => c.toLowerCase());
      names.set(id, standard.has(lower) && id === fileId(lower, number) ? lower : name);
    }
    return names.get(id);
  };
}

function checkEvidence(directory, lines, headings, rows, completion, expectedByKey, add, warnings) {
  const titles = titleTrie(headings.map(h => h.title).filter(Boolean));
  const reports = new Set(stages.filter(stage => stage !== 'commit-check' && stage !== 'refactor')
    .map(stage => stage + '.md'));
  reports.add('final-review.md');
  const keyFor = reportIdentity(directory, new Set(['task.md', ...reports]));
  const checks = [];
  const citations = new Map();

  function missing(item, reason) {
    item.broken = true;
    add('missing-evidence', item.number, reason);
  }

  function collect(evidence, number, stage, key) {
    const visible = withoutCode(evidence, '\x00');
    const links = new Set(linkTargets(visible));
    const item = { number, stage, key, located: startsWithTitle(titles, visible.trimStart()),
      manual: !stage && !links.size && !emptyEvidence(evidence) };
    checks.push(item);
    for (const raw of links) {
      const target = evidenceTarget(raw.trim(), number);
      if (!target) continue;
      const { parts, anchor } = target;
      if (parts.length > 1 || (parts.length && !/\.md$/i.test(parts[0]))) {
        if (!attachmentExists(directory, parts, number)) missing(item, 'missing-file');
        else if (anchor !== null) missing(item, 'unverified-anchor');
        else item.located = true;
        continue;
      }
      const filename = parts[0] ?? 'task.md';
      const name = keyFor(filename, number);
      if (stage) reports.add(name);
      if (name !== 'task.md' && !reports.has(name)) {
        missing(item, 'not-report');
        continue;
      }
      if (!citations.has(name)) citations.set(name, { filename, refs: [] });
      citations.get(name).refs.push({ item, anchor });
    }
  }
  for (const [stage, row] of rows) {
    if (row.status === 'passed') collect(row.evidence, row.number, stage);
  }
  for (const { key, evidence, number } of passedEvidence(completion?.lines ?? [])) {
    if (expectedByKey.has(key)) collect(evidence, number, null, key);
  }

  // 같은 보고서를 한 번만 판독하고 다음 파일로 넘어갈 때 제목 인덱스를 놓는다.
  // 별도 검사에 필요한 review·commit 원문만 같은 바이트로 재사용한다.
  const special = new Map();
  function report(name, filename, number) {
    if (name === 'task.md') return evidenceIndex(lines, headings);
    const known = name === 'review.md' || name === 'commit.md';
    const label = known ? name : 'report.md';
    try {
      const body = readSibling(directory, filename, label);
      if (known) special.set(name, body);
      return body === null ? null : evidenceIndex(scan(body, label));
    } catch (error) {
      if (known || !(error instanceof InputError)) throw error;
      throw new InputError(error.code, 'task.md', number);
    }
  }
  for (const [name, { filename, refs }] of citations) {
    const record = report(name, filename, refs[0].item.number);
    for (const { item, anchor } of refs) {
      if (!record) missing(item, 'missing-file');
      else if (anchor === null) {
        if (name === 'task.md') missing(item, 'missing-section');
        else if (!record.content) missing(item, 'empty-report');
        else item.located = true;
      } else {
        const section = record.anchors.get(anchor);
        if (!section) missing(item, 'missing-section');
        else if (!section.content) missing(item, 'empty-section');
        else {
          item.located = true;
          if (name === 'test.md' && section.compared?.has(item.key)) item.compared = true;
        }
      }
    }
  }
  for (const item of checks) {
    if (item.broken) continue;
    const expected = expectedByKey.get(item.key) ?? '';
    const baseline = expected.includes('기준선') && /대비\s+새\s+실패\s+0(?!\d)/.test(expected);
    if (baseline && !item.compared) missing(item, 'baseline-criteria');
    else if (!item.located) {
      if (item.manual) warnings.push({ code: 'manual-evidence', line: item.number });
      else missing(item, item.stage ?? 'missing-location');
    }
  }
  return name => special.has(name) ? special.get(name) : readSibling(directory, name);
}

// ISO 8601 시각(초·offset)을 초와 소수부로 바꾼다. 날짜·시각·offset이 범위 밖이면 null이다.
function instant(value) {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([+-])(\d{2}):(\d{2})$/);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  const offsetHour = Number(match[9]);
  const offsetMinute = Number(match[10]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (!days || day < 1 || day > days || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  const offset = (match[8] === '-' ? -1 : 1) * (offsetHour * 3600 + offsetMinute * 60);
  return { seconds: date.getTime() / 1000 - offset, fraction: match[7] ?? '' };
}

// 같은 시각이면 0이다. 소수초 자릿수가 다르면 뒤에 0을 채워 비교한다.
function compareInstants(a, b) {
  if (a.seconds !== b.seconds) return a.seconds < b.seconds ? -1 : 1;
  const width = Math.max(a.fraction.length, b.fraction.length);
  const x = a.fraction.padEnd(width, '0');
  const y = b.fraction.padEnd(width, '0');
  return x === y ? 0 : x < y ? -1 : 1;
}

// review 행 Reason / Trigger 칸의 고정 키 판정 줄 가운데 형식이 맞는 마지막 줄을 고른다.
function judgmentIn(cell) {
  const starts = [...cell.matchAll(judgmentStart)].map(match => match.index);
  let chosen = null;
  starts.forEach((start, index) => {
    const parts = cell.slice(start, starts[index + 1] ?? cell.length).trimEnd().split(' · ');
    const late = parts.length === 7 && parts[6] === '시점: 첫 리뷰 뒤';
    if (parts.length !== 6 && !late) return;
    const value = (part, key) => part.startsWith(key) ? part.slice(key.length) : null;
    const at = value(parts[0], '판정: ');
    const source = value(parts[1], '규약: ');
    const digest = value(parts[2], 'sha256: ');
    const control = value(parts[3], '통제·경로: ');
    const dedicated = value(parts[4], '전담: ');
    const plan = value(parts[5], '계획: ');
    const wrapped = (text, head) => text.startsWith(head) && text.endsWith(')') && text.length > head.length + 1;
    const valid = at !== null && instant(at) !== null &&
      source !== null && source.endsWith('#review-applicability') && source.length > '#review-applicability'.length &&
      digest !== null && (/^[0-9a-fA-F]{12}$/.test(digest) || digest === '미확인' || wrapped(digest, '미확인(')) &&
      control !== null && control.trim() !== '' &&
      dedicated !== null && (dedicated === '필요' || dedicated === '불필요' || wrapped(dedicated, '경로 한정(')) &&
      plan !== null && (plan === '같음' || wrapped(plan, '바뀜('));
    if (valid) chosen = { at, late };
  });
  return chosen;
}

// 일반 필드와 여러 번 쓸 수 있는 작업자 표시가 같은 목록·인용 규칙을 쓴다.
function hasFieldLabel(text, key) {
  const bullet = text.match(/^ {0,3}(?:>[ \t]*)+(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?/) ??
    text.match(/^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/);
  return Boolean(bullet) && text.startsWith(key + ':', bullet[0].length);
}

// `- 키: 값` 목록 항목을 찾는다. 같은 줄이 비었으면 바로 아래 들여쓴 줄이 있는지도 알린다.
// 순서 목록·인용·다른 글머리표·1~3칸 들여쓴 변형도 세어, 두 번째 줄 번호를 duplicate에 둔다.
// 하나뿐인 줄이 그런 변형이면 값을 읽지 않는다(value null).
function fieldIn(lines, key) {
  const prefix = '- ' + key + ':';
  let found = null;
  for (let index = 0; index < lines.length; index++) {
    const { text, number } = lines[index];
    if (!hasFieldLabel(text, key)) continue;
    if (found) {
      found.duplicate = number;
      break;
    }
    found = {
      value: text.startsWith(prefix) ? text.slice(prefix.length).trim() : null,
      number,
      nested: /^[ \t]+\S/.test(lines[index + 1]?.text ?? ''),
      duplicate: null,
    };
  }
  return found;
}

// 초기 문구(`아직 수행하지 않음`)나 템플릿 안내(`{`로 시작)는 기록이 아니다.
const placeholder = value => value.startsWith(initial) || value.startsWith('{');

function recorded(field) {
  return Boolean(field) && field.value !== null && (field.value !== '' ? !placeholder(field.value) : field.nested);
}

// commit.md의 Working File Cleanup 기록: 그 제목 아래 내용이나 `- Working File Cleanup:` 값이다.
function cleanupRecorded(text) {
  const lines = scan(text, 'commit.md');
  for (let index = 0; index < lines.length; index++) {
    const heading = headingOf(lines[index].text);
    if (heading && heading.level >= 2 && heading.title === 'Working File Cleanup') {
      for (let next = index + 1; next < lines.length; next++) {
        const inner = headingOf(lines[next].text);
        if (inner && inner.level <= heading.level) break;
        const content = lines[next].text.trim().replace(/^[-*+][ \t]+/, '').trim();
        if (content && !inner && !placeholder(content)) return true;
      }
    }
  }
  return lines.some((line, index) => {
    const match = line.text.match(/^ {0,3}[-*+][ \t]+Working File Cleanup:(.*)$/);
    return match && recorded({ value: match[1].trim(), nested: /^[ \t]+\S/.test(lines[index + 1]?.text ?? '') });
  });
}

// gate만 동봉한 두 판정 함수를 쓴다. 단독 registration·completion은 종전처럼 이 파일만 있으면 된다.
async function gateRules(unstaged) {
  try {
    const { compareValidationMap } = await import('./check-validation-map.mjs');
    const { validReviewMatch } = await import('./check-review-snapshot.mjs');
    if (typeof compareValidationMap !== 'function' || typeof validReviewMatch !== 'function') throw new Error();
    return { compareValidationMap, validReviewMatch, unstaged };
  } catch {
    throw new InputError('gate-unavailable');
  }
}

/** 대조가 적용되는 시점과 예외를 구분한다. 기록을 읽는 것만으로 실제 승인을 대신하지 않는다. */
function checkReviewField(gate, completion, rows, taskStatus, commitValue, add) {
  const field = fieldIn(completion.lines, 'Review Snapshot Match');
  const value = field?.value ?? '';
  const issue = reason => add('invalid-review-match', field?.duplicate ?? field?.number ?? completion.heading.number, reason);
  if (!field || field.duplicate || !value) return issue(!field ? 'missing' : field?.duplicate ? 'duplicate' : 'empty');
  const reviewed = rows.get('review')?.status === 'passed';
  const commit = rows.get('commit');
  const before = taskStatus !== 'done' && commitValue === 'pending' && commit?.status === 'pending';
  if (gate.unstaged) {
    if (!before || !reviewed || value !== '아직 대조하지 않음(단독 commit-check)') issue('unstaged');
    return;
  }
  const skip = commit?.status === 'skipped' && commit.applicability !== '필수' &&
    (commitValue === 'skipped' || (taskStatus !== 'done' && commitValue === 'pending'));
  if (!reviewed || skip) {
    if (!value.startsWith('해당 없음(') || !value.endsWith(')') || emptyEvidence(value.slice('해당 없음('.length, -1))) issue('not-applicable');
    return;
  }
  if (!gate.validReviewMatch(value)) issue('invalid-or-unresolved');
}

function checkTaskRecord(file, mode, gate) {
  const issues = [];
  const warnings = [];
  const add = (code, line, value) => issues.push(value === undefined ? { code, line } : { code, line, value: short(value) });
  const taskFile = path.resolve(file);
  const directory = path.dirname(taskFile);
  const text = readRecord(taskFile, 'task.md', gate);
  const lines = scan(text, 'task.md');
  const last = Math.max(1, lines.length);

  const headings = headingsOf(lines);
  const matches = (item, heading) => heading.level === item.level &&
    (item.prefix ? heading.title === item.title || heading.title.startsWith(item.title + ' ') : heading.title === item.title);
  // 절 본문: 제목 다음 줄부터 다음 1·2단계 제목 전까지다.
  const sectionOf = item => {
    const heading = headings.find(candidate => matches(item, candidate));
    if (!heading) return null;
    const end = headings.find(candidate => candidate.index > heading.index && candidate.level <= 2);
    return { heading, lines: lines.slice(heading.index + 1, end ? end.index : lines.length) };
  };
  const item = title => outline.find(entry => entry.title === title);
  const section = title => sectionOf(item(title));

  // 제목과 순서
  const constraints = section('Constraints');
  const found = outline.map(entry => headings.filter(heading => matches(entry, heading) && (entry.level !== 3 || (constraints &&
    heading.index > constraints.heading.index && heading.index <= constraints.heading.index + constraints.lines.length))));
  let latest = 0;
  outline.forEach((entry, index) => {
    const occurrences = found[index];
    if (!occurrences.length) {
      if (entry.optional) return;
      const following = found.slice(index + 1).find(list => list.length)?.[0];
      add('missing-section', following ? following.number : last, entry.display);
      return;
    }
    if (occurrences.length > 1) add('missing-section', occurrences[1].number, entry.display + ' 중복');
    if (occurrences[0].number < latest) add('missing-section', occurrences[0].number, entry.display + ' 순서');
    else latest = occurrences[0].number;
  });

  // Metadata
  const metadata = section('Metadata');
  if (metadata) {
    for (const [key, valid] of metadataFormats) {
      const field = fieldIn(metadata.lines, key);
      if (!field) add('invalid-metadata', metadata.heading.number, key);
      else if (field.duplicate) add('invalid-metadata', field.duplicate, key);
      else if (field.value === null || !(key === 'Source' ? field.value !== '' || field.nested : valid(field.value))) {
        add('invalid-metadata', field.number, key);
      }
    }
  }

  // Task Status
  const statusHeading = found[outline.indexOf(item('Status:'))][0];
  const taskStatus = statusHeading ? statusHeading.title.slice('Status:'.length).trim() : null;
  if (statusHeading && !taskStatuses.includes(taskStatus)) add('invalid-enum', statusHeading.number, 'Status');

  if (mode === 'registration') {
    warnDependencies(lines, headings, warnings);
    const summary = section('Decision Summary');
    for (const link of decisionReferences(metadata?.lines ?? [], summary?.lines ?? [], true)) {
      if (link.issue) add('invalid-decision-link', link.number, link.issue);
    }
  }

  // Acceptance Criteria와 Validation 행
  const criteria = section('Acceptance Criteria');
  const acceptance = [];
  if (criteria) {
    const ids = new Set();
    for (const { text: line, number } of criteria.lines) {
      if (!/^(?:[-*+]|\d+[.)])(?:[ \t]|$)/.test(line)) continue;
      const match = line.match(/^- \[[ xX]\] (AC\d+)(?=[\s.:)]|$)/);
      if (!match) {
        add('ac-id', number);
        continue;
      }
      if (ids.has(match[1])) {
        add('ac-id', number, match[1]);
        continue;
      }
      ids.add(match[1]);
      acceptance.push({ id: match[1], number });
    }
    if (!acceptance.length && !issues.some(issue => issue.code === 'ac-id')) add('ac-id', criteria.heading.number);
  }
  // Criteria 값에서 기준 ID(`AC4a`면 `AC4`)를 한 번 모아 두고 AC마다 찾는다.
  const validation = section('Validation');
  const covered = new Set();
  const expectedByKey = new Map();
  if (validation) {
    const { rows, error } = validationTable(validation.lines.map(({ text, number }) => ({ line: text, number })));
    if (error) {
      add('invalid-validation-table', error.number ?? validation.heading.number);
      if (error.duplicate) add('ac-without-validation', error.number, '표 중복');
    }
    for (const { criteria, number, expected } of rows) {
      if (expectedByKey.has(criteria)) add('duplicate-criteria', number);
      else expectedByKey.set(criteria, expected);
      const match = criteria.match(/^(AC\d+)[a-z]*$/);
      if (match) covered.add(match[1]);
    }
  }
  for (const { id, number } of acceptance) if (!covered.has(id)) add('ac-without-validation', number, id);

  // Workflow 표
  const workflow = section('Workflow');
  const rows = new Map();
  const custom = new Set();
  if (workflow) {
    const tables = tablesIn(workflow.lines);
    const [table] = tables;
    const following = table?.following;
    if (following && !blankLine.test(following.raw) && !following.raw.startsWith('<!--') && !headingOf(following.text)) {
      add('workflow-row', following.number, '표 행');
    }
    if (tables.length > 1) add('workflow-row', tables[1].number, '표 중복');
    if (!table) {
      add('workflow-row', workflow.heading.number, '표');
    } else if (table.header.length !== workflowHeader.length || table.header.some((value, index) => value !== workflowHeader[index])) {
      add('workflow-row', table.number, '열');
    } else {
      let order = -1;
      for (const { values, number } of table.rows) {
        const [stage, applicability, reason, status, evidence] = values;
        const name = /^[\w-]{1,40}$/.test(stage ?? '') ? stage : undefined;
        if (values.length !== workflowHeader.length) {
          add('workflow-row', number, name);
          continue;
        }
        if (rows.has(stage)) {
          add('workflow-row', number, stage + ' 중복');
          continue;
        }
        const standard = stages.indexOf(stage);
        if (standard >= 0) {
          if (standard < order) add('workflow-row', number, stage + ' 순서');
          else order = standard;
        } else if (/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(stage)) {
          custom.add(stage);
        } else {
          add('workflow-row', number, name);
          continue;
        }
        rows.set(stage, { applicability, reason, status, evidence, number });
        if (!applicabilities.includes(applicability)) add('invalid-enum', number, stage + ' Applicability');
        if (!executionStatuses.includes(status)) add('invalid-enum', number, stage + ' Status');
        if (status === 'skipped' && emptyReasons.has(reason)) add('workflow-row', number, stage);
      }
      for (const stage of stages) if (!rows.has(stage)) add('workflow-row', table.number, stage);
    }
  }

  // Progress. 두 번 있거나 값 목록 밖인 Commit Status는 아래 조건에 쓰지 않는다.
  const progress = section('Progress');
  const commitStatus = progress && fieldIn(progress.lines, 'Commit Status');
  let commitValue = null;
  if (progress) {
    if (commitStatus?.duplicate) add('invalid-enum', commitStatus.duplicate, 'Commit Status 중복');
    else if (!commitStatus || !commitStatuses.includes(commitStatus.value)) add('invalid-enum', commitStatus?.number ?? progress.heading.number, 'Commit Status');
    else commitValue = commitStatus.value;
    const resume = fieldIn(progress.lines, 'Resume Stage');
    if (resume?.duplicate) add('invalid-enum', resume.duplicate, 'Resume Stage 중복');
    else if (!resume || !(stages.includes(resume.value) || custom.has(resume.value) || resume.value === '없음')) {
      add('invalid-enum', resume?.number ?? progress.heading.number, 'Resume Stage');
    }
  }

  if (mode === 'completion' || gate) {
    // 종료·보고를 확인한 줄은 실행 담당이 지운다. 남은 줄의 값은 판정하거나 출력하지 않는다.
    for (const { text, number } of progress?.lines ?? []) {
      if (hasFieldLabel(text, 'Implementation Worker')) add('unresolved-worker', number, 'Implementation Worker');
    }
    const completion = section('Completion Check');
    const verdict = completion && fieldIn(completion.lines, 'Verdict');
    let verdictValue = null;
    if (completion) {
      if (verdict?.duplicate) add('invalid-enum', verdict.duplicate, 'Verdict 중복');
      else if (!verdict || !verdicts.includes(verdict.value)) add('invalid-enum', verdict?.number ?? completion.heading.number, 'Verdict');
      else verdictValue = verdict.value;
    }

    // done 조건. 값이 중복이거나 enum 밖이면 invalid-enum으로 이미 알렸으므로 여기서 다시 알리지 않는다.
    if (taskStatus === 'done') {
      if (verdictValue && verdictValue !== 'ready') add('incomplete-at-done', verdict.number, 'Verdict');
      if (commitValue && !['committed', 'skipped'].includes(commitValue)) add('incomplete-at-done', commitStatus.number, 'Commit Status');
      for (const [stage, row] of rows) {
        if (!executionStatuses.includes(row.status) || !applicabilities.includes(row.applicability)) continue;
        const done = row.applicability === '필수' ? row.status === 'passed' : ['passed', 'skipped'].includes(row.status);
        if (!done) add('incomplete-at-done', row.number, stage);
      }
    }

    if (gate && completion) {
      let map;
      try {
        map = gate.compareValidationMap(text);
      } catch (error) {
        const line = /\(줄 (\d+)\)/.exec(error.message)?.[1];
        const failure = new InputError('validation-input', 'task.md', line ? Number(line) : completion.heading.number);
        failure.issues = issues;
        throw failure;
      }
      for (const issue of map.issues) add(issue.code, issue.line, issue.criteria ?? undefined);
      gate.criteriaCount = map.criteriaCount;
      checkReviewField(gate, completion, rows, taskStatus, commitValue, add);
      if (taskStatus !== 'done') {
        for (const [stage, row] of rows) {
          if (stage === 'commit-check') break;
          if (row.status !== 'passed' && !(row.status === 'skipped' && row.applicability !== '필수')) {
            add('incomplete-at-gate', row.number, stage);
          }
        }
      }
    }

    const readReport = checkEvidence(directory, lines, headings, rows, completion, expectedByKey, add, warnings);

    // 판정 줄과 1단계 요청 줄. 요청 줄처럼 보이는 줄은 정확히 하나이고 형식이 맞아야 한다.
    const review = rows.get('review');
    if (review?.status === 'passed') {
      const judgment = judgmentIn(withoutCode(review.reason, ' '));
      const reviewText = readReport('review.md');
      if (!judgment) add('missing-review-line', review.number, '판정 줄');
      if (reviewText === null) {
        add('missing-review-line', review.number, 'review.md');
      } else {
        const reviewLines = scan(reviewText, 'review.md');
        const candidates = reviewLines.filter(line => requestLike.test(line.text));
        let request = null;
        if (!candidates.length) {
          add('missing-review-line', review.number, '1단계 요청');
        } else if (candidates.length > 1) {
          add('missing-review-line', review.number, 'review.md:' + candidates[1].number + ' 중복');
        } else {
          const [line] = candidates;
          const match = line.text.match(requestLine);
          if (!match || !match[2].trim() || (match[1] !== undefined && instant(match[1]) === null)) {
            add('missing-review-line', review.number, 'review.md:' + line.number);
          } else {
            request = { at: match[1] ?? null, number: line.number };
          }
        }
        if (request && judgment && !judgment.late) {
          if (request.at === null) {
            const reasoned = line => line.text.includes('순서 미확인(') && /순서 미확인\(\s*[^)\s]/.test(withoutCode(line.text));
            if (!reviewLines.some(reasoned)) add('missing-review-line', review.number, '순서 미확인');
          } else if (compareInstants(instant(judgment.at), instant(request.at)) >= 0) {
            add('judgment-after-request', review.number, 'review.md:' + request.number);
          }
        }
      }
    }

    // Staging과 작업 파일 정리 기록
    if (commitValue === 'committed') {
      const staging = completion && fieldIn(completion.lines, 'Staging');
      if (staging?.duplicate) add('missing-cleanup-record', staging.duplicate, 'Staging 중복');
      else if (!recorded(staging)) add('missing-cleanup-record', staging?.number ?? commitStatus.number, 'Staging');
      const commitText = readReport('commit.md');
      if (commitText === null) add('missing-cleanup-record', commitStatus.number, 'commit.md');
      else if (!cleanupRecorded(commitText)) add('missing-cleanup-record', commitStatus.number, 'commit.md Working File Cleanup');
    } else if (commitValue === 'skipped') {
      const cleanup = completion && fieldIn(completion.lines, 'Working File Cleanup');
      if (cleanup?.duplicate) add('missing-cleanup-record', cleanup.duplicate, 'Working File Cleanup 중복');
      else if (!recorded(cleanup)) add('missing-cleanup-record', cleanup?.number ?? commitStatus.number, 'Working File Cleanup');
    }

    // 인코딩 손상 의심은 경고다. 정상 문장일 수 있다.
    for (const line of lines) {
      if (line.raw.includes(replacementCharacter) || /[가-힣]\?[가-힣]/.test(line.raw)) {
        warnings.push({ code: 'encoding-suspect', line: line.number });
      }
    }
  }

  const unique = new Map();
  for (const issue of issues) unique.set(JSON.stringify(issue), issue);
  const sorted = [...unique.values()].sort((a, b) => a.line - b.line || a.code.localeCompare(b.code) ||
    String(a.value ?? '').localeCompare(String(b.value ?? '')));
  return { status: sorted.length ? 'issues' : 'passed', mode, issues: sorted, warnings };
}

function parseArguments(args) {
  let file, mode, unstaged = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--mode') {
      if (mode !== undefined || index + 1 >= args.length) return { mode };
      mode = args[++index];
    } else if (args[index] === '--unstaged') {
      if (unstaged) return { mode };
      unstaged = true;
    } else if (file === undefined) {
      file = args[index];
    } else {
      return { mode };
    }
  }
  return { file, mode, unstaged };
}

async function main() {
  const { file, mode, unstaged } = parseArguments(process.argv.slice(2));
  const shown = modes.includes(mode) ? mode : null;
  try {
    if (!file || !shown || (unstaged && mode !== 'gate')) throw new InputError('usage');
    const gate = mode === 'gate' ? await gateRules(unstaged) : null;
    const result = checkTaskRecord(file, mode, gate);
    if (gate) {
      gate.verify();
      result.taskSHA256 = gate.taskSHA256;
      result.criteriaCount = gate.criteriaCount ?? 0;
    }
    console.log(JSON.stringify(result, null, 2));
    if (result.issues.length) process.exitCode = 1;
  } catch (error) {
    // 파일 경로와 원문은 출력에 반복하지 않는다. 숨은 내용·줄 구분 문자 오류에는 그 파일의 줄 번호를 둔다.
    const reason = { code: error instanceof InputError ? error.code : 'internal' };
    if (error instanceof InputError && error.file) reason.file = error.file;
    if (error instanceof InputError && error.line) reason.line = error.line;
    const issues = error instanceof InputError ? error.issues ?? [] : [];
    console.log(JSON.stringify({ status: 'error', mode: shown, issues, warnings: [], error: reason }));
    process.exitCode = 2;
  }
}

// 테스트가 값 목록을 가져갈 때는 실행하지 않는다. 직접 실행했을 때만 검사한다.
const invoked = (() => {
  try {
    const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    return Boolean(process.argv[1]) &&
      same(fs.realpathSync(path.resolve(process.argv[1])), fs.realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    return false;
  }
})();
if (invoked) await main();
