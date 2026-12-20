import { INITIAL_SKILL_RETRAIN_SOURCE_TYPE, PLAN_STATUS, MIN_PLAN_LEVEL, MAX_LEVEL, SPELLBOOK_CLASSES, SUBCLASS_TAGS, MODULE_ID } from '../constants.js';
import { ClassRegistry } from '../classes/registry.js';
import { getChoicesForLevel, getGradualBoostGroupLevels, getSkillFeatRestriction, getSkillIncreaseSelection } from '../classes/progression.js';
import { featMatchesSkills } from '../feats/feat-filter.js';
import { resolveSubclassSpells } from '../data/subclass-spells.js';
import { computeBuildState, getIntelligenceBenefitCount } from './build-state.js';
import { checkPrerequisites } from '../prerequisites/prerequisite-checker.js';
import { parseAllPrerequisiteNodes } from '../prerequisites/parsers.js';
import { PLAN_FEAT_KEYS } from '../utils/feat-skill-rules.js';
import { getAllPlannedFeatsWithTakenLevel } from './plan-model.js';
import { getSpellbookBonusCantripSelectionCount } from './spellbook-feats.js';
import { resolveClassEdition } from '../classes/editions.js';
import { getRequiredSignatureSpellRanks } from '../utils/signature-spells.js';
import { getFeatGrantCompletion } from './feat-grants.js';
import { getMaxSkillRank } from '../utils/pf2e-api.js';
import { collectArchetypeSpellcastingConfigs } from '../utils/spellcasting-support.js';
import { doesFeatMatchRequiredSecondLevelClassFeat, getRequiredSecondLevelClassFeatForActor } from '../classes/class-archetype-requirements.js';
import { normalizeSkillSlug } from '../utils/skill-slugs.js';

// Custom feats are free-form bonus picks, usually granted with their prerequisites waived.
const PREREQUISITE_CHECKED_FEAT_KEYS = PLAN_FEAT_KEYS.filter((key) => key !== 'customFeats');

export function validatePlan(plan, options = {}, actor = null) {
  const classDef = ClassRegistry.get(plan.classSlug, actor);
  if (!classDef) return { valid: false, errors: ['Unknown class'] };

  const levelResults = {};
  for (let level = MIN_PLAN_LEVEL; level <= MAX_LEVEL; level++) {
    levelResults[level] = validateLevel(plan, classDef, level, options, actor);
  }

  const hasErrors = Object.values(levelResults).some((r) => r.status === PLAN_STATUS.INCOMPLETE);
  const hasWarnings = Object.values(levelResults).some((r) => r.status === PLAN_STATUS.WARNING);

  return {
    valid: !hasErrors,
    hasWarnings,
    levelResults,
  };
}

export function validateLevel(plan, classDef, level, options = {}, actor = null) {
  const choices = getChoicesForLevel(classDef, level, options);
  if (choices.length === 0) return { status: PLAN_STATUS.EMPTY, issues: [] };

  const levelData = plan.levels[level];
  if (!levelData) return { status: PLAN_STATUS.INCOMPLETE, issues: [game.i18n.localize('PF2E_LEVELER.INTERFACE.NO_SELECTIONS')] };

  const issues = [];
  let hasWarning = false;

  for (const choice of choices) {
    const issue = validateChoice(choice, levelData, level, plan, classDef, options, actor);
    if (issue) {
      if (issue.severity === 'error') {
        issues.push(issue);
      } else {
        issues.push(issue);
        hasWarning = true;
      }
    }
  }

  const grantIssues = validateFeatGrantChoices(levelData);
  for (const issue of grantIssues) {
    issues.push(issue);
    if (issue.severity !== 'error') hasWarning = true;
  }

  const retrainIssues = validateRetrains(levelData, level, plan, actor);
  for (const issue of retrainIssues) {
    issues.push(issue);
    if (issue.severity !== 'error') hasWarning = true;
  }

  const plannedFeatIssues = validatePlannedFeatsAgainstBuild(plan, level, actor);
  if (plannedFeatIssues.length > 0) {
    issues.push(...plannedFeatIssues);
    hasWarning = true;
  }

  if (issues.some((i) => i.severity === 'error')) {
    return { status: PLAN_STATUS.INCOMPLETE, issues };
  }
  if (hasWarning) {
    return { status: PLAN_STATUS.WARNING, issues };
  }
  return { status: PLAN_STATUS.COMPLETE, issues: [] };
}

function validatePlannedFeatsAgainstBuild(plan, level, actor) {
  if (!isPlannedAheadOfActor(level, actor)) return [];

  const prerequisiteIssues = findUnmetFeatPrerequisites(plan, level, actor).map(({ feat, unmet }) => ({
    severity: 'warning',
    message: game.i18n.format('PF2E_LEVELER.INTERFACE.UNMET_FEAT', { name: feat.name ?? game.i18n.localize('PF2E_LEVELER.INTERFACE.FEAT'), requirements: unmet.join(', ') }),
  }));
  return [...prerequisiteIssues, ...findRedundantSkillTrainingChoices(plan, level, actor)];
}

// Re-checked on every validation so a change at an earlier level surfaces on the feats planned after it.
export function findUnmetFeatPrerequisites(plan, level, actor) {
  if (!isPlannedAheadOfActor(level, actor)) return [];

  // Feats taken through an additional archetype can have prerequisites waived, which the build state can't see.
  const feats = PREREQUISITE_CHECKED_FEAT_KEYS
    .flatMap((key) => plan?.levels?.[level]?.[key] ?? [])
    .filter((feat) => !feat?.additionalArchetype && parseAllPrerequisiteNodes(feat).length > 0);
  if (feats.length === 0) return [];

  const buildState = computeBuildState(actor, plan, level);
  return feats.flatMap((feat) => {
    const check = checkPrerequisites(feat, buildState);
    if (check.met !== false) return [];
    const unmet = check.results.filter((result) => result.met === false).map((result) => result.text);
    return [{ feat, unmet }];
  });
}

function findRedundantSkillTrainingChoices(plan, level, actor) {
  const choices = PLAN_FEAT_KEYS
    .flatMap((key) => plan?.levels?.[level]?.[key] ?? [])
    .flatMap((feat) => (feat?.dynamicSkillRules ?? [])
      .filter(isPlainSkillTrainingChoiceRule)
      .map((rule) => ({ feat, skill: normalizeSkillSlug(rule.skill) })));
  if (choices.length === 0) return [];

  const skillsBeforeLevel = computeBuildState(actor, plan, level - 1).skills ?? {};
  return choices
    .filter(({ skill }) => (skillsBeforeLevel[skill] ?? 0) >= 1)
    .map(({ feat, skill }) => ({
      severity: 'warning',
      message: game.i18n.format('PF2E_LEVELER.INTERFACE.ALREADY_TRAINED', { name: feat.name ?? game.i18n.localize('PF2E_LEVELER.INTERFACE.FEAT'), skill: humanizeSkillSlug(skill) }),
    }));
}

// Choices that upgrade an already-trained skill (valueIfAlreadyTrained) are allowed to pick one.
function isPlainSkillTrainingChoiceRule(rule) {
  return String(rule?.source ?? '').startsWith('choice:')
    && Number(rule.value) === 1
    && rule.valueIfAlreadyTrained == null;
}

function isPlannedAheadOfActor(level, actor) {
  if (!actor) return false;
  return level > Number(actor.system?.details?.level?.value ?? 0);
}

function validateFeatGrantChoices(levelData) {
  const requirements = collectLevelGrantRequirements(levelData);
  if (requirements.length === 0) return [];

  const completion = getFeatGrantCompletion(levelData, requirements);
  const issues = [];

  for (const requirement of requirements) {
    const status = completion[requirement.id];
    const sourceName = requirement.sourceFeatName ?? requirement.featName ?? game.i18n.localize('PF2E_LEVELER.INTERFACE.FEAT');
    const kind = humanizeGrantKind(requirement.kind);

    if (requirement.confidence === 'manual-required' && !getStoredGrant(levelData, requirement.id)?.manual) {
      issues.push({
        severity: 'warning',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.CONFIGURE_GRANT', { name: sourceName, kind }),
      });
      continue;
    }

    if (status?.required != null && status.selected < status.required) {
      issues.push({
        severity: 'error',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_GRANTS', { name: sourceName, count: status.required - status.selected, kind }),
      });
    }
  }

  return issues;
}

function collectLevelGrantRequirements(levelData) {
  const requirements = [];
  const featKeys = ['classFeats', 'skillFeats', 'generalFeats', 'ancestryFeats', 'archetypeFeats', 'mythicFeats', 'dualClassFeats', 'customFeats'];

  for (const key of featKeys) {
    for (const feat of levelData?.[key] ?? []) {
      for (const requirement of feat?.grantRequirements ?? []) {
        requirements.push({
          ...requirement,
          sourceFeatName: requirement.sourceFeatName ?? feat.name,
          sourceFeatUuid: requirement.sourceFeatUuid ?? feat.uuid,
        });
      }
    }
  }

  return requirements;
}

function getStoredGrant(levelData, requirementId) {
  return (levelData?.featGrants ?? []).find((entry) => entry?.requirementId === requirementId) ?? null;
}

function humanizeGrantKind(kind) {
  if (kind === 'formula') return game.i18n.localize('PF2E_LEVELER.INTERFACE.GRANT_FORMULA');
  if (kind === 'spell') return game.i18n.localize('PF2E_LEVELER.INTERFACE.GRANT_SPELL');
  if (kind === 'item') return game.i18n.localize('PF2E_LEVELER.INTERFACE.GRANT_ITEM');
  return game.i18n.localize('PF2E_LEVELER.INTERFACE.GRANT_FEAT');
}

function validateRetrains(levelData, level, plan, actor) {
  return [...validateFeatRetrains(levelData, actor), ...validateSkillRetrains(levelData, level, plan)];
}

function validateFeatRetrains(levelData, actor) {
  const issues = [];
  for (const retrain of levelData?.retrainedFeats ?? []) {
    const originalName = retrain?.original?.name ?? 'Original feat';
    if (!retrain?.replacement?.uuid) {
      issues.push({
        severity: 'error',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_REPLACEMENT_FEAT', { name: originalName }),
      });
    }
    if (retrain?.original && actor && !findActorFeat(actor, retrain.original)) {
      issues.push({
        severity: 'warning',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_ORIGINAL_FEAT', { name: originalName }),
      });
    }
  }
  return issues;
}

function findActorFeat(actor, original) {
  const items = actor?.items?.filter?.((item) => item?.type === 'feat') ?? [];
  return items.find((item) => (original.actorItemId && [item.id, item._id].includes(original.actorItemId)) || (original.uuid && item.uuid === original.uuid) || (original.sourceId && (item.sourceId === original.sourceId || item.flags?.core?.sourceId === original.sourceId)) || (original.slug && item.slug === original.slug)) ?? null;
}

function validateSkillRetrains(levelData, level, plan) {
  const issues = [];
  for (const retrain of levelData?.retrainedSkillIncreases ?? []) {
    const original = retrain?.original;
    const replacement = retrain?.replacement;
    const originalLabel = humanizeSkillSlug(original?.skill ?? 'Original skill');

    if (!replacement?.skill) {
      issues.push({
        severity: 'error',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_REPLACEMENT_SKILL', { name: originalLabel }),
      });
    }

    if (replacement?.toRank != null && original?.toRank != null && Number(replacement.toRank) > Number(original.toRank)) {
      issues.push({
        severity: 'error',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.RETRAIN_RANK', { skill: humanizeSkillSlug(replacement.skill), rank: original.toRank }),
      });
    }

    const fromLevel = Number(retrain?.fromLevel);
    if (!isInitialSkillRetrain(retrain) && !findPlannedSkillIncrease(plan, fromLevel, original)) {
      issues.push({
        severity: 'warning',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_ORIGINAL_INCREASE', { name: originalLabel }),
      });
    }

    const maxRank = getMaxSkillRank(Number.isFinite(fromLevel) ? fromLevel : level);
    if (replacement?.toRank != null && Number(replacement.toRank) > maxRank) {
      issues.push({
        severity: 'warning',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.SKILL_RANK_LIMIT', { skill: humanizeSkillSlug(replacement.skill), rank: replacement.toRank, max: maxRank, level: fromLevel }),
      });
    }
  }
  return issues;
}

function isInitialSkillRetrain(retrain) {
  if (retrain?.sourceType === INITIAL_SKILL_RETRAIN_SOURCE_TYPE) return true;
  const original = retrain?.original;
  return Number(retrain?.fromLevel) === 1 && Number(original?.fromRank) === 0 && Number(original?.toRank) === 1;
}

function findPlannedSkillIncrease(plan, level, original) {
  if (!Number.isFinite(level) || !original?.skill) return null;
  const increases = [...(plan?.levels?.[level]?.skillIncreases ?? []), ...(plan?.levels?.[level]?.customSkillIncreases ?? [])];
  const skill = String(original.skill ?? '')
    .trim()
    .toLowerCase();
  const toRank = Number(original.toRank);
  return (
    increases.find(
      (increase) =>
        String(increase?.skill ?? '')
          .trim()
          .toLowerCase() === skill && Number(increase?.toRank) === toRank,
    ) ?? null
  );
}

function humanizeSkillSlug(skill) {
  return String(skill ?? '')
    .split(/[-_]/g)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function validateChoice(choice, levelData, level, plan, classDef, options, actor) {
  switch (choice.type) {
    case 'abilityBoosts':
      return validateBoosts(levelData, choice.count, level, plan, actor);
    case 'classFeat':
      return validateClassFeat(levelData.classFeats, level, actor);
    case 'skillFeat':
      return validateSkillFeat(levelData.skillFeats, getSkillFeatRestriction(classDef, level, actor));
    case 'generalFeat':
      return validateFeatSlot(levelData.generalFeats, game.i18n.localize('PF2E_LEVELER.SECTIONS.GENERAL_FEAT'));
    case 'ancestryFeat':
      return validateFeatSlot(levelData.ancestryFeats, game.i18n.localize('PF2E_LEVELER.SECTIONS.ANCESTRY_FEAT'));
    case 'archetypeFeat':
      return validateOptionalFeatSlot(levelData.archetypeFeats, game.i18n.localize('PF2E_LEVELER.INTERFACE.ARCHETYPE_FEAT'));
    case 'mythicFeat':
      return validateFeatSlot(levelData.mythicFeats, game.i18n.localize('PF2E_LEVELER.SECTIONS.MYTHIC_FEAT'));
    case 'dualClassFeat':
      return validateFeatSlot(levelData.dualClassFeats, game.i18n.localize('PF2E_LEVELER.SECTIONS.DUAL_CLASS_FEAT'));
    case 'skillIncrease':
      if (optionsSkipHistoricalSkillIncrease(options, level)) return null;
      return validateSkillIncrease(levelData, level, choice);
    case 'spells':
      return validateSpells(levelData, level, classDef, actor, plan);
    default:
      return null;
  }
}

function validateOptionalFeatSlot(feats, label) {
  if (!Array.isArray(feats) || feats.length === 0) return null;
  return validateFeatSlot(feats, label);
}

function optionsSkipHistoricalSkillIncrease(options, level) {
  const hiddenLevels = options?.skipHistoricalSkillIncreaseLevels;
  return hiddenLevels instanceof Set ? hiddenLevels.has(level) : false;
}

function validateBoosts(levelData, expectedCount, level, plan, actor) {
  const boosts = levelData.abilityBoosts;
  if (!boosts || boosts.length === 0) {
    return { severity: 'error', message: game.i18n.localize('PF2E_LEVELER.INTERFACE.NO_BOOSTS') };
  }
  const unique = new Set(boosts);
  if (unique.size !== boosts.length) {
    return { severity: 'error', message: game.i18n.localize('PF2E_LEVELER.INTERFACE.DUPLICATE_BOOSTS') };
  }
  if (boosts.length !== expectedCount) {
    return {
      severity: 'error',
      message: game.i18n.format('PF2E_LEVELER.INTERFACE.BOOST_COUNT', { count: expectedCount, selected: boosts.length }),
    };
  }

  if (expectedCount === 1) {
    const duplicate = findDuplicateGradualBoost(level, plan);
    if (duplicate) {
      return {
        severity: 'error',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.DUPLICATE_GRADUAL_BOOST', { ability: duplicate.toUpperCase() }),
      };
    }
  }

  const intBenefitCount = getIntBenefitCount(levelData, level, plan, actor);
  if ((levelData.intBonusSkills?.length ?? 0) !== intBenefitCount) {
    return {
      severity: 'error',
      message: game.i18n.format('PF2E_LEVELER.INTERFACE.INT_BONUS_SKILLS', { count: intBenefitCount, selected: levelData.intBonusSkills?.length ?? 0 }),
    };
  }
  if ((levelData.intBonusLanguages?.length ?? 0) !== intBenefitCount) {
    return {
      severity: 'error',
      message: game.i18n.format('PF2E_LEVELER.INTERFACE.INT_BONUS_LANGUAGES', { count: intBenefitCount, selected: levelData.intBonusLanguages?.length ?? 0 }),
    };
  }
  return null;
}

function findDuplicateGradualBoost(level, plan) {
  const seen = new Set();
  for (const groupLevel of getGradualBoostGroupLevels(level)) {
    const boosts = plan?.levels?.[groupLevel]?.abilityBoosts ?? [];
    for (const boost of boosts) {
      if (seen.has(boost)) return boost;
      seen.add(boost);
    }
  }
  return null;
}

function getIntBenefitCount(levelData, level, plan, actor) {
  if (!levelData?.abilityBoosts?.includes('int')) return 0;
  return getIntelligenceBenefitCount(actor, plan, level);
}

function validateFeatSlot(feats, label) {
  if (!feats || feats.length === 0) {
    return { severity: 'error', message: game.i18n.format('PF2E_LEVELER.INTERFACE.UNSELECTED', { label }) };
  }
  return null;
}

function validateSkillFeat(feats, restriction) {
  const slotIssue = validateFeatSlot(feats, game.i18n.localize('PF2E_LEVELER.SECTIONS.SKILL_FEAT'));
  if (slotIssue || !restriction) return slotIssue;

  const feat = feats[0];
  // Feats stored before core metadata existed carry no prerequisites to check against.
  if (feat?.coreMetadataVersion == null || featMatchesSkills(feat, restriction.skills)) return null;

  const skills = restriction.skills.map((skill) => skill.charAt(0).toUpperCase() + skill.slice(1)).join(' or ');
  return { severity: 'error', message: game.i18n.format('PF2E_LEVELER.INTERFACE.SKILL_RESTRICTION', { name: feat.name ?? game.i18n.localize('PF2E_LEVELER.SECTIONS.SKILL_FEAT'), skills, restriction: restriction.label }) };
}

function validateClassFeat(feats, level, actor) {
  const slotIssue = validateFeatSlot(feats, game.i18n.localize('PF2E_LEVELER.SECTIONS.CLASS_FEAT'));
  if (slotIssue) return slotIssue;
  if (level !== 2) return null;
  if (game.settings.get(MODULE_ID, 'enforceSubclassDedicationRequirement') !== true) return null;

  const requirement = getRequiredSecondLevelClassFeatForActor(actor);
  if (!requirement) return null;

  const selectedFeat = feats?.[0] ?? null;
  if (doesFeatMatchRequiredSecondLevelClassFeat(selectedFeat, requirement)) return null;

  return {
    severity: 'error',
    message: game.i18n.format('PF2E_LEVELER.INTERFACE.REQUIRED_CLASS_FEAT', { name: requirement.name ?? requirement.text }),
  };
}

function validateSpells(levelData, level, classDef, actor, plan) {
  if (!classDef?.spellcasting?.slots) return null;
  const hasSpellbook = SPELLBOOK_CLASSES.includes(classDef.slug);
  if (classDef.spellcasting.type !== 'spontaneous' && !hasSpellbook) return null;

  const planned = levelData.spells ?? [];
  const primaryPlanned = planned.filter((spell) => (spell.entryType ?? 'primary') === 'primary');

  if (hasSpellbook) {
    const bonusCantripSelections = getSpellbookBonusCantripSelectionCount(plan, level);
    const plannedRankSelections = primaryPlanned.filter((spell) => !(spell?.isCantrip === true || spell?.rank === 0)).length;
    const plannedCantrips = primaryPlanned.filter((spell) => spell?.isCantrip === true || spell?.rank === 0).length;

    if (plannedRankSelections < 2) {
      return {
        severity: 'error',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_BOOK_SPELLS', { count: 2 - plannedRankSelections }),
      };
    }
    if (plannedCantrips < bonusCantripSelections) {
      return {
        severity: 'error',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_BOOK_CANTRIPS', { count: bonusCantripSelections - plannedCantrips }),
      };
    }
    const dedicationIssue = validateDedicationSpellSelections(plan, level, planned);
    if (dedicationIssue) return dedicationIssue;
    return null;
  }

  const currentSlots = classDef.spellcasting.slots[level];
  if (!currentSlots) return null;

  const prevSlots = classDef.spellcasting.slots[level - 1] ?? getActorSpellCounts(actor);
  const subclassItem = getSubclassItem(actor, classDef);
  const subclassChoices = getSubclassChoices(subclassItem);

  let totalNewSlots = 0;

  for (const [rank, counts] of Object.entries(currentSlots)) {
    const total = Array.isArray(counts) ? counts[0] + counts[1] : counts;
    const prevVal = prevSlots?.[rank];
    const prevTotal = prevVal == null ? 0 : Array.isArray(prevVal) ? prevVal[0] + prevVal[1] : prevVal;
    const gainedSlots = Math.max(0, total - prevTotal);
    if (gainedSlots === 0) continue;

    const rankNum = Number(rank);
    const grantedCount = Number.isFinite(rankNum) ? getGrantedSpellCount(subclassItem?.slug, subclassChoices, rankNum) : 0;

    totalNewSlots += Math.max(0, gainedSlots - grantedCount);
  }

  if (totalNewSlots === 0) return null;

  if (planned.length < totalNewSlots) {
    const missing = totalNewSlots - planned.length;
    return { severity: 'error', message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_SPELLS', { count: missing }) };
  }

  const signatureClassDef = resolveClassEdition(classDef, actor);
  const requiredSignatureRanks = getRequiredSignatureSpellRanks(signatureClassDef, level);
  const selectedSignatures = (levelData.signatureSpells ?? []).filter(
    (spell) => (spell?.entryType ?? 'primary') === 'primary',
  );
  const missingSignatureRanks = requiredSignatureRanks.filter(
    (rank) => !selectedSignatures.some((spell) => Number(spell?.rank) === rank),
  );
  if (missingSignatureRanks.length > 0) {
    return {
      severity: 'error',
      message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_SIGNATURES', { count: missingSignatureRanks.length }),
    };
  }

  return null;
}

function validateDedicationSpellSelections(plan, level, plannedSpells) {
  const configs = collectDedicationSpellcastingConfigs(plan, level);
  for (const config of configs) {
    const sectionSpells = plannedSpells.filter((spell) => spell.entryType === config.entryType);
    const plannedCantrips = sectionSpells.filter((spell) => spell?.isCantrip === true || spell?.rank === 0).length;
    if (plannedCantrips < config.cantripSelectionCount) {
      return {
        severity: 'error',
        message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_CANTRIPS', { count: config.cantripSelectionCount - plannedCantrips, name: config.name }),
      };
    }

    for (const [rawRank, rawCount] of Object.entries(config.rankSelectionCounts ?? {})) {
      const rank = Number(rawRank);
      const requiredCount = Number(rawCount ?? 0);
      const plannedAtRank = sectionSpells.filter((spell) => Number(spell?.rank ?? spell?.baseRank ?? -1) === rank).length;
      if (plannedAtRank < requiredCount) {
        return {
          severity: 'error',
          message: game.i18n.format('PF2E_LEVELER.INTERFACE.MISSING_RANK_SPELLS', { count: requiredCount - plannedAtRank, name: config.name, rank: ordinal(rank) }),
        };
      }
    }
  }

  return null;
}

function collectDedicationSpellcastingConfigs(plan, level) {
  return collectArchetypeSpellcastingConfigs(getAllPlannedFeatsWithTakenLevel(plan, level), level);
}

function ordinal(rank) {
  const suffixes = { 1: 'st', 2: 'nd', 3: 'rd' };
  return `${rank}${suffixes[rank] || 'th'}`;
}

function getSubclassItem(actor, classDef) {
  const subclassTag = SUBCLASS_TAGS[classDef?.slug];
  if (!actor || !subclassTag) return null;
  return actor.items?.find?.((item) => item.type === 'feat' && item.system?.traits?.otherTags?.includes?.(subclassTag)) ?? null;
}

function getSubclassChoices(subclassItem) {
  const rawChoices = {
    ...(subclassItem?.flags?.pf2e?.rulesSelections ?? {}),
    ...(subclassItem?.flags?.system?.rulesSelections ?? {}),
  };
  return rawChoices && typeof rawChoices === 'object' ? rawChoices : {};
}

function getGrantedSpellCount(subclassSlug, subclassChoices, rankNum) {
  if (!subclassSlug) return 0;
  const resolved = resolveSubclassSpells(subclassSlug, subclassChoices, rankNum);
  return resolved?.grantedSpell ? 1 : 0;
}

function getActorSpellCounts(actor) {
  if (!actor) return null;
  const spells = actor.items?.filter?.((i) => i.type === 'spell') ?? [];
  if (spells.length === 0) return null;

  const counts = {};
  let cantripCount = 0;

  for (const spell of spells) {
    const isCantrip = spell.system?.traits?.value?.includes('cantrip');
    if (isCantrip) {
      cantripCount++;
    } else {
      const rank = spell.system?.level?.value ?? 0;
      if (rank > 0) counts[rank] = (counts[rank] ?? 0) + 1;
    }
  }

  if (cantripCount > 0) counts.cantrips = cantripCount;
  return Object.keys(counts).length > 0 ? counts : null;
}

function validateSkillIncrease(levelData, level, choice) {
  const increase = getSkillIncreaseSelection(levelData, choice);
  const label = choice.label ? game.i18n.format('PF2E_LEVELER.INTERFACE.LABELED_INCREASE', { label: choice.label }) : game.i18n.localize('PF2E_LEVELER.INTERFACE.SKILL_INCREASE');
  if (!increase) return { severity: 'error', message: game.i18n.format('PF2E_LEVELER.INTERFACE.UNSELECTED', { label }) };

  const allowedSkills = (choice.allowedSkills ?? []).map(normalizeSkillSlug);
  if (allowedSkills.length > 0 && !allowedSkills.includes(normalizeSkillSlug(increase.skill))) {
    const allowedLabels = allowedSkills.map((skill) => skill.charAt(0).toUpperCase() + skill.slice(1));
    const finalLabel = allowedLabels.pop();
    return {
      severity: 'error',
      message: game.i18n.format('PF2E_LEVELER.INTERFACE.SKILL_OPTIONS', { label: choice.label ?? game.i18n.localize('PF2E_LEVELER.INTERFACE.THIS_INCREASE'), skills: allowedLabels.join(', '), last: finalLabel }),
    };
  }

  const maxRank = getMaxSkillRank(level);
  if (increase.toRank > maxRank) {
    return {
      severity: 'warning',
      message: game.i18n.format('PF2E_LEVELER.INTERFACE.RANK_LIMIT', { rank: increase.toRank, max: maxRank, level }),
    };
  }
  return null;
}
