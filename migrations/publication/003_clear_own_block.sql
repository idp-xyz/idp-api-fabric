-- Whoever placed an access block may clear it too (CR-0004): a project run
-- by one person could not clear a block it placed. A block is still cleared
-- once, and clearing it still sets nothing but the clearance. Who may clear
-- stays with the model: a product security reviewer, with a reason, on
-- record (AC-07).
--
-- A build before this one refuses the author as clearer before it writes, so
-- it clears nothing under this schema that it would not have cleared before.
CREATE OR REPLACE FUNCTION publication.clear_block_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.cleared_at IS NOT NULL OR NEW.cleared_at IS NULL
       OR (to_jsonb(NEW) - ARRAY['clear_generation', 'clear_reason', 'cleared_by_issuer', 'cleared_by_subject', 'cleared_at'])
          IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['clear_generation', 'clear_reason', 'cleared_by_issuer', 'cleared_by_subject', 'cleared_at']) THEN
        RAISE EXCEPTION 'an access block is cleared once';
    END IF;
    RETURN NEW;
END
$$;
