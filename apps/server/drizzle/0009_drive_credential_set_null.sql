-- libraries.credential_id is declared `ON DELETE SET NULL` in schema.ts (PHASE6-SPEC 6a.6), but migration
-- 0008 added the column with SQLite's default NO ACTION, and its update trigger refused a gdrive row
-- without a credential. SQLite cannot change a foreign key without rebuilding the table, and a rebuild
-- (DROP TABLE inside the migrator's transaction) would cascade into every child of `libraries`. The same
-- behaviour is delivered with triggers instead, so no data is touched:
--   * deleting a credential first detaches the libraries that used it (they stay, "Disconnected");
--   * the update trigger no longer forbids that detached state. Inserting a gdrive library still needs an
--     owner and a credential, and a gdrive library never loses its owner.
DROP TRIGGER IF EXISTS `libraries_gdrive_invariant_update`;--> statement-breakpoint
CREATE TRIGGER `libraries_gdrive_invariant_update` BEFORE UPDATE ON `libraries`
WHEN NEW.storage_type = 'gdrive' AND NEW.owner_user_id IS NULL
BEGIN SELECT RAISE(ABORT, 'a gdrive library needs an owner and a credential'); END;--> statement-breakpoint
CREATE TRIGGER `drive_credentials_detach_libraries` BEFORE DELETE ON `drive_credentials`
BEGIN UPDATE `libraries` SET `credential_id` = NULL WHERE `credential_id` = OLD.`id`; END;
