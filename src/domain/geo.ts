// Distance and delivery-time model.
// ETA = dish prep time + travel time from restaurant to the user's address.

export const ROAD_FACTOR = 1.35; // straight-line km -> road km
export const AVG_SPEED_KMPH = 22; // city traffic average for a rider
export const PICKUP_BUFFER_MIN = 4; // handover at restaurant + doorstep

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

export function travelMinutes(km: number): number {
  return Math.ceil((km * ROAD_FACTOR * 60) / AVG_SPEED_KMPH + PICKUP_BUFFER_MIN);
}

export function etaMinutes(prepMinutes: number, km: number): number {
  return prepMinutes + travelMinutes(km);
}

/** Is the HH:MM-HH:MM window (IST) open at `now`? Handles windows past midnight (18:00-02:00). */
export function withinOpenHours(openHours: string, now = new Date()): boolean {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(openHours.trim());
  if (!m) return true;
  const ist = new Date(now.getTime() + 330 * 60_000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}
