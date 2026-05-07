-- Add server_port to servers and backfill from query_port when possible.
ALTER TABLE public.servers
  ADD COLUMN IF NOT EXISTS server_port INTEGER;

ALTER TABLE public.servers
  ADD CONSTRAINT servers_server_port_range
  CHECK (server_port IS NULL OR (server_port BETWEEN 1 AND 65535));

UPDATE public.servers
SET server_port = GREATEST(1, query_port - 1)
WHERE server_port IS NULL;

COMMENT ON COLUMN public.servers.server_port IS 'ゲーム接続ポート (通常 query_port - 1)';
