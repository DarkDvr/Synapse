// Can this action reach Synapse?
//
// The page has one live link (web/connection.js). While it is down, an action that
// would ask the server for something must not run: the request cannot be delivered,
// and the half-done state it leaves behind is worse than a click that says no — a
// permission card taken off the screen and never answered, a compact marked as
// running that nothing will finish, a project switch that lands on a blank chat.
//
// The controls that live in the page's own chrome are disabled by `render()` in
// connection.js. This is for the ones drawn inside the conversation, where the
// transcript is a reading surface and must not be greyed out as a whole.
import { state } from './state.js';
import { toast } from './toast.js';

/** True while the link is up; offline it says why and answers false. */
export function canReach(action = 'That') {
  if (state.link !== 'offline') return true;
  toast('Disconnected', `${action} needs Synapse, and this page cannot reach it.`);
  return false;
}
