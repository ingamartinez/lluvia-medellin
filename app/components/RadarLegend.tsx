'use client';

import {
  REFLECTIVITY_GRADIENT,
  REFLECTIVITY_STOPS,
  REFLECTIVITY_TICKS,
} from '@/lib/radar-scale';
import type { Source } from '@/lib/siata';

/**
 * Leyenda de reflectividad del radar.
 *
 * La barra se construye desde `REFLECTIVITY_STOPS` (no hay un gradiente
 * duplicado en CSS) y es puramente informativa: `pointer-events: none` para
 * que el mapa siga arrastrándose por debajo.
 *
 * Con `source === 'goes'` NO se dibuja la rampa: una imagen infrarroja no es
 * reflectividad, y rotularla en dBZ sería un dato falso. En su lugar va una
 * nota de una línea en el mismo panel.
 */
export default function RadarLegend({ source }: { source: Source }) {
  if (source === 'goes') {
    return (
      <div className="legend legend-ir">
        <p className="legend-ir-text">
          IR: tonos fríos = nubes altas (proxy de precipitación). No es reflectividad de radar.
        </p>
      </div>
    );
  }

  const range = `${REFLECTIVITY_STOPS[0].dbz}–${REFLECTIVITY_STOPS[REFLECTIVITY_STOPS.length - 1].dbz} dBZ`;
  const description = `Escala de reflectividad aproximada, de ${range}: azul para eco débil, verde intermedio, amarillo y rojo para núcleos intensos.`;

  return (
    <div className="legend">
      <div className="legend-head">
        <span className="legend-title">Reflectividad (dBZ)</span>
        <span className="legend-note">aproximado</span>
      </div>

      <div
        className="legend-bar"
        role="img"
        aria-label={description}
        style={{ backgroundImage: REFLECTIVITY_GRADIENT }}
      />

      <div className="legend-ticks" aria-hidden>
        {REFLECTIVITY_TICKS.map((tick) => (
          <span
            key={tick.dbz}
            className="legend-tick"
            data-align={tick.align}
            data-minor={tick.minor ? 'true' : 'false'}
            style={{ left: `${tick.leftPct}%` }}
          >
            {tick.dbz}
          </span>
        ))}
      </div>
    </div>
  );
}
