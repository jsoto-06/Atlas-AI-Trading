# 📊 Auditoría Crítica de Rentabilidad #48: Atlas AI Trading en Kraken Futures

> **Fecha y Hora de la Auditoría:** 25 de Noviembre de 2026 — 08:34 UTC  
> **Tiempo de Ejecución Continua:** **107 horas y 59 minutos (388,834 segundos / ~6,480 ciclos)**  
> **Exchange Auditado:** Kraken Futures (`kraken` / Contrato: `PF_XBTUSD`)  
> **Modo Operativo:** Paper Trading institucional con libro L2 y feeds de mercado 100% en vivo de Kraken  
> **Estado del Motor:** `TRADING` (Salud: `HEALTHY`, 0 reinicios, 0 errores)  
> **Compromiso de Integridad:** Consultas estrictamente de solo lectura (`SELECT`). Sin modificaciones de código, parámetros ni intervenciones manuales.

---

## 1. Verificación del Protocolo Obligatorio de Continuidad

| Parámetro | Antes de la Auditoría (08:32:32 UTC) | Después de la Auditoría (08:34:25 UTC) | Estado |
|---|---|---|---|
| **Estado del Motor** | `running` (`HEALTHY`) | `running` (`HEALTHY`) | Ininterrumpido |
| **Uptime Acumulado** | 388,720.7 segundos (~107.9h) | 388,834.1 segundos (~108.0h) | Continuo (+114s) |
| **Reinicios de Contenedor** | 0 | 0 | 100% Disponibilidad |
| **Errores no controlados** | 0 | 0 | Cero errores |
| **Latencia Media del Ciclo** | 560 ms | 580 ms | Sub-segundo |
| **Operaciones Cerradas en Auditoría**| 0 (Trade #52 cerró a las 07:37 UTC) | 0 | Sin cambios |
| **Modificaciones en BD / Código** | Ninguna (Solo `SELECT`) | Ninguna (Solo `SELECT`) | 100% Intacto |

---

## 2. Reconstrucción Detallada de las Operaciones #42 a #51 (y #52)

A continuación se auditan las operaciones desde el trade #42 hasta el trade #51, conciliando paso a paso el paso del balance desde **$1,010.08 USD** (cierre del trade #41) hasta **$953.44 USD** (cierre del trade #51), e incorporando el cierre posterior del trade #52:

| # | Lado | Entrada | Salida | Duración | Contratos / Nocional | PnL Bruto | Fee Entrada | Fee Salida | PnL Neto | Stop Loss Inicial | Motivo Cierre | Balance Resultante |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **#42** | **LONG** | $59,583.00 | $59,536.00 | 322.0 min | 1,614 ($1,614) | -$1.2737 | $0.8070 | $0.8070 | **-$2.8877** | $59,127.20 | NORMAL_CLOSE (Giro a Short) | **$1,007.19 USD** |
| **#43** | **SHORT**| $59,536.00 | $59,347.00 | 30.0 min | 894 ($894) | +$2.8539 | $0.4470 | $0.4470 | **+$1.9599** | $60,361.40 | NORMAL_CLOSE (Giro a Long) | **$1,009.15 USD** |
| **#44** | **LONG** | $59,347.00 | $59,746.00 | 38.0 min | 696 ($696) | +$4.6284 | $0.3480 | $0.3480 | **+$3.9324** | $58,548.78 | NORMAL_CLOSE (Giro a Short) | **$1,013.09 USD** |
| **#45** | **SHORT**| $59,746.00 | $60,102.00 | 75.0 min | 1,009 ($1,009) | -$5.9808 | $0.5045 | $0.5045 | **-$6.9898** | $60,628.44 | NORMAL_CLOSE (Giro a Long) | **$1,006.10 USD** |
| **#46** | **LONG** | $60,102.00 | $59,444.00 | 119.0 min | 2,049 ($2,049) | -$22.7010 | $1.0245 | $1.0245 | **-$24.7500** | $59,505.68 | NORMAL_CLOSE (Rotura de SL) | **$981.35 USD** |
| **#47** | **LONG** | $59,525.00 | $59,418.00 | 6.0 min | 2,506 ($2,506) | -$4.5154 | $1.2530 | $1.2530 | **-$7.0214** | $59,187.06 | NORMAL_CLOSE (Giro a Short) | **$974.32 USD** |
| **#48** | **SHORT**| $59,423.00 | $59,440.00 | 2.0 min | 2,338 ($2,338) | -$0.6681 | $1.1690 | $1.1690 | **-$3.0061** | $59,777.68 | NORMAL_CLOSE (Giro a Long) | **$971.32 USD** |
| **#49** | **LONG** | $59,440.00 | $59,021.00 | 42.0 min | 1,821 ($1,821) | -$12.9471 | $0.9105 | $0.9105 | **-$14.7681** | $59,064.72 | NORMAL_CLOSE (Rotura de SL) | **$956.55 USD** |
| **#50** | **LONG** | $58,958.00 | $59,006.00 | 156.0 min | 750 ($750) | +$0.6096 | $0.3750 | $0.3750 | **-$0.1404** | $58,446.98 | NORMAL_CLOSE (Giro a Short) | **$956.41 USD** |
| **#51** | **SHORT**| $59,006.00 | $59,179.00 | 33.0 min | 759 ($759) | -$2.2144 | $0.3795 | $0.3795 | **-$2.9734** | $59,511.48 | NORMAL_CLOSE (Giro a Long) | **$953.44 USD** |
| **#52** | **LONG** | $59,179.00 | $58,650.00 | 139.0 min | 524 ($524) | -$4.7081 | $0.2620 | $0.2620 | **-$5.2321** | $58,703.68 | NORMAL_CLOSE (Rotura de SL) | **$948.20 USD** |

### Conciliación Matemática Exacta:
$$\$1,010.0816 - \$2.8877 + \$1.9599 + \$3.9324 - \$6.9898 - \$24.7500 - \$7.0214 - \$3.0061 - \$14.7681 - \$0.1404 - \$2.9734 = \mathbf{\$953.4370\text{ USD}}\quad (\approx \$953.44)$$
$$\$953.4370 - \$5.2321 = \mathbf{\$948.2049\text{ USD}}\quad (\approx \$948.20)$$

---

## 3. Auditoría Cuantitativa Completa de las 51 Operaciones

Separación matemática estricta entre métricas brutas (mercado) y netas (reales tras costes):

| Métrica Cuantitativa | Valor Bruto (Mercado) | Valor Neto (Realizado) | Impacto de Costes |
|---|:---:|:---:|:---:|
| **Operaciones Totales** | 51 | 51 | - |
| **Operaciones Ganadoras (Wins)** | **18 (35.29%)** | **16 (31.37%)** | -2 trades devorados por comisiones |
| **Operaciones Perdedoras (Losses)** | **33 (64.71%)** | **35 (68.63%)** | +2 trades empujados a pérdida |
| **Suma Total Ganancias** | **+$254.28 USD** | **+$236.59 USD** | -$17.69 USD comisiones en aciertos |
| **Suma Total Pérdidas** | **-$238.82 USD** | **-$283.15 USD** | -$44.33 USD comisiones en fallos |
| **PnL Total Acumulado** | **+$15.45 USD** | **-$46.56 USD** | **-$62.02 USD de costes** |
| **Ganancia Media (Avg Win)** | **+$14.13 USD** | **+$14.79 USD** | En aciertos netos |
| **Pérdida Media (Avg Loss)** | **-$7.24 USD** | **-$8.09 USD** | +$0.85 USD por comisiones |
| **Payoff Ratio (Avg Win / Avg Loss)** | **1.95 a 1** | **1.83 a 1** | Ligera degradación neta |
| **Profit Factor** | **1.06** | **0.84** | **Pasa de rentable (>1) a destructor (<1)** |
| **Esperanza Matemática ($\mathbb{E}$)** | **+$0.303 USD / trade** | **-$0.913 USD / trade** | **Negativa en neto** |
| **Racha Máx. Ganadoras Consecutivas** | 3 trades | 3 trades | - |
| **Racha Máx. Perdedoras Consecutivas**| 7 trades | 7 trades | - |

### A. Desglose LONG frente a SHORT (51 Trades)
* **LONG (31 trades / 60.8% del total):**
  * Win Rate: **29.03%** (9 wins / 22 losses).
  * PnL Bruto: **+$6.33 USD** | Comisiones: **-$37.27 USD** | PnL Neto: **-$30.94 USD**.
  * Ganancia Media: +$19.15 USD | Pérdida Media: -$9.24 USD.
* **SHORT (20 trades / 39.2% del total):**
  * Win Rate: **35.00%** (7 wins / 13 losses).
  * PnL Bruto: **+$9.13 USD** | Comisiones: **-$24.75 USD** | PnL Neto: **-$15.63 USD**.
  * Ganancia Media: +$9.17 USD | Pérdida Media: -$6.14 USD.

### B. Desglose por Duración de Operación: ¡El Hallazgo Crítico!
Al agrupar las 51 operaciones por tiempo de permanencia en el mercado, se revela la fuente exacta de la pérdida:

| Duración de la Posición | Trades | Wins | Losses | Win Rate | PnL Bruto | Comisiones | PnL Neto |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| **< 15 minutos (Micro/Scalp)** | **17** | **0** | **17** | **0.00%** | **-$65.68 USD** | **-$23.32 USD** | **-$89.00 USD** |
| **15 a 60 minutos (Intradía Corto)** | **18** | **10** | **8** | **55.56%** | **+$37.55 USD** | **-$19.57 USD** | **+$17.98 USD** |
| **1h a 4h (Medio Plazo Intradía)** | **8** | **3** | **5** | **37.50%** | **+$10.39 USD** | **-$9.44 USD** | **+$0.95 USD** |
| **> 4 horas (Swing Intradía)** | **8** | **3** | **5** | **37.50%** | **+$33.19 USD** | **-$9.68 USD** | **+$23.51 USD** |

> [!CAUTION]
> **Veredicto:** El 100% de las operaciones con duración inferior a 15 minutos fueron perdedoras (**17 de 17 fallidas, -$89.00 USD netos**).  
> Por el contrario, todas las operaciones que se dejaron madurar más de 15 minutos generaron **+$42.44 USD netos**.

### C. Desglose por Franja Horaria UTC
* **06:00 - 12:00 UTC (Mañana Europea):** 4 trades, 75% Win Rate, **+$69.47 USD netos**.
* **00:00 - 06:00 UTC (Sesión Asiática):** 23 trades, 30.4% Win Rate, **+$16.88 USD netos**.
* **12:00 - 18:00 UTC (Apertura Americana):** 10 trades, 30.0% Win Rate, **-$49.15 USD netos**.
* **18:00 - 24:00 UTC (Cierre Americano):** 14 trades, 21.4% Win Rate, **-$83.75 USD netos**.

---

## 4. Investigación del Impacto de las Comisiones

1. **Porcentaje del Beneficio Bruto Consumido por Comisiones:**  
   La estrategia generó **$254.28 USD** de beneficios brutos en aciertos. Las comisiones totales (**$62.02 USD**) consumieron el **24.39%** de todo el dinero ganado. Respecto al beneficio neto de mercado ($15.45 USD), las comisiones consumieron el **401%**, transformando una ganancia bruta en pérdida neta.
2. **Comisión Media por Operación:** **$1.216 USD** (0.10% round-trip sobre el nocional).
3. **Nominal Medio Operado:** **$1,216.06 USD** (con apalancamiento 10x, ~$121.60 USD de margen).
4. **Rotación de Capital (Turnover):**  
   Volumen total operado acumulado: **$62,019.00 USD**.  
   Sobre el capital inicial de $1,000 USD, esto representa una **rotación de 62.02 veces el capital** en solo 4.4 días.
5. **Operaciones Ganadoras en Bruto Convertidas en Pérdida Neta:**  
   * **Trade #2:** Bruto +$0.08 USD | Fee -$0.85 USD | Neto: **-$0.77 USD**.  
   * **Trade #50:** Bruto +$0.61 USD | Fee -$0.75 USD | Neto: **-$0.14 USD**.
6. **Operaciones con Objetivo Demasiado Pequeño vs Costes:**  
   En 12 de las 51 operaciones, el movimiento capturado fue menor al 0.20% del precio de Bitcoin ($120 USD), lo que significa que el 50% al 100% del PnL fue absorbido por la tarifa de taker de Kraken (0.10% round-trip).

---

## 5. Auditoría del Drawdown Histórico (Curva de Equity Real)

```mermaid
timeline
    title Hitos Históricos de la Curva de Balance de Atlas AI
    2026-11-20 20:33 : Capital Inicial Base $1,000.00 USD
    2026-11-21 03:31 : Trade #4 Supera los $1,033.35 USD
    2026-11-21 13:39 : Trade #11 Alcanza $1,081.89 USD
    2026-11-23 13:57 : Trade #23 REGISTRA ATH HISTÓRICO ($1,098.00 USD / +9.80%)
    2026-11-24 10:45 : Trade #41 Retrocede a $1,010.08 USD (-8.01% desde ATH)
    2026-11-24 20:29 : Trade #46 Perfora Base a $981.35 USD (-10.62% desde ATH)
    2026-11-25 05:18 : Trade #51 Toca Valle de $953.44 USD (-13.17% desde ATH)
    2026-11-25 07:37 : Trade #52 Cierra en $948.20 USD (-13.64% desde ATH)
```

* **ATH Real de Balance:** **$1,098.0019 USD** alcanzado en el **Trade #23** (`2026-11-23 13:57:36 UTC`).
* **Valle Posterior Auditado (Trade #51):** **$953.4350 USD** (`2026-11-25 05:18:43 UTC`).
* **Valle Máximo Histórico Actual (Trade #52):** **$948.2049 USD** (`2026-11-25 07:37:43 UTC`).
* **Máximo Drawdown Peak-to-Trough Auditado al Trade #51:**  
  $$\frac{953.4350 - 1098.0019}{1098.0019} = \mathbf{-13.17\%\quad (-\$144.57\text{ USD})}$$
* **Máximo Drawdown Peak-to-Trough Total (al Trade #52):**  
  $$\frac{948.2049 - 1098.0019}{1098.0019} = \mathbf{-13.64\%\quad (-\$149.80\text{ USD})}$$
* **Drawdown respecto al Capital Inicial ($1,000.00 USD):**  
  * Al Trade #51: **-4.66% (-$46.56 USD)**.  
  * Al Trade #52: **-5.18% (-$51.80 USD)**.
* **Duración de la Fase de Drawdown:** 41 horas y 40 minutos (desde Trade #23 hasta Trade #52) sin marcar nuevos máximos.

---

## 6. Estado y Ciclo de Vida de la Posición #52

* **Estado Actual:** **CERRADA** (`status = 'CLOSED'`).  
* **Apertura:** `2026-11-25 05:18:44 UTC` a **$59,179.00 USD**.  
* **Cierre:** `2026-11-25 07:37:43 UTC` a **$58,650.00 USD** (ejecución por rotura de Stop Loss dinámico fijado en $58,703.68 USD).  
* **Contratos:** 524 ($524.00 USD nocional / **$52.40 USD margen a 10x**).  
* **PnL Bruto Realizado:** **-$4.7081 USD**.  
* **Comisión Total:** **$0.5240 USD** (Entrada: $0.2620, Salida: $0.2620).  
* **PnL Neto Realizado:** **-$5.2321 USD**.  
* **Porcentaje del Equity Comprometido:** Solo **5.52% de margen** y un riesgo monetario efectivo de **0.55% del equity**.  
* **Estado Actual del Motor:** **FLAT / EN CAJA** (0 posiciones abiertas, capital líquido disponible: **$948.20 USD**, esperando nuevo ciclo de señal).

---

## 7. Diagnóstico Final

### 1. ¿La estrategia tiene actualmente expectativa positiva o negativa?
* **Hecho Comprobado:** En las 51 operaciones, la esperanza matemática neta es **-$0.913 USD por trade**. En la Fase 2 (Trades 24 a 51), la esperanza neta cayó a **-$5.16 USD por trade**.  
* **Diagnóstico:** En el régimen de mercado actual (consolidación con sesgo bajista), la estrategia tiene **expectativa matemática netamente negativa**.

### 2. ¿Las comisiones son la causa principal del deterioro?
* **Hecho Comprobado:** El PnL bruto acumulado de mercado es positivo (**+$15.45 USD**), mientras que las comisiones suman **-$62.02 USD**.  
* **Diagnóstico:** **Sí, las comisiones explican el 100% de la transición de saldo positivo a saldo negativo**. Si no existiera fricción de comisiones, la cuenta estaría en ganancias. La estrategia genera alfa de mercado bruto, pero sufre una sangría operativa por operar como taker en alta frecuencia.

### 3. ¿LONG y SHORT están funcionando de forma diferente?
* **Hecho Comprobado:** En la Fase 2 (el drawdown), las operaciones LONG perdieron **-$131.04 USD** con un Win Rate de apenas **17.65%**, mientras que las SHORT solo perdieron -$18.76 USD (de los cuales -$12 USD fueron comisiones).  
* **Diagnóstico:** **Sí, radicalmente diferente**. El 87.5% de todas las pérdidas del drawdown se deben al sesgo comprador insistente mientras Bitcoin caía de $64.5k a $58.6k.

### 4. ¿Existe evidencia de sobreoperativa?
* **Hecho Comprobado:** Rotación de capital de **62 veces** en 4.4 días. Las **17 operaciones con duración menor a 15 minutos resultaron todas en pérdida (100% de fallos, -$89.00 USD netos)**.  
* **Diagnóstico:** **Sí, evidencia categórica**. El bot sufre de *overtrading* agudo en marcos temporales ultra-cortos, entrando y saliendo en velas individuales de ruido.

### 5. ¿Qué tipos de señales producen más pérdidas?
* **Hecho Comprobado:** Las señales de giro rápido en consolidación durante la sesión americana (18:00 a 24:00 UTC: -$83.75 USD) y las compras de ruptura tras retrocesos sin confirmar soporte macro (Trades #41, #46, #49).

### 6. ¿El Risk Manager está reduciendo correctamente la exposición?
* **Hecho Comprobado:** Tras el trade #47 (2,506 contratos), el Risk Manager redujo sucesivamente el nocional a 1,821 (#49), 750 (#50 y #51), y finalmente a **524 contratos en el trade #52**.  
* **Diagnóstico:** **Sí, el cortafuegos determinista redujo el tamaño de posición un 79%**, logrando que el stop loss del trade #52 solo costara -$5.23 USD en vez de -$25 USD, evitando la ruina de la cuenta. Sin embargo, este mecanismo reaccionó al drawdown monetario a posteriori, no preventivamente ante el cambio de régimen técnico.

### 7. ¿Qué limitaciones tiene el Paper Trading actual respecto a la ejecución real?
* **Hechos e Hipótesis:**
  * **Slippage y Latencia:** En Paper Trading institucional, las órdenes se ejecutan al precio de cruce L2 simulado. En ejecución real con alta volatilidad, el slippage en los stops de mercado habría incrementado las pérdidas entre un 0.05% y un 0.15% adicional por trade.
  * **Comisiones Taker:** El bot asume comisiones taker fijas (0.05%). En real, sin volumen VIP, las comisiones pueden ser ligeramente superiores si no se utilizan órdenes limit (maker).
  * **Fill Ratio:** En real, órdenes de 2,500 contratos en rupturas rápidas podrían sufrir ejecuciones parciales.

---

*Para consultar el informe auditado de las primeras 24 horas, visita [INFORME_FINAL_24H_KRAKEN.md](file:///home/jony/.gemini/antigravity-cli/brain/9c36b933-5f61-4f58-b11e-966320955050/INFORME_FINAL_24H_KRAKEN.md).*  
*Para la auditoría inicial de 22 trades, visita [AUDITORIA_CUANTITATIVA_KRAKEN.md](file:///home/jony/.gemini/antigravity-cli/brain/9c36b933-5f61-4f58-b11e-966320955050/AUDITORIA_CUANTITATIVA_KRAKEN.md).*
# 🛡️ ATLAS AI TRADING — Auditoría Forense y Corrección: Drawdown de INITIAL_BOOTSTRAP

> **Fecha y Hora de la Auditoría:** 26 de Noviembre de 2026 — 15:50 UTC  
> **Cohorte Afectada:** `PHASE_2_COOLDOWN_15M`  
> **Exchange Activo:** Kraken Futures (`kraken` / `BTC/USDT` / `PF_XBTUSD`)  
> **Modo Operativo:** **Paper Trading Exclusivo** (`KRAKEN_MODO_REAL=false`)  
> **Estado de la Cohorte:** **`PAUSED` (Preservado sin auto-reactivación)**  
> **Integridad Contable:** Verificada con **\$0.0000 USD de discrepancia**

---

## 1. Causa Raíz Exacta y Archivos Afectados

### El Origen del Falso 6.81%
A las `10:13:54 UTC`, el motor abrió la primera operación de Fase 2 (Trade #73 / Posición #53: `BTC/USDT LONG`, 646 contratos @ \$60,865 USD, apalancamiento 10×).

* Para sostener la posición, se retuvieron **\$64.60 USD** de margen colateral.
* El saldo de simulación en el broker (`simBalance`) pasó de **\$948.2029 USD** a **\$883.6029 USD** (saldo libre disponible).
* En el siguiente ciclo del motor (`10:14:54 UTC`), `RiskManagerAgent` consultó `activeBroker.getBalance('USDT')`.
* `getBalance()` devolvió el saldo libre (**\$883.6029 USD**), deduciendo el margen retenido.
* `RiskManagerAgent` asignó erróneamente este saldo libre a `limits.accountSizeUSD` y lo transmitió como segundo parámetro (`liveEquityUsd`) a `ExperimentCohortManager.evaluatePreTradeGate(activeCohortId, limits.accountSizeUSD)`.
* `ExperimentCohortManager.evaluatePreTradeGate()` asumió los \$883.6029 USD como la **equity total** de la cuenta y calculó el drawdown desde el ATH de la cohorte (\$948.2029 USD):

$$\text{Drawdown} = \frac{948.2029 - 883.6029}{948.2029} = \frac{64.6000}{948.2029} = 0.0681289 \approx \mathbf{6.81\%}$$

* Dado que el límite de drawdown de Bootstrap es **5.00%**, la condición `6.81% >= 5.00%` se evaluó como verdadera, activando el circuit breaker con la causa `BOOTSTRAP_DRAWDOWN_EXCEEDED (6.81% >= 5.00%)` y pausando la cohorte.
* **Diagnóstico Forense:** Los \$64.60 USD **no eran una pérdida**, sino colateral activo. La equity real de la cuenta en ese instante era de \$948.2029 USD (con uPnL de -\$1.36 USD $\rightarrow$ \$946.84 USD / 0.14% de drawdown flotante). El Trade #73 cerró posteriormente en su Stop Loss con una pérdida neta total de **-\$4.6478 USD** (drawdown real cerrado: **0.49%**, completamente dentro del límite del 5% y del tope monetario de \$5.00 USD).

### Archivos Afectados y Modificados:
1. [`src/execution/brokers/types.ts`](file:///home/jony/apps/Atlas-AI-Trading/src/execution/brokers/types.ts): Definición de la interfaz `BrokerAccountState` (`availableBalance`, `lockedMargin`, `unrealizedPnl`, `totalEquity`) y métodos `getAccountState` / `getEquity`.
2. [`src/execution/brokers/base-broker.ts`](file:///home/jony/apps/Atlas-AI-Trading/src/execution/brokers/base-broker.ts): Implementación base por defecto de `getAccountState` y `getEquity`.
3. [`src/execution/brokers/kraken-broker.ts`](file:///home/jony/apps/Atlas-AI-Trading/src/execution/brokers/kraken-broker.ts): Implementación de `getAccountState` calculando de forma desacoplada el saldo libre, el margen retenido en `simPositions` y el PnL flotante en tiempo real (o flex margin en real).
4. [`src/execution/brokers/hyperliquid-broker.ts`](file:///home/jony/apps/Atlas-AI-Trading/src/execution/brokers/hyperliquid-broker.ts): Implementación de `getAccountState` para demo (ledger) y real (`clearinghouseState`).
5. [`src/execution/brokers/bitget-broker.ts`](file:///home/jony/apps/Atlas-AI-Trading/src/execution/brokers/bitget-broker.ts): Implementación de `getAccountState` desagregando available, locked, unrealizedPL y equity.
6. [`src/core/experiment-cohort-manager.ts`](file:///home/jony/apps/Atlas-AI-Trading/src/core/experiment-cohort-manager.ts): Actualización de `evaluatePreTradeGate` para normalizar entradas de capital, asegurar que el margen nunca se compute como pérdida e incorporar el PnL flotante a la pérdida diaria.
7. [`src/agents/risk/risk-manager-agent.ts`](file:///home/jony/apps/Atlas-AI-Trading/src/agents/risk/risk-manager-agent.ts): Sincronización del capital base con `totalEquity` (denominador de drawdown), evaluación de `availableBalance` solo para ejecución, y transmisión del estado contable completo a `evaluatePreTradeGate`.
8. [`src/execution/order-router.ts`](file:///home/jony/apps/Atlas-AI-Trading/src/execution/order-router.ts): Transmisión del estado contable `getAccountState()` a la compuerta de cohorte.
9. [`src/api/routes/telemetry.ts`](file:///home/jony/apps/Atlas-AI-Trading/src/api/routes/telemetry.ts): Exposición de `accountState` en la ruta `/telemetry/balances`.
10. [`tests/execution/bootstrap-drawdown-accounting.test.ts`](file:///home/jony/apps/Atlas-AI-Trading/tests/execution/bootstrap-drawdown-accounting.test.ts): Suite formal automatizada para los escenarios A a F.

---

## 2. Comparación de Fórmulas: Anterior vs. Corregida

| Concepto | Fórmula Anterior (Errónea) | Fórmula Corregida (Implementada) |
|---|---|---|
| **Equity de la Cuenta** | `equity = broker.getBalance()` *(retornaba saldo libre)* | $$\text{equity} = \text{availableBalance} + \text{lockedMargin} + \text{unrealizedPnl}$$ |
| **Tratamiento del Margen** | Se restaba de la equity considerándose pérdida | El margen bloqueado **se preserva íntegramente como activo** |
| **Drawdown desde ATH** | $\frac{\text{ATH} - \text{availableBalance}}{\text{ATH}}$ | $$\text{Drawdown}_{\text{ATH}} = \frac{\text{athEquityUsd} - \text{totalEquity}}{\text{athEquityUsd}}$$ |
| **Pérdida Diaria** | $\frac{\lvert\text{dailyRealizedPnl}\rvert}{\text{dayStartEquity}}$ *(ignoraba flotante)* | $$\text{DailyLoss} = \frac{\max(\text{dayStartEquity} - \text{totalEquity}, \lvert\text{dailyRealizedPnl}\rvert)}{\text{dayStartEquity}}$$ |
| **Control de Ejecución** | Bloqueo si `limits.accountSizeUSD <= 0` | `availableBalance <= 0` bloquea ejecución; `totalEquity` calcula drawdowns |

---

## 3. Resultados de los Escenarios de Prueba Obligatorios (A – F)

Archivo de pruebas: [`tests/execution/bootstrap-drawdown-accounting.test.ts`](file:///home/jony/apps/Atlas-AI-Trading/tests/execution/bootstrap-drawdown-accounting.test.ts)

```mermaid
flowchart TD
    A["Escenario A: Sin Posiciones<br/>Equity: $948.20 | Margen: $0<br/>DD: 0.00% ➔ APROBADO"] --> B["Escenario B: Margen Retenido ($64.60)<br/>Equity: $948.20 | Saldo Libre: $883.60<br/>DD: 0.00% (NO 6.81%) ➔ APROBADO"]
    B --> C["Escenario C: Pérdida Flotante (-$10.00)<br/>Equity Real: $938.20<br/>DD: 1.05% (Margen no sumado) ➔ APROBADO"]
    C --> D["Escenario D: Cierre Trade #73 (-$4.65)<br/>Equity: $943.55<br/>DD: 0.49% (< 5.00%) ➔ APROBADO"]
    D --> E["Escenario E: DD Real >= 5% ($900.00)<br/>DD: 5.08% >= 5.00%<br/>Circuit Breaker: PAUSED ➔ APROBADO"]
    E --> F["Escenario F: Reinicio Docker<br/>Hydration PostgreSQL: $943.55<br/>0 Drawdown Artificial ➔ APROBADO"]
```

### Detalle de Verificación de Escenarios:

* **Escenario A (Cuenta sin posiciones):**  
  * Equity: \$948.2029 USD | Margen: \$0.00 USD | Drawdown: **0.00%**.  
  * `evaluatePreTradeGate`: `allowed = true`.
* **Escenario B (Posición abierta con margen retenido):**  
  * Saldo libre: \$883.6029 USD | Margen retenido: \$64.60 USD | uPnL: \$0.00 USD.  
  * Contabilidad: $883.6029 + 64.60 + 0 = 948.2029$ USD.  
  * Drawdown: **0.00%** (se verificó explícitamente que `realDdPct !== 0.0681`).  
  * `evaluatePreTradeGate`: `allowed = true`, circuit breaker **no se dispara**.
* **Escenario C (Posición abierta con pérdida flotante):**  
  * Saldo libre: \$883.6029 USD | Margen: \$64.60 USD | uPnL: -\$10.00 USD $\rightarrow$ Equity: \$938.2029 USD.  
  * Drawdown desde ATH: $\frac{948.2029 - 938.2029}{948.2029} = \mathbf{1.0546\%}$.  
  * Se comprobó que el margen no se suma como pérdida (evitando el falso 7.86%).  
  * `evaluatePreTradeGate`: `allowed = true` (1.05% < 5.00%).
* **Escenario D (Posición cerrada con pérdida del Trade #73):**  
  * Equity: \$943.5551 USD | Pérdida: -\$4.6478 USD.  
  * Drawdown: $\frac{4.6478}{948.2029} = \mathbf{0.4902\%}$.  
  * `evaluatePreTradeGate`: `allowed = true`, el umbral del 5% **no se activa**.
* **Escenario E (Drawdown real $\ge$ 5.00%):**  
  * Equity: \$900.00 USD $\rightarrow$ Drawdown desde ATH: $\frac{48.2029}{948.2029} = \mathbf{5.0836\%}$.  
  * Circuit breaker activado: `allowed = false`, `status = 'PAUSED'`, motivo: `BOOTSTRAP_DRAWDOWN_EXCEEDED (5.08% >= 5.00%)`.
* **Escenario F (Reinicio de contenedor y persistencia):**  
  * Al instanciar el broker e hidratar desde PostgreSQL, el saldo reconstruido es exactamente **\$943.5551 USD** (`paper_account_state`).  
  * El drawdown post-reinicio es exactamente **0.4902%**, sin aparición de ningún drawdown artificial.

---

## 4. Resultados de TypeScript y Vitest

* **TypeScript Compilation:**  
  `npx tsc --noEmit` $\rightarrow$ **0 errores**.
* **Vitest Test Suite:**  
  * Archivos de prueba ejecutados: **22 de 22 aprobados (100%)**.  
  * Total de tests: **110 aprobados / 0 fallidos**.  
  * Duración de la suite: 34.73 segundos.

---

## 5. Reconciliación de Capital Antes y Después

| Origen Contable | Antes de la Corrección | Después de la Corrección | Discrepancia |
|---|---|---|---|
| **Capital Inicial Fase 2** | \$948.2029 USD | \$948.2029 USD | \$0.0000 USD |
| **PnL Realizado Trade #73** | -\$4.6478 USD | -\$4.6478 USD | \$0.0000 USD |
| **Saldo Broker Simulado** | \$943.5551 USD | \$943.5551 USD | \$0.0000 USD |
| **Saldo Disponible Ledger** | \$943.5551 USD | \$943.5551 USD | \$0.0000 USD |
| **Equity Total Ledger** | \$943.5551 USD | \$943.5551 USD | \$0.0000 USD |
| **Margen Retenido (FLAT)**| \$0.0000 USD | \$0.0000 USD | \$0.0000 USD |
| **Resultado de 3 Vías** | **APROBADO** | **APROBADO** | **$\Delta = \$0.0000$ USD** |

---

## 6. Persistencia tras Reinicio de Docker

* Contenedor `atlas_ai_trading` reconstruido con la imagen de producción y reiniciado.
* Log verificado en el contenedor:
  ```text
  [KrakenFuturesBroker] [HYDRATION] 0 posiciones abiertas de Kraken recuperadas de PostgreSQL.
  Balance reconstruido: $943.5551 USD (paper_account_state).
  [RiskManagerAgent] Sincronizado capital base con la equity real de Kraken Futures:
  Equity: $943.5551 USD (Disponible: $943.5551 USD, Margen: $0.0000 USD, uPnL: $0.0000 USD)
  ```
* La integridad contable se mantiene al 100% tras el reinicio.

---

## 7. Confirmación del Estado Operativo de la Cohorte

* Estado en PostgreSQL (`experiment_cohorts`):  
  `cohort_id = 'PHASE_2_COOLDOWN_15M'`  
  `status = 'PAUSED'`  
  `risk_mode = 'INITIAL_BOOTSTRAP'`  
  `current_equity_usd = 943.55510000`  
  `ath_equity_usd = 948.20290000`  
  `realized_pnl_usd = -4.64780000`  
  `closed_trades_count = 1`
* **Compromiso Estricto:** La cohorte se mantiene en **`PAUSED`**. No ha sido reactivada automáticamente, a la espera de autorización expresa.

---

## 8. Confirmación de Cero Órdenes Reales y Despachos

* Número de órdenes reales transmitidas: **0**.
* Número de despachos del motor: **0**.
* Posiciones abiertas: **0 (FLAT)**.

---

## 9. Confirmación de Seguridad del Entorno

* `KRAKEN_MODO_REAL=false` verificado en `.env` y variables de entorno del contenedor.
* `ACTIVE_EXCHANGE=kraken`.
* Historial de 52 operaciones de `PHASE_1_BASELINE` y Trade #73 de `PHASE_2_COOLDOWN_15M` preservados íntegramente en PostgreSQL sin ninguna alteración destructiva.
# 📊 Informe de Seguimiento Consolidado: ATLAS — Experimento Cooldown 15M (Kraken Futures)

> **Última Actualización:** 26 de Noviembre de 2026 — 18:15 UTC (Seguimiento #04 / Iteración 5)  
> **Cohorte Activa:** `PHASE_2_COOLDOWN_15M`  
> **Exchange / Contrato:** Kraken Futures (`BTC/USDT` / `PF_XBTUSD`)  
> **Modo Operativo:** **Paper Trading Exclusivo** (`KRAKEN_MODO_REAL=false`, sin fondos reales)  
> **Motor:** `TRADING` (146 ciclos continuos tras reinicio, 0 errores)  
> **Política de Riesgo:** `INITIAL_BOOTSTRAP` (0.50% equity / máx. $5.00 USD por trade)

---

## 1. Cronología Consolidada del Experimento

```mermaid
flowchart TD
    A["10:13 UTC — Apertura Trade #73<br/>LONG 646 contratos @ $60,865"] --> B["10:41 UTC — Cierre en Stop Loss<br/>Salida @ $60,491 | Neto: -$4.65 USD"]
    B --> C["10:41 ➔ 10:56 UTC — Cooldown Obligatorio 15m (900s)<br/>Persistido en PostgreSQL | 0 nuevas operaciones"]
    C --> D["11:00 ➔ 15:50 UTC — Auditoría y Corrección de Drawdown<br/>Regla contable corregida: equity = available + margin + uPnL<br/>110 tests Vitest aprobados | Docker reconstruido"]
    D --> E["16:15 ➔ 18:15 UTC — Monitorización Continua<br/>146 ciclos evaluados cada 60s | Volatilidad normalizada a 3.54%<br/>Equity: $943.55 USD | Drawdown: 0.49% | FLAT"]
```

---

## 2. Cuadro de Mando Cuantitativo (Acumulado a las 18:15 UTC)

| Métrica | Fase 1 (Baseline Histórico) | Fase 2 (Cooldown 15m + Bootstrap) | Evaluación |
|---|---|---|---|
| **Capital Inicial Cohorte** | **$1,000.00 USD** | **$948.2029 USD** | Transferencia exacta sin reinicios |
| **Balance y Equity Actual** | **$948.2029 USD** | **$943.5551 USD** | Reconciliación contable $\Delta = \$0.00$ |
| **Operaciones Totales** | 52 cerradas | 1 cerrada (Trade #73) | Preservación de historial |
| **Win Rate** | 30.77% (16W / 36L) | 0.00% (0W / 1L) | Muestra inicial de cohorte |
| **PnL Bruto de Mercado** | +$10.75 USD | -$4.0018 USD | Salida ordenada por Stop Loss |
| **Comisiones (Fees)** | -$62.54 USD | -$0.6460 USD | Tarifa taker 0.10% round-trip |
| **PnL Neto Acumulado** | -$51.7971 USD | **-$4.6478 USD** | **Dentro del tope estricto de $5.00 USD** |
| **Pérdida Media por Trade** | **-$8.01 USD** | **-$4.65 USD** | Riesgo monetario reducido un 42% |
| **Drawdown Real Cohorte** | -13.64% (desde ATH $1,098) | **-0.49%** (desde inicio $948.20) | Muy inferior al límite del 5.00% |
| **Posiciones Abiertas** | 0 (FLAT) | **0 (FLAT)** | Margen retenido: $0.00 USD |
| **Cooldown post-cierre** | 0 segundos (re-entradas inmediatas)| **900 segundos (15m) completado** | Persistido en PostgreSQL |

---

## 3. Estado de los Agentes y Análisis de Mercado (Ventana 16:15 - 18:15 UTC)

* **EngineScheduler:** En ejecución continua (`TRADING`), completando 146 ciclos continuos cada 60 segundos.
* **SupervisorAgent:** Ha emitido persistentemente la señal **`HOLD`** (último Score: +2, confianza: 87.45%).
* **Condiciones de Mercado:** La volatilidad anualizada en velas de 15m se normalizó a **3.54%** (Extrema: `false`), saliendo del régimen de alta volatilidad observado por la mañana.
* **OrderFlow & TechnicalAnalyst:** Estructura de compresión y rango estrecho en Bitcoin sin divergencias ni volumen direccional de confirmación.
* **RiskManagerAgent:** Sincronizado en tiempo real con la equity real corregida:
  `Equity: $943.5551 USD (Disponible: $943.5551 USD, Margen: $0.0000 USD, uPnL: $0.0000 USD)`.

---

## 4. Estado de Kelly, Circuit Breakers y Seguridad

1. **Criterio de Kelly:**  
   * Permanece inactivo en modo `INITIAL_BOOTSTRAP`.  
   * Al alcanzar 20 operaciones cerradas se emitirá el informe de auditoría correspondiente, **sin activación automática**. Actualmente: 1/20 operaciones.
2. **Circuit Breaker y Regla Contable:**  
   * La corrección contable:
     $$\text{equity} = \text{availableBalance} + \text{lockedMargin} + \text{unrealizedPnl}$$
     opera en el contenedor en vivo sin distorsiones ni falsos drawdowns.
   * La cohorte `PHASE_2_COOLDOWN_15M` se mantiene en estado **`PAUSED`** de acuerdo con las directrices de seguridad, sin reactivación automática previa.
3. **Seguridad Operativa:**  
   * `KRAKEN_MODO_REAL=false`.
   * Cero órdenes reales enviadas a exchanges.
