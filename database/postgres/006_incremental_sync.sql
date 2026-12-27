BEGIN;

ALTER TABLE htap_sync_state ADD COLUMN IF NOT EXISTS published_uuid uuid;

-- Append, never coalesce in a writer. A second edit of the same order during
-- a refresh must survive acknowledgement of the first edit. Both IDs NULL
-- denotes a TRUNCATE, which requires a full rebuild.
CREATE TABLE IF NOT EXISTS htap_sync_changes (
  order_id bigint,
  product_id bigint,
  queued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (order_id IS NULL OR product_id IS NULL)
);
CREATE INDEX IF NOT EXISTS htap_changes_by_time ON htap_sync_changes (queued_at);

CREATE OR REPLACE FUNCTION htap_capture_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    INSERT INTO htap_sync_changes DEFAULT VALUES;
  ELSIF TG_TABLE_NAME = 'products' THEN
    IF OLD.category IS DISTINCT FROM NEW.category THEN
      INSERT INTO htap_sync_changes (product_id) VALUES (NEW.id);
    END IF;
  ELSIF TG_TABLE_NAME = 'orders' THEN
    IF TG_OP <> 'INSERT' THEN
      INSERT INTO htap_sync_changes (order_id) VALUES (OLD.id);
    END IF;
    IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND OLD.id <> NEW.id) THEN
      INSERT INTO htap_sync_changes (order_id) VALUES (NEW.id);
    END IF;
  ELSE
    IF TG_OP <> 'INSERT' THEN
      INSERT INTO htap_sync_changes (order_id) VALUES (OLD.order_id);
    END IF;
    IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND OLD.order_id <> NEW.order_id) THEN
      INSERT INTO htap_sync_changes (order_id) VALUES (NEW.order_id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER htap_orders_change
  AFTER INSERT OR UPDATE OR DELETE ON orders
  FOR EACH ROW EXECUTE FUNCTION htap_capture_change();
CREATE OR REPLACE TRIGGER htap_items_change
  AFTER INSERT OR UPDATE OR DELETE ON order_items
  FOR EACH ROW EXECUTE FUNCTION htap_capture_change();
CREATE OR REPLACE TRIGGER htap_category_change
  AFTER UPDATE OF category ON products
  FOR EACH ROW EXECUTE FUNCTION htap_capture_change();
CREATE OR REPLACE TRIGGER htap_orders_reset AFTER TRUNCATE ON orders
  FOR EACH STATEMENT EXECUTE FUNCTION htap_capture_change();
CREATE OR REPLACE TRIGGER htap_items_reset AFTER TRUNCATE ON order_items
  FOR EACH STATEMENT EXECUTE FUNCTION htap_capture_change();

COMMIT;
