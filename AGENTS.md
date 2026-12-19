# Minecraft AI Civilization — agent instructions (main)

Read [project.md](project.md) first (charter and current design). Key rules from it:

- **Windows is the primary platform.** macOS is secondary. Do not require a Mac and do not weaken safety checks to make something pass.
- **AI autonomy first.** Build the capabilities, not the citizens decisions. Do not script outcomes or give free materials.
- No real Paper server execution, paid inference, protected-world changes or protected merges without explicit owner authorization.

## Hard limits

- Draft PRs only. The owner merges. Never merge or push to `main`.
- Stay inside the task. If it is unclear or out of scope, stop and say why.

## Verify

`pnpm install`, then `pnpm typecheck`, `pnpm lint` and `pnpm test`.
