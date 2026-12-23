-- The index of the search by operation and field (ADR-0014 §3). It is derived
-- from the immutable source of a revision and nothing else: deleting a row of
-- search_revision drops the index of that revision, and the next search that
-- may read it builds it again. A build before this one records revisions
-- without an index; they are indexed the same way.
CREATE TABLE contractregistry.search_revision (
    revision_id uuid        PRIMARY KEY REFERENCES contractregistry.contract_revision (revision_id),
    product_id  uuid        NOT NULL,
    built_at    timestamptz NOT NULL
);

-- keys, tag_text, names and texts are the lower-case text a search compares:
-- one entry a line, between line breaks.
CREATE TABLE contractregistry.search_operation (
    revision_id  uuid    NOT NULL REFERENCES contractregistry.search_revision (revision_id) ON DELETE CASCADE,
    ordinal      integer NOT NULL,
    method       text    NOT NULL,
    path         text    NOT NULL,
    operation_id text    NOT NULL,
    summary      text    NOT NULL,
    tags         text[]  NOT NULL,
    keys         text    NOT NULL,
    tag_text     text    NOT NULL,
    names        text    NOT NULL,
    texts        text    NOT NULL,
    fields       jsonb   NOT NULL,
    PRIMARY KEY (revision_id, ordinal)
);
