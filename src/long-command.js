// How long a command has to run before it is "long" for the lease.
//
// One number, three places that must agree: the harness nudge that teaches a model to
// call `lease` after a long command (`src/turn-guard.js`), the worker brief that tells it
// to call it before one (`src/runs.js`), and the lease tool's own description
// (`src/mcp/lease-server.js`). They did not agree for a day — the brief and the tool said
// ten minutes while the nudge fired at two — and a model judged by one number and briefed
// on another is a harness that contradicts itself (6 Dec).
export const LONG_COMMAND_MINUTES = 5;

export const LONG_COMMAND_MS = LONG_COMMAND_MINUTES * 60_000;
