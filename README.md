# Project Memory Starter Kit

Codex·Claude Code용 스킬 15개를 제공합니다. 프로젝트 작업을 로컬 `.memory`에 기록하거나 프론트엔드·백엔드 구현 스킬을 독립적으로 호출할 수 있습니다. 설치 전후의 스킬은 `prj-skill-audit`로 요청해 검사할 수 있습니다.

## 설치

Node.js와 npx가 필요합니다. 이 저장소의 설치 회귀 검사에는 Node.js 22.20 이상과 skills CLI 1.7.4를 사용합니다.

~~~sh
npx skills@latest add june95/prj-memory-skills
~~~

설치할 스킬과 에이전트를 선택합니다. 기본 설치 위치는 현재 프로젝트입니다. 사용자 전역에 설치하려면 `-g`를 붙입니다. 저장소가 `june95/grill-us`에서 `june95/prj-memory-skills`로 이전했습니다.

| 공개 스킬 | 사용할 때 |
| :--- | :--- |
| [prj-grill-me](.agents/skills/grill-me/SKILL.md) | 중요한 설계 선택을 한 질문씩 확정 |
| [prj-memory-intake](.agents/skills/memory-intake/SKILL.md) | 명확한 수정·버그·이슈 등록 |
| [prj-memory-plan](.agents/skills/memory-plan/SKILL.md) | Plan·Phase·Task 청사진 작성 |
| [prj-memory-execute](.agents/skills/memory-execute/SKILL.md) | 현재 Task 또는 지정 단계 실행·검증·완료 |
| [prj-memory-review](.agents/skills/memory-review/SKILL.md) | 파일·diff·commit·Task 독립 무쓰기 리뷰 |
| [prj-memory-explain](.agents/skills/memory-explain/SKILL.md) | 결정·계획·진행·완료 설명 |
| [prj-memory-tidy](.agents/skills/memory-tidy/SKILL.md) | 쌓인 `.memory` 무쓰기 점검과 승인한 항목만 정리 |
| [prj-memory-wiki](.agents/skills/memory-wiki/SKILL.md) | 명시 문서 수집·출처 기반 질의 |
| [prj-page-capture](.agents/skills/page-capture/SKILL.md) | 기존 호스트 도구로 PNG·JSON 증거 캡처 |
| [prj-visualize](.agents/skills/visualize/SKILL.md) | 명시 HTML 시각화 생성 |
| [prj-frontend-implementation](.agents/skills/frontend-implementation/SKILL.md) | 화면·컴포넌트·클라이언트 상호작용 구현 |
| [prj-backend-implementation](.agents/skills/backend-implementation/SKILL.md) | 서버 동작·API·데이터 처리 구현 |
| [prj-tester](.agents/skills/tester/SKILL.md) | 작업 변경이나 지정 PR·커밋에 맞춰 정적·API·UI 검사와 필요한 회귀 테스트 수행 |
| [prj-release-tester](.agents/skills/release-tester/SKILL.md) | 운영 릴리즈 전에 배포된 dev/test 환경의 변경 케이스를 만들고 Chrome DevTools로 검증 |
| [prj-skill-audit](.agents/skills/skill-audit/SKILL.md) | 로컬 폴더·공개 GitHub·설치본의 스킬을 요청할 때 검사해 위험과 확인하지 못한 범위를 보고 |

~~~sh
npx skills@latest add june95/prj-memory-skills --skill prj-memory-explain -a codex
npx skills@latest add june95/prj-memory-skills --skill prj-memory-explain -a claude-code
~~~

Codex에서는 `$prj-memory-explain`, Claude Code에서는 `/prj-memory-explain`처럼 요청합니다. 각 스킬은 필요한 참고 문서를 포함합니다. 프로젝트 메모리 작업은 대상 프로젝트의 `.memory`에 기록합니다.

[설치 안내](docs/skills-installation.md)에서 목록 확인, 업데이트, 제거와 기존 플러그인 전환 방법을 확인할 수 있습니다. 2026-12-12에는 공개 스킬 14개 중 `prj-release-tester`를 제외한 13개를 전역에 설치하고 배포본과 대조했습니다. [검증 범위](docs/skills-installation.md#검증-범위)에 설치 결과와 한계를 정리했습니다. 이전 시험은 [호스트 호출 기록](docs/skills-compatibility.md)과 [플러그인 호환성 기록](docs/plugin-compatibility.md)을 참고하세요.

## 구현 스킬 단독 사용

대상 저장소에서 필요한 스킬을 선택해 설치한 뒤 작업을 요청합니다. Codex는 `$prj-frontend-implementation 목록의 빈 상태를 구현하고 검증해 줘`, Claude Code는 `/prj-backend-implementation 잘못된 요청 본문에 400을 반환하도록 구현하고 검증해 줘`처럼 호출합니다. Task 경로 없이 작업을 시작할 수 있습니다. 스킬은 요청한 파일을 변경하고 검증 결과와 한계를 채팅에 반환합니다. 단독 호출은 기존 `.memory`를 보존합니다.

등록된 Task를 실행할 때는 `prj-memory-execute`의 구현 단계가 변경 범위에 맞는 지침을 고릅니다. 화면과 API가 함께 바뀌면 두 지침을 적용하고 결과를 하나의 `implementation.md`에 남깁니다. `prj-memory-execute`를 단독 설치해도 두 지침을 번들 문서로 읽을 수 있습니다.

[구현을 나눌 때](.agents/skills/memory-execute/references/implementation.md#implementation-delegation)는 첫 호출 전에 각 작업자가 맡은 경로와 상태 확인 방법을 Task에 남깁니다. 중단되면 [종료와 실제 변경을 확인](.agents/skills/memory-execute/references/resume.md#구현-작업자-재개)할 때까지 같은 일을 다시 맡기지 않습니다. 보고를 마치고 점유 표시를 모두 지워야 완료하거나 인계할 수 있습니다.

각 지침을 작성할 때 참고한 원문과 UI 검증 중 사용하는 선택 도구는 [참고 출처](#참고-출처)에서 확인할 수 있습니다.

## 독립 테스터 사용

`$prj-tester 현재 변경의 API 오류 응답을 검증해 줘`처럼 요청합니다. 기본 대상은 staged·unstaged 변경과 관련 신규 파일이며 PR·커밋을 지정할 수도 있습니다. 중요한 검증 공백이 있으면 회귀 테스트를 추가하고, 실행 결과와 미검증 범위를 채팅에 반환합니다. 단독 검증은 `.memory` 없이 사용할 수 있습니다.

등록된 Task는 `$prj-memory-execute --stage test`처럼 요청합니다. `prj-memory-execute`만 설치해도 번들 테스터 지침으로 Task 범위와 완료 조건을 검증하고 결과를 `test.md`에 기록합니다. 새 테스트로 기존 리뷰 근거가 달라지면 재검토가 필요한 범위를 기록합니다.

다운로드는 실제 사용자 동작으로 시작해 완료된 파일의 존재·크기·SHA256을 확인합니다. API나 DevTools로 응답을 직접 받은 경우는 우회 관측으로 기록합니다. 다운로드 동작의 판정 근거는 실제 사용자 동작으로 저장된 파일입니다. 화면 일부만 관측했다면 확인 범위와 남은 범위를 적고, 필수 범위 중 확인하지 못한 조건은 `미실행`으로 기록합니다. 관측한 실패는 `fail`로 남깁니다. Windows에서는 기록의 UTF-8 인코딩과 파일 경로 인자를 확인합니다. [검증 선택](.agents/skills/tester/SKILL.md#검증-선택) · [검증 공백과 결과](.agents/skills/tester/SKILL.md#검증-공백과-결과)

## 스킬 검사

`$prj-skill-audit 이 로컬 폴더를 설치 전에 검사해 줘`처럼 요청합니다. 로컬 폴더, 공개 GitHub 저장소의 고정 커밋, 프로젝트·전역 설치본을 검사하며 Windows 실행 흔적은 명시 요청한 때만 읽습니다. 설치만으로 검사가 시작되지 않고, 통과가 안전 보증은 아닙니다. 검사기는 실행 코드이므로 처음 실행하기 전에 [설치 안내의 지문 대조](docs/skills-installation.md#첫-실행-전-지문-대조)를 확인하세요.

## 배포 환경 검증

### 프로젝트별 로컬 설치

검증할 프로젝트의 루트에서 PowerShell을 엽니다. 아래 예시 경로를 `prj-memory-skills`를 내려받은 로컬 폴더로 바꾸고 사용할 호스트의 명령 한 줄을 실행합니다.

~~~powershell
# Claude Code
npx.cmd skills@latest add "D:/src/prj-memory-skills" --skill prj-release-tester -a claude-code --copy -y
# Codex
npx.cmd skills@latest add "D:/src/prj-memory-skills" --skill prj-release-tester -a codex --copy -y
~~~

CI도 사용할 프로젝트는 같은 디렉터리에서 [GitHub Actions 처음 설정](#github-actions-처음-설정)을 실행하고, 생성 파일과 스킬 설치본을 함께 커밋합니다. 로컬에서만 검증할 때는 [설정 템플릿](.agents/skills/release-tester/references/settings.md#템플릿)을 따라 `release-tests/settings.md`에 dev/test URL, 운영 호스트, 배포 커밋 확인 방법과 운영 릴리즈 기준을 적고 커밋합니다.

### 로컬 검증 실행

호스트에 Chrome DevTools MCP를 연결한 뒤 대상 환경과 커밋을 지정합니다.

~~~text
/prj-release-tester release 실행, 환경은 test, 대상 커밋 c0a8cf0
$prj-release-tester release 실행, 환경은 test, 대상 커밋 c0a8cf0
~~~

첫 줄은 Claude Code, 둘째 줄은 Codex 예시입니다. `deploy`는 배포 변경 범위와 smoke 케이스, `release`는 마지막 운영 릴리즈 이후 변경과 smoke·core 케이스를 검증합니다. `full`은 저장된 케이스 전체와 설정된 기존 E2E를 실행합니다. 환경이 대상 SHA를 서빙하는지 확인한 뒤 Markdown 케이스를 `release-tests/cases/`에 작성하거나 골라 실행하고 결과를 채팅으로 돌려줍니다. DevTools 연결이나 배포 버전 확인이 실패하면 `Blocked`입니다.

- `--isolated`를 명시해 실행 전용 프로필을 사용합니다. `--autoConnect`, `--browserUrl`, `--wsEndpoint`로 기존 브라우저에 연결하는 옵션과 함께 쓰지 않습니다. 이미 격리한 브라우저를 따로 연결하는 경우 이번 실행의 프롬프트나 사용자 답변에 그 사실을 밝힙니다.
- `--redactNetworkHeaders`로 민감 헤더 가림을 켭니다. `--blockedUrlPattern`에는 운영 호스트마다 모든 포트를 덮는 패턴을 넣습니다. 예를 들어 `--blockedUrlPattern=*://prod.example.com:*/*`는 같은 호스트의 기본 포트와 명시 포트를 모두 포함합니다. 성능 측정에는 `--no-performance-crux`로 URL 전송을 끕니다.
- 로그인 역할은 실행 전용 브라우저에서 사용자가 직접 로그인합니다. 로그인할 수 없으면 역할 케이스는 `Not-tested`입니다. 역할 화면의 Lighthouse 접근성 감사도 생략합니다. 해당 점검에 `Threshold`를 두면 관련 케이스가 `Not-tested`이므로, 필요하면 접근성 `Threshold`를 해제하거나 릴리즈 예외 승인을 받습니다.

[실행 절차](.agents/skills/release-tester/references/run.md)와 [호스트별 확인 결과](docs/skills-compatibility.md#2026-12-01-prj-release-tester-로컬-검증)를 참고합니다.

### GitHub Actions 처음 설정

대상 저장소에서 `/prj-release-tester 처음 설정, 호스트는 Claude Code` 또는 `$prj-release-tester 처음 설정, 호스트는 Codex`로 요청합니다. 배포 workflow 이름, 환경별 보호 브랜치, 운영 호스트, 버전 확인 방법, 실행 한도와 예약 여부를 지정합니다.

처음 설정은 `release-tests/settings.md`, `release-tests/cases/.gitkeep`, `.github/workflows/release-tester.yml`, `.github/workflows/release-tester-override.yml`을 생성합니다. 이미 있는 파일은 보존하고 충돌 경로와 생성하려던 내용을 알려줍니다.

- 자동 배포 검증에는 보호된 환경 브랜치를 씁니다. **Claude Code와 Codex 모두 비공개 저장소의 수동 검증에서는 보호된 `dev` 브랜치가 필수가 아닙니다.** 관리자가 검토한 40자리 커밋 SHA를 기본 브랜치 workflow에 고정하고 같은 SHA로 수동 실행합니다. 결과는 수동 검증 전용 status로 게시합니다. [비공개 수동 설정](.agents/skills/release-tester/references/setup.md#비공개-수동-검증)
- 모델 인증에는 `ANTHROPIC_API_KEY` 또는 `CLAUDE_CODE_OAUTH_TOKEN`, Codex에는 `OPENAI_API_KEY`를 등록합니다. 역할별 테스트 계정은 환경변수 이름만 설정하고 로그인 준비 step에서만 값을 전달합니다.
- `Mode: pr`이면 Actions의 PR 생성 권한을 확인합니다. 테스트 job은 결과를 artifact로 전달하고, 별도 게시 job이 결과와 케이스를 검사해 PR과 status를 게시합니다. PR 생성이 실패하면 작업 요약과 artifact에서 제안을 확인합니다.
- 자동 배포 CI를 운영 배포에 연결할 때는 `release-tester/release/<환경>`을 연결합니다. 전용 App이 발급한다면 branch protection에서 필수 status와 기대 App을 지정합니다. 여러 workflow가 Actions 발급자를 공유한다면 운영 배포 step에서 발급 workflow, 대상 SHA와 해당 status ID의 증명을 확인합니다. 예외 승인에는 실행자와 사유가 남습니다. [설정 절차와 게이트 예시](.agents/skills/release-tester/references/setup.md)

### Claude Code GitHub Actions 검증

2026-12-02에 공개 합성 샌드박스의 보호된 `dev` 브랜치와 Ubuntu 24.04 runner 안에서 검증했습니다. Claude Code Action v1.0.291을 OAuth로 호출하고 Chrome DevTools MCP 1.14.0으로 headless Chrome을 사용했습니다. 지연된 배포 SHA를 기다린 뒤 케이스를 실행했고, 불일치가 지속되면 `Blocked`와 `error` status를 남겼습니다.

릴리즈의 쿠폰 결함이 모의 운영 배포를 차단했고, 사유를 기록한 예외 승인 후 같은 SHA가 게이트를 통과했습니다. 케이스 제안은 환경별 PR 하나를 갱신했고, PR 생성 권한이 없을 때는 artifact와 사유를 남겼습니다. [Claude 호스트별 검증 결과와 한계](docs/skills-compatibility.md#2026-12-02-claude-github-actions-샌드박스-검증)

Codex의 실제 GitHub Actions 실행은 T04에서 확인할 예정입니다.

## 배포 저장소 관리

편집 정본은 `.agents/skills`와 `packaging/grill-us.json`의 명시 allowlist입니다. source 폴더/name은 기존 내부 ID를 유지하고 source 15개와 CodeBurn은 internal로 숨깁니다. 설치 대상은 생성한 `skills/prj-*`입니다. CodeBurn runtime·개인 기록·개발용 도구는 공식 payload에 포함하지 않습니다.

~~~sh
node scripts/build-skills.mjs
node scripts/build-skills.mjs --publish
node scripts/build-skills.mjs --check-published
node scripts/validate-skills.mjs
~~~

기본 출력은 ignored `dist/grill-us-skills`, Git 배포 snapshot은 `skills/`입니다. 생성물을 직접 편집하지 않습니다. 읽기 전용 freshness·파일 소유권·LF/checkout·실제 설치 검사는 [기술 계약](docs/skills-distribution.md)에 있습니다. 소비자는 저장소 빌드 없이 설치합니다. 설치한 프로젝트에는 이 저장소의 개발용 검증기를 요구하지 않습니다. 자동 push는 수행하지 않습니다.

## 시작 경로

~~~text
명확한 수정·이슈 → prj-memory-intake → Plan/Phase/Task 등록 → prj-memory-execute
중요한 설계 분기 → prj-grill-me → 결정 확정 → prj-memory-plan → prj-memory-execute
기록된 설계·계획·진행·완료 결과 질문 → prj-memory-explain → 읽기 전용 설명
쌓인 .memory 점검·정리 → prj-memory-tidy → 무쓰기 점검 목록 → 승인한 항목만 정리
~~~

명확함은 변경 규모뿐 아니라 코드 근거·범위·완료 조건·검증 경로로 판단합니다. 작은 수정에도 권한·데이터·API 의미의 미결정이 있으면 해당 부분을 확인합니다. 원하는 동작이 명확한 버그의 원인은 코드에서 조사하며, 필요한 재현 정보만 질문합니다.

새 버그 Task에는 [Bug Investigation](.agents/skills/memory-execute/references/conventions.md#bug-investigation)을 남깁니다. 최소 입력·안전한 절차/실제 명령과 cwd, 기대/실제 결과, 시도·출처·확인 시각, 확인한 환경, 원인 후보·확신·한계·다음 검증을 기록합니다. 재현 상태(`reproduced`/`not_reproduced`/`unavailable`/`code_only`)와 원인 확신(`confirmed`/`supported`/`hypothesis`/`unknown`)은 별도로 판단합니다. 재현했다는 사실만으로 원인 확정이나 테스트 통과를 뜻하지 않습니다.

원인이 미확정이거나 재현하지 못했어도 기대 동작·범위·완료 조건·검증 방법이 명확하면 확인 한계와 첫 원인 확인 단위를 포함해 등록할 수 있습니다. 등록 중에는 제품 수정이나 새 테스트를 작성하지 않으며, 기능·문서 Task와 과거 완료 기록에는 빈 버그 표를 추가하지 않습니다. 확인하지 못한 원인 위치·환경·실행 결과는 추측으로 채우지 않습니다.

인터뷰는 질문 하나씩 2~3개 선택지와 추천안을 제공합니다. 이미 확정한 선택과 코드에서 확인할 내용을 반복해서 묻지 않습니다. 등록·계획 단계에서는 제품 코드를 구현하거나 Git 커밋을 만들지 않습니다.

## 정본과 읽기 범위

공통 상세 규칙은 [Rule Ownership](.agents/skills/memory-execute/references/conventions.md#rule-ownership)에 연결된 소유 문서 한곳에서 관리합니다. 상태·증거·완료 의미는 공통 규약, Git 절차는 commit-check, 재개·복구는 resume, 형식은 templates, 실제 경로·정본·명령 발견은 project-profile입니다. 각 스킬·단계에는 고유 절차와 핵심 제한 요약을 남깁니다.

요청과 존재하는 Task/결정·공통 규약부터 읽고, 실행·재개에는 대상 task.md의 재개 지점·Commit Status와 resume을 확인합니다. 이후 선택한 단계 지침과 필요한 템플릿 섹션만 추가합니다. 관련 없는 단계·시나리오 전체를 매번 읽을 필요는 없습니다. 요약으로 실패/단독 실행/사용자 index 같은 경계를 생략하지 않으며, 상태 판정과 실제 근거는 정본에 따라 확인합니다.

## 사용 예시

~~~text
/prj-memory-intake README의 설치 경로 설명을 현재 구조에 맞게 수정
/prj-memory-intake 저장 버튼을 눌러도 입력값이 유지되지 않아. 버그 조사 근거와 검증 방법을 포함해 등록해줘.
/prj-grill-me 인증 정책 변경
/prj-memory-plan 확정한 기능명
/prj-memory-execute
current 보고 이어서 해줘
~~~

일반 기능은 P01 하나에 T01/T02로 나눕니다. 다른 실질 마일스톤이 있을 때만 Phase를 늘립니다. 상세 구현은 각 Task 폴더의 task.md 하나에 담고, Task 간 의존성을 명시합니다.

관련 요청은 기존 Plan에 추가하고 독립 목표는 새 Plan을 만듭니다. 같은 미완료 요청은 재사용하며, 완료 뒤 재발·추가 수정은 과거 기록을 보존하고 새 Task로 추적합니다.

계획에는 공유 계약·검증 조건과 필요한 승인 범위를 적고, 여러 Task에 같은 검증이 적용되면 Phase의 공통 검증을 참조합니다. 실행 중 확정된 공유 결정은 공용 결정 양식으로 남기고 영향받는 계약과 증거를 대조합니다. [계획 경계](.agents/skills/memory-execute/references/conventions.md#planning-boundaries) · [공통 검증](.agents/skills/memory-execute/references/templates.md#common-validation) · [결정 양식](.agents/skills/memory-execute/references/templates.md#decision-entry)

버그 등록 보고는 실제 확인 수준을 함께 설명합니다. 예를 들어 실행하지 않고 코드만 조사했다면 "code_only, 원인 후보는 코드 근거 있음(supported), 실행 재현 미확인; 첫 단위에서 안전한 기존 검증 방법으로 확인"처럼 적습니다. 이 문구는 보고 형식 예시이며 실제 결과에 맞게 바꿉니다. 사용자 제공 로그와 에이전트의 직접 실행도 구분합니다.

설명은 대상과 원하는 깊이를 자연어로 지정합니다. 기본은 간결한 채팅이며, 명시한 비활성·완료 Task도 현재 작업을 전환하지 않고 설명합니다.

~~~text
$prj-memory-explain 현재 계획을 짧게 설명해줘
$prj-memory-explain 마지막 완료 Task는 무엇이 바뀌었어?
prj-memory-explain 이 설계를 선택한 이유를 알려줘
prj-memory-explain 이 Plan의 계획과 실제 구현 차이를 설명해줘
prj-memory-explain 이 완료 작업을 비개발자에게 요약해줘
prj-memory-explain 이 Task의 흐름과 검증 한계를 개발자 인수인계용으로 설명해줘
prj-memory-explain 이 Plan의 의존 관계를 prj-visualize로 HTML 도식으로 만들어줘
~~~

계획은 예정 동작으로, 완료 작업은 당시 구현·검증·커밋 또는 no-commit 근거로 설명합니다. 완료 기록과 현재 코드가 다를 수 있으며, 기록되지 않은 이유나 확인하지 못한 결과는 추측으로 채우지 않습니다. 변경 전후·관련 작업·검증 한계는 근거가 있을 때 포함합니다. [설명 시나리오](.agents/skills/memory-explain/references/scenarios.md)는 정적 검사·수동 대조와 실제 모델 행동 검증의 차이도 안내합니다.

설명만 요청하면 보고·이력·current·Task·`work/`·제품·Git을 수정하거나 테스트를 실행하지 않습니다. 상태 불일치는 설명하고 복구는 별도 실행 요청으로 연결합니다. HTML은 명시적으로 요청할 때만 [prj-visualize](.agents/skills/visualize/SKILL.md)를 적용하며, 기본 산출물은 저장소 밖에 두어 기존 기록과 Git 상태를 보존합니다.

## 전체 실행과 부분 실행

기본 실행은 현재 Task 하나입니다. Task별로 필수/필요 시/해당 없음 단계를 지정하고 생략 이유를 기록합니다. 실행한 단계만 보고서를 생성합니다. 사전에 정한 완료 조건과 유효 근거·공통 품질을 확인한 뒤 커밋 정책을 처리하고 Task를 완료합니다. `ready`는 이 정책 처리 준비 상태이며 `done`과 다릅니다.

| 정책·변경 상태 | 전체 Task의 완료 경로 |
| :--- | :--- |
| auto + Task 범위의 공유 변경 있음 | 검토·검증·성공 커밋 후 done |
| auto + Task 범위 Git 변경 없음 | 변경 없음 근거와 commit skipped 기록 후 done 가능; 빈 커밋 없음 |
| none (사용자 커밋 금지) | 품질 충족·사용자 지시·남은 미커밋 변경 기록 후 done 가능 |
| check_only 또는 단독 단계 실행 | 요청 결과만 기록; 자동 done·포인터 전진 없음 |

Git 변경 여부는 해당 Task의 후보로 판단합니다. 다른 사용자 변경이나 staged 파일이 남아 있어도 그것을 포함해 커밋하거나 임의로 없애지 않습니다. 기본 로컬 `.memory` 보고만 작성했다면 커밋 대상이 생기는 것은 아닙니다. 별도 commit-check 단계가 해당 없음이어도 전체 완료 전 공통 품질·정책 판정은 남깁니다.

완료를 판정하기 전에 Validation 표의 각 항목에 결과·근거·예외를 연결합니다. 검사기는 누락·중복, 잘못된 라벨·제목·표 헤더, 결과 목록 밖의 결과 줄과 목록 안 코드 펜스를 찾아 알려 줍니다. Task 기록 검사는 등록 때와 완료 판정 전후에 형식과 상태를 확인합니다. [Validation 대조](.agents/skills/memory-execute/references/commit-check.md#validation-대조) · [Task 기록 검사](.agents/skills/memory-execute/references/commit-check.md#task-기록-검사)

~~~text
/prj-memory-execute --stage review
/prj-memory-execute --stage test
/prj-memory-execute --stage commit-check
현재 Task 테스트만 실행해줘
T01부터 T03까지 순서대로 진행해줘
현재 Task 구현과 검증만 하고 커밋은 하지 마
~~~

분석이나 기존 테스트 실행 자체를 독립 Task로 등록할 수 있습니다. 예를 들어 "분석 전용 T01 전체 진행"은 그 Task의 완료 판정까지 수행하지만, "T01의 분석 단계만" 또는 `--stage reference`는 해당 단계까지만 수행합니다. 명시적인 단계 선택이 우선이며, 두 뜻이 모호한 경우에만 확인합니다.

**검사 결과와 조사 완료는 구분합니다.** 사전 목표가 "기존 테스트 결과를 조사하고 실패를 분류"하는 것이라면 실제 실패·근거·한계·후속 권고를 갖춰 조사 Task를 완료할 수 있습니다. 보고의 `Observed Result`에는 실패 exit와 관측 결과를 그대로 남기고, `Objective Assessment`에는 조사 완료 조건의 충족 여부를 적습니다. 상단 결과와 설명에도 "조사 완료, 대상 테스트 실패"를 함께 표시합니다.

목표가 "테스트를 모두 통과시키기"라면 실패한 채 완료할 수 없습니다. 필수 조사 로그가 없거나 원인 확정이 목표인데 후보만 확보한 경우도 마찬가지입니다. 실패 기록을 보존하고, 완료 조건을 조정할 때는 승인된 Revision을 사용합니다. 테스트 코드를 새로 작성했다면 공유 변경이 있으므로 일반 커밋 정책을 적용합니다. [네 가지 미니 청사진과 완료 사례](.agents/skills/memory-execute/references/scenarios.md#investigation-task-blueprints)에서 분석 전용·기존 테스트 조사·테스트 코드 작성·명시 no-commit을 비교할 수 있습니다.

실패한 완료 조건을 제외하거나 후속 작업으로 옮겨 마무리하려면 사용자 승인을 받아 Revision을 갱신하고, 원래 조건과 실제 실패를 보존한 뒤 바뀐 조건으로 다시 판정합니다. 기준선 대비 새 실패만 판단하는 경우에는 그 기준을 해당 조건에 미리 선언하고, 동일 환경·명령·범위의 기준선과 현재 결과를 대조합니다. [실패한 완료 조건 처리](.agents/skills/memory-execute/references/conventions.md#failed-criteria-closure) · [기준선 비교](.agents/skills/memory-execute/references/testing.md#baseline-comparison)

단계 단독 요청은 해당 범위만 수행합니다. 부족한 선행 증거를 만들기 위해 전체 workflow를 자동 실행하지 않습니다. 리뷰만은 제품 코드를 수정하지 않고, 테스트만은 필요한 테스트를 작성·실행할 수 있지만 제품 결함은 보고합니다. 커밋 점검만은 staging·커밋·완료·포인터 전진을 하지 않습니다.

테스트만 실행하면서 새 테스트를 추가했다면 영향받은 리뷰를 `stale`로 표시하고 재리뷰 대상을 남깁니다. 재리뷰는 후속 리뷰 요청이나 전체 Task 실행에서 수행합니다. 테스트가 통과해도 기존 리뷰의 snapshot을 검토 없이 갱신하지 않습니다.

적용 review와 재리뷰는 기본적으로 별도 에이전트에게 읽기 전용으로 위임합니다. 사용자 자체 리뷰 지시가 우선이며, 도구 부재·실패·미완료이면 사유를 알리고 자체 리뷰로 계속합니다. 보고에는 독립/자체 리뷰, 실제 시도·부분 결과·snapshot과 제한 수준을 구분합니다. Needs Changes나 확보한 finding은 대체 사유로 지우지 않습니다. 자세한 절차는 [Review Delegation](.agents/skills/memory-execute/references/review.md#review-delegation)을 따르며, skipped review를 새로 강제하거나 단독 review에서 자동 수정·완료하지 않습니다.

첫 리뷰 전에 적용 판정과 요청 시각·보류 범위를 정해진 형식으로 기록합니다. 최초 대상으로 확정한 파일·계약과 이후 각 차수의 대상·판정은 보존합니다. 커밋 전에는 staged 내용과 마지막으로 검토한 파일 지문을 대조합니다. [최초 판정과 요청](.agents/skills/memory-execute/references/review.md#selection-and-authority) · [차수 기록](.agents/skills/memory-execute/references/review.md#review-round-history) · [staged 내용 대조](.agents/skills/memory-execute/references/commit-check.md#리뷰-snapshot-대조)

재리뷰에서 수렴하지 않는 신호가 나오거나 4차 뒤에 추가 리뷰가 필요하면 다음 요청을 멈춥니다. 응답할 사용자가 있으면 계속할지 묻습니다. 지적에는 기원·적용 계약·차단 여부를 기록하고, 즉시 수정은 현재 변경이나 직전 수정의 승인 범위 안에서 처리합니다. [재리뷰 중단](.agents/skills/memory-execute/references/review.md#re-review) · [지적과 조치 범위](.agents/skills/memory-execute/references/review.md#triage)

같은 `.memory`를 변경하는 실행 담당은 한 번에 한 명입니다. 리뷰어는 결과만 반환합니다. 보고·상태·Git은 실행 담당만 변경하고, 구현 작업자는 자신이 맡은 제품·테스트 파일만 수정합니다. Codex/Claude Code 등 도구를 교체할 때 이전 실행을 끝내거나 멈추고 기록으로 순차 재개합니다. 단일 current를 유지하는 지침이며 자동 잠금이나 쓰기 권한의 기술적 차단을 제공하지 않습니다([State Ownership](.agents/skills/memory-execute/references/conventions.md#state-ownership)).

재개할 때와 포인터·이력을 쓰기 전에 기록 번호 중복, 마지막으로 읽은 포인터의 변경, 활성 Task 상태·단계 불일치를 확인합니다. 동시 작성 신호가 있으면 상태 기록 쓰기를 멈추고 근거를 알립니다. [동시 쓰기 감지](.agents/skills/memory-execute/references/conventions.md#같은-memory에-대한-동시-쓰기-감지)

새 요청 등록만으로 기존 활성 위치를 바꾸지 않습니다. 우선 처리 지시가 있으면 이전 재개 위치를 먼저 보존한 뒤 전환합니다. 커밋 실패나 검증 차단은 현재 Task에 남기며, 성공 커밋 뒤 기록이 끊기면 실제 커밋 내용을 확인해 상태를 복구합니다.

검증 전에는 실제 작업 경로와 결과에 영향을 주는 도구·runtime 버전, lockfile·테스트 설정을 확인하고 [Environment Evidence](.agents/skills/memory-execute/references/conventions.md#environment-evidence)에 기록합니다. 관련 항목만 남기며 설정 파일 hash는 기존 Source Snapshot을 참조하고, 비밀 값이나 환경변수 전체 원문은 수집하지 않습니다. 근거 수집을 위해 도구 설치·업그레이드·설정을 자동 변경하지 않습니다.

필수 검증의 도구나 환경을 쓸 수 없으면 영향받는 조건과 재개에 필요한 준비를 기록합니다. 신규 도구 설치는 승인 범위를 먼저 확인하고, 대체 환경을 승인받은 경우 변경된 검증 조건을 Revision에 반영합니다. [환경 확인과 실패 처리](.agents/skills/memory-execute/references/testing.md#failures)

이전 결과를 재사용할 때는 코드와 관련 환경을 비교합니다. 예를 들어 runner 설정 변경이 테스트 결과에 영향을 주면 해당 검사만 다시 수행합니다. 무관한 설정이나 동일 내용의 HEAD·branch·PC 경로명 변화만으로 전체 검증을 반복하지 않습니다. 과거 환경 기록이 없으면 확인 가능한 근거와 한계를 남기고 필요한 새 검증 등을 판단하며, 기록 부재만으로 자동 통과하거나 일괄 차단하지 않습니다. 테스트만·커밋 점검만 요청했는데 선행 근거가 오래되었다면 사유와 다음 행동을 남기고 요청 범위를 유지합니다.

운영 반영이 필요한 변경은 구현 뒤에 별도 반영 Task를 둡니다. 대상 환경·승인 범위·반영할 커밋이나 산출물·롤백 경계를 정하고, 실제 반영 식별자를 확인한 뒤 후속 테스트에서 smoke를 검증합니다. 승인된 Task 밖 변경과 배포는 이력에 별도 활동으로 기록합니다. [운영 반영 Task](.agents/skills/memory-execute/references/conventions.md#deployment-task) · [활동 이력](.agents/skills/memory-execute/references/conventions.md#history)

### 작은 변경을 빠르게 확인하기

단순한 문구 교정은 별도 요청 없이 앞서 설명한 범위와 기대 결과를 연결해 보고합니다. 변경이 동작에 영향을 주거나 영향이 불분명하면 표준 보고를 사용합니다. 원하면 “이번 작업은 표준 보고로 진행해 줘”라고 지정할 수 있습니다.

새 태스크를 만들 때는 [무엇을 확인해야 하는지](.agents/skills/memory-execute/references/conventions.md#검증-범위-선택)부터 정합니다. 예를 들어 설치 주소를 고치면 원본과 사본의 주소, 생성된 파일의 해시, 공개본 일치를 함께 확인합니다. 검사기 로직을 고치면 정상·오류 사례와 영향을 받는 회귀도 포함합니다. 이미 약속한 검사와 승인 절차는 그대로 지킵니다.

### 한 태스크에서 함께 진행하는 일

예를 들어 독립된 두 모듈을 조사할 때는 함께 읽습니다. 두 구현이 같은 계약을 정해야 한다면 그 계약부터 확인합니다. 파일과 동작이 분리되고 분담이 더 빠를 때만 구현을 나눕니다. 같은 출력 폴더를 만드는 빌드는 입력을 모아 한 번 실행합니다.

전체 태스크에서는 변경본을 고정한 뒤 리뷰와 독립 테스트를 함께 시작할 수 있습니다. 리뷰로 코드가 바뀌면 영향을 받은 검사만 다시 실행합니다. 테스트 입력이 바뀌었는지 모르면 다시 확인합니다. 리뷰만 요청한 경우에는 테스트를 시작하지 않습니다.

[동시 실행 기준](.agents/skills/memory-execute/references/conventions.md#한-task-안의-병렬-실행) · [리뷰 중 검사](.agents/skills/memory-execute/references/testing.md#리뷰-중-독립-검사)

## 여러 작업을 나란히 진행하기

서로 기다리지 않아도 되는 Task가 둘 이상이면 작업 폴더(Git worktree)를 나눠 동시에 진행할 수 있습니다. 나누지 않으면 지금까지처럼 한 폴더에서 한 Task씩 진행하며, 따로 준비하거나 옮길 기록은 없습니다.

| 순서 | 요청할 스킬과 예 | 일어나는 일 | 사용자가 할 일 |
| :--- | :--- | :--- | :--- |
| 1. 제안 | `prj-memory-plan` "이 계획에서 나란히 할 수 있는 작업을 알려줘" | 함께 해도 되는 Task와 기다려야 하는 이유를 표로 보여 줍니다. 폴더나 브랜치는 만들지 않습니다. | 표를 확인합니다. |
| 2. 배정 | `prj-memory-execute` "이 표대로 나눠서 진행할게" | 공간별 경로·브랜치·Task 순서와 확인용 지문을 담은 최종 표를 보여 줍니다. 승인하면 폴더를 만들고 필요한 기록을 넣습니다. 원래 폴더도 Task를 맡으면 그 폴더는 표에 나온 작업용 브랜치로 바뀝니다. | **최종 표를 승인합니다.** |
| 3. 작업 | 각 폴더에서 `prj-memory-execute` "다음 진행해" | 그 폴더에 배정된 다음 Task 하나를 진행합니다. 완료하면 원래 폴더로 결과를 보내고, 코드는 통합 전용 브랜치에서 합쳐 검증합니다. | 안내받은 경로마다 Codex나 Claude Code를 **직접 엽니다.** 한 경로를 두 도구로 동시에 쓰지 않습니다. |
| 4. 확인 | `prj-memory-explain` "병렬 작업이 얼마나 됐어?" | 작업 완료율과 코드 통합률, 멈춘 작업과 이유를 보여 줍니다. | 멈춘 작업의 다음 행동을 정합니다. |
| 5. 반영 | 원래 폴더에서 `prj-memory-execute` "합친 결과를 main에 반영할 준비를 해줘" | 합친 코드 전체를 검증하고 포함·제외한 Task를 보여 줍니다. 승인하면 로컬 기준 브랜치에 반영합니다. 기준 브랜치를 연 폴더가 있으면 그 폴더의 파일도 함께 바뀌고, 없으면 브랜치만 옮겨져 지금 보이는 파일은 그대로입니다. | **검증 결과를 보고 반영을 승인합니다.** |
| 6. 정리 | `prj-memory-tidy` "끝난 작업 폴더를 정리해줘" | 지워도 되는 폴더와 남겨야 하는 이유를 표로 보여 줍니다. 고른 폴더만 지우고 브랜치와 기록은 남깁니다. | **지울 폴더를 번호나 경로로 고릅니다.** |
| 7. 원래 폴더 되돌리기 | 원래 폴더에서 `prj-memory-execute` "원래 폴더를 main으로 되돌려줘" | 원래 폴더도 Task를 맡았을 때만 필요합니다. 맡은 Task가 모두 반영됐는지 확인해 보여 주고, 승인하면 그 폴더를 기준 브랜치로 바꿉니다. 다른 작업 폴더가 아직 진행 중이어도 할 수 있습니다. | **확인 결과를 보고 되돌리기를 승인합니다.** |

배정·기준 브랜치 반영·폴더 정리·원래 폴더 되돌리기는 각각 따로 승인받습니다. 앞의 승인이 뒤의 승인을 대신하지 않습니다. 원격 push는 별도로 요청할 때만 합니다.

**원래 폴더의 브랜치를 직접 되돌리지 않습니다.** 원래 폴더가 Task를 맡아 작업용 브랜치로 바뀐 뒤에 이전 브랜치로 되돌리면, 원래 폴더와 나눈 작업 폴더가 모두 멈춥니다. 배정표에 나온 브랜치로 다시 바꾸면 이어집니다. 되돌릴 때는 위 표의 7번처럼 요청합니다. 되돌린 뒤에는 원래 폴더에서 새 Task를 시작하거나 다음 배정에 다시 참여할 수 있습니다. 그 배정에서 원래 폴더가 끝낸 코드를 고치려면 새 Task로 등록합니다.

**"다음 진행해"는 지금 연 폴더의 다음 Task 하나를 뜻합니다.** 같은 폴더에 이어서 할 Task가 있으면 원래 폴더가 앞 결과를 받기 전이어도 계속할 수 있습니다. 원래 폴더에서 말하면 아직 받지 못한 결과를 먼저 모으고 합친 다음, 그 폴더의 Task를 진행합니다.

진행률은 두 숫자를 나란히 봅니다.

~~~text
작업 완료 2/4 (50.0%) · 코드 통합 1/3 (33.3%)
~~~

작업 완료율은 전체 Task 가운데 원래 폴더가 완료를 확인한 수입니다. 코드 통합률은 코드를 합쳐야 하는 Task 가운데 합친 뒤 검증까지 통과한 수입니다. 위 예에서 코드 변경이 없는 조사 Task는 통합률의 전체 수에서 빠집니다. 통합됐다고 기준 브랜치에 반영된 것은 아니며, 반영 여부는 Task별로 따로 표시합니다.

| 이런 일이 생기면 | 이렇게 합니다 |
| :--- | :--- |
| 작업을 마쳤는데 원래 폴더에 결과가 없습니다. 전달 중 끊겼을 수도 있습니다. | 원래 폴더에서 `prj-memory-execute` "다음 진행해"라고 합니다. 진행할 Task가 없으면 "끝난 작업 결과를 모아줘"라고 합니다. 빠진 결과만 찾아 옮기고, 이미 받은 결과를 다시 완료로 세지 않습니다. 결과 기록이 없다고 나오면 기록하기 전에 끊긴 것입니다. 그 작업 폴더를 열어 `prj-memory-execute` "끝난 작업의 결과를 기록해줘"라고 합니다. |
| 진행 중에 설계가 바뀌었습니다. | 원래 폴더에서 설계를 고칩니다. 영향을 받는 Task만 멈추고 나머지는 계속합니다. |
| 합친 코드의 검증이 실패했습니다. | 그 Task를 통합 브랜치에 넣지 않고 보류합니다. 같은 폴더에서 이어진 뒤 Task의 통합도 함께 기다리고, 다른 폴더의 독립된 작업은 계속합니다. 원래 폴더에서 그 Task를 다시 열어 고칠 내용을 정한 다음, 맡았던 작업 폴더에서 고쳐 다시 완료합니다. 그 폴더에서 뒤에 이어 한 Task도 앞 Task를 고친 뒤 다시 완료합니다. 코드가 그대로면 새 커밋은 필요 없습니다. 코드가 아니라 검증 환경이 문제였다면 환경만 고치고 그 Task를 다시 합칩니다. |
| 원래 폴더를 되돌릴 수 없다고 나옵니다. | 커밋하지 않은 변경, 진행 중인 작업, 반영하지 않은 커밋이 있거나 다른 폴더가 기준 브랜치를 열고 있는지 사유를 확인합니다. 아무것도 바뀌지 않았으니 사유를 해결하고 다시 요청합니다. 되돌리다 끊겼으면 같은 요청으로 이어서 마칩니다. |
| 정리 표에서 폴더가 보류로 나옵니다. | 옮기지 않은 파일이나 끝나지 않은 작업이 있는지 표의 사유를 확인합니다. 보류된 폴더는 지우지 않습니다. |

Codex와 Claude Code는 같은 스킬 문서와 도우미, 같은 `.memory` 형식을 씁니다. 회귀 시험은 승인과 세션을 요청 파일과 별도 프로세스로 대신해, 임시 저장소에서 제안부터 정리까지 확인합니다. 두 도구의 실제 세션을 여러 폴더에 열어 끝까지 진행하는 동작은 아직 확인하지 않았습니다. 상세 규칙은 [Parallel Worktrees](.agents/skills/memory-execute/references/worktrees.md)에 있습니다.

## 저장 구조

~~~text
.memory/
├── decisions/YYYY-MM-DD-topic.md       # Plan과 독립적인 Decision ID
├── plans/YYYY-MM-DD-feature.md
├── phases/YYYY-MM-DD-feature/
│   └── P01-core/
│       ├── phase.md
│       ├── T01-first/
│       │   ├── task.md
│       │   ├── 실제 실행한 단계의 결과 문서
│       │   ├── evidence/               # 보고서가 인용하는 작은 증거
│       │   ├── captures/               # Task 안에서 찍은 UI 캡처 최종본(page-capture)
│       │   └── work/                   # 세션을 넘는 작은 재개 상태
│       └── T02-next/
│           └── task.md
├── current.md
├── history/YYYY-MM-DD.md
├── wiki/                              # 명시 수집한 문서 지식(memory-wiki)
├── captures/                          # 단독 실행한 UI 캡처 최종본(page-capture)
├── project.md                         # 선택적 프로젝트 설정
└── worktrees/                         # 병렬 배정을 승인했을 때만 생기는 관리 기록(직접 고치지 않음)
~~~

- task.md는 상세 계약·workflow·완료 조건의 정본입니다.
- current는 활성 위치, task.md는 재개 지점과 Commit Status, Phase/Plan은 실제 Task 상태의 요약입니다. Plan별 state 파일은 만들지 않습니다.
- current에는 템플릿 절만 두고 150줄 이하로 유지합니다. 지난 위치와 완료 기록은 history·Task 보고에 남기고, 보류 위치와 미해결 커밋 의도만 Status에 Task 링크로 둡니다. 넘치면 다음 상태 쓰기 때 옮길 원문을 history에 먼저 남기고 압축합니다([Current Compaction](.agents/skills/memory-execute/references/resume.md#current-compaction)).
- 완료·전환 때 이미 끝난 Task의 보류 줄을 정리하고 근거를 완료 이력에 연결합니다. 사용자가 미룬 행동과 미등록 발견은 Plan의 선택 절에 남기며, 완료 요약에서 발견마다 Plan 항목이나 실제 등록된 Task를 연결합니다. [보류 줄과 완료 기록](.agents/skills/memory-execute/references/resume.md#보류-줄과-완료-기록) · [Plan 선택 절](.agents/skills/memory-execute/references/templates.md#plan-optional-sections)
- 결정 문서는 생성일·주제로 독립 ID를 갖습니다. Plan 생성 전 인터뷰나 기존 Plan의 후속 결정도 파일명을 유지하고 Plan/Task에서 실제 경로를 링크합니다. 여러 Plan이 같은 결정을 참조할 수 있으며, 기존 파일·링크를 옮기거나 합치지 않습니다.
- current의 Last Completed Task는 마지막 완료의 Plan/Task·확인한 커밋 또는 no-commit 사유·완료 근거입니다. 완료 이력이 없으면 없음으로 적습니다. current에는 Checkpoint 칸이 없습니다.
- Task 등록·차단·완료 같은 사건은 history에, 단계별 검사·리뷰 결과는 해당 단계 보고와 Workflow 표에 남깁니다. 완료 이력은 Task를 완료로 기록한 뒤 Phase와 Plan의 집계나 포인터를 갱신하기 전에 추가합니다. [이력과 보고](.agents/skills/memory-execute/references/conventions.md#history)
- 커밋 직전에 Task의 `work/commit-intent.json`(Base HEAD·후보·메시지)과 task.md Commit Status를 prepared로 먼저 기록합니다. 실제 커밋과 성공 보고가 일치하고 해당 Task가 만든 의도 파일임을 확인하면 완료 정리에서 그 파일만 지웁니다. 실패·중단 때는 남겨 복구에 쓰며, 미해결 prepared/failed 의도는 덮어쓰지 않습니다. 이전 위치는 기존 Task·보고로 보존하고 매 전환 archive 사본을 만들지 않습니다.
- 이전 규칙의 `.memory/state/`가 남아 있으면 고치지 않습니다. 실행은 진행 중인 옛 Plan을 재개할 때 읽고, explain은 옛 기록으로 읽습니다. 다 쓴 state는 tidy가 판정해 승인 정리합니다.
- 임시 스크립트·명령 원본 출력·리뷰 위임 원문·중간 상태·사본·빌드 산출물 같은 작업 파일은 `.memory`에 두지 않고 OS 임시 폴더의 Task 소유 폴더에 둡니다. `.memory`에는 기록과 보고서가 인용한 요약 증거만 남깁니다. 증거는 Task의 `evidence/`(UI 캡처는 `captures/`)에 처음부터 쓰고 합계 100개·20MB 안에 둡니다. 세션을 넘어 이어야 하는 작은 재개 상태만 Task의 `work/`에 둡니다. 상세는 [Working Files](.agents/skills/memory-execute/references/conventions.md#working-files)를 따릅니다.
- **Task 폴더**에서는 이번 Task가 만든 것으로 확인되고 보호 대상이 아닌 작업 파일만 항목별로 정리합니다. `work/`에 있거나 보고서에서 인용하지 않았다는 이유만으로 삭제하지 않습니다. 사용자나 팀이 추가·변경한 파일, 소유나 인용 여부가 불분명한 항목, 기록 문서, 인용 증거, Git 보호 대상은 보존합니다. 삭제·보존 결과와 끊긴 링크는 커밋 보고서에 남기고 커밋이 없으면 Task의 Completion Check에 기록합니다. [완료 정리 기준](.agents/skills/memory-execute/references/commit-check.md#working-file-cleanup)
- **OS 임시 폴더**는 정리 도구가 소유 표시와 기록된 경로·식별자를 대조합니다. Task 전용 폴더는 해당 Task 완료 시, 승인된 [공유 환경](.agents/skills/memory-execute/references/templates.md#shared-environments)은 Phase 종료 시 소유 확인을 거쳐 정리합니다. [임시 폴더 정리 절차](.agents/skills/memory-execute/references/commit-check.md#os-임시-소유-폴더와-공통-안전-절차)
- **기존 기록 정리**는 [prj-memory-tidy](.agents/skills/memory-tidy/SKILL.md)로 요청합니다. 먼저 파일을 변경하지 않고 점검 결과를 보여 줍니다. 사용자가 번호나 경로로 승인한 항목 중 보호 기준을 통과한 것만 정리합니다. 완료된 Task의 인용 증거는 삭제하면 끊길 링크를 함께 표시합니다. 기록 문서는 보존하고 링크를 따라가지 않습니다. 사용자 파일이나 소유가 불분명한 항목이 섞인 폴더는 통째로 지우지 않습니다.
- memory-explain은 이 기록을 읽어 설명하며 설명 결과를 보고·history로 자동 저장하지 않습니다.
- 코드·계약·관련 검증 환경 변경 뒤에는 영향을 받은 증거의 최신성을 확인합니다.
- 제품 테스트와 공유 가이드는 해당 프로젝트의 기존 디렉터리에 둡니다.
- 특정 정본·앱 경로를 강제하지 않습니다. [선택적 프로필](.agents/skills/memory-execute/references/project-profile.md)이 없으면 기존 구조를 확인합니다.

.memory는 기본적으로 Git 공유·백업되지 않습니다. 다른 PC에서 이어가려면 필요한 폴더를 별도 백업·복사합니다. 문서를 Git으로 공유할 경우 명시한 예외 범위와 실제 ignore 정책을 일치시키고, 기존 진행 정보를 공개 기록으로 넣을지 검토합니다.

각 Git worktree의 작업 기록은 그 worktree의 정본입니다. 다른 worktree의 기록은 절대 경로와 브랜치를 확인한 뒤 읽기 전용으로 참조합니다. 직접 만든 worktree는 병렬 배정에 자동으로 들어가지 않습니다. [병렬 배정](#여러-작업을-나란히-진행하기)을 승인한 작업 폴더의 완료 결과만 원래 폴더로 모읍니다. Git이 추적하는 기록은 시작 시 확인하고, 삭제·이동·변환 직전에도 보호 범위를 대조합니다. 공유 예외로 선언되지 않은 경로에는 사용자 방향이 정해질 때까지 그런 쓰기를 보류합니다. [worktree 작업공간](.agents/skills/memory-execute/references/project-profile.md#skill-installation-and-workspace) · [추적 기록 보호](.agents/skills/memory-execute/references/conventions.md#tracked-memory-guard)

## 예시와 검증 범위

[상품 API Plan](examples/plans/2026-08-22-product-api.md), [Phase](examples/phases/2026-08-22-product-api/P01-core-crud/phase.md), [Task 청사진](examples/phases/2026-08-22-product-api/P01-core-crud/T01-product-schema/task.md), [포인터 예시](examples/current.md)를 통해 형식을 볼 수 있습니다.

상품 API 소스·DB·테스트 harness는 포함되어 있지 않습니다. 예시의 명령은 가정한 제품 환경용이며 실제 성공·커밋 기록이 아닙니다. 예시를 그대로 활성 작업으로 실행하지 않고, 실제 제품 저장소에서 구현 계약과 검증 명령을 먼저 확정합니다. 과거 날짜는 예시의 원 ID이며 새 Plan에는 생성일을 사용합니다.

[검증 시나리오](.agents/skills/memory-execute/references/scenarios.md)는 선택적 단계·재개·사용자 변경 보존 등의 판단 기준을 설명합니다. 파일·링크·Git 검사와 수동 walkthrough는 실제 모델 자동 실행이나 상품 API 테스트 성공과 구분합니다.

## 로컬 스킬 검증

Node.js 22.20.0 이상과 Git·네트워크가 필요합니다. 먼저 `node scripts/build-skills.mjs`로 로컬 배포본(`dist/grill-us-skills`)을 만듭니다. 이 폴더가 없거나 오래됐으면 실제 설치 시험이 실패합니다. 이어서 저장소 root에서 다음 명령 하나로 기본 suite 다섯 개, 시험 임시 폴더 suite(`tests/owned-temp.test.mjs`), 스킬 검사 suite(`tests/skill-audit-*.test.mjs`)와 병렬 작업 suite(`tests/worktree-*.test.mjs`)의 회귀·실제 npx 설치·스킬 발동 경계와 문서·격리 Git 검사를 실행합니다. 병렬 작업 회귀는 임시 Git 저장소를 많이 만들어 오래 걸리며, Windows에서는 한 시간을 넘길 수 있습니다. 도중에 멈추거나 시간 제한에 걸리면 시험 프로세스와 OS 임시 폴더의 `grill-`이나 `skill-audit-`로 시작하는 폴더가 남을 수 있습니다. 강제로 종료된 시험이 남긴 폴더는 그 프로세스가 사라진 뒤 같은 환경(호스트 이름과 컨테이너)에서 시작한 다음 시험이 지웁니다. 스스로 끝난 시험이 실패 근거로 남긴 폴더는 지우지 않으므로 확인한 뒤 직접 지웁니다. `grill-us-test-runs`는 이 정리에 쓰는 목록 폴더이므로 시험이 도는 동안 지우지 않습니다. 검증기는 이 저장소의 개발·배포용이며 설치 대상 프로젝트의 `.memory`를 검사하거나 공식 스킬에 검사 도구를 추가하지 않습니다. 지원·제외 범위의 정본은 [validation-scope.md](.agents/skills/memory-execute/references/validation-scope.md)입니다.

~~~powershell
node scripts/build-skills.mjs
node scripts/validate-skills.mjs
~~~

검증기는 설치를 포함한 일반 시험과 워크트리 시험을 차례로 실행합니다. 각 묶음을 시작할 때 CPU 부하, 가용 메모리와 OS 임시 공간을 보고 동시에 실행할 파일 수를 정하며, 그 수와 근거를 한 줄로 알려 줍니다.

일부 시험만 확인할 때는 저장소 root에서 이름을 골라 실행합니다. 다음은 재개 동작만 확인하는 명령입니다. 정리만 확인할 때는 이름을 `worktree-cleanup*`로 바꿉니다.

~~~powershell
node --input-type=module -e "import { runSelected } from './scripts/validate-skills.mjs'; process.exitCode = runSelected(['worktree-resume'])"
~~~

고른 이름이 잘못됐으면 아무것도 실행하지 않고, 실행한 시험이 없으면 실패로 끝납니다. 쓸 수 있는 이름과 `node --test`로 직접 실행할 때 주의할 점은 [선별 실행](.agents/skills/memory-execute/references/validation-scope.md#선별-실행)에 있습니다. 공통 동작을 바꿨다면 [검증 범위를 넓히는 기준](.agents/skills/memory-execute/references/validation-scope.md#워크트리-시험-선택)을 확인합니다.

성공은 exit 0, 검사 실패·도구 오류는 exit 1입니다. 다른 디렉터리에서는 스크립트의 절대 경로를 지정하면 됩니다. CLI 옵션은 없습니다. 검사 결과에는 종류별 검사 수·제외 진단 수·오류 수와 제외/실패의 파일·행·사유가 표시됩니다. fence 안 링크 여러 개는 하나의 제외 진단에 개수를 함께 표시합니다.

- **문서:** AGENTS.md, README.md, examples·docs·packaging·.agents/skills·skills 아래 Markdown을 검사합니다. .memory, .git, .codeburn, node_modules와 심볼릭 링크 디렉터리는 탐색하지 않습니다.
- **스킬 frontmatter:** .agents/skills 및 public skills 안의 SKILL.md에서 시작/종료 `---`, top-level `name`/`description`의 누락·중복·빈값을 검사합니다. `name`은 lower kebab-case이며 부모 스킬 디렉터리명과 일치하고 다른 스킬과 중복되지 않아야 합니다. UTF-8 BOM과 CRLF를 지원하며 들여쓴 metadata 필드는 필수 필드로 세지 않습니다.
- **지원 scalar:** 한 줄 plain/quoted 문자열과 description의 `>`/`|` block(`+`/`-` 포함)을 지원합니다. 작은따옴표의 `''`와 큰따옴표의 JSON escape를 처리합니다. 숫자·boolean·null형 값은 인용해야 합니다. 필수 필드의 array/object/tag/anchor/alias, 일반 문자열의 들여쓴 continuation, block의 tab/불일치 들여쓰기 등 지원하지 않는 표현은 오류로 표시합니다. 전체 YAML 문법이나 나머지 metadata의 유효성을 검사하는 파서는 아닙니다.
- **링크·anchor:** 실제 inline/reference 상대 파일과 지원 Markdown 제목을 확인합니다. 같은 파일 `#fragment`, 다른 파일 `file.md#fragment`, Unicode 제목·중복 suffix·percent encoding을 지원합니다. 깨진 지원 anchor는 실패로 표시합니다. fence/inline code 예시·외부 URL·동적 placeholder·저장소 밖·사용자 `.memory` 대상은 제외하며, raw HTML/복잡한 제목 등 미확인 fragment도 제외 사유를 남깁니다.
- **메모리 예제 구조:** 공통 템플릿의 heading·Metadata·Progress·표 열과 교육용 Task/Current/Plan/Phase를 대조합니다. 기준 템플릿 손상, 필수 항목 누락·중복, 상태·소속·요약 집계 drift, 비활성 Task의 잔존 Stage를 검출합니다. Bug Investigation은 버그 Task에만 필요합니다. 실제 제품 파일·검증 결과·사용자 기록의 진위는 검사하지 않습니다.
- **작업 식별자:** 상품 Task 예제와 공통 Task 템플릿의 metadata·폴더·메시지 마지막 Plan/Phase/Task 블록을 대조합니다. 로컬 완료 기록을 마이그레이션하지 않습니다.
- **예제 구문:** 완성형 js/javascript와 HTML의 classic inline script는 vm.Script로 검사합니다. module inline script는 Node의 --check --input-type=module로 지원하며 import를 해결하거나 코드를 실행하지 않습니다. src와 데이터 MIME script는 제외합니다.
- **classic MIME:** [WHATWG JavaScript MIME 목록](https://mimesniff.spec.whatwg.org/#javascript-mime-type)에 있는 과거 alias도 구문 검사 대상으로 포함합니다.
- **설명 조각:** 직전 줄에 `<!-- skill-check: fragment — 구체적인 이유 -->`를 붙인 코드 조각만 명시 제외합니다. 완성형 실행 예제의 오류를 이 표식으로 숨기지 않습니다.
- **HTML ID:** 각 html fence 안의 시작 태그에서 같은 ID를 찾아 중복 속성의 파일/행·최초 행을 표시합니다. 서로 다른 fence는 독립적이며 속성명은 대소문자를 구분하지 않고 ID 값은 구분합니다. 태그/속성 구분에는 HTML ASCII 공백만 사용하고 NBSP 등은 이름/값의 일부로 유지합니다. comments, script/style 및 기타 raw-text 내용, quoted 속성 안의 문자열과 data-id는 ID로 오인하지 않습니다. 빈/boolean id도 비교하지만 일반 HTML 문법 오류까지 검사하지는 않습니다.
- **ID 문자 참조:** 숫자 참조(잘못된 범위의 replacement와 C1 치환 포함)는 [HTML 규칙](https://html.spec.whatwg.org/multipage/parsing.html#numeric-character-reference-end-state)에 따라 한 번만 정규화합니다. named reference는 `amp`/`lt`/`gt`/`quot`와 해당 대문자형, `apos`/`nbsp`를 지원합니다. 다른 named reference가 있으면 해당 ID만 정보 진단과 함께 비교에서 제외합니다. 전체 entity 표, 실제 DOM 트리·namespace·스크립트의 동적 ID 변화는 검사 범위가 아닙니다.
- **Git:** OS 임시 저장소에서 ignore 부정 패턴·부모 제외·NUL 출력·tracked 경로·오류와 표준/과거 메시지 식별을 확인합니다. commit-check 문서의 secret 검사 명령을 정확히 하나 추출해 shell 없이 실행하고, 가짜 값을 stage하면 파일명만 나오고 값은 나오지 않는지, 저장소에 설정된 textconv 변환기를 실행하지 않는지, 깨끗하면 stdout·stderr가 모두 비는지 확인합니다. 임시 저장소의 명시 파일만 staging하고 소유 경로를 확인한 뒤 정리합니다. 실제 프로젝트의 index·config·current를 변경하지 않습니다.
- **스킬 발동 경계:** `evals/routing`의 영어 trigger case로 공개 스킬의 발동 순위, negative의 owner, description 쌍 유사도(0.75 이상 실패), 트리거 문구를 단어 겹침 근사로 검사합니다. 한국어 요청과 실제 모델의 발동은 판단하지 않습니다([Skill Routing](.agents/skills/memory-execute/references/validation-scope.md#skill-routing)).

문서 검사 없이 기본 회귀만 실행하려면 [선별 실행](.agents/skills/memory-execute/references/validation-scope.md#선별-실행)에 `validate-skills`, `build-skills`, `repository-skills`, `skills-install`, `skill-routing`을 넣습니다. 스킬 검사 회귀는 `skill-audit-*`이며 네트워크와 실제 Windows 흔적 조회 없이 실행합니다. 병렬 작업의 전체 흐름만 보려면 `worktree-flow`를 넣습니다. 전체 검사는 격리 npx 통합 시험을 포함해 네트워크와 skills CLI1.7.4 다운로드가 필요합니다. 시험한 환경은 Node26.12.1·Windows이며 전체 검사는 Node22.20 이상을 요구합니다. Native 모델 호출은 별도 시험입니다.

실제 모델을 호출하는 개발용 측정은 회귀에 들어가지 않으므로 필요할 때 따로 실행합니다. 행동 eval(`node scripts/eval-skill-behavior.mjs --model <id>`)이 하는 일은 다음과 같습니다.

- 대상: prj-memory-execute, prj-memory-review, prj-grill-me의 행동 시나리오. 복합 구현의 선행 계약을 확인할 수 없을 때 단계와 기록을 보존하는 사례를 포함합니다.
- 방식: 임시 Git 저장소에서 단일 턴으로 실행합니다. 작업공간을 결정적으로 먼저 검사하고, 그다음 실행 기록을 비신뢰 데이터로 채점합니다.

주의할 점:

- 모델 호출 비용이나 구독 사용 한도를 쓰므로, 먼저 `--dry-run`으로 계획과 최악 비용을 확인하세요.
- 결과는 확률적이어서 한 번 실행한 결과가 규칙 준수를 보장하지 않습니다.
- 하네스 자체는 `node --test tests/behavior-eval.test.mjs`로 모델 호출 없이 확인합니다.

동작·판정·한계는 [On-demand Behavior Eval](.agents/skills/memory-execute/references/validation-scope.md#on-demand-behavior-eval)에, 실제 발동 측정은 [On-demand Routing Measurement](.agents/skills/memory-execute/references/validation-scope.md#on-demand-routing-measurement)에 있습니다.

결과 종류는 `frontmatter`, `public-frontmatter`, `links`, `messages`, `examples`, `html-ids`, `memory-examples`, `git`입니다. 이 명령은 지원 범위의 필수 scalar·ID·정적 구문·파일/제목 참조·예제 형식·격리 Git 동작을 검사합니다. 제외 진단은 부분 확인이며 미확인 대상을 성공으로 세지 않습니다. 전체 Markdown renderer, HTML 렌더링, 접근성 전반, 생성된 UI 동작, 실제 모델 workflow 실행, commit tree를 포함한 중단 복구 성공은 별도 검증이 필요합니다.

## 독립 스킬 생성과 검사

생성기·명시 allowlist·오류/소유권·불변성·LF와 checkout 계약은 [배포 기술 계약](docs/skills-distribution.md)에 둡니다. 실제 주소 설치에 필요한 `skills/` snapshot을 Git에 포함하며, default 로컬 빌드는 `dist/grill-us-skills`입니다. 기존 `dist/grill-us` ignore 규칙은 남아 있는 과거 로컬 산출물이 노출되지 않도록 보존합니다.

생성기 회귀는 `node --test tests/build-skills.test.mjs`, 실제 검색·설치·단독 파일 대조·제거 및 consumer clone 검사는 `tests/repository-skills.test.mjs`와 `tests/skills-install.test.mjs`입니다. 정상/실패 소유권·알 수 없는 파일/빈 디렉터리·링크·변조 보호를 포함하며 모델의 전체 workflow나 공개 주소 설치를 보장하지 않습니다.

## 추가 도구

CodeBurn과 visualize는 필요할 때 독립적으로 사용할 수 있습니다.

토큰 사용량 조회와 MCP 설정은 [CodeBurn 안내](CODEBURN-SETUP.md), [번들 README](.codeburn/README.md)를 참고합니다.

~~~powershell
& .\.codeburn\codeburn.ps1 sessions -p today --provider copilot --no-pager
& .\.codeburn\install.ps1
~~~

시각화는 [visualize 스킬](.agents/skills/visualize/SKILL.md)로 요청합니다.

visualize는 이 저장소의 수정본을 정본으로 관리합니다. 원 author/license/version 고지, 확인한 로컬 변경과 미확인 upstream 정보는 [출처 기록](.agents/skills/visualize/references/provenance.md)에 구분합니다. 외부 업데이트는 차이를 검토해 승인 범위의 필요한 부분만 반영하며, 개인 설치본이나 외부·전역 원본을 자동 변경하지 않습니다.

~~~text
/prj-visualize 설명할 내용
~~~

## 참고 출처

`prj-memory-execute`가 구현 중 직접 읽는 문서는 설치본에 포함된 [프론트엔드 지침](.agents/skills/frontend-implementation/SKILL.md)과 [백엔드 지침](.agents/skills/backend-implementation/SKILL.md)입니다. 아래 표는 설계에 참고한 버전의 원문을 가리킵니다. 표에 있는 스킬을 따로 설치할 필요는 없습니다.

| 적용 범위 | 참고한 내용 | 원문 |
| --- | --- | --- |
| 프론트엔드 구현 | 새 화면의 사용자와 목적을 확인하고 구현 결과를 화면에서 점검하는 절차 | [Anthropic · Frontend Design](https://github.com/anthropics/skills/blob/41bbe19d1a1a7eaab5e7bb9050a417e5c6cffc8f/skills/frontend-design/SKILL.md) |
| 백엔드·화면 연동 | 구현 전에 요청·응답·오류 계약과 기존 호출자의 기대 동작을 확인하는 방법 | [Addy Osmani · API and Interface Design](https://github.com/addyosmani/agent-skills/blob/63128d0d4515cc074f304c3a429343c5afeff978/skills/api-and-interface-design/SKILL.md) |
| FastAPI 백엔드 구현 | 인증 의존성, 응답 모델, HTTP 상태 코드를 점검하는 예시 | [Microsoft · FastAPI Router](https://github.com/microsoft/skills/blob/4a2873faffc1b101a33a0b59c24713d4ed78142f/.github/plugins/azure-sdk-python/skills/fastapi-router-py/SKILL.md) |
| `execute` 리뷰 | 구현자의 결론을 보기 전에 계약과 변경 내용을 대조하고, 이후 검증 근거로 발견 사항을 재확인하는 절차 | [Addy Osmani · Doubt-Driven Development](https://github.com/addyosmani/agent-skills/blob/301b02b12bff98e4688e6984af6556802322bbde/skills/doubt-driven-development/SKILL.md) |
| 독립 테스터 · 정적 검사 | 저장소에 설정된 타입 검사·린트·포맷 검사를 구분하고 변경 범위에 맞게 선택하는 방법 | [Tyler R. Kendrick · Static Analysis](https://github.com/Tyler-R-Kendrick/agent-skills/blob/046405ac4ec8da6a2dacb0fbb7ef8be3e32f93a9/skills/testing/static-analysis/SKILL.md) |
| 독립 테스터 · API 검사 | 정상·오류 응답의 상태 코드와 호출자가 사용하는 응답 필드를 함께 검증하는 방법 | [Petr Kindlmann · API Testing](https://github.com/petrkindlmann/qa-skills/blob/5087a3461d49da76b1e794d9b0bfbd23f38dc75b/skills/api-testing/SKILL.md) |

UI 작업에서는 아래 두 도구를 사용할 수 있습니다. `modern-web-guidance`는 프론트엔드 지침의 설계 출처이면서 실행 중 관련 기준을 조회하는 선택적 스킬이고, `chrome-devtools-mcp`는 실제 브라우저 동작을 확인하는 도구입니다.

### prj-release-tester

API·UI 관측은 기존 [prj-tester 지침](.agents/skills/tester/SKILL.md#검증-선택)을, 증거에서 민감 정보를 덜어내는 규칙은 [page-capture 캡처 계약](.agents/skills/page-capture/references/capture-contract.md#sensitive-data)을 기준으로 삼았습니다. 설정의 Markdown 표 형식은 [선택적 프로젝트 프로필](.agents/skills/memory-execute/references/project-profile.md#optional-profile)을 참고했습니다.

| 출처 | 반영한 내용 |
| --- | --- |
| [gstack · qa-only](https://github.com/garrytan/gstack/blob/e0b6ca7b403d182634e00bb3d52ced828a3c61d5/qa-only/SKILL.md) · [MIT](https://github.com/garrytan/gstack/blob/e0b6ca7b403d182634e00bb3d52ced828a3c61d5/LICENSE) | 배포 환경에서 발견한 결함은 재현 근거와 함께 보고 |
| [agent-browser · dogfood](https://github.com/vercel-labs/agent-browser/blob/8c15ff9f71ae60c7e99e66afe1e2d4b9bf414fe2/skill-data/dogfood/SKILL.md) · [Apache-2.0](https://github.com/vercel-labs/agent-browser/blob/8c15ff9f71ae60c7e99e66afe1e2d4b9bf414fe2/LICENSE) | 재현 근거를 확인한 뒤 결함으로 기록 |
| [qa-skills · Test Reliability](https://github.com/petrkindlmann/qa-skills/blob/5087a3461d49da76b1e794d9b0bfbd23f38dc75b/skills/test-reliability/SKILL.md) · [MIT](https://github.com/petrkindlmann/qa-skills/blob/5087a3461d49da76b1e794d9b0bfbd23f38dc75b/LICENSE) | 재시도에서만 통과하는 결과를 flaky로 집계 |
| [Compound Engineering · ce-test-browser](https://github.com/EveryInc/compound-engineering-plugin/blob/c8cd09c32deff6836921ef94433f833a8218bb4e/skills/ce-test-browser/SKILL.md) · [MIT](https://github.com/EveryInc/compound-engineering-plugin/blob/c8cd09c32deff6836921ef94433f833a8218bb4e/LICENSE) | 무인 실행에서 직접 응답이 필요한 단계를 사유와 함께 건너뛰는 방식 |
| [Modern Web Guidance · 배포 원본](https://github.com/GoogleChrome/modern-web-guidance-src/tree/0b45137d7cf1fec9c349b56d82f529c04e0db8d0) · [라이선스 안내](https://github.com/GoogleChrome/modern-web-guidance-src/blob/0b45137d7cf1fec9c349b56d82f529c04e0db8d0/README.md#license) | 접근성·성능 점검에서 조회할 웹 표준 기준. 코드 Apache-2.0, 가이드 CC BY 4.0 |
| [Chrome DevTools MCP 1.14.0 · 설정](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/8dd516e3de26ee159a51dae2f3ed58db92ced72a/docs/configuration.md) · [Apache-2.0](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/8dd516e3de26ee159a51dae2f3ed58db92ced72a/LICENSE) | 실행 전용 브라우저, 요청 주소 차단, 민감 헤더 가림, CrUX 끄기 |

### modern-web-guidance (선택적 외부 스킬)

UI 검증이 필요한 작업에서는 `prj-memory-execute`의 `test` 단계에서 [UI Testing](.agents/skills/memory-execute/references/testing.md#ui-testing) 순서에 따라 `modern-web-guidance`로 웹 표준 검증 기준을 먼저 확인한 뒤 실제 브라우저 테스트를 수행할 수 있습니다.

- **GitHub 저장소**: [GoogleChrome/modern-web-guidance](https://github.com/GoogleChrome/modern-web-guidance)
- **공식 가이드 문서**: [Chrome for Developers — Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance)
- **선택적 설치**:

~~~sh
npx skills add GoogleChrome/modern-web-guidance
~~~

이 스킬은 본 저장소에 번들되지 않은 선택적 외부 스킬입니다. 가이드 조회만으로 실제 브라우저 테스트를 대신하지 않으며, 비 UI 작업에는 적용하지 않습니다. 가이드가 미설치·사용 불가이면 가능한 브라우저 테스트로 진행하고, 사용할 수 있는 브라우저 테스트 수단이 모두 없을 때만 UI 정적 대체 경로를 사용합니다.

### chrome-devtools-mcp (선택적 외부 MCP 도구)

실제 브라우저 검증이 필요한 작업에서는 `modern-web-guidance`로 기준을 확인한 뒤, 호스트에 `chrome-devtools-mcp`가 설치·연결되어 있으면 우선 활용해 DOM·스타일·콘솔·네트워크·성능을 확인할 수 있습니다.

- **GitHub 저장소**: [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp)

이 도구는 본 저장소에 번들되지 않습니다. 구현과 독립 테스트에서는 선택 사항이고, 배포 환경 검증에는 연결이 필요합니다. 구현과 독립 테스트에서 미설치·사용 불가 시 자동 설치하지 않고 호스트의 다른 브라우저 도구나 프로젝트 기존 E2E 명령으로 진행하며, 기존 E2E suite가 필수 AC인 경우 수동 MCP 확인으로 대체·생략하지 않습니다.
