// Patchy prototype: standing instructions set once at server startup and appended to every
// provider's runtime instructions (buildRuntimeInstructions). They depend on the session's working
// folder, which the harness passes when it knows it. Empty while not connected.
let buildPatchyInstructions: (cwd: string | null) => string = () => "";

export function setPatchyInstructions(build: (cwd: string | null) => string): void {
  buildPatchyInstructions = build;
}

export function getPatchyInstructions(cwd: string | null): string {
  return buildPatchyInstructions(cwd).trim();
}
