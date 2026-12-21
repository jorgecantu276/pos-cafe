begin;

-- Clip transaction IDs are UUIDs. Their case does not distinguish payments.
-- Keep the original constraints for existing callers and enforce equivalent
-- spellings at the database boundary before a second settlement can commit.
create unique index clip_provider_transaction_identity_unique
  on cafe_private.clip_payments(lower(provider_transaction))
  where provider_transaction is not null;

commit;
