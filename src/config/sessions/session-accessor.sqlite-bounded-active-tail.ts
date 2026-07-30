import { sql } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { withCurrentProjectionSnapshot } from "./session-accessor.sqlite-active-events.js";
import type {
  SessionTranscriptReadScope,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";

type BoundedActiveTailDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  "session_transcript_active_events" | "transcript_events"
>;

/** Reads one continuous active-path tail without materializing rows outside the byte budget. */
function readBoundedActiveEventTailFromProjection(params: {
  database: OpenClawAgentDatabase;
  maxBytes: number;
  maxEvents: number;
  sessionId: string;
}): TranscriptEvent[] {
  const maxEvents = Math.max(
    0,
    Math.floor(Number.isFinite(params.maxEvents) ? params.maxEvents : 0),
  );
  const maxBytes = Math.max(0, Math.floor(Number.isFinite(params.maxBytes) ? params.maxBytes : 0));
  if (maxEvents === 0 || maxBytes === 0) {
    return [];
  }
  // The public reader holds one deferred SQLite snapshot while this helper runs,
  // keeping metadata selection and hydration on the same projection version.
  const db = getNodeSqliteKysely<BoundedActiveTailDatabase>(params.database.db);
  const metadata = executeSqliteQuerySync(
    params.database.db,
    db
      .selectFrom("session_transcript_active_events as active")
      .innerJoin("transcript_events as event", (join) =>
        join
          .onRef("event.session_id", "=", "active.session_id")
          .onRef("event.seq", "=", "active.event_seq"),
      )
      .select([
        "active.active_position",
        /* kysely-allow-raw: byte budget covers the exact newline-terminated JSON event. */
        sql<number>`LENGTH(CAST(event.event_json AS BLOB)) + 1`.as("serialized_bytes"),
      ])
      .where("active.session_id", "=", params.sessionId)
      .orderBy("active.active_position", "desc")
      .limit(maxEvents),
  ).rows;

  let selectedCount = 0;
  let serializedBytes = 0;
  for (const row of metadata) {
    if (serializedBytes + row.serialized_bytes > maxBytes) {
      // This is a continuous byte tail: crossing one row also excludes every older row.
      break;
    }
    selectedCount += 1;
    serializedBytes += row.serialized_bytes;
  }
  const newestPosition = metadata[0]?.active_position;
  const oldestPosition = metadata[selectedCount - 1]?.active_position;
  if (newestPosition === undefined || oldestPosition === undefined) {
    return [];
  }

  return executeSqliteQuerySync(
    params.database.db,
    db
      .selectFrom("session_transcript_active_events as active")
      .innerJoin("transcript_events as event", (join) =>
        join
          .onRef("event.session_id", "=", "active.session_id")
          .onRef("event.seq", "=", "active.event_seq"),
      )
      .select("event.event_json")
      .where("active.session_id", "=", params.sessionId)
      .where("active.active_position", ">=", oldestPosition)
      .where("active.active_position", "<=", newestPosition)
      .orderBy("active.active_position", "asc")
      .limit(selectedCount),
  ).rows.map((row) => JSON.parse(row.event_json) as TranscriptEvent);
}

export function readSessionTranscriptBoundedActiveEventTail(
  scope: SessionTranscriptReadScope,
  options: { maxBytes: number; maxEvents: number },
): TranscriptEvent[] {
  return withCurrentProjectionSnapshot(scope, (projection) =>
    readBoundedActiveEventTailFromProjection({
      database: projection.database,
      maxBytes: options.maxBytes,
      maxEvents: options.maxEvents,
      sessionId: projection.resolved.sessionId,
    }),
  );
}
