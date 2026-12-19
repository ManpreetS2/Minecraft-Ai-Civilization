# Server-enforced container protection

Status: proposed; protected item sharing remains unavailable.

## Context

The [architecture](../ARCHITECTURE.md) requires a shared world and verified physical effects. The [project README](../../README.md) distinguishes personal storage and access, and the [server guide](../../server/README.md) specifies a private Paper 1.21.11 world with offline usernames. The reference design's sections on multiple communities, property access, and item transfers describe separate rights and verified physical exchanges; they list region protection as a candidate, not an adopted implementation. The reference design is available at [the reviewed source revision](https://github.com/ManpreetS2/Minecraft-Ai-Civilization/blob/55d5a86/docs/master-design-google-doc-mirror.md).

An application-side grant constrains this application's own actions; it cannot stop another Minecraft client, a hopper, a piston, an explosion, or a plugin from accessing or destroying an ordinary container. Offline usernames can be impersonated by anyone who can reach the server, so a username alone cannot establish a trustworthy principal.

## Decision

Require a server-enforced authority for protected storage and handoffs. It must bind authenticated principals to the current membership and property policy; enforce access and destruction rules at the server regardless of client behavior; reject stale, revoked, expired, or unknown grants; and fail closed through restart or loss of its policy source. It must cover direct interaction, block destruction, mechanical item movement, and other supported item-movement paths. A handoff must use an explicit recipient, hold protection throughout both transfers, recheck authorization, and verify the real inventory changes. Partial or interrupted transfers require durable reconciliation rather than a claim of completion.

Define a narrow provider-neutral lease interface and an offline test double first. The interface is not server protection and is not wired to item sharing. Until a server implementation and trustworthy principal binding are installed and verified together, the runtime must refuse protected handoffs. No current result claims protection from other clients.

## Alternatives and risks

- Application-only checks or an ordinary chest cannot stop a client that bypasses the application, so they do not meet the isolation requirement.
- Dropping items in the world permits interception and remains refused.
- A specific Paper plugin or region manager is not selected by the reviewed specifications. Compatibility, license, version, ownership-policy synchronization, bypass paths, failure behavior, and restart recovery need isolated evidence before one is adopted.
- Offline-mode identity is not sufficient for an adversarial principal boundary. A trustworthy identity and administration model is a prerequisite, including explicit rules for privileged operators.
- The authoritative property map and the server policy must not diverge. A stale or unavailable policy must deny access; migration, membership changes, grants, container replacement and cross-community handoff need explicit recovery tests.

Any future live verification must use a disposable server directory and pinned software, record versions and hashes, and demonstrate unauthorized clients cannot open, break, move or automate access to the protected container. It must not modify an existing world.
