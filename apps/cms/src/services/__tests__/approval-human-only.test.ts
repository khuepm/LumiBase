import { describe, expect, it } from 'vitest';
import { CORE_SKILLS } from '../ai-harness';
import {
  IRREVERSIBLE_SKILLS,
  NEVER_AUTONOMOUS_SKILLS,
  isHumanOnlySkill,
  isHumanOnlySkillName,
} from '../approval-human-only';

const NAMES = [...IRREVERSIBLE_SKILLS, ...NEVER_AUTONOMOUS_SKILLS];

describe('isHumanOnlySkill', () => {
  it.each(NAMES)('%s is human-only by name, and a declaration cannot lift it', (name) => {
    expect(isHumanOnlySkillName(name)).toBe(true);
    expect(isHumanOnlySkill(undefined, name)).toBe(true);
    expect(isHumanOnlySkill({ humanOnly: false }, name)).toBe(true);
  });

  it('a declaration adds a skill; anything but `true` does not', () => {
    expect(isHumanOnlySkill({ humanOnly: true }, 'someModuleSkill')).toBe(true);
    for (const skill of [{}, { humanOnly: false }, { humanOnly: undefined }, null, undefined]) {
      expect(isHumanOnlySkill(skill, 'someModuleSkill')).toBe(false);
    }
  });

  it.each(['runFlow', 'promoteExperimentWinner', 'applyThemeOverrides'])('%s stays outside it', (name) => {
    expect(isHumanOnlySkill(undefined, name)).toBe(false);
  });

  it.each(NAMES)('%s is a real core skill', (name) => {
    expect(Object.hasOwn(CORE_SKILLS, name), name).toBe(true);
  });

  it('the name sets change only on purpose', () => {
    expect([...IRREVERSIBLE_SKILLS].sort()).toEqual([
      'deleteCollection', 'deleteField', 'deleteFlow', 'deletePolicy', 'deleteRelation', 'deleteRole', 'deleteWebhook',
      'removeUser', 'revokeApiKey',
    ]);
    expect([...NEVER_AUTONOMOUS_SKILLS].sort()).toEqual([
      'createApiKey', 'createFlow', 'createPolicy', 'createRole', 'createWebhook', 'deleteSetting', 'installExtension',
      'inviteUser', 'rotateApiKey', 'triggerDeployment', 'uninstallExtension', 'updateExtension', 'updateUser', 'updateWebhook', 'upsertSetting',
    ]);
  });
});
