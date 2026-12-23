/** Design View: editor shell, canvas, tools, selection, panels, inspector (ARCHITECTURE §8). */
export { type AgentActivity, nextAgentActivity } from "./agent/agent-activity.ts";
export {
  ComposerEffortBars,
  type ComposerEffortBarsProps,
} from "./agent/composer-effort-bars.tsx";
export {
  ComposerModelPicker,
  type ComposerModelPickerProps,
} from "./agent/composer-model-picker.tsx";
export {
  DesktopAgentPanel,
  type DesktopAgentPanelProps,
} from "./agent/desktop-agent-panel.tsx";
export {
  accumulateEffortWheel,
  createEffortWheelState,
  EFFORT_WHEEL_GESTURE_GAP_MS,
  EFFORT_WHEEL_THRESHOLD_PX,
  type EffortWheelOptions,
  type EffortWheelResult,
  type EffortWheelState,
  resolveEffortSliderKeyIndex,
} from "./agent/effort-step.ts";
export {
  UsageLimitCapsules,
  type UsageLimitCapsulesProps,
  UsageLimitPauseDivider,
  type UsageLimitPauseDividerProps,
} from "./agent/usage-limit-ui.tsx";
export { DesignEditor, type DesignEditorProps } from "./editor.tsx";
export type {
  AgentApproval,
  AssetHost,
  AssetUsage,
  CodeAccess,
  CommentDraft,
  CommentsHost,
  CopiedAssets,
  DesktopAgentHost,
  EditorHost,
  ExportHost,
  FontOption,
  HistoryHost,
  IconOption,
  ImageExportRequest,
  PhotoOption,
  PickerHost,
  PreviewHost,
  PublishHost,
  SyncSummary,
} from "./host.ts";
export { AgentsPanel, LEFT_TABS, type LeftTab, RIGHT_TABS, type RightTab } from "./panels.tsx";
