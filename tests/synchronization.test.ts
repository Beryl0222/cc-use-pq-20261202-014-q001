
import assert from 'node:assert/strict';
import test from 'node:test';
import { analyze, examine } from '../src/analysis.js';
import { parseCapture } from '../src/contracts.js';
import { evidenceView, timelineCsv, clockStatus } from '../src/report.js';
import {
  blockBox, boot1, boot2, buildRelay, contradictoryBlockBoot2, duplicatePulse, geometry,
  initialPulses, padBoot2Pulses, padBox, relayLane, resolvedPulses, singleSidedBlockBoot2,
  syncProfile, boot1Pulses,
} from '../src/syncsynthetic.js';
import { synthProfile, syntheticMeet } from '../src/synthetic.js';
import { assemble } from '../src/samples.js';

const freq = () => syncProfile().frequency;

test('legacy same-clock capture keeps frame numbers, exchanges, and references readable', () => {
  const profile = synthProfile();
  const { capture } = syntheticMeet(profile);
  const report = analyze(capture, profile, { blockSize: 13 });
  assert.equal(report.timebase, 'frame');
  assert.equal(report.clocks, undefined);
  assert.deepEqual(report.counts, { matched: 1, early: 1, review: 0, 'missing-touch': 1, 'missing-launch': 1 });
  assert.deepEqual(report.lanes[0].exchanges.map(e => e.touch), ['lane-1:touch:34', 'lane-1:touch:96']);
  const evidence = evidenceView(report, 'lane-2');
  assert.equal(evidence[0].state, 'early');
  assert.equal(evidence[0].gap, -28);
  // Legacy CSV keeps its exact header shape.
  const csv = timelineCsv(report).split('\n')[0];
  assert.equal(csv, 'lane,window,outcome,touch_frame,launch_frame,gap_millis,touch_evidence,launch_evidence');
  // Legacy inspect keeps frame-only output without timing blocks.
  const detail = examine(capture, profile, 'lane-1', 'touch', 34);
  assert.equal(detail.frame, 34);
  assert.equal(detail.timing, undefined);
});

test('two independent boxes each carry local frames mapped through their own sync pulses', () => {
  const profile = syncProfile();
  const report = analyze(buildRelay(initialPulses(freq())).capture, profile);
  const [exchange1] = report.lanes[0].exchanges;
  assert.equal(exchange1.touchTiming!.device, padBox);
  assert.equal(exchange1.touchTiming!.session, boot1);
  assert.equal(exchange1.touchTiming!.localFrame, geometry.touch1Local);
  assert.equal(exchange1.touchTiming!.raceFrame, 40);
  assert.equal(exchange1.launchTiming!.device, blockBox);
  assert.equal(exchange1.launchTiming!.session, boot1);
  assert.equal(exchange1.launchTiming!.localFrame, geometry.launch1Local);
  assert.equal(exchange1.launchTiming!.raceFrame, 45);
  assert.match(exchange1.touchTiming!.basis, /pp1a/);
});

test('reused local frame numbers across boots resolve to distinct race frames', () => {
  const profile = syncProfile();
  const report = analyze(buildRelay(resolvedPulses(freq())).capture, profile);
  const [, exchange2] = report.lanes[0].exchanges;
  // Local 40 in boot-2 is a different sample than any boot-1 frame.
  assert.equal(exchange2.touchTiming!.session, boot2);
  assert.equal(exchange2.touchTiming!.localFrame, geometry.touch2Local);
  assert.equal(exchange2.touchTiming!.raceFrame, 90);
  const boot1Touch = report.lanes[0].exchanges[0].touchTiming!;
  assert.notEqual(boot1Touch.raceFrame, exchange2.touchTiming!.raceFrame);
});

test('a local-frame query and a race-millis query reach the same acquisition point', () => {
  const profile = syncProfile();
  const capture = buildRelay(initialPulses(freq())).capture;
  const byLocal = examine(capture, profile, relayLane, 'touch',
    { device: padBox, session: boot2, localFrame: geometry.touch2Local });
  assert.equal(byLocal.provenance!.raceFrame, 90);
  assert.equal(byLocal.timing!.raceMillis, 360);
  assert.equal(byLocal.frame, 90);
  const byMillis = examine(capture, profile, relayLane, 'touch', { raceMillis: 360, device: padBox });
  assert.equal(byMillis.timing!.session, boot2);
  assert.equal(byMillis.timing!.localFrame, geometry.touch2Local);
  assert.deepEqual(byMillis.provenance, byLocal.provenance);
});

test('observation windows follow the race clock and the published early tolerance is reused', () => {
  const profile = syncProfile();
  const report = analyze(buildRelay(initialPulses(freq())).capture, profile);
  assert.equal(profile.timing.earlyTolerance, 2);
  const states = report.lanes[0].exchanges.map(e => e.outcome);
  assert.deepEqual(states, ['matched', 'review']);
});

test('a single-sided anchor whose gap straddles the tolerance line lists both evidences for review', () => {
  const profile = syncProfile();
  const report = analyze(buildRelay(initialPulses(freq())).capture, profile);
  const [, exchange2] = report.lanes[0].exchanges;
  assert.equal(exchange2.outcome, 'review');
  assert.equal(exchange2.gapFrames, -2);
  assert.equal(exchange2.launchTiming!.anchor, 'single-sided');
  assert.ok(exchange2.gapUncertaintyFrames! > 0);
  assert.match(exchange2.reason, /单侧同步锚点/);
  assert.ok(exchange2.touch && exchange2.launch);
});

test('later consistent pulses narrow the gap band and the review conclusion changes with evidence', () => {
  const profile = syncProfile();
  const before = analyze(buildRelay(initialPulses(freq())).capture, profile);
  const after = analyze(buildRelay(resolvedPulses(freq())).capture, profile);
  const [, secondBefore] = before.lanes[0].exchanges;
  const [, secondAfter] = after.lanes[0].exchanges;
  assert.equal(secondBefore.outcome, 'review');
  assert.equal(secondAfter.outcome, 'matched');
  assert.ok(secondAfter.gapUncertaintyFrames! < secondBefore.gapUncertaintyFrames!);
  // The earlier exchange keeps pointing at its original readings.
  assert.deepEqual(before.lanes[0].exchanges[0].touchTiming,
    after.lanes[0].exchanges[0].touchTiming);
  assert.equal(after.lanes[0].exchanges[0].outcome, 'matched');
});

test('contradictory anchors retain waveform evidence but never determine an order', () => {
  const profile = syncProfile();
  const capture = buildRelay([...boot1Pulses(freq()), ...padBoot2Pulses(freq()),
    ...contradictoryBlockBoot2(freq())]).capture;
  const report = analyze(capture, profile);
  const [, exchange2] = report.lanes[0].exchanges;
  assert.equal(exchange2.outcome, 'review');
  assert.equal(exchange2.launchTiming!.anchor, 'contradictory');
  assert.match(exchange2.reason, /矛盾/);
  assert.ok(exchange2.touch && exchange2.launch);
  const clock = clockStatus(report).find(c => c.device === blockBox && c.session === boot2)!;
  assert.equal(clock.state, 'contradictory');
});

test('a channel without any sync anchor keeps its local waveform for the technician', () => {
  const profile = syncProfile();
  const capture = buildRelay([...boot1Pulses(freq()), ...padBoot2Pulses(freq())]).capture;
  const report = analyze(capture, profile);
  const [, exchange2] = report.lanes[0].exchanges;
  assert.equal(exchange2.outcome, 'missing-launch');
  const retained = report.lanes[0].unanchored!;
  assert.equal(retained.length, 1);
  assert.equal(retained[0].device, blockBox);
  assert.equal(retained[0].session, boot2);
  assert.equal(retained[0].localFrame, geometry.launch2Local);
  const local = examine(capture, profile, relayLane, 'launch',
    { device: blockBox, session: boot2, localFrame: geometry.launch2Local });
  assert.equal(local.timing!.anchor, 'unanchored');
  assert.equal(local.timing!.raceMillis, null);
});

test('an event never borrows evidence from an adjacent observation window', () => {
  const profile = syncProfile();
  const capture = buildRelay(resolvedPulses(freq())).capture;
  const report = analyze(capture, profile);
  const windows = capture.meet.lanes[0].raceWindows!;
  const bounds = windows.map(window => ({
    id: window.id,
    start: Math.round(window.startMillis * profile.frequency / 1000),
    end: Math.round(window.endMillis * profile.frequency / 1000),
  }));
  report.lanes[0].exchanges.forEach((exchange, index) => {
    const bound = bounds[index];
    for (const timing of [exchange.touchTiming, exchange.launchTiming]) {
      if (timing) {
        assert.ok(timing.raceFrame >= bound.start && timing.raceFrame < bound.end,
          bound.id + ' 引用了窗口外证据');
      }
    }
  });
  // Each exchange references distinct peaks of its own.
  const ids = report.lanes[0].exchanges.map(e => [e.touch, e.launch]);
  assert.notEqual(ids[0][0], ids[1][0]);
  assert.notEqual(ids[0][1], ids[1][1]);
});

test('waveforms cannot be stitched across a reboot boundary', () => {
  const profile = syncProfile();
  const assembled = assemble(buildRelay(resolvedPulses(freq())).capture, profile);
  const lane = assembled.lanes.find(item => item.id === relayLane)!;
  assert.ok(lane.channels.get('pad')!.breaks!.length > 0);
  // A template window centered on the first frame of a new boot is forced missing.
  const breakFrame = lane.channels.get('pad')!.breaks![0];
  const detail = examine(buildRelay(resolvedPulses(freq())).capture, profile,
    relayLane, 'touch', { raceMillis: breakFrame * 4, device: padBox });
  assert.equal(detail.state, 0); // SampleState.Missing
  assert.equal(detail.frame, breakFrame);
});

test('duplicate pulses and packet arrival order do not change the judgment', () => {
  const profile = syncProfile();
  const base = analyze(buildRelay(initialPulses(freq())).capture, profile);
  const [solo] = singleSidedBlockBoot2(freq());
  const withDuplicate = analyze(buildRelay(
    [...initialPulses(freq()), duplicatePulse(solo)]).capture, profile);
  const shuffled = analyze(buildRelay(
    [duplicatePulse(solo), ...initialPulses(freq())], [], true).capture, profile);
  assert.equal(withDuplicate.analysisHash, base.analysisHash);
  assert.equal(shuffled.analysisHash, base.analysisHash);
  assert.deepEqual(withDuplicate.counts, base.counts);
  const clock = clockStatus(withDuplicate).find(c => c.device === blockBox && c.session === boot2)!;
  assert.deepEqual(clock.duplicatePulseIds, ['bp2s-dup']);
  assert.equal(clock.distinctPulseCount, 1);
});

test('block size and memory budget never change the review result', () => {
  const profile = syncProfile();
  const capture = buildRelay(initialPulses(freq())).capture;
  const whole = analyze(capture, profile, { blockSize: 200 });
  const tiny = analyze(capture, profile, { blockSize: 7, maxWindowBytes: 400 });
  assert.equal(tiny.analysisHash, whole.analysisHash);
  assert.deepEqual(tiny.lanes[0].exchanges.map(e => e.outcome),
    whole.lanes[0].exchanges.map(e => e.outcome));
});

test('race-clock CSV exposes box, boot, local frame and uncertainty for every exchange', () => {
  const profile = syncProfile();
  const report = analyze(buildRelay(initialPulses(freq())).capture, profile);
  const lines = timelineCsv(report, relayLane).trimEnd().split('\n');
  assert.match(lines[0], /touch_box,touch_session,touch_local,launch_box,launch_session,launch_local,gap_uncertainty_millis/);
  const second = lines[2].split('","').map(cell => cell.replaceAll('"', ''));
  assert.ok(second.includes(padBox));
  assert.ok(second.includes(blockBox));
  assert.ok(second.includes(boot2));
});

test('anchored uncertainty that straddles the tolerance line stays review, a fully-early band is early', () => {
  const profile = syncProfile();
  const f = profile.frequency;
  // Touch race 90 (offset 50, local 40); launch local 8 with offset 79 -> race 87 -> gap -3.
  const pulses = [
    ...boot1Pulses(f),
    ...padBoot2Pulses(f),
    { id: 'w1', device: blockBox, session: boot2, localFrame: 20, raceMillis: (20 + 79) * 4, errorMillis: 16 },
    { id: 'w2', device: blockBox, session: boot2, localFrame: 50, raceMillis: (50 + 79) * 4, errorMillis: 16 },
  ];
  const wide = structuredClone(buildRelay([]).capture);
  wide.pulses = pulses;
  const wideReport = analyze(parseCapture(wide, profile), profile);
  const wideExchange = wideReport.lanes[0].exchanges[1];
  assert.equal(wideExchange.gapFrames, -3);
  assert.equal(wideExchange.outcome, 'review');
  assert.match(wideExchange.reason, /跨过提前容差线/);
  assert.ok(wideExchange.touch && wideExchange.launch);

  const tight = structuredClone(wide);
  tight.pulses = tight.pulses!.map(pulse => ({ ...pulse, errorMillis: 0 }));
  const tightReport = analyze(parseCapture(tight, profile), profile);
  const tightExchange = tightReport.lanes[0].exchanges[1];
  assert.equal(tightExchange.gapUncertaintyFrames, 0);
  assert.equal(tightExchange.outcome, 'early');
});

test('capture validation rejects malformed race-clock inputs', () => {
  const profile = syncProfile();
  const good = buildRelay(initialPulses(freq())).capture;
  assert.throws(() => parseCapture({
    ...good, meet: { ...good.meet, timebase: 'bogus' },
  }, profile), /timebase/);
  assert.throws(() => parseCapture({ ...good, devices: undefined }, profile), /devices/);
  const badDevice = structuredClone(good);
  badDevice.packets[0] = { ...badDevice.packets[0], device: 'ghost-box' };
  assert.throws(() => parseCapture(badDevice, profile), /未登记采集盒/);
  const channelMismatch = structuredClone(good);
  channelMismatch.packets[0] = { ...channelMismatch.packets[0], samples: { block: [1] } };
  assert.throws(() => parseCapture(channelMismatch, profile), /不属于采集盒/);
  const pulseWithoutSession = structuredClone(good);
  pulseWithoutSession.pulses = [
    ...pulseWithoutSession.pulses!,
    { id: 'x', device: blockBox, session: 'boot-9', localFrame: 1, raceMillis: 4, errorMillis: 4 },
  ];
  assert.throws(() => parseCapture(pulseWithoutSession, profile), /没有数据包/);
  // Legacy captures cannot smuggle in device or pulse fields.
  const legacy = syntheticMeet(synthProfile()).capture;
  assert.throws(() => parseCapture({ ...legacy, pulses: [] }, synthProfile()), /旧式同钟/);
});

test('analyzing the same old capture twice yields stable frame references and hashes', () => {
  const profile = synthProfile();
  const { capture } = syntheticMeet(profile);
  const first = analyze(capture, profile);
  const second = analyze(capture, profile, { blockSize: 31 });
  assert.equal(first.analysisHash, second.analysisHash);
  assert.equal(first.captureHash, second.captureHash);
  assert.deepEqual(
    first.lanes.flatMap(lane => lane.exchanges.map(e => e.gapFrames)),
    second.lanes.flatMap(lane => lane.exchanges.map(e => e.gapFrames)),
  );
});
