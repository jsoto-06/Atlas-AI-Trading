<div align="center">

# ⚡ ATLAS AI TRADING v2.2 PRO
### *INSTITUTIONAL-GRADE ADAPTIVE MULTI-AGENT TRADING TERMINAL & SCHEDULER*
**Multi-Broker: Hyperliquid L1 DEX • Kraken Futures • Bitget Futures**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.8+-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-6.0+-646CFF?style=for-the-badge&logo=vite&logoColor=white)](https://vitejs.dev/)
[![React](https://img.shields.io/badge/React-19.0+-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://reactjs.org/)
[![Vitest](https://img.shields.io/badge/Vitest-3.0+_(87/87_PASSED)-6E9F18?style=for-the-badge&logo=vitest&logoColor=white)](https://vitest.dev/)
[![Hyperliquid](https://img.shields.io/badge/Hyperliquid-L1_DEX_Web3-00FFA3?style=for-the-badge&logo=ethereum&logoColor=black)](https://hyperliquid.xyz/)
[![Kraken Futures](https://img.shields.io/badge/Kraken-Futures_API_v3-5844ED?style=for-the-badge&logo=kraken&logoColor=white)](https://futures.kraken.com/)
[![Bitget](https://img.shields.io/badge/Bitget-Futures_V2-00F2FE?style=for-the-badge&logo=crypto&logoColor=black)](https://www.bitget.com/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-15%2F18-4169E1?style=for-the-badge&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![License](https://img.shields.io/badge/License-Apache_2.0-green?style=for-the-badge)](LICENSE)

**Autonomous Quantitative Cryptocurrency Trading System (BTC, ETH, SOL)**  
*Decoupled Blackboard Multi-Agent Architecture, Unified Market Data Provider, Asymmetric OCO Position Protection, Atomic PostgreSQL Persistence, Dynamic Bayesian Learning, Quarter-Kelly Risk Firewall, and 24/7 Autonomous Background Scheduler.*

[English Documentation](#-english-documentation) • [Manual en Español](#-documentación-y-manual-en-español) • [Test Suite & Audit Proofs](#-automated-testing--audit-proofs)

</div>

---

## 🌐 Language Selector / Selector de Idioma
- [🇬🇧 English Documentation](#-english-documentation)
  - [1. Overview & System Architecture](#1-overview--system-architecture)
  - [2. Unified Market Data Provider Architecture](#2-unified-market-data-provider-architecture)
  - [3. Position Protection & Asymmetric OCO Engine](#3-position-protection--asymmetric-oco-engine)
  - [4. Multi-Broker Ecosystem & Atomic Persistence](#4-multi-broker-ecosystem--atomic-persistence)
  - [5. Quantitative Risk Firewall & Quarter-Kelly Allocation](#5-quantitative-risk-firewall)
  - [6. Operational Modes: ⚡ 15m Intraday vs 🌊 1h Swing](#6-operational-modes-intraday-vs-swing)
  - [7. Exhaustive User & Operator Manual](#7-exhaustive-user--operator-manual)
- [🇪🇸 Documentación y Manual en Español](#-documentación-y-manual-en-español)
  - [1. Descripción y Arquitectura del Sistema](#1-descripción-y-arquitectura-del-sistema)
  - [2. Arquitectura Unificada de Proveedores de Mercado (Market Data)](#2-arquitectura-unificada-de-proveedores-de-mercado-market-data)
  - [3. Sistema de Protección Unificada y Motor OCO Asimétrico](#3-sistema-de-protección-unificada-y-motor-oco-asimétrico)
  - [4. Ecosistema Multi-Broker y Persistencia Atómica PostgreSQL](#4-ecosistema-multi-broker-y-persistencia-atómica-postgresql)
  - [5. Firewall Cuantitativo de Riesgo y Criterio Quarter-Kelly](#5-firewall-cuantitativo-de-riesgo-y-criterio-quarter-kelly)
  - [6. Modos Operativos: ⚡ 15m Intradía vs 🌊 1h Swing](#6-modos-operativos-intradía-vs-swing)
  - [7. Manual Detallado de Usuario y Operador](#7-manual-detallado-de-usuario-y-operador)
- [🧪 Automated Testing & Audit Proofs (87/87 Tests Passed)](#-automated-testing--audit-proofs)

---

# 🇬🇧 English Documentation

## 1. Overview & System Architecture

**ATLAS AI TRADING v2.2 PRO** is an institutional-grade, multi-broker algorithmic trading platform engineered to execute perpetual futures contracts on primary crypto assets (**BTC/USDT**, **ETH/USDT**, **SOL/USDT**).

### Core Architectural Pillars
- **Decoupled Blackboard Pattern:** 11 specialized autonomous agents publish structured market assessments with Time-To-Live (TTL) expiration timestamps onto a shared, thread-safe blackboard.
- **Unified Market Data Abstraction (`MarketDataProvider`):** Complete decoupling of data acquisition from broker execution. Real-time tickers, orderbooks, trades, and klines are delivered through dedicated exchange adapters without cross-contamination.
- **Unified Protective Lifecycle (`PositionProtectionManager`):** Dynamic ATR-based Stop Loss (SL) and Take Profit (TP), individual order tracking with zero wildcard cancellations, asymmetric One-Cancels-the-Other (OCO) orphan cleanup, symbol concurrency mutexes, and strict `reduceOnly: true` enforcement.
- **Atomic Multi-Broker Persistence & Reconciliation:** Comprehensive PostgreSQL persistence for Kraken Futures, Hyperliquid L1, and Bitget Futures. Robust multi-exchange reconciliation with a fail-closed protocol preventing unwarranted trade closure.
- **Fail-Closed Guarantee (`Fail Closed → NO TRADE`):** In the event of network latency spikes, database disconnects, or contradictory signals, the execution pipeline instantly halts orders to protect principal capital.
- **24/7 Autonomous Background Scheduler (`EngineScheduler`):** A daemonized, autonomous background loop running on the Linux host/Docker container that reconciles exchange positions, executes multi-agent evaluations, and dispatches orders independently of any open browser window.
- **Real-Time Telemetry & Mobile Sync:** Full bidirectional API telemetry streaming live order books, risk parameters, and agent consensus to desktop and mobile browsers (`http://<server-ip>:3002`).

```mermaid
flowchart TD
    subgraph MarketLayer ["Unified Market Data Layer (IMarketDataProvider)"]
        MDF[MarketDataFactory]
        KMP[KrakenMarketDataProvider]
        BMP[BitgetMarketDataProvider]
        HMP[HyperliquidMarketDataProvider]
        MDF --> KMP & BMP & HMP
    end

    subgraph FastLoop ["Fast-Loop Agents (Quantitative Evaluation)"]
        TA[TechnicalAnalyst - EMA, RSI, MACD, ADX, ATR]
        OF[OrderFlow - DOM Imbalance, CVD, Delta]
        LQ[Liquidation - Magnetic Pools, Squeeze Risk]
        DV[Divergence - Oscillator Clashes]
    end

    subgraph SlowLoop ["Slow-Loop Agents (Cognitive & Macro Intel)"]
        NS[News - RSS Intelligence + Gemini AI]
        ST[Sentiment - Fear & Greed + On-Chain Bias]
        OC[OnChain - Mempool Size, Whales, Inflows]
        CR[Correlation - NASDAQ, S&P500, DXY, VIX, Gold]
        LR[Learning - Dynamic Bayesian Weight Optimizer]
    end

    subgraph ConsensusRisk ["Consensus & Capital Protection"]
        BB[(Blackboard Engine Memory)]
        SV[SupervisorAgent - Weighted Consensus Calculation]
        RM[RiskManagerAgent - Quarter-Kelly Firewall]
    end

    subgraph ExecutionLayer ["Execution, Protection & Reconciliation"]
        OM[OrderManager - Atomic Transactions]
        PPM[PositionProtectionManager - OCO & Mutex Locks]
        REC[ReconciliationEngine - Verified Position Sync]
        BF[BrokerFactory]
        EX_HL[HyperliquidBroker]
        EX_KF[KrakenBroker]
        EX_BG[BitgetBroker]
    end

    MarketLayer --> FastLoop & SlowLoop
    FastLoop & SlowLoop --> BB
    BB --> SV --> RM
    RM -->|Approved Signal| OM --> BF
    BF --> EX_HL & EX_KF & EX_BG
    OM --> PPM
    PPM -.->|Manage SL/TP OCO| BF
    REC -.->|Reconcile State| BF & OM
```

---

## 2. Unified Market Data Provider Architecture

In algorithmic trading, cross-exchange data contamination leads to severe slippage and inaccurate signal evaluation. ATLAS v2.2 introduces the **Unified Market Data Provider Architecture**:

1. **`IMarketDataProvider` Interface:**
   - Standardizes methods for `getTicker()`, `getOrderBook()`, `getRecentTrades()`, and `getHistoricalCandles()`.
   - Normalizes data structures into canonical internal types (`OrderBookData`, `Candle`, `TickerData`).
2. **Dedicated Exchange Adapters:**
   - `KrakenMarketDataProvider`: Connects directly to Kraken Futures REST/WS v3 endpoints (`PF_XBTUSD`, etc.).
   - `BitgetMarketDataProvider`: Connects directly to Bitget Futures v2 Mix endpoints.
   - `HyperliquidMarketDataProvider`: Connects directly to Hyperliquid L1 DEX info endpoints.
3. **Agent Decoupling:**
   - All 5 quantitative agents (`OrderFlowAgent`, `TechnicalAnalystAgent`, `LiquidationAgent`, `DivergenceAgent`, and `RiskManagerAgent`) consume data strictly through the active provider configured by `ACTIVE_EXCHANGE`.
   - **Zero Cross-Contamination:** When Kraken is selected, orderbook depth, trade flow, and candles are sourced 100% from Kraken Futures, eliminating cross-broker skew.

---

## 3. Position Protection & Asymmetric OCO Engine

Protective orders are managed by the institutional **`PositionProtectionManager`**:

- **Dynamic ATR Sizing:** Stop Loss and Take Profit levels are calculated adaptively via Average True Range (`dynamic-risk.ts`), adjusting distance according to prevailing market volatility.
- **Elimination of Wildcard Cancellations:** ATLAS forbids dangerous calls like `/cancelallorders` or blanket batch cancels that could unintentionally wipe out active limit orders or protective orders on other positions.
- **Individual SL/TP Tracking:** Stop Loss (`slOrderId`) and Take Profit (`tpOrderId`) are tracked as distinct entities in state and database records.
- **Asymmetric One-Cancels-the-Other (OCO):**
  - When the exchange or reconciliation engine reports an SL fill (`handleProtectiveExecution`), the orphan TP order is cancelled immediately.
  - When a TP fill is detected, the orphan SL order is cancelled immediately.
- **Concurrency Mutex Per Symbol (`protectionMutexes`):** Prevents race conditions during simultaneous price spikes, partial fills, or rapid recalculations.
- **Strict `reduceOnly: true`:** All protective exit orders are flagged with `reduceOnly`, guaranteeing that an executed protective order can never inadvertently flip the position or open unintended reverse exposure.

---

## 4. Multi-Broker Ecosystem & Atomic Persistence

ATLAS supports 3 institutional derivative exchanges with hot-swap capabilities:

### 💧 Hyperliquid DEX (Web3 Layer 1 Perpetuals)
- Direct cryptographic signing using ECDSA/secp256k1 via `viem` and `@nktkas/hyperliquid`.
- Zero-friction paper trading demo fallback: Injects virtual demo margin if the testnet faucet requires mainnet deposit history.

### 🐙 Kraken Futures (Derivatives API v3)
- Trades perpetual contracts (`PF_XBTUSD`, `PF_ETHUSD`, `PF_SOLUSD`).
- Full HMAC SHA-512 authentication.
- **Atomic PostgreSQL Persistence:** Kraken executions, position open/close lifecycles, and realized PnL are persisted directly into `positions` and `trades` PostgreSQL tables with full state transitions (`OPEN`, `CLOSED`, `PARTIAL_CLOSED`).
- **Institutional Fee Model:** Real nominal contract value calculation ($1 contract = $1 USD nominal notional at 0.05% taker entry + 0.05% taker exit = 0.10% round-trip nominal fee).
- **Unverified Funding Protection:** Unverified funding rates are recorded as `null` instead of `0` to avoid distorting downstream quantitative statistical models.

### 🪙 Bitget Futures (v2 Mix API)
- Standardized USDT-M perpetual contracts (`SBTCSUSDT`, `SETHSUSDT`).
- Triple security: API Key, API Secret, and Passphrase HMAC SHA-256 validation.

---

## 5. Quantitative Risk Firewall

The system enforces a **Fail-Closed deterministic firewall** in `RiskManagerAgent`:

1. **The Neutrality Zone (HOLD Buffer):**
   - Consensus Score $\ge +25$: **BUY (Long)**
   - Consensus Score $\le -25$: **SELL (Short)**
   - Consensus Score between $-24$ and $+24$: **HOLD (Cash Liquidity)**. The bot refuses to trade during noisy, sideways chop.
2. **Quarter-Kelly Formula:**
   $$f^* = \frac{1}{4} \times \left( \frac{p(b + 1) - 1}{b} \right)$$
   Where $p$ is the empirical Bayesian win-rate and $b$ is the payout ratio. Risk per trade is capped at 2.0% of total equity.
3. **Hard Loss Cap:** Daily loss cap strictly limited to \$20 USD or -4.5% drawdown, automatically aborting trading if hit.
4. **Isolated Leverage:** Default 10x isolated leverage with contract size bounded by Kelly risk limits.

---

## 6. Operational Modes: Intraday vs Swing

| Feature | ⚡ 15m Intraday Mode | 🌊 1h Swing Mode |
| :--- | :--- | :--- |
| **Primary Timeframe** | 15-Minute Candles | 1-Hour Candles |
| **Scheduler Cycle Rate** | Evaluates every 60 seconds | Evaluates every 60 seconds |
| **Target Holding Time** | 30 minutes to 4 hours | 8 hours to 3 days |
| **Stop Loss (ATR)** | 1.2x - 1.5x ATR (Tight protection) | 2.0x - 2.8x ATR (Wide breathing room) |
| **Target Profit Ratio** | 1:1.8 to 1:2.2 Risk/Reward | 1:2.5 to 1:3.5 Risk/Reward |
| **Best Used For** | Fast scalping, volatile sessions | Structural trends, macro correlation |

---

## 7. Exhaustive User & Operator Manual

### Step 1: Clone and Configure Environment
```bash
git clone git@github.com:jsoto-06/Atlas-AI-Trading.git
cd Atlas-AI-Trading
cp .env.example .env
```
Edit `.env` to configure your credentials and target broker:
```env
ACTIVE_EXCHANGE="kraken"           # Options: hyperliquid | kraken | bitget
ADMIN_API_TOKEN="your_token_here"
KRAKEN_API_KEY="your_api_key"
KRAKEN_API_SECRET="your_api_secret"
KRAKEN_MODO_REAL="false"           # Set true for Live Production Trading
```

### Step 2: Launch via Docker Compose
```bash
docker compose build
docker compose up -d
```
The application services will start:
- Web Terminal & API: `http://localhost:3002` (or `http://<your-server-ip>:3002`)
- PostgreSQL Database: Port `5433` (internal 5432)

### Step 3: Accessing the Dashboard & Operations
1. Open `http://<your-server-ip>:3002` in your browser.
2. Verify connection status in the telemetry panel.
3. Observe live positions, protective orders (SL/TP), account equity, and agent consensus.
4. The background scheduler evaluates market conditions every 60 seconds autonomously.

---

# 🇪🇸 Documentación y Manual en Español

## 1. Descripción y Arquitectura del Sistema

**ATLAS AI TRADING v2.2 PRO** es una plataforma institucional de trading cuantitativo multi-broker de alta disponibilidad diseñada para operar futuros perpetuos sobre criptomonedas (**BTC/USDT**, **ETH/USDT**, **SOL/USDT**).

El núcleo de ATLAS opera bajo el patrón de diseño **Blackboard (Pizarra Compartida)** coordinando 11 agentes especialistas:
- **Agentes de Ciclo Rápido (Cuantitativos):** `TechnicalAnalyst` (indicadores multi-escala EMA, RSI, MACD, ADX, ATR), `OrderFlow` (desequilibrio de libro DOM, CVD y deltas de volumen), `Liquidation` (mapas de calor de liquidez y riesgo de estrangulamiento) y `Divergence` (divergencias regulares y ocultas).
- **Agentes de Ciclo Lento (Cognitivos y Macro):** `News` (análisis fundamental con Google Gemini AI), `Sentiment` (índice Fear & Greed), `OnChain` (flujos a exchanges y ballenas), `Correlation` (NASDAQ, S&P500, DXY, VIX, Oro) y `Learning` (calibración Bayesiana de pesos).
- **Consenso y Firewall de Capital:** `SupervisorAgent` calcula la matriz de consenso y `RiskManagerAgent` aplica el criterio Quarter-Kelly y filtros de volatilidad antes de despachar órdenes.
- **Motor de Protección y Reconciliación:** `PositionProtectionManager` y `ReconciliationEngine` garantizan sincronización continua entre el estado en memoria, la base de datos PostgreSQL y la API del broker.

---

## 2. Arquitectura Unificada de Proveedores de Mercado (Market Data)

Para evitar la contaminación cruzada de datos entre exchanges (un error común donde señales generadas en un exchange se ejecutan en otro con precios distintos), ATLAS v2.2 implementa la capa `MarketDataProvider`:

1. **Interfaz Común `IMarketDataProvider`:** Expone métodos estandarizados para obtener libros de órdenes en profundidad, trades en tiempo real, velas históricas (15m y 1h) y tickers.
2. **Proveedores Específicos e Independientes:**
   - `KrakenMarketDataProvider`: Comunicación directa y optimizada con la API v3 de Kraken Futures.
   - `BitgetMarketDataProvider`: Conexión directa con la API v2 de Bitget Futures.
   - `HyperliquidMarketDataProvider`: Conexión Web3 con el nodo L1 de Hyperliquid.
3. **Consumo Homogéneo en los Agentes:** Los agentes técnicos, de order flow, divergencias, liquidaciones y riesgo obtienen la información de mercado a través del proveedor activo correspondiente a `ACTIVE_EXCHANGE`, garantizando consistencia absoluta entre cotización, cálculo y ejecución.

---

## 3. Sistema de Protección Unificada y Motor OCO Asimétrico

La gestión de riesgo en posición abierta está gobernada por `PositionProtectionManager`:

- **Cálculo Dinámico ATR de SL y TP:** Distancias adaptativas al régimen de volatilidad (`dynamic-risk.ts`), evitando stops fijos que son barridos fácilmente en mercados volátiles.
- **Erradicación de Cancelaciones Masivas:** Se eliminaron llamadas inseguras del tipo `/cancelallorders`. ATLAS gestiona cancelaciones granulares e individuales mediante identificadores unívocos (`slOrderId`, `tpOrderId`).
- **Comportamiento OCO (One-Cancels-the-Other) Asimétrico:**
  - Al ejecutarse el Stop Loss (`handleProtectiveExecution`), el sistema cancela inmediatamente la orden huérfana de Take Profit.
  - Al alcanzarse el Take Profit, el sistema cancela inmediatamente la orden huérfana de Stop Loss.
- **Candados de Concurrencia Mutex por Símbolo (`protectionMutexes`):** Evitan condiciones de carrera (*race conditions*) durante actualizaciones rápidas de precio o ejecuciones simultáneas.
- **Bandera Estricta `reduceOnly: true`:** Todas las órdenes de protección se envían con el parámetro `reduceOnly`, imposibilitando que una orden de salida cree una posición inversa accidentalmente.

---

## 4. Ecosistema Multi-Broker y Persistencia Atómica PostgreSQL

Atlas permite conmutar en caliente entre 3 brokers institucionales:

### 💧 Hyperliquid DEX (Perpetuos Descentralizados L1)
- Firma criptográfica Web3 nativa mediante ECDSA/secp256k1 (`viem` y `@nktkas/hyperliquid`).
- Sandbox Paper Trading sin fricción con saldo virtual de \$1.000,00 USD contra precios reales de la red L1.

### 🐙 Kraken Futures (Derivados API v3)
- Contratos perpetuos de alta liquidez (`PF_XBTUSD`, `PF_ETHUSD`, `PF_SOLUSD`).
- Firma criptográfica HMAC SHA-512.
- **Persistencia Atómica en PostgreSQL:** Cada orden, apertura y cierre de posición en Kraken Futures se almacena de forma transaccional en las tablas `positions` y `trades` con transiciones de estado formales (`OPEN`, `CLOSED`, `PARTIAL_CLOSED`).
- **Modelo de Comisiones Institucional:** Cálculo exacto sobre valor nominal (\$1 contrato = \$1 USD nominal notional; 0.05% entrada taker + 0.05% salida taker = 0.10% round-trip nominal).
- **Protección de Funding No Verificado:** Las tasas de funding no verificadas se persisten como `null` (en lugar de `0`) para evitar distorsiones en modelos cuantitativos.

### 🪙 Bitget Futures (v2 Mix)
- Futuros perpetuos USDT-M con verificación triple por API Key, Secret y Passphrase.

---

## 5. Firewall Cuantitativo de Riesgo y Criterio Quarter-Kelly

El bot opera bajo la regla de oro: **Fail-Closed → Proteger el capital ante cualquier duda**.

1. **La Zona de Neutralidad (Filtro HOLD):**
   - Puntuación $\ge +25$: **COMPRA (BUY)** autorizada.
   - Puntuación $\le -25$: **VENTA (SELL)** autorizada.
   - Puntuación entre $-24$ y $+24$: **ESPERA (HOLD)**. Bloquea operaciones en consolidaciones caóticas.
2. **Criterio Quarter-Kelly (2.0%):**
   El tamaño de cada operación se calcula matemáticamente para maximizar la tasa de crecimiento geométrico del capital minimizando el riesgo de quiebra.
3. **Tope de Pérdida Estricto:** Límite diario de \$20 USD o -4.5% de drawdown máximo.
4. **Apalancamiento Aislado:** 10x con asignación de margen controlada.

---

## 6. Modos Operativos: Intradía vs Swing

### ⚡ Modo Intradía (Velas de 15 Minutos)
- **Objetivo:** Capturar movimientos rápidos del precio aprovechando ineficiencias de corto plazo en el libro de órdenes.
- **Duración típica:** De 30 minutos a 4 horas.
- **Protección Stop Loss:** Ceñida (1.2 a 1.5 veces el ATR de la vela de 15m).
- **Target:** Ratio Beneficio/Riesgo de 1:1.8 a 1:2.2.

### 🌊 Modo Swing (Velas de 1 Hora)
- **Objetivo:** Montarse en tendencias macro sostenidas respaldadas por correlación positiva con índices bursátiles (NASDAQ/S&P) e inversa con el dólar (DXY).
- **Duración típica:** De 8 horas a 3 días.
- **Protección Stop Loss:** Holgada (2.0 a 2.8 veces el ATR de la vela de 1 hora) para resistir la volatilidad intradía.
- **Target:** Ratio Beneficio/Riesgo de 1:2.5 a 1:3.5.

---

## 7. Manual Detallado de Usuario y Operador

### 🚀 Despliegue con Docker
```bash
git clone git@github.com:jsoto-06/Atlas-AI-Trading.git
cd Atlas-AI-Trading
cp .env.example .env
docker compose build
docker compose up -d
```

### 📱 Control Operativo y Telemetría
1. Accede a `http://<ip-de-tu-servidor>:3002` desde cualquier navegador.
2. La interfaz permite seleccionar el broker activo (`💧 Hyperliquid`, `🐙 Kraken`, `🪙 Bitget`), el par activo (`BTC`, `ETH`, `SOL`) y el modo temporal (`⚡ 15m`, `🌊 1h`).
3. El planificador en segundo plano (`EngineScheduler`) opera de manera continua 24/7 sin necesidad de mantener el navegador abierto.

---

## 🧪 Automated Testing & Audit Proofs

ATLAS cuenta con una suite completa de pruebas unitarias, de integración, de concurrencia y de seguridad forense ejecutadas con **Vitest**:

```bash
npm test
```

### 📊 Cobertura Completa: 87/87 Pruebas Pasadas (19 Suites)

| Archivo de Prueba | Categoría | Pruebas | Estado |
| :--- | :--- | :---: | :---: |
| `tests/market-data/unified-market-data.test.ts` | **Market Data Provider Architecture** | 4 | ✅ PASSED |
| `tests/protection/unified-protection.test.ts` | **Position Protection & Dynamic ATR** | 4 | ✅ PASSED |
| `tests/protection/reparacion2-3-risk-validation.test.ts` | **OCO Lifecycle, Mutex & Risk Validation** | 12 | ✅ PASSED |
| `tests/reconciliation/kraken-persistence.test.ts` | **Kraken PostgreSQL Persistence & Sync** | 4 | ✅ PASSED |
| `tests/broker/kraken-broker.test.ts` | **Kraken Futures API Integration** | 8 | ✅ PASSED |
| `tests/broker/hyperliquid-broker.test.ts` | **Hyperliquid L1 DEX Web3 Integration** | 5 | ✅ PASSED |
| `tests/broker/bitget-broker.test.ts` | **Bitget Futures v2 Mix Integration** | 2 | ✅ PASSED |
| `tests/orders/order-no-duplicate-on-network-timeout.test.ts` | **Order Idempotency (Network Timeout)** | 1 | ✅ PASSED |
| `tests/orders/order-db-failure-blocks-execution.test.ts` | **Fail-Closed DB Disconnect Protection** | 2 | ✅ PASSED |
| `tests/orders/order-router.test.ts` | **Broker Routing & Execution Dispatch** | 2 | ✅ PASSED |
| `tests/orders/concurrency-signals.test.ts` | **Signal Queue Concurrency Lock** | 1 | ✅ PASSED |
| `tests/positions/position-state-machine.test.ts` | **Position State Transitions** | 2 | ✅ PASSED |
| `tests/security/risk-bypass.test.ts` | **Endpoint Security & Risk Bypass Blocking** | 2 | ✅ PASSED |
| `tests/backtest/engine.test.ts` | **Quantitative Backtest Engine** | 8 | ✅ PASSED |
| `tests/backtest/capital-blowup.test.ts` | **Capital Blowup Prevention** | 5 | ✅ PASSED |
| `tests/backtest/market-data-pagination.test.ts` | **Historical Candle Pagination** | 4 | ✅ PASSED |
| `tests/backtest/math-consistency.test.ts` | **Mathematical Consistency & Invariants** | 9 | ✅ PASSED |
| `tests/backtest/reproducibility.test.ts` | **Deterministic Reproducibility** | 9 | ✅ PASSED |
| `tests/core/startup-reconciliation-flow.test.ts` | **Startup Reconciliation Flow** | 3 | ✅ PASSED |
| **TOTAL** | **19 Test Files** | **87 Tests** | **✅ 100% PASSED** |

### Principales Salvaguardas Verificadas en las Pruebas:
1. **Desacoplamiento de Datos de Mercado:** El `MarketDataFactory` entrega datos nativos de cada exchange sin contaminación cruzada.
2. **Protección Asimétrica OCO:** La ejecución de un Stop Loss cancela instantáneamente el Take Profit huérfano, y viceversa, con locks de exclusión mutua (`protectionMutexes`).
3. **Persistencia Atómica de Kraken:** Registro transaccional en PostgreSQL para órdenes, aperturas y cierres sin pérdidas de sincronía.
4. **Cálculo Exacto de Tarifas:** Comisiones nominales de 0.05% de entrada y 0.05% de salida aplicadas fielmente sobre el nocional operado.
5. **Idempotencia Criptográfica:** El `clientOid` inmutable previene duplicación de órdenes en caídas de red.
6. **Persistencia Fail-Closed:** Caídas en la base de datos abortan el 100% de las órdenes antes de tocar el broker.

---

<div align="center">
Desarrollado para traders algorítmicos e instituciones que exigen solidez matemática, protección de capital y ejecución continua 24/7.
</div>
