# Informe de la Cohorte Real `LIVE_KRAKEN_20USD` (Kraken Futures, dinero real)

> **Fecha:** 2026-12-04
> **Periodo:** 2026-11-28 16:07 UTC (inicio de la cohorte) — 2026-12-03 20:15 UTC (último fill; cohorte en `PAUSED`)
> **Contrato:** `PF_XBTUSD` (lineal, tamaño en BTC; mínimo 0.0001 BTC)
> **Fuentes:** fills y estado de cuenta de Kraken (sólo consultas GET), tablas `trades`, `positions`, `experiment_cohorts` y `audit_logs` de PostgreSQL (sólo SELECT).
> **Estado:** cohorte `PAUSED` por `KELLY_EVALUATION_READY_20_TRADES` desde el 2026-12-03 20:15 UTC. Sin posiciones ni órdenes abiertas en Kraken.

---

## 1. Resumen

| Métrica | Kraken (fuente de verdad) | Base de datos (`trades`) |
|---|---|---|
| Capital inicial de la cohorte | $20.2472 | $20.2472 |
| Equity actual | **$20.0472** | $20.1033 |
| PnL neto | **−$0.2000 (−0.99%)** | −$0.1439 |
| PnL bruto | −$0.103 | −$0.056 |
| Comisiones | ≈$0.097 (estimadas por tipo de fill) | $0.088 |
| Operaciones (ida y vuelta) | 20 | 20 filas / 19 posiciones |
| Ganadoras | 6 (30%) | 6 (30%) |
| Profit factor neto | **0.73** | 0.77 |
| Ganancia media / pérdida media | +$0.091 / −$0.053 (payoff 1.71) | payoff 1.87 |
| Esperanza por trade | **≈ −$0.010** (−0.14% del nocional) | — |

- **La base de datos infravalora la pérdida en $0.056 (28%).** Los cierres ejecutados por el exchange (SL/TP nativos) se registraban con el precio de mercado del ciclo y no con el del fill. Por ejemplo, el TP del trade de la posición 78 se ejecutó a $54,354 y se registró a $54,033 (+$0.032 de beneficio ficticio). Recalculado con la nueva contabilidad basada en fills (2026-12-04), el total es **−$0.1996**, frente a −$0.2000 en Kraken.
- Con payoff 1.71, el win rate mínimo para no perder es del 37%. El observado es del 30%. El propio informe Kelly del sistema dio una fracción de Kelly de −0.073 (no viable).
- Una muestra de 20 operaciones no permite conclusiones estadísticas en ningún sentido. Lo que sí muestra es en qué parte del proceso se pierde el dinero (sección 3).

## 2. Ejecución: maker vs taker (verificado en `/fills`)

| Pata | Maker | Taker |
|---|---|---|
| Entradas | 19 | 1 (operación de prueba `live_smoke`) |
| Salidas | 3 (los 3 Take Profit) | 17 |

- Proporción maker del nocional total: 55.9% ($291.33 negociados). Coste medio estimado ≈0.033% por lado (≈0.067% ida y vuelta).
- Las entradas Post-Only funcionan. Las salidas son casi siempre taker porque las hacen el SL nativo (stop) o el bot a mercado.

## 3. Resultado por tipo de salida (PnL neto con los fills reales)

| Tipo de salida | Operaciones | Neto | Comentario |
|---|---|---|---|
| Take Profit nativo (maker) | 3 | **+$0.528** | Todo el beneficio de la cohorte |
| Stop Loss nativo (taker) | 3 | −$0.312 | |
| Time-stop 90 min (bot, a mercado) | 8 | **−$0.226** | Todas a los 91 min; 7 de 8 en pérdida. El intento de cierre maker falla y acaba a mercado |
| Stop de software a breakeven (bot, a mercado) | 4 | −$0.004 | SL movido a breakeven sólo en memoria: lo ejecuta el bot, no el exchange |
| Posición 64 sin protección | 1 | **−$0.179** | Ver sección 4 |
| Operación de prueba (`live_smoke`) | 1 | −$0.006 | Entrada y salida taker |
| **Total** | **20** | **−$0.200** | |

## 4. Incidencias de protección

1. **Posición 64: abierta unas 30 horas sin Stop Loss.** El 2026-11-29 a las 10:20:35.8 UTC la orden Post-Only de entrada se ejecutó. A las 10:20:37 el bot la dio por «no ejecutada y cancelada» y no colocó SL ni TP. La base de datos la marcaba como `PROTECTED` con `stop_loss = NULL`. Se cerró el 2026-11-30 a las 16:20 con **−$0.179**, la mayor pérdida de la cohorte. Corregido el 2026-12-04: se vuelve a revisar `/fills` después de cada cancelación, y el motor coloca protección de emergencia en cualquier posición sin stop.
2. **1,910 alertas `UNPROTECTED` falsas.** La validación buscaba las órdenes SL/TP por `cliOrdId` usando el `order_id` de Kraken, y no las encontraba. Las órdenes sí existían: hay 3 fills `sl_` y 3 fills `tp_`. Corregido el 2026-12-04 (verificación contra `/openorders`).
3. **SL de breakeven/trailing sólo en memoria.** El stop del exchange se quedaba en el nivel inicial. Corregido el 2026-12-04: el stop se reemplaza en Kraken colocando el nuevo antes de cancelar el anterior.
4. **Apalancamiento:** Kraken no tenía `leveragepreferences` para `PF_XBTUSD` (margen cruzado). Con ≈$5 de nocional sobre $20 el riesgo era bajo, pero el 10x supuesto por el bot no se aplicaba. Corregido el 2026-12-04.

## 5. Contexto: cómo se llegó a operar en real

| Fase | Muestra | Win rate (por posición) | Profit factor neto | Neto |
|---|---|---|---|---|
| `PHASE_1_BASELINE` (paper) | 52 posiciones | 30.8% | 0.82 | −$51.80 sobre $1,000 |
| `PHASE_2_COOLDOWN_15M` (paper) | 10 posiciones | 50% | 1.86 | +$9.04 sobre $948.20 |
| `LIVE_KRAKEN_20USD` (real) | 20 posiciones | 30% | 0.73 | −$0.20 sobre $20.25 |

- La Fase 2 se cerró y la cohorte real empezó **en el mismo minuto** (2026-11-28 16:07 UTC). Los informes de entonces presentaban la Fase 2 con un 64.71% de win rate (17 filas contando las parciales) y una muestra «17/20» para Kelly. En realidad eran 10 posiciones con un 50% de acierto. No hay ningún documento que justifique el paso a real.
- Las fases no son comparables entre sí: en real las entradas son maker y el tamaño es mínimo (0.0001–0.0002 BTC). La Fase 2 ya incluía el time-stop, el ladder y el filtro HTF.

## 6. Recomendaciones

1. **Mantener la cohorte en `PAUSED`** y no aprobar la transición a Kelly: la esperanza observada es negativa.
2. **Revisar el time-stop de 90 min:** es la mayor fuente de pérdida evitable (8 de 20 operaciones, 7 en pérdida). Validarlo antes con el backtester corregido, que ya simula el time-stop y el breakeven.
3. **Desplegar las correcciones del 2026-12-04** (rama `fix/critical-protection-capital`) antes de cualquier reactivación.
4. **Ajustar la equity de la cohorte en la base de datos** a la de Kraken (−$0.0561): mientras no se haga, la nueva comprobación de capital bloqueará las entradas.
5. Definir por escrito el criterio para volver a real (muestra mínima por posición, profit factor y win rate en paper con la nueva contabilidad) y documentar la decisión.
