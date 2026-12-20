export function localize(key) {
  return game.i18n.localize(`PF2E_LEVELER.${key}`);
}

export function format(key, data = {}) {
  return game.i18n.format(`PF2E_LEVELER.${key}`, data);
}

export function formatSanctification(value) {
  if (!value) return null;
  if (value === 'none') return localize('CREATION.CHAT.NONE');
  if (value === 'holy') return localize('CREATION.WIZARD.HOLY');
  if (value === 'unholy') return localize('CREATION.WIZARD.UNHOLY');
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function formatDivineFont(value) {
  if (!value) return null;
  if (value === 'healing') return localize('CREATION.DIVINE_FONT_HEAL');
  if (value === 'harmful') return localize('CREATION.DIVINE_FONT_HARM');
  return value.charAt(0).toUpperCase() + value.slice(1);
}
