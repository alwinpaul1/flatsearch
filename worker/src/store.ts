import { berlinIso } from "./commute";
import type { SiteName } from "./sites";

const IDS_PER_STATEMENT = 90;

export interface TrackedStatus {
  site: SiteName;
  id: string;
  status: string;
  note: string;
  updated: string;
}

interface StatusRow {
  site: SiteName;
  id: string;
  status: string;
  note: string;
  updated: number;
}

const tracked = (row: StatusRow): TrackedStatus => ({
  site: row.site, id: row.id, status: row.status, note: row.note, updated: berlinIso(new Date(row.updated * 1000)),
});

export class Store {
  constructor(private readonly db: D1Database, private readonly owner: string) {}

  async markSeen(site: SiteName, ids: string[]): Promise<Set<string>> {
    const fresh = new Set<string>();
    if (!ids.length) return fresh;
    const now = Date.now() / 1000;
    const statements = [];
    for (let at = 0; at < ids.length; at += IDS_PER_STATEMENT) {
      const chunk = ids.slice(at, at + IDS_PER_STATEMENT);
      const values = chunk.map((_, n) => `(?1, ?2, ?${n + 4}, ?3)`).join(", ");
      statements.push(this.db.prepare(`INSERT OR IGNORE INTO ad_seen (owner, site, id, first_seen) VALUES ${values} RETURNING id`)
        .bind(this.owner, site, now, ...chunk));
    }
    for (const result of await this.db.batch<{ id: string }>(statements)) {
      for (const row of result.results) fresh.add(row.id);
    }
    return fresh;
  }

  async setStatus(site: SiteName, id: string, status: string, note: string): Promise<void> {
    await this.db.prepare("INSERT OR REPLACE INTO ad_status (owner, site, id, status, note, updated) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(this.owner, site, id, status, note, Date.now() / 1000).run();
  }

  async clearStatus(site: SiteName, id: string): Promise<boolean> {
    const result = await this.db.prepare("DELETE FROM ad_status WHERE owner = ? AND site = ? AND id = ?")
      .bind(this.owner, site, id).run();
    return result.meta.changes > 0;
  }

  async getStatus(site: SiteName, id: string): Promise<TrackedStatus | null> {
    const row = await this.db.prepare("SELECT site, id, status, note, updated FROM ad_status WHERE owner = ? AND site = ? AND id = ?")
      .bind(this.owner, site, id).first<StatusRow>();
    return row ? tracked(row) : null;
  }

  async allStatus(status: string | null = null): Promise<TrackedStatus[]> {
    const rows = await this.db.prepare("SELECT site, id, status, note, updated FROM ad_status WHERE owner = ? ORDER BY updated DESC")
      .bind(this.owner).all<StatusRow>();
    return rows.results.filter((row) => status === null || row.status === status).map(tracked);
  }
}
