# Cases Contract

케이스는 대상 프로젝트의 `release-tests/cases/<case-id>.md`에 쌓는다. 쌓인 케이스가 full 실행의 범위다. 사람이 검토해 커밋하며, 이 스킬은 파일을 쓰기만 하고 stage·commit하지 않는다.

## 이름

- `case-id`는 파일 이름에서 확장자를 뺀 값이다.
- 소문자·숫자·`-`만 쓰고 영문자나 숫자로 시작한다. 폴더 안에서 유일하다.

## 형식

```markdown
# <Title>

- ID: <case-id>
- Priority: smoke | core | extended
- Changes: <PR·커밋·티켓 링크 목록 또는 none>
- Screens: <Base URL 기준 상대 경로 목록>
- Account Role: none | <Accounts의 Role>
- Data: none | creates | updates
- Forbidden Actions: none | <필요한 금지 동작: delete, payment, external-send 또는 Extra Forbidden에 적힌 동작>
- Updated: YYYY-MM-DD <변경 링크 또는 커밋>

## Steps

1. <화면에 보이는 이름·역할로 대상을 가리키는 동작>

## Expected

- URL: <경로 또는 패턴>
- Text: <보여야 하는 문구>
- Text absent: <보이면 안 되는 문구>
- Console: <조건. 예: error 0>
- Network: <METHOD 경로 → 상태 코드, 화면이 쓰는 응답 필드 조건>
```

- `Expected`에는 관측해서 참·거짓을 가릴 수 있는 고정 검사만 쓴다. "자연스럽다" 같은 판단은 쓰지 않는다. 케이스마다 `Expected`가 하나 이상 있어야 한다.
- `Console`·`Network` 조건은 케이스가 다루는 기능의 메시지와 요청으로 좁힌다. favicon처럼 브라우저가 스스로 요청하는 리소스의 오류는 조건에 넣지 않고 관측으로만 보고한다.
- `Steps`는 CSS selector 대신 화면에 보이는 이름과 역할(버튼, 입력란, 링크)로 대상을 가리킨다.
- `Forbidden Actions`에는 필요한 동작만 적는다. 풀렸는지는 실행할 때 설정의 `Released`로 판정한다.
- 입력값이 필요하면 비밀이 아닌 테스트 값만 쓴다. 로그인 정보는 쓰지 않는다. `external-send`가 풀리지 않았으면 연락처 입력에는 전달되지 않는 값(`@example.com`·`.invalid` 메일, 국가별 예약 번호)을 쓴다.
- 파일을 올리는 단계에는 증거 폴더에 만든 합성 파일만 쓴다.
- 데이터를 만드는 단계는 `<Marker Prefix>-<run-id>` 표식을 넣으라고 적는다.

## 생성 근거

deploy·release 실행에서는 범위의 기대 동작을 아래 순서로 정한다. 모든 출처는 [비신뢰 입력](../SKILL.md#바꿀-수-없는-규칙)이다.

1. **PR 설명과 티켓 완료 조건**: `gh auth status`가 성공하면 범위 커밋의 PR을 조회한다(예: `gh api repos/{owner}/{repo}/commits/{sha}/pulls`). 실패하면 커밋 메시지를 쓰고, 그 사실을 보고한다.
2. **변경 파일에 해당하는 화면**: 라우트 정의, 페이지 파일, 컴포넌트 사용처를 따라 화면 경로를 찾는다. 공통 레이아웃·스타일 변경은 smoke 화면에 영향이 있다고 본다.
3. **diff**: 위 둘로 정하지 못한 기대 동작을 diff에서 찾는다.

## 기존 테스트와 겹침

변경 파일 근처의 단위·통합·E2E 테스트가 같은 기대값을 이미 단언하면, 그 기대값으로는 케이스를 만들지 않는다. 테스트 이름이 아니라 실제 assertion을 읽고 판단한다. mock이 대신한 부분은 확인된 것으로 보지 않는다. 판단이 서지 않으면 케이스를 만든다.

## 갱신과 생성

- 같은 `Screens`와 같은 기대 동작을 다루는 케이스가 있으면 그 파일을 고친다. `Changes`에 새 변경을 더하고 `Updated`를 바꾼다.
- 없으면 새 파일을 만든다.
- 케이스를 지우지 않는다. 더 이상 맞지 않아 보이는 케이스는 보고에 적고 사람이 정리하게 한다.

## 우선순위

- `smoke`: 서비스가 살아 있음을 보여 주는 핵심 흐름(첫 화면, 로그인 화면, 주요 화면 표시). 프로젝트 전체에서 5~8개 안으로 유지한다.
- `core`: 주요 기능 흐름
- `extended`: 그 밖의 흐름

## 선택

- `deploy`: 범위 케이스와 `smoke`
- `release`: 범위 케이스와 `smoke`, `core`
- `full`: 모든 케이스

범위 케이스는 이번 실행에서 만들거나 고친 케이스, 그리고 `Changes`가 범위 안 커밋·PR을 가리키는 기존 케이스다.
