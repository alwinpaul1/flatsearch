export type PropertyType = "flat" | "one_room_flat" | "shared_room" | "house";

export interface SearchQuery {
  price_min: number | null;
  price_max: number | null;
  size_min_m2: number | null;
  rooms_min: number | null;
  rooms_max: number | null;
  furnished: boolean | null;
  lease: "any" | "permanent" | "temporary";
  property_types: PropertyType[];
  keyword: string | null;
  seller_type: "any" | "private" | "commercial";
  sort: "newest" | "price_asc";
  radius_km: number | null;
  pages: number;
}

export const DEFAULT_QUERY: SearchQuery = {
  price_min: null, price_max: null, size_min_m2: null, rooms_min: null, rooms_max: null, furnished: null,
  lease: "any", property_types: ["flat", "one_room_flat"], keyword: null, seller_type: "any", sort: "newest",
  radius_km: null, pages: 1,
};

export const searchQuery = (overrides: Partial<SearchQuery> = {}): SearchQuery => ({ ...DEFAULT_QUERY, ...overrides });

export interface Card {
  site: "kleinanzeigen" | "wggesucht" | "immoscout";
  id: string;
  url: string;
  title: string;
  [field: string]: unknown;
}

export interface SiteSearch {
  cards: Card[];
  search_url: string | null;
  pages_fetched: number;
  notes: string[];
}

export interface SlugStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}
