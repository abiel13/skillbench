const runtimeEnvironmentKeys = [
  'PATH',
  'Path',
  'SystemRoot',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'PATHEXT',
];

export function runtimeEnv(overrides = {}) {
  const environment = {};
  for (const key of runtimeEnvironmentKeys) {
    const value = process.env[key];
    if (value !== undefined) {
      environment[key] = value;
    }
  }

  return { ...environment, ...overrides };
}
