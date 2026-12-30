---
name: prj-memory-plan
description: Create or extend a .memory Plan with Phase and independently executable task-folder blueprints from confirmed decisions or a clear request. Use for memory planning without implementation.
---

# Memory Plan

확정 결정이나 명확한 요청을 Plan → Phase → Task 청사진으로 작성한다. [공통 규약](references/bundled/memory-execute/references/conventions.md), [템플릿](references/bundled/memory-execute/references/templates.md)을 먼저 확인하며 공유 정본/제품/테스트 코드·staging·commit은 변경하지 않는다.

## Inputs

- decision 또는 조사한 Source·scope·AC를 받고 필요한 실제 파일/정본/명령을 [Discovery](references/bundled/memory-execute/references/project-profile.md#discovery)로 확인한다. [Bounded Exploration](references/bundled/memory-execute/references/project-profile.md#bounded-exploration)의 제한 경로 탐색/후보 검증으로 기존 근거를 재사용하며 계획을 위해 repo 전체를 다시 조사하거나 새 도구를 설치하지 않는다.
- 중요한 미결정만 [prj-grill-me](references/bundled/grill-me/guide.md)에 연결한다. 명확한 요청에 decisions 파일을 형식상 강제하거나 확정 선택을 다시 묻지 않는다.
- 응답할 사용자가 없는 실행에서 질문이 필요한 미결정이 있으면 [Unattended Runs](references/bundled/memory-execute/references/conventions.md#unattended-runs)에 따라 blocker로 보고한다. 단계·검증을 줄이려는 핑계의 반론은 [Common Rationalizations](references/bundled/memory-execute/references/conventions.md#common-rationalizations)를 따른다.
- 기존 근거를 재사용하되 확인되지 않은 가정·승인·성공을 채우지 않는다.
- 새 기능·화면의 청사진 확정 전에는 [Planning Boundaries](references/bundled/memory-execute/references/conventions.md#planning-boundaries)의 재사용 확인을 수행하고, 후보·실제 사용처와 재사용/확장/신규 작성의 판단 근거를 Implementation에 남긴다. 후보 없음과 조사 실패·미확인을 구별한다.

## Golden Rule

계획 결과는 .memory에만 작성한다. 제품 구현·새 테스트·공유 정본 수정·staging·commit은 실행 단계의 일이다.

## Granularity

[Registration and Planning](references/bundled/memory-execute/references/conventions.md#registration-and-planning)에 따라 기본 P01 하나와 독립 완료 가능한 Task로 나눈다. 관련 목표는 기존 Phase에 추가, 독립 목표는 새 Plan이며 동일 미완료 요청은 재사용한다. 과거 done 기록은 보존하고 새 수정은 새 T다.

## Task Contract

상세 정본은 folder/task.md 하나다. 다음 실행자가 추측하지 않도록 적용 정보만 구체화한다. 형식은 templates의 Task, 상태/ID는 [Task Fields](references/bundled/memory-execute/references/conventions.md#task-fields)를 따른다.

| Section | 필요한 상세 |
| :--- | :--- |
| Metadata / Status | Plan/Phase/Task ID, Source·Type, Revision·정책, 초기 pending |
| Goal / Scope | 단일 관찰 결과·이유·포함/제외 |
| Constraints | 작업별 Must / Must Not: 책임·재사용·필요한 금지 사항; 적용 없음이면 짧은 이유. 실행 중 사용자 승인이 필요한 행동이 있을 때만 Ask First |
| Decision Summary / Alignment | 확정 선택·코드 사실, 적용한 [결정별 실제 링크](references/bundled/memory-execute/references/conventions.md#decision-fields), 정본·승인/보존 경계 |
| Bug Investigation | 버그 Task만 기존 [조사 근거](references/bundled/memory-execute/references/conventions.md#bug-investigation) 재사용; 재현할 수 있으면 수정 전 실패 테스트, 불가하면 사유 |
| Dependencies | 실제 선행 Task마다 task.md 상대 링크(링크 글에 그 Task ID)와 필요한 결과. 실행 순서와 후속 링크는 Plan의 `Dependencies and Sequencing`에 둔다 |
| Implementation | path::symbol/문서 heading, 목적·new/modify/read-only, 독립 I01/I02; 새 기능·화면은 공통 계획 규약의 재사용 조사·판단 근거 |
| Signatures / Data / Flow | 공유 경계의 정확 타입·필드·기본값·nullable·관계·중요 흐름·오류·반환; 계약에 필수인 내부 선택만 고정 |
| Acceptance Criteria | Task 안에서 고유한 AC ID와 그 Task의 관찰 가능한 완료 기준. 다른 Task의 계약을 목적·범위 대조 없이 복제하지 않음 |
| Workflow | 단계 적용 이유/조건과 초기 상태 |
| Validation | 실제 command/수동 방법, cwd·기대 결과·criterion, 관련 환경 확인 범위; Criteria 값은 Task 안에서 유일하게 두며 실행 때 [Validation Map](references/bundled/memory-execute/references/templates.md#validation-map) 줄의 식별자가 된다; 검사를 추가·변경하는 Task는 위반에서 실패·정상에서 통과하는 대조([Evidence and Completion](references/bundled/memory-execute/references/conventions.md#evidence-and-completion)) |
| Commit Message | 커밋 대상이면 실제 메시지/trailer와 72자 이하 첫 줄 제목, 없으면 해당 없음과 이유 |
| Completion Check / Progress | 초기 pending 판정·commit 상태·첫 미수행 단계·blocker·다음 행동 |
| Change Log | 의미 있는 계약 변경·이유·날짜 |

기준선과 비교할 AC는 계획 또는 승인된 Revision의 Validation 표에서 Expected Result를 `기준선 <기준 커밋 또는 기준 정하는 방법> 대비 새 실패 0`으로 선언한다. Plan에 기준선 정책이 있으면 적용할 각 AC의 Expected Result에 옮긴다. 실행 근거와 판정은 [기준선 비교](references/bundled/memory-execute/references/testing.md#baseline-comparison)를 따른다.

여러 Task의 공통 검증 명령과 실행 위치는 [Phase Common Validation](references/bundled/memory-execute/references/templates.md#common-validation)에 한 번 쓰고 Task별 Validation에서 ID를 참조한다. Criteria와 기대 결과는 각 Task의 계약에 둔다. Plan 실행 규칙은 적용되는 Task의 `Must`·`Must Not`·`Ask First`로 옮기고 원래 Plan 위치를 Source 또는 Constraints에서 링크한다. 적용되지 않는 Task로 규칙을 복제하지 않는다.

확정 전에 [Registration and Planning](references/bundled/memory-execute/references/conventions.md#registration-and-planning)에 따라 읽기 전용으로 확인 가능한 방식에서 계획 명령의 문법과 옵션을 확인하고 커밋 제목 길이를 대조한다. 안전한 확인 방법이 없으면 실제 명령을 실행하지 않고 Validation에 미확인 사유를 적는다.

[조사 Task 양식](references/bundled/memory-execute/references/templates.md#investigation-task)처럼 조사/테스트 실행 자체도 Implementation 절차로 쓸 수 있다. 관측 실패와 조사 목적은 [Investigation Outcomes](references/bundled/memory-execute/references/conventions.md#investigation-outcomes)로 구분하며, 원인 미확정 버그는 첫 실행 단위의 원인 확인·검증 조건·수정 범위와 중요 계약 변경 경계를 적는다.

[Planning Boundaries](references/bundled/memory-execute/references/conventions.md#planning-boundaries)에 따라 공유 계약·AC·검증은 고정하고 private helper 이름·분할·동등한 알고리즘은 실행 재량으로 둔다. 새 파일/추상화에는 기존 소유 위치에 둘 수 없는 구체적인 이유를 적는다.

### Deployment Task Contract

Plan의 변경이 닿는 환경과 운영 반영 필요 여부를 프로젝트 지침·프로필·배포 문서에서 확인한다. 근거로 운영 반영이 필요함을 확인했으면 해당 구현 Task가 끝난 뒤 실행하도록 별도 반영 Task와 실제 의존 링크를 둔다. 반영 필요나 대상이 미확인이면 운영 반영 Task는 만들지 않고 계획 보고에 확인하지 못한 근거를 적는다.

반영 Task의 해당 AC에는 다음 다섯 항목을 구체화한다.

- 대상 환경: 실제 서비스와 반영 환경.
- 승인 범위: 환경·작업·대상 변경의 허용 범위와 사용자 메시지 또는 확인한 프로젝트 지침의 승인 출처.
- 반영할 커밋: 구현 커밋 SHA 또는 대응되는 산출물 식별자. 계획 시점에 커밋이 아직 없다면 어떤 완료 증거에서 식별자를 확인할지 적는다.
- 반영 뒤 smoke: 확인할 동작·방법과 기대 결과.
- 롤백 경계: 실행할 조건과 허용 범위, 적용할 대상, 필요한 추가 승인.

[반영 Task 규약](references/bundled/memory-execute/references/conventions.md#deployment-task)을 적용한다. 해당 프로젝트의 배포 스킬과 release-tester는 필요한 선행 확인과 실행 방법·판정의 근거로 연결한다. 운영 반영 중 코드가 필요해지면 승인된 반영 Task의 Revision 또는 새 Task로 다룬다.

## Workflow Selection

[검증 범위 선택](references/bundled/memory-execute/references/conventions.md#검증-범위-선택)에 따라 AC별로 필요한 명령을 정한다. 생성기 소유 파일을 포함하고, 긴 검사를 조건부로 둘 때는 확대 조건과 분기별 판정 근거를 명시한다.

AI가 [Workflow](references/bundled/memory-execute/references/conventions.md#workflow)의 필수/필요 시/해당 없음과 이유를 선택한다. 표준 단계로 담을 수 없는 Task 고유 실행(예: 배포)만 같은 표에 커스텀 단계 행으로 선언하고, Reason / Trigger에 표준 단계로 담을 수 없는 이유를 적는다. 커스텀 단계의 보고서는 Workflow 표의 Evidence에 상대 링크로 연결한다. 선언하지 않은 단계의 보고서도 삭제 여부는 [Task 폴더의 소유 확인](references/bundled/memory-execute/references/commit-check.md#task-폴더의-소유-확인)에 따라 개별 판단한다. 사용자 파일과 소유·인용 여부가 불명확한 항목은 보존한다. 반영 Task에서는 실제 반영을 필수 커스텀 단계 `deploy`와 [`deploy.md`](references/bundled/memory-execute/references/templates.md#deployment-report)로 선언하고 뒤에 smoke 확인용 필수 `test` 행을 둔다. 프로젝트 지침의 반영 선행 근거와 실행 승인을 그 단계의 조건에 적는다. 승인된 공유 계약 변경은 design-guide-update를 의존 구현 전에 배치한다. 위험·AC에 맞는 review/test와 실제 영향의 guide/refactor만 적용하며 단순 문구 변경은 필요한 대체 근거로 검증할 수 있다.

생략으로 AC를 입증할 수 없으면 필요한 검증을 유지한다. 아직 실행할 버전/hash/결과를 미리 채우지 않고 [Environment Evidence](references/bundled/memory-execute/references/conventions.md#environment-evidence)의 관련 확인 범위만 계획한다. 공유 변경에는 commit-check가 필요하며, 커밋 유무와 무관하게 전체 완료의 공통 품질·정책 판정을 남긴다.

review 적용·생략과 보안 전담 리뷰 추가는 [Review Applicability](references/bundled/memory-execute/references/review.md#review-applicability)를 따른다. review 행의 Reason / Trigger에는 적용 또는 생략 근거를 적는다. 보안 전담 검토의 계획 판정과 영향을 받는 통제·호출 경로를 한 줄로 남겨 첫 리뷰 전 실제 판정과 비교할 수 있게 한다. 실행 담당은 첫 리뷰 전에 같은 행에 고정 키 판정 줄을 덧붙이며, 계획 판정 문장은 그대로 둔다([Review Applicability](references/bundled/memory-execute/references/review.md#review-applicability)). 전담이 필요하면 같은 행에 기본 리뷰어와의 병렬 위임을 계획한다. 적용 review는 [Review Delegation](references/bundled/memory-execute/references/review.md#review-delegation)의 기본 읽기 전용 위임과 불가 알림 후 자체 리뷰를 계획한다. 사용자 자체 리뷰 지시가 우선이며 이 규칙만으로 skipped review를 필수로 바꾸지 않는다. 실행 담당 한 명만 상태·보고를 쓰며 실제 시도·판정은 실행 전에 성공으로 채우지 않는다.

## Artifacts

1. [Paths](references/bundled/memory-execute/references/conventions.md#paths)에 맞춰 Plan(목표·scope·순서) → Phase(Tasks·실제 집계) → Task(상세 계약)를 작성한다. 결정마다 표시한 Decision ID와 DNN을 해당 문서의 실제 제목에 대조한다. 확인 전에는 완료나 배정 가능으로 보고하지 않는다. 같은 Plan/Task 계약을 별도 plan-N에 복제하지 않는다.
2. 초기 Task는 pending/Revision 1이며 첫 적용 단계로 재개 위치를 지정한다. reference를 새 결론이 대체하면 원 근거를 보존하며 의미 변경의 Revision/증거 영향은 공통 규약을 적용한다.
3. task.md마다 쓴 뒤 [Task 기록 검사](references/bundled/memory-execute/references/commit-check.md#task-기록-검사)를 registration 모드로 실행한다. 오류는 task.md를 고쳐 재검사한다. exit 0이어도 [선행 선언 경고](references/bundled/memory-execute/references/commit-check.md#선행-선언-경고)가 가리킨 줄을 대조한다. 실제 선행만 남기고 순서 설명을 옮긴 뒤 다시 검사한다. 모든 새 task.md가 exit 0이 되기 전에는 계획 완료로 보고하지 않는다. exit 2이거나 실행하지 못하면 원인과 함께 계획 미완료로 보고한다.
4. 여러 Task에 무거운 실행 환경을 공유할 필요가 있으면 계획 단계에서 대상 Phase·사용 목적·사용할 Task 범위를 정하고 사용자 승인을 받는다. [Phase](references/bundled/memory-execute/references/templates.md#phase)의 `Shared Environments`에 승인 출처를 기록한다. 아직 만들지 않은 환경의 경로·지문은 실제 생성 때 채운다. 실행 중 새 공유가 필요하면 [Working Files](references/bundled/memory-execute/references/conventions.md#working-files)를 따른다.
5. 계획을 마치기 전에 [병렬 배정 제안](references/bundled/memory-execute/references/worktrees.md#proposal)을 한 번 분석한다. 이 Plan의 `pending` Task가 둘 이상일 때만 한다.
   - 각 Task의 Implementation·Constraints·Validation에 선언된 쓰기 파일·읽기 전용 참조·공유 계약·통합 필요 여부를 [제안 요청](references/bundled/memory-execute/references/worktrees.md#제안-요청)의 규칙대로 옮긴다. 선언에 없는 값은 추측하지 않는다. 정할 수 없는 writes·contracts만 null로 둔다.
   - 사용자가 이번 범위를 별도 워크트리에서 진행하겠다고 명시했으면 자동 분석 대신 [명시 분리 요청](references/bundled/memory-execute/references/worktrees.md#명시-분리-요청)으로 고른 Task를 제안한다. 이때는 `pending` Task가 하나여도 한다.
   - 결과는 Plan의 [Parallel Proposal](references/bundled/memory-execute/references/templates.md#parallel-proposal)에 적고 응답에 요약한다. 후보가 없어도 이유를 적는다. 명시 분리 요청 없이 `pending` Task가 하나뿐이면 분석하지 않고 그 이유만 적는다.
   - 제안은 승인이나 배정이 아니다. 배정·current·브랜치·워크트리를 만들거나 바꾸지 않는다.
   - 작업·통합 공간에서는 계획을 쓰지 않고 멈춘다. 계획과 공통 설계 변경은 루트에서 확정하도록 안내한다. 기존 Plan은 이번에 계획하는 범위만 분석하고, 다른 Plan의 후보표를 고쳐 쓰지 않는다.
   - 루트에서 기존 Task의 Blueprint Revision을 올렸으면 바뀐 Task의 선언값과 프로젝트의 생성 규칙으로 [영향 확인](references/bundled/memory-execute/references/worktrees.md#영향-확인)을 하고, 다시 확인할 배정 Task와 이유를 보고한다.
6. Phase 표와 집계를 실제 Task와 맞추고, 순서와 의존 관계를 확인한다. Plan Next Step과 진행 필드는 [템플릿](references/bundled/memory-execute/references/templates.md#plan)의 현재 값만 유지한다. 아래 Pointer로 current를 필요할 때만 갱신한다. Plan별 state는 만들지 않는다.

## Pointer

[State Ownership](references/bundled/memory-execute/references/conventions.md#state-ownership)과 [Switch](references/bundled/memory-execute/references/resume.md#switch)를 따른다. 등록만으로 기존 active를 바꾸지 않으며 active 없음일 때 실행 가능한 첫 Task를 연결한다. 실제 진행 링크 손상은 먼저 복원하고 미확인 손상·미해결 intent는 새 active로 덮지 않는다. 전환 전 기존 위치/마지막 완료를 보존한다.

쓰기 직전 최신 current를 다시 확인하고 새 Task는 시작 전 pending으로 둔다. current의 실제 Last Completed Task/없음 표현을 유지하며 상태 쓰기는 [Completion](references/bundled/memory-execute/references/resume.md#completion)의 원자적 기록 방식으로 수행한다. current를 쓸 때 [Current Compaction](references/bundled/memory-execute/references/resume.md#current-compaction) 조건을 확인한다. 제어 폴더가 있는 공간이면 계획 기록과 history를 [쓰기 관문](references/bundled/memory-execute/references/worktrees.md#writes)의 `plan` 요청으로 한다. 실행 세션이 있으면 current는 바꾸지 않는다.

## Report

[Reporting](references/bundled/memory-execute/references/conventions.md#reporting)을 따르고, 만든 Task마다 [History](references/bundled/memory-execute/references/conventions.md#history)의 등록 기록(`task-registered-<plan-id>-<task-id>`)을 그 절의 도우미로 남긴다. 기존 Task의 Blueprint Revision을 올렸으면 `task-revision` 기록이다. Plan/Phase/Task·적용 파일·분할/의존 이유·회귀 경계·병렬 배정 제안(승인 전. 후보 묶음마다 Task 순서·역할·예정 경로·브랜치와 실효 쓰기·공유 계약, 대기·보류의 이유와 근거)·활성 위치를 설명하고 다음은 [prj-memory-execute](references/bundled/memory-execute/guide.md)로 안내한다. 실제 구현·테스트·커밋은 계획 성공으로 대신하지 않는다.

## 설치된 스킬 연결

이 항목의 public 이름은 `prj-memory-plan`다. references의 형제 안내 사본은 별도 스킬 등록이 아니다. 후속 스킬이 미설치라면 해당 `prj-` 이름과 필요한 다음 행동을 안내하고 자동 설치하지 않는다.
