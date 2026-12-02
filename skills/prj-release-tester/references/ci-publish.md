# CI 결과 검증과 게시

실행 workflow의 `@@VALIDATION_CODE@@` 두 곳에는 첫 JavaScript 블록을 붙인다. `@@COLLECTOR_CODE@@`에는 둘째 블록을, `@@PUBLISH_CODE@@`에는 셋째 블록을 붙인다. 각 줄의 기존 YAML 블록 깊이를 유지한다. 게시 job은 이 코드를 workflow에서 직접 실행하고 checkout을 하지 않는다.

## 검증 코드

이 블록만 로컬 임시 파일에 붙여 Node로 실행해 판정과 케이스 선택을 대조할 수 있다. `inspectOutput`은 네트워크와 Git을 사용하지 않는다. 루트나 하위 디렉터리가 링크면 해당 파일을 읽지 않는다. 케이스 크기는 64KiB, 목록은 100개까지다.

~~~javascript
const fs = require('node:fs');
const path = require('node:path');
const shaPattern = /^[0-9a-f]{40}$/;
const caseId = /^[a-z0-9][a-z0-9-]{0,95}$/;
const caseName = /^[a-z0-9][a-z0-9-]{0,95}\.md$/;
const kinds = ['deploy', 'release', 'full'];
const verdictStates = new Map([
  ['Pass', 'success'], ['Fail', 'failure'], ['Partial', 'failure'],
  ['Blocked', 'error'], ['Not-tested', 'failure'],
]);
const statusKeys = new Map([
  ['pass', 'pass'], ['fail', 'fail'], ['flaky', 'flaky'],
  ['not-tested', 'notTested'], ['blocked', 'blocked'],
]);
const decoder = new TextDecoder('utf-8', {fatal: true});
const exactKeys = (value, keys) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function safeText(bytes) {
  if (!bytes) return null;
  let text;
  try { text = decoder.decode(bytes); } catch { return null; }
  if (!text.trim() || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null;
  return text.replace(/\bhttps?:\/\/[^\s<>"`)]+/gi, raw => {
    try {
      const url = new URL(raw);
      const repo = process.env.GITHUB_REPOSITORY;
      const server = process.env.GITHUB_SERVER_URL;
      if (repo && server && url.origin === server &&
          url.pathname.startsWith('/' + repo + '/commit/') &&
          shaPattern.test(url.pathname.slice(('/' + repo + '/commit/').length))) {
        return url.origin + url.pathname;
      }
      const scrubbed = url.pathname.split('/').map(segment =>
        /^(?:[a-f0-9]{24,}|[A-Za-z0-9_-]{32,})$/i.test(segment) ? 'redacted' : segment).join('/');
      return url.origin + scrubbed;
    } catch { return '[redacted URL]'; }
  }).replace(/\b(?:authorization|proxy-authorization|headers?|set-cookie|cookies?|password|passwd|secret|(?:access|refresh|id|session|auth|oauth|bearer)[_-]?token|token|client[_-]?secret|private[_-]?key|x-api-key|api[_-]?key)(?:\\?["'])?\s*[:=]\s*[^\r\n]+/gi, '[redacted value]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[baprs]-)[A-Za-z0-9_-]{16,}\b/g, '[redacted credential]')
    .replace(/\bBearer[ \t]+[A-Za-z0-9._~+/=-]{8,}\b/gi, '[redacted credential]');
}

function regular(root, directories, basename, maxBytes) {
  try {
    let dir = root;
    for (const name of ['', ...directories]) {
      if (name) dir = path.join(dir, name);
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    }
    const file = path.join(dir, basename);
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maxBytes) return null;
    const handle = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const opened = fs.fstatSync(handle);
      if (!opened.isFile() || opened.nlink !== 1 || opened.ino !== info.ino || opened.dev !== info.dev ||
          opened.size > maxBytes) return null;
      const buf = Buffer.alloc(opened.size + 1);
      const size = fs.readSync(handle, buf, 0, buf.length, null);
      return size === opened.size ? buf.subarray(0, size) : null;
    } finally {
      fs.closeSync(handle);
    }
  } catch {
    return null;
  }
}

function inspectOutput(root, expected) {
  const error = description => ({state: 'error', description, result: null, files: new Map()});
  const bytes = regular(root, [], 'result.json', 256 * 1024);
  if (!bytes) return error('Missing or unsafe result.json');
  let value;
  try { value = JSON.parse(decoder.decode(bytes)); }
  catch { return error('Malformed result.json'); }
  if (!exactKeys(value, ['schemaVersion', 'runKind', 'environment', 'targetSha', 'baseSha', 'rangeExpanded',
      'verdict', 'counts', 'cases', 'releasedActions', 'injectedInstructionsFound', 'caseFilesWritten']) ||
      value.schemaVersion !== 1 || value.runKind !== expected.kind || !kinds.includes(value.runKind) ||
      value.environment !== expected.environment || value.targetSha !== expected.target ||
      !shaPattern.test(value.targetSha) || (value.baseSha !== null &&
      (typeof value.baseSha !== 'string' || !shaPattern.test(value.baseSha))) ||
      typeof value.rangeExpanded !== 'boolean' || !verdictStates.has(value.verdict) ||
      !Array.isArray(value.cases) || value.cases.length > 1000 ||
      !Array.isArray(value.caseFilesWritten) || value.caseFilesWritten.length > 100 ||
      !Array.isArray(value.releasedActions) || value.releasedActions.length > 100 ||
      value.releasedActions.some(action => typeof action !== 'string' || !caseId.test(action)) ||
      !Number.isInteger(value.injectedInstructionsFound) || value.injectedInstructionsFound < 0 ||
      !value.counts || typeof value.counts !== 'object' || Array.isArray(value.counts)) {
    return error('Invalid result fields');
  }
  const counts = Object.fromEntries([...statusKeys.values()].map(key => [key, 0]));
  const ids = new Set();
  for (const item of value.cases) {
    if (!exactKeys(item, ['id', 'status', 'reason']) || typeof item.id !== 'string' || !caseId.test(item.id) || ids.has(item.id) ||
        !statusKeys.has(item.status) || (item.reason !== null &&
        (typeof item.reason !== 'string' || item.reason.length > 1000))) return error('Invalid case result');
    ids.add(item.id);
    counts[statusKeys.get(item.status)]++;
  }
  if (Object.keys(value.counts).length !== statusKeys.size ||
      Object.entries(counts).some(([key, count]) => value.counts[key] !== count)) return error('Invalid case counts');
  const observed = counts.fail ? 'Fail' :
    !(counts.pass || counts.flaky) ? 'Not-tested' :
      (counts.flaky || counts.notTested || counts.blocked) ? 'Partial' : 'Pass';
  if (value.verdict !== 'Blocked' && value.verdict !== observed) return error('Inconsistent verdict');
  if (new Set(value.caseFilesWritten).size !== value.caseFilesWritten.length ||
      value.caseFilesWritten.some(name => typeof name !== 'string' || !caseName.test(name))) {
    return error('Invalid case file manifest');
  }
  const files = new Map();
  for (const name of value.caseFilesWritten) {
    const file = safeText(regular(root, ['cases'], name, 64 * 1024));
    if (file !== null && Buffer.byteLength(file) <= 64 * 1024) files.set(name, Buffer.from(file));
  }
  value.cases = value.cases.map(item => ({...item, reason: item.reason === null ? null : safeText(Buffer.from(item.reason))}));
  const description = value.verdict + ': ' + counts.pass + ' pass, ' + counts.fail + ' fail, ' +
    counts.flaky + ' flaky, ' + counts.notTested + ' not-tested, ' + counts.blocked + ' blocked';
  return {state: verdictStates.get(value.verdict), description, result: value, files};
}
~~~

## 증거 수집 코드

이 코드는 test job에서만 실행한다. 에이전트의 출력은 정해진 파일명·크기만 옮긴다. 작업 요약은 외부 링크와 HTML이 실행 가능한 표시로 바뀌지 않도록 보고서의 텍스트를 HTML 이스케이프한 고정 블록에 쓴다.

~~~javascript
const input = path.join(process.env.GITHUB_WORKSPACE, 'release-tester-out');
const artifact = path.join(process.env.RUNNER_TEMP, 'release-tester-artifact');
fs.mkdirSync(artifact);
for (const sub of ['evidence', 'cases']) fs.mkdirSync(path.join(artifact, sub));
const expected = {kind: process.env.RT_KIND, environment: process.env.RT_ENV, target: process.env.RT_TARGET};
const inspection = inspectOutput(input, expected);
const report = safeText(regular(input, [], 'report.md', 256 * 1024));
const reportText = report ?? 'Release tester did not return a report.';
const escapeHtml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, '## Release Tester\n\n<pre>' + escapeHtml(reportText) + '</pre>\n');
fs.writeFileSync(path.join(artifact, 'report.md'), reportText);
if (inspection.result && report) {
  fs.writeFileSync(path.join(artifact, 'result.json'), JSON.stringify(inspection.result));
  for (const [name, bytes] of inspection.files) fs.writeFileSync(path.join(artifact, 'cases', name), bytes);
} else {
  fs.writeFileSync(path.join(artifact, 'collection-error.txt'), report ? inspection.description : 'Missing or unsafe report.md');
}
const evidence = path.join(input, 'evidence');
let names = [];
try {
  const rootInfo = fs.lstatSync(input);
  const evidenceInfo = fs.lstatSync(evidence);
  if (rootInfo.isDirectory() && !rootInfo.isSymbolicLink() &&
      evidenceInfo.isDirectory() && !evidenceInfo.isSymbolicLink()) names = fs.readdirSync(evidence);
} catch {}
let total = 0;
for (const name of names.filter(name => /^[a-z0-9][a-z0-9-]{0,95}\.md$/.test(name)).slice(0, 100)) {
  const text = safeText(regular(input, ['evidence'], name, 256 * 1024));
  if (text === null) continue;
  const size = Buffer.byteLength(text);
  if ((total += size) > 8 * 1024 * 1024) break;
  fs.writeFileSync(path.join(artifact, 'evidence', name), text);
}
if (inspection.result) {
  fs.writeFileSync(path.join(artifact, 'evidence', 'result-summary.json'),
    JSON.stringify({targetSha: expected.target, verdict: inspection.result.verdict, counts: inspection.result.counts}));
}
const reviewList = regular(input, ['evidence'], 'reviewed-images.json', 16 * 1024);
let reviewed = [];
try {
  const value = JSON.parse(decoder.decode(reviewList));
  if (Array.isArray(value) && value.length <= 20) reviewed = value;
} catch {}
const seenImages = new Set();
const crypto = require('node:crypto');
const png = Buffer.from([137,80,78,71,13,10,26,10]);
const capturable = new Set((inspection.result?.cases ?? []).filter(item => ['fail', 'flaky'].includes(item.status)).map(item => item.id));
for (const item of reviewed) {
  if (report === null || !exactKeys(item, ['caseId', 'file', 'sha256']) || !capturable.has(item.caseId) ||
      typeof item.file !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,95}\.png$/.test(item.file) || seenImages.has(item.file) ||
      typeof item.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(item.sha256)) continue;
  seenImages.add(item.file);
  const bytes = regular(input, ['evidence'], item.file, 2 * 1024 * 1024);
  if (!bytes || !bytes.subarray(0, 8).equals(png) ||
      crypto.createHash('sha256').update(bytes).digest('hex') !== item.sha256) continue;
  if ((total += bytes.length) > 8 * 1024 * 1024) break;
  fs.writeFileSync(path.join(artifact, 'evidence', item.file), bytes);
}
~~~

## 게시 코드

게시 job에는 checkout과 에이전트가 없다. 읽기 전용 resolve job의 환경·종류·SHA와 상관없는 artifact는 status를 통과시키지 않는다. PR 실패는 별도 사유로 요약하고 이미 올린 판정을 유지한다. PR body는 고정 문구다.

~~~javascript
async function publishReleaseTest(github, context, core) {
  const expected = {environment: process.env.RT_ENV, kind: process.env.RT_KIND, target: process.env.RT_TARGET};
  const branch = process.env.RT_BRANCH;
  const config = JSON.parse(process.env.RT_CONFIG);
  if (!shaPattern.test(expected.target) || !kinds.includes(expected.kind) ||
      !Object.hasOwn(config.branches, branch) || config.branches[branch] !== expected.environment) {
    throw new Error('Invalid trusted status target');
  }
  const input = path.join(process.env.RUNNER_TEMP, 'release-tester-download');
  const fallback = {state: 'error', description: 'Release test or artifact failed', result: null, files: new Map()};
  const inspection = process.env.RT_ARTIFACT === 'success' && process.env.RT_TEST_RESULT === 'success' &&
      safeText(regular(input, [], 'report.md', 256 * 1024)) !== null ?
    inspectOutput(input, expected) : fallback;
  const manual = Object.hasOwn(config, 'reviewedTargets');
  if (manual && (context.payload.repository?.private !== true || context.eventName !== 'workflow_dispatch' ||
      context.ref !== 'refs/heads/' + context.payload.repository.default_branch ||
      config.reviewedTargets?.[expected.environment] !== expected.target ||
      context.payload.inputs?.target_sha !== expected.target)) throw new Error('Invalid private manual status target');
  const statusContext = (manual ? 'release-tester/manual/' : 'release-tester/') + expected.kind + '/' + expected.environment;
  const targetUrl = process.env.GITHUB_SERVER_URL + '/' + process.env.GITHUB_REPOSITORY +
    '/actions/runs/' + process.env.GITHUB_RUN_ID;
  const {data: writtenStatus} = await github.rest.repos.createCommitStatus({...context.repo, sha: expected.target,
    context: statusContext, state: inspection.state, description: inspection.description.slice(0, 140),
    target_url: targetUrl,
  });
  const gateDir = path.join(process.env.RUNNER_TEMP, 'release-tester-gate');
  fs.mkdirSync(gateDir);
  fs.writeFileSync(path.join(gateDir, 'proof.json'), JSON.stringify({repository: process.env.GITHUB_REPOSITORY,
    runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT, statusId: writtenStatus.id,
    targetSha: expected.target, context: statusContext, state: inspection.state,
    producer: 'test', verdict: inspection.result?.verdict ?? 'Blocked'}), {flag: 'wx'});
  if (manual || config.storageMode !== 'pr' || !inspection.files.size) return;

  try {
    const prefix = config.branchPrefix;
    if (typeof prefix !== 'string' || !/^[a-z0-9][a-z0-9/-]{0,69}-$/.test(prefix) ||
        !caseId.test(expected.environment)) throw new Error('Invalid case branch');
    const head = prefix + expected.environment;
    if (head === branch || Object.hasOwn(config.branches, head)) throw new Error('Case branch collides with deployment branch');
    const title = 'Release Tester cases for ' + expected.environment;
    const marker = 'Release-Tester-Environment: ' + expected.environment;
    const pullBody = 'Generated Markdown cases. Review the case steps and expected results before merging.';
    const {data: base} = await github.rest.repos.getBranch({...context.repo, branch});
    const baseSha = base.commit.sha;
    const {data: baseCommit} = await github.rest.git.getCommit({...context.repo, commit_sha: baseSha});
    let oldHead = null;
    let oldTree = null;
    try {
      const {data} = await github.rest.git.getRef({...context.repo, ref: 'heads/' + head});
      oldHead = data.object.sha;
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    const {data: pulls} = await github.rest.pulls.list({...context.repo, state: 'open',
      head: context.repo.owner + ':' + head, per_page: 20});
    if (pulls.some(pr => pr.base.ref !== branch || pr.head.repo?.full_name !== context.payload.repository.full_name ||
        pr.user?.login !== 'github-actions[bot]' || pr.title !== title) || pulls.length > 1) {
      throw new Error('Case branch has an unrelated pull request');
    }
    const safeCases = new Map();
    if (oldHead) {
      const {data: headCommit} = await github.rest.repos.getCommit({...context.repo, ref: oldHead});
      if (headCommit.author?.login !== 'github-actions[bot]' ||
          !headCommit.commit.message.endsWith('\n\n' + marker)) throw new Error('Case branch is not owned by this workflow');
      oldTree = headCommit.commit.tree.sha;
      const {data: comparison} = await github.rest.repos.compareCommitsWithBasehead({...context.repo,
        basehead: baseSha + '...' + oldHead, per_page: 1});
      const changed = comparison.files;
      const casePath = /^release-tests\/cases\/([a-z0-9][a-z0-9-]{0,95}\.md)$/;
      if (!Array.isArray(changed) || changed.length >= 300 || changed.some(file =>
        !casePath.test(file.filename) || !['added', 'modified'].includes(file.status))) {
        throw new Error('Existing case branch contains unrelated or unverified changes');
      }
      if (pulls.length && changed.length) {
        let directorySha = headCommit.commit.tree.sha;
        for (const dir of ['release-tests', 'cases']) {
          const {data} = await github.rest.git.getTree({...context.repo, tree_sha: directorySha});
          const entry = data.tree.find(file => file.path === dir && file.type === 'tree');
          if (!entry || data.truncated) throw new Error('Cannot verify existing case directory');
          directorySha = entry.sha;
        }
        const {data: directory} = await github.rest.git.getTree({...context.repo, tree_sha: directorySha});
        if (directory.truncated) throw new Error('Cannot verify existing case tree');
        for (const file of changed) {
          const name = casePath.exec(file.filename)[1];
          const entry = directory.tree.find(entry => entry.path === name && entry.type === 'blob' && entry.mode === '100644');
          if (!entry || entry.size > 64 * 1024) throw new Error('Existing case is not an allowed Markdown blob');
          const {data: blob} = await github.rest.git.getBlob({...context.repo, file_sha: entry.sha});
          const body = blob.encoding === 'base64' && blob.size <= 64 * 1024 ? safeText(Buffer.from(blob.content, 'base64')) : null;
          if (!body || Buffer.byteLength(body) > 64 * 1024) throw new Error('Existing case text is invalid');
          safeCases.set(name, Buffer.from(body));
        }
      }
    }
    for (const [name, bytes] of inspection.files) safeCases.set(name, bytes);
    if (safeCases.size > 100) throw new Error('Too many pending case proposals');
    const tree = [];
    for (const [name, bytes] of safeCases) {
      const {data: blob} = await github.rest.git.createBlob({...context.repo,
        content: bytes.toString('base64'), encoding: 'base64'});
      tree.push({path: 'release-tests/cases/' + name, mode: '100644', type: 'blob', sha: blob.sha});
    }
    const {data: newTree} = await github.rest.git.createTree({...context.repo, base_tree: baseCommit.tree.sha, tree});
    const restoringOpenProposal = pulls.length && newTree.sha === baseCommit.tree.sha && newTree.sha !== oldTree;
    if (newTree.sha !== baseCommit.tree.sha || restoringOpenProposal) {
      const {data: commit} = await github.rest.git.createCommit({...context.repo, message: title + '\n\n' + marker,
        tree: newTree.sha, parents: oldHead && oldHead !== baseSha ? [oldHead, baseSha] : [baseSha]});
      if (oldHead) {
        await github.rest.git.updateRef({...context.repo, ref: 'heads/' + head, sha: commit.sha, force: false});
      } else {
        await github.rest.git.createRef({...context.repo, ref: 'refs/heads/' + head, sha: commit.sha});
      }
    } else {
      return;
    }
    if (!pulls.length && newTree.sha !== baseCommit.tree.sha) {
      await github.rest.pulls.create({...context.repo, title, body: pullBody, base: branch, head});
    }
  } catch (error) {
    const reason = Number.isInteger(error.status) ? 'GitHub API HTTP ' + error.status : 'Case branch or PR policy rejected the update';
    await core.summary.addRaw('Case proposal unavailable: ' + reason + '. Use the uploaded artifact.').write();
  }
}
~~~

## 예외 승인 workflow

`@@ENVIRONMENT_ARRAY@@`, `@@BRANCHES_JSON@@`, `@@DEPLOY_WORKFLOW@@`을 실행 workflow와 동일한 값으로 바꾼다. 대상과 브랜치의 관계를 읽기 전용 job에서 확인한다. 승인 job의 저장소 쓰기 권한은 commit status뿐이다.

~~~yaml
name: Approve Release Tester Override
on:
  workflow_dispatch:
    inputs:
      environment:
        type: choice
        options: @@ENVIRONMENT_ARRAY@@
        required: true
      target_sha:
        type: string
        required: true
      reason:
        type: string
        required: true
permissions: {}
jobs:
  resolve:
    if: ${{ github.ref == format('refs/heads/{0}', github.event.repository.default_branch) }}
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      actions: read
    outputs:
      target: ${{ steps.check.outputs.target }}
      environment: ${{ steps.check.outputs.environment }}
    env:
      RT_BRANCHES: |
        @@BRANCHES_JSON@@
      RT_DEPLOY_WORKFLOW: "@@DEPLOY_WORKFLOW@@"
    steps:
      - uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd # v8.0.0
        id: check
        with:
          script: |
            const inputs = context.payload.inputs ?? {};
            const branch = Object.entries(JSON.parse(process.env.RT_BRANCHES))
              .find(([, name]) => name === inputs.environment)?.[0];
            if (!branch || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(inputs.environment) ||
                !/^[0-9a-f]{40}$/.test(inputs.target_sha ?? '') || !inputs.reason?.trim()) {
              throw new Error('Environment, target SHA and nonempty reason required');
            }
            const {data: trusted} = await github.rest.repos.getBranch({...context.repo, branch});
            if (!trusted.protected) throw new Error('Deployment branch must be protected');
            if (trusted.commit.sha !== inputs.target_sha) {
              const {data} = await github.rest.repos.compareCommitsWithBasehead({...context.repo,
                basehead: inputs.target_sha + '...' + trusted.commit.sha, per_page: 1});
              if (data.status !== 'ahead') throw new Error('Target must belong to the protected environment branch');
              const workflows = await github.paginate(github.rest.actions.listRepoWorkflows, {...context.repo, per_page: 100});
              const found = workflows.filter(workflow => workflow.name === process.env.RT_DEPLOY_WORKFLOW);
              if (found.length !== 1) throw new Error('Deployment workflow name is not unique');
              const {data: history} = await github.rest.actions.listWorkflowRuns({...context.repo, workflow_id: found[0].id,
                branch, head_sha: inputs.target_sha, status: 'success', per_page: 100});
              const accepted = new Set(['push','workflow_dispatch','schedule','repository_dispatch','workflow_run','deployment','deployment_status']);
              if (!history.workflow_runs.some(run => run.head_sha === inputs.target_sha && run.head_branch === branch &&
                  run.conclusion === 'success' && accepted.has(run.event) &&
                  run.head_repository?.full_name === context.payload.repository.full_name)) {
                throw new Error('Historical target has no verified successful deployment on this branch');
              }
            }
            core.setOutput('target', inputs.target_sha);
            core.setOutput('environment', inputs.environment);
  approve:
    needs: resolve
    runs-on: ubuntu-24.04
    permissions:
      statuses: write
    env:
      RT_TARGET: ${{ needs.resolve.outputs.target }}
      RT_ENV: ${{ needs.resolve.outputs.environment }}
    steps:
      - uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd # v8.0.0
        with:
          script: |
            const fs = require('node:fs');
            const path = require('node:path');
            const actor = context.actor;
            const reason = context.payload.inputs.reason.trim().replace(/[\s\u0000-\u001f\u007f]+/g, ' ');
            const time = new Date().toISOString();
            const description = Array.from('override by ' + actor + ': ' + reason).slice(0, 140).join('');
            const statusContext = 'release-tester/release/' + process.env.RT_ENV;
            const {data: writtenStatus} = await github.rest.repos.createCommitStatus({...context.repo, sha: process.env.RT_TARGET,
              context: statusContext, state: 'success', description,
              target_url: process.env.GITHUB_SERVER_URL + '/' + process.env.GITHUB_REPOSITORY + '/actions/runs/' + process.env.GITHUB_RUN_ID});
            const gateDir = path.join(process.env.RUNNER_TEMP, 'release-tester-gate');
            fs.mkdirSync(gateDir);
            fs.writeFileSync(path.join(gateDir, 'proof.json'), JSON.stringify({repository: process.env.GITHUB_REPOSITORY,
              runId: process.env.GITHUB_RUN_ID, runAttempt: process.env.GITHUB_RUN_ATTEMPT, statusId: writtenStatus.id,
              targetSha: process.env.RT_TARGET, context: statusContext, state: 'success',
              producer: 'override', verdict: 'Override', actor, time}), {flag: 'wx'});
            const details = [actor, time, process.env.RT_TARGET, reason].join('\n')
              .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
            await core.summary.addHeading('Release Tester override').addRaw('<pre>' + details + '</pre>').write();
      - uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: release-tester-gate-${{ github.run_attempt }}
          path: ${{ runner.temp }}/release-tester-gate/proof.json
          if-no-files-found: error
~~~
