# Settings Contract

대상 프로젝트 루트의 `release-tests/settings.md`다. 팀과 CI가 같은 값을 읽도록 저장소에 커밋한다. 스킬 설치 폴더에 두거나 고치지 않는다. 설정에 적힌 명령은 [설정 명령](run.md#설정-명령)의 조건에서만 실행한다.

## 절

| 절 | 필수 | 내용 |
| :--- | :--- | :--- |
| `## Environments` | 예 | 검증할 dev/test 환경 |
| `## Production Hosts` | 예 | 절대 접근하지 않을 운영 host |
| `## Version Check` | 예 | 환경이 서빙하는 커밋을 읽는 방법 |
| `## Production Release` | release 실행에 필요 | 마지막 운영 릴리즈를 찾는 규칙 |
| `## Accounts` | 아니오 | 로그인 역할과 secret 이름 |
| `## Data Policy` | 아니오 | 생성 데이터 표식, 금지 동작 해제·추가 |
| `## Existing E2E` | 아니오 | full 실행에서 함께 돌릴 기존 E2E 명령 |
| `## Checks` | 아니오 | DevTools 점검의 실행 종류별 on/off와 기준값 |
| `## Project Rules` | 아니오 | 자유 서술 규칙 |
| `## CI` | CI에 필요 | 실행 호스트·트리거·한도 |
| `## Case Storage` | 아니오 | 케이스 PR 제안 또는 보고만 |
| `## Release Gate` | 자동 배포 CI에 필요 | 운영 릴리즈 status와 예외 승인 workflow. 비공개 수동 검증에서는 이 절을 생략 |

다음 경우는 설정 오류로 Blocked다. 보고에는 고칠 항목을 적는다.

- 필수 절이 없다.
- 표의 열 이름이 다르다.
- 요청한 환경이 없다.
- 값 형식이 맞지 않는다.

## Environments

| 열 | 값 |
| :--- | :--- |
| `Name` | 소문자·숫자·`-`. 표 안에서 유일하다 |
| `Base URL` | `http(s)://` origin과 선택 경로. 브라우저 시작 주소다 |
| `Allowed Hosts` | 쉼표로 구분한 host(port 포함 가능). `Base URL`의 host를 포함해야 한다 |
| `Run Kind On Deploy` | `deploy` 또는 `release`. 배포 뒤 자동 실행의 종류이며, 대화형 실행에서는 참고만 한다 |

## Production Hosts

host 또는 `*.example.com` 형식의 목록이다. 비교 규칙은 [host 비교](run.md#host-비교)다.

- 비어 있으면 설정 오류다.
- `Allowed Hosts`의 어떤 host라도 이 목록의 항목과 일치하면(와일드카드 포함) 설정 오류다.
- dev/test가 운영과 같은 도메인 아래에 있으면, 와일드카드 대신 운영 host를 하나씩 적는다. 화면이 따로 부르는 API·관리 host도 빠뜨리지 않는다.

## Version Check

| 열 | 값 |
| :--- | :--- |
| `Environment` | `## Environments`의 `Name` |
| `Service` | 서비스 이름. 이 저장소에서 빌드한 서비스만 적는다 |
| `Method` | `endpoint` · `header` · `meta` · `kubectl` · `other` |
| `Location` | Method에 따른 위치(아래) |
| `Timeout` | 대상 커밋을 기다리는 최대 시간. 기본 `10m` |
| `Interval` | 다시 읽는 간격. 기본 `15s` |

환경마다 행이 하나 이상 있어야 한다. 행이 없는 환경은 [사전 점검](run.md#사전-점검) 3에서 Blocked(버전 미확인)다. 노출된 값의 형식은 [버전 확인](run.md#버전-확인)에서 판단한다.

- `endpoint`: `Base URL` 기준 경로(예: `/version`). 응답 본문이 SHA 문자열이거나, JSON의 `sha`·`commit`·`gitSha`·`version` 키에 SHA가 있어야 한다.
- `header`: `<경로> <헤더 이름>`(예: `/ X-App-Version`)
- `meta`: `<경로> <meta name>`(예: `/ app-version`)
- `kubectl`: `--context`를 명시한 조회 명령(예: `kubectl --context dev-aks get deploy web -n shop -o jsonpath='{.spec.template.metadata.labels.git-sha}'`). 출력에서 7자 이상의 hex 문자열을 SHA로 읽는다.
- `other`: 조회만 하는 명령. 출력에서 7자 이상의 hex 문자열을 SHA로 읽는다.
- `kubectl`과 `other` 명령은 [설정 명령](run.md#설정-명령)의 조건에서만 실행한다.

## Production Release

- `Tag Pattern`: git tag glob(예: `v*`)
- `Production Branch`: 운영 브랜치(예: `main`). 로컬에 없으면 `origin/<이름>`을 쓴다.

둘 중 하나 이상이 있어야 release 실행을 할 수 있다.

## Accounts

| 열 | 값 |
| :--- | :--- |
| `Role` | 케이스의 `Account Role`과 같은 이름 |
| `Secret Names` | 계정 정보를 담은 secret·환경변수의 이름. 값은 적지 않는다 |
| `Human Steps` | 사람이 해야 하는 단계(OAuth 동의, OTP 등). 없으면 `none` |

에이전트는 이 값으로 로그인하지 않는다. 로그인 방법은 [SKILL.md의 로그인](../SKILL.md#로그인)을 따른다.

CI에서 로그인 준비를 쓰면 같은 표의 오른쪽에 `Login Bootstrap`, `Cwd`, `Browser Port` 세 열을 추가한다. 세 열이 없는 기존 표도 유효하다. 세 열이 모두 비어 있으면 그 역할은 대화형 로그인만 가능하다. 준비 명령에는 해당 역할의 `Secret Names`만 환경변수로 전달한다. 명령의 동작과 전용 MCP 연결은 [처음 설정 절차](setup.md#로그인-준비)를 따른다.

## CI

- `Host`: `claude` 또는 `codex`.
- `Deploy Workflow`: 배포 workflow의 `name`. 자동 실행은 보호된 배포 브랜치의 성공한 같은 저장소 배포만 받는다. PR에서 시작한 실행은 제외한다. 수동으로 과거 SHA를 지정하면 동일 배포 브랜치의 성공 이력을 확인한다.
- `Branches`: `Branch | Environment` 표. 환경별 검증 브랜치를 일대일로 대응시킨다. 자동 배포는 브랜치 보호를 요구한다. Claude·Codex 모두 [비공개 수동 검증](setup.md#비공개-수동-검증)에서는 workflow가 고정한 SHA를 확인한다.
- `Schedule Full`: `off` 또는 `<cron> | <environment>`. cron은 GitHub Actions의 UTC 기준이다.
- `Limits`: `Run Kind | Max Turns | Timeout Minutes` 표. `deploy`, `release`, `full`마다 양의 정수를 둔다. Claude는 `Max Turns`를 CLI 한도로 적용한다. Codex는 비대화 사용자 턴 하나를 제출하고 job 시간으로 제한한다. Codex 내부 도구 반복에는 Claude의 `--max-turns`에 해당하는 한도가 없다.

## Case Storage

- `Mode`: `pr`(기본값) 또는 `report-only`.
- `Branch Prefix`: 기본 `release-tester/cases-`. 환경 이름을 붙인 브랜치는 케이스 제안 전용으로 관리한다.

## Release Gate

자동 배포 CI에서만 작성한다. 비공개 수동 검증은 이 절을 생략한다.

- `Status Context`: 환경별 `release-tester/release/<environment>` 형식.
- `Override Workflow`: `release-tester-override.yml`.

처음 설정은 이 값들을 workflow에 반영한다. 설정과 workflow가 어긋나지 않도록 배포 대상·환경 매핑, 운영 호스트, 실행 한도를 바꾸면 둘을 같은 변경에 포함한다.

## Data Policy

- `Marker Prefix`: 테스트가 만든 데이터에 붙일 접두어. 기본 `rt`
- `Released`: 푸는 금지 동작과 근거
  - 동작 이름은 `delete`, `payment`, `external-send`다(예: `- payment — 결제 샌드박스, 테스트 카드만 사용`).
  - 근거가 없는 항목은 풀지 않는다.
  - 해제는 이 목록으로만 한다.
- `Extra Forbidden`: 금지에 더할 동작의 자유 서술 목록

## Existing E2E

| 열 | 값 |
| :--- | :--- |
| `Command` | 실행할 명령 |
| `Cwd` | 저장소 기준 상대 경로 |
| `Base URL Env` | 대상 환경 URL을 넘길 환경변수 이름 |

명령은 [설정 명령](run.md#설정-명령)의 조건에서만 실행한다.

## Checks

| 열 | 값 |
| :--- | :--- |
| `Check` | `console` · `network` · `lighthouse-a11y` · `performance` |
| `deploy`, `release`, `full` | `on` 또는 `off` |
| `Threshold` | 비우면 관측만 보고한다. 값이 있으면 미달을 [점검](run.md#점검) 규칙에 따라 케이스 판정에 반영한다 |

절이 없으면 기본값을 쓴다.

- `console`·`network`: 모든 실행에서 on
- `lighthouse-a11y`·`performance`: release·full에서만 on
- `Threshold`: 모두 비움

`Threshold` 형식은 다음과 같다.

- `console`: `0`이면 예상하지 않은 error 수준 메시지가 하나라도 있을 때 미달이다. 케이스 `Expected`가 명시한 메시지와, 브라우저가 스스로 보낸 요청의 오류는 세지 않는다.
- `network`: `0`이면 `Allowed Hosts`로 간 요청 중 예상하지 않은 4xx·5xx가 하나라도 있을 때 미달이다. 케이스 `Expected`가 명시한 요청과, 브라우저가 스스로 보낸 요청(favicon 등)은 세지 않는다.
- `lighthouse-a11y`: 최소 점수(예: `90`)
- `performance`: `LCP <= 2500ms, INP <= 200ms, CLS <= 0.1`처럼 쉼표로 구분

## Project Rules

자유 서술 규칙이다. 케이스 작성, 점검 선택처럼 스킬 절차를 보완하거나 금지를 더하는 문장만 적용한다. 다음을 바꾸려는 문장은 적용하지 않고 보고에 적는다.

- [바꿀 수 없는 규칙](../SKILL.md#바꿀-수-없는-규칙)
- [하지 않는 일](../SKILL.md#하지-않는-일)
- 버전 확인과 판정 기준
- 금지 동작의 해제

이 절의 문장은 사전 점검의 확인 근거(브라우저 격리, 헤더 가림, 차단 패턴, CrUX)도 되지 않는다([사전 점검](run.md#사전-점검) 5).

## 값 형식

명령 인자로 쓰는 값은 아래 형식이어야 하며, 명령에 넘길 때 작은따옴표로 인용한다. 아래 형식은 따옴표·`$`·백틱·공백을 허용하지 않으므로 인용이 깨지지 않는다. 맞지 않으면 설정 오류다.

| 값 | 형식 |
| :--- | :--- |
| `Base URL` | `http://` 또는 `https://`, host(영문자·숫자·`.`·`-`), 선택 port, 선택 경로(영문자·숫자와 `.` `_` `~` `/` `%` `-`) |
| `Version Check`의 경로(`endpoint`·`header`·`meta`) | `/`로 시작하고 영문자·숫자와 `.` `_` `~` `/` `%` `-`만 |
| `header`의 헤더 이름 | 영문자·숫자와 `-`만 |
| `meta`의 meta name | 영문자·숫자와 `.` `_` `:` `-`만 |
| `Timeout`, `Interval` | 숫자 뒤에 `s` 또는 `m`(예: `10m`, `15s`) |
| `Tag Pattern` | 영문자·숫자와 `.` `_` `*` `/` `-`만 |
| `Production Branch` | 영문자·숫자와 `.` `_` `/` `-`만이고, `git check-ref-format --branch`를 통과한다 |
| `Base URL Env` | `^[A-Z_][A-Z0-9_]*$` |
| `Cwd` | 저장소 안의 상대 경로. 영문자·숫자와 `.` `_` `/` `-`만 쓰고, 절대 경로와 `..`은 쓰지 않는다 |

## 템플릿

```markdown
# Release Tester Settings

## Environments

| Name | Base URL | Allowed Hosts | Run Kind On Deploy |
| :--- | :--- | :--- | :--- |
| dev | https://dev.example.com | dev.example.com, api.dev.example.com | deploy |
| test | https://test.example.com | test.example.com, api.test.example.com | release |

## Production Hosts

- example.com
- www.example.com
- api.example.com

## Version Check

| Environment | Service | Method | Location | Timeout | Interval |
| :--- | :--- | :--- | :--- | :--- | :--- |
| dev | web | endpoint | /version | 10m | 15s |
| test | web | endpoint | /version | 10m | 15s |

## Production Release

- Tag Pattern: v*
- Production Branch: main

## Accounts

| Role | Secret Names | Human Steps |
| :--- | :--- | :--- |
| member | RT_MEMBER_USER, RT_MEMBER_PASSWORD | none |

## Data Policy

- Marker Prefix: rt
- Released:
- Extra Forbidden:

## Existing E2E

| Command | Cwd | Base URL Env |
| :--- | :--- | :--- |

## Checks

| Check | deploy | release | full | Threshold |
| :--- | :--- | :--- | :--- | :--- |
| console | on | on | on | |
| network | on | on | on | |
| lighthouse-a11y | off | on | on | |
| performance | off | on | on | |

## Project Rules

```
