-- 방명록. 삭제는 deleted_at 으로만 표시하고(소프트 삭제) 행은 남긴다.
CREATE TABLE guestbook_entries (
  id serial PRIMARY KEY,
  author_name text NOT NULL,
  content text NOT NULL,
  is_secret boolean NOT NULL DEFAULT false,
  -- scrypt$<salt hex>$<hash hex>. PIN 평문은 저장하지 않는다
  pin_hash text NOT NULL,
  ip text NOT NULL,
  user_agent text NOT NULL,
  -- 작성 횟수 제한용 클라이언트 키 (IPv4 그대로, IPv6는 /56 묶음)
  client_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE INDEX guestbook_entries_client_key_created_at_idx ON guestbook_entries (client_key, created_at);
CREATE INDEX guestbook_entries_list_idx ON guestbook_entries (created_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TABLE guestbook_entry_revisions (
  id serial PRIMARY KEY,
  entry_id integer NOT NULL REFERENCES guestbook_entries (id) ON DELETE CASCADE,
  -- 수정 전 값
  author_name text NOT NULL,
  content text NOT NULL,
  is_secret boolean NOT NULL,
  -- 수정을 요청한 쪽
  ip text NOT NULL,
  user_agent text NOT NULL,
  revised_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX guestbook_entry_revisions_entry_id_idx ON guestbook_entry_revisions (entry_id);
