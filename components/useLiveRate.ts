import { useEffect, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { rpcContract } from '../server.js';
import type { LiveRateSnapshot } from '../live-rate.js';

const POLL_MS = 1_000;

function formatRateNumber(tokensPerSecond: number): string {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond < 0.05) return '0';
  if (tokensPerSecond < 10) return tokensPerSecond.toFixed(1);
  return String(Math.round(tokensPerSecond));
}

export function formatLiveRate(tokensPerSecond: number): string {
  return `${formatRateNumber(tokensPerSecond)} tok/s`;
}

/**
 * Polls the estimated output token rate so the pace rows can place each
 * subscription provider's live speed beside its remaining allowance. Hovering
 * swaps the rate for that provider's observed minute average.
 */
export function useLiveRate(): { snapshot: LiveRateSnapshot | null; failed: boolean } {
  const rpc = useRpc<typeof rpcContract>();
  const [snapshot, setSnapshot] = useState<LiveRateSnapshot | null>(null);
  const [failed, setFailed] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    const read = () => {
      if (inFlight.current || document.visibilityState === 'hidden') return;
      inFlight.current = true;
      try {
        rpc.call('getLiveRate', {})
          .then(result => {
            if (!alive.current) return;
            setSnapshot(result as LiveRateSnapshot);
            setFailed(false);
          })
          .catch(() => {
            if (!alive.current) return;
            setSnapshot(null);
            setFailed(true);
          })
          .finally(() => { inFlight.current = false; });
      } catch {
        inFlight.current = false;
        if (alive.current) {
          setSnapshot(null);
          setFailed(true);
        }
      }
    };

    read();
    const timer = window.setInterval(read, POLL_MS);
    // Returning to a window should show a current reading without waiting for
    // the next tick; a hidden window does no polling.
    document.addEventListener('visibilitychange', read);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [rpc]);

  return { snapshot, failed };
}
