import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface CreateSessionParams {
  sessionId: string;
  command: string;
  maxSpendUsd?: number;
  maxChars: number;
  costPerMtokUsd: number;
}

export interface ToolCallRecord {
  sessionId: string;
  timestamp?: string;
  toolName: string;
  rawTokens: number;
  trimmedTokens: number;
  savedTokens: number;
  wasBlocked: boolean;
  blockReason?: string | null;
}

export interface ReportOptions {
  includeEmpty?: boolean;
}

export interface ReportSummary {
  sessionId: string | null;
  sessionCount: number;
  hiddenEmptySessions: number;
  totalCalls: number;
  rawTokens: number;
  trimmedTokens: number;
  savedTokens: number;
  estimatedUsdSaved: number;
  estimatedSpendUsd: number;
  loopsBlocked: number;
  budgetBlocked: number;
  totalBlocked: number;
}

export interface SessionOverview {
  sessionId: string;
  startedAt: string;
  command: string;
  totalCalls: number;
  savedTokens: number;
}

export function getDefaultDbPath(): string {
  return (
    process.env.FUSEBOX_DB_PATH ||
    path.join(os.homedir(), ".fusebox", "fusebox.db")
  );
}

export class FuseBoxStore {
  private readonly db: DatabaseSync;
  public readonly dbPath: string;

  constructor(dbPath: string = getDefaultDbPath()) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        command TEXT NOT NULL,
        max_spend_usd REAL,
        max_chars INTEGER NOT NULL,
        cost_per_mtok_usd REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tool_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        raw_tokens INTEGER NOT NULL,
        trimmed_tokens INTEGER NOT NULL,
        saved_tokens INTEGER NOT NULL,
        was_blocked INTEGER NOT NULL DEFAULT 0,
        block_reason TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tool_calls_session_id
        ON tool_calls(session_id);
    `);
  }

  public createSession(params: CreateSessionParams): void {
    const stmt = this.db.prepare(`
      INSERT INTO sessions (
        session_id,
        started_at,
        command,
        max_spend_usd,
        max_chars,
        cost_per_mtok_usd
      ) VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      params.sessionId,
      new Date().toISOString(),
      params.command,
      params.maxSpendUsd ?? null,
      params.maxChars,
      params.costPerMtokUsd,
    );
  }

  public endSession(sessionId: string): void {
    const stmt = this.db.prepare(`
      UPDATE sessions SET ended_at = ? WHERE session_id = ?
    `);
    stmt.run(new Date().toISOString(), sessionId);
  }

  public recordToolCall(record: ToolCallRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO tool_calls (
        session_id,
        timestamp,
        tool_name,
        raw_tokens,
        trimmed_tokens,
        saved_tokens,
        was_blocked,
        block_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      record.sessionId,
      record.timestamp ?? new Date().toISOString(),
      record.toolName,
      record.rawTokens,
      record.trimmedTokens,
      record.savedTokens,
      record.wasBlocked ? 1 : 0,
      record.blockReason ?? null,
    );
  }

  public getReport(sessionId?: string, options?: ReportOptions): ReportSummary | null {
    if (sessionId !== undefined) {
      const existsRow = this.db
        .prepare(`SELECT 1 AS found FROM sessions WHERE session_id = ?`)
        .get(sessionId) as { found: number } | undefined;
      if (!existsRow) {
        return null;
      }

      const row = this.db
        .prepare(`
          SELECT
            COUNT(tc.id) AS total_calls,
            COALESCE(SUM(tc.raw_tokens), 0) AS raw_tokens,
            COALESCE(SUM(tc.trimmed_tokens), 0) AS trimmed_tokens,
            COALESCE(SUM(tc.saved_tokens), 0) AS saved_tokens,
            COALESCE(SUM(tc.saved_tokens * COALESCE(s.cost_per_mtok_usd, 3.0) / 1000000.0), 0) AS usd_saved,
            COALESCE(SUM(tc.trimmed_tokens * COALESCE(s.cost_per_mtok_usd, 3.0) / 1000000.0), 0) AS usd_spend,
            COALESCE(SUM(CASE WHEN tc.was_blocked = 1 AND tc.block_reason LIKE 'loop%' THEN 1 ELSE 0 END), 0) AS loops_blocked,
            COALESCE(SUM(CASE WHEN tc.was_blocked = 1 AND tc.block_reason LIKE 'budget%' THEN 1 ELSE 0 END), 0) AS budget_blocked,
            COALESCE(SUM(CASE WHEN tc.was_blocked = 1 THEN 1 ELSE 0 END), 0) AS total_blocked
          FROM sessions s
          LEFT JOIN tool_calls tc ON tc.session_id = s.session_id
          WHERE s.session_id = ?
        `)
        .get(sessionId) as Record<string, number>;

      return {
        sessionId,
        sessionCount: 1,
        hiddenEmptySessions: 0,
        totalCalls: Number(row.total_calls ?? 0),
        rawTokens: Number(row.raw_tokens ?? 0),
        trimmedTokens: Number(row.trimmed_tokens ?? 0),
        savedTokens: Number(row.saved_tokens ?? 0),
        estimatedUsdSaved: Number(row.usd_saved ?? 0),
        estimatedSpendUsd: Number(row.usd_spend ?? 0),
        loopsBlocked: Number(row.loops_blocked ?? 0),
        budgetBlocked: Number(row.budget_blocked ?? 0),
        totalBlocked: Number(row.total_blocked ?? 0),
      };
    }

    const includeEmpty = options?.includeEmpty === true;
    const sessionCountRow = (
      includeEmpty
        ? this.db.prepare(`SELECT COUNT(*) AS cnt FROM sessions`).get()
        : this.db
            .prepare(`
              SELECT COUNT(*) AS cnt
              FROM sessions s
              WHERE EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.session_id = s.session_id)
            `)
            .get()
    ) as { cnt: number };

    const hiddenEmptySessions = includeEmpty
      ? 0
      : Number(
          (
            this.db
              .prepare(`
                SELECT COUNT(*) AS cnt
                FROM sessions s
                WHERE NOT EXISTS (SELECT 1 FROM tool_calls tc WHERE tc.session_id = s.session_id)
              `)
              .get() as { cnt: number }
          ).cnt ?? 0,
        );

    const row = this.db
      .prepare(`
        SELECT
          COUNT(tc.id) AS total_calls,
          COALESCE(SUM(tc.raw_tokens), 0) AS raw_tokens,
          COALESCE(SUM(tc.trimmed_tokens), 0) AS trimmed_tokens,
          COALESCE(SUM(tc.saved_tokens), 0) AS saved_tokens,
          COALESCE(SUM(tc.saved_tokens * COALESCE(s.cost_per_mtok_usd, 3.0) / 1000000.0), 0) AS usd_saved,
          COALESCE(SUM(tc.trimmed_tokens * COALESCE(s.cost_per_mtok_usd, 3.0) / 1000000.0), 0) AS usd_spend,
          COALESCE(SUM(CASE WHEN tc.was_blocked = 1 AND tc.block_reason LIKE 'loop%' THEN 1 ELSE 0 END), 0) AS loops_blocked,
          COALESCE(SUM(CASE WHEN tc.was_blocked = 1 AND tc.block_reason LIKE 'budget%' THEN 1 ELSE 0 END), 0) AS budget_blocked,
          COALESCE(SUM(CASE WHEN tc.was_blocked = 1 THEN 1 ELSE 0 END), 0) AS total_blocked
        FROM tool_calls tc
        LEFT JOIN sessions s ON s.session_id = tc.session_id
      `)
      .get() as Record<string, number>;

    return {
      sessionId: null,
      sessionCount: Number(sessionCountRow.cnt ?? 0),
      hiddenEmptySessions,
      totalCalls: Number(row.total_calls ?? 0),
      rawTokens: Number(row.raw_tokens ?? 0),
      trimmedTokens: Number(row.trimmed_tokens ?? 0),
      savedTokens: Number(row.saved_tokens ?? 0),
      estimatedUsdSaved: Number(row.usd_saved ?? 0),
      estimatedSpendUsd: Number(row.usd_spend ?? 0),
      loopsBlocked: Number(row.loops_blocked ?? 0),
      budgetBlocked: Number(row.budget_blocked ?? 0),
      totalBlocked: Number(row.total_blocked ?? 0),
    };
  }

  public listRecentSessions(limit = 5, options?: ReportOptions): SessionOverview[] {
    const havingClause = options?.includeEmpty ? "" : "HAVING COUNT(tc.id) > 0";
    const rows = this.db
      .prepare(`
        SELECT
          s.session_id,
          s.started_at,
          s.command,
          COUNT(tc.id) AS total_calls,
          COALESCE(SUM(tc.saved_tokens), 0) AS saved_tokens
        FROM sessions s
        LEFT JOIN tool_calls tc ON tc.session_id = s.session_id
        GROUP BY s.session_id
        ${havingClause}
        ORDER BY s.started_at DESC
        LIMIT ?
      `)
      .all(limit) as Array<{
      session_id: string;
      started_at: string;
      command: string;
      total_calls: number;
      saved_tokens: number;
    }>;

    return rows.map((row) => ({
      sessionId: row.session_id,
      startedAt: row.started_at,
      command: row.command,
      totalCalls: Number(row.total_calls ?? 0),
      savedTokens: Number(row.saved_tokens ?? 0),
    }));
  }

  public reset(): { sessionsDeleted: number; toolCallsDeleted: number } {
    this.db.exec("BEGIN");
    try {
      const deleteCalls = this.db.prepare(`DELETE FROM tool_calls`).run();
      const deleteSessions = this.db.prepare(`DELETE FROM sessions`).run();
      this.db.exec("COMMIT");
      return {
        sessionsDeleted: Number(deleteSessions.changes ?? 0),
        toolCallsDeleted: Number(deleteCalls.changes ?? 0),
      };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  public close(): void {
    this.db.close();
  }
}
