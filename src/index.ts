export { OMAgent, OMAgent as OM } from './agent.js';
export { HarnessRuntime } from './runtime.js';
export type { HarnessRuntimeOptions } from './runtime.js';
export { EmbeddingService } from './embeddingService.js';
export type { EmbeddingServiceOptions, EmbeddingServiceStats, AsyncTextEmbedder } from './embeddingService.js';
export { RunEventBus } from './eventBus.js';
export type { RunEvent, RunEventType, RunEventSubscriber, RunEventBusStats } from './eventBus.js';
export { WorktreePool } from './worktreePool.js';
export type { WorktreeLease, WorktreePoolOptions, WorktreePoolStats } from './worktreePool.js';
export {
  ToolExecutionPipeline,
  CallbackApprovalChannel,
  PolicyApprovalChannel
} from './agent/toolPipeline.js';
export type {
  ApprovalChannel,
  ApprovalRequest,
  PolicyApprovalOptions,
  ToolPipelineExecuteParams,
  ToolPipelineResult
} from './agent/toolPipeline.js';
export { SkillRegistry } from './skills/index.js';
export { OMMemory } from './memory.js';
export { distillMemory, readDistillState } from './memory/distiller.js';
export { VectorStore, createHttpEmbedder, embedText, cosineSimilarity } from './vectorStore.js';
export { OMGitManager } from './git.js';
export { loadConfig, loadEnv, getGlobalConfigPath } from './config.js';
export {
  createProvider,
  ModelRouter,
  OllamaProvider,
  parseModelSpec,
  formatProviderError,
  listSupportedProviders,
  testProviderConnection
} from './providers/index.js';
export type { ConnectionTestResult } from './providers/index.js';
export type { ProviderHelpInfo, ProviderErrorContext } from './providers/spec.js';
export { BaseProvider } from './providers/base.js';
export { startGateway } from './gateway/server.js';
export { ModelService } from './modelService.js';
export {
  detectLocalModelRuntimeFormat,
  detectModelFileMagic,
  discoverLocalModelsOnDisk,
  inspectLocalModelPath,
  isGgufWeightFile,
  scanHuggingFaceHubCache,
  scanOfflineOllamaModels
} from './modelService.js';
export type { BinaryMagicFormat, DetectedLocalModelFormat, ModelCatalogEntry, ModelHardwareFit } from './modelService.js';
export {
  MistralRsRuntimeManager,
  sharedMistralRsRuntime,
  selectMistralRsAssetPlan,
  resolveMistralRsModelArgs,
  normalizeCudaSmCode
} from './providers/mistralRsRuntime.js';
export type { MistralRsAssetPlan } from './providers/mistralRsRuntime.js';
export {
  parseHuggingFaceModelRef,
  pullHuggingFaceModel,
  findExistingLocalHfModel,
  getHuggingFaceToken,
  getOmegaHfModelsRoot
} from './huggingface.js';
export type { HuggingFaceModelRef, HuggingFacePullProgress, HuggingFacePullResult } from './huggingface.js';
export { runInitCommand } from './cli/init.js';
export { WorkspaceSnapshotManager } from './snapshot.js';
export type * from './types.js';
export { saveCheckpoint, loadCheckpoint } from './agent/checkpoint.js';
export { OMSystemOne } from './systemOne.js';
export { collectDeviceSpecs, classifyHardwareProfile, detectSystemHardware } from './deviceSpecs.js';
export type {
  DeviceSpecsSnapshot,
  GpuInfo,
  NpuInfo,
  HardwareProfile,
  HardwareTier,
  HardwareAccelerator,
  RecommendedModelFormat
} from './deviceSpecs.js';
export {
  parseModelFilename,
  scoreModelFileForHardware,
  buildLocalRecommendationReport,
  inspectHuggingFaceRepoForHardware,
  isTrustedModelUploader
} from './modelAdvisor.js';
export type {
  ModelFileFormat,
  QuantFamily,
  ModelFitVerdict,
  ParsedModelFile,
  ScoredModelFile,
  CuratedLocalRecommendation,
  LocalRecommendationReport,
  HfRepoRecommendation
} from './modelAdvisor.js';
export { OMSelfHealer } from './selfHeal.js';
export { LocalExecutionBackend, defaultLocalExecutionBackend, getExecutionBackend } from './execution/backend.js';
export { DockerExecutionBackend, SSHExecutionBackend, RemoteShellExecutionBackend, createExecutionBackend } from './execution/remote.js';
export { TerminalSessionManager } from './skills/terminal.js';
export { OMAuditLedger, estimateCostUsd, DEFAULT_MODEL_PRICING_PER_1M } from './audit.js';
export type {
  AuditEventType,
  AuditEntry,
  AuditQueryFilter,
  AuditChainVerification,
  ModelPricing,
  CostBucket,
  CostSummary
} from './audit.js';
