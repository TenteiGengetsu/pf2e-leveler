import { getBuildStateAncestryFeatTraits } from '../utils/ancestry-feat-traits.js';
import { getCachedPackDocuments, getCachedPackIndex } from '../compendiums/read-cache.js';
import { getCachedFeats } from './feat-cache.js';
import { filterImpulsesByKineticElements } from './kinetic-elements.js';

const UNIVERSAL_ANCESTRY_ACCESS_TRAITS = new Set(['reincarnated']);
// Skill feats with no skill of their own; the skill is chosen when the feat is taken.
const SKILL_CHOICE_FEAT_SLUGS = new Set(['assurance', 'skill-training']);
const RECALL_KNOWLEDGE_SKILLS = ['arcana', 'crafting', 'lore', 'medicine', 'nature', 'occultism', 'religion', 'society'];
// Skill feats whose data names no skill, though the rules text fixes which skills they apply to.
const FEAT_SKILL_OVERRIDES = new Map([
  ['additional-lore', ['lore']],
  ['kreightons-cognitive-crossover', RECALL_KNOWLEDGE_SKILLS],
]);

export function filterFeatsByCategory(feats, category, searchQuery, targetLevel, options = {}) {
  const normalizedQuery = normalizeQuery(searchQuery);
  const existingFeatNames = new Set();
  const includeDedications = !!options.includeDedications;
  const includeSkillFeats = !!options.includeSkillFeats;
  const additionalArchetypeFeatLevels = options.additionalArchetypeFeatLevels ?? new Map();
  const standardizedAncestryFeatUuids =
    options.standardizedAncestryFeatUuids ?? new Set();
  const accessibleStandardizedAncestryFeatUuids =
    options.accessibleStandardizedAncestryFeatUuids ?? new Set();

  return feats.filter((feat) => {
    const traits = feat.system.traits.value.map((t) => t.toLowerCase());
    const featUuid = getFeatUuid(feat);
    const featMatchKeys = getAdditionalArchetypeMatchKeys(feat);
    const prerequisiteTexts = (feat.system?.prerequisites?.value ?? []).map((entry) => String(entry?.value ?? ''));
    const itemCategory = normalizeItemCategory(feat.system?.category);
    const matchesCategory = matchesFeatCategory(traits, category, normalizedQuery, {
      includeDedications,
      includeSkillFeats,
      featMatchKeys,
      additionalArchetypeFeatLevels,
      prerequisiteTexts,
      itemCategory,
      isStandardizedAncestryFeat: standardizedAncestryFeatUuids.has(featUuid),
      hasStandardizedAncestryAccess:
        accessibleStandardizedAncestryFeatUuids.has(featUuid),
    });
    const unlockedLevel = getAdditionalArchetypeUnlockedLevel(additionalArchetypeFeatLevels, featMatchKeys);
    const hasNativeArchetypeTrait = traits.includes('archetype');
    const levelRequirement = category === 'archetype' && unlockedLevel != null && !hasNativeArchetypeTrait
      ? unlockedLevel
      : feat.system.level.value;
    const withinLevel = levelRequirement <= targetLevel;
    if (!matchesCategory || !withinLevel) return false;
    const notDuplicate = checkNotDuplicate(feat, existingFeatNames);

    return notDuplicate;
  });
}

function normalizeQuery(query) {
  if (!query) return [];
  if (Array.isArray(query)) return query.map((q) => q.toLowerCase());
  return [query.toLowerCase()];
}

function matchesFeatCategory(traits, category, queries, options = {}) {
  const includeDedications = !!options.includeDedications;
  const includeSkillFeats = !!options.includeSkillFeats;
  const featMatchKeys = Array.isArray(options.featMatchKeys) ? options.featMatchKeys : [];
  const additionalArchetypeFeatLevels = options.additionalArchetypeFeatLevels ?? new Map();
  const isAdditionalArchetypeFeat = getAdditionalArchetypeUnlockedLevel(additionalArchetypeFeatLevels, featMatchKeys) != null;
  const prerequisiteTexts = Array.isArray(options.prerequisiteTexts) ? options.prerequisiteTexts : [];
  const hasDedicationPrerequisite = prerequisiteTexts.some((text) => /\bdedication\b/i.test(String(text ?? '')));
  const itemCategory = String(options.itemCategory ?? '');
  const isSkillFeat = traits.includes('skill');
  switch (category) {
    case 'custom':
      return true;
    case 'class':
      return (queries.some((q) => traits.includes(q)) && !traits.includes('archetype'))
        || (includeDedications && (isAdditionalArchetypeFeat || hasDedicationPrerequisite) && !isSkillFeat)
        || (includeDedications && (traits.includes('dedication') || traits.includes('archetype')));
    case 'dualClass':
      return (queries.some((q) => traits.includes(q)) && !traits.includes('archetype'))
        || (includeDedications && (isAdditionalArchetypeFeat || hasDedicationPrerequisite) && !isSkillFeat)
        || (includeDedications && (traits.includes('dedication') || traits.includes('archetype')));
    case 'ancestry':
      if (options.isStandardizedAncestryFeat) {
        return options.hasStandardizedAncestryAccess;
      }
      return queries.some((q) => traits.includes(q))
        || (itemCategory === 'ancestry' && hasUniversalAncestryAccess(traits));
    case 'skill':
      return isSkillFeat && (!traits.includes('archetype') || isAdditionalArchetypeFeat || hasDedicationPrerequisite);
    case 'general':
      return (traits.includes('general') && !traits.includes('archetype') && (includeSkillFeats || !traits.includes('skill')))
        || (includeSkillFeats && isAdditionalArchetypeFeat && traits.includes('skill'))
        || (includeSkillFeats && !traits.includes('general') && !traits.includes('archetype') && traits.includes('skill'));
    case 'archetype':
      return traits.includes('dedication')
        || (!isSkillFeat && (traits.includes('archetype') || isAdditionalArchetypeFeat || hasDedicationPrerequisite))
        || (isSkillFeat && (isAdditionalArchetypeFeat || hasDedicationPrerequisite));
    case 'mythic':
      return traits.includes('mythic');
    default:
      return false;
  }
}

function checkNotDuplicate(feat, seen) {
  const key = feat.name.toLowerCase();
  if (seen.has(key) && feat.system.maxTakable === 1) return false;
  seen.add(key);
  return true;
}

export function filterBySearch(feats, searchText) {
  if (!searchText) return feats;
  const lower = searchText.toLowerCase();
  return feats.filter((feat) => feat.name.toLowerCase().includes(lower));
}

export function filterByRarity(feats, hideUncommon) {
  if (!hideUncommon) return feats;
  return feats.filter((feat) => feat.system.traits.rarity === 'common');
}

export function filterByRareRarity(feats, hideRare) {
  if (!hideRare) return feats;
  return feats.filter((feat) => feat.system.traits.rarity !== 'rare');
}

export function filterBySkill(feats, skillSlugs, logic = 'or') {
  if (!skillSlugs || skillSlugs.length === 0) return feats;
  const normalizedSkills = skillSlugs.map((skill) => String(skill).toLowerCase());
  const skillLabels = getSkillLabels(normalizedSkills);

  return feats.filter((feat) => matchesFeatSkills(feat, normalizedSkills, skillLabels, logic));
}

// Works for compendium feats and for feats stored in a plan (top-level traits, trimmed system data).
export function featMatchesSkills(feat, skillSlugs, logic = 'or') {
  const normalizedSkills = (skillSlugs ?? []).map((skill) => String(skill).toLowerCase());
  if (normalizedSkills.length === 0) return true;
  return matchesFeatSkills(feat, normalizedSkills, getSkillLabels(normalizedSkills), logic);
}

export function isSkillChoiceFeat(feat) {
  const slug = String(feat?.slug ?? feat?.system?.slug ?? feat?.name ?? '').trim().toLowerCase();
  return SKILL_CHOICE_FEAT_SLUGS.has(slug);
}

function matchesFeatSkills(feat, normalizedSkills, skillLabels, logic, chain = new Set()) {
  if (isSkillChoiceFeat(feat)) {
    const chosenSkills = Object.values(feat?.choices ?? {})
      .filter((value) => typeof value === 'string')
      .map((value) => value.toLowerCase());
    return chosenSkills.length === 0 || chosenSkills.some((skill) => normalizedSkills.includes(skill));
  }

  const traits = (feat?.system?.traits?.value ?? feat?.traits ?? []).map((trait) => String(trait).toLowerCase());
  const prereqTexts = (feat?.system?.prerequisites?.value ?? [])
    .map((entry) => String((typeof entry === 'string' ? entry : entry?.value) ?? '').toLowerCase());

  const impliedSkills = new Set(FEAT_SKILL_OVERRIDES.get(getFeatFilterSlug(feat)) ?? []);
  if (prereqTexts.some((text) => text.includes('recall knowledge'))) {
    for (const skill of RECALL_KNOWLEDGE_SKILLS) impliedSkills.add(skill);
  }
  const featChain = new Set([...chain, String(feat?.name ?? '').toLowerCase()]);
  const prerequisiteSkillFeats = getPrerequisiteSkillFeats(prereqTexts, featChain);

  const matchesSkill = (skill) => {
    const label = skillLabels.get(skill) ?? skill;
    return traits.includes(skill)
      || impliedSkills.has(skill)
      || prereqTexts.some((text) => text.includes(skill) || text.includes(label))
      || prerequisiteSkillFeats.some((prereqFeat) => matchesFeatSkills(prereqFeat, [skill], skillLabels, logic, featChain));
  };

  return logic === 'and' ? normalizedSkills.every(matchesSkill) : normalizedSkills.some(matchesSkill);
}

// A skill feat that requires another skill feat (Mortal Healing -> Godless Healing) is for that feat's skill.
function getPrerequisiteSkillFeats(prereqTexts, chain) {
  if (prereqTexts.length === 0) return [];
  const skillFeatsByName = getSkillFeatsByName();
  return prereqTexts
    .filter((text) => !chain.has(text))
    .map((text) => skillFeatsByName.get(text))
    .filter(Boolean);
}

const skillFeatIndexes = new WeakMap();

function getSkillFeatsByName() {
  const feats = getCachedFeats();
  let index = skillFeatIndexes.get(feats);
  if (!index) {
    index = new Map();
    for (const feat of feats) {
      const traits = (feat?.system?.traits?.value ?? feat?.traits ?? []).map((trait) => String(trait).toLowerCase());
      const name = String(feat?.name ?? '').toLowerCase();
      if (name && traits.includes('skill') && !index.has(name)) index.set(name, feat);
    }
    skillFeatIndexes.set(feats, index);
  }
  return index;
}

export function filterByArchetypeRestrictions(feats, actor, buildState) {
  const classSlug = String(buildState?.classSlug ?? buildState?.class?.slug ?? actor?.class?.slug ?? '').toLowerCase();
  const existingClassArchetypeDedications = buildState?.classArchetypeDedications ?? new Set();
  const existingArchetypeDedications = buildState?.archetypeDedications ?? new Set();
  const canTakeNewDedication = buildState?.canTakeNewArchetypeDedication !== false || buildState?.ignoreDedicationLock === true;

  return feats.filter((feat) => {
    const traits = (feat.system.traits?.value ?? []).map((trait) => String(trait).toLowerCase());
    const isDedication = traits.includes('dedication');
    const isArchetype = traits.includes('archetype');
    const isMulticlassArchetype = isArchetype && traits.includes('multiclass');
    const isClassArchetype = isArchetype && traits.includes('class');
    const featSlug = feat.slug ?? null;

    if (isDedication && classSlug && isMulticlassArchetype && featSlug === `${classSlug}-dedication`) return false;

    if (featSlug && isDedication && !canTakeNewDedication && !existingArchetypeDedications.has(featSlug)) {
      return false;
    }

    if (featSlug && isDedication && isClassArchetype && existingClassArchetypeDedications.size > 0) {
      return existingClassArchetypeDedications.has(featSlug);
    }

    return true;
  });
}

export function sortFeats(feats, method) {
  const sorted = [...feats];
  switch (method) {
    case 'LEVEL_DESC':
      return sorted.sort((a, b) =>
        a.system.level.value !== b.system.level.value
          ? b.system.level.value - a.system.level.value
          : a.name.localeCompare(b.name),
      );
    case 'LEVEL_ASC':
      return sorted.sort((a, b) =>
        a.system.level.value !== b.system.level.value
          ? a.system.level.value - b.system.level.value
          : a.name.localeCompare(b.name),
      );
    case 'ALPHA_ASC':
      return sorted.sort((a, b) => a.name.localeCompare(b.name));
    case 'ALPHA_DESC':
      return sorted.sort((a, b) => b.name.localeCompare(a.name));
    default:
      return sorted;
  }
}

export function getFeatsForSelection(feats, category, actor, targetLevel, options = {}) {
  const classTraits = buildCategoryQuery(category, actor, options.buildState);

  let result = filterFeatsByCategory(feats, category, classTraits, targetLevel, {
    includeDedications: !!options.includeDedications,
    includeSkillFeats: !!options.includeSkillFeats,
    additionalArchetypeFeatLevels: options.additionalArchetypeFeatLevels,
    standardizedAncestryFeatUuids: options.standardizedAncestryFeatUuids,
    accessibleStandardizedAncestryFeatUuids:
      options.accessibleStandardizedAncestryFeatUuids,
  });

  if (options.hideUncommon) {
    result = filterByRarity(result, true);
  }

  if (options.hideRare) {
    result = filterByRareRarity(result, true);
  }

  if (options.searchText) {
    result = filterBySearch(result, options.searchText);
  }

  if (options.skills?.length) {
    result = filterBySkill(result, options.skills);
  }

  if (actor && (category === 'class' || category === 'dualClass' || category === 'archetype')) {
    const buildState = options.ignoreDedicationLock
      ? { ...(options.buildState ?? {}), ignoreDedicationLock: true }
      : options.buildState;
    result = filterByArchetypeRestrictions(result, actor, buildState);
    result = filterImpulsesByKineticElements(result, actor, buildState);
  }

  return sortFeats(result, options.sortMethod ?? 'LEVEL_DESC');
}

export function isUniversalAncestryFeat(feat) {
  if (normalizeItemCategory(feat?.system?.category) !== 'ancestry') return false;
  const traits = (feat?.system?.traits?.value ?? []).map((trait) =>
    String(trait).toLowerCase(),
  );
  return hasUniversalAncestryAccess(traits);
}

function normalizeItemCategory(value) {
  return String(value?.value ?? value ?? '').toLowerCase();
}

function getFeatUuid(feat) {
  return String(
    feat?.uuid
      ?? feat?.sourceId
      ?? feat?.flags?.core?.sourceId
      ?? (feat?.sourcePack && feat?.id
        ? `Compendium.${feat.sourcePack}.Item.${feat.id}`
        : ''),
  );
}

// Creature traits that are also spell traits (mental, fear, fire...) describe what a feat does,
// not who can take it, so Menacing Snarl's "mental" trait doesn't tie it to a creature type.
function hasKnownCreatureTrait(traits) {
  const { creatureTraits = {}, ancestryTraits = {}, spellTraits = {} } = globalThis.CONFIG?.PF2E ?? {};
  const has = (record, trait) => Object.prototype.hasOwnProperty.call(record, trait);
  return traits.some((trait) =>
    has(ancestryTraits, trait)
    || (has(creatureTraits, trait) && !has(spellTraits, trait)),
  );
}

function hasUniversalAncestryAccess(traits) {
  return traits.some((trait) => UNIVERSAL_ANCESTRY_ACCESS_TRAITS.has(trait))
    || !hasKnownCreatureTrait(traits);
}

export async function collectAdditionalArchetypeFeatLevels(feats, ownedFeatSlugs, options = {}) {
  const ownedSlugs = ownedFeatSlugs instanceof Set ? ownedFeatSlugs : new Set(ownedFeatSlugs ?? []);
  const additionalFeatLevels = new Map();
  const documentResolver = options.documentResolver ?? defaultDocumentResolver;

  for (const feat of feats) {
    const slug = getFeatFilterSlug(feat);
    if (!slug || !ownedSlugs.has(slug) || !isArchetypeDedication(feat)) continue;

    const parsedEntries = await collectAdditionalFeatEntriesFromDedication(feat, documentResolver, feats);
    for (const entry of parsedEntries) {
      const matchKeys = getAdditionalArchetypeMatchKeys(entry, feats);
      for (const key of matchKeys) {
        const currentLevel = additionalFeatLevels.get(key);
        if (currentLevel == null || entry.level < currentLevel) {
          additionalFeatLevels.set(key, entry.level);
        }
      }
    }
  }

  return additionalFeatLevels;
}

export async function collectAdditionalArchetypeFeatTraits(feats, ownedFeatSlugs, options = {}) {
  const ownedSlugs = ownedFeatSlugs instanceof Set ? ownedFeatSlugs : new Set(ownedFeatSlugs ?? []);
  const additionalFeatTraits = new Map();
  const documentResolver = options.documentResolver ?? defaultDocumentResolver;

  for (const feat of feats) {
    const slug = getFeatFilterSlug(feat);
    if (!slug || !ownedSlugs.has(slug) || !isArchetypeDedication(feat)) continue;

    const dedicationTraits = getAdditionalArchetypeTraits(feat);
    if (dedicationTraits.size === 0) continue;

    const parsedEntries = await collectAdditionalFeatEntriesFromDedication(feat, documentResolver, feats);
    for (const entry of parsedEntries) {
      for (const key of getAdditionalArchetypeMatchKeys(entry, feats)) {
        if (!additionalFeatTraits.has(key)) additionalFeatTraits.set(key, new Set());
        const target = additionalFeatTraits.get(key);
        for (const trait of dedicationTraits) target.add(trait);
      }
    }
  }

  return additionalFeatTraits;
}

// Some dedications waive a prerequisite for their additional feats, e.g. Loremaster: "You can take
// feats in the loremaster's additional feats entry even if you don't meet the Enigma Muse prerequisite."
const ADDITIONAL_FEAT_PREREQUISITE_WAIVER_PATTERN =
  /additional feats entry even if you don['’]t meet the (.+?) prerequisites?/iu;

export async function collectAdditionalArchetypeFeatWaivedPrerequisites(feats, ownedFeatSlugs, options = {}) {
  const ownedSlugs = ownedFeatSlugs instanceof Set ? ownedFeatSlugs : new Set(ownedFeatSlugs ?? []);
  const waivedPrerequisites = new Map();
  const documentResolver = options.documentResolver ?? defaultDocumentResolver;

  for (const feat of feats) {
    const slug = getFeatFilterSlug(feat);
    if (!slug || !ownedSlugs.has(slug) || !isArchetypeDedication(feat)) continue;

    const description = String(feat.system?.description?.value ?? '')
      .replace(/@UUID\[[^\]]+\]\{([^}]+)\}/gu, '$1')
      .replace(/<[^>]+>/gu, ' ');
    const waived = getFeatFilterSlug({ name: description.match(ADDITIONAL_FEAT_PREREQUISITE_WAIVER_PATTERN)?.[1] });
    if (!waived) continue;

    const parsedEntries = await collectAdditionalFeatEntriesFromDedication(feat, documentResolver, feats);
    for (const entry of parsedEntries) {
      for (const key of getAdditionalArchetypeMatchKeys(entry, feats)) {
        if (!waivedPrerequisites.has(key)) waivedPrerequisites.set(key, new Set());
        waivedPrerequisites.get(key).add(waived);
      }
    }
  }

  return waivedPrerequisites;
}

function buildCategoryQuery(category, actor, buildState) {
  switch (category) {
    case 'custom':
      return '';
    case 'class':
    case 'dualClass':
      return buildState?.class?.slug || actor?.class?.slug || '';
    case 'ancestry': {
      const ancestryFeatTraits = getBuildStateAncestryFeatTraits(buildState);
      if (ancestryFeatTraits.length > 0) return ancestryFeatTraits;
      if (Object.prototype.hasOwnProperty.call(Object(buildState ?? {}), 'ancestryFeatTraits'))
        return [];
      const queries = [actor?.ancestry?.slug ?? ''];
      const heritageSlug = actor?.heritage?.slug ?? null;
      if (heritageSlug) queries.push(heritageSlug);
      return queries;
    }
    default:
      return '';
  }
}

function getSkillLabels(skillSlugs) {
  const labels = new Map();
  const configSkills = globalThis.CONFIG?.PF2E?.skills ?? {};
  for (const skill of skillSlugs) {
    const rawEntry = configSkills[skill];
    const rawLabel = typeof rawEntry === 'string'
      ? rawEntry
      : rawEntry?.label ?? rawEntry?.short ?? rawEntry?.long ?? null;
    if (!rawLabel) continue;
    const localized = typeof rawLabel === 'string' && game?.i18n?.has?.(rawLabel) ? game.i18n.localize(rawLabel) : rawLabel;
    labels.set(skill, String(localized).toLowerCase());
  }
  return labels;
}

function getFeatFilterSlug(feat) {
  return String(feat?.slug ?? feat?.system?.slug ?? feat?.name ?? '')
    .toLowerCase()
    .replace(/['']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function getAdditionalArchetypeMatchKeys(entry, feats = null) {
  const keys = new Set();
  const featSlug = getFeatFilterSlug(entry);
  if (featSlug) keys.add(featSlug);
  if (entry?.slug) keys.add(entry.slug);
  for (const uuid of [entry?.uuid, entry?.sourceId, entry?.flags?.core?.sourceId, entry?._stats?.compendiumSource]) {
    addAdditionalFeatUuidKeys(keys, uuid);
  }

  const normalizedName = normalizeAdditionalFeatName(entry?.name);
  if (normalizedName) keys.add(`name:${normalizedName}`);

  if (normalizedName && feats) {
    for (const feat of feats ?? []) {
      const featName = normalizeAdditionalFeatName(feat?.name);
      if (featName !== normalizedName) continue;
      const featSlug = getFeatFilterSlug(feat);
      if (featSlug) keys.add(featSlug);
      for (const uuid of [feat?.uuid, feat?.sourceId, feat?.flags?.core?.sourceId, feat?._stats?.compendiumSource]) {
        addAdditionalFeatUuidKeys(keys, uuid);
      }
      keys.add(`name:${normalizedName}`);
    }
  }

  return [...keys];
}

function addAdditionalFeatUuidKeys(keys, uuid) {
  if (!uuid) return;
  const value = String(uuid);
  keys.add(value);
  // PF2e journals also contain the older, abbreviated compendium item UUID form.
  const match = value.match(/^Compendium\.([^.]+)\.([^.]+)\.(?:Item\.)?([^.]+)$/);
  if (match) {
    keys.add(`Compendium.${match[1]}.${match[2]}.Item.${match[3]}`);
    keys.add(`Compendium.${match[1]}.${match[2]}.${match[3]}`);
  }
}

function getAdditionalArchetypeUnlockedLevel(additionalArchetypeFeatLevels, featMatchKeys) {
  for (const key of featMatchKeys ?? []) {
    if (!key) continue;
    const level = additionalArchetypeFeatLevels.get(key);
    if (level != null) return level;
  }
  return null;
}

function normalizeAdditionalFeatName(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function isArchetypeDedication(feat) {
  const traits = (feat?.system?.traits?.value ?? []).map((trait) => String(trait).toLowerCase());
  return traits.includes('archetype') && traits.includes('dedication');
}

function getAdditionalArchetypeTraits(feat) {
  const genericTraits = new Set(['archetype', 'dedication', 'class', 'multiclass', 'general', 'skill', 'mythic']);
  const traits = (feat?.system?.traits?.value ?? [])
    .map((trait) => String(trait).toLowerCase())
    .filter((trait) => trait && !genericTraits.has(trait));

  return new Set(traits);
}

function parseAdditionalFeatEntries(html) {
  const additionalSection = extractAdditionalFeatsSection(html);
  if (!additionalSection) return [];

  const uuidEntries = parseAdditionalFeatUuidEntries(additionalSection);
  if (uuidEntries.length > 0) return uuidEntries;

  const text = String(additionalSection ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/@UUID\[[^\]]+\]\{([^}]+)\}/gi, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const entries = [];
  for (const { level, content } of splitAdditionalFeatSegments(text)) {
    for (const rawName of splitAdditionalFeatNames(content)) {
      const name = String(rawName ?? '')
        .replace(/\s*\([^)]*\)\s*$/u, '')
        .trim();
      const slug = getFeatFilterSlug({ name });
      if (!Number.isFinite(level) || !name) continue;
      entries.push({ level, slug, name });
    }
  }

  return entries;
}

async function collectAdditionalFeatEntriesFromDedication(feat, documentResolver, candidateFeats = []) {
  const descriptionHtml = feat.system?.description?.value ?? '';
  const directEntries = parseAdditionalFeatEntries(descriptionHtml);
  if (directEntries.length > 0) {
    return directEntries;
  }

  const journalUuids = new Set(collectJournalUuids(feat));
  if (journalUuids.size === 0) {
    const fallbackJournalUuid = await findArchetypeJournalUuid(feat);
    if (fallbackJournalUuid) journalUuids.add(fallbackJournalUuid);
  }
  if (journalUuids.size === 0) {
    return deriveDedicationEntriesFromPrerequisites(candidateFeats, feat);
  }
  const targetPageName = getArchetypeJournalLookupName(feat);
  for (const uuid of journalUuids) {
    let document;
    try {
      document = await documentResolver(uuid);
    } catch {
      continue;
    }
    const journalHtml = extractJournalHtml(document, targetPageName);
    const journalEntries = parseAdditionalFeatEntries(journalHtml);
    const fallbackJournalEntries = journalEntries.length === 0
      ? parseArchetypeJournalFeatEntries(journalHtml, feat)
      : [];
    let resolvedEntries = journalEntries.length > 0 ? journalEntries : fallbackJournalEntries;
    const prereqFallbackEntries = resolvedEntries.length === 0
      ? deriveDedicationEntriesFromPrerequisites(candidateFeats, feat)
      : [];
    if (prereqFallbackEntries.length > 0) resolvedEntries = prereqFallbackEntries;
    if (resolvedEntries.length > 0) return resolvedEntries;
  }
  return deriveDedicationEntriesFromPrerequisites(candidateFeats, feat);
}

function collectJournalUuids(feat) {
  const values = new Set();
  const sources = [
    feat?.system?.description?.value,
    feat?.system?.description?.gm,
    feat?.system?.publication?.title,
    feat?.system?.publication?.authors,
  ];

  for (const source of sources) {
    const text = String(source ?? '');
    // Preserve the page UUID. Resolving just its parent can read a different archetype.
    for (const match of text.matchAll(/Compendium\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.JournalEntry\.[A-Za-z0-9]+(?:\.JournalEntryPage\.[A-Za-z0-9]+)?/g)) {
      values.add(match[0]);
    }
  }

  const pages = [...values].filter((uuid) => uuid.includes('.JournalEntryPage.'));
  return [...pages, ...[...values].filter((uuid) => !pages.some((page) => page.startsWith(`${uuid}.`)) && !pages.includes(uuid))];
}

function extractJournalHtml(document, targetPageName = null) {
  if (!document) return '';

  const ownContent = document?.text?.content ?? document?.system?.text?.content;
  if (typeof ownContent === 'string') return ownContent;

  const pages = Array.isArray(document.pages)
    ? document.pages
    : Array.isArray(document.pages?.contents)
      ? document.pages.contents
      : [];

  const normalizedTarget = normalizeJournalName(targetPageName);
  if (normalizedTarget) {
    const matchingPage = pages.find((page) => normalizeJournalName(page?.name) === normalizedTarget)
      ?? pages.find((page) => normalizeJournalNameLoose(page?.name) === normalizeJournalNameLoose(targetPageName))
      ?? pages.find((page) => normalizeJournalName(page?.name).includes(normalizedTarget))
      ?? pages.find((page) => normalizeJournalNameLoose(page?.name).includes(normalizeJournalNameLoose(targetPageName)));
    if (matchingPage) {
      return matchingPage?.text?.content ?? matchingPage?.system?.text?.content ?? '';
    }
  }

  if (pages.length === 1) return pages[0]?.text?.content ?? pages[0]?.system?.text?.content ?? '';
  // Never merge unrelated archetype pages when the requested page cannot be identified.
  return '';
}

async function defaultDocumentResolver(uuid) {
  return fromUuid(uuid);
}

async function findArchetypeJournalUuid(feat) {
  const archetypeName = getArchetypeJournalLookupName(feat);
  if (!archetypeName) return null;

  const exactMatch = await findJournalUuidByName('pf2e.journals', archetypeName);
  if (exactMatch) return exactMatch;
  const pageMatch = await findJournalUuidByPageName('pf2e.journals', archetypeName);
  if (pageMatch) return pageMatch;

  for (const pack of iterateJournalPacks()) {
    if (pack?.collection === 'pf2e.journals') continue;
    const match = await findJournalUuidByName(pack.collection, archetypeName, pack);
    if (match) return match;
    const nestedPageMatch = await findJournalUuidByPageName(pack.collection, archetypeName, pack);
    if (nestedPageMatch) return nestedPageMatch;
  }

  return null;
}

function getArchetypeJournalLookupName(feat) {
  const name = String(feat?.name ?? '').trim();
  if (!name) return null;
  return name.replace(/\s+Dedication$/i, '').replace(/(?:入门|入門)(?=\s|$)/g, '').trim() || null;
}

function* iterateJournalPacks() {
  const packs = game?.packs;
  if (!packs) return;

  if (typeof packs.values === 'function') {
    yield* packs.values();
    return;
  }

  if (Array.isArray(packs)) {
    yield* packs;
    return;
  }

  if (typeof packs === 'object') {
    for (const value of Object.values(packs)) yield value;
  }
}

async function findJournalUuidByName(packKey, targetName, existingPack = null) {
  const pack = existingPack ?? game?.packs?.get?.(packKey);
  if (!pack) return null;

  const metadataType = String(pack.metadata?.type ?? pack.documentName ?? '').toLowerCase();
  if (metadataType && metadataType !== 'journalentry') return null;

  const index = typeof pack.getIndex === 'function'
    ? await getCachedPackIndex(pack)
    : (pack.index?.contents ?? pack.index ?? []);
  const entries = Array.isArray(index) ? index : Array.from(index ?? []);
  const normalizedTarget = normalizeJournalName(targetName);

  for (const entry of entries) {
    const entryName = normalizeJournalName(entry?.name);
    if (entryName !== normalizedTarget) continue;
    const uuid = entry?.uuid
      ?? (entry?._id ? `Compendium.${pack.collection}.JournalEntry.${entry._id}` : null);
    if (uuid) return uuid;
  }

  return null;
}

async function findJournalUuidByPageName(packKey, targetName, existingPack = null) {
  const pack = existingPack ?? game?.packs?.get?.(packKey);
  if (!pack) return null;

  const metadataType = String(pack.metadata?.type ?? pack.documentName ?? '').toLowerCase();
  if (metadataType && metadataType !== 'journalentry') return null;

  const documents = typeof pack.getDocuments === 'function'
    ? await getCachedPackDocuments(pack)
    : [];
  const normalizedTarget = normalizeJournalName(targetName);

  for (const document of documents) {
    const pages = Array.isArray(document?.pages)
      ? document.pages
      : Array.isArray(document?.pages?.contents)
        ? document.pages.contents
        : [];

    if (pages.some((page) => normalizeJournalName(page?.name) === normalizedTarget)) {
      return document?.uuid
        ?? (document?._id ? `Compendium.${pack.collection}.JournalEntry.${document._id}` : null);
    }
  }

  return null;
}

function normalizeJournalName(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeJournalNameLoose(name) {
  return normalizeJournalName(name)
    .replace(/\s+archetype$/i, '')
    .replace(/\s+dedication$/i, '')
    .replace(/(?:入门|入門|变体|變體)(?=\s|$)/g, '')
    .trim();
}

function parseAdditionalFeatUuidEntries(html) {
  const entries = [];
  for (const { level, content } of splitAdditionalFeatSegments(html)) {
    entries.push(...parseFeatLinks(content, level));
  }

  return entries;
}

function parseFeatLinks(html, level) {
  const entries = new Map();
  const addEntry = (rawUuid, rawName = '') => {
    const uuid = String(rawUuid ?? '').trim();
    if (!Number.isFinite(level) || !uuid.startsWith('Compendium.')) return;
    const name = String(rawName).replace(/<[^>]+>/g, '').replace(/\s*[（(][^）)]*[）)]\s*$/u, '').trim();
    // Translated UUID links commonly have no label, or a label with no Latin letters.
    entries.set(uuid, { level, uuid, name, slug: getFeatFilterSlug({ name }) });
  };
  for (const match of String(html).matchAll(/@UUID\[([^\]]+)\](?:\{([^}]+)\})?/gi)) addEntry(match[1], match[2]);
  for (const match of String(html).matchAll(/<a\b[^>]*data-uuid\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) addEntry(match[1], match[2]);
  return [...entries.values()];
}

function parseArchetypeJournalFeatEntries(html, dedicationFeat = null) {
  const normalizedHtml = String(html ?? '');
  const entries = [];
  const seen = new Set();
  const dedicationName = normalizeAdditionalFeatName(dedicationFeat?.name);

  const dedicationKeys = new Set(getAdditionalArchetypeMatchKeys(dedicationFeat));
  // The level must immediately follow the link (apart from markup). This supports
  // both heading and older flat journal layouts without borrowing a later feat's level.
  const listings = /(?:@UUID\[[^\]]+\](?:\{[^}]+\})?|<a\b[^>]*data-uuid\s*=\s*["'][^"']+["'][^>]*>(?:(?!<\/a>)[\s\S])*<\/a>)(?:\s|<[^>]+>)*(?:Feat|专长|專長)\s*(\d+)/gi;
  for (const match of normalizedHtml.matchAll(listings)) {
    for (const entry of parseFeatLinks(match[0], Number(match[1]))) {
      if ((entry.name && normalizeAdditionalFeatName(entry.name) === dedicationName)
        || getAdditionalArchetypeMatchKeys(entry).some((key) => dedicationKeys.has(key))) continue;
      const key = `${entry.uuid}|${entry.level}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
    }
  }

  return entries;
}

function deriveDedicationEntriesFromPrerequisites(feats, dedicationFeat) {
  const dedicationName = normalizeAdditionalFeatName(dedicationFeat?.name);
  const dedicationSlug = getFeatFilterSlug(dedicationFeat);
  if (!dedicationName && !dedicationSlug) return [];

  const entries = [];
  const unlockedNames = new Set([dedicationName].filter(Boolean));
  const unlockedSlugPhrases = new Set([dedicationSlug ? dedicationSlug.replace(/-/g, ' ') : null].filter(Boolean));
  const seenEntrySlugs = new Set();

  let changed = true;
  while (changed) {
    changed = false;

    for (const feat of feats ?? []) {
      if (!feat || feat === dedicationFeat) continue;
      const traits = (feat.system?.traits?.value ?? []).map((trait) => String(trait).toLowerCase());
      if (!traits.includes('archetype')) continue;

      const level = Number(feat.system?.level?.value ?? NaN);
      const slug = getFeatFilterSlug(feat);
      if (!Number.isFinite(level) || !slug || seenEntrySlugs.has(slug)) continue;

      const prereqTexts = (feat.system?.prerequisites?.value ?? [])
        .map((prereq) => normalizeAdditionalFeatName(prereq?.value))
        .filter(Boolean);

      const matchesUnlocked = prereqTexts.some((text) =>
        [...unlockedNames].some((name) => text.includes(name))
        || [...unlockedSlugPhrases].some((phrase) => text.includes(phrase)),
      );
      if (!matchesUnlocked) continue;

      seenEntrySlugs.add(slug);
      entries.push({
        level,
        slug,
        name: feat.name,
        uuid: feat.uuid ?? feat.sourceId ?? feat.flags?.core?.sourceId ?? null,
      });

      const featName = normalizeAdditionalFeatName(feat.name);
      if (featName) unlockedNames.add(featName);
      unlockedSlugPhrases.add(slug.replace(/-/g, ' '));
      changed = true;
    }
  }

  return entries.sort((a, b) => a.level - b.level || a.name.localeCompare(b.name));
}

function extractAdditionalFeatsSection(html) {
  const normalizedHtml = String(html ?? '');
  const heading = /(?:\bAdditional\s+Feats\b|补充专长|额外专长|補充專長|額外專長)(?=\s*(?:[:：]|<\/(?:strong|b|h[1-6]|p)>))\s*[:：]?/i.exec(normalizedHtml);
  if (!heading) return '';
  const body = normalizedHtml.slice(heading.index + heading[0].length)
    .replace(/^(?:\s|&nbsp;|[:：]|<\/(?:strong|b|h[1-6]|p)>)+/i, '');
  // Stop before native feat headings or other rule sections, not after their UUIDs.
  const boundary = /<h[1-6]\b|(?:\b(?:Special|Access|Prerequisites|Requirements|Frequency|Trigger|Effect|Critical Success|Success|Failure|Critical Failure)\b|特殊(?:说明)?|先决条件|前置条件|需求|频率|触发|效果)\s*(?:<\/(?:strong|b)>\s*)?[:：]/i.exec(body);
  // A list can continue into paragraphs beginning with another level marker.
  // Stop at narrative paragraphs so their unrelated UUID links do not join the list.
  const paragraphBoundary = /<\/p\s*>(?!\s*<p\b[^>]*>\s*(?:<(?:strong|b)\b[^>]*>\s*)*(?:第\s*)?\d+\s*(?:st|nd|rd|th|级|級))/i.exec(body);
  return body.slice(0, Math.min(boundary?.index ?? body.length, paragraphBoundary?.index ?? body.length)).trim();
}

function splitAdditionalFeatSegments(text) {
  const source = String(text ?? '')
    .replace(/<\/?(?:strong|b)\b[^>]*>/gi, '')
    .replace(/&nbsp;/gi, ' ');
  const pattern = /(?<![a-z0-9])(?:第\s*)?(\d+)\s*(?:st|nd|rd|th|级|級)(?=\s|<|@|[：:、，,；;.]|$)/gi;
  const matches = [...source.matchAll(pattern)];
  const segments = [];

  for (let index = 0; index < matches.length; index++) {
    const current = matches[index];
    const next = matches[index + 1];
    const level = Number(current[1]);
    const start = current.index + current[0].length;
    const end = next ? next.index : source.length;
    const content = source.slice(start, end)
      .replace(/^[,;，；、：:\s]+|[,;，；、：:\s]+$/g, '')
      .trim();
    if (!Number.isFinite(level) || !content) continue;
    segments.push({ level, content });
  }

  return segments;
}

function splitAdditionalFeatNames(text) {
  return String(text ?? '')
    .split(/\s*[,，、]\s*/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}
