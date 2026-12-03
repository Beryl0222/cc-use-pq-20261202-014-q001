export type Kind = 'touch' | 'launch';
export type Scalar = number | null;
export type Timebase = 'frame' | 'race-millis';

export interface Channel {
  id: string;
  gain: number;
  zero: number;
  validMin: number;
  validMax: number;
}

export interface TemplateChannel {
  id: string;
  taps: number[];
  weight: number;
  polarity: 1 | -1;
  minEnergy: number;
}

export interface Template {
  kind: Kind;
  channels: TemplateChannel[];
  minCoverage: number;
  minChannels: number;
}

export interface Gate {
  enter: number;
  exit: number;
  minWidth: number;
  maxWidth: number;
  refractory: number;
}

export interface Profile {
  id: string;
  frequency: number;
  channels: Channel[];
  templates: Record<Kind, Template>;
  gates: Record<Kind, Gate>;
  timing: {
    minimumGap: number;
    maximumGap: number;
    preferredGap: number;
    earlyTolerance: number;
  };
}

export interface Interval {
  start: number;
  end: number;
}

export interface Window extends Interval {
  id: string;
}

export interface RaceWindow {
  id: string;
  startMillis: number;
  endMillis: number;
}

export interface Lane {
  id: string;
  finishWindows: Window[];
  raceWindows?: RaceWindow[];
}

export interface Meet {
  id: string;
  timebase: Timebase;
  frames: number;
  lanes: Lane[];
}

export interface Device {
  id: string;
  channels: string[];
}

export interface SyncPulse {
  id: string;
  device: string;
  session: string;
  localFrame: number;
  raceMillis: number;
  errorMillis: number;
}

export interface Packet extends Interval {
  id: string;
  lane: string;
  samples: Record<string, Scalar[]>;
  device?: string;
  session?: string;
}

export interface Capture {
  meet: Meet;
  devices?: Device[];
  pulses?: SyncPulse[];
  packets: Packet[];
}

export class InputError extends Error {
  constructor(public readonly field: string, reason: string) {
    super(field + ' ' + reason);
    this.name = 'InputError';
  }
}

export function reject(field: string, reason: string): never {
  throw new InputError(field, reason);
}

export function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    reject(field, '必须是对象');
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, field: string, maximum: number): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) {
    reject(field, '必须是长度不超过 ' + maximum + ' 的数组');
  }
  return value;
}

function id(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value)) {
    reject(field, '编号只允许字母、数字、下划线、点和横线');
  }
  return value;
}

function number(value: unknown, field: string, lower: number, upper: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < lower || value > upper) {
    reject(field, '数值超出允许范围');
  }
  return value;
}

export function integer(value: unknown, field: string, lower: number, upper: number): number {
  const n = number(value, field, lower, upper);
  if (!Number.isSafeInteger(n)) {
    reject(field, '必须为安全整数');
  }
  return n;
}

function unique<T>(items: T[], field: string, key: (value: T) => string): T[] {
  const seen = new Set<string>();
  for (const item of items) {
    const member = key(item);
    if (seen.has(member)) {
      reject(field, '编号重复 ' + member);
    }
    seen.add(member);
  }
  return items;
}

export const kinds: readonly Kind[] = ['touch', 'launch'];

function parseChannel(input: unknown): Channel {
  const raw = record(input, 'channel');
  const channel = {
    id: id(raw.id, 'channel.id'),
    gain: number(raw.gain, 'channel.gain', -1000, 1000),
    zero: number(raw.zero, 'channel.zero', -1e6, 1e6),
    validMin: number(raw.validMin, 'channel.validMin', -1e6, 1e6),
    validMax: number(raw.validMax, 'channel.validMax', -1e6, 1e6),
  };
  if (channel.gain === 0 || channel.validMin >= channel.validMax) {
    reject(channel.id, '校准增益或有效区间无效');
  }
  return channel;
}

function parseTemplateChannel(value: unknown, ids: Set<string>): TemplateChannel {
  const raw = record(value, 'template channel');
  const channel = id(raw.id, 'template channel.id');
  if (!ids.has(channel)) {
    reject(channel, '模板使用了未登记的通道');
  }
  const taps = list(raw.taps, channel + ' taps', 61)
    .map((sample, index) => number(sample, channel + '.taps[' + index + ']', -100, 100));
  if (taps.length < 3 || taps.length % 2 !== 1 || !taps.some(x => x !== taps[0])) {
    reject(channel, '模板必须具有奇数个采样点，且至少三个点、存在变化');
  }
  const polarity = integer(raw.polarity, channel + ' polarity', -1, 1);
  if (polarity !== 1 && polarity !== -1) {
    reject(channel, '极性只能是 -1 或 1');
  }
  return {
    id: channel,
    taps,
    polarity,
    weight: number(raw.weight, channel + ' weight', 0.0001, 100),
    minEnergy: number(raw.minEnergy, channel + ' minEnergy', 1e-12, 1e12),
  };
}

function parseTemplate(raw: Record<string, unknown>, kind: Kind, ids: Set<string>): Template {
  const channels = unique(list(raw.channels, kind + '.channels', ids.size)
    .map(channel => parseTemplateChannel(channel, ids)), kind + '.channels', item => item.id);
  const minChannels = integer(raw.minChannels, kind + '.minChannels', 1, channels.length);
  const minCoverage = number(raw.minCoverage, kind + '.minCoverage', 0.5, 1);
  return { kind, channels, minCoverage, minChannels };
}

function parseGate(raw: Record<string, unknown>, kind: Kind): Gate {
  const enter = number(raw.enter, kind + '.enter', 0.001, 1);
  const exit = number(raw.exit, kind + '.exit', -1, enter);
  if (exit === enter) {
    reject(kind, '结束阈值必须小于进入阈值');
  }
  const minWidth = integer(raw.minWidth, kind + '.minWidth', 1, 1000);
  return {
    enter,
    exit,
    minWidth,
    maxWidth: integer(raw.maxWidth, kind + '.maxWidth', minWidth, 1000),
    refractory: integer(raw.refractory, kind + '.refractory', 0, 5000),
  };
}

export function parseProfile(value: unknown): Profile {
  const raw = record(value, 'profile');
  const channels = unique(list(raw.channels, 'channels', 16).map(parseChannel), 'channels', c => c.id);
  const ids = new Set(channels.map(c => c.id));
  const templates = record(raw.templates, 'templates');
  const gates = record(raw.gates, 'gates');
  const t = record(raw.timing, 'timing');
  const minimumGap = integer(t.minimumGap, 'minimumGap', -1000, 5000);
  const maximumGap = integer(t.maximumGap, 'maximumGap', minimumGap, 5000);
  return {
    id: id(raw.id, 'profile.id'),
    frequency: integer(raw.frequency, 'frequency', 10, 10000),
    channels,
    templates: {
      touch: parseTemplate(record(templates.touch, 'touch template'), 'touch', ids),
      launch: parseTemplate(record(templates.launch, 'launch template'), 'launch', ids),
    },
    gates: {
      touch: parseGate(record(gates.touch, 'touch gate'), 'touch'),
      launch: parseGate(record(gates.launch, 'launch gate'), 'launch'),
    },
    timing: {
      minimumGap,
      maximumGap,
      preferredGap: integer(t.preferredGap, 'preferredGap', minimumGap, maximumGap),
      earlyTolerance: integer(t.earlyTolerance, 'earlyTolerance', 0, 5000),
    },
  };
}

function parseInterval(raw: Record<string, unknown>, frames: number, field: string): Interval {
  const start = integer(raw.start, field + '.start', 0, frames - 1);
  const end = integer(raw.end, field + '.end', start + 1, frames);
  return { start, end };
}

function parseFrameLane(value: unknown, frames: number): Lane {
  const raw = record(value, 'lane');
  const lane = id(raw.id, 'lane.id');
  const finishWindows = unique(list(raw.finishWindows, lane + ' windows', 12).map(item => {
    const data = record(item, lane + ' window');
    return {
      id: id(data.id, 'window.id'),
      ...parseInterval(data, frames, lane + ' window'),
    };
  }), lane + ' windows', w => w.id).sort((a, b) => a.start - b.start);
  if (!finishWindows.length) {
    reject(lane, '至少需要登记一个交接观察区间');
  }
  for (let i = 1; i < finishWindows.length; i++) {
    if (finishWindows[i].start < finishWindows[i - 1].end) {
      reject(lane, '交接观察区间发生重叠');
    }
  }
  return { id: lane, finishWindows };
}

function parseRaceLane(value: unknown): Lane {
  const raw = record(value, 'lane');
  const lane = id(raw.id, 'lane.id');
  const raceWindows = unique(list(raw.raceWindows ?? raw.finishWindows, lane + ' windows', 12).map(item => {
    const data = record(item, lane + ' window');
    const startMillis = integer(data.startMillis, 'window.startMillis', 0, 1_000_000_000);
    const endMillis = integer(data.endMillis, 'window.endMillis', startMillis + 1, 1_000_000_000);
    return { id: id(data.id, 'window.id'), startMillis, endMillis };
  }), lane + ' windows', w => w.id).sort((a, b) => a.startMillis - b.startMillis);
  if (!raceWindows.length) {
    reject(lane, '至少需要登记一个交接观察区间');
  }
  for (let i = 1; i < raceWindows.length; i++) {
    if (raceWindows[i].startMillis < raceWindows[i - 1].endMillis) {
      reject(lane, '交接观察区间发生重叠');
    }
  }
  return { id: lane, finishWindows: [], raceWindows };
}

export function parseMeet(value: unknown, _frequency = 1000): Meet {
  const raw = record(value, 'meet');
  const timebase = raw.timebase === undefined ? 'frame' : raw.timebase;
  if (timebase !== 'frame' && timebase !== 'race-millis') {
    reject('meet.timebase', "只允许 'frame' 或 'race-millis'");
  }
  const frames = integer(raw.frames, 'frames', 1, 250000);
  const lanes = unique(list(raw.lanes, 'lanes', 12).map(lane =>
    timebase === 'frame' ? parseFrameLane(lane, frames) : parseRaceLane(lane)),
    'lanes', lane => lane.id);
  if (!lanes.length) {
    reject('lanes', '至少需要登记一道');
  }
  return {
    id: id(raw.id, 'meet.id'),
    timebase,
    frames,
    lanes,
  };
}

function parseDevices(value: unknown, profile: Profile): Device[] {
  const known = new Set(profile.channels.map(c => c.id));
  const devices = list(value, 'devices', 8).map(item => {
    const raw = record(item, 'device');
    const deviceId = id(raw.id, 'device.id');
    const channels = unique(list(raw.channels, deviceId + ' channels', 16)
      .map(channel => id(channel, deviceId + ' channel')), deviceId + ' channels', c => c);
    for (const channel of channels) {
      if (!known.has(channel)) {
        reject(deviceId, '采集盒使用了未登记通道 ' + channel);
      }
    }
    return { id: deviceId, channels };
  });
  const uniqueDevices = unique(devices, 'devices', d => d.id);
  const claimed = new Set<string>();
  for (const device of uniqueDevices) {
    for (const channel of device.channels) {
      if (claimed.has(channel)) {
        reject(channel, '同一通道被多个采集盒登记');
      }
      claimed.add(channel);
    }
  }
  if (!uniqueDevices.length) {
    reject('devices', '比赛时钟采集至少需要一个采集盒');
  }
  return uniqueDevices;
}

function collectSessions(raw: Record<string, unknown>, devices: Device[]): Map<string, Set<string>> {
  const sessions = new Map<string, Set<string>>(devices.map(device => [device.id, new Set<string>()]));
  for (const item of Array.isArray(raw.packets) ? raw.packets : []) {
    const packet = record(item, 'packet');
    const device = typeof packet.device === 'string' ? packet.device : '';
    const session = typeof packet.session === 'string' ? packet.session : '';
    if (device && session && sessions.has(device)) {
      sessions.get(device)!.add(session);
    }
  }
  return sessions;
}

function parsePulses(value: unknown, sessions: Map<string, Set<string>>): SyncPulse[] {
  const pulses = list(value, 'pulses', 2000).map(item => {
    const raw = record(item, 'pulse');
    const pulseId = id(raw.id, 'pulse.id');
    const device = id(raw.device, 'pulse.device');
    if (!sessions.has(device)) {
      reject(pulseId, '同步脉冲来自未登记采集盒 ' + device);
    }
    const session = id(raw.session, 'pulse.session');
    if (!sessions.get(device)!.has(session)) {
      reject(pulseId, '同步脉冲引用了没有数据包的开机段 ' + session);
    }
    return {
      id: pulseId,
      device,
      session,
      localFrame: integer(raw.localFrame, 'pulse.localFrame', 0, 250000),
      raceMillis: integer(raw.raceMillis, 'pulse.raceMillis', 0, 1_000_000_000),
      errorMillis: integer(raw.errorMillis, 'pulse.errorMillis', 0, 1_000_000),
    };
  });
  return unique(pulses, 'pulses', p => p.id);
}

function parsePacket(value: unknown, meet: Meet, channels: Set<string>,
                     devices: Map<string, Device> | null): Packet {
  const raw = record(value, 'packet');
  const packetId = id(raw.id, 'packet.id');
  const lane = id(raw.lane, 'packet.lane');
  if (!meet.lanes.some(member => member.id === lane)) {
    reject(packetId, '使用未登记泳道');
  }
  let device: string | undefined;
  let session: string | undefined;
  let interval: Interval;
  if (meet.timebase === 'race-millis') {
    if (!devices) {
      reject('devices', '比赛时钟采集必须登记采集盒');
    }
    device = id(raw.device, 'packet.device');
    const registered = devices.get(device);
    if (!registered) {
      reject(packetId, '数据包来自未登记采集盒 ' + device);
    }
    session = id(raw.session, 'packet.session');
    const localStart = integer(raw.localStart ?? raw.start, packetId + '.localStart', 0, 250000);
    const localEnd = integer(raw.localEnd ?? raw.end, packetId + '.localEnd', localStart + 1, 250001);
    interval = { start: localStart, end: localEnd };
  } else {
    if (raw.device !== undefined || raw.session !== undefined) {
      reject(packetId, '旧式同钟数据包不得标注采集盒或开机段');
    }
    interval = parseInterval(raw, meet.frames, packetId);
  }
  const byChannel = record(raw.samples, packetId + '.samples');
  const samples: Record<string, Scalar[]> = Object.create(null);
  for (const [key, samplesRaw] of Object.entries(byChannel)) {
    if (!channels.has(key)) {
      reject(packetId, '使用未登记通道 ' + key);
    }
    if (device && !devices!.get(device)!.channels.includes(key)) {
      reject(packetId, '通道 ' + key + ' 不属于采集盒 ' + device);
    }
    const length = interval.end - interval.start;
    const values = list(samplesRaw, packetId + '.' + key, length);
    if (values.length !== length) {
      reject(packetId + '.' + key, '采样数与区间长度不一致');
    }
    samples[key] = values.map((sample, frame) => sample === null ? null
      : number(sample, packetId + '.' + key + '[' + frame + ']', -1e6, 1e6));
  }
  if (!Object.keys(samples).length) {
    reject(packetId, '没有采样通道');
  }
  return { id: packetId, lane, ...interval, samples, device, session };
}

export const captureCells = 8_000_000;

export function parseCapture(value: unknown, profile: Profile): Capture {
  const raw = record(value, 'capture');
  const meet = parseMeet(raw.meet, profile.frequency);
  if (meet.frames * meet.lanes.length * profile.channels.length > captureCells) {
    reject('capture', '泳道、帧和通道的组合超过本机采样预算');
  }
  const channels = new Set(profile.channels.map(c => c.id));
  let devices: Device[] | undefined;
  let deviceMap: Map<string, Device> | null = null;
  let pulses: SyncPulse[] | undefined;
  if (meet.timebase === 'race-millis') {
    devices = parseDevices(raw.devices, profile);
    deviceMap = new Map(devices.map(device => [device.id, device]));
    pulses = raw.pulses === undefined ? [] : parsePulses(raw.pulses, collectSessions(raw, devices));
  } else if (raw.devices !== undefined || raw.pulses !== undefined) {
    reject('capture', '旧式同钟采集不得携带采集盒或同步脉冲字段');
  }
  let cells = 0;
  const packets = list(raw.packets, 'packets', 5000).map(item => {
    const packet = parsePacket(item, meet, channels, deviceMap);
    cells += (packet.end - packet.start) * Object.keys(packet.samples).length;
    if (cells > captureCells) {
      reject('packets', '数据包合计超过本机采样预算');
    }
    return packet;
  });
  if (!packets.length) {
    reject('packets', '至少需要一个数据包');
  }
  return { meet, devices, pulses, packets };
}

export function toMillis(frame: number, frequency: number): number {
  return Math.round(frame * 1000000 / frequency) / 1000;
}

export function millisToFrame(raceMillis: number, frequency: number): number {
  return Math.round(raceMillis * frequency / 1000);
}

export function frameToMillis(raceFrame: number, frequency: number): number {
  return Math.round(raceFrame * 1000 / frequency);
}
