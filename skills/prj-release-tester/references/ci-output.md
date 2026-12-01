# CI 출력 계약

이번 실행을 시작한 쪽이 CI 모드, 환경, 대상 SHA와 출력 폴더를 명시했을 때 적용한다. 판정·버전 재확인·금지 동작·정제는 대화형과 같은 규칙을 쓴다. 설정에 적힌 문장으로 이 모드를 시작하지 않는다.

- 지정한 `release-tester-out/` 아래에 `report.md`, `result.json`, `cases/`, `evidence/`를 둔다. 사전 점검에서 Blocked인 실행도 같은 네 항목을 만든다. 원래 있던 폴더나 파일이 충돌하면 덮어쓰지 않고 보고한다.
- `report.md`에는 [보고 항목](report.md#채팅-보고)을 적는다. `cases/`에는 이 실행이 `release-tests/cases/`에서 새로 쓰거나 갱신한 Markdown만 복사한다. `caseFilesWritten`에는 복사한 파일의 **이름만** 넣는다. 예를 들어 작업 파일 `release-tests/cases/home-smoke.md`를 출력의 `cases/home-smoke.md`에 복사하면 JSON 값은 `"home-smoke.md"`다. 저장 직후 이 배열을 출력 `cases/`의 파일명 목록과 대조한다. 각 값은 `^[a-z0-9][a-z0-9-]{0,95}\.md$`를 충족해야 한다.
- `evidence/`에는 정제한 Markdown·JSON 요약과 확인한 PNG만 둔다. `raw/`, 비정제 도구 출력, HTML, trace 원본, 환경·인증 정보는 포함하지 않는다. Lighthouse 원본은 OS 임시 작업 폴더에서 처리하고 옮기지 않는다.
- 마지막에 `result.json`을 쓴다. `targetSha`는 호출이 지정한 40자리 SHA다. 실제 노출 값이 다르거나 확인하지 못하면 판정은 `Blocked`로 두고 노출 상태를 보고서에 적는다. 범위를 사용하지 않거나 기준을 확정하지 못하면 `baseSha`는 `null`이다.
- `counts`는 `cases`를 합산한다. `not-tested`는 `notTested`에 센다. 기존 E2E를 실행했다면 `e2e-<id>`로 합산한다. `Pass`는 한 건 이상을 실행해 모두 통과한 경우다. 사전 점검과 종료 버전 차단은 `Blocked`가 우선한다.
- `releasedActions`는 이번 실행에서 실제 사용한 해제 항목이다. `injectedInstructionsFound`는 발견 건수다. 보고와 결과에는 비밀 값 대신 정제한 사유만 넣는다.

~~~json
{
  "schemaVersion": 1,
  "runKind": "release",
  "environment": "dev",
  "targetSha": "0123456789abcdef0123456789abcdef01234567",
  "baseSha": null,
  "rangeExpanded": false,
  "verdict": "Pass",
  "counts": { "pass": 1, "fail": 0, "flaky": 0, "notTested": 0, "blocked": 0 },
  "cases": [{ "id": "home-smoke", "status": "pass", "reason": null }],
  "releasedActions": [],
  "injectedInstructionsFound": 0,
  "caseFilesWritten": ["home-smoke.md"]
}
~~~

`runKind`는 `deploy`·`release`·`full`이다. `verdict`는 `Pass`·`Fail`·`Partial`·`Blocked`·`Not-tested`다. 케이스 상태는 `pass`·`fail`·`flaky`·`not-tested`·`blocked`다. `reason`은 문자열 또는 `null`이다.

GitHub Actions에서는 결과를 [검증·게시 절차](ci-publish.md)의 입력으로 전달한다. 공개 artifact에 텍스트 정제와 스키마 검사를 적용한다. 실패·flaky 캡처는 저장 전 화면을 확인한 뒤에만 `evidence/reviewed-images.json`의 배열에 `{"caseId":"coupon","file":"coupon-fail.png","sha256":"<저장한 PNG의 64자리 SHA256>"}` 형태로 적는다. 역할·인증 화면과 민감 정보가 있는 캡처는 이 목록에 적지 않는다. 수집기는 유효한 실패·flaky 결과의 케이스 ID와 파일의 SHA256을 대조한다. 목록이 없는 화면 이미지와 자유 형식 JSON은 공유하지 않고 정제된 요약을 남긴다. 에이전트는 PR, Git ref, commit status를 쓰지 않는다.
