import fs from 'node:fs';
import path from 'node:path';

const headings = new Set(['Validation', 'Completion Check']);
const boundary = ' · ';
const divider = /^:?-{3,}:?$/;
const outerPipes = /^ {0,3}\|.*\|[ \t]*$/;
const limit = 2 * 1024 * 1024;

function readTask(file) {
  const selected = path.resolve(file);
  const identity = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const checkPath = () => {
    if (identity(fs.realpathSync.native(selected)) !== identity(selected)) {
      throw new Error('Task 경로에 심볼릭 링크 또는 junction을 사용할 수 없습니다.');
    }
    const entry = fs.lstatSync(selected, { bigint: true });
    if (!entry.isFile()) throw new Error('일반 파일이 필요합니다.');
    return entry;
  };
  // 제한된 크기의 일반 파일 한 개만 읽는다. FIFO는 읽기 전에 거절한다.
  const expected = checkPath();
  const fd = fs.openSync(selected, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || expected.dev !== opened.dev || expected.ino !== opened.ino) {
      throw new Error('선택한 Task 파일이 변경되었습니다.');
    }
    const bytes = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > limit) throw new Error('Task 파일 크기가 2 MiB를 초과합니다.');
    const after = checkPath();
    if (opened.dev !== after.dev || opened.ino !== after.ino ||
        opened.size !== after.size || opened.mtimeNs !== after.mtimeNs) {
      throw new Error('검사 중에 Task 파일이 변경되었습니다.');
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } finally {
    fs.closeSync(fd);
  }
}

function sections(text) {
  const sections = new Map();
  let current;
  let fence;
  let comment = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const number = index + 1;
    const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (comment || /^ {0,3}<!--/.test(line)) {
      if (!comment) current?.push({ number, line: '' });
      if (line.includes('-->')) {
        if (line.slice(line.indexOf('-->') + 3).trim()) throw new Error('HTML 주석 뒤의 구문을 해석할 수 없습니다.');
        comment = false;
      } else {
        comment = true;
      }
      continue;
    }
    if (marker) {
      current?.push({ number, line: '' });
      fence = marker[1];
      continue;
    }
    if (/^ {0,3}(?:<[!?]|<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$))/.test(line) ||
        line.includes('<!--')) {
      throw new Error('Task의 HTML 블록 또는 인라인 주석을 해석할 수 없습니다.');
    }
    const heading = line.match(/^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/);
    if (heading && heading[1].length <= 2) {
      const title = heading[2].replace(/[ \t]+#+[ \t]*$/, '').trim();
      current = undefined;
      if (heading[1].length === 2 && headings.has(title)) {
        if (sections.has(title)) throw new Error('중복 섹션: ' + title);
        current = [];
        sections.set(title, current);
      }
      continue;
    }
    current?.push({ number, line });
  }
  if (fence || comment) throw new Error('닫히지 않은 코드 펜스 또는 HTML 주석이 있습니다.');
  return sections;
}

function cells(line) {
  if (!line.includes('|') || /^(?: {4}|\t)/.test(line)) return [];
  // GFM 표는 이스케이프되지 않은 파이프를 셀 구분자로 사용한다.
  const values = line.trim().split(/(?<!(?<!\\)(?:\\\\)*\\)\|/);
  if (values[0] === '') values.shift();
  if (values.at(-1) === '') values.pop();
  return values.map(value => value.trim().replaceAll('\\|', '|'));
}

function validationRows(lines = []) {
  const candidates = lines.map(({ line }) => cells(line));
  const tables = [];
  for (let index = 0; index < candidates.length - 1; index++) {
    const header = candidates[index];
    const rule = candidates[index + 1];
    if (header.length && rule.length === header.length && rule.every(value => divider.test(value))) {
      tables.push(index);
    }
  }
  if (tables.length !== 1) throw new Error('Validation에 Criteria 헤더가 있는 단일 표가 필요합니다.');
  const start = tables[0];
  const header = candidates[start];
  if (!outerPipes.test(lines[start].line) || !outerPipes.test(lines[start + 1].line)) {
    throw new Error('Validation 표의 양끝에 파이프가 필요합니다.');
  }
  const column = header.indexOf('Criteria');
  if (column < 0 || column !== header.lastIndexOf('Criteria')) throw new Error('표에 Criteria 열이 한 개 필요합니다.');

  const rows = [];
  for (let index = start + 2; candidates[index]?.length; index++) {
    const values = candidates[index];
    if (!outerPipes.test(lines[index].line) || values.length !== header.length || !values[column]) {
      throw new Error('Validation 표 행 형식 오류 (줄 ' + lines[index].number + ').');
    }
    rows.push({ criteria: values[column], number: lines[index].number });
  }
  if (!rows.length) throw new Error('Validation 표에 데이터 행이 필요합니다.');
  if (lines.slice(start + 2 + rows.length).some(({ line }) => /^ {0,3}\|/.test(line) || /\|[ \t]*$/.test(line))) {
    throw new Error('Validation 표 뒤에 분리된 표 행이 있습니다.');
  }
  return rows;
}

function validationResults(lines) {
  const mapLabel = /^ {0,3}(?:- Validation Map:[ \t]*|#{3,6} Validation Map[ \t]*#*[ \t]*)$/;
  const maps = lines.filter(({ line }) => mapLabel.test(line));
  if (maps.length > 1) throw new Error('중복 Validation Map이 있습니다.');
  if (!maps.length) return [];

  const results = [];
  const markerDepth = maps[0].line.match(/^ {0,3}(#{3,6})/)?.[1].length;
  for (const { line, number } of lines.slice(lines.indexOf(maps[0]) + 1)) {
    if (!line.trim() || /^(?: {4}|\t)/.test(line)) continue;
    const headingDepth = line.match(/^ {0,3}(#{3,6})(?:[ \t]+|$)/)?.[1].length;
    if (headingDepth && (!markerDepth || headingDepth <= markerDepth)) break;
    if (!/^ {0,3}[-*+][ \t]+(?:\*\*)?검증(?=[ \t:：*]|$)/.test(line)) {
      if (!markerDepth && /^[-*+][ \t]+/.test(line)) break;
      throw new Error('Validation Map 안에 해석할 수 없는 기록이 있습니다 (줄 ' + number + ').');
    }
    const parts = line.trim().split(boundary);
    const keys = ['- 검증: ', '결과: ', '근거: ', '예외: '];
    const valid = parts.length === keys.length && keys.every((key, index) =>
      parts[index].startsWith(key) && parts[index].slice(key.length).trim() &&
      parts[index].slice(key.length) === parts[index].slice(key.length).trim());
    const [criteria, result, , exception] = valid
      ? parts.map((part, index) => part.slice(keys[index].length))
      : [line.match(/검증(?:\*\*)?[ \t]*[:：]?[ \t]*([^·]+)/)?.[1]?.trim() || null];
    let code;
    if (!valid || !['pass', 'fail', '미실행'].includes(result)) code = 'invalid-result';
    else if (result !== '미실행' && exception !== '없음') code = 'invalid-exception';
    else if (result === 'fail') code = 'failed-validation';
    else if (result === '미실행' && exception === '없음') code = 'unexecuted-without-exception';
    else if (result === '미실행' && !/^대체\(\S.*; AC 영향: \S.*\)$|^승인\((?:사용자|오너), \S.*\)$/.test(exception)) {
      code = 'invalid-exception';
    }
    results.push({ criteria, number, code });
  }
  return results;
}

function compare(text) {
  const sectionsByName = sections(text);
  const rows = validationRows(sectionsByName.get('Validation'));
  const completion = sectionsByName.get('Completion Check');
  if (!completion) throw new Error('Completion Check 섹션이 필요합니다.');
  const results = validationResults(completion);
  const issues = [];
  const add = (code, { criteria, number }) => issues.push({ code, criteria, line: number });
  const criteria = new Set();
  for (const row of rows) {
    if (criteria.has(row.criteria)) add('duplicate-criteria', row);
    criteria.add(row.criteria);
  }
  const seen = new Set();
  for (const row of results) {
    if (row.code) add(row.code, row);
    if (!row.criteria) continue;
    if (!criteria.has(row.criteria)) add('extra-result', row);
    if (seen.has(row.criteria)) add('duplicate-result', row);
    seen.add(row.criteria);
  }
  for (const row of rows) {
    if (!seen.has(row.criteria)) add('missing-result', row);
  }
  return { status: issues.length ? 'blocked' : 'matched', criteriaCount: rows.length, issues };
}

try {
  const [file, ...extra] = process.argv.slice(2);
  if (!file || extra.length) throw new Error('사용법: node check-validation-map.mjs <task.md>');
  const result = compare(readTask(file));
  console.log(JSON.stringify(result, null, 2));
  if (result.issues.length) process.exitCode = 1;
} catch (error) {
  // 파일 경로와 원문은 출력에 반복하지 않는다.
  console.log(JSON.stringify({ status: 'input-error', message: error.code ?? error.message }));
  process.exitCode = 2;
}
