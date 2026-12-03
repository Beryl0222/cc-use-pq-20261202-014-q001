import { createHash } from 'node:crypto';
import type { Capture, Channel, Interval, Packet, Profile, SyncPulse } from './contracts.js';
import { reject } from './contracts.js';
import { buildTiming, clockFor, legacyDevice, legacySession, sessionKey, type TimingIndex } from './timing.js';

export interface Plane {
  values: Float64Array;
  mask: Uint8Array;
  breaks?: number[];
}

export interface Coverage {
  channel: string;
  valid: number;
  missing: number;
  invalid: number;
  first: number | null;
  last: number | null;
  missingRuns: number;
  invalidRuns: number;
}

export interface LaneSegment {
  device: string;
  session: string;
  packets: string[];
  localStart: number;
  localEnd: number;
  raceStart: number | null;
  raceEnd: number | null;
  placed: boolean;
}

export interface LaneData {
  id: string;
  channels: Map<string, Plane>;
  coverage: Coverage[];
  packets: string[];
  segments: LaneSegment[];
}

export interface Assembled {
  lanes: LaneData[];
  frames: number;
  captureHash: string;
  duplicatePackets: string[];
  timing: TimingIndex;
}

export function stable(value: unknown): string {
  return JSON.stringify(value, (_, item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      return item;
    }
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
}

export function hash(value: unknown): string {
  return createHash('sha256').update(stable(value)).digest('hex');
}

interface MutableSegment {
  device: string;
  session: string;
  packets: string[];
  localStart: number;
  localEnd: number;
  raceStart: number | null;
  raceEnd: number | null;
  placed: boolean;
}

type MutableLane = {
  data: Map<string, Plane>;
  raw: Map<string, Float64Array>;
  packets: string[];
  segments: Map<string, MutableSegment>;
  planeSessions: Map<string, Set<string>>;
  planeStarts: Map<string, number[]>;
};

function newLane(frames: number, channels: Channel[]): MutableLane {
  const data = new Map<string, Plane>();
  const raw = new Map<string, Float64Array>();
  for (const channel of channels) {
    data.set(channel.id, {
      values: new Float64Array(frames),
      mask: new Uint8Array(frames),
      breaks: [],
    });
    raw.set(channel.id, new Float64Array(frames));
  }  return {
    data,
    raw,
    packets: [],
    segments: new Map(),
    planeSessions: new Map(),
    planeStarts: new Map(),
  };
}

function applyChannel(packet: Packet, channel: Channel, plane: Plane, raw: Float64Array,
                      offset: number, frames: number, key: string,
                      sessions: Set<string>, starts: number[], raceMode: boolean): void {
  const samples = packet.samples[channel.id];
  if (!samples) {
    return;
  }
  for (let localOffset = 0; localOffset < samples.length; localOffset++) {
    const frame = packet.start + localOffset + offset;
    if (frame < 0 || frame >= frames) {
      reject(packet.id, '换算后的比赛帧超出采集范围（通道 ' + channel.id + '）');
    }
    sessions.add(key);
    const value = samples[localOffset];
    if (value === null) {
      continue;
    }
    if (plane.mask[frame] !== 0) {
      if (raw[frame] !== value) {
        const label = raceMode ? '比赛帧 ' : '帧 ';
        reject(packet.id, '与现有 ' + channel.id + ' 采样在' + label + frame + ' 冲突');
      }
      continue;
    }
    raw[frame] = value;
    if (value < channel.validMin || value > channel.validMax) {
      plane.mask[frame] = 2;
      continue;
    }
    plane.values[frame] = (value - channel.zero) * channel.gain;
    plane.mask[frame] = 1;
  }
  starts.push(packet.start + offset);
}

export function measureCoverage(name: string, plane: Plane): Coverage {
  let previous = -1;
  const result: Coverage = {
    channel: name,
    valid: 0,
    missing: 0,
    invalid: 0,
    first: null,
    last: null,
    missingRuns: 0,
    invalidRuns: 0,
  };
  for (let frame = 0; frame < plane.mask.length; frame++) {
    const type = plane.mask[frame];
    if (type === 1) {
      result.valid++;
      result.first ??= frame;
      result.last = frame;
    } else if (type === 2) {
      result.invalid++;
      if (previous !== type) {
        result.invalidRuns++;
      }
    } else {
      result.missing++;
      if (previous !== type) {
        result.missingRuns++;
      }
    }
    previous = type;
  }
  return result;
}

function orderedUnique(packets: Packet[]): { packets: Packet[]; duplicates: string[] } {
  const seen = new Map<string, { packet: Packet; fingerprint: string }>();
  const duplicates = new Set<string>();
  for (const packet of packets) {
    const signature = hash(packet);
    const prior = seen.get(packet.id);
    if (prior) {
      if (prior.fingerprint !== signature) {
        reject(packet.id, '同编号数据包内容不一致');
      }
      duplicates.add(packet.id);
    } else {
      seen.set(packet.id, { packet, fingerprint: signature });
    }
  }
  const ordered = [...seen.values()].map(item => item.packet)
    .sort((a, b) => a.lane.localeCompare(b.lane) || a.start - b.start || a.id.localeCompare(b.id));
  return { packets: ordered, duplicates: [...duplicates].sort() };
}

export function assemble(capture: Capture, profile: Profile): Assembled {
  const unique = orderedUnique(capture.packets);
  const timing = buildTiming(capture, profile);
  const frames = capture.meet.frames;
  const working = new Map<string, MutableLane>();
  for (const lane of capture.meet.lanes) {
    working.set(lane.id, newLane(frames, profile.channels));
  }
  const raceMode = capture.meet.timebase === 'race-millis';
  for (const packet of unique.packets) {
    const lane = working.get(packet.lane)!;
    lane.packets.push(packet.id);
    const device = packet.device ?? legacyDevice;
    const session = packet.session ?? legacySession;
    const key = sessionKey(device, session);
    let segment = lane.segments.get(key);
    if (!segment) {
      segment = {
        device,
        session,
        packets: [],
        localStart: packet.start,
        localEnd: packet.end,
        raceStart: null,
        raceEnd: null,
        placed: false,
      };
      lane.segments.set(key, segment);
    }
    segment.packets.push(packet.id);
    segment.localStart = Math.min(segment.localStart, packet.start);
    segment.localEnd = Math.max(segment.localEnd, packet.end);
    let offset = 0;
    if (raceMode) {
      const clock = clockFor(timing, device, session);
      if (clock.offset === null) {
        continue;
      }
      offset = clock.offset;
    }
    segment.placed = true;
    const raceStart = packet.start + offset;
    const raceEnd = packet.end + offset;
    if (raceStart < 0 || raceEnd > frames) {
      reject(packet.id, '换算后的比赛帧超出采集范围');
    }
    segment.raceStart = segment.raceStart === null ? raceStart : Math.min(segment.raceStart, raceStart);
    segment.raceEnd = segment.raceEnd === null ? raceEnd : Math.max(segment.raceEnd, raceEnd);
    for (const channel of profile.channels) {
      const plane = lane.data.get(channel.id)!;
      const sessions = lane.planeSessions.get(channel.id) ?? new Set<string>();
      lane.planeSessions.set(channel.id, sessions);
      const starts = lane.planeStarts.get(channel.id) ?? [];
      lane.planeStarts.set(channel.id, starts);
      applyChannel(packet, channel, plane, lane.raw.get(channel.id)!, offset, frames, key, sessions, starts, raceMode);
    }
  }
  const lanes = capture.meet.lanes.map(lane => {
    const workingLane = working.get(lane.id)!;
    for (const channel of profile.channels) {
      const plane = workingLane.data.get(channel.id)!;
      const sessions = workingLane.planeSessions.get(channel.id);
      if (sessions && sessions.size > 1) {
        plane.breaks = [...new Set(workingLane.planeStarts.get(channel.id)!)]
          .filter(frame => frame > 0 && frame < frames).sort((a, b) => a - b);
      }
    }    const coverage = [...workingLane.data].map(([name, plane]) => measureCoverage(name, plane));
    const segments = [...workingLane.segments.values()]
      .map(segment => ({ ...segment, packets: [...segment.packets].sort() }))
      .sort((a, b) =>
        (a.raceStart ?? Number.MAX_SAFE_INTEGER) - (b.raceStart ?? Number.MAX_SAFE_INTEGER)
        || a.device.localeCompare(b.device) || a.session.localeCompare(b.session));
    return {
      id: lane.id,
      channels: workingLane.data,
      coverage,
      packets: workingLane.packets,
      segments,
    };
  });
  const canonicalPulses = canonicalizePulses(capture.pulses);
  return {
    lanes,
    frames,
    captureHash: hash({
      meet: capture.meet,
      devices: capture.devices,
      pulses: canonicalPulses,
      packets: unique.packets,
    }),
    duplicatePackets: unique.duplicates,
    timing,
  };
}

function canonicalizePulses(pulses: Capture['pulses']): Omit<SyncPulse, 'id'>[] | undefined {
  if (!pulses) {
    return undefined;
  }
  const seen = new Map<string, Omit<SyncPulse, 'id'>>();
  for (const pulse of pulses) {
    const signature = pulse.device + '|' + pulse.session + '|' + pulse.localFrame + '|'
      + pulse.raceMillis + '|' + pulse.errorMillis;
    if (!seen.has(signature)) {
      const { id: _id, ...identity } = pulse;
      void _id;
      seen.set(signature, identity);
    }
  }
  return [...seen.values()].sort((a, b) =>
    a.device.localeCompare(b.device) || a.session.localeCompare(b.session)
    || a.localFrame - b.localFrame || a.raceMillis - b.raceMillis
    || a.errorMillis - b.errorMillis);
}

export interface Block extends Interval {
  inputStart: number;
  inputEnd: number;
}

export function* blocks(frames: number, size: number, radius: number): Iterable<Block> {
  for (let start = 0; start < frames; start += size) {
    const end = Math.min(start + size, frames);
    yield {
      start,
      end,
      inputStart: Math.max(0, start - radius),
      inputEnd: Math.min(frames, end + radius),
    };
  }
}

export interface InputSlice {
  values: Float64Array;
  mask: Uint8Array;
  origin: number;
  breaks?: number[];
}

export function slicePlane(plane: Plane, block: Block): InputSlice {
  return {
    values: plane.values.subarray(block.inputStart, block.inputEnd),
    mask: plane.mask.subarray(block.inputStart, block.inputEnd),
    origin: block.inputStart,
    breaks: plane.breaks ?? [],
  };
}

export function blockFootprint(block: Block, channels: number): number {
  return (block.inputEnd - block.inputStart) * channels * 9
    + (block.end - block.start) * (8 + 4 + 4 + 1);
}
