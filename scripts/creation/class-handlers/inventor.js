import { BaseClassHandler } from './base.js';

export class InventorHandler extends BaseClassHandler {
  getExtraSteps() {
    return [
      {
        id: 'innovationDetails',
        label: game.i18n.localize('PF2E_LEVELER.CREATION.WIZARD.INNOVATION_DETAILS'),
        visible: (data) => ['weapon-innovation', 'armor-innovation'].includes(data.subclass?.slug),
      },
    ];
  }

  shouldShowSubclassChoices(_data) {
    return false;
  }

  isStepComplete(stepId, data) {
    if (stepId !== 'innovationDetails') return null;
    if (!['weapon-innovation', 'armor-innovation'].includes(data.subclass?.slug)) return true;
    return !!data.innovationItem && !!data.innovationModification;
  }

  async getStepContext(stepId, data, wizard) {
    if (stepId !== 'innovationDetails') return null;

    if (data.subclass?.slug === 'weapon-innovation') {
      const weapons = await wizard._loadInventorWeaponOptions();
      const modifications = await wizard._loadInventorWeaponModifications(data.innovationItem);
      return {
        innovationType: 'weapon',
        innovationItemLabel: game.i18n.localize('PF2E_LEVELER.CREATION.WIZARD.INNOVATION_WEAPON'),
        innovationModificationLabel: game.i18n.localize('PF2E_LEVELER.CREATION.WIZARD.INITIAL_MODIFICATION'),
        innovationItems: weapons,
        innovationModifications: modifications,
      };
    }

    if (data.subclass?.slug === 'armor-innovation') {
      const armor = await wizard._loadInventorArmorOptions();
      const modifications = await wizard._loadInventorArmorModifications(data.innovationItem);
      return {
        innovationType: 'armor',
        innovationItemLabel: game.i18n.localize('PF2E_LEVELER.CREATION.WIZARD.INNOVATION_ARMOR'),
        innovationModificationLabel: game.i18n.localize('PF2E_LEVELER.CREATION.WIZARD.INITIAL_MODIFICATION'),
        innovationItems: armor,
        innovationModifications: modifications,
      };
    }

    return {
      innovationType: null,
      innovationItems: [],
      innovationModifications: [],
    };
  }
}
