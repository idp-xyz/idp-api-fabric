-- A publication target is a portal target or a gateway route target
-- (ADR-0009 §3). A gateway route target hands the routes of a release to one
-- gateway-fabric process of the egress gateway; it has no audience, audience
-- configuration or portal. Every target before is a portal target.
--
-- Slots, their compare-and-swap, history and access blocks stay as they are
-- for both kinds. A build before this one reads every target as a portal
-- target, so gateway route targets are registered once every process runs a
-- build that knows them.
ALTER TABLE publication.target
    ADD COLUMN kind text NOT NULL DEFAULT 'PORTAL' CONSTRAINT target_kind_check CHECK (kind IN ('PORTAL', 'GATEWAY_ROUTE')),
    ALTER COLUMN audience_config_id DROP NOT NULL,
    ALTER COLUMN portal_key DROP NOT NULL,
    ALTER COLUMN audience DROP NOT NULL,
    ADD CONSTRAINT target_portal_of_kind CHECK (
        (kind = 'PORTAL') = (audience_config_id IS NOT NULL AND portal_key IS NOT NULL AND audience IS NOT NULL)
        AND (kind = 'PORTAL' OR num_nonnulls(audience_config_id, portal_key, audience) = 0));

-- A resubmission hands the release a slot points at to the gateway again and
-- moves the generation, not the pointer; it says why.
ALTER TABLE publication.operation
    DROP CONSTRAINT operation_action_check,
    ADD CONSTRAINT operation_action_check CHECK (action IN ('ACTIVATE', 'WITHDRAW', 'RESTORE', 'RESUBMIT')),
    ADD CONSTRAINT operation_resubmit_keeps_release CHECK (action <> 'RESUBMIT' OR release_id = previous_release_id);

-- What a gateway route target names of the gateway, copied from the read-only
-- catalog of its gateway-fabric process. The endpoint itself is a key of the
-- worker's deployment configuration: the database names no address. One
-- endpoint serves one target, and the target the routes of one external
-- provider API: its route table is the catalog of the provider, so two assets
-- on it would hand the same routes to the gateway. The pool, its environment,
-- the provider and the asset are the target's for good; the rest follows the
-- catalog, a version at a time.
CREATE TABLE publication.gateway_target (
    target_id uuid PRIMARY KEY,
    product_id uuid NOT NULL,
    gateway_key text NOT NULL UNIQUE CHECK (gateway_key ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
    gateway_pool text NOT NULL CHECK (gateway_pool ~ '^egress-(dev|test|prod)(-[a-z0-9]+)*$' AND char_length(gateway_pool) <= 64),
    gateway_environment text NOT NULL CHECK (gateway_environment IN ('DEV', 'TEST', 'PROD')),
    provider_id text NOT NULL CHECK (provider_id ~ '^[a-z][a-z0-9-]{1,63}$'),
    api_asset_id uuid NOT NULL,
    configuration_version bigint NOT NULL CHECK (configuration_version >= 1),
    credential_binding_ref text NOT NULL CHECK (credential_binding_ref ~ '^gatekeeper:[a-z0-9/_-]+$' AND char_length(credential_binding_ref) <= 160),
    upstream_hostname text NOT NULL CHECK (upstream_hostname ~ '^(?:[a-z0-9-]+\.)+[a-z]{2,}$' OR upstream_hostname ~ '^[a-z][a-z0-9-]{0,62}$'),
    upstream_port integer NOT NULL CHECK (upstream_port BETWEEN 1 AND 65535),
    upstream_tls text NOT NULL CHECK (upstream_tls IN ('VERIFY_REQUIRED', 'PLAIN_HTTP_SANDBOX_EXCEPTION')),
    configured_at timestamptz NOT NULL,
    CONSTRAINT gateway_target_pool_environment CHECK (upper(substring(gateway_pool FROM '^egress-([a-z]+)')) = gateway_environment),
    CONSTRAINT gateway_target_prod_verifies_tls CHECK (gateway_environment <> 'PROD' OR upstream_tls = 'VERIFY_REQUIRED'),
    UNIQUE (product_id, target_id),
    FOREIGN KEY (product_id, target_id) REFERENCES publication.target (product_id, target_id)
);

-- The route table: a line per operation the target publishes as a catalog
-- row of the gateway. A line keeps its number, intent, operation and method;
-- it is never removed, because the gateway cannot withdraw a route.
CREATE TABLE publication.gateway_route (
    target_id uuid NOT NULL REFERENCES publication.gateway_target (target_id),
    line integer NOT NULL CHECK (line BETWEEN 1 AND 64),
    operation_id text NOT NULL CHECK (operation_id ~ '^[a-z][a-z0-9_.-]{2,127}$'),
    method text NOT NULL CHECK (method IN ('GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE')),
    intent_id text NOT NULL CHECK (intent_id ~ '^gwi-[a-z0-9-]{3,64}$'),
    logical_path text NOT NULL CHECK (logical_path ~ '^(/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$' AND char_length(logical_path) <= 512),
    authz_profile text NOT NULL CHECK (char_length(authz_profile) BETWEEN 3 AND 100),
    policy_bundle_ref text NOT NULL CHECK (policy_bundle_ref ~ '^policy:[a-z0-9][a-z0-9._/-]{2,127}$'),
    PRIMARY KEY (target_id, line),
    UNIQUE (target_id, intent_id),
    UNIQUE (target_id, operation_id, method)
);

-- What Fabric knows of the pool behind a target: the generation the gateway
-- holds, as far as Fabric saw it reach ACTIVE, and whether the target sends
-- nothing until someone or the gateway settles it. A worker leases a target
-- to send for it; a lease that ran out is taken over, and the token fences
-- the writes of the one it was taken from.
CREATE TABLE publication.gateway_state (
    target_id uuid PRIMARY KEY REFERENCES publication.gateway_target (target_id),
    known_generation bigint NOT NULL CHECK (known_generation >= 0),
    pause text CHECK (pause IN ('GENERATION_CONFLICT', 'GENERATION_UNCERTAIN', 'IDENTITY_REJECTED')),
    updated_at timestamptz NOT NULL,
    lease_token uuid,
    lease_until timestamptz,
    CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);

-- A submission is a route of a slot operation, for the worker to hand to the
-- gateway under its own idempotency key. It is queued with the operation;
-- its body is made when it is first sent, at the generation known then, and
-- every retry sends the same body. Its status is Fabric's word for how far
-- the handing over went; what the gateway says of the route is the state it
-- read last, in the gateway's own words.
CREATE TABLE publication.gateway_submission (
    submission_id uuid PRIMARY KEY,
    target_id uuid NOT NULL REFERENCES publication.gateway_target (target_id),
    slot_id uuid NOT NULL REFERENCES publication.slot (slot_id),
    operation_id uuid NOT NULL REFERENCES publication.operation (operation_id),
    line integer NOT NULL,
    release_id uuid NOT NULL,
    check_run_id uuid NOT NULL,
    idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{16,128}$'),
    queued_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('PENDING', 'SUBMITTED', 'REJECTED', 'UNSENT_SUPERSEDED', 'STOPPED')),
    body bytea,
    body_digest text CHECK (body_digest ~ '^[0-9a-f]{64}$'),
    expected_generation bigint CHECK (expected_generation >= 0),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at timestamptz NOT NULL,
    last_error text CHECK (char_length(last_error) <= 200),
    gateway_state text CHECK (gateway_state IN ('DRAFT', 'VALIDATED', 'APPROVED', 'STAGED', 'APPLYING', 'OBSERVING',
        'ACTIVE', 'REJECTED', 'CANCELED', 'FAILED', 'PARTIAL', 'UNKNOWN', 'SUPERSEDED', 'WITHDRAW_REQUESTED', 'REVOKING', 'REVOKED')),
    read_at timestamptz,
    concluded_at timestamptz,
    CHECK ((body IS NULL) = (body_digest IS NULL) AND (body IS NULL) = (expected_generation IS NULL)),
    CHECK (status <> 'SUBMITTED' OR body IS NOT NULL),
    CHECK (status = 'SUBMITTED' OR (status = 'PENDING') = (concluded_at IS NULL)),
    UNIQUE (operation_id, line),
    FOREIGN KEY (target_id, line) REFERENCES publication.gateway_route (target_id, line)
);

CREATE INDEX gateway_submission_queue ON publication.gateway_submission (target_id, queued_at, line, submission_id)
    WHERE concluded_at IS NULL;
CREATE INDEX gateway_submission_of_slot ON publication.gateway_submission (slot_id, line, queued_at DESC);

-- Every read of the gateway's status of a submitted route, as it was read.
CREATE TABLE publication.gateway_readback (
    readback_id uuid PRIMARY KEY,
    submission_id uuid NOT NULL REFERENCES publication.gateway_submission (submission_id),
    read_at timestamptz NOT NULL,
    http_status integer NOT NULL CHECK (http_status BETWEEN 100 AND 599),
    gateway_state text,
    release_ref text CHECK (char_length(release_ref) <= 160),
    desired_digest text CHECK (char_length(desired_digest) <= 128),
    observed_digest text CHECK (char_length(observed_digest) <= 128)
);

CREATE INDEX gateway_readback_of_submission ON publication.gateway_readback (submission_id, read_at DESC);

-- The identity of a target's configuration, a route and a submission never
-- changes; a configuration moves a version at a time.
CREATE FUNCTION publication.keep_gateway_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_TABLE_NAME = 'gateway_target' THEN
        IF NEW.configuration_version <> OLD.configuration_version + 1
           OR (NEW.target_id, NEW.product_id, NEW.gateway_key, NEW.gateway_pool, NEW.gateway_environment, NEW.provider_id, NEW.api_asset_id)
              IS DISTINCT FROM (OLD.target_id, OLD.product_id, OLD.gateway_key, OLD.gateway_pool, OLD.gateway_environment, OLD.provider_id, OLD.api_asset_id) THEN
            RAISE EXCEPTION 'a gateway route target keeps its gateway and moves its configuration a version at a time';
        END IF;
    ELSIF TG_TABLE_NAME = 'gateway_route' THEN
        IF (NEW.target_id, NEW.line, NEW.operation_id, NEW.method, NEW.intent_id)
           IS DISTINCT FROM (OLD.target_id, OLD.line, OLD.operation_id, OLD.method, OLD.intent_id) THEN
            RAISE EXCEPTION 'a route keeps its line, operation, method and intent';
        END IF;
    ELSIF (NEW.submission_id, NEW.target_id, NEW.slot_id, NEW.operation_id, NEW.line, NEW.release_id, NEW.check_run_id,
           NEW.idempotency_key, NEW.queued_at)
          IS DISTINCT FROM (OLD.submission_id, OLD.target_id, OLD.slot_id, OLD.operation_id, OLD.line, OLD.release_id,
           OLD.check_run_id, OLD.idempotency_key, OLD.queued_at)
          OR OLD.concluded_at IS NOT NULL THEN
        RAISE EXCEPTION 'a submission keeps what it submits and ends once';
    END IF;
    RETURN NEW;
END
$$;

CREATE TRIGGER gateway_target_keeps_identity BEFORE UPDATE ON publication.gateway_target
    FOR EACH ROW EXECUTE FUNCTION publication.keep_gateway_identity();
CREATE TRIGGER gateway_route_keeps_identity BEFORE UPDATE ON publication.gateway_route
    FOR EACH ROW EXECUTE FUNCTION publication.keep_gateway_identity();
CREATE TRIGGER gateway_submission_keeps_identity BEFORE UPDATE ON publication.gateway_submission
    FOR EACH ROW EXECUTE FUNCTION publication.keep_gateway_identity();
