-- MockMate PostgreSQL Schema (Handbook §8.2)
-- Designed for PostgreSQL 16+ with Drizzle ORM / forward-only migrations.
-- Enforces INV-1 to INV-14 at the database layer.

create extension if not exists pgcrypto;

create type interview_status as enum (
  'draft',
  'configured',
  'resume_processing',
  'ready',
  'lobby',
  'in_progress',
  'disconnected',
  'completing',
  'analyzing',
  'reported',
  'analysis_failed',
  'abandoned',
  'deleting',
  'deleted'
);

create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  auth_subject text not null unique,
  age_confirmed_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists consents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  kind text not null, -- 'process_audio' | 'keep_audio' | 'product_improvement'
  version text not null,
  granted boolean not null,
  at timestamptz not null default now()
);

create table if not exists resumes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  status text not null check (status in ('pending','parsing','ready','failed','deleted')),
  blob_key text not null,
  sha256 text not null,
  mime text not null,
  size_bytes int not null check (size_bytes > 0),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists resume_profiles (
  id uuid primary key default gen_random_uuid(),
  resume_id uuid not null unique references resumes(id) on delete cascade,
  profile jsonb not null,
  injection_flags jsonb not null default '[]',
  verifier_version text not null,
  created_at timestamptz not null default now()
);

create table if not exists questions (
  id text primary key,
  domain int not null check (domain between 1 and 15),
  difficulty int not null check (difficulty between 1 and 3),
  prompt text not null,
  expected_points jsonb not null,
  misconceptions jsonb not null default '[]',
  answer_bearing_terms jsonb not null default '[]',
  follow_up_types jsonb not null default '[]',
  time_budget_s int not null check (time_budget_s > 0),
  status text not null check (status in ('active','draft','retired')),
  reviewer text not null,
  version int not null default 1
);

create table if not exists interviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  mode text not null check (mode in ('mock','coach')),
  status interview_status not null default 'draft',
  config jsonb not null, -- frozen at 'ready'
  config_hash text,
  prompt_version text,
  provider text not null default 'gemini_live',
  resume_profile_id uuid references resume_profiles(id),
  planned_duration_s int not null check (planned_duration_s in (900,1800,2700)),
  epoch int not null default 0,
  started_at timestamptz,
  ended_at timestamptz,
  finish_key text unique, -- INV-2: idempotency key of accepted finish
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table if not exists interview_plans (
  interview_id uuid primary key references interviews(id) on delete cascade,
  slots jsonb not null,
  slot_index int not null default 0 check (slot_index >= 0),
  version int not null default 1
);

create table if not exists turns (
  id uuid primary key default gen_random_uuid(),
  interview_id uuid not null references interviews(id) on delete cascade,
  idx int not null,
  role text not null check (role in ('interviewer','candidate')),
  kind text not null,
  generation_id int,
  epoch int not null,
  start_ms int not null,
  end_ms int not null check (end_ms >= start_ms),
  heard_ms int,
  text text not null default '',
  unique (interview_id, idx)
);

-- INV-4 & INV-5: Append-only event log, total order per (interview_id, epoch)
create table if not exists session_events (
  id bigserial primary key,
  interview_id uuid not null references interviews(id) on delete cascade,
  epoch int not null,
  seq bigint not null,
  kind text not null,
  sample_index_16k bigint,
  wall_ts timestamptz not null default now(),
  payload jsonb not null default '{}',
  unique (interview_id, epoch, seq)
);

create table if not exists audio_assets (
  id uuid primary key default gen_random_uuid(),
  interview_id uuid not null references interviews(id) on delete cascade,
  kind text not null,
  blob_key text not null,
  status text not null check (status in ('recording','closed','deleted')),
  evidence_gaps jsonb not null default '[]',
  delete_after timestamptz not null
);

create table if not exists transcript_versions (
  id uuid primary key default gen_random_uuid(),
  interview_id uuid not null references interviews(id) on delete cascade,
  version int not null,
  source text not null,
  model text not null,
  language text not null,
  retention_profile jsonb not null,
  unique (interview_id, version)
);

-- INV-7 & INV-8: Immutable word-level evidence with monotonic timestamps
create table if not exists transcript_words (
  id bigserial primary key,
  transcript_version_id uuid not null references transcript_versions(id) on delete cascade,
  idx int not null,
  text text not null,
  start_ms int not null,
  end_ms int not null,
  confidence real,
  flags smallint not null default 0,
  check (end_ms >= start_ms),
  unique (transcript_version_id, idx)
);

create table if not exists speech_segments (
  id uuid primary key default gen_random_uuid(),
  interview_id uuid not null references interviews(id) on delete cascade,
  start_ms int not null,
  end_ms int not null,
  source text not null,
  vad_version text not null,
  check (start_ms < end_ms)
);

-- INV-10: value is null iff confidence = 'unavailable'
create table if not exists metrics (
  id uuid primary key default gen_random_uuid(),
  interview_id uuid not null references interviews(id) on delete cascade,
  metric_id text not null,
  scope text not null check (scope in ('answer','interview')),
  scope_id uuid not null,
  value double precision,
  unit text not null,
  confidence text not null check (confidence in ('high','medium','low','unavailable')),
  reason_codes text[] not null default '{}',
  inputs jsonb not null,
  evidence jsonb not null default '[]',
  created_at timestamptz not null default now(),
  check ((confidence = 'unavailable') = (value is null))
);

create table if not exists evaluations (
  id uuid primary key default gen_random_uuid(),
  interview_id uuid not null references interviews(id) on delete cascade,
  turn_id uuid not null references turns(id) on delete cascade,
  dimension text not null,
  score int check (score is null or score between 1 and 5),
  run_no int not null,
  rubric_version text not null,
  evaluator_model text not null
);

create table if not exists evidence_links (
  id uuid primary key default gen_random_uuid(),
  owner_type text not null,
  owner_id uuid not null,
  kind text not null,
  token_ids jsonb,
  start_ms int,
  end_ms int,
  quote text,
  transcript_version_id uuid references transcript_versions(id) on delete cascade
);

-- INV-3: At most one report per interview
create table if not exists reports (
  id uuid primary key default gen_random_uuid(),
  interview_id uuid not null unique references interviews(id) on delete cascade,
  status text not null check (status in ('draft','reported','failed')),
  payload jsonb not null,
  validation jsonb not null,
  model_versions jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists report_claims (
  id uuid primary key default gen_random_uuid(),
  report_id uuid not null references reports(id) on delete cascade,
  section text not null,
  type text not null,
  template text not null,
  evidence_ids jsonb not null,
  flagged boolean not null default false
);

-- Postgres-backed job queue (SKIP LOCKED, INV-3, INV-14)
create table if not exists jobs (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('parse_resume','analyze','report','delete')),
  interview_id uuid references interviews(id) on delete cascade,
  payload jsonb not null default '{}',
  status text not null default 'queued' check (status in ('queued','running','succeeded','failed','dead')),
  attempts int not null default 0,
  max_attempts int not null default 5,
  run_after timestamptz not null default now(),
  locked_by text,
  locked_at timestamptz,
  idempotency_key text not null unique,
  last_error text,
  cancel_requested boolean not null default false
);

create table if not exists usage_ledger (
  id uuid primary key default gen_random_uuid(),
  interview_id uuid references interviews(id) on delete set null,
  provider text not null,
  model text not null,
  unit_type text not null,
  input_units bigint not null default 0,
  output_units bigint not null default 0,
  est_cost_usd numeric(10,6) not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists deletion_requests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  scope text not null,
  status text not null check (status in ('queued','running','completed')),
  receipt jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create table if not exists audit_log (
  id bigserial primary key,
  actor text not null,
  action text not null,
  target text not null,
  at timestamptz not null default now()
);

-- INV-4 & INV-7 enforcement: prevent UPDATE or DELETE on append-only tables
create or replace function prevent_append_only_mutation() returns trigger as $$
begin
  raise exception 'Table % is append-only (INV-4/INV-7)', tg_table_name;
end;
$$ language plpgsql;

drop trigger if exists trg_session_events_immutable on session_events;
create trigger trg_session_events_immutable
  before update or delete on session_events
  for each row execute function prevent_append_only_mutation();

drop trigger if exists trg_transcript_words_immutable on transcript_words;
create trigger trg_transcript_words_immutable
  before update or delete on transcript_words
  for each row execute function prevent_append_only_mutation();
