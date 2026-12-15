-- Expenses and repayments share the existing append-only ledger revision.
-- expense_id is the existing stable entry ID, including for repayment events.
alter table trip_expense_events
  add column entry_type text not null default 'expense' check (entry_type in ('expense','repayment'));

create index trip_expense_events_type_current
  on trip_expense_events(trip_id,entry_type,expense_id,revision desc);
