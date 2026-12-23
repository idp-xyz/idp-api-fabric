-- Developer Access owns who uses the APIs (ADR-0014 §5): the applications,
-- their access to an API in an environment, the announcements of an API and
-- who acknowledged them. No table holds a secret, and none is permission to
-- call: that stays with the identity provider and the gateways.
--
-- An application belongs to no product. A grant and an announcement name the
-- product, the asset and the workspace that owns it, which does not change;
-- the other contexts own those, so no foreign key reaches them.
--
-- No statement removes a row. The triggers below hold the columns that may
-- change to those a use case changes.

CREATE TABLE developeraccess.consumer_application (
    consumer_id        uuid        NOT NULL,
    name               text        NOT NULL,
    owner_issuer       text        NOT NULL,
    owner_subject      text        NOT NULL,
    contact            text        NOT NULL,
    description        text        NOT NULL,
    -- The client of the identity provider the application is, or empty. A
    -- reference only.
    client_id          text        NOT NULL,
    aggregate_version  bigint      NOT NULL,
    created_at         timestamptz NOT NULL,
    created_by_issuer  text        NOT NULL,
    created_by_subject text        NOT NULL,
    updated_at         timestamptz NOT NULL,
    updated_by_issuer  text        NOT NULL,
    updated_by_subject text        NOT NULL,
    -- The idempotency key of the registration and the digest of what it asked.
    idempotency_key    text        NOT NULL,
    request_digest     text        NOT NULL,

    CONSTRAINT consumer_application_pkey PRIMARY KEY (consumer_id),
    CONSTRAINT consumer_application_key UNIQUE (created_by_issuer, created_by_subject, idempotency_key),
    CONSTRAINT consumer_application_bounded CHECK (
        char_length(name) BETWEEN 1 AND 120 AND char_length(contact) <= 200
        AND char_length(description) <= 1000 AND char_length(client_id) <= 128)
);
CREATE INDEX consumer_application_registered
    ON developeraccess.consumer_application (created_by_issuer, created_by_subject, created_at, consumer_id);
CREATE INDEX consumer_application_owned
    ON developeraccess.consumer_application (owner_issuer, owner_subject, created_at, consumer_id);

CREATE TABLE developeraccess.access_grant (
    grant_id            uuid        NOT NULL,
    consumer_id         uuid        NOT NULL,
    product_id          uuid        NOT NULL,
    api_asset_id        uuid        NOT NULL,
    workspace_id        uuid        NOT NULL,
    environment         text        NOT NULL,
    status              text        NOT NULL,
    purpose             text        NOT NULL,
    -- A use that existed already, entered by whoever decides for the asset.
    recorded            boolean     NOT NULL,
    aggregate_version   bigint      NOT NULL,
    requested_at        timestamptz NOT NULL,
    requested_by_issuer text        NOT NULL,
    requested_by_subject text       NOT NULL,
    -- The approval, the rejection or the withdrawal.
    decided_at          timestamptz,
    decided_by_issuer   text,
    decided_by_subject  text,
    decision_note       text        NOT NULL DEFAULT '',
    ended_at            timestamptz,
    ended_by_issuer     text,
    ended_by_subject    text,
    end_reason          text        NOT NULL DEFAULT '',

    CONSTRAINT access_grant_pkey PRIMARY KEY (grant_id),
    CONSTRAINT access_grant_consumer FOREIGN KEY (consumer_id)
        REFERENCES developeraccess.consumer_application (consumer_id),
    CONSTRAINT access_grant_environment CHECK (environment IN ('sandbox', 'production')),
    CONSTRAINT access_grant_status CHECK (status IN ('REQUESTED', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'ENDED')),
    CONSTRAINT access_grant_bounded CHECK (
        char_length(purpose) BETWEEN 1 AND 500 AND char_length(decision_note) <= 500 AND char_length(end_reason) <= 500),
    CONSTRAINT access_grant_decided CHECK (
        (status = 'REQUESTED') = (decided_at IS NULL)
        AND (decided_at IS NULL) = (decided_by_issuer IS NULL) AND (decided_at IS NULL) = (decided_by_subject IS NULL)),
    CONSTRAINT access_grant_ended CHECK (
        (status = 'ENDED') = (ended_at IS NOT NULL)
        AND (ended_at IS NULL) = (ended_by_issuer IS NULL) AND (ended_at IS NULL) = (ended_by_subject IS NULL))
);
-- One grant of a consumer, an asset and an environment is open at a time.
CREATE UNIQUE INDEX access_grant_open
    ON developeraccess.access_grant (consumer_id, api_asset_id, environment)
    WHERE status IN ('REQUESTED', 'APPROVED');
CREATE INDEX access_grant_of_asset ON developeraccess.access_grant (api_asset_id, requested_at, grant_id);
CREATE INDEX access_grant_of_consumer ON developeraccess.access_grant (consumer_id, requested_at, grant_id);
CREATE INDEX access_grant_of_product ON developeraccess.access_grant (product_id, consumer_id);
CREATE INDEX access_grant_waiting ON developeraccess.access_grant (product_id, requested_at, grant_id)
    WHERE status = 'REQUESTED';

CREATE FUNCTION developeraccess.grant_moves_forward() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF (to_jsonb(NEW) - ARRAY['status', 'aggregate_version', 'decided_at', 'decided_by_issuer', 'decided_by_subject',
                              'decision_note', 'ended_at', 'ended_by_issuer', 'ended_by_subject', 'end_reason'])
       IS DISTINCT FROM
       (to_jsonb(OLD) - ARRAY['status', 'aggregate_version', 'decided_at', 'decided_by_issuer', 'decided_by_subject',
                              'decision_note', 'ended_at', 'ended_by_issuer', 'ended_by_subject', 'end_reason'])
       OR NEW.aggregate_version <> OLD.aggregate_version + 1
       OR NOT (OLD.status = 'REQUESTED' AND NEW.status IN ('APPROVED', 'REJECTED', 'WITHDRAWN')
               OR OLD.status = 'APPROVED' AND NEW.status = 'ENDED'
                  AND (NEW.decided_at, NEW.decided_by_issuer, NEW.decided_by_subject, NEW.decision_note)
                      IS NOT DISTINCT FROM
                      (OLD.decided_at, OLD.decided_by_issuer, OLD.decided_by_subject, OLD.decision_note))
    THEN
        RAISE EXCEPTION 'an access grant is decided once and ended once'
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER grant_moves_forward BEFORE UPDATE ON developeraccess.access_grant
    FOR EACH ROW EXECUTE FUNCTION developeraccess.grant_moves_forward();

CREATE TABLE developeraccess.announcement (
    announcement_id      uuid        NOT NULL,
    product_id           uuid        NOT NULL,
    api_asset_id         uuid        NOT NULL,
    workspace_id         uuid        NOT NULL,
    kind                 text        NOT NULL,
    title                text        NOT NULL,
    body                 text        NOT NULL,
    effective_on         date,
    -- The last day it is current, or NULL for as long as it is not withdrawn.
    current_until        date,
    published_at         timestamptz NOT NULL,
    published_by_issuer  text        NOT NULL,
    published_by_subject text        NOT NULL,
    withdrawn_at         timestamptz,
    withdrawn_by_issuer  text,
    withdrawn_by_subject text,
    withdrawal_reason    text        NOT NULL DEFAULT '',
    idempotency_key      text        NOT NULL,
    request_digest       text        NOT NULL,

    CONSTRAINT announcement_pkey PRIMARY KEY (announcement_id),
    CONSTRAINT announcement_key UNIQUE (api_asset_id, published_by_issuer, published_by_subject, idempotency_key),
    CONSTRAINT announcement_kind CHECK (kind IN ('CHANGE', 'DEPRECATION', 'RETIREMENT', 'MAINTENANCE')),
    CONSTRAINT announcement_bounded CHECK (
        char_length(title) BETWEEN 1 AND 120 AND char_length(body) BETWEEN 1 AND 4000
        AND char_length(withdrawal_reason) <= 500),
    CONSTRAINT announcement_withdrawn CHECK (
        (withdrawn_at IS NULL) = (withdrawn_by_issuer IS NULL) AND (withdrawn_at IS NULL) = (withdrawn_by_subject IS NULL))
);
CREATE INDEX announcement_of_asset ON developeraccess.announcement (api_asset_id, published_at, announcement_id);

CREATE FUNCTION developeraccess.announcement_is_withdrawn_once() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.withdrawn_at IS NOT NULL OR NEW.withdrawn_at IS NULL
       OR (to_jsonb(NEW) - ARRAY['withdrawn_at', 'withdrawn_by_issuer', 'withdrawn_by_subject', 'withdrawal_reason'])
          IS DISTINCT FROM
          (to_jsonb(OLD) - ARRAY['withdrawn_at', 'withdrawn_by_issuer', 'withdrawn_by_subject', 'withdrawal_reason'])
    THEN
        RAISE EXCEPTION 'an announcement does not change; it is withdrawn once'
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
END
$$;
CREATE TRIGGER announcement_is_withdrawn_once BEFORE UPDATE ON developeraccess.announcement
    FOR EACH ROW EXECUTE FUNCTION developeraccess.announcement_is_withdrawn_once();

CREATE TABLE developeraccess.acknowledgement (
    announcement_id         uuid        NOT NULL,
    consumer_id             uuid        NOT NULL,
    acknowledged_at         timestamptz NOT NULL,
    acknowledged_by_issuer  text        NOT NULL,
    acknowledged_by_subject text        NOT NULL,

    CONSTRAINT acknowledgement_pkey PRIMARY KEY (announcement_id, consumer_id),
    CONSTRAINT acknowledgement_announcement FOREIGN KEY (announcement_id)
        REFERENCES developeraccess.announcement (announcement_id),
    CONSTRAINT acknowledgement_consumer FOREIGN KEY (consumer_id)
        REFERENCES developeraccess.consumer_application (consumer_id)
);
