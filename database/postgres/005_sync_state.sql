-- One snapshot pipeline per installation. Rerunning this preserves its history.
CREATE TABLE IF NOT EXISTS htap_sync_state (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  state text NOT NULL CHECK (state IN ('never', 'running', 'failed', 'verified')),
  started_at timestamptz,
  verified_snapshot_at timestamptz
);

INSERT INTO htap_sync_state (state) VALUES ('never')
ON CONFLICT (singleton) DO NOTHING;
