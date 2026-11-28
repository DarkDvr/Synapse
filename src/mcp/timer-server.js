// A tiny MCP server (stdio, JSON-RPC 2.0, newline-delimited) exposing one tool:
// a model's own alarm — "wake me in ten minutes and tell me to check the download".
//
// Like the lease, it is deliberately stateless and does nothing itself: the request
// is an ordinary tool call in the transcript, and the harness reads it when the
// turn ends (src/timers.js). That split is why it can be this small — and why a
// timer survives a page reload, a reconnect, or a second view.
//
// The difference from the lease is what happens next. A lease makes silence
// expected while the turn runs; a timer ends the turn and has the harness send a
// message at that time, which starts a new turn. A model inside a tool call cannot
// wait for anything, so this is the only way it can come back later.
//
// stdout carries JSON-RPC and nothing else. All logging goes to stderr.
const PROTOCOL_VERSION = '2024-11-05';

const MIN_MINUTES = 0.05;
const MAX_MINUTES = 1440;

const TOOL = {
  name: 'timer',
  description:
    'Ask Synapse to wake you after a stretch of time. Call it when there is nothing useful to do ' +
    'until later — a download or a build still running, a deploy, or a check you were told to ' +
    'repeat every ten minutes — then end your turn. At that time Synapse sends you a message with ' +
    'the comment you gave, as a new turn, and you carry on from there. Nothing repeats on its own: ' +
    'call timer again in the new turn if you want another wait. This is not a pause and it does not ' +
    'block: your turn ends now and the harness wakes you. Do not use it to wait for your own tool ' +
    'call to finish — a call that is already running finishes in the turn.',
  inputSchema: {
    type: 'object',
    properties: {
      minutes: {
        type: 'number',
        description:
          'How long to wait, in minutes: 10 for ten minutes, 90 for an hour and a half, 480 for ' +
          'eight hours, 1440 for a day. Between 0.05 and 1440.',
      },
      comment: {
        type: 'string',
        description:
          'One short line saying what you will do when you wake, e.g. "check whether the 40 GB ' +
          'download has finished". It is sent back to you with the wake, and the operator sees it.',
      },
    },
    required: ['minutes', 'comment'],
    additionalProperties: false,
  },
};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, payload) {
  send({ jsonrpc: '2.0', id, result: payload });
}

function toolText(id, text, isError = false) {
  result(id, { content: [{ type: 'text', text }], isError });
}

/** "10 minutes", "6 seconds", "a day": the same spelling the lease receipt uses. */
function shown(minutes) {
  if (minutes >= 1440 && minutes % 60 === 0) return `${Math.round(minutes / 60)} hours`;
  if (minutes >= 1) return `${Math.round(minutes)} minute(s)`;
  return `${Math.round(minutes * 60)} second(s)`;
}

/** The local time the wake lands, with the day when it is not today. */
function atLabel(at) {
  const when = new Date(at);
  const today = new Date();
  const sameDay = when.toDateString() === today.toDateString();
  const time = when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  if (sameDay) return time;
  const day = when.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  return `${day} ${time}`;
}

async function handle(msg) {
  const { id, method, params } = msg;

  switch (method) {
    case 'initialize':
      return result(id, {
        protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'synapse-timer', version: '1.0.0' },
      });

    case 'notifications/initialized':
    case 'notifications/cancelled':
      return undefined;

    case 'ping':
      return result(id, {});

    case 'tools/list':
      return result(id, { tools: [TOOL] });

    case 'tools/call': {
      const name = params?.name;
      if (name !== TOOL.name) return toolText(id, `Unknown tool: ${name}`, true);
      const args = params?.arguments || {};
      const minutes = Number(args.minutes);
      const comment = String(args.comment || '').trim().slice(0, 200);

      if (!Number.isFinite(minutes) || minutes < MIN_MINUTES || minutes > MAX_MINUTES) {
        return toolText(
          id,
          `"${args.minutes}" is not a timer. Give minutes as a number between ${MIN_MINUTES} and ` +
            `${MAX_MINUTES} (a day).`,
          true,
        );
      }
      if (!comment) {
        return toolText(
          id,
          'A timer needs a comment: one short line saying what you will do when you wake, so the ' +
            'wake means something when it arrives.',
          true,
        );
      }
      const at = Date.now() + minutes * 60_000;
      process.stderr.write(`timer ${minutes} min — ${comment}\n`);
      // Say exactly where the clock starts and what the wake is. A model that reads
      // this as "the turn continues afterwards" will sit in a turn that has nothing
      // left to do, and one that reads it as repeating will wait for a second wake
      // that never comes.
      return toolText(
        id,
        `Timer set: ${shown(minutes)} — ${comment}.\n` +
          `You will be woken at ${atLabel(at)}, or as soon as this turn ends if that is later. ` +
          `The wake is a message from Synapse, in a new turn — the operator has not said anything. ` +
          `Nothing repeats on its own: call timer again when you want another wait.`,
      );
    }

    case 'resources/list':
      return result(id, { resources: [] });
    case 'resources/templates/list':
      return result(id, { resourceTemplates: [] });
    case 'prompts/list':
      return result(id, { prompts: [] });

    default:
      if (id !== undefined) {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
      return undefined;
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      // A line that is not JSON is not a request: skip it and keep reading.
      continue;
    }
    Promise.resolve(handle(msg)).catch((err) => {
      if (msg?.id !== undefined) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err.message } });
      }
    });
  }
});
process.stdin.on('end', () => process.exit(0));
process.stderr.write('synapse-timer MCP ready\n');
