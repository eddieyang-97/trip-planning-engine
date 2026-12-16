-- Expenses and repayments share the existing append-only ledger revision.
-- expense_id is the existing stable entry ID, including for repayment events.
alter table trip_expense_events
  add column entry_type text not null default 'expense' check (entry_type in ('expense','repayment')),
  alter column amount_minor drop not null,
  add column repayment_amount_minor bigint,
  add constraint trip_expense_events_entry_amount check (
    (entry_type = 'expense' and amount_minor is not null and repayment_amount_minor is null)
    or (entry_type = 'repayment' and amount_minor is null and repayment_amount_minor is not null
      and repayment_amount_minor between 1 and 50000000000)
  );

create index trip_expense_events_type_current
  on trip_expense_events(trip_id,entry_type,expense_id,revision desc);
