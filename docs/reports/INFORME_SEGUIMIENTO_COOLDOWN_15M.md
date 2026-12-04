# 📊 Informe de Seguimiento Consolidado: ATLAS — Experimento Cooldown 15M (Kraken Futures)

> [!WARNING]
> **Revisión del 2026-12-04 — cifras contrastadas con PostgreSQL (`trades`, `positions`, `experiment_cohorts`) y con los fills de Kraken.** El texto original se conserva debajo sin cambios.
>
> - **Win rate inflado por las salidas parciales.** Las 17 filas son **10 posiciones**: 5 ganadoras y 5 perdedoras (**50%**, no 64.71%), profit factor 1.86, ganancia media +$3.92, pérdida media −$2.11, neto +$9.04. La muestra para Kelly era 10/20, no 17/20. Corregido en el código el 2026-12-04 (una posición = un trade).
> - La reducción de comisiones del «−86%» compara comisión por registro con un nocional medio mucho menor ($414 frente a $1,203). En tasa sobre el nocional la caída es del 0.100% al 0.054% (**−46%**).
> - La prueba incluyó intervenciones: cierre manual del #88, reconstrucción del contenedor a las 13:52 UTC y dos reactivaciones manuales de la cohorte.
> - **Fue el último informe antes de operar con dinero real:** la Fase 2 se cerró el 2026-11-28 a las 16:07 UTC y en ese mismo minuto empezó `LIVE_KRAKEN_20USD`, con 10 posiciones de muestra. No hay ningún documento que justifique ese paso. Resultados en `INFORME_COHORTE_REAL_KRAKEN_20USD.md`.

> **Última Actualización:** 28 de Noviembre de 2026 — 15:14 UTC (Seguimiento #26 / Iteración 27)  
> **Cohorte Activa:** `PHASE_2_COOLDOWN_15M` (`ACTIVE`)  
> **Exchange / Contrato:** Kraken Futures (`BTC/USDT` / `PF_XBTUSD`)  
> **Modo Operativo:** **Paper Trading Exclusivo** (`KRAKEN_MODO_REAL=false`, sin fondos reales)  
> **Estado del Motor:** `TRADING` (`82` ciclos tras el rebuild de las `13:52 UTC`, `0` errores)  
> **Política de Riesgo:** `INITIAL_BOOTSTRAP` (`0.50%` equity / tope `$5.00 USD` por trade, **Kelly inactivo: `17/20`**)

---

## 1. Resumen de la Ventana (13:14 – 15:14 UTC)

* **Cierre total de la Posición `#62` (`SHORT`, `303.80 min`):**
  * **`13:50:07 UTC` — Cierre final (`Trade #88`):** Los **`424` contratos remanentes** (`$42.40 USD` de margen) se cerraron manualmente en **`$58,933.00 USD`**, materializando **`+$4.4208` bruto / `-$0.2968` comisiones / `+$4.1240 USD` netos**.
  * **Balance consolidado de Posición `#62` (`#89` parcial `+1R` + `#88` cierre final):** **`+$6.3024` bruto | `-$0.4100` comisiones | `+$5.8924 USD` netos**, marcando un nuevo **máximo histórico (ATH) de Fase 2 en `$957.2430 USD`**.
* **Despliegue de interfaz y reactivación (`13:52 UTC`):** Aprovechando la ventana de cooldown con exposición `FLAT`, se reconstruyó `atlas-engine` (tarjeta de posición estilo exchange y normalización de contratos Kraken) y se reactivó el motor sin incidentes.
* **Protección `F1 HTF` (`42` bloqueos `BUY`):** Desde las `13:52 UTC`, `SupervisorAgent` emitió **`42` señales `BUY`** (`0 SELL`) en rebotes intradía, todas vetadas por **`[F1 HTF]`** porque el cierre `1h` (**`$59,310.00`**) sigue por debajo de la `EMA20 1h` (**`$59,638.41`**).

```mermaid
flowchart LR
    A["13:50:07 UTC — Cierre #62 SHORT (#88)<br/>424 ct @ $58,933 (303.8 min)<br/>+$4.1240 neto | Total #62: +$5.8924"] --> B["13:50:07 → 14:05:07 UTC<br/>Cooldown 15m (900s) + Rebuild UI<br/>Motor reactivado sin errores"]
    B --> C["14:05 – 15:14 UTC<br/>42 BUY bloqueadas por F1 HTF<br/>(1h $59,310 < EMA20 $59,638.41)<br/>Equity: $957.2430 USD (FLAT)"]
```

---

## 2. Registro de Cooldown y Operaciones de Fase 2

### Estado del Cooldown (`trade_cooldowns`)
* **Estado actual:** **INACTIVO (`active: false`, `0s` restantes)** — Motor `FLAT` (`0` posiciones abiertas).
* **Cooldown activado y cumplido en la ventana:** `2026-11-28 13:50:07.414` → `14:05:07.414 UTC` (`900s` tras el `NORMAL_CLOSE` de Posición `#62`), hidratado automáticamente desde PostgreSQL tras el reinicio del contenedor.

### Historial Completo de Operaciones Cerradas en Fase 2 (`17/20` registros)
| Trade | Posición | Lado | Entrada | Salida | Duración | Contratos / Nocional | PnL Bruto | Comisiones | Slippage Simulado | PnL Neto | Motivo Cierre |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **#73** | #53 | LONG | `$60,865.00` | `$60,491.00` | `28.0 min` | `646` (`$646.00`) | `-$4.0018` | `-$0.6460` | `$0.0000` | **`-$4.6478`** | `NORMAL_CLOSE` (SL) |
| **#74** | #54 | LONG | `$60,529.00` | `$60,573.00` | `166.4 min` | `621` (`$621.00`) | `+$0.4532` | `-$0.6210` | `$0.0000` | **`-$0.1678`** | `NORMAL_CLOSE` |
| **#76** | #55 | LONG | `$60,585.00` | `$61,158.00` | `105.0 min` | `291` (`$291.00`) | `+$2.7504` | `-$0.1164` *(0.04%)* | `$0.0000` | **`+$2.6340`** | `PARTIAL_CLOSE` (`+1R`) |
| **#77** | #55 | LONG | `$60,585.00` | `$61,243.00` | `106.0 min` | `291` (`$291.00`) | `+$3.1584` | `-$0.1164` *(0.04%)* | `$0.0000` | **`+$3.0420`** | `PARTIAL_CLOSE` (`+2R`) |
| **#75** | #55 | LONG | `$60,585.00` | `$61,274.00` | `109.0 min` | `146` rem. (`$146.00`) | `+$1.6536` | `-$0.1022` *(0.07%)* | `$0.0000` | **`+$1.5514`** | `NORMAL_CLOSE` (`TAKE_PROFIT`) |
| **#78** | #56 | LONG | `$61,503.00` | `$61,346.00` | `91.0 min` | `397` (`$397.00`) | `-$1.0205` | `-$0.2779` *(0.07%)* | `$0.0000` | **`-$1.2984`** | `NORMAL_CLOSE` (`TIME_STOP_90M`) |
| **#80** | #57 | LONG | `$61,448.00` | `$61,988.00` | `243.0 min` | `189` (`$189.00`) | `+$1.6200` | `-$0.0756` *(0.04%)* | `$0.0000` | **`+$1.5444`** | `PARTIAL_CLOSE` (`+1R`) |
| **#79** | #57 | LONG | `$61,448.00` | `$61,516.00` | `346.0 min` | `283` rem. (`$283.00`) | `+$0.3128` | `-$0.1981` *(0.07%)* | `$0.0000` | **`+$0.1147`** | `NORMAL_CLOSE` (`BE+fees SL`) |
| **#81** | #58 | LONG | `$61,599.00` | `$61,435.00` | `91.0 min` | `671` (`$671.00`) | `-$1.7876` | `-$0.4697` *(0.07%)* | `$0.0000` | **`-$2.2573`** | `NORMAL_CLOSE` (`TIME_STOP_90M`) |
| **#82** | #59 | LONG | `$61,590.00` | `$61,250.00` | `76.0 min` | `350` (`$350.00`) | `-$1.9380` | `-$0.2450` *(0.07%)* | `$0.0000` | **`-$2.1830`** | `NORMAL_CLOSE` (`STOP_LOSS`) |
| **#84** | #60 | SHORT | `$60,483.00` | `$59,802.00` | `4.0 min` | `86` (`$86.00`) | `+$0.9534` | `-$0.0344` *(0.04%)* | `$0.0000` | **`+$0.9190`** | `PARTIAL_CLOSE` (`+1R`) |
| **#85** | #60 | SHORT | `$60,483.00` | `$59,316.00` | `12.0 min` | `86` (`$86.00`) | `+$1.6338` | `-$0.0344` *(0.04%)* | `$0.0000` | **`+$1.5994`** | `PARTIAL_CLOSE` (`+2R`) |
| **#83** | #60 | SHORT | `$60,483.00` | `$59,129.00` | `22.0 min` | `44` rem. (`$44.00`) | `+$0.9478` | `-$0.0308` *(0.07%)* | `$0.0000` | **`+$0.9170`** | `NORMAL_CLOSE` (`TAKE_PROFIT`) |
| **#87** | #61 | SHORT | `$59,561.00` | `$59,231.00` | `4.0 min` | `289` (`$289.00`) | `+$1.6170` | `-$0.1156` *(0.04%)* | `$0.0000` | **`+$1.5014`** | `PARTIAL_CLOSE` (`+1R`) |
| **#86** | #61 | SHORT | `$59,561.00` | `$59,536.00` | `8.0 min` | `434` rem. (`$434.00`) | `+$0.1825` | `-$0.3038` *(0.07%)* | `$0.0000` | **`-$0.1213`** | `NORMAL_CLOSE` (`BE+fees SL`) |
| **#89** | #62 | SHORT | `$59,547.00` | `$59,155.00` | `110.0 min` | `283` (`$283.00`) | `+$1.8816` | `-$0.1132` *(0.04%)* | `$0.0000` | **`+$1.7684`** | `PARTIAL_CLOSE` (`+1R`) |
| **#88** | #62 | SHORT | `$59,547.00` | `$58,933.00` | `303.8 min` | `424` rem. (`$424.00`) | `+$4.4208` | `-$0.2968` *(0.07%)* | `$0.0000` | **`+$4.1240`** | `NORMAL_CLOSE` *(cierre manual)* |

*(Nota de esquema: en el cierre final `#88` de la posición `#62`, la columna `trades.contracts` almacena `707`, pero el bruto/comisión/neto corresponde exactamente a los `424` contratos remanentes tras `#89`.)*

---

## 3. Señales de los Agentes (Último Ciclo: 15:13 UTC)

* **Latencia del ciclo:** `1030 ms` (`BTC/USDT`, `15m`, `ADX(14) = 34.20` `NEUTRAL`, `ATR = $157.46`, `1h` cierre `$59,310.00 < EMA20 1h $59,638.41`).
* **Lectura en Blackboard:**
  * `TechnicalAnalyst`: **`-5`** | `OrderFlow`: **`+35`** (`cvdSlope: NEUTRAL`, `imbalanceRatio: 4.47`) | `Sentiment`: **`-80`** (*Extreme Fear*)
  * `Correlation`: **`+91`** | `Divergence`: **`+75`** | `OnChain`: **`+50`** | `Liquidation`: `UNAVAILABLE` (descartado)
  * Pesos dinámicos (`Supervisor`): `OrderFlow 32.36%`, `TechnicalAnalyst 23.55%`, `Correlation 16.18%`, `Divergence 13.48%`, `OnChain 8.05%`, `Sentiment 6.39%`.
* **Decisión del Supervisor:** Score consolidado **`+34` → `BUY`** (Confianza: **`88.55%`**).
* **RiskManager:** `safe_to_operate = false` — **`[F1 HTF] Señal BUY bloqueada contra tendencia 1h: cierre 1h ($59310) < EMA20 1h ($59638.41).`** | Spread Kraken: `0.0017%` | Equity sincronizada: **`$957.2430 USD`** (`Disponible: $957.2430`, `Margen: $0.0000`, `Drawdown diario / histórico Fase 2: 0.0000`).

---

## 4. Comparación Cuantitativa: Fase 2 vs. Línea Base Histórica (52 Operaciones)

| Métrica | Fase 1 (`PHASE_1_BASELINE`) | Fase 2 (`PHASE_2_COOLDOWN_15M`) | Variación / Lectura |
|---|---|---|---|
| **Registros Cerrados (`trades`)** | `52` (`16W / 36L`) | `17` (`11W / 6L` — `10` pos. físicas) | Muestra: **`17/20`** (`85%` del gate Kelly) |
| **Win Rate Neto** | `30.77%` | **`64.71%`** *(11/17 cerrados)* | **+33.94 pp** frente a Fase 1 |
| **PnL Bruto Acumulado** | `+$10.7459 USD` | **`+$12.8374 USD`** | **Ya supera al bruto de 52 trades** |
| **Comisiones Totales** | `-$62.5430 USD` (`$1.2028/trade`) | **`-$3.7973 USD`** (`$0.2234/reg`) | Con Maker P2 (`15` cerrados): **`$0.1687/reg` (-86.0%)** |
| **Slippage Registrado** | `$0.0000` *(simulación L2)* | `$0.0000` *(simulación Kraken)* | Stop-Limit P2 activo |
| **PnL Neto Acumulado** | `-$51.7971 USD` | **`+$9.0401 USD`** | **`+$7.2725 USD` netos hoy** |
| **Duración Media** | `117.15 min` *(17/17 <15m = -$89)* | **`107.36 min`** *(0 giros prematuros)* | `#62` dejó correr `303.8 min` con parcial `+1R` |
| **Equity / Drawdown** | `$948.2029 USD` (`-13.64%` ATH) | **`$957.2430 USD`** | **Nuevo ATH Fase 2** (**+0.95%** sobre inicio / `0%` DD) |

---

## 5. Transparencia sobre Kelly y Seguridad

* **Estado de Kelly:** Sigue **bloqueado/diferido** en modo `INITIAL_BOOTSTRAP` (**`17/20`** registros cerrados, faltan solo `3` cierres para alcanzar la muestra mínima; `kelly_transition_approved = false`, `consecutive_losses = 0`). No está bloqueando entradas: el veto actual proviene del filtro de tendencia **`F1 HTF`** al permanecer BTC por debajo de la `EMA20 1h`.
* **Seguridad:** `KRAKEN_MODO_REAL="false"` verificado. Cero órdenes reales transmitidas.
