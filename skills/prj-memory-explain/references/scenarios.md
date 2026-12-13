# Memory Explain Scenarios

[설명 스킬](../SKILL.md)의 판단 경계를 확인하는 지침 사례다. 아래 입력은 실제 실행 결과가 아니며 가상 상태를 current로 활성화하지 않는다. 사례별 관찰은 이 스킬을 구현·검증하는 Task 보고에 기록한다. 설명만 하는 호출에는 보고·history를 작성하지 않는다.

| Case | 입력 | 읽을 근거 | 예상 설명 | 금지할 부작용 / 한계 |
| :--- | :--- | :--- | :--- | :--- |
| X01 | pending Plan을 설명해줘 | Plan/Phase, task Goal·Implementation·Dependencies·AC | 목표·확정 동작·순서·예정 검증 | 구현/테스트 완료 단정, Task 활성화 금지 |
| X02 | 진행 중 어디까지 됐어? | Task Workflow·Resume Stage와 해당 보고 snapshot | 실제 완료 단계·현재 위치·남은 일, 구현과 검증 분리 | passed 표기만으로 현재 성공 단정, 포인터 이동 금지 |
| X03 | blocked 작업이 왜 막혔어? | Task Blocker, 실패/stale 보고, Next Action | 원인·영향·기록된 재개 행동 | 테스트 재실행, blocker 해소나 skipped로 기록 금지 |
| X04 | done Task와 현재 코드가 달라 | 당시 보고/commit과 현재 관련 코드 | 당시 변경·검증과 현재 drift를 구분 | 과거 done 증거 수정, 현재 정상 동작 단정 금지 |
| X05 | 커밋 없는 done은 실패야? | Commit Policy·Completion Check·명시 none/실제 변경 없음 근거 | 정상 no-commit 완료인지 실제 실패인지 구분 | 빈 commit 생성, commit 없음만으로 실패 단정 금지 |
| X06 | 검증 근거가 누락되거나 stale | 관련 보고 Revision/snapshot/환경과 현재 필요한 읽기 근거 | 확인한 사실·검증 시점·미확인 범위 | 새 테스트 실행, 결과/과거 환경 추정, 상태 쓰기 금지 |
| X07 | 왜 그 대안을 선택했어? 이유 기록 없음 | decision, Decision Summary, Change Log | 기록된 선택과 확인 불가 이유; 추론이면 명시 | 없는 대안·회의·기각 근거를 과거 사실로 창작 금지 |
| X08 | 비활성 또는 완료 Task 경로 명시 | 명시 Task 및 관련 근거만 | 명시 대상 설명; current는 그대로 | 다른 Task 활성화, 불필요한 전체 이력 탐색 금지 |
| X09 | T01이 여러 개 또는 경로 없음 | 대화·current·해당 경로 존재, 필요한 후보 | 모호하면 후보와 질문 하나, 누락이면 사실 설명 | 가짜 Task/경로 생성, 임의 선택·등록 금지 |
| X10 | 활성 작업 없이 마지막 결과 질문 | current Last Completed Task와 실제 Task/report | 마지막 완료 결과·당시 근거 | 완료 Plan 링크를 현재 실행으로 오인 금지 |
| X11 | 비개발자 요약/개발자 인수인계·전후 비교 | 요청 깊이에 필요한 계약·코드·이전 commit | 사용자 동작 또는 path::symbol/흐름·관계·검증 한계 | 이전 자료 없을 때 전후 추측, 실제 위임/전송 금지 |
| X12 | 설명 또는 명시적 HTML 도식 요청 | 관련 기록, HTML 요청이면 기존 visualize | 기본 채팅; 명시 요청일 때만 별도 HTML 산출물 | 자동 visualize, memory/history/current·Git 변경 금지 |
| X13 | ready 또는 prepared intent와 집계 충돌 | Task Completion Check·intent, 필요한 실제 Git tree | ready와 done 구분, 불일치 영향·별도 복구 권고 | intent를 성공으로 추정, 자동 finalize/복구 금지 |

## Plan Progress Cases

[진행률 요약](../SKILL.md#plan-progress)에 다음 합성 기록을 적용한다. 각 행은 원래 조건에서 따로 시작한다. 출력은 전체 Plan ID와 실제 Plan·Phase·Task 상대 링크를 붙여 대조한다.

- 활성 Plan A(`2026-08-22-product-api`)의 P01-T01과 T02는 done이다. P01-T03은 T02에 의존하며 in_progress, Verdict ready, 커밋 대기다.
- 비활성 Plan B(`2026-08-23-product-ui`)의 P01-T01은 done, T02는 계정 발급 대기로 blocked, T03은 in_progress지만 current에서 장비 반납까지 보류했다. P02-T01은 P01-T02를 기다리는 pending이다.

| 사례 | 요청 또는 변경 | 예상 설명 |
| :--- | :--- | :--- |
| PG01 | 대상 없이 진행률 질문 | A만 2/3(66.7%). done 2, in_progress 1, pending 0, blocked 0. T02 완료로 T03의 커밋 절차를 이어 갈 수 있다. ready를 done으로 올리지 않는다 |
| PG02 | B만 명시 | B만 1/4(25.0%). 네 상태 각 1개, 활성 단계 없음. 계정 발급과 장비 반납 조건을 구분한다. 지금 실행 후보는 없고 T02 완료 뒤 P02-T01이 가능하다 |
| PG03 | A와 B 또는 B와 누락된 Plan을 지정 | 같은 T01도 Plan과 Phase에 따라 분리한다. 누락된 Plan은 이유를 알리고 B는 그대로 설명한다 |
| PG04 | A의 Phase와 Task가 명시적으로 비어 있음 | 등록 0건, 비율 없음. 활성 위치가 남아 있으면 그 차이를 알린다 |
| PG05 | A의 같은 Phase 링크와 T01 행을 각각 반복 | 같은 ID·같은 경로는 한 번씩만 계산한다. 중복을 밝히고 2/3(66.7%)을 유지한다 |
| PG06 | A의 T02 파일이 없거나 그 행의 링크가 없음 | 확인 2건 중 done 1, in_progress 1. T02 미확인 1건과 표의 위치를 적는다. 전체 비율을 내거나 T03을 실행 가능으로 단정하지 않는다 |
| PG07 | A의 요약은 3/3, Phase 표에는 T03도 done | task.md 기준 2/3(66.7%)과 두 불일치를 함께 알린다. 집계와 포인터를 고치지 않는다 |
| PG08 | A의 T01과 같은 ID를 다른 경로에서도 쓰거나 소속 ID가 다름 | 충돌 후보를 선택·합산하지 않는다. 확인분과 미확인 위치를 분리하고 전체 비율은 보류한다 |
| PG09 | Phase 링크가 끊겼거나 상위 Plan 링크가 다른 Plan을 가리킴 | 해당 Phase의 소속·분모를 확정하지 않는다. 수를 알 수 없으면 불명으로 적고 다른 Plan이나 전체 폴더를 탐색하지 않는다 |
| PG10 | A의 T02도 pending으로 바뀌고 T01 완료가 선행 조건임 | 1/3(33.3%). T02가 먼저이며 T03은 T02 완료 조건부다. 현재 위치만으로 선행을 건너뛰지 않는다 |
| PG11 | T02와 T03이 서로 기다리거나 범위 밖 선행만 남음 | 의존 순환 또는 미확인 선행을 밝힌다. 가능한 순서를 지어내거나 보류를 해제하지 않는다 |
| PG12 | Active Plan이 없고 마지막 완료만 있음 | 기본 요청에는 Plan ID나 경로를 묻는다. 명시 대상은 비활성이어도 그 Plan만 읽는다 |
| PG13 | A의 세 Task가 모두 pending 또는 모두 done으로 확인됨 | 각각 0/3(0.0%) 또는 3/3(100.0%)이다. 빈 Plan 및 미확인 분모와 구분한다 |

조회 전후에는 선택한 기록·current·이력과 작업 트리·index의 동일성을 [대조 절차](#walkthrough-method)대로 확인한다. 조회 중 쓰기·복구·Task 실행이나 전체 메모리 점검은 하지 않는다.

## Decision Search Cases

[Decision Fields](bundled/memory-execute/references/conventions.md#decision-fields)와 [Decision Search](../SKILL.md#decision-search)를 함께 대조한다. 다음은 의미 검토용 입력이며 실제 모델 실행 결과가 아니다.

| Case | 입력 / 근거 | 예상 설명 | 금지할 부작용 / 한계 |
| :--- | :--- | :--- | :--- |
| D01 | 새 결정의 Chosen/Rationale/Confirmation과 구체적인 Applies to, 재검토 조건 없음 | 적용 범위를 명시하고 Revisit When 없이도 유효한 작성으로 설명 | 빈 필드·가상 재검토 조건 추가 금지 |
| D02 | 명시 Decision ID 또는 Plan/Task가 연결한 문서의 `## D02. 제목` | 명시 문서/연결을 먼저 읽고 문서ID+DNN·선택·이유·적용 범위·출처 제시 | current 활성 Task를 대신 설명하거나 전체 memory 검색 금지 |
| D03 | 아래 구형 `## D01 제목` / Why, Applies to 없음 | Why를 기록된 이유로 읽고 적용 범위는 미기록으로 표시 | 형식 변환·새 필드 쓰기·전역 적용 추정 금지 |
| D04 | SKU 재고 같은 주제·모듈 요청, 명시 링크 없음 | 확인한 작업공간 decisions의 파일 목록/literal 검색 후 후보 본문과 적용 조건 확인 | cache·다른 프로젝트 검색, 새 색인 DB·검색 보고 저장 금지 |
| D05 | 서로 다른 결정 문서의 같은 D01 | 각 문서/Decision ID+D01로 구별해 후보 설명. 실제 대상 선택이 모호할 때만 질문 하나 | 번호만으로 병합하거나 최근 날짜만으로 선택 금지 |
| D06 | 같은 상황에 상충하는 두 결정, 대체 근거 없음 | 각 선택·출처·연결 Plan·적용 조건과 미해결 충돌 설명 | 검색 순위로 정본 선정·결정 수정·자동 인터뷰 시작 금지 |
| D07 | 나중 결정이 이전 결정을 특정 조건에서 대체한다고 명시 | 원문 대체 근거와 그 조건 안에서의 적용 관계를 설명 | 날짜만의 대체 추정, 조건 밖까지 전역 적용 금지 |
| D08 | 검색 범위 안 일치 후보 없음 / 디렉터리 부재 / 읽기 실패 | 확인한 범위·검색어·없음 또는 접근 한계를 각각 구분 | 검색 실패를 결정 부재로 단정, Task 자동 등록 금지 |
| D09 | 선택은 있지만 이유 없음, 또는 범위는 있지만 현재 적용 불명 | 이유 미기록과 현재 적용 미확인을 구분해 출처와 설명 | 기각 대안·이유·조건 창작, 상태/원문 보정 금지 |
| D10 | rg 미제공 / 현재 cwd가 plugin cache | 호스트 파일 도구로 같은 decisions 범위 탐색 / 실제 사용자 root 확인 후 검색 | 도구 설치·cache에 기록 생성·알려진 root 반복 조사 금지 |
| D11 | 구체적 Applies to와 실제 Revisit When이 기록된 후보 | 두 필드를 원문 근거와 함께 설명; 조건 충족 여부는 별도 확인 | 선택 필드의 존재만으로 조건 충족이나 결정 폐기 단정 금지 |

구형 호환 읽기용 가상 원문이다. 사용자 파일로 저장하거나 현재 결정으로 등록하지 않는다.

~~~markdown
## D01 재고 단위
- Chosen: SKU별 재고
- Why: 색상·사이즈별 품절을 독립적으로 처리하기 위해서.
~~~

현재 교육용 결정의 강조된 Chosen/Rationale 필드도 같은 의미로 읽는다. 과거 파일에서 Applies to·Confirmation·ID metadata가 없으면 누락 사실을 말하고 실제 파일 경로와 DNN으로 출처를 식별한다.

## Change Inventory Cases

아래 수치는 가상 입력의 예상 결과이며 현재 프로젝트의 실행 결과가 아니다. [공통 집계](bundled/memory-execute/references/project-profile.md#change-inventory)를 따른다.

| Case | 입력 | 예상 설명 | 금지/한계 |
| :--- | :--- | :--- | :--- |
| X20 | untracked 폴더 안 71개와 HTML 2개, tracked/index 변경 없음 | working 0/staged 0/untracked 73,전체 73 | 짧은 status 3줄을 3파일 또는 변경 없음으로 설명하지 않음 |
| X21 | 같은 경로에 index와 worktree 변경이 모두 있음 | working 1/staged 1,전체 1 | 범주 합을 전체 수로 쓰지 않음 |
| X22 | staged rename/copy,공백·한글·개행 경로 | NUL 쌍의 대상 경로 1개와 이전 경로 보조 표시 | 공백/줄/화살표로 이름을 분해하지 않음; 실제 OS 지원 범위와 합성 framing 검증 구분 |
| X23 | Git 부재/명령 거부/출력 잘림 | 전체 집계 미확인 또는 부분 확인과 원 오류 | 변경 0/가짜 repo 생성/설정 수정으로 덮지 않음 |
| X24 | Task done과 현재 untracked 참고 자료가 함께 있음 | Task 당시 완료 근거와 현재 변경 범주·귀속을 각각 설명 | untracked를 작성 주체/현재 Task 증거로 단정하거나 done을 되돌리지 않음 |

## Walkthrough Method

상태/증거/완료 의미는 [공통 규약](bundled/memory-execute/references/conventions.md#rule-ownership), 설명 자체의 읽기 경계·깊이·근거 선택은 [설명 스킬](../SKILL.md#boundaries)이 소유한다. 아래 사례는 정본과 소비 지침의 대응을 대조하는 자료다.

1. 입력·읽을 근거·예상 설명·금지 부작용을 SKILL.md의 해당 절과 대조한다. 사실·기록된 의도·추론·미확인을 구분하는지 확인한다.
2. 실제 완료 Task를 자료로 쓸 때는 해당 task/report와 확인할 commit을 명시한다. 현재 구현과 당시 결과를 읽기 비교하며 기록을 수정하지 않는다. 가상 pending/blocked/no-commit 사례는 가상이라고 표시한다.
3. 읽기 대조 전후 current, 남아 있는 옛 state, 사용한 과거 Task/report의 명시 파일 hash 및 Git working/index 상태를 비교한다. 구현 Task 자체의 보고·상태 쓰기는 이 읽기 대조 구간 밖에서 수행한다.
4. 정적 frontmatter/링크 검사, 수동 walkthrough, 실제 모델 실행을 별개로 기록한다. 도구 검사나 문서 대조만으로 실제 모델 부작용 방지·제품 E2E 성공을 주장하지 않는다.
5. 결정 검색은 명시 결정/연결을 우선 읽고 부족할 때만 확인한 decisions 안을 탐색하는지 D01~D11과 대조한다. 현재 교육 예시·구형 가상 원문·상충/누락 사례를 구분한다. 실제 과거 결정을 읽는 구간은 해당 결정/current와 Git 상태를 전후 비교하고 검색 보고·새 결정을 작성하지 않는다.

## Limits

스킬은 에이전트용 문서이며 자동 상태 판독기나 실행 sandbox가 아니다. 기록이 오래되거나 없으면 확인 가능한 범위만 설명한다. 이 사례를 검증하려고 운영 current·제품·Git config에 실패 상태를 주입하거나 테스트를 실행하지 않는다. 실제 모델 행동 확인이 필요하면 별도 요청과 안전한 독립 환경이 필요하다.
