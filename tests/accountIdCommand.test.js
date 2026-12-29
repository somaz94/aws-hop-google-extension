import { describe, test, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { accountIdCommand, CLI_SHELLS, getShell, shellForPlatform } from '../src/importers/accountIdCommand.js';
import { importProfiles } from '../src/importers/index.js';
import { LANGUAGES, catalog } from '../src/i18n/index.js';

// `default`, `shop` and `terraform-shop` resolve to one account, so only `shop` should import; STS cannot read `expired`.
// `corp` keeps its portal URL in an sso-session, `legacy` in the profile, and `no-portal` has none to be found.
const PROFILES = ['default', 'shop', 'terraform-shop', 'expired', 'corp', 'legacy', 'no-portal'];
const ANSWERS = {
  ...Object.fromEntries(['default', 'shop', 'terraform-shop'].map((name) => [`sts get-caller-identity --profile ${name} --query Account --output text`, '111122223333'])),
  'configure get sso_account_id --profile corp': '444455556666',
  'configure get sso_role_name --profile corp': 'Admin',
  'configure get sso_session --profile corp': 'corp-session',
  'configure get sso_start_url --sso-session corp-session': 'https://example.awsapps.com/start',
  'configure get sso_account_id --profile legacy': '777788889999',
  'configure get sso_role_name --profile legacy': 'ReadOnly',
  'configure get sso_start_url --profile legacy': 'https://legacy.awsapps.com/start',
  'configure get sso_account_id --profile no-portal': '222233334444',
  'configure get sso_role_name --profile no-portal': 'Admin',
};
const RUNNERS = {
  posix: {
    interpreters: [['bash', ['-c']], ['zsh', ['-c']]],
    fakes: (clipboard) => [
      'aws() {',
      '  case "$*" in',
      `    'configure list-profiles') printf '%s\\n' ${PROFILES.join(' ')} ;;`,
      ...Object.entries(ANSWERS).map(([args, answer]) => `    '${args}') echo '${answer}' ;;`),
      '    *) return 255 ;;',
      '  esac',
      '}',
      clipboard ? `${clipboard}() { cat; }` : '',
    ],
  },
  powershell: {
    interpreters: [['pwsh', ['-NoProfile', '-NonInteractive', '-Command']]],
    fakes: (clipboard) => [
      'function aws {',
      '  $global:LASTEXITCODE = 0',
      '  switch ("$args") {',
      `    'configure list-profiles' { ${PROFILES.map((name) => `'${name}'`).join(', ')} }`,
      ...Object.entries(ANSWERS).map(([args, answer]) => `    '${args}' { '${answer}' }`),
      '    default { $global:LASTEXITCODE = 255 }',
      '  }',
      '}',
      clipboard ? `function ${clipboard} { process { $_ } }` : '',
    ],
  },
};

function run(shell, interpreter, args) {
  const script = [...RUNNERS[shell.syntax].fakes(shell.clipboard), accountIdCommand(shell.id)].join('\n');
  try {
    return execFileSync(interpreter, [...args, script], { encoding: 'utf8' });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

describe('CLI_SHELLS', () => {
  test('ids are unique and no platform defaults to two shells', () => {
    const ids = CLI_SHELLS.map((shell) => shell.id);
    const platforms = CLI_SHELLS.flatMap((shell) => shell.os);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(platforms).size).toBe(platforms.length);
  });

  test.each(CLI_SHELLS.map((shell) => [shell.id, shell]))('%s has its labels in every catalog and a runner here', (id, shell) => {
    for (const language of LANGUAGES) {
      expect(catalog(language)).toHaveProperty([shell.label]);
      expect(catalog(language)).toHaveProperty([shell.terminal]);
    }
    expect(RUNNERS).toHaveProperty(shell.syntax);
  });
});

describe('shellForPlatform', () => {
  test.each([
    ['mac', 'macos'],
    ['win', 'windows'],
    ['linux', 'linux'],
    ['cros', 'linux'],
    ['android', 'linux'],
    [undefined, 'linux'],
  ])('%s gets %s', (os, id) => {
    expect(shellForPlatform(os).id).toBe(id);
  });

  test('an unknown id falls back to the printing POSIX shell', () => {
    expect(getShell('beos')).toMatchObject({ id: 'linux', syntax: 'posix', clipboard: null });
  });
});

describe('accountIdCommand', () => {
  test.each([
    ['macos', 'for p in $(aws configure list-profiles); do', 'done | pbcopy'],
    ['windows', 'aws configure list-profiles | ForEach-Object {', '} | Set-Clipboard'],
  ])('%s loops over the profiles and pipes into its clipboard', (id, first, last) => {
    const lines = accountIdCommand(id).split('\n');
    expect([lines[0], lines.at(-1)]).toEqual([first, last]);
  });

  test('Linux prints instead of copying', () => {
    expect(accountIdCommand('linux')).toBe(accountIdCommand('macos').replace(/ \| pbcopy$/, ''));
  });

  const cases = CLI_SHELLS.flatMap((shell) => RUNNERS[shell.syntax].interpreters.map(([interpreter, args]) => [shell.id, interpreter, shell, args]));

  test.each(cases)('%s output from %s imports as one account per target, SSO profiles as SSO', (id, interpreter, shell, args) => {
    const output = run(shell, interpreter, args);
    if (output === null) return;
    for (const text of [output, output.replace(/\n/g, '\r\n')]) {
      const { profiles, skipped } = importProfiles(text, { idFactory: () => 'id' });
      expect(profiles.map((p) => [p.name, p.provider, p.fields.account ?? [p.fields.startUrl, p.fields.accountId, p.fields.roleName]])).toEqual([
        ['shop', 'iam-user', '111122223333'],
        ['corp', 'sso', ['https://example.awsapps.com/start', '444455556666', 'Admin']],
        ['legacy', 'sso', ['https://legacy.awsapps.com/start', '777788889999', 'ReadOnly']],
      ]);
      expect(skipped.map((s) => s.name)).toEqual(['no-portal', 'default', 'terraform-shop']);
    }
  }, 30000);
});
