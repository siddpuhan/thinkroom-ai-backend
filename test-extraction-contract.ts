import test from "node:test";
import assert from "node:assert/strict";
import { GroqJsonParser } from "./services/ai/GroqJsonParser.js";
import { GroqPromptManager } from "./services/ai/GroqPromptManager.js";
import { ExtractionEventService } from "./services/ai/ExtractionEventService.js";
import { sanitizeProviderErrorMessage } from "./utils/groqClient.js";

const messageId = "00000000-0000-4000-8000-000000000001";
const taskId = "00000000-0000-4000-8000-000000000002";
const memberId = "00000000-0000-4000-8000-000000000003";

test("accepts a strict versioned task creation event", () => {
  const result = GroqJsonParser.parse(JSON.stringify({
    schema_version: "2.0",
    events: [{
      schema_version: "2.0",
      event_type: "create_task",
      confidence: 0.91,
      evidence_message_ids: [messageId],
      payload: {
        title: "Complete payment integration",
        assignee: { user_id: memberId, display_name: "Siddharth" },
        deadline: { iso: "2026-11-20T23:59:59+05:30", precision: "date", timezone: "Asia/Calcutta", source_text: "by Friday" },
        initial_status: "in_progress"
      }
    }]
  }));
  assert.equal(result.events.length, 1);
  assert.equal(result.invalid_events.length, 0);
});

test("quarantines invalid events without discarding valid siblings", () => {
  const result = GroqJsonParser.parse(JSON.stringify({
    schema_version: "2.0",
    events: [
      { schema_version: "2.0", event_type: "abstain", confidence: 0.6, evidence_message_ids: [messageId], payload: { reason: "ambiguous_target", detail: "Two tasks match" } },
      { schema_version: "2.0", event_type: "create_task", confidence: 5, evidence_message_ids: [messageId], payload: { title: "" } }
    ]
  }));
  assert.equal(result.events.length, 1);
  assert.equal(result.invalid_events.length, 1);
});

test("missing create_task initial_status remains invalid and quarantine preserves safe diagnostics", async () => {
  const parsed = GroqJsonParser.parse(JSON.stringify({
    schema_version: "2.0",
    events: [{
      schema_version: "2.0", event_type: "create_task", confidence: 0.99,
      evidence_message_ids: [messageId],
      payload: {
        title: "Complete project documentation",
        deadline: { iso: "2026-11-20T23:59:59+00:00", precision: "date", timezone: "UTC", source_text: "Friday" }
      }
    }]
  }));
  assert.equal(parsed.events.length, 0);
  assert.equal(parsed.invalid_events.length, 1);
  assert.deepEqual(parsed.invalid_events[0].validation_issues[0], {
    code: "invalid_value",
    path: "payload.initial_status",
    expected: '"pending" | "in_progress"',
    received_type: "missing",
    message: 'Invalid option: expected one of "pending"|"in_progress"'
  });

  const calls: Array<{ sql: string; values: unknown[] }> = [];
  const client = { query: async (sql: string, values: unknown[] = []) => {
    calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
    return { rows: [] };
  }};
  await ExtractionEventService.quarantineInvalid("room", parsed.invalid_events[0], client);
  assert.deepEqual(calls[0].values[3], [messageId]);
  const durablePayload = JSON.parse(String(calls[0].values[4]));
  assert.equal(durablePayload.raw_event.evidence_message_ids[0], messageId);
  assert.equal(durablePayload.validation_issues[0].path, "payload.initial_status");
  assert.equal(durablePayload.validation_issues[0].received_type, "missing");
});

test("valid update_task deadline correction does not require initial_status", () => {
  const parsed = GroqJsonParser.parse(JSON.stringify({
    schema_version: "2.0",
    events: [{
      schema_version: "2.0", event_type: "update_task", confidence: 0.99,
      evidence_message_ids: [messageId], target_task_id: taskId,
      payload: {
        deadline: { iso: "2026-11-20T23:59:59+00:00", precision: "date", timezone: "UTC", source_text: "Friday" }
      }
    }]
  }));
  assert.equal(parsed.invalid_events.length, 0);
  assert.equal(parsed.events[0]?.event_type, "update_task");
  assert.equal("initial_status" in (parsed.events[0] as any).payload, false);
});

test("rejects destructive defaults, malformed evidence, and unsupported fields", () => {
  for (const event of [
    { schema_version: "2.0", event_type: "create_task", evidence_message_ids: [messageId], payload: { title: "Missing confidence" } },
    { schema_version: "2.0", event_type: "update_task", confidence: 0.8, evidence_message_ids: [messageId], payload: { priority: "medium" } },
    { schema_version: "2.0", event_type: "update_task", confidence: 0.8, evidence_message_ids: ["not-a-uuid"], target_task_id: taskId, payload: { priority: "medium" } },
    { schema_version: "2.0", event_type: "create_task", confidence: 0.8, evidence_message_ids: [messageId], payload: { title: "Bad date", deadline: { iso: "Friday-ish", precision: "date", timezone: "UTC", source_text: "Friday" } } },
    { schema_version: "2.0", event_type: "create_task", confidence: 0.8, evidence_message_ids: [messageId], payload: { title: "Extra field", invented: true } }
  ]) {
    const result = GroqJsonParser.parse(JSON.stringify({ schema_version: "2.0", events: [event] }));
    assert.equal(result.events.length, 0);
    assert.equal(result.invalid_events.length, 1);
  }
});

test("rejects malformed envelopes and legacy unversioned payloads", () => {
  assert.throws(
    () => GroqJsonParser.parse("provider-private-output"),
    (error: Error) => error.message.includes("Failed to parse Groq response") && !error.message.includes("provider-private-output")
  );
  assert.throws(() => GroqJsonParser.parse(JSON.stringify({ tasks: [] })));
});

test("provider response format requires at least one structured event", () => {
  const format = GroqPromptManager.getResponseFormat();
  assert.equal(format.type, "json_schema");
  assert.equal(format.json_schema.strict, false);
  assert.equal(format.json_schema.schema.properties.events.minItems, 1);
  const prompt = GroqPromptManager.getSystemPrompt("", {
    room_id: "room",
    timezone: "UTC",
    members: [], tasks: [], decisions: [], pending_events: [], authorized_message_ids: new Set()
  });
  assert.match(prompt, /Direct first-person future commitments/);
  assert.match(prompt, /MUST produce create_task/);
  assert.match(prompt, /EXPLICIT CORRECTION PRECEDENCE/);
  assert.match(prompt, /EXPLICIT REOPEN PRECEDENCE/);
  assert.match(prompt, /payload\.status="pending"/);
  assert.match(prompt, /metadata-only correction.*MUST preserve completed status/i);
  assert.match(prompt, /Never return events=\[\]/);
  assert.match(prompt, /summary never substitutes for an event/i);
});

test("completed-task reopen correction is a single valid update_task with optional deadline", () => {
  const format = GroqPromptManager.getResponseFormat();
  const prompt = GroqPromptManager.getSystemPrompt("The documentation task was marked completed.", {
    room_id: "room",
    timezone: "Asia/Calcutta",
    members: [{ user_id: memberId, display_name: "Siddharth", aliases: [], identity_status: "observed_authenticated" }],
    tasks: [{
      id: taskId, title: "Prepare documentation work", description: null,
      status: "completed", assignee_user_id: memberId, assignee_name: "Siddharth",
      deadline: null, priority: "medium", completed_at: "2026-11-15T11:39:20.652Z",
      recent_activity: [], source_message_ids: [messageId]
    }],
    decisions: [], pending_events: [], authorized_message_ids: new Set([messageId])
  });
  assert.equal(format.json_schema.schema.properties.events.minItems, 1);
  assert.match(prompt, new RegExp(taskId));
  assert.match(prompt, /reopen the task; it is not completed/);
  assert.match(prompt, /same update_task/);

  const parsed = GroqJsonParser.parse(JSON.stringify({
    schema_version: "2.0",
    events: [{
      schema_version: "2.0", event_type: "update_task", confidence: 0.99,
      target_task_id: taskId, evidence_message_ids: [messageId],
      payload: {
        status: "pending",
        deadline: { iso: "2026-11-20T23:59:59+05:30", precision: "date", timezone: "Asia/Calcutta", source_text: "Friday" }
      }
    }]
  }));
  assert.equal(parsed.invalid_events.length, 0);
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0]?.event_type, "update_task");
  assert.equal((parsed.events[0] as any).payload.status, "pending");
  assert.equal((parsed.events[0] as any).payload.deadline.source_text, "Friday");
});

test("update_task reopening contract rejects terminal or blocked target statuses", () => {
  for (const status of ["completed", "cancelled", "blocked"]) {
    const parsed = GroqJsonParser.parse(JSON.stringify({
      schema_version: "2.0",
      events: [{
        schema_version: "2.0", event_type: "update_task", confidence: 0.99,
        target_task_id: taskId, evidence_message_ids: [messageId], payload: { status }
      }]
    }));
    assert.equal(parsed.events.length, 0, status);
    assert.equal(parsed.invalid_events.length, 1, status);
  }
});

test("reported completed-task deadline correction maps to update_task in deterministic provider fixture", () => {
  const prompt = GroqPromptManager.getSystemPrompt("Updated task status to completed.", {
    room_id: "room",
    timezone: "UTC",
    members: [{ user_id: memberId, display_name: "Siddharth", aliases: [], identity_status: "observed_authenticated" }],
    tasks: [{
      id: taskId, title: "Prepare project documentation for next review meeting", description: null,
      status: "completed", assignee_user_id: memberId, assignee_name: "Siddharth",
      deadline: "2026-11-16T23:59:59.000Z", priority: "medium",
      completed_at: "2026-11-15T11:39:20.652Z", recent_activity: [], source_message_ids: [messageId]
    }],
    decisions: [], pending_events: [], authorized_message_ids: new Set([messageId])
  });
  assert.match(prompt, new RegExp(taskId));
  assert.match(prompt, /instead of the previous deadline/);

  const mockedProviderResponse = JSON.stringify({
    schema_version: "2.0",
    events: [{
      schema_version: "2.0", event_type: "update_task", confidence: 0.99,
      target_task_id: taskId, evidence_message_ids: [messageId],
      payload: { deadline: { iso: "2026-11-20T23:59:59+00:00", precision: "date", timezone: "UTC", source_text: "Friday" } }
    }]
  });
  const parsed = GroqJsonParser.parse(mockedProviderResponse);
  assert.equal(parsed.events[0]?.event_type, "update_task");
  assert.equal((parsed.events[0] as any).target_task_id, taskId);
});

test("provider error diagnostics redact credentials", () => {
  const sanitized = sanitizeProviderErrorMessage("Authorization: Bearer secret-token api_key=gsk-supersecret refresh_token=refresh-secret");
  assert.doesNotMatch(sanitized, /secret-token|gsk-supersecret|refresh-secret/);
  assert.match(sanitized, /REDACTED/);
});

test("mocked provider commitments preserve event semantics, evidence, assignment, and deadlines", () => {
  const observedAt = new Date("2026-11-15T10:34:41.920Z");
  const cases = [
    {
      message: "I will complete the homepage redesign by Friday.",
      title: "Complete homepage redesign",
      deadline: { iso: "2026-11-18", precision: "datetime", timezone: "+00:00", source_text: "Friday" },
      expectedDeadline: "2026-11-20T23:59:59+00:00"
    },
    {
      message: "I'll review the pull request tomorrow.",
      title: "Review pull request",
      deadline: { iso: "2026-11-16T23:59:59Z", precision: "date", timezone: "UTC", source_text: "tomorrow" },
      expectedDeadline: "2026-11-16T23:59:59+00:00"
    },
    {
      message: "I will prepare the API documentation.",
      title: "Prepare API documentation",
      deadline: undefined,
      expectedDeadline: undefined
    }
  ];

  for (const item of cases) {
    const deadline = item.deadline ? { deadline: item.deadline } : {};
    const parsed = GroqJsonParser.parse(JSON.stringify({
      schema_version: "2.0",
      events: [{
        schema_version: "2.0", event_type: "create_task", confidence: 0.95,
        evidence_message_ids: [messageId],
        payload: {
          title: item.title,
          assignee: { user_id: memberId, display_name: "Siddharth" },
          initial_status: "pending",
          ...deadline
        }
      }]
    }), { timezone: "UTC", evidenceTimestamps: new Map([[messageId, observedAt]]) });
    const event = parsed.events[0] as any;
    assert.equal(event.event_type, "create_task", item.message);
    assert.equal(event.payload.title, item.title);
    assert.equal(event.payload.initial_status, "pending");
    assert.deepEqual(event.payload.assignee, { user_id: memberId, display_name: "Siddharth" });
    assert.deepEqual(event.evidence_message_ids, [messageId]);
    assert.equal(event.payload.deadline?.iso, item.expectedDeadline);
  }
});

test("proposal and ambiguous commitment use explicit abstention instead of fabricated tasks", () => {
  for (const [message, reason] of [
    ["We should fix the login bug before release.", "insufficient_evidence"],
    ["I will handle it.", "ambiguous_target"]
  ] as const) {
    const parsed = GroqJsonParser.parse(JSON.stringify({
      schema_version: "2.0",
      events: [{
        schema_version: "2.0", event_type: "abstain", confidence: 0.85,
        evidence_message_ids: [messageId], payload: { reason, detail: message }
      }]
    }));
    assert.equal(parsed.events[0]?.event_type, "abstain");
    assert.deepEqual(parsed.events[0]?.evidence_message_ids, [messageId]);
  }
});

test("new commitment guidance requires initial_status and forbids a redundant deadline date key", () => {
  const prompt = GroqPromptManager.getSystemPrompt("");
  assert.match(prompt, /create_task payload MUST include title and initial_status/);
  assert.match(prompt, /Never omit initial_status/);
  assert.match(prompt, /Never add a separate "date" or "due_date" key/);

  const parsed = GroqJsonParser.parse(JSON.stringify({
    schema_version: "2.0",
    events: [{
      schema_version: "2.0", event_type: "create_task", confidence: 0.95,
      evidence_message_ids: [messageId],
      payload: {
        title: "Prepare the API testing checklist",
        initial_status: "pending",
        deadline: {
          iso: "2027-01-15T23:59:59+00:00", precision: "date", timezone: "UTC",
          source_text: "2027-01-15", date: "2027-01-15"
        }
      }
    }]
  }));
  assert.equal(parsed.events.length, 0);
  assert.equal(parsed.invalid_events.length, 1);
  assert.match(parsed.invalid_events[0]?.validation_issues?.[0]?.path || "", /payload.deadline/);
});


test("explicit named work without verified identity remains an unassigned task candidate", () => {
  const prompt = GroqPromptManager.getSystemPrompt("");
  assert.match(prompt, /Ram will do API testing today/);
  assert.match(prompt, /still create the task WITHOUT an assignee/);
  assert.match(prompt, /not an Observation note/);

  const parsed = GroqJsonParser.parse(JSON.stringify({
    schema_version: "2.0",
    events: [{
      schema_version: "2.0", event_type: "create_task", confidence: 0.9,
      evidence_message_ids: [messageId],
      payload: { title: "Do API testing", initial_status: "pending" }
    }]
  }));
  assert.equal(parsed.invalid_events.length, 0);
  assert.equal(parsed.events.length, 1);
  assert.equal(parsed.events[0]?.event_type, "create_task");
  if (parsed.events[0]?.event_type === "create_task") {
    assert.equal(parsed.events[0].payload.assignee, undefined);
    assert.equal(parsed.events[0].payload.initial_status, "pending");
  }
});


test("client meeting follow-up changes only its deadline and leaves ambiguous references for review", async () => {
  const { resolveMeetingReschedule } = await import("./services/ai/meetingFollowup.js");
  const proposal = GroqJsonParser.parse(JSON.stringify({ schema_version: "2.0", events: [{
    schema_version: "2.0", event_type: "create_task", confidence: .95, evidence_message_ids: [messageId],
    payload: { title: "Take meeting tomorrow", initial_status: "pending",
      assignee: { user_id: memberId, display_name: "Siddharth" },
      deadline: { iso: "2026-12-24T23:59:59Z", precision: "date", timezone: "UTC", source_text: "tomorrow" } }
  }] })).events[0];
  const task = { id: taskId, title: "Take meetings for those clients today", status: "pending",
    source_message_ids: ["request"], assignee_user_id: memberId, description: null, assignee_name: "Siddharth",
    deadline: null, priority: "medium", completed_at: null, recent_activity: [] };
  const history = [{ id: "request", text: "Siddharth pls take meetings for those clients today" }];
  const reply = [{ id: messageId, sender_id: memberId, text: "I will take the meeting tomorrow" }];
  if (proposal.event_type !== "create_task") throw Error("expected provider create fixture");
  const od = { user_id: "00000000-0000-4000-8000-000000000010", display_name: "OD" };
  const handoff = resolveMeetingReschedule({ ...proposal, payload: { ...proposal.payload, assignee: od } }, [task],
    [{ ...reply[0], text: "Sorry tomorrow I cannot take the meeting. OD, you take the meeting in my place." }], history);
  assert.equal(handoff.event.event_type, "update_task");
  if (handoff.event.event_type !== "update_task") throw Error("expected handoff");
  assert.equal(handoff.event.target_task_id, taskId);
  assert.deepEqual(handoff.event.payload, { assignee: od });
  const result = resolveMeetingReschedule(proposal, [task], reply, history);
  assert.equal(result.event.event_type, "update_task");
  if (result.event.event_type !== "update_task") throw Error("expected update");
  assert.equal(result.event.target_task_id, taskId);
  assert.deepEqual(Object.keys(result.event.payload), ["deadline"]);
  assert.deepEqual(result.event.evidence_message_ids, [messageId]);
  assert.equal(resolveMeetingReschedule(proposal, [task, { ...task, id: "second" }], reply, history).ambiguous, true);
  assert.equal(resolveMeetingReschedule(proposal, [task], [{ ...reply[0], text: "I will take another meeting tomorrow" }], history).event.event_type, "create_task");
});

test("explicit proposals reach extraction and new workshop instructions survive duplicate checking", async () => {
  const { MessageRelevanceService } = await import("./services/ai/MessageRelevanceService.js");
  const { areNotesSimilar } = await import("./services/ai/DeduplicationService.js");
  assert.equal(MessageRelevanceService.classifyBurst([{ id: messageId, text: "I propose using Redis to cache API responses." }], []).classification, "relevant");
  const note = { type: "Reminder", content: "Attend the workshop" };
  assert.equal(areNotesSimilar(note, { ...note, content: "Attend the workshop and bring a laptop" }), false);
  assert.equal(areNotesSimilar(note, { ...note, content: "Attend the workshop." }), true);
});

test("requirements additions preserve the original text and replay once", async () => {
  const { DocumentService } = await import("./services/documents/DocumentService.js");
  const document = { id: taskId, category: "Requirements", title: "Authentication", content: "JWT required. Links expire after 15 minutes." };
  const db = { query: async (sql: string, args: string[]) => {
    if (sql.includes("UPDATE documents")) document.content = args[0];
    else assert.match(sql, /SELECT .* FROM documents/);
    return { rows: [document] };
  }};
  const update = { roomId: "101", category: document.category, title: document.title, content: "Limit resets to five per hour." };
  await DocumentService.upsertDocument(update, db);
  await DocumentService.upsertDocument(update, db);
  assert.equal(document.content, "JWT required. Links expire after 15 minutes.\n\nLimit resets to five per hour.");
});

test("a provider create for the same confirmed decision preserves evidence without inserting a second card", async () => {
  const { DecisionService } = await import("./services/decisions/DecisionService.js");
  const prior = { id: taskId, title: "Client review schedule", description: "Meet Thursday", state: "confirmed" };
  const queries: string[] = [];
  const db = { query: async (sql: string) => {
    queries.push(sql);
    if (sql.includes("FROM decisions")) return { rows: [prior] };
    assert.match(sql, /INSERT INTO workspace_item_sources/);
    return { rows: [] };
  }};
  const event = { schema_version: "2.0" as const, event_type: "create_decision" as const, confidence: .95,
    evidence_message_ids: [messageId], payload: { title: prior.title, description: prior.description, state: "confirmed" as const } };
  assert.equal((await DecisionService.applyCreate("100", event, db)).decision.id, prior.id);
  assert.equal((await DecisionService.applyCreate("100", { ...event, payload: { ...event.payload, description: "Meet Friday" } }, db)).decision, null);
  assert.equal(queries.filter(q => q.includes("INSERT INTO decisions")).length, 0);
});
