import { frameToMillis, millisToFrame, type Capture, type Profile, type SyncPulse } from './contracts.js';
import { reject } from './contracts.js';

export type AnchorState = 'anchored' | 'single-sided' | 'contradictory' | 'unanchored';

export interface SessionKey {
  device: string;
  session: string;
}

export interface PulseAnchor {
  id: string;
  localFrame: number;
  raceFrame: number;
  errorFrames: number;
  offset: number;
}

export interface SessionClock {
  device: string;
  session: string;
  state: AnchorState;
  offset: number | null;
  pulseCount: number;
  distinctPulseCount: number;
  duplicatePulseIds: string[];
  anchors: PulseAnchor[];
  errorFrames: number;
  reason: string;
}

export interface Placement {
  raceFrame: number;
  raceMillis: number;
  uncertaintyFrames: number;
  uncertaintyMillis: number;
  state: AnchorState;
  clock: SessionClock;
}

export interface TimingIndex {
  timebase: Capture['meet']['timebase'];
  frequency: number;
  clocks: Map<string, SessionClock>;
}

export const legacyDevice = 'legacy-box';
export const legacySession = 'boot-0';

export function sessionKey(device: string, session: string): string {
  return device + '::' + session;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  if (sorted.length % 2) {
    return sorted[middle];
  }
  // Frame offsets are discrete: round the even-count median toward zero for
  // deterministic, integer local->race placement.
  return Math.trunc((sorted[middle - 1] + sorted[middle]) / 2);
}

function dedupePulses(pulses: SyncPulse[], frequency: number): { anchors: PulseAnchor[]; duplicates: string[] } {
  const bySignature = new Map<string, PulseAnchor & { ids: string[] }>();
  const duplicates: string[] = [];
  const ordered = [...pulses].sort((a, b) =>
    a.device.localeCompare(b.device) || a.session.localeCompare(b.session)
    || a.localFrame - b.localFrame || a.id.localeCompare(b.id));
  for (const pulse of ordered) {
    const raceFrame = millisToFrame(pulse.raceMillis, frequency);
    const errorFrames = millisToFrame(pulse.errorMillis, frequency);
    const offset = raceFrame - pulse.localFrame;
    const signature = pulse.localFrame + ':' + raceFrame + ':' + errorFrames;
    const existing = bySignature.get(signature);
    if (existing) {
      existing.ids.push(pulse.id);
      duplicates.push(pulse.id);
      continue;
    }
    bySignature.set(signature, {
      id: pulse.id,
      localFrame: pulse.localFrame,
      raceFrame,
      errorFrames,
      offset,
      ids: [pulse.id],
    });
  }
  return {
    anchors: [...bySignature.values()].map(({ ids, ...anchor }) => {
      void ids;
      return anchor;
    }).sort((a, b) => a.localFrame - b.localFrame),
    duplicates: duplicates.sort(),
  };
}

function buildClock(device: string, session: string, pulses: SyncPulse[], frequency: number): SessionClock {
  const { anchors, duplicates } = dedupePulses(pulses, frequency);
  if (!anchors.length) {
    return {
      device, session,
      state: 'unanchored',
      offset: null,
      pulseCount: pulses.length,
      distinctPulseCount: 0,
      duplicatePulseIds: duplicates,
      anchors: [],
      errorFrames: 0,
      reason: '该开机段没有同步脉冲，本地帧无法换算到比赛时钟',
    };
  }
  const offsets = anchors.map(anchor => anchor.offset);
  const offset = median(offsets);
  const maxError = Math.max(...anchors.map(anchor => anchor.errorFrames));
  if (anchors.length === 1) {
    return {
      device, session,
      state: 'single-sided',
      offset,
      pulseCount: pulses.length,
      distinctPulseCount: 1,
      duplicatePulseIds: duplicates,
      anchors,
      errorFrames: Math.max(1, maxError),
      reason: '只有单侧同步锚点，跨采集盒时差保留待核',
    };
  }
  const spread = Math.max(...offsets) - Math.min(...offsets);
  const consistent = anchors.every(anchor =>
    offsets.every(other => Math.abs(other - anchor.offset) <= anchor.errorFrames + maxError));
  if (consistent) {
    // Consistent anchors agree on the offset. Placement uncertainty is bounded
    // by the tightest reliable anchor plus half their mutual disagreement, so
    // later exact pulses genuinely narrow a band that an early wide pulse set.
    const tightest = Math.min(...anchors.map(anchor => anchor.errorFrames));
    const errorFrames = Math.max(tightest, Math.ceil(spread / 2));
    return {
      device, session,
      state: 'anchored',
      offset,
      pulseCount: pulses.length,
      distinctPulseCount: anchors.length,
      duplicatePulseIds: duplicates,
      anchors,
      errorFrames,
      reason: '同步锚点在各自误差内一致',
    };
  }
  return {
    device, session,
    state: 'contradictory',
    offset,
    pulseCount: pulses.length,
    distinctPulseCount: anchors.length,
    duplicatePulseIds: duplicates,
    anchors,
    errorFrames: maxError + spread,
    reason: '同步锚点彼此矛盾，仅保留波形证据，顺序待核',
  };
}

export function buildTiming(capture: Capture, profile: Profile): TimingIndex {
  if (capture.meet.timebase !== 'race-millis') {
    return legacyIdentityTiming(capture, profile);
  }
  const groups = new Map<string, { device: string; session: string; pulses: SyncPulse[] }>();
  const ensure = (device: string, session: string) => {
    const key = sessionKey(device, session);
    let group = groups.get(key);
    if (!group) {
      group = { device, session, pulses: [] };
      groups.set(key, group);
    }
    return group;
  };
  for (const packet of capture.packets) {
    if (!packet.device || !packet.session) {
      reject(packet.id, '比赛时钟数据包必须标注采集盒与开机段');
    }
    ensure(packet.device!, packet.session!);
  }
  for (const pulse of capture.pulses ?? []) {
    ensure(pulse.device, pulse.session).pulses.push(pulse);
  }
  const clocks = new Map<string, SessionClock>();
  for (const [key, group] of groups) {
    clocks.set(key, buildClock(group.device, group.session, group.pulses, profile.frequency));
  }
  return { timebase: 'race-millis', frequency: profile.frequency, clocks };
}

export function legacyIdentityTiming(capture: Capture, profile: Profile): TimingIndex {
  const clocks = new Map<string, SessionClock>();
  const known = new Set<string>();
  for (const packet of capture.packets) {
    const device = packet.device ?? legacyDevice;
    const session = packet.session ?? legacySession;
    const key = sessionKey(device, session);
    if (known.has(key)) {
      continue;
    }
    known.add(key);
    clocks.set(key, {
      device,
      session,
      state: 'anchored',
      offset: 0,
      pulseCount: 0,
      distinctPulseCount: 0,
      duplicatePulseIds: [],
      anchors: [],
      errorFrames: 0,
      reason: '旧式同钟采集，本地帧即比赛帧',
    });
  }
  return { timebase: 'frame', frequency: profile.frequency, clocks };
}

export function clockFor(timing: TimingIndex, device: string, session: string): SessionClock {
  const clock = timing.clocks.get(sessionKey(device, session));
  if (!clock) {
    reject(session, '找不到该采集盒开机段的同步时钟');
  }
  return clock;
}

export function placeLocalFrame(timing: TimingIndex, device: string, session: string,
                                localFrame: number): Placement | null {
  const clock = clockFor(timing, device, session);
  if (clock.offset === null) {
    return null;
  }
  const raceFrame = localFrame + clock.offset;
  return {
    raceFrame,
    raceMillis: frameToMillis(raceFrame, timing.frequency),
    uncertaintyFrames: clock.errorFrames,
    uncertaintyMillis: frameToMillis(clock.errorFrames, timing.frequency),
    state: clock.state,
    clock,
  };
}
