-- A third kind of publication target: one ingress pool of the gateway, which
-- takes the routes of APIs of IDP, a whole set per application (ADR-0010). It
-- shares the slots, the history, the access blocks, the gateway key, what
-- Fabric knows of the pool and the queue with gateway route targets. No row
-- of a gateway route target changes its meaning.
--
-- A build before this one does not know the kind, so ingress targets are
-- registered once every process runs a build that does.
ALTER TABLE publication.target
    DROP CONSTRAINT target_kind_check,
    ADD CONSTRAINT target_kind_check CHECK (kind IN ('PORTAL', 'GATEWAY_ROUTE', 'GATEWAY_INGRESS')),
    ADD CONSTRAINT target_id_kind UNIQUE (target_id, kind),
    ADD CONSTRAINT target_id_environment UNIQUE (target_id, environment);

-- What both kinds of gateway target have stays; what is of the catalog of an
-- egress provider is of a gateway route target alone. One endpoint of the
-- worker's configuration serves one target of either kind.
ALTER TABLE publication.gateway_target
    ADD COLUMN kind text NOT NULL DEFAULT 'GATEWAY_ROUTE' CHECK (kind IN ('GATEWAY_ROUTE', 'GATEWAY_INGRESS')),
    ADD COLUMN public_base_url text CHECK (char_length(public_base_url) <= 200
        AND public_base_url ~ '^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?(/[A-Za-z0-9._~-]+)*$'),
    ALTER COLUMN provider_id DROP NOT NULL,
    ALTER COLUMN api_asset_id DROP NOT NULL,
    ALTER COLUMN credential_binding_ref DROP NOT NULL,
    ALTER COLUMN upstream_hostname DROP NOT NULL,
    ALTER COLUMN upstream_port DROP NOT NULL,
    ALTER COLUMN upstream_tls DROP NOT NULL,
    ADD CONSTRAINT gateway_target_of_kind FOREIGN KEY (target_id, kind) REFERENCES publication.target (target_id, kind),
    DROP CONSTRAINT gateway_target_gateway_pool_check,
    DROP CONSTRAINT gateway_target_pool_environment,
    ADD CONSTRAINT gateway_target_gateway_pool_check CHECK (char_length(gateway_pool) <= 64 AND gateway_pool ~ CASE kind
        WHEN 'GATEWAY_ROUTE' THEN '^egress-(dev|test|prod)(-[a-z0-9]+)*$'
        ELSE '^ingress-(dev|test|prod)(-[a-z0-9]+)*$' END),
    ADD CONSTRAINT gateway_target_pool_environment
        CHECK (upper(substring(gateway_pool FROM '^(?:egress|ingress)-([a-z]+)')) = gateway_environment),
    ADD CONSTRAINT gateway_target_fields_of_kind CHECK (CASE kind
        WHEN 'GATEWAY_ROUTE' THEN public_base_url IS NULL
            AND num_nulls(provider_id, api_asset_id, credential_binding_ref, upstream_hostname, upstream_port, upstream_tls) = 0
        ELSE num_nonnulls(provider_id, api_asset_id, credential_binding_ref, upstream_hostname, upstream_port, upstream_tls) = 0 END);

-- The applications of an ingress pool as the registered excerpt says them,
-- the API of IDP bound to each, and what the gateway was last read to serve
-- of it. An asset is bound once per environment.
CREATE TABLE publication.ingress_backend (
    target_id uuid NOT NULL REFERENCES publication.gateway_target (target_id),
    target_kind text NOT NULL DEFAULT 'GATEWAY_INGRESS' CHECK (target_kind = 'GATEWAY_INGRESS'),
    environment text NOT NULL,
    backend_key text NOT NULL CHECK (backend_key ~ '^[a-z][a-z0-9-]{1,31}$'),
    position integer NOT NULL CHECK (position >= 1),
    public_hostname text NOT NULL CHECK (char_length(public_hostname) <= 253 AND public_hostname ~ '^([a-z0-9-]+\.)+[a-z]{2,}$'),
    backend_service_ref text NOT NULL CHECK (backend_service_ref ~ '^service:[a-z0-9][a-z0-9._/-]{2,127}$'),
    path_prefixes text[] NOT NULL CHECK (cardinality(path_prefixes) BETWEEN 1 AND 64),
    methods text[] NOT NULL CHECK (methods <@ ARRAY['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']),
    handwritten_routes jsonb NOT NULL CHECK (jsonb_typeof(handwritten_routes) = 'array'),
    api_asset_id uuid,
    serving_source text CHECK (serving_source IN ('HANDWRITTEN', 'FABRIC', 'NONE')),
    serving_release_id uuid,
    serving_route_count integer CHECK (serving_route_count >= 0),
    serving_read_at timestamptz,
    CHECK (num_nulls(serving_source, serving_route_count, serving_read_at) IN (0, 3)),
    CHECK (serving_release_id IS NULL OR serving_source IS NOT DISTINCT FROM 'FABRIC'),
    PRIMARY KEY (target_id, backend_key),
    FOREIGN KEY (target_id, target_kind) REFERENCES publication.target (target_id, kind),
    FOREIGN KEY (target_id, environment) REFERENCES publication.target (target_id, environment)
);

CREATE UNIQUE INDEX ingress_backend_of_asset ON publication.ingress_backend (api_asset_id, environment)
    WHERE api_asset_id IS NOT NULL;

CREATE FUNCTION publication.keep_ingress_backend() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.api_asset_id IS NOT NULL THEN
            RAISE EXCEPTION 'a bound backend does not leave its target';
        END IF;
        RETURN OLD;
    END IF;
    IF (NEW.target_id, NEW.environment, NEW.backend_key) IS DISTINCT FROM (OLD.target_id, OLD.environment, OLD.backend_key) THEN
        RAISE EXCEPTION 'a backend keeps its target and its key';
    END IF;
    RETURN NEW;
END
$$;

CREATE TRIGGER ingress_backend_kept BEFORE UPDATE OR DELETE ON publication.ingress_backend
    FOR EACH ROW EXECUTE FUNCTION publication.keep_ingress_backend();

ALTER TABLE publication.gateway_state
    ADD COLUMN reported_generation bigint CHECK (reported_generation >= 0);

-- A submission to an ingress target is the whole set of routes of an
-- operation: it has no line, and it keeps the routes it was made with. The
-- empty set of a withdrawal is of no release. The backend is named, not
-- referred to: it may leave the excerpt once nothing is bound to it, and the
-- history stays.
ALTER TABLE publication.gateway_submission
    ALTER COLUMN line DROP NOT NULL,
    ALTER COLUMN release_id DROP NOT NULL,
    ALTER COLUMN check_run_id DROP NOT NULL,
    ADD COLUMN backend_key text CHECK (backend_key ~ '^[a-z][a-z0-9-]{1,31}$'),
    ADD COLUMN routes jsonb,
    ADD COLUMN acknowledged_closures jsonb,
    ADD COLUMN problems jsonb,
    ADD COLUMN problem_count integer,
    ADD CONSTRAINT gateway_submission_of_kind CHECK (CASE WHEN line IS NOT NULL
        THEN num_nulls(release_id, check_run_id) = 0
            AND num_nonnulls(backend_key, routes, acknowledged_closures, problems, problem_count) = 0
        ELSE num_nulls(backend_key, routes, acknowledged_closures) = 0 AND num_nulls(release_id, check_run_id) IN (0, 2) END),
    ADD CONSTRAINT gateway_submission_routes CHECK (CASE WHEN jsonb_typeof(routes) = 'array'
        THEN jsonb_array_length(routes) <= 1000 AND (release_id IS NULL) = (jsonb_array_length(routes) = 0)
        ELSE routes IS NULL END),
    ADD CONSTRAINT gateway_submission_closures CHECK (jsonb_typeof(acknowledged_closures) = 'array'),
    ADD CONSTRAINT gateway_submission_problems CHECK (CASE WHEN jsonb_typeof(problems) = 'array'
        THEN problem_count IS NOT NULL AND jsonb_array_length(problems) <= 100 AND problem_count >= jsonb_array_length(problems)
        ELSE problems IS NULL AND problem_count IS NULL END);

CREATE UNIQUE INDEX gateway_submission_of_set ON publication.gateway_submission (operation_id) WHERE line IS NULL;

-- A set goes to an ingress target only; a line is held to the route table,
-- which an ingress target has none of.
CREATE FUNCTION publication.set_to_ingress() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM publication.gateway_target WHERE target_id = NEW.target_id AND kind = 'GATEWAY_INGRESS') THEN
        RAISE EXCEPTION 'a set of routes goes to an ingress target';
    END IF;
    RETURN NEW;
END
$$;

CREATE TRIGGER gateway_submission_set_to_ingress BEFORE INSERT ON publication.gateway_submission
    FOR EACH ROW WHEN (NEW.line IS NULL) EXECUTE FUNCTION publication.set_to_ingress();

CREATE OR REPLACE FUNCTION publication.keep_gateway_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'gateway_target' THEN
        IF NEW.configuration_version <> OLD.configuration_version + 1
           OR (NEW.target_id, NEW.product_id, NEW.kind, NEW.gateway_key, NEW.gateway_pool, NEW.gateway_environment, NEW.provider_id, NEW.api_asset_id)
              IS DISTINCT FROM (OLD.target_id, OLD.product_id, OLD.kind, OLD.gateway_key, OLD.gateway_pool, OLD.gateway_environment, OLD.provider_id, OLD.api_asset_id) THEN
            RAISE EXCEPTION 'a gateway target keeps its gateway and moves its configuration a version at a time';
        END IF;
    ELSIF TG_TABLE_NAME = 'gateway_route' THEN
        IF (NEW.target_id, NEW.line, NEW.operation_id, NEW.method, NEW.intent_id)
           IS DISTINCT FROM (OLD.target_id, OLD.line, OLD.operation_id, OLD.method, OLD.intent_id) THEN
            RAISE EXCEPTION 'a route keeps its line, operation, method and intent';
        END IF;
    ELSIF (NEW.submission_id, NEW.target_id, NEW.slot_id, NEW.operation_id, NEW.line, NEW.release_id, NEW.check_run_id,
           NEW.idempotency_key, NEW.queued_at, NEW.backend_key, NEW.routes, NEW.acknowledged_closures)
          IS DISTINCT FROM (OLD.submission_id, OLD.target_id, OLD.slot_id, OLD.operation_id, OLD.line, OLD.release_id,
           OLD.check_run_id, OLD.idempotency_key, OLD.queued_at, OLD.backend_key, OLD.routes, OLD.acknowledged_closures)
          OR OLD.concluded_at IS NOT NULL THEN
        RAISE EXCEPTION 'a submission keeps what it submits and ends once';
    END IF;
    RETURN NEW;
END
$$;
