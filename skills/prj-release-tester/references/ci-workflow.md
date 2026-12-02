# CI 실행 workflow

공통 YAML의 `@@...@@`를 [처음 설정](setup.md#템플릿-조립)에 따라 채운다. `@@HOST_STEP@@`에는 선택한 호스트의 블록만 쓴다. `@@ROLE_STEPS@@`에는 준비가 있는 환경·역할의 step만 복제한다. 역할이 없으면 이 줄을 지운다. 다른 `@@...@@`는 아래 템플릿과 [게시 코드](ci-publish.md)의 해당 블록으로 채운다. 실행·게시 스크립트는 신뢰된 workflow에 인라인으로 둔다.

## 공통 YAML

~~~yaml
name: Release Tester
on:
  workflow_run:
    workflows: ["@@DEPLOY_WORKFLOW@@"]
    types: [completed]
    branches: @@BRANCH_ARRAY@@
  workflow_dispatch:
    inputs:
      run_kind:
        type: choice
        options: [deploy, release, full]
        required: true
      environment:
        type: choice
        options: @@ENVIRONMENT_ARRAY@@
        required: true
      target_sha:
        type: string
      base_sha:
        type: string
  # @@SCHEDULE@@
permissions: {}
env:
  RT_CONFIG: |
    @@CONFIG_JSON@@

jobs:
  resolve:
    if: >-
      ${{ github.ref == format('refs/heads/{0}', github.event.repository.default_branch) &&
          (github.event_name != 'workflow_run' ||
           (github.event.workflow_run.conclusion == 'success' &&
            github.event.workflow_run.head_repository.full_name == github.repository)) }}
    runs-on: ubuntu-24.04
    permissions:
      actions: read
      contents: read
    outputs:
      environment: ${{ steps.resolve.outputs.environment }}
      branch: ${{ steps.resolve.outputs.branch }}
      target: ${{ steps.resolve.outputs.target }}
      base: ${{ steps.resolve.outputs.base }}
      kind: ${{ steps.resolve.outputs.kind }}
      turns: ${{ steps.resolve.outputs.turns }}
      minutes: ${{ steps.resolve.outputs.minutes }}
    steps:
      - uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd # v8.0.0
        id: resolve
        with:
          script: |
            const config = JSON.parse(process.env.RT_CONFIG);
            const sha = /^[0-9a-f]{40}$/;
            const id = /^[a-z0-9][a-z0-9-]{0,31}$/;
            const ref = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
            const upstream = context.payload.workflow_run;
            const inputs = context.payload.inputs ?? {};
            const repository = context.payload.repository?.full_name;
            const deployEvents = new Set(['push', 'workflow_dispatch', 'schedule', 'repository_dispatch',
              'workflow_run', 'deployment', 'deployment_status']);
            const branches = Object.entries(config.branches);
            // An explicit dispatch input alone cannot authorize an unprotected checkout.
            const pinned = Object.hasOwn(config, 'reviewedTargets');
            if (pinned && (context.payload.repository?.private !== true || context.eventName !== 'workflow_dispatch' ||
                context.ref !== 'refs/heads/' + context.payload.repository.default_branch ||
                !config.reviewedTargets || typeof config.reviewedTargets !== 'object' ||
                !Object.hasOwn(config.reviewedTargets, inputs.environment) || !sha.test(inputs.target_sha ?? '') ||
                inputs.target_sha !== config.reviewedTargets[inputs.environment] || inputs.base_sha)) {
              throw new Error('Private manual verification requires the configured exact SHA and default-branch dispatch');
            }
            let branch, environment, kind, target, base = '';
            if (context.eventName === 'workflow_run') {
              if (upstream?.head_repository?.full_name !== repository || !deployEvents.has(upstream.event) ||
                  upstream.conclusion !== 'success' || upstream.name !== config.deployWorkflow) {
                throw new Error('Untrusted deployment event');
              }
              branch = upstream.head_branch;
              environment = Object.hasOwn(config.branches, branch) && config.branches[branch];
              kind = config.environments[environment]?.runKind;
              target = upstream.head_sha;
            } else if (context.eventName === 'schedule') {
              environment = config.scheduleEnvironment;
              branch = branches.find(([, env]) => env === environment)?.[0];
              kind = 'full';
            } else if (context.eventName === 'workflow_dispatch') {
              environment = inputs.environment;
              branch = branches.find(([, env]) => env === environment)?.[0];
              kind = inputs.run_kind;
              target = inputs.target_sha || undefined;
              if (kind === 'deploy') base = inputs.base_sha || '';
            } else {
              throw new Error('Unsupported event');
            }
            if (!branch || !ref.test(branch) || branch.includes('..') || !id.test(environment ?? '') ||
                !Object.hasOwn(config.environments, environment) || !['deploy', 'release', 'full'].includes(kind) ||
                (target !== undefined && !sha.test(target)) || (base && !sha.test(base))) {
              throw new Error('Invalid release tester invocation');
            }
            const policy = config.limits[kind];
            if (!Number.isInteger(policy?.maxTurns) || policy.maxTurns < 1 || policy.maxTurns > 500 ||
                !Number.isInteger(policy.timeoutMinutes) || policy.timeoutMinutes < 1 || policy.timeoutMinutes > 180) {
              throw new Error('Invalid run limit');
            }
            const {data: trusted} = await github.rest.repos.getBranch({...context.repo, branch});
            if (pinned ? target !== trusted.commit.sha : !trusted.protected) {
              throw new Error(pinned ? 'Reviewed SHA must match the environment branch head' : 'Deployment branch must be protected');
            }
            const head = trusted.commit.sha;
            target ??= head;
            if (!sha.test(target)) throw new Error('Invalid target commit');
            if (target !== head) {
              const {data: comparison} = await github.rest.repos.compareCommitsWithBasehead({
                ...context.repo, basehead: target + '...' + head, per_page: 1,
              });
              if (comparison.status !== 'ahead') throw new Error('Target must belong to the protected environment branch');
            }
            const historicalManual = !upstream && target !== head;
            if (!pinned && (historicalManual || (kind === 'deploy' && !base))) {
              let deployed = [];
              let historicalVerified = false;
              try {
                let workflowId = upstream?.workflow_id;
                if (!workflowId) {
                  const workflows = await github.paginate(github.rest.actions.listRepoWorkflows, {...context.repo, per_page: 100});
                  const matches = workflows.filter(workflow => workflow.name === config.deployWorkflow);
                  if (matches.length !== 1) throw new Error('Deployment workflow name is not unique');
                  workflowId = matches[0].id;
                }
                if (historicalManual) {
                  const {data: history} = await github.rest.actions.listWorkflowRuns({...context.repo,
                    workflow_id: workflowId, branch, head_sha: target, status: 'success', per_page: 100});
                  deployed.push(...history.workflow_runs.filter(run => run.head_sha === target && run.head_branch === branch &&
                    run.head_repository?.full_name === repository && run.conclusion === 'success' && deployEvents.has(run.event)));
                  if (!deployed.length) throw new Error('Selected historical SHA has no verified successful deployment');
                  historicalVerified = true;
                }
                let pages = 0;
                if (kind === 'deploy' && !base) for await (const page of github.paginate.iterator(github.rest.actions.listWorkflowRuns, {
                  ...context.repo, workflow_id: workflowId, branch, status: 'success', per_page: 100,
                })) {
                  deployed.push(...page.data.filter(run => run.conclusion === 'success' &&
                    run.head_repository?.full_name === repository && run.head_branch === branch &&
                    deployEvents.has(run.event) && sha.test(run.head_sha)));
                  if (++pages === 4 || page.data.length < 100) break;
                }
              } catch {
                if (historicalManual && !historicalVerified) throw new Error('Cannot verify a successful deployment of the selected historical SHA');
                deployed = deployed.filter(run => run.head_sha === target);
                core.warning('Previous successful deployment unavailable; the tester will determine the wider range');
              }
              deployed.sort((a, b) => b.run_number - a.run_number);
              const matching = deployed.find(run => run.head_sha === target);
              if (historicalManual && !matching) throw new Error('Selected historical SHA has no verified successful deployment on this branch');
              if (kind === 'deploy' && !base) {
                const boundary = upstream?.run_number ?? matching?.run_number ?? Infinity;
                base = deployed.find(run => run.run_number < boundary && run.head_sha !== target)?.head_sha ?? '';
              }
            }
            for (const [key, value] of Object.entries({
              environment, branch, kind, target, base, turns: policy.maxTurns, minutes: policy.timeoutMinutes,
            })) core.setOutput(key, value);

  test:
    needs: resolve
    runs-on: ubuntu-24.04
    timeout-minutes: ${{ fromJSON(needs.resolve.outputs.minutes) }}
    concurrency:
      group: release-tester-${{ needs.resolve.outputs.environment }}
      cancel-in-progress: false
    permissions:
      contents: read
      pull-requests: read
    env:
      RT_ENV: ${{ needs.resolve.outputs.environment }}
      RT_KIND: ${{ needs.resolve.outputs.kind }}
      RT_TARGET: ${{ needs.resolve.outputs.target }}
      RT_BASE: ${{ needs.resolve.outputs.base }}
    steps:
      - uses: actions/checkout@08eba0b27e820071cde6df949e0beb9ba4906955 # v4.3.0
        with:
          ref: ${{ needs.resolve.outputs.target }}
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: '24.11.1'
      - name: Prepare release tester directories
        shell: bash
        run: |
          node <<'NODE'
          const fs = require('node:fs');
          const config = JSON.parse(process.env.RT_CONFIG);
          const expected = config.environments[process.env.RT_ENV];
          const settings = fs.readFileSync('release-tests/settings.md', 'utf8');
          const sections = settings.split(/^## /m);
          const section = name => {
            const matches = sections.filter(text => text.split(/\r?\n/, 1)[0].trim() === name);
            if (matches.length !== 1) throw new Error('Missing or duplicate ' + name + ' section');
            return matches[0].split(/\r?\n/).slice(1);
          };
          const row = section('Environments').filter(line => line.trim().startsWith('|'))
            .map(line => line.trim().split('|').slice(1, -1).map(cell => cell.trim()))
            .filter(cells => cells[0] === process.env.RT_ENV);
          const canonicalHosts = list => [...list].map(host => host.toLowerCase().replace(/\.$/, '')).sort();
          const sameHosts = (left, right) => JSON.stringify(canonicalHosts(left)) === JSON.stringify(canonicalHosts(right));
          const production = section('Production Hosts').map(line => /^\s*-\s+([^ ]+)\s*$/.exec(line)?.[1]).filter(Boolean);
          if (row.length !== 1 || row[0].length !== 4 || row[0][1] !== expected.baseUrl ||
              row[0][3] !== expected.runKind || !sameHosts(row[0][2].split(',').map(host => host.trim()), expected.allowedHosts) ||
              !sameHosts(production, expected.productionHosts)) {
            throw new Error('Target settings do not match the trusted workflow environment or production hosts');
          }
          NODE
          mkdir "$RUNNER_TEMP/release-tester" release-tester-out
          node <<'NODE'
          const fs = require('node:fs');
          const path = require('node:path');
          const policy = JSON.parse(process.env.RT_CONFIG).environments[process.env.RT_ENV];
          fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'release-tester', 'bootstrap-policy.json'),
            JSON.stringify({allowedHosts: policy.allowedHosts, productionHosts: policy.productionHosts,
              schemes: ['http', 'https', 'ws', 'wss']}), {flag: 'wx'});
          NODE
      # @@ROLE_STEPS@@
      - name: Prepare trusted MCP configuration and prompt
        id: prepare
        shell: bash
        run: |
          node <<'NODE'
          const fs = require('node:fs');
          const path = require('node:path');
          const [kind, environment, target, base] = ['RT_KIND', 'RT_ENV', 'RT_TARGET', 'RT_BASE'].map(key => process.env[key]);
          const policy = JSON.parse(process.env.RT_CONFIG).environments[environment];
          const work = path.join(process.env.RUNNER_TEMP, 'release-tester');
          const output = process.env.GITHUB_WORKSPACE + '/release-tester-out';
          if (!Array.isArray(policy.productionHosts) || !policy.productionHosts.length ||
              !policy.productionHosts.every(host => typeof host === 'string' && /^(?:\*\.)?[a-z0-9.-]+$/.test(host))) {
            throw new Error('Missing or invalid production hosts');
          }
          const patterns = policy.productionHosts.flatMap(value => {
            const host = value.replace(/\.$/, '');
            return ['http', 'https', 'ws', 'wss'].flatMap(scheme => [host, host + '.'].map(name =>
              '--blockedUrlPattern=' + scheme + '://' + name + ':*/*'));
          });
          const flags = ['-y', 'chrome-devtools-mcp@1.14.0', '--redactNetworkHeaders',
            '--no-usage-statistics', '--no-performance-crux', ...patterns];
          const servers = { 'chrome-devtools': {command: 'npx', args: [...flags, '--headless', '--isolated']} };
          const roles = [];
          for (const [role, port] of Object.entries(policy.roles ?? {})) {
            if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(role) || !Number.isInteger(port) || port < 1024 || port > 65535) {
              throw new Error('Invalid role browser configuration');
            }
            if (!fs.existsSync(path.join(work, 'role-' + role))) {
              roles.push(role + ': login bootstrap failed');
              continue;
            }
            const name = 'chrome-devtools-' + role;
            servers[name] = {command: 'npx', args: [...flags, '--browserUrl=http://127.0.0.1:' + port]};
            roles.push(role + ': isolated bootstrap succeeded, use only ' + name);
          }
          const prompt = [
            '@@SKILL_INVOCATION@@',
            'Unattended CI release tester. Run kind: ' + kind + '; environment: ' + environment + '.',
            'Target SHA: ' + target + (base ? '; base SHA: ' + base : '') + '.',
            'Write the CI output contract to ' + output + '.',
            'Operator statement: the default Chrome DevTools server uses a fresh isolated headless profile.',
            'Sensitive headers are redacted, configured production hosts are blocked on every port, and usage statistics and CrUX are off.',
            ...roles,
          ].join('\n');
          fs.writeFileSync(path.join(work, 'mcp.json'), JSON.stringify({mcpServers: servers}));
          const codexHome = path.join(work, 'codex-home');
          fs.mkdirSync(codexHome);
          const codexConfig = ['approval_policy = "never"', '[sandbox_workspace_write]', 'network_access = true'];
          const browserTools = [
            'list_pages', 'new_page', 'close_page', 'select_page', 'navigate_page',
            'take_snapshot', 'click', 'fill', 'fill_form', 'press_key', 'handle_dialog', 'upload_file',
            'take_screenshot', 'list_console_messages', 'list_network_requests', 'get_network_request',
            'lighthouse_audit', 'performance_start_trace', 'performance_stop_trace', 'performance_analyze_insight',
          ];
          for (const [name, server] of Object.entries(servers)) {
            codexConfig.push('[mcp_servers.' + JSON.stringify(name) + ']',
              'command = ' + JSON.stringify(server.command), 'args = ' + JSON.stringify(server.args),
              'enabled_tools = ' + JSON.stringify(browserTools), 'default_tools_approval_mode = "approve"');
          }
          fs.writeFileSync(path.join(codexHome, 'config.toml'), codexConfig.join('\n') + '\n', {mode: 0o600, flag: 'wx'});
          const delimiter = 'RT_PROMPT_END';
          fs.appendFileSync(process.env.GITHUB_OUTPUT,
            'prompt<<' + delimiter + '\n' + prompt + '\n' + delimiter + '\n' +
            'claude_tools=' + Object.keys(servers).map(name => 'mcp__' + name + '__*').join(',') + '\n');
          NODE
      # @@HOST_STEP@@
      - name: Collect sanitized release tester output
        id: collect
        if: always()
        shell: bash
        run: |
          node <<'NODE'
          // @@VALIDATION_CODE@@
          // @@COLLECTOR_CODE@@
          NODE
      - name: Upload release test evidence
        if: ${{ always() && steps.collect.outcome == 'success' }}
        uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: release-tester-output-${{ github.run_attempt }}
          path: ${{ runner.temp }}/release-tester-artifact
          if-no-files-found: warn

  publish:
    needs: [resolve, test]
    if: ${{ always() && needs.resolve.result == 'success' }}
    runs-on: ubuntu-24.04
    permissions:
      actions: read
      contents: write
      pull-requests: write
      statuses: write
    env:
      RT_ENV: ${{ needs.resolve.outputs.environment }}
      RT_BRANCH: ${{ needs.resolve.outputs.branch }}
      RT_KIND: ${{ needs.resolve.outputs.kind }}
      RT_TARGET: ${{ needs.resolve.outputs.target }}
      RT_TEST_RESULT: ${{ needs.test.result }}
    steps:
      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0
        id: artifact
        continue-on-error: true
        with:
          name: release-tester-output-${{ github.run_attempt }}
          path: ${{ runner.temp }}/release-tester-download
      - uses: actions/github-script@ed597411d8f924073f98dfc5c65a23a2325f34cd # v8.0.0
        env:
          RT_ARTIFACT: ${{ steps.artifact.outcome }}
        with:
          script: |
            // @@VALIDATION_CODE@@
            // @@PUBLISH_CODE@@
            await publishReleaseTest(github, context, core);
      - uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2
        with:
          name: release-tester-gate-${{ github.run_attempt }}
          path: ${{ runner.temp }}/release-tester-gate/proof.json
          if-no-files-found: error
~~~

## 역할 준비 step

`@@ENVIRONMENT@@`, `@@ROLE@@`, `@@PORT@@`를 현재 환경·역할의 값으로 바꾼다. `@@CWD@@`는 검증한 프로젝트 상대 경로이며 `@@BOOTSTRAP@@`은 그 프로젝트가 관리하는 준비 명령이다. 예시 계정 변수도 실제 secret 이름으로 바꾼다. 필요한 secret이 여럿이면 `env`에 선언한 이름마다 `test -n` 조건을 추가한다. 쉘 이름과 명령은 설정에서 확인해 정적인 workflow 본문으로 작성한다.

~~~yaml
      - name: Bootstrap login for @@ROLE@@
        if: ${{ needs.resolve.outputs.environment == '@@ENVIRONMENT@@' }}
        shell: bash
        working-directory: "@@CWD@@"
        env:
          MEMBER_TEST_PASSWORD: ${{ secrets.MEMBER_TEST_PASSWORD }}
        run: |
          export RT_BOOTSTRAP_POLICY="$RUNNER_TEMP/release-tester/bootstrap-policy.json"
          export RT_BOOTSTRAP_PROOF="$RUNNER_TEMP/release-tester/bootstrap-proof-@@ROLE@@"
          if test -n "$MEMBER_TEST_PASSWORD" &&
             test -f "$RT_BOOTSTRAP_POLICY" &&
             (@@BOOTSTRAP@@) >/dev/null 2>&1 &&
             test -f "$RT_BOOTSTRAP_PROOF" &&
             test ! -L "$RT_BOOTSTRAP_PROOF" &&
             cmp -s "$RT_BOOTSTRAP_POLICY" "$RT_BOOTSTRAP_PROOF" &&
             curl -q --noproxy '*' --fail --silent --max-time 5 \
               'http://127.0.0.1:@@PORT@@/json/version' >/dev/null; then
            touch "$RUNNER_TEMP/release-tester/role-@@ROLE@@"
          fi
~~~

## 예약 실행

예약을 사용하면 `# @@SCHEDULE@@` 줄을 아래 블록으로 바꾼다. `@@CRON@@`은 설정의 UTC 일정을 그대로 인용한다. `scheduleEnvironment`는 설정의 대상 환경과 같아야 한다.

~~~text
  schedule:
    - cron: '@@CRON@@'
~~~

## Claude Code step

`@@SKILL_INVOCATION@@`을 `/prj-release-tester`로 바꾼다. OAuth를 사용하면 `anthropic_api_key` 대신 `claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}`을 넣는다. `allowed_bots`에는 배포에 쓰는 확인된 bot 이름만 둔다. 브랜치를 보호하고 workflow의 이벤트 확인을 유지한다.

~~~yaml
      - name: Run Claude Code release test
        uses: anthropics/claude-code-action@b316733c35db57a22f891345e735bf74e2ed4ac8 # v1.0.291
        env:
          CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1'
        with:
          anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}
          github_token: ${{ github.token }}
          allowed_bots: 'github-actions[bot]'
          prompt: ${{ steps.prepare.outputs.prompt }}
          claude_args: >-
            --max-turns ${{ needs.resolve.outputs.turns }}
            --mcp-config ${{ runner.temp }}/release-tester/mcp.json
            --allowedTools Skill,Read,Glob,Grep,Write,Edit,Bash,${{ steps.prepare.outputs.claude_tools }}
~~~

## Codex step

`@@SKILL_INVOCATION@@`을 `$prj-release-tester`로 바꾼다. 이 호출과 실행 정보를 함께 `prompt`로 전달한다. 로컬 Codex CLI 0.172.0에서 설치된 스킬 본문이 첫 모델 요청에 포함되는 것을 확인했다.

~~~yaml
      - name: Run Codex release test
        uses: openai/codex-action@306c6a196a99dcc6582530c396a19d2672d5e9ec # v1.14
        env:
          CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1'
        with:
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}
          codex-version: '0.172.0'
          prompt: ${{ steps.prepare.outputs.prompt }}
          sandbox: workspace-write
          safety-strategy: drop-sudo
          allow-bots: 'true'
          codex-home: ${{ runner.temp }}/release-tester/codex-home
          codex-args: '["--ephemeral"]'
~~~
