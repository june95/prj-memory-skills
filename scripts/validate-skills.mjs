import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import Module from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';

const scriptPath = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(scriptPath), '..');
const tempPrefix = 'grill-skills-check-';
// secret 검사 명령의 정본. git 범주는 검사 root와 무관하게 이 저장소의 commit-check 문서를 읽는다.
const secretScanSource = '.agents/skills/memory-execute/references/commit-check.md';
// WHATWG MIME Sniffing의 JavaScript MIME type essence 목록.
// https://mimesniff.spec.whatwg.org/#javascript-mime-type
const javaScriptMimes = new Set([
  'application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
  'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1',
  'text/javascript1.2', 'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5',
  'text/jscript', 'text/livescript', 'text/x-ecmascript', 'text/x-javascript'
]);

/**
 * import.meta를 받아 그 모듈이 node로 직접 실행한 시작 파일인지 알려 준다. scripts의 실행 파일이 함께 쓴다.
 * Node는 시작 파일의 링크를 풀어 열지만 argv[1]에는 부른 경로를 그대로 둔다. 그래서 둘을 바로 비교하지 않는다.
 * 이 모듈을 본 실행보다 먼저 불러오거나, 주소를 바꾸는 로더나 --entry-url을 쓰는 실행까지 맞추지는 않는다.
 */
export function startedDirectly({ main, url }) {
  // main은 Node 22.18보다 낮은 버전과 23, 24.0~24.1에 없고, --import로 먼저 불러온 시작 파일에서는 false다. 그때는 경로를 견준다.
  if (main) return true;
  // 표준 입력(-)이나 -e, -p로 실행하면 argv[1]은 시작 파일이 아니다. 작업자 스레드는 부모의 -e를 물려받지만 argv[1]은 자기 시작 파일이다.
  const called = process.argv[1];
  if (!called || called === '-' || (isMainThread && process.execArgv.some(arg => /^(?:-e|-p|-pe|--eval|--print)(?:=|$)/.test(arg)))) return false;
  // 링크를 풀지는 옵션마다 달라서, Node가 시작 파일을 찾을 때 쓰는 함수에 맡긴다. 문서에는 없지만 main이 없는 버전에는 모두 있다.
  const start = Module._findPath?.(path.resolve(called), null, true);
  // 주소 뒤의 ?는 로더가 붙이기도 해서 보지 않는다.
  return Boolean(start) && pathToFileURL(start).href === url.split(/[?#]/)[0];
}

/** @typedef {{check:string,file:string|null,line:number|null,message:string,severity:'error'|'info'}} Diagnostic */
/** @typedef {{checked:number,skipped:number,diagnostics:Diagnostic[]}} CheckResult */
const result = () => ({ checked: 0, skipped: 0, diagnostics: [] });
function diagnostic(out, check, file, line, message, severity = 'error') {
  out.diagnostics.push({ check, file, line, message, severity });
  if (severity === 'info') out.skipped++;
}
const within = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};
const lineAt = (text, offset) => text.slice(0, offset).split('\n').length;

/** 정해진 문서 디렉터리만 탐색하며 심볼릭 링크를 따라가지 않는다. */
export function collectDocuments(root) {
  const files = [];
  for (const name of ['AGENTS.md', 'README.md']) {
    const file = path.join(root, name);
    if (!fs.existsSync(file)) throw new Error(`필수 문서 없음: ${name}`);
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error(`문서 심볼릭 링크는 탐색하지 않음: ${name}`);
    files.push(file);
  }
  function walk(directory) {
    if (!fs.existsSync(directory)) return;
    if (fs.lstatSync(directory).isSymbolicLink()) throw new Error(`문서 디렉터리 심볼릭 링크: ${directory}`);
    if (!within(fs.realpathSync(root), fs.realpathSync(directory))) throw new Error(`문서 디렉터리가 저장소 밖을 가리킴: ${directory}`);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (['node_modules', '.git', '.memory', '.codeburn'].includes(entry.name)) continue;
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`문서 범위의 심볼릭 링크: ${file}`);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && file.endsWith('.md')) files.push(file);
    }
  }
  walk(path.join(root, 'examples'));
  walk(path.join(root, '.agents', 'skills'));
  walk(path.join(root, 'docs'));
  walk(path.join(root, 'packaging'));
  walk(path.join(root, 'skills'));
  return files.sort();
}

/** 필수 frontmatter scalar만 읽으며 범용 YAML 해석을 시도하지 않는다. */
function requiredScalar(raw) {
  const value = raw.trim();
  if (!value || value.startsWith('#')) return '';
  if (value.startsWith('"') || value.startsWith("'")) {
    const quote = value[0];
    for (let i = 1; i < value.length; i++) {
      if (quote === '"' && value[i] === '\\') { i++; continue; }
      if (value[i] !== quote) continue;
      if (quote === "'" && value[i + 1] === "'") { i++; continue; }
      if (value.slice(i + 1).trim() && !/^\s+#/.test(value.slice(i + 1))) throw new Error('인용 문자열 뒤의 지원하지 않는 값');
      const quoted = value.slice(0, i + 1);
      if (quote === "'") return quoted.slice(1, -1).replace(/''/g, "'");
      try { return JSON.parse(quoted); }
      catch { throw new Error('큰따옴표 문자열은 JSON escape 형식만 지원'); }
    }
    throw new Error('닫히지 않은 인용 문자열');
  }
  const plain = value.replace(/\s+#.*$/, '').trim();
  if (/^(?:null|~|true|false|yes|no|on|off|[-+]?(?:\d[\d_]*(?:\.[\d_]*)?|\.[\d_]+)(?:e[-+]?\d+)?|[-+]?\.inf|\.nan|0[xob][\da-f_]+)$/i.test(plain)) {
    throw new Error('필수 필드는 문자열이어야 함; 숫자·boolean·null은 인용 필요');
  }
  if (/^[\[\]{}&*!|>"'%@`]|^-(?:\s|$)|:(?:\s|$)/.test(plain)) throw new Error('지원하지 않는 필수 필드 scalar 표현');
  return plain;
}

/**
 * 스킬 필수 필드·폴더 식별자와 중복 이름을 문서 위치에 대응한다.
 * 다른 회귀(발동 검사 등)가 같은 해석 규칙의 값을 쓰도록 읽은 name·description을 skills로 함께 돌려준다.
 */
export function checkSkillFrontmatter(root, files, { skillRoot = '.agents/skills' } = {}) {
  const out = Object.assign(result(), { skills: [] });
  const names = new Map();
  const directory = path.resolve(root, skillRoot);
  if (!within(root, directory)) throw new Error('스킬 검사 root는 저장소 내부여야 함');
  const relativeRoot = path.relative(root, directory).split(path.sep).join('/');
  const prefix = relativeRoot ? relativeRoot + '/' : '';
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (!within(directory, file) || !relative.startsWith(prefix) || path.basename(file) !== 'SKILL.md') continue;
    out.checked++;
    const lines = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
    if (!/^---[ \t]*$/.test(lines[0])) {
      diagnostic(out, 'frontmatter', file, 1, '문서 시작에 frontmatter --- 필요'); continue;
    }
    const end = lines.findIndex((line, index) => index > 0 && /^---[ \t]*$/.test(line));
    if (end === -1) { diagnostic(out, 'frontmatter', file, 1, 'frontmatter 종료 --- 없음'); continue; }
    const fields = new Map();
    for (let i = 1; i < end; i++) {
      const match = lines[i].match(/^(name|description)[ \t]*:[ \t]*(.*)$/);
      if (!match) continue;
      const [, key, raw] = match;
      const fieldLine = i + 1;
      if (fields.has(key)) { diagnostic(out, 'frontmatter', file, fieldLine, `${key} top-level 필드 중복`); continue; }
      fields.set(key, { line: fieldLine, value: null });
      try {
        const block = raw.trim().match(/^([>|])[+-]?(?:[ \t]+#.*)?$/);
        let value;
        if (block) {
          if (key !== 'description') throw new Error('block scalar는 description에서만 지원');
          const body = [];
          let indent;
          while (i + 1 < end && (/^[ \t]/.test(lines[i + 1]) || !lines[i + 1].trim())) {
            const next = lines[++i];
            if (!next.trim()) { body.push(''); continue; }
            if (/^ *\t/.test(next)) throw new Error('block 들여쓰기에 tab 사용 불가');
            const width = next.match(/^ */)[0].length;
            if (indent === undefined) indent = width;
            if (width < indent) throw new Error('block scalar 들여쓰기 불일치');
            body.push(next.slice(indent));
          }
          value = body.join(block[1] === '|' ? '\n' : ' ');
        } else {
          value = requiredScalar(raw);
          if (i + 1 < end && /^[ \t]+\S/.test(lines[i + 1])) throw new Error('필수 scalar의 들여쓴 continuation은 block 형식 필요');
        }
        if (!value.trim()) throw new Error(`${key} 문자열이 비어 있음`);
        fields.set(key, { line: fieldLine, value: value.trim() });
      } catch (error) { diagnostic(out, 'frontmatter', file, fieldLine, `${key}: ${error.message}`); }
    }
    for (const key of ['name', 'description']) {
      if (!fields.has(key)) diagnostic(out, 'frontmatter', file, 1, `${key} top-level 필드 없음`);
    }
    const name = fields.get('name');
    if (name?.value) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name.value)) diagnostic(out, 'frontmatter', file, name.line, 'name은 lower kebab-case 식별자여야 함');
      if (name.value !== path.basename(path.dirname(file))) diagnostic(out, 'frontmatter', file, name.line, 'name과 스킬 디렉터리명 불일치');
      if (names.has(name.value)) diagnostic(out, 'frontmatter', file, name.line, `스킬 name 중복: ${name.value}; 최초 ${path.relative(root, names.get(name.value))}`);
      else names.set(name.value, file);
    }
    out.skills.push({ file, name: fields.get('name')?.value ?? null, description: fields.get('description')?.value ?? null });
  }
  return out;
}

/** fence 문자·길이·들여쓰기를 보존해 중첩된 예제의 경계를 구분한다. */
export function readFences(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const fences = [];
  const outside = [...lines];
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\s*)(`{3,}|~{3,})(.*)$/);
    if (open) {
      outside[i] = '';
      if (match && match[2][0] === open.character && match[2].length >= open.length && match[1].length <= open.indent && !match[3].trim()) {
        fences.push({ ...open, content: open.body.join('\n'), closed: true });
        open = null;
      } else {
        const indent = Math.min(open.indent, lines[i].match(/^ */)[0].length);
        open.body.push(lines[i].slice(indent));
      }
    } else if (match) {
      let previous = i - 1;
      while (previous >= 0 && !lines[previous].trim()) previous--;
      open = {
        character: match[2][0], length: match[2].length, indent: match[1].length,
        language: match[3].trim().split(/\s+/)[0].toLowerCase(), line: i + 1,
        bodyLine: i + 2, preceding: lines[previous] || '', body: []
      };
      outside[i] = '';
    }
  }
  if (open) fences.push({ ...open, content: open.body.join('\n'), closed: false });
  return { fences, outside: outside.join('\n') };
}

// 링크처럼 보이는 inline code는 같은 길이의 공백으로 지워 위치를 유지한다.
function withoutInlineCode(text) {
  return text.replace(/(`+)([\s\S]*?)\1/g, match => match.replace(/[^\n]/g, ' '));
}

/** 괄호가 있는 경로와 angle-bracket 경로/공백/선택적 제목을 읽는다. */
function inlineDestination(text, start) {
  let depth = 1, quote = null, angle = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (char === '\n') return null;
    if (char === '\\') { i++; continue; }
    if (quote) { if (char === quote) quote = null; continue; }
    if (angle) { if (char === '>') angle = false; continue; }
    if (char === '<') { angle = true; continue; }
    if ((char === '"' || char === "'") && /\s/.test(text[i - 1])) { quote = char; continue; }
    if (char === '(') depth++;
    if (char === ')' && --depth === 0) {
      const body = text.slice(start, i).trim();
      const angled = body.match(/^<([^>]+)>/);
      return { target: angled ? angled[1] : body.replace(/\s+["'][\s\S]*$/, ''), end: i + 1 };
    }
  }
  return null;
}

/** 실제 Markdown 목적지만 치환한다. fence/inline code/주석/본문의 URL은 원문을 보존한다. */
export function rewriteMarkdownLinks(source, transform) {
  const original = source.split('\n');
  const outside = markdownOutside(source).split('\n');
  let text = withoutInlineCode(outside.map((line, index) => line.padEnd(original[index].length, ' ')).join('\n'));
  const edits = [];
  function add(target, start) {
    const next = transform(target);
    if (next !== undefined && next !== target) edits.push({ start, end: start + target.length, next });
  }
  const definition = /^([ \t]*\[[^\]]+\]:[ \t]*)(<[^>]+>|\S+).*$/gm;
  for (const match of text.matchAll(definition)) {
    const angled = match[2].startsWith('<');
    add(angled ? match[2].slice(1, -1) : match[2], match.index + match[1].length + (angled ? 1 : 0));
  }
  text = text.replace(definition, match => ' '.repeat(match.length));
  for (const match of text.matchAll(/!?\[[^\]\n]*\]\(/g)) {
    const start = match.index + match[0].length;
    const parsed = inlineDestination(text, start);
    if (!parsed) throw new Error('닫히지 않은 Markdown 링크');
    const leading = text.slice(start).match(/^[ \t]*/)[0].length;
    add(parsed.target, start + leading + (text[start + leading] === '<' ? 1 : 0));
  }
  let result = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) result = result.slice(0, edit.start) + edit.next + result.slice(edit.end);
  return result;
}

/** fence/frontmatter/comment를 지우되 진단에 필요한 원래 행 번호를 유지한다. */
function markdownOutside(text) {
  let outside = readFences(text).outside;
  const frontmatter = outside.match(/^\uFEFF?---\n[\s\S]*?\n---(?:\n|$)/);
  if (frontmatter) outside = outside.replace(frontmatter[0], frontmatter[0].replace(/[^\n]/g, ' '));
  return outside.replace(/<!--[\s\S]*?(?:-->|$)/g, value => value.replace(/[^\n]/g, ' '));
}

/** 지원하는 제목 표시 텍스트를 추출하고 복잡한 HTML/속성은 불확실성으로 남긴다. */
function headingLabel(text) {
  const code = [];
  let value = text.replace(/(\x60+)([^\n]*?)\1/g, (_, marks, body) => {
    code.push(body);
    return '\u0000' + (code.length - 1) + '\u0000';
  });
  value = value.replace(/\\([\\\x60*_[\]{}()#+.!<>~-])/g, (_, literal) => {
    code.push(literal);
    return '\u0000' + (code.length - 1) + '\u0000';
  });
  value = value.replace(/!?\[([^\]\n]*)\]\((?:[^()\\]|\\.|(?:\([^()]*\)))*\)/g, '$1')
    .replace(/!?\[([^\]\n]*)\](?:\[[^\]\n]*\])?/g, '$1');
  if (/<\/?[A-Za-z][^>]*>|\{#[^}]+\}/.test(value)) return null;
  const decoded = decodeHtmlId(value);
  if (decoded.unsupported) return null;
  return decoded.value.replace(/\\([\\\x60*_[\]{}()#+.!<>~-])/g, '$1')
    .replace(/(\*\*|\*|~~)(?=\S)(.+?)\1/g, '$2')
    .replace(/(^|[^\p{L}\p{N}])(_{1,2})(?=\S)(.+?)\2(?=$|[^\p{L}\p{N}])/gu, '$1$3')
    .replace(/\u0000(\d+)\u0000/g, (_, index) => code[Number(index)]);
}

/** Markdown 전체 renderer가 아닌 지원 제목 범위의 anchor 색인. */
function markdownAnchorIndex(text) {
  const outside = markdownOutside(text);
  const lines = outside.split('\n');
  const anchors = new Set();
  let uncertain = false;
  function add(label) {
    const display = headingLabel(label);
    if (display === null) { uncertain = true; return; }
    const base = display.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '').replace(/\s/g, '-');
    let anchor = base, suffix = 0;
    while (anchors.has(anchor)) anchor = base + '-' + (++suffix);
    anchors.add(anchor);
  }
  for (let i = 0; i < lines.length; i++) {
    const atx = lines[i].match(/^ {0,3}#{1,6}(?:[ \t]+(.*?)|[ \t]*)$/);
    if (atx) { add((atx[1] || '').replace(/[ \t]+#+[ \t]*$/, '').trim()); continue; }
    if (!/^ {0,3}(?:=+|-+)[ \t]*$/.test(lines[i]) || i === 0 || !lines[i - 1].trim()) continue;
    let start = i - 1;
    while (start > 0 && lines[start - 1].trim() && !/^(?: {0,3}#{1,6}\s| {0,3}(?:[-*+] |\d+[.)] )|[>|]| {4}|\t)/.test(lines[start - 1])) start--;
    const paragraph = lines.slice(start, i);
    if (paragraph.some(line => /^(?: {0,3}#{1,6}\s| {0,3}(?:[-*+] |\d+[.)] )|[>|]| {4}|\t)/.test(line))) continue;
    add(paragraph.map(line => line.trim()).join(' '));
  }
  // raw HTML이 정의하는 id/heading은 지원 밖이다. 미확인 fragment를 성공으로 세지 않는다.
  if (/<[A-Za-z][^>]*\bid\s*=|<h[1-6](?:\s|>)/i.test(withoutInlineCode(outside))) uncertain = true;
  if (/^ {0,3}(?:(?:>[ \t]*)|(?:(?:[-+*]|\d+[.)])[ \t]+))+(?:#{1,6}(?:[ \t]|$)|=+[ \t]*$|-+[ \t]*$)/m.test(outside)) uncertain = true;
  return { anchors, uncertain };
}

/** 지원 ATX/setext 제목의 Unicode slug·중복 suffix 집합을 반환한다. */
export function extractMarkdownAnchors(text) {
  return markdownAnchorIndex(text).anchors;
}

export function checkLinks(root, files) {
  const out = result();
  // 검사 중 입력은 고정된다. 다음 호출에서는 경로와 제목을 모두 새로 확인한다.
  const paths = new Map(), indexes = new Map();
  function realPath(file) {
    if (!paths.has(file)) paths.set(file, fs.realpathSync(file));
    return paths.get(file);
  }
  function anchorsOf(file) {
    if (!indexes.has(file)) indexes.set(file, markdownAnchorIndex(fs.readFileSync(file, 'utf8')));
    return indexes.get(file);
  }
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const { fences, outside } = readFences(source);
    for (const fence of fences) {
      const examples = [...fence.content.matchAll(/\[[^\]]*\]\([^)]+\)/g)].length;
      if (examples) {
        const template = file.split(path.sep).join('/').endsWith('/memory-execute/references/templates.md');
        diagnostic(out, 'links', file, fence.line, `${template ? '템플릿 placeholder/가상 경로' : 'fence 안 예시'} 링크 ${examples}개 제외`, 'info');
      }
    }
    let text = withoutInlineCode(outside);
    const references = new Map();
    for (const m of text.matchAll(/^[ \t]*\[([^\]]+)\]:[ \t]*(<[^>]+>|\S+).*$/gm)) {
      references.set(m[1].trim().toLowerCase(), m[2].replace(/^<|>$/g, ''));
    }
    text = text.replace(/^[ \t]*\[[^\]]+\]:[^\n]*$/gm, match => ' '.repeat(match.length));
    // 정상 링크는 줄 번호가 필요 없다. 오류와 제외 항목만 원래 위치를 계산한다.
    function report(offset, message, severity) {
      diagnostic(out, 'links', file, lineAt(text, offset), message, severity);
    }
    function verify(target, offset) {
      if (!target) { report(offset, '빈 링크 대상 제외', 'info'); return; }
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) {
        report(offset, '외부 URL/프로토콜 제외', 'info'); return;
      }
      if (/[{}]/.test(target) || /<[^>]+>/.test(target)) {
        report(offset, '동적 placeholder 경로 제외', 'info'); return;
      }
      let local, fragment;
      try {
        const hash = target.indexOf('#');
        local = decodeURIComponent(hash < 0 ? target : target.slice(0, hash)).replace(/\\([ ()[\]<>\\])/g, '$1');
        fragment = hash < 0 ? null : decodeURIComponent(target.slice(hash + 1));
      }
      catch { report(offset, '잘못된 링크 percent encoding: ' + target); return; }
      const absolute = local ? path.resolve(path.dirname(file), local) : file;
      if (!within(root, absolute)) {
        report(offset, '저장소 밖 경로 제외', 'info'); return;
      }
      if (within(path.join(root, '.memory'), absolute)) {
        report(offset, '사용자 .memory 대상 제외', 'info'); return;
      }
      if (!paths.has(absolute) && !fs.existsSync(absolute)) {
        out.checked++; report(offset, '링크 대상 없음: ' + target);
        return;
      }
      const resolved = realPath(absolute);
      if (!within(realPath(root), resolved)) {
        report(offset, '저장소 밖 심볼릭 링크 대상 제외', 'info');
      } else if (within(path.join(realPath(root), '.memory'), resolved)) {
        report(offset, '사용자 .memory 심볼릭 링크 대상 제외', 'info');
      } else if (fragment === null || fragment === '') { out.checked++; }
      else if (!/\.md$/i.test(absolute)) {
        report(offset, 'Markdown 외 fragment 제외: ' + target, 'info');
      } else {
        const index = anchorsOf(resolved);
        if (index.anchors.has(fragment)) out.checked++;
        else if (index.uncertain) report(offset, '지원 밖 HTML/제목 구문으로 fragment 판단 제외: ' + target, 'info');
        else { out.checked++; report(offset, 'Markdown anchor 없음: ' + target); }
      }
    }
    const used = [];
    for (const m of text.matchAll(/!?\[[^\]\n]*\]\(/g)) {
      const parsed = inlineDestination(text, m.index + m[0].length);
      if (!parsed) { report(m.index, '닫히지 않은 링크'); continue; }
      used.push([m.index, parsed.end]);
      verify(parsed.target, m.index);
    }
    for (const m of text.matchAll(/!?\[([^\]\n]+)\](?:\[([^\]\n]*)\])?/g)) {
      if (used.some(([a, b]) => m.index >= a && m.index < b)) continue;
      const key = (m[2] || m[1]).trim().toLowerCase();
      if (m[2] !== undefined && !references.has(key)) report(m.index, `reference 정의 없음: ${key}`);
      else if (references.has(key)) verify(references.get(key), m.index);
    }
  }
  return out;
}

const taskStatuses = new Set(['pending', 'in_progress', 'blocked', 'done']);
const commitPolicies = new Set(['auto', 'none', 'check_only']);
const workflowStages = new Set(['reference', 'design-guide-update', 'implementation', 'review', 'review-action',
  'test', 'guide-update', 'refactor', 'commit-check', 'commit']);
/** Workflow 표에 선언하는 커스텀 단계 이름 형식(conventions Workflow): 소문자 kebab-case. */
const customStageName = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const minimumTaskSections = ['Metadata', 'Status', 'Goal', 'Decision Summary', 'Scope', 'Constraints', 'Dependencies',
  'Guide Alignment', 'Implementation', 'Acceptance Criteria', 'Workflow', 'Validation',
  'Commit Message', 'Completion Check', 'Progress', 'Change Log'];
const minimumMetadata = ['Plan ID', 'Phase ID', 'Task ID', 'Type', 'Source', 'Blueprint Revision', 'Commit Policy'];

/** 문서의 fence 밖 top-level 섹션을 읽고 중복 heading의 위치를 보존한다. */
function documentSections(text) {
  const outside = markdownOutside(text);
  const matches = [...outside.matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)];
  return matches.map((m, i) => ({
    name: m[1].startsWith('Status:') ? 'Status' : m[1],
    title: m[1], line: lineAt(outside, m.index),
    body: text.replace(/\r\n/g, '\n').split('\n').slice(lineAt(outside, m.index), matches[i + 1] ? lineAt(outside, matches[i + 1].index) - 1 : undefined).join('\n')
  }));
}

function fieldsOf(section) {
  const body = markdownOutside(section?.body || '');
  return [...body.matchAll(/^- ([^:\n]+):[ \t]*(.*)$/gm)]
    .map(m => ({ name: m[1], value: m[2], line: section.line + lineAt(body, m.index) }));
}

/** 현재 템플릿/교육용 예시의 제약 형식만 확인하며 내용의 타당성은 의미 리뷰에 남긴다. */
function constraintIssues(section) {
  const body = markdownOutside(section?.body || '');
  const headings = [...body.matchAll(/^###([ \t]+)(.+?)[ \t]*$/gm)];
  const issues = [];
  for (const name of ['Must', 'Must Not']) {
    const found = headings.filter(m => m[2] === name);
    if (found.length !== 1) {
      issues.push({ line: section?.line || 1, message: 'Constraints 하위 heading 누락/중복: ' + name });
      continue;
    }
    const heading = found[0];
    const next = headings[headings.indexOf(heading) + 1];
    const content = body.slice(heading.index + heading[0].length, next?.index);
    if (!/^[-*+][ \t]+\S.*$/m.test(content)) {
      issues.push({ line: section.line + lineAt(body, heading.index), message: 'Constraints 비어 있는 목록: ' + name });
    }
  }
  return issues;
}

function tableOf(section) {
  const lines = markdownOutside(section?.body || '').split('\n');
  const index = lines.findIndex(line => /^\s*\|/.test(line));
  if (index < 0) return null;
  const cells = line => line.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
  if (!/^\s*\|(?:[ :\-]+\|)+\s*$/.test(lines[index + 1] || '')) return null;
  const rows = [];
  for (let i = index + 2; i < lines.length && /^\s*\|/.test(lines[i]); i++) {
    rows.push({ cells: cells(lines[i]), line: section.line + i + 1 });
  }
  return { columns: cells(lines[index]), rows, line: section.line + index + 1 };
}

/** 지정 템플릿 절의 markdown fence 하나만 선택; 누락/중복은 조용히 약화하지 않는다. */
function templateBlock(text, title) {
  const sections = documentSections(text).filter(section => section.name === title);
  if (sections.length !== 1) throw new Error('템플릿 ' + title + ' 섹션 누락/중복');
  const outside = readFences(text).outside;
  const headings = [...outside.matchAll(/^##[ \t]+(.+)$/gm)];
  const index = headings.findIndex(m => m[1] === title);
  const start = lineAt(outside, headings[index].index);
  const end = index + 1 < headings.length ? lineAt(outside, headings[index + 1].index) : Infinity;
  const fences = readFences(text).fences.filter(f => f.line > start && f.line < end && f.language === 'markdown');
  if (fences.length !== 1 || !fences[0].closed) throw new Error('템플릿 ' + title + ' markdown fence 누락/중복/미종료');
  return fences[0].content;
}

function requireUnique(values, label) {
  if (new Set(values).size !== values.length) throw new Error('템플릿 ' + label + ' 중복');
}

/** Task/Current/Plan/Phase의 현재 형식을 읽고 최소 필수 계약 손상은 실패시킨다. */
export function extractTaskTemplateContract(templateText) {
  const sections = documentSections(templateBlock(templateText, 'Task'));
  const names = sections.map(s => s.name);
  requireUnique(names, 'Task heading');
  for (const name of minimumTaskSections) if (!names.includes(name)) throw new Error('템플릿 Task heading 누락: ' + name);
  const get = name => sections.find(s => s.name === name);
  const constraints = constraintIssues(get('Constraints'));
  if (constraints.length) throw new Error('템플릿 ' + constraints.map(issue => issue.message).join('; '));
  const metadata = fieldsOf(get('Metadata')).map(f => f.name);
  requireUnique(metadata, 'Metadata');
  for (const name of minimumMetadata) if (!metadata.includes(name)) throw new Error('템플릿 Metadata 누락: ' + name);
  const progress = fieldsOf(get('Progress')).map(f => f.name);
  requireUnique(progress, 'Progress');
  for (const name of ['Commit Status', 'Commit Hash', 'Resume Stage', 'Blocker', 'Next Step']) {
    if (!progress.includes(name)) throw new Error('템플릿 Progress 누락: ' + name);
  }
  function columns(section, required) {
    const table = tableOf(section);
    const separators = markdownOutside(section?.body || '').match(/^\s*\|(?:[ :\-]+\|)+\s*$/gm) || [];
    if (!table || separators.length !== 1 || table.columns.join('|') !== required.join('|')) throw new Error('템플릿 표 손상/중복: ' + section?.name);
    return table.columns;
  }
  function uniqueTemplateSections(title) {
    const found = documentSections(templateBlock(templateText, title));
    requireUnique(found.map(s => s.name), title + ' heading');
    return found;
  }
  const current = documentSections(templateBlock(templateText, 'Current'));
  requireUnique(current.map(s => s.name), 'Current heading');
  for (const name of ['Active Plan', 'Active Phase', 'Active Task', 'Active Stage', 'Status', 'Last Completed Task', 'Next Step']) {
    if (!current.some(s => s.name === name)) throw new Error('템플릿 Current heading 누락: ' + name);
  }
  const currentFields = fieldsOf(current.find(s => s.name === 'Status')).map(f => f.name);
  requireUnique(currentFields, 'Current Status');
  for (const name of ['Task Status', 'Commit Policy', 'Blocker']) {
    if (!currentFields.includes(name)) throw new Error('템플릿 Current 필드 누락: ' + name);
  }
  // Plan별 state를 두지 않으므로 current 템플릿에 Checkpoint 칸이 다시 생기면 계약 손상이다.
  if (currentFields.includes('Checkpoint')) throw new Error('템플릿 Current에 Checkpoint 필드가 남아 있음(Plan별 state 없음)');
  const lastFields = fieldsOf(current.find(s => s.name === 'Last Completed Task')).map(f => f.name);
  requireUnique(lastFields, 'Last Completed Task');
  for (const name of ['Plan', 'Task', 'Commit', 'Evidence']) {
    if (!lastFields.includes(name)) throw new Error('템플릿 Last Completed Task 필드 누락: ' + name);
  }
  return {
    sections: names.filter(name => name !== 'Bug Investigation'), metadata, progress,
    workflowColumns: columns(get('Workflow'), ['Stage', 'Applicability', 'Reason / Trigger', 'Status', 'Evidence']),
    validationColumns: columns(get('Validation'), ['Criteria', 'Command / Method', 'Cwd', 'Expected Result']),
    currentSections: current.map(s => s.name), currentFields, lastFields,
    planColumns: columns(uniqueTemplateSections('Plan').find(s => s.name === 'Phases'),
      ['Phase', 'Status', 'Summary', 'Blueprint']),
    phaseColumns: columns(uniqueTemplateSections('Phase').find(s => s.name === 'Tasks'),
      ['Task', 'Status', 'Depends On', 'Summary', 'Blueprint'])
  };
}

/** examples의 문서 형식·요약 관계만 검사하고 사용자 .memory/제품 실행은 읽지 않는다. */
export function checkMemoryExamples(root, files) {
  const out = result();
  const normalized = file => path.relative(root, file).split(path.sep).join('/');
  const examples = files.filter(file => /^(?:examples\/current\.md|examples\/plans\/[^/]+\.md|examples\/phases\/.*\/(?:task|phase)\.md)$/.test(normalized(file)));
  if (!examples.length) { diagnostic(out, 'memory-examples', null, null, '검사할 메모리 예제 없음', 'info'); return out; }
  const templateFile = path.join(root, '.agents/skills/memory-execute/references/templates.md');
  let contract;
  function safeSource(file, directory) {
    const actual = fs.realpathSync(file);
    if (!within(fs.realpathSync(root), actual) || !within(path.join(fs.realpathSync(root), directory), actual)) throw new Error('검사 범위 밖/심볼릭 링크 대상: ' + file);
  }
  try {
    safeSource(templateFile, '.agents/skills/memory-execute/references');
    contract = extractTaskTemplateContract(fs.readFileSync(templateFile, 'utf8'));
  }
  catch (error) { diagnostic(out, 'memory-examples', templateFile, 1, error.message); return out; }
  const documents = new Map();
  function issue(file, line, message) { diagnostic(out, 'memory-examples', file, line, message); }
  for (const file of examples) {
    try { safeSource(file, 'examples'); }
    catch (error) { issue(file, 1, error.message); continue; }
    const text = fs.readFileSync(file, 'utf8');
    const sections = documentSections(text);
    const map = new Map();
    for (const s of sections) {
      if (map.has(s.name)) issue(file, s.line, '중복 heading: ' + s.name);
      else map.set(s.name, s);
    }
    documents.set(file, { text, sections: map });
    out.checked++;
  }
  function requireSections(file, doc, names) {
    for (const name of names) if (!doc.sections.has(name)) issue(file, 1, '필수 heading 없음: ' + name);
  }
  function checkFields(file, section, required, rejectLegacy = false) {
    const values = new Map();
    for (const f of fieldsOf(section)) {
      if (values.has(f.name)) issue(file, f.line, '중복 필드: ' + f.name);
      else values.set(f.name, f.value);
      if (rejectLegacy && f.name === 'commit') issue(file, f.line, 'legacy commit 중복 키 대신 Commit Status/Commit Hash 사용');
    }
    for (const name of required) if (!values.has(name) || !values.get(name).trim()) issue(file, section?.line || 1, '필수 필드 없음/빈값: ' + name);
    return values;
  }
  function checkTable(file, section, expected) {
    const table = tableOf(section);
    if (!table || table.columns.join('|') !== expected.join('|')) { issue(file, section?.line || 1, '표 열 불일치: ' + (section?.name || expected[0])); return null; }
    for (const row of table.rows) if (row.cells.length !== expected.length) issue(file, row.line, '표 행 열 개수 불일치');
    return table;
  }
  const tasks = new Map();
  for (const [file, doc] of documents) {
    if (!normalized(file).endsWith('/task.md')) continue;
    requireSections(file, doc, contract.sections);
    for (const finding of constraintIssues(doc.sections.get('Constraints'))) issue(file, finding.line, finding.message);
    const metadata = checkFields(file, doc.sections.get('Metadata'), contract.metadata);
    if (metadata.has('Execution')) issue(file, doc.sections.get('Metadata').line, 'Execution metadata는 Example Preconditions 설명으로 이동');
    if (!commitPolicies.has(metadata.get('Commit Policy'))) issue(file, doc.sections.get('Metadata')?.line || 1, 'Commit Policy enum 오류');
    if (!/^[1-9]\d*$/.test(metadata.get('Blueprint Revision') || '')) issue(file, doc.sections.get('Metadata')?.line || 1, 'Blueprint Revision 정수 오류');
    const status = doc.sections.get('Status')?.title.replace(/^Status:\s*/, '');
    if (!taskStatuses.has(status)) issue(file, doc.sections.get('Status')?.line || 1, 'Task Status enum 오류');
    if (/버그|bug/i.test(metadata.get('Type') || '') && !doc.sections.has('Bug Investigation')) issue(file, 1, '버그 Task의 Bug Investigation 없음');
    checkFields(file, doc.sections.get('Progress'), contract.progress, true);
    const workflow = checkTable(file, doc.sections.get('Workflow'), contract.workflowColumns);
    // 표준 밖 Stage 행은 선언한 커스텀 단계다. 이름 형식만 검사하고, Active Stage 검사에 쓰도록 모은다.
    const stages = new Set();
    for (const row of workflow?.rows || []) {
      const stage = row.cells[0];
      if (!workflowStages.has(stage) && !customStageName.test(stage || '')) issue(file, row.line, 'Workflow 커스텀 단계 이름은 소문자 kebab-case여야 함');
      stages.add(stage);
    }
    checkTable(file, doc.sections.get('Validation'), contract.validationColumns);
    const rel = normalized(file).split('/');
    if (metadata.get('Plan ID') !== rel[2] || metadata.get('Phase ID') !== rel[3] ||
      metadata.get('Task ID') !== rel[3]?.split('-')[0] + '-' + rel[4]?.split('-')[0]) issue(file, 1, '경로와 Plan/Phase/Task metadata 불일치');
    tasks.set(file, { metadata, status, stages });
  }
  const phases = new Map();
  function summaryFields(file, doc, required) {
    const firstHeading = markdownOutside(doc.text).match(/^## /m)?.index ?? doc.text.length;
    return checkFields(file, { line: 0, body: markdownOutside(doc.text).slice(0, firstHeading) }, required);
  }
  for (const [file, doc] of documents) {
    if (!normalized(file).endsWith('/phase.md')) continue;
    requireSections(file, doc, ['Tasks', 'Progress']);
    const table = checkTable(file, doc.sections.get('Tasks'), contract.phaseColumns);
    let completed = 0;
    const seen = new Set();
    for (const row of table?.rows || []) {
      const link = row.cells[4]?.match(/\]\(([^)#]+)(?:#[^)]*)?\)/);
      const target = link && path.resolve(path.dirname(file), link[1]);
      const task = target && tasks.get(target);
      if (!task) { issue(file, row.line, 'Phase가 알려진 예제 Task를 가리키지 않음'); continue; }
      const own = normalized(file).split('/');
      if (path.dirname(path.dirname(target)) !== path.dirname(file) ||
        task.metadata.get('Plan ID') !== own[2] || task.metadata.get('Phase ID') !== own[3]) {
        issue(file, row.line, 'Phase의 Task 소속 불일치'); continue;
      }
      if (seen.has(target)) issue(file, row.line, 'Phase의 중복 Task');
      seen.add(target);
      const taskNumber = task.metadata.get('Task ID')?.split('-')[1];
      if (row.cells[0] !== taskNumber || row.cells[1] !== task.status) issue(file, row.line, 'Phase의 Task ID/상태 불일치');
      if (task.status === 'done') completed++;
    }
    const ownTasks = [...tasks.keys()].filter(task => path.dirname(path.dirname(task)) === path.dirname(file));
    if (ownTasks.some(task => !seen.has(task))) issue(file, doc.sections.get('Tasks')?.line || 1, 'Phase 표의 Task 누락');
    const progress = fieldsOf(doc.sections.get('Progress'));
    if (progress.filter(f => f.name === 'done').length !== 1 || progress.find(f => f.name === 'done')?.value !== completed + '/' + ownTasks.length) issue(file, doc.sections.get('Progress')?.line || 1, 'Phase done 집계 불일치');
    const fields = summaryFields(file, doc, ['Plan', 'Status']);
    const backlink = fields.get('Plan')?.match(/\]\(([^)#]+)(?:#[^)]*)?\)/);
    const expectedPlan = path.join(root, 'examples/plans', normalized(file).split('/')[2] + '.md');
    if (!backlink || path.resolve(path.dirname(file), backlink[1]) !== expectedPlan || !documents.has(expectedPlan)) issue(file, 1, 'Phase 상단 Plan 링크 소속 불일치');
    const status = fields.get('Status');
    if (!taskStatuses.has(status)) issue(file, 1, 'Phase Status enum 오류');
    phases.set(file, { status });
  }
  for (const [file, doc] of documents) {
    if (!normalized(file).startsWith('examples/plans/')) continue;
    requireSections(file, doc, ['Goal', 'Scope', 'Phases', 'Dependencies and Sequencing', 'Completion Criteria', 'Next Step']);
    const table = checkTable(file, doc.sections.get('Phases'), contract.planColumns);
    const seen = new Set();
    for (const row of table?.rows || []) {
      const link = row.cells[3]?.match(/\]\(([^)#]+)(?:#[^)]*)?\)/);
      const target = link && path.resolve(path.dirname(file), link[1]);
      const phase = target && phases.get(target);
      if (!phase) { issue(file, row.line, 'Plan이 알려진 예제 Phase를 가리키지 않음'); continue; }
      if (normalized(target).split('/')[2] !== path.basename(file, '.md')) { issue(file, row.line, 'Plan의 Phase 소속 불일치'); continue; }
      if (seen.has(target)) issue(file, row.line, 'Plan의 중복 Phase');
      seen.add(target);
      if (row.cells[0] !== path.basename(path.dirname(target)).split('-')[0] || row.cells[1] !== phase.status) issue(file, row.line, 'Plan의 Phase ID/상태 불일치');
    }
    const planId = path.basename(file, '.md');
    if ([...phases.keys()].some(phase => normalized(phase).split('/')[2] === planId && !seen.has(phase))) issue(file, 1, 'Plan 표의 Phase 누락');
    const fields = summaryFields(file, doc, ['Plan ID', 'Date', 'Status']);
    if (!taskStatuses.has(fields.get('Status'))) issue(file, 1, 'Plan Status enum 오류');
    const id = fields.get('Plan ID');
    if (id !== planId) issue(file, 1, 'Plan ID와 예제 파일명 불일치');
  }
  const currentFile = path.join(root, 'examples/current.md');
  const current = documents.get(currentFile);
  if (current) {
    requireSections(currentFile, current, contract.currentSections);
    const status = checkFields(currentFile, current.sections.get('Status'), contract.currentFields);
    const activeStage = current.sections.get('Active Stage')?.body.match(/^\s*-\s+(\S+)/m)?.[1];
    // 커스텀 단계는 활성 Task의 Workflow 표에 선언했을 때만 Active Stage로 쓸 수 있다.
    const activeLink = current.sections.get('Active Task')?.body.match(/\]\(([^)#]+)(?:#[^)]*)?\)/);
    const activeTask = activeLink && tasks.get(path.resolve(path.dirname(currentFile), activeLink[1]));
    const declaredStage = Boolean(activeTask?.stages?.has(activeStage) && customStageName.test(activeStage || ''));
    if (activeStage !== '없음' && !workflowStages.has(activeStage) && !declaredStage) issue(currentFile, current.sections.get('Active Stage')?.line || 1, 'Active Stage 값은 기존 stage, 활성 Task Workflow에 선언한 커스텀 단계 또는 없음이어야 함');
    if (!commitPolicies.has(status.get('Commit Policy')?.split(/\s/)[0])) issue(currentFile, current.sections.get('Status')?.line || 1, 'Current Commit Policy enum 오류');
    if (status.has('Checkpoint')) issue(currentFile, current.sections.get('Status')?.line || 1, 'Current Status에 Checkpoint 칸을 두지 않음(Plan별 state 없음, 보류 위치는 Task 링크)');
    const last = current.sections.get('Last Completed Task');
    if (/^\s*없음(?:\s|$)/.test(last?.body || '')) {
      if (fieldsOf(last).length) issue(currentFile, last.line, 'Last Completed Task 없음과 필드 충돌');
    } else {
      const fields = checkFields(currentFile, last, contract.lastFields);
      const commit = fields.get('Commit') || '';
      if (!/^[a-f0-9]{7,40}$/i.test(commit) && !/^(?:no-commit|변경 없음).+\S/.test(commit)) issue(currentFile, last?.line || 1, '마지막 완료 Commit은 확인한 SHA 또는 사유 있는 no-commit');
      if (!/\]\([^)]+\)/.test(fields.get('Evidence') || '')) issue(currentFile, last?.line || 1, '마지막 완료 Evidence 링크 없음');
    }
    const active = current.sections.get('Active Task');
    const link = active?.body.match(/\]\(([^)#]+)(?:#[^)]*)?\)/);
    if (link) {
      const target = path.resolve(path.dirname(currentFile), link[1]), task = tasks.get(target);
      if (!task) issue(currentFile, active.line, 'Current가 알려진 예제 Task를 가리키지 않음');
      else {
        if (status.get('Task Status') !== task.status) issue(currentFile, current.sections.get('Status').line, 'Current Task Status 불일치');
        for (const [sectionName, expected] of [
          ['Active Plan', path.join(root, 'examples/plans', task.metadata.get('Plan ID') + '.md')],
          ['Active Phase', path.dirname(path.dirname(target)) + path.sep + 'phase.md']
        ]) {
          const section = current.sections.get(sectionName);
          const ref = section?.body.match(/\]\(([^)#]+)(?:#[^)]*)?\)/);
          if (!ref || path.resolve(path.dirname(currentFile), ref[1]) !== expected) issue(currentFile, section?.line || 1, 'Current ' + sectionName + ' 대상 불일치');
        }
      }
    } else if (!/^\s*없음(?:\s|$)/.test(active?.body || '')) issue(currentFile, active?.line || 1, 'Active Task는 예제 링크 또는 없음이어야 함');
    else if (status.get('Task Status') !== '없음') issue(currentFile, current.sections.get('Status')?.line || 1, '활성 Task 없음의 Task Status는 없음이어야 함');
    if (!link && /^\s*없음(?:\s|$)/.test(active?.body || '') && activeStage !== '없음') issue(currentFile, current.sections.get('Active Stage')?.line || 1, '활성 Task 없음의 Active Stage는 없음이어야 함');
  }
  return out;
}

/** 새 trailer와 과거 폴더명 형식을 대상의 정확한 Plan/Phase/Task에 대응한다. */
export function identifyMessage(message, target, { legacy = false } = {}) {
  const fields = {};
  for (const key of ['Plan', 'Phase', 'Task']) {
    const matches = [...message.matchAll(new RegExp(`^${key}:[ \\t]*(.+)$`, 'gm'))];
    if (matches.length !== 1) return { ok: false, reason: `${key} 식별자 누락 또는 중복` };
    fields[key] = matches[0][1].trim();
  }
  if (fields.Plan !== target.plan || fields.Phase !== target.phase) return { ok: false, reason: 'Plan/Phase 불일치' };
  if (fields.Task !== target.task && !(legacy && fields.Task === target.folder)) return { ok: false, reason: 'Task 식별자 불일치' };
  if (!legacy) {
    const paragraphs = message.trim().split(/\r?\n\s*\r?\n/);
    const tail = paragraphs.at(-1).split(/\r?\n/);
    if (paragraphs.length < 2) return { ok: false, reason: '본문과 trailer 사이의 빈 줄 필요' };
    if (tail.length !== 3 || tail.some(line => !/^(Plan|Phase|Task):\s*\S/.test(line))) return { ok: false, reason: '마지막 블록에 세 trailer 필요' };
  }
  return { ok: true, fields };
}

export function checkTaskMessages(root, files) {
  const out = result();
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    const template = relative === '.agents/skills/memory-execute/references/templates.md';
    if (!template && !/^examples\/.*\/task\.md$/.test(relative)) continue;
    out.checked++;
    const source = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const taskSection = template ? source.match(/^## Task\n([\s\S]*?)(?=^## Plan\n)/m) : null;
    const text = taskSection?.[1] || source;
    const lineOffset = taskSection ? lineAt(source, taskSection.index) : 0;
    const metadata = {};
    const metadataLines = {};
    let invalid = false;
    for (const key of ['Plan', 'Phase', 'Task']) {
      const values = [...text.matchAll(new RegExp(`^- ${key} ID: (.+)$`, 'gm'))];
      if (values.length !== 1) {
        diagnostic(out, 'messages', file, lineOffset + 1, `${key} metadata 누락/중복`); invalid = true;
      } else {
        metadata[key.toLowerCase()] = values[0][1].trim();
        metadataLines[key.toLowerCase()] = lineAt(text, values[0].index) + lineOffset;
      }
    }
    if (invalid) continue;
    if (!/^P\d{2}-T\d{2}$/.test(metadata.task)) diagnostic(out, 'messages', file, metadataLines.task, 'metadata Task ID는 P01-T01 형식이어야 함');
    if (!/^P\d{2}-.+/.test(metadata.phase)) diagnostic(out, 'messages', file, metadataLines.phase, 'metadata Phase ID 형식 오류');
    const location = relative.match(/^examples\/phases\/([^/]+)\/(P\d{2}-[^/]+)\/(T\d{2}-[^/]+)\/task\.md$/);
    if (!template && (!location || metadata.plan !== location[1] || metadata.phase !== location[2] || metadata.task !== `${location[2].slice(0, 3)}-${location[3].slice(0, 3)}`)) {
      diagnostic(out, 'messages', file, metadataLines.task, 'metadata와 Plan/Phase/Task 폴더 불일치');
    }
    const section = text.match(/^## Commit Message\n([\s\S]*?)(?=^## |$(?![\s\S]))/m);
    if (!section) { diagnostic(out, 'messages', file, lineOffset + 1, 'Commit Message 섹션 없음'); continue; }
    const fence = section[1].match(/(?:~~~|```)text\n([\s\S]*?)\n(?:~~~|```)/);
    const message = fence ? fence[1] : section[1].split('\n').filter(line => line.startsWith('    ') || !line).map(line => line.replace(/^ {4}/, '')).join('\n');
    const verdict = identifyMessage(message, metadata);
    if (!verdict.ok) diagnostic(out, 'messages', file, lineAt(text, section.index) + lineOffset, verdict.reason);
    if (template) diagnostic(out, 'messages', file, 1, '공통 템플릿은 식별자 구조만 검사; 가상 경로 존재 검사 제외', 'info');
  }
  return out;
}

// 인용된 다른 값 안의 id/src/type과 data-*는 실제 해당 속성이 아니다.
function htmlAttributes(text, positions) {
  const attributes = new Map();
  for (const m of text.matchAll(/([^ \t\n\f\r"'<>/=]+)(?:[ \t\n\f\r]*=[ \t\n\f\r]*(?:"([^"]*)"|'([^']*)'|([^ \t\n\f\r"'<>`=]+)))?/g)) {
    const key = m[1].toLowerCase();
    if (!attributes.has(key)) {
      attributes.set(key, m.slice(2).find(value => value !== undefined) || '');
      positions?.set(key, m.index);
    }
  }
  return attributes;
}

const namedIdReferences = new Map(Object.entries({ amp: '&', AMP: '&', lt: '<', LT: '<', gt: '>', GT: '>', quot: '"', QUOT: '"', apos: "'", nbsp: '\u00A0' }));
// HTML numeric character reference의 C1 치환표.
// https://html.spec.whatwg.org/multipage/parsing.html#numeric-character-reference-end-state
const numericIdReplacements = new Map([
  [0x80, 0x20AC], [0x82, 0x201A], [0x83, 0x0192], [0x84, 0x201E], [0x85, 0x2026], [0x86, 0x2020], [0x87, 0x2021],
  [0x88, 0x02C6], [0x89, 0x2030], [0x8A, 0x0160], [0x8B, 0x2039], [0x8C, 0x0152], [0x8E, 0x017D],
  [0x91, 0x2018], [0x92, 0x2019], [0x93, 0x201C], [0x94, 0x201D], [0x95, 0x2022], [0x96, 0x2013], [0x97, 0x2014],
  [0x98, 0x02DC], [0x99, 0x2122], [0x9A, 0x0161], [0x9B, 0x203A], [0x9C, 0x0153], [0x9E, 0x017E], [0x9F, 0x0178]
]);

/** 비교할 ID만 정규화하며 지원하지 않는 named reference는 진단용으로 반환한다. */
function decodeHtmlId(value) {
  const unknown = [...value.matchAll(/&([A-Za-z][A-Za-z0-9]+);/g)].find(m => !namedIdReferences.has(m[1]));
  if (unknown) return { unsupported: unknown[0] };
  return { value: value.replace(/&#(?:[xX][\da-fA-F]+|\d+);?|&(?:amp|AMP|lt|LT|gt|GT|quot|QUOT|nbsp)(?:;|(?![=A-Za-z0-9]))|&apos;/g, reference => {
    if (!reference.startsWith('&#')) return namedIdReferences.get(reference.slice(1).replace(/;$/, ''));
    const digits = reference.slice(2).replace(/;$/, '');
    let code = /^[xX]/.test(digits) ? Number.parseInt(digits.slice(1), 16) : Number.parseInt(digits, 10);
    if (code === 0 || code > 0x10FFFF || (code >= 0xD800 && code <= 0xDFFF)) code = 0xFFFD;
    return String.fromCodePoint(numericIdReplacements.get(code) || code);
  }) };
}

function* htmlStartTags(html) {
  const tags = /<!--[\s\S]*?(?:-->|$)|<![^>]*>|<\?[^>]*>|<\/?([a-z][^ \t\n\f\r/>]*)(?=[ \t\n\f\r/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  let tag;
  while ((tag = tags.exec(html))) {
    if (!tag[1] || tag[0].startsWith('</')) continue;
    const name = tag[1].toLowerCase();
    let rawText = '';
    if (['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes'].includes(name)) {
      const end = new RegExp(`</${name}(?=[ \\t\\n\\f\\r/>])(?:[^>"']|"[^"]*"|'[^']*')*>`, 'gi');
      end.lastIndex = tags.lastIndex;
      const close = end.exec(html);
      if (name === 'style') rawText = html.slice(tags.lastIndex, close?.index ?? html.length);
      tags.lastIndex = close ? end.lastIndex : html.length;
    }
    yield { tag, name, rawText };
    if (name === 'plaintext') break;
  }
}

/** HTML fence마다 태그의 ID를 비교하고 raw-text·주석은 태그로 세지 않는다. */
export function checkHtmlIds(files) {
  const out = result();
  for (const file of files) {
    for (const fence of readFences(fs.readFileSync(file, 'utf8')).fences) {
      if (fence.language !== 'html') continue;
      if (!fence.closed) { diagnostic(out, 'html-ids', file, fence.line, '닫히지 않은 HTML fence'); continue; }
      const fragment = fence.preceding.match(/^\s*<!--\s*skill-check:\s*fragment\s*[—:-]\s*(.+?)\s*-->\s*$/);
      if (fragment && fragment[1].trim()) { diagnostic(out, 'html-ids', file, fence.line, `명시 fragment 제외: ${fragment[1].trim()}`, 'info'); continue; }
      if (/skill-check:\s*fragment/.test(fence.preceding)) { diagnostic(out, 'html-ids', file, fence.line, 'fragment 제외에 구체적인 이유 필요'); continue; }
      const ids = new Map();
      const html = fence.content;
      for (const { tag } of htmlStartTags(html)) {
        const positions = new Map();
        const attributes = htmlAttributes(tag[2], positions);
        if (attributes.has('id')) {
          const line = fence.bodyLine + lineAt(html, tag.index + tag[1].length + 1 + positions.get('id')) - 1;
          const decoded = decodeHtmlId(attributes.get('id'));
          if (decoded.unsupported) diagnostic(out, 'html-ids', file, line, `지원하지 않는 named reference ${decoded.unsupported}; 이 ID 비교 제외`, 'info');
          else {
            out.checked++;
            if (ids.has(decoded.value)) diagnostic(out, 'html-ids', file, line, `중복 HTML id ${JSON.stringify(decoded.value)}; 최초 ${ids.get(decoded.value)}행`);
            else ids.set(decoded.value, line);
          }
        }
      }
    }
  }
  return out;
}

/** 오프라인 시각화 템플릿의 script, link, CSS import 로딩 회귀를 검사한다. */
export function checkOfflineHtmlResources(files) {
  const out = result();
  const resourceRelations = new Set(['stylesheet', 'preload', 'modulepreload', 'prefetch', 'preconnect', 'dns-prefetch', 'prerender']);
  const cssTokens = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(@import\b)/gi;
  for (const file of files) {
    for (const fence of readFences(fs.readFileSync(file, 'utf8')).fences) {
      if (fence.language !== 'html' || !fence.closed) continue;
      out.checked++;
      for (const { tag, name, rawText } of htmlStartTags(fence.content)) {
        if (!['script', 'link', 'style'].includes(name)) continue;
        const attributes = htmlAttributes(tag[2]);
        const relations = (attributes.get('rel') ?? '').toLowerCase().split(/[\t\n\f\r ]+/);
        const location = fence.bodyLine + lineAt(fence.content, tag.index) - 1;
        if (name === 'script' && attributes.has('src') ||
            name === 'link' && attributes.has('href') && relations.some(rel => resourceRelations.has(rel))) {
          diagnostic(out, 'offline-html', file, location, `자동 로딩 <${name}> 자원을 HTML에 내장해야 함`);
        }
        for (const match of rawText.matchAll(cssTokens)) {
          if (!match[1]) continue;
          const line = fence.bodyLine + lineAt(fence.content, tag.index + tag[0].length + match.index) - 1;
          diagnostic(out, 'offline-html', file, line, 'CSS @import 대신 스타일을 HTML에 내장해야 함');
        }
      }
    }
  }
  return out;
}

export function checkExamples(files) {
  const out = result();
  function parse(code, file, line, module = false) {
    out.checked++;
    try {
      if (module) {
        const syntax = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: code, encoding: 'utf8', timeout: 15000 });
        if (syntax.error || syntax.status !== 0) throw new Error(syntax.error?.message || syntax.stderr.trim());
      } else new vm.Script(code, { filename: `${file}:${line}` });
    }
    catch (error) { diagnostic(out, 'examples', file, line, `JavaScript 구문 오류: ${error.message}`); }
  }
  for (const file of files) {
    const { fences } = readFences(fs.readFileSync(file, 'utf8'));
    for (const fence of fences) {
      if (!fence.closed) { diagnostic(out, 'examples', file, fence.line, '닫히지 않은 코드 fence'); continue; }
      if (!['js', 'javascript', 'html'].includes(fence.language)) continue;
      const marker = fence.preceding.match(/^\s*<!--\s*skill-check:\s*fragment\s*[—:-]\s*(.+?)\s*-->\s*$/);
      if (marker && marker[1].trim()) {
        diagnostic(out, 'examples', file, fence.line, `명시 fragment 제외: ${marker[1].trim()}`, 'info'); continue;
      }
      if (/skill-check:\s*fragment/.test(fence.preceding)) {
        diagnostic(out, 'examples', file, fence.line, 'fragment 제외에 구체적인 이유 필요'); continue;
      }
      if (fence.language !== 'html') { parse(fence.content, file, fence.bodyLine); continue; }
      const html = fence.content.replace(/<!--[\s\S]*?-->/g, comment => comment.replace(/[^\n]/g, ' '));
      const scriptPattern = /<script(?=[\s>])((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi;
      const scripts = [...html.matchAll(scriptPattern)];
      const remainder = html.replace(scriptPattern, match => match.replace(/[^\n]/g, ' '));
      if (/<script(?=[\s>]|$)/i.test(remainder)) {
        diagnostic(out, 'examples', file, fence.line, '닫히지 않은 HTML script; 설명 조각이면 fragment 사유 필요');
      }
      if (!scripts.length && !/<script(?=[\s>]|$)/i.test(html)) diagnostic(out, 'examples', file, fence.line, 'HTML inline script 없음', 'info');
      for (const m of scripts) {
        const line = fence.bodyLine + lineAt(html, m.index) - 1;
        const attributes = htmlAttributes(m[1]);
        const type = (attributes.get('type') || '').trim().toLowerCase();
        if (attributes.has('src')) { diagnostic(out, 'examples', file, line, '외부 script src는 다운로드/실행하지 않음', 'info'); continue; }
        if (type === 'module') { parse(m[2], file, line, true); continue; }
        if (type && !javaScriptMimes.has(type)) {
          diagnostic(out, 'examples', file, line, `데이터 script (${type}) 제외`, 'info'); continue;
        }
        parse(m[2], file, line);
      }
    }
  }
  return out;
}

export function decodeIgnoreOutput(output) {
  if (!output) return new Map();
  const fields = output.split('\0');
  if (fields.pop() !== '' || fields.length % 4) throw new Error('잘못된 check-ignore NUL 필드');
  const records = new Map();
  for (let i = 0; i < fields.length; i += 4) {
    const [source, line, pattern, file] = fields.slice(i, i + 4);
    if (!source || !/^\d+$/.test(line) || !pattern || !file || records.has(file)) throw new Error('잘못된/중복 ignore record');
    records.set(file, { pattern, ignored: !pattern.startsWith('!') });
  }
  return records;
}

/** OS temp 바로 아래에서 이 실행이 소유한 경로만 정리한다. */
export function cleanupGitDirectory(directory) {
  if (fs.lstatSync(directory).isSymbolicLink()) throw new Error('임시 root 심볼릭 링크는 삭제하지 않음');
  const resolved = fs.realpathSync(directory);
  if (path.dirname(resolved) !== fs.realpathSync(os.tmpdir()) || !path.basename(resolved).startsWith(tempPrefix)) throw new Error('소유한 OS temp 경로가 아님');
  function check(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('임시 저장소의 심볼릭 링크는 정리하지 않음');
      if (entry.isDirectory()) check(path.join(directory, entry.name));
    }
  }
  check(resolved);
  fs.rmSync(resolved, { recursive: true });
}

/** 상속된 GIT_* 환경과 사용자·시스템 설정을 끊고 소유한 임시 저장소에서만 git을 실행하는 함수를 만든다. */
function isolatedGit(directory) {
  const env = { ...process.env };
  // Windows의 대소문자 구분 없는 Git 환경 변수도 원본 repo를 가리키지 못하게 한다.
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = path.join(directory, 'global.gitconfig');
  fs.writeFileSync(env.GIT_CONFIG_GLOBAL, '');
  return (args, { taskIndex = false, input, missingCwd = false } = {}) => spawnSync('git', args, {
    cwd: missingCwd ? path.join(directory, 'not-existing') : directory,
    input, encoding: 'utf8', timeout: 15000,
    env: taskIndex ? { ...env, GIT_INDEX_FILE: path.join(directory, '.git', 'task-index') } : env
  });
}

/** 호출자가 cleanupGitDirectory로 정리할 독립 저장소 경로와 실행기다. */
export function createGitFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), tempPrefix));
  try {
    return { directory, git: isolatedGit(directory) };
  } catch (error) {
    cleanupGitDirectory(directory);
    throw error;
  }
}

/** shell 없이 실행하도록 따옴표만 해석하고 연산자·확장 문자는 거부한다. */
function commandWords(command) {
  const words = [];
  let word = '', quote = null, started = false;
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = null;
      else if (quote === '"' && /[$`\\]/.test(char)) throw new Error('secret 검사 명령의 큰따옴표 안 확장 문자 거부');
      else word += char;
    } else if (char === "'" || char === '"') { quote = char; started = true; }
    else if (/\s/.test(char)) { if (started) words.push(word); word = ''; started = false; }
    else if (/[|;&<>()$`\\*?[\]{}~!#]/.test(char)) throw new Error('secret 검사 명령의 shell 연산자·확장 문자 거부: ' + char);
    else { word += char; started = true; }
  }
  if (quote) throw new Error('secret 검사 명령의 닫히지 않은 따옴표');
  if (started) words.push(word);
  return words;
}

/** commit-check 문서에서 파일명만 출력하는 staged secret 검사 명령을 정확히 하나 찾아 git 인자로 바꾼다. */
export function extractSecretScanCommand(text) {
  const spans = [...markdownOutside(text).matchAll(/(`+)([^`\n]+?)\1/g)].map(m => m[2]);
  const fenced = readFences(text).fences.flatMap(fence => fence.content.split('\n'));
  const commands = [...spans, ...fenced].map(value => value.trim())
    .filter(value => /^git diff --cached(\s|$)/.test(value) && /(^|\s)--name-only(?![\w-])/.test(value));
  if (commands.length !== 1) throw new Error(`secret 검사 명령(git diff --cached ... --name-only)은 정확히 하나여야 함: ${commands.length}개`);
  const options = commandWords(commands[0]).slice(3);
  for (const option of options) {
    if (!['--name-only', '--no-textconv', '--no-ext-diff', '-i', '--regexp-ignore-case'].includes(option) && !/^-G./.test(option)) throw new Error('secret 검사 명령의 허용하지 않는 인자: ' + option);
  }
  if (options.filter(option => /^-G./.test(option)).length !== 1) throw new Error('secret 검사 명령에는 -G 패턴이 하나 있어야 함');
  return ['diff', '--cached', ...options];
}

/**
 * 가짜 값을 stage한 격리 저장소에서 명령을 실행해 파일명만 나오고 값은 나오지 않는지 확인한다.
 * 깨끗한 staged diff에서는 stdout·stderr가 모두 비어 있어야 한다. 저장소 설정의 textconv 변환기는
 * 실행되면 안 된다. fixture 변환기는 실행되면 표식을 stderr로 내고 변환 결과를 비워 탐지도 빠뜨린다.
 * 실패 메시지에는 명령 출력 원문을 넣지 않는다.
 */
export function runSecretScanCheck(args, out = result()) {
  const { directory, git } = createGitFixture();
  const sentinel = 'grill-sentinel-' + randomUUID();
  const converter = 'grill-textconv-' + randomUUID();
  const mustSucceed = (run, message) => { if (run.error || run.status !== 0) throw new Error(message); };
  const scan = () => {
    const run = git(args);
    const output = `${run.stdout || ''}\n${run.stderr || ''}`;
    if (output.includes(sentinel)) throw new Error('secret 검사 출력에 가짜 비밀 값이 노출됨');
    if (output.includes(converter)) throw new Error('secret 검사가 저장소의 textconv 변환기를 실행함');
    mustSucceed(run, `secret 검사 명령 실행 실패: exit ${run.status ?? 'none'}`);
    return run;
  };
  try {
    mustSucceed(git(['init', '-q']), 'secret 검사 임시 저장소 초기화 실패');
    mustSucceed(git(['config', 'diff.grillprobe.textconv', `echo ${converter} 1>&2 #`]), 'secret 검사 textconv fixture 설정 실패');
    fs.writeFileSync(path.join(directory, '.gitattributes'), '*.env diff=grillprobe\n');
    const clean = scan();
    if (clean.stdout !== '' || clean.stderr !== '') throw new Error('깨끗한 staged diff에서 secret 검사 출력이 있음');
    out.checked++;
    fs.writeFileSync(path.join(directory, 'upper.env'), `API_KEY=${sentinel}\n`);
    fs.writeFileSync(path.join(directory, 'lower.env'), `password: ${sentinel}\n`);
    fs.writeFileSync(path.join(directory, 'plain.md'), 'ordinary text\n');
    mustSucceed(git(['--literal-pathspecs', 'add', '--', '.gitattributes', 'upper.env', 'lower.env', 'plain.md']), 'secret 검사 fixture stage 실패');
    const names = scan().stdout.split(/\r?\n/).filter(Boolean).sort();
    out.checked++;
    if (names.join('\n') !== 'lower.env\nupper.env') throw new Error(`secret 검사 파일명 출력 불일치: ${names.length}줄`);
    out.checked++;
  } finally {
    try { cleanupGitDirectory(directory); }
    catch (error) { diagnostic(out, 'git', null, null, `임시 경로 보존: ${directory}; ${error.message}`); }
  }
  return out;
}

/** 고정된 명령 형식만 대조한다. 문서에서 읽은 인자를 Git에 넘기지 않는다. */
function checkCandidateCommands(commitCheck, resume) {
  const commands = [
    'git --literal-pathspecs add -- <명시적 파일 목록>',
    'git --literal-pathspecs ls-files --stage -z -- <후보>',
    'git --literal-pathspecs ls-files -v -z -- <경로>',
    'git --literal-pathspecs -c core.fsmonitor=false diff --quiet --ignore-submodules=none -- <경로>',
    'git --literal-pathspecs ls-files --others -z -- <경로>',
    'git --literal-pathspecs commit --only -F <메시지 파일> -- <경로>',
    'git --literal-pathspecs restore --staged -- <확인된 파일>',
    'git --literal-pathspecs rm --cached -- <승인 파일 경로> ...'
  ];
  const guides = [
    [commitCheck, commands],
    [resume, ['git --no-replace-objects --literal-pathspecs ls-tree -z <커밋> -- <후보>']]
  ];
  for (const [text, required] of guides) {
    const body = markdownOutside(text);
    for (const command of required) {
      if (!body.includes('`' + command + '`')) throw new Error('리터럴 경로 명령 누락: ' + command);
    }
  }
}

export function checkGitCases({ commitCheckText, resumeText } = {}) {
  const out = result();
  const { directory, git } = createGitFixture();
  function requireSuccess(run) { if (run.error || run.status !== 0) throw new Error(run.error?.message || run.stderr || `Git exit ${run.status}`); return run.stdout; }
  function expect(condition, message) { if (!condition) throw new Error(message); }
  try {
    requireSuccess(git(['init', '-q']));
    fs.writeFileSync(path.join(directory, '.gitignore'), '*.txt\n!keep.txt\n\\!literal\nblocked/\n!blocked/keep.txt\nopened/\n!opened/\nopened/*\n!opened/keep.txt\n');
    const files = ['drop.txt', 'keep.txt', 'plain.md', '!literal', 'with space.txt', 'blocked/keep.txt', 'opened/keep.txt'];
    const expected = ['*.txt', '!keep.txt', null, '\\!literal', '*.txt', 'blocked/', '!opened/keep.txt'];
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
      fs.writeFileSync(path.join(directory, file), 'fixture\n');
    }
    const visible = requireSuccess(git(['ls-files', '--others', '--exclude-standard', '-z'])).split('\0');
    files.forEach((file, i) => {
      const run = git(['check-ignore', '-v', '-z', '--no-index', '--stdin'], { input: `${file}\0` });
      expect(!run.error && run.status === (expected[i] === null ? 1 : 0), `ignore 종료 코드: ${file}`);
      const record = decodeIgnoreOutput(run.stdout).get(file);
      expect((record?.pattern || null) === expected[i], `ignore 패턴: ${file}`);
      expect(visible.includes(file) === (!record || !record.ignored), `ignore/untracked 실제 결과: ${file}`);
      out.checked++;
    });
    const batch = git(['check-ignore', '-v', '-z', '--no-index', '--stdin'], { input: `${files.join('\0')}\0` });
    expect(!batch.error && batch.status === 0 && decodeIgnoreOutput(batch.stdout).size === 6, 'mixed NUL batch'); out.checked++;
    requireSuccess(git(['--literal-pathspecs', 'add', '--', 'keep.txt']));
    const tracked = git(['check-ignore', '-v', '-z', '--no-index', '--stdin'], { input: 'keep.txt\0' });
    expect(tracked.status === 0 && decodeIgnoreOutput(tracked.stdout).get('keep.txt')?.ignored === false, 'tracked 부정 예외'); out.checked++;
    const bad = git(['check-ignore', '--invalid-skill-check-option']);
    expect(bad.status > 1, 'Git 명령 오류 인식'); out.checked++;
    expect(Boolean(git(['status'], { missingCwd: true }).error), '없는 cwd 오류 인식'); out.checked++;
    const target = { plan: '2026-09-30-project-memory-task-workflow', phase: 'P01-memory-workflow', task: 'P01-T04', folder: 'T04-docs-examples-validation' };
    const standard = `test(skills): fixture\n\nPlan: ${target.plan}\nPhase: ${target.phase}\nTask: ${target.task}\n`;
    const parsed = requireSuccess(git(['interpret-trailers', '--parse'], { input: standard }));
    expect(parsed.trim() === standard.split('\n\n')[1].trim() && identifyMessage(standard, target).ok, '표준 trailer 실제 파싱'); out.checked++;
    const legacy = `docs(memory): fixture\n\nPlan: ${target.plan}\nPhase: ${target.phase}\nTask: ${target.folder}\n\n- Old body after keys\n`;
    expect(requireSuccess(git(['interpret-trailers', '--parse'], { input: legacy })).trim() === '' && identifyMessage(legacy, target, { legacy: true }).ok, '과거 메시지 대응'); out.checked++;
    for (const wrong of [{ ...target, phase: 'P02-other' }, { ...target, folder: 'T04-other' }]) {
      expect(!identifyMessage(legacy, wrong, { legacy: true }).ok, '다른 Phase/slug 거부'); out.checked++;
    }
    expect(!identifyMessage(`${legacy}\nPlan: ${target.plan}\n`, target, { legacy: true }).ok, '중복 식별자 거부'); out.checked++;
  } catch (error) {
    diagnostic(out, 'git', null, null, error.message);
  } finally {
    try { cleanupGitDirectory(directory); }
    catch (error) { diagnostic(out, 'git', null, null, `임시 경로 보존: ${directory}; ${error.message}`); }
  }
  try {
    const text = commitCheckText ?? fs.readFileSync(path.join(projectRoot, secretScanSource), 'utf8');
    const resume = resumeText ?? fs.readFileSync(path.join(projectRoot, path.dirname(secretScanSource), 'resume.md'), 'utf8');
    try { checkCandidateCommands(text, resume); out.checked++; }
    catch (error) { diagnostic(out, 'git', null, null, error.message); }
    const args = extractSecretScanCommand(text);
    out.checked++;
    runSecretScanCheck(args, out);
  } catch (error) {
    diagnostic(out, 'git', null, null, error.message);
  }
  return out;
}

/** 전체 검사가 실행하는 회귀다. 묶음마다 적힌 순서대로 시작한다. tests/의 다른 시험 파일은 manualSuites에 이유와 함께 있어야 한다. */
export const regressionSuites = ['validate-skills', 'build-skills', 'repository-skills', 'skills-install', 'skill-routing',
  // 시험이 만든 임시 폴더의 기록과 정리다.
  'owned-temp',
  // 스킬 검사기의 오프라인 회귀(가짜 원격·OS 응답)다.
  'skill-audit-core', 'skill-audit-rules', 'skill-audit-github', 'skill-audit-installed', 'skill-audit-windows', 'skill-audit-delivery',
  // 병렬 작업의 단계별 회귀와 전체 흐름이다. 임시 저장소에서만 워크트리를 만든다.
  // 긴 시험이 마지막에 혼자 남지 않도록 오래 걸리는 것부터 적는다(2026-12-31 상한 8 실측). 자리가 틀려도 시작 순서만 달라진다.
  'worktree-integration', 'worktree-completion', 'worktree-provision', 'worktree-sync', 'worktree-identity', 'worktree-release-recovery',
  'worktree-cleanup-records', 'worktree-cleanup', 'worktree-assignment', 'worktree-release', 'worktree-cleanup-recovery', 'worktree-preview',
  'worktree-promotion', 'worktree-progress', 'worktree-resume', 'worktree-flow', 'worktree-writes', 'worktree-proposal'];
/**
 * 따로 실행하는 시험이다. behavior-eval은 요청할 때만 쓰는 행동 평가 도구의 하네스이고,
 * release-tester-manual은 비공개 저장소의 수동 검증 예시만 확인한다. 둘 다 모델과 네트워크를 쓰지 않는다.
 */
export const manualSuites = ['behavior-eval', 'release-tester-manual'];

/**
 * 차례로 실행할 두 묶음이다. 실제 설치 시험은 자체 시간 제한이 있어,
 * 오래 걸리는 병렬 작업 시험과 동시에 돌리면 부하 때문에 제한을 넘을 수 있다.
 */
export const suiteGroups = [regressionSuites.filter(name => !name.startsWith('worktree-')), regressionSuites.filter(name => name.startsWith('worktree-'))];

/** 선별 실행에서 이름 하나로 여러 파일을 고르는 묶음이다. 안내(validation-scope.md)에 적은 것만 받는다. */
export const suiteFamilies = ['skill-audit-*', 'worktree-cleanup*', 'worktree-release*', 'worktree-*'];

// 묶음마다 적용한다.
const suiteTimeout = 4 * 60 * 60 * 1000;

/** 시험 파일과 두 목록을 대조해 어느 목록에도 없는 파일, 파일이 없는 이름, 두 번 적힌 이름을 돌려준다. */
export function suiteListIssues(files, listed = regressionSuites, manual = manualSuites) {
  const names = files.filter(file => file.endsWith('.test.mjs')).map(file => file.slice(0, -'.test.mjs'.length)), all = [...listed, ...manual];
  return [
    ...names.filter(name => !all.includes(name)).map(name => '목록에 없는 시험 파일: ' + name),
    ...[...new Set(all)].filter(name => !names.includes(name)).map(name => '시험 파일이 없는 이름: ' + name),
    ...[...new Set(all.filter((name, index) => all.indexOf(name) !== index))].map(name => '두 번 적힌 이름: ' + name),
  ];
}

/**
 * tests 폴더를 실행 목록과 대조한다. mismatched는 목록과 다른 이름이고, unusable은 시험을 시작할 수 없는 문제다.
 * 링크는 다른 시험을 실행하고도 적힌 이름으로 세므로 폴더처럼 거절한다.
 */
function testFolderIssues() {
  const folder = path.join(projectRoot, 'tests');
  try {
    const names = fs.readdirSync(folder), others = names.filter(name => name.endsWith('.test.mjs') && !fs.lstatSync(path.join(folder, name)).isFile());
    return { mismatched: suiteListIssues(names), unusable: others.map(name => '폴더나 링크인 시험: ' + path.basename(name, '.test.mjs')) };
  } catch (error) {
    // 오류 원문에는 절대 경로가 들어 있다.
    return { mismatched: [], unusable: ['tests 폴더를 읽을 수 없습니다: ' + error.code] };
  }
}

// 두 묶음은 수십 분 이상 걸릴 수 있어 각각 시작할 때 다시 측정한다.
// Windows의 loadavg는 항상 0이므로 같은 방식으로 CPU 유휴 시간의 증가분을 본다.
function availableResources() {
  const times = () => os.cpus().reduce((sum, { times }) => {
    sum.idle += times.idle;
    sum.total += times.user + times.nice + times.sys + times.idle + times.irq;
    return sum;
  }, { idle: 0, total: 0 });
  const before = times();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  const after = times();
  const { bavail, bsize } = fs.statfsSync(os.tmpdir());
  return {
    cpus: os.availableParallelism(),
    idle: (after.idle - before.idle) / (after.total - before.total),
    memory: Math.min(os.freemem(), process.availableMemory()),
    storage: bavail * bsize,
  };
}

/**
 * 동시에 실행할 파일 수와 그 수를 정한 제한이다. 파일마다 별도 Git·Node 프로세스와 임시 폴더를 쓴다.
 * 자원 정보가 불충분하면 한 파일씩 실행한다. 여러 제한이 같은 수면 먼저 적은 것을 근거로 삼는다.
 */
function concurrency(files, probe) {
  const limits = { '파일 수': files, '최대 8개': 8 };
  try {
    // 잠깐 튄 값 하나가 긴 묶음 전체의 실행 수를 정하지 않도록 다섯 번 읽는다.
    const readings = Array.from({ length: 5 }, () => probe());
    // CPU 유휴는 중앙값이다. 0~1을 벗어난 값은 가장 낮은 것으로 센다. 그런 값이 중앙값이면 CPU 부하를 알 수 없다.
    const idle = readings.map(({ idle }) => idle >= 0 && idle <= 1 ? idle : -1).sort((a, b) => a - b)[2];
    const known = idle >= 0 && readings.every(({ cpus, memory, storage }) =>
      Number.isInteger(cpus) && cpus > 0 && Number.isFinite(memory) && Number.isFinite(storage));
    // 나머지는 가장 적은 값이다. CPU는 절반까지만, 메모리와 임시 공간은 각각 1 GiB를 남기고 파일당 512 MiB를 잡는다.
    const lowest = key => Math.min(...readings.map(reading => reading[key]));
    const slots = key => Math.floor(lowest(key) / (512 * 1024 ** 2)) - 2;
    Object.assign(limits, known ? {
      'CPU 수': Math.floor(lowest('cpus') / 2),
      'CPU 부하': idle > 0.25 ? Math.floor(lowest('cpus') * idle) : 1,
      '메모리': slots('memory'),
      '임시 공간': slots('storage'),
    } : { '측정 불가': 1 });
  } catch {
    limits['측정 불가'] = 1;
  }
  const limit = Math.max(1, Math.min(...Object.values(limits)));
  return { limit, reason: Object.keys(limits).find(key => limits[key] <= limit) };
}

/** 묶음의 시험이 모두 통과했을 때의 종료 코드다. node는 아무것도 실행하지 못해도 0으로 끝날 수 있어 0은 성공으로 보지 않는다. */
export const allPassed = 100;

/**
 * 묶음의 시험 파일을 실행하는 자식 프로세스의 코드다. runGroup이 표준 입력으로 넘긴다.
 * node --test는 넘긴 경로를 글롭으로 읽어 경로순으로 시작하고, 찾지 못한 파일을 알리지 않는다.
 * run은 목록을 그대로 받아 적힌 순서대로 시작하고, 없는 파일을 실패로 남긴다. 글자로 바꿔 넘기므로 이 함수 밖의 이름은 쓸 수 없다.
 */
function runFiles({ allPassed, root, nodeOptions }) {
  const [fs, path, { run }, { spec: Spec, tap }] = ['node:fs', 'node:path', 'node:test', 'node:test/reporters'].map(name => process.getBuiltinModule(name));
  const [limit, ...files] = process.argv.slice(2), nameOf = file => path.basename(file, '.test.mjs');
  process.exitCode = 1;
  // Windows는 작업 폴더 이름 끝의 점과 공백을 지운다. 그러면 시험이 이름이 비슷한 다른 폴더에서 읽고 쓴다.
  const [here, there] = ['.', root].map(folder => fs.statSync(folder, { bigint: true }));
  if (here.dev !== there.dev || here.ino !== there.ino) return console.error('저장소를 작업 폴더로 쓸 수 없어 시험을 실행하지 않습니다.');
  if (nodeOptions !== undefined) process.env.NODE_OPTIONS = nodeOptions;
  // 시간 초과나 중단 신호를 받으면 실행 중인 시험 파일도 멈춘다. run은 신호를 스스로 처리하지 않아 시험 파일이 남는다.
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop.abort(); process.exit(1); });
  // 요약이 모두 성공이고, 끝난 시험과 describe, 파일 가운데 통과하지 못한 것이 없어야 성공이다. 건너뛴 것과 todo는 뺀다.
  // Node 22와 24의 합계에는 describe 자체의 실패가 빠진다. todo 시험이 실패한 파일의 비정상 종료는 모든 버전의 합계와 test:fail에 빠진다.
  let failed = false;
  // 합계는 시험을 등록하지 않은 파일과 도중에 종료 코드 0으로 끝난 파일을 통과 1건으로 센다. 그래서 건수는 파일별 요약으로 확인한다.
  // 요약은 파일마다 한 번, 합계(file이 없는 요약)로 한 번 온다. 두 번 왔거나 건수가 빠지거나 올바른 수가 아닌 요약은 믿지 않는다.
  const counted = new Map(), keys = ['tests', 'skipped', 'todo'];
  const known = counts => keys.every(key => Number.isInteger(counts?.[key]) && counts[key] >= 0) && counts.tests >= counts.skipped + counts.todo;
  const report = (cause, matches) => {
    const names = files.map(nameOf).filter(name => matches(counted.get(name)));
    if (names.length) console.error(cause + ': ' + names.join(', '));
    return names.length;
  };
  run({ files, concurrency: Number(limit), signal: stop.signal })
    .on('test:complete', ({ details, skip, todo }) => { failed ||= !details.passed && skip === undefined && todo === undefined; })
    .on('test:summary', ({ file, success, counts }) => {
      const name = file ? nameOf(file) : '';
      counted.set(name, counted.has(name) ? undefined : counts);
      failed ||= !success;
    })
    .on('end', () => {
      const total = counted.get(''), each = files.map(file => counted.get(nameOf(file)));
      // 합계는 파일별 건수의 합과 같다. 실패했거나 시험이 없는 파일은 그 자체도 한 건으로 세므로 그때는 대조하지 않는다.
      const whole = !failed && each.every(counts => known(counts) && counts.tests);
      const totalled = known(total) && (!whole || keys.every(key => total[key] === each.reduce((sum, counts) => sum + counts[key], 0)));
      if (!totalled) console.error('Node의 합계를 확인할 수 없습니다.');
      const uncounted = report('집계를 확인할 수 없는 파일(시험을 등록하지 않았거나 도중에 끝남)', counts => !known(counts));
      const empty = report('시험이 0건인 파일', counts => counts?.tests === 0);
      const idle = report('건너뛴 시험과 todo만 있는 파일', counts => counts?.tests > 0 && counts.tests === counts.skipped + counts.todo);
      process.exitCode = totalled && !failed && !uncounted && !empty && idle < files.length ? allPassed : 1;
    })
    // node --test의 기본 형식이다. Node 22에서 터미널이 아닐 때만 tap이다.
    .compose(process.stdout.isTTY || Number(process.versions.node.split('.')[0]) > 22 ? new Spec() : tap)
    .pipe(process.stdout);
}

/**
 * 실제 설치와 워크트리 시험은 별도 묶음이다. 모두 통과하면 status가 allPassed다.
 * label은 시작 안내에 적을 묶음의 이름이다. probe와 launch, root는 회귀 시험에서만 교체한다.
 */
export function runGroup(group, { label = '선별', probe = availableResources, launch = spawnSync, root = projectRoot } = {}) {
  if (!group.length) throw new Error('빈 시험 묶음은 실행할 수 없습니다.');
  const repeated = group.filter((name, index) => group.indexOf(name) !== index);
  if (repeated.length) throw new Error('묶음에 두 번 적힌 시험이 있습니다: ' + repeated.join(', '));
  const { limit, reason } = concurrency(group.length, probe);
  console.log(`[${label}] 파일 ${group.length}개, 동시 실행 ${limit}개, 근거: ${reason}`);
  return launch(process.execPath, ['-', String(limit), ...group.map(name => path.join(root, 'tests', name + '.test.mjs'))],
    // 다른 시험 안에서 실행하면 Node가 넣은 NODE_TEST_CONTEXT 때문에 run이 파일을 하나도 실행하지 않고 성공한다.
    // NODE_OPTIONS의 이름 거르기도 파일을 통째로 건너뛰게 한다. 그래서 이 프로세스에서는 빼고 시험 파일에만 넘긴다.
    { cwd: root, env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_OPTIONS: undefined },
      input: '(' + runFiles + ')(' + JSON.stringify({ allPassed, root, nodeOptions: process.env.NODE_OPTIONS }) + ')',
      stdio: ['pipe', 'inherit', 'inherit'], timeout: suiteTimeout });
}

/** 앞 묶음이 실패해도 뒤 묶음을 실행해 모든 실패를 한 번에 보여 준다. 시간 초과와 신호 종료도 실패다. 모두 성공했을 때만 true다. */
function runInTurn(groups, run) {
  let passed = true;
  for (const [index, group] of groups.entries()) {
    let cause;
    try {
      const { status, error, signal } = run(group, index);
      if (status === allPassed && !error && !signal) continue;
      cause = error?.code ?? signal;
    } catch (error) {
      cause = error?.code ?? error?.message;
    }
    // Node가 낸 오류의 원문에는 실행 파일이나 저장소의 경로가 들어 있어 코드만 적는다.
    console.error('회귀 검사 실패' + (cause ? ': ' + cause : ''));
    passed = false;
  }
  return passed;
}

/** 전체 검사의 두 묶음을 실행한다. 모두 성공했을 때만 true다. */
export function runSuites(groups = suiteGroups, run = runGroup) {
  // 올바른 파일 목록이라도 실행 묶음을 만들 때 빠지거나 중복되면 안 된다.
  const files = regressionSuites.map(name => name + '.test.mjs');
  const issues = suiteListIssues(files, groups.flat(), []);
  const mixed = groups.length !== 2 || groups[0].some(name => name.startsWith('worktree-')) ||
    groups[1].some(name => !name.startsWith('worktree-'));
  if (mixed || issues.length) {
    if (mixed) console.error('일반 시험과 워크트리 시험을 두 묶음으로 분리해야 합니다.');
    for (const issue of issues) console.error('FAIL: ' + issue);
    return false;
  }
  return runInTurn(groups, (group, index) => run(group, { label: ['설치·일반', '워크트리'][index] }));
}

/**
 * 등록된 시험 가운데 고른 것만 전체 검사와 같은 방식으로 실행하고 종료 코드를 돌려준다.
 * 하나라도 잘못 고르면 아무것도 실행하지 않는다. run은 회귀 시험에서만 교체한다.
 */
export function runSelected(choices = [], run = runGroup) {
  const groups = [[...suiteGroups[0], ...manualSuites], suiteGroups[1]], listed = groups.flat(), issues = Object.values(testFolderIssues()).flat();
  const picked = [choices].flat().map(choice => listed.filter(name =>
    name === choice || (suiteFamilies.includes(choice) && name.startsWith(choice.slice(0, -1))))), names = picked.flat();
  if (!picked.length) issues.push('고른 시험이 없습니다.');
  for (const [index, matches] of picked.entries()) {
    // 잘못 적은 값에는 경로나 비밀값이 들어 있을 수 있어 몇 번째인지만 알린다.
    if (!matches.length) issues.push(`${index + 1}번째 이름이 실행 목록에 없습니다(폴더와 .test.mjs는 빼고 적는다).`);
  }
  for (const name of new Set(names)) if (names.indexOf(name) !== names.lastIndexOf(name)) issues.push('겹치게 고른 이름: ' + name);
  for (const issue of issues) console.error('FAIL: ' + issue);
  if (issues.length) return 1;
  const chosen = groups.map(group => group.filter(name => names.includes(name))).filter(group => group.length);
  return runInTurn(chosen, group => run(group)) ? 0 : 1;
}

/** suites는 시험에서 묶음 실행을 대신하려고 넘긴다. */
export function main({ root = projectRoot, runRegressionTests = true, suites = runSuites } = {}) {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 20)) { console.error('Node.js 22.20.0 이상 필요 (skills CLI 통합 검사 포함)'); return 1; }
  root = path.resolve(root);
  let failed = false;
  if (runRegressionTests) {
    const { mismatched, unusable } = testFolderIssues();
    for (const issue of [...mismatched, ...unusable]) { console.error('FAIL: ' + issue); failed = true; }
    // 목록만 다르면 다른 실패도 함께 보이도록 실행한다.
    if (unusable.length || !suites()) failed = true;
  }
  try {
    const files = collectDocuments(root);
    const checks = {
      frontmatter: checkSkillFrontmatter(root, files),
      'public-frontmatter': checkSkillFrontmatter(root, files, { skillRoot: 'skills' }),
      links: checkLinks(root, files), messages: checkTaskMessages(root, files),
      examples: checkExamples(files), 'html-ids': checkHtmlIds(files),
      'offline-html': checkOfflineHtmlResources(files.filter(file =>
        /[\\/](?:visualize|prj-visualize)[\\/]references[\\/]skeleton\.md$/.test(file))),
      'memory-examples': checkMemoryExamples(root, files), git: checkGitCases()
    };
    console.log(`Documents: ${files.length}`);
    for (const [name, out] of Object.entries(checks)) {
      const errors = out.diagnostics.filter(d => d.severity === 'error').length;
      console.log(`${name}: checked=${out.checked}, skipped=${out.skipped}, errors=${errors}`);
      for (const d of out.diagnostics) {
        const location = d.file ? `${path.relative(root, d.file)}${d.line ? `:${d.line}` : ''}` : name === 'git' ? 'isolated Git' : '검사 범위';
        console.log(`[${d.severity === 'error' ? 'FAIL' : 'SKIP'} ${name}] ${location} ${d.message}`);
      }
      if (errors) failed = true;
    }
  } catch (error) { console.error(`FAIL: ${error.message}`); return 1; }
  console.log(failed ? 'Validation failed.' : 'Validation passed.');
  return failed ? 1 : 0;
}

if (startedDirectly(import.meta)) {
  if (process.argv.length > 2) {
    console.error('사용법: node scripts/validate-skills.mjs (CLI 옵션 없음)');
    process.exitCode = 1;
  } else process.exitCode = main();
}
