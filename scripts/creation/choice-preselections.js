import { SUBCLASS_TAGS } from '../constants.js';
import { warn } from '../utils/logger.js';

// PF2e runs ChoiceSet preCreate on class features and recursively granted items
// before ordinary item-creation hooks. Scope the adapter to this creation operation
// and let PF2e perform its normal validation, naming, roll options, and grants.
const sessions = new Map();
const skipChoice = Symbol('Skip optional creation choice');
let adapter = null;

export async function withCreationChoiceSelections(actor, data, operation, resolveChoice = null) {
  const registry = (game[game.system?.id] ?? game.pf2e)?.RuleElements;
  const ChoiceSet = registry?.all?.ChoiceSet ?? registry?.builtin?.ChoiceSet;
  if (typeof ChoiceSet?.prototype?.preCreate !== 'function' || typeof ChoiceSet.prototype.inflateChoices !== 'function') {
    if (resolveChoice) throw new Error(game.i18n.localize('PF2E_LEVELER.CREATION.APPLY_OVERLAY.ADAPTER_UNAVAILABLE'));
    warn('ChoiceSet creation adapter unavailable; retaining normal system prompts.');
    return operation();
  }
  if (getSelectionContext(actor)) throw new Error('Character creation is already running for this actor.');
  if (!adapter) installAdapter(ChoiceSet.prototype, registry);
  if (adapter.prototype !== ChoiceSet.prototype) return operation();

  const context = { ...buildSelectionContext(data), resolveChoice };
  sessions.set(actor, context);
  try {
    await prepareSelectionSources(context);
    return await operation();
  } finally {
    sessions.delete(actor);
    if (sessions.size === 0) {
      if (adapter.prototype.preCreate === adapter.wrapper) adapter.prototype.preCreate = adapter.original;
      if (adapter.registry.fromOwnedItem === adapter.constructWrapper) adapter.registry.fromOwnedItem = adapter.constructOriginal;
      if (adapter.grantWrapper && adapter.grantPrototype.preCreate === adapter.grantWrapper) {
        adapter.grantPrototype.preCreate = adapter.grantOriginal;
      }
      adapter = null;
    }
  }
}

function getSelectionContext(actor) {
  const direct = sessions.get(actor);
  if (direct) return direct;
  // PF2e 8.6.1 ItemPF2e.createDocuments parents pending items (including ABC
  // grants) to actor.clone({}, { keepId: true }). The clone has the same document
  // UUID but a different object identity. Do not match on a bare ID: synthetic
  // token actors and world actors can share an ID while being different actors.
  const uuid = actor?.uuid;
  if (typeof uuid !== 'string' || !uuid) return null;
  for (const [target, context] of sessions) {
    if (target.uuid === uuid) return context;
  }
  return null;
}

function installAdapter(prototype, registry) {
  const GrantItem = registry.all?.GrantItem ?? registry.builtin?.GrantItem;
  const grantPrototype = GrantItem?.prototype;
  const grantOriginal = grantPrototype?.preCreate;
  const grantWrapper = typeof grantOriginal === 'function' ? async function (...args) {
    const context = getSelectionContext(this.actor);
    if (!context) return grantOriginal.apply(this, args);
    const originalChoices = this.preselectChoices;
    try {
      // Each GrantItem resolves its own child, so this also runs for grandchildren
      // and later descendants. Bind name-based references to the resolved UUID
      // before PF2e constructs that child's rules or evaluates their predicates.
      const uuid = this.resolveInjectedProperties?.(this.uuid) ?? this.uuid;
      const document = await getSelectionDocument(context, uuid);
      if (document) {
        const source = document.toObject?.() ?? document._source ?? document;
        const child = { uuid: document.uuid, sourceId: uuid, _source: source, system: source.system,
          type: source.type, actor: this.actor, grantedBy: this.item };
        const rules = source.system?.rules ?? [];
        const nativeFlags = rules.map((rule) => rule.key === 'ChoiceSet' && typeof rule.flag === 'string'
          ? rule.flag.replace(/[^-a-z0-9]/gi, '') : null);
        const preselections = {};
        for (const [index, ruleSource] of rules.entries()) {
          const flag = nativeFlags[index];
          // Flagless selectors can share PF2e's item-name default. Restore them
          // individually by rule index/rollOption in the construction adapter.
          if (!flag || nativeFlags.filter((value) => value === flag).length !== 1) continue;
          const desired = getDesiredSelection({ item: child, sourceIndex: index }, {
            itemSource: source, ruleSource, tempItems: [...context.items],
          }, context);
          const selection = getSourcePreselection(ruleSource, desired);
          if (selection !== undefined) preselections[flag] = selection;
        }
        this.preselectChoices = { ...preselections, ...originalChoices };
      }
      return await grantOriginal.apply(this, args);
    } finally {
      this.preselectChoices = originalChoices;
    }
  } : null;
  if (grantWrapper) grantPrototype.preCreate = grantWrapper;
  const constructOriginal = registry.fromOwnedItem;
  const constructWrapper = typeof constructOriginal === 'function' ? function (options, ...rest) {
    const item = options?.parent;
    const context = getSelectionContext(item?.actor);
    if (context) {
      context.items.add(item);
      const rules = item.system?.rules ?? [];
      for (const [index, source] of rules.entries()) {
        if (source.key !== 'ChoiceSet' || source.selection != null) continue;
        const desired = getDesiredSelection({ item, flag: source.flag, sourceIndex: index }, {
          itemSource: item._source ?? item, ruleSource: source, tempItems: [...context.items],
        }, context);
        const selection = getSourcePreselection(source, desired);
        if (selection !== undefined) {
          source.selection = selection;
          const rawRule = item._source?.system?.rules?.[index];
          if (rawRule?.key === 'ChoiceSet') rawRule.selection = selection;
        }
      }
    }
    return constructOriginal.call(this, options, ...rest);
  } : null;
  if (constructWrapper) registry.fromOwnedItem = constructWrapper;
  const original = prototype.preCreate;
  const wrapper = async function (...args) {
    const context = getSelectionContext(this.actor);
    const params = args[0];
    if (!context || !params?.ruleSource) return original.apply(this, args);

    // Use the options PF2e inflates inside preCreate, after it has evaluated the
    // rule's predicate. Setting the native preselection here lets PF2e finish
    // applying flags, roll options, names and downstream grants itself.
    const inflate = this.inflateChoices;
    const ownInflate = Object.getOwnPropertyDescriptor(this, 'inflateChoices');
    this.inflateChoices = async (...inflateArgs) => {
      const choices = await inflate.apply(this, inflateArgs);
      const current = this.selection ?? params.ruleSource.selection;
      let match = current == null ? null : choices.find((choice) => deepEqual(choice.value, current));
      let desired = null;
      if (!match) {
        desired = getDesiredSelection(this, params, context);
        if (desired && params.ruleSource.choices?.ownedItems) {
          desired = resolveOwnedItemSelection(this, params, desired);
        }
        if (desired) match = matchSavedChoice(choices, desired);
      }
      if (!match && context.resolveChoice) {
        const hasSavedSelection = current != null || !!desired;
        if (!hasSavedSelection && choices.length === 1) {
          match = choices[0];
        } else if (!hasSavedSelection && this.allowNoSelection) {
          throw skipChoice;
        } else {
          const source = this.item?.name ?? params.itemSource?.name ?? '';
          const prompt = game.i18n.localize(this.prompt ?? 'PF2E.UI.RuleElements.ChoiceSet.Prompt');
          if (choices.length === 0 && !this.allowNoSelection) {
            throw new Error(game.i18n.format('PF2E_LEVELER.CREATION.APPLY_OVERLAY.NO_VALID_CHOICES', { source, prompt }));
          }
          match = await context.resolveChoice({ source, prompt, choices, allowNoSelection: this.allowNoSelection });
          if (!match && this.allowNoSelection) throw skipChoice;
          if (!choices.includes(match)) throw new Error('Invalid creation choice.');
        }
      }
      if (match) this.selection = match.value;
      return choices;
    };
    try {
      return await original.apply(this, args);
    } catch (error) {
      if (error !== skipChoice) throw error;
      params.ruleSource.ignored = true;
    } finally {
      if (ownInflate) Object.defineProperty(this, 'inflateChoices', ownInflate);
      else delete this.inflateChoices;
    }
  };
  prototype.preCreate = wrapper;
  adapter = { prototype, original, wrapper, registry, constructOriginal, constructWrapper,
    grantPrototype, grantOriginal, grantWrapper };
}

function resolveOwnedItemSelection(rule, params, desired) {
  const owned = rule.actor?.items?.contents ?? [...(rule.actor?.items?.values?.() ?? [])];
  const items = [...owned, ...(params.tempItems ?? [])];
  const ids = items.filter((item) => desired.values.some((value) => {
    const uuid = value && typeof value === 'object' ? value.uuid ?? value.value : value;
    // Only a live, exact item UUID may be converted to an embedded ID. A slug
    // or compendium source can identify multiple owned copies of a weapon.
    return typeof uuid === 'string' && uuid === item.uuid;
  })).map((item) => item.id ?? item._id).filter(Boolean);
  return { ...desired, values: [...desired.values, ...new Set(ids)] };
}

async function prepareSelectionSources(context) {
  const uuids = new Set(context.entries.map((entry) => entry.uuid));
  const collect = (value) => {
    if (typeof value === 'string' && /^(?:Compendium|Actor|Scene|Item)\./.test(value)) uuids.add(value);
    else if (value && typeof value === 'object') for (const nested of Object.values(value)) collect(nested);
  };
  for (const entry of context.entries) collect(entry.choices);
  await Promise.all([...uuids].map((uuid) => getSelectionDocument(context, uuid)));
}

async function getSelectionDocument(context, uuid) {
  if (typeof fromUuid !== 'function' || typeof uuid !== 'string' || !/^(?:Compendium|Actor|Scene|Item)\./.test(uuid)) return null;
  const key = normalizeIdentity(uuid);
  if (!context.documents.has(key)) {
    context.documents.set(key, (async () => {
      let document;
      try { document = await fromUuid(uuid); } catch { return null; }
      if (document?.uuid) {
        const canonical = normalizeIdentity(document.uuid);
        const slug = document.slug ?? document.system?.slug;
        const aliases = new Set([key, canonical, ...(context.sourceAliases.get(key) ?? []), ...(context.sourceAliases.get(canonical) ?? [])]);
        for (const alias of aliases) {
          context.sourceAliases.set(alias, aliases);
          context.canonicalUuids.set(alias, document.uuid);
          if (typeof slug === 'string' && slug) context.sourceSlugs.set(alias, slug);
        }
      }
      return document;
    })());
  }
  return context.documents.get(key);
}

function getContextSourceIdentities(context, ...items) {
  return new Set([...getSourceIdentities(...items)].flatMap((key) => [...(context.sourceAliases.get(key) ?? [key])]));
}

export function matchesCreationItemSource(actor, item, uuid) {
  const context = getSelectionContext(actor);
  const identities = context ? getContextSourceIdentities(context, item) : getSourceIdentities(item);
  return identities.has(normalizeIdentity(uuid));
}

function normalizeDesiredValues(context, values, rule) {
  const slugsAsValues = rule?.choices?.slugsAsValues === true;
  return values.flatMap((value) => {
    const uuid = value && typeof value === 'object' ? value.uuid : value;
    if (typeof uuid !== 'string') return [value];
    const key = normalizeIdentity(uuid);
    const canonical = context.canonicalUuids.get(key);
    const slug = slugsAsValues ? context.sourceSlugs.get(key) : null;
    const resolved = canonical && typeof value === 'object' ? { ...value, uuid: canonical } : canonical;
    return [resolved, slug, value].filter(isSelection);
  });
}

function getSourcePreselection(source, desired) {
  if (!desired) return undefined;
  if (Array.isArray(source.choices)) return matchSavedChoice(source.choices, desired)?.value;
  // Owned-item and attack selectors need the live item IDs resolved by PF2e.
  // Leave those to the validated preCreate fallback rather than inserting UUIDs.
  if (source.choices?.ownedItems || source.choices?.attacks || source.choices?.unarmedAttacks) return undefined;
  const slugs = source.choices?.slugsAsValues === true;
  for (const value of desired.values) {
    if (value && typeof value === 'object') {
      const selected = slugs ? value.slug : value.uuid;
      if (typeof selected === 'string' && selected) return selected;
      if (desired.raw) return value;
    } else if (isSelection(value) && (!slugs || !String(value).startsWith('Compendium.'))) {
      return value;
    }
  }
  return undefined;
}

function buildSelectionContext(data) {
  const entries = [
    data.ancestry, data.heritage, data.background, data.class, data.dualClass,
    data.classArchetype, data.dualClassArchetype,
    data.subclass, data.dualSubclass, data.ancestryFeat, data.ancestryParagonFeat,
    data.classFeat, data.dualClassFeat, data.skillFeat, data.mythicCalling,
    ...(data.grantedFeatSections ?? []).map((section) => ({
      uuid: section.slot, choices: getStoredChoices(data, section.slot), choiceSets: section.choiceSets,
    })),
  ].filter(Boolean).map((entry) => ({ ...entry, choices: { ...getStoredChoices(data, entry.uuid), ...(entry.choices ?? {}) } }));
  const collectStoredSources = (value, path = '') => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const parts = path.split('.');
    const isSource = parts[0] === 'Compendium'
      ? (parts.length === 5 && parts[3] === 'Item') || (parts.length === 4 && parts[3] !== 'Item')
      : /^(?:Item\.[^.]+|Actor\.[^.]+\.Item\.[^.]+|Scene\.[^.]+\.Token\.[^.]+\.Actor\.[^.]+\.Item\.[^.]+)$/.test(path);
    if (isSource) { entries.push({ uuid: path, choices: value }); return; }
    for (const [key, nested] of Object.entries(value)) collectStoredSources(nested, path ? `${path}.${key}` : key);
  };
  collectStoredSources(data.grantedFeatChoices);
  const classes = [
    { entry: data.class, subclass: data.subclass, selections: getPrimarySelections(data) },
    { entry: data.dualClass, subclass: data.dualSubclass, selections: data.classSelections?.dualClass ?? {} },
  ].filter((entry) => entry.entry?.uuid);
  for (const { selections } of classes) {
    entries.push(...[
      selections.implement, selections.innovationItem, selections.innovationModification,
      selections.secondElement, selections.subconsciousMind, selections.thesis, selections.deity, selections.devotionSpell,
      ...(selections.tactics ?? []), ...(selections.ikons ?? []),
      ...(selections.kineticImpulses ?? []), ...(selections.apparitions ?? []),
    ].filter(Boolean).map((entry) => ({ ...entry,
      choices: { ...getStoredChoices(data, entry.uuid), ...(entry.choices ?? {}) },
    })));
  }
  return {
    entries, classes, items: new Set(), documents: new Map(),
    sourceAliases: new Map(), canonicalUuids: new Map(), sourceSlugs: new Map(),
  };
}

function getPrimarySelections(data) {
  const saved = data.classSelections?.class ?? {};
  const selections = { ...data, ...saved };
  for (const [key, value] of Object.entries(saved)) {
    const empty = value == null || value === '' || (Array.isArray(value) && value.length === 0)
      || (typeof value === 'object' && Object.keys(value).length === 0);
    if (empty && data[key] != null) selections[key] = data[key];
  }
  return selections;
}

function getStoredChoices(data, uuid) {
  if (!uuid) return {};
  const choices = data.grantedFeatChoices;
  const value = choices?.[uuid] ?? String(uuid).split('.').reduce((entry, key) => entry?.[key], choices);
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function getDesiredSelection(rule, params, context) {
  const source = params.itemSource ?? rule.item;
  const identities = getContextSourceIdentities(context, rule.item, source);
  const sourceIndex = rule.sourceIndex ?? source.system?.rules?.indexOf(params.ruleSource);
  const flags = [...new Set([
    params.ruleSource?.flag, rule.flag, params.ruleSource?.rollOption,
    sourceIndex >= 0 ? `choiceSet${sourceIndex + 1}` : null,
  ].filter(Boolean))];
  const flag = flags[0];
  const explicit = context.entries.flatMap((entry) => identities.has(normalizeIdentity(entry.uuid))
    ? flags.filter((key) => Object.prototype.hasOwnProperty.call(entry.choices ?? {}, key)).map((key) => ({ entry, key }))
    : []);
  if (explicit.length > 0) {
    const values = explicit.map(({ entry, key }) => entry.choices[key]);
    if (!values.every((value) => deepEqual(value, values[0]))) return null;
    const choiceSet = explicit.flatMap(({ entry, key }) => (entry.choiceSets ?? []).filter((set) => set.flag === key))[0];
    const stored = choiceSet?.options?.find((option) => identitiesOverlap(option.value, values[0]));
    const valuesToMatch = [values[0], stored?.rawValue, stored?.value, stored?.uuid, stored?.slug].filter(isSelection);
    return { values: normalizeDesiredValues(context, valuesToMatch, params.ruleSource), raw: true };
  }

  const owner = findOwningClass(rule.item, source, params.tempItems ?? [], context);
  if (!owner) return null;
  const selected = getHandlerSelection(owner, flag, params.ruleSource);
  if (!isSelection(selected)) return null;
  return { values: normalizeDesiredValues(context, [selected], params.ruleSource) };
}

function findOwningClass(item, source, tempItems, context) {
  const { classes } = context;
  const queue = [item, source];
  const seen = new Set();
  while (queue.length > 0) {
    const candidate = queue.shift();
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const identities = getContextSourceIdentities(context, candidate);
    const matches = classes.filter(({ entry }) => identities.has(normalizeIdentity(entry.uuid)));
    if (matches.length === 1) return matches[0];
    if (candidate.type === 'class') {
      const slug = candidate.slug ?? candidate.system?.slug;
      const bySlug = classes.filter(({ entry }) => entry.slug === slug && slug);
      if (bySlug.length === 1) return bySlug[0];
    }
    if (candidate.grantedBy && typeof candidate.grantedBy === 'object') queue.push(candidate.grantedBy);
    const parentId = candidate.flags?.pf2e?.grantedBy?.id ?? candidate.system?.location;
    if (parentId) {
      const parent = tempItems.find((entry) => (entry.id ?? entry._id) === parentId)
        ?? item?.actor?.items?.get?.(parentId);
      if (parent) queue.push(parent);
    }
  }
  // Legacy grant layouts can omit parent links; only a unique class trait may scope them.
  const traits = source?.system?.traits?.value ?? item?.system?.traits?.value ?? [];
  const matches = classes.filter(({ entry }) => traits.includes(entry.slug));
  return matches.length === 1 ? matches[0] : null;
}

function getHandlerSelection(owner, flag, rule) {
  const selections = owner.selections;
  const fixed = {
    implement: selections.implement,
    weaponInnovation: selections.innovationItem,
    armorInnovation: selections.innovationItem,
    initialModification: selections.innovationModification,
    elementTwo: selections.secondElement,
    impulseOne: selections.kineticImpulses?.[0],
    impulseTwo: selections.kineticImpulses?.[1],
    arcaneThesis: selections.thesis,
    subconsciousMind: selections.subconsciousMind,
    deity: selections.deity,
    deityChoice: selections.deity,
    clericDeity: selections.deity,
    sanctification: selections.sanctification,
    clericSanctification: selections.sanctification,
    divineFont: selections.divineFont,
    devotionSpell: selections.devotionSpell,
  };
  for (const [index, ordinal] of ['first', 'second', 'third', 'fourth', 'fifth'].entries()) {
    fixed[`${ordinal}Tactic`] = selections.tactics?.[index];
    if (index < 3) fixed[`${ordinal}Ikon`] = selections.ikons?.[index];
  }
  if (isSelection(fixed[flag])) return fixed[flag];
  if (rule?.prompt === 'PF2E.SpecificRule.Kineticist.KineticGate.Prompt.Gate') return selections.kineticGateMode;

  // Fixed choice lists expose Array.prototype.filter, which serializes to undefined.
  const filter = JSON.stringify(rule?.choices?.filter) ?? '';
  if (filter.includes('item:type:deity') || filter.includes('item:category:deity')) return selections.deity;
  const tag = owner.entry.subclassTag ?? SUBCLASS_TAGS[owner.entry.slug];
  const normalizedFlag = String(flag ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  const normalizedTag = String(tag ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase();
  if (tag && (filter.includes(tag) || (normalizedFlag && normalizedTag.includes(normalizedFlag)))) return owner.subclass;
  return null;
}

function matchSavedChoice(options, desired) {
  const exact = options.filter((option) => desired.values.some((value) => deepEqual(option.value, value)));
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const matches = options.filter((option) => desired.values.some((value) => identitiesOverlap(option.value, value)));
  return matches.length === 1 ? matches[0] : null;
}

function getSourceIdentities(...items) {
  return new Set(items.flatMap((item) => [
    item?.uuid, item?.sourceId, item?.flags?.core?.sourceId,
    item?._stats?.compendiumSource, item?._source?._stats?.compendiumSource,
  ]).filter(Boolean).map(normalizeIdentity));
}

function normalizeIdentity(value) {
  const text = String(value ?? '').trim();
  if (text.startsWith('Compendium.')) return text.replace(/^(Compendium\.[^.]+\.[^.]+)\.(?!Item\.)([^.]+)$/, '$1.Item.$2');
  return text.toLowerCase();
}

function identitiesOverlap(first, second) {
  if (deepEqual(first, second)) return true;
  const keys = (value) => value && typeof value === 'object'
    ? [value.uuid, value.slug, value.value].filter((entry) => typeof entry === 'string' || typeof entry === 'number')
    : [value];
  const firstKeys = keys(first).filter(isSelection).map(normalizeIdentity);
  return keys(second).filter(isSelection).some((key) => firstKeys.includes(normalizeIdentity(key)));
}

function isSelection(value) {
  return (typeof value === 'string' && value.trim().length > 0 && value !== '[object Object]')
    || (typeof value === 'number' && Number.isFinite(value))
    || (value !== null && typeof value === 'object' && !Array.isArray(value));
}

function deepEqual(first, second) {
  if (first === second) return true;
  if (!first || !second || typeof first !== 'object' || typeof second !== 'object') return false;
  const keys = Object.keys(first);
  return keys.length === Object.keys(second).length && keys.every((key) => Object.prototype.hasOwnProperty.call(second, key) && deepEqual(first[key], second[key]));
}
