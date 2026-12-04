# 📊 Auditoría Crítica de Rentabilidad #48: Atlas AI Trading en Kraken Futures

> [!WARNING]
> **Revisión del 2026-12-04 — cifras contrastadas con PostgreSQL (`trades`, `positions`, `experiment_cohorts`) y con los fills de Kraken.** El texto original se conserva debajo sin cambios.
>
> - Es el informe más fiable de la Fase 1: la reconstrucción de los trades #42–#52 y los totales coinciden con la base de datos.
> - «17 de 17 trades de menos de 15 min fueron perdedores» depende del límite: el #30 duró exactamente 15.0 min y ganó +$1.59. Con el límite estricto (<15 min) la base de datos da 18 trades, 1 ganador, −$87.41 netos.
> - Las comisiones de la Fase 1 suponen taker en entrada y salida (0.10% ida y vuelta); era simulación en paper.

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

*Para consultar el informe auditado de las primeras 24 horas, visita [INFORME_FINAL_24H_KRAKEN.md](INFORME_FINAL_24H_KRAKEN.md).*  
*Para la auditoría inicial de 22 trades, visita [AUDITORIA_CUANTITATIVA_KRAKEN.md](AUDITORIA_CUANTITATIVA_KRAKEN.md).*
