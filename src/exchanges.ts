import type { Interval, Profile, Window } from './contracts.js';
import { toMillis } from './contracts.js';
import type { Peak, PeakClock } from './events.js';
import type { AnchorState } from './timing.js';

export type Outcome = 'matched' | 'early' | 'review' | 'missing-touch' | 'missing-launch';

export interface TimingEvidence {
  device: string;
  session: string;
  localFrame: number;
  raceFrame: number;
  raceMillis: number;
  anchor: AnchorState;
  uncertaintyFrames: number;
  uncertaintyMillis: number;
  basis: string;
}

export interface Exchange {
  window: string;
  touch: string | null;
  launch: string | null;
  gapFrames: number | null;
  gapMillis: number | null;
  outcome: Outcome;
  reason: string;
  touchTiming?: TimingEvidence;
  launchTiming?: TimingEvidence;
  gapUncertaintyFrames?: number;
  gapUncertaintyMillis?: number;
}

interface EvidencePair {
  touchIndex: number;
  launchIndex: number;
  score: number;
}

function inWindow(peak: Peak, window: Interval): boolean {
  return window.start <= peak.center && peak.center < window.end;
}

function lowerBound(peaks: Peak[], value: number): number {
  let start = 0;
  let end = peaks.length;
  while (start < end) {
    const center = start + ((end - start) >> 1);
    if (peaks[center].center < value) {
      start = center + 1;
    } else {
      end = center;
    }
  }
  return start;
}

function windowPeers(touches: Peak[], launches: Peak[], window: Window,
                     timing: Profile['timing']): EvidencePair[] {
  const pairs: EvidencePair[] = [];
  for (let i = lowerBound(touches, window.start); i < touches.length && inWindow(touches[i], window); i++) {
    const touch = touches[i];
    const first = Math.max(window.start, touch.center + timing.minimumGap);
    const last = Math.min(window.end - 1, touch.center + timing.maximumGap);
    for (let j = lowerBound(launches, first); j < launches.length && launches[j].center <= last; j++) {
      const launch = launches[j];
      const clipped = Number(touch.boundary !== 'threshold') + Number(launch.boundary !== 'threshold');
      const distance = Math.abs(launch.center - touch.center - timing.preferredGap);
      pairs.push({
        touchIndex: i,
        launchIndex: j,
        score: touch.score + launch.score + 0.1 * (touch.coverage + launch.coverage)
          - 0.25 * clipped - 0.2 * distance / Math.max(1, timing.maximumGap - timing.minimumGap),
      });
      if (pairs.length > 10000) {
        throw new RangeError('交接窗口候选过多，请收窄窗口或提高事件阈值');
      }
    }
  }
  return pairs;
}

function choose(options: EvidencePair[]): EvidencePair | null {
  let best: EvidencePair | null = null;
  for (const option of options) {
    if (best === null || option.score > best.score + 1e-12) {
      best = option;
    }
  }
  return best;
}

function bestInWindow(events: Peak[], window: Window): Peak | null {
  let best: Peak | null = null;
  for (let i = lowerBound(events, window.start); i < events.length && inWindow(events[i], window); i++) {
    const event = events[i];
    if (!best || event.score > best.score || (event.score === best.score && event.coverage > best.coverage)) {
      best = event;
    }
  }
  return best;
}

function unmatched(window: Window, touches: Peak[], launches: Peak[],
                   clocks: Map<string, PeakClock> | null): Exchange {
  const touch = bestInWindow(touches, window);
  const launch = bestInWindow(launches, window);
  const base: Exchange = {
    window: window.id,
    touch: touch?.id ?? null,
    launch: launch?.id ?? null,
    gapFrames: null,
    gapMillis: null,
    outcome: 'review',
    reason: '窗口内候选无法在规定间隔内形成可信的交接配对',
  };
  if (!touch && !launch) {
    base.outcome = 'missing-touch';
    base.reason = '窗口内未检测到触板候选';
    base.launch = null;
  } else if (!touch) {
    base.outcome = 'missing-touch';
    base.reason = '窗口内未检测到触板候选';
  } else if (!launch) {
    base.outcome = 'missing-launch';
    base.reason = '窗口内未检测到离台候选';
  }
  if (clocks) {
    attachTiming(base, touch ?? null, launch ?? null, clocks);
  }
  return base;
}

function evidenceFor(peak: Peak, clocks: Map<string, PeakClock>): TimingEvidence {
  const clock = clocks.get(peak.id);
  if (!clock || clock.placement === null) {
    throw new Error('事件 ' + peak.id + ' 缺少比赛时钟定位');
  }
  const placement = clock.placement;
  return {
    device: clock.device,
    session: clock.session,
    localFrame: clock.localFrame,
    raceFrame: placement.raceFrame,
    raceMillis: placement.raceMillis,
    anchor: placement.state,
    uncertaintyFrames: placement.uncertaintyFrames,
    uncertaintyMillis: placement.uncertaintyMillis,
    basis: clock.basis,
  };
}

function attachTiming(exchange: Exchange, touch: Peak | null, launch: Peak | null,
                      clocks: Map<string, PeakClock>): void {
  if (touch) {
    exchange.touchTiming = evidenceFor(touch, clocks);
  }
  if (launch) {
    exchange.launchTiming = evidenceFor(launch, clocks);
  }
  if (exchange.touchTiming && exchange.launchTiming) {
    exchange.gapUncertaintyFrames = exchange.touchTiming.uncertaintyFrames
      + exchange.launchTiming.uncertaintyFrames;
    exchange.gapUncertaintyMillis = exchange.touchTiming.uncertaintyMillis
      + exchange.launchTiming.uncertaintyMillis;
  }
}

function matched(window: Window, touch: Peak, launch: Peak, profile: Profile,
                 clocks: Map<string, PeakClock> | null): Exchange {
  const gapFrames = launch.center - touch.center;
  let outcome: Outcome = 'matched';
  let reason = '触板与离台形成可比较的交接证据';
  const exchange: Exchange = {
    window: window.id,
    touch: touch.id,
    launch: launch.id,
    gapFrames,
    gapMillis: toMillis(gapFrames, profile.frequency),
    outcome,
    reason,
  };
  if (touch.boundary !== 'threshold' || launch.boundary !== 'threshold') {
    outcome = 'review';
    reason = '至少一个事件在采样中断或重启边界被截断';
  } else if (!clocks) {
    if (gapFrames < -profile.timing.earlyTolerance) {
      outcome = 'early';
      reason = '估计离台时间早于触板，且超过分析容差';
    }
  } else {
    attachTiming(exchange, touch, launch, clocks);
    const touchAnchor = exchange.touchTiming!.anchor;
    const launchAnchor = exchange.launchTiming!.anchor;
    const tolerance = profile.timing.earlyTolerance;
    const uncertainty = exchange.gapUncertaintyFrames!;
    // The true gap lies within [gap - u, gap + u]. A reading is "early" only
    // when it is more negative than -tolerance.
    const earliestGap = gapFrames - uncertainty;
    const latestGap = gapFrames + uncertainty;
    if (touchAnchor !== 'anchored' || launchAnchor !== 'anchored') {
      outcome = 'review';
      const states = new Set([touchAnchor, launchAnchor]);
      if (states.has('unanchored')) {
        reason = '存在没有同步锚点的开机段，无法换算比赛时刻，波形证据保留待人工核对';
      } else if (states.has('contradictory')) {
        reason = '同步锚点彼此矛盾，不能据此给出确定顺序，波形证据保留待人工核对';
      } else {
        reason = '只有单侧同步锚点，跨采集盒时差待核，两条波形证据均保留';
      }
    } else if (earliestGap < -tolerance && latestGap < -tolerance) {
      // The whole band is beyond the line: deterministically early.
      outcome = 'early';
      reason = '计及同步误差后离台仍早于触板，且超过提前容差';
    } else if (earliestGap < -tolerance) {
      // Part of the band is early and part is inside tolerance.
      outcome = 'review';
      reason = '时差带跨过提前容差线，两条证据已列出，需人工核对同步脉冲';
    }
  }
  exchange.outcome = outcome;
  exchange.reason = reason;
  return exchange;
}

export function assignExchanges(windows: Window[], touches: Peak[], launches: Peak[], profile: Profile,
                                clocks?: Map<string, PeakClock>): Exchange[] {
  const groups = windows.map(window => windowPeers(touches, launches, window, profile.timing));
  const selected = groups.map(choose);
  return windows.map((window, index) => {
    const pair = selected[index];
    return pair
      ? matched(window, touches[pair.touchIndex], launches[pair.launchIndex], profile, clocks ?? null)
      : unmatched(window, touches, launches, clocks ?? null);
  });
}
