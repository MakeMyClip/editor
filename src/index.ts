export {
  type AddAudioArgs,
  type AddAudioMode,
  buildAddAudioArgs,
} from './ffmpeg/args/add-audio.js';
export { type AddTextArgs, buildAddTextArgs, type NamedPosition } from './ffmpeg/args/add-text.js';
export { type AdjustArgs, buildAdjustArgs } from './ffmpeg/args/adjust.js';
export { buildChromaKeyArgs, type ChromaKeyArgs } from './ffmpeg/args/chroma-key.js';
export { buildConcatArgs, type ConcatArgs } from './ffmpeg/args/concat.js';
export {
  buildLoudnormApplyArgs,
  buildLoudnormMeasureArgs,
  type LoudnormMeasurement,
  parseLoudnormJson,
  TRUE_PEAK_DB,
} from './ffmpeg/args/loudnorm.js';
export {
  buildOverlayArgs,
  type OverlayArgs,
  type OverlayPosition,
} from './ffmpeg/args/overlay.js';
export { buildPreviewFrameArgs, type PreviewFrameArgs } from './ffmpeg/args/preview.js';
export {
  buildRenderArgs,
  type RenderArgs,
  type RenderFormat,
  type RenderPreset,
} from './ffmpeg/args/render.js';
export { buildAtempoChain, buildSpeedArgs, type SpeedArgs } from './ffmpeg/args/speed.js';
export { buildSplitArgs } from './ffmpeg/args/split.js';
export {
  buildVidstabDetectArgs,
  buildVidstabTransformArgs,
  type VidstabDetectArgs,
  type VidstabTransformArgs,
} from './ffmpeg/args/stabilize.js';
export {
  buildCropArgs,
  buildFlipArgs,
  buildRotateArgs,
  buildScaleArgs,
  type CropArgs,
  type FlipArgs,
  type RotateArgs,
  type ScaleArgs,
  type TransformOp,
} from './ffmpeg/args/transform.js';
export {
  buildTransitionArgs,
  type TransitionArgs,
  type TransitionKind,
} from './ffmpeg/args/transition.js';
export { buildTrimArgs, type TrimArgs } from './ffmpeg/args/trim.js';
export { buildZoomPanArgs, type ZoomPanArgs } from './ffmpeg/args/zoom-pan.js';
export { quoteFilterArg } from './ffmpeg/escape.js';
export {
  type AudioStream,
  type MediaProbe,
  parseProbeOutput,
  probe,
  type VideoStream,
} from './ffmpeg/probe.js';
export {
  FFMPEG_PATH_ENV,
  type FfmpegLookup,
  type FfmpegResolution,
  MissingFfmpegError,
  MissingFilterError,
  resolveFfmpeg,
  runResolvedFfmpeg as runFfmpeg,
} from './ffmpeg/run.js';
export {
  appendOp,
  atomicWriteFile,
  makeEntryId,
  mutateSession,
  overwriteSession,
  readSession,
  readSnapshot,
  SessionConflictError,
  SessionCorruptError,
  sessionPath,
  snapshotPath,
  snapshotsDir,
  writeSession,
  writeSessionIfUnchanged,
  writeSnapshot,
} from './session/store.js';
export {
  EMPTY_SESSION,
  type Session,
  type SessionEntry,
  SessionEntrySchema,
  SessionSchema,
} from './session/types.js';
export {
  createRevisionedStore,
  RevisionConflictError,
  type Revisioned,
  type RevisionedStore,
  type RevisionedStoreConfig,
} from './storage/revisioned-store.js';
export {
  envSetting,
  findSystemBinary,
  type SystemLookup,
} from './system-binary.js';
export {
  CARD_TRACK,
  CardError,
  type CardPlan,
  HOOK_TRACK,
  type HookName,
  type HookPlan,
} from './timeline/cards.js';
export {
  buildFrameAtPlan,
  type CompileContext,
  CompileError,
  clipFraming,
  compileTimeline,
  type FfmpegPlan,
  type FfmpegStep,
  type Framing,
  isDefaultFraming,
  type MediaInfo,
  type StepSideFile,
} from './timeline/compile.js';
export {
  type Anchor,
  AnchorSchema,
  type Clip,
  type ClipKind,
  ClipSchema,
  type ColorClip,
  ColorClipSchema,
  type Composition,
  CompositionSchema,
  clipDuration,
  clipEndSec,
  clipsAtTime,
  compositionDuration,
  type Effect,
  EffectSchema,
  type EffectType,
  emptyComposition,
  type Fit,
  FitSchema,
  findClip,
  LOUDNESS_MAX_LUFS,
  LOUDNESS_MIN_LUFS,
  type MediaClip,
  MediaClipSchema,
  type Motion,
  MotionSchema,
  makeClipId,
  makeTrackId,
  motionProgress,
  TargetLufsSchema,
  type TextClip,
  TextClipSchema,
  type TextStyle,
  TextStyleSchema,
  type Track,
  type TrackKind,
  TrackKindSchema,
  TrackSchema,
  type Transform,
  TransformSchema,
  type Transition,
  TransitionKindSchema,
  TransitionSchema,
  zoomAt,
} from './timeline/composition.js';
export {
  type DocOpLogEntry,
  isReadableEntry,
  type StoredDocOpLogEntry,
  type UnreadableDocOpLogEntry,
} from './timeline/doc-op-log.js';
export {
  applyVerbs,
  CompositionConflictError,
  CompositionCorruptError,
  compositionOpsPath,
  compositionPath,
  deleteTimeline,
  listTimelines,
  mutateComposition,
  NoTimelineError,
  overwriteComposition,
  readComposition,
  readDocOpLog,
  redoDocOp,
  resetComposition,
  TimelineIdError,
  type TimelineListing,
  undoLastDocOp,
  writeComposition,
  writeCompositionIfUnchanged,
} from './timeline/document-store.js';
export { buildMediaMap } from './timeline/media-registry.js';
export {
  applyOp,
  applyOps,
  applyOpsTracked,
  audioTrack,
  type CompositionOp,
  CompositionOpError,
  type CompositionOpKind,
  CompositionOpSchema,
  colorClip,
  invertOp,
  mediaClip,
  type SourceRange,
  SourceRangeSchema,
  type TrackedApply,
  textClip,
  videoTrack,
} from './timeline/ops.js';
export {
  endInPause,
  findPauses,
  measureSpeechLevels,
  PAUSE_KEEP_SEC,
  type Pause,
  parseSpeechLevels,
  pauseAt,
  type SpeechLevels,
  startInPause,
} from './timeline/pauses.js';
export {
  PRESET_CATALOG,
  type PresetEntry,
  PresetError,
  type PresetName,
  PresetNameSchema,
  type PresetPlan,
  type PresetRequest,
  planPreset,
  presetEntry,
} from './timeline/presets.js';
export {
  type Aspect,
  AspectSchema,
  canvasFor,
  type FramingFit,
  FramingFitSchema,
  type FramingRequest,
  MAX_ZOOM,
  MIN_ZOOM,
  ownFraming,
  planFraming,
  planReframe,
  ReframeError,
  type ReframePlan,
  type ReframeRequest,
} from './timeline/reframe.js';
export {
  type CutCheck,
  type CutPoint,
  type CutReport,
  type CutReview,
  type CutSheet,
  checkCuts,
  hardCuts,
  ReviewError,
  renderCutSheet,
  reviewCuts,
} from './timeline/review.js';
export {
  exportTimelines,
  type LoudnessResult,
  type RunPlanResult,
  runPlan,
  type TimelineExport,
} from './timeline/run-plan.js';
export {
  AudioStreamSchema,
  MAIN_TIMELINE,
  type MediaId,
  MediaIdSchema,
  type MediaRef,
  MediaRefSchema,
  makeMediaId,
  type Timecode,
  TimecodeSchema,
  TimelineIdSchema,
  VideoStreamSchema,
} from './timeline/schema.js';
export {
  checkShortTimelines,
  DEFAULT_SHORT_LUFS,
  planShort,
  SHORT_LEAD_SEC,
  ShortError,
  ShortLayoutSchema,
  type ShortPiece,
  type ShortPlan,
  type ShortRange,
  type ShortRequest,
  type ShortSources,
  type ShortTranscriptLookup,
  type SpeechLevelsLookup,
} from './timeline/shorts.js';
export {
  analyzeSilence,
  DEFAULT_SENSITIVITY,
  planSilenceCut,
  SensitivitySchema,
  type SilenceAnalysisContext,
  SilenceAnalysisError,
  type SilenceCut,
  sensitivityToDetect,
} from './timeline/silence.js';
export {
  type ClipTranscript,
  type ClipWord,
  clipWords,
  findRetakes,
  planWordCut,
  planWordCutInPauses,
  type Retake,
  type SourceLevels,
  storedTranscriptForClip,
  type Transcript,
  TranscriptError,
  TranscriptSchema,
  transcribeClip,
  transcribeMedia,
  transcriptForClip,
  type WordRange,
} from './timeline/transcript.js';
export {
  type CompositionVerb,
  type CompositionVerbKind,
  CompositionVerbSchema,
  DEFAULT_VERB_TRACK,
  lowerVerb,
  lowerVerbs,
  type VerbContext,
} from './timeline/verbs.js';
export {
  AddAudioInput,
  type AddAudioInputType,
  type AddAudioResult,
  addAudio,
} from './tools/add-audio.js';
// Phase 3 — safety + composites
export {
  AddCaptionsInput,
  type AddCaptionsInputType,
  type AddCaptionsResult,
  addCaptions,
} from './tools/add-captions.js';
export {
  AddTextInput,
  type AddTextInputType,
  type AddTextResult,
  addText,
} from './tools/add-text.js';
export {
  AddTitleCardInput,
  type AddTitleCardInputType,
  type AddTitleCardResult,
  addTitleCard,
} from './tools/add-title-card.js';
export { AdjustInput, type AdjustInputType, type AdjustResult, adjust } from './tools/adjust.js';
// Phase 4 — specialty
export {
  ChromaKeyInput,
  type ChromaKeyInputType,
  type ChromaKeyResult,
  chromaKey,
} from './tools/chroma-key.js';
export {
  buildConcatListContent,
  ConcatInput,
  type ConcatInputType,
  type ConcatResult,
  concat,
} from './tools/concat.js';
export {
  DeleteOpInput,
  type DeleteOpInputType,
  type DeleteOpResult,
  deleteOp,
} from './tools/delete-op.js';
export {
  type DoctorCheck,
  type DoctorCheckId,
  type DoctorDeps,
  DoctorInput,
  type DoctorInputType,
  type DoctorResult,
  type DoctorStatus,
  defaultDoctorDeps,
  doctor,
  formatDoctorReport,
} from './tools/doctor.js';
export {
  type FontInstallStatus,
  type FontStatus,
  FontsInput,
  type FontsInputType,
  type FontsResult,
  fonts,
  formatFontsReport,
  RECOMMENDED_FONTS,
  type RecommendedFont,
} from './tools/fonts.js';
export {
  HighlightReelInput,
  type HighlightReelInputType,
  type HighlightReelResult,
  highlightReel,
} from './tools/highlight-reel.js';
export { IngestInput, type IngestInputType, type IngestResult, ingest } from './tools/ingest.js';
export {
  InspectInput,
  type InspectInputType,
  type InspectResult,
  inspect,
} from './tools/inspect.js';
export {
  OverlayInput,
  type OverlayInputType,
  type OverlayResult,
  overlay,
} from './tools/overlay.js';
export {
  PreviewInput,
  type PreviewInputType,
  type PreviewResult,
  preview,
} from './tools/preview.js';
export { RenderInput, type RenderInputType, type RenderResult, render } from './tools/render.js';
export {
  computeKeepRegions,
  parseSilences,
  SilenceRemoveInput,
  type SilenceRemoveInputType,
  type SilenceRemoveResult,
  silenceRemove,
} from './tools/silence-remove.js';
export {
  SnapshotInput,
  type SnapshotInputType,
  type SnapshotResult,
  snapshot,
} from './tools/snapshot.js';
export { SpeedInput, type SpeedInputType, type SpeedResult, speed } from './tools/speed.js';
export { SplitInput, type SplitInputType, type SplitResult, split } from './tools/split.js';
export {
  StabilizeInput,
  type StabilizeInputType,
  type StabilizeResult,
  stabilize,
} from './tools/stabilize.js';
export {
  TransformInput,
  type TransformInputType,
  type TransformResult,
  transform,
} from './tools/transform.js';
export {
  TransitionInput,
  type TransitionInputType,
  type TransitionResult,
  transition,
} from './tools/transition.js';
export { TrimInput, type TrimInputType, type TrimResult, trim } from './tools/trim.js';
export { UndoInput, type UndoInputType, type UndoResult, undo } from './tools/undo.js';
export {
  ZoomPanInput,
  type ZoomPanInputType,
  type ZoomPanResult,
  zoomPan,
} from './tools/zoom-pan.js';
export {
  TranscriptionUnavailableError,
  WHISPER_MODEL_ENV,
  WHISPER_PATH_ENV,
  whisperBinary,
} from './transcribe/whisper.js';
