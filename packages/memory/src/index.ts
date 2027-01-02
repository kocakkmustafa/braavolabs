export { storeEpisodicMemory, recallEpisodicMemory } from "./episodic";
export { storeSemanticMemory, recallSemanticMemory } from "./semantic";
export { storeProceduralMemory, recallProceduralMemory } from "./procedural";
export { runConsolidation, type ConsolidationResult, type EmbedAs } from "./consolidation";
export { addEdge, removeEdge, getRelatedMemories, findContradictions, getSubgraph } from "./graph";
export {
  generateEmbedding,
  storeEmbedding,
  embedMemoryItem,
  embedMemoryItemOutsideTx,
  assertEmbeddingDim,
  EmbeddingDimensionError,
  MemorySearchDisabledError,
  isMemorySearchEnabled,
  EMBEDDING_DIM,
  type TenantTxRunner,
} from "./embedding";
export { searchMemory, searchMemoryText } from "./search";
export { sharedWithRole } from "./role-share";
export type { MemoryDb, TenantScoped } from "./db";

// Obsidian-native project-memory vault writer (Forge P1a — least-token memory moat).
// Pure Markdown renderers + an injectable-FS MarkdownVault; logic verified by
// standalone tests (local maintainer notes, 11/11).
export {
  wikilink,
  frontmatter,
  renderHub,
  renderStatusNote,
  renderDecisionEntry,
  appendToDatedLog,
  renderSkill,
  renderHabits,
  MarkdownVault,
  type FsAdapter,
  type HubArea,
  type HabitsProfile,
} from "./vault";
