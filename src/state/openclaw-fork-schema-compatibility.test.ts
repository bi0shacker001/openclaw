import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { withAgentDatabaseMaintenanceLease } from "./openclaw-agent-db-maintenance-lease.js";
import { ensureOpenClawAgentDatabaseSchema } from "./openclaw-agent-db-schema.js";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import { closeOpenClawStateDatabaseAsync, openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { withStateMigrationBackupForTest } from "./openclaw-state-schema.test-support.js";
import { expectVersion, seedVersion } from "./schema-migration.test-support.js";

// Entirely synthetic, isolated database fixtures: the one-time fork backport
// must accept already-shipped schemas and upgrade official older schemas.
it.each([42, 43])("opens populated state schema %i without losing data", async (version) => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
    const pathname = resolveOpenClawStateSqlitePath(env);
    mkdirSync(path.dirname(pathname), { recursive: true });
    {
      using seed = new DatabaseSync(pathname);
      seed.exec(getOpenClawStatePredecessorSchema(version));
      seed.exec(`PRAGMA user_version = ${version};
        INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
        VALUES ('primary', 'global', ${version}, 1, 1);
        INSERT INTO diagnostic_events VALUES ('synthetic', 'retained', '{"keep":true}', 100, 1);
        INSERT INTO state_leases VALUES ('synthetic', 'lease', 'owner', 10000, 100, '{}', 100, 100);
        INSERT INTO meeting_transcript_sessions
          (session_id,started_at,selector,export_key,session_slug,provider_id,source_json,created_at_ms,updated_at_ms)
          VALUES ('meeting','2026-01-01','selector','export','slug','fixture','{}',1,2);`);
    }
    const options = { env, path: pathname };
    try {
      await withStateMigrationBackupForTest(options, () => openOpenClawStateDatabase(options));
      await closeOpenClawStateDatabaseAsync();
      await withStateMigrationBackupForTest(options, () => openOpenClawStateDatabase(options));
      await closeOpenClawStateDatabaseAsync();
      using db = new DatabaseSync(pathname, { readOnly: true });
      expectVersion(db, 43);
      expect(db.prepare("SELECT * FROM diagnostic_events").get()).toBeDefined();
      expect(db.prepare("SELECT owner FROM state_leases WHERE lease_key = 'lease'").get()).toEqual({
        owner: "owner",
      });
      expect(
        db.prepare("SELECT session_id,selector,source_json FROM meeting_transcript_sessions").get(),
      ).toEqual({ session_id: "meeting", selector: "selector", source_json: "{}" });
      expect(
        db
          .prepare("SELECT name FROM sqlite_schema WHERE name='idx_meeting_transcript_sessions_id'")
          .get(),
      ).toBeUndefined();
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      await closeOpenClawStateDatabaseAsync();
    }
  });
});

it.each([48, 50])("opens populated agent schema %i without losing data", async (version) => {
  await withOpenClawTestState({ scenario: "minimal" }, async ({ env, path: fixturePath }) => {
    const pathname = fixturePath("agent-compat.sqlite");
    {
      using seed = new DatabaseSync(pathname);
      seed.exec(getOpenClawAgentMigrationSchema(version));
      seedVersion(seed, version);
      seed.exec(`
        INSERT INTO cache_entries VALUES ('usage','retained',NULL,X'00ff80',NULL,1);
        INSERT INTO session_nodes(session_key,current_session_id,entry_json,updated_at)
          VALUES ('agent:main:fixture','fixture','{"sessionId":"fixture","updatedAt":2}',2);
        INSERT INTO session_windows(session_id,session_key,created_at,updated_at)
          VALUES ('fixture','agent:main:fixture',1,2);
        INSERT INTO transcript_events(session_id,seq,event_json,created_at)
          VALUES ('fixture',1,'{"type":"message","id":"retained","message":{"role":"assistant","content":"untouched"}}',1);
      `);
      if (version === 50) {
        seed.exec(`
          INSERT INTO transcript_report_runs VALUES ('fixture',1,'existing-run');
          INSERT INTO transcript_report_run_coverage VALUES ('fixture',1,'existing-generation');
        `);
      }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      using db = new DatabaseSync(pathname);
      await withAgentDatabaseMaintenanceLease({ env }, async () =>
        ensureOpenClawAgentDatabaseSchema(db, { agentId: "main", path: pathname, env }),
      );
      expectVersion(db, 50);
      expect(
        db.prepare("SELECT hex(blob) AS bytes FROM cache_entries WHERE scope='usage'").get(),
      ).toEqual({ bytes: "00FF80" });
      expect(
        db.prepare("SELECT event_json FROM transcript_events WHERE session_id='fixture'").get(),
      ).toEqual({
        event_json:
          '{"type":"message","id":"retained","message":{"role":"assistant","content":"untouched"}}',
      });
      expect(db.prepare("SELECT run_id FROM transcript_report_runs").all()).toEqual(
        version === 50 ? [{ run_id: "existing-run" }] : [],
      );
      expect(db.prepare("SELECT generation FROM transcript_report_run_coverage").all()).toEqual(
        version === 50 ? [{ generation: "existing-generation" }] : [],
      );
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    }
  });
});
