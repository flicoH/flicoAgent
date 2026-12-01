-- PostgreSQL DDL for flicoAgent Memory System (Short-Term Thread Checkpoint & Cross-Session User Profile)
-- 适用于 PostgreSQL 12+（使用 JSONB 与事务级咨询锁 pg_try_advisory_xact_lock）

CREATE TABLE IF NOT EXISTS flico_ai_memory (
  namespace_key CHAR(64) NOT NULL,
  thread_key CHAR(64) NOT NULL,
  thread_id VARCHAR(256) NOT NULL,
  updated_at BIGINT NOT NULL,
  payload JSONB NOT NULL,
  PRIMARY KEY (namespace_key, thread_key)
);

CREATE INDEX IF NOT EXISTS flico_ai_memory_ns_updated_idx
  ON flico_ai_memory (namespace_key, updated_at DESC);

CREATE TABLE IF NOT EXISTS flico_ai_user_memory_profiles (
  namespace VARCHAR(128) NOT NULL,
  profile_key VARCHAR(128) NOT NULL,
  scope VARCHAR(128) NOT NULL DEFAULT '',
  user_id VARCHAR(128) NOT NULL,
  updated_at BIGINT NOT NULL,
  payload_json JSONB NOT NULL,
  PRIMARY KEY (namespace, profile_key)
);

CREATE INDEX IF NOT EXISTS flico_ai_user_memory_scope_updated_idx
  ON flico_ai_user_memory_profiles (namespace, scope, updated_at DESC);
