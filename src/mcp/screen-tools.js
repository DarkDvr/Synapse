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
];
