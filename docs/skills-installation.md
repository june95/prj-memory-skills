# skills CLI 설치 안내

공식 배포 저장소는 `june95/prj-memory-skills`다. 이전 주소는 `june95/grill-us`다. skills CLI로 `skills/`에 배포된 `prj-*` 스킬 15개 중 필요한 항목을 선택한다.

## 설치

Node.js와 npx가 필요하다. 시험한 skills CLI 1.7.4는 Node.js 22.20 이상을 요구한다. 별도 저장소 빌드는 필요하지 않다.

```sh
npx skills@latest add june95/prj-memory-skills
```

설치할 스킬과 에이전트를 선택한다. 기본은 현재 프로젝트이며 `-g`는 사용자 전역 설치다. 공식 지원 대상은 Codex와 Claude Code다. 다른 에이전트는 이번 호환성 확인 범위에 포함하지 않는다.

아래 두 명령 중 사용할 호스트에 맞는 하나를 실행하면 `prj-memory-explain`만 설치된다.

```sh
npx skills@latest add june95/prj-memory-skills --skill prj-memory-explain -a codex
npx skills@latest add june95/prj-memory-skills --skill prj-memory-explain -a claude-code
```

공식 항목은 `prj-grill-me`, `prj-memory-intake`, `prj-memory-plan`, `prj-memory-execute`, `prj-memory-review`, `prj-memory-explain`, `prj-memory-tidy`, `prj-memory-wiki`, `prj-page-capture`, `prj-visualize`, `prj-frontend-implementation`, `prj-backend-implementation`, `prj-tester`, `prj-release-tester`, `prj-skill-audit`의 15개다. 필요한 공통 문서는 각 스킬 안에 포함하며 다른 스킬 등록을 자동 설치하지 않는다. 후속 작업에 다른 항목이 필요하면 해당 이름을 안내한다.

Codex에서는 `$prj-memory-explain`, Claude Code에서는 `/prj-memory-explain`처럼 선택한다. 스킬/참고 문서가 있는 위치와 작업 프로젝트를 구분하고 `.memory`는 원래 사용자 프로젝트에 보존한다.

## 스킬 검사

`prj-skill-audit`는 사용자가 요청한 스킬을 설치 전이나 설치 후에 검사한다. 알려진 지표와 정해진 위험 행동 패턴만 판단하므로 통과가 안전 보증은 아니다. 설치만으로 검사가 시작되지 않고, 검사는 대상의 코드를 실행하거나 설치·삭제·수정하지 않는다.

```sh
npx skills@latest add june95/prj-memory-skills --skill prj-skill-audit -a codex
npx skills@latest add june95/prj-memory-skills --skill prj-skill-audit -a claude-code
```

다음처럼 요청한다. 대상이나 범위가 모호하면 필요한 선택만 한 번에 하나씩 확인한다.

- "이 로컬 폴더를 설치 전에 검사해 줘."
- "이 공개 GitHub 저장소의 특정 경로를 검사해 줘."
- "이 프로젝트에 설치한 스킬과 출처를 확인해 줘."
- "전역 스킬과 Windows 실행 흔적도 확인해 줘."

Windows 실행 흔적은 명시 요청한 때만 현재 사용자 권한으로 읽으며 설정을 켜거나 바꾸지 않는다. 실행에는 Node.js 22.20 이상이 필요하다.

### 첫 실행 전 지문 대조

검사기는 실행 코드다. 처음 실행하기 전과 업데이트한 뒤에는 설치 폴더의 링크를 확인하고 신뢰하는 공개 커밋의 파일 지문과 대조한다.

1. 신뢰하는 커밋을 정하고 그 커밋의 `skills/build.json`을 저장소에서 직접 확인한다. `files`에서 경로가 `prj-skill-audit/`로 시작하는 7개 항목의 `sha256`이 기준값이다.
2. [스킬 지침의 실행 전 신뢰 확인](../.agents/skills/skill-audit/SKILL.md#실행-전-신뢰-확인)에 있는 확인 명령 중 운영체제에 맞는 하나를 실행한다. 링크를 해소한 실제 폴더를 내고, 링크·재분석 지점·하드 링크가 있으면 `link` 줄만 낸 뒤 어떤 파일도 해시하지 않고 실패한다. 없으면 각 파일의 SHA-256이 나온다. 경로는 그 지침의 작은따옴표 규칙대로만 넣는다.
3. 명령이 오류 없이 끝나고, `link` 줄이 없고, 파일이 그 7개뿐이며 지문이 모두 같을 때만 실행한다. 아니거나, 기준 커밋을 확인할 수 없거나, 설치 출처가 의심되면 그 사본으로 실행하지 않는다.

실행에는 PATH의 `node` 대신 신뢰한 Node의 절대 경로를 쓰며, 명령은 [스킬 지침의 실행](../.agents/skills/skill-audit/SKILL.md#실행)을 따른다. 검사기도 모듈을 불러오기 직전에 폴더가 진입점을 로드한 그 폴더가 아니거나(그 안의 파일은 읽지 않는다), 링크·재분석 지점·하드 링크가 있거나, 모듈 지문이 로드할 때와 다르면 모듈을 불러오지 않고 `untrustedInstall`로 끝난다. 확인 직후의 순간 변경은 막지 못하며 위 대조를 대신하지 않는다.

## 목록·제거·업데이트

### 업데이트 전 버전 진단

변경하기 전에 [`prj-memory-explain`의 버전 진단](../.agents/skills/memory-explain/SKILL.md#skill-versions)을 요청할 수 있다. 호스트와 설치 범위, 확인할 설치 위치·스킬, 비교할 공개 폴더나 커밋을 지정한다. 다음은 경로를 지정한 뒤의 요청 예시다.

> 지정한 Codex와 Claude Code 설치본을 이 저장소의 `skills/`와 비교해 줘. `prj-release-tester`는 제외하고, 개발 입력과 빌드 기록도 따로 확인해 줘. 업데이트는 하지 마.

두 호스트가 한 설치 폴더를 공유하면 파일은 한 번만 비교한다. 설치 기록의 커밋과 실제 파일 차이, 개발 원본과 `skills/build.json`의 차이를 각각 확인한다. 진단 중 설치·빌드·업데이트는 실행하지 않는다. 로컬 파일 일치만으로 원격 최신 여부를 판단할 수 없다.

### 목록과 변경 명령

```sh
npx skills@latest list
npx skills@latest remove prj-memory-explain -a codex
npx skills@latest remove prj-memory-explain -a claude-code
```

전역 목록·제거에는 같은 범위의 `-g`를 사용한다. 제거할 이름과 에이전트·scope를 먼저 확인한다. 설치는 기본 링크 모드와 `--copy`를 선택할 수 있다. Codex 프로젝트 설치는 `.agents/skills`, Claude Code는 `.claude/skills`의 실제 경로와 이름을 확인한다.

~~~sh
npx skills@latest update prj-memory-explain --project
npx skills@latest update prj-memory-explain --global
~~~

skills CLI 1.7.4에서 `update`는 스킬 이름과 프로젝트·전역 범위를 선택할 수 있었다. 이 버전에서는 `check`도 같은 업데이트 함수를 호출하므로 읽기 전용 점검에 사용하지 않는다. 현재 사용하는 버전의 옵션은 `--help`로 확인한다. 연결된 다른 에이전트에도 갱신이 적용될 수 있으므로 먼저 설치 출처와 범위를 확인한다.

## 기존 plugin 사용자

새 public 이름과 실제 읽는 경로를 확인하고 필요할 때 정확한 기존 `grill-us@grill-us` 설치 항목을 직접 제거한다. 기존 프로젝트 `.memory`를 이동하거나 재생성할 필요는 없다. 새 설치를 기존 plugin 설치 성공으로 대신 판단하지 않는다.

~~~sh
codex plugin remove grill-us@grill-us
claude plugin uninstall grill-us@grill-us --scope user
~~~

위 identity와 scope로 설치했던 사용자만 직접 실행한다. 다른 scope/사본은 먼저 설치 목록과 경로를 확인한다. marketplace 전체 제거·cache 강제 삭제·기존 세션 종료는 요구하지 않는다. 옛 이름은 `$grill-us:memory-explain` / `/grill-us:memory-explain`, 새 이름은 `$prj-memory-explain` / `/prj-memory-explain`이다. 마지막 안내용 plugin 릴리스를 추가하지 않는다.

## 병렬 작업에 필요한 스킬

작업 폴더를 나눠 [여러 작업을 나란히 진행](../README.md#여러-작업을-나란히-진행하기)할 때 새로 설치할 스킬은 없다. 쓰는 단계의 스킬만 있으면 된다.

| 하려는 일 | 스킬 |
| :--- | :--- |
| 나란히 할 수 있는 작업의 제안 | `prj-memory-plan` |
| 배정과 폴더 준비, 각 폴더의 작업, 결과 모으기·통합·기준 브랜치 반영 | `prj-memory-execute` |
| 두 진행률과 멈춘 이유 확인 | `prj-memory-explain` |
| 끝난 작업 폴더 정리 | `prj-memory-tidy` |
| 새 Task 등록과 배정한 작업에 주는 영향 확인 | `prj-memory-intake` |
| 작업 폴더의 변경 검토 | `prj-memory-review` |

- 스킬마다 필요한 안내와 도우미가 들어 있어 하나만 설치해도 그 단계의 일을 할 수 있다. 실행에는 Node.js와 Git이 필요하다.
- 프로젝트 범위로 설치했다면 새 작업 폴더에서도 스킬이 보이는지 확인한다. Git으로 추적하지 않는 스킬 폴더는 새 worktree에 복사되지 않는다. 이때는 전역(`-g`) 설치본을 쓴다. 작업 폴더에 따로 설치하면 추적하지 않는 파일이 남아 나중에 폴더 정리가 보류될 수 있다.
- 이미 쓰던 `.memory`는 옮기거나 바꾸지 않아도 된다. 병렬 배정을 승인하기 전에는 관리 폴더를 만들지 않는다. `.memory`를 Git으로 추적하는 프로젝트에서는 병렬 배정을 할 수 없고, 한 폴더에서 진행하는 방식은 그대로 쓴다.

## 다른 스킬과 함께 쓸 때

Claude Code와 Codex는 설치된 스킬의 description을 보고 요청마다 스킬을 스스로 고른다. 역할이 비슷한 스킬이 함께 있으면 의도와 다른 스킬이 켜지거나 여러 스킬이 함께 켜질 수 있다.

- 특정 스킬을 확실히 쓰려면 이름으로 직접 부른다. Claude Code는 `/prj-visualize`, Codex는 `$prj-visualize`처럼 쓴다.
- 시각화·캡처·리뷰처럼 역할이 겹치는 외부 팩이나 전역 스킬을 함께 설치하면 자동 선택이 겹칠 수 있다.
  - 호스트에 기본으로 들어 있는 스킬도 마찬가지다.
  - 2026-11-03 측정에서는 대시보드 시각화 요청 3회 모두 Claude Code 번들 `dataviz`가 켜졌다. `prj-visualize`는 그중 1회만 함께 켜졌다.
- 같은 이름을 프로젝트와 사용자 전역(`-g`)에 함께 설치했을 때 어느 쪽을 읽는지는 확인하지 않았다. 한 scope에만 두는 것을 권장한다.
- 측정 근거와 한계는 [호환성 안내의 실제 발동 측정](skills-compatibility.md#실제-발동-측정)에 있다. 이 저장소는 외부 팩의 description이나 본문을 저장하지 않는다.

## 검증 범위

### 공개 저장소와 전역 설치

2026-12-11에 [커밋 fdf30b9](https://github.com/june95/prj-memory-skills/commit/fdf30b91ba07ab135553b40d5cda8197f1626553)를 올린 뒤 원격 `main`이 같은 커밋을 가리키는지 확인했다. 2026-12-12에는 [커밋 047bc44](https://github.com/june95/prj-memory-skills/commit/047bc449c5d5d7255e393b1e21dcd7a858e1a403)에서 다음 항목을 확인했다.

- Windows에서 skills CLI 1.10.1로 공개 스킬 14개 중 `prj-release-tester`를 제외한 13개를 지정해 Codex 전역 설치본을 갱신했다.
- 설치 기록 13개의 커밋이 일치했고, 설치 파일 456개가 해당 커밋의 배포 파일과 바이트 단위로 일치했다. Claude Code의 기존 연결 13개가 각각 같은 설치 폴더를 가리키는 것도 확인했다.
- 이 확인은 선택한 13개의 설치 상태에 한정한다. 두 호스트에서 스킬을 직접 호출하거나 `prj-release-tester`까지 포함한 전체 설치를 시험하지 않았다.

### 이전 호환성 시험

2026-11-03 당시 공개 스킬은 9개였다. Windows에서 Node.js 26.12.1과 skills CLI 1.7.4를 사용해 기본·전체 검색 결과와 두 호스트의 전체·단독 설치 파일을 대조했다. Codex 0.166.0과 Claude Code 2.1.316에서 각각 설명·리뷰·인터뷰를 호출해 설치된 지침을 읽고 시험 자료·Git 상태·설치 파일을 보존하는지 확인했다. [당시 호스트 호출 결과](skills-compatibility.md#실제-native-호출)와 [2026-11-04에 별도로 측정한 prj-memory-tidy](skills-compatibility.md#2026-11-04-prj-memory-tidy-추가-뒤-측정)를 참고한다.

### 로컬 배포 검사

공개 항목은 [배포 계약](skills-distribution.md#원본과-public-이름)에 따라 생성한다. 개발 원본과 CodeBurn은 기본 검색에서 숨긴다. `internal` 표시는 접근 제어 기능이 아니다. `node scripts/validate-skills.mjs`의 로컬 회귀 검사는 고정 버전의 skills CLI로 격리된 환경에서 설치 파일을 대조한다. 병렬 작업에 쓰는 여섯 스킬은 하나씩 따로 복사한 상태에서 링크와 도우미 실행도 확인한다. 실제 GitHub 주소에서 설치한 결과와 각 호스트의 실행 동작은 별도로 검증한다.
