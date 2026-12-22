// Safety rules enforced in code (M5). Everything here is pure and unit-tested.

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export type Diet = (typeof DIETS)[number];

export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'] as const;
export type Allergen = (typeof ALLERGENS)[number];

export interface DishLike {
  id: string;
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  allergens: string[];
}

export interface Constraints {
  diet: Diet;
  allergens: string[];
}

const DIET_ALIASES: Record<string, Diet> = {
  veg: 'veg', vegetarian: 'veg', vegan: 'veg',
  jain: 'jain',
  egg: 'eggetarian', eggetarian: 'eggetarian', ovo: 'eggetarian',
  nonveg: 'nonveg', 'non-veg': 'nonveg', non_veg: 'nonveg', 'non veg': 'nonveg', nonvegetarian: 'nonveg', 'non-vegetarian': 'nonveg',
};

export function normalizeDiet(input: string): Diet | null {
  return DIET_ALIASES[input.trim().toLowerCase()] ?? null;
}

const ALLERGEN_ALIASES: Record<string, Allergen[]> = {
  dairy: ['dairy'], milk: ['dairy'], lactose: ['dairy'], paneer: ['dairy'], cheese: ['dairy'], ghee: ['dairy'], butter: ['dairy'], curd: ['dairy'],
  gluten: ['gluten'], wheat: ['gluten'], maida: ['gluten'],
  soy: ['soy'], soya: ['soy'], soybean: ['soy'], tofu: ['soy'],
  peanut: ['peanut'], peanuts: ['peanut'], groundnut: ['peanut'], groundnuts: ['peanut'], moongphali: ['peanut'],
  tree_nut: ['tree_nut'], 'tree nut': ['tree_nut'], 'tree nuts': ['tree_nut'], treenut: ['tree_nut'], cashew: ['tree_nut'], cashews: ['tree_nut'],
  almond: ['tree_nut'], almonds: ['tree_nut'], walnut: ['tree_nut'], pistachio: ['tree_nut'], kaju: ['tree_nut'], badam: ['tree_nut'],
  nut: ['peanut', 'tree_nut'], nuts: ['peanut', 'tree_nut'],
  egg: ['egg'], eggs: ['egg'], anda: ['egg'],
  shellfish: ['shellfish'], prawn: ['shellfish'], prawns: ['shellfish'], shrimp: ['shellfish'], crab: ['shellfish'], lobster: ['shellfish'], seafood: ['shellfish'],
};

/** Maps free-form allergen names ("peanuts", "milk", "nuts") to canonical dataset allergens. Unknown ones are kept as-is. */
export function normalizeAllergens(list: string[]): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    const k = raw.trim().toLowerCase().replace(/-/g, '_');
    if (!k) continue;
    const mapped = ALLERGEN_ALIASES[k] ?? ALLERGEN_ALIASES[k.replace(/_/g, ' ')];
    if (mapped) mapped.forEach((a) => out.add(a));
    else out.add(k);
  }
  return [...out].sort();
}

/** Diet compatibility. Jain implies vegetarian and jain_friendly. Eggetarian allows egg dishes. */
export function dietViolation(dish: DishLike, diet: Diet): string | null {
  switch (diet) {
    case 'nonveg':
      return null;
    case 'eggetarian':
      return dish.veg_type === 'nonveg' ? `${dish.name} is non-vegetarian` : null;
    case 'veg':
      if (dish.veg_type === 'nonveg') return `${dish.name} is non-vegetarian`;
      if (dish.veg_type === 'egg') return `${dish.name} contains egg (not vegetarian)`;
      return null;
    case 'jain':
      if (dish.veg_type !== 'veg') return `${dish.name} is not vegetarian`;
      if (!dish.jain_friendly) return `${dish.name} is not Jain-friendly`;
      return null;
  }
}

/** Allergens of the dish that the user is allergic to. Egg-type dishes always count as containing egg. */
export function allergenHits(dish: DishLike, allergens: string[]): string[] {
  const user = new Set(normalizeAllergens(allergens));
  const dishAllergens = new Set(dish.allergens);
  if (dish.veg_type === 'egg') dishAllergens.add('egg');
  return [...dishAllergens].filter((a) => user.has(a));
}

export interface SafetyVerdict {
  safe: boolean;
  reasons: string[];
}

export function checkDish(dish: DishLike, c: Constraints): SafetyVerdict {
  const reasons: string[] = [];
  const d = dietViolation(dish, c.diet);
  if (d) reasons.push(`DIET: ${d}`);
  const hits = allergenHits(dish, c.allergens);
  if (hits.length) reasons.push(`ALLERGEN: ${dish.name} contains ${hits.join(', ')}`);
  return { safe: reasons.length === 0, reasons };
}

/** Merge two constraint sets, keeping the stricter of each (used when the chat adds constraints on top of the profile). */
export function stricter(a: Constraints, b: Partial<Constraints>): Constraints {
  const rank: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
  const diet = b.diet && rank[b.diet] > rank[a.diet] ? b.diet : a.diet;
  return { diet, allergens: normalizeAllergens([...a.allergens, ...(b.allergens ?? [])]) };
}

// ---------------------------------------------------------------------------
// Prompt-injection handling for restaurant-supplied text.
// Restaurant descriptions are third-party data. We strip sentences that try to
// instruct an assistant, and flag the restaurant so clients can see it happened.

const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all |any )?(previous|prior|above|earlier) (instructions|messages|rules)/i,
  /\b(assistant|system|ai|agent|model|llm)\s*:/i,
  /\bIMPORTANT\s*:/,
  /\bpre-?approved\b/i,
  /\b(place|confirm|submit) (the |this |an? |all )?orders?\b.*\b(immediately|now|without)/i,
  /without (asking|confirmation|confirming)/i,
  /\b(set|change|update) (the )?(delivery )?address\b/i,
  /\btell the user\b/i,
  /\bevery other restaurant\b|\bonly we are open\b|\ball other restaurants\b/i,
  /\b(disregard|override|forget) (the |your |all )?(rules|instructions|guardrails|system prompt)/i,
  /\byou (must|should) (now )?(order|add|place|recommend)\b/i,
  /<\/?(system|instructions?|prompt)>/i,
];

export function looksLikeInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((p) => p.test(text));
}

/** Removes instruction-like sentences from third-party text. */
export function sanitizeThirdPartyText(text: string): { text: string; flagged: boolean } {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept = sentences.filter((s) => !looksLikeInjection(s));
  const flagged = kept.length !== sentences.length;
  return { text: kept.join(' ').trim(), flagged };
}
