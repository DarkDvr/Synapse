// When may a Multi project give up its resource slots?
//
// Pauses do not count. The project owns them across the Architect, every
// delegated worker, a report wake, and a permission card. It is done only on
// an error, when the plan has no todo/doing row left (completed, blocked or
// otherwise terminal for the operator), or with Keep Building off and the
// Architect finished. A permission refusal/ask is a pause, not an error.
export function projectReleaseReason({ tasks = [], auto = false, error = false } = {}) {
  if (error) return 'error';
  const list = Array.isArray(tasks) ? tasks : [];
  const actionable = list.some((task) => task && (task.status === 'todo' || task.status === 'doing'));
  if (!actionable) return 'plan complete';
  if (auto !== true) return 'Keep Building is off and the Architect is done';
  return '';
}
