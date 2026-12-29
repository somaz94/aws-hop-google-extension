// Each script prints one importable `[profile]` block per AWS CLI profile: an SSO profile's own settings, else the
// account STS reads. Without the portal URL (CLI versions before `--sso-session`) the importer says what is missing.
const SCRIPTS = Object.freeze({
  posix: [
    'for p in $(aws configure list-profiles); do',
    '  if id=$(aws configure get sso_account_id --profile "$p" 2>/dev/null); then',
    '    role=$(aws configure get sso_role_name --profile "$p" 2>/dev/null)',
    '    session=$(aws configure get sso_session --profile "$p" 2>/dev/null)',
    '    url=$(aws configure get sso_start_url --profile "$p" 2>/dev/null || aws configure get sso_start_url --sso-session "$session" 2>/dev/null)',
    `    printf '[profile %s]\\nsso_start_url = %s\\nsso_account_id = %s\\nsso_role_name = %s\\n\\n' "$p" "$url" "$id" "$role"`,
    '  elif id=$(aws sts get-caller-identity --profile "$p" --query Account --output text 2>/dev/null); then',
    `    printf '[profile %s]\\naws_account_id = %s\\n\\n' "$p" "$id"`,
    '  fi',
    'done',
  ],
  powershell: [
    'aws configure list-profiles | ForEach-Object {',
    '  $id = aws configure get sso_account_id --profile $_ 2>$null',
    '  if ($id) {',
    '    $role = aws configure get sso_role_name --profile $_ 2>$null',
    '    $session = aws configure get sso_session --profile $_ 2>$null',
    '    $url = aws configure get sso_start_url --profile $_ 2>$null',
    '    if (-not $url) { $url = aws configure get sso_start_url --sso-session "$session" 2>$null }',
    '    "[profile $_]`nsso_start_url = $url`nsso_account_id = $id`nsso_role_name = $role`n"',
    '  } else {',
    '    $id = aws sts get-caller-identity --profile $_ --query Account --output text 2>$null',
    '    if ($LASTEXITCODE -eq 0) { "[profile $_]`naws_account_id = $id`n" }',
    '  }',
    '}',
  ],
});

/**
 * Terminals the import helper writes the command for. A new one is one entry: `os` lists the
 * `chrome.runtime.getPlatformInfo()` values it is the default for, and `clipboard` is the command
 * the output is piped into, or null to print it.
 */
export const CLI_SHELLS = Object.freeze([
  { id: 'macos', label: 'options.cliHelper.shell.macos', terminal: 'options.cliHelper.terminal.macos', os: ['mac'], syntax: 'posix', clipboard: 'pbcopy' },
  { id: 'windows', label: 'options.cliHelper.shell.windows', terminal: 'options.cliHelper.terminal.windows', os: ['win'], syntax: 'powershell', clipboard: 'Set-Clipboard' },
  { id: 'linux', label: 'options.cliHelper.shell.linux', terminal: 'options.cliHelper.terminal.linux', os: ['linux', 'cros', 'openbsd', 'fuchsia'], syntax: 'posix', clipboard: null },
]);

const FALLBACK = 'linux';

export function getShell(id) {
  return CLI_SHELLS.find((shell) => shell.id === id) ?? CLI_SHELLS.find((shell) => shell.id === FALLBACK);
}

/** The shell whose `os` lists `os`, else the POSIX one that prints. */
export function shellForPlatform(os) {
  return CLI_SHELLS.find((shell) => shell.os.includes(os)) ?? getShell(FALLBACK);
}

export function accountIdCommand(shellId) {
  const shell = getShell(shellId);
  const lines = [...SCRIPTS[shell.syntax]];
  if (shell.clipboard) lines[lines.length - 1] += ` | ${shell.clipboard}`;
  return lines.join('\n');
}
