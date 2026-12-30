import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const headings = new Set(['Validation', 'Completion Check']);
const boundary = ' · ';
const limit = 2 * 1024 * 1024;

// 이름 앞뒤에 영문자·숫자·밑줄이 붙지 않은 경우만 그 이름의 언급으로 본다(예: invalidation은 제외).
function mentions(text, name) {
  const value = text.toLowerCase();
  const word = name.toLowerCase();
  const joined = char => char !== undefined && /[a-z0-9_]/.test(char);
  for (let at = value.indexOf(word); at >= 0; at = value.indexOf(word, at + 1)) {
    if (!joined(value[at - 1]) && !joined(value[at + word.length])) return true;
  }
  return false;
}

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
  const variants = new Map();
  let current;
  let fence;
  let comment = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const number = index + 1;
    // 줄 구분 문자(CR·U+2028·U+2029)가 든 줄은 아래 정규식이 원래 받아들이지 못했다.
    // 미리 제외해 같은 해석을 유지하고 긴 줄의 역추적을 막는다.
    const plain = !/[\r\u2028\u2029]/.test(line);
    const marker = plain && line.match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
    // 펜스 줄은 빈 줄처럼 두어 표·map으로 해석하지 않는다. 원문은 fenced에 남겨 map 밖 결과 줄 검사에만 쓴다.
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      current?.push({ number, line: '', fenced: line });
      continue;
    }
    if (comment || line.startsWith('<!--')) {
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
      current?.push({ number, line: '', fenced: line, opens: true });
      fence = marker[1];
      continue;
    }
    if (/^ {0,3}(?:<[!?]|<\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$))/.test(line) ||
        line.includes('<!--')) {
      throw new Error('Task의 HTML 블록 또는 인라인 주석을 해석할 수 없습니다.');
    }
    const heading = plain && line.match(/^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/);
    if (heading && heading[1].length <= 2) {
      // 닫는 # 앞 공백은 한 칸만 맞추고 나머지는 trim이 지운다.
      const title = heading[2].replace(/[ \t]#+[ \t]*$/, '').trim();
      current = undefined;
      if (heading[1].length === 2 && headings.has(title)) {
        if (sections.has(title)) throw new Error('중복 섹션: ' + title);
        current = [];
        sections.set(title, current);
      } else if (heading[1].length === 2) {
        // 템플릿과 다른 제목은 섹션으로 받지 않고, 같은 이름이 든 첫 제목 줄만 진단에 쓴다.
        for (const name of headings) {
          if (!variants.has(name) && mentions(title, name)) variants.set(name, number);
        }
      }
      continue;
    }
    current?.push({ number, line });
  }
  if (fence || comment) throw new Error('닫히지 않은 코드 펜스 또는 HTML 주석이 있습니다.');
  return { sections, variants };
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
    if (criteria) result.rows.push({ criteria, number: lines[i].number });
  }
  return result.rows.length ? result : invalid(start, 'Validation 표에 데이터 행이 필요합니다');
}

// 정규식이 받아들이는 값은 모두 `)`로 끝나고 줄 구분 문자가 없다. 이 둘을 먼저 확인해 긴 값의 역추적을 막는다.
const exceptionFormat = /^대체\(\S.*; AC 영향: \S.*\)$|^승인\((?:사용자|오너), \S.*\)$/;
const validException = value => value.endsWith(')') && !/[\r\u2028\u2029]/.test(value) && exceptionFormat.test(value);

// 라벨 이름은 강조 기호를 빼고 공백 연속을 한 칸으로 본다. 붙여 쓴 `ValidationMap`도 같은 이름이다.
function namesMap(text) {
  const value = text.replace(/[*_]/g, '').replace(/[ \t]+/g, ' ');
  return mentions(value, 'Validation Map') || mentions(value, 'ValidationMap');
}

// 목록 항목은 콜론이 있으면 첫 콜론 앞이 라벨이고 뒤에 값이 없어야 한다. 콜론이 없으면 강조 기호와 공백을 뺀
// 항목 전체가 라벨이어야 한다. 제목은 줄 전체가 라벨이다. 설명 문장 속 언급은 라벨로 보지 않는다.
function labelVariant({ line }) {
  const start = line.match(/^ {0,3}(?:([-*+])|#{3,6})[ \t]/);
  if (!start) return false;
  const text = line.slice(start[0].length);
  if (!start[1]) return namesMap(text);
  const colon = text.search(/[:：]/);
  if (colon < 0) return text.replace(/[*_ \t]/g, '').toLowerCase() === 'validationmap';
  return namesMap(text.slice(0, colon)) && !text.slice(colon + 1).replace(/[*_ \t]/g, '');
}

// 폭 없는 서식 문자, 탭·줄바꿈 문자(U+0009~U+000D)를 뺀 제어 문자, 결합 부호를 지우고 호환 문자(전각 숫자·기호, 유니코드 공백)를 정규화한 텍스트로 결과 줄을 본다.
// 결합 부호를 정규화 전에 지워, 긴 부호 열의 재배열로 정규화가 입력 길이의 제곱만큼 느려지지 않게 한다.
const hidden = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{M}\x00-\x08\x0E-\x1F\x7F-\x9F]/gu;
const plainText = line => line.replace(hidden, '').normalize('NFKC').replace(/\p{M}/gu, '');
// 형식이 맞지 않는 결과 줄에서도 Criteria 값을 뽑아 누락·중복 판정에 쓴다.
const criteriaOf = line => plainText(line).match(/검[\s\u2800\u{1D159}]*증[*_\x60]*[ \t]*:?[ \t]*([^·]+)/u)?.[1]?.trim() || null;
// 체크 상자를 지우고 앞쪽의 공백·문장 부호·기호·숫자를 벗긴 텍스트가 `검증`으로 시작하고 뒤에 한글 음절이 오지
// 않으면 결과 줄 모양이다. 글머리·번호·인용·강조·코드 표기가 겹쳐도 같다. `검증하지`·`검증은`은 아니다.
// `검`과 `증` 사이의 공백류(탭·줄 구분 문자 포함)와 빈칸으로 그려지는 기호(U+2800 점자 빈칸, U+1D159 악보 빈 음표머리)는
// 무시한다. 단어 안의 다른 문자(`검-증`)는 무시하지 않는다.
// 벗기기는 정규화한 텍스트의 글자에서 멈춘다(`가.`, 정규화하면 글자가 되는 `ⓐ`·`Ⅰ`).
const shapedText = text => /^[\s\p{P}\p{S}\p{N}]*검[\s\u2800\u{1D159}]*증(?![가-힣])/u.test(text.replace(/\[[xX]\]/g, ''));
const resultShaped = line => shapedText(plainText(line));
// map 밖의 결과 줄은 결과 줄 모양과 결과 키를 모두 가져야 한다. 공백류와 · 사이에는 강조·코드 표기만 올 수 있다.
// 공백류를 반복 구간에 넣지 않아, 긴 공백·표기 묶음을 검색할 때 같은 구간을 거듭 훑지 않는다.
// 한글 채움 문자는 키를 검사할 때만 공백으로 본다. 줄 모양과 Criteria 판정은 기존 정규화를 유지한다.
const hangulFillers = /[\u115F\u1160\u3164\uFFA0]/g;
const resultKey = /[\s\u2800\u{1D159}][*_\x60]*·[\s*_\x60]*결[\s\u2800\u{1D159}]*과[\s*_\x60]*:/u;
function outsideResult(line) {
  const text = plainText(line);
  if (!shapedText(text)) return false;
  const spaced = line.replace(hangulFillers, ' ');
  return resultKey.test(spaced === line ? text : plainText(spaced));
}

// 표와 map의 구조에는 물리 줄을 쓴다. 기존 줄 판정을 유지하고 결과 줄 탐색에만 조각을 추가한다.
const resultSeparator = /[\r\u2028\u2029]/;
function matchingResult(line, matches) {
  if (matches(line)) return line;
  if (resultSeparator.test(line)) return line.split(resultSeparator).find(matches);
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

function validationResults(lines) {
  // 닫는 #와 뒤 공백을 한 묶음으로 둬 같은 라벨을 받으면서 역추적을 줄 길이에 비례하게 둔다.
  const mapLabel = /^ {0,3}(?:- Validation Map:[ \t]*|#{3,6} Validation Map[ \t]*(?:#+[ \t]*)?)$/;
  const maps = lines.filter(({ line }) => mapLabel.test(line));
  if (maps.length > 1) throw new Error('중복 Validation Map이 있습니다.');
  if (!maps.length) {
    // 바뀐 라벨 아래 줄은 결과로 추측해 대응시키지 않고 라벨 줄만 알린다.
    return lines.filter(labelVariant).map(({ number }) => ({ criteria: null, number, code: 'invalid-map-label' }));
  }

  const results = [];
  const start = lines.indexOf(maps[0]);
  // map을 끝낸 줄의 위치다. 끝내는 줄이 없으면 Completion Check 끝까지가 map이다.
  let end = lines.length;
  const markerDepth = maps[0].line.match(/^ {0,3}(#{3,6})/)?.[1].length;
  for (let index = start + 1; index < lines.length; index++) {
    const { line, number, fenced, opens } = lines[index];
    // map 안 펜스는 여는 줄을 알리고 펜스 속 줄은 결과로 대조하지 않는다. 펜스는 map을 끝내지 않는다.
    if (opens) {
      results.push({ criteria: null, number, code: 'fence-in-map' });
      continue;
    }
    if (fenced !== undefined || !line.trim()) continue;
    const malformed = (source = line) => results.push({ criteria: criteriaOf(source), number, code: 'invalid-result' });
    if (/^(?: {4}|\t)/.test(line)) {
      // 더 들여쓴 결과 줄을 건너뛰면 그 안의 fail이 숨는다. 결과 줄 모양은 형식 오류로 알리고, 다른 들여쓴 줄은 건너뛴다.
      const shaped = matchingResult(line, resultShaped);
      if (shaped !== undefined) malformed(shaped);
      continue;
    }
    const headingDepth = line.match(/^ {0,3}(#{3,6})(?:[ \t]+|$)/)?.[1].length;
    if (headingDepth && (!markerDepth || headingDepth <= markerDepth)) {
      end = index;
      break;
    }
    if (!/^ {0,3}[-*+][ \t]+(?:\*\*)?검증(?=[ \t:：*]|$)/.test(line)) {
      // 목록형 map은 다른 글머리에서 끝난다. 형식이 다른 결과 줄 모양에서 끝내면 그 줄과 뒤의 fail이 숨으므로
      // 형식 오류로 알리고 다음 줄을 계속 본다.
      if (!markerDepth && /^[-*+][ \t]+/.test(line)) {
        if (!resultShaped(line)) {
          end = index;
          break;
        }
        malformed();
        continue;
      }
      throw new Error('Validation Map 안에 해석할 수 없는 기록이 있습니다 (줄 ' + number + ').');
    }
    const parts = line.trim().split(boundary);
    const keys = ['- 검증: ', '결과: ', '근거: ', '예외: '];
    const valid = parts.length === keys.length && keys.every((key, index) =>
      parts[index].startsWith(key) && parts[index].slice(key.length).trim() &&
      parts[index].slice(key.length) === parts[index].slice(key.length).trim());
    const [criteria, result, evidence, exception] = valid
      ? parts.map((part, index) => part.slice(keys[index].length))
      : [criteriaOf(line)];
    let code;
    if (!valid || !['pass', 'fail', '미실행'].includes(result)) code = 'invalid-result';
    else if (result !== '미실행' && exception !== '없음') code = 'invalid-exception';
    else if (result === 'pass' && emptyEvidence(evidence)) code = 'missing-evidence';
    else if (result === 'fail') code = 'failed-validation';
    else if (result === '미실행' && exception === '없음') code = 'unexecuted-without-exception';
    else if (result === '미실행' && !validException(exception)) code = 'invalid-exception';
    results.push({ criteria, number, code });
  }
  // map 앞과 map을 끝낸 줄부터의 결과 줄(펜스 속 포함)은 결과로 대조하지 않고 줄 번호만 알린다.
  const outside = entries => entries.filter(({ line, fenced }) => matchingResult(fenced ?? line, outsideResult) !== undefined)
    .map(({ number }) => ({ criteria: null, number, code: 'result-outside-map' }));
  return [...outside(lines.slice(0, start)), ...results, ...outside(lines.slice(end))];
}

/** 이미 안전하게 읽은 동일 Task 본문을 CLI와 통합 검사에서 함께 사용한다. */
export function compareValidationMap(text) {
  const { sections: sectionsByName, variants } = sections(text);
  const section = name => {
    if (!sectionsByName.has(name) && variants.has(name)) {
      throw new Error(name + ' 섹션 제목이 템플릿(## ' + name + ')과 다릅니다 (줄 ' + variants.get(name) + ').');
    }
    return sectionsByName.get(name);
  };
  const { rows, error } = validationTable(section('Validation') ?? []);
  if (error) throw new Error(error.number ? error.message + ' (줄 ' + error.number + ')' : error.message);
  const completion = section('Completion Check');
  if (!completion) throw new Error('Completion Check 섹션이 필요합니다.');
  const results = validationResults(completion);
  const relabel = results.some(row => row.code === 'invalid-map-label');
  const issues = [];
  // 비교에는 원래 값을 쓰고, 진단에는 짧은 AC 식별자만 내보낸다.
  const add = (code, { criteria, number }) => {
    const safe = criteria && criteria.length <= 80 && /^(?:AC\d+[a-z]*|\(AC\d+[a-z]*\))$/.test(criteria);
    issues.push({ code, criteria: safe ? criteria : null, line: number });
  };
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
  for (const row of relabel ? [] : rows) {
    if (!seen.has(row.criteria)) add('missing-result', row);
  }
  return { status: issues.length ? 'blocked' : 'matched', criteriaCount: rows.length, issues };
}

function main() {
  try {
    const [file, ...extra] = process.argv.slice(2);
    if (!file || extra.length) throw new Error('사용법: node check-validation-map.mjs <task.md>');
    const result = compareValidationMap(readTask(file));
    console.log(JSON.stringify(result, null, 2));
    if (result.issues.length) process.exitCode = 1;
  } catch (error) {
    // 파일 경로와 원문은 출력에 반복하지 않는다.
    console.log(JSON.stringify({ status: 'input-error', message: error.code ?? error.message }));
    process.exitCode = 2;
  }
}

// 통합 검사에서 가져올 때는 CLI를 실행하지 않는다.
function invoked() {
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  // 구버전 Node에서도 설치 링크나 junction으로 실행한 명령은 실제 경로로 구분한다.
  if (!process.argv[1] || process.execArgv.some(arg => /^(?:-e|-p|-pe|--eval|--print)(?:=|$)/.test(arg))) return false;
  try {
    return fs.realpathSync.native(path.resolve(process.argv[1])) === fs.realpathSync.native(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (invoked()) main();
