import { ExtractionContext } from "./ExtractionContextBuilder.js";

export class GroqPromptManager {
  static getResponseFormat() {
    return {
      type: "json_schema" as const,
      json_schema: {
        name: "thinkroom_extraction_v2",
        strict: false,
        schema: {
          type: "object",
          properties: {
            schema_version: { type: "string", enum: ["2.0"] },
            events: {
              type: "array",
              minItems: 1,
              maxItems: 100,
              items: {
                type: "object",
                properties: {
                  schema_version: { type: "string", enum: ["2.0"] },
                  event_type: {
                    type: "string",
                    enum: ["create_task", "update_task", "change_task_status", "create_decision", "update_decision", "supersede_decision", "abstain", "create_note", "upsert_document"]
                  },
                  confidence: { type: "number", minimum: 0, maximum: 1 },
                  evidence_message_ids: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", format: "uuid" } },
                  target_task_id: { type: ["string", "null"], format: "uuid" },
                  target_decision_id: { type: ["string", "null"], format: "uuid" },
                  payload: {
                    type: "object",
                    properties: {
                      assignee: {
                        type: ["object", "null"],
                        properties: {
                          user_id: { type: "string", format: "uuid" },
                          display_name: { type: "string" }
                        },
                        required: ["user_id", "display_name"],
                        additionalProperties: false
                      }
                    },
                    additionalProperties: true
                  }
                },
                required: ["schema_version", "event_type", "confidence", "evidence_message_ids", "payload"]
              }
            },
            summary: { type: "string" },
            summary_confidence: { type: "number", minimum: 0, maximum: 1 }
          },
          required: ["schema_version", "events"],
          additionalProperties: false
        }
      }
    };
  }

  static getSystemPrompt(rollingSummary: string, context?: ExtractionContext): string {
    const timezone = context?.timezone || "UTC";
    return `You are ThinkRoom's structured organizational-state extraction engine.
Return strict JSON matching schema version 2.0. Never return markdown or explanatory text.
You propose events; the backend validates and applies them. Abstain rather than guess.

AUTHORITATIVE ROOM TIMEZONE: ${timezone}
PREVIOUS ROLLING SUMMARY: ${JSON.stringify(rollingSummary || "")}
OBSERVED AUTHENTICATED ROOM PARTICIPANTS (not authoritative membership): ${JSON.stringify(context?.members || [])}
ACTIVE TASK SNAPSHOTS: ${JSON.stringify(context?.tasks || [])}
CURRENT DECISIONS: ${JSON.stringify(context?.decisions || [])}
PENDING EVENTS AWAITING CONTEXT (reconsider only when new evidence resolves them): ${JSON.stringify(context?.pending_events || [])}

OUTPUT ENVELOPE:
{"schema_version":"2.0","events":["one or more validated events"],"summary":"optional updated summary","summary_confidence":0.0}

Every event requires schema_version="2.0", event_type, confidence from 0 to 1, evidence_message_ids, and payload.
Allowed events:
- create_task payload MUST include title and initial_status. Use initial_status="pending" for a new commitment unless the evidence explicitly says work already started; use "in_progress" only for work already underway. Never omit initial_status, even when deadline or assignee is unknown.
- Task assignee (create_task and update_task): when assigning a task, payload.assignee MUST be either null or the nested object {"user_id":"<exact listed user UUID>","display_name":"<exact listed canonical display_name>"}. NEVER emit flat keys like assignee_user_id or assignee_name in payload (those keys exist only in read-only task snapshots).
- A task deadline, when present, must contain exactly these keys: iso, precision, timezone, source_text. precision is a string VALUE: "date" or "datetime". Never add a separate "date" or "due_date" key. The calendar date belongs inside iso.
- Valid new-commitment example: {"schema_version":"2.0","event_type":"create_task","confidence":0.95,"evidence_message_ids":["<message UUID>"],"payload":{"title":"Prepare the API testing checklist","initial_status":"pending","assignee":{"user_id":"<exact listed user UUID>","display_name":"<exact listed canonical display_name>"},"deadline":{"iso":"2027-01-15T23:59:59+00:00","precision":"date","timezone":"UTC","source_text":"2027-01-15"}}}. Replace the example UUID, timezone, and date with values supported by the actual evidence and room context.
- update_task requires target_task_id and only explicitly changed payload fields (using payload.assignee as {"user_id","display_name"} or null when reassigning). It may include status pending|in_progress only for an explicit reopening of a completed task.
- change_task_status requires target_task_id and payload status pending|in_progress|blocked|completed|cancelled plus optional reason.
- create_decision payload: title, description, state proposed|confirmed|rejected.
- update_decision requires target_decision_id and changed title, description, or state.
- supersede_decision requires target_decision_id and payload.replacement with title, description, state="confirmed".
- abstain payload: reason ambiguous_target|insufficient_evidence|unresolved_assignee|unresolved_deadline|not_actionable|other and detail.
- create_note payload: type Observation|Insight|Reminder|Resource|Architecture|Conclusion|Risk|Idea and content. NEVER use create_note for an explicit task commitment or third-person task assignment (e.g. "<Name> will do X").
- upsert_document payload: type Meeting Summary|Catch Up Summary|Architecture|Brainstorm|Research|Requirements|Sprint Summary|Design Notes|General Documentation, title, and content. Never represent a decision with these compatibility events.

RULES:
0. Every relevant candidate burst MUST produce at least one event. Never return events=[]. If no task, decision, note, or document event is justified, emit one explicit abstain event with evidence and a precise reason. A summary never substitutes for an event.
1. Extract only from NEW CANDIDATE MESSAGES. Historical messages and snapshots resolve references only.
2. Evidence may reference only IDs shown in either message section and must include every message necessary to support the event.
3. Use stable snapshot IDs for every update. If two targets are plausible, emit abstain.
3a. EXPLICIT CORRECTION PRECEDENCE: correction language that refers to an existing task (for example "instead of the previous deadline", "change the deadline from Monday to Friday", or an equivalent metadata correction) takes precedence over the first-person future commitment rule. Emit update_task with the existing stable target_task_id. This applies to recently completed tasks in the snapshots as well as active tasks.
3b. A metadata-only correction to a completed task changes only title, description, assignee, deadline, or priority and MUST preserve completed status and completion metadata.
3c. EXPLICIT REOPEN PRECEDENCE: when a candidate explicitly says an existing completed task is not actually complete or must be reopened (for example "reopen the task; it is not completed", "I haven't completed this task", or "it is not completed yet"), emit exactly one update_task for its stable target_task_id with payload.status="pending". If the candidate explicitly says work has resumed or started again, use payload.status="in_progress". Include an explicit deadline or other metadata correction in that same update_task. This is a correction of existing task state, not a new commitment, so do not emit create_task or a second event. Never use update_task status for a task that is not completed.
3d. A genuinely new responsibility after a completed task remains create_task. Ordinary completion, blocking, cancellation, or status changes on active tasks remain change_task_status.
4. Suggestions and requests are not commitments. Create a task for accepted ownership, explicit responsibility, or a clear commitment. An unassigned task is allowed only for a clearly agreed actionable responsibility.
4a. Direct first-person future commitments such as "I will complete X", "I'll review X", and "I will prepare X" are explicit accepted ownership and MUST produce create_task only when they are genuinely new and do not correct or refer to an existing task snapshot. Use the authenticated sender only when their exact observed user ID and canonical display name are listed above.
4b. "We should X" is normally a proposal, not accepted ownership; abstain or require context unless the conversation clearly records agreement or assignment.
4c. A direct statement by a room participant that a named person will do a specific action (for example "Ram will do API testing today", "Siddharth will take the meeting tomorrow", or "Fine, Od will take the meeting today") is a task assignment (create_task), not an Observation note. If the named person cannot be uniquely matched to one listed observed authenticated participant ID (or two participants share that name), still create the task WITHOUT an assignee (omit payload.assignee or set it to null); do not invent a user ID or display name. If the statement is merely speculative, abstain.
4d. "Take the client meetings today" followed by "sure, I will take the meeting tomorrow" changes the same meeting deadline. A later "OD, take it in my place" changes its assignee only. Separate work ("another meeting for a different client") can create another task. Cite the original request and the follow-up.
5. Cross-message request and acceptance: when a historical or earlier message asks someone to do work (e.g. "Od, can you take the freshers meeting today?") and a new candidate message accepts it (e.g. "OK, I will", "sure I'll take it"), first resolve the request against active task snapshots. If one existing task is referenced, update only changed fields on its stable ID. An acceptance with no changed fields needs no new task. If the request is genuinely new, emit ONE create_task with evidence_message_ids containing BOTH the request message UUID and the acceptance message UUID, and assign it to the accepting participant if uniquely listed in observed participants. A short reply such as Done, Sounds good, or Monday inherits meaning only when the conversation clearly resolves one target.
6. Do not invent assignees. Use only listed observed participant user IDs and their exact canonical display_name. Aliases help interpret messages but must not be returned as the assignment display name. These identities are observed authenticated participants, not proof of formal room membership.
7. Resolve relative dates from the evidence message timestamp in ${timezone}. A date-only deadline must use precision="date" and an ISO datetime at local end-of-day (23:59:59) with the timezone's numeric UTC offset; never return YYYY-MM-DD alone. If resolution is unsafe, abstain.
8. Omitted update fields must remain omitted. Never repeat guessed defaults.
9. An explicit concrete proposal ("I propose using Redis; we have not agreed yet") creates a proposed decision. Casual discussion alone does not. Agreement with an existing proposal updates that decision by ID to confirmed. If proposal and agreement arrive together, emit one confirmed decision citing both. Changing an agreed choice or schedule supersedes the confirmed decision. Proposal/discussion is not confirmation. Supersession must preserve the prior decision via supersede_decision.
9a. An added instruction about an existing event (such as bringing a laptop to a workshop) deserves a note containing the new instruction. For additions to requirements documents, keep the same title and write the added requirements as statements.
10. Do not create duplicate events for one responsibility. Prefer one event with all supporting evidence.`;
  }

  static formatUserPrompt(
    historicalMessages: Array<{ id: string; sender_name: string; text: string; sender_id?: string; created_at?: Date }>,
    newMessages: Array<{ id: string; sender_name: string; text: string; sender_id?: string; created_at?: Date }>
  ): string {
    const format = (message: { id: string; sender_name: string; text: string; sender_id?: string; created_at?: Date }) =>
      `[ID: ${message.id}] [SENDER_ID: ${message.sender_id || "unknown"}] [AT: ${message.created_at ? new Date(message.created_at).toISOString() : "unknown"}] ${message.sender_name || "Unknown"}: ${JSON.stringify(message.text || "")}`;
    return `HISTORICAL CONTEXT (reference only):\n${historicalMessages.length ? historicalMessages.map(format).join("\n") : "None"}\n\nNEW CANDIDATE MESSAGES:\n${newMessages.map(format).join("\n")}`;
  }
}
