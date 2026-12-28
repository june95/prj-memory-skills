# 독립 스킬 배포 기술 계약

공식 설치는 [skills CLI 안내](skills-installation.md)를 따른다. 이 문서는 승인된 배포 계약이다. 최종 전환 구현/검증은 T04에서 수행하며 생성 성공을 공개 GitHub 설치 성공으로 표현하지 않는다.

## 원본과 public 이름

편집 정본은 `.agents/skills`와 `packaging/grill-us.json`의 명시 `skillNames`·`sourceFiles`다. 기존 source ID는 내부 주소로 유지하며 public 이름은 `prj-` + source ID다. 공식 15개는 `prj-grill-me`, `prj-memory-intake`, `prj-memory-plan`, `prj-memory-execute`, `prj-memory-review`, `prj-memory-explain`, `prj-memory-tidy`, `prj-memory-wiki`, `prj-page-capture`, `prj-visualize`, `prj-frontend-implementation`, `prj-backend-implementation`, `prj-tester`, `prj-release-tester`, `prj-skill-audit`이다.

각 public 폴더의 `SKILL.md` name은 폴더명과 같고 description의 의미와 출처·license 고지를 보존한다. 생성물에는 개발용 `metadata.internal` 표시를 남기지 않는다. 개발 source 15개와 CodeBurn(개발 스킬 폴더 16개)에는 `metadata.internal: true`를 지정한다. 기본 검색/전체 선택은 `skills/`의 public 15개만 노출한다. 명시 internal 선택이나 `INSTALL_INTERNAL_SKILLS` opt-in은 공식 설치 범위 밖이며 internal은 비밀 보호 수단이 아니다. CodeBurn·런타임·개발용 검증기·사용자 기록은 공식 설치 payload에 포함하지 않는다.

[단계별 측정](../.agents/skills/memory-execute/references/templates.md#단계별-측정)은 별도 도구 없이 기존 보고로도 확인할 수 있다. 사용자가 지정한 로컬 집계에 CodeBurn을 쓰는 경우에도 요청 범위와 일치하는 집계만 읽는다. 이를 위해 CodeBurn을 설치하거나 공식 번들에 추가하지 않는다.

## 독립 문서 계약

각 스킬의 필수 문서와 지원 Markdown anchor는 그 스킬의 설치 디렉터리 안에서 해소한다. 필요한 형제 문서는 references에 생성하고 다른 스킬의 등록 항목인 `SKILL.md`로 복제하지 않는다. 명시 allowlist 밖의 로컬 문서와 절대 파일 URI는 거부한다. 공통 문서는 원본 한 곳에서 편집하고 생성물이 자동 반영되도록 한다.

문서가 아닌 실행 파일은 `scripts/build-skills.mjs`의 명시 도우미 목록(`bundledCheckers`)과 `sourceFiles`에 함께 있는 파일만 배포한다. 대상은 `memory-execute/references/`의 도우미와 [독립 검사 스킬](#독립-검사-스킬)의 검사기 여섯 파일이다. 문서에서 링크로 도달할 때 그 문서 옆에 bytes 그대로 두고, 검사기의 상대 import는 목록에 선언한 의존 간선으로 같은 폴더에 함께 둔다. 병렬 작업 공간 판별 도우미 `worktrees.mjs`도 [Parallel Worktrees](../.agents/skills/memory-execute/references/worktrees.md#identity)에서 링크하며 이 목록으로만 포함한다. 확장자나 폴더 단위, 와일드카드로 실행 파일을 허용하지 않는다.

`prj-memory-execute`의 구현 단계는 변경 범위에 맞게 프론트엔드·백엔드 지침 사본을 읽는다. 구현과 Task 기록은 같은 실행 담당자가 맡는다. 화면과 API를 함께 바꾸는 Task는 공유 계약을 먼저 확인하고 의존 순서로 구현한다.

테스트 단계는 설치본에 포함된 테스터 지침으로 Task의 범위와 완료 조건을 검증한다. 실행 담당자가 결과를 기존 `test.md`에 기록하고, 추가 검사로 기존 리뷰 근거에 영향이 있으면 재검토 범위를 남긴다.

현재 호출 안내·스킬 연결은 public 이름으로 대응한다. 외부 URL·출처·과거 사실·Task/Decision ID·HTML 및 데이터 예제를 무차별 치환하지 않는다. 다른 스킬이 필요한 후속 흐름은 해당 public 이름을 안내하며, 미설치 스킬을 자동 설치하지 않는다.

## 독립 검사 스킬

`prj-skill-audit`는 사용자가 검사를 요청할 때만 실행하는 스킬이다. 설치·저장소 빌드·다른 스킬의 실행으로 검사가 시작되지 않고, 한 번의 설치가 전체 시스템을 자동으로 보호하지 않는다.

- **포함 파일(정확히 7개):** `SKILL.md`와 `references/`의 `run-audit.mjs`, `audit-core.mjs`, `audit-rules.mjs`, `audit-github.mjs`, `audit-installed.mjs`, `audit-windows.mjs`. `SKILL.md`는 진입점 `run-audit.mjs`에 상대 링크로 닿고, 나머지는 진입점과 각 어댑터의 상대 import를 선언한 간선으로 같은 `references/`에 한 번씩 복사한다. 검사기는 Node 내장 모듈만 쓰며 외부 패키지, 저장소의 `scripts/`, 다른 설치 스킬 없이 단독으로 동작한다.
- **호출 시점:** 로컬 폴더의 설치 전 검사, 공개 GitHub 저장소 경로의 고정 커밋 검사, 프로젝트 설치본과 출처 확인, 전역 설치본 확인과 명시 요청한 Windows 실행 흔적 확인이다. 이름 검색·설치 요청·코드 리뷰·버전 설명은 이 스킬의 일이 아니다.
- **입력과 출력:** 진입점은 표준입력의 JSON 요청 하나(최대 64 KiB)를 받아 표준출력에 JSON 하나를 쓴다. 요청 형식, 판정(`avoid`·`hold`·`review`·`no-indicator`)과 종료 코드는 [스킬 지침](../.agents/skills/skill-audit/SKILL.md)이 소유한다.
- **첫 실행 전 신뢰:** 검사기는 실행 코드이므로 설치 폴더의 링크·재분석 지점·하드 링크를 확인하고 7개 파일의 지문을 신뢰한 공개 커밋의 `skills/build.json` 기록과 대조하는 절차를 [설치 안내](skills-installation.md)에 둔다. 대조할 수 없거나 출처가 의심되면 그 사본으로 실행하지 않는다. 진입점은 모듈을 불러오기 직전에 폴더가 자신을 로드한 그 폴더인지(아니면 안의 파일을 읽지 않음), 모듈이 링크·재분석 지점·하드 링크가 아닌 파일인지, 지문이 로드할 때와 같은지 확인한 뒤에만 불러오며, 직접 실행은 요청을 읽기 전에 실행에 쓴 폴더도 확인한다.
- **공개 교체 검사:** 이 스킬의 파일도 [공개 폴더 검사](#공개-폴더-검사와-승인)를 똑같이 받으며 자기 경로를 건너뛰지 않는다.

## 생성 명령

저장소 root에서 실행한다. 사용자는 설치 전에 Node 빌드를 할 필요가 없으며 아래 명령은 배포 유지보수용이다.

| 명령 | 결과 |
| :--- | :--- |
| `node scripts/build-skills.mjs` | ignored `dist/grill-us-skills`에 public 15개 생성 |
| `node scripts/build-skills.mjs --publish` | 같은 생성 규칙으로 후보를 만들고 [공개 폴더 검사](#공개-폴더-검사와-승인)를 통과하면 tracked `skills/` 교체 |
| `node scripts/build-skills.mjs --publish --approve-audit <id>` | 검토 지적마다 승인 ID를 지정(반복 가능). `--publish`와 함께만 사용 |
| `node scripts/build-skills.mjs --check-published` | 현재 source와 `skills/`의 목록·내용·참조를 읽기만 대조 |

source 정책과 같은 소유 fixture에서 실제 설치·필요한 native 영향 검증을 먼저 통과한 뒤 실제 `skills/`를 publish한다. 기존 catalog/plugin과 전용 생성·검사는 그 이후 정리한다. 소유권·불변성·LF/checkout 검사는 새 배포 suite가 이어받는다.

## 공개 폴더 검사와 승인

목적지가 그 저장소의 `skills/`인 모든 생성(CLI `--publish`, `buildSkills({ outDir })` 직접 호출, 전환 후보의 `skills/`)은 교체 전에 공통 보안 검사를 통과해야 한다. 검사기는 빌드 도구 옆 개발 원본 `.agents/skills/skill-audit/references`의 것만 불러오고, `repoRoot`나 생성 중인 파일은 실행하지 않는다. 기본 `dist` 생성과 `--check-published`는 이 검사를 실행하지 않는다.

1. 임시 폴더에 소유 표식과 `build.json`을 포함한 전체 후보를 쓰고 기존 검증을 거친 뒤, 파일 목록과 지문이 메모리의 기대값과 같은지 확인한다.
2. 후보 전체를 검사하고 승인을 대조한 다음 기존 공개본의 소유를 다시 확인한다.
3. 첫 rename 직전에 후보가 검사한 바이트 그대로인지 다시 확인한 뒤에만 백업과 교체를 진행한다.

| 후보 상태 | 승인 값 | 결과 |
| :--- | :--- | :--- |
| 위험 지적, 검사 실패·미완료(누락·링크·한도), 바이트 변경 | 어떤 값도 무효 | 중단하고 관측한 사유를 함께 표시 |
| 검토 지적 | 누락·옛 값·다른 파일·추가 값 | 중단하고 지적 위치와 승인 ID 표시 |
| 검토 지적 | 모든 지적과 정확히 일치 | 그 후보만 교체 |
| 지적 없음 | 없음 | 교체 |
| 지적 없음 | 남은 값 | 잘못된 승인으로 중단 |

중단하면 기존 공개본을 옮기거나 바꾸지 않고, 공개본이 없었으면 만들지 않는다. 남은 임시 폴더는 [오류와 교체](#오류와-교체)의 규칙으로 정리한다.

승인 ID는 `JSON.stringify([1, rulesVersion, digest, path, sha256, ruleId, line])`의 UTF-8 바이트에 대한 소문자 64자리 SHA-256이다. `digest`는 후보 전체의 지문, `path`는 후보 상대 경로, `sha256`은 해당 파일의 원시 바이트 해시, `line`은 1부터 센 줄 또는 `null`이다. 경로나 파일 해시가 없는 지적은 승인할 수 없다. 후보나 규칙 버전이 바뀌면 이전 ID는 맞지 않는다. 다른 스킬의 references에 사본으로 실리는 문서의 지적은 사본 파일마다 따로 승인해야 한다.

승인 ID는 대상을 대조하는 값이며 그 자체가 사용자 동의는 아니다. 첫 실행은 규칙 버전, 상대 경로와 파일 SHA-256, 규칙 ID, 위치, 고정 사유, 승인 ID를 보여 주고 중단한다. 사람이 내용을 확인한 항목만 다시 실행할 때 지정한다. 중복 없는 ID만 받으며 저장하는 허용 목록이나 일괄 승인은 없고, 스킬의 metadata에서 승인을 읽지 않는다.

프로그램 호출은 `buildSkills({ auditApprovals })`(기본 `[]`)로 전달한다. 거절은 `SkillPublishError`이고 `category`(`danger`·`incomplete`·`changed`·`approval`)와 `rulesVersion`·`digest`·`findings`·`gaps`를 담으며 파일 원문은 담지 않는다. CLI는 같은 항목을 출력하고 exit 1로 끝난다.

검사는 알려진 지표와 정해진 행동 패턴만 판단하며 통과가 안전 보증은 아니다. 같은 권한의 다른 프로세스가 마지막 확인과 rename 사이에 파일을 바꾸는 경우까지 원자적으로 막지는 않는다.

## 오류와 교체

정상 exit는 0, 잘못된 인수·입력·참조·경로, missing/stale/변조/알 수 없는 출력 또는 [공개 폴더 검사](#공개-폴더-검사와-승인) 거절은 exit 1이다. 검사 모드는 파일을 수정하거나 자동 복구하지 않는다. 실제 저장소 출력은 두 지정 경로만 허용하고 테스트는 표식 있는 소유 임시 root에서만 수행한다.

생성기는 입력의 경로 component를 검사하고 symlink/junction을 따라가지 않는다. 임시 출력에 생성·검증한 뒤 소유 표식·실제 목록·파일 SHA와 일치하는 기존 출력만 교체한다. 사용자 추가 파일·빈 디렉터리·수동 변경은 보존하고 오류로 보고한다. 실패 시 기존 정상 출력과 원본을 유지한다. 실패한 실행의 임시 폴더는 남은 파일과 폴더가 모두 이번 실행이 만든 바이트와 같을 때만 지운다. 바뀌었거나 알 수 없는 항목이 있으면 소유 표식과 `build.json`이 함께 맞춰져 있어도 폴더를 남기고 경로를 알린다.

`build.json`은 formatVersion 1, generator, sourceSnapshot(path→SHA256), files(path/sha256 목록)를 기록한다. 자기 hash의 순환을 피하도록 소유 표식을 별도로 두고 실제 출력·build 목록과 함께 대조한다.

## 검증 경계

생성기 검증은 정확한 이름·개별 필수 문서·지원 anchor·입력/소유권 오류·불변성과 기존 배포 회귀를 다룬다. 공개 폴더 검사의 위험·미완료·승인·변경·복구는 격리한 fixture 저장소에서만 확인하고 실제 `skills/`에는 시험 쓰기를 하지 않는다. `tests/worktree-flow.test.mjs`는 `prj-memory-plan`·`prj-memory-intake`·`prj-memory-execute`·`prj-memory-review`·`prj-memory-explain`·`prj-memory-tidy`를 각각 따로 복사해 묶음 안의 링크와 `worktrees.mjs` 실행을 확인하고, 그 사본으로 제안부터 정리까지 진행한다. 두 호스트가 여는 실제 세션은 이 시험의 대상이 아니다. 실제 설치기의 발견·링크/복사·두 호스트 호출·업데이트·공개 GitHub 주소 설치는 별도 근거가 필요하다. 기존 plugin 설치를 새 경로 성공으로 재사용하지 않는다.

## 최종 전환 전 후보 준비

`node scripts/prepare-skills-cutover.mjs`는 새 소유 OS temp root에 전환 후보를 생성하고 JSON으로 경로를 반환한다. 실제 source·metadata·catalog·기존 plugin은 변경하지 않는다. `--check <candidate-root>`는 원 입력/도구 SHA·후보 목록/내용·public freshness와 참조를 읽기만 확인한다. 정상0, missing/stale/변조·알 수 없는 항목/빈 디렉터리·경로 링크는1이며 자동 복구하지 않는다.

후보에는 allowlist의 source 문서와 metadata, 내부 CodeBurn SKILL만 복사한다. 후보의 개발 source와 CodeBurn는 internal=true이며 public 15개는 숨김 표시를 제거한다. 후보의 project-profile은 최종 배포 계약으로 정렬한다. 후보의 `skills/`는 기존 생성기로 만들며 [공개 폴더 검사](#공개-폴더-검사와-승인)가 적용된다. 이 준비 명령에는 승인 옵션이 없어 검토 지적이 있으면 실패한다. legacy catalog/plugin·CodeBurn runtime·사용자 기록은 포함하지 않는다. `.git` metadata는 clone 검증을 위해 후보 내용 비교에서 제외한다.

입력은 실제 개발 저장소 또는 표식 있는 OS temp test source만 허용한다. 기존 생성기의 `readSkillInputs(repository)` 검증과 allowlist를 재사용한다. 반환은 `documents: Map<string,string>` 및 `sourceSnapshot: Record<relativePath,SHA256>`이며 원본을 수정하지 않는다. 준비 명령은 임의 출력/적용/삭제 옵션을 제공하지 않는다.

사용자 안내는 [설치 안내](skills-installation.md)에 둔다. 준비 명령은 실제 저장소를 적용/삭제하지 않고 최종 전환 이후에도 독립 후보 검증에 사용한다. 기존 plugin의 당시 호환성 보고는 보존한다. 공개 push·원격 재설치·개인 설치 전환은 별도 사용자 작업이다.
