// Main class
export { LLMock } from "./llmock.js";

// Server
export { createServer, type ServerInstance } from "./server.js";

// Fixture loading
export {
  loadFixtureFile,
  loadFixturesFromDir,
  validateFixtures,
  renderValidationRef,
  normalizeResponse,
} from "./fixture-loader.js";
export type { ValidationRef, ValidationResult } from "./fixture-loader.js";
export { FixtureLoadError, MisbehaviorConfigError } from "./fixture-loader.js";
export type { FixtureLoadErrorJSON, MisbehaviorConfigErrorJSON } from "./fixture-loader.js";
export type { MisbehaviorRule } from "./misbehavior.js";
export {
  loadFixtureFileWithServices,
  loadFixturesFromDirWithServices,
} from "./fixture-loader-services.js";
export type { FixturesWithServices } from "./fixture-loader-services.js";

// Logger
export { Logger } from "./logger.js";
export type { LogLevel } from "./logger.js";

// Journal
export { Journal, DEFAULT_TEST_ID, isChatCompletionBody } from "./journal.js";

// Router
export { matchFixture, matchFixtureDiagnostic, getTextContent } from "./router.js";
export type { MatchFixtureDiagnostic } from "./router.js";

// Provider handlers
export {
  handleResponses,
  buildTextStreamEvents,
  buildToolCallStreamEvents,
  buildContentWithToolCallsStreamEvents,
} from "./responses.js";
export type { ResponsesSSEEvent } from "./responses.js";
export { handleMessages } from "./messages.js";
export { handleGemini } from "./gemini.js";
export { handleEmbeddings } from "./embeddings.js";
export { handleBedrock, bedrockToCompletionRequest, handleBedrockStream } from "./bedrock.js";

// Bedrock Converse
export {
  handleConverse,
  handleConverseStream,
  converseToCompletionRequest,
} from "./bedrock-converse.js";

// Gemini Interactions
export {
  handleGeminiInteractions,
  geminiInteractionsToCompletionRequest,
} from "./gemini-interactions.js";

// AWS Event Stream
export {
  encodeEventStreamFrame,
  encodeEventStreamMessage,
  writeEventStream,
} from "./aws-event-stream.js";

// Metrics
export { createMetricsRegistry, normalizePathLabel } from "./metrics.js";
export type { MetricsRegistry } from "./metrics.js";

// NDJSON
export { writeNDJSONStream } from "./ndjson-writer.js";
export type { NDJSONStreamOptions } from "./ndjson-writer.js";

// Ollama
export { handleOllama, handleOllamaGenerate, ollamaToCompletionRequest } from "./ollama.js";

// Cohere
export { handleCohere, cohereToCompletionRequest } from "./cohere.js";

// Service mocks
export { handleSearch } from "./search.js";
export type { SearchResult, SearchFixture } from "./search.js";
export { handleRerank } from "./rerank.js";
export type { RerankResult, RerankFixture } from "./rerank.js";
export { handleModeration } from "./moderation.js";
export type { ModerationResult, ModerationFixture } from "./moderation.js";
export { CATALOG_ROUTES, buildOpenApiDocument } from "./openapi.js";
export type { CatalogRoute } from "./openapi.js";
export { ROUTE_DEFINITIONS } from "./route-registry.js";
export type { RouteDefinition } from "./route-registry.js";
export {
  handleBatchesCreate,
  handleBatchesList,
  handleBatchesRetrieve,
  handleBatchesCancel,
  clearBatchStore,
} from "./batches.js";
export type { BatchObject } from "./batches.js";
export {
  handleFilesCreate,
  handleFilesList,
  handleFilesRetrieve,
  handleFilesContent,
  handleFilesDelete,
  clearFileStore,
} from "./files.js";
export type { FileObject } from "./files.js";
export {
  handleFineTuningCreate,
  handleFineTuningList,
  handleFineTuningRetrieve,
  handleFineTuningCancel,
  handleFineTuningEvents,
  clearFineTuningStore,
} from "./fine-tuning.js";
export type {
  FineTuningJob,
  FineTuningJobError,
  FineTuningJobEvent,
  FineTuningJobHyperparameters,
  FineTuningJobStatus,
} from "./fine-tuning.js";
export {
  handleVectorStoresCreate,
  handleVectorStoresList,
  handleVectorStoresRetrieve,
  handleVectorStoresModify,
  handleVectorStoresDelete,
  handleVectorStoreFilesCreate,
  handleVectorStoreFilesList,
  handleVectorStoreFilesRetrieve,
  handleVectorStoreFilesDelete,
  handleVectorFileBatchesCreate,
  handleVectorFileBatchesRetrieve,
  handleVectorFileBatchesCancel,
  handleVectorFileBatchesFiles,
  handleVectorStoresSearch,
  clearVectorStoreStore,
} from "./vector-stores.js";
export type {
  VectorStoreObject,
  VectorStoreFileObject,
  VectorFileBatchObject,
  VectorSearchResult,
  VectorStoreStatus,
  VectorStoreFileStatus,
  VectorFileBatchStatus,
} from "./vector-stores.js";
export type { ServiceFixtures } from "./server.js";

// WebSocket
export {
  WebSocketConnection,
  upgradeToWebSocket,
  computeAcceptKey,
  type WebSocketLimits,
} from "./ws-framing.js";
export { handleWebSocketResponses } from "./ws-responses.js";
export { handleWebSocketRealtime } from "./ws-realtime.js";
export { handleWebSocketGeminiLive } from "./ws-gemini-live.js";

// Multimedia handlers
export { handleImages } from "./images.js";
export { handleSpeech } from "./speech.js";
export { handleTranscription } from "./transcription.js";
export { handleVideoCreate, handleVideoStatus, VideoStateMap } from "./video.js";
export {
  handleOpenRouterVideoCreate,
  handleOpenRouterVideoStatus,
  handleOpenRouterVideoContent,
  handleOpenRouterVideoModels,
  OpenRouterVideoJobMap,
  OPENROUTER_VIDEO_MAX_ENTRIES,
  OPENROUTER_VIDEO_DEFAULT_MAX_CONTENT_BYTES,
} from "./openrouter-video.js";
export {
  handleVeoVideoCreate,
  handleVeoVideoStatus,
  VeoVideoJobMap,
  VEO_VIDEO_MAX_ENTRIES,
} from "./veo-video.js";
export {
  handleGrokVideoCreate,
  handleGrokVideoStatus,
  GrokVideoJobMap,
  GROK_VIDEO_MAX_ENTRIES,
} from "./grok-video.js";
export {
  handleBytePlusVideoCreate,
  handleBytePlusVideoStatus,
  BytePlusVideoJobMap,
  BYTEPLUS_VIDEO_MAX_ENTRIES,
  BYTEPLUS_VIDEO_TASKS_PATH,
  buildBytePlusMatchText,
} from "./byteplus-video.js";
export { handleElevenLabsAudio } from "./elevenlabs-audio.js";
export {
  handleElevenLabsVoiceDesign,
  handleElevenLabsVoiceCreate,
  handleElevenLabsVoiceGet,
  handleElevenLabsVoiceDelete,
  clearElevenLabsVoices,
  voiceDesignToJson,
} from "./elevenlabs-voice.js";
export { handleFalQueue } from "./fal-audio.js";
export { handleFal, FalQueueStateMap } from "./fal.js";

// Helpers
export {
  flattenHeaders,
  generateId,
  resolveRequestId,
  generateToolCallId,
  generateMessageId,
  generateToolUseId,
  buildTextChunks,
  buildToolCallChunks,
  buildContentWithToolCallsChunks,
  buildTextCompletion,
  buildToolCallCompletion,
  buildContentWithToolCallsCompletion,
  extractOverrides,
  isLiveResponse,
  isTextResponse,
  isToolCallResponse,
  isContentWithToolCallsResponse,
  resolveFixtureBlocks,
  resolveResponsesBlocks,
  UnsupportedToolCallError,
  InvalidFixtureToolCallError,
  UnsupportedGeneratedFileError,
  InvalidFixtureOutputError,
  requireFunctionToolCalls,
  isErrorResponse,
  isEmbeddingResponse,
  isImageResponse,
  isAudioResponse,
  isTranscriptionResponse,
  isVideoResponse,
  generateDeterministicEmbedding,
  buildEmbeddingResponse,
  FORMAT_TO_CONTENT_TYPE,
  formatToMime,
  strictNoMatchMessage,
  strictNoMatchLogLine,
} from "./helpers.js";
export type { EmbeddingAPIResponse, FunctionFixtureBlock } from "./helpers.js";

// Interruption
export { createInterruptionSignal } from "./interruption.js";
export type { InterruptionControl } from "./interruption.js";

// SSE
export { writeSSEStream, writeErrorResponse, delay, calculateDelay } from "./sse-writer.js";
export type { StreamOptions, ErrorResponseOptions } from "./sse-writer.js";

// Chaos
// `applyChaos` is intentionally the DEPRECATED wrapper, not the raw sync function:
// the sync form cannot await and so skips the configured chaos latency, and the
// repo now forbids internal sync callers outright. It stays exported (published
// since v1.10.0) but warns once, naming the gap. New code uses `applyChaosAsync`.
export {
  evaluateChaos,
  applyChaosDeprecated as applyChaos,
  applyChaosAsync,
  resolveChaosLatencyMs,
} from "./chaos.js";
export type { ChaosAction } from "./types.js";
// Seeded chaos: the request header that sets a seed, and the two headers a
// seeded chaos hit reports its key and occurrence on.
// `resetChaosOccurrences` rewinds the seeded sequence for callers that use the
// chaos functions directly, without a server.
export {
  CHAOS_SEED_HEADER,
  CHAOS_KEY_HEADER,
  CHAOS_OCCURRENCE_HEADER,
  resetChaosOccurrences,
} from "./chaos-random.js";
// `applyChaosAsync` returns this instead of a bare boolean so callers can tell
// "a chaos action fired" from "the response was already dead". Both non-`false`
// members are truthy, so `if (await applyChaosAsync(...)) return;` is
// unaffected; `false` means the caller still owns the request, including when
// an action was rolled but could not be applied to an already-committed
// response.
export type { ChaosAsyncOutcome } from "./chaos.js";

// Recorder
export { proxyAndRecord } from "./recorder.js";

// Tool tapes (record and replay an in-process tool's answers)
export { tapeTool, resetToolTapes, toolTapeFile, ToolTapeMismatchError } from "./tool-tape.js";
export type {
  ToolTapeMode,
  ToolTapeOptions,
  ToolTapeEntry,
  ToolTapeFile,
  ToolTapeMismatchReason,
} from "./tool-tape.js";

// URL
export { resolveUpstreamUrl } from "./url.js";

// Stream Collapse
export {
  collapseOpenAISSE,
  collapseAnthropicSSE,
  collapseGeminiSSE,
  collapseGeminiInteractionsSSE,
  collapseOllamaNDJSON,
  collapseCohereSSE,
  collapseBedrockEventStream,
  collapseStreamingResponse,
  MAX_COLLAPSE_STRING_LENGTH,
  setCollapseStringLimitForTests,
} from "./stream-collapse.js";
export type { CollapseResult } from "./stream-collapse.js";

// Request normalisation (volatile values in messages)
export { InvalidNormalizeRuleError } from "./normalize.js";
export type { NormalizeRule } from "./normalize.js";

// Mountable
export type { Mountable, ApiKeyAuthConfig, NamedApiKeyConfig } from "./types.js";
export type { FixtureHold, StreamFilter, StreamInfo, StreamState, StreamSurface } from "./types.js";
export type { StreamHoldRegistry } from "./response/hold.js";

// MCP
export { MCPMock } from "./mcp-mock.js";
export type {
  MCPMockOptions,
  MCPToolDefinition,
  MCPResourceDefinition,
  MCPPromptDefinition,
  MCPContent,
  MCPResourceContent,
  MCPPromptResult,
  MCPSession,
} from "./mcp-types.js";
export { MCP_FAKE_ERROR_CODES } from "./types.js";
export type {
  McpFakeScope,
  McpFakeDeepReadonly,
  McpFakeAnnotations,
  McpFakeIcon,
  McpFakeResourceContents,
  McpFakeContentBlock,
  McpFakeFullResult,
  McpFakeStructuredResult,
  McpFakeResult,
  McpFakeCallMatch,
  McpFakeCallAnswer,
  McpFakeCall,
  McpFakeTool,
  McpFakeBlock,
  McpFakeUndeclaredPolicy,
  McpFakeIdentity,
  McpFakeSource,
  McpFakeOutcome,
  McpFakeErrorCode,
} from "./types.js";
export { McpFakesAddError } from "./mcp-fakes.js";
export type {
  McpFakesAddErrorJSON,
  McpFakeIssue,
  McpFakeAddOrigin,
  McpFakeAddResult,
  McpFakeBlockSnapshot,
  McpFakeDeclaredEntry,
} from "./mcp-fakes.js";
export {
  assertFakesReport,
  AimockFakesReportError,
  AimockTestIdCollisionError,
} from "./mcp-fakes-report.js";
export type { McpFakesReport } from "./mcp-fakes-report.js";
export type { McpFakeReportPart, McpFakeReportEvent, RecordReplayLoadRule } from "./mcp-fakes.js";
export type { McpRecordConfig, McpFakeNotification, McpFakeRecorded } from "./types.js";

// Vector
export { VectorMock } from "./vector-mock.js";
export type {
  VectorMockOptions,
  VectorCollection,
  VectorEntry,
  QueryResult,
  VectorQuery,
  QueryHandler,
} from "./vector-types.js";

// A2A
export { A2AMock } from "./a2a-mock.js";
export type {
  A2AMockOptions,
  A2AAgentDefinition,
  A2APart,
  A2AArtifact,
  A2AConversationTurn,
  A2AConversationOptions,
  A2ATaskResponse,
  A2AStreamEvent,
  A2ATask,
  A2AMessage,
  A2ARole,
  A2ATaskState,
} from "./a2a-types.js";

// AG-UI
export { AGUIMock } from "./agui-mock.js";
export {
  proxyAndRecordAGUI,
  DEFAULT_AGUI_RECORD_BUFFER_BYTES,
  AGUI_RECORD_BUFFER_HARD_CEILING,
  setAGUIRecordBufferCeilingForTests,
} from "./agui-recorder.js";
export type {
  AGUIMockOptions,
  AGUIRunAgentInput,
  AGUIMessage,
  AGUIMessageContentPart,
  AGUIMessageRole,
  AGUIToolDefinition,
  AGUIToolCall,
  AGUIEvent,
  AGUIEventType,
  AGUIFixture,
  AGUIFixtureError,
  AGUIFixtureMatch,
  AGUIRecordConfig,
  // Base event
  AGUIBaseEvent,
  // Lifecycle events
  AGUIRunStartedEvent,
  AGUIRunFinishedEvent,
  AGUIRunErrorEvent,
  AGUIStepStartedEvent,
  AGUIStepFinishedEvent,
  // Text message events
  AGUITextMessageStartEvent,
  AGUITextMessageContentEvent,
  AGUITextMessageEndEvent,
  AGUITextMessageChunkEvent,
  AGUITextMessageRole,
  // Tool call events
  AGUIToolCallStartEvent,
  AGUIToolCallArgsEvent,
  AGUIToolCallEndEvent,
  AGUIToolCallChunkEvent,
  AGUIToolCallResultEvent,
  // State events
  AGUIStateSnapshotEvent,
  AGUIStateDeltaEvent,
  AGUIMessagesSnapshotEvent,
  // Activity events
  AGUIActivitySnapshotEvent,
  AGUIActivityDeltaEvent,
  // Reasoning events
  AGUIReasoningStartEvent,
  AGUIReasoningMessageStartEvent,
  AGUIReasoningMessageContentEvent,
  AGUIReasoningMessageEndEvent,
  AGUIReasoningMessageChunkEvent,
  AGUIReasoningEndEvent,
  AGUIReasoningEncryptedValueEvent,
  AGUIReasoningEncryptedValueSubtype,
  // Subagent events
  AGUISubagentStartedEvent,
  AGUISubagentFinishedEvent,
  AGUISubagentErrorEvent,
  // Special events
  AGUIRawEvent,
  AGUICustomEvent,
  // Deprecated thinking events
  AGUIThinkingStartEvent,
  AGUIThinkingEndEvent,
  AGUIThinkingTextMessageStartEvent,
  AGUIThinkingTextMessageContentEvent,
  AGUIThinkingTextMessageEndEvent,
  // Interrupt/Resume
  AGUIInterrupt,
  AGUIResumeEntry,
  AGUIRunFinishedOutcome,
  AGUISubagentFinishedOutcome,
  AGUITokenUsage,
} from "./agui-types.js";
export type { AGUIBuildOpts } from "./agui-handler.js";
export { matchesFixture as matchesAGUIFixture } from "./agui-handler.js";
export {
  buildTextResponse as buildAGUITextResponse,
  buildTextChunkResponse as buildAGUITextChunkResponse,
  buildToolCallResponse as buildAGUIToolCallResponse,
  buildStateUpdate as buildAGUIStateUpdate,
  buildStateDelta as buildAGUIStateDelta,
  buildMessagesSnapshot as buildAGUIMessagesSnapshot,
  buildReasoningResponse as buildAGUIReasoningResponse,
  buildActivityResponse as buildAGUIActivityResponse,
  buildErrorResponse as buildAGUIErrorResponse,
  buildStepWithText as buildAGUIStepWithText,
  buildCompositeResponse as buildAGUICompositeResponse,
  buildActivityDelta as buildAGUIActivityDelta,
  buildToolCallChunk as buildAGUIToolCallChunk,
  buildRawEvent as buildAGUIRawEvent,
  buildCustomEvent as buildAGUICustomEvent,
  buildReasoningChunk as buildAGUIReasoningChunk,
  buildReasoningEncryptedValue as buildAGUIReasoningEncryptedValue,
  extractLastUserMessage as extractAGUILastUserMessage,
  getLastMessageIfToolResult as getAGUILastMessageIfToolResult,
  findFixture as findAGUIFixture,
  writeAGUIEventStream,
} from "./agui-handler.js";

// JSON-RPC
export { createJsonRpcDispatcher } from "./jsonrpc.js";
export type { JsonRpcResponse, MethodHandler, JsonRpcDispatcherOptions } from "./jsonrpc.js";

// Config loader
export { loadConfig, startFromConfig } from "./config-loader.js";
export type { AimockConfig } from "./config-loader.js";

// Suite
export { createMockSuite } from "./suite.js";
export type { MockSuite, MockSuiteOptions } from "./suite.js";

// Types
export type {
  ChatMessage,
  ChatCompletionRequest,
  ContentPart,
  ToolDefinition,
  FixtureMatch,
  CatalogProvider,
  CatalogRequestMatch,
  TextResponse,
  ToolCall,
  CustomToolCall,
  FixtureToolCall,
  FixtureBlock,
  ResponsesFixtureBlock,
  CustomToolDefinition,
  CustomToolCallMessage,
  ResponsesToolsMode,
  ToolCallResponse,
  ToolSearch,
  ErrorResponse,
  EmbeddingResponse,
  FixtureResponse,
  ResponseFactory,
  SentRequest,
  Fixture,
  FixtureFile,
  FixtureFileEntry,
  JournalBody,
  JournalEntry,
  SSEChunk,
  SSEChoice,
  SSEDelta,
  SSEToolCallDelta,
  ChaosConfig,
  MisbehaviorFaultId,
  MisbehaviorFault,
  MisbehaviorConfig,
  MockServerOptions,
  AimockPolicy,
  StreamingProfile,
  FixtureOpts,
  EmbeddingFixtureOpts,
  ToolCallMessage,
  RecordConfig,
  RecordMatchOn,
  RecordProviderKey,
  ChatCompletion,
  ChatCompletionChoice,
  ChatCompletionMessage,
  ChatCompletionAnnotation,
  ImageItem,
  ImageResponse,
  AudioResponse,
  VoiceDesignPreview,
  VoiceDesignResponse,
  TranscriptionResponse,
  VideoResponse,
  RawJSONResponse,
  RawResponse,
  RawWireId,
  WireId,
  ResponseOverrides,
  FixtureCitation,
  FixtureUrlCitation,
  FixtureFileCitation,
  FixtureGeneratedFile,
  ContentWithToolCallsResponse,
  FixtureFileResponse,
  FixtureFileToolCall,
  FixtureFileCustomToolCall,
  FixtureFileResponsesBlock,
  FixtureFileTextResponse,
  FixtureFileToolCallResponse,
  FixtureFileContentWithToolCallsResponse,
} from "./types.js";

// OpenAI Live
export type {
  LiveJson,
  LiveObject,
  LiveMode,
  LivePosition,
  LiveBinding,
  LiveEntry,
  LiveTranscript,
  LiveFixtureResponse,
  LiveOptions,
  LiveFailureCategory,
} from "./live-types.js";
