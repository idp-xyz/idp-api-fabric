-- What the gateway was last read to say of an ingress pool (ADR-0015 §1), one
-- row per ingress target: the excerpt with the generation of the pool, and the
-- latest failure to read it. It is shown only and changes nothing registered.
-- A build before this one does not look at the table.
CREATE TABLE publication.ingress_reading (
    target_id uuid PRIMARY KEY,
    target_kind text NOT NULL DEFAULT 'GATEWAY_INGRESS' CHECK (target_kind = 'GATEWAY_INGRESS'),
    description jsonb CHECK (jsonb_typeof(description) = 'object'),
    generation bigint CHECK (generation >= 0),
    read_at timestamptz,
    failure text CHECK (failure IN ('UNSUPPORTED', 'UNREACHABLE', 'INVALID')),
    failed_at timestamptz,
    CHECK (num_nulls(description, generation, read_at) IN (0, 3)),
    CHECK (num_nulls(failure, failed_at) IN (0, 2)),
    CHECK (num_nonnulls(read_at, failed_at) > 0),
    FOREIGN KEY (target_id, target_kind) REFERENCES publication.target (target_id, kind)
);
