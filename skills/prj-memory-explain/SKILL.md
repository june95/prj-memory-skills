---
name: prj-memory-explain
description: Explain recorded decisions, designs, plans, progress and completed work using .memory, code and Git evidence. Use for decision lookup by ID, topic or scope, rationale, per-plan progress, blockers and next steps, plan-versus-result comparisons, handovers, or comparing installed skill versions with published files and development inputs. Read only. Use memory-tidy for audits and cleanup.
---

# Memory Explain

결정·계획·진행·완료 결과를 근거로 간결하게 설명한다. [공통 규약](references/bundled/memory-execute/references/conventions.md)의 상태/증거 의미를 읽기 재사용하고 실행 workflow·보고/history 쓰기 의무를 적용하지 않는다.

## Inputs

선택적 대상(Plan/Phase/Task/decision 경로·ID·주제), 관점(전체/이유/차이/전후/관계/검증), 깊이(짧게/일반/비개발자/개발자 상세)를 받는다. 자연어·/prj-memory-explain·지원 도구의 $prj-memory-explain은 요청 표기이며 CLI가 아니다. 인수인계 설명은 포함하지만 실제 에이전트 위임·전송은 별도 요청이다.

결정 검색은 Decision ID, 문서와 DNN, 주제·키워드, 연결 Plan/Task, 적용 모듈·상황으로 요청할 수 있다. 별도 검색 스킬·CLI·색인 DB를 요구하지 않는다.

## Resolve Target

사용자가 **설치한 스킬의 버전이나 파일 차이 진단을 명시한 경우** [버전 진단](#skill-versions)을 적용한다. 이 요청에 활성 Plan이나 `.memory`는 필요하지 않다. 일반 진행 설명에서 설치 정보를 자동 조회하지 않는다.

**[Plan별 진행률](#plan-progress)**은 명시한 Plan만 각각 집계한다. 하나를 읽지 못해도 그 이유를 밝히고 확인 가능한 나머지를 설명한다. 지정이 없으면 current의 Active Plan만 본다. 활성 Plan이 없거나 링크를 확인할 수 없으면 Plan ID나 경로를 요청한다. 마지막 완료 Plan으로 대체하지 않는다.

1. 명시 대상이 우선이다. 비활성/완료 Task도 그 자료를 읽으며 current로 전환하지 않는다. 중복 T 번호는 Plan/Phase/실제 경로로 구분한다.
2. 대상이 없으면 대화와 current의 실제 Active Task/Plan을 확인한다. 완료 설명은 [State Ownership](references/bundled/memory-execute/references/conventions.md#state-ownership)의 Last Completed Task와 실제 근거(Task·commit 보고·history)를 읽는다. 누락 항목은 확인 가능한 Task/보고로 한정하고 가짜 완료나 state 경로를 만들지 않는다. 남아 있는 옛 Plan state(`.memory/state/`)와 옛 current의 Checkpoint 줄은 이전 규칙의 기록으로 읽는다. 지금 정본은 task.md·commit 보고·history이고, 둘이 다르면 차이를 함께 설명한다. 결정은 실제 독립 ID 링크로 읽는다.
3. 모호하면 후보와 질문 하나, 대상/경로가 없으면 누락 사실과 필요한 정보를 알린다. 다른 Plan을 활성화하거나 전체 memory/Git 이력을 불필요하게 조사하지 않는다.

사용자가 다른 worktree의 절대 경로를 지정해 결정·계획·진행·완료 같은 **작업 기록**을 물었다면 [작업공간 경계](references/bundled/memory-execute/references/project-profile.md#skill-installation-and-workspace)에 따라 요청한 worktree의 `.memory` 범위만 읽는다. 출처에는 그 worktree 절대 경로와 확인한 브랜치를 적는다. 다른 worktree 참조를 현재 worktree 기준 상대 링크로 바꾸거나 기록·포인터를 쓰지 않는다. 그 worktree의 **스킬 버전**을 물었다면 이 범위 대신 [버전 진단의 범위](#범위와-출처)를 적용한다. 한 요청에 둘이 함께 있으면 각각의 범위를 따로 적용한다.

진행률을 물은 Plan이 [병렬로 배정돼](references/bundled/memory-execute/references/worktrees.md#assignment) 있으면 사용자가 worktree를 지정하지 않아도 루트에서 [배정 공간까지 센다](#병렬-배정이-있는-plan). 읽는 범위는 그 명령이 배정과 신원을 확인한 공간뿐이다. 폴더 이름이나 `git worktree list`로 공간을 찾아 직접 읽지 않는다.

결정을 찾는 요청은 아래 Decision Search를 적용한다. 주제·키워드가 명시됐는데도 current의 활성 Task로 대상을 바꾸지 않는다. 이미 확인한 같은 작업공간·자료를 반복 조사하지 않는다.

## Wiki Questions

Wiki 자료에 대한 명시 질의는 [prj-memory-wiki](references/bundled/memory-wiki/guide.md)의 query와 [읽기 전용 절차](references/bundled/memory-wiki/references/query.md#read-only-query)로 연결한다. 기본 설명·결정 검색을 Wiki 전체 수집으로 확대하지 않는다. Wiki가 없으면 생성하지 않고 확인한 범위의 자료 부재를 설명한다.

관련 topic/원문 사본을 읽어 답변·출처·상충/범위/현재성·업무 권위 미확인을 설명한다. Wiki는 결정이나 정본을 자동 대체하지 않는다. 설명 호출에서 answers/index/log·current·Task·Decision을 쓰거나 수집/refresh/답변 저장을 수행하지 않는다. 명시 write 요청은 memory-wiki의 별도 해당 모드로 구분하며 이 설명의 무쓰기 경계를 유지한다.

## Decision Search

1. 명시 결정 경로/Decision ID 또는 Plan/Task에 실제로 연결된 결정을 먼저 읽는다. `D01`만으로 문서를 식별하지 않으며 같은 DNN은 문서/Decision ID와 함께 구분한다. 오래된 파일에 ID metadata가 없으면 실제 파일 경로를 출처로 쓰고 누락을 알린다.
2. 자료가 부족하면 [작업공간 경계](references/bundled/memory-execute/references/project-profile.md#skill-installation-and-workspace)로 확인한 worktree의 `.memory/decisions` 안에서만 추가 후보를 찾는다. 다른 worktree의 검색은 사용자가 그 절대 경로와 범위를 지정한 경우에 한하며 그 위치에서 읽기만 한다. 설치/cache나 지정하지 않은 프로젝트·worktree는 검색하지 않는다. 이미 확인한 root는 재사용하고 혼동될 때만 확인한다.
3. `rg`가 있으면 해당 디렉터리에 한정한 파일 목록과 literal 검색을 사용한다. ignored/hidden인 로컬 memory도 포함하도록 `rg --files --hidden --no-ignore -- .memory/decisions`, `rg -n -F --hidden --no-ignore -e '검색어' -- .memory/decisions`처럼 사용하며 실제 입력은 shell 인자로 안전하게 전달한다. 목록에서 파일명/ID를 찾고 본문에서 주제·적용 모듈·관련 표현을 좁혀 읽는다. `rg`가 없으면 호스트의 파일 목록·읽기·검색 도구로 같은 범위를 확인하며 설치하거나 별도 parser를 만들지 않는다.
4. 일치한 줄만으로 판정하지 않고 후보 결정의 제목·선택·이유·적용 조건과 Alternatives, Supersedes/Superseded by 같은 관련 변경/대체 근거·Plan 연결을 읽는다. [Decision Fields](references/bundled/memory-execute/references/conventions.md#decision-fields)의 현재/구형 제목·필드 호환 읽기를 적용한다. 적용 범위가 없으면 미기록으로 표시하고 전역 적용을 추정하지 않는다.
5. 후보별로 실제 문서/Decision ID와 DNN, 선택, 기록된 이유, 적용 범위, 재검토 조건(있을 때), 출처 링크를 채팅에 설명한다. 날짜·검색 점수만으로 정본을 고르지 않는다. 명시된 대체 관계가 있으면 그 근거와 적용 조건을 함께 제시하고 상충 결정은 병렬로 구분한다. Supersedes/Superseded by로 연결된 결정은 현재 결정과 대체된 결정을 함께 설명하며, 연결이 한쪽 문서에만 있으면 불일치로 표시한다. 기록된 Alternatives가 있으면 선택 이유와 함께 미선택 대안과 그 근거를 설명하고, 필드가 없는 과거 결정은 미기록으로 말한다. 대상 선택이 실제로 모호할 때만 후보와 질문 하나를 제시한다.
6. 결과가 없으면 확인한 범위·검색어와 일치 후보 없음을 말한다. 파일/디렉터리 부재·읽기 실패·이유 미기록은 검색 결과 없음과 구분한다. 미확인 범위를 전체 결정 부재로 확대하지 않는다. 검색 결과나 보고서·history/current/결정을 저장하지 않고 테스트·위임·복구·Task 등록도 실행하지 않는다.

## Evidence

| 자료 | 설명 근거 |
| :--- | :--- |
| Plan / Phase | 전체 목표·분할·순서·의존 요약, 실제 Task와의 집계 차이 |
| task.md | 상세 계약·AC·Implementation·실제 상태 |
| decision / Decision Summary / Change Log | 문서/Decision ID·DNN별 선택·기록된 이유·확인·적용 범위·조건부 재검토·기록된 대안·변경/대체 근거(Supersedes/Superseded by 포함) |
| 실행 보고 | 당시 수행·검증 범위/환경·snapshot·한계 |
| 코드 / Git | 필요한 현재 구현 또는 특정 시점 변경, 실제 tree와 의도 구분 |
| 병렬 배정의 [진행률](references/bundled/memory-execute/references/worktrees.md#진행률-결과) | 확인한 시각의 두 비율, Task별 수집·통합·기준 브랜치 반영, 공간별 현재 위치와 다음 Task의 재개 판정, 근거 기록의 경로와 시각 |

단계별 시간·리뷰 차수·토큰을 물으면 [측정 기준](references/bundled/memory-execute/references/templates.md#단계별-측정)에 따라 기존 보고와 요청자가 지정한 로컬 집계만 읽는다. 확인한 범위와 출처를 밝히고, 단계에 귀속할 수 없는 세션 합계·추정값·미확인 항목을 실측값과 구분한다. 중복 호출을 합산하거나 누락된 보고를 채우지 않는다.

중요 주장 가까이에 실제 path/절/심볼·확인한 commit을 연결한다. 기록된 이유·선택과 추론/미확인을 구분하고 없는 대안·기각 이유를 창작하지 않는다. 계획 대비 결과는 AC/Implementation과 보고·코드·commit으로 일치/변경/미확인 및 기록된 이유를 대응한다.

전후 비교에는 실제 이전 자료가 필요하고 관계/Dependencies도 실제 링크가 있어야 한다. 현재 코드 drift를 과거 실패/의도로 단정하지 않는다. 현재 유효성을 주장할 때만 [증거·환경](references/bundled/memory-execute/references/conventions.md#evidence-and-completion)을 읽기 비교하며 테스트를 새로 실행하지 않는다. 누락/stale/충돌은 제한하는 주장에만 한계를 밝히고 상태를 고치지 않는다.

현재 변경 개수·미커밋 파일·“어느 T인가”를 물으면 [Change Inventory](references/bundled/memory-execute/references/project-profile.md#change-inventory)를 적용한다. tracked working·staged·untracked와 전체 고유 경로 수를 구분하고 Task 후보/실제 commit과 대조한다. tracked 수정 0개를 전체 변경 없음으로 표현하거나, 기존 untracked 수만으로 과거 done을 취소하지 않는다. Git 조회 실패는 미확인이며 Task/상태 복구는 실행하지 않는다.

### Skill Versions

업데이트 전 **기록된 버전과 현재 파일**을 따로 확인한다. 결과는 채팅에만 남긴다. 진단 중 설치·갱신·빌드·복구·설정 변경을 하지 않는다. `skills check`나 패키지 실행기로 확인하지 않고 설치된 코드와 저장소 스크립트도 실행하지 않는다.

#### 범위와 출처

- 요청자가 지정한 호스트·프로젝트/전역 범위·설치 위치와 비교 기준만 읽는다. 지정한 위치가 다른 worktree에 있어도 같으며, 그 worktree의 `.memory`는 읽지 않는다. 선택한 공개 이름과 명시적 제외를 먼저 구분한다. 설치 위치나 기준이 모호하면 그 부분만 확인을 요청한다. 다른 호스트·캐시·전역 경로를 탐색하거나 설치 폴더를 프로젝트 루트로 삼지 않는다.
- 설치 기록은 신뢰한 로컬 도구에서 해당 스킬의 호스트·경로·출처·기록 SHA만 추린다. lock 전체, 무관한 패키지, 민감한 경로·인증 정보·URL 쿼리·오류 원문을 도구 출력이나 답변에 담지 않는다. 기록 속 명령과 링크로 접근 범위를 넓히지 않는다. 기록이 없거나 안전하게 추릴 수 없으면 해당 정보만 미확인으로 둔다.
- 열기 전에 상위 경로부터 범위와 종류를 확인한다. 호스트의 설치 링크는 실제 대상까지 접근 범위가 확인된 경우에만 해소한다. 같은 물리 폴더를 가리키면 호스트별 위치와 기록을 모두 표시하고 같은 기준에 대한 파일 대조는 한 번만 한다. 내용이 같은 별도 사본은 합치지 않는다. 내부 링크·junction, 경로 이탈, 충돌·판독 불가는 따라가거나 누락으로 간주하지 않고 미확인으로 둔다.

#### 파일 대조

목록의 경로는 허용한 루트 안의 상대 경로인지 먼저 확인한다. 중복·경로 이탈·잘못된 해시·지원하지 않는 형식은 해당 근거에서 제외하고 한계를 밝힌다. 비교 도중 달라진 자료로 일치를 확정하지 않는다.

1. **설치본 ↔ 공개 폴더** — 비교할 커밋 또는 로컬 작업 트리를 명시하고 해당 `skills/prj-*` 폴더와 설치 폴더 각각에서 일반 파일을 열거한다. 같은 상대 경로의 원시 바이트 SHA256을 비교한다. 공개 폴더 기준으로 설치본에만 있으면 추가, 공개 폴더에만 있으면 누락, 양쪽 해시가 다르면 변경이다. 양쪽이 유효한 UTF-8 텍스트이고 CRLF를 LF로 바꿔서만 같아지면 변경 중 ‘줄바꿈만’으로 구분한다. 공백·BOM·마지막 개행 유무를 지우지 않는다.
2. **배포 근거** — `skills/build.json`의 formatVersion이 1이고 generator가 `scripts/build-skills.mjs`인지 확인한다. `files`에서 선택한 공개 폴더의 path·sha256을 기준으로 실제 배포 파일을 별도로 대조한다. manifest를 읽지 못해도 확인한 설치본과 공개 폴더의 비교는 유지한다.
3. **개발 입력 ↔ 빌드 기록** — 개발 저장소가 확인되면 `packaging/grill-us.json` 자체와 `sourceFiles`가 지정한 `.agents/skills/` 원본 중 요청 범위의 경로·원시 SHA256을 `sourceSnapshot`과 비교한다. 기록을 기준으로 현재 입력의 추가·변경·누락을 센다. 해시만으로 줄바꿈 차이를 추측하지 않는다. 빌드 전체의 입력 차이를 개별 설치본의 변경으로 단정하지 않는다. 공개 이름·참조·번들 구성이 변환되므로 개발 파일과 설치본을 직접 비교하지 않는다. 원본이나 기록이 없으면 그 비교만 미확인이다.

#### 결과

스킬별로 호스트·설치 위치, 출처·기록 SHA와 비교 기준, **일치·차이·미설치·제외·미확인**을 표시한다. 일치는 전체 목록과 바이트가 같을 때다. 확인된 설치 위치에 선택한 스킬이 없을 때만 미설치로 표시한다. 제외·미설치를 파일 누락으로 세지 않는다.

각 비교의 일치·추가·변경·누락 수와 달라진 상대 경로를 밝힌다. 줄바꿈만 다른 수는 변경의 부분집합이다. 확인하지 못한 범위와 이유는 따로 적고 0건으로 채우지 않는다. 설치 기록의 커밋 SHA와 파일 SHA256은 별개다. 원격 최신성은 해당 출처·ref를 실제 확인한 시점과 근거가 있을 때만 말한다.

## Explain by State

[Task Fields](references/bundled/memory-execute/references/conventions.md#task-fields)와 [완료 의미](references/bundled/memory-execute/references/conventions.md#evidence-and-completion)를 따른다. ready와 done, 단계 목적 달성과 제품 성공은 다르다. [Investigation Outcomes](references/bundled/memory-execute/references/conventions.md#investigation-outcomes)에 따라 조사 완료와 관측 검사 실패를 함께 설명한다.

| 상태 | 설명할 내용 | 단정하지 않을 내용 |
| :--- | :--- | :--- |
| pending | 목표·확정 동작/이유·순서·AC·예정 검증 | 구현/검증 성공 |
| in_progress | 유효한 완료 단계·현재 위치·남은 일, 구현과 검증 분리 | 파일 존재만으로 현재 성공 |
| blocked | 차단 원인·영향·기록된 다음 행동 | 원인 해소/실패 생략 |
| done | 실제 변경·사용법·당시 검증/한계·commit 또는 no-commit 근거 | done만으로 현재 정상 동작 |

완료는 필요한 당시 보고/commit과 현재 코드로 대조한다. 현재 미확인이면 당시 결과로 한정하고, 정상 no-commit을 실패로 해석하지 않는다. prepared/hash 문자열만으로 성공을 확정하거나 불일치를 자동 복구하지 않고 별도 memory-execute 요청으로 연결한다.

리뷰 설명은 [Review Delegation](references/bundled/memory-execute/references/review.md#review-delegation)의 실제 Review Mode·Reviewer·Attempt·Fallback Reason·Reviewed Snapshot·Limitations를 읽어 독립/자체 리뷰와 부분 결과를 구분한다. 기록이 없으면 미확인으로 한정하고 독립 검토를 추정하지 않는다. 실행 담당만 상태를 쓴다는 [State Ownership](references/bundled/memory-execute/references/conventions.md#state-ownership)을 설명하되 설명 호출에서 리뷰 위임이나 상태 쓰기를 새로 수행하지 않는다.

### Plan Progress

[상태 정본](references/bundled/memory-execute/references/conventions.md#state-ownership)을 기준으로 다음 순서로 읽는다. 결과는 채팅 한 화면 분량으로 요약한다. 집계 파일을 만들거나 current·이력·진행률을 갱신하지 않는다.

1. Plan의 **Phases → 각 phase.md의 Tasks → task.md** 순으로 읽는다. 링크는 해당 문서 기준으로 풀고 선택한 기록 범위를 벗어나면 따라가지 않는다. Plan ID와 경로, Phase의 상위 Plan 링크, 표의 번호와 Task의 Plan ID·Phase ID·Task ID를 대조한다. 순서표나 Dependencies에서 다시 인용한 Task는 추가하지 않는다.
2. **전체 Plan ID와 Task ID**가 같고 실제 경로도 같은 항목은 한 번만 세고 중복을 알린다. 다른 Plan의 같은 번호는 별개다. 같은 ID의 경로 충돌, 소속·상태 불명, Plan에 명시된 Task의 Phase 표 누락은 임의로 해소하지 않는다. 문제 위치와 확인한 Task 수, 미확인 수를 나눈다. Phase 자체가 빠져 수를 모르면 ‘미확인 수 불명’으로 둔다.
3. task.md의 **Status**별로 done·in_progress·pending·blocked를 센다. 완료는 done만 센다. `Verdict: ready`나 커밋 준비만으로 상태를 올리지 않는다. 전체와 상태를 모두 확인했고 전체가 1개 이상이면 `done/전체`와 `100 × done ÷ 전체`를 소수 첫째 자리까지 표시한다. 빈 Plan은 0건, 일부만 확인했으면 확인분의 상태별 수만 적고 두 경우 모두 전체 백분율을 내지 않는다. 요약 숫자나 표의 상태만 낡았으면 실제 집계와 차이를 함께 밝힌다.
4. **현재 단계**는 해당 Plan의 Active Task·Active Stage와 task.md의 Workflow·Resume Stage를 대조한다. 수행 중과 다음 대기를 구분하고 불일치는 양쪽을 표시한다. 비활성 Plan에 다른 Plan의 현재 단계를 붙이지 않는다. Blocker·Next Step과 current의 해당 보류 기록에서 이유·재개 조건을 찾고, 없으면 미기록으로 둔다. 보류는 실제 상태에 덧붙이며 별도 건수로 합산하지 않는다.
5. **다음 행동**은 미완료 Task의 Dependencies와 Phase의 Depends On을 대조해 정한다. 선행이 없거나 모두 done으로 확인된 작업 중 차단·보류되지 않은 것만 Plan 순서대로 제시한다. 미완료 선행은 먼저 표시하고 뒤의 일은 조건부로 구분한다. 순환·누락·범위 밖 선행·의존 충돌은 확인할 조건으로 남긴다. 후보가 없으면 완료인지 무엇을 먼저 풀어야 하는지 밝힌다. 조회로 작업을 시작하거나 보류를 해제하지 않는다.

Plan마다 **전체 Plan ID와 완료율(병렬 배정이 있으면 통합률도) → 상태별 수와 남은 일 → 현재 단계·차단·보류 사유 → 다음 후보와 선행 순서**를 담는다. 수치 옆에 Plan·Phase를, 현재·차단·다음 행동 옆에 실제 Task ID와 상대 링크를 둔다. 누락된 파일은 확인한 상위 표의 행을 출처로 쓴다.

#### 병렬 배정이 있는 Plan

프로젝트에 `.memory/worktrees/`가 없으면 위 순서만 쓴다. 있으면 루트에서 [진행률 요청](references/bundled/memory-execute/references/worktrees.md#진행률-요청)을 Plan마다 한 번 실행한다. 이 명령은 읽기만 한다. 수집·통합·반영·복구나 다른 명령은 실행하지 않는다.

1. 결과가 `listed`가 아니면 사유와 [다음 행동](references/bundled/memory-execute/references/worktrees.md#진행률-결과)만 알린다. 직접 센 수나 기록의 요약으로 비율을 대신 내지 않는다. `not-managed`면 위 순서를 쓴다. 작업 공간에서 물었으면(`not-root`) 루트에서 물어야 한다고 알리고, 요청한 범위가 그 공간이면 그 공간의 current와 Task만 설명한다.
2. 작업 완료율과 코드 통합률을 [표시 규칙](references/bundled/memory-execute/references/worktrees.md#진행률-표시)대로 나란히 적고, 확인한 시각을 붙인다. Phase별로 묻거나 Phase마다 차이가 클 때만 Phase 수치를 더한다. integration이 null이면 작업 완료율만 적는다.
3. 두 수가 다른 까닭을 Task로 설명한다. 작업 공간에서 끝났지만 루트가 받지 않은 것, 통합을 기다리는 것, 보류된 것, 통합할 변경이 없는 것, 확인할 수 없는 것을 구분한다. 기준 브랜치 반영은 따로 말하고, 원격 전송은 확인하지 않았다고 밝힌다.
4. 공간별로 현재 Task와 단계, 실행 세션, 마지막 수집 시각, 막힌 사유를 적는다. 실행 세션이 있다는 것은 지금 실행 중이라는 뜻이 아니라 기록이 남아 있다는 뜻이다. 다음 Task는 next의 판정을 따른다. `ready`면 루트가 앞 결과를 받기 전이어도 그 공간에서 이어 할 수 있고, `waiting`·`stale`·`blocked`면 [사유](references/bundled/memory-execute/references/worktrees.md#readiness)와 먼저 풀 일을 적는다. 배정하지 않은 Task만 위 5의 의존 대조로 정한다. 비율로 다음 Task의 시작 여부를 정하지 않는다.
5. 설계가 바뀌었거나(`contract-changed`) 브랜치가 옮겨졌으면(`position-changed`·`base-changed`) 기록 당시의 완료·통합과 지금 확인한 범위를 나눠 말한다. 당시 기록은 evidence의 경로와 시각으로 가리킨다. 어느 쪽이 맞는지 정하지 않고 불일치와 복구 경로만 알린다.

## Explanation Depth

목표와 결론을 먼저 설명한다. 기본은 일반·간결, 비개발자는 사용자 동작/가치, 개발자 상세는 path::symbol·흐름/계약·검증 한계·의존 관계를 포함한다. 이유/비교는 기록된 근거를 우선하고 자료가 없는 비교는 제한한다. 작은 질문에 모든 항목을 출력하거나 설명 중 자동 재설계하지 않는다.

[Reporting](references/bundled/memory-execute/references/conventions.md#reporting)의 의미 보존 기준을 설명에도 적용한다. 자연스러운 띄어쓰기와 짧은 문장으로 중복을 줄이되 조건·부정·예외·실패·출처와 정확한 command/cwd/path/ID·검증 한계를 남긴다. source의 관측·추론·예정/미실행을 구분해 대조하며 없는 원인을 덧붙이지 않는다. 상세 기록은 링크로 연결하고, 설명을 위해 기록·history·current를 저장하거나 과거 완료 자료를 재작성하지 않는다.

## Boundaries

설명 호출은 읽기 전용이다. memory/history/current·Task·`work/`·옛 state·Revision·제품·Git 쓰기, 새 Task 등록, 테스트 실행, staging/commit/push·복구를 하지 않는다. 조회 중 Git이 스스로 고치는 시각 정보만 [예외](references/bundled/memory-execute/references/project-profile.md#조회-중-바뀔-수-있는-git-정보)다. 발견·차이·권고는 채팅에만 남기며 실제 변경 요청이면 적절한 기존 진입점으로 연결한다. 사용자 working/index와 과거 증거를 보존하고 비밀 원문을 노출하지 않는다. 병렬 배정에서도 같다. 실행하는 도우미 명령은 읽기 전용 `progress` 하나이고, 수집 대기나 보류를 찾아도 수집·통합·반영을 대신 실행하지 않는다.

`.memory` 전체의 점검(비표준·미인용 파일, 링크, 용량, 증거 예산, current 크기, 미해결 Task 목록, 상태 불일치)과 승인 항목 정리는 [prj-memory-tidy](references/bundled/memory-tidy/guide.md)가 맡는다. explain은 결정·계획·진행·완료의 설명을 맡는다. `.memory` 전체 점검·정리 요청을 받으면 tidy로 안내하고, 점검 목록 작성이나 정리를 하지 않는다.

결정 검색도 같은 경계를 따른다. 후보를 설명하기 위해 원문을 새 형식으로 변환하거나 적용 범위·재검토 조건을 추정해 채우지 않는다. 검색 결과가 불확실하다는 이유로 자동 인터뷰·새 결정 저장을 시작하지 않는다.

기본 출력은 채팅이다. 명시 HTML 요청만 [prj-visualize](references/bundled/visualize/guide.md)를 별도로 적용한다. 기본 산출물은 저장소 밖에 두고 저장소 안 경로가 명시되면 그 파일 생성 범위만 구분한다. 시각화 요청도 memory/과거 보고/history 변경이나 staging/commit 권한을 부여하지 않는다.

## Examples

~~~text
$prj-memory-explain 현재 계획을 짧게 설명해줘
$prj-memory-explain 현재 계획의 완료율과 막힌 일, 다음에 진행할 수 있는 작업을 알려줘
prj-memory-explain 2026-08-22-product-api와 2026-08-23-product-ui의 진행률을 계획별로 나눠 보여줘
prj-memory-explain 병렬로 진행 중인 계획의 작업 완료율과 코드 통합률, 공간별 현재 작업을 알려줘
$prj-memory-explain 마지막 완료 작업은 무엇이 바뀌었어?
$prj-memory-explain 지정한 Codex와 Claude Code 설치본을 이 저장소의 공개 폴더와 비교하고 개발 입력도 확인해 줘. 업데이트는 하지 마.
prj-memory-explain 설계를 선택한 이유와 계획 대비 결과를 알려줘
prj-memory-explain 비개발자 요약 또는 개발자 인수인계용 흐름·검증 한계를 설명해줘
prj-memory-explain 의존 관계를 prj-visualize로 HTML 도식으로 만들어줘
prj-memory-explain 상품 모듈의 SKU별 재고 결정을 찾아 이유와 적용 범위를 알려줘
prj-memory-explain 2026-08-22-product-api 문서의 D02와 연결된 Plan을 설명해줘
~~~

[시나리오](references/scenarios.md)는 관련 경계를 확인할 때만 읽으며 매 호출 전체를 로드하지 않는다.

## 설치된 스킬 연결

이 항목의 public 이름은 `prj-memory-explain`다. references의 형제 안내 사본은 별도 스킬 등록이 아니다. 후속 스킬이 미설치라면 해당 `prj-` 이름과 필요한 다음 행동을 안내하고 자동 설치하지 않는다.
