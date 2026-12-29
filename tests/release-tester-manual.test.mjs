import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { ownedTemp } from './helpers/owned-temp.mjs';

const require = createRequire(import.meta.url);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const reference = name => fs.readFileSync(new URL('../.agents/skills/release-tester/references/' + name, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const workflow = reference('ci-workflow.md');
const resolveBody = workflow.split('          script: |\n')[1].split('\n  test:')[0];
const resolve = new AsyncFunction('github', 'context', 'core', 'process', resolveBody);
const blocks = [...reference('ci-publish.md').matchAll(/^~~~javascript\n([\s\S]*?)^~~~/gm)];
const publish = new AsyncFunction('github', 'context', 'require', 'process',
  blocks[0][1] + '\n' + blocks[2][1] + '\nawait publishReleaseTest(github, context, {});');
const target = 'a'.repeat(40);
const config = { branches: {dev: 'dev'}, environments: {dev: {runKind: 'release'}},
  limits: {release: {maxTurns: 10, timeoutMinutes: 5}}, reviewedTargets: {dev: target}, storageMode: 'pr' };
function dispatch() {
  return {eventName: 'workflow_dispatch', ref: 'refs/heads/main', repo: {owner: 'team', repo: 'fixture'},
    payload: {repository: {private: true, full_name: 'team/fixture', default_branch: 'main'},
      inputs: {environment: 'dev', run_kind: 'release', target_sha: target}}};
}
async function resolveTarget(context, settings = config, protectedBranch = false, head = target) {
  const outputs = {};
  const github = {rest: {repos: {getBranch: async () => ({data: {protected: protectedBranch, commit: {sha: head}}})}}};
  await resolve(github, context, {setOutput: (name, value) => { outputs[name] = value; }}, {env: {RT_CONFIG: JSON.stringify(settings)}});
  return outputs.target;
}

test('private dispatch accepts only the reviewed environment head on the default workflow ref', async () => {
  assert.equal(await resolveTarget(dispatch()), target);
  for (const change of [
    ctx => { ctx.payload.repository.private = false; },
    ctx => { ctx.ref = 'refs/heads/dev'; },
    ctx => { ctx.eventName = 'workflow_run'; },
    ctx => { ctx.eventName = 'schedule'; },
    ctx => { delete ctx.payload.inputs.target_sha; },
    ctx => { ctx.payload.inputs.target_sha = 'b'.repeat(40); },
    ctx => { ctx.payload.inputs.base_sha = 'b'.repeat(40); },
    ctx => { ctx.payload.inputs.environment = 'other'; },
  ]) {
    const ctx = dispatch(); change(ctx);
    await assert.rejects(resolveTarget(ctx), /Private manual verification/);
  }
  await assert.rejects(resolveTarget(dispatch(), config, false, 'b'.repeat(40)), /branch head/);
});

test('omitting reviewedTargets still requires protected branches', async () => {
  const {reviewedTargets, ...standard} = config;
  await assert.rejects(resolveTarget(dispatch(), standard), /must be protected/);
  assert.equal(await resolveTarget(dispatch(), standard, true), target);
});

test('a passing private manual run publishes only a manual status and no case PR', async t => {
  const temp = ownedTemp(path.join(os.tmpdir(), 'release-tester-manual-'));
  t.after(() => fs.rmSync(temp, {recursive: true}));
  const folder = path.join(temp, 'release-tester-download');
  fs.mkdirSync(path.join(folder, 'cases'), {recursive: true});
  fs.writeFileSync(path.join(folder, 'cases', 'home.md'), '# home');
  fs.writeFileSync(path.join(folder, 'report.md'), 'Release test passed.');
  fs.writeFileSync(path.join(folder, 'result.json'), JSON.stringify({schemaVersion: 1, runKind: 'release',
    targetSha: target, environment: 'dev', baseSha: null, rangeExpanded: false, verdict: 'Pass',
    cases: [{id: 'home', status: 'pass', reason: null}], counts: {pass: 1, fail: 0, flaky: 0, notTested: 0, blocked: 0},
    releasedActions: [], injectedInstructionsFound: 0, caseFilesWritten: ['home.md']}));
  const statuses = [];
  const github = {rest: {repos: {createCommitStatus: async value => { statuses.push(value); return {data: {id: 7}}; }}}};
  const env = {RT_CONFIG: JSON.stringify(config), RT_ENV: 'dev', RT_BRANCH: 'dev', RT_KIND: 'release', RT_TARGET: target,
    RUNNER_TEMP: temp, RT_ARTIFACT: 'success', RT_TEST_RESULT: 'success', GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_REPOSITORY: 'team/fixture', GITHUB_RUN_ID: '12', GITHUB_RUN_ATTEMPT: '1'};
  const publicContext = dispatch(); publicContext.payload.repository.private = false;
  await assert.rejects(publish(github, publicContext, require, {env}), /Invalid private manual status target/);
  assert.equal(statuses.length, 0);
  await publish(github, dispatch(), require, {env});
  assert.equal(statuses.length, 1);
  assert.equal(statuses[0].state, 'success');
  assert.equal(statuses[0].context, 'release-tester/manual/release/dev');
  assert.equal(JSON.parse(fs.readFileSync(path.join(temp,'release-tester-gate','proof.json'))).context, statuses[0].context);
});
