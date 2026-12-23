import type { ExtractionEvent } from "./ExtractionContract.js";
import type { TaskSnapshot } from "./ExtractionContextBuilder.js";

type Message = { id: string; text: string; sender_id?: string };

// Narrow fallback for a provider that emits a new task for "I'll take the meeting tomorrow".
// Require an explicit reference, an existing active meeting and its source in the conversation.
export function resolveMeetingReschedule(event: ExtractionEvent, tasks: TaskSnapshot[], candidates: Message[], history: Message[])
  : { event: ExtractionEvent; ambiguous?: boolean } {
  if (event.event_type !== 'create_task') return { event };
  const meeting = /\bmeetings?\b/i;
  if (!meeting.test(event.payload.title)) return { event };
  const evidence = new Set(event.evidence_message_ids);
  const handoff = candidates.find(m => evidence.has(m.id) && /\b(?:in my place|instead of me)\b/i.test(m.text)
    && /\bmeetings?\b/i.test(m.text));
  const reply = handoff || candidates.find(m => evidence.has(m.id) &&
    /\b(?:i will|i['\u2019]ll)\s+(?:take|hold|host|run|handle)\s+(?:the|that|those)\s+meetings?\b/i.test(m.text));
  if (!reply || /\b(?:another|separate|additional|new|different)\b/i.test(reply.text)) return { event };
  // A named client or additional subject can refer to a different meeting.
  // Leave the provider's original event intact when the referent is qualified.
  if (/\bmeetings?\s+(?:for|with|about|on behalf of)\b/i.test(reply.text)) return { event };
  const conversation = new Set([...history, ...candidates].map(m => m.id));
  const matches = tasks.filter(t => ['pending','in_progress','blocked'].includes(t.status) &&
    meeting.test(t.title) && t.source_message_ids.some(id => conversation.has(id)));
  if (!matches.length) return { event };
  const linked = matches.filter(t => t.source_message_ids.some(id => evidence.has(id)));
  const possible = linked.length ? linked : matches;
  if (possible.length !== 1) return { event, ambiguous: true };
  const target = possible[0];
  if (!target.assignee_user_id || reply.sender_id !== target.assignee_user_id || !event.payload.assignee ||
      (handoff ? event.payload.assignee.user_id === target.assignee_user_id :
        event.payload.assignee.user_id !== target.assignee_user_id || !event.payload.deadline)) {
    return { event, ambiguous: true };
  }
  if (handoff) {
    const names = event.payload.assignee.display_name.toLowerCase().trim().split(/\s+/);
    const words = new Set(handoff.text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
    if (!names.every(name => words.has(name))) return { event, ambiguous: true };
  }
  return { event: { schema_version: event.schema_version, confidence: event.confidence,
    evidence_message_ids: event.evidence_message_ids, event_type: 'update_task',
    target_task_id: target.id, payload: handoff ? { assignee: event.payload.assignee } : { deadline: event.payload.deadline } } };
}
