import { DatabaseSync } from 'node:sqlite';

export interface LeaderboardEntry {
  steam_id: string;
  net_worth: number;
  survived_waves: number;
  updated_at: number;
}

export class LeaderboardDb {
  private db: DatabaseSync;

  constructor(filename = process.env.DB_PATH || 'ticker_dungeon.sqlite') {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS daily_leaderboard (
        daily_date TEXT NOT NULL,
        steam_id   TEXT NOT NULL,
        net_worth  REAL NOT NULL,
        survived_waves INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (daily_date, steam_id)
      );
      CREATE INDEX IF NOT EXISTS idx_daily_score
        ON daily_leaderboard (daily_date, net_worth DESC, survived_waves DESC, updated_at ASC);
    `);
  }

  upsertScore(dailyDate: string, steamId: string, netWorth: number, survivedWaves: number, nowMs = Date.now()): void {
    const stmt = this.db.prepare(`
      INSERT INTO daily_leaderboard (daily_date, steam_id, net_worth, survived_waves, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(daily_date, steam_id) DO UPDATE SET
        net_worth = CASE
          WHEN excluded.net_worth > daily_leaderboard.net_worth THEN excluded.net_worth
          ELSE daily_leaderboard.net_worth
        END,
        survived_waves = CASE
          WHEN excluded.net_worth > daily_leaderboard.net_worth THEN excluded.survived_waves
          WHEN excluded.net_worth = daily_leaderboard.net_worth AND excluded.survived_waves > daily_leaderboard.survived_waves THEN excluded.survived_waves
          ELSE daily_leaderboard.survived_waves
        END,
        updated_at = CASE
          WHEN excluded.net_worth > daily_leaderboard.net_worth THEN excluded.updated_at
          WHEN excluded.net_worth = daily_leaderboard.net_worth AND excluded.survived_waves > daily_leaderboard.survived_waves THEN excluded.updated_at
          ELSE daily_leaderboard.updated_at
        END
    `);
    stmt.run(dailyDate, steamId, netWorth, survivedWaves, nowMs);
  }

  getTop(dailyDate: string, limit = 50): LeaderboardEntry[] {
    return this.db
      .prepare(
        `SELECT steam_id, net_worth, survived_waves, updated_at
         FROM daily_leaderboard
         WHERE daily_date = ?
         ORDER BY net_worth DESC, survived_waves DESC, updated_at ASC
         LIMIT ?`
      )
      .all(dailyDate, limit) as unknown as LeaderboardEntry[];
  }

  getRank(dailyDate: string, steamId: string): number | null {
    const target = this.db
      .prepare(
        `SELECT net_worth, survived_waves, updated_at
         FROM daily_leaderboard
         WHERE daily_date = ? AND steam_id = ?`
      )
      .get(dailyDate, steamId) as { net_worth: number; survived_waves: number; updated_at: number } | undefined;

    if (!target) return null;

    const row = this.db
      .prepare(
        `SELECT COUNT(*) + 1 AS rank
         FROM daily_leaderboard
         WHERE daily_date = ?
           AND (
             net_worth > ?
             OR (net_worth = ? AND survived_waves > ?)
             OR (net_worth = ? AND survived_waves = ? AND updated_at < ?)
           )`
      )
      .get(
        dailyDate,
        target.net_worth,
        target.net_worth,
        target.survived_waves,
        target.net_worth,
        target.survived_waves,
        target.updated_at
      ) as { rank: number };

    return row.rank;
  }

  close(): void {
    this.db.close();
  }
}
