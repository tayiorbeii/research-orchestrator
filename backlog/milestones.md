# Milestones

## M1: Mock vertical slice

- Bootstrap TypeScript project.
- Implement schemas.
- Implement feature normalization.
- Implement probe generation.
- Implement mock evidence provider.
- Implement candidate scoring.
- Implement artifact writer.
- Add CLI mock command.

## M2: Real provider boundaries

- Define `EvidenceProvider` and `RepoExplainer` ports.
- Implement owned GitHub provider adapters (`GhGitHubEvidenceProvider`, `GitHubEvidenceProvider`).
- Implement DeepWiki provider adapter.
- Add structured provider errors.
- Add config loading.

## M3: GitHub-backed discovery

- Call GitHub search APIs for code and repo discovery.
- Normalize search results.
- Read exact SHA-pinned files.
- Preserve evidence anchors.
- Handle pagination and incomplete results.

## M4: DeepWiki enrichment

- Check DeepWiki availability.
- Extract freshness metadata.
- Capture available repo/wiki metadata.
- Verify critical claims with exact GitHub source reads.

## M5: MCP exposure

- Add MCP server.
- Expose four tools.
- Support mock mode.
- Support writing artifacts to disk.

## M6: Eval harness

- Add benchmark tasks.
- Collect metrics.
- Add golden mock snapshots.
- Track false positives and completeness.
