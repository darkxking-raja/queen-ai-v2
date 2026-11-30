-- Run this once in Supabase: SQL Editor > New query > paste > Run

create table if not exists chats (
  id uuid primary key default gen_random_uuid(),
  visitor_id text not null,
  title text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists chats_visitor_idx on chats (visitor_id, updated_at desc);
create index if not exists chats_updated_idx on chats (updated_at);

create table if not exists messages (
  id bigint generated always as identity primary key,
  chat_id uuid not null references chats (id) on delete cascade,
  role text not null check (role in ('user', 'assistant', 'owner')),
  content text not null default '',
  media jsonb,
  created_at timestamptz not null default now()
);
create index if not exists messages_chat_idx on messages (chat_id, id);

-- Lock the tables: only your server (using the secret key) can read or write them.
alter table chats enable row level security;
alter table messages enable row level security;

-- Private storage bucket for files the owner sends.
insert into storage.buckets (id, name, public)
values ('owner-files', 'owner-files', false)
on conflict (id) do nothing;
