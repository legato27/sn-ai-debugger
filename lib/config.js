// Table names and heuristics. Documented names (ServiceNow docs, Australia) are marked [V];
// the rest are best-effort [U] and are probed at run time, so a missing table is skipped, not fatal.

export const TABLES = {
  plan: ['sn_aia_execution_plan'],                 // [V]
  task: ['sn_aia_execution_task'],                 // [V]
  message: ['sn_aia_message'],                     // [V]
  toolExec: ['sn_aia_tools_execution', 'sn_aia_tool_execution'], // [U] the plan's "Execution tools" list [V]
  agent: ['sn_aia_agent'],                         // [V]
  agentToolM2M: ['sn_aia_agent_tool_m2m'],         // [V]
  teamMember: ['sn_aia_team_member'],              // [V]
  trigger: ['sn_aia_trigger_configuration'],       // [V]
  memory: ['sn_aia_memory'],                       // [V]
  workflow: ['sn_aia_usecase'],                    // [U]
  tool: ['sn_aia_tool'],                           // [U]
  skill: ['sn_nowassist_skill_config', 'sn_nowassist_skill_config_status'], // [U] / [V]
  prompt: ['sys_generative_ai_config', 'sys_generative_ai_prompt_config'], // [V] (prompt_config: Brazil upgrade notes)
  agentProperty: ['sn_aia_property'],              // [V] Brazil upgrade notes
  externalAgent: ['sn_aia_external_agent_configuration'], // [V] Brazil upgrade notes
  genaiLog: ['sys_generative_ai_log'],             // [V]
  usageLog: ['sys_gen_ai_usage_log'],              // [V]
  logMetadata: ['sys_gen_ai_log_metadata'],        // [V]
  capability: ['sys_one_extend_capability'],       // [V]
  conversation: ['sys_cs_conversation'],           // [U]
  syslog: ['syslog'],
  http: ['sys_outbound_http_log'],                 // [U]
  flow: ['sys_flow_context'],                      // [U]
  rca: ['sys_restricted_caller_access'],           // [U]
  // Deeper sources (2026 research; all probed, missing ones are skipped).
  genAiM2M: ['sn_aia_gen_ai_m2m'],                 // [V] execution task ↔ Gen AI log metadata join
  mcpLog: ['sn_mcp_execution_logs'],               // [V] MCP Client request/response log (Zurich)
  genaiMetric: ['sys_generative_ai_metric'],       // [V] guardrail trigger results + LLM quality metrics
  a2aHistory: ['sn_aia_external_agent_exec_history'], // [V] A2A external-agent handoffs
  interaction: ['interaction'],                    // [V] channel/session linkage
  interactionRel: ['interaction_related_record'],  // [V] records a conversation touched
  nluLog: ['open_nlu_predict_log'],                // [V] NLU intent/entity predictions with scores
  observeSession: ['sn_ai_observe_ai_session'],    // [V] AI Control Tower session evaluations (Zurich)
  observeTrace: ['sn_ai_observe_ai_trace'],        // [V] AI Control Tower traces
  flowLog: ['sys_flow_log'],                       // [V] flow-correlated log lines (28-day retention)
  agentConfig: ['sn_aia_agent_config'],            // [V] per-agent discoverability flags
  agentRoleCfg: ['sys_agent_access_role_configuration'], // [V] agent run-as role configuration
  txn: ['syslog_transaction'],                     // [V] transaction-level performance
  oneExtendUsage: ['sys_one_extend_usage'],        // [V] each Gen AI capability invocation and its provider (Gen AI Controller reference)
  searchEvent: ['sys_search_event'],               // [V] AI Search queries, result status, Genius Result display (search event logs)
};

// Documented retention windows (days). When a trace window is older and the source is empty,
// the collector says so instead of implying the run produced nothing.
export const RETENTION_DAYS = { flowLog: 28, flow: 14, toolExec: 395 };

// Order used when an ID is pasted without a table: first hit wins.
export const RESOLVE_ORDER = [
  'plan', 'agent', 'workflow', 'tool', 'skill', 'prompt', 'genaiLog',
  'task', 'message', 'toolExec', 'conversation', 'capability',
];

export const KIND_LABEL = {
  plan: 'Execution plan', agent: 'AI agent', workflow: 'Agentic workflow', tool: 'Tool',
  skill: 'AI skill (Now Assist / ServiceNow Otto)', prompt: 'Prompt config', genaiLog: 'Gen AI log entry',
  task: 'Execution task', message: 'Agent message', toolExec: 'Tool execution', conversation: 'VA conversation',
  capability: 'OneExtend capability',
};

// Reverse-reference discovery only follows child tables with these prefixes,
// so we don't drag in sys_audit, sys_journal_field and friends.
export const CHILD_TABLE_PREFIXES = [
  'sn_aia', 'sys_gen', 'sys_generative', 'sn_nowassist', 'sn_now_assist', 'sys_one_extend', 'sys_cs_',
];

// Store apps whose versions matter for AI debugging.
export const PLUGIN_SCOPE_QUERY = [
  'scopeSTARTSWITHsn_aia', 'scopeSTARTSWITHsn_generative', 'scopeSTARTSWITHsn_nowassist',
  'scopeSTARTSWITHsn_now_assist', 'scopeLIKEgen_ai', 'scopeLIKEone_extend', 'scopeLIKEskill_kit', 'scopeLIKEmcp',
].join('^OR');

// ACL types for agentic AI. Brazil enforces deny-by-default for these on newly activated
// instances: each agent, workflow, skill, flow and flow action needs its own ACL. [V] Brazil release notes
export const AI_ACL_TYPES = ['gen_ai_agent', 'gen_ai_workflow', 'gen_ai_skill', 'flow', 'flow_action'];

// Build tag / build name properties used to tell the release family and patch.
export const RELEASE_PROPS = ['glide.buildtag.last', 'glide.buildtag', 'glide.buildname', 'glide.war'];
export const RELEASE_ORDER = ['washingtondc', 'xanadu', 'yokohama', 'zurich', 'australia', 'brazil'];

// Heuristic field matchers, applied to real field names discovered from sys_dictionary.
export const FIELD_HINTS = {
  state: [/^state$/, /^status$/, /state/, /status/],
  error: [/^error$/, /error_message/, /^error/, /exception/, /failure/, /error/],
  input: [/^input$/, /^inputs$/, /input_payload/, /request/, /input/],
  output: [/^output$/, /^outputs$/, /^response$/, /^result$/, /output/, /response/, /result/],
  name: [/^name$/, /^display_name$/, /^label$/, /^title$/, /name/],
  instructions: [/^instructions$/, /instruction/, /^prompt$/, /role/],
  description: [/^description$/, /description/],
  active: [/^active$/],
  prompt: [/^prompt$/, /final_prompt/, /prompt/],
  inputSchema: [/input_schema/, /^inputs$/, /input_parameters/, /tool_inputs/],
  start: [/^start/, /started/, /start_time/],
  end: [/^end/, /ended/, /end_time/, /completed/],
  duration: [/duration/, /response_time/, /elapsed/],
  content: [/^content$/, /^message$/, /^text$/, /content/, /message/],
  guard: [/guard/, /offensive/, /injection/, /sensitive/, /blocked/],
  level: [/^level$/],
  source: [/^source$/],
  httpStatus: [/response_status/, /status_code/, /^status$/],
  url: [/^url$/, /endpoint/, /url/],
  // Generative AI log columns (Gen AI Controller table reference, Australia) [V] labels, [U] element names.
  // user_role and execution/response time: named by the AI-agent troubleshooting guide as RCA columns. [V]
  userRole: [/^user_role$/, /user_role/],
  executionTime: [/^execution_time$/, /^response_time$/, /execution_time/, /response_time/],
  errorCode: [/^error_code$/, /error_code/],
  model: [/^model_name$/, /^model$/, /model_name/],
  promptTokens: [/^prompt_token_count$/, /prompt_token/, /input_token/],
  responseTokens: [/^response_token_count$/, /response_token/, /output_token/, /completion_token/],
  outputMeta: [/^output_metadata$/, /output_meta/],
  feedback: [/^feedback$/],
  promptConfig: [/^prompt_config$/, /prompt_config/, /generative_ai_config/],
  // Prompt configuration (AI Skill Kit "Configurations": model, temperature, token limits). [U]
  maxTokens: [/^max_tokens$/, /max_token/, /token_limit/, /max_output/],
  // OneExtend usage: which capability and provider served a call. [U] element names, probed at run time.
  capability: [/^capability$/, /capability/],
  provider: [/^provider$/, /provider/],
  // NLU predictions, Gen AI metrics, transactions. [U] element names, probed at run time.
  score: [/^score$/, /^confidence$/, /confidence/, /score/],
  intent: [/^intent$/, /predicted_intent/, /intent/, /topic/],
  utterance: [/^utterance$/, /utterance/, /input_text/, /^text$/],
  metricValue: [/^value$/, /^result$/, /metric_value/, /result/],
};

// Set to true, flows, subflows and actions run from a custom skill record no flow execution
// details. [V] AI Skill Kit "Test a prompt"
export const SKILL_FLOW_QUICK_MODE_PROP = 'com.glide.oneapi.fdih.async.quick.mode';

export const DEFAULT_SETTINGS = {
  windowMinutes: 2,        // +/- buffer around a run when pulling time-correlated logs
  rowLimit: 50,            // max rows per child table
  redact: true,            // redact PII in exports
  includeBodies: false,    // include full prompt/response bodies in exports
  stuckMinutes: 5,         // plan age before a non-terminal state counts as stuck
  actionsEnabled: false,   // show the opt-in stop-script actions
};
