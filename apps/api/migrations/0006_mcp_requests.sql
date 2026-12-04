-- Browser-created rows have no request key. For agent creates, the key and
-- fingerprint commit in the same INSERT as the record they protect.
ALTER TABLE products ADD COLUMN mcp_request_id TEXT;
ALTER TABLE products ADD COLUMN mcp_input_hash TEXT;
CREATE UNIQUE INDEX products_mcp_request ON products(owner_id, mcp_request_id)
  WHERE mcp_request_id IS NOT NULL;

ALTER TABLE purchases ADD COLUMN mcp_request_id TEXT;
ALTER TABLE purchases ADD COLUMN mcp_input_hash TEXT;
CREATE UNIQUE INDEX purchases_mcp_request ON purchases(owner_id, mcp_request_id)
  WHERE mcp_request_id IS NOT NULL;
CREATE INDEX purchases_owner_latest ON purchases(owner_id, created_at DESC, id);
