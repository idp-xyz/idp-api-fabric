-- An asset is the API of IDP or of an external provider that IDP workloads
-- reach through the egress gateway (ADR-0009 §1). An external provider API
-- names its provider as the gateway does and is an HTTP API. Every asset
-- registered before is IDP's own, and the default says so for them.
--
-- The default stays: a build before this one registers IDP's own assets and
-- names no origin, and keeps registering them on the migrated database. The
-- application role may only add and read assets, so the origin of one never
-- changes. The step grants nothing.
ALTER TABLE apicatalog.api_asset
    ADD COLUMN origin text NOT NULL DEFAULT 'IDP_OWNED'
        CONSTRAINT api_asset_origin_check CHECK (origin IN ('IDP_OWNED', 'EXTERNAL_PROVIDER')),
    ADD COLUMN provider_id text
        CONSTRAINT api_asset_provider_format CHECK (provider_id ~ '^[a-z][a-z0-9-]{1,63}$'),
    ADD CONSTRAINT api_asset_provider_of_origin CHECK ((origin = 'EXTERNAL_PROVIDER') = (provider_id IS NOT NULL)),
    ADD CONSTRAINT api_asset_external_is_http CHECK (origin = 'IDP_OWNED' OR api_kind = 'HTTP');
