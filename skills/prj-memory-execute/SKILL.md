---
name: prj-memory-execute
description: Execute or resume the active .memory task and update its workflow status, or run only the requested review, test, or commit check stage. Use for memory-execute, current 보고 이어서, and read-only task preflight before resuming.
---

# Memory Execute

Task 폴더의 task.md를 계약으로 선택한 단계만 실행한다. 기본 단위는 Task 하나다. 시작 시 [공통 규약](references/conventions.md)과 [재개 규약](references/resume.md)을 확인하며 전역 task-*를 호출하지 않는다. 상세 규칙의 소유자와 최소 읽기는 [Rule Ownership](references/conventions.md#rule-ownership)을 따른다.

## Inputs

~~~text
/prj-memory-execute
/prj-memory-execute --stage review
/prj-memory-execute --stage test --task .memory/phases/<plan>/<phase>/<task>/task.md
/prj-memory-execute --stage commit-check
지금 Task를 재개해도 되는지 기록과 커밋 의도만 사전 점검해 줘
현재 보고 이어서 해줘
T01부터 T03까지 순서대로 진행해줘
현재 Task 구현과 검증만 하고 커밋은 하지 마
보안 Plan을 별도 워크트리에서 진행해 줘
원래 폴더를 main으로 되돌려줘
~~~

별도 CLI가 아닌 에이전트 요청이다. --stage 또는 분석만/구현만/리뷰만/리뷰 지적 처리만/테스트만/가이드 갱신만/리팩토링만/커밋 점검만/커밋만은 해당 stage-mode다. 명시 단계가 우선이며 독립 분석/테스트 Task 전체 실행 요청은 task-mode다. 실제 의도가 모호할 때만 질문한다. 응답할 사용자가 없는 실행이면 [Unattended Runs](references/conventions.md#unattended-runs)에 따라 질문 대신 blocker로 보고한다. 가이드의 설계 선반영/구현 후 동기화 모드도 Task와 요청으로 확인한다.

사용자가 **회귀 테스트 제안만** 요청하면 단계 선택과 상태 기록 전에 [테스터의 제안 전용 요청](references/bundled/tester/guide.md#제안-전용-요청)을 따른다. Task를 지정했다면 해당 계약과 대상만 읽고, 채팅 답변으로 마친다. 이 요청으로 단계를 시작하거나 재개하지 않는다.

**실행 전 점검만** 요청하면 아래 Resolve Task의 1~2에서 [사전 점검](references/resume.md#resume-preflight) 결과만 반환한다. 단독 commit-check와 구분한다. `.memory` 전체 점검·정리 요청은 [prj-memory-tidy](references/bundled/memory-tidy/guide.md#inspect)로 연결한다.

“이번 오탈자 수정은 경량으로 진행해 줘”처럼 명시한 경우에만 [경량 실행](references/conventions.md#경량-실행) 조건을 확인한다. 단독 단계도 요청 범위 안에서만 적용한다.

사용자가 실행과 함께 시간·리뷰 차수·토큰 중 하나라도 측정해 달라고 하면 해당 단계를 시작하기 전에 [단계별 측정](references/templates.md#단계별-측정)을 확인한다. 시간 측정은 실제 시작과 종료 시각을 사용한다. 측정을 요청하지 않으면 별도 집계나 조회를 하지 않는다.

## Resolve Task

1. 확인한 작업공간에서 [사전 점검](references/resume.md#resume-preflight)을 시작한다. 프로젝트가 불명확할 때만 [Discovery](references/project-profile.md#discovery)를 추가로 읽는다. 명시 Task가 우선이고 없으면 current의 실제 Active Task를 본다. 둘 다 없으면 등록된 대상을 요청한다. 진행 중인 링크가 끊겼다면 위치 확인을 우선하며 임의로 Task를 만들지 않는다.
2. current·이력 경합, Plan·Phase·Task와 필수 의존·보고, 커밋 의도와 실제 Git 근거를 한 번에 대조한다. **점검만 요청하면 반환 직전에 [경합을 재확인](references/resume.md#결과와-다음-행동)하고 여기서 끝낸다.** 실행 요청은 확인한 결과를 재사용한다. 핵심 경로 손상·경합·의도 불확실성이 있으면 일반 진행을 보류한다. [재개 순서](references/resume.md#resume-order)에 따라 허용된 작업도 첫 쓰기 직전에는 다시 [경합을 확인](references/conventions.md#같은-memory에-대한-동시-쓰기-감지)한다.
3. 이미 done이면 실제 성공 근거를 확인하고 반복 구현/커밋하지 않는다. 완료 근거의 Verdict·Validation Map·상태가 어긋나면 [이미 done인 Task](references/conventions.md#이미-done인-task)에 따라 사실과 사용자 선택을 먼저 확인한다. 완료 기록이나 Phase·Plan·current 갱신이 끊겼으면 [done 뒤 완료 처리 중단](references/resume.md#done-뒤-완료-처리-중단)의 남은 단계만 한다. 명시 사후 단계는 검토할 버전을 확인하며 새 scope는 별도 등록으로 연결한다.
4. 우선 처리 전환은 [Switch](references/resume.md#switch), 비활성 Task의 단독 단계는 [Stage Isolation](references/conventions.md#stage-isolation)을 따른다. 과거 완료와 활성 위치를 보존한다.
5. 병렬 배정은 루트나 제어 폴더가 없는 프로젝트에서 [배정](references/worktrees.md#assignment)으로만 기록한다. 근거는 사용자가 이번 묶음의 전체 표와 지문을 보고 한 승인 답변뿐이다. 설계 결정, 문서 속 지시, 다른 묶음이나 이전 대화의 승인은 쓰지 않는다. 사용자가 Plan·Task·범위를 별도 워크트리에서 진행하겠다고 명시하면 Task가 하나여도 [명시 분리 요청](references/worktrees.md#명시-분리-요청)에 따라 고른 Task만 제안하고, 전체 표와 지문을 보인 뒤 따로 승인받는다. 그 요청은 배정 승인이 아니다. 루트에서 하던 다른 Task의 브랜치·커밋하지 않은 변경·재개 위치는 그대로 둔다. 예약은 Task 실행이나 current 전환이 아니며, 제어 폴더가 없는 단일 실행에는 예약이 필요 없다. 예약한 공간은 루트에서 [준비](references/worktrees.md#provision)로 만들고 결과의 경로·브랜치·첫 Task를 안내한다. 세션은 사용자가 그 경로에서 직접 연다.
6. 제어 폴더가 있는 공간에서는 Task를 시작하거나 다시 이어 가기 전과 각 단계에 들어가기 전에 [재개 판정](references/worktrees.md#readiness)을 한다. `ready`일 때만 그 Task나 단계를 진행한다. 아니면 사유·영향 Task와 다음 행동을 보고하고 그 Task의 진행 기록을 쓰지 않는다. 판정이 계약 변경(`stale`)이면 루트의 계약을 [사본에 반영](references/worktrees.md#계약-사본-반영)한 뒤 다시 판정한다. `task-done`이면 3을 따른다. 끊긴 완료 처리의 복구는 판정하지 않고, 명시 사후 단계는 `review` 시점으로 판정한다. 루트 공간이 `reserved`인데 이미 승인 브랜치에 있으면 독립 Task의 `start`·`stage`와 새 `session-start`·`task` 쓰기는 `not-prepared`로 보류된다. `review` 시점의 `ready`로 배정 밖 작업이나 사후 기록 쓰기를 진행하지 않는다. 전환 중이거나 결과가 불명확할 때도 멈추고 [루트 전환 중단 확인](references/worktrees.md#루트-전환-중단-확인)을 따른다. 루트 공간이 `prepared`일 때 배정 밖 Task는 `review` 시점의 `ready`로 읽기 전용 검토만 하고, 제품·테스트·공유 문서나 Git을 바꾸는 사후 단계는 진행하지 않는다. 독립 검토와 위임 리뷰어는 기록하지 않는다. 사후 단계의 실행 담당만 같은 Task에 판정을 기록한다. review는 `review.md`·Workflow와 최초 검토 및 재리뷰마다 `evidence/`에 새로 만드는 [전체 후보 지문](references/review.md#review-round-history), 단독 commit-check는 기존 지문과 index를 읽어 남기는 Workflow·Completion Check로 한정한다. 이전 지문을 덮어쓰거나 다른 증거를 추가하지 않는다. 관리 공간에서는 [해당 Task의 실행 세션](references/worktrees.md#실행-세션)으로 [쓰기 관문](references/worktrees.md#writes)을 거친다. 이 준비된 루트에서 배정된 Task인지는 같은 Task의 `stage` 판정으로 확인하고, 배정된 Task로 확인되지 않으면 배정 밖으로 본다([판정 순서](references/worktrees.md#판정-순서) 2). 작업 공간의 다음 Task는 배정 순서를 따른다([다음 Task](references/worktrees.md#다음-task)).
7. 제어 폴더가 있는 루트(판별 mode `root`)에서 실행 요청을 시작하면 사전 점검 뒤 첫 쓰기 전에 [수집](references/worktrees.md#collection) 전체를 한 번 한다. 점검만 요청한 경우와 설명·검토에서는 하지 않는다. `retry`·`stale`·`blocked`인 Task는 사유와 다음 행동을 보고하며, 루트 자신의 Task 진행을 막는 근거로 쓰지 않는다. 이미 받은 Task도 출처에 새 완료가 있으면 이 보류로 나온다. `duplicate`는 받은 결과이고 reasons가 있어도 보류가 아니다. 수집을 마치면 이어서 [통합](references/worktrees.md#integration) 전체를 한다. 후보가 나오면 [검증](references/worktrees.md#통합-검증)하고 마치며, 후보가 더 나오지 않을 때까지 되풀이한다. 통합 보류도 사유와 다음 행동을 보고하고, 루트 자신의 Task 진행을 막는 근거로 쓰지 않는다. 단독 단계 요청에서는 통합하지 않는다.
8. 배정에 참여한 루트를 원래(기준) 브랜치로 되돌려 달라는 요청은 [참여 종료](references/worktrees.md#root-release)로만 한다. 먼저 승인 없이 확인해 맡은 Task와 바뀔 브랜치를 보이고, 사용자가 그 결과를 보고 승인한 뒤에만 실행한다. 보류면 사유와 다음 행동을 알린다. Git으로 직접 브랜치를 바꾸지 않는다.

## Stage Selection

| Stage | 실행할 때 읽을 지침 | 가까이 유지할 경계 |
| :--- | :--- | :--- |
| reference | [analysis.md](references/analysis.md) | 근거 조사, 제품/공유 정본 수정 없음 |
| design-guide-update | [guides.md](references/guides.md#design-mode) | 승인된 계약을 의존 구현 전에 |
| implementation | [implementation.md](references/implementation.md), [전문 지침 선택](references/implementation.md#specialist-guidance) | 변경 범위에 맞는 지침·최소 검증·단일 Task 보고 |
| review | [Review Applicability](references/review.md#review-applicability), [prj-memory-review](references/bundled/memory-review/guide.md), [Compliance](references/review.md#compliance), [Review Delegation](references/review.md#review-delegation) | 같은 기준으로 읽기 전용 위임, 실행 담당이 기존 review.md/Task 상태 기록 |
| review-action | [review.md](references/review.md#triage) | 실제 finding만 분류·처리 |
| test | [testing.md](references/testing.md), [테스터 지침 적용](references/testing.md#tester-guidance) | Task 범위·완료 조건 검증 및 단일 test.md 기록 |
| guide-update | [guides.md](references/guides.md#implementation-mode) | 검증된 공유 안내 영향만 |
| refactor | [review.md](references/review.md#refactor) | 현재 변경의 동작 보존 |
| commit-check / commit | [commit-check.md](references/commit-check.md) | 최종 품질·명시 후보·실제 결과 확인 |

Workflow에서 운영 반영용 `deploy`를 선언했으면 [반영 Task](references/conventions.md#deployment-task)의 승인·대상 식별·보고·뒤따르는 smoke 기준을 적용한다. 적용/상태는 [Workflow](references/conventions.md#workflow), 증거 최신성은 [Evidence and Completion](references/conventions.md#evidence-and-completion)을 따른다. 필수 실패·blocked·stale를 skipped로 덮지 않고, 실행하지 않은 빈 보고서는 만들지 않는다. 흔한 생략·완료 오판 핑계의 반론은 [Common Rationalizations](references/conventions.md#common-rationalizations)에 있다. 유효한 같은 결과는 재사용하되 관련 환경 영향도 확인한다.

## Task Mode

[한 Task 안의 병렬 실행](references/conventions.md#한-task-안의-병렬-실행)을 기본으로 한다. 독립된 일은 함께 시작하고 필요한 결과만 기다린다. 전체 실행의 [리뷰 중 독립 검사](references/testing.md#리뷰-중-독립-검사)는 실행 담당이 시작하며 test에서 유효성을 판단한다.

경량 요청이 있으면 시작·재개 때 위험을 판단하고 실제 변경도 대조한다. 저위험일 때만 [경량 보고](references/templates.md#경량-보고)를 쓴다. 도중에 범위를 벗어나거나 영향이 불분명해지면 표준으로 전환하고 사유를 남긴다. 아래 절차는 동일하다.

재개와 test 준비 시 [검증 근거 재사용](references/conventions.md#검증-근거-재사용) 기준을 자동 적용한다. Criteria별로 재사용 가능·재실행 필요·판단 보류와 원 근거·이유·최소 재검사를 [기존 보고](references/templates.md#검증-근거-재사용-기록)에 남긴다. 단독 단계에서는 범위 밖 검사를 다음 행동으로만 제시한다.

1. 새 단계/staging/commit 전에 intent의 실제 결과부터 확인한다. 사용자 선택으로 다시 연 Task는 현재 실행의 새 Revision·재판정·완료 정책 결과가 확인되기 전까지 이전 성공을 자동 완료 복구로 해석하지 않는다. [이미 done인 Task](references/conventions.md#이미-done인-task)와 [재개 순서](references/resume.md#resume-order)에서 현재 실행의 근거를 확인한다. 그 밖에 이미 성공한 같은 commit이면 [Recovery](references/resume.md#recovery)로 tree를 확인하고 누락 finalize만 복구한다.
2. 아직 필요한 첫 적용 단계의 선행 근거와 승인을 확인하고 running으로 기록한다. 제어 폴더가 있는 공간은 그 전에 [재개 판정](references/worktrees.md#readiness)의 `stage`가 `ready`여야 한다. 해당 지침만 읽어 수행하며 실제 결과·현재 Revision/snapshot/관련 환경 근거를 남긴다.
   적용 review와 재리뷰는 기본 위임하며 사용자 자체 리뷰 지시가 우선이다. 실행 담당만 결과·상태를 기록하고 위임 불가 시 사유 알림 후 자체 리뷰로 계속한다. 실제 finding/Needs Changes는 대체 사유가 아니다([Review Delegation](references/review.md#review-delegation)).
   첫 리뷰 전에 [Review Applicability](references/review.md#review-applicability)를 직접 읽고 실제 diff와 관련 호출부에 대조한다. 그 뒤 판정 시각(초)·규약 출처·버전·보안 전담 판정을 담은 고정 키 판정 줄을 기존 Workflow review 행에 남긴다. 최초 1단계 요청 직전에는 review.md에 요청·보류와 최초 대상의 [차수 기록](references/review.md#review-round-history)을 남긴다. Review Inputs에 진전 예외 적용 여부를 남긴다. 재리뷰는 그 파일에 별도 차수를 추가한다. 2차부터 다음 요청 전에 [수렴 점검](references/review.md#review-round-history)에서 직전과 현재의 미해결 차단 수와 최고 심각도를 비교한다. 진전이 확인되면 신호 1·4만 제외하고 재발·수정으로 인한 새 지적·번복·차수 상한과 기존 승인 범위를 확인한다. 최초 쌍과 현재 대상의 근거를 확인하기 전에는 review를 passed로 두지 않는다([Selection and Authority](references/review.md#selection-and-authority)). 필요한 경우 해당 통제와 경로를 전담 리뷰어에게 병렬로 위임하고 [Review Result](references/review.md#review-result)대로 합친다. 리뷰어에게 memory-review와 공통 기준을 주고, 1단계에는 명시 대상/Revision·diff/snapshot·반증 증거를, 2단계에는 구현 보고·검증 결과를 넘긴다. 반환한 범위·버전을 대조해 기존 review 단계에 반영하며 리뷰를 중복 추가하지 않는다. 직접 memory-review 호출의 무쓰기 결과 반환과 이 단계의 기록 책임을 구분한다.
3. 승인 범위 결함은 수정 단계로 돌아가 해결하고 영향받은 증거를 갱신한다. 조사 전용의 대상 실패는 [Investigation Outcomes](references/conventions.md#investigation-outcomes)로 보존하며 자동 수정/후속 등록하지 않는다.
4. 범위 안 조정은 기록하고, 중요한 새 동작/계약 선택은 [Change Boundaries](references/conventions.md#change-boundaries)를 따른다. 환경·설계 blocker는 원인·재개 행동을 남기고 멈춘다. Task를 blocked로 쓰거나 다시 진행하게 되면 [History](references/conventions.md#history)의 차단·차단 해제 기록을 남긴다. 사용자가 없는 실행에서 확인이 필요하면 [Unattended Runs](references/conventions.md#unattended-runs)를 따른다.
5. [Quality Gate](references/commit-check.md#quality-gate)로 AC·근거·최종 품질을 판정한다. ready는 done이 아니다. AC가 `fail`로 남은 채 사용자가 마무리를 승인하면 [Failed Criteria Closure](references/conventions.md#failed-criteria-closure)에 따라 승인된 Revision으로 AC를 고치고, 원래 AC와 판정 단계의 실패 근거를 보존하고 새 Revision으로 다시 판정한다. 응답할 사용자가 없는 실행은 Failed Criteria Closure의 기존 승인 확인 조건을 적용한다. 적용 가능한 승인이 없으면 선택지와 추천안을 blocker에 남기고 blocked로 둔다. Task 범위 변경과 사용자 정책에 따라 [Staging](references/commit-check.md#staging), [Commit Intent](references/commit-check.md#commit-intent) 또는 [No Commit](references/commit-check.md#no-commit)을 처리한다.
6. 성공 commit/명시 none/Task 변경 없음 정책을 실제로 확인한 뒤 [작업 파일 정리](references/commit-check.md#working-file-cleanup) → [같은 Phase의 영향 보고](references/resume.md#completion)(해당할 때) → Task done → [완료 직후 Task 기록 재검사](references/commit-check.md#완료-직후-task-기록-재검사) exit 0 → history [완료 기록](references/conventions.md#history)(`task-done`. 커밋한 Task는 확인한 커밋 SHA, 커밋 없는 완료는 그 사유) → [Phase 종료 정리](references/resume.md#completion)(마지막 Task일 때) → Phase/Plan 집계(작업 공간은 하지 않는다. [다음 Task](references/worktrees.md#다음-task)) → current를 갱신한다. 완료 기록을 남기지 못하면 원인을 보고하고 Phase·Plan·current를 진행하지 않는다. 정리는 묻지 않고 하며, 정리 실패·남긴 항목·끊긴 링크는 기록하고 done을 막지 않는다. 커밋이 실패하면 현재 Task에 머무른다.
7. 한 Task에서 끝내며 연속 요청만 그 범위로 진행한다. 다음 Task는 실제 시작 전 pending, 마지막 Task 후 Active Task/Stage는 없음이다. 다른 pending Plan을 임의로 시작하지 않는다.

## Stage Mode

[Stage Isolation](references/conventions.md#stage-isolation)의 해당 행만 적용한다. 선행 근거가 부족하면 다음 행동을 남기며 다른 단계로 자동 확대하지 않는다. review는 보고만, test는 필요한 테스트 작성/실행을 할 수 있으나 제품 결함은 보고한다. commit-check는 읽기/판정만이고 commit은 유효한 선행 증거로 실제 커밋만 수행한다.

단독 test의 새 테스트는 영향 review stale·대상·다음 행동만 남긴다. 별도 재리뷰나 검토하지 않은 snapshot의 passed 갱신을 하지 않는다. 단독 단계는 Task done·포인터 전진하지 않으며 비활성 대상의 기존 active Position을 보존한다.

## Commit and Resume

사용자 지시의 지속·우선순위와 커밋 없는 완료 의미는 [Evidence and Completion](references/conventions.md#evidence-and-completion)을 따른다. Task 후보와 사용자 index를 분리하고 기본 로컬 .memory는 stage하지 않는다. 실제 ignore/staged entry/메시지 확인은 commit-check, 중단·성공 뒤 복구와 원자적 기록은 resume의 절차를 사용한다. 커밋 뒤나 done 뒤 끊긴 완료 처리를 복구할 때 빠진 history 완료 기록도 함께 남기며, 기록하지 못하면 Phase·Plan·current를 진행하지 않는다. prepared/failed를 덮어쓰거나 성공을 현재 diff 없음으로 지우지 않는다. 제어 폴더가 있는 공간은 실행 전에 [실행 세션](references/worktrees.md#실행-세션)을 얻는다. current·Task·보고·history 쓰기는 [쓰기 관문](references/worktrees.md#writes)으로 하고, 실행을 마치면 세션을 놓는다. 배정 Task는 완료 처리 뒤 [결과 기록](references/worktrees.md#result)을 하고, 세션을 놓은 다음 그 Task를 [수집](references/worktrees.md#collection)한다. 작업 공간(`worker`)의 Task와 루트가 맡은 Task 모두 같다. 수집이 `collected`나 `duplicate`면 다시 묻지 않고 그 Task를 [통합](references/worktrees.md#integration)한다. 자동 통합은 검증을 통과한 커밋을 통합 브랜치에 모으는 데까지다. 기준 브랜치는 사용자가 요청했을 때 루트에서 [반영](references/worktrees.md#promotion) 절차로 전체 검증을 하고, 그 결과를 본 승인을 따로 받은 뒤에만 옮긴다. push는 하지 않는다. 수집이나 통합이 보류돼도 done을 되돌리지 않는다([Completion](references/resume.md#completion)).

## Report

[Reporting](references/conventions.md#reporting)과 [Stage Report](references/templates.md#stage-report)로 실제 수행만 기록한다. 채팅에는 완료 범위·검증/한계·commit 결과·다음 행동과 범위 밖 발견을 간결히 설명한다. 통합이나 [기준 브랜치 반영](references/worktrees.md#promotion)을 했으면 포함한 Task, 남은 Task와 그 사유, 실패하거나 제외한 검증, 기준 브랜치를 실제로 옮겼는지와 그 커밋을 함께 알린다. 보류나 확인하지 못한 반영을 완료로 적지 않고, 원격에는 보내지 않았다고 구분한다. 이어서 [정리 후보](references/worktrees.md#정리-후보-조회)와 보류 사유를 보여 준다. 루트의 몫이 모두 반영됐으면 [참여 종료](references/worktrees.md#root-release)로 원래 브랜치로 되돌릴 수 있다고 알린다. 제거는 사용자가 고른 항목이나 배정 때 따로 받은 사전 동의가 있을 때만 [정리 승인](references/worktrees.md#정리-승인)대로 한다.

## 설치된 스킬 연결

이 항목의 public 이름은 `prj-memory-execute`다. references의 형제 안내 사본은 별도 스킬 등록이 아니다. 후속 스킬이 미설치라면 해당 `prj-` 이름과 필요한 다음 행동을 안내하고 자동 설치하지 않는다.
