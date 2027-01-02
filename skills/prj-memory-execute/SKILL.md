---
name: prj-memory-execute
description: Execute or resume the active .memory task and update its workflow status, or run only the requested review, test, or commit check stage. Use for memory-execute, current 보고 이어서, and read-only task preflight before resuming.
---

# Memory Execute

Task 폴더의 task.md를 계약으로 선택한 단계만 실행한다. 기본 단위는 Task 하나다. 전역 task-*를 호출하지 않는다. [공통 규약](references/conventions.md#rule-ownership)과 [사전 점검](references/resume.md#resume-preflight)에서 시작하고 해당 단계와 예외의 절만 더 읽는다. 같은 맥락에서 확인한 지침은 바뀌었거나 해당 단계가 직접 대조를 요구할 때 다시 읽는다.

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

에이전트에게 하는 요청이다. --stage나 “구현만”, “테스트만”처럼 명시한 단계가 우선이다. 독립 분석·테스트 Task의 전체 실행은 Task Mode를 따른다. 실제 의도가 모호할 때만 질문한다. 응답할 사용자가 없는 실행이면 [Unattended Runs](references/conventions.md#unattended-runs)에 따라 질문 대신 blocker로 보고한다. 가이드의 설계 선반영/구현 후 동기화 모드도 Task와 요청으로 확인한다.

사용자가 **회귀 테스트 제안만** 요청하면 단계 선택과 상태 기록 전에 [테스터의 제안 전용 요청](references/bundled/tester/guide.md#제안-전용-요청)을 따른다. Task를 지정했다면 해당 계약과 대상만 읽고, 채팅 답변으로 마친다. 이 요청으로 단계를 시작하거나 재개하지 않는다.

**실행 전 점검만** 요청하면 아래 Resolve Task의 1~2에서 [사전 점검](references/resume.md#resume-preflight) 결과만 반환한다. 단독 commit-check와 구분한다. `.memory` 전체 점검·정리 요청은 [prj-memory-tidy](references/bundled/memory-tidy/guide.md#inspect)로 연결한다.

사용자가 실행과 함께 시간·리뷰 차수·토큰 중 하나라도 측정해 달라고 하면 해당 단계를 시작하기 전에 [단계별 측정](references/templates.md#단계별-측정)을 확인한다. 시간 측정은 실제 시작과 종료 시각을 사용한다. 측정을 요청하지 않으면 별도 집계나 조회를 하지 않는다.

## Resolve Task

1. 확인한 프로젝트에서 [재개 사전 점검](references/resume.md#resume-preflight)을 한다. 명시한 Task가 우선이고 없으면 current의 실제 Active Task를 쓴다. 대상이 없으면 등록된 위치를 요청한다. 끊어진 링크는 [위치 복구](references/resume.md#switch)부터 확인한다.
2. current·이력 경합, Plan·Phase·Task의 상태와 선행 근거, 커밋 의도와 Git 결과를 대조한다. 점검만 요청하면 [경합 재확인](references/resume.md#결과와-다음-행동) 뒤 반환한다. 실행은 같은 확인 결과를 재사용하되 첫 쓰기 직전과 [지정한 시점](references/conventions.md#같은-memory에-대한-동시-쓰기-감지)에 다시 확인한다. 손상·경합·미해결 의도가 있으면 [재개 순서](references/resume.md#resume-order)에서 허용한 복구만 한다.
3. 이미 done이면 [완료 근거와 불일치](references/conventions.md#이미-done인-task)를 확인한다. 성공 작업을 반복하지 않는다. [완료 처리가 끊겼으면](references/resume.md#done-뒤-완료-처리-중단) 누락된 절차만 수행한다. 단독 단계 요청이면 빠진 것을 알리기만 한다. 우선 작업 전환은 [Switch](references/resume.md#switch), 명시한 사후 단계는 [Stage Isolation](references/conventions.md#stage-isolation)을 따른다.
4. `.memory/worktrees/`가 있거나 별도 작업 공간을 요청받았을 때만 [관리 공간의 실행 순서](references/worktrees.md#관리-공간의-실행-순서)를 적용한다. 일반 실행에는 배정과 예약이 필요 없다.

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

[한 Task 안의 병렬 실행](references/conventions.md#한-task-안의-병렬-실행)을 기본으로 한다. 독립된 일은 함께 시작하고 필요한 결과만 기다린다. [구현 분담](references/implementation.md#implementation-delegation) 전에는 맡길 경로를 모두 표시하고 중단 시 [작업자별 종료와 변경](references/resume.md#구현-작업자-재개)을 확인한다. 시작·재개 때 [경량 실행](references/conventions.md#경량-실행) 조건을 보고 실제 변경과 대조한다. 단순한 저위험 작업은 별도 요청 없이 [반복 설명을 줄인다](references/templates.md#경량-보고).

1. **다음 단계 선택.** 새 단계·staging·commit 전에 [의도와 실제 결과](references/resume.md#resume-order)를 확인한다. 재개와 test 준비 시 [검증 근거 재사용](references/conventions.md#검증-근거-재사용)을 적용한다. Criteria별 판단·원 근거·최소 재검사는 [기존 보고](references/templates.md#검증-근거-재사용-기록)에 둔다.
2. **실행.** 첫 미완료 단계의 선행 근거와 승인을 확인하고 running으로 기록한다. 해당 지침만 읽고 실제 작업·결과·Revision·입력 지문·관련 환경을 남긴다. 관리 공간은 단계마다 먼저 [재개 판정](references/worktrees.md#readiness)이 `ready`여야 한다.
3. **리뷰를 적용할 때.** 첫 리뷰 직전에 [적용 기준](references/review.md#review-applicability)을 직접 읽고 실제 diff와 호출부로 보안 전담 여부까지 판정해 기록한다. 요청 직전 [최초 대상과 보류](references/review.md#review-round-history)를 남긴다. 기본은 [읽기 전용 위임](references/review.md#review-delegation)이다. 사용자 자체 리뷰 지시가 우선이며 위임할 수 없으면 이유를 알리고 직접 검토한다. 고위험이면 보안 전담도 병렬로 둔다. 계약과 diff를 먼저 검토하고 구현 보고와 검증을 나중에 대조한다. [리뷰 중 독립 검사](references/testing.md#리뷰-중-독립-검사)는 실행 담당만 시작하고 test에서 채택한다. [결과 병합](references/review.md#review-result)과 [재리뷰 수렴](references/review.md#re-review)을 확인한다. 실제 지적은 보존한다. 최초 판정·요청과 현재 차수의 유효한 근거가 있어야 통과한다.
4. **수정과 차단.** 범위 안의 결함을 고치고 영향을 받은 검토·검증 근거를 갱신한다. [조사 대상의 실패](references/conventions.md#investigation-outcomes)는 별도로 보존한다. 계약 선택은 [변경 경계](references/conventions.md#change-boundaries), 실패한 AC의 조정은 [승인된 Revision](references/conventions.md#failed-criteria-closure)을 따른다. 차단 원인·재개 조건과 [차단·해제 이력](references/conventions.md#history)을 남긴다.
5. **완료 판정.** [Quality Gate](references/commit-check.md#quality-gate)에서 사전 조건·근거·실제 후보를 대조한다. ready는 done이 아니다. [Staging](references/commit-check.md#staging)과 [커밋 의도](references/commit-check.md#commit-intent) 또는 [커밋 없는 완료](references/commit-check.md#no-commit)의 실제 결과를 확인한다. 실패하면 현재 Task에 머문다.
6. **완료 기록.** [정리](references/commit-check.md#working-file-cleanup)와 [같은 Phase의 영향 확인](references/resume.md#completion) → Task done → [즉시 재검사](references/commit-check.md#완료-직후-task-기록-재검사) exit 0 → [완료 이력](references/conventions.md#history) → 해당하는 Phase 정리·집계 → current 순이다. 정리 실패와 남긴 항목은 보고한다. 완료 이력 없이는 집계나 위치를 진행하지 않는다. 기록하지 못하면 [기록 실패와 복구](references/conventions.md#기록-실패와-복구)를 따른다.
7. 기본은 한 Task다. 연속 요청 범위만 이어서 실행한다. 다음 Task는 실제 시작 전 pending이고, 마지막 Task 뒤에는 활성 Task·단계가 없다. 다른 Plan을 임의로 시작하지 않는다.

## Stage Mode

[Stage Isolation](references/conventions.md#stage-isolation)의 해당 행만 적용한다. 선행 근거가 부족하면 다음 행동을 남기며 다른 단계로 자동 확대하지 않는다. review는 보고만, test는 필요한 테스트 작성/실행을 할 수 있으나 제품 결함은 보고한다. commit-check는 읽기/판정만이고 commit은 유효한 선행 증거로 실제 커밋만 수행한다.

단독 test의 새 테스트는 영향 review stale·대상·다음 행동만 남긴다. 별도 재리뷰나 검토하지 않은 snapshot의 passed 갱신을 하지 않는다. 단독 단계는 Task done·포인터 전진하지 않으며 비활성 대상의 기존 active Position을 보존한다.

## Commit and Resume

[사용자 지시와 완료 정책](references/conventions.md#evidence-and-completion)을 적용한다. 사용자 working·index를 보존하고 기본 로컬 .memory를 stage하지 않는다. prepared·failed를 덮어쓰지 않는다. [커밋 후 복구](references/resume.md#recovery)는 실제 트리와 해당 실행의 근거를 확인한다. 사용자가 다시 연 Task를 과거 성공으로 자동 완료하지 않는다.

## Report

실행 담당만 [단계 보고](references/templates.md#stage-report)를 남긴다. [보고 기준](references/conventions.md#reporting)에 따라 범위·검증과 한계·커밋 결과·다음 위치·범위 밖 발견을 간결히 설명한다. 관리 공간에서는 [수집·통합·반영의 실제 상태](references/worktrees.md#관리-공간의-실행-순서)를 함께 설명한다.

## 설치된 스킬 연결

이 항목의 public 이름은 `prj-memory-execute`다. references의 형제 안내 사본은 별도 스킬 등록이 아니다. 후속 스킬이 미설치라면 해당 `prj-` 이름과 필요한 다음 행동을 안내하고 자동 설치하지 않는다.
