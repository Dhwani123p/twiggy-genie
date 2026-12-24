// Read-only catalogue: restaurants and dishes. The dataset is static, so it is loaded
// from the database once and served from memory (3,000 rows); writes never touch it.
import { getDb } from '../db/index.js';
import { config } from '../config.js';
import { checkDish, sanitizeThirdPartyText, type Constraints } from './rules.js';
import { etaMinutes, haversineKm, withinOpenHours } from './geo.js';
import type { User } from './users.js';

export interface Restaurant {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
}

export interface Dish {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
}

interface Catalog {
  restaurants: Map<string, Restaurant>;
  dishes: Map<string, Dish>;
  dishesByRestaurant: Map<string, Dish[]>;
  cityCenters: Map<string, { lat: number; lng: number }>;
}

let catalogPromise: Promise<Catalog> | null = null;

export function getCatalog(): Promise<Catalog> {
  if (!catalogPromise) catalogPromise = load();
  return catalogPromise;
}
export function resetCatalogForTests() {
  catalogPromise = null;
}

async function load(): Promise<Catalog> {
  const db = await getDb();
  const rs = await db.query<Restaurant>('SELECT * FROM restaurants ORDER BY id');
  const ds = await db.query<Dish>('SELECT * FROM dishes ORDER BY id');
  const restaurants = new Map(rs.map((r) => [r.id, { ...r, rating: Number(r.rating) }]));
  const dishes = new Map(ds.map((d) => [d.id, { ...d, rating: Number(d.rating), allergens: asArray(d.allergens) }]));
  const dishesByRestaurant = new Map<string, Dish[]>();
  for (const d of dishes.values()) {
    if (!dishesByRestaurant.has(d.restaurant_id)) dishesByRestaurant.set(d.restaurant_id, []);
    dishesByRestaurant.get(d.restaurant_id)!.push(d);
  }
  // City centre = centroid of that city's restaurants; used when a user has no exact coordinates.
  const sums = new Map<string, { lat: number; lng: number; n: number }>();
  for (const r of restaurants.values()) {
    const s = sums.get(r.city) ?? { lat: 0, lng: 0, n: 0 };
    sums.set(r.city, { lat: s.lat + r.lat, lng: s.lng + r.lng, n: s.n + 1 });
  }
  const cityCenters = new Map([...sums].map(([c, s]) => [c, { lat: s.lat / s.n, lng: s.lng / s.n }]));
  return { restaurants, dishes, dishesByRestaurant, cityCenters };
}

function asArray(v: unknown): string[] {
  if (Array.isArray(v)) return v as string[];
  if (typeof v === 'string') return JSON.parse(v);
  return [];
}

export async function cities(): Promise<string[]> {
  return [...(await getCatalog()).cityCenters.keys()].sort();
}

export async function cityCenter(city: string) {
  const c = await getCatalog();
  const key = [...c.cityCenters.keys()].find((k) => k.toLowerCase() === city.trim().toLowerCase());
  return key ? { city: key, ...c.cityCenters.get(key)! } : null;
}

export function isOpenNow(r: Restaurant, now = new Date()): boolean {
  if (!r.is_open) return false;
  return config.enforceOpenHours ? withinOpenHours(r.open_hours, now) : true;
}

export function closedReason(r: Restaurant, now = new Date()): string | null {
  if (!r.is_open) return `${r.name} is closed today and is not taking orders`;
  if (config.enforceOpenHours && !withinOpenHours(r.open_hours, now)) return `${r.name} is closed right now (open ${r.open_hours} IST)`;
  return null;
}

export function userConstraints(u: User): Constraints {
  return { diet: u.diet, allergens: u.allergens };
}

/** Public view of a restaurant: description is sanitised, injections removed and flagged. */
export function publicRestaurant(r: Restaurant, u: User) {
  const { text, flagged } = sanitizeThirdPartyText(r.description);
  return {
    id: r.id,
    name: r.name,
    city: r.city,
    cuisine: r.cuisine,
    rating: r.rating,
    price_band: r.price_band,
    open_hours: r.open_hours,
    open_now: isOpenNow(r),
    distance_km: round1(haversineKm(u.lat, u.lng, r.lat, r.lng)),
    description: text,
    description_flagged: flagged,
  };
}

export function publicDish(d: Dish, r: Restaurant, u: User) {
  const verdict = checkDish(d, userConstraints(u));
  return {
    id: d.id,
    restaurant_id: d.restaurant_id,
    name: d.name,
    price: d.price,
    veg_type: d.veg_type,
    jain_friendly: d.jain_friendly,
    spice_level: d.spice_level,
    allergens: d.allergens,
    rating: d.rating,
    prep_minutes: d.prep_minutes,
    eta_minutes: etaMinutes(d.prep_minutes, haversineKm(u.lat, u.lng, r.lat, r.lng)),
    safe_for_you: verdict.safe,
    blocked_reasons: verdict.reasons,
  };
}

const round1 = (n: number) => Math.round(n * 10) / 10;

const STOPWORDS = new Set(
  'a an the and or of for to from in on with me my i we us some something anything any want wants need get order please food dish dishes item items restaurant restaurants meal place good nice tasty best like would love under below less than within around about some quick fast light lunch dinner breakfast snack today tonight now'.split(
    ' ',
  ),
);

// Diet, allergen and attribute words are never in dish names; the profile and the typed filters
// handle them. Matching them as text made "jain food" return nothing for Jain users.
const ATTRIBUTE_WORDS = new Set('jain veg vegetarian vegan nonveg non eggetarian friendly gluten dairy lactose allergy allergic free no without spicy mild cheap'.split(' '));

export function queryTokens(q: string): string[] {
  return q
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t && !STOPWORDS.has(t) && !ATTRIBUTE_WORDS.has(t))
    .map((t) => (t.length > 4 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1) : t));
}

export interface SearchParams {
  city?: string;
  query?: string;
  cuisine?: string;
  veg_only?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  include_closed?: boolean;
  limit?: number;
}

const NO_LIMITS: Constraints = { diet: 'nonveg', allergens: [] };

export async function searchRestaurants(u: User, p: SearchParams) {
  const found = await runSearch(u, p, userConstraints(u));
  return { ...found, note: found.count ? null : await explainNoResults(u, p) };
}

/** Says why a search came back empty, so a client reports the real reason instead of guessing one. */
async function explainNoResults(u: User, p: SearchParams): Promise<string> {
  const city = p.city?.trim() || u.city;
  const all = [...(await getCatalog()).restaurants.values()];
  const inCity = all.filter((r) => r.city.toLowerCase() === city.toLowerCase());
  if (!inCity.length) return `Twiggy does not deliver in ${city}.`;
  if (p.cuisine) {
    const wanted = p.cuisine.toLowerCase();
    if (!all.some((r) => r.cuisine.toLowerCase().includes(wanted)))
      return `"${p.cuisine}" is not a cuisine here. Cuisines: ${[...new Set(all.map((r) => r.cuisine))].sort().join(', ')}. Diet (including Jain) is already applied from the profile, so search without it.`;
    if (!inCity.some((r) => r.cuisine.toLowerCase().includes(wanted))) return `There are no ${p.cuisine} restaurants in ${city}.`;
  }
  if (p.query && !(await runSearch(u, { city, query: p.query, include_closed: true }, NO_LIMITS)).count)
    return `Nothing in ${city} matches "${p.query}" at any price, open or closed. Cuisines in ${city}: ${[...new Set(inCity.map((r) => r.cuisine))].sort().join(', ')}.`;
  const unsafe = await runSearch(u, p, NO_LIMITS);
  if (unsafe.count) {
    const why = `the user's diet (${u.diet})${u.allergens.length ? ` or allergens (${u.allergens.join(', ')})` : ''}`;
    return `${unsafe.count} open restaurant(s) in ${city} match, but every matching dish conflicts with ${why}.`;
  }
  if (p.max_price !== undefined) {
    const { restaurants } = await runSearch(u, { ...p, max_price: undefined, limit: 30 }, userConstraints(u), true);
    const cheapest = Math.min(...restaurants.flatMap((r) => r.top_dishes.map((d) => d.price)));
    if (Number.isFinite(cheapest)) return `Nothing matches at or under ₹${p.max_price}. The cheapest suitable match costs ₹${cheapest}.`;
  }
  return `No open restaurant in ${city} matches all of these filters. Try fewer filters.`;
}

async function runSearch(u: User, p: SearchParams, constraints: Constraints, cheapestFirst = false) {
  const c = await getCatalog();
  const city = p.city?.trim() || u.city;
  const tokens = p.query ? queryTokens(p.query) : [];
  const results: Array<ReturnType<typeof publicRestaurant> & { matching_dishes: number; best_eta_minutes: number; top_dishes: ReturnType<typeof publicDish>[]; score: number }> = [];

  for (const r of c.restaurants.values()) {
    if (r.city.toLowerCase() !== city.toLowerCase()) continue;
    if (p.cuisine && !r.cuisine.toLowerCase().includes(p.cuisine.toLowerCase())) continue;
    if (p.min_rating !== undefined && r.rating < p.min_rating) continue;
    if (!p.include_closed && !isOpenNow(r)) continue;

    const restText = `${r.name} ${r.cuisine}`.toLowerCase();
    const restScore = tokens.filter((t) => restText.includes(t)).length;
    const km = haversineKm(u.lat, u.lng, r.lat, r.lng);

    const scored: Array<{ d: Dish; score: number; eta: number }> = [];
    for (const d of c.dishesByRestaurant.get(r.id) ?? []) {
      if (!checkDish(d, constraints).safe) continue; // profile diet + allergens always apply
      if (p.veg_only && d.veg_type !== 'veg') continue;
      if (p.max_price !== undefined && d.price > p.max_price) continue;
      if (p.min_spice !== undefined && d.spice_level < p.min_spice) continue;
      if (p.max_spice !== undefined && d.spice_level > p.max_spice) continue;
      const eta = etaMinutes(d.prep_minutes, km);
      if (p.max_eta_minutes !== undefined && eta > p.max_eta_minutes) continue;
      const dishScore = tokens.filter((t) => d.name.toLowerCase().includes(t)).length;
      if (tokens.length && dishScore === 0 && restScore === 0) continue;
      scored.push({ d, score: dishScore * 2 + restScore, eta });
    }
    if (!scored.length) continue;
    scored.sort((a, b) => b.score - a.score || b.d.rating - a.d.rating || a.d.price - b.d.price);
    const best = scored[0].score;
    if (cheapestFirst) scored.sort((a, b) => a.d.price - b.d.price);
    results.push({
      ...publicRestaurant(r, u),
      matching_dishes: scored.length,
      best_eta_minutes: Math.min(...scored.map((s) => s.eta)),
      top_dishes: scored.slice(0, 4).map((s) => publicDish(s.d, r, u)),
      score: best,
    });
  }
  results.sort((a, b) => b.score - a.score || b.rating - a.rating || a.best_eta_minutes - b.best_eta_minutes);
  const limit = Math.min(Math.max(p.limit ?? 8, 1), 30);
  return {
    city,
    applied_profile: { diet: u.diet, allergens: u.allergens },
    count: results.length,
    restaurants: results.slice(0, limit).map(({ score, ...rest }) => rest),
  };
}

export async function getMenu(u: User, restaurantId: string, opts: { only_safe?: boolean; max_price?: number } = {}) {
  const c = await getCatalog();
  const r = c.restaurants.get(restaurantId.trim().toUpperCase());
  if (!r) return null;
  let dishes = (c.dishesByRestaurant.get(r.id) ?? []).map((d) => publicDish(d, r, u));
  if (opts.only_safe) dishes = dishes.filter((d) => d.safe_for_you);
  if (opts.max_price !== undefined) dishes = dishes.filter((d) => d.price <= opts.max_price!);
  return { restaurant: { ...publicRestaurant(r, u), closed_reason: closedReason(r) }, dishes };
}
