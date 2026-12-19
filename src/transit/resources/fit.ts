// The two host rules, as arithmetic. Memory is hard: what is available, less a
// reserve and what running capsules may still grow to, must cover the run's
// expected peak. CPU is soft: expected cores against vCPUs times a factor, and
// a run with nothing else running is always admitted.
//
// One exception keeps every run startable: an expectation that is not measured
// yet (a capsule's caps or a stage's `expected_memory`) passes the memory rule
// on an idle host, so the run gets measured and its stage learns.

/** `capacity.memory_reserve` when a preset sets none: 1 GiB. */
export const DEFAULT_MEMORY_RESERVE_BYTES = 2 ** 30;
/** `capacity.cpu_factor` when a preset sets none. */
export const DEFAULT_CPU_FACTOR = 1.25;

/** A preset's `capacity:`. */
export interface HostLimits {
  memoryReserveBytes: number;
  /** The reserve as the preset wrote it, normalised: `1 GiB`. */
  memoryReserveText: string;
  cpuFactor: number;
}

export const DEFAULT_HOST_LIMITS: Readonly<HostLimits> = Object.freeze({
  memoryReserveBytes: DEFAULT_MEMORY_RESERVE_BYTES,
  memoryReserveText: "1 GiB",
  cpuFactor: DEFAULT_CPU_FACTOR,
});

/** One running capsule run, anywhere on the machine, with what it is expected to need. */
export interface RunningDemand {
  cardId: string;
  track: string;
  /** The lease file it is held in; null when read from this board alone. */
  leaseFile: string | null;
  memoryExpectedBytes: number;
  /** Its last measured memory.current; null when not measured yet. */
  memoryCurrentBytes: number | null;
  coresExpected: number;
  acquiredAt: number;
}

/** What running capsules may still grow to: each one's expected peak less what it holds, never below 0. */
export function stillToGrow(running: readonly Pick<RunningDemand, "memoryExpectedBytes" | "memoryCurrentBytes">[]): number {
  return running.reduce((sum, r) => sum + Math.max(0, r.memoryExpectedBytes - (r.memoryCurrentBytes ?? 0)), 0);
}

export function memoryFit(
  memAvailableBytes: number,
  reserveBytes: number,
  running: readonly Pick<RunningDemand, "memoryExpectedBytes" | "memoryCurrentBytes">[],
  needBytes: number,
): { fits: boolean; freeBytes: number } {
  const freeBytes = memAvailableBytes - reserveBytes - stillToGrow(running);
  return { fits: freeBytes >= needBytes, freeBytes };
}

/** The memory rule's one decision, used by admission and again by the claim. */
export type MemoryAdmission =
  | { admitted: true; why: "fits" | "idle" | "unknown" }
  | { admitted: false; freeBytes: number };

/**
 * Whether the memory rule admits a run: `unknown` when the host reports no
 * available memory; `fits` when the free memory covers the need; `idle` when
 * the need is not measured, no Transit capsule runs on the machine and memory
 * is above the reserve. A measured need that does not fit is refused.
 */
export function memoryAdmission(input: {
  memAvailableBytes: number | null;
  reserveBytes: number;
  running: readonly Pick<RunningDemand, "memoryExpectedBytes" | "memoryCurrentBytes">[];
  needBytes: number;
  measured: boolean;
}): MemoryAdmission {
  if (input.memAvailableBytes === null) return { admitted: true, why: "unknown" };
  const { fits, freeBytes } = memoryFit(input.memAvailableBytes, input.reserveBytes, input.running, input.needBytes);
  if (fits) return { admitted: true, why: "fits" };
  if (!input.measured && input.running.length === 0 && freeBytes > 0) return { admitted: true, why: "idle" };
  return { admitted: false, freeBytes };
}

export function cpuFit(
  vcpus: number,
  factor: number,
  running: readonly Pick<RunningDemand, "coresExpected">[],
  needCores: number,
): { fits: boolean; budget: number; runningCores: number } {
  const budget = vcpus * factor;
  const runningCores = running.reduce((sum, r) => sum + r.coresExpected, 0);
  // Rounding in the sum must not refuse a run that fits exactly.
  return { fits: running.length === 0 || runningCores + needCores <= budget + 1e-9, budget, runningCores };
}
