'use client';

import { useEffect, useState } from 'react';

import { ELEVATIONS, INTERVALS, type Elevation, type RadarFrame } from '@/lib/siata';
import {
  MOVEMENT_WINDOW,
  analyzeFrameUrl,
  buildSummarySentence,
  computeDisplacement,
  corroborateFrame,
  type Corroboration,
  type Displacement,
} from '@/lib/radar-summary';

interface Props {
  frames: RadarFrame[];
  bounds: [[number, number], [number, number]];
  frameIndex: number;
}

/** Evita decodificar en cada paso del slider o del play. */
const DEBOUNCE_MS = 180;

/** `radar/05/20261110/202611100346.png` -> `05` */
const FRAME_PATH_ELEVATION = /^radar\/([A-Za-z0-9]+)\//;

/**
 * Barrido del frame. El dashboard no lo pasa como prop y la ruta del PNG ya lo
 * dice, así que no hay que duplicar el estado ni tocar el contenedor.
 */
function elevationOf(frame: RadarFrame | null): Elevation | null {
  if (!frame) return null;
  const value = FRAME_PATH_ELEVATION.exec(frame.path)?.[1];
  return value && value in ELEVATIONS ? (value as Elevation) : null;
}

/**
 * Ventana del listado, deducida del rango de frames ya cargado.
 *
 * Solo se usa para pedir el listado del barrido de control: elegimos el frame
 * por cercanía en tiempo, así que una ventana más amplia (la siguiente de
 * `INTERVALS`) no cambia qué frame se compara.
 */
function windowIntervalHours(frames: RadarFrame[]): number {
  const first = frames[0];
  const last = frames[frames.length - 1];
  if (!first || !last) return INTERVALS[INTERVALS.length - 1];
  const spanHours = (last.time - first.time) / 3_600_000;
  return INTERVALS.find((hours) => hours >= spanHours) ?? INTERVALS[INTERVALS.length - 1];
}

/**
 * Resumen en una línea de lo que muestra el radar.
 *
 * Recalcula cuando cambia el frame o el snapshot. La decodificación es
 * client-side (canvas) y se cachea por URL, así que reproducir la animación
 * no vuelve a pagar el costo de análisis.
 */
export default function RadarSummary({ frames, bounds, frameIndex }: Props) {
  const [text, setText] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  const safeIndex = frames.length > 0 ? Math.min(Math.max(frameIndex, 0), frames.length - 1) : -1;
  const current = safeIndex >= 0 ? frames[safeIndex] : null;
  const isLatest = safeIndex === frames.length - 1;

  useEffect(() => {
    if (!current) {
      setText(null);
      setFailed(false);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const elevation = elevationOf(current);

          // Análisis del frame mostrado y corroboración contra el barrido
          // pareja: son independientes, así que van en paralelo.
          const [analysis, corroboration] = await Promise.all([
            analyzeFrameUrl(current.url, bounds, { signal: controller.signal }),
            elevation
              ? corroborateFrame({
                  shownUrl: current.url,
                  shownBounds: bounds,
                  shownTime: current.time,
                  elevation,
                  interval: windowIntervalHours(frames),
                  signal: controller.signal,
                })
              : Promise.resolve<Corroboration | null>(null),
          ]);

          // Desplazamiento: primer vs último frame de la ventana reciente.
          // Es independiente del frame que el usuario esté mirando.
          let movement: Displacement | null = null;
          const windowFrames = frames.slice(-MOVEMENT_WINDOW);
          const first = windowFrames[0];
          const last = windowFrames[windowFrames.length - 1];
          if (windowFrames.length >= 2 && first && last && first.time !== last.time) {
            const [firstAnalysis, lastAnalysis] = await Promise.all([
              analyzeFrameUrl(first.url, bounds, { signal: controller.signal }),
              analyzeFrameUrl(last.url, bounds, { signal: controller.signal }),
            ]);
            movement = computeDisplacement(firstAnalysis, lastAnalysis, first.time, last.time);
          }

          if (cancelled) return;
          setText(
            buildSummarySentence({
              current: analysis,
              label: current.label,
              isLatest,
              movement,
              elevationLabel: elevation ? ELEVATIONS[elevation].label : undefined,
              corroboration,
            }),
          );
          setFailed(false);
        } catch {
          if (cancelled || controller.signal.aborted) return;
          setText(null);
          setFailed(true);
        }
      })();
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [current, bounds, frames, isLatest]);

  if (!current) return null;

  const body = text ?? (failed ? 'No se pudo resumir este barrido.' : 'Analizando el barrido…');

  return (
    <p className="summary" data-state={failed ? 'error' : text ? 'ready' : 'pending'} aria-live="polite">
      {body}
    </p>
  );
}
