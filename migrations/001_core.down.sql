DROP TABLE outbox_messages, inbox_messages, wallet_ledger_entries, wager_transactions, wallets;
DROP FUNCTION check_financial_commit(), check_ledger_chain(), check_transaction_update(), check_wallet_version(), reject_ledger_mutation();
