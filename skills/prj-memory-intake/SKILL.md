---
name: prj-memory-intake
description: Register a clear change, bug, or issue as a .memory task without implementation. Use for task intake and 이슈 등록; route material unresolved design choices to grill-me.
---

# Memory Intake

명확한 요청을 근거와 함께 기존/새 Plan에 등록한다. 등록은 실행 가능한 청사진까지이며 제품/테스트 코드·공유 정본·staging·commit은 변경하지 않는다. [공통 규약](references/bundled/memory-execute/references/conventions.md)을 읽고 전역 task-*는 호출하지 않는다.

## Input

수정·버그·이슈, Plan/Task 경로와 선택적 우선 처리 지시를 받는다. Type/tracker/초기 상태를 확인 가능하면 다시 묻지 않는다. 외부 이슈·메시지 전송은 이 단계 범위가 아니다.

## Inspect

1. [Discovery](references/bundled/memory-execute/references/project-profile.md#discovery)로 실제 대상·정본·suite/명령을 찾고 current·관련 Plan/Task·코드를 읽는다. [Bounded Exploration](references/bundled/memory-execute/references/project-profile.md#bounded-exploration)에 따라 명시 경로/Related Files부터 확인하고 필요한 범위만 넓힌다. 탐색 도구 설치나 등록 중 구현으로 확대하지 않는다.
2. [analysis](references/bundled/memory-execute/references/analysis.md#problem)로 Source·기대 동작·scope·AC·검증 경로를 확인한다. 원하는 동작이 명확한 버그는 코드 조사부터 하며 원인을 사용자에게 추측하게 하지 않는다.
3. 버그의 [Bug Investigation](references/bundled/memory-execute/references/conventions.md#bug-investigation)을 실제 관찰 수준으로 작성한다. 재현과 원인 확신을 독립 판단하고 로그 출처·환경·한계를 보존한다.
4. 등록 중 제품/테스트/설정/index를 바꾸는 재현 명령은 실행하지 않는다. 부족한 재현 정보나 중요한 실제 결정만 질문한다.
5. 제어 폴더(`.memory/worktrees/`)가 있으면 [판별](references/bundled/memory-execute/references/worktrees.md#identity)한다. 작업·통합 공간이면 등록하지 않는다. 새 Task와 공통 설계 변경은 루트에서 확정하도록 안내하고 멈춘다. 배정되지 않은 새 Task를 그 공간에서 시작하지 않는다.

## Clarity Gate

[Registration and Planning](references/bundled/memory-execute/references/conventions.md#registration-and-planning)의 명확함 기준을 적용한다. 중요한 미결정은 [prj-grill-me](references/bundled/grill-me/guide.md)로 해소한 뒤 청사진을 확정한다. 추천안·미확정 원인·실행하지 않은 결과를 확정으로 기록하지 않는다. 응답할 사용자가 없는 실행에서는 [Unattended Runs](references/bundled/memory-execute/references/conventions.md#unattended-runs)에 따라 질문 대신 blocker로 보고한다. 등록·검증을 줄이려는 핑계의 반론은 [Common Rationalizations](references/bundled/memory-execute/references/conventions.md#common-rationalizations)를 따른다.

원인 미확정/재현 불가만으로 명확한 버그 등록을 막지 않는다. 첫 실행의 확인 조건·수정 범위·중요 계약 변경 경계를 계획하고 필요한 실제 동작 선택이 부족할 때만 인터뷰한다.

## Placement

공통 등록 규칙에 따라 관련 목표는 기존 Phase의 새 T, 독립 목표는 새 Plan으로 둔다. 동일 pending은 재사용하고 완료 뒤 새 수정은 과거 증거를 보존해 새 T로 기록한다. 실제 배치가 완료/순서를 바꾸고 모호할 때만 필요한 선택 하나를 묻는다.

기존 Plan에 추가할 때는 Plan Goal·Scope와의 적합성, Phase Tasks 표·실제 상태 집계, 실행 순서·의존 링크, Plan Next Step의 현재 값을 대조한다. 적용되는 Plan 실행 규칙은 해당 Task의 `Must`·`Must Not`·`Ask First`로 옮기고 원래 Plan 위치를 Source 또는 Constraints에서 링크한다.

## Registration

1. [prj-memory-plan](references/bundled/memory-plan/guide.md#task-contract)의 계약으로 Plan/Phase/folder/task.md를 작성한다. 기존 Phase 최대 T 다음 번호와 [Paths](references/bundled/memory-execute/references/conventions.md#paths)의 실제 ID/링크를 사용한다. 확정 결정을 적용하면 [항목별 링크와 실제 제목](references/bundled/memory-execute/references/conventions.md#decision-fields)을 확인한다.
2. 조사 근거가 충분하면 Task와 결정 링크로 재사용하며 reference.md는 상세 기록이 필요한 경우만 만든다. 독립 분석/테스트는 [조사 Task 양식](references/bundled/memory-execute/references/templates.md#investigation-task)을 사용해 목표·절차·산출물을 적을 수 있다.
3. 버그 Task는 조사 근거와 수정 전/후 검증 조건을 계획한다. 기존 테스트 수단으로 재현할 수 있으면 수정 전 실패 테스트를, 불가하면 그 사유를 계획에 적는다([Bug Investigation](references/bundled/memory-execute/references/conventions.md#bug-investigation)). nonbug/과거 done에는 빈 버그 표를 소급 추가하지 않는다. 명령·조건부 단계·커밋 정책을 stub 없이 작성하되 실제 코드는 실행 단계에 둔다.
4. [Planning Boundaries](references/bundled/memory-execute/references/conventions.md#planning-boundaries)의 공유 계약/내부 재량 경계와 작업별 Constraints(Must / Must Not, 해당할 때만 Ask First)를 적용한다. 새 파일/추상화는 기존 소유 위치에서 처리할 수 없는 이유를 적고 과거 완료 기록에 새 형식을 소급 강제하지 않는다.
5. 새 기능·화면을 직접 청사진으로 등록할 때도 같은 Planning Boundaries의 재사용 확인을 확정 전에 수행한다. 후보·실제 사용처와 재사용/확장/신규 작성의 판단 근거를 Implementation에 남기며, 후보 없음과 조사 실패·미확인을 구별한다.
6. [검증 범위 선택](references/bundled/memory-execute/references/conventions.md#검증-범위-선택)에 따라 직접 영향과 자동 생성물을 함께 확인한다. Task 안의 AC ID가 서로 다르고 조건·기대 결과가 해당 Task에 맞는지 확인한다. 공통 command/cwd는 [Phase Common Validation](references/bundled/memory-execute/references/templates.md#common-validation)을 참조한다. 명령을 확인할 때는 [계획·등록 규약](references/bundled/memory-execute/references/conventions.md#registration-and-planning)의 읽기 전용 확인 방식을 쓰고, 확인할 수 없으면 Validation에 이유를 적는다. 커밋 제목 첫 줄은 72자 이하인지 확인한다.
7. task.md를 쓴 뒤 [Task 기록 검사](references/bundled/memory-execute/references/commit-check.md#task-기록-검사)를 registration 모드로 실행한다. 오류는 task.md를 고쳐 재검사한다. exit 0이어도 [선행 선언 경고](references/bundled/memory-execute/references/commit-check.md#선행-선언-경고)가 가리킨 줄을 대조한다. Dependencies에 실제 선행 링크만 남기고 실행 순서는 Plan으로 옮긴다. 수정 뒤 다시 검사하고 exit 0이 되기 전에는 등록 완료로 보고하지 않는다. exit 2이거나 실행하지 못하면 원인과 함께 등록 미완료로 보고한다.
8. 루트 공간이면 새 Task(또는 Revision으로 바꾼 Task)의 선언된 쓰기 파일·읽기 전용 참조·공유 계약과 프로젝트의 생성 규칙으로 [영향 확인](references/bundled/memory-execute/references/worktrees.md#영향-확인)을 한다. 관련된 배정 Task와 이유만 보고한다. 배정·current·브랜치·워크트리를 바꾸지 않고, 관련 Task의 재확인은 사용자가 정한다. 제어 폴더가 없는 프로젝트에는 배정이 없으므로 이 확인을 하지 않는다. 새 병렬 배정 제안은 계획에서 한다.

운영 반영 요청이나 기존 Plan에서 운영 반영이 필요한 변경을 등록할 때는 [반영 Task 계약](references/bundled/memory-plan/guide.md#deployment-task-contract)을 적용한다. 프로젝트 지침·프로필·배포 문서에서 확인된 대상 환경과 반영 필요를 근거로 별도 반영 Task를 두고, 해당 구현 Task 뒤에 실제 의존 링크를 둔다. 이미 준비된 커밋을 직접 반영하는 요청이라면 실제 확인한 커밋 출처를 적고 없는 선행 Task를 만들지 않는다. 반영 필요나 환경이 미확인이면 확인할 내용을 보고한다. 등록은 반영 실행 승인이 아니다.

## Activation

[State Ownership](references/bundled/memory-execute/references/conventions.md#state-ownership)과 [Switch](references/bundled/memory-execute/references/resume.md#switch)를 적용한다. 기존 active와 미해결 커밋 의도(task.md Commit Status·`work/commit-intent.json`)를 보호하고 활성 없음이면 선행 조건을 충족한 첫 Task만 연결한다.

실제 진행 링크가 손상된 경우 먼저 복원하며, 확인 불충분한 손상을 초기 placeholder로 간주해 새 active로 덮지 않는다.

쓰기 직전 current가 바뀌었는지 다시 확인한다. 전환 전 이전 재개/마지막 완료 근거를 Task·history에 보존하며 가짜 링크나 새로운 archive 사본을 만들지 않는다. current를 쓸 때 [Current Compaction](references/bundled/memory-execute/references/resume.md#current-compaction) 조건을 확인한다. 제어 폴더가 있는 공간이면 등록·전환과 history를 [쓰기 관문](references/bundled/memory-execute/references/worktrees.md#writes)의 `plan` 요청으로 한다. 실행 세션이 있으면 current는 바꾸지 않는다.

## Report

[Reporting](references/bundled/memory-execute/references/conventions.md#reporting)으로 배치·분할·workflow·근거·활성화 여부·영향 확인 결과(루트일 때)·다음 행동을 설명한다. 버그는 실제 재현/원인 수준·한계·첫 검증을 짧게 보고하고 [prj-memory-execute](references/bundled/memory-execute/guide.md)를 안내한다.

새로 만든 Task마다 [History](references/bundled/memory-execute/references/conventions.md#history)에 등록 기록(`task-registered-<plan-id>-<task-id>`)을 그 절의 도우미로 남긴다. 기존 Task를 고쳐 Blueprint Revision을 올렸으면 `task-revision` 기록이다. planner가 같은 Task의 등록 기록을 이미 남겼으면 다시 쓰지 않는다. 범위 밖 작업을 자동 등록하지 않는다.

## 설치된 스킬 연결

이 항목의 public 이름은 `prj-memory-intake`다. references의 형제 안내 사본은 별도 스킬 등록이 아니다. 후속 스킬이 미설치라면 해당 `prj-` 이름과 필요한 다음 행동을 안내하고 자동 설치하지 않는다.
