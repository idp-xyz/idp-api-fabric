-- A revision is now recorded from up to 1 MiB of source (before: 40 KiB), and
-- the artifact of a release holds that source in base64. The bound is the
-- MaxArtifactBytes of the model. The step grants nothing and rewrites no row;
-- every artifact recorded before is within the new bound.
ALTER TABLE contractregistry.release_artifact
    DROP CONSTRAINT release_artifact_payload_check,
    ADD CONSTRAINT release_artifact_payload_check CHECK (octet_length(payload) BETWEEN 1 AND 1441792);
