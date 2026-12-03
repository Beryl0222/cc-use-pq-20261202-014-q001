import {
  frameToMillis, millisToFrame, type Capture, type Kind, type Packet, type Profile,
  kinds, integer, reject, toMillis,
} from './contracts.js';
import { assemble, blocks, hash, slicePlane, type Coverage, type LaneData, type LaneSegment, type Plane } from './samples.js';
import { computeTile, correlate, newCounters, templateRadius, type ChannelResponse, type KernelCounters } from './kernel.js';
import { Detector, type DetectorMetrics, type Peak, type PeakClock } from './events.js';
import { assignExchanges, type Exchange, type Outcome, type TimingEvidence } from './exchanges.js';
import {
  clockFor, legacyDevice, legacySession, placeLocalFrame,
  type AnchorState, type Placement, type SessionClock, type TimingIndex,
} from './timing.js';

export interface Options {
  blockSize: number;
  maxWindowBytes: number;
}

export interface OperatorRun {
  kernel: KernelCounters;
  detector: DetectorMetrics;
  blockCount: number;
  peaks: Peak[];
}

export interface ClockView {
  device: string;
  session: string;
  state: AnchorState;
  offset: number | null;
  pulseCount: number;
  distinctPulseCount: number;
  duplicatePulseIds: string[];
  errorFrames: number;
  errorMillis: number;
  reason: string;
  anchors: Array<{
    id: string;
    localFrame: number;
    raceFrame: number;
    raceMillis: number;
    errorFrames: number;
    errorMillis: number;
    offset: number;
  }>;
}

export interface UnanchoredPeak {
  kind: Kind;
  peakId: string;
  center: number;
  device: string;
  session: string;
  localFrame: number;
  reason: string;
}

export interface LaneRun {
  id: string;
  coverage: Coverage[];
  packets: string[];
  segments?: LaneSegment[];
  operators: Record<Kind, OperatorRun>;
  exchanges: Exchange[];
  unused: string[];
  unanchored?: UnanchoredPeak[];
}

export interface Analysis {
  version: 1;
  meet: string;
  timebase: Capture['meet']['timebase'];
  frequency: number;
  length: number;
  profile: string;
  profileHash: string;
  captureHash: string;
  analysisHash: string;
  duplicatePackets: string[];
  options: Options;
  estimatedPeakTileBytes: number;
  clocks?: ClockView[];
  lanes: LaneRun[];
  counts: Record<Outcome, number>;
}

export const defaultOptions: Options = {
  blockSize: 128,
  maxWindowBytes: 8 * 1024 * 1024,
};

export function readOptions(input: Partial<Options>): Options {
  return {
    blockSize: integer(input.blockSize ?? defaultOptions.blockSize, 'blockSize', 1, 250000),
    maxWindowBytes: integer(input.maxWindowBytes ?? defaultOptions.maxWindowBytes, 'maxWindowBytes', 64, 64 * 1024 * 1024),
  };
}

export function effectiveBlock(frames: number, channels: number, radius: number, options: Options): number {
  const inputBytesPerPosition = channels * 9;
  const responseBytesPerPosition = 17;
  const fits = (count: number) =>
    Math.min(frames, count + 2 * radius) * inputBytesPerPosition + count * responseBytesPerPosition <= options.maxWindowBytes;
  if (!fits(1)) {
    reject('maxWindowBytes', '预算无法容纳单帧及模板所需的输入邻域');
  }
  let left = 1;
  let right = Math.min(frames, options.blockSize);
  while (left < right) {
    const middle = Math.ceil((left + right) / 2);
    if (fits(middle)) {
      left = middle;
    } else {
      right = middle - 1;
    }
  }
  return left;
}

function runOperator(lane: LaneData, kind: Kind, frames: number, profile: Profile, options: Options): OperatorRun {
  const template = profile.templates[kind];
  const radius = templateRadius(template);
  const blockSize = effectiveBlock(frames, template.channels.length, radius, options);
  const kernel = newCounters();
  const peaks: Peak[] = [];
  const detector = new Detector(lane.id, kind, template, profile.gates[kind], peak => {
    if (peaks.length >= 20000) {
      reject(lane.id, '事件候选超过本地处理上限');
    }
    peaks.push(peak);
  });
  let blockCount = 0;
  for (const block of blocks(frames, blockSize, radius)) {
    const tile = computeTile(lane, block, template, kernel);
    detector.consume(tile);
    blockCount++;
  }
  const detectorStats = detector.finish(frames);
  return {
    kernel,
    detector: detectorStats,
    blockCount,
    peaks,
  };
}

function emptyCounts(): Analysis['counts'] {
  return {
    matched: 0,
    early: 0,
    review: 0,
    'missing-touch': 0,
    'missing-launch': 0,
  };
}

export function semanticResult(lanes: LaneRun[]): object {
  return lanes.map(lane => ({
    id: lane.id,
    coverage: lane.coverage,
    segments: lane.segments,
    exchanges: lane.exchanges,
    unused: lane.unused,
    unanchored: lane.unanchored,
    touch: lane.operators.touch.peaks,
    launch: lane.operators.launch.peaks,
  }));
}

function basisFor(clock: SessionClock): string {
  if (clock.state === 'unanchored') {
    return clock.reason;
  }
  if (clock.anchors.length <= 1) {
    return '本地帧 + 偏移(' + clock.offset + ')，依据脉冲 '
      + clock.anchors.map(anchor => anchor.id).join(',');
  }
  return '本地帧 + 中位偏移(' + clock.offset + ')，依据 ' + clock.anchors.length
    + ' 个同步脉冲（' + clock.anchors.map(anchor => anchor.id).join(',') + '）';
}

function locateSegment(lane: LaneData, raceFrame: number, device?: string): LaneSegment | null {
  let found: LaneSegment | null = null;
  for (const segment of lane.segments) {
    if (device && segment.device !== device) {
      continue;
    }
    if (segment.placed && segment.raceStart !== null && segment.raceEnd !== null
        && segment.raceStart <= raceFrame && raceFrame < segment.raceEnd) {
      if (!found || (segment.raceStart > found.raceStart!)) {
        found = segment;
      }
    }
  }
  return found;
}

function deviceForTemplate(capture: Capture, profile: Profile, kind: Kind): string | null {
  if (capture.meet.timebase !== 'race-millis' || !capture.devices) {
    return null;
  }
  const wanted = new Set(profile.templates[kind].channels.map(channel => channel.id));
  for (const device of capture.devices) {
    if (device.channels.some(channel => wanted.has(channel))) {
      return device.id;
    }
  }
  return null;
}

function buildPeakClocks(lane: LaneData, timing: TimingIndex, peaks: Peak[],
                        device: string | null): Map<string, PeakClock> {
  const result = new Map<string, PeakClock>();
  for (const peak of peaks) {
    if (timing.timebase === 'frame') {
      const clock = clockFor(timing, legacyDevice, legacySession);
      result.set(peak.id, {
        device: legacyDevice,
        session: legacySession,
        localFrame: peak.center,
        placement: placeLocalFrame(timing, legacyDevice, legacySession, peak.center),
        basis: basisFor(clock),
      });
      continue;
    }
    const segment = locateSegment(lane, peak.center, device ?? undefined);
    if (!segment) {
      reject(peak.id, '事件所在比赛帧找不到对应采集盒开机段');
    }
    const clock = clockFor(timing, segment.device, segment.session);
    const localFrame = peak.center - (clock.offset ?? 0);
    result.set(peak.id, {
      device: segment.device,
      session: segment.session,
      localFrame,
      placement: placeLocalFrame(timing, segment.device, segment.session, localFrame),
      basis: basisFor(clock),
    });
  }
  return result;
}

function localPlane(packets: Packet[], channel: string, length: number, profile: Profile): Plane {
  const config = profile.channels.find(item => item.id === channel)!;
  const plane: Plane = { values: new Float64Array(length), mask: new Uint8Array(length), breaks: [] };
  for (const packet of packets) {
    const samples = packet.samples[channel];
    if (!samples) {
      continue;
    }
    for (let offset = 0; offset < samples.length; offset++) {
      const frame = packet.start + offset;
      const value = samples[offset];
      if (value === null || frame >= length) {
        continue;
      }
      if (value < config.validMin || value > config.validMax) {
        plane.mask[frame] = 2;
        continue;
      }
      plane.values[frame] = (value - config.zero) * config.gain;
      plane.mask[frame] = 1;
    }
  }
  return plane;
}

function detectLocal(kind: Kind, segment: LaneSegment, laneId: string, capture: Capture,
                     profile: Profile, options: Options): Peak[] {
  const packets = capture.packets.filter(packet =>
    packet.lane === laneId && packet.device === segment.device && packet.session === segment.session);
  if (!packets.length) {
    return [];
  }
  const length = segment.localEnd;
  const template = profile.templates[kind];
  const channels = new Map(template.channels.map(channel =>
    [channel.id, localPlane(packets, channel.id, length, profile)]));
  const localLane: LaneData = {
    id: segment.device + ':' + segment.session,
    channels,
    coverage: [],
    packets: segment.packets,
    segments: [],
  };
  const radius = templateRadius(template);
  const blockSize = effectiveBlock(length, template.channels.length, radius, options);
  const peaks: Peak[] = [];
  const detector = new Detector(localLane.id, kind, template, profile.gates[kind], peak => peaks.push(peak));
  for (const block of blocks(length, blockSize, radius)) {
    detector.consume(computeTile(localLane, block, template, newCounters()));
  }
  detector.finish(length);
  return peaks;
}

function collectUnanchored(lane: LaneData, capture: Capture, profile: Profile,
                           options: Options, timing: TimingIndex): UnanchoredPeak[] {
  const result: UnanchoredPeak[] = [];
  for (const segment of lane.segments) {
    if (segment.placed) {
      continue;
    }
    const clock = clockFor(timing, segment.device, segment.session);
    for (const kind of kinds) {
      for (const peak of detectLocal(kind, segment, lane.id, capture, profile, options)) {
        result.push({
          kind,
          peakId: peak.id,
          center: peak.center,
          device: segment.device,
          session: segment.session,
          localFrame: peak.center,
          reason: clock.reason,
        });
      }
    }
  }
  return result;
}

function clockViews(timing: TimingIndex): ClockView[] {  return [...timing.clocks.values()]
    .map(clock => ({
      device: clock.device,
      session: clock.session,
      state: clock.state,
      offset: clock.offset,
      pulseCount: clock.pulseCount,
      distinctPulseCount: clock.distinctPulseCount,
      duplicatePulseIds: clock.duplicatePulseIds,
      errorFrames: clock.errorFrames,
      errorMillis: frameToMillis(clock.errorFrames, timing.frequency),
      reason: clock.reason,
      anchors: clock.anchors.map(anchor => ({
        id: anchor.id,
        localFrame: anchor.localFrame,
        raceFrame: anchor.raceFrame,
        raceMillis: frameToMillis(anchor.raceFrame, timing.frequency),
        errorFrames: anchor.errorFrames,
        errorMillis: frameToMillis(anchor.errorFrames, timing.frequency),
        offset: anchor.offset,
      })),
    }))
    .sort((a, b) => a.device.localeCompare(b.device) || a.session.localeCompare(b.session));
}

function raceWindows(capture: Capture, profile: Profile) {
  return capture.meet.lanes.map(lane =>
    (lane.raceWindows ?? []).map(window => ({
      id: window.id,
      start: millisToFrame(window.startMillis, profile.frequency),
      end: millisToFrame(window.endMillis, profile.frequency),
    })));
}

export function analyze(capture: Capture, profile: Profile, raw: Partial<Options> = {}): Analysis {
  const options = readOptions(raw);
  const prepared = assemble(capture, profile);
  const counts = emptyCounts();
  let estimatedPeakTileBytes = 0;
  const raceMode = capture.meet.timebase === 'race-millis';
  const windowsByLane = raceMode ? raceWindows(capture, profile) : capture.meet.lanes.map(lane => lane.finishWindows);
  const lanes = prepared.lanes.map((lane, index) => {
    const operators = {
      touch: runOperator(lane, 'touch', prepared.frames, profile, options),
      launch: runOperator(lane, 'launch', prepared.frames, profile, options),
    };
    const clocks = raceMode
      ? new Map<string, PeakClock>([
          ...buildPeakClocks(lane, prepared.timing, operators.touch.peaks,
            deviceForTemplate(capture, profile, 'touch')),
          ...buildPeakClocks(lane, prepared.timing, operators.launch.peaks,
            deviceForTemplate(capture, profile, 'launch')),
        ])
      : undefined;
    const exchanges = assignExchanges(windowsByLane[index],
      operators.touch.peaks, operators.launch.peaks, profile, clocks);
    const assigned = new Set<string>();
    for (const exchange of exchanges) {
      counts[exchange.outcome]++;
      if (exchange.touch) {
        assigned.add(exchange.touch);
      }
      if (exchange.launch) {
        assigned.add(exchange.launch);
      }
    }
    const unused = [];
    for (const kind of kinds) {
      estimatedPeakTileBytes = Math.max(estimatedPeakTileBytes, operators[kind].kernel.peakWindowBytes);
      for (const peak of operators[kind].peaks) {
        if (!assigned.has(peak.id)) {
          unused.push(peak.id);
        }
      }
    }
    const run: LaneRun = {
      id: lane.id,
      coverage: lane.coverage,
      packets: lane.packets,
      operators,
      exchanges,
      unused,
    };
    if (raceMode) {
      run.segments = lane.segments;
      const unanchored = collectUnanchored(lane, capture, profile, options, prepared.timing);
      if (unanchored.length) {
        run.unanchored = unanchored;
      }
    }
    return run;
  });
  const profileHash = hash(profile);
  const analysisHash = hash({ capture: prepared.captureHash, profile: profileHash, result: semanticResult(lanes) });
  const report: Analysis = {
    version: 1,
    meet: capture.meet.id,
    timebase: capture.meet.timebase,
    frequency: profile.frequency,
    length: prepared.frames,
    profile: profile.id,
    profileHash,
    captureHash: prepared.captureHash,
    analysisHash,
    duplicatePackets: prepared.duplicatePackets,
    options,
    estimatedPeakTileBytes,
    lanes,
    counts,
  };
  if (raceMode) {
    report.clocks = clockViews(prepared.timing);
  }
  return report;
}

export interface ExamineQuery {
  frame?: number;
  raceMillis?: number;
  device?: string;
  session?: string;
  localFrame?: number;
}

interface ResolvedPoint {
  raceFrame: number;
  device: string;
  session: string;
  localFrame: number;
  placement: Placement | null;
  basis: string;
}

function legacyPoint(assembled: ReturnType<typeof assemble>, frame: number): ResolvedPoint {
  const clock = clockFor(assembled.timing, legacyDevice, legacySession);
  return {
    raceFrame: frame,
    device: legacyDevice,
    session: legacySession,
    localFrame: frame,
    placement: placeLocalFrame(assembled.timing, legacyDevice, legacySession, frame),
    basis: basisFor(clock),
  };
}

function resolveQuery(capture: Capture, assembled: ReturnType<typeof assemble>,
                     profile: Profile, laneId: string, kind: Kind, query: ExamineQuery): ResolvedPoint {
  if (capture.meet.timebase !== 'race-millis') {
    if (query.frame === undefined) {
      reject('--frame', '旧式同钟采集使用帧号查询');
    }
    return legacyPoint(assembled, query.frame);
  }
  const lane = assembled.lanes.find(item => item.id === laneId)!;
  if (query.raceMillis !== undefined) {
    integer(query.raceMillis, 'raceMillis', 0, 1_000_000_000);
    const raceFrame = millisToFrame(query.raceMillis, profile.frequency);
    const kindDevice = query.device ?? deviceForTemplate(capture, profile, kind) ?? undefined;
    let segment = locateSegment(lane, raceFrame, kindDevice);
    if (query.device && query.session && (!segment || segment.session !== query.session)) {
      reject('session', '该开机段未覆盖指定比赛时刻');
    }
    if (!segment && !query.device) {
      const covering = lane.segments.filter(item =>
        item.placed && item.raceStart !== null && item.raceEnd !== null
        && item.raceStart <= raceFrame && raceFrame < item.raceEnd);
      if (!covering.length) {
        reject('raceMillis', '该比赛时刻没有任何已定位开机段覆盖');
      }
      const sameDevice = kindDevice ? covering.filter(item => item.device === kindDevice) : covering;
      if (sameDevice.length > 1) {
        reject('raceMillis', '该比赛时刻在同一采集盒内被多个开机段覆盖，请用 --session 指定');
      }
      if (sameDevice.length === 1) {
        segment = sameDevice[0];
      } else if (covering.length > 1) {
        reject('raceMillis', '该比赛时刻被多个采集盒覆盖，请用 --device 与 --session 指定');
      } else {
        segment = covering[0];
      }
    }
    if (!segment) {
      reject('raceMillis', '该比赛时刻没有任何已定位开机段覆盖');
    }
    const clock = clockFor(assembled.timing, segment.device, segment.session);
    const localFrame = raceFrame - (clock.offset ?? 0);
    return {
      raceFrame,
      device: segment.device,
      session: segment.session,
      localFrame,
      placement: placeLocalFrame(assembled.timing, segment.device, segment.session, localFrame),
      basis: basisFor(clock),
    };
  }
  if (query.device && query.session && query.localFrame !== undefined) {
    const clock = clockFor(assembled.timing, query.device, query.session);
    integer(query.localFrame, 'localFrame', 0, 250000);
    const placement = placeLocalFrame(assembled.timing, query.device, query.session, query.localFrame);
    return {
      raceFrame: placement?.raceFrame ?? query.localFrame + (clock.offset ?? 0),
      device: query.device,
      session: query.session,
      localFrame: query.localFrame,
      placement,
      basis: basisFor(clock),
    };
  }
  reject('query', '比赛时钟查询需要 --millis，或同时提供 --device、--session、--local');
}

export interface ExamineChannel {
  id: string;
  weight: number;
  polarity: 1 | -1;
  response: ChannelResponse;
  rawSamples: Array<{
    frame: number;
    template: number;
    valid: boolean;
    sample: number | null;
  }>;
}

export interface ExamineResult {
  lane: string;
  kind: Kind;
  frame: number;
  millis: number;
  score: number;
  state: number;
  coverage: number;
  support: number;
  channels: ExamineChannel[];
  timing?: {
    device: string;
    session: string;
    localFrame: number;
    raceMillis: number | null;
    anchor: AnchorState;
    uncertaintyFrames: number | null;
    uncertaintyMillis: number | null;
    basis: string;
  };
  provenance?: TimingEvidence | null;
}

export function examine(capture: Capture, profile: Profile, laneId: string, kind: Kind,
                        frameOrQuery: number | ExamineQuery): ExamineResult {
  const assembled = assemble(capture, profile);
  const lane = assembled.lanes.find(item => item.id === laneId);
  if (!lane) {
    reject('lane', '泳道未登记');
  }
  const query: ExamineQuery = typeof frameOrQuery === 'number' ? { frame: frameOrQuery } : frameOrQuery;
  const point = resolveQuery(capture, assembled, profile, laneId, kind, query);
  const frame = point.raceFrame;
  integer(frame, 'frame', 0, assembled.frames - 1);
  const template = profile.templates[kind];
  const radius = templateRadius(template);
  const block = {
    start: frame,
    end: frame + 1,
    inputStart: Math.max(0, frame - radius),
    inputEnd: Math.min(assembled.frames, frame + radius + 1),
  };
  const details = template.channels.map(channel => {
    const plane = lane.channels.get(channel.id)!;
    const response = correlate(slicePlane(plane, block), frame, channel, template.minCoverage);
    return {
      id: channel.id,
      weight: channel.weight,
      polarity: channel.polarity,
      response,
      rawSamples: Array.from({ length: channel.taps.length }, (_, index) => {
        const originalFrame = frame + index - (channel.taps.length >> 1);
        return {
          frame: originalFrame,
          template: channel.taps[index],
          valid: plane.mask[originalFrame] === 1,
          sample: plane.mask[originalFrame] === 1 ? plane.values[originalFrame] : null,
        };
      }),
    };
  });
  const result = computeTile(lane, block, template, newCounters());
  const base = {
    lane: laneId,
    kind,
    frame,
    millis: toMillis(frame, profile.frequency),
    score: result.scores[0],
    state: result.state[0],
    coverage: result.coverage[0],
    support: result.support[0],
    channels: details,
  };
  if (capture.meet.timebase !== 'race-millis') {
    return base;
  }
  const provenance: TimingEvidence | null = point.placement ? {
    device: point.device,
    session: point.session,
    localFrame: point.localFrame,
    raceFrame: point.placement.raceFrame,
    raceMillis: point.placement.raceMillis,
    anchor: point.placement.state,
    uncertaintyFrames: point.placement.uncertaintyFrames,
    uncertaintyMillis: point.placement.uncertaintyMillis,
    basis: point.basis,
  } : null;
  return {
    ...base,
    timing: {
      device: point.device,
      session: point.session,
      localFrame: point.localFrame,
      raceMillis: point.placement?.raceMillis ?? null,
      anchor: point.placement?.state ?? 'unanchored',
      uncertaintyFrames: point.placement?.uncertaintyFrames ?? null,
      uncertaintyMillis: point.placement?.uncertaintyMillis ?? null,
      basis: point.basis,
    },
    provenance,
  };
}
