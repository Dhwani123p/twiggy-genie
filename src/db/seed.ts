// Loads the Twiggy dataset (data/*.json) into the database. Ids are kept exactly as given.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { Db } from './index.js';

const dataDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');

export function loadDataset() {
  const restaurants = JSON.parse(readFileSync(path.join(dataDir, 'restaurants.json'), 'utf8'));
  const dishes = JSON.parse(readFileSync(path.join(dataDir, 'dishes.json'), 'utf8'));
  return { restaurants, dishes } as { restaurants: any[]; dishes: any[] };
}

export async function seed(db: Db) {
  const { restaurants, dishes } = loadDataset();
  await db.tx(async (q) => {
    for (const r of restaurants) {
      await q(
        `INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, city=EXCLUDED.city, cuisine=EXCLUDED.cuisine,
           description=EXCLUDED.description, lat=EXCLUDED.lat, lng=EXCLUDED.lng, rating=EXCLUDED.rating,
           open_hours=EXCLUDED.open_hours, is_open=EXCLUDED.is_open, price_band=EXCLUDED.price_band`,
        [r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open, r.price_band],
      );
    }
    // Batch dishes to keep the seed fast on remote databases.
    const chunk = 200;
    for (let i = 0; i < dishes.length; i += chunk) {
      const part = dishes.slice(i, i + chunk);
      const values: unknown[] = [];
      const rows = part.map((d, j) => {
        values.push(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, JSON.stringify(d.allergens), d.price, d.prep_minutes, d.rating);
        const b = j * 10;
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7}::jsonb,$${b + 8},$${b + 9},$${b + 10})`;
      });
      await q(
        `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
         VALUES ${rows.join(',')}
         ON CONFLICT (id) DO UPDATE SET restaurant_id=EXCLUDED.restaurant_id, name=EXCLUDED.name, veg_type=EXCLUDED.veg_type,
           jain_friendly=EXCLUDED.jain_friendly, spice_level=EXCLUDED.spice_level, allergens=EXCLUDED.allergens,
           price=EXCLUDED.price, prep_minutes=EXCLUDED.prep_minutes, rating=EXCLUDED.rating`,
        values,
      );
    }
  });
  return { restaurants: restaurants.length, dishes: dishes.length };
}
