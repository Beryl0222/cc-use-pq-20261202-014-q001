import {
  type Capture, type Device, type Packet, type Profile, type Scalar, type SyncPulse,
  parseCapture, parseProfile,
} from './contracts.js';
import { launchWave, touchWave } from './synthetic.js';

export const padBox = 'pad-box';
export const blockBox = 'block-box';
export const boot1 = 'boot-1';
export const boot2 = 'boot-2';

export function syncProfile(): Profile {
  return parseProfile({
    id: 'relay-sync',
    frequency: 250,
    channels: [
      { id: 'pad', gain: 0.5, zero: 10, validMin: -100, validMax: 100 },
      { id: 'padAux', gain: 1, zero: -5, validMin: -100, validMax: 100 },
      { id: 'block', gain: -0.5, zero: 10, validMin: -100, validMax: 100 },
      { id: 'blockAux', gain: 1, zero: -5, validMin: -100, validMax: 100 },
    ],
    templates: {
      touch: {
        minCoverage: 1, minChannels: 2, channels: [
          { id: 'pad', taps: touchWave, weight: 1, polarity: 1, minEnergy: 2 },
          { id: 'padAux', taps: touchWave, weight: 0.5, polarity: 1, minEnergy: 2 },
        ],
      },
      launch: {
        minCoverage: 1, minChannels: 2, channels: [
          { id: 'block', taps: launchWave, weight: 1, polarity: 1, minEnergy: 2 },
          { id: 'blockAux', taps: launchWave, weight: 0.5, polarity: -1, minEnergy: 2 },
        ],
      },
    },
    gates: {
      touch: { enter: .97, exit: .64, minWidth: 1, maxWidth: 12, refractory: 5 },
      launch: { enter: .97, exit: .64, minWidth: 1, maxWidth: 12, refractory: 5 },
    },
    timing: { minimumGap: -8, maximumGap: 20, preferredGap: 12, earlyTolerance: 2 },
  });
}

export const relayFrames = 200;
export const relayLane = 'lane-1';
export const relayWindows = [
  { id: 'exchange-1', startMillis: 120, endMillis: 200 },
  { id: 'exchange-2', startMillis: 280, endMillis: 440 },
];

// Race-frame geometry (250 Hz => 4 ms per frame).
export const geometry = {
  padOffset1: 10,
  blockOffset1: 20,
  padOffset2: 50,
  blockOffset2: 80,
  touch1Local: 30,   // race 40
  launch1Local: 25,  // race 45 -> gap +5 (matched)
  touch2Local: 40,   // race 90
  launch2Local: 8,   // race 88 -> gap -2 (on tolerance line)
};

function groups(frames: number): Record<'pad' | 'padAux' | 'block' | 'blockAux', Scalar[]> {
  return {
    pad: new Array<Scalar>(frames).fill(10),
    padAux: new Array<Scalar>(frames).fill(-5),
    block: new Array<Scalar>(frames).fill(10),
    blockAux: new Array<Scalar>(frames).fill(-5),
  };
}

function embed(samples: Scalar[], wave: number[], center: number, signedAmplitude: number): void {
  const left = center - (wave.length >> 1);
  for (const [offset, sample] of wave.entries()) {
    samples[left + offset] = (samples[left + offset] ?? 0) + signedAmplitude * sample;
  }
}

function packet(id: string, device: string, session: string, lane: string,
                localStart: number, localEnd: number,
                data: Record<string, Scalar[]>, channels: string[]): Packet {
  const samples: Record<string, Scalar[]> = {};
  for (const channel of channels) {
    samples[channel] = data[channel].slice(localStart, localEnd);
  }
  return { id, lane, start: localStart, end: localEnd, samples, device, session };
}

export interface RelayBuild {
  capture: Capture;
  expected: {
    exchange1: { touchRace: number; launchRace: number; gap: number };
    exchange2: { touchRace: number; launchRace: number; gap: number };
  };
}

function baseDevices(): Device[] {
  return [
    { id: padBox, channels: ['pad', 'padAux'] },
    { id: blockBox, channels: ['block', 'blockAux'] },
  ];
}

export function buildRelay(pulses: SyncPulse[], extraPackets: Packet[] = [], shuffle = false): RelayBuild {
  const g = geometry;
  const boot1Frames = 60;
  const boot2Frames = 70;
  const padBoot2 = groups(boot2Frames);
  const blockBoot2 = groups(boot2Frames);
  const padBoot1 = groups(boot1Frames);
  const blockBoot1 = groups(boot1Frames);

  // Boot-1 events.
  embed(padBoot1.pad, touchWave, g.touch1Local, 3.2);
  embed(padBoot1.padAux, touchWave, g.touch1Local, 1.6);
  embed(blockBoot1.block, launchWave, g.launch1Local, -3.2);
  embed(blockBoot1.blockAux, launchWave, g.launch1Local, -1.6);

  // Boot-2 events (local frame numbers reused from zero).
  embed(padBoot2.pad, touchWave, g.touch2Local, 3.8);
  embed(padBoot2.padAux, touchWave, g.touch2Local, 1.9);
  embed(blockBoot2.block, launchWave, g.launch2Local, -3.2);
  embed(blockBoot2.blockAux, launchWave, g.launch2Local, -1.6);

  const packets: Packet[] = [
    packet('p1-0', padBox, boot1, relayLane, 0, 40, padBoot1, ['pad', 'padAux']),
    packet('p1-1', padBox, boot1, relayLane, 40, boot1Frames, padBoot1, ['pad', 'padAux']),
    packet('b1-0', blockBox, boot1, relayLane, 0, 40, blockBoot1, ['block', 'blockAux']),
    packet('b1-1', blockBox, boot1, relayLane, 40, boot1Frames, blockBoot1, ['block', 'blockAux']),
    packet('p2-0', padBox, boot2, relayLane, 0, 45, padBoot2, ['pad', 'padAux']),
    packet('p2-1', padBox, boot2, relayLane, 45, boot2Frames, padBoot2, ['pad', 'padAux']),
    packet('b2-0', blockBox, boot2, relayLane, 0, 45, blockBoot2, ['block', 'blockAux']),
    packet('b2-1', blockBox, boot2, relayLane, 45, boot2Frames, blockBoot2, ['block', 'blockAux']),
    ...extraPackets,
  ];
  const ordered = shuffle ? [...packets].reverse() : packets;
  const capture = parseCapture({
    meet: {
      id: 'relay-frame-reuse',
      timebase: 'race-millis',
      frames: relayFrames,
      lanes: [{ id: relayLane, raceWindows: relayWindows }],
    },
    devices: baseDevices(),
    pulses,
    packets: ordered,
  }, syncProfile());
  return {
    capture,
    expected: {
      exchange1: {
        touchRace: g.touch1Local + g.padOffset1,
        launchRace: g.launch1Local + g.blockOffset1,
        gap: (g.launch1Local + g.blockOffset1) - (g.touch1Local + g.padOffset1),
      },
      exchange2: {
        touchRace: g.touch2Local + g.padOffset2,
        launchRace: g.launch2Local + g.blockOffset2,
        gap: (g.launch2Local + g.blockOffset2) - (g.touch2Local + g.padOffset2),
      },
    },
  };
}

function pulse(id: string, device: string, session: string, localFrame: number,
               raceFrame: number, errorFrames: number, frequency: number): SyncPulse {
  return {
    id,
    device,
    session,
    localFrame,
    raceMillis: Math.round(raceFrame * 1000 / frequency),
    errorMillis: Math.round(errorFrames * 1000 / frequency),
  };
}

// Boot-1: both boxes anchored by two consistent, tight pulses each.
export function boot1Pulses(frequency: number): SyncPulse[] {
  const g = geometry;
  return [
    pulse('pp1a', padBox, boot1, 8, 8 + g.padOffset1, 1, frequency),
    pulse('pp1b', padBox, boot1, 30, 30 + g.padOffset1, 1, frequency),
    pulse('bp1a', blockBox, boot1, 10, 10 + g.blockOffset1, 1, frequency),
    pulse('bp1b', blockBox, boot1, 25, 25 + g.blockOffset1, 1, frequency),
  ];
}

// Boot-2 pad box: anchored with two consistent, near-exact pulses.
export function padBoot2Pulses(frequency: number): SyncPulse[] {
  const g = geometry;
  return [
    pulse('pp2a', padBox, boot2, 12, 12 + g.padOffset2, 0, frequency),
    pulse('pp2b', padBox, boot2, 40, 40 + g.padOffset2, 0, frequency),
  ];
}

// Boot-2 block box: initially a single pulse with a wide error band, so the
// launch-vs-touch gap straddles the early-tolerance line.
export function singleSidedBlockBoot2(frequency: number): SyncPulse[] {
  return [pulse('bp2s', blockBox, boot2, 20, 20 + geometry.blockOffset2, 6, frequency)];
}

// Later consistent pulses tighten the block-box boot-2 anchor onto offset 80.
export function resolvingBlockBoot2(frequency: number): SyncPulse[] {
  const g = geometry;
  return [
    pulse('bp2c', blockBox, boot2, 30, 30 + g.blockOffset2, 0, frequency),
    pulse('bp2d', blockBox, boot2, 50, 50 + g.blockOffset2, 0, frequency),
  ];
}

export function initialPulses(frequency: number): SyncPulse[] {
  return [
    ...boot1Pulses(frequency),
    ...padBoot2Pulses(frequency),
    ...singleSidedBlockBoot2(frequency),
  ];
}

export function resolvedPulses(frequency: number): SyncPulse[] {
  return [...initialPulses(frequency), ...resolvingBlockBoot2(frequency)];
}

// Two genuinely contradictory anchors (offsets 76 vs 82, tight errors).
export function contradictoryBlockBoot2(frequency: number): SyncPulse[] {
  return [
    pulse('bp2x', blockBox, boot2, 20, 20 + 76, 1, frequency),
    pulse('bp2y', blockBox, boot2, 40, 40 + 82, 1, frequency),
  ];
}

// A byte-identical retransmission of an existing pulse.
export function duplicatePulse(original: SyncPulse): SyncPulse {
  return { ...original, id: original.id + '-dup' };
}
