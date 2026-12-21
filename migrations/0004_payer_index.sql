-- GET /api/bounties/:id counts how the payer's earlier bounties ended.
CREATE INDEX bounties_payer_status ON bounties (payer, status);
