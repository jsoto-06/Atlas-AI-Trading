# Informe Consolidado — Atlas AI Trading en Kraken Futures

> **Actualizado:** 2026-12-04. Cifras contrastadas con PostgreSQL y con los fills de Kraken.
> Hasta esta fecha, este archivo era la concatenación de `AUDITORIA_FORENSE_FALLOS_ESTRATEGIA.md`,
> `AUDITORIA_DRAWDOWN_BOOTSTRAP_FASE2.md` y una versión antigua (26-nov) de `INFORME_SEGUIMIENTO_COOLDOWN_15M.md`.
> Esos documentos siguen disponibles por separado; este archivo pasa a ser el índice y resumen verificado.

## 1. Cronología

| Fecha (UTC) | Hito | Informe |
|---|---|---|
| 19–20 nov | Primera prueba en paper: 47 trades, −3.91%. **Datos ya no presentes en la base de datos** (el capital se reinició) | [`INFORME_RENDIMIENTO_ATLAS_KRAKEN.md`](INFORME_RENDIMIENTO_ATLAS_KRAKEN.md) |
| 20-nov 20:39 | Inicio de `PHASE_1_BASELINE` con $1,000 | — |
| 21-nov | Primeras 24 h: 12 trades, +7.01% realizado. Concluía «listo para real» (**superado**) | [`INFORME_FINAL_24H_KRAKEN.md`](INFORME_FINAL_24H_KRAKEN.md) |
| 23-nov | 22 trades, profit factor 1.39. Concluía «ventaja estadística» (**superado**) | [`AUDITORIA_CUANTITATIVA_KRAKEN.md`](AUDITORIA_CUANTITATIVA_KRAKEN.md) |
| 25-nov | 51 trades: profit factor neto 0.84, esperanza negativa, las comisiones se comen el bruto | [`AUDITORIA_FORENSE_FALLOS_ESTRATEGIA.md`](AUDITORIA_FORENSE_FALLOS_ESTRATEGIA.md) |
| 25-nov 07:37 | Fin de la Fase 1: 52 trades, −$51.80 | [`INFORME_SEGUIMIENTO_KRAKEN_24H.md`](INFORME_SEGUIMIENTO_KRAKEN_24H.md) |
| 26-nov | Inicio de `PHASE_2_COOLDOWN_15M`; corrección del falso drawdown del 6.81% | [`AUDITORIA_DRAWDOWN_BOOTSTRAP_FASE2.md`](AUDITORIA_DRAWDOWN_BOOTSTRAP_FASE2.md) |
| 28-nov 16:07 | Fin de la Fase 2 (10 posiciones, +$9.04) y, en el mismo minuto, **inicio de la cohorte con dinero real** | [`INFORME_SEGUIMIENTO_COOLDOWN_15M.md`](INFORME_SEGUIMIENTO_COOLDOWN_15M.md) |
| 3-dic 20:15 | Cohorte real pausada tras 20 trades (evaluación de Kelly no viable) | [`INFORME_COHORTE_REAL_KRAKEN_20USD.md`](INFORME_COHORTE_REAL_KRAKEN_20USD.md) |

## 2. Resultados verificados por cohorte

Una posición cuenta como un trade (las salidas parciales se suman a su posición).

| Cohorte | Modo | Posiciones | Win rate | Profit factor neto | Bruto | Comisiones | Neto |
|---|---|---|---|---|---|---|---|
| `PHASE_1_BASELINE` | paper | 52 | 30.8% | 0.82 | +$10.75 | $62.54 (0.100% del nocional) | **−$51.80** |
| `PHASE_2_COOLDOWN_15M` | paper | 10 | 50.0% | 1.86 | +$12.84 | $3.80 (0.054%) | **+$9.04** |
| `LIVE_KRAKEN_20USD` | **real** | 20 | 30.0% | 0.73 | −$0.10 | ≈$0.10 (≈0.067%) | **−$0.20** (Kraken) |

Notas:
- Fase 1: máximo de $1,098.00 en el trade #23 y drawdown máximo del −13.64%. Tres operaciones superaron el tope del 2% de riesgo por trade (#22 −2.52%, #46 −2.46%, #41 −2.16%).
- Fase 2: los informes de entonces daban un 64.71% de win rate porque contaban las parciales. La muestra (10) es demasiado pequeña para sacar conclusiones.
- Real: la base de datos registraba −$0.144; Kraken, −$0.200. La diferencia venía de registrar los SL/TP nativos con el precio del ciclo en lugar del precio del fill (corregido el 2026-12-04).

## 3. Conclusiones vigentes

1. **No hay evidencia de ventaja estadística.** Las únicas cohortes con muestra razonable (Fase 1 en paper y la cohorte real) tienen profit factor neto inferior a 1. Las conclusiones positivas de los informes del 21 y 23 de noviembre se basaban en 12 y 22 trades y no se sostuvieron.
2. **Las comisiones y la forma de salir importan más que la señal.** En la Fase 1 las comisiones (0.10%) superaron 6 veces el bruto. En real, todo el beneficio vino de los 3 TP maker; el time-stop de 90 min a mercado fue la mayor fuente de pérdida evitable.
3. **La infraestructura tenía fallos de protección en real** (posición sin SL durante 30 h, falsas alertas `UNPROTECTED`, SL de breakeven sólo en memoria, apalancamiento no fijado). Están corregidos en la rama `fix/critical-protection-capital`, pendiente de despliegue.

## 4. Advertencias sobre los informes anteriores

Cada informe lleva al principio una nota de revisión del 2026-12-04 con sus correcciones concretas. En resumen:
- Los veredictos «listo para real» y «ventaja estadística» están superados.
- Los motivos de cierre que aparecen en los informes de la Fase 1 son interpretaciones del autor: en la base de datos todos figuran como `NORMAL_CLOSE`.
- La afirmación «sin intervenciones» no es aplicable a la Fase 2, que tuvo un cierre manual, una reconstrucción del contenedor y dos reactivaciones manuales.
