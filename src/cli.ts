const helpText = `SkillBench — compare Codex performance on the same engineering task with and without an additional skill.

Bootstrap status: help is the only implemented behavior. Experiments cannot be run yet.

Usage:
  skillbench [--help]

Options:
  -h, --help  Show this help
`;

const args = process.argv.slice(2);

if (args.length === 0 || (args.length === 1 && (args[0] === '--help' || args[0] === '-h'))) {
  process.stdout.write(helpText);
} else {
  process.stderr.write(`Unknown option: ${args[0]}\nRun with --help for usage.\n`);
  process.exitCode = 2;
}
