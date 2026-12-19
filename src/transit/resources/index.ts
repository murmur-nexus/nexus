// What the host can carry and what each capsule run is expected to need
// (ADR 0018). Pure but for host.ts, cgroup.ts and caps.ts, which read files.
// Nothing here imports the board; the board imports from here.

export { parseByteSize, formatGB, formatSize } from "./units.js";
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
export { RunSampler, SAMPLE_EVERY_MS, RAMP_FRACTION, type RunUsage, type RunSamplerOptions } from "./sampler.js";
export {
  capsuleKeyOf,
  capsOf,
  MUR_DEFAULT_CGROUP_MEMORY_BYTES,
  DEFAULT_CORES_PER_CAPSULE,
  INSTALLED_CAPS_NOTE,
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
