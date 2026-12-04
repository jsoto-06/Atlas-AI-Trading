# 🛡️ ATLAS AI TRADING — Auditoría Forense y Corrección: Drawdown de INITIAL_BOOTSTRAP

> [!WARNING]
> **Revisión del 2026-12-04 — cifras contrastadas con PostgreSQL (`trades`, `positions`, `experiment_cohorts`) y con los fills de Kraken.** El texto original se conserva debajo sin cambios.
>
> - El bug descrito (margen bloqueado contado como pérdida) existió y la corrección está cubierta por `tests/execution/bootstrap-drawdown-accounting.test.ts`.
> - La cohorte no se reactivó sola: `audit_logs` registra dos reactivaciones explícitas por autorización del usuario (26-nov 10:00 y 18:00 UTC).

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
1. [`src/execution/brokers/types.ts`](../../src/execution/brokers/types.ts): Definición de la interfaz `BrokerAccountState` (`availableBalance`, `lockedMargin`, `unrealizedPnl`, `totalEquity`) y métodos `getAccountState` / `getEquity`.
2. [`src/execution/brokers/base-broker.ts`](../../src/execution/brokers/base-broker.ts): Implementación base por defecto de `getAccountState` y `getEquity`.
3. [`src/execution/brokers/kraken-broker.ts`](../../src/execution/brokers/kraken-broker.ts): Implementación de `getAccountState` calculando de forma desacoplada el saldo libre, el margen retenido en `simPositions` y el PnL flotante en tiempo real (o flex margin en real).
4. [`src/execution/brokers/hyperliquid-broker.ts`](../../src/execution/brokers/hyperliquid-broker.ts): Implementación de `getAccountState` para demo (ledger) y real (`clearinghouseState`).
5. [`src/execution/brokers/bitget-broker.ts`](../../src/execution/brokers/bitget-broker.ts): Implementación de `getAccountState` desagregando available, locked, unrealizedPL y equity.
6. [`src/core/experiment-cohort-manager.ts`](../../src/core/experiment-cohort-manager.ts): Actualización de `evaluatePreTradeGate` para normalizar entradas de capital, asegurar que el margen nunca se compute como pérdida e incorporar el PnL flotante a la pérdida diaria.
7. [`src/agents/risk/risk-manager-agent.ts`](../../src/agents/risk/risk-manager-agent.ts): Sincronización del capital base con `totalEquity` (denominador de drawdown), evaluación de `availableBalance` solo para ejecución, y transmisión del estado contable completo a `evaluatePreTradeGate`.
8. [`src/execution/order-router.ts`](../../src/execution/order-router.ts): Transmisión del estado contable `getAccountState()` a la compuerta de cohorte.
9. [`src/api/routes/telemetry.ts`](../../src/api/routes/telemetry.ts): Exposición de `accountState` en la ruta `/telemetry/balances`.
10. [`tests/execution/bootstrap-drawdown-accounting.test.ts`](../../tests/execution/bootstrap-drawdown-accounting.test.ts): Suite formal automatizada para los escenarios A a F.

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

Archivo de pruebas: [`tests/execution/bootstrap-drawdown-accounting.test.ts`](../../tests/execution/bootstrap-drawdown-accounting.test.ts)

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
