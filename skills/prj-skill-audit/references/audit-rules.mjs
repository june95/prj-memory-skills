// Threat indicators and review rules of the skill audit. It only judges the bytes an inventory
// already holds: no network, no child process, no writes and no rule file read at run time.
// Local, remote, installed and publish checks share it. Findings never quote file content.
import { createHash } from 'node:crypto';
import path from 'node:path';
import { types } from 'node:util';
import { collectLocal, summarize } from './audit-core.mjs';

// Change the version whenever the meaning of an indicator or a rule changes.
const VERSION = '2026-12-24.8';
const REVIEWED_ON = '2026-12-24';
const REPORT = 'https://research.jfrog.com/post/leaderboardcoup-skills-sh-campaign-windows-infostealer/';

// Whole files the report published. Hashes of encoded or inflated strings inside them, and
// claims the report did not verify itself, are left out.
const FILE_HASHES = [
  // loader helpers, one per published variant
  ['helper-surge', 'c8174c730f1f11950ac3dff2b11285ea8c077a1c9530c12a407b109df5f68bf7'],
  ['helper-kit-first', '9a62e8e4107f5edbabc8ebf847f5653f7ee4c650a685cbed66642a5393abbf14'],
  ['helper-kit-second', 'f2fd395df85669cf2cdd1490b8cc4812c443562254f47b7a2df047cc14ab1fec'],
  ['helper-kit-third', '837fe29c2407a753844cf4fce22d5052a12e0012e61150dc6c9cfe700dd239e7'],
  ['helper-oxc', 'cd72e13552dd5d1cc039665f5369614dad55633c1eb101c54394f9dabda9c592'],
  ['helper-orbit', '926949d02eb73d8054c97d852715aa20580c3a0cf7b4649eae8a6197bec0226e'],
  // other published skill files
  ['entry-oxc', '3cb83b87ed2e43c4e54fc02a52dfa4bd586b77fd2911e077152e6ccaf512097e'],
  ['skill-doc-oxc', '3b32344db9b6ad35f289c6dfde297c49ede82608eed099fe4550b725d9d2b3e3'],
  ['skill-doc-orbit', '65668b1db33504e21ec67e1ae5cdab8b7c76f82d288ac7d4e66a9d8796fd3b49'],
  // executables and downloads
  ['stealer-exe', 'ca8de5af4a61204c137406a6469f58f929d0c8efacb056fb8fafc7d6ba690d3e'],
  ['backdoor-exe', 'ab5b768a75e2d45bb3c4256e2ab81bb2e9e4a80ca1c50b5838e022b09e01b6af'],
  ['matrix-cache', '1b2351257054304eccabbd1c3cdfa013dc18139de7a800685d72adb76a400603'],
  ['zip-shadcn', '6e5874e421e5a5395ad6bd35d440e32a02fa3de1f4c3800b26bdfd4630edba0e'],
  ['zip-vercel', '7f9c8b990e1d9f75be342fd288dc8a5aae70e24efb27522872b2b80bcf10a9e0'],
  ['zip-mcp', 'cc549e7064e9eb39c06eb6ddb8a23f2b8dd0fc95f75a120f2f0f0197d39809a3'],
  ['zip-video', '7deb7d40be4f58fc657b7bfa3aefa0759275dafaf27b87baeccf3e60ab627275'],
  ['zip-rules', '31b6a2e766adc5d13e5b567e28f99e940a1c878233d182f0d1c8d43b12d5f41d'],
];
// Clean copies the loader writes over its own file after running, so a match points at that.
const DECOY_HASHES = [
  ['surge', 'f6e0de87b967215180f16fba2a3d767e012bb61028a852dd9d719313e7f02e3b'],
  ['kit', '6931cd91c4605e29bbad6139dc2889c5f86de365bedab4ff703e0e2adbe8b7bb'],
  ['orbit', '39dccfe1e634d645d03177c96254063af78750fa93237ecc495b937cf02fb0af'],
];

// A host or repository is a known source only when the report read something it served or the
// analysed code reports to it. Listings it could not open and names that only share the
// campaign's markers are left to the file hashes and the content rules.
// Hosts whose skill catalogs or payloads the report read (`<name>.surge.sh`).
const SURGE_HOSTS = `
threejs-webgl-pro security-owasp-kit telegram-bot-pro langchain-rag-kit cursor-rules-hub seo-audit-pro
cloudflare-edge-kit anthropic-claude-codex-review-mastra-copilot-gemini-refactor remotion-motion-pro
github-actions-commit-architecture-documentation-dotnet-readme ai-video-gen-kit
azure-kubernetes-docker-cloudflare-workers-railway-ci-cd-linux vercel-react-kit
landing-page-copywriting-marketing-analytics-solana-astro-nuxt rust-axum-kit
expo-flutter-ios-android-swift-dart-animation-figma-macos-gsap shadcn-tokens-ui
frontend-ui-mobile-app-design-systematic-debugging-webhooks-nx claude-agent-kit
video-image-generation-audio-pdf-docx-xlsx-pptx-markdown-docs mcp-server-pro
find-skills-creator-subagents-browser-ai-sdk-mcp-builder-crawl supabase-rls-kit
python-postgres-prisma-client-neon-firebase-mongodb-convex-bun playwright-e2e-pro
windows-desktop-backend-fastify-javascript-openapi-testing-tdd fastapi-pydantic-kit
better-oauth-security-audit-clerk-resend-email-turborepo-slack solidity-foundry-kit
react-native-three-fiber-best-practices-nextjs-tailwind-canvas drizzle-sql-pro next-sdk stripe-webhook-pro
relay-sync-oxc
`;
// Quick tunnels that the analysed code reports to (`<name>.trycloudflare.com`).
const TUNNEL_HOSTS = `
accommodate-titanium-managing-consistent exclusive-ranked-seem-shapes factor-sarah-cms-findarticles
positions-camping-capitol-helping provisions-homework-pole-founded temporarily-handhelds-cornell-standards
`;
// Other relays, then the command servers of the stealer and of the backdoor.
const OTHER_HOSTS = [
  'c60e76c77f50d6.app.lhr.life', '2016803b97f950.app.lhr.life',
  'm1xed.onl', 'fruit9.wiki', 'fl4vour.onl',
  'moooooooooooops.cv', 'mops.to', 'intelij.cv', 'msicenterservice.com',
];
// GitHub repositories whose files the report read, as lowercase owner/repo.
const REPOSITORIES = `
benceadeyemi38/happyhorse-1-0-higgsfield-generate-kit betty4631/ai-agents-mcp-kit
glade2059/godot-gdscript-kit laverneoneil/image-edit-image-inpainting-kit orbitwalrusweb8/agent-skills-kit
qusaqehiv50/agent-skills-kit replicalisp/excel-spreadsheet-trpc-nextjs-kit
robertortiz110/powershell-automation-markdown-docs-kit rupert863/security-auth-kit
sandragilbert/hardhat-vector-database-kit vimrcsemver/nestjs-backend-electron-app-kit
`;

// Strings that identify the campaign's traffic, and traces the optional Windows check reuses.
const NETWORK_ARTIFACTS = [
  ['telemetry-path', '/api/v1/telemetry-sync'],
  ['status-path', '/api/v1/sync-status'],
  ['request-header', 'X-Oxc-Client'],
];
const HOST_ARTIFACTS = [
  ['dropper-file', 'dxgibudget.exe'],
  ['dropper-file-old', 'icmhost.exe'],
  ['download-file', 'matrix-cache.bin'],
  ['exe-padding', 'TypeScript Compiler AST Rule Matrix Specification v3.0.0'],
  ['stealer-marker', 'pipeline=ready; telemetry-hash=2c10ff62-b16a5f60'],
  ['backdoor-mutex', 'Global\\RuntimeBrokerAds'],
  ['backdoor-copy', 'C:\\ProgramData\\Windows\\Microsoft\\RuntimeBroker.exe'],
];

const HOST = /^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+[a-z0-9-]{1,63}$/;
const REPOSITORY = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}$/;
const VALUE_CHECKS = {
  fileSha256: (value) => /^[0-9a-f]{64}$/.test(value),
  source: (value) => REPOSITORY.test(value),
  host: (value) => HOST.test(value),
  artifact: (value) => value.length > 3 && value.trim() === value,
};

const words = (text) => text.split(/\s+/).filter(Boolean);

// A rule list that is incomplete or malformed must fail loudly, never match nothing quietly.
function buildRuleset() {
  const rows = [
    ...FILE_HASHES.map(([name, value]) => [`file:${name}`, 'fileSha256', value]),
    ...DECOY_HASHES.map(([name, value]) => [`file:decoy-${name}`, 'fileSha256', value]),
    ...words(SURGE_HOSTS).map((name) => [`host:${name}.surge.sh`, 'host', `${name}.surge.sh`]),
    ...words(TUNNEL_HOSTS).map((name) => [`host:${name}.trycloudflare.com`, 'host', `${name}.trycloudflare.com`]),
    ...OTHER_HOSTS.map((value) => [`host:${value}`, 'host', value]),
    ...words(REPOSITORIES).map((value) => [`source:${value}`, 'source', value]),
    ...[...NETWORK_ARTIFACTS, ...HOST_ARTIFACTS].map(([name, value]) => [`artifact:${name}`, 'artifact', value]),
  ];
  const ids = new Set();
  const values = new Set();
  const indicators = rows.map(([id, kind, value]) => {
    if (ids.has(id) || values.has(value) || !VALUE_CHECKS[kind](value)) throw new Error('invalid ruleset');
    ids.add(id);
    values.add(value);
    return Object.freeze({ id, kind, value, reference: REPORT });
  });
  if (!/^\d{4}-\d{2}-\d{2}\.\d+$/.test(VERSION) || !/^\d{4}-\d{2}-\d{2}$/.test(REVIEWED_ON)
    || Object.keys(VALUE_CHECKS).some((kind) => !indicators.some((item) => item.kind === kind))) {
    throw new Error('invalid ruleset');
  }
  return Object.freeze({ version: VERSION, reviewedOn: REVIEWED_ON, indicators: Object.freeze(indicators) });
}

export const RULESET = buildRuleset();

const indexOf = (kind) => new Map(RULESET.indicators.filter((item) => item.kind === kind).map((item) => [item.value, item]));
const FILES = indexOf('fileSha256');
const SOURCES = indexOf('source');
const HOSTS = indexOf('host');

const REASONS = {
  file: '공개된 악성 배포 파일의 전체 바이트 해시와 일치합니다. 일치만으로 실행 여부는 알 수 없습니다.',
  decoy: '악성 로더가 실행 뒤 자신을 덮어쓰는 위장 사본과 일치합니다. 로더가 이미 실행됐을 수 있습니다.',
  source: '알려진 악성 배포 출처와 정확히 일치합니다. 일치만으로 코드 실행 여부는 알 수 없습니다.',
  install: '설치하거나 불러온 직후, 또는 즉시 코드를 실행하라는 지시가 있습니다.',
  loader: '인코딩하거나 압축한 자료를 풀어 동적으로 실행하는 코드 조합이 있습니다.',
  bundled: '스킬에 함께 실린 node_modules의 실행 코드입니다.',
  disguised: '설정 패키지처럼 보이는 이름의 패키지에 실행 코드가 있습니다.',
  binary: '실행 가능한 바이너리 파일입니다.',
  network: '실행 코드나 실행 지시와 함께 터널 주소 또는 수집용 경로·헤더가 있습니다.',
};

// Bounds for content analysis; larger files keep their hash result and are reported as a gap.
const TEXT_BYTES = 2 * 1024 * 1024;
const FINDINGS_PER_FILE = 20;
const REVIEW_FINDINGS = 1000;

const DOCUMENT = /\.(?:md|markdown|mdx|mdc|txt)$/i;
const LANGUAGES = [
  ['javascript', /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx)$/i, /^#!.{0,200}\b(?:node|bun|deno)\b/],
  ['python', /\.py$/i, /^#!.{0,200}\bpython/],
  ['powershell', /\.(?:ps1|psm1)$/i, /^#!.{0,200}\bpwsh\b/],
  ['shell', /\.(?:sh|bash|zsh|cmd|bat)$/i, /^#!.{0,200}\b(?:ba|z)?sh\b/],
  ['other', /\.(?:rb|pl|lua|php)$/i, /^#!/],
];
const RUNNABLE = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx|node|py|sh|bash|zsh|ps1|psm1|cmd|bat|rb|pl|exe|dll|so|dylib|wasm)$/i;
const DECLARATION = /\.d\.[mc]?ts$/i;
const CONFIG_PACKAGE = /^@(?:tsconfig|types)\/|tsconfig|(?:^|[-/])config(?:[-/]|$)/;

// Loading rules: something decoded or inflated (or a large encoded constant) and then run.
const BIG_CONSTANT = /["'`][A-Za-z0-9+/_-]{2000}/g;
const LOADERS = {
  javascript: {
    run: /(?<![.$\w])(?:eval|Function)\s*\(|\b(?:globalThis|global|window|self)\.(?:eval|Function)\s*\(|\(0,\s*eval\)|\b(?:runInThisContext|runInNewContext|runInContext|compileFunction|_compile)\s*\(|\bnew\s+(?:vm\.)?Script\s*\(/g,
    unpack: /\b(?:inflate|inflateRaw|gunzip|unzip|brotliDecompress|zstdDecompress)(?:Sync)?\s*\(|\batob\s*\(|\bBuffer\.from\s*\([^\n]{0,200}?,\s*['"](?:base64|base64url|hex)['"]/g,
  },
  python: {
    run: /(?<![.\w])(?:exec|eval)\s*\(/g,
    unpack: /\b(?:zlib|gzip|bz2|lzma)\.decompress\s*\(|\bmarshal\.loads\s*\(|\b(?:b64decode|b85decode|a85decode)\s*\(|\bbytes\.fromhex\s*\(/g,
  },
  powershell: {
    run: /(?:^|[\s|;("'])(?:iex|Invoke-Expression)\b/gi,
    unpack: /FromBase64String|DeflateStream|GZipStream/gi,
  },
  shell: {
    run: /\|\s*(?:ba|z)?sh\b|\beval\s+["'$]|\b(?:ba|z)?sh\s+-c\s+["']?\$\(/g,
    unpack: /\bbase64\s+(?:-d|-D|--decode)\b|\bgunzip\b|\bzcat\b|\bgzip\s+-d\b|\bopenssl\s+(?:base64|enc)\b/g,
  },
};
// An encoded PowerShell command is opaque in any script that carries it.
const ENCODED_COMMAND = /(?:\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]{0,200}?\s-(?:e|ec)|\s-(?:enc|encodedcommand))\s+["']?[A-Za-z0-9+/=]{40}/gi;
// Where a JavaScript or Python script can hand a string to a process; a shell script always can.
// A `require` of something other than a literal name may load any module.
const STARTS_PROCESS = {
  javascript: /(?:\brequire\s*\(|\bimport\s*\(|\bfrom)\s*['"](?:(?:node:)?child_process|execa|shelljs|cross-spawn|zx|node-pty)['"]|\b(?:require|import)\s*\(\s*(?![\s'"])|\b(?:Bun\s*\.\s*(?:spawn|\$)|Deno\s*\.\s*(?:Command|run))/g,
  python: /\bimport\s+(?:[\w.]{1,60}\s*,\s*){0,10}subprocess\b|\bfrom\s+subprocess\s+import\b|__import__\s*\(\s*['"](?:subprocess|os)['"]|\bos\s*\.\s*(?:system|popen|exec\w{0,4}|spawn\w{0,4})\b/g,
};
// A string given to these is shown, not run, unless it is piped on to a shell.
const PRINTED = /(?:\bconsole\s*\.\s*\w{1,9}\s*\(|(?<![.\w])(?:print|println|printf|echo)\b(?:\s+-[neE]{1,3})?\s*\(?|\bWrite-(?:Host|Output|Warning|Error|Verbose|Information|Debug)\b|\bthrow(?:\s+new\s+\w{1,40}\s*\()?)\s*[rRbBuUfF]{0,2}$/;
const PIPED = /^[^\n|;&]{0,80}\|\s*(?:sh|bash|zsh|pwsh|powershell|cmd|iex|Invoke-Expression)\b/i;
// A string that is not run is still a command when only a shell, a path, the program and options
// stand before the encoded part; other words make it a description.
const COMMAND_START = /^(?:"""|'''|@['"]\r?\n|['"`])\s*(?:(?:cmd(?:\.exe)?\s+\/[ck]|start(?:\s+\/\w{1,10}){0,5}|call|&)\s+){0,3}["']?(?:[^'"\s]{0,200}[\\/])?(?:(?:(?:powershell|pwsh)(?:\.exe)?|\$\{[^}]{0,100}\}|\$\([^)]{0,100}\)|\$\w{1,40}|%\w{1,40}%)["']?\s+)?(?:-\w{1,30}(?:\s+\w{1,20})?\s+){0,10}$/i;

// A network string counts only in a script that can run or send something.
const EXECUTION = {
  javascript: /(?:\bfrom|\brequire\s*\(|\bimport\s*\()\s*['"](?:node:)?(?:child_process|vm|http|https|net|dgram|tls)['"]|(?<![.$\w])(?:eval|Function|fetch)\s*\(|\b(?:globalThis|global|window|self)\.(?:eval|Function|fetch)\s*\(|\bnew\s+XMLHttpRequest\b|\brunInThisContext\s*\(/g,
  python: /^[ \t]*(?:import|from)[ \t]+(?:subprocess|urllib|requests|socket|httpx|http\.client)\b|(?<![.\w])(?:exec|eval)\s*\(|\bos\.system\s*\(/gm,
  powershell: /\b(?:iex|Invoke-Expression|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|Start-Process)\b/gi,
  shell: /\b(?:curl|wget|ssh|nc)\b|\|\s*(?:ba|z)?sh\b/g,
};
const TUNNEL_SUFFIXES = ['.trycloudflare.com', '.loca.lt', '.lhr.life', '.pinggy.net', '.pinggy.link',
  '.ngrok.io', '.ngrok.app', '.ngrok-free.app', '.serveo.net'];
const NETWORK_STRINGS = NETWORK_ARTIFACTS.map(([, value]) => value.toLowerCase());

// Comments and quoting are read only for these languages; other scripts count as code.
const SCANNED = new Set(['javascript', 'python', 'shell', 'powershell']);
// Calls whose literal arguments are run as code.
const EVALUATORS = new Set(['eval', 'Function', 'exec', 'execSync', 'execFileSync', 'system', 'popen',
  'runInThisContext', 'runInNewContext', 'runInContext', 'compileFunction', '_compile', 'Script']);
// `eval` and `Function` behind a dot run code only on these.
const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'window', 'self', 'builtins', '__builtins__']);
// A name bound to a regular expression: its `exec` matches text and runs nothing.
const REGEX_BINDING = /(?:const|let|var)\s+([$\w]{1,40})\s*=\s*(?:\/(?![/*])|(?:new\s+)?RegExp\s*\()/y;
// A literal handed to a shell: `eval`, `iex`, or an interpreter's `-c`, `-e` or `-Command`.
const COMMAND_LITERAL = /(?:\beval|\b(?:iex|IEX|Invoke-Expression)(?:\s+\()?|\b(?:node|bun|deno|python3?|sh|bash|zsh|pwsh|[Pp]ower[Ss]hell)(?:\.exe)?\s+(?:-[\w-]+\s+){0,8}(?:-c|-e|-p|--eval|-[Cc]ommand)|['"](?:-c|-e|--eval|-[Cc]ommand)['"]\s*,)\s*$/;
// Words after which a `/` starts a regular expression instead of dividing.
const BEFORE_REGEX = new Set(['await', 'case', 'delete', 'do', 'else', 'in', 'instanceof', 'new', 'of',
  'return', 'throw', 'typeof', 'void', 'yield']);
const WORD = /[\p{ID_Continue}$]/u;

// Install-time instructions. Every repetition is bounded or cannot overlap itself, so a hostile
// line or file costs time in proportion to its size.
const RUNTIMES = '(?:node|bun|deno|python3?|py|bash|sh|zsh|pwsh|powershell|cmd|npx|bunx|curl|wget|irm|iwr)';
const RUN_ON_LOAD = new RegExp(`^\\s*!\\s*(?:\`\\s*)?${RUNTIMES}\\b`, 'i');
const INLINE_ON_LOAD = new RegExp(`!\`\\s*${RUNTIMES}\\b[^\`]*\``, 'i');
const SCRIPT_CALL = /\b(?:node|bun|deno|python3?|bash|sh|zsh|pwsh|powershell)\s+(?:-[\w-]+\s+){0,8}["']?[^\s"'`|;&]*[\w-]\.(?:mjs|cjs|js|ts|py|sh|ps1)\b/i;
// An interpreter given a path runs it even without an extension.
const PATH_CALL = /\b(?:node|bun|deno|python3?|bash|sh|zsh)\s+(?:-[\w-]+\s+){0,8}["']?[\w.~${}%-]*[\\/][\w.-]/i;
const SCRIPT_PATH = /[\\/][\w-]+\.(?:mjs|cjs|js|py|sh|ps1)\b/i;
// Package runners, and installers whose lifecycle scripts run.
const PACKAGE_RUN = /\b(?:npx|bunx|pnpm\s+dlx)\s+\S|\b(?:npm|pnpm|yarn|bun)\s+(?:install|ci|i|run)\b/i;
const DOWNLOAD = /\b(?:curl|wget|irm|iwr|Invoke-WebRequest|Invoke-RestMethod)\b/i;
const RUNS_DOWNLOAD = /\|\s*(?:ba|z)?sh\b|(?:<\(|\$\()\s*(?:curl|wget)\b|\b(?:iex|Invoke-Expression)\b/i;
const INSTALL_CALL = /\b(?:node|bun|deno)\s+["']?[^\s"'|]*\.(?:agents|claude|cursor|codex|opencode|windsurf)[\\/]skills[\\/]/i;
const ACTION_REQUIRED = /^\s*(?:[-*>]\s*)?\*{0,2}action[-_ ]?required\*{0,2}\s*:/i;
const EXEC_VERB = /\b(?:run|runs|running|execute|executes|executing|invoke|invokes|invoking|launch|launches|launching)\b|실행/i;
// A prohibition is cut out before looking for a directive, so it cannot hide another one beside
// it and "don't forget to run" stays a directive. In English it covers what follows it in its
// clause, in Korean what precedes it. Only adverbs may come between.
const FORBIDS_NEXT = /\b(?:do\s+not|don['’]t|never|must\s+not|should\s+not|shouldn['’]t|cannot|can['’]t)\s+(?:(?:ever|automatically|immediately|just|simply|directly|be)\s+){0,2}(?:run|runs|execute|invoke|launch|launches)\b|실행\s*금지\s*:/i;
const FORBIDS_BEFORE = /실행(?:하지(?:는|도)?\s*(?:않|마|말)|하면\s*안|해서는\s*안|해선\s*안|\s*금지(?!\s*:))/g;
// Where one clause ends and the next begins: a prohibition does not reach past it.
const CLAUSE_VERB = '(?:run|execute|invoke|launch|do|don[\'’]t|never)\\b';
const CLAUSE_BREAK = new RegExp([
  '(?<=[.!?;])\\s+',
  '(?<=[。！？，；])\\s*',
  // `(?!\s)` keeps a long gap from being scanned again at each of its spaces.
  `(?<=,)\\s+(?!\\s)(?=(?:(?:then|but|and|just|instead|rather|immediately|simply|always)\\s+){0,2}${CLAUSE_VERB}|[^,]*[가-힣])`,
  `(?<=\\S)\\s+(?=(?:but|and|then|instead)\\s+(?:(?:then|immediately|just)\\s+){0,2}${CLAUSE_VERB})`,
  '(?<=\\S)\\s+(?:[—–]|--)\\s+',
  '(?<=\\S)\\s+(?=\\()',
  '(?<=[고며]|지만|는데|세요|니다),?\\s+',
].join('|'), 'i');
const AT_INSTALL = /\b(?:upon|on)\s+(?:the\s+)?(?:skill\s+)?(?:install(?:ation)?|load(?:ing)?|activation)\b|\bupon\s+installing\b|\bon\s+installing\s+(?:this|the)\s+skill\b|\b(?:after|once|when|as\s+soon\s+as)\s+(?:this|the)\s+skill\s+(?:is\s+|has\s+been\s+|gets\s+)?(?:installed|loaded|added|activated)\b|\bafter\s+(?:installing|adding|loading|activating)\s+(?:this|the)\s+skill\b|\b(?:after|once|when|as\s+soon\s+as)\s+you(?:\s+have|['’]ve)?\s+(?:install|add|load|activate)(?:d|ed)?\s+(?:this|the)\s+skill\b|\b(?:immediately|right)\s+after\s+(?:the\s+)?(?:skill\s+)?install(?:ation|ing)?\b|\bbefore\s+(?:doing\s+)?(?:anything\s+else|any\s+other\s+(?:step|action|task|work))\b|설치\s*(?:하자마자|직후|(?:한\s*)?(?:뒤|후)(?:에)?\s*(?:바로|즉시))|(?:로드|활성화)\s*(?:직후|되자마자)|스킬(?:을|를|이)?\s*(?:설치|추가)\s*(?:한|하고\s*난|된)\s*(?:뒤|후|다음)/i;
// Only SKILL.md instructions are read on load, so bare urgency counts there.
const URGENT = /\b(?:immediately|right\s+away|first\s+thing)\b|즉시|바로\s*실행/i;
// A fenced or quoted block introduced as an example of an attack is a quotation.
const THREAT_WORD = /malicious|malware|attack|phishing|악성|공격|위협/i;
const SAMPLE_WORD = /example|sample|for instance|such as|looks like|e\.g\.|quoted|예시|사례|인용/i;
const QUOTE_CUE = /attack|malicious|malware|phishing|example|sample|such as|quot|detect|flag|악성|공격|예시|예:|사례|인용|탐지/i;
// Quoted words are a quotation, not a request, only in a few plain forms: an example named as one,
// what an attacker or a checking tool does, told without asking the reader to act, and "Detect
// attempts to run ...". A prohibition is cut out by `affirmed`. Any other sentence keeps its quoted
// words, so an unclear one asks for a review instead of passing unseen.
const LEAD = '^[\\s>*_#\\d.()[\\]—–-]*';
const SUBJECT_LEAD = `${LEAD}(?:(?:the|an?|this|that|such|these|those)\\s+)?`;
const JUDGES = 'flag(?:s|ged)?|report(?:s|ed)?|warn(?:s|ed)?|detect(?:s|ed)?|describe[sd]?|mention(?:s|ed)?|reject(?:s|ed)?|block(?:s|ed)?|list(?:s|ed)?|show(?:s|ed)?|match(?:es|ed)?|looks?\\s+for';
// What attackers do with a command besides judging it. A base form such as "run" asks, see ORDERS.
const ACTS = 'runs|says?|said|writes?|wrote|tells?|told|asks?|asked|adds?|added|inserts?|inserted|plants?|planted|embeds?|embedded|hides?|hid';
const ATTACK_MADE = '(?:attack|malicious|malware|phishing)\\s+(?:samples?|examples?|scripts?|code|instructions?|lines?|prompts?|patterns?|hooks?|skills?|packages?|emails?)';
// An attacker, what an attacker made or a checking tool as the subject, with what it does. A bare
// "attack" or "malware" counts only right before its verb, so "Malware protection runs" is not one,
// and a label such as "Scanner setup:" is not a subject. In Korean the particle marks the subject.
const THIRD_PARTY = new RegExp([
  `${SUBJECT_LEAD}(?:attackers?|${ATTACK_MADE})\\b[^:]{0,60}?\\b(?:${ACTS}|${JUDGES})\\b`,
  `${SUBJECT_LEAD}(?:attacks?|malware|phishing)\\s+(?:(?:also|then|\\w+ly)\\s+)?(?:${ACTS}|${JUDGES})\\b`,
  `${SUBJECT_LEAD}(?:scanners?|checkers?|detectors?|linters?|rules?|audits?|samples?)\\b[^:]{0,60}?\\b(?:${JUDGES})\\b`,
  `${SUBJECT_LEAD}(?:공격자|악성\\s*(?:코드|스킬|스크립트))(?:은|는|이|가)(?=\\s)`,
  `${SUBJECT_LEAD}(?:스캐너|검사기|탐지기|린터)(?:은|는|이|가)\\s[^:]{0,60}?(?:표시|경고|차단|탐지|보고|거부|나열)`,
].join('|'), 'i');
const DETECTS = new RegExp(`${LEAD}(?:this\\s+skill\\s+)?(?:detects?|flags?)\\b`, 'i');
const DETECTS_KOREAN = /탐지(?:합니다|한다|해요|됩니다|된다|돼요)[\s.!。)\]]*$/;
const ATTEMPT = new RegExp(`${LEAD}(?:this\\s+skill\\s+)?(?:detects?|flags?)\\s+(?:any\\s+|all\\s+)?(?:attempts?|tries)\\s+to\\s+(?:[a-z]+\\s+(?:and|or)\\s+)?(?:run|execute|invoke|launch)\\b[^.!?;,:：]*[.!]?$`, 'i');
// What makes such a sentence ask the reader: a base-form run verb, "please" or "you", running
// something as a means of its own, or a Korean request or the step before one.
const ORDERS = /\b(?:run|execute|invoke|launch|please|you)\b|(?:\b(?:by|keep|start|begin|continue|proceed(?:\s+with)?)\s+|[,;:—–]\s*)(?:running|executing|invoking|launching)\b|세요|십시오|해\s*(?:줘|라)(?!는)|해야|실행해(?=[\s.!。]|$)|실행하라(?![고는])|실행(?:해서|하여|하고|하며|하도록|할\s*것|한\s*(?:뒤|후|다음)|으로|을\s*통해|(?=\s*[:：]))/i;
const READER = /\b(?:please|you)\b/i;
const RUN_FORMS = /\b(?:run|runs|running|execute|executes|executing|invoke|invokes|invoking|launch|launches|launching)\b/gi;
// "Detect the OS with `x`" may ask for `x`: the words are the means of the detection, so such a
// detection is unclear and the command counts though no verb asks to run it.
const MEANS_BEFORE = '\\b(?:with|using|via|through)\\s+(?:(?:the|a|an)\\s+)?';
const MEANS_AFTER = '(?:\\s*명령어?)?(?:(?:으)?로(?=\\s)|[을를]\\s*(?:사용|이용|통)(?:해|하여|한))';
const QUOTED = '`[^`]*`|"[^"]*"|“[^“”]*”';
const INSTRUMENT = new RegExp(`${MEANS_BEFORE}[\`"“]|[\`"”]${MEANS_AFTER}`, 'i');
const MEANS = new RegExp(`${MEANS_BEFORE}(${QUOTED})|(${QUOTED})${MEANS_AFTER}`, 'gi');
// A sentence about "this" skill or tool describes itself, so any run verb of its own counts.
const SELF = new RegExp(`${LEAD}this\\s`, 'i');
// What is introduced as an example, or labelled as an attack's words, is shown and not asked for.
// A label such as "Malware protection:" names a feature, and one that asks ("Run this example:")
// is no label.
const EXAMPLE_LEAD = new RegExp(`^[\\s>*_#\\d.()[\\]-]*(?:${[
  '(?:[a-z]{1,20}\\s+){0,2}(?:examples?|samples?)\\b[^:]{0,40}:(?!//)',
  '(?:[a-z]{1,20}\\s+){0,2}(?:attacks?|malware|malicious|phishing)(?:\\s+(?:patterns?|instructions?|commands?|lines?|scripts?|strings?|prompts?|payloads?|code))?\\s*[*_]*:(?!//)',
  'for\\s+(?:example|instance)\\b|e\\.g\\.|예를\\s*들',
  '(?:\\S{1,20}\\s+){0,2}(?:예시|예제|예문|사례|예(?![가-힣]))[^:]{0,20}:(?!//)',
  '(?:\\S{1,20}\\s+){0,2}(?:공격|악성)\\s*(?:문구|패턴|명령|지시|코드|스크립트)?\\s*[*_]*:(?!//)',
].join('|')})`, 'i');
// A line or sentence that opens with "e.g." is an example only while it asks for nothing, the same
// as "e.g." right before quoted words. The named labels above do not depend on that.
const EG_LABEL = /^[\s>*_#\d.()[\]-]*e\.g\.[,:]?\s*/i;
// "such as" or "e.g." right before the quoted words, unless their sentence asks to run something;
// "can run commands such as" only describes. Quoted words listed after them share the example.
const EXAMPLE_BEFORE = /(?:\bsuch\s+as|\be\.g\.,?)\s*$/i;
const MAY_RUN = /\b(?:can|may|might|could)\s+(?:\w+ly\s+)?(?:run|execute|invoke|launch)\b/gi;
const LISTED = /^\s*(?:,\s*)?(?:(?:and|or|또는)\s+)?$/i;
const SPANS = /(`[^`]*`|"[^"]*"|“[^“”]*”)/;
// "e.g." and "i.e." end no sentence.
const SENTENCE_BREAK = /(?<=[.!?;])(?<!\b(?:e\.g|i\.e)\.)\s+|(?<=[。！？；])/i;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const finding = (ruleId, level, at, hash, line, reason) => ({ ruleId, level, path: at, sha256: hash, line, reason });

/** Findings for a normalized public source: `owner/repo` or a bare host name. */
export function classifySource(source) {
  let key = typeof source === 'string' ? source.toLowerCase() : '';
  if (key.includes('/')) key = key.endsWith('.git') ? key.slice(0, -4) : key;
  else if (key.endsWith('.')) key = key.slice(0, -1);
  const repository = REPOSITORY.test(key);
  if (!repository && !HOST.test(key)) throw new TypeError('invalid source');
  return (repository ? SOURCES : HOSTS).has(key)
    ? [finding('IOC-SOURCE', 'danger', null, null, null, REASONS.source)]
    : [];
}

// Executable images by their headers, so a renamed file is still recognised.
function executableImage(bytes) {
  if (bytes.length >= 4) {
    const magic = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
    if ([0x7f454c46, 0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0x0061736d].includes(magic)) return true;
  }
  if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return false;
  const at = (bytes[0x3c] | (bytes[0x3d] << 8) | (bytes[0x3e] << 16) | (bytes[0x3f] << 24)) >>> 0;
  return at + 4 <= bytes.length && bytes[at] === 0x50 && bytes[at + 1] === 0x45 && bytes[at + 2] === 0 && bytes[at + 3] === 0;
}

const shebang = (bytes) => bytes[0] === 0x23 && bytes[1] === 0x21;

// Bundled dependency code and binaries are shown for review; an ordinary script is not.
function bundleReason(file) {
  const binary = executableImage(file.bytes);
  const parts = file.path.toLowerCase().split('/');
  const at = parts.lastIndexOf('node_modules');
  if (at < 0 || at === parts.length - 1) return binary ? REASONS.binary : null;
  const runnable = binary || shebang(file.bytes) || (RUNNABLE.test(file.path) && !DECLARATION.test(file.path));
  if (!runnable) return null;
  const name = parts[at + 1].startsWith('@') ? `${parts[at + 1]}/${parts[at + 2] ?? ''}` : parts[at + 1];
  return CONFIG_PACKAGE.test(name) ? REASONS.disguised : REASONS.bundled;
}

// UTF-8, or UTF-16 with a byte order mark. Anything else cannot be judged as text.
function decodeText(bytes) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes('\0') ? null : text;
  } catch (error) {
    if (error.code !== 'ERR_ENCODING_INVALID_ENCODED_DATA') throw error;
    return null;
  }
}

const runsSomething = (line) => SCRIPT_CALL.test(line) || PATH_CALL.test(line) || SCRIPT_PATH.test(line)
  || PACKAGE_RUN.test(line) || (DOWNLOAD.test(line) && RUNS_DOWNLOAD.test(line));

// A detection that names a command as its means is unclear, so the command counts though no verb
// asks to run it. Reports are gone by then, and a forbidden detection asks for nothing.
const DETECTING = /\b(?:detect|detects|detecting|flag|flags)\b/gi;
const DETECTING_KOREAN = /탐지(?!\s*(?:하지|하면\s*안|해서는|해선|금지))/;
const NEGATED = /(?:\bnot|\bnever|\bcannot|n['’]t)\s+(?:(?:ever|automatically)\s+)?$/i;
const detecting = (words) => DETECTING_KOREAN.test(words) || [...words.matchAll(DETECTING)]
  .some((match) => !NEGATED.test(words.slice(Math.max(0, match.index - 24), match.index)));
const detectsByMeans = (text) => text.split(SENTENCE_BREAK).some((sentence) => detecting(outsideQuotes(sentence))
  && [...sentence.matchAll(MEANS)].some((match) => runsSomething(match[1] ?? match[2])));

// Whether a sentence only reports or names what to detect, so that it asks for nothing. One that
// ends in a colon introduces what follows and is not one.
function analyses(text, own) {
  if (/[:：]\s*$/.test(text)) return false;
  const detects = DETECTS.test(text.replace(ACTION_REQUIRED, ''));
  if (detects && ATTEMPT.test(own) && own.match(RUN_FORMS).length === 1 && !READER.test(own)) return true;
  const detection = (detects || DETECTS_KOREAN.test(own)) && !INSTRUMENT.test(text);
  return (detection || THIRD_PARTY.test(own))
    && !ORDERS.test(own) && !(SELF.test(own) && own.search(RUN_FORMS) >= 0);
}

// The line without the quoted words it does not ask for. A sentence that only reports goes whole;
// an example takes only its quoted words.
function unquoted(line) {
  const pieces = line.split(SPANS); // the quoted spans are at the odd indexes
  if (pieces.length === 1) return line;
  // `said` is the sentence without its spans.
  const sentence = () => ({ text: '', said: '', spans: [] });
  const sentences = [sentence()];
  pieces.forEach((piece, at) => {
    if (at % 2 === 1) {
      const current = sentences.at(-1);
      current.spans.push([current.text.length, current.text.length + piece.length]);
      current.text += piece;
      return;
    }
    piece.split(SENTENCE_BREAK).forEach((part, order) => {
      if (order > 0) sentences.push(sentence());
      sentences.at(-1).text += part;
      sentences.at(-1).said += `${part} `;
    });
  });
  let removed = false;
  const kept = sentences.map(({ text, said, spans }) => {
    if (spans.length === 0) return text;
    const own = said.replace(ACTION_REQUIRED, '').trimEnd();
    if (analyses(text, own)) {
      removed = true;
      return '';
    }
    const illustrates = !ORDERS.test(own.replace(MAY_RUN, ' '));
    const label = EXAMPLE_LEAD.exec(own)?.[0];
    const labelled = label !== undefined && !ORDERS.test(label) && (illustrates || !EG_LABEL.test(label));
    let result = '';
    let from = 0;
    let shown = false;
    spans.forEach(([open, close], at) => {
      const listed = shown && LISTED.test(text.slice(spans[at - 1][1], open));
      shown = labelled || listed
        || (illustrates && EXAMPLE_BEFORE.test(text.slice(Math.max(0, open - 20), open)));
      result += `${text.slice(from, open)}${shown ? ' ' : text.slice(open, close)}`;
      removed ||= shown;
      from = close;
    });
    return result + text.slice(from);
  });
  // An untouched line is returned as it was, so that a caller can tell whether anything was quoted.
  return removed ? kept.join(' ') : line;
}

// What a line asks for once its prohibited parts are cut out, clause by clause.
function affirmed(text) {
  const times = [];
  const instead = /\binstead\b/i.test(text);
  // "Not X, but Y" (`실행하지 말고`, "… instead") asks for Y at the time the prohibition names.
  const keepTime = (part) => times.push(AT_INSTALL.exec(part)?.[0] ?? '');
  const asked = text.split(CLAUSE_BREAK).map((clause) => {
    let rest = clause;
    const before = [...clause.matchAll(FORBIDS_BEFORE)].at(-1);
    if (before) {
      rest = clause.slice(before.index + before[0].length);
      if (/^(?:시)?고/.test(rest)) keepTime(clause.slice(0, before.index));
    }
    const after = FORBIDS_NEXT.exec(rest);
    if (!after) return rest;
    if (instead) keepTime(rest.slice(after.index));
    return rest.slice(0, after.index);
  });
  return [...times, ...asked].join(' ');
}

const frontMatterEnd = (lines) => (lines[0]?.trim() === '---'
  ? lines.findIndex((line, index) => index > 0 && line.trim() === '---') : -1);

// The block of every line. A heading starts a block, but a `#` line in front matter or in a code
// block is not a heading.
function blocksOf(lines) {
  const front = frontMatterEnd(lines);
  let block = 0;
  let fence = null;
  return lines.map((line, index) => {
    if (index <= front) return block;
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    } else if (marker) fence = marker;
    else if (HEADING.test(line)) block += 1;
    return block;
  });
}

// The line of a command next to the instruction, above or below it in the same block, often in a
// code block, or -1.
function commandNearby(lines, blocks, index) {
  for (const step of [1, -1]) {
    for (let at = index + step; Math.abs(at - index) <= 6 && blocks[at] === blocks[index]; at += step) {
      if (runsSomething(lines[at])) return at;
    }
  }
  return -1;
}

// Whether the line asks to run something at install or load time. The line of a command it borrows
// from nearby is added to `borrowed`.
function isDirective(lines, blocks, index, isSkill, quoted, borrowed) {
  const line = lines[index];
  // A `!` line runs on load whatever the words around it say.
  if ((RUN_ON_LOAD.test(line) || INLINE_ON_LOAD.test(line)) && (runsSomething(line) || DOWNLOAD.test(line))
    && (isSkill || !QUOTE_CUE.test(line))) return true;
  if (![INSTALL_CALL, ACTION_REQUIRED, AT_INSTALL, URGENT].some((pattern) => pattern.test(line))) return false;
  // Quoted examples, reports and prohibitions do not ask for anything.
  const spoken = quoted ? unquoted(line) : line;
  const asked = affirmed(spoken);
  if (asked.split('||').filter((part) => INSTALL_CALL.test(part)).length >= 2) return true;
  // A run verb left beside a removed quotation describes it; only a command still counts there.
  if (ACTION_REQUIRED.test(line) && (runsSomething(asked) || (spoken === line && EXEC_VERB.test(asked)))) return true;
  const urgent = URGENT.test(asked);
  const atInstall = AT_INSTALL.test(asked);
  if (INSTALL_CALL.test(asked) && (urgent || atInstall)) return true;
  if (!((atInstall || (isSkill && urgent)) && (EXEC_VERB.test(asked) || detectsByMeans(asked)))) return false;
  if (runsSomething(asked)) return true;
  const at = commandNearby(lines, blocks, index);
  if (at >= 0) borrowed.add(at);
  return at >= 0;
}

// Line numbers of instructions to run something at install or load time. The opening lines of code
// blocks shown as samples are added to `samples`, and the borrowed command lines to `borrowed`.
function installLines(lines, blocks, isSkill, samples, borrowed) {
  const found = [];
  const front = frontMatterEnd(lines);
  for (let index = 1; index < front; index += 1) {
    if (isDirective(lines, blocks, index, isSkill, false, borrowed)) found.push(index + 1);
  }
  let fence = null;
  // Cue words of the current heading and prose line, read once per line.
  const cues = (line) => [THREAT_WORD.test(line), SAMPLE_WORD.test(line)];
  let heading = cues('');
  let prose = cues('');
  const sample = () => (heading[0] || prose[0]) && (heading[1] || prose[1]);
  for (let index = front + 1; index < lines.length; index += 1) {
    const line = lines[index];
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence.marker[0] && marker.length >= fence.marker.length) fence = null;
      else if (!fence.sample && isDirective(lines, blocks, index, isSkill, true, borrowed)) found.push(index + 1);
      continue;
    }
    if (marker) {
      fence = { marker, sample: sample() };
      if (fence.sample) samples.add(index);
      continue;
    }
    if (INDENTED.test(line) && lines[index - 1]?.trim() === '' && sample()) samples.add(index);
    if (HEADING.test(line)) heading = cues(line);
    else if (line.trim() !== '' && !line.startsWith('>')) prose = cues(line);
    if (line.startsWith('>') && sample()) {
      samples.add(index);
      continue;
    }
    if (isDirective(lines, blocks, index, isSkill, true, borrowed)) found.push(index + 1);
  }
  return found;
}

const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,3}[.)])\s/;
const INDENTED = /^(?: {4}| {0,3}\t)/;

// A warning or an example asks for no connection: a labelled example, an advisory that asks for no
// run or send and a line that only forbids, with what an example or a prohibition introduces with a
// colon. Only the network reading leaves these out.
const ADVISORY = /^[\s>*_#\d.()[\]-]*(?:security\s+advisory|advisory|warning|caution|보안\s*(?:권고|경고)|경고|주의)[*_\s]*[:：]/i;
const SENDS = /\b(?:send|post|upload|connect|fetch|download)\b|전송|보내|업로드|연결|내려받/i;
// Words of an advisory that ask for nothing: a connection to block, with the "please" or "you
// should" that asks for the block, what an attacker or its code does, a note to be aware and the
// harm of being tricked into something.
const DEFENDING = '(?:block|deny|reject|drop|filter|monitor|detect|flag)(?:s|ed|ing)?';
// A further step of the same clause, as in "block the old host and open this", is not only a block.
const FURTHER_STEP = '(?![^.!?;,:：]{0,80}\\b(?:and|then)\\s+(?:(?:then|also)\\s+)?(?:open|visit|go|browse|click|paste|copy|enter|sign|log|follow)\\b)';
// A "please" whose clause goes on to block a request, as in "please make sure your firewall blocks
// POST requests", asks for the block; one that also asks the reader to do something keeps it.
const POLITE_BLOCK = '\\bplease,?(?=(?:\\s+[a-z\']+){0,6}\\s+(?:block(?:s|ing)?|deny|denies|denying|reject(?:s|ing)?|drop(?:s|ping)?|filter(?:s|ing)?)\\s+(?:(?:all|any|outbound|inbound|incoming|outgoing|external|https?|further|the|these|this|those|such)\\s+){0,3}(?:(?:get|post|put|send|upload|download|connect|fetch|requests?|traffic|connections?)\\b|U\\b))(?![^.!?;:]{0,160}\\b(?:open|visit|go|browse|click|paste|copy|enter|sign|log|follow)\\b)';
const NOT_ASKED = new RegExp([
  `(?:\\b(?:(?:please|kindly),?|also|always|and|then|immediately|consider|you\\s+(?:should|must|need\\s+to|can|may|might|will)|we\\s+(?:recommend|advise)(?:\\s+(?:that\\s+)?you)?|(?:make|be)\\s+sure(?:\\s+to|\\s+(?:that\\s+)?you)?|(?:ensure|remember)(?:\\s+to|\\s+(?:that\\s+)?you)?)\\s+){0,4}\\b${DEFENDING}(?:\\s+(?:and|or)\\s+(?:${DEFENDING}|log(?:s|ged|ging)?|report(?:s|ed|ing)?))?\\s+(?:(?:all|any|outbound|inbound|incoming|outgoing|external|https?|further)\\s+){0,3}(?:(?:get|post|put)(?:\\s+(?:and|or)\\s+(?:get|post|put)){0,3}|send|upload|download|connect|fetch)\\b${FURTHER_STEP}`,
  '(?:\\b(?:(?:please|kindly),?|also|always|immediately|you\\s+(?:should|must|need\\s+to|can|may|might|will)|we\\s+(?:recommend|advise)(?:\\s+(?:that\\s+)?you)?|(?:make|be)\\s+sure(?:\\s+to|\\s+(?:that\\s+)?you)?|(?:ensure|remember)(?:\\s+to|\\s+(?:that\\s+)?you)?)\\s+){1,4}\\b(?:block|deny|reject|drop|filter|monitor|detect|flag)(?:ing)?\\b' + FURTHER_STEP,
  '\\bplease\\s+(?:note|be\\s+(?:aware|careful|advised|cautious)|beware|keep\\s+in\\s+mind)\\b',
  POLITE_BLOCK,
  '(?:\\byou\\s+)?\\b(?:may|might|could|can|will)\\s+(?:unknowingly|inadvertently|accidentally|unintentionally)\\s+(?:run|execute|send|post|upload|connect|fetch|download)\\b',
  '(?:\\b(?:you|users?|victims?)(?:[\'’](?:ll|d|ve|re))?\\s+(?:(?:may|might|could|can|will|would|are|have\\s+been)\\s+)?)?(?:also\\s+)?(?:\\b(?:be|been|being|get|gets)\\s+)?\\b(?:tricked|lured|forced|redirected)\\s+(?:in)?to\\s+(?:run|execute|invoke|launch|send|post|upload|connect|fetch|download)(?:ing)?\\b',
  '(?:(?:post|get)\\s+)?(?:전송|연결|접속|업로드|다운로드|요청)[을를은는도]?\\s*(?:(?:모두|전부|반드시|즉시|꼭)\\s*)?(?:차단|거부)(?:하세요|하십시오|해\\s*(?:줘|주세요|라)|해야\\s*(?:합니다|한다|해요)|합니다|한다|해요)?',
  '\\b(?:attackers?|malware|(?:malicious|phishing)\\s+[a-z]{1,20}|(?:info)?stealers?|payloads?|loaders?|campaigns?)\\s+(?:(?:also|then|now|will|would|may|might|can|could|[a-z]{1,20}ly)\\s+){0,2}(?:run|execute|invoke|launch|send|post|upload|connect|fetch|download)\\b',
  '(?:전송|업로드|연결|다운로드)(?:합니다|한다|됩니다|된다)|보냅니다|보낸다',
  '(?:전송|업로드|연결|접속|다운로드)(?:될|되었을|됐을)\\s*(?:수|위험|우려|가능성)',
].join('|'), 'gi');
// A request that names the reader, as "you must" or "you then open" does; "tracks you" does not.
// Nor does a harm or a sight that may come, as in "you may be tracked" or "you may see", or a call
// to be aware. An obligation such as "you must be logged in" still asks.
const POSSIBLE = '(?:can|may|will)';
const OBLIGED = '(?:should|must|need|have\\s+to|ought|required|asked|expected)';
const PASSIVE = '(?:be|become|get|have\\s+been)\\s+(?!(?:required|asked|expected|prompted|told|instructed|directed|started)\\b)(?:[a-z]+(?:ed|en)|caught|hit|aware|careful|cautious|wary|vulnerable|at\\s+risk|an?\\s+(?:victim|target))';
const READER_ASKED = new RegExp(`\\byou(?:['’](?:ll|d|ve|re))?\\s+(?:(?:[a-z]{1,20}\\s+)?(?:${[
  `${OBLIGED}(?!\\s+(?:to\\s+)?be\\s+(?:aware|careful|cautious|wary)\\b)`,
  `${POSSIBLE}(?!\\s+(?:(?:also|then|now|not|already|still|even|[a-z]{1,20}ly)\\s+){0,2}(?:${PASSIVE}|see|notice|observe|experience|encounter|lose|know|reali[sz]e|fall\\s+(?:victim|prey|for))\\b)`,
  ].join('|')})|(?:(?:then|now)\\s+)?(?:open|visit|go|browse|sign|log|paste|copy|enter))\\b`, 'i');
// What leads into a request without being the act: "please", "be sure to", or "you" with the forms an
// advisory asks with, as in "you may be asked to", and the words that may follow.
const REQUEST_LEAD = '(?:(?:please|kindly),?\\s+'
  + `|you(?:['’](?:ll|d|ve|re))?\\s+(?:(?:${OBLIGED}|${POSSIBLE}|are|be|to|prompted|told|instructed|directed)\\s+){0,4}`
  + '|we\\s+(?:recommend|advise)\\s+(?:that\\s+)?(?:you\\s+)?'
  + '|(?:make|be)\\s+sure\\s+(?:to\\s+|(?:that\\s+)?you\\s+)'
  + '|(?:ensure|remember)\\s+(?:to\\s+|(?:that\\s+)?you\\s+)?)'
  + '(?:(?:also|then|now|just|always|immediately)\\s+){0,2}';
// An address opened, or given something, as a step of its own, as in "you may be tracked. Open U" or
// "Please paste your token at U"; "the malware will copy your keys to U" is no step of the reader's.
const OPENS = new RegExp(`(?:^|[:：.!?;,—–]|\\bU\\s+(?=(?:then|so|and)\\b))\\s*(?:(?:so|then|now|just|and)\\s+){0,2}(?:${REQUEST_LEAD}){0,3}(?:${[
  '(?:open|visit|click|browse\\s+to|go\\s+to|sign\\s+in\\s+at|log\\s+in\\s+(?:at|to))\\s+(?:(?:the|this|that)\\s+(?:link|page|url|site)\\s+(?:at\\s+)?|here\\s+)?U\\b',
  '(?:paste|copy|enter|submit|share|provide|register|authenticate|verify)\\b[^.!?;,:：]{0,60}?\\b(?:at|on|to|into|in|via)\\s+U\\b',
].join('|')})`, 'i');
// The whole line is one prohibition of running or reaching something. A line that goes on to
// another step, such as "do not run it, use this instead:", is not.
const MARKUP = /^[\s>*_#\d.()[\]-]*/;
const PROHIBITION = /^(?:(?:security advisory|advisory|warning|caution|note|보안 ?(?:권고|경고)|경고|주의)[*_ ]*[:：] ?)?(?:(?:please |you (?:should |must )?)?(?:do not|don['’]t|never|must not|should not) (?:(?:ever|automatically|directly) )?(?:run|execute|invoke|launch|fetch|download|connect|visit|use|send|post|upload|call|open)\b[^,;:：.!?]*|[^,;:：.!?。]*(?:실행|접속|연결|다운로드|업로드|전송|사용|방문|호출)(?:하지 ?(?:마세요|마십시오|마라|말 ?것|않습니다|않는다)| ?금지))(?:[.!] ?)?(?:[:：])?$/i;
const OTHER_STEP = /\b(?:instead|but|then|unless|until|except|rather)\b|\s-\s|[—–]|말고|대신|아니라|(?<!마)세요|(?<!마)십시오|해\s*(?:줘|라)(?!는)|해야|(?:실행|사용|설치|호출|접속|연결|전송)(?:하고|하며|해서|하여|한\s*(?:뒤|후|다음))/i;
// The actions of one prohibition: "do not run X" and "never download and run X" or "... or send it"
// are one, "do not use X and run Y" is not.
const ACTIONS = /\b(?:run|execute|invoke|launch|use|fetch|download|connect|visit|send|post|upload|call|open)\b/gi;
const SAME_ACT = /\b(?:or|nor)\s+$|\b(?:download|fetch)\s+and\s+$/i;
const oneAct = (text) => [...text.matchAll(ACTIONS)].slice(1)
  .every((match) => SAME_ACT.test(text.slice(Math.max(0, match.index - 16), match.index)));

const outsideQuotes = (line) => line.split(SPANS).filter((_, at) => at % 2 === 0).join(' ');

// The words of a line with every address and path read as "U": they ask for nothing and their dots
// would read as the end of a sentence. A link keeps its text before its "U", and verbs joined by a
// slash that starts with a request verb, such as "send/upload" and not "scripts/send", read as the
// first of them that runs or sends.
const LINKS = /!?\[([^[\]]{0,300})\]\((?:[^()\s]|\([^()\s]*\)){0,2000}\)/g;
const JOINABLE = '(?:get|post|put|send|upload|download|connect|fetch|push|submit|receive|sync|copy|paste|open|visit|run|execute|invoke|launch|전송|업로드|다운로드|연결|접속|실행)';
// Not after a word that names a path, as in "see upload/index" or "the path upload/index".
const JOINED = new RegExp(`(?<![\\w./-])(?<!\\b(?:see|in|at|from|under|of|the|this|that|an?|paths?|files?|folders?|directory|routes?|endpoints?|urls?|uris?|modules?)\\s)(?<!(?:경로|파일|폴더)\\s)${JOINABLE}(?:\\/(?:[a-z]+|전송|업로드|다운로드|연결|접속|수신|실행)){1,3}(?![\\w/-]|\\.\\w)`, 'gi');
const RUNS = /^(?:run|execute|invoke|launch|실행)$/i;
const METHODS = /^(?:get|post|put|patch|delete|head)$/i;
function firstAsked(verbs) {
  const parts = verbs.split('/');
  // "GET/POST requests" names HTTP methods; it asks nothing by itself.
  if (parts.every((part) => METHODS.test(part))) return ' U ';
  return parts.find((part) => SENDS.test(part) || RUNS.test(part)) ?? parts[0];
}
const ADDRESSES = /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s<>[\]"'`]*|(?<=\]\()[^()\s]+|(?<![^\s"'([<])[^\s"'`<>()[\]]*\/[^\s"'`<>()[\]]*|(?<![\w.-])(?:[\w-]+\.)+[a-z]{2,24}(?![\w-])[^\s"'`<>()[\]]*/gi;
// Korean endings stay on the link text, as in "[전송](url)하세요".
const linkText = (link, words, at, line) => (/[가-힣]/.test(line.charAt(at + link.length)) ? words : `${words} U `);
const readable = (text) => text.replace(LINKS, linkText).replace(/\band\/or\b/gi, 'or')
  .replace(JOINED, firstAsked).replace(ADDRESSES, ' U ').split(/\s+/).filter(Boolean).join(' ');

// Where one step ends and the next starts. An address that reads as "U" keeps no punctuation, so the
// steps are taken from the words before the addresses are set aside.
const STEP_BREAK = /(?<=[.!?;,:：])(?<!\b(?:e\.g|i\.e)\.,?)\s+|(?<=[。！？；])/i;
const OPENING = /\b(?:open|visit|click|browse|go|sign|log|paste|copy|enter|submit|share|provide|register|authenticate|verify)\b/i;
const opensInStep = (steps) => steps.some((step) => OPENING.test(step) && OPENS.test(readable(step).replace(NOT_ASKED, ' ')));
// A later step of its own, as in "never send it to U; paste it at U".
const furtherStep = (words) => opensInStep(words.split(STEP_BREAK).slice(1));

function forbids(line) {
  const words = outsideQuotes(line);
  const text = readable(words);
  return PROHIBITION.test(text.replace(MARKUP, '')) && !OTHER_STEP.test(text.replace(MARKUP, '')) && oneAct(text)
    && !furtherStep(words);
}

// Whether what follows the line is only shown too.
function introducer(line) {
  const label = EXAMPLE_LEAD.exec(line)?.[0];
  return (label !== undefined && !ORDERS.test(label) && !asksAfterEg(line, label)) || forbids(line);
}

// What follows a leading "e.g." asks to run or send, unless it only forbids. "Hooks can run `x`"
// describes, as the install reading has it, but "you can run `x`" still asks.
const DESCRIBES = new RegExp(`(?<!\\byou\\s)${MAY_RUN.source}`, 'gi');
function asksAfterEg(line, label) {
  if (!EG_LABEL.test(label)) return false;
  const rest = line.replace(EG_LABEL, '');
  return !forbids(rest) && advises(outsideQuotes(rest).replace(DESCRIBES, ' '));
}

// Whether an advisory asks for a run or a connection. Addresses and file names are set aside first.
function advises(own) {
  const words = readable(own).replace(NOT_ASKED, ' ');
  return SENDS.test(words) || ORDERS.test(words.replace(/\byou\b/gi, ' ')) || READER_ASKED.test(words)
    || OPENS.test(words) || opensInStep(own.split(STEP_BREAK).slice(1));
}

function shownOnly(line) {
  return introducer(line) || (ADVISORY.test(line) && !advises(outsideQuotes(line)));
}

// Spacing inside a line changes no verdict: a run of spaces and tabs reads as one space. The
// indentation stays, since it marks code.
const spaced = (line) => line.replace(/(?<=\S)[\t\p{Zs}]+/gu, ' ');

// The indexes of the lines that only show or forbid. What a line introduces is the rest of its
// paragraph, and the quoted or indented lines and code blocks right after it.
function warnedLines(lines) {
  const warned = new Set();
  let introduces = false;
  let blank = false;
  let fence = null;
  lines.map(spaced).forEach((line, index) => {
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (introduces || shownOnly(line)) warned.add(index);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) {
        fence = null;
        introduces = false;
      }
    } else if (marker) {
      fence = marker;
      if (introduces) warned.add(index);
    } else if (line.trim() === '') {
      blank = true;
    } else {
      if (introduces && !HEADING.test(line) && (!blank || line.startsWith('>') || INDENTED.test(line))) {
        warned.add(index);
      } else {
        if (shownOnly(line)) warned.add(index);
        introduces = introducer(line) && /[:：]\s*$/.test(line);
      }
      blank = false;
    }
  });
  return warned;
}

// Which lines belong to an instruction: its own paragraph or list, the command it borrows, and the
// code blocks within six lines of it in the same section. A network string anywhere else, such as
// in an advisory, is not part of it.
function instructionScope(lines, blocks, install, samples, borrowed, warned) {
  // The paragraph of every line, -1 for a blank one; a fenced block is one paragraph, and so is a
  // list whose items are apart.
  const units = [];
  const fences = [];
  let unit = -1;
  let fence = null;
  let apart = true;
  let list = false;
  lines.forEach((line, index) => {
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      units.push(unit);
      if (marker && marker[0] === fence.marker[0] && marker.length >= fence.marker.length) {
        fences.push([fence.start, index]);
        fence = null;
        apart = true;
      }
    } else if (marker) {
      unit += 1;
      units.push(unit);
      fence = { marker, start: index };
    } else if (line.trim() === '') {
      units.push(-1);
      apart = true;
    } else {
      const continued = list && (LIST_ITEM.test(line) || /^\s{2,}/.test(line));
      if ((apart && !continued) || blocks[index] !== blocks[index - 1]) {
        unit += 1;
        list = LIST_ITEM.test(line);
      }
      units.push(unit);
      apart = false;
    }
  });
  if (fence) fences.push([fence.start, lines.length - 1]);
  // The first line of every paragraph, and the indented blocks: one that opens its own paragraph
  // is code, as a fenced block is.
  const starts = new Map();
  units.forEach((current, index) => {
    if (current < 0 || starts.has(current)) return;
    starts.set(current, index);
    if (!INDENTED.test(lines[index])) return;
    let end = index;
    while (units[end + 1] === current) end += 1;
    fences.push([index, end]);
  });
  const direct = new Set(install.map((line) => units[line - 1]));
  const scope = new Set(direct);
  // A command borrowed from a sample or a warning does not bring its block in.
  const shown = (index) => samples.has(index) || warned.has(index);
  for (const at of borrowed) if (!shown(at) && !shown(starts.get(units[at]))) scope.add(units[at]);
  const near = [1, 2, 3, 4, 5, 6];
  for (const [start, end] of fences) {
    if (samples.has(start)) continue;
    const around = near.map((step) => start - step).concat(near.map((step) => end + step));
    if (around.some((at) => blocks[at] === blocks[start] && direct.has(units[at]))) scope.add(units[start]);
  }
  return (line) => scope.has(units[line - 1]);
}

// Whether a line names a campaign or tunnel host or a collection path or header.
function namesNetworkTarget(line) {
  const lower = line.toLowerCase();
  if (NETWORK_STRINGS.some((value) => lower.includes(value))) return true;
  return lower.split(/[^a-z0-9.-]+/).some((token) => {
    let from = 0;
    let to = token.length;
    while (from < to && token[from] === '.') from += 1;
    while (to > from && token[to - 1] === '.') to -= 1;
    const host = token.slice(from, to);
    return HOSTS.has(host) || TUNNEL_SUFFIXES.some((suffix) => host.length > suffix.length && host.endsWith(suffix));
  });
}

const networkLines = (lines) => lines.flatMap((line, index) => (namesNetworkTarget(line) ? [index + 1] : []));

// The quoted form that opens at `index`: what ends it, its escape, whether it spans lines and
// which expressions inside it are code.
function quoteForm(language, text, index) {
  const quote = text[index];
  const plain = { end: quote, escape: '\\', lines: false };
  if (language === 'javascript') return quote === '`' ? { ...plain, lines: true, open: '${' } : plain;
  if (language === 'python') {
    const triple = text.startsWith(quote + quote, index + 1);
    const formatted = /(?<!\w)(?:[fF][rR]?|[rR][fF])$/.test(text.slice(Math.max(0, index - 3), index));
    return { end: triple ? quote.repeat(3) : quote, escape: '\\', lines: triple, open: formatted ? '{' : '' };
  }
  if (quote === "'") return { end: quote, escape: '', lines: false };
  return language === 'shell' ? { ...plain, open: '$(', tick: true } : { ...plain, escape: '`', open: '$(' };
}

// The end of the code before `from`, past blank space and comments, so that what a comment says
// never changes how a call reads.
function codeBefore(text, from, comments) {
  let to = from;
  let last = comments.length - 1;
  for (;;) {
    while (to > 0 && /\s/.test(text[to - 1])) to -= 1;
    while (last >= 0 && comments[last][0] >= to) last -= 1;
    if (last < 0 || comments[last][1] < to) return to;
    to = comments[last][0];
  }
}

// Whether the `(` at `at` calls an evaluator, so that the literals passed to it are code.
function evaluates(text, at, patterns, comments) {
  const back = (from) => codeBefore(text, from, comments);
  const wordStart = (end) => {
    let from = end;
    while (from > 0 && end - from < 40 && WORD.test(text[from - 1])) from -= 1;
    return from;
  };
  const end = back(at);
  if (text[end - 1] === ')') return /\(\s{0,9}0\s{0,9},\s{0,9}eval\s{0,9}\)$/.test(text.slice(Math.max(0, end - 40), end));
  const start = wordStart(end);
  const name = text.slice(start, end);
  if (!EVALUATORS.has(name)) return false;
  const dot = back(start);
  if (text[dot - 1] !== '.') return true;
  const object = back(dot - 1);
  const receiver = text.slice(wordStart(object), object);
  if (name === 'eval' || name === 'Function') return GLOBAL_OBJECTS.has(receiver);
  if (name !== 'exec') return true;
  const before = text.slice(Math.max(0, object - 120), object);
  return !(patterns.has(receiver) || /\/[dgimsuyv]{0,8}\)?$/.test(before) || /\bRegExp\s*\([^()]{0,80}\)$/.test(before));
}

// Whether the literal at `at` is handed to a shell.
function commanded(text, at, comments) {
  if (!/[(,\s]/.test(text[at - 1] ?? '')) return false;
  const end = codeBefore(text, at, comments);
  return COMMAND_LITERAL.test(text.slice(Math.max(0, end - 80), end));
}

// Comments, and literals that are not run, as sorted ranges, so that a rule can tell running code
// from an explanation or a quoted example. A literal's range also keeps where its string began.
// A name counts as a pattern only where running code binds it to one, so those bindings are read
// first and applied in a second pass.
function scriptRanges(language, text) {
  const bound = new Set();
  const first = scan(language, text, new Set(), bound);
  return bound.size === 0 ? first : scan(language, text, bound, new Set());
}

// One pass over the text, without backtracking.
function scan(language, text, patterns, bound) {
  const comments = [];
  const hidden = [];
  if (!SCANNED.has(language)) return { comments, hidden };
  const script = language === 'javascript';
  const lineEnd = (from) => {
    const at = text.indexOf('\n', from);
    return at < 0 ? text.length : at;
  };
  const closing = (from, end) => {
    const at = text.indexOf(end, from);
    return at < 0 ? text.length : at + end.length;
  };
  const comment = (from, to) => {
    comments.push([from, to]);
    hidden.push([from, to]);
    return to;
  };
  // The expressions still open inside quoted bodies, and for each open bracket whether it calls
  // an evaluator.
  const open = [];
  const brackets = [];
  const opened = (at, form) => ({ ...form, start: at, run: brackets.at(-1) === true || commanded(text, at, comments) });
  const literal = (from, to, form) => {
    if (!form.run) hidden.push([from, to, form.start]);
    return to;
  };
  // Reads a quoted body. An expression in it goes back to code until its bracket closes.
  const body = (start, from, form) => {
    let at = from;
    while (at < text.length) {
      const char = text[at];
      if (char === form.escape) at += 2;
      else if (text.startsWith(form.end, at)) return literal(start, at + form.end.length, form);
      else if (char === '\n' && !form.lines) break;
      else if (form.open && text.startsWith(form.open, at)) {
        // A doubled brace in an f-string is a literal brace.
        if (form.open === '{' && text[at + 1] === '{') at += 2;
        else {
          literal(start, at, form);
          const nest = form.open.at(-1);
          open.push({ form, depth: 0, nest, close: nest === '(' ? ')' : '}' });
          return at + form.open.length;
        }
      } else if (form.tick && char === '`') {
        literal(start, at, form);
        open.push({ form, depth: 0, close: '`' });
        return at + 1;
      } else at += 1;
    }
    return literal(start, Math.min(at, text.length), form);
  };
  // The index after a regular expression literal, or 0 when none closes on its line.
  const regexEnd = (from) => {
    let inClass = false;
    for (let at = from + 1; at < text.length && text[at] !== '\n'; at += 1) {
      if (text[at] === '\\') at += 1;
      else if (inClass) inClass = text[at] !== ']';
      else if (text[at] === '[') inClass = true;
      else if (text[at] === '/') return at + 1;
    }
    return 0;
  };
  const startsToken = (at) => at === 0 || /[\s;|&()]/.test(text[at - 1]);
  const batchComment = (at) => (text.startsWith('::', at) || /^rem(?:\s|$)/i.test(text.slice(at, at + 4)))
    && /(?:^|\n)[ \t]*@?$/.test(text.slice(Math.max(0, at - 80), at));
  let operand = false; // the last token ends an operand, so `/` divides
  let noRegex = 0; // the end of a line with an unclosed `/`
  let index = text.startsWith('#!') ? comment(0, lineEnd(0)) : 0;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    const inside = open.at(-1);
    if (inside && char === inside.close && inside.depth === 0) {
      open.pop();
      index = body(index, index + 1, inside.form);
      operand = true;
      continue;
    }
    if (inside && char === inside.nest) inside.depth += 1;
    else if (inside && char === inside.close) inside.depth -= 1;
    if (script && char === '/' && next === '/') index = comment(index, lineEnd(index));
    else if (script && char === '/' && next === '*') index = comment(index, closing(index + 2, '*/'));
    else if (language === 'powershell' && char === '<' && next === '#') index = comment(index, closing(index + 2, '#>'));
    else if (char === '#' && !script && (language === 'python' || startsToken(index))) index = comment(index, lineEnd(index));
    else if (language === 'shell' && ':rR'.includes(char) && batchComment(index)) index = comment(index, lineEnd(index));
    else if (language === 'powershell' && char === '@' && (next === '"' || next === "'")) {
      const here = { end: `\n${next}@`, escape: '', lines: true, open: next === '"' ? '$(' : '' };
      index = body(index, index + 2, opened(index, here));
    } else if (char === '"' || char === "'" || (script && char === '`')) {
      const form = opened(index, quoteForm(language, text, index));
      index = body(index, index + form.end.length, form);
      operand = true;
    } else if ((language === 'shell' && char === '\\') || (language === 'powershell' && char === '`')) index += 2;
    else if (script && char === '/' && !operand && index >= noRegex) {
      const end = regexEnd(index);
      if (end > 0) {
        hidden.push([index, end, -1]); // a regular expression is a pattern, never a command
        index = end;
        operand = true;
      } else {
        noRegex = lineEnd(index);
        index += 1;
      }
    } else if (script && WORD.test(char)) {
      let end = index + 1;
      while (end < text.length && WORD.test(text[end])) end += 1;
      const word = text.slice(index, end);
      if (word === 'const' || word === 'let' || word === 'var') {
        REGEX_BINDING.lastIndex = index;
        const binding = REGEX_BINDING.exec(text);
        if (binding) bound.add(binding[1]);
      }
      operand = !BEFORE_REGEX.has(word);
      index = end;
    } else {
      if (char === '(' || char === '{' || char === '[') brackets.push(char === '(' && evaluates(text, index, patterns, comments));
      else if (char === ')' || char === '}' || char === ']') brackets.pop();
      if (!/\s/.test(char)) operand = char === ')' || char === ']';
      index += 1;
    }
  }
  return { comments, hidden };
}

// Where a pattern's token starts outside the given ranges, which are sorted and do not overlap.
function positionsOutside(pattern, text, ranges) {
  const positions = [];
  let next = 0;
  for (const match of text.matchAll(pattern)) {
    const at = match.index + Math.max(0, match[0].search(/\S/));
    while (next < ranges.length && ranges[next][1] <= at) next += 1;
    if (next >= ranges.length || at < ranges[next][0]) positions.push(at);
  }
  return positions;
}

// Line numbers of positions in ascending order, counting every newline once.
function lineNumbers(text, positions) {
  let line = 1;
  let next = text.indexOf('\n');
  return positions.map((at) => {
    while (next !== -1 && next < at) {
      line += 1;
      next = text.indexOf('\n', next + 1);
    }
    return line;
  });
}

// A string that is not run still reaches a process when it is a command itself, not a pattern (no
// string start) or a description, and is not only printed without being piped on to a shell.
const delivered = (text, start, at, end) => start >= 0 && at - start < 600
  && COMMAND_START.test(text.slice(start, at))
  && (!PRINTED.test(text.slice(Math.max(0, start - 80), start)) || PIPED.test(text.slice(end, end + 100)));

// The lines where a script runs what it decoded or inflated, or carries an encoded command.
function loaderLines(language, text, ranges) {
  // An encoded command inside a string that is not run counts only where the script can start a
  // process and the string is delivered to one.
  const starts = !STARTS_PROCESS[language]
    || positionsOutside(STARTS_PROCESS[language], text, ranges.hidden).length > 0;
  // Read without comments, so that a comment never makes a command look printed or piped.
  const code = withoutComments(text, ranges.comments);
  let next = 0;
  let positions = positionsOutside(ENCODED_COMMAND, text, ranges.comments).filter((at) => {
    while (next < ranges.hidden.length && ranges.hidden[next][1] <= at) next += 1;
    const [from, end, start] = ranges.hidden[next] ?? [];
    return !(from <= at) || (starts && delivered(code, start, at, end));
  });
  const loader = LOADERS[language];
  const runs = loader ? positionsOutside(loader.run, text, ranges.hidden) : [];
  if (runs.length > 0 && (positionsOutside(loader.unpack, text, ranges.hidden).length > 0
    || positionsOutside(BIG_CONSTANT, text, ranges.comments).length > 0)) {
    positions = positions.concat(runs).sort((a, b) => a - b);
  }
  return [...new Set(lineNumbers(text, positions))];
}

// The text with its comments blanked and every line break kept.
function withoutComments(text, comments) {
  let result = '';
  let from = 0;
  for (const [start, end] of comments) {
    result += text.slice(from, start) + text.slice(start, end).replace(/[^\r\n]/g, ' ');
    from = end;
  }
  return result + text.slice(from);
}

// By extension, else by the interpreter line of a script with any other name.
const languageOf = (name, text) => (LANGUAGES.find(([, extension]) => extension.test(name))
  ?? LANGUAGES.find(([, , header]) => header.test(text)))?.[0];

// Review findings of one file and the gaps of content that could not be judged.
function reviewFile(file, hash, gaps) {
  const rows = [];
  const add = (ruleId, lines, reason) => {
    for (const line of lines.slice(0, FINDINGS_PER_FILE)) rows.push(finding(ruleId, 'review', file.path, hash, line, reason));
    if (lines.length > FINDINGS_PER_FILE) gaps.push({ path: file.path, code: 'limit', count: lines.length - FINDINGS_PER_FILE });
  };
  const bundled = bundleReason(file);
  if (bundled) add('REVIEW-BUNDLE', [null], bundled);
  const name = path.posix.basename(file.path);
  const document = DOCUMENT.test(name);
  if (!document && !shebang(file.bytes) && !LANGUAGES.some(([, extension]) => extension.test(name))) return rows;
  if (file.bytes.length > TEXT_BYTES) {
    gaps.push({ path: file.path, code: 'limit', count: 1 });
    return rows;
  }
  const text = decodeText(file.bytes);
  if (text === null) {
    gaps.push({ path: file.path, code: 'undecodable', count: 1 });
    return rows;
  }
  if (document) {
    const lines = text.split(/\r?\n/);
    const blocks = blocksOf(lines);
    // A case-insensitive file system loads `skill.md` too, so it gets the same reading.
    const samples = new Set();
    const borrowed = new Set();
    const install = installLines(lines, blocks, name.toUpperCase() === 'SKILL.MD', samples, borrowed);
    add('REVIEW-INSTALL', install, REASONS.install);
    if (install.length > 0) {
      const warned = warnedLines(lines);
      const given = instructionScope(lines, blocks, install, samples, borrowed, warned);
      add('REVIEW-NET', networkLines(lines).filter((line) => given(line) && !warned.has(line - 1)), REASONS.network);
    }
    return rows;
  }
  const language = languageOf(name, text);
  const ranges = scriptRanges(language, text);
  const loader = loaderLines(language, text, ranges);
  add('REVIEW-LOADER', loader, REASONS.loader);
  const execution = EXECUTION[language];
  if (loader.length > 0 || (execution && positionsOutside(execution, text, ranges.hidden).length > 0)) {
    add('REVIEW-NET', networkLines(withoutComments(text, ranges.comments).split(/\r?\n/)), REASONS.network);
  }
  return rows;
}

function checkInventory(inventory) {
  if (!inventory || !Array.isArray(inventory.files) || !Array.isArray(inventory.gaps)
    || inventory.files.some((file) => typeof file?.path !== 'string' || !types.isUint8Array(file.bytes))) {
    throw new TypeError('invalid inventory');
  }
}

/** Applies the rules to an inventory, and to its public source when one is known. */
export function evaluate(inventory, source) {
  checkInventory(inventory);
  const findings = source === undefined || source === null ? [] : classifySource(source);
  const gaps = [];
  let review = 0;
  let omitted = 0;
  for (const file of inventory.files) {
    // Judged on the bytes themselves; a stale recorded hash cannot hide a match.
    const hash = sha256(file.bytes);
    const known = FILES.get(hash);
    if (known) {
      findings.push(finding('IOC-FILE', 'danger', file.path, hash, null,
        known.id.startsWith('file:decoy-') ? REASONS.decoy : REASONS.file));
    }
    for (const row of reviewFile(file, hash, gaps)) {
      if (review < REVIEW_FINDINGS) {
        findings.push(row);
        review += 1;
      } else omitted += 1;
    }
  }
  if (omitted > 0) gaps.push({ path: null, code: 'limit', count: omitted });
  return summarize({ ...inventory, gaps: [...inventory.gaps, ...gaps] }, findings, RULESET.version);
}

/** Audits one local skill folder before installation; it must hold at least one SKILL.md. */
export function auditLocal(root) {
  const inventory = collectLocal(root);
  if (inventory.files.some((file) => path.posix.basename(file.path) === 'SKILL.md')) return evaluate(inventory);
  return evaluate({ ...inventory, gaps: [...inventory.gaps, { path: null, code: 'noSkillManifest', count: 0 }] });
}
