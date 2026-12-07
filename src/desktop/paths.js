// The desktop helpers' paths, in one place.
//
// The MCP server cannot import paths.js for everything — the harness root is real — but the
// script's location must not be guessed from a working directory: the engine starts each
// project's server in that project's folder, not in the harness.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** `src/desktop/windows.ps1` — list windows, photograph one, or launch a program unseeable. */
export const SCRIPT = path.join(HERE, 'windows.ps1');

/** `src/desktop/input.ps1` — the mouse and keyboard, inside a screen lease (7 Dec). */
export const INPUT_SCRIPT = path.join(HERE, 'input.ps1');
