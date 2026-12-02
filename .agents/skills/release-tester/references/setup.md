# Release Tester 처음 설정

처음 설정은 대상 프로젝트에 커밋할 파일을 준비하고 설정해야 할 항목을 채팅에 반환한다. 현재 브랜치의 작업 파일과 기존 설정을 보존한다. 대화형 검증과 CI 실행은 [실행 스킬](../SKILL.md)을 사용한다.

## 값 결정

1. 저장소의 배포 workflow 이름, 보호된 배포 브랜치, 설치한 스킬 위치와 이미 정의한 환경을 읽는다. 명시 요청과 커밋된 설정에 있는 값은 다시 묻지 않는다.
2. 부족한 값만 확인한다. 대상 환경과 허용 호스트, 운영 호스트, 서비스별 버전 확인 방법, 운영 태그나 브랜치, 테스트 호스트(Claude 또는 Codex), 예약과 실행 한도, 케이스 저장 방식, 역할별 로그인과 기존 E2E가 대상이다. 무인 실행에서 값이 부족하면 생성 전에 그 항목을 보고한다.
3. 자동 배포에서는 보호된 브랜치와 환경 이름을 일대일로 대응시킨다. 비공개 저장소에서 브랜치 보호를 사용하지 않으면 아래 수동 검증 방식을 선택한다. 운영 호스트와 dev/test 허용 호스트를 구분한다. 브랜치 이름에 GitHub Actions glob이나 shell 메타문자가 있으면 입력을 확인한다.
4. 아래 네 경로와 부모의 기존 파일·링크를 확인한다. 기존 파일 또는 링크가 있으면 바꾸지 않고, 충돌 경로와 생성하려던 파일 내용을 채팅에 적는다. 링크된 부모 아래에는 쓰지 않는다. 동시 변경에 대비해 새 파일은 기존 파일 교체가 일어나지 않는 방식으로 생성한다.

## 생성

| 경로 | 내용 |
| --- | --- |
| `release-tests/settings.md` | [설정 계약](settings.md#템플릿)의 기본 템플릿을 채우고 아래 CI 절을 추가 |
| `release-tests/cases/.gitkeep` | 빈 파일 |
| `.github/workflows/release-tester.yml` | [실행 workflow](ci-workflow.md)에 선택한 호스트 step과 [검증·게시 코드](ci-publish.md)를 삽입 |
| `.github/workflows/release-tester-override.yml` | [예외 승인 workflow](ci-publish.md#예외-승인-workflow)에 환경·브랜치를 반영 |

CI 절 예시. 실행하지 않는 예약과 역할 준비는 비워 두는 대신 아래 계약의 `off` 또는 준비 열 생략을 사용한다.

~~~markdown
## CI

- Host: claude
- Deploy Workflow: Deploy dev
- Schedule Full: off

### Branches

| Branch | Environment |
| --- | --- |
| dev | dev |

### Limits

| Run Kind | Max Turns | Timeout Minutes |
| --- | --- | --- |
| deploy | 50 | 20 |
| release | 100 | 40 |
| full | 150 | 60 |

## Case Storage

- Mode: pr
- Branch Prefix: release-tester/cases-

## Release Gate

- Status Context: release-tester/release/dev
- Override Workflow: release-tester-override.yml
~~~

## 템플릿 조립

- 공통 YAML을 그대로 쓰고 `@@...@@` 표시만 지시에 따라 바꾼다. `CONFIG`는 `branches`, 환경별 `environments`, `limits`, `storageMode`, `branchPrefix`, `scheduleEnvironment`, `deployWorkflow`를 담은 JSON이다. GitHub 표현식을 JSON이나 shell 코드에 직접 끼워 넣지 않는다.
- `environments[환경]`에는 `runKind`(deploy/release), `baseUrl`, `allowedHosts`, `productionHosts`, `roles`를 넣는다. `roles`는 `{ "member": 9223 }`처럼 역할별 전용 포트를 매핑한다. `limits[종류]`에는 `maxTurns`, `timeoutMinutes`를 넣는다. `branches`는 `{ "dev": "dev" }`처럼 보호된 브랜치에서 환경으로 매핑한다.
- 예약이 `off`면 `schedule` 블록 전체를 뺀다. 예약이 있으면 `scheduleEnvironment`에 대상 환경을 넣고 cron을 값으로 인용한다. `workflow_run.branches`, 두 workflow의 환경 choice, 두 workflow의 환경 매핑이 설정과 같은지 대조한다.
- 각 배포 브랜치에 설치본이 커밋되어 있어야 한다. Claude는 `.claude/skills/prj-release-tester`, Codex는 `.agents/skills/prj-release-tester`를 읽는다. 호스트 step 외의 test 권한이나 publish 구조를 수정하지 않는다.
- 모델 키는 Claude의 `ANTHROPIC_API_KEY` 또는 `CLAUDE_CODE_OAUTH_TOKEN` 중 하나, Codex의 `OPENAI_API_KEY`를 선택한다. 로그인 준비 step에는 모델 키를 넘기지 않는다. 에이전트 step에는 테스트 계정 secret을 넘기지 않는다.

## 비공개 수동 검증

Claude와 Codex의 공통 옵션이다. GitHub Free 개인·조직의 비공개 저장소에서도 쓸 수 있다. 이 방식에서는 배포를 자동으로 승인하지 않는다.

1. 저장소 쓰기 권한과 runner 접근이 신뢰된 운영자로 제한되는지 확인한다. 다른 브랜치가 자격 정보를 사용하는 workflow를 변경·실행할 수 있는 사용자도 이 신뢰 범위에 든다. 제3자가 수정할 수 있는 저장소나 runner에는 계정 세션을 연결하지 않는다.
2. 환경 브랜치에 fixture와 선택한 스킬을 먼저 커밋한다. 로그인 준비 스크립트, 스킬·프로젝트 설정, 기존 E2E까지 검토한 뒤 해당 커밋의 전체 SHA를 구한다. 기본 브랜치의 workflow에 별도 커밋으로 `RT_CONFIG.reviewedTargets`를 추가한다. 예시는 `"reviewedTargets":{"dev":"0123456789abcdef0123456789abcdef01234567"}`이다. 대상 SHA는 운영자가 승인할 때마다 이 설정에서 바꾼다.
3. 실행 workflow의 트리거는 `workflow_dispatch`만 남기고 `target_sha`를 필수로 설정한다. `Schedule Full: off`, `Mode: report-only`를 사용하고 예시의 `## Release Gate` 절을 생략한다. publish 권한은 `actions: read`, `statuses: write`만 둔다. 예외 승인 workflow는 생성 시 resolve job을 `if: ${{ false }}`로 비활성화한다.
4. 기본 브랜치에서 환경·종류·승인한 SHA로 dispatch한다. resolve는 비공개 여부, 기본 브랜치, 수동 이벤트, 고정 SHA와 입력 SHA 및 환경 브랜치 HEAD의 일치를 검사한다. checkout은 검증한 SHA를 사용한다. 결과 context는 `release-tester/manual/<종류>/<환경>`이다. PR 제안과 운영 릴리즈 게이트 연결은 자동 배포 검증에서 사용한다.

Codex의 **ChatGPT 계정 인증**을 선택하면 test job에는 조직에서 승인한 전용 비공개 Linux runner를 지정한다. runner 운영자가 신뢰하는 별도 CI 세션을 안전하게 복원하고 갱신본을 보관할 수 있어야 한다. 같은 세션을 쓰는 작업을 직렬화하고 checkout, 에이전트 도구, 로그 및 artifact에서 인증 저장소에 접근할 수 없도록 격리한다. runner 라벨만으로 이러한 조건을 보장할 수 없다. 계정 인증을 위한 runner 구성과 세션 보관 방법은 관리자와 확인한 뒤 적용한다. API 키를 사용하는 기존 Codex 템플릿과 Claude의 OAuth 설정은 각 호스트의 인증 절차를 따른다. [OpenAI의 비공개 CI 계정 인증 지침](https://learn.chatgpt.com/docs/auth/ci-cd-auth)

## 로그인 준비

각 역할의 `Login Bootstrap`을 별도 step으로 실행한다. `Cwd`는 저장소 안의 프로젝트 상대 경로다. `Browser Port`는 역할별로 고유한 1024–65535 정수다. workflow 작성 때 기대한 secret **이름**만 `secrets.NAME` 참조로 넣는다.

- 준비 명령은 격리된 임시 프로필에서 Chrome을 띄우고 `127.0.0.1:<Browser Port>`에서만 디버깅 연결을 받게 한다. Chrome 자식 프로세스에는 테스트 계정 환경변수를 전달하지 않는다.
- 브라우저의 첫 요청 전에 `RT_BOOTSTRAP_POLICY`에서 운영 호스트와 허용 호스트를 읽어 네트워크 경계를 설정한다. 예를 들어 대상 호스트를 제한하는 egress 프록시를 연결하고 직접 연결을 막는다. 리다이렉트·하위 요청·WebSocket도 같은 정책을 적용한다. 연결이 강제되고 운영 호스트가 차단된 것을 검증한 다음에만 로그인한다. 보장할 수 없으면 접속 전에 nonzero로 끝낸다.
- 로그인 준비에 성공한 신뢰된 명령만 입력 정책의 내용 그대로 `RT_BOOTSTRAP_PROOF`에 쓴다. 이 증명에는 호스트·스킴만 들어간다. workflow는 증명과 현재 정책의 일치 및 loopback 디버깅 포트를 확인한 뒤 역할 서버를 노출한다. 준비 스크립트를 처음 연결할 때 운영 호스트로 넘어가는 합성 리다이렉트·하위 요청이 첫 접속부터 차단되는지 확인한다.
- 준비 명령이 로그인 후 브라우저를 유지하며 exit 0이면 해당 포트를 확인하고 성공으로 기록한다. 실패는 해당 역할만 `not-tested(로그인 준비 실패)`로 처리한다. 사람의 OTP·OAuth 동의가 필요한 경우 CI에서 시도하지 않는다.
- 역할 MCP 서버는 `chrome-devtools-<role>`로 만들고 `--browserUrl`로 준비한 프로필에 연결한다. 역할이 없는 케이스는 기본 `chrome-devtools`의 새 격리 프로필로 실행한다. 운영 URL 패턴, 민감 헤더 가림, 사용 통계·CrUX 차단 플래그는 양쪽에 적용한다.

## 사용자에게 반환할 확인 목록

- 추가할 모델 키와 테스트 계정 secret의 이름. 로그인 준비 명령은 프로젝트가 작성하며, 연결 계약과 템플릿 예시를 안내한다.
- workflow 두 파일을 기본 브랜치에 둔다. 자동 배포는 환경 브랜치 보호를, 비공개 수동 검증은 고정 SHA를 확인한다. 사이트가 서비스별 검증용 SHA를 노출하는지 확인하고 선택한 스킬 설치본을 커밋한다.
- `Mode: pr`이면 Actions의 PR 생성 허용 여부를 확인한다. 허용되지 않으면 작업 요약 및 artifact의 케이스를 사람이 적용한다.
- 비공개 수동 검증의 완료 목록에는 수동 status 확인 방법을 적고 운영 게이트 연결과 예외 승인 안내는 생략한다.
- 자동 배포 CI를 선택한 경우 운영 릴리즈에 `release-tester/release/<environment>`를 연결한다. 전용 App만 그 context를 게시한다면 branch protection에서 필수 status와 기대 App을 함께 선택할 수 있다. 동일한 Actions 발급 주체를 다른 workflow도 쓰는 경우에는 운영 배포 workflow에 아래 출처 확인을 넣는다. `TARGET_SHA`에는 실제 운영으로 올릴 40자리 SHA를 신뢰할 수 있는 앞 단계에서 넘긴다. 배포·full status는 릴리즈 차단에 쓰지 않는다.

~~~bash
node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {TARGET_SHA: target, GITHUB_REPOSITORY: repo, GITHUB_SERVER_URL: server, RUNNER_TEMP: temp} = process.env;
const context = 'release-tester/release/dev';
const requireThat = (ok, message) => { if (!ok) throw new Error(message); };
requireThat(/^[0-9a-f]{40}$/.test(target ?? ''), 'Invalid production target SHA');
const gh = args => execFileSync('gh', args, {encoding: 'utf8'});
const api = (endpoint, ...args) => JSON.parse(gh(['api', ...args, 'repos/' + repo + endpoint]));
const statuses = api('/commits/' + target + '/statuses?per_page=100', '--paginate', '--slurp').flat();
const status = statuses.find(item => item.context?.toLowerCase() === context);
requireThat(status?.state === 'success' && status.creator?.login === 'github-actions[bot]',
  'Latest release status is missing, unsuccessful, or from another issuer');
const prefix = server + '/' + repo + '/actions/runs/';
const runId = status.target_url?.startsWith(prefix) && status.target_url.slice(prefix.length);
requireThat(/^[1-9][0-9]*$/.test(runId), 'Unexpected status producer URL');
const run = api('/actions/runs/' + runId);
requireThat(run.repository?.full_name === repo && run.head_branch === api('').default_branch &&
  run.status === 'completed' && run.conclusion === 'success', 'Untrusted or incomplete release producer run');
const isTest = run.path === '.github/workflows/release-tester.yml' &&
  ['workflow_run', 'workflow_dispatch', 'schedule'].includes(run.event);
const isOverride = run.path === '.github/workflows/release-tester-override.yml' && run.event === 'workflow_dispatch';
requireThat(isTest || isOverride, 'Unexpected release producer workflow');
const workflow = isTest ? 'release-tester.yml' : 'release-tester-override.yml';
requireThat(api('/actions/workflows/' + workflow).id === run.workflow_id &&
  Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0, 'Unknown release workflow or attempt');
const dir = fs.mkdtempSync(path.join(temp, 'release-tester-gate-'));
gh(['run', 'download', runId, '--repo', repo, '--name', 'release-tester-gate-' + run.run_attempt, '--dir', dir]);
const file = path.join(dir, 'proof.json');
const info = fs.lstatSync(file);
requireThat(info.isFile() && !info.isSymbolicLink() && info.size < 8192, 'Invalid release proof file');
const proof = JSON.parse(fs.readFileSync(file, 'utf8'));
requireThat(proof.repository === repo && proof.runId === runId && proof.runAttempt === String(run.run_attempt) &&
  proof.statusId === status.id && proof.targetSha === target && proof.context === context &&
  proof.state === 'success' && proof.producer === (isTest ? 'test' : 'override') &&
  proof.verdict === (isTest ? 'Pass' : 'Override'), 'Status proof does not match this release');
NODE
~~~

- 위 예시는 `shell: bash`, Node.js, GitHub CLI, `GH_TOKEN`과 `actions: read`, `contents: read`, `statuses: read`를 사용한다. 발급자 필드가 있는 개별 commit status API의 최신 항목을 읽는다. artifact는 신뢰된 실행의 증명이며 게시한 status의 고유 ID와 대상 SHA까지 대조한다. 증명 만료·조회 오류도 차단한다. 예외 승인은 저장소 쓰기 권한이 있는 사람이 실행할 수 있으며 대상 SHA와 사유가 남는다.
- 처음 설정은 저장소 설정이나 기존 workflow를 수정하지 않는다. 작성한 파일, 충돌, 채우지 못한 설정을 알려 준다.
