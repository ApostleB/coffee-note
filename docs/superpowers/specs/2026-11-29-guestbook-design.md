# 방명록 기능 설계

## 목표
방문자가 이름·내용·4자리 숫자 비밀번호(PIN)로 글을 남기고, 작성자는 PIN으로 자기 글을 수정하며, 관리자는 삭제(소프트)와 비밀글 열람을 할 수 있는 `/guestbook` 화면을 추가한다.

## 화면
### `GET /guestbook` (site-header에 "방명록" 링크 추가)
- 상단 작성 폼: 이름(trim 후 1~20자), 내용(trim 후 1~1000자), 비밀번호(숫자 4자리), 체크박스 라벨 "관리자만 보기".
- 목록: 최신순(`created_at DESC, id DESC`), 20개씩 `?page=N`. 잘못된 page(숫자가 아니거나 1 미만)는 1로 취급한다. 수정된 글은 "(수정됨)" 표시(`updated_at <> created_at`).
- 본문 출력은 항상 `<%= %>` 이스케이프, 줄바꿈은 CSS `white-space: pre-wrap`.
- 비밀글: 비관리자에게는 "🔒 비밀글입니다" + 이름·작성일만. 뷰 모델 단계(`toEntryView`)에서 `content`를 `null`로 만들어 서버가 본문을 응답에 넣지 않는다. 클라이언트 측 숨김은 쓰지 않는다. 관리자(`isAdmin(req)`)는 본문을 본다.
- 관리자에게는 각 글에 삭제 버튼.
- 모든 사용자에게 각 글에 "수정" 링크(PIN 입력 화면으로 이동).

### 수정 (작성자, PIN 필요)
- `GET /guestbook/:id/edit` → PIN 입력 폼만. 비밀글이어도 본문 노출 없음.
- `POST /guestbook/:id/edit` (pin) → PIN이 맞으면 기존 값이 채워진 수정 폼 렌더(이름·내용·관리자만 보기, pin은 hidden input). 틀리면 403 + PIN 폼.
- `POST /guestbook/:id` (pin + 값) → PIN 재검증 후 **한 트랜잭션**에서 행을 `FOR UPDATE`로 잠그고 수정 전 값을 `guestbook_entry_revisions`에 INSERT, `guestbook_entries`를 UPDATE(`updated_at = now()`) → `/guestbook`으로 303. 검증 오류면 입력값을 유지해 400으로 수정 폼 재렌더(검증을 통과한 PIN은 hidden으로 유지).
- 삭제된 글은 모든 경로에서 404.

### 삭제 (관리자만)
- `POST /admin/guestbook/:id/delete` (`requireAdmin` + `sameOriginOnly`, 기존 adminRouter 안) → `deleted_at = now()` 소프트 삭제, 이미 삭제됐거나 없으면 404 → `/guestbook`으로 303.

## DB: `migrations/004_guestbook.sql`
- `guestbook_entries`: id, author_name, content, is_secret, pin_hash, ip, user_agent, client_key(NOT NULL), created_at, updated_at, deleted_at. 인덱스 `(client_key, created_at)`, 목록용 `(created_at DESC, id DESC) WHERE deleted_at IS NULL`.
- `guestbook_entry_revisions`: id, entry_id(FK, ON DELETE CASCADE), 수정 전 author_name·content·is_secret, 수정 요청의 ip·user_agent, revised_at.

## PIN
- 문자열로만 다룬다. `^\d{4}$` 검증, number 변환 금지("0123" 보존).
- 저장: `node:crypto` scrypt + 16바이트 랜덤 salt → `scrypt$<saltHex>$<hashHex>` (text 컬럼). 비교는 `timingSafeEqual`. 저장값이 형식에 맞지 않으면 불일치로 처리한다.

## ip / user_agent
- ip: `req.ip ?? ''` (app은 trust proxy loopback). user_agent: `User-Agent` 원문을 최대 500자로 자른 값.
- 어떤 화면/응답에도 노출하지 않는다(공개·관리자 모두). 조회 SQL은 ip / user_agent / pin_hash / client_key를 목록에서 SELECT 하지 않는다. PIN 검증용으로만 `pin_hash`를 별도 쿼리로 읽는다.

## 작성 횟수 제한 (DB 기반)
- `client_key = clientKey(req.ip)` (login-guard의 함수 재사용: IPv4 그대로, IPv6는 /56 묶음).
- 같은 client_key로 최근 24시간(롤링) 안에 3개를 썼으면 4번째는 429 ("하루 작성 횟수(3회)를 초과했습니다"). 한도 값은 `src/guestbook.ts`의 상수 `GUESTBOOK_DAILY_LIMIT = 3`, `GUESTBOOK_WINDOW_HOURS = 24` 한 곳에만 둔다.
- 소프트 삭제된 글도 센다.
- 작성 트랜잭션 안에서 `pg_advisory_xact_lock(hashtext(client_key))`로 같은 키를 직렬화한 뒤 COUNT → INSERT.
- 429일 때도 입력값을 유지해 작성 폼을 다시 보여준다(PIN 제외).

## PIN 실패 제한 (메모리)
- `src/guestbook-guard.ts`의 `createPinGuard()`: 키 `(글 id, clientKey)`, 5회 실패 시 10분 차단 → 429(`Retry-After`). 성공 시 기록 초기화. `AppDeps.pinGuard`로 주입해 테스트에서 교체(기존 loginGuard 패턴).
- 차단 확인은 PIN을 받는 두 POST(`/:id/edit`, `/:id`)에서 PIN 비교 전에 한다. 실패 기록은 PIN 불일치일 때만.
- 저장소 크기 상한(10,000)을 둬 오래된 항목부터 버린다.

## 공통
- 공개 POST 모두 `sameOriginOnly`. 응답 `Cache-Control: no-store`(PIN·비밀글 화면).
- 에러 응답은 기존 `HttpError` + 오류 페이지.

## 결정한 애매한 점
- 검증 오류의 필드별 메시지는 작성/수정 폼 상단 목록이 아니라 각 필드 아래에 표시한다.
- 이름·내용의 trim 규칙: 앞뒤 공백 제거(`String.prototype.trim`), 길이는 UTF-16 코드 유닛이 아니라 `[...str].length`(코드포인트) 기준.
- 수정 시 PIN 변경은 지원하지 않는다.
- 수정 폼의 PIN hidden input은 검증 오류 재렌더 때만 유지(이미 PIN을 입력해 통과한 요청이므로).
- 수정 중 글이 삭제되면 업데이트 트랜잭션이 0행을 확인하고 404를 낸다.

## 테스트
위 설계의 각 항목(비밀글 서버 측 숨김, ip/UA 비노출, PIN 수정·revision, 앞자리 0 PIN, 관리자 삭제, PIN 실패 차단, 작성 제한 5종 + 동시성, 검증 오류 재렌더)을 vitest + supertest로 검증한다.
