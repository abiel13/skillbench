# Security

Please report vulnerabilities through [GitHub private vulnerability reporting](https://github.com/abiel13/skillbench/security/advisories/new) if it is enabled for this repository. If it is unavailable, contact the maintainer through their GitHub profile to arrange a private channel.

Include the affected version, a minimal reproduction and the impact. Remove credentials and private workspace data from evidence. Avoid posting exploit details or sensitive traces in public issues.

SkillBench runs candidate code in an isolated runtime. Use only a trusted local Docker engine and follow the [live setup guide](docs/live-baseline.md). A passing preflight is required before live execution.
