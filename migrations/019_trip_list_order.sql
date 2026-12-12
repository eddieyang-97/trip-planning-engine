create table trip_list_preferences (
  user_id uuid primary key,
  revision integer not null default 0 check (revision >= 0)
);

create table trip_list_positions (
  user_id uuid not null references trip_list_preferences(user_id) on delete cascade,
  trip_id uuid not null references trips(id) on delete cascade,
  position integer not null check (position > 0),
  primary key (user_id, trip_id),
  unique (user_id, position)
);
create index trip_list_positions_trip_id_idx on trip_list_positions(trip_id);

alter table trip_list_preferences enable row level security;
alter table trip_list_positions enable row level security;
revoke all on trip_list_preferences, trip_list_positions from public;
do $$ begin
  if exists(select 1 from pg_roles where rolname='anon') then
    revoke all on trip_list_preferences, trip_list_positions from anon;
  end if;
  if exists(select 1 from pg_roles where rolname='authenticated') then
    revoke all on trip_list_preferences, trip_list_positions from authenticated;
  end if;
end $$;
