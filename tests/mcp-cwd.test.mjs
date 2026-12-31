// No MCP server may keep a project folder as its working directory.
//
// The engine starts each server with the project as its cwd. Windows will not rename or
// recycle a folder while a process's cwd is inside it, so a project whose servers were
// still running could not be deleted (31 Dec: seven of the ten servers stayed in the
// folder; only browser, git and process had stepped out). This spawns every server the
// same way the engine does and removes the folder while it is still running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from './tmpdir.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const MCP = path.join(ROOT, 'src', 'mcp');
const SERVERS = fs.readdirSync(MCP).filter((name) => name.endsWith('-server.js')).sort();

function ready(child) {
  return new Promise((resolve, reject) => {
    let noise = '';
    const timer = setTimeout(() => reject(new Error(`did not become ready: ${noise}`)), 5000);
    child.stderr.on('data', (chunk) => {
      noise += chunk;
      if (noise.includes('MCP ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`exited with ${code}: ${noise}`));
    });
  });
}

test('every MCP server steps out of its project folder at start-up', async () => {
  assert.ok(SERVERS.length >= 10, 'the MCP servers were found');
  for (const name of SERVERS) {
    const dir = tmpdir(`synapse-mcp-cwd-${name.replace(/\.js$/, '')}-`);
    fs.writeFileSync(path.join(dir, 'project.txt'), 'x');
    fs.writeFileSync(path.join(dir, 'browser-config.json'), JSON.stringify({ browser: {} }));
    const child = spawn(process.execPath, [path.join(MCP, name)], {
      cwd: dir,
      env: {
        ...process.env,
        SYNAPSE_BROWSER_CONFIG: path.join(dir, 'browser-config.json'),
        SYNAPSE_BROWSER_HIDDEN_DESKTOP: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      await ready(child);
      assert.equal(child.exitCode, null, `${name} should still be running`);
      assert.doesNotThrow(() => fs.rmSync(dir, { recursive: true, force: true }), `${name} keeps its project folder locked`);
    } finally {
      try { child.kill(); } catch { /* gone */ }
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* swept at exit */ }
    }
  }
});
