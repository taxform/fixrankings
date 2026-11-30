// Ambient declarations for the plain-JavaScript shared libs in netlify/lib/.
// The libs are verified by node --check + live scoring runs (see
// netlify/functions/AUDIT_ENGINE.md); full .d.ts authoring is a later polish
// step, not a launch blocker. This file exists so `npm run typecheck`
// (tsc --noEmit -p tsconfig.json) passes on the whole project.
declare module "../lib/fixrankings-audit.mjs";
declare module "../lib/fixrankings-github.mjs";
declare module "../lib/fixrankings-refresh.mjs";
declare module "../lib/fixrankings-serp.mjs";
