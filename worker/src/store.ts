import { berlinIso } from "./commute";
import type { SiteName } from "./sites";

const IDS_PER_STATEMENT = 90;
export const SEEN_DAYS = 365;
export const MAX_STATUSES = 1000;

export class StoreFull extends Error {}

export type TrackedStatus = {
  site: SiteName;
  id: string;
  status: string;
  note: string;
  updated: string;
};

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
    const statements = [this.db.prepare("DELETE FROM ad_seen WHERE owner = ? AND first_seen < ?")
      .bind(this.owner, now - SEEN_DAYS * 86_400)];
    for (let at = 0; at < ids.length; at += IDS_PER_STATEMENT) {
      const chunk = ids.slice(at, at + IDS_PER_STATEMENT);
      const values = chunk.map((_, n) => `(?1, ?2, ?${n + 4}, ?3)`).join(", ");
      statements.push(this.db.prepare(`INSERT OR IGNORE INTO ad_seen (owner, site, id, first_seen) VALUES ${values} RETURNING id`)
        .bind(this.owner, site, now, ...chunk));
    }
    for (const result of (await this.db.batch<{ id: string }>(statements)).slice(1)) {
      for (const row of result.results) fresh.add(row.id);
    }
    return fresh;
  }

  async setStatus(site: SiteName, id: string, status: string, note: string): Promise<void> {
    const result = await this.db.prepare(
      "INSERT INTO ad_status (owner, site, id, status, note, updated) SELECT ?1, ?2, ?3, ?4, ?5, ?6 "
      + "WHERE (SELECT COUNT(*) FROM ad_status WHERE owner = ?1) < ?7 "
      + "OR EXISTS (SELECT 1 FROM ad_status WHERE owner = ?1 AND site = ?2 AND id = ?3) "
      + "ON CONFLICT (owner, site, id) DO UPDATE SET status = excluded.status, note = excluded.note, updated = excluded.updated")
      .bind(this.owner, site, id, status, note, Date.now() / 1000, MAX_STATUSES).run();
    if (!result.meta.changes) {
      throw new StoreFull(`This access key already tracks ${MAX_STATUSES} listings. Clear some with clear_listing_status first.`);
    }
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

  async countStatus(): Promise<number> {
    const row = await this.db.prepare("SELECT COUNT(*) AS n FROM ad_status WHERE owner = ?").bind(this.owner).first<{ n: number }>();
    return Number(row?.n ?? 0);
  }

  async allStatus(status: string | null = null): Promise<TrackedStatus[]> {
    const rows = await this.db.prepare("SELECT site, id, status, note, updated FROM ad_status WHERE owner = ? ORDER BY updated DESC LIMIT ?")
      .bind(this.owner, MAX_STATUSES).all<StatusRow>();
    return rows.results.filter((row) => status === null || row.status === status).map(tracked);
  }
}
