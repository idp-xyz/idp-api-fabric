-- An asset can be renamed, has a responsible person and a contact, moves
-- through its lifecycle, and can be removed when it was registered by mistake
-- (ADR-0014 §4). Every column added is nullable: a build before this one
-- registers assets without them on the migrated database.
ALTER TABLE apicatalog.api_asset
    ADD COLUMN responsible_issuer  text,
    ADD COLUMN responsible_subject text,
    ADD COLUMN contact             text
        CONSTRAINT api_asset_contact_size CHECK (char_length(contact) BETWEEN 1 AND 200),
    -- What the latest change of the lifecycle said, and who made it.
    ADD COLUMN lifecycle_reason    text
        CONSTRAINT api_asset_reason_size CHECK (char_length(lifecycle_reason) BETWEEN 1 AND 500),
    ADD COLUMN sunset_date         date,
    ADD COLUMN replacement_asset_id uuid,
    -- Who retired the asset confirmed the gateway no longer has its routes.
    ADD COLUMN gateway_routes_removed boolean,
    ADD COLUMN lifecycle_changed_at timestamptz,
    ADD COLUMN lifecycle_changed_by_issuer  text,
    ADD COLUMN lifecycle_changed_by_subject text,
    ADD CONSTRAINT api_asset_responsible_whole
        CHECK ((responsible_issuer IS NULL) = (responsible_subject IS NULL)),
    ADD CONSTRAINT api_asset_changed_by_whole
        CHECK (num_nonnulls(lifecycle_changed_at, lifecycle_changed_by_issuer, lifecycle_changed_by_subject) IN (0, 3)),
    ADD CONSTRAINT api_asset_replaced_by_another CHECK (replacement_asset_id <> api_asset_id);

CREATE INDEX api_asset_replacement
    ON apicatalog.api_asset (product_id, replacement_asset_id) WHERE replacement_asset_id IS NOT NULL;

-- The application role needs UPDATE to change an asset and to lock it, and
-- UPDATE alone would let it rewrite one. What an asset was registered as never
-- changes, and a change takes the next version.
--
-- The role may also remove an asset. Only one without a contract revision is
-- removed, and the revisions are in another context's schema, which nothing
-- here may read (F03 §3.2): the application decides that, holding the row so
-- that no revision is recorded meanwhile.
CREATE FUNCTION apicatalog.api_asset_keeps_its_registration() RETURNS trigger
    LANGUAGE plpgsql AS $$
BEGIN
    IF (NEW.api_asset_id, NEW.product_id, NEW.workspace_id, NEW.asset_key, NEW.api_kind, NEW.origin, NEW.provider_id,
        NEW.created_at, NEW.created_by_issuer, NEW.created_by_subject)
       IS DISTINCT FROM
       (OLD.api_asset_id, OLD.product_id, OLD.workspace_id, OLD.asset_key, OLD.api_kind, OLD.origin, OLD.provider_id,
        OLD.created_at, OLD.created_by_issuer, OLD.created_by_subject)
       OR NEW.aggregate_version <> OLD.aggregate_version + 1
    THEN
        RAISE EXCEPTION 'what an asset was registered as does not change, and a change takes the next version'
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
END
$$;

CREATE TRIGGER api_asset_keeps_its_registration
    BEFORE UPDATE ON apicatalog.api_asset
    FOR EACH ROW EXECUTE FUNCTION apicatalog.api_asset_keeps_its_registration();
