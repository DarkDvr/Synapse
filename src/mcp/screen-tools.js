// The two desktop-reading tools a model gets, and the words it reads before using them.
//
// They are separate from the server for the reason browser-tools.js is: importing the
// server starts it and it waits on stdin, so a test can read these without spawning
// anything (13 Nov).
export const TOOLS = [
  {
    name: 'windows',
    description:
      'List the windows on the operator’s desktop: the handle, the title, the program and its size. ' +
      'Read one with capture_window. This only looks: nothing is moved, raised or focused, and ' +
      'nothing in this harness clicks, types or presses a key in a desktop app — drive an app with ' +
      'UI Automation in PowerShell instead, which asks the operator for the screen first. An app on ' +
      'the desktop is not a web page — for a page use `synapse-browser_open`, not this.',
    inputSchema: {
      type: 'object',
      properties: {
        match: {
          type: 'string',
          description: 'Optional: only windows whose title or program contains this text (case-insensitive).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'capture_window',
    description:
      'Take a picture of one window and read its text. Two ways, both invisible to the operator: ' +
      'an open window is photographed where it stands (nothing moves, no focus), and a program you ' +
      'name with `launch` is started on a Windows desktop nobody can see, photographed and closed. ' +
      'Some apps — Chromium, WinUI, a hidden window, an exclusive-fullscreen game — answer ' +
      'with a black rectangle, and a minimized window is refused before it is even tried ' +
      '(only its title bar would render). The answer says so, and there is no silent way ' +
      'around that. The picture goes in the project’s .project/shots and the answer gives its ' +
      'relative path, so the chat can show it. It only looks: capture never clicks or types in ' +
      'the window it photographed.',
    inputSchema: {
      type: 'object',
      properties: {
        hwnd: {
          type: 'integer',
          description: 'The window to read, from `windows`.',
        },
        match: {
          type: 'string',
          description: 'Or name the window by a piece of its title or program. The newest match is used.',
        },
        launch: {
          type: 'string',
          description:
            'Or a program to start on a hidden desktop and photograph there — the way to look at an app ' +
            'that is not running. A full path to the .exe.',
        },
        args: {
          type: 'string',
          description: 'Optional arguments for `launch`, e.g. a document to open.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'take_control',
    description:
      'Ask the operator for the mouse and keyboard, for a few seconds: the card names what you will do and ' +
      'for how long. Answers with the lease. Every input tool below refuses without one, and the lease ' +
      'ends on its own when the time is up. Ask, act, then call release. If this project already holds a ' +
      'lease for the same app, take_control with another of its windows moves the lease there without another ' +
      'card and without adding time; the answer says how many seconds are actually left. A replaced window ' +
      'of the same app and title is followed automatically when it is unambiguous; otherwise call take_control ' +
      'with its new handle. A different app waits until the current lease ends or is released.',
    inputSchema: {
      type: 'object',
      properties: {
        seconds: { type: 'integer', minimum: 5, maximum: 120, description: 'How long you need. A lease is a loan: ask for the least that works.' },
        reason: { type: 'string', description: 'One line the operator reads, e.g. "click Install, wait for it, then Close".' },
        hwnd: { type: 'integer', description: 'The window to work in, from `windows`.' },
        match: { type: 'string', description: 'Or name the window by part of its title.' },
      },
      required: ['seconds', 'reason'],
      additionalProperties: false,
    },
  },
  {
    name: 'release',
    description: 'Give the screen back now. The lease also ends by itself when its time is up.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'click',
    description:
      'Click once at (x, y) inside the leased window — measured from that window’s top-left corner, not ' +
      'the screen. Needs take_control.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'integer', description: 'Pixels from the window’s left edge.' },
        y: { type: 'integer', description: 'Pixels from the window’s top edge.' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'move',
    description: 'Move the pointer to (x, y) in the leased window, for a hover. Needs take_control.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'integer' },
        y: { type: 'integer' },
      },
      required: ['x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'drag',
    description: 'Press at (x, y) and drag to (toX, toY), both inside the leased window. Needs take_control.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'integer' },
        y: { type: 'integer' },
        toX: { type: 'integer' },
        toY: { type: 'integer' },
      },
      required: ['x', 'y', 'toX', 'toY'],
      additionalProperties: false,
    },
  },
  {
    name: 'scroll',
    description: 'Scroll the leased window by `dy` wheel steps (positive down). Needs take_control.',
    inputSchema: {
      type: 'object',
      properties: { dy: { type: 'integer', description: 'Wheel steps: 1 is one notch down, -1 one up.' } },
      required: ['dy'],
      additionalProperties: false,
    },
  },
  {
    name: 'type',
    description: 'Type `text` into the leased window, at whatever has the caret there. Needs take_control.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'key',
    description:
      'Press a key or a combination, e.g. "enter", "tab", "ctrl+s", "alt+f4", "ctrl+shift+s". ' +
      'Needs take_control.',
    inputSchema: {
      type: 'object',
      properties: { keys: { type: 'string' } },
      required: ['keys'],
      additionalProperties: false,
    },
  },
];
