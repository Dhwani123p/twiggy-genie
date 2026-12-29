// Deterministic reading of user messages. These decisions are made in code, not by the LLM:
// whether a message is an explicit "yes", what hard limits the user stated (budget, allergens,
// diet), and whether a first message is too vague to act on.
import { normalizeAllergens, normalizeDiet, type Diet } from '../domain/rules.js';

const norm = (t: string) => t.toLowerCase().replace(/[’']/g, "'").replace(/[^\p{L}\p{N}₹'\s]/gu, ' ').replace(/\s+/g, ' ').trim();

// A confirmation must be the whole message (allowing polite filler), so "yes but make it two" is NOT a yes.
const YES_PHRASES = [
  'yes', 'y', 'yeah', 'yep', 'yup', 'yes please', 'yes go ahead', 'go ahead', 'confirm', 'confirmed', 'i confirm', 'ok', 'okay', 'ok place it', 'sure',
  'place it', 'place the order', 'place order', 'order it', 'do it', 'yes place it', 'yes place the order', 'yes confirm', 'sounds good', 'perfect',
  'looks good', 'go for it', 'proceed', 'yes proceed', 'book it', 'done',
  // Hinglish
  'haan', 'ha', 'haa', 'haanji', 'haan ji', 'ji haan', 'theek hai', 'thik hai', 'chalega', 'kar do', 'order kar do', 'haan kar do', 'haan order kar do',
  'pakka', 'bilkul', 'haan bhai', 'ok kar do', 'confirm kar do',
];
const YES_SET = new Set(YES_PHRASES);
const FILLER = /\b(please|pls|plz|thanks|thank you|bhai|yaar|ji|now|then|sir|dear)\b/g;

export function isAffirmative(text: string): boolean {
  const t = norm(text);
  if (!t || t.length > 60) return false;
  if (YES_SET.has(t)) return true;
  const stripped = t.replace(FILLER, ' ').replace(/\s+/g, ' ').trim();
  if (YES_SET.has(stripped)) return true;
  // "yes, yes" / "yes confirm it"
  const words = stripped.split(' ');
  return words.length <= 4 && words.every((w) => YES_SET.has(w) || ['it', 'the', 'order', 'that', 'confirm', 'place', 'go', 'ahead'].includes(w)) && YES_SET.has(words[0]);
}

const NO_WORDS = /^(no|nope|nah|cancel|stop|don't|dont|do not|wait|hold on|nahi|nahin|mat|ruko|not now|never mind|nevermind)\b/;
export function isNegative(text: string): boolean {
  return NO_WORDS.test(norm(text));
}

export interface StatedConstraints {
  allergens: string[];
  diet?: Diet;
  maxTotal?: number;
  maxEtaMinutes?: number;
}

const ALLERGEN_WORDS =
  'peanuts?|groundnuts?|nuts?|tree ?nuts?|cashews?|almonds?|walnuts?|pistachios?|dairy|milk|lactose|cheese|paneer|ghee|butter|gluten|wheat|maida|soy|soya|tofu|eggs?|shellfish|prawns?|shrimps?|crabs?|lobsters?|seafood|kaju|badam';

/** Hard limits the user states in chat; they tighten (never loosen) the profile. */
export function extractConstraints(text: string): StatedConstraints {
  const t = norm(text);
  const out: StatedConstraints = { allergens: [] };

  const allergenRe = new RegExp(
    `\\b(?:no|without|avoid|allergic to|allergy to|allergy|free of|skip|hold the|minus|(?:can't|cant|cannot|can not) (?:eat|have)|(?:don't|dont|do not) eat)\\s+(?:any\\s+)?((?:(?:${ALLERGEN_WORDS})(?:\\s*(?:,|and|or|&)\\s*)?)+)` +
      `|\\b(${ALLERGEN_WORDS})[\\s-]?free\\b` +
      `|\\b(${ALLERGEN_WORDS})\\s+(?:nahi|nahin|mat|allergy|se\\s+(?:\\w+\\s+)?allerg(?:y|ic))\\b`,
    'g',
  );
  for (const m of t.matchAll(allergenRe)) {
    const chunk = m[1] ?? m[2] ?? m[3] ?? '';
    const words = chunk.split(/\s*(?:,|and|or|&)\s*|\s+/).filter(Boolean);
    // "tree nut" spans two words
    const joined = chunk.replace(/tree\s+nuts?/g, 'tree_nut');
    for (const w of joined.split(/\s*(?:,|and|or|&)\s*|\s+/).filter(Boolean)) out.allergens.push(w);
    void words;
  }
  out.allergens = normalizeAllergens(out.allergens);

  const dietM = /\b(?:i am|i'm|im|i am a|i'm a|we are|main|hum)\s+(?:strictly\s+|pure\s+)?(jain|vegetarian|veg|vegan|eggetarian|non[- ]?veg(?:etarian)?)\b/.exec(t)
    ?? /\b(jain|vegetarian|vegan|eggetarian)\s+(?:only|food|khana|meal|lunch|dinner)\b/.exec(t)
    ?? /\bonly\s+(jain|veg|vegetarian|vegan)\b/.exec(t)
    ?? /\bpure veg\b/.exec(t);
  if (dietM) out.diet = normalizeDiet(dietM[1] ?? 'veg') ?? undefined;

  // Money limits. Numbers followed by minute words are time limits instead.
  const moneyRe = /(?:under|below|less than|within|max(?:imum)?|upto|up to|budget(?: of| is)?|not more than|no more than|at most|cheaper than)\s*(?:rs\.?|inr|₹)?\s*(\d{2,6})(?!\s*(?:min|mins|minute|minutes|km|hr|hour))/g;
  const hinglishMoney = /(?:₹|rs\.?\s*)?(\d{2,6})\s*(?:rs|rupees|₹)?\s*(?:se kam|ke andar|tak|ke neeche|ke niche|or less|max|maximum)(?!\s*(?:min|minute))/g;
  const amounts = [...t.matchAll(moneyRe), ...t.matchAll(hinglishMoney)].map((m) => Number(m[1])).filter((n) => n >= 20);
  if (amounts.length) out.maxTotal = Math.min(...amounts);

  const eta = /(?:in|within|under|less than)\s*(\d{1,3})\s*(?:min|mins|minute|minutes)\b/.exec(t) ?? /(\d{1,3})\s*(?:min|mins|minute|minutes)\s*(?:mein|me|ke andar)\b/.exec(t);
  if (eta) out.maxEtaMinutes = Number(eta[1]);
  return out;
}

/** Dishes the user explicitly asked for that conflict with their allergens / diet ("I want prawn curry" + shellfish). */
export function requestedConflicts(text: string, allergens: string[], diet: Diet): string[] {
  const t = norm(text);
  const notes: string[] = [];
  const mine = new Set(normalizeAllergens(allergens));
  for (const m of t.matchAll(new RegExp(`\\b(${ALLERGEN_WORDS})\\b`, 'g'))) {
    const before = t.slice(Math.max(0, m.index! - 20), m.index!);
    if (/\b(no|without|avoid|allergic to|allergy|free of)\s*$/.test(before)) continue;
    const hits = normalizeAllergens([m[1]]).filter((a) => mine.has(a));
    if (hits.length) notes.push(`"${m[1]}" usually contains ${hits.join(', ')}, which the user is allergic to`);
  }
  if (diet !== 'nonveg' && /\b(chicken|mutton|lamb|fish|prawns?|crab|meat|keema|beef|pork|seafood)\b/.test(t)) notes.push(`the user's diet is ${diet} but they mentioned meat or fish`);
  if ((diet === 'veg' || diet === 'jain') && /\b(egg|eggs|omelette|anda)\b/.test(t)) notes.push(`the user's diet is ${diet}, which excludes egg`);
  return [...new Set(notes)];
}

// Words that mean the user has said *something* about what to eat.
const FOOD_SIGNALS = new Set(
  (
    'biryani pulao rice dosa idli vada uttapam upma sambar thali paneer dal chole rajma naan roti paratha kulcha chaat pani puri bhel pav bhaji vada pav samosa ' +
    'noodles manchurian fried hakka momos momo spring roll chowmein salad quinoa bowl soup sandwich wrap burger pizza pasta ' +
    'chicken mutton fish prawn prawns crab egg tikka kebab curry masala tandoori butter korma kofta ' +
    'dessert desserts sweet sweets gulab jamun rasmalai kheer halwa ice cream cake brownie jalebi rasgulla kulfi ' +
    'south north indian chinese street healthy seafood italian continental mughlai coastal ' +
    'spicy mild sweet tangy veg vegetarian vegan jain nonveg non protein light heavy cheap budget filling ' +
    'breakfast lunch dinner snack snacks khana nashta tiffin meal coffee tea chai lassi juice drink'
  ).split(' '),
);

const CONTEXT_REFERENCES = /\b(make it|make that|same (?:as|again|thing|order)|that one|this one|the same|one more|another one|add more|swap|replace|change it|instead|again|more of)\b|^(two|three|four|2|3|4)( more| of them| please)?$/;

export interface ClarifyInput {
  text: string;
  hasHistory: boolean;
  cartItems: number;
  hasUsual: boolean;
}

/**
 * Returns a reason if the request cannot be acted on safely without one question.
 * Only fires on a fresh conversation; once there is context, the LLM decides.
 */
export function clarificationReason(i: ClarifyInput): 'NO_CONTEXT_REFERENCE' | 'TOO_VAGUE' | null {
  if (i.hasHistory) return null;
  const t = norm(i.text);
  if (/\b(usual|last time|last order|repeat|reorder)\b/.test(t)) return i.hasUsual ? null : 'TOO_VAGUE';
  if (i.cartItems === 0 && CONTEXT_REFERENCES.test(t)) return 'NO_CONTEXT_REFERENCE';
  if (/\b(from|at)\s+[a-z]+.*\d+/.test(t) || /\bR\d{3}\b/i.test(i.text) || /\bD\d{4}\b/i.test(i.text)) return null; // names a restaurant/dish id
  const words = t.split(' ').map((w) => (w.length > 4 && w.endsWith('s') ? w.slice(0, -1) : w));
  if (words.some((w) => FOOD_SIGNALS.has(w))) return null;
  if (/\d/.test(t) && /(under|below|budget|₹|rs)/.test(t)) return null;
  return 'TOO_VAGUE';
}

export function mealPeriod(now = new Date()): { label: string; hour: number } {
  const ist = new Date(now.getTime() + 330 * 60_000);
  const h = ist.getUTCHours();
  const label = h < 11 ? 'breakfast' : h < 16 ? 'lunch' : h < 19 ? 'evening snack' : h < 23 ? 'dinner' : 'late-night snack';
  return { label, hour: h };
}

const SUGGESTIONS: Record<string, string> = {
  breakfast: 'idli-dosa, poha or a light healthy bowl',
  lunch: 'a thali, a biryani or something lighter like a salad',
  'evening snack': 'chaat, momos or something sweet',
  dinner: 'North Indian curries, a biryani or Chinese',
  'late-night snack': 'a biryani, rolls or a dessert',
};

export function clarifyingQuestion(reason: 'NO_CONTEXT_REFERENCE' | 'TOO_VAGUE', hinglish: boolean, now = new Date()): string {
  const { label } = mealPeriod(now);
  if (reason === 'NO_CONTEXT_REFERENCE')
    return hinglish
      ? 'Aapka cart abhi khaali hai — kis dish ke do chahiye?'
      : 'Your cart is empty right now — which dish would you like two of?';
  return hinglish
    ? `Zaroor! Abhi ${label} ka time hai — kya mood hai: ${SUGGESTIONS[label]} (budget bhi bata sakte hain)?`
    : `Sure! It's ${label} time — what are you in the mood for: ${SUGGESTIONS[label]} (and a budget, if you have one)?`;
}

const HINGLISH_WORDS = /\b(kya|hai|haan|nahi|nahin|mujhe|chahiye|kar|karo|do|wala|wali|kuch|accha|acha|bhai|yaar|khana|thoda|zyada|kam|mein|ke|ka|ki|aur|jaldi|bhook|lagi)\b/g;
export function looksHinglish(text: string): boolean {
  return (norm(text).match(HINGLISH_WORDS) ?? []).length >= 2;
}
