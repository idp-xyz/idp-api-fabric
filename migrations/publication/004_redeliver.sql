-- A redelivery hands every route of the release a gateway route target points
-- at to the gateway again (ADR-0011 §5). Like a resubmission it moves the
-- generation, not the pointer, and says why. The constraint that holds a
-- resubmission to the release keeps its name and holds a redelivery too.
--
-- A build before this one takes no redelivery and shows one in the history by
-- its word, so going back to it needs no change of the database.
ALTER TABLE publication.operation
    DROP CONSTRAINT operation_action_check,
    DROP CONSTRAINT operation_resubmit_keeps_release,
    ADD CONSTRAINT operation_action_check CHECK (action IN ('ACTIVATE', 'WITHDRAW', 'RESTORE', 'RESUBMIT', 'REDELIVER')),
    ADD CONSTRAINT operation_resubmit_keeps_release CHECK (action NOT IN ('RESUBMIT', 'REDELIVER') OR release_id = previous_release_id);
