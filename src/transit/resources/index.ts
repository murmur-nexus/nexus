// What the host can carry and what each capsule run is expected to need
//. Pure but for host.ts, cgroup.ts, caps.ts and learned.ts, which read files.
// Nothing here imports the board; the board imports from here.

export { parseByteSize, formatGB, formatMB, formatSize } from "./units.js";
export {
  HOST_FACTS_ENV,
  NO_MEMAVAILABLE_REASON,
  defaultHostProbe,
  probeMeasurement,
  cgroupMountPoint,
  cgroupV2Path,
  type HostFacts,
  type HostProbe,
  type Measurement,
} from "./host.js";
export { cgroupReader, murmurScopePid, type CgroupReader, type CgroupReaderOptions, type CgroupSample } from "./cgroup.js";
export { RunSampler, SAMPLE_EVERY_MS, RAMP_FRACTION, PEAK_CORES_MIN_INTERVAL_MS, type RunUsage, type RunSamplerOptions } from "./sampler.js";
export {
  capsuleKeyOf,
  capsOf,
  declaredLimits,
  resourcesOf,
  MUR_DEFAULT_CGROUP_MEMORY_BYTES,
  DEFAULT_CORES_PER_CAPSULE,
  manifestCaps,
  ROSTER_CAPS_NOTE,
  type Caps,
  type RunRoster,
} from "./caps.js";
export {
  percentile,
  coresOf,
  expectedDemand,
  PROFILE_MIN_RUNS,
  PROFILE_WINDOW,
  PROFILE_PERCENTILE,
  type ProfileRun,
  type RunDemand,
} from "./profile.js";
export {
  measuredPeaks,
  suggestMemoryBytes,
  suggestCpuPercent,
  reachedLimit,
  LIMIT_HEADROOM,
  MEMORY_LIMIT_STEP_BYTES,
  CPU_LIMIT_STEP_PERCENT,
  REACHED_LIMIT_FRACTION,
  type MeasuredPeaks,
  type LimitBounds,
  type SuggestedLimit,
} from "./suggest.js";
export {
  parseResourcesUsed,
  suggestLimit,
  limitsReached,
  RECORDED_LIMITS,
  type ResourceUse,
  type ResourcesUsed,
  type MemberResources,
  type KeyFigures,
  type MemberLimits,
  type LimitsReached,
} from "./limitsReached.js";
export {
  memoryFit,
  memoryAdmission,
  cpuFit,
  stillToGrow,
  DEFAULT_MEMORY_RESERVE_BYTES,
  DEFAULT_CPU_FACTOR,
  DEFAULT_HOST_LIMITS,
  type HostLimits,
  type MemoryAdmission,
  type RunningDemand,
} from "./fit.js";
export {
  LEARNED_LIMITS_FILE,
  LEARNED_LIMITS_SCHEMA,
  RAISE_FACTOR,
  MAX_RAISES_PER_VISIT,
  learnedLimitsFile,
  readLearnedLimits,
  writeLearnedLimit,
  learnedLimitsText,
  hostMostMemoryBytes,
  wantedMemoryBytes,
  raisedMemoryBytes,
  isAutoMemory,
  manifestCapsuleName,
  launchMemoryOf,
  type LearnedLimit,
  type LearnedLimits,
  type LearnedLimitsRead,
  type LearnedLimitWrite,
  type RaisedMemory,
  type LaunchMemory,
  type LaunchMemorySource,
} from "./learned.js";
